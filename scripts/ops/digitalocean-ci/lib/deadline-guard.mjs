// Deadline measured ON THE DROPLET, plus a keep-awake for the owner's machine.
//
// Why: twice a droplet stayed up for 8-11 h because the notebook that ran the orchestrating script went to sleep while the script was
// waiting; the script's own `finally` (destroy) never ran. A deadline kept only by the PC cannot protect against the PC sleeping.
//
// What this module gives (pure builders are exported so tests can assert them without a droplet):
//   1. keepAwake()            - the PC does not idle-suspend while the owning process lives (Windows: SetThreadExecutionState held by a
//                               child that dies with its parent; elsewhere: systemd-inhibit when available). It cannot beat a lid-close
//                               action or a battery-critical sleep; that is why the droplet carries its own deadline.
//   2. installGuard()         - a systemd timer ON the droplet (OnCalendar = absolute deadline, Persistent=true, plus OnBootSec so a reboot after
//                               the deadline still acts). At the deadline the droplet (a) deletes itself through the DigitalOcean API when
//                               the owner supplied a RESTRICTED token (droplet-delete scope only), then (b) always powers off. Power-off stops
//                               CPU/IO; it does NOT stop billing (DigitalOcean bills a powered-off droplet until it is destroyed): only the
//                               self-delete, or the PC reaper below, stops the money.
//   3. deadline tag           - every guarded droplet carries `apollo-deadline-<epoch>`; reapExpired() (run at the start of ci-on-do.mjs and
//                               by `droplet-guard.mjs reap`) destroys any droplet whose deadline has passed, so the first thing the PC does
//                               when it wakes is to stop the bill.
//
// The full-scope API token is NEVER sent to a droplet (AGENTS.md / runbooks). A DigitalOcean token cannot be minted through the API
// (only in the control panel), so the restricted token is something the owner creates once and stores in the Brain; without it the droplet
// side degrades to power-off and the reaper tag.
import { spawn } from 'node:child_process'

export const DEADLINE_TAG_PREFIX = 'apollo-deadline-'
export const GUARD_MARGIN_MIN = 20

export const deadlineTag = (epochSec) => `${DEADLINE_TAG_PREFIX}${Math.floor(epochSec)}`
export function parseDeadlineTag(tags = []) {
  for (const t of tags) { const m = String(t).match(/^apollo-deadline-(\d{9,11})$/); if (m) return Number(m[1]) }
  return null
}
/** Droplets that carry a deadline tag already in the past (without the tag a droplet is never selected: the reaper only touches what it marked). */
export function selectExpired(droplets, nowEpochSec = Math.floor(Date.now() / 1000)) {
  return droplets.map((d) => ({ d, deadline: parseDeadlineTag(d.tags) })).filter((x) => x.deadline !== null && x.deadline < nowEpochSec).map((x) => ({ id: x.d.id, name: x.d.name, deadline: x.deadline, overdueSec: nowEpochSec - x.deadline }))
}
export const deadlineFromNow = (minutes, nowMs = Date.now()) => Math.floor(nowMs / 1000) + Math.ceil(minutes * 60)

/** UTC calendar string systemd accepts: "2026-12-26 18:00:00 UTC". */
export const systemdCalendar = (epochSec) => `${new Date(epochSec * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`

/** The script that runs on the droplet at the deadline. Idempotent: before the deadline it exits 0, so OnBootSec can fire it safely. */
export function guardScript() {
  return `#!/bin/bash
# apollo-deadline: runs on the droplet when its deadline has passed. Self-delete if a restricted token was provided, then power off.
# The APOLLO_DEADLINE_* variables exist only so the test can run this very script against stubs; on a droplet the defaults apply.
set -u
FILE=\${APOLLO_DEADLINE_FILE:-/etc/apollo-deadline}
TOKEN_FILE=\${APOLLO_DEADLINE_TOKEN_FILE:-/run/apollo-reaper-token}
LOG=\${APOLLO_DEADLINE_LOG:-/var/log/apollo-deadline.log}
WAIT=\${APOLLO_DEADLINE_WAIT:-60}
now=$(date +%s)
deadline=$(cat "$FILE" 2>/dev/null || echo 0)
if [ "$deadline" -le 0 ] || [ "$now" -lt "$deadline" ]; then exit 0; fi
echo "$(date -u +%FT%TZ) deadline $deadline passed (now $now)" >> "$LOG"
id=$(curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/id 2>/dev/null || true)
if [ -n "$id" ] && [ -r "$TOKEN_FILE" ]; then
  for attempt in 1 2 3; do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 -X DELETE -H "Authorization: Bearer $(cat "$TOKEN_FILE")" "https://api.digitalocean.com/v2/droplets/$id" || echo 000)
    echo "$(date -u +%FT%TZ) self-delete droplet $id attempt $attempt -> HTTP $code" >> "$LOG"
    if [ "$code" = 204 ] || [ "$code" = 404 ]; then sleep "$WAIT"; break; fi
    sleep "$WAIT"
  done
else
  echo "$(date -u +%FT%TZ) no restricted token on this droplet: power-off only (billing continues until it is destroyed)" >> "$LOG"
fi
systemctl poweroff || shutdown -P now
`
}
export const guardService = () => `[Unit]
Description=Apollo droplet deadline (self-delete when a restricted token exists, then power off)
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/apollo-deadline.sh
`
export const guardTimer = (epochSec) => `[Unit]
Description=Apollo droplet deadline ${new Date(epochSec * 1000).toISOString()}
[Timer]
OnCalendar=${systemdCalendar(epochSec)}
OnBootSec=3min
Persistent=true
AccuracySec=1s
Unit=apollo-deadline.service
[Install]
WantedBy=timers.target
`
/** The install command (runs as root on the droplet). The restricted token, if any, is NOT here: it travels on ssh stdin into tmpfs. */
export function installCommand(epochSec) {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
  return [
    'set -e',
    `echo ${b64(guardScript())} | base64 -d > /usr/local/sbin/apollo-deadline.sh && chmod 0755 /usr/local/sbin/apollo-deadline.sh`,
    `echo ${b64(guardService())} | base64 -d > /etc/systemd/system/apollo-deadline.service`,
    `echo ${b64(guardTimer(epochSec))} | base64 -d > /etc/systemd/system/apollo-deadline.timer`,
    `echo ${Math.floor(epochSec)} > /etc/apollo-deadline`,
    // The token (stdin) goes to tmpfs with 0400, never to the disk image; a reboot loses it and the unit falls back to power-off.
    'umask 077; if IFS= read -r tok && [ -n "$tok" ]; then printf %s "$tok" > /run/apollo-reaper-token; chmod 0400 /run/apollo-reaper-token; echo token-installed; else rm -f /run/apollo-reaper-token; echo no-token; fi',
    'systemctl daemon-reload && systemctl enable --now apollo-deadline.timer',
    'systemctl is-active apollo-deadline.timer && systemctl list-timers apollo-deadline.timer --no-pager | sed -n 1,3p',
    'echo guard-installed',
  ].join('\n')
}
/** Moves the deadline (a longer job): rewrites the epoch and the timer. */
export const extendCommand = (epochSec) => [
  'set -e',
  `echo ${Math.floor(epochSec)} > /etc/apollo-deadline`,
  `echo ${Buffer.from(guardTimer(epochSec), 'utf8').toString('base64')} | base64 -d > /etc/systemd/system/apollo-deadline.timer`,
  'systemctl daemon-reload && systemctl restart apollo-deadline.timer && systemctl is-active apollo-deadline.timer',
  'echo guard-extended',
].join('\n')

