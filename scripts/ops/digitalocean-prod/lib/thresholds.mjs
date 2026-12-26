// Production host-safety thresholds of AGENTS.md "Produção" as a pure function (unit-tested in tests/ops/digitalocean-prod.test.mjs).
// A sample is the JSON line printed by remote/host-sample.sh. Everything inconclusive blocks: a missing metric is a breach, never a pass.

export const LIMITS = Object.freeze({
  cpuBusyAnyPct: 70,        // any single sample
  cpuBusySustainedPct: 50,  // ... sustained for cpuSustainedMs
  cpuSustainedMs: 30_000,
  loadPerCpu: 0.75,
  stealPct: 10,
  memAvailableMinMb: 2048,
  pgConnectionsFraction: 0.5,
  healthLatencyMs: 2000,
})

const NUMERIC = ['cpuBusyPct', 'stealPct', 'iowaitPct', 'load1', 'cpus', 'memAvailableMb', 'oomRecent']

/** @returns {string[]} reasons the run must stop (empty = within limits). `history` = previous samples, oldest first, each with `ts`. */
export function evaluateSample(sample, history = [], limits = LIMITS) {
  const reasons = []
  if (!sample || typeof sample !== 'object') return ['sample missing or unreadable']
  for (const key of NUMERIC) if (typeof sample[key] !== 'number' || Number.isNaN(sample[key])) reasons.push(`metric ${key} missing (inconclusive)`)
  if (reasons.length) return reasons
  if (sample.cpuBusyPct >= limits.cpuBusyAnyPct) reasons.push(`cpu busy ${sample.cpuBusyPct}% >= ${limits.cpuBusyAnyPct}% in one sample`)
  const t = Date.parse(sample.ts)
  const window = [...history, sample].filter((s) => Number.isFinite(Date.parse(s.ts)) && t - Date.parse(s.ts) <= limits.cpuSustainedMs)
  const spanMs = window.length ? t - Date.parse(window[0].ts) : 0
  if (window.length >= 2 && spanMs >= limits.cpuSustainedMs - 5_000 && window.every((s) => s.cpuBusyPct >= limits.cpuBusySustainedPct)) {
    reasons.push(`cpu busy >= ${limits.cpuBusySustainedPct}% for ${(spanMs / 1000).toFixed(0)} s`)
  }
  if (sample.load1 / sample.cpus >= limits.loadPerCpu) reasons.push(`load1/cpus ${(sample.load1 / sample.cpus).toFixed(2)} >= ${limits.loadPerCpu}`)
  if (sample.stealPct >= limits.stealPct) reasons.push(`steal ${sample.stealPct}% >= ${limits.stealPct}%`)
  if (sample.memAvailableMb < limits.memAvailableMinMb) reasons.push(`available memory ${sample.memAvailableMb} MiB < ${limits.memAvailableMinMb} MiB`)
  if (sample.oomRecent > 0) reasons.push(`recent OOM events: ${sample.oomRecent}`)
  if (sample.pgConnections != null) {
    if (typeof sample.pgMaxConnections !== 'number' || sample.pgMaxConnections <= 0) reasons.push('postgres max_connections unknown (inconclusive)')
    else if (sample.pgConnections > sample.pgMaxConnections * limits.pgConnectionsFraction) reasons.push(`postgres connections ${sample.pgConnections} > ${limits.pgConnectionsFraction * 100}% of ${sample.pgMaxConnections}`)
  }
  if (sample.healthCode != null && (sample.healthCode !== 200 || sample.healthMs > limits.healthLatencyMs)) {
    reasons.push(`application health ${sample.healthCode} in ${sample.healthMs} ms (limit 200 and ${limits.healthLatencyMs} ms)`)
  }
  return reasons
}

/** Cost of a droplet lifetime in USD (billed from creation to destruction, powered off or not). */
export function dropletCostUsd(hourly, createdAtMs, destroyedAtMs) {
  return Number((hourly * ((destroyedAtMs - createdAtMs) / 3_600_000)).toFixed(4))
}

/** Dumps beyond the `keep` newest (by the UTC timestamp in the name) — the same rule remote/apollo-prod.sh applies on the Volume. */
export function dumpsToRotate(names, keep = 3) {
  const own = names.filter((n) => /^apollo_v2-\d{8}T\d{6}Z\.dump$/.test(n)).sort().reverse()
  return own.slice(keep)
}
