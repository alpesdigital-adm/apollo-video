#!/usr/bin/env node
// Runs the Apollo CI for one commit on a disposable DigitalOcean droplet created from the apollo-ci-runner snapshot, brings the
// summary and logs back, and destroys the droplet (confirmed by GET 404). From the owner's machine (Windows or Linux), no CI minutes of GitHub.
//
//   node ci-on-do.mjs <sha|branch> [--keep] [--jobs quality,perception,...] [--fail-fast] [--budget-min 240] [--timeout-factor 1]
//                     [--snapshot <id>] [--region ric1] [--size g5-4vcpu-16gb-80gb] [--no-artifacts] [--out <dir>] [--dry-run]
//                     [--deadline-min N] [--reap]
//   --reap          destroys every droplet whose apollo-deadline-<epoch> tag already passed, then exits (run it first when the PC woke up).
//   --deadline-min  minutes the droplet may live before it acts on its own (default: budget + 30 + 20); see lib/deadline-guard.mjs.
//
// Default output: C:/Users/leand/Documents/Apollo/ci-do/<sha>/ (override with --out or APOLLO_CI_DO_OUT).
// Rules (AGENTS.md "Testes descartáveis na DigitalOcean"): one droplet at a time (aborts if another one tagged apollo-ci exists),
// firewall = SSH from this IP only, the run is owned by this process (PID file + run id on the droplet, deadline, polled by short
// SSH commands, TERM on timeout) and the droplet is destroyed in `finally` unless --keep. The snapshot has no secret and the droplet
// gets none: the repository is public and the run fetches the SHA anonymously.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchDetached, pollDetached } from './lib/remote-run.mjs'
import { DEFAULTS, api, log, sleep, myIp, ensureTagAndFirewall, findSnapshot, priceHourly, activeCiDroplets, createDroplet, waitActive, destroyDroplet, sshContext, waitSsh, resolveSha, reaperToken, dropletsWithDeadlineTag, doToken } from './lib/do.mjs'
import { GUARD_MARGIN_MIN, deadlineFromNow, deadlineTag, installGuard, keepAwake, reapExpired, verifyRestrictedToken } from './lib/deadline-guard.mjs'

const argv = process.argv.slice(2)
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && /^--(jobs|budget-min|timeout-factor|snapshot|region|size|out|destroy|deadline-min)$/.test(argv[i - 1])))
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const has = (n) => argv.includes(`--${n}`)
const reapNow = () => reapExpired({ list: dropletsWithDeadlineTag, destroy: destroyDroplet, log })
if (has('reap')) { const done = await reapNow(); log(`reaped ${done.length} expired droplet(s)`); process.exit(0) }
if (has('destroy')) { const id = opt('destroy'); const r = await destroyDroplet(id); log(`droplet ${id} destroyed (404 confirmed in ${r.seconds.toFixed(0)}s)`); process.exit(0) }
if (!positional[0] || has('help')) { console.error(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(2) }

const HERE = path.dirname(fileURLToPath(import.meta.url))
const budgetMin = Number(opt('budget-min', '240'))
const region = opt('region', DEFAULTS.region); const size = opt('size', DEFAULTS.size)
let keepBecauseNoLogs = false
const timings = { startedAt: new Date().toISOString() }
let droplet = null; let ssh = null; let runId = null; let remoteOut = null; let interrupted = false
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { interrupted = true; log(`${sig}: stopping the run and destroying the droplet`) })

const sha = await resolveSha(positional[0])
const outDir = path.resolve(opt('out', path.join(process.env.APOLLO_CI_DO_OUT ?? 'C:/Users/leand/Documents/Apollo/ci-do', sha)))
log(`commit ${sha} (${positional[0]}) -> ${outDir}`)
if (has('dry-run')) { console.log(JSON.stringify({ sha, outDir, region, size, snapshot: (await findSnapshot({ id: opt('snapshot') })).name }, null, 2)); process.exit(0) }
fs.mkdirSync(outDir, { recursive: true })

