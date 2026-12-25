#!/usr/bin/env bash
# Last step before the droplet is powered off and snapshotted (run as root). Removes everything a CI run produced (containers, volumes,
# workspaces, logs, temp dirs, shell history), KEEPS what makes the next run fast (Docker images and build cache, the npm and pip caches,
# the browsers and packages), then scans the whole disk for credential patterns. Exit 1 if the scan finds any file.
#
#   ci-prepare-snapshot.sh            # also prints the disk usage and the image inventory
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo 'run as root' >&2; exit 1; }

echo '== stop runs, drop containers and volumes (images and build cache stay)'
pkill -u apollo -f run-workflow.mjs 2>/dev/null || true
ids="$(docker ps -aq || true)"; [ -z "$ids" ] || docker rm -f -v $ids >/dev/null
vols="$(docker volume ls -q || true)"; [ -z "$vols" ] || docker volume rm -f $vols >/dev/null
for n in $(docker network ls --format '{{.Name}}' | grep -vx -e bridge -e host -e none || true); do docker network rm "$n" >/dev/null 2>&1 || true; done

echo '== remove run leftovers'
rm -rf /opt/apollo/ci-work/* /opt/apollo/ci-logs/* /opt/apollo/ci/run.lock /opt/apollo/runner-temp/* /tmp/apollo-* /tmp/tmp.* /var/tmp/apollo-* 2>/dev/null || true
rm -rf /home/apollo/.npm/_npx /home/apollo/.npm/_logs /root/.npm/_logs /home/apollo/.cache/ms-playwright-go 2>/dev/null || true
apt-get clean; rm -rf /var/lib/apt/lists/* 2>/dev/null || true
journalctl --rotate >/dev/null 2>&1 || true; journalctl --vacuum-time=1s >/dev/null 2>&1 || true
rm -f /var/log/*.gz /var/log/*.[0-9] /var/log/apt/*.log /var/log/cloud-init*.log 2>/dev/null || true
: > /var/log/wtmp 2>/dev/null || true

echo '== shell history (root and apollo)'
for h in /root/.bash_history /home/apollo/.bash_history /root/.python_history /root/.lesshst /root/.viminfo /home/apollo/.viminfo; do [ -e "$h" ] && : > "$h"; done
history -c 2>/dev/null || true

echo '== no ssh private key, git credential or token file may be left in a home directory'
find /root /home -maxdepth 3 \( -name 'id_*' -o -name '.git-credentials' -o -name '.netrc' -o -name 'hosts.yml' \) ! -name '*.pub' -print 2>/dev/null | tee /dev/stderr | wc -l

# `sk-` must not be the tail of a word: "task-...", "Task-..." in botocore, Go test fixtures and changelogs matched the plain pattern (checked: only such words).
echo '== credential scan (dop_v1_, gsk_, sk-, ghp_, gho_, github_pat_) over / except /proc /sys /dev /run /snap'
PATTERN='dop_v1_[a-f0-9]{64}|gsk_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{32,}|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|ghs_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}'
hits="$(grep -rIlP --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev --exclude-dir=run --exclude-dir=snap -e "$PATTERN" / 2>/dev/null || true)"
count="$(printf '%s' "$hits" | grep -c . || true)"
echo "files matching: $count"; [ "$count" -eq 0 ] || { printf '%s\n' "$hits" | head -50; }

echo '== inventory'
df -h / | tail -1; docker images --format '{{.Repository}}:{{.Tag}}\t{{.Size}}'; docker builder du 2>/dev/null | tail -2 || true
du -sh /home/apollo/.npm /home/apollo/.cache /opt/apollo 2>/dev/null || true
sync; fstrim -av 2>/dev/null || true
[ "$count" -eq 0 ]
