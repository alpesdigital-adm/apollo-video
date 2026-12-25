#!/usr/bin/env bash
# Control script of the Apollo production droplet (installed at /opt/apollo/prod/bin/apollo-prod.sh, run as root through SSH by
# `subir` / `desligar`). One small idempotent command per step; each prints one JSON object on its last stdout line.
# Never builds, never installs dependencies, never runs tests. No command deletes data; `dump --rotate` removes only dumps beyond the third newest.
#
#   mount | data | migrate | bootstrap | app | proxy | status | sample | dump [--rotate] | stop-app | stop-data | unmount
set -euo pipefail

VOL_NAME=apollo-prod-data
MNT=/mnt/$VOL_NAME
PROD=/opt/apollo/prod
REPO=/opt/apollo/apollo-video
SECRETS=/run/apollo/secrets.env
PG=apollo-postgres
MINIO=apollo-minio
PG_IMAGE=pgvector/pgvector:0.8.5-pg16-trixie
MINIO_IMAGE=apollo-minio-source:RELEASE.2025-04-22T22-12-26Z-mc.RELEASE.2025-04-16T18-13-26Z
WORKERS=(ingest render webhook long-form capture-sync music-analysis localization-media)
PG_USER=apollo PG_DB=apollo_v2
export PATH=/usr/local/bin:$PATH

json() { jq -nc "$@"; }
die() { json --arg m "$*" '{ok:false,error:$m}'; exit 1; }
load_env() { # plain KEY=VALUE reader: values are NOT shell-expanded ($ in the scrypt hash must stay literal)
  local k v
  while IFS='=' read -r k v; do [[ "$k" =~ ^[A-Z_][A-Z0-9_]*$ ]] && export "$k=$v"; done < "$1"
}
need_secrets() { [ -s "$SECRETS" ] || die "$SECRETS missing (subir writes it through SSH stdin)"; load_env "$SECRETS"; }
as_apollo_env() { # run a command as apollo with runtime + oracle + secrets environment
  runuser -u apollo -- env -i HOME=/home/apollo PATH=/usr/local/bin:/usr/bin:/bin bash -c '
    load_env() { local k v; while IFS="=" read -r k v; do [[ "$k" =~ ^[A-Z_][A-Z0-9_]*$ ]] && export "$k=$v"; done < "$1"; }
    load_env /opt/apollo/prod/runtime.env; load_env /opt/apollo/prod/oracle.env; load_env /run/apollo/secrets.env
    cd /opt/apollo/apollo-video && exec "$@"' _ "$@"
}

cmd_mount() {
  local dev="/dev/disk/by-id/scsi-0DO_Volume_$VOL_NAME" i
  for i in $(seq 1 60); do [ -e "$dev" ] && break; sleep 2; done
  [ -e "$dev" ] || die "volume device $dev not present (attach the Volume first)"
  # Never format: the Volume is created with a filesystem by the API. An empty blkid means something is wrong; stop.
  [ -n "$(blkid -o value -s TYPE "$dev" || true)" ] || die "volume $dev has no filesystem; refusing to format it"
  mkdir -p "$MNT"
  # DigitalOcean may have auto-mounted the Volume under its own name (/mnt/<name_with_underscores>); release that mount first (nothing uses it yet).
  local real other; real="$(readlink -f "$dev")"
  while read -r other; do [ -n "$other" ] && [ "$other" != "$MNT" ] && umount "$other"; done < <(findmnt -rn -S "$real" -o TARGET || true)
  mountpoint -q "$MNT" || mount -o defaults,nofail,discard,noatime "$dev" "$MNT"
  mountpoint -q "$MNT" || die "mount failed"
  mkdir -p "$MNT"/{postgres,minio,artifacts,render-outputs,dumps,caddy,state}
  chown apollo:apollo "$MNT/artifacts" "$MNT/render-outputs"
  chown caddy:caddy "$MNT/caddy" 2>/dev/null || true
  mkdir -p /opt/apollo/work/{render,source-cleanup,diarization} /run/apollo; chown -R apollo:apollo /opt/apollo/work
  json --arg d "$(df -h --output=size,used,avail "$MNT" | tail -1 | xargs)" '{ok:true,mounted:true,df:$d}'
}

