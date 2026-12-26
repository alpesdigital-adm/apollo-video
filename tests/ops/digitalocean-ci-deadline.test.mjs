import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEADLINE_TAG_PREFIX, deadlineFromNow, deadlineTag, guardScript, guardTimer, installCommand, installGuard, keepAwake, parseDeadlineTag, reapExpired, selectExpired, systemdCalendar, verifyRestrictedToken } from '../../scripts/ops/digitalocean-ci/lib/deadline-guard.mjs'

const NOW = 1_800_000_000

test('the deadline tag round-trips and only apollo-deadline-<epoch> tags are read', () => {
  assert.equal(deadlineTag(NOW + 0.7), `${DEADLINE_TAG_PREFIX}${NOW}`)
  assert.equal(parseDeadlineTag(['apollo-ci', deadlineTag(NOW)]), NOW)
  assert.equal(parseDeadlineTag(['apollo-ci', 'apollo-deadline-soon', 'apollo-deadline-12']), null)
  assert.equal(deadlineFromNow(90, NOW * 1000), NOW + 5400)
})

test('the reaper selects only droplets it marked, and only past their deadline', () => {
  const droplets = [
    { id: 1, name: 'late', tags: ['apollo-ci', deadlineTag(NOW - 600)] },
    { id: 2, name: 'in-time', tags: ['apollo-ci', deadlineTag(NOW + 600)] },
    { id: 3, name: 'unmarked-old-droplet', tags: ['apollo-ci'] },
    { id: 4, name: 'someone-else', tags: [] },
  ]
  assert.deepEqual(selectExpired(droplets, NOW).map((d) => [d.id, d.overdueSec]), [[1, 600]])
})

test('reapExpired destroys each expired droplet through the injected destroy and reports it', async () => {
  const destroyed = []; const lines = []
  const done = await reapExpired({ list: async () => [{ id: 7, name: 'x', tags: [deadlineTag(NOW - 60)] }, { id: 8, name: 'y', tags: [deadlineTag(NOW + 60)] }], destroy: async (id) => destroyed.push(id), log: (m) => lines.push(m) }, NOW)
  assert.deepEqual(destroyed, [7]); assert.equal(done.length, 1); assert.match(lines[0], /destroying x \(7\)/)
})

test('systemd calendar is an absolute UTC instant, and the timer survives a reboot after the deadline', () => {
  assert.equal(systemdCalendar(1_800_000_000), '2027-01-15 08:00:00 UTC')
  const timer = guardTimer(1_800_000_000)
  assert.match(timer, /^OnCalendar=2027-01-15 08:00:00 UTC$/m)
  assert.match(timer, /^Persistent=true$/m)
  assert.match(timer, /^OnBootSec=3min$/m)
  assert.match(timer, /^WantedBy=timers\.target$/m)
})