/** A restricted token is refused if it can read the account (that is a broad scope) or equals the full token. */
export async function verifyRestrictedToken(token, fullToken, fetchImpl = fetch) {
  if (!token) return { ok: false, reason: 'none' }
  if (token === fullToken) return { ok: false, reason: 'the reaper token is the full-scope token; refusing to put it on a droplet' }
  const r = await fetchImpl('https://api.digitalocean.com/v2/account', { headers: { Authorization: `Bearer ${token}` } })
  if (r.ok) return { ok: false, reason: 'the reaper token can read the account (broad scope); refusing to put it on a droplet' }
  if (r.status !== 401 && r.status !== 403) return { ok: false, reason: `unexpected HTTP ${r.status} probing the reaper token` }
  if (r.status === 401) return { ok: false, reason: 'the reaper token is invalid or revoked (HTTP 401)' }
  return { ok: true }
}

/** Installs the guard over ssh. `reaperToken` is optional (restricted scope). Returns what the droplet reported. */
export function installGuard(ssh, epochSec, { reaperToken = '' } = {}) {
  const r = ssh.run(installCommand(epochSec), { input: `${reaperToken}\n`, timeoutMs: 60_000 })
  const out = r.stdout
  if (r.code !== 0 || !out.includes('guard-installed')) throw new Error(`could not install the droplet deadline: ${r.stderr.trim().slice(-300) || out.slice(-300)}`)
  return { epochSec, calendar: systemdCalendar(epochSec), selfDelete: out.includes('token-installed'), raw: out.trim() }
}
export function extendGuard(ssh, epochSec) {
  const r = ssh.run(extendCommand(epochSec), { timeoutMs: 30_000 })
  if (r.code !== 0 || !r.stdout.includes('guard-extended')) throw new Error(`could not extend the droplet deadline: ${r.stderr.trim().slice(-300)}`)
  return { epochSec, calendar: systemdCalendar(epochSec) }
}

/** Destroys every droplet whose deadline tag has passed. `deps` = { listByTagPrefix, destroy, log }. Returns the destroyed list. */
export async function reapExpired(deps, nowEpochSec = Math.floor(Date.now() / 1000)) {
  const expired = selectExpired(await deps.list(), nowEpochSec)
  const done = []
  for (const e of expired) { deps.log(`deadline passed ${Math.round(e.overdueSec / 60)} min ago: destroying ${e.name} (${e.id})`); await deps.destroy(e.id); done.push(e) }
  return done
}

/** Keeps the PC from idle-suspending while this process lives. Returns release(). Never throws: reports what it could and could not do. */
export function keepAwake({ platform = process.platform, spawnImpl = spawn, pid = process.pid } = {}) {
  if (platform === 'win32') {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, set by a thread that keeps living; the child leaves when its parent is gone (no orphan holding the PC awake).
    const ps = `$ErrorActionPreference='Stop'; Add-Type -Name P -Namespace W -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; ` +
      `while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { [void][W.P]::SetThreadExecutionState(2147483649); Start-Sleep -Seconds 20 }; [void][W.P]::SetThreadExecutionState(2147483648)`
    // -EncodedCommand (UTF-16LE base64) avoids every quoting problem between Node, the Windows command line and PowerShell.
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    return { mechanism: 'SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED) in a child powershell bound to this pid', release: () => { try { child.kill() } catch { /* already gone */ } } }
  }
  const child = spawnImpl('systemd-inhibit', ['--what=idle:sleep', '--who=apollo', '--why=droplet run in progress', '--mode=block', 'sh', '-c', `while kill -0 ${pid} 2>/dev/null; do sleep 20; done`], { stdio: 'ignore' })
  child.on('error', () => {})
  return { mechanism: 'systemd-inhibit idle:sleep bound to this pid', release: () => { try { child.kill() } catch { /* already gone */ } } }
}
