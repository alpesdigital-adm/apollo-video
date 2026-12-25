#!/usr/bin/env node
// Executes the jobs of the repository's own GitHub Actions workflows on this (disposable DigitalOcean) host, step by step,
// with the same commands, the same environment and the same ordering the GitHub runner uses. The workflow files are read from
// the checked-out SHA, so a change to a step is picked up without touching this file.
//
//   node run-workflow.mjs --sha <sha> --run-id <n> --out <dir> [--jobs a,b] [--fail-fast] [--budget-min N] [--timeout-factor F]
//
// Supported subset (anything else fails the step loudly with "unsupported", it is never skipped silently):
//   - `run` steps: `bash -e {0}` (GitHub's default shell), `shell: bash` => `bash --noprofile --norc -eo pipefail {0}`.
//   - `if`: always(), !cancelled(), success(), failure(), cancelled(), steps.<id>.conclusion|outcome, ==, !=, &&, ||, !.
//   - `${{ github.{sha,run_id,run_attempt,workflow,ref} }}`, `${{ runner.temp }}`, `${{ env.X }}`.
//   - $GITHUB_ENV / $GITHUB_PATH / $GITHUB_OUTPUT / $GITHUB_STEP_SUMMARY file commands.
//   - `timeout-minutes` (step and job), `continue-on-error`, `working-directory`, step/job `env`, job `services`.
//   - actions/checkout (fresh shallow fetch of the SHA), actions/setup-node (selects /opt/apollo/node/<major>),
//     actions/upload-artifact (copies the paths into <out>/artifacts/<name>).
// Not reproduced: the Azure-hosted runner image itself (see docs/runbooks/DIGITALOCEAN-CI.md), GitHub-side artifact storage,
// concurrency groups, `pull_request` merge refs.
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(process.env.APOLLO_CI_TOOLS_DIR ? path.join(process.env.APOLLO_CI_TOOLS_DIR, 'x.js') : import.meta.url)
const YAML = require('yaml')

// ---------------------------------------------------------------------------------------------------------------- arguments
const argv = process.argv.slice(2)
const arg = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback }
const flag = (name) => argv.includes(`--${name}`)
const SHA = arg('sha')
const RUN_ID = arg('run-id', String(Math.floor(Date.now() / 1000)))
const OUT = path.resolve(arg('out', '.'))
const REPO = arg('repo', 'alpesdigital-adm/apollo-video')
const REF = arg('ref', 'refs/heads/main')
const WORK_ROOT = path.resolve(arg('work-root', '/opt/apollo/ci-work'))
const FAIL_FAST = flag('fail-fast')
const BUDGET_MIN = Number(arg('budget-min', '240'))
const TIMEOUT_FACTOR = Number(arg('timeout-factor', '1'))
const JOB_FILTER = (arg('jobs', '') || '').split(',').filter(Boolean)
const NODE_ROOT = arg('node-root', '/opt/apollo/node')
const GIT_TOKEN = process.env.APOLLO_CI_GIT_TOKEN || ''
delete process.env.APOLLO_CI_GIT_TOKEN
if (!/^[0-9a-f]{40}$/.test(SHA ?? '')) { console.error('--sha must be a full 40-hex commit'); process.exit(2) }

// The five jobs, in the order of the task: the workflow file at the SHA is the source of truth for everything inside them.
const JOBS = [
  { workflow: 'ci.yml', job: 'quality' },
  { workflow: 'ci.yml', job: 'perception' },
  { workflow: 'dashboard-runtime-ci.yml', job: 'dashboard-runtime' },
  { workflow: 'library-ci.yml', job: 'library' },
  { workflow: 'ci.yml', job: 'local-infrastructure' },
]

fs.mkdirSync(OUT, { recursive: true })
const startedAt = Date.now()
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = (cmd, opts = {}) => spawnSync('bash', ['-c', cmd], { encoding: 'utf8', ...opts })
let cancelled = false
let currentChild = null
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { cancelled = true; if (currentChild?.pid) killGroup(currentChild.pid) })

