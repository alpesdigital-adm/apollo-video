// DigitalOcean API + droplet lifecycle + SSH helpers shared by ci-on-do.mjs and ci-snapshot.mjs (runs on the owner's machine, never on a droplet).
// The API token is read inside this process only (DIGITALOCEAN_TOKEN, or the Brain memory #3800 through the Brain credential found in
// the Claude configuration); it is never an argument, never written to a file, a log or a droplet, and is redacted from every message.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, existsSync, readdirSync, mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const DEFAULTS = {
  region: 'ric1', size: 'g5-4vcpu-16gb-80gb', tag: 'apollo-ci', firewall: 'apollo-ci-fw', sshKeyId: 60288938,
  sshKeyFile: join(homedir(), '.ssh', 'apollo-do-test-env'), snapshotPrefix: 'apollo-ci-runner-', baseImage: 'ubuntu-24-04-x64',
  repo: 'alpesdigital-adm/apollo-video',
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const stamp = () => new Date().toISOString().slice(11, 19)
export const log = (...a) => console.log(`[${stamp()}]`, ...a)

let cachedToken = null
export function brainCredential() {
  if (process.env.BRAIN_API_TOKEN) return process.env.BRAIN_API_TOKEN
  const candidates = [process.env.BRAIN_MCP_CONFIG, join(homedir(), '.claude.json'), join(homedir(), '.claude', 'mcp-servers', 'brain', 'dist', 'brain-mcp', '.mcp.json')].filter(Boolean)
  const cache = join(homedir(), '.claude', 'plugins', 'cache')
  if (existsSync(cache)) for (const org of readdirSync(cache)) for (const plugin of readdirSync(join(cache, org))) if (/brain/i.test(plugin)) candidates.push(join(cache, org, plugin, '.mcp.json'))
  for (const file of candidates) {
    try { const t = JSON.parse(readFileSync(file, 'utf8'))?.mcpServers?.brain?.env?.BRAIN_API_TOKEN; if (t) return t } catch { /* next */ }
  }
  throw new Error('no Brain credential found (set DIGITALOCEAN_TOKEN, or BRAIN_API_TOKEN, or BRAIN_MCP_CONFIG)')
}
export async function doToken() {
  if (cachedToken) return cachedToken
  if (process.env.DIGITALOCEAN_TOKEN) return (cachedToken = process.env.DIGITALOCEAN_TOKEN)
  // Brain memories that hold a DigitalOcean API token, tried in order; the first one the API accepts wins (a rotated token is skipped).
  const ids = (process.env.BRAIN_DO_MEMORY_IDS ?? '3800,3407').split(',').map((s) => s.trim()).filter(Boolean)
  const problems = []
  for (const id of ids) {
    const r = await fetch(`https://brain.alpesd.com.br/memory/${id}`, { headers: { Authorization: `Bearer ${brainCredential()}` } })
    if (!r.ok) { problems.push(`#${id}: HTTP ${r.status}`); continue }
    const m = (await r.text()).match(/dop_v1_[0-9a-f]{64}/)
    if (!m) { problems.push(`#${id}: no token`); continue }
    const probe = await fetch('https://api.digitalocean.com/v2/account', { headers: { Authorization: `Bearer ${m[0]}` } })
    if (probe.ok) return (cachedToken = m[0])
    problems.push(`#${id}: rejected by DigitalOcean (HTTP ${probe.status})`)
  }
  throw new Error(`no valid DigitalOcean token in the Brain (${problems.join('; ')})`)
}
/** Optional RESTRICTED token (droplet-delete scope only, created by the owner in the control panel) that the droplet may hold in tmpfs to delete itself at its deadline.
 *  Sources: DIGITALOCEAN_REAPER_TOKEN, or the Brain memory id in BRAIN_DO_REAPER_MEMORY_ID. Returns '' when none is configured. */
