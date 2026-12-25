// Shared helpers of the Apollo production-on-demand commands (subir, desligar, infra, snapshot, secrets). Runs on the owner's machine only.
// Secrets: the DigitalOcean token and the Cloudflare creator come from the Brain inside this process and are never written anywhere;
// application secrets come from the Brain (one memory, see prod.config.json) and travel to the droplet through SSH stdin into a tmpfs.
import { spawn } from 'node:child_process'
import { createHash, randomBytes, scryptSync } from 'node:crypto'
import fs from 'node:fs'
import { mkdtempSync } from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { DEFAULTS, api, brainCredential, doToken, log, sleep, myIp, destroyDroplet, waitActive } from '../../digitalocean-ci/lib/do.mjs'
import { LIMITS, evaluateSample } from './thresholds.mjs'

export { DEFAULTS, api, doToken, log, sleep, myIp, destroyDroplet, waitActive, LIMITS, evaluateSample }
export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PROD_DIR = path.resolve(HERE, '..')
export const REPO_ROOT = path.resolve(PROD_DIR, '..', '..', '..')
export const CONFIG_PATH = path.join(PROD_DIR, 'prod.config.json')
export const EVIDENCE_ROOT = process.env.APOLLO_PROD_EVIDENCE_ROOT ?? 'C:/Users/leand/Documents/Apollo/prod-do'
export const REMOTE_BIN = '/opt/apollo/prod/bin'

// ----------------------------------------------------------------------------------------------------------------------------- config
export function loadConfig() { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) }
export function saveConfig(cfg) { fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8') }
export const must = (r, what) => { if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 400)}`); return r.json }
export function parseArgs(argv, spec) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (!a.startsWith('--')) { out._.push(a); continue }
    const name = a.slice(2)
    if (!(name in spec)) throw new Error(`unknown option --${name}`)
    if (spec[name] === 'bool') out[name] = true
    else { out[name] = argv[i + 1]; i += 1 }
  }
  return out
}

// -------------------------------------------------------------------------------------------------------- evidence and exclusivity
export class Evidence {
  constructor(dir, who) {
    this.dir = dir; this.who = who; this.t0 = Date.now(); fs.mkdirSync(dir, { recursive: true })
  }
  event(name, data = {}) {
    const rec = { ts: new Date().toISOString(), who: this.who, event: name, ...data }
    fs.appendFileSync(path.join(this.dir, `${this.who}-events.jsonl`), `${JSON.stringify(rec)}\n`)
    log(name, Object.keys(data).length ? JSON.stringify(data).slice(0, 300) : '')
  }
  write(file, obj) { fs.writeFileSync(path.join(this.dir, file), typeof obj === 'string' ? obj : `${JSON.stringify(obj, null, 2)}\n`) }
  append(file, line) { fs.appendFileSync(path.join(this.dir, file), `${typeof line === 'string' ? line : JSON.stringify(line)}\n`) }
}
export function todayDir() { return path.join(EVIDENCE_ROOT, new Date().toISOString().slice(0, 10).replaceAll('-', '')) }

/** One owner at a time (AGENTS.md): a lock file with the pid; a lock whose pid is dead is replaced, a live one aborts. */
export function acquireOwner(command) {
  fs.mkdirSync(EVIDENCE_ROOT, { recursive: true })
  const lock = path.join(EVIDENCE_ROOT, 'apollo-prod-owner.lock')
  if (fs.existsSync(lock)) {
    const held = JSON.parse(fs.readFileSync(lock, 'utf8'))
    let alive = false
    try { process.kill(held.pid, 0); alive = true } catch { /* dead */ }
    if (alive) throw new Error(`another Apollo production operation owns the lock (pid ${held.pid}, ${held.command} since ${held.since}); one remote mutable operation at a time`)
  }
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, command, since: new Date().toISOString() }))
  const release = () => { try { fs.rmSync(lock) } catch { /* gone */ } }
  process.on('exit', release)
  return release
}

// ------------------------------------------------------------------------------------------------------------------------- brain
const BRAIN = 'https://brain.alpesd.com.br'
const brainHeaders = () => ({ Authorization: `Bearer ${brainCredential()}`, 'Content-Type': 'application/json' })
export async function brainGet(id) {
  const r = await fetch(`${BRAIN}/memory/${id}`, { headers: brainHeaders() })
  if (!r.ok) throw new Error(`Brain memory #${id}: HTTP ${r.status}`)
  return r.json()
}
export async function brainAdd({ title, content, tags, kind = 'fact', project = 'apollo-video' }) {
  const r = await fetch(`${BRAIN}/memory`, { method: 'POST', headers: brainHeaders(), body: JSON.stringify({ title, content, tags, kind, project }) })
  const text = await r.text()
  if (!r.ok) throw new Error(`Brain add: HTTP ${r.status} ${text.slice(0, 200)}`)
  const j = JSON.parse(text)
  const id = j.id ?? j.memory?.id
  if (!id) throw new Error(`Brain add: no id in the response (${text.slice(0, 120)})`)
  return id
}
export async function brainUpdate(id, patch) {
  const r = await fetch(`${BRAIN}/memory/${id}`, { method: 'PUT', headers: brainHeaders(), body: JSON.stringify(patch) })
  if (!r.ok) throw new Error(`Brain update #${id}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`)
}
export function parseEnvLines(content) {
  const m = new Map()
  for (const line of content.split(/\r?\n/)) { const x = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/); if (x) m.set(x[1], x[2]) }
  return m
}

