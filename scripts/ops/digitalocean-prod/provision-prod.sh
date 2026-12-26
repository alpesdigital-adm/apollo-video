#!/usr/bin/env bash
# Builds the Apollo PRODUCTION image on a DISPOSABLE build droplet (Ubuntu 24.04, run as root). The result is gravada as the snapshot
# `apollo-prod-YYYYMMDD-<sha7>`; the production droplet created from it never builds, installs dependencies or runs tests (AGENTS.md).
#
# What the snapshot holds: Node 22, Docker, the pinned PostgreSQL+pgvector and MinIO images (no container, no data), Caddy (TLS), ffmpeg,
# the repository at ONE commit with `npm ci`, the Remotion bundle + browser and `npm run build` done, the OpenVINO/OpenCV/NumPy private
# package root and the two pinned OMZ face models (SHA-256 verified), the systemd units and the boot/sample scripts.
# What it never holds: a secret, a database, a customer file, a log, a shell history. Application secrets enter at `subir` time
# through SSH stdin, into a tmpfs (/run/apollo), and vanish with the droplet.
#
#   provision-prod.sh <phase ...>     phases: system node docker repo build oracle runtime clean   (default: all, in that order)
#   APOLLO_REPO_REF=<40-hex sha> (required for repo)   APOLLO_REPO_URL (default the public GitHub repository)
#   APOLLO_SCRIPTS_DIR=<dir with the files of scripts/ops/digitalocean-prod copied to the droplet> (required for runtime)
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

ROOT=/opt/apollo
PROD_DIR=$ROOT/prod
REPO_DIR=$ROOT/apollo-video
REPO_URL="${APOLLO_REPO_URL:-https://github.com/alpesdigital-adm/apollo-video.git}"
REPO_REF="${APOLLO_REPO_REF:-}"
SCRIPTS_SRC="${APOLLO_SCRIPTS_DIR:-$ROOT/incoming/prod-scripts}"
MODEL_DIR=$ROOT/models
ORACLE_VENV=$ROOT/venv-oracle
ORACLE_PYDEPS=$ROOT/oracle-pydeps
NODE_MAJOR=22
PG_IMAGE="pgvector/pgvector:0.8.5-pg16-trixie"
MINIO_IMAGE="apollo-minio-source:RELEASE.2025-04-22T22-12-26Z-mc.RELEASE.2025-04-16T18-13-26Z"
OPENVINO_VERSION=2026.4.0 OPENCV_VERSION=4.13.0 NUMPY_VERSION=2.5.1
OMZ_BASE=https://storage.openvinotoolkit.org/repositories/open_model_zoo/2023.0/models_bin/1
OMZ_LICENSE_URL=https://raw.githubusercontent.com/openvinotoolkit/open_model_zoo/eda1863a6d60b09551df9d039cff2377d6ddd4d6/LICENSE
SHA_V9_XML=33394c03a4c88cbcd2537c5d232c149b69f2a7ad406d85d2323d7303f17d7ee3
SHA_V9_BIN=0bbc0e08b297ce385b67ad742fd7612947e855c8f50c625b94835f883a6e4102
SHA_RETAIL_XML=90922d199016d18128bdaba488bdb1628fce50efcc81155ede7949cbba3dd979
SHA_RETAIL_BIN=89349ce12dd21c5263fb302cd3ffd4b73c35ea12ed98aff863d03a2cf3a32464
SHA_LICENSE=c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4