let exitCode = 3
// The PC must not suspend while it owns a droplet (twice the notebook slept and the droplet ran 8-11 h); the droplet also has its own deadline.
const awake = keepAwake(); log(`keep-awake: ${awake.mechanism}`)
try {
  const reaped = await reapNow(); if (reaped.length) log(`reaped ${reaped.length} droplet(s) left past their deadline by an earlier run`)
  const snapshot = await findSnapshot({ id: opt('snapshot') })
  const price = Number(await priceHourly(size)); timings.snapshot = { id: snapshot.id, name: snapshot.name, sizeGb: snapshot.size_gigabytes, regions: snapshot.regions }
  if (!snapshot.regions.includes(region)) throw new Error(`snapshot ${snapshot.name} exists only in ${snapshot.regions.join(',')}, not in ${region}`)
  const busy = await activeCiDroplets(); if (busy.length) throw new Error(`one droplet at a time: ${busy.map((d) => `${d.name}(${d.id})`).join(', ')} already carries the tag ${DEFAULTS.tag}`)
  const ip = await myIp(); const fw = await ensureTagAndFirewall(ip); log(`firewall ${fw.id}: ${fw.action} (SSH only from ${ip}/32)`)

  const name = `apollo-ci-${sha.slice(0, 7)}-${Date.now().toString(36)}`
  const tCreate = Date.now()
  const deadlineMin = Number(opt('deadline-min', String(budgetMin + 30 + GUARD_MARGIN_MIN))); const deadlineEpoch = deadlineFromNow(deadlineMin)
  droplet = await createDroplet({ name, region, size, image: Number(snapshot.id), tag: DEFAULTS.tag, extraTags: [deadlineTag(deadlineEpoch)] })
  log(`droplet ${droplet.id} ${name} requested (${size}, ${region}, image ${snapshot.id} ${snapshot.name})`)
  const active = await waitActive(droplet.id)
  const d = active.droplet
  if (d.name !== name || d.region.slug !== region || d.size_slug !== size || String(d.image.id) !== String(snapshot.id) || !(d.tags ?? []).includes(DEFAULTS.tag)) throw new Error('created droplet does not match the request; refusing to use it')
  ssh = sshContext(active.ip)
  timings.activeSec = (Date.now() - tCreate) / 1000
  timings.sshSec = await waitSsh(ssh); log(`droplet ${d.id} active at ${active.ip}, ssh ready (${timings.activeSec.toFixed(0)}s + ${timings.sshSec.toFixed(0)}s)`)

  // Deadline ON the droplet: it powers itself off (and deletes itself when a restricted token exists) even if this PC is asleep.
  const restricted = await reaperToken(); let selfDelete = ''
  if (restricted) { const v = await verifyRestrictedToken(restricted, await doToken()); if (v.ok) selfDelete = restricted; else log(`reaper token not used: ${v.reason}`) }
  const guard = installGuard(ssh, deadlineEpoch, { reaperToken: selfDelete }); timings.guard = { deadlineEpoch, calendar: guard.calendar, minutes: deadlineMin, selfDelete: guard.selfDelete }
  log(`droplet deadline ${guard.calendar} (${deadlineMin} min): ${guard.selfDelete ? 'self-delete with the restricted token, then power off' : 'power off only (no restricted token; the apollo-deadline tag lets the next run reap it)'}`)

  // The scripts come from THIS checkout (the branch that versions the runner), not from the SHA under test.
  const prep = ssh.run('docker ps -aq | wc -l; test -x /opt/apollo/node/24/bin/node && echo node24-ok; id apollo >/dev/null && echo user-ok; df -h / | tail -1; nproc; free -m | sed -n 2p')
  fs.writeFileSync(path.join(outDir, 'droplet-preflight.txt'), prep.stdout)
  if (!prep.stdout.includes('node24-ok') || !prep.stdout.includes('user-ok')) throw new Error(`the droplet is not an apollo-ci-runner image:\n${prep.stdout}${prep.stderr}`)
  await ssh.upload(HERE, ['run-ci.sh', 'lib'], '/opt/apollo/ci')
  const fixed = ssh.run('chown -R apollo:apollo /opt/apollo/ci && chmod +x /opt/apollo/ci/run-ci.sh && sed -i "s/\\r$//" /opt/apollo/ci/run-ci.sh /opt/apollo/ci/lib/*.mjs && echo fixed')
  if (!fixed.stdout.includes('fixed')) throw new Error(`could not install the runner scripts: ${fixed.stderr}`)

  runId = String(Math.floor(Date.now() / 1000)); remoteOut = `/opt/apollo/ci-logs/${runId}`
  const flags = [opt('jobs') && `--jobs ${opt('jobs')}`, has('fail-fast') && '--fail-fast', opt('timeout-factor') && `--timeout-factor ${opt('timeout-factor')}`].filter(Boolean).join(' ')
  // Owner = this process; the remote run has a PID file, a run id, a hard deadline (timeout inside run-ci.sh) and cleanup in its own EXIT trap.
  const pid = launchDetached(ssh, { id: runId, user: 'apollo', command: `bash /opt/apollo/ci/run-ci.sh ${sha} --run-id ${runId} --out ${remoteOut} --budget-min ${budgetMin} ${flags}` })
  const tRun = Date.now(); log(`run ${runId} started on the droplet (pid ${pid}); polling every 30 s, deadline ${budgetMin + 30} min`)
  const polled = await pollDetached(ssh, { id: runId, pid, deadlineMs: (budgetMin + 30) * 60_000, tailFile: `${remoteOut}/run-ci.log`, isInterrupted: () => interrupted })
  timings.remoteExit = polled.exitCode
  timings.runSec = (Date.now() - tRun) / 1000

  // Bring everything back: logs, summaries and the artifacts (the droplet is destroyed afterwards, so whatever is not
  // downloaded here is lost; a failed step's internal receipts live only there). --no-artifacts skips them.
  const exclude = has('no-artifacts') ? ['./artifacts'] : []
  fs.mkdirSync(outDir, { recursive: true })
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await ssh.download(remoteOut, outDir, { exclude }); break } catch (e) { log(`download problem (attempt ${attempt}/3): ${e.message}`); if (attempt === 3) keepBecauseNoLogs = true; else await sleep(5000) }
  }
  const so = ssh.run(`cat /opt/apollo/ci-logs/${runId}.stdout`).stdout; if (so) fs.writeFileSync(path.join(outDir, 'run-ci.stdout'), so)
  const summaryFile = path.join(outDir, 'summary.json')
  if (fs.existsSync(summaryFile)) {
    const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8')); exitCode = summary.overall === 'success' ? 0 : 1
    for (const j of summary.jobs) log(`  ${j.job.padEnd(22)} ${String(j.status).padEnd(8)} ${String(j.durationSec ?? '').padStart(7)} s  ${JSON.stringify(j.stepCounts ?? {})}${j.firstFailure ? `  first failure: #${j.firstFailure.n} ${j.firstFailure.step}` : ''}`)
  } else { log('no summary.json came back (see run-ci.stdout / run-ci.log)'); exitCode = 3; keepBecauseNoLogs = true }
  timings.exitCode = exitCode
} catch (e) {
  log(`ERROR: ${e.message}`); exitCode = 3; timings.error = e.message
} finally {
  if (droplet && keepBecauseNoLogs && !has('keep')) {
    log(`!!! the logs did not come back: droplet ${droplet.id} is KEPT (${ssh?.target}) so the run is not lost. Fetch /opt/apollo/ci-logs/${runId}, then: node ci-on-do.mjs --destroy ${droplet.id}`)
  } else if (droplet && !has('keep')) {
    try { const r = await destroyDroplet(droplet.id); timings.destroy = r; log(`droplet ${droplet.id} destroyed (GET 404 confirmed in ${r.seconds.toFixed(0)}s)`) } catch (e) { log(`!!! ${e.message}`); timings.destroyError = e.message; exitCode = 3 }
    const left = await activeCiDroplets().catch(() => null); timings.dropletsLeftWithTag = left?.length ?? null; if (left?.length) log(`!!! ${left.length} droplet(s) still carry the tag ${DEFAULTS.tag}`)
  } else if (droplet) log(`--keep: droplet ${droplet.id} left running (${ssh?.target}). Destroy it with: node ci-on-do.mjs --destroy ${droplet.id}  (or DELETE /v2/droplets/${droplet.id})`)
  if (droplet) {
    const hours = (Date.now() - new Date(droplet.created_at).getTime()) / 3_600_000
    const price = Number(await priceHourly(size).catch(() => 0))
    timings.droplet = { id: droplet.id, hoursAlive: +hours.toFixed(3), priceHourlyUsd: price, costUsd: +(hours * price).toFixed(3) }
    log(`droplet lifetime ${(hours * 60).toFixed(0)} min x US$ ${price}/h = US$ ${timings.droplet.costUsd}`)
  }
  awake.release()
  timings.finishedAt = new Date().toISOString(); timings.sha = sha
  fs.writeFileSync(path.join(outDir, 'ci-on-do.json'), JSON.stringify(timings, null, 2))
}
process.exit(exitCode)