// ---------------------------------------------------------------------------------------------------------------- app secrets
const b64 = (n) => randomBytes(n).toString('base64url')
export function generateAppSecrets() {
  const uiPassword = b64(18)
  const salt = randomBytes(16).toString('base64url')
  const hash = `scrypt$${salt}$${scryptSync(uiPassword, salt, 32).toString('hex')}` // same format as createUiPasswordHash()
  return new Map([
    ['POSTGRES_PASSWORD', randomBytes(24).toString('hex')],
    ['MINIO_ROOT_USER', 'apollo-minio'],
    ['MINIO_ROOT_PASSWORD', randomBytes(24).toString('hex')],
    ['APOLLO_UI_SESSION_SECRET', b64(48)],
    ['APOLLO_MEDIA_UPLOAD_SIGNING_SECRET', b64(48)],
    ['APOLLO_PROTECTED_PAYLOAD_KEY_ID', 'prod-v1'],
    ['APOLLO_PROTECTED_PAYLOAD_KEY', b64(32)],
    ['APOLLO_UI_PASSWORD_HASH', hash],
    ['UI_LOGIN_USERNAME', 'owner'],
    ['UI_LOGIN_PASSWORD', uiPassword],
  ])
}
/** The tmpfs file for the droplet: only what the services need (never the human login password). */
export function buildSecretsEnv(stored) {
  const get = (k) => { const v = stored.get(k); if (!v) throw new Error(`secret ${k} missing in the Brain memory`); return v }
  const pw = get('POSTGRES_PASSWORD')
  const lines = [
    ['POSTGRES_PASSWORD', pw],
    ['V2_DATABASE_URL', `postgresql://apollo:${pw}@127.0.0.1:5432/apollo_v2?schema=public&application_name=apollo-video-prod&connection_limit=5&pool_timeout=10&connect_timeout=10`],
    ['MINIO_ROOT_USER', get('MINIO_ROOT_USER')], ['MINIO_ROOT_PASSWORD', get('MINIO_ROOT_PASSWORD')],
    ['APOLLO_V2_S3_ACCESS_KEY_ID', get('MINIO_ROOT_USER')], ['APOLLO_V2_S3_SECRET_ACCESS_KEY', get('MINIO_ROOT_PASSWORD')],
    ['APOLLO_UI_SESSION_SECRET', get('APOLLO_UI_SESSION_SECRET')], ['APOLLO_UI_PASSWORD_HASH', get('APOLLO_UI_PASSWORD_HASH')],
    ['APOLLO_MEDIA_UPLOAD_SIGNING_SECRET', get('APOLLO_MEDIA_UPLOAD_SIGNING_SECRET')],
    ['APOLLO_PROTECTED_PAYLOAD_KEY_ID', get('APOLLO_PROTECTED_PAYLOAD_KEY_ID')], ['APOLLO_PROTECTED_PAYLOAD_KEY', get('APOLLO_PROTECTED_PAYLOAD_KEY')],
  ]
  for (const opt of ['GROQ_API_KEY', 'GROQ_TRANSCRIBE_MODEL', 'GROQ_TRANSCRIBE_COST_MINOR_UNITS_PER_HOUR']) if (stored.get(opt)) lines.push([opt, stored.get(opt)])
  return `${lines.map(([k, v]) => `${k}=${v}`).join('\n')}\n`
}
export async function loadStoredSecrets(cfg) {
  const m = await brainGet(cfg.brainSecretsMemoryId)
  return parseEnvLines(m.content ?? '')
}