// ---------------------------------------------------------------------------------------------------------------- monitor
// Light sampling of /proc every 10 s, no child process: host CPU busy, steal, iowait, load1, available memory, swap used.
const samples = []
let lastCpu = null
function cpuTimes() {
  const f = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number)
  const [user, nice, system, idle, iowait, irq, softirq, steal] = f
  return { total: f.slice(0, 8).reduce((a, b) => a + b, 0), idle: idle + iowait, iowait, steal }
}
function sample(tag) {
  const now = cpuTimes(); const mem = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n').filter(Boolean).map((l) => { const [k, v] = l.split(':'); return [k, parseInt(v, 10)] }))
  let row = null
  if (lastCpu) {
    const dt = now.total - lastCpu.total || 1
    row = { t: new Date().toISOString(), tag, busyPct: +(100 * (1 - (now.idle - lastCpu.idle) / dt)).toFixed(1), stealPct: +(100 * (now.steal - lastCpu.steal) / dt).toFixed(1),
      iowaitPct: +(100 * (now.iowait - lastCpu.iowait) / dt).toFixed(1), load1: Number(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
      memAvailMiB: Math.round(mem.MemAvailable / 1024), swapUsedMiB: Math.round((mem.SwapTotal - mem.SwapFree) / 1024) }
    samples.push(row); fs.appendFileSync(path.join(OUT, 'monitor.jsonl'), JSON.stringify(row) + '\n')
  }
  lastCpu = now
  return row
}
let monitorTag = 'idle'
const monitor = setInterval(() => { try { sample(monitorTag) } catch { /* the monitor must never break the run */ } }, 10_000)
monitor.unref()
const monitorSummary = () => samples.length ? {
  samples: samples.length, busyPctMax: Math.max(...samples.map((s) => s.busyPct)), busyPctAvg: +(samples.reduce((a, s) => a + s.busyPct, 0) / samples.length).toFixed(1),
  stealPctMax: Math.max(...samples.map((s) => s.stealPct)), iowaitPctMax: Math.max(...samples.map((s) => s.iowaitPct)), load1Max: Math.max(...samples.map((s) => s.load1)),
  memAvailMiBMin: Math.min(...samples.map((s) => s.memAvailMiB)), swapUsedMiBMax: Math.max(...samples.map((s) => s.swapUsedMiB)),
} : null

// ---------------------------------------------------------------------------------------------------------------- processes
function killGroup(pid, grace = 5000) {
  try { process.kill(-pid, 'SIGTERM') } catch { /* gone */ }
  const t = setTimeout(() => { try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } }, grace); t.unref()
}
const ancestors = () => { const set = new Set([process.pid]); let p = process.ppid; while (p > 1 && !set.has(p)) { set.add(p); try { p = Number(fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ')[1].split(' ')[1]) } catch { break } } return set }
// Every process the run started carries APOLLO_CI_RUN_TAG in its environment (also the daemonised ones that left the step's group).
function runProcesses(tag) {
  const mine = ancestors(); const found = []
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || mine.has(Number(name))) continue
    try { if (fs.readFileSync(`/proc/${name}/environ`, 'latin1').split('\0').includes(`APOLLO_CI_RUN_TAG=${tag}`)) found.push(Number(name)) } catch { /* not ours or gone */ }
  }
  return found
}
async function reapRunProcesses(tag) {
  const killed = []
  for (let round = 0; round < 3; round += 1) {
    const pids = runProcesses(tag); if (!pids.length) break
    for (const pid of pids) { killed.push(pid); try { process.kill(pid, round === 0 ? 'SIGTERM' : 'SIGKILL') } catch { /* gone */ } }
    await sleep(round === 0 ? 4000 : 1500)
  }
  return { killed: [...new Set(killed)], remaining: runProcesses(tag) }
}

// ---------------------------------------------------------------------------------------------------------------- expressions
function lookup(ctx, dotted) {
  let v = ctx; for (const part of dotted.split('.')) { if (v == null) return ''; v = v[part] }
  return v == null ? '' : String(v)
}
function interp(text, ctx) {
  if (typeof text !== 'string') return text
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const e = expr.trim()
    if (!/^(github|runner|env)\.[A-Za-z_][\w.-]*$/.test(e)) throw new Error(`unsupported expression: \${{ ${e} }}`)
    return lookup(ctx, e)
  })
}
function evalIf(raw, state) {
  if (raw == null) return state.ok || !state.failFast ? true : false
  let e = String(raw).trim(); const m = e.match(/^\$\{\{([\s\S]*)\}\}$/); if (m) e = m[1].trim()
  const literals = []
  e = e.replace(/'([^']*)'/g, (_, s) => { literals.push(s); return `__L${literals.length - 1}__` })
  e = e.replace(/steps\.([\w-]+)\.(conclusion|outcome)/g, (_, id, k) => `S(${JSON.stringify(id)},${JSON.stringify(k)})`)
    .replace(/\balways\(\)/g, 'true').replace(/\bcancelled\(\)/g, 'C()').replace(/\bsuccess\(\)/g, 'OK()').replace(/\bfailure\(\)/g, 'FAIL()')
  const probe = e.replace(/__L\d+__|\bS\("[^"]*","[^"]*"\)|\b(true|false|C|OK|FAIL)\b(\(\))?/g, '')
  if (/[A-Za-z_]/.test(probe)) throw new Error(`unsupported if expression: ${raw}`)
  e = e.replace(/__L(\d+)__/g, (_, i) => JSON.stringify(literals[Number(i)]))
  return Boolean(new Function('S', 'C', 'OK', 'FAIL', `return (${e})`)(
    (id, k) => state.steps[id]?.[k] ?? '', () => cancelled, () => state.ok && !cancelled, () => !state.ok))
}
const splitCommand = (s) => { const out = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m; while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]); return out }

