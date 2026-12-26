#!/usr/bin/env node
// `subir`: starts Apollo production on demand.
//   preflight -> droplet from the production snapshot (Volume attached at creation) -> Reserved IP assigned -> versioned scripts + secrets
//   (SSH stdin -> tmpfs) -> mount Volume -> Postgres/MinIO -> migrations -> bootstrap (idempotent) -> web + workers -> Caddy (TLS)
//   -> TLS/health/login smoke -> postflight (60 s). Host-safety monitoring (10 s samples) runs the whole time.
// Nothing is built or installed here: the snapshot is the release. On failure the droplet is shut down gracefully (dump included)
// unless --keep-on-failure is given. Idempotent: refuses to start a second droplet.
// --infra-only: Volume/Postgres/MinIO/migrations/Caddy+TLS without starting the application or bootstrapping (operational proof of
// AGENTS.md gates 2 and 8 when the product gates have not passed; no release, empty business data).
//   node subir.mjs [--sha <sha7+>] [--snapshot <id>] [--keep-on-failure] [--infra-only]
import { setTimeout as delay } from 'node:timers/promises'
import { resolve4 } from 'node:dns/promises'
import { DEFAULTS, Evidence, Monitor, acquireOwner, api, brainAdd, createProdDroplet, destroyDroplet, doToken, ensureProdFirewall, findProdDroplets, findProdSnapshot, getReservedIp, getVolume, httpsVia, loadConfig, log, must, myIp, parseArgs, loadStoredSecrets, remote, saveConfig, sshAsync, tlsProbe, todayDir, waitActive, waitGlobalAction, waitSshAsync } from './lib/prod.mjs'
import { installRemoteFiles, publicIp, sendSecrets, shutdownProd } from './lib/lifecycle.mjs'

const args = parseArgs(process.argv.slice(2), { sha: 'val', snapshot: 'val', 'keep-on-failure': 'bool', 'infra-only': 'bool' })
const cfg = loadConfig()
const release = acquireOwner('subir')
const ev = new Evidence(todayDir(), 'subir')
const stamp = new Date().toISOString().slice(0, 19).replaceAll(/[-:]/g, '').replace('T', '-')
let droplet = null; let ssh = null; let monitor = null
const t0 = Date.now(); const timings = {}
const timed = async (name, fn) => { const t = Date.now(); try { return await fn() } finally { timings[name] = Number(((Date.now() - t) / 1000).toFixed(1)) } }

