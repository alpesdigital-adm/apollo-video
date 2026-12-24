// Detached, owned, polled remote runs over SSH (an SSH session that drops must not kill the run, and nothing is fire-and-forget:
// every run has a run id, a PID file, an exit-code file, a deadline enforced by the caller and a TERM/KILL path).
import { log, sleep } from './do.mjs'

/** Start `command` as `user` in its own session. Returns the pid (also written to <dir>/<id>.pid; exit code goes to <dir>/<id>.rc). */
export function launchDetached(ssh, { id, command, user = 'apollo', dir = '/opt/apollo/ci-logs' }) {
  const inner = `${command}; echo \\$? > ${dir}/${id}.rc`
  const script = `mkdir -p ${dir} && cd ${dir} && rm -f ${id}.rc && setsid nohup bash -c "${inner.replace(/"/g, '\\"')}" > ${dir}/${id}.stdout 2>&1 < /dev/null & echo $! > ${dir}/${id}.pid; sleep 1; cat ${dir}/${id}.pid`
  const wrapped = user === 'root' ? `bash -c '${script.replace(/'/g, "'\\''")}'` : `runuser -l ${user} -c '${script.replace(/'/g, "'\\''")}'`
  const r = ssh.run(wrapped); if (r.code !== 0) throw new Error(`launch of ${id} failed: ${r.stderr}`)
  return r.stdout.trim().split('\n').pop()
}

/** Poll until the .rc file exists, the deadline passes (TERM, then KILL of the session) or `isInterrupted()` says so. */
export async function pollDetached(ssh, { id, pid, deadlineMs, dir = '/opt/apollo/ci-logs', tailFile = null, everyMs = 30_000, isInterrupted = () => false }) {
  const t0 = Date.now(); let last = ''
  for (;;) {
    await sleep(everyMs)
    if (isInterrupted() || Date.now() - t0 > deadlineMs) {
      log(isInterrupted() ? `${id}: interrupted, asking the run to stop` : `${id}: deadline reached, asking the run to stop`)
      ssh.run(`kill -TERM -- -${pid} 2>/dev/null; sleep 45; kill -0 -- -${pid} 2>/dev/null && kill -KILL -- -${pid} 2>/dev/null; true`, { timeoutMs: 90_000 })
      return { finished: false, exitCode: null, seconds: (Date.now() - t0) / 1000 }
    }
    const s = ssh.run(`cat ${dir}/${id}.rc 2>/dev/null || echo running; tail -n 2 ${tailFile ?? `${dir}/${id}.stdout`} 2>/dev/null | cut -c1-200`, { timeoutMs: 45_000 })
    if (s.code !== 0) { log(`${id}: poll ssh problem (${s.stderr.trim().slice(-120)}); the run is owned by the droplet, retrying`); continue }
    const [state, ...rest] = s.stdout.trim().split('\n'); const text = rest.join(' | ')
    if (text !== last) { log(`${id}: ${text}`); last = text }
    if (state !== 'running') return { finished: true, exitCode: Number(state), seconds: (Date.now() - t0) / 1000 }
  }
}