// ---------------------------------------------------------------------------------------------------------------- file commands
function readEnvFile(file) {
  const result = {}; if (!fs.existsSync(file)) return result
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]; if (!line) continue
    const heredoc = line.match(/^([^=<]+)<<(.+)$/)
    if (heredoc) { const body = []; i += 1; while (i < lines.length && lines[i] !== heredoc[2]) { body.push(lines[i]); i += 1 } result[heredoc[1]] = body.join('\n'); continue }
    const eq = line.indexOf('='); if (eq > 0) result[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return result
}

// ---------------------------------------------------------------------------------------------------------------- docker helpers
const dockerOut = (args) => spawnSync('docker', args, { encoding: 'utf8' })
function dockerReset() {
  const ids = dockerOut(['ps', '-aq']).stdout.split('\n').filter(Boolean)
  if (ids.length) spawnSync('docker', ['rm', '-f', '-v', ...ids], { encoding: 'utf8' })
  const vols = dockerOut(['volume', 'ls', '-q']).stdout.split('\n').filter(Boolean)
  if (vols.length) spawnSync('docker', ['volume', 'rm', '-f', ...vols], { encoding: 'utf8' })
  const nets = dockerOut(['network', 'ls', '--format', '{{.Name}}']).stdout.split('\n').filter((n) => n && !['bridge', 'host', 'none'].includes(n))
  for (const n of nets) spawnSync('docker', ['network', 'rm', n], { encoding: 'utf8' })
  return { containers: dockerOut(['ps', '-aq']).stdout.split('\n').filter(Boolean).length, volumes: dockerOut(['volume', 'ls', '-q']).stdout.split('\n').filter(Boolean).length,
    networks: dockerOut(['network', 'ls', '--format', '{{.Name}}']).stdout.split('\n').filter((n) => n && !['bridge', 'host', 'none'].includes(n)).length }
}
async function startServices(job, jobKey) {
  const started = []
  for (const [name, svc] of Object.entries(job.services ?? {})) {
    const container = `ci-${jobKey}-${name}`
    const args = ['run', '-d', '--name', container]
    for (const [k, v] of Object.entries(svc.env ?? {})) args.push('-e', `${k}=${v}`)
    for (const p of svc.ports ?? []) { const [h, c] = String(p).split(':'); args.push('-p', `127.0.0.1:${h}:${c ?? h}`) }
    args.push(...splitCommand(String(svc.options ?? '').replace(/\n/g, ' ')), svc.image)
    const r = dockerOut(args); if (r.status !== 0) throw new Error(`service ${name} failed to start: ${r.stderr}`)
    started.push(container)
    const interval = 10_000; let healthy = false
    for (let i = 0; i < 40 && !healthy; i += 1) {
      const status = dockerOut(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', container]).stdout.trim()
      if (status === 'healthy' || status === 'none') { healthy = true; break }
      await sleep(Math.min(interval, 2000))
    }
    if (!healthy) throw new Error(`service ${name} did not become healthy`)
  }
  return started
}

// ---------------------------------------------------------------------------------------------------------------- actions
function checkout(ws) {
  fs.rmSync(ws, { recursive: true, force: true }); fs.mkdirSync(ws, { recursive: true })
  const url = `https://github.com/${REPO}.git`
  const env = { ...cleanBase(), GIT_TERMINAL_PROMPT: '0' }
  if (GIT_TOKEN) {
    // The token reaches git only through the environment of these two commands (never an argument, never a file).
    env.GIT_CONFIG_COUNT = '1'; env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader'
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${GIT_TOKEN}`).toString('base64')}`
  }
  const run = (args) => { const r = spawnSync('git', args, { cwd: ws, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').replace(GIT_TOKEN || '\u0000', '<token>').slice(-400)}`); return r.stdout }
  run(['init', '-q']); run(['remote', 'add', 'origin', url])
  run(['fetch', '--no-tags', '--prune', '--depth=1', 'origin', SHA]); run(['checkout', '-q', '--detach', 'FETCH_HEAD'])
  const head = run(['rev-parse', 'HEAD']).trim()
  if (head !== SHA) throw new Error(`checkout resolved ${head}, expected ${SHA}`)
  return head
}
function setupNode(version, state) {
  const dir = path.join(NODE_ROOT, String(version).split('.')[0], 'bin')
  if (!fs.existsSync(path.join(dir, 'node'))) throw new Error(`node ${version} is not installed under ${NODE_ROOT}`)
  state.pathPrepend.unshift(dir)
  const v = spawnSync(path.join(dir, 'node'), ['-v'], { encoding: 'utf8' }).stdout.trim()
  if (!v.startsWith(`v${String(version).split('.')[0]}.`)) throw new Error(`node reports ${v}`)
  return `node ${v}`
}
function uploadArtifact(step, ctx, state) {
  const name = interp(step.with.name, ctx); const target = path.join(OUT, 'artifacts', name); fs.mkdirSync(target, { recursive: true })
  let copied = 0
  for (const raw of interp(step.with.path, ctx).split('\n').map((s) => s.trim()).filter(Boolean)) {
    const abs = path.isAbsolute(raw) ? raw : path.join(state.workspace, raw)
    const hits = /[*?[]/.test(abs) ? fs.globSync(abs) : (fs.existsSync(abs) ? [abs] : [])
    for (const hit of hits) { fs.cpSync(hit, path.join(target, path.basename(hit)), { recursive: true, force: true, verbatimSymlinks: true }); copied += 1 }
  }
  const policy = step.with['if-no-files-found'] ?? 'warn'
  if (!copied) { if (policy === 'error') throw new Error(`upload-artifact ${name}: no files found`); return `upload-artifact ${name}: no files (policy ${policy})` }
  return `upload-artifact ${name}: ${copied} path(s)`
}

// ---------------------------------------------------------------------------------------------------------------- environment
const BASE_KEEP = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'TERM']
function cleanBase() {
  const env = {}; for (const k of BASE_KEEP) if (process.env[k]) env[k] = process.env[k]
  env.HOME ||= os.homedir(); env.USER ||= os.userInfo().username; env.LANG ||= 'C.UTF-8'
  env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  env.DEBIAN_FRONTEND = 'noninteractive'; env.NEEDRESTART_MODE = 'a'
  return env
}

// ---------------------------------------------------------------------------------------------------------------- job
async function runJob(spec) {
  const key = spec.job; const jobDir = path.join(OUT, 'jobs', key); const stepsDir = path.join(jobDir, 'steps'); fs.mkdirSync(stepsDir, { recursive: true })
  const result = { job: key, workflow: spec.workflow, name: null, status: 'success', startedAt: new Date().toISOString(), durationSec: 0, steps: [], firstFailure: null, cleanup: null, notes: [] }
  const t0 = Date.now()
  const base = path.join(WORK_ROOT, RUN_ID, key); const workspace = path.join(base, 'work', 'apollo-video'); const runnerTemp = path.join(base, 'temp')
  const tag = `${RUN_ID}-${key}`
  let started = []; const pgids = new Set()
  const state = { ok: true, failFast: FAIL_FAST, steps: {}, pathPrepend: [], workspace }
  try {
    monitorTag = `${key}:setup`
    // Flush the previous job's dirty pages before this one starts: on the DO network disk a heavy writeback (quality) made the
    // next job's fsync-bound lock admission (perception-addon-registry, 3.5 s budget) exceed its deadline intermittently.
    const tSync = Date.now(); spawnSync('sync', [], { timeout: 120_000 })
    result.notes.push(`sync before job: ${((Date.now() - tSync) / 1000).toFixed(1)}s`)
    result.notes.push(`reset: ${JSON.stringify(dockerReset())}`)
    fs.rmSync(base, { recursive: true, force: true }); fs.mkdirSync(workspace, { recursive: true }); fs.mkdirSync(runnerTemp, { recursive: true })
    // The workflow file comes from the SHA: fetch it first so the step list is known. The `actions/checkout` step repeats the checkout fresh.
    checkout(workspace)
    const wfPath = path.join(workspace, '.github', 'workflows', spec.workflow)
    if (!fs.existsSync(wfPath)) { result.status = 'absent'; result.notes.push(`${spec.workflow} does not exist at ${SHA}`); return result }
    const wf = YAML.parse(fs.readFileSync(wfPath, 'utf8')); const job = wf.jobs?.[key]
    if (!job) { result.status = 'absent'; result.notes.push(`job ${key} does not exist in ${spec.workflow} at ${SHA}`); return result }
    result.name = job.name ?? key
    const github = { sha: SHA, run_id: RUN_ID, run_attempt: '1', workflow: wf.name ?? spec.workflow, ref: REF }
    const fileEnv = {}; const tmp = { env: path.join(runnerTemp, 'github_env'), path: path.join(runnerTemp, 'github_path'), out: path.join(runnerTemp, 'github_output'), summary: path.join(runnerTemp, 'github_step_summary') }
    for (const f of Object.values(tmp)) fs.writeFileSync(f, '')
    const baseEnv = {
      ...cleanBase(), CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: workspace, GITHUB_SHA: SHA, GITHUB_REF: REF, GITHUB_REF_NAME: REF.replace(/^refs\/heads\//, ''), GITHUB_REF_TYPE: 'branch',
      GITHUB_RUN_ID: RUN_ID, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_NUMBER: '1', GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_OWNER: REPO.split('/')[0], GITHUB_WORKFLOW: github.workflow,
      GITHUB_JOB: key, GITHUB_EVENT_NAME: 'push', GITHUB_SERVER_URL: 'https://github.com', GITHUB_ACTOR: 'apollo-do-ci', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64', RUNNER_NAME: os.hostname(),
      RUNNER_TEMP: runnerTemp, RUNNER_TOOL_CACHE: path.join(base, 'toolcache'), GITHUB_ENV: tmp.env, GITHUB_PATH: tmp.path, GITHUB_OUTPUT: tmp.out, GITHUB_STEP_SUMMARY: tmp.summary,
      APOLLO_CI_RUN_TAG: tag,
    }
    const ctxFor = (stepEnv = {}) => ({ github, runner: { temp: runnerTemp, os: 'Linux' }, env: { ...jobEnv, ...fileEnv, ...stepEnv } })
    const jobEnv = {}; { const c0 = { github, runner: { temp: runnerTemp }, env: {} }; for (const [k, v] of Object.entries(job.env ?? {})) jobEnv[k] = interp(String(v), c0) }
    const jobDeadline = t0 + Math.min((job['timeout-minutes'] ?? 360) * TIMEOUT_FACTOR * 60_000, Math.max(60_000, startedAt + BUDGET_MIN * 60_000 - t0))
    monitorTag = `${key}:services`
    started = await startServices(job, key)

    let index = 0
    for (const step of job.steps) {
      index += 1; const id = step.id ?? null; const label = step.name ?? step.uses ?? (step.run ? step.run.split('\n')[0].slice(0, 70) : `step ${index}`)
      const rec = { n: index, name: label, id, conclusion: 'skipped', durationSec: 0, log: null, note: null }
      result.steps.push(rec)
      if (cancelled) { rec.note = 'run cancelled'; if (id) state.steps[id] = { conclusion: 'skipped', outcome: 'skipped' }; if (step.if == null || !/always\(\)/.test(String(step.if))) continue }
      let run = false
      try { run = evalIf(step.if, state) } catch (e) { rec.conclusion = 'failure'; rec.note = e.message; state.ok = false; if (id) state.steps[id] = { conclusion: 'failure', outcome: 'failure' }; continue }
      if (Date.now() > jobDeadline && !/always\(\)/.test(String(step.if ?? ''))) { rec.note = 'job time budget exhausted'; run = false; if (state.ok) { state.ok = false; result.status = 'timeout' } }
      if (!run) { if (id) state.steps[id] = { conclusion: 'skipped', outcome: 'skipped' }; continue }

      const logFile = path.join(stepsDir, `${String(index).padStart(3, '0')}.log`); rec.log = path.relative(OUT, logFile)
      const s0 = Date.now(); monitorTag = `${key}:${index}`
      log(`${key} #${index} ${label.slice(0, 80)}`)
      let ok = true; let note = null
      try {
        const stepEnv = {}; const sctx0 = ctxFor()
        for (const [k, v] of Object.entries(step.env ?? {})) stepEnv[k] = interp(String(v), sctx0)
        if (step.uses) {
          const action = step.uses.split('@')[0]; const wth = step.with ?? {}
          if (action === 'actions/checkout') { checkout(workspace); note = 'checkout (fresh shallow fetch)'; fs.writeFileSync(logFile, `${note}\n`) }
          else if (action === 'actions/setup-node') { note = setupNode(wth['node-version'], state); fs.writeFileSync(logFile, `${note}\n`) }
          else if (action === 'actions/upload-artifact') { note = uploadArtifact({ with: wth }, ctxFor(stepEnv), state); fs.writeFileSync(logFile, `${note}\n`) }
          else throw new Error(`unsupported action: ${step.uses}`)
        } else if (step.run != null) {
          Object.assign(fileEnv, readEnvFile(tmp.env)); const pathExtra = fs.readFileSync(tmp.path, 'utf8').split('\n').filter(Boolean)
          const pathParts = [...pathExtra.reverse(), ...state.pathPrepend, baseEnv.PATH]
          const ctx = ctxFor(stepEnv)
          const env = { ...baseEnv, ...jobEnv, ...fileEnv, ...stepEnv, PATH: pathParts.join(':') }
          const script = path.join(runnerTemp, `step-${index}.sh`); fs.writeFileSync(script, interp(step.run, ctx) + '\n')
          const cwd = step['working-directory'] ? path.resolve(workspace, interp(step['working-directory'], ctx)) : workspace
          const shellArgs = step.shell && step.shell !== 'bash' ? (() => { throw new Error(`unsupported shell: ${step.shell}`) })() : (step.shell === 'bash' ? ['--noprofile', '--norc', '-eo', 'pipefail', script] : ['-e', script])
          const stepLimit = Math.min(Math.max(jobDeadline - Date.now(), 120_000), step['timeout-minutes'] ? step['timeout-minutes'] * TIMEOUT_FACTOR * 60_000 : Infinity)
          const fd = fs.openSync(logFile, 'w')
          const code = await new Promise((resolve) => {
            // The step is supervised (awaited, with a deadline, killed by process group and reaped in `finally`). setsid(1) gives it its own
            // session and process group, so the whole tree can be signalled; the child is not a group leader, hence setsid execs in place and
            // child.pid is the group id. (Node's `detached` option is not used: the architecture lint rejects it for E2E processes.)
            const child = spawn('setsid', ['bash', ...shellArgs], { cwd, env, stdio: ['ignore', fd, fd] }); currentChild = child; pgids.add(child.pid)
            let timer = null; let timedOut = false
            if (Number.isFinite(stepLimit)) timer = setTimeout(() => { timedOut = true; killGroup(child.pid) }, Math.max(1000, stepLimit))
            child.on('exit', (c, sig) => { clearTimeout(timer); currentChild = null; resolve(timedOut ? 'timeout' : (c ?? `signal ${sig}`)) })
            child.on('error', (e) => { clearTimeout(timer); resolve(`spawn error ${e.message}`) })
          })
          fs.closeSync(fd)
          if (code !== 0) { ok = false; note = `exit ${code}` }
          Object.assign(fileEnv, readEnvFile(tmp.env))
        } else throw new Error('step has neither run nor uses')
      } catch (e) { ok = false; note = e.message; try { fs.appendFileSync(logFile, `\n[runner] ${e.message}\n`) } catch { /* ignore */ } }
      rec.durationSec = +((Date.now() - s0) / 1000).toFixed(1); rec.note = note
      const continueOnError = String(step['continue-on-error']) === 'true'
      rec.conclusion = ok ? 'success' : 'failure'
      if (id) state.steps[id] = { conclusion: rec.conclusion, outcome: rec.conclusion }
      if (!ok) {
        log(`${key} #${index} FAILED (${note}) after ${rec.durationSec}s`)
        if (!continueOnError) { state.ok = false; if (!result.firstFailure) { let tail = ''; try { tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-25).join('\n') } catch { /* ignore */ } result.firstFailure = { n: index, step: label, note, log: rec.log, tail } } }
      }
    }
    if (!state.ok && result.status === 'success') result.status = 'failure'
    if (cancelled) result.status = 'cancelled'
  } catch (e) {
    result.status = 'error'; result.notes.push(`runner error: ${e.message}`)
    if (!result.firstFailure) result.firstFailure = { n: 0, step: 'runner', note: e.message, log: null, tail: e.stack ?? '' }
  } finally {
    monitorTag = `${key}:cleanup`
    for (const pid of pgids) try { process.kill(-pid, 'SIGTERM') } catch { /* gone */ }
    const reaped = await reapRunProcesses(tag)
    let pgOrphans = null
    for (const c of started) { const r = dockerOut(['exec', c, 'sh', '-c', `psql -U "$POSTGRES_USER" -d postgres -Atc "select count(*) from pg_stat_activity where backend_type='client backend' and pid<>pg_backend_pid()"`]); if (r.status === 0) pgOrphans = Number(r.stdout.trim()) }
    const docker = dockerReset()
    const portsBusy = ['5432', '55432', '59000', '59001', '3000', '3333'].filter((p) => sh(`ss -ltn "sport = :${p}" | tail -n +2 | grep -q .`).status === 0)
    try { fs.rmSync(base, { recursive: true, force: true }) } catch { /* ignore */ }
    for (const d of fs.readdirSync('/tmp')) if (d.includes(`-${RUN_ID}`) && d.startsWith('apollo-')) try { fs.rmSync(path.join('/tmp', d), { recursive: true, force: true }) } catch { /* ignore */ }
    spawnSync('sync', [], { timeout: 120_000 }) // flush this job's writeback so the next job does not pay for it
    result.cleanup = { processesKilled: reaped.killed.length, processesRemaining: reaped.remaining.length, pgClientBackendsAtEnd: pgOrphans, docker, listeningPortsLeft: portsBusy }
    if (reaped.remaining.length || docker.containers || docker.volumes || docker.networks || portsBusy.length) { result.notes.push('cleanup left residue'); if (result.status === 'success') result.status = 'failure' }
    result.durationSec = +((Date.now() - t0) / 1000).toFixed(1)
    const c = { success: 0, failure: 0, skipped: 0 }; for (const s of result.steps) c[s.conclusion] += 1
    result.stepCounts = { total: result.steps.length, ...c }
    fs.writeFileSync(path.join(jobDir, 'summary.json'), JSON.stringify(result, null, 2))
  }
  return result
}

// ---------------------------------------------------------------------------------------------------------------- main
async function main() {
  log(`run ${RUN_ID} sha ${SHA} out ${OUT} jobs ${JOB_FILTER.join(',') || 'all'} failFast=${FAIL_FAST} budget=${BUDGET_MIN}min`)
  monitorTag = 'preflight'; sample('preflight'); for (let i = 0; i < 3; i += 1) { await sleep(10_000); sample('preflight') }
  const pre = monitorSummary()
  const results = []
  for (const spec of JOBS) {
    if (JOB_FILTER.length && !JOB_FILTER.includes(spec.job)) continue
    if (cancelled) break
    if (Date.now() > startedAt + BUDGET_MIN * 60_000) { results.push({ job: spec.job, status: 'not-run', notes: ['total time budget exhausted'] }); continue }
    results.push(await runJob(spec))
    fs.writeFileSync(path.join(OUT, 'summary.partial.json'), JSON.stringify({ runId: RUN_ID, sha: SHA, jobs: results }, null, 2))
  }
  monitorTag = 'postflight'; sample('postflight'); await sleep(10_000); sample('postflight')
  const summary = {
    runId: RUN_ID, sha: SHA, repo: REPO, startedAt: new Date(startedAt).toISOString(), finishedAt: new Date().toISOString(), durationSec: +((Date.now() - startedAt) / 1000).toFixed(1),
    failFast: FAIL_FAST, host: { hostname: os.hostname(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memGiB: +(os.totalmem() / 2 ** 30).toFixed(1), kernel: os.release() },
    monitor: { preflight: pre, whole: monitorSummary() },
    jobs: results.map((r) => ({ job: r.job, name: r.name, status: r.status, durationSec: r.durationSec, stepCounts: r.stepCounts, firstFailure: r.firstFailure ? { n: r.firstFailure.n, step: r.firstFailure.step, note: r.firstFailure.note, log: r.firstFailure.log } : null,
      failedSteps: (r.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => ({ n: s.n, name: s.name, note: s.note })), cleanup: r.cleanup, notes: r.notes })),
  }
  summary.overall = summary.jobs.every((j) => j.status === 'success') ? 'success' : 'failure'
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2))
  fs.rmSync(path.join(OUT, 'summary.partial.json'), { force: true })
  log(`done: ${summary.overall} in ${summary.durationSec}s`); for (const j of summary.jobs) log(`  ${j.job}: ${j.status} ${j.durationSec ?? ''}s ${JSON.stringify(j.stepCounts ?? {})}`)
  clearInterval(monitor)
  process.exit(summary.overall === 'success' ? 0 : 1)
}
main().catch((e) => { console.error(e); process.exit(3) })
