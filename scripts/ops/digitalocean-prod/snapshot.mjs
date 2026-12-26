#!/usr/bin/env node
// Builds the production release image: a throwaway Ubuntu droplet runs provision-prod.sh (checkout of one SHA, npm ci, next build, oracle
// venv + models, runtime files), is powered off, snapshotted as `apollo-prod-YYYYMMDD-<sha7>` and destroyed (404 confirmed).
// The snapshot holds NO secrets (provision-prod.sh clean phase scans for credential shapes and fails otherwise). Build/npm/FFmpeg work
// happens ONLY here, never on the production droplet (AGENTS.md).
//   node snapshot.mjs [--sha <sha|branch>] [--phases "system node ..."] [--keep-droplet]
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULTS, Evidence, PROD_DIR, acquireOwner, api, createProdDroplet, destroyDroplet, doToken, ensureProdFirewall, findProdDroplets, loadConfig, log, must, myIp, parseArgs, sha256, sleep, sshAsync, todayDir, waitActive, waitGlobalAction, waitSshAsync } from './lib/prod.mjs'
import { dropletCostUsd } from './lib/thresholds.mjs'
import { resolveSha } from '../digitalocean-ci/lib/do.mjs'

const args = parseArgs(process.argv.slice(2), { sha: 'val', phases: 'val', 'keep-droplet': 'bool' })
const cfg = loadConfig()
const release = acquireOwner('snapshot')
const ev = new Evidence(todayDir(), 'snapshot')
const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '')
let droplet = null; let createdAt = 0; let hourly = 0.18762