// ------------------------------------------------------------------------------------------------------------------------------- ssh
export function sshAsync(ip, { keyFile = DEFAULTS.sshKeyFile, user = 'root' } = {}) {
  const known = path.join(mkdtempSync(path.join(os.tmpdir(), 'apollo-prod-ssh-')), 'known_hosts')
  const base = ['-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${known}`,
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8']
  return {
    ip, known,
    /** Never echoes `input` or the command output; callers decide what to log. */
    run(command, { input, timeoutMs = 120_000 } = {}) {
      return new Promise((resolve) => {
        const p = spawn('ssh', [...base, `${user}@${ip}`, command], { stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''; let stderr = ''; let done = false
        const timer = setTimeout(() => { if (!done) { p.kill('SIGTERM'); stderr += '\n[timeout]' } }, timeoutMs)
        p.stdout.on('data', (d) => { stdout += d }); p.stderr.on('data', (d) => { stderr += d })
        p.on('close', (code) => { done = true; clearTimeout(timer); resolve({ code: code ?? 255, stdout, stderr }) })
        p.on('error', (e) => { done = true; clearTimeout(timer); resolve({ code: 255, stdout, stderr: String(e) }) })
        if (input != null) p.stdin.end(input); else p.stdin.end()
      })
    },
    /** Copy a local directory (tar over ssh) into remoteDir. */
    upload(localDir, remoteDir) {
      return new Promise((resolve, reject) => {
        const tar = spawn('tar', ['-cf', '-', '.'], { cwd: localDir, stdio: ['ignore', 'pipe', 'inherit'] }) // cwd, not -C: GNU tar on Windows misreads drive/backslash paths
        const ssh = spawn('ssh', [...base, `${user}@${ip}`, `mkdir -p '${remoteDir}' && tar -xf - -C '${remoteDir}'`], { stdio: ['pipe', 'inherit', 'inherit'] })
        tar.stdout.pipe(ssh.stdin); ssh.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`upload failed (ssh exit ${c})`)))); tar.on('error', reject)
      })
    },
  }
}
export async function waitSshAsync(ssh, timeoutMs = 420_000) {
  const t0 = Date.now()
  for (;;) {
    const r = await ssh.run('echo ssh-ok', { timeoutMs: 20_000 })
    if (r.code === 0 && r.stdout.includes('ssh-ok')) return (Date.now() - t0) / 1000
    if (Date.now() - t0 > timeoutMs) throw new Error(`ssh not reachable after ${timeoutMs / 1000}s: ${r.stderr.trim().slice(-200)}`)
    await sleep(6000)
  }
}
/** Run one remote controller command and return its last JSON line; throws with the remote error otherwise. */
export async function remote(ssh, args, opts = {}) {
  const r = await ssh.run(`bash ${REMOTE_BIN}/apollo-prod.sh ${args}`, opts)
  const lines = r.stdout.trim().split('\n').filter(Boolean)
  let json = null
  try { json = JSON.parse(lines.at(-1) ?? '') } catch { /* not json */ }
  if (r.code !== 0 || !json?.ok) throw new Error(`remote ${args}: exit ${r.code} ${json?.error ?? r.stderr.trim().slice(-300)}`)
  return { json, stdout: r.stdout }
}

// -------------------------------------------------------------------------------------------------------------------------- monitor
export class Monitor {
  constructor(ssh, evidence, label) { this.ssh = ssh; this.ev = evidence; this.label = label; this.history = []; this.breach = null; this.running = false }
  async sample() {
    const r = await this.ssh.run(`bash ${REMOTE_BIN}/host-sample.sh`, { timeoutMs: 30_000 })
    let s = null
    try { s = JSON.parse(r.stdout.trim().split('\n').at(-1)) } catch { /* unreadable */ }
    let reasons = evaluateSample(s, this.history)
    // The web unit needs a few seconds to answer after `systemctl start`; its health is not judged during that declared grace window only.
    if (this.healthGraceUntil && Date.now() < this.healthGraceUntil) reasons = reasons.filter((r) => !r.startsWith('application health'))
    if (s) { this.history.push(s); if (this.history.length > 12) this.history.shift() }
    this.ev.append(`samples-${this.label}.jsonl`, { ...(s ?? { ts: new Date().toISOString(), unreadable: true }), reasons })
    return { sample: s, reasons }
  }
  /** Fixed window of samples every `everyMs` (preflight/postflight: 60 s every 10 s). Any breach, or a failed monitor, closes the gate. */
  async window(seconds = 60, everyMs = 10_000) {
    const n = Math.floor((seconds * 1000) / everyMs) + 1
    const all = []
    for (let i = 0; i < n; i += 1) {
      const t = Date.now(); const x = await this.sample(); all.push(x)
      if (x.reasons.length) { this.breach = x.reasons.join('; '); this.ev.event(`${this.label}-breach`, { reasons: x.reasons }); return { ok: false, samples: all.length, reasons: x.reasons } }
      if (i < n - 1) await sleep(Math.max(0, everyMs - (Date.now() - t)))
    }
    this.ev.event(`${this.label}-window-ok`, { samples: all.length, maxCpu: Math.max(...all.map((x) => x.sample.cpuBusyPct)), maxSteal: Math.max(...all.map((x) => x.sample.stealPct)), minMemMb: Math.min(...all.map((x) => x.sample.memAvailableMb)) })
    return { ok: true, samples: all.length, reasons: [] }
  }
  /** Background sampling every 10 s while the steps run. */
  start(everyMs = 10_000) {
    this.running = true
    this.loop = (async () => {
      while (this.running) {
        const t = Date.now(); const x = await this.sample()
        if (x.reasons.length && !this.breach) { this.breach = x.reasons.join('; '); this.ev.event(`${this.label}-breach`, { reasons: x.reasons }) }
        await sleep(Math.max(0, everyMs - (Date.now() - t)))
      }
    })()
  }
  async stop() { this.running = false; await this.loop }
  assertOk() { if (this.breach) throw new Error(`host-safety breach: ${this.breach}`) }
}