log() { printf '\n==== [%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
sha_of() { sha256sum "$1" | cut -d' ' -f1; }
as_apollo() { runuser -u apollo -- env HOME=/home/apollo "$@"; }

phase_system() {
  log 'system: no unattended package changes, swap, base packages, unprivileged user'
  systemctl disable --now unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
  systemctl mask unattended-upgrades.service apt-daily.service apt-daily-upgrade.service 2>/dev/null || true
  cloud-init status --wait >/dev/null 2>&1 || true
  for _ in $(seq 1 120); do fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock /var/lib/dpkg/lock >/dev/null 2>&1 || break; sleep 5; done
  local APT=(-o DPkg::Lock::Timeout=600)
  apt-get "${APT[@]}" update -qq
  apt-get "${APT[@]}" install -y -qq --no-install-recommends ca-certificates curl gnupg git jq tmux unzip xz-utils build-essential pkg-config \
    python3 python3-venv python3-pip ffmpeg fonts-liberation fonts-dejavu-core docker.io caddy
  # Caddy is started by the boot script only after the application answers; the package would otherwise serve its default site.
  systemctl disable --now caddy.service 2>/dev/null || true
  if ! swapon --show | grep -q /swapfile; then
    [ -f /swapfile ] || { fallocate -l 8G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null; }
    swapon /swapfile; grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  # No sudo for the service user: production runs the app, nothing else.
  id apollo >/dev/null 2>&1 || useradd -m -s /bin/bash apollo
  mkdir -p "$ROOT" "$PROD_DIR/bin" "$PROD_DIR/systemd"; chown apollo:apollo "$ROOT"
}

phase_node() {
  log "node: Node $NODE_MAJOR from nodejs.org, checksum-verified"
  if command -v node >/dev/null && node -v | grep -q "^v$NODE_MAJOR\."; then echo "already $(node -v)"; return; fi
  local base=https://nodejs.org/dist/latest-v${NODE_MAJOR}.x tmp file
  tmp="$(mktemp -d)"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(grep -o "node-v[0-9.]*-linux-x64.tar.xz" "$tmp/SHASUMS256.txt" | head -1)"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  tar -xJf "$tmp/$file" -C /usr/local --strip-components=1
  rm -rf "$tmp"; node -v | grep -q "^v$NODE_MAJOR\." && npm -v
}

phase_docker() {
  log 'docker: engine, pinned PostgreSQL image, MinIO built from the pinned source (no container is created here)'
  systemctl enable --now docker
  docker pull "$PG_IMAGE"
  [ -d "$REPO_DIR/infra/object-storage" ] || phase_repo
  local attempt
  for attempt in 1 2 3; do
    docker build -t "$MINIO_IMAGE" "$REPO_DIR/infra/object-storage" && break
    echo "minio build attempt $attempt failed (Go proxy/network is intermittent); retrying" >&2; sleep 20
  done
  docker image inspect "$MINIO_IMAGE" >/dev/null
  # Containers are created by the boot script on the persistent Volume; the Docker service itself starts at every boot.
  systemctl enable docker
}

phase_repo() {
  log "repo: $REPO_URL at $REPO_REF"
  [[ "$REPO_REF" =~ ^[0-9a-f]{40}$ ]] || { echo 'APOLLO_REPO_REF must be a 40-hex commit sha' >&2; exit 1; }
  mkdir -p "$ROOT"; chown apollo:apollo "$ROOT"
  if [ ! -d "$REPO_DIR/.git" ]; then as_apollo git clone "$REPO_URL" "$REPO_DIR"; else as_apollo git -C "$REPO_DIR" fetch --prune origin; fi
  as_apollo git -C "$REPO_DIR" checkout --detach "$REPO_REF"
  [ "$(as_apollo git -C "$REPO_DIR" rev-parse HEAD)" = "$REPO_REF" ] || { echo 'checked-out commit differs from the requested one' >&2; exit 1; }
}

phase_build() {
  log 'build (as apollo): locked dependencies, Prisma clients, Remotion bundle + browser, production build'
  [ -d "$REPO_DIR/.git" ] || phase_repo
  chown -R apollo:apollo "$REPO_DIR"
  as_apollo bash -c "cd '$REPO_DIR' && npm ci && npm ci --prefix remotion && mkdir -p public && npm run remotion:build \
    && (cd remotion && node -e \"require('@remotion/renderer').ensureBrowser({logLevel:'error'}).catch((e)=>{console.error(e);process.exit(1)})\") \
    && APOLLO_BUILD_REVISION='$REPO_REF' npm run build"
  # Runtime libraries of the headless browser used by Remotion (what the Dockerfile runtime image installs).
  apt-get install -y -qq --no-install-recommends libasound2t64 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdbus-1-3 libdrm2 libgbm1 libnss3 \
    libx11-xcb1 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 openssl
}

phase_oracle() {
  log 'oracle: OpenVINO/OpenCV/NumPy private package root, pinned OMZ models (SHA-256 verified), runtime manifest'
  [ -d "$REPO_DIR/.git" ] || phase_repo
  [ -x "$ORACLE_VENV/bin/python" ] || python3 -m venv "$ORACLE_VENV"
  if [ ! -d "$ORACLE_PYDEPS/openvino" ]; then
    "$ORACLE_VENV/bin/python" -m pip install --quiet --upgrade pip
    "$ORACLE_VENV/bin/python" -m pip install --only-binary=:all: --no-compile --target "$ORACLE_PYDEPS" \
      "openvino==$OPENVINO_VERSION" "opencv-python-headless==$OPENCV_VERSION.*" "numpy==$NUMPY_VERSION"
  fi
  mkdir -p "$MODEL_DIR"
  fetch() { [ -f "$MODEL_DIR/$2" ] || curl -fsSL "$1" -o "$MODEL_DIR/$2"; }
  fetch "$OMZ_BASE/face-detection-0204/FP32/face-detection-0204.xml" face-detection-0204.xml
  fetch "$OMZ_BASE/face-detection-0204/FP32/face-detection-0204.bin" face-detection-0204.bin
  fetch "$OMZ_BASE/face-detection-retail-0004/FP32/face-detection-retail-0004.xml" face-detection-retail-0004.xml
  fetch "$OMZ_BASE/face-detection-retail-0004/FP32/face-detection-retail-0004.bin" face-detection-retail-0004.bin
  fetch "$OMZ_LICENSE_URL" LICENSE
  [ "$(sha_of "$MODEL_DIR/face-detection-0204.xml")" = "$SHA_V9_XML" ] && [ "$(sha_of "$MODEL_DIR/face-detection-0204.bin")" = "$SHA_V9_BIN" ] \
    && [ "$(sha_of "$MODEL_DIR/face-detection-retail-0004.xml")" = "$SHA_RETAIL_XML" ] && [ "$(sha_of "$MODEL_DIR/face-detection-retail-0004.bin")" = "$SHA_RETAIL_BIN" ] \
    && [ "$(sha_of "$MODEL_DIR/LICENSE")" = "$SHA_LICENSE" ] || { echo 'model files differ from the pinned SHA-256' >&2; exit 1; }
  chmod a-w "$MODEL_DIR"/*
}

phase_runtime() {
  log 'runtime: oracle env (7 variables, paths + SHA-256 computed on this host), units, boot and sample scripts, release record'
  [ -d "$SCRIPTS_SRC" ] || { echo "APOLLO_SCRIPTS_DIR $SCRIPTS_SRC not found" >&2; exit 1; }
  local py="$ORACLE_VENV/bin/python" bridge="$REPO_DIR/src/v2/infrastructure/perception/openvino_pixel_oracle_bridge.py"
  cat > "$PROD_DIR/oracle.env" <<EOF
# Generated by provision-prod.sh. No secret: file locations and SHA-256 of files on this image (docs/quality/w67-final-pixel-oracle-v1.md).
APOLLO_V2_PIXEL_ORACLE_PYTHON=$py
APOLLO_V2_PIXEL_ORACLE_PYTHON_SHA256=$(sha_of "$(readlink -f "$py")")
APOLLO_V2_PIXEL_ORACLE_MODULES=$ORACLE_PYDEPS
APOLLO_V2_PIXEL_ORACLE_V9_MODEL_DIR=$MODEL_DIR
APOLLO_V2_PIXEL_ORACLE_RETAIL_MODEL_DIR=$MODEL_DIR
APOLLO_V2_PIXEL_ORACLE_BRIDGE=$bridge
APOLLO_V2_PIXEL_ORACLE_BRIDGE_SHA256=$(sha_of "$bridge")
EOF
  install -m 0755 "$SCRIPTS_SRC/remote/"*.sh "$PROD_DIR/bin/"
  install -m 0644 "$SCRIPTS_SRC/remote/Caddyfile" "$PROD_DIR/Caddyfile"
  install -m 0644 "$SCRIPTS_SRC/remote/apollo-web.service" /etc/systemd/system/apollo-web.service
  install -m 0644 "$SCRIPTS_SRC/remote/apollo-worker@.service" /etc/systemd/system/apollo-worker@.service
  install -m 0644 "$SCRIPTS_SRC/remote/runtime.env" "$PROD_DIR/runtime.env"
  systemctl daemon-reload
  # Not enabled: the boot script starts them, in order, after the Volume is mounted and the database answers.
  systemctl disable apollo-web.service 2>/dev/null || true
  local sha; sha="$(as_apollo git -C "$REPO_DIR" rev-parse HEAD)"
  jq -n --arg sha "$sha" --arg built "$(date -u +%FT%TZ)" --arg node "$(node -v)" --arg pg "$PG_IMAGE" --arg minio "$MINIO_IMAGE" \
    '{commit:$sha, builtAt:$built, node:$node, postgresImage:$pg, minioImage:$minio}' > "$PROD_DIR/RELEASE.json"
}

phase_clean() {
  log 'clean: caches, logs, history, secret scan'
  apt-get clean; rm -rf /var/lib/apt/lists/* /root/.npm /home/apollo/.npm/_logs /tmp/* 2>/dev/null || true
  find /var/log -type f -name '*.log' -exec truncate -s 0 {} + 2>/dev/null || true
  journalctl --rotate >/dev/null 2>&1 || true; journalctl --vacuum-time=1s >/dev/null 2>&1 || true
  : > /root/.bash_history; : > /home/apollo/.bash_history 2>/dev/null || true
  # Secret scan: DigitalOcean/Cloudflare/GitHub/Groq/OpenAI token shapes over the places this image controls. Must find 0 files.
  local hits
  hits="$(grep -rIlP '(dop_v1_[a-f0-9]{64}|gsk_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{32,}|brain-[A-Za-z0-9]{30,}|cfat_[A-Za-z0-9]{20,})' \
    /root /home/apollo /etc /opt/apollo/prod /opt/apollo/env 2>/dev/null | grep -v -E '/node_modules/|/\.cache/|/ssl/|/ca-certificates/' || true)"
  if [ -n "$hits" ]; then echo "SECRET SCAN FOUND FILES:" >&2; echo "$hits" >&2; exit 1; fi
  # Repository scan (the checkout may legitimately contain test-fixture strings; only credential shapes of real providers are matched above).
  hits="$(cd "$REPO_DIR" && grep -rIlP '(dop_v1_[a-f0-9]{64}|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{40,}|gsk_[A-Za-z0-9]{40,})' --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.git . 2>/dev/null || true)"
  if [ -n "$hits" ]; then echo "SECRET SCAN (repo) FOUND FILES:" >&2; echo "$hits" >&2; exit 1; fi
  echo 'secret scan: 0 files'
}

main() {
  [ "$(id -u)" -eq 0 ] || { echo 'run as root' >&2; exit 1; }
  local phases=("$@"); [ "${#phases[@]}" -gt 0 ] || phases=(system node repo docker build oracle runtime clean)
  for p in "${phases[@]}"; do "phase_$p"; done
  log 'done'
}
main "$@"
