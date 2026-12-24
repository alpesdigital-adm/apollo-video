#!/usr/bin/env bash
# Builds the Apollo CI RUNNER image on a fresh Ubuntu 24.04 DigitalOcean droplet (run as root). The result is what gets snapshotted as
# `apollo-ci-runner-YYYYMMDD`. It reuses the `system` phase of ../digitalocean-test-env/provision.sh (unprivileged `apollo` user with sudo
# and docker, PostgreSQL 16 binaries with the system service disabled, ffmpeg + fonts-liberation, 8 GiB swap, no unattended upgrades)
# and adds what the GitHub `ubuntu-latest` runner provides for the five jobs and the workflow steps install themselves:
#   Node 22 and 24 (setup-node), Google Chrome stable at /usr/bin/google-chrome, tesseract (eng, por), PostgreSQL client,
#   python3-venv, the pgvector service image, the workflow executor's YAML parser, and the OpenVINO/OpenCV/NumPy pins (no models).
# It writes no secret and keeps no repository: the CI clones the SHA it is asked to run.
#
#   ci-provision.sh [phase ...]     phases: base node chrome docker tools openvino      (default: all, in that order)
#
# Expects ./provision.sh (from scripts/ops/digitalocean-test-env/) next to this file, or APOLLO_PROVISION_SH pointing at it.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a

APOLLO_ROOT=/opt/apollo
NODE_ROOT="$APOLLO_ROOT/node"
TOOLS_DIR="$APOLLO_ROOT/ci-tools"
PG_IMAGE="pgvector/pgvector:0.8.5-pg16-trixie"
OPENVINO_VERSION="2026.4.0"; OPENCV_VERSION="4.13.0"; NUMPY_VERSION="2.5.1"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROVISION="${APOLLO_PROVISION_SH:-$HERE/provision.sh}"

log() { printf '\n==== [%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
[ "$(id -u)" -eq 0 ] || { echo 'run as root' >&2; exit 1; }

phase_base() {
  log 'base: provision.sh system (apollo user, docker, PG16 binaries, ffmpeg, swap) + runner packages'
  [ -f "$PROVISION" ] || { echo "provision.sh not found at $PROVISION" >&2; exit 1; }
  bash "$PROVISION" system
  # What the workflow steps `apt-get install` themselves is installed now so those steps are a no-op (`apt-get update` still runs).
  apt-get install -y -qq --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-por postgresql-client \
    build-essential python3 python3-venv python3-pip ffmpeg fonts-liberation curl jq git xz-utils unzip iproute2 psmisc
  # sudo resets the environment; the workflow's `sudo apt-get install -y` must stay non-interactive, as on the GitHub image.
  printf 'Defaults env_keep += "DEBIAN_FRONTEND NEEDRESTART_MODE"\n' > /etc/sudoers.d/91-apollo-env && chmod 0440 /etc/sudoers.d/91-apollo-env
  mkdir -p /etc/needrestart/conf.d && printf '$nrconf{restart} = '"'"'a'"'"';\n' > /etc/needrestart/conf.d/90-apollo.conf
  mkdir -p "$APOLLO_ROOT/ci" "$APOLLO_ROOT/ci-logs" "$APOLLO_ROOT/ci-work"
  chown -R apollo:apollo "$APOLLO_ROOT/ci" "$APOLLO_ROOT/ci-logs" "$APOLLO_ROOT/ci-work"
}

phase_node() {
  log 'node: 22 and 24 from nodejs.org (checksum-verified), selected per job by actions/setup-node emulation'
  local major base tmp file
  for major in 22 24; do
    if [ -x "$NODE_ROOT/$major/bin/node" ]; then echo "node $major already $("$NODE_ROOT/$major/bin/node" -v)"; continue; fi
    base="https://nodejs.org/dist/latest-v${major}.x"; tmp="$(mktemp -d)"
    curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    file="$(grep -o "node-v[0-9.]*-linux-x64.tar.xz" "$tmp/SHASUMS256.txt" | head -1)"
    curl -fsSL "$base/$file" -o "$tmp/$file"
    (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
    mkdir -p "$NODE_ROOT/$major" && tar -xJf "$tmp/$file" -C "$NODE_ROOT/$major" --strip-components=1
    rm -rf "$tmp"
  done
  # Default `node` for interactive use is 22 (the quality and compose jobs); the executor picks 24 for the others through its own PATH.
  for b in node npm npx; do ln -sfn "$NODE_ROOT/22/bin/$b" "/usr/local/bin/$b"; done
  "$NODE_ROOT/22/bin/node" -v; "$NODE_ROOT/24/bin/node" -v
}

phase_chrome() {
  log 'chrome: google-chrome-stable at /usr/bin/google-chrome (the workflows set PLAYWRIGHT_CHROME_EXECUTABLE to it)'
  if [ -x /usr/bin/google-chrome ]; then /usr/bin/google-chrome --version; return; fi
  local deb; deb="$(mktemp -d)/chrome.deb"
  curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o "$deb"
  apt-get install -y -qq "$deb"
  rm -f "$deb"; test -x /usr/bin/google-chrome && /usr/bin/google-chrome --version
  # the Google apt source the .deb adds would make every `apt-get update` in the CI contact it; the version is pinned by the image instead
  rm -f /etc/apt/sources.list.d/google-chrome.list /etc/apt/sources.list.d/google-chrome.sources 2>/dev/null || true
}

phase_docker() {
  log "docker: engine enabled, service image $PG_IMAGE pre-pulled (no container is left running)"
  systemctl enable --now docker
  docker pull "$PG_IMAGE"
  local ids; ids="$(docker ps -aq || true)"; [ -z "$ids" ] || docker rm -f -v $ids
  docker images --format '{{.Repository}}:{{.Tag}} {{.Size}}'
}

phase_tools() {
  log 'tools: yaml parser for the workflow executor'
  mkdir -p "$TOOLS_DIR"; chown apollo:apollo "$TOOLS_DIR"
  runuser -u apollo -- bash -c "cd '$TOOLS_DIR' && [ -d node_modules/yaml ] || PATH='$NODE_ROOT/24/bin:\$PATH' npm install --no-save --no-audit --no-fund yaml@2"
  test -d "$TOOLS_DIR/node_modules/yaml"
}

phase_openvino() {
  log 'openvino: private package root (OpenVINO/OpenCV/NumPy pins of provision.sh). The OMZ models are NOT included: the GitHub CI does not use them.'
  local venv="$APOLLO_ROOT/venv-oracle" deps="$APOLLO_ROOT/oracle-pydeps"
  [ -x "$venv/bin/python" ] || python3 -m venv "$venv"
  if [ ! -d "$deps/openvino" ]; then
    "$venv/bin/python" -m pip install --quiet --upgrade pip
    "$venv/bin/python" -m pip install --only-binary=:all: --no-compile --target "$deps" "openvino==$OPENVINO_VERSION" "opencv-python-headless==$OPENCV_VERSION.*" "numpy==$NUMPY_VERSION"
  fi
  du -sh "$deps"
}

main() {
  local phases=("$@"); [ "${#phases[@]}" -gt 0 ] || phases=(base node chrome docker tools openvino)
  for phase in "${phases[@]}"; do "phase_$phase"; done
  log 'done'
}
main "$@"
