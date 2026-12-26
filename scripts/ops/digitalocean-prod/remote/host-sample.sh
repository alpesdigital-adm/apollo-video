#!/usr/bin/env bash
# One light host sample as a single JSON line (AGENTS.md "Produção": CPU used, steal, iowait, load1, CPU count, available memory, PostgreSQL
# connections, application latency/errors). No browser, no worker, no new pool: /proc, one docker exec at most, one curl.
set -uo pipefail
read -r _ u1 n1 s1 i1 w1 q1 sq1 st1 _ < <(grep '^cpu ' /proc/stat)
sleep 1
read -r _ u2 n2 s2 i2 w2 q2 sq2 st2 _ < <(grep '^cpu ' /proc/stat)
total=$(( (u2+n2+s2+i2+w2+q2+sq2+st2) - (u1+n1+s1+i1+w1+q1+sq1+st1) )); [ "$total" -gt 0 ] || total=1
busy=$(( total - (i2-i1) - (w2-w1) ))
pct() { awk -v a="$1" -v t="$total" 'BEGIN{printf "%.1f", 100*a/t}'; }
cpu_busy="$(pct "$busy")"; steal="$(pct $((st2-st1)))"; iowait="$(pct $((w2-w1)))"
load1="$(cut -d' ' -f1 /proc/loadavg)"; ncpu="$(nproc)"
mem_avail_mb=$(( $(awk '/MemAvailable/{print $2}' /proc/meminfo) / 1024 ))
swap_used_mb=$(( ( $(awk '/SwapTotal/{print $2}' /proc/meminfo) - $(awk '/SwapFree/{print $2}' /proc/meminfo) ) / 1024 ))
oom="$(journalctl -k --since '-15min' --no-pager 2>/dev/null | grep -ci 'out of memory\|oom-kill' || true)"
pg_conn=null pg_max=null
if [ "$(docker inspect -f '{{.State.Running}}' apollo-postgres 2>/dev/null)" = true ] && [ -s /run/apollo/secrets.env ]; then
  pw="$(grep -m1 '^POSTGRES_PASSWORD=' /run/apollo/secrets.env | cut -d= -f2-)"
  row="$(docker exec -e PGPASSWORD="$pw" apollo-postgres psql -h 127.0.0.1 -U apollo -d apollo_v2 -Atc "select count(*), current_setting('max_connections') from pg_stat_activity where backend_type='client backend'" 2>/dev/null || true)"
  if [ -n "$row" ]; then pg_conn="${row%%|*}"; pg_max="${row##*|}"; fi
fi
health_ms=null health_code=null
if systemctl is-active --quiet apollo-web.service; then
  out="$(curl -s -o /dev/null -m 5 -w '%{http_code} %{time_total}' http://127.0.0.1:3333/v1/health 2>/dev/null || echo '000 0')"
  health_code="${out%% *}"; health_ms="$(awk -v t="${out##* }" 'BEGIN{printf "%d", t*1000}')"
fi
printf '{"ts":"%s","cpuBusyPct":%s,"stealPct":%s,"iowaitPct":%s,"load1":%s,"cpus":%s,"memAvailableMb":%s,"swapUsedMb":%s,"oomRecent":%s,"pgConnections":%s,"pgMaxConnections":%s,"healthCode":%s,"healthMs":%s}\n' \
  "$(date -u +%FT%TZ)" "$cpu_busy" "$steal" "$iowait" "$load1" "$ncpu" "$mem_avail_mb" "$swap_used_mb" "${oom:-0}" "$pg_conn" "$pg_max" "$health_code" "$health_ms"