async function main() {
  await doToken()
  // ---- preflight (local + account) ----
  for (const k of ['volume.id', 'reservedIp.address', 'brainSecretsMemoryId']) if (!k.split('.').reduce((o, p) => o?.[p], cfg)) throw new Error(`prod.config.json is missing ${k}; run infra.mjs first`)
  const existing = await findProdDroplets(cfg)
  if (existing.length) throw new Error(`apollo-prod droplet already exists (${existing.map((d) => `${d.id}:${d.name}`).join(', ')}); run desligar first (one remote operation at a time)`)
  const snap = await findProdSnapshot(cfg, { id: args.snapshot, sha: args.sha })
  const vol = await getVolume(cfg.volume.id); const rip = await getReservedIp(cfg.reservedIp.address)
  if (vol.droplet_ids?.length) throw new Error(`Volume ${vol.id} is attached to ${vol.droplet_ids.join(',')}; refusing`)
  if (rip.droplet) throw new Error(`Reserved IP ${rip.ip} is assigned to droplet ${rip.droplet.id}; refusing`)
  const stored = await loadStoredSecrets(cfg)
  const dnsNow = await resolve4(cfg.domain, { ttl: false }).catch(() => [])
  const dnsOk = dnsNow.includes(cfg.reservedIp.address)
  ev.event('preflight', { snapshot: { id: snap.id, name: snap.name }, volume: vol.id, reservedIp: rip.ip, secretsKeys: stored.size, dnsResolves: dnsNow, dnsPointsToReservedIp: dnsOk })
  if (!dnsOk) log(`WARN: ${cfg.domain} resolves to ${dnsNow.join(',') || 'nothing'} here (expected ${rip.ip}); Caddy's certificate needs public DNS to be right`)
  await ensureProdFirewall(await myIp(), cfg)

  // ---- droplet from the snapshot, Volume attached at creation, Reserved IP assigned ----
  droplet = await timed('create-droplet', async () => {
    const d = await createProdDroplet({ name: `apollo-prod-${stamp}`, region: cfg.region, size: cfg.size, image: snap.id, tag: cfg.tag, volumeId: cfg.volume.id, sshKeyId: cfg.sshKeyId })
    ev.event('droplet-created', { id: d.id, snapshot: snap.name })
    return d
  })
  const active = await timed('droplet-active', () => waitActive(droplet.id))
  droplet = active.droplet
  ssh = sshAsync(active.ip, { keyFile: DEFAULTS.sshKeyFile })
  ev.event('ssh-ready', { ip: active.ip, seconds: await timed('ssh', () => waitSshAsync(ssh)) })
  const att = must(await api('GET', `/v2/volumes/${cfg.volume.id}`), 'volume').volume
  if (!att.droplet_ids?.includes(droplet.id)) throw new Error('Volume was not attached at creation')
  await timed('assign-ip', async () => {
    const a = must(await api('POST', `/v2/reserved_ips/${cfg.reservedIp.address}/actions`, { type: 'assign', droplet_id: droplet.id }), 'assign reserved ip').action
    await waitGlobalAction(a.id, 300_000)
    ev.event('reserved-ip-assigned', { ip: cfg.reservedIp.address, droplet: droplet.id })
  })

  // ---- versioned scripts replace the baked ones; secrets arrive by stdin into the tmpfs ----
  await timed('install-remote', () => installRemoteFiles(ssh))
  ev.event('secrets-placed', await sendSecrets(ssh, cfg))

  // ---- preflight window of the host (60 s, every 10 s), then continuous monitoring ----
  monitor = new Monitor(ssh, ev, 'subir')
  const pre = await timed('preflight-window', () => monitor.window(60))
  ev.event('preflight-host', pre); if (!pre.ok) throw new Error(`preflight host-safety failed: ${pre.reasons.join('; ')}`)
  monitor.start()

  const step = async (name, cmd, opts = {}) => {
    monitor.assertOk()
    const r = await timed(name, () => remote(ssh, cmd, { timeoutMs: 600_000, ...opts }))
    ev.event(name, r.json)
    monitor.assertOk()
    return r
  }
  await step('mount', 'mount')
  await step('data', 'data')
  await step('migrate', 'migrate')
  const boot = args['infra-only'] ? { json: {}, stdout: '' } : await step('bootstrap', 'bootstrap')
  if (boot.json.bootstrap === 'created') {
    // The Bearer credential is printed once by the bootstrap script; it goes to the Brain and nowhere else (not to the evidence, not to the log).
    const m = boot.stdout.match(/"token":\s*"([^"]+)"/)
    if (!m) throw new Error('bootstrap created the client but no token was found in its output')
    const id = await brainAdd({ title: 'Apollo Video producao (DO sob demanda): Bearer do client apollo-ui-prod', content: `APOLLO_PROD_BEARER=${m[1]}\nclient=${cfg.workspace.clientId} workspace=${cfg.workspace.id}\nURL=https://${cfg.domain}`, tags: ['apollo-video', 'credentials', 'producao'], kind: 'fact' })
    cfg.brainBearerMemoryId = id; saveConfig(cfg)
    ev.event('bearer-stored-in-brain', { memory: id })
  }
  if (!args['infra-only']) { monitor.healthGraceUntil = Date.now() + 120_000; await step('app', 'app', { timeoutMs: 900_000 }) }
  await step('proxy', 'proxy')

  // ---- TLS + application smoke through the Reserved IP with SNI (independent of local DNS caches) ----
  const smoke = await timed('smoke', async () => {
    let cert = null
    for (let i = 0; i < 48 && !cert?.authorized; i += 1) { // Caddy obtains the certificate on the first requests (ACME HTTP-01)
      cert = await tlsProbe(cfg.reservedIp.address, cfg.domain).catch((e) => ({ authorized: false, authorizationError: String(e.message ?? e) }))
      if (!cert.authorized) await delay(5000)
    }
    if (!cert?.authorized) throw new Error(`TLS certificate not valid for ${cfg.domain}: ${cert?.authorizationError}`)
    const certSummary = { subject: cert.subject, issuer: cert.issuer, validFrom: cert.validFrom, validTo: cert.validTo, protocol: cert.protocol, authorized: cert.authorized }
    if (args['infra-only']) { // no application: Caddy must answer over valid TLS with a gateway error, proving DNS + ACME + proxy wiring
      const home = await httpsVia(cfg.reservedIp.address, cfg.domain, { pathname: '/' })
      if (home.status !== 502) throw new Error(`infra-only smoke expected 502 from Caddy without upstream, got ${home.status}`)
      return { certificate: certSummary, homeWithoutApp: home.status }
    }
    const health = await httpsVia(cfg.reservedIp.address, cfg.domain, { pathname: '/v1/health' })
    const home = await httpsVia(cfg.reservedIp.address, cfg.domain, { pathname: '/' })
    const anon = await httpsVia(cfg.reservedIp.address, cfg.domain, { pathname: '/v1/session' })
    const login = await httpsVia(cfg.reservedIp.address, cfg.domain, { method: 'POST', pathname: '/v1/session', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: stored.get('UI_LOGIN_USERNAME'), password: stored.get('UI_LOGIN_PASSWORD') }) })
    const cookie = (login.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ')
    const me = cookie ? await httpsVia(cfg.reservedIp.address, cfg.domain, { pathname: '/v1/session', headers: { Cookie: cookie } }) : { status: 0, body: '' }
    const out = {
      certificate: certSummary,
      health: { status: health.status, body: health.body.slice(0, 120) }, home: { status: home.status },
      sessionAnonymous: anon.status, login: { status: login.status, cookieSet: Boolean(cookie) }, sessionAuthenticated: { status: me.status, body: me.body.replace(/"memberId":"[^"]+"/, '"memberId":"…"').slice(0, 240) },
    }
    if (health.status !== 200 || login.status !== 200 || me.status !== 200 || anon.status !== 401) throw new Error(`smoke failed: ${JSON.stringify(out)}`)
    return out
  })
  ev.event('smoke', smoke); ev.write('subir-smoke.json', smoke)

  // ---- postflight window ----
  const post = await timed('postflight-window', () => monitor.window(60))
  ev.event('postflight-host', post); if (!post.ok) throw new Error(`postflight host-safety failed: ${post.reasons.join('; ')}`)
  monitor.assertOk()
  await monitor.stop(); monitor = null
  const status = await remote(ssh, 'status'); ev.event('status', status.json)
  const summary = { droplet: droplet.id, ip: active.ip, reservedIp: cfg.reservedIp.address, snapshot: snap.name, url: `https://${cfg.domain}`, totalSeconds: Number(((Date.now() - t0) / 1000).toFixed(1)), timings, smoke }
  ev.write('subir-summary.json', summary)
  log(`UP in ${(summary.totalSeconds / 60).toFixed(1)} min: ${summary.url} (droplet ${droplet.id}). Run desligar when done.`)
}