cmd_data() {
  need_secrets; load_env "$PROD/runtime.env"; mountpoint -q "$MNT" || die "$MNT not mounted"
  systemctl is-active --quiet docker || systemctl start docker
  if ! docker ps -a --format '{{.Names}}' | grep -qx "$PG"; then
    docker run -d --name "$PG" --restart no --shm-size 1g --network host \
      -e POSTGRES_USER="$PG_USER" -e POSTGRES_DB="$PG_DB" -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
      -e POSTGRES_INITDB_ARGS='--auth-host=scram-sha-256 --auth-local=scram-sha-256' -e PGDATA=/var/lib/postgresql/data/pgdata \
      -v "$MNT/postgres:/var/lib/postgresql/data" \
      --health-cmd "pg_isready -U $PG_USER -d $PG_DB -h 127.0.0.1" --health-interval 5s --health-timeout 5s --health-retries 20 \
      "$PG_IMAGE" -c listen_addresses=127.0.0.1 -c max_connections=200 -c shared_buffers=2GB -c effective_cache_size=8GB \
      -c idle_in_transaction_session_timeout=600000 >/dev/null
  else docker start "$PG" >/dev/null; fi
  local i; for i in $(seq 1 90); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$PG")" = healthy ] && break; sleep 2; done
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$PG")" = healthy ] || die 'postgres not healthy'
  if ! docker ps -a --format '{{.Names}}' | grep -qx "$MINIO"; then
    docker run -d --name "$MINIO" --restart no --network host \
      -e MINIO_ROOT_USER="$MINIO_ROOT_USER" -e MINIO_ROOT_PASSWORD="$MINIO_ROOT_PASSWORD" \
      -e MC_HOST_local="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@127.0.0.1:59000" \
      -v "$MNT/minio:/data" --security-opt no-new-privileges:true \
      --health-cmd 'mc ready local' --health-interval 5s --health-timeout 3s --health-retries 20 \
      "$MINIO_IMAGE" server /data --address 127.0.0.1:59000 --console-address 127.0.0.1:59001 >/dev/null
  else docker start "$MINIO" >/dev/null; fi
  for i in $(seq 1 60); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$MINIO")" = healthy ] && break; sleep 2; done
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$MINIO")" = healthy ] || die 'minio not healthy'
  docker exec "$MINIO" sh -ec "mc mb --ignore-existing local/$APOLLO_V2_S3_BUCKET >/dev/null && mc version enable local/$APOLLO_V2_S3_BUCKET >/dev/null"
  json '{ok:true,postgres:"healthy",minio:"healthy"}'
}

cmd_migrate() {
  need_secrets
  local out; out="$(as_apollo_env npx prisma migrate deploy --schema prisma/v2/schema.prisma 2>&1)" || { echo "$out" | tail -20 >&2; die 'prisma migrate deploy failed'; }
  json --arg o "$(echo "$out" | tail -3 | tr '\n' ' ')" '{ok:true,migrate:$o}'
}

cmd_bootstrap() { # idempotent: creates workspace + ApiClient once. Prints the Bearer credential ONLY on first creation (the caller stores it in the Brain).
  need_secrets
  local out rc=0
  out="$(as_apollo_env node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/bootstrap-v2-workspace.mjs \
    --workspace-id workspace-alpes-apollo --workspace-slug alpes-apollo --workspace-name 'Alpes Apollo' \
    --client-id "$APOLLO_UI_API_CLIENT_ID" --client-name 'Apollo UI (production)' --environment production 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then echo "$out"; json '{ok:true,bootstrap:"created"}'
  elif echo "$out" | grep -q 'Bootstrap client already exists'; then json '{ok:true,bootstrap:"already-present"}'
  else echo "$out" | tail -5 >&2; die 'bootstrap failed'; fi
}

