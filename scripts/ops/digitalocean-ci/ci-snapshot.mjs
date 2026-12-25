#!/usr/bin/env node
// Builds (or refreshes) the `apollo-ci-runner-YYYYMMDD` snapshot on a disposable droplet, from the owner's machine.
//
//   node ci-snapshot.mjs build    [--base-snapshot <id>] [--warm-sha <sha|branch>] [--name apollo-ci-runner-YYYYMMDD] [--budget-min 240]
//   (build also accepts --droplet <id> to continue on a droplet an earlier build left, and --no-finalize: stop after provisioning/warm run and keep the droplet)
//   node ci-snapshot.mjs finalize --droplet <id> [--name ...]     # prepare + power off + snapshot + destroy a droplet left by a failed build
//
// build: create the droplet (Ubuntu 24.04 by default; --base-snapshot starts from an earlier apollo-ci-runner snapshot to refresh it),
//   run ci-provision.sh, optionally run the whole CI once on --warm-sha (this fills the npm/pip caches and the Docker build cache, which is
//   what makes later runs fast), then finalize. The droplet is destroyed at the end (confirmed by GET 404); on a failure it is KEPT and its id
//   printed so the work is not lost (finalize it, or destroy it with ci-on-do.mjs --destroy <id>).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULTS, api, log, sleep, myIp, ensureTagAndFirewall, findSnapshot, priceHourly, activeCiDroplets, createDroplet, waitActive, waitAction, destroyDroplet, sshContext, waitSsh, resolveSha } from './lib/do.mjs'
import { launchDetached, pollDetached } from './lib/remote-run.mjs'