try { await main() } catch (e) {
  ev.event('subir-failed', { error: String(e.message ?? e) })
  process.exitCode = 1
  if (droplet && ssh && !args['keep-on-failure']) {
    try {
      if (monitor) { await monitor.stop(); monitor = null }
      // Data may not have been mounted yet: a failed run before `mount` has nothing to dump.
      const mounted = (await ssh.run('mountpoint -q /mnt/apollo-prod-data && echo yes || echo no', { timeoutMs: 20_000 })).stdout.includes('yes')
      const out = await shutdownProd({ cfg, droplet, ssh, ev, skipDump: !mounted })
      ev.event('failure-teardown-done', { costUsd: out.costUsd, destroyed404: out.gone.confirmed404 })
    } catch (e2) {
      ev.event('FAILURE-TEARDOWN-FAILED', { error: String(e2.message ?? e2), droplet: droplet.id, note: 'droplet left running; fix the cause and run desligar' })
      process.exitCode = 2
    }
  } else if (droplet && !ssh) {
    // no SSH yet: nothing is mounted and no data was touched; destroy so nothing runs for free
    try { const g = await destroyDroplet(droplet.id); ev.event('failure-destroyed-early', { id: droplet.id, confirmed404: g.confirmed404 }) } catch (e3) { ev.event('FAILURE-DESTROY-FAILED', { error: String(e3.message ?? e3) }); process.exitCode = 2 }
  }
} finally { release(); }
