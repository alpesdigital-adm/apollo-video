import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LIMITS, dropletCostUsd, dumpsToRotate, evaluateSample } from '../../scripts/ops/digitalocean-prod/lib/thresholds.mjs'
import { buildSecretsEnv, generateAppSecrets, parseArgs, parseEnvLines } from '../../scripts/ops/digitalocean-prod/lib/prod.mjs'

const base = { ts: '2026-12-25T12:00:00Z', cpuBusyPct: 10, stealPct: 0, iowaitPct: 1, load1: 0.5, cpus: 4, memAvailableMb: 9000, swapUsedMb: 0, oomRecent: 0, pgConnections: 5, pgMaxConnections: 200, healthCode: 200, healthMs: 40 }

test('a healthy sample passes', () => assert.deepEqual(evaluateSample(base), []))

test('a missing or unreadable sample or metric is a breach, never a pass', () => {
  assert.equal(evaluateSample(null).length, 1)
  const { memAvailableMb: _omit, ...partial } = base
  assert.match(evaluateSample(partial)[0], /memAvailableMb missing/)
})

test('single-sample limits: cpu 70, steal 10, load/cpu 0.75, memory 2 GiB, OOM', () => {
  assert.equal(evaluateSample({ ...base, cpuBusyPct: 70 }).length, 1)
  assert.equal(evaluateSample({ ...base, stealPct: 10 }).length, 1)
  assert.equal(evaluateSample({ ...base, load1: 3 }).length, 1)
  assert.equal(evaluateSample({ ...base, memAvailableMb: 2047 }).length, 1)
  assert.equal(evaluateSample({ ...base, oomRecent: 1 }).length, 1)
  assert.equal(evaluateSample({ ...base, cpuBusyPct: 69, stealPct: 9.9, load1: 2.9, memAvailableMb: 2048 }).length, 0)
})

test('sustained cpu >= 50% for 30 s trips, shorter does not', () => {
  const at = (s, cpu) => ({ ...base, ts: new Date(Date.parse(base.ts) + s * 1000).toISOString(), cpuBusyPct: cpu })
  const hot = [at(0, 55), at(10, 55), at(20, 55)]
  assert.equal(evaluateSample(at(30, 55), hot).length, 1)
  assert.equal(evaluateSample(at(20, 55), [at(0, 55), at(10, 55)]).length, 0)
  assert.equal(evaluateSample(at(30, 55), [at(0, 55), at(10, 20), at(20, 55)]).length, 0)
})

test('postgres connections above 50% of max and unhealthy application block', () => {
  assert.equal(evaluateSample({ ...base, pgConnections: 101 }).length, 1)
  assert.equal(evaluateSample({ ...base, pgConnections: 100 }).length, 0)
  assert.equal(evaluateSample({ ...base, pgMaxConnections: undefined }).length, 1)
  assert.equal(evaluateSample({ ...base, healthCode: 500 }).length, 1)
  assert.equal(evaluateSample({ ...base, healthMs: LIMITS.healthLatencyMs + 1 }).length, 1)
  assert.equal(evaluateSample({ ...base, pgConnections: null, healthCode: null }).length, 0)
})

test('droplet cost is hourly price times lifetime', () => {
  assert.equal(dropletCostUsd(0.18762, 0, 3_600_000), 0.1876)
  assert.equal(dropletCostUsd(0.18762, 0, 1_800_000), 0.0938)
})

test('dump rotation keeps the 3 newest and never lists foreign files', () => {
  const names = ['apollo_v2-20261225T100000Z.dump', 'apollo_v2-20261226T100000Z.dump', 'apollo_v2-20261227T100000Z.dump', 'apollo_v2-20261228T100000Z.dump', 'notes.txt', 'apollo_v2-20261225T100000Z.dump.sha256', 'manual-backup.dump']
  assert.deepEqual(dumpsToRotate(names), ['apollo_v2-20261225T100000Z.dump'])
  assert.deepEqual(dumpsToRotate(names.slice(0, 3)), [])
})

test('generated secrets are random, complete and produce a scrypt hash in the UI format', () => {
  const a = generateAppSecrets(); const b = generateAppSecrets()
  assert.notEqual(a.get('POSTGRES_PASSWORD'), b.get('POSTGRES_PASSWORD'))
  assert.match(a.get('APOLLO_UI_PASSWORD_HASH'), /^scrypt\$[A-Za-z0-9_-]+\$[0-9a-f]{64}$/)
  assert.ok(a.get('UI_LOGIN_PASSWORD').length >= 12)
  assert.equal(Buffer.from(a.get('APOLLO_PROTECTED_PAYLOAD_KEY'), 'base64url').length, 32)
})

test('the droplet secrets file carries the services secrets, not the human login password, and survives a round trip', () => {
  const stored = parseEnvLines([...generateAppSecrets()].map(([k, v]) => `${k}=${v}`).join('\n'))
  const env = buildSecretsEnv(stored)
  assert.doesNotMatch(env, /UI_LOGIN_PASSWORD/)
  const back = parseEnvLines(env)
  assert.equal(back.get('APOLLO_UI_PASSWORD_HASH'), stored.get('APOLLO_UI_PASSWORD_HASH'))
  assert.match(back.get('V2_DATABASE_URL'), /^postgresql:\/\/apollo:[0-9a-f]+@127\.0\.0\.1:5432\/apollo_v2\?/)
  assert.throws(() => buildSecretsEnv(new Map()), /missing in the Brain/)
})

test('argument parser rejects unknown options', () => {
  assert.deepEqual(parseArgs(['--sha', 'abc', '--keep-on-failure'], { sha: 'val', 'keep-on-failure': 'bool' }), { _: [], sha: 'abc', 'keep-on-failure': true })
  assert.throws(() => parseArgs(['--nope'], { sha: 'val' }), /unknown option/)
})