cmd_app() {
  need_secrets
  load_env "$PROD/runtime.env"
  systemctl start apollo-web.service
  local i; for i in $(seq 1 60); do curl -fsS -m 3 http://127.0.0.1:3333/v1/health >/dev/null 2>&1 && break; sleep 2; done
  curl -fsS -m 3 http://127.0.0.1:3333/v1/health >/dev/null || { journalctl -u apollo-web -n 20 --no-pager >&2; die 'web did not answer /v1/health'; }
  # One at a time (AGENTS.md: no stacking): the next worker starts only after the host is calm again (CPU < 35 % in one sample, up to 40 s).
  local w k b; for w in "${WORKERS[@]}"; do
    systemctl start "apollo-worker@$w.service"; sleep 3
    for k in $(seq 1 20); do b="$("$PROD/bin/host-sample.sh" | jq -r .cpuBusyPct)"; awk -v b="$b" 'BEGIN{exit !(b<35)}' && break; sleep 1; done
  done
  sleep 5
  local bad=(); for w in "${WORKERS[@]}"; do systemctl is-active --quiet "apollo-worker@$w.service" || bad+=("$w"); done
  [ "${#bad[@]}" -eq 0 ] || { journalctl -u 'apollo-worker@*' -n 30 --no-pager >&2; die "workers not active: ${bad[*]}"; }
  json --arg w "${WORKERS[*]}" '{ok:true,web:"active",workers:$w}'
}

cmd_proxy() {
  install -m 0644 "$PROD/Caddyfile" /etc/caddy/Caddyfile
  chown caddy:caddy "$MNT/caddy"
  systemctl start caddy.service
  json '{ok:true,caddy:"started"}'
}

cmd_status() {
  local w units=() w_state
  w_state="$(for w in apollo-web "${WORKERS[@]/#/apollo-worker@}" caddy docker; do printf '%s=%s ' "$w" "$(systemctl is-active "$w$( [[ $w == apollo-worker@* ]] && echo .service )" 2>/dev/null || true)"; done)"
  json --arg s "$w_state" --arg m "$(mountpoint -q "$MNT" && echo mounted || echo unmounted)" \
    --arg c "$(docker ps --format '{{.Names}}={{.Status}}' 2>/dev/null | tr '\n' ' ')" --arg r "$(cat "$PROD/RELEASE.json" | jq -c .)" '{ok:true,units:$s,volume:$m,containers:$c,release:($r|fromjson)}'
}

cmd_sample() { exec "$PROD/bin/host-sample.sh"; }

cmd_dump() {
  need_secrets; mountpoint -q "$MNT" || die "$MNT not mounted"
  local rotate=0; [ "${1:-}" = '--rotate' ] && rotate=1
  local ts final tmp; ts="$(date -u +%Y%m%dT%H%M%SZ)"; final="$MNT/dumps/apollo_v2-$ts.dump"; tmp="$final.partial"
  [ "$(docker inspect -f '{{.State.Running}}' "$PG" 2>/dev/null)" = true ] || die 'postgres container is not running'
  docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" "$PG" pg_dump -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -Fc -Z 6 > "$tmp" || { rm -f "$tmp"; die 'pg_dump failed'; }
  # Verify the archive before it is trusted: non-empty, readable table of contents, the table count of the live database matches the dump.
  local size toc tables_live tables_dump
  size="$(stat -c %s "$tmp")"; [ "$size" -gt 1024 ] || { rm -f "$tmp"; die "dump too small ($size bytes)"; }
  toc="$(docker exec -i "$PG" pg_restore --list < "$tmp")" || { rm -f "$tmp"; die 'pg_restore --list could not read the archive'; }
  tables_dump="$(printf '%s\n' "$toc" | grep -c ' TABLE public ' || true)"
  tables_live="$(docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" "$PG" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -Atc "select count(*) from pg_tables where schemaname='public'")"
  [ "$tables_dump" = "$tables_live" ] || { rm -f "$tmp"; die "table count differs: live=$tables_live dump=$tables_dump"; }
  sync "$tmp"; mv "$tmp" "$final"; (cd "$MNT/dumps" && sha256sum "$(basename "$final")" > "$(basename "$final").sha256")
  local kept removed=()
  if [ "$rotate" -eq 1 ]; then # keep the 3 newest dumps by name (UTC timestamp); only files that match our own pattern
    mapfile -t all < <(cd "$MNT/dumps" && ls -1 apollo_v2-[0-9]*T[0-9]*Z.dump 2>/dev/null | sort -r)
    local i; for i in "${!all[@]}"; do [ "$i" -ge 3 ] && { rm -f -- "$MNT/dumps/${all[$i]}" "$MNT/dumps/${all[$i]}.sha256"; removed+=("${all[$i]}"); }; done
  fi
  kept="$(cd "$MNT/dumps" && ls -1 apollo_v2-[0-9]*T[0-9]*Z.dump | sort -r | tr '\n' ' ')"
  json --arg f "$final" --argjson s "$size" --arg sha "$(cut -d' ' -f1 "$final.sha256")" --argjson t "$tables_live" --arg k "$kept" --arg r "${removed[*]:-}" \
    '{ok:true,dump:$f,bytes:$s,sha256:$sha,publicTables:$t,verified:true,kept:$k,removedByRotation:$r}'
}

