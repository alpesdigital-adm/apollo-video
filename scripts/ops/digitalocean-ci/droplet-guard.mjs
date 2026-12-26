#!/usr/bin/env node
// Deadline on the droplet for droplets that ci-on-do.mjs did not create (the W70 journey, snapshot builds, ad-hoc validation).
//
//   node droplet-guard.mjs install --droplet <id> --deadline-min <N>   install the on-droplet timer and the apollo-deadline-<epoch> tag
//   node droplet-guard.mjs extend  --droplet <id> --deadline-min <N>   move the deadline N minutes from now (job longer than planned)
//   node droplet-guard.mjs reap                                         destroy every droplet whose deadline tag has passed
//   node droplet-guard.mjs keep-awake -- <command...>                   run a command with the PC kept from idle-suspending
//
// Mechanism and limits: lib/deadline-guard.mjs. The full-scope token never reaches the droplet; an optional restricted token
// (DIGITALOCEAN_REAPER_TOKEN or the Brain memory in BRAIN_DO_REAPER_MEMORY_ID) lets the droplet delete itself.
import { spawnSync } from 'node:child_process'
import { api, destroyDroplet, doToken, dropletsWithDeadlineTag, log, reaperToken, sshContext, waitSsh } from './lib/do.mjs'
import { deadlineFromNow, deadlineTag, extendGuard, installGuard, keepAwake, parseDeadlineTag, reapExpired, systemdCalendar, verifyRestrictedToken } from './lib/deadline-guard.mjs'

const argv = process.argv.slice(2)
const cmd = argv[0]
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d }
const dropletInfo = async (id) => {
  const r = await api('GET', `/v2/droplets/${id}`); if (!r.ok) throw new Error(`droplet ${id}: HTTP ${r.status}`)
  const d = r.json.droplet; const ip = d.networks?.v4?.find((n) => n.type === 'public')?.ip_address
  if (!ip) throw new Error(`droplet ${id} has no public IPv4`)
  return { d, ip }
}

if (cmd === 'reap') {
  const done = await reapExpired({ list: dropletsWithDeadlineTag, destroy: destroyDroplet, log })
  log(`reaped ${done.length} expired droplet(s)`); process.exit(0)
}
if (cmd === 'keep-awake') {
  const sep = argv.indexOf('--'); if (sep < 0 || !argv[sep + 1]) { console.error('usage: keep-awake -- <command...>'); process.exit(2) }
  const a = keepAwake(); log(`keep-awake: ${a.mechanism}`)
  const r = spawnSync(argv[sep + 1], argv.slice(sep + 2), { stdio: 'inherit', shell: false }); a.release(); process.exit(r.status ?? 1)
}
if (cmd === 'install' || cmd === 'extend') {
  const id = opt('droplet'); const minutes = Number(opt('deadline-min'))
  if (!id || !Number.isFinite(minutes) || minutes <= 0) { console.error(`usage: ${cmd} --droplet <id> --deadline-min <N>`); process.exit(2) }
  const { d, ip } = await dropletInfo(id)
  const epoch = deadlineFromNow(minutes); const tag = deadlineTag(epoch)
  const ssh = sshContext(ip); await waitSsh(ssh, { timeoutMs: 60_000 })
  let result
  if (cmd === 'install') {
    const restricted = await reaperToken(); let selfDelete = ''
    if (restricted) { const v = await verifyRestrictedToken(restricted, await doToken()); if (v.ok) selfDelete = restricted; else log(`reaper token not used: ${v.reason}`) }
    result = installGuard(ssh, epoch, { reaperToken: selfDelete })
  } else result = extendGuard(ssh, epoch)
  // Replace the old deadline tag (if any) by the new one so the PC-side reaper reads the same deadline the droplet holds.
  const t = await api('POST', '/v2/tags', { name: tag }); if (!t.ok && t.status !== 422) throw new Error(`create tag: HTTP ${t.status}`)
  const put = await api('POST', `/v2/tags/${tag}/resources`, { resources: [{ resource_id: String(d.id), resource_type: 'droplet' }] }); if (!put.ok) throw new Error(`tag droplet: HTTP ${put.status}`)
  for (const old of (d.tags ?? [])) if (parseDeadlineTag([old]) !== null && old !== tag) await api('DELETE', `/v2/tags/${old}/resources`, { resources: [{ resource_id: String(d.id), resource_type: 'droplet' }] })
  log(`droplet ${d.id} (${d.name}) deadline ${systemdCalendar(epoch)} (${minutes} min): ${result.selfDelete ? 'self-delete + power off' : 'power off only'}; tag ${tag}`)
  process.exit(0)
}
console.error(usageText()); process.exit(2)
function usageText() { return 'usage: droplet-guard.mjs install|extend --droplet <id> --deadline-min <N> | reap | keep-awake -- <command...>' }