test('the install command carries the scripts and the deadline but never a token; the token goes in on stdin into tmpfs', () => {
  const cmd = installCommand(NOW)
  assert.doesNotMatch(cmd, /dop_v1_/)
  assert.match(cmd, /\/run\/apollo-reaper-token/); assert.match(cmd, /chmod 0400/)
  assert.match(cmd, /systemctl enable --now apollo-deadline\.timer/)
  assert.ok(cmd.includes(`echo ${NOW} > /etc/apollo-deadline`))
  const decoded = [...cmd.matchAll(/echo ([A-Za-z0-9+/=]{40,}) \| base64 -d/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8')).join('\n')
  assert.ok(decoded.includes(guardScript().slice(0, 200)))
})

test('installGuard sends the token on stdin only, and reports whether the droplet can delete itself', () => {
  const seen = []
  const ssh = { run: (command, o) => { seen.push({ command, input: o.input }); return { code: 0, stdout: `${o.input.trim() ? 'token-installed' : 'no-token'}\nguard-installed\n`, stderr: '' } } }
  const a = installGuard(ssh, NOW, { reaperToken: 'dop_v1_' + 'a'.repeat(64) })
  const b = installGuard(ssh, NOW)
  assert.equal(a.selfDelete, true); assert.equal(b.selfDelete, false)
  assert.ok(seen.every((s) => !s.command.includes('dop_v1_')))
  assert.equal(seen[0].input.trim(), 'dop_v1_' + 'a'.repeat(64)); assert.equal(seen[1].input.trim(), '')
  assert.throws(() => installGuard({ run: () => ({ code: 1, stdout: '', stderr: 'boom' }) }, NOW), /could not install the droplet deadline/)
})

test('a reaper token that can read the account, equals the full token or is invalid is refused', async () => {
  const f = (status) => async () => ({ ok: status >= 200 && status < 300, status })
  assert.equal((await verifyRestrictedToken('t', 'full', f(200))).ok, false)
  assert.match((await verifyRestrictedToken('t', 'full', f(200))).reason, /broad scope/)
  assert.match((await verifyRestrictedToken('same', 'same', f(403))).reason, /full-scope/)
  assert.match((await verifyRestrictedToken('t', 'full', f(401))).reason, /invalid or revoked/)
  assert.equal((await verifyRestrictedToken('t', 'full', f(403))).ok, true)
  assert.equal((await verifyRestrictedToken('', 'full', f(403))).ok, false)
})

test('keepAwake: Windows holds SetThreadExecutionState bound to this pid and releases it; Linux uses systemd-inhibit', () => {
  const calls = []
  const stub = (bin, args) => { calls.push({ bin, args }); return { on() {}, kill() { calls.push({ killed: bin }) } } }
  const w = keepAwake({ platform: 'win32', spawnImpl: stub, pid: 4242 }); w.release()
  assert.equal(calls[0].bin, 'powershell.exe')
  assert.ok(calls[0].args.includes('-EncodedCommand'))
  const ps = Buffer.from(calls[0].args.at(-1), 'base64').toString('utf16le')
  assert.match(ps, /SetThreadExecutionState\(2147483649\)/); assert.match(ps, /Get-Process -Id 4242/); assert.match(ps, /SetThreadExecutionState\(2147483648\)/)
  assert.deepEqual(calls[1], { killed: 'powershell.exe' })
  const l = keepAwake({ platform: 'linux', spawnImpl: stub, pid: 7 }); l.release()
  assert.equal(calls[2].bin, 'systemd-inhibit'); assert.ok(calls[2].args.includes('--what=idle:sleep'))
})

// The droplet script itself, run for real against stubs (curl, systemctl) in a temp dir.
function runGuard({ deadline, nowOffset = 0, token, curlCodes = [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'apollo-deadline-test-'))
  const stub = (name, body) => { const p = join(dir, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755) }
  const codes = curlCodes.join(' ')
  stub('curl', `echo "curl $*" >> "${dir}/calls"\ncase "$*" in *metadata*) echo 4242424; exit 0;; esac\nn=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/n"\necho "${codes}" | cut -d' ' -f$n`)
  stub('systemctl', `echo "systemctl $*" >> "${dir}/calls"`)
  stub('shutdown', `echo "shutdown $*" >> "${dir}/calls"`)
  writeFileSync(join(dir, 'deadline'), `${deadline}\n`)
  if (token) writeFileSync(join(dir, 'token'), token)
  const script = join(dir, 'guard.sh'); writeFileSync(script, guardScript()); chmodSync(script, 0o755)
  const r = spawnSync('bash', [script], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, APOLLO_DEADLINE_FILE: join(dir, 'deadline'), APOLLO_DEADLINE_TOKEN_FILE: join(dir, 'token'), APOLLO_DEADLINE_LOG: join(dir, 'log'), APOLLO_DEADLINE_WAIT: '0' } })
  const read = (n) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), 'utf8') : '')
  return { status: r.status, stderr: r.stderr, calls: read('calls'), log: read('log') }
}

test('droplet script: before the deadline nothing happens', () => {
  const r = runGuard({ deadline: Math.floor(Date.now() / 1000) + 3600 })
  assert.equal(r.status, 0); assert.equal(r.calls, ''); assert.equal(r.log, '')
})
test('droplet script: past the deadline with no token it powers off and says billing continues', () => {
  const r = runGuard({ deadline: Math.floor(Date.now() / 1000) - 5 })
  assert.equal(r.status, 0); assert.match(r.calls, /systemctl poweroff/); assert.doesNotMatch(r.calls, /DELETE/)
  assert.match(r.log, /power-off only \(billing continues/)
})
test('droplet script: past the deadline with a restricted token it deletes itself by id, then powers off', () => {
  const r = runGuard({ deadline: Math.floor(Date.now() / 1000) - 5, token: 'dop_v1_restricted', curlCodes: ['204'] })
  assert.match(r.calls, /-X DELETE -H Authorization: Bearer dop_v1_restricted https:\/\/api\.digitalocean\.com\/v2\/droplets\/4242424/)
  assert.match(r.calls, /systemctl poweroff/); assert.match(r.log, /attempt 1 -> HTTP 204/)
})
test('droplet script: a failing delete is retried three times and the droplet still powers off', () => {
  const r = runGuard({ deadline: Math.floor(Date.now() / 1000) - 5, token: 'dop_v1_restricted', curlCodes: ['500', '500', '500'] })
  assert.equal((r.calls.match(/-X DELETE/g) ?? []).length, 3); assert.match(r.calls, /systemctl poweroff/)
})

test('ci-on-do creates the droplet with the deadline tag, installs the guard before using it, and keeps the PC awake', () => {
  const src = readFileSync(new URL('../../scripts/ops/digitalocean-ci/ci-on-do.mjs', import.meta.url), 'utf8')
  assert.match(src, /extraTags: \[deadlineTag\(deadlineEpoch\)\]/)
  assert.ok(src.indexOf('installGuard(ssh') > src.indexOf('waitSsh(ssh)') && src.indexOf('installGuard(ssh') < src.indexOf("ssh.upload(HERE"))
  assert.match(src, /keepAwake\(\)/); assert.match(src, /awake\.release\(\)/)
})