// ------------------------------------------------------------------------------------------------------------------ DO resources
export async function findProdDroplets(cfg) { return must(await api('GET', `/v2/droplets?tag_name=${cfg.tag}&per_page=200`), 'list droplets').droplets ?? [] }
export async function findProdSnapshot(cfg, { id, sha } = {}) {
  const snaps = (must(await api('GET', '/v2/snapshots?resource_type=droplet&per_page=200'), 'list snapshots').snapshots ?? []).filter((s) => s.name.startsWith(cfg.snapshotPrefix))
  const pick = id ? snaps.find((s) => String(s.id) === String(id)) : snaps.filter((s) => !sha || s.name.endsWith(`-${sha.slice(0, 7)}`)).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  if (!pick) throw new Error(id ? `snapshot ${id} not found` : `no snapshot ${cfg.snapshotPrefix}*${sha ? `-${sha.slice(0, 7)}` : ''} (build one with snapshot.mjs)`)
  return pick
}
export async function ensureProdFirewall(ip, cfg) {
  const t = await api('POST', '/v2/tags', { name: cfg.tag }); if (!t.ok && t.status !== 422) must(t, 'create tag')
  const all = must(await api('GET', '/v2/firewalls?per_page=200'), 'list firewalls').firewalls ?? []
  const wanted = {
    name: cfg.firewall, tags: [cfg.tag],
    inbound_rules: [
      { protocol: 'tcp', ports: '22', sources: { addresses: [`${ip}/32`] } },
      { protocol: 'tcp', ports: '80', sources: { addresses: ['0.0.0.0/0', '::/0'] } },
      { protocol: 'tcp', ports: '443', sources: { addresses: ['0.0.0.0/0', '::/0'] } },
    ],
    outbound_rules: ['tcp', 'udp'].map((protocol) => ({ protocol, ports: 'all', destinations: { addresses: ['0.0.0.0/0', '::/0'] } })).concat([{ protocol: 'icmp', destinations: { addresses: ['0.0.0.0/0', '::/0'] } }]),
  }
  const existing = all.find((f) => f.name === cfg.firewall)
  if (!existing) return { id: must(await api('POST', '/v2/firewalls', wanted), 'create firewall').firewall.id, action: 'created' }
  must(await api('PUT', `/v2/firewalls/${existing.id}`, wanted), 'update firewall')
  return { id: existing.id, action: `updated (ssh from ${ip}/32)` }
}
export async function waitGlobalAction(actionId, timeoutMs = 600_000) {
  const t0 = Date.now()
  for (;;) {
    const a = must(await api('GET', `/v2/actions/${actionId}`), 'get action').action
    if (a.status === 'completed') return a
    if (a.status === 'errored') throw new Error(`action ${actionId} (${a.type}) errored`)
    if (Date.now() - t0 > timeoutMs) throw new Error(`action ${actionId} (${a.type}) still ${a.status} after ${timeoutMs / 1000}s`)
    await sleep(4000)
  }
}
export async function createProdDroplet({ name, region, size, image, tag, volumeId, sshKeyId, userData }) {
  const body = { name, region, size, image, ssh_keys: [sshKeyId], backups: false, ipv6: false, monitoring: true, tags: [tag], ...(volumeId ? { volumes: [volumeId] } : {}), ...(userData ? { user_data: userData } : {}) }
  return must(await api('POST', '/v2/droplets', body), 'create droplet').droplet
}
export async function getVolume(id) { return must(await api('GET', `/v2/volumes/${id}`), 'get volume').volume }
export async function getReservedIp(ip) { return must(await api('GET', `/v2/reserved_ips/${ip}`), 'get reserved ip').reserved_ip }