async function main() {
  await doToken()
  const existing = await findProdDroplets(cfg)
  if (existing.length) throw new Error(`apollo-prod droplets already exist (${existing.map((d) => `${d.id}:${d.name}`).join(', ')}); one operation at a time`)
  const sha = await resolveSha(args.sha ?? 'main')
  const name = `${cfg.snapshotPrefix}${stamp}-${sha.slice(0, 7)}`
  const dupe = must(await api('GET', '/v2/snapshots?resource_type=droplet&per_page=200'), 'list snapshots').snapshots.find((s) => s.name === name)
  if (dupe) { ev.event('snapshot-already-exists', { id: dupe.id, name }); return }
  ev.event('start', { sha, name, region: cfg.region, size: cfg.size })
  const sizes = must(await api('GET', '/v2/sizes?per_page=200'), 'sizes').sizes; hourly = sizes.find((s) => s.slug === cfg.size)?.price_hourly ?? hourly
  await ensureProdFirewall(await myIp(), cfg)

  droplet = await createProdDroplet({ name: `apollo-prod-build-${stamp}`, region: cfg.region, size: cfg.size, image: cfg.image, tag: cfg.tag, sshKeyId: cfg.sshKeyId })
  createdAt = Date.now(); ev.event('build-droplet-created', { id: droplet.id, hourly })
  const { ip } = await waitActive(droplet.id)
  const ssh = sshAsync(ip, { keyFile: DEFAULTS.sshKeyFile })
  ev.event('ssh-ready', { ip, seconds: await waitSshAsync(ssh) })

  // Ship the versioned scripts (from this checkout) and run the provisioning detached, polling its exit file.
  const remoteScripts = '/opt/apollo/incoming/prod-scripts'
  await ssh.run('mkdir -p /opt/apollo/incoming', { timeoutMs: 30_000 })
  const stage = fs.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'apollo-prod-stage-'))
  try {
    fs.cpSync(path.join(PROD_DIR, 'remote'), path.join(stage, 'remote'), { recursive: true })
    fs.copyFileSync(path.join(PROD_DIR, 'provision-prod.sh'), path.join(stage, 'provision-prod.sh'))
    await ssh.upload(stage, remoteScripts)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
  const phases = args.phases ?? ''
  const run = await ssh.run(`cd ${remoteScripts} && APOLLO_REPO_REF=${sha} APOLLO_SCRIPTS_DIR=${remoteScripts} nohup bash -c 'bash provision-prod.sh ${phases} > /opt/apollo/incoming/provision.log 2>&1; echo $? > /opt/apollo/incoming/provision.exit' >/dev/null 2>&1 & echo started`, { timeoutMs: 30_000 })
  if (!run.stdout.includes('started')) throw new Error(`could not start provisioning: ${run.stderr.slice(-200)}`)
  ev.event('provision-started', { phases: phases || 'default' })
  const t0 = Date.now()
  for (;;) {
    await sleep(30_000)
    const p = await ssh.run('cat /opt/apollo/incoming/provision.exit 2>/dev/null; echo ---; tail -n 2 /opt/apollo/incoming/provision.log', { timeoutMs: 40_000 })
    const [exit, tail] = p.stdout.split('---')
    if (p.code === 0 && exit.trim()) {
      const full = await ssh.run('cat /opt/apollo/incoming/provision.log', { timeoutMs: 60_000 })
      ev.write('snapshot-provision.log', full.stdout)
      if (exit.trim() !== '0') throw new Error(`provisioning failed (exit ${exit.trim()}); log in ${ev.dir}/snapshot-provision.log`)
      break
    }
    if (Math.floor((Date.now() - t0) / 30_000) % 4 === 0) log(`provisioning… ${((Date.now() - t0) / 60_000).toFixed(1)} min | ${tail?.trim().slice(-120)}`)
    if (Date.now() - t0 > 90 * 60_000) throw new Error('provisioning exceeded 90 min')
  }
  ev.event('provision-done', { minutes: Number(((Date.now() - t0) / 60_000).toFixed(1)) })

  // Final checks inside the image before it is frozen.
  const verify = await ssh.run(`set -e; test -f /opt/apollo/prod/RELEASE.json; cat /opt/apollo/prod/RELEASE.json; test -f /opt/apollo/prod/oracle.env; grep -c '^APOLLO_V2_PIXEL_ORACLE_' /opt/apollo/prod/oracle.env; ls /opt/apollo/prod/bin; ! test -e /run/apollo/secrets.env; rm -f /opt/apollo/incoming/provision.log /opt/apollo/incoming/provision.exit; rm -rf /opt/apollo/incoming; sync`, { timeoutMs: 60_000 })
  ev.write('snapshot-verify.txt', verify.stdout + verify.stderr)
  if (verify.code !== 0) throw new Error(`image verification failed: ${verify.stderr.slice(-200)}`)
  if (!/^7$/m.test(verify.stdout)) throw new Error('oracle.env does not define exactly 7 APOLLO_V2_PIXEL_ORACLE_* variables')

  // Power off cleanly, snapshot, wait.
  const off = must(await api('POST', `/v2/droplets/${droplet.id}/actions`, { type: 'shutdown' }), 'shutdown').action
  await waitGlobalAction(off.id).catch(async () => { await api('POST', `/v2/droplets/${droplet.id}/actions`, { type: 'power_off' }) })
  for (let i = 0; i < 40; i += 1) { const d = must(await api('GET', `/v2/droplets/${droplet.id}`), 'get').droplet; if (d.status === 'off') break; await sleep(5000) }
  const snap = must(await api('POST', `/v2/droplets/${droplet.id}/actions`, { type: 'snapshot', name }), 'snapshot').action
  ev.event('snapshot-requested', { action: snap.id, name })
  await waitGlobalAction(snap.id, 40 * 60_000)
  const made = must(await api('GET', '/v2/snapshots?resource_type=droplet&per_page=200'), 'list snapshots').snapshots.find((s) => s.name === name)
  if (!made) throw new Error('snapshot action completed but the snapshot is not listed')
  ev.event('snapshot-created', { id: made.id, name, sizeGb: made.size_gigabytes, minDiskGb: made.min_disk_size, regions: made.regions })
  ev.write('snapshot.json', { id: made.id, name, sha, sizeGb: made.size_gigabytes, regions: made.regions, builtAt: new Date().toISOString(), logSha256: sha256(fs.readFileSync(path.join(ev.dir, 'snapshot-provision.log'), 'utf8')) })
}

try { await main() } catch (e) { ev.event('snapshot-failed', { error: String(e.message ?? e) }); process.exitCode = 1 } finally {
  if (droplet && !args['keep-droplet']) {
    try {
      const gone = await destroyDroplet(droplet.id)
      const cost = dropletCostUsd(hourly, createdAt, Date.now())
      ev.event('build-droplet-destroyed', { id: droplet.id, confirmed404: gone.confirmed404,minutes: Number(((Date.now() - createdAt) / 60_000).toFixed(1)), costUsd: cost })
    } catch (e) { ev.event('DESTROY-FAILED', { id: droplet.id, error: String(e.message ?? e) }); process.exitCode = 2 }
  }
  release()
}