cmd_stop_app() {
  if [ -s "$SECRETS" ]; then load_env "$SECRETS"; fi
  systemctl stop caddy.service 2>/dev/null || true
  local i; for ((i=${#WORKERS[@]}-1; i>=0; i--)); do systemctl stop "apollo-worker@${WORKERS[$i]}.service"; done # one at a time
  systemctl stop apollo-web.service
  local still; still="$(systemctl list-units --state=active --no-legend 'apollo-*' 'caddy*' | awk '{print $1}' | tr '\n' ' ')"
  local procs; procs="$(pgrep -u apollo -f 'next-server|run-v2-' | wc -l || true)"
  [ -z "$still" ] && [ "$procs" = 0 ] || die "still active: units=[$still] processes=$procs"
  local backends=-1
  if [ "$(docker inspect -f '{{.State.Running}}' "$PG" 2>/dev/null)" = true ] && [ -n "${POSTGRES_PASSWORD:-}" ]; then
    backends="$(docker exec -e PGPASSWORD="$POSTGRES_PASSWORD" "$PG" psql -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" -Atc \
      "select count(*) from pg_stat_activity where datname='$PG_DB' and pid<>pg_backend_pid() and backend_type='client backend'")"
    [ "$backends" = 0 ] || die "$backends PostgreSQL client backends remain after the app stopped"
  fi
  json --argjson b "$backends" '{ok:true,appUnits:"stopped",apolloProcesses:0,pgClientBackends:$b}'
}

cmd_stop_data() {
  docker stop -t 60 "$MINIO" >/dev/null 2>&1 || true
  docker stop -t 120 "$PG" >/dev/null 2>&1 || true
  local st; st="$(docker ps -a --format '{{.Names}}={{.State}}' | grep -E "^($PG|$MINIO)=" | tr '\n' ' ')"
  echo "$st" | grep -q running && die "container still running: $st"
  json --arg s "$st" '{ok:true,containers:$s}'
}

cmd_unmount() {
  sync
  if mountpoint -q "$MNT"; then
    if fuser -m "$MNT" >/dev/null 2>&1; then die "processes still use $MNT: $(fuser -vm "$MNT" 2>&1 | tail -3 | tr '\n' ' ')"; fi
    umount "$MNT" || die 'umount failed'
  fi
  mountpoint -q "$MNT" && die 'still mounted'
  json '{ok:true,unmounted:true}'
}

c="${1:-}"; shift || true
case "$c" in
  mount|data|migrate|bootstrap|app|proxy|status|sample|dump) "cmd_$c" "$@" ;;
  stop-app) cmd_stop_app ;; stop-data) cmd_stop_data ;; unmount) cmd_unmount ;;
  *) die "usage: apollo-prod.sh mount|data|migrate|bootstrap|app|proxy|status|sample|dump [--rotate]|stop-app|stop-data|unmount" ;;
esac
