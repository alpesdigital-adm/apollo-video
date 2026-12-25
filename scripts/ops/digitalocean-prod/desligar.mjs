#!/usr/bin/env node
// `desligar`: graceful end of an Apollo production session.
//   preflight (60 s) -> stop app (workers one at a time) -> pg_dump to the Volume + verification (keeps the 3 newest) -> stop data
//   -> unmount -> detach Volume -> unassign Reserved IP -> destroy droplet (404 confirmed) -> postflight (persistent resources free).
// Volume, Reserved IP and dumps are never deleted. Idempotent: with no droplet it only reports/verifies the persistent resources.
//   node desligar.mjs [--no-preflight]
import { DEFAULTS, Evidence, Monitor, acquireOwner, doToken, findProdDroplets, loadConfig, log, parseArgs, sshAsync, todayDir } from './lib/prod.mjs'
import { publicIp, shutdownProd, verifyPersistentFree } from './lib/lifecycle.mjs'

const args = parseArgs(process.argv.slice(2), { 'no-preflight': 'bool' })
const cfg = loadConfig()
const release = acquireOwner('desligar')
const ev = new Evidence(todayDir(), 'desligar')

try {
  await doToken()
  const droplets = await findProdDroplets(cfg)
  if (droplets.length === 0) {
    const free = await verifyPersistentFree(cfg)
    ev.event('nothing-to-shut-down', free)
    ev.write('desligar-summary.json', { result: 'no droplet', persistent: free })
    process.exitCode = free.ok ? 0 : 1
  } else {
    if (droplets.length > 1) throw new Error(`more than one apollo-prod droplet (${droplets.map((d) => d.id).join(', ')}); refusing to guess`)
    const [droplet] = droplets
    const ip = publicIp(droplet)
    ev.event('start', { droplet: droplet.id, name: droplet.name, ip, createdAt: droplet.created_at })
    const ssh = sshAsync(ip, { keyFile: DEFAULTS.sshKeyFile })
    const monitor = new Monitor(ssh, ev, 'desligar')
    if (!args['no-preflight']) {
      const pre = await monitor.window(60) // a breach here does not block the shutdown: stopping is the safe action
      ev.event('preflight', pre)
    }
    monitor.breach = null
    monitor.start()
    const out = await shutdownProd({ cfg, droplet, ssh, ev, monitor })
    // Postflight: nothing of ours left running, persistent resources free and intact.
    const free = await verifyPersistentFree(cfg)
    ev.event('postflight', free)
    ev.write('desligar-summary.json', { droplet: droplet.id, ...out, persistent: free, hostBreach: monitor.breach })
    log(`droplet ${droplet.id} destroyed (404 ${out.gone.confirmed404}); ${out.minutes} min, US$${out.costUsd}; dump ${out.dump?.dump} ${out.dump?.sha256?.slice(0, 12)}`)
    if (!free.ok) { process.exitCode = 1; ev.event('POSTFLIGHT-FAILED', free) }
  }
} catch (e) {
  ev.event('desligar-failed', { error: String(e.message ?? e), note: 'the droplet, Volume and dumps were NOT deleted; fix and run desligar again' })
  process.exitCode = 1
} finally { release() }