// ------------------------------------------------------------------------------------------------------------------- TLS and HTTP
/** TLS handshake to `ip` with SNI `host`; returns the validated certificate summary (authorized = chain and name verified by Node). */
export function tlsProbe(ip, host, port = 443) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: ip, port, servername: host, timeout: 15_000 }, () => {
      const c = s.getPeerCertificate()
      resolve({ authorized: s.authorized, authorizationError: s.authorizationError ?? null, subject: c.subject?.CN, issuer: c.issuer?.O ?? c.issuer?.CN, validFrom: c.valid_from, validTo: c.valid_to, protocol: s.getProtocol(), san: c.subjectaltname })
      s.end()
    })
    s.on('error', reject); s.on('timeout', () => { s.destroy(); reject(new Error('tls timeout')) })
  })
}
/** HTTPS request to `ip` presenting SNI/Host `host` (independent of local DNS caches); the certificate must verify for `host`. */
export function httpsVia(ip, host, { method = 'GET', pathname = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: ip, servername: host, port: 443, method, path: pathname, headers: { Host: host, ...headers }, timeout: 30_000 }, (res) => {
      let data = ''; res.on('data', (d) => { data += d }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject); req.on('timeout', () => { req.destroy(new Error('https timeout')) }); if (body) req.write(body); req.end()
  })
}

// ------------------------------------------------------------------------------------------------------------------------ cloudflare
const CF = 'https://api.cloudflare.com/client/v4'
async function cf(token, method, p, body) {
  const r = await fetch(`${CF}${p}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  return { ok: r.ok && j.success !== false, status: r.status, json: j }
}
/** Mints a short-lived token (DNS Write + Zone Read, 2 h) from the alpesd creator of Brain #465, as that memory documents. Revoked by `revoke`. */
export async function cloudflareSession({ creatorMemoryId = 465, domain }) {
  const m = await brainGet(creatorMemoryId)
  const a = m.content.match(/alpesd\.com\.br\*\*: Account ID `([0-9a-f]{32})` \| creator `([^`]+)`/)
  const dnsWrite = m.content.match(/DNS Write `([0-9a-f]{32})`/)?.[1]; const zoneRead = m.content.match(/Zone Read `([0-9a-f]{32})`/)?.[1]
  if (!a || !dnsWrite || !zoneRead) throw new Error('Brain #465 does not hold the alpesd creator and the DNS Write / Zone Read permission group ids in the expected format')
  const [, accountId, creator] = a
  const minted = await cf(creator, 'POST', `/accounts/${accountId}/tokens`, {
    name: `apollo-prod-dns-${Date.now()}`, expires_on: new Date(Date.now() + 2 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z'),
    policies: [{ effect: 'allow', resources: { [`com.cloudflare.api.account.${accountId}`]: { 'com.cloudflare.api.account.zone.*': '*' } }, permission_groups: [{ id: dnsWrite }, { id: zoneRead }] }],
  })
  if (!minted.ok) throw new Error(`Cloudflare token mint failed: HTTP ${minted.status} ${JSON.stringify(minted.json.errors ?? minted.json).slice(0, 300)}`)
  const token = minted.json.result.value; const tokenId = minted.json.result.id
  const root = domain.split('.').slice(-3).join('.') // alpesd.com.br
  let zone
  for (let i = 0; i < 6 && !zone; i += 1) { // a new token needs a few seconds to be honoured
    const z = await cf(token, 'GET', `/zones?name=${root}`); zone = z.json.result?.[0]; if (!zone) await sleep(4000)
  }
  if (!zone) { await cf(creator, 'DELETE', `/accounts/${accountId}/tokens/${tokenId}`); throw new Error(`zone ${root} not visible to the minted token`) }
  return {
    zoneId: zone.id, zoneName: zone.name,
    list: (name) => cf(token, 'GET', `/zones/${zone.id}/dns_records?name=${name}`),
    create: (rec) => cf(token, 'POST', `/zones/${zone.id}/dns_records`, rec),
    update: (id, rec) => cf(token, 'PUT', `/zones/${zone.id}/dns_records/${id}`, rec),
    revoke: async () => (await cf(creator, 'DELETE', `/accounts/${accountId}/tokens/${tokenId}`)).ok,
  }
}
export const sha256 = (s) => createHash('sha256').update(s).digest('hex')