const [mode, ...rest] = process.argv.slice(2)
const opt = (n, d) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : d }
const HERE = path.dirname(fileURLToPath(import.meta.url))
const TEST_ENV_DIR = path.resolve(HERE, '..', 'digitalocean-test-env')
const today = new Date().toISOString().slice(0, 10).replaceAll('-', '')
const snapshotName = opt('name', `${DEFAULTS.snapshotPrefix}${today}`)
const region = opt('region', DEFAULTS.region); const size = opt('size', DEFAULTS.size)
if (!['build', 'finalize'].includes(mode)) { console.error(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(2) }

const report = { mode, snapshotName, startedAt: new Date().toISOString() }
let droplet = null; let ssh = null; let ok = false
const mustRun = (cmd, what, timeoutMs = 300_000) => { const r = ssh.run(cmd, { timeoutMs }); if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${(r.stdout + r.stderr).slice(-600)}`); return r.stdout }

async function remoteSh(id, command, user, deadlineMin) {
  const pid = launchDetached(ssh, { id, command, user })
  const res = await pollDetached(ssh, { id, pid, deadlineMs: deadlineMin * 60_000, tailFile: `/opt/apollo/ci-logs/${id}.stdout`, everyMs: 20_000 })
  if (!res.finished || res.exitCode !== 0) throw new Error(`${id} ended with exit ${res.exitCode} (finished=${res.finished}); log: /opt/apollo/ci-logs/${id}.stdout`)
  return res
}

try {
  const price = Number(await priceHourly(size))
  if (mode === 'build') {
    const reuse = opt('droplet')
    const busy = (await activeCiDroplets()).filter((d) => String(d.id) !== String(reuse)); if (busy.length) throw new Error(`one droplet at a time: ${busy.map((d) => `${d.name}(${d.id})`).join(', ')} already carries the tag ${DEFAULTS.tag}`)
    const ip = await myIp(); log(`firewall: ${JSON.stringify(await ensureTagAndFirewall(ip))} (SSH only from ${ip}/32)`)
    const base = opt('base-snapshot') ? Number((await findSnapshot({ id: opt('base-snapshot') })).id) : DEFAULTS.baseImage
    if (reuse) { droplet = (await api('GET', `/v2/droplets/${reuse}`)).json.droplet; log(`reusing droplet ${droplet.id} (${droplet.name})`) }
    else { droplet = await createDroplet({ name: `apollo-ci-build-${today}-${Date.now().toString(36)}`, region, size, image: base, tag: DEFAULTS.tag }); log(`droplet ${droplet.id} requested from ${base}`) }
    const active = await waitActive(droplet.id); droplet = active.droplet; ssh = sshContext(active.ip)
    log(`active at ${active.ip}; ssh ${(await waitSsh(ssh)).toFixed(0)}s`)
    // The build droplet is a clean Ubuntu: wait for cloud-init and the first-boot apt before touching packages.
    mustRun('cloud-init status --wait >/dev/null 2>&1; echo ready', 'cloud-init wait', 600_000)
    await ssh.upload(TEST_ENV_DIR, ['provision.sh'], '/opt/apollo/ci-provision')
    await ssh.upload(HERE, ['ci-provision.sh', 'ci-prepare-snapshot.sh', 'run-ci.sh', 'lib'], '/opt/apollo/ci-provision')
    mustRun('cd /opt/apollo/ci-provision && sed -i "s/\\r$//" *.sh lib/*.mjs && chmod +x *.sh', 'script install')
    const t0 = Date.now(); await remoteSh(`provision-${Date.now()}`, 'bash /opt/apollo/ci-provision/ci-provision.sh', 'root', 45)
    report.provisionSec = (Date.now() - t0) / 1000; log(`provisioned in ${(report.provisionSec / 60).toFixed(1)} min`)
    // The runner scripts live in the image too (ci-on-do.mjs uploads the current ones on every run anyway).
    mustRun('mkdir -p /opt/apollo/ci && cp -r /opt/apollo/ci-provision/run-ci.sh /opt/apollo/ci-provision/lib /opt/apollo/ci/ && cp /opt/apollo/ci-provision/ci-prepare-snapshot.sh /opt/apollo/ && chown -R apollo:apollo /opt/apollo/ci /opt/apollo/ci-logs /opt/apollo/ci-work', 'runner install')
    if (opt('warm-sha')) {
      const sha = await resolveSha(opt('warm-sha')); const runId = String(Math.floor(Date.now() / 1000)); const out = `/opt/apollo/ci-logs/${runId}`
      log(`warm run of the whole CI on ${sha} (fills the npm, pip and Docker build caches)`)
      const t1 = Date.now(); const budget = Number(opt('budget-min', '240'))
      const pid = launchDetached(ssh, { id: runId, user: 'apollo', command: `bash /opt/apollo/ci/run-ci.sh ${sha} --run-id ${runId} --out ${out} --budget-min ${budget}` })
      const res = await pollDetached(ssh, { id: runId, pid, deadlineMs: (budget + 30) * 60_000, tailFile: `${out}/run-ci.log` })
      report.warm = { sha, exitCode: res.exitCode, seconds: (Date.now() - t1) / 1000 }
      const dir = path.resolve(process.env.APOLLO_CI_DO_OUT ?? 'C:/Users/leand/Documents/Apollo/ci-do', `warm-${sha}`); fs.mkdirSync(dir, { recursive: true })
      await ssh.download(out, dir, { exclude: ['./artifacts'] }).catch((e) => log(`warm download problem: ${e.message}`)); report.warm.localDir = dir
      log(`warm run ended with exit ${res.exitCode} after ${(report.warm.seconds / 60).toFixed(1)} min (a failing job does not stop the snapshot; the caches are what matter)`)
    }
  } else {
    const id = opt('droplet'); if (!id) throw new Error('--droplet <id> required')
    const g = await api('GET', `/v2/droplets/${id}`); if (!g.ok) throw new Error(`droplet ${id}: HTTP ${g.status}`)
    droplet = g.json.droplet; const active = await waitActive(droplet.id); ssh = sshContext(active.ip); await waitSsh(ssh)
  }

  if (rest.includes('--no-finalize')) throw new Error('stopped by --no-finalize (droplet kept for debugging)')
  log('prepare: remove run leftovers, history, scan for credentials')
  const prep = rest.includes('--skip-prepare') ? { code: 0, stdout: 'skipped: --skip-prepare (the scan of this same disk already ended with 0 files)' } : ssh.run('if [ -f /opt/apollo/ci-provision/ci-prepare-snapshot.sh ]; then bash /opt/apollo/ci-provision/ci-prepare-snapshot.sh 2>&1; else bash /opt/apollo/ci-prepare-snapshot.sh 2>&1; fi', { timeoutMs: 1_800_000 })
  fs.mkdirSync(path.resolve(process.env.APOLLO_CI_DO_OUT ?? 'C:/Users/leand/Documents/Apollo/ci-do'), { recursive: true })
  fs.writeFileSync(path.resolve(process.env.APOLLO_CI_DO_OUT ?? 'C:/Users/leand/Documents/Apollo/ci-do', `snapshot-prepare-${today}.txt`), prep.stdout)
  report.prepareExit = prep.code; report.prepareTail = prep.stdout.split('\n').slice(-25).join('\n'); console.log(report.prepareTail)
  if (prep.code !== 0) throw new Error('ci-prepare-snapshot.sh failed (credential scan found files, or an error); not snapshotting')

  // Clean directory used by this very build must not be in the image either.
  ssh.run('rm -rf /opt/apollo/ci-provision /opt/apollo/ci-logs/* ; : > /root/.bash_history; history -c; sync', { timeoutMs: 60_000 })
  log('power off, then snapshot')
  const off = await api('POST', `/v2/droplets/${droplet.id}/actions`, { type: 'power_off' }); if (!off.ok) throw new Error(`power_off: HTTP ${off.status} ${JSON.stringify(off.json).slice(0, 200)}`)
  await waitAction(droplet.id, off.json.action.id, { timeoutMs: 600_000 })
  const snap = await api('POST', `/v2/droplets/${droplet.id}/actions`, { type: 'snapshot', name: snapshotName }); if (!snap.ok) throw new Error(`snapshot: HTTP ${snap.status} ${JSON.stringify(snap.json).slice(0, 200)}`)
  const tSnap = Date.now(); await waitAction(droplet.id, snap.json.action.id, { timeoutMs: 3_600_000 })
  const list = await api('GET', `/v2/droplets/${droplet.id}/snapshots`)
  const made = (list.json?.snapshots ?? []).find((s) => s.name === snapshotName)
  if (!made) throw new Error('snapshot action completed but the snapshot is not listed')
  report.snapshot = { id: made.id, name: made.name, regions: made.regions, sizeGb: made.size_gigabytes, minDiskSize: made.min_disk_size, createdAt: made.created_at, seconds: (Date.now() - tSnap) / 1000 }
  log(`snapshot ${made.id} ${made.name} ${made.size_gigabytes} GB in ${made.regions.join(',')} (min_disk_size ${made.min_disk_size})`)
  ok = true
} catch (e) {
  report.error = e.message; log(`ERROR: ${e.message}`)
} finally {
  if (droplet && ok) {
    try { const r = await destroyDroplet(droplet.id); report.destroy = r; log(`droplet ${droplet.id} destroyed (404 confirmed in ${r.seconds.toFixed(0)}s)`) } catch (e) { report.destroyError = e.message; log(`!!! ${e.message}`) }
    const hours = (Date.now() - new Date(droplet.created_at).getTime()) / 3_600_000; const price = Number(await priceHourly(size).catch(() => 0))
    report.droplet = { id: droplet.id, hoursAlive: +hours.toFixed(3), costUsd: +(hours * price).toFixed(3) }
  } else if (droplet) log(`droplet ${droplet.id} KEPT (${ssh?.target}). Fix and run: node ci-snapshot.mjs finalize --droplet ${droplet.id}, or destroy: node ci-on-do.mjs --destroy ${droplet.id}`)
  report.finishedAt = new Date().toISOString()
  const dir = path.resolve(process.env.APOLLO_CI_DO_OUT ?? 'C:/Users/leand/Documents/Apollo/ci-do'); fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `snapshot-${today}.json`), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2))
}
process.exit(ok ? 0 : 1)