export async function reaperToken() {
  if (process.env.DIGITALOCEAN_REAPER_TOKEN) return process.env.DIGITALOCEAN_REAPER_TOKEN
  const id = process.env.BRAIN_DO_REAPER_MEMORY_ID; if (!id) return ''
  const r = await fetch(`https://brain.alpesd.com.br/memory/${id}`, { headers: { Authorization: `Bearer ${brainCredential()}` } })
  if (!r.ok) throw new Error(`Brain memory #${id} (reaper token): HTTP ${r.status}`)
  return (await r.text()).match(/dop_v1_[0-9a-f]{64}/)?.[0] ?? ''
}
export async function api(method, path, body) {
  const token = await doToken()
  // A network error before any response ("fetch failed") is retried a few times: nothing reached the API, so a retry cannot duplicate an action.
  let res
  for (let attempt = 1; ; attempt++) {
    try { res = await fetch(`https://api.digitalocean.com${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) }); break }
    catch (e) { if (attempt >= 4) throw new Error(`DigitalOcean API ${method} ${path}: ${e.cause?.code ?? e.message}`); await sleep(3000 * attempt) }
  }
  const text = (await res.text()).split(token).join('<redacted>')
  let json = null; try { json = text ? JSON.parse(text) : null } catch { json = { raw: text.slice(0, 500) } }
  return { status: res.status, ok: res.ok, json }
}
const must = (r, what) => { if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 400)}`); return r.json }

// ----------------------------------------------------------------------------------------------------------- network and firewall
export async function myIp() { const r = await fetch('https://api.ipify.org'); const ip = (await r.text()).trim(); if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error('could not determine the public IP'); return ip }
export async function ensureTagAndFirewall(ip, { tag = DEFAULTS.tag, name = DEFAULTS.firewall } = {}) {
  const t = await api('POST', '/v2/tags', { name: tag }); if (!t.ok && t.status !== 422) must(t, 'create tag')
  const all = (must(await api('GET', '/v2/firewalls?per_page=200'), 'list firewalls').firewalls ?? [])
  const wanted = {
    name, tags: [tag],
    inbound_rules: [{ protocol: 'tcp', ports: '22', sources: { addresses: [`${ip}/32`] } }],
    outbound_rules: ['tcp', 'udp'].map((protocol) => ({ protocol, ports: 'all', destinations: { addresses: ['0.0.0.0/0', '::/0'] } })).concat([{ protocol: 'icmp', destinations: { addresses: ['0.0.0.0/0', '::/0'] } }]),
  }
  const existing = all.find((f) => f.name === name)
  if (!existing) { const created = must(await api('POST', '/v2/firewalls', wanted), 'create firewall').firewall; return { id: created.id, action: 'created' } }
  const current = existing.inbound_rules?.[0]?.sources?.addresses ?? []
  const sameTag = (existing.tags ?? []).includes(tag)
  if (current.length === 1 && current[0] === `${ip}/32` && sameTag && existing.inbound_rules.length === 1) return { id: existing.id, action: 'unchanged' }
  must(await api('PUT', `/v2/firewalls/${existing.id}`, wanted), 'update firewall')
  return { id: existing.id, action: `updated source to ${ip}/32` }
}

// ----------------------------------------------------------------------------------------------------------- droplets
export async function findSnapshot({ id, prefix = DEFAULTS.snapshotPrefix }) {
  const snaps = (must(await api('GET', '/v2/snapshots?resource_type=droplet&per_page=200'), 'list snapshots').snapshots ?? [])
  const pick = id ? snaps.find((s) => String(s.id) === String(id)) : snaps.filter((s) => s.name.startsWith(prefix)).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  if (!pick) throw new Error(id ? `snapshot ${id} not found` : `no snapshot named ${prefix}*`)
  return pick
}
export async function priceHourly(size) { const sizes = must(await api('GET', '/v2/sizes?per_page=200'), 'list sizes').sizes; return sizes.find((s) => s.slug === size)?.price_hourly ?? null }
export async function activeCiDroplets(tag = DEFAULTS.tag) { return (must(await api('GET', `/v2/droplets?tag_name=${tag}&per_page=200`), 'list droplets').droplets ?? []) }
export async function createDroplet({ name, region, size, image, tag, extraTags = [], sshKeyId = DEFAULTS.sshKeyId }) {
  for (const t of extraTags) { const r = await api('POST', '/v2/tags', { name: t }); if (!r.ok && r.status !== 422) must(r, `create tag ${t}`) }
  const d = must(await api('POST', '/v2/droplets', { name, region, size, image, ssh_keys: [sshKeyId], backups: false, ipv6: false, monitoring: true, tags: [tag, ...extraTags] }), 'create droplet').droplet
  return d
}
/** Every droplet of the account that carries an apollo-deadline-<epoch> tag (the only ones the reaper may touch). */
export async function dropletsWithDeadlineTag() { return (must(await api('GET', '/v2/droplets?per_page=200'), 'list droplets').droplets ?? []).filter((d) => (d.tags ?? []).some((t) => t.startsWith('apollo-deadline-'))) }
export async function waitActive(id, { timeoutMs = 600_000 } = {}) {
  const t0 = Date.now()
  for (;;) {
    const d = must(await api('GET', `/v2/droplets/${id}`), 'get droplet').droplet
    const ip = d.networks?.v4?.find((n) => n.type === 'public')?.ip_address
    if (d.status === 'active' && ip) return { droplet: d, ip }
    if (Date.now() - t0 > timeoutMs) throw new Error(`droplet ${id} not active after ${timeoutMs / 1000}s (status ${d.status})`)
    await sleep(5000)
  }
}
export async function waitAction(dropletId, actionId, { timeoutMs = 3_600_000 } = {}) {
  const t0 = Date.now()
  for (;;) {
    const a = must(await api('GET', `/v2/droplets/${dropletId}/actions/${actionId}`), 'get action').action
    if (a.status === 'completed') return a
    if (a.status === 'errored') throw new Error(`action ${actionId} (${a.type}) errored`)
    if (Date.now() - t0 > timeoutMs) throw new Error(`action ${actionId} (${a.type}) still ${a.status} after ${timeoutMs / 1000}s`)
    await sleep(10_000)
  }
}
/** DELETE the droplet and confirm by GET 404. Returns the seconds it took. Throws (loudly) if it still exists. */
export async function destroyDroplet(id) {
  const t0 = Date.now()
  const del = await api('DELETE', `/v2/droplets/${id}`)
  if (!del.ok && del.status !== 404) throw new Error(`DELETE droplet ${id}: HTTP ${del.status} ${JSON.stringify(del.json).slice(0, 300)}`)
  for (let i = 0; i < 60; i += 1) {
    const g = await api('GET', `/v2/droplets/${id}`)
    if (g.status === 404) return { seconds: (Date.now() - t0) / 1000, confirmed404: true }
    await sleep(3000)
  }
  throw new Error(`droplet ${id} still exists after DELETE (GET did not return 404) — destroy it manually: DELETE /v2/droplets/${id}`)
}

// ----------------------------------------------------------------------------------------------------------- ssh
export function sshContext(ip, { keyFile = DEFAULTS.sshKeyFile, user = 'root' } = {}) {
  const known = join(mkdtempSync(join(tmpdir(), 'apollo-ci-ssh-')), 'known_hosts')
  const base = ['-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${known}`, '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8']
  const target = `${user}@${ip}`
  return {
    target, known,
    /** Run a command, collect stdout/stderr (never print the command output of secrets: callers choose what to show). */
    run(command, { input, timeoutMs = 120_000 } = {}) {
      const r = spawnSync('ssh', [...base, target, command], { encoding: 'utf8', input, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
      return { code: r.status ?? (r.error ? 255 : 1), stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message }
    },
    /** Stream a local tar of `dir` (entries `names`) into `remoteDir`. */
    upload(localDir, names, remoteDir) {
      return new Promise((resolve, reject) => {
        const tar = spawn('tar', ['-cf', '-', '-C', localDir.replace(/\\/g, '/'), ...names], { stdio: ['ignore', 'pipe', 'inherit'] })
        const ssh = spawn('ssh', [...base, target, `mkdir -p '${remoteDir}' && tar -xf - -C '${remoteDir}'`], { stdio: ['pipe', 'inherit', 'inherit'] })
        tar.stdout.pipe(ssh.stdin); ssh.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`upload failed (ssh exit ${c})`)))); tar.on('error', reject)
      })
    },
    /** tar+gzip a remote directory (optionally excluding names) and extract it into localDir. */
    download(remoteDir, localDir, { exclude = [] } = {}) {
      return new Promise((resolve, reject) => {
        const ex = exclude.map((e) => `--exclude='${e}'`).join(' ')
        const ssh = spawn('ssh', [...base, target, `tar -czf - ${ex} -C '${remoteDir}' .`], { stdio: ['ignore', 'pipe', 'inherit'] })
        // cwd instead of -C: GNU tar on Windows reads a backslash path such as ...\\b9262... as escape sequences ("\b") and cannot open it.
        const tar = spawn('tar', ['-xzf', '-'], { cwd: localDir, stdio: ['pipe', 'inherit', 'inherit'] })
        ssh.stdout.pipe(tar.stdin); tar.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`download failed (tar exit ${c})`)))); ssh.on('error', reject)
      })
    },
  }
}
export async function waitSsh(ssh, { timeoutMs = 420_000 } = {}) {
  const t0 = Date.now()
  for (;;) {
    const r = ssh.run('echo ssh-ok', { timeoutMs: 20_000 })
    if (r.code === 0 && r.stdout.includes('ssh-ok')) return (Date.now() - t0) / 1000
    if (Date.now() - t0 > timeoutMs) throw new Error(`ssh not reachable after ${timeoutMs / 1000}s: ${r.stderr.trim().slice(-200)}`)
    await sleep(6000)
  }
}
export async function resolveSha(refOrSha, repo = DEFAULTS.repo) {
  if (/^[0-9a-f]{40}$/i.test(refOrSha)) return refOrSha.toLowerCase()
  const url = `https://github.com/${repo}.git`
  for (const ref of [`refs/heads/${refOrSha}`, refOrSha]) {
    const r = spawnSync('git', ['ls-remote', url, ref], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    const m = (r.stdout ?? '').match(/^([0-9a-f]{40})\t/m); if (m) return m[1]
  }
  throw new Error(`could not resolve "${refOrSha}" to a commit on ${url}`)
}
