#!/usr/bin/env bash
# Runs the Apollo CI (the five jobs of .github/workflows at <git-sha>) on this disposable DigitalOcean droplet.
#
#   run-ci.sh <git-sha> [--run-id N] [--out DIR] [--jobs quality,perception,dashboard-runtime,library,local-infrastructure]
#                       [--fail-fast] [--budget-min N] [--timeout-factor F] [--repo owner/name] [--ref refs/heads/x]
#                       [--git-token-stdin]
#
# Must run as the unprivileged `apollo` user (passwordless sudo, docker group), like the GitHub runner user. One run at a time (flock).
# The checkout is a fresh shallow fetch of the SHA from GitHub; the repository is public, so no credential is needed. For a private
# fork pass `--git-token-stdin` and write the token on stdin: it is held in the environment of the executor only, handed to `git fetch`
# through GIT_CONFIG_* (never an argument or a file), and never reaches a workflow step.
#
# Outputs (outside every repository checkout): $OUT/summary.json, $OUT/jobs/<job>/summary.json, $OUT/jobs/<job>/steps/NNN.log,
# $OUT/monitor.jsonl, $OUT/artifacts/<name>/ (what actions/upload-artifact would have uploaded).
# Exit code: 0 all jobs passed, 1 at least one job failed (summary.json says which), 2 usage, 3 runner error.
set -euo pipefail

CI_ROOT="${APOLLO_CI_ROOT:-/opt/apollo/ci}"
LOG_ROOT="${APOLLO_CI_LOG_ROOT:-/opt/apollo/ci-logs}"
TOOLS_DIR="${APOLLO_CI_TOOLS_DIR:-/opt/apollo/ci-tools}"
NODE24="${APOLLO_CI_NODE_ROOT:-/opt/apollo/node}/24/bin/node"
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" >&2; exit 2; }
[ "$#" -ge 1 ] || usage
SHA="$1"; shift
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "first argument must be a full 40-hex commit sha, got: $SHA" >&2; exit 2; }

RUN_ID="$(date +%s)"; OUT=""; TOKEN_STDIN=0; BUDGET_MIN=240; EXTRA=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --run-id) RUN_ID="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --budget-min) BUDGET_MIN="$2"; shift 2 ;;
    --jobs|--timeout-factor|--repo|--ref) EXTRA+=("$1" "$2"); shift 2 ;;
    --fail-fast) EXTRA+=("$1"); shift ;;
    --git-token-stdin) TOKEN_STDIN=1; shift ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done
OUT="${OUT:-$LOG_ROOT/$RUN_ID-${SHA:0:7}}"

[ "$(id -u)" -ne 0 ] || { echo 'run as the unprivileged apollo user, not root (the pidfd addon build refuses uid 0)' >&2; exit 2; }
[ -x "$NODE24" ] || { echo "node 24 not found at $NODE24 (is this the apollo-ci-runner image?)" >&2; exit 3; }
[ -d "$TOOLS_DIR/node_modules/yaml" ] || { echo "yaml parser missing in $TOOLS_DIR" >&2; exit 3; }
docker info >/dev/null 2>&1 || { echo 'docker is not usable by this user' >&2; exit 3; }
mkdir -p "$LOG_ROOT" "$OUT" "$CI_ROOT"

# One owner, one run: a second invocation fails immediately instead of queueing.
exec 9>"$CI_ROOT/run.lock"
flock -n 9 || { echo 'another CI run owns this host (lock held)' >&2; exit 3; }

TOKEN=""
if [ "$TOKEN_STDIN" -eq 1 ]; then IFS= read -r TOKEN || true; fi

executor_pid=""
cleanup() {
  local rc=$?
  if [ -n "$executor_pid" ] && kill -0 "$executor_pid" 2>/dev/null; then
    kill -TERM "$executor_pid" 2>/dev/null || true
    for _ in $(seq 1 40); do kill -0 "$executor_pid" 2>/dev/null || break; sleep 1; done
    kill -KILL "$executor_pid" 2>/dev/null || true
  fi
  # Whatever the executor could not remove (it removes its own in a finally): containers, volumes, the run's work directory.
  ids="$(docker ps -aq 2>/dev/null || true)"; [ -z "$ids" ] || docker rm -f -v $ids >/dev/null 2>&1 || true
  vols="$(docker volume ls -q 2>/dev/null || true)"; [ -z "$vols" ] || docker volume rm -f $vols >/dev/null 2>&1 || true
  rm -rf "${APOLLO_CI_WORK_ROOT:-/opt/apollo/ci-work}/$RUN_ID" 2>/dev/null || true
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

export APOLLO_CI_TOOLS_DIR="$TOOLS_DIR"
printf '%s run %s sha %s out %s\n' "$(date -u +%FT%TZ)" "$RUN_ID" "$SHA" "$OUT" | tee "$OUT/run-ci.log"
# Hard ceiling = the budget plus a margin for the postflight; the executor enforces the per-job budgets itself.
APOLLO_CI_GIT_TOKEN="$TOKEN" timeout --signal=TERM --kill-after=60 "$(( (BUDGET_MIN + 20) * 60 ))" \
  "$NODE24" "$SELF_DIR/lib/run-workflow.mjs" --sha "$SHA" --run-id "$RUN_ID" --out "$OUT" --budget-min "$BUDGET_MIN" \
  --work-root "${APOLLO_CI_WORK_ROOT:-/opt/apollo/ci-work}" ${EXTRA[@]+"${EXTRA[@]}"} > >(tee -a "$OUT/run-ci.log") 2>&1 &
executor_pid=$!
wait "$executor_pid"
