#!/bin/bash
# Sets up or updates the remote runner pool (software-factory#360) on a fresh Debian 12/13 or Ubuntu 24.04 VM.
# Run as root:  sudo bash setup.sh [--ref <commit|tag|branch>] [--now]
# Waits until no slot runs a job before it restarts anything; --now skips that wait and ends running jobs.
# On main (the default) it also installs a nightly timer that runs it with --scheduled, so the pool stays current by
# itself (README.md, "Automatic updates"). Any other --ref holds the pool there: the timer is switched off.
# Asks once for the broker URL and the pool token, keeps both outside the checkout's tracked files, and starts the
# stack (compose.yaml plus compose.slots.yaml, written by slots.sh). Running it again updates the checkout to --ref
# and restarts the stack; it never asks again unless .env or pool-token is missing. The number of slots and the
# machine's slot name come from SF_POOL_SLOTS (default 2) and SF_POOL_NAME (needed for a second machine) in .env.
set -euo pipefail
ref=main dir=/opt/sf-runner-pool repo=https://github.com/munichdeveloper/software-factory.git args=("$@")
scheduled='' now=''
while (( $# )); do case "$1" in --ref) ref=$2; shift 2 ;; --scheduled) scheduled=1; shift ;; --now) now=1; shift ;; *) echo "unknown argument $1" >&2; exit 2 ;; esac; done
[[ $(id -u) == 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
exec 9> "${SF_POOL_LOCK:-/run/lock/sf-runner-pool.lock}"
flock -n 9 || { echo "another setup of the pool is running" >&2; exit 1; }

if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  # Docker's own apt repository, as in docs.docker.com/engine/install (no convenience script).
  . /etc/os-release
  apt-get update && apt-get install -y ca-certificates curl git
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi
command -v git >/dev/null || apt-get install -y git

# This script's content before the checkout: run from the checkout, $0 and $pool/setup.sh are the same file afterwards.
self=$(sha256sum < "$0" || true)
if [[ -d $dir/.git ]]; then git -C "$dir" fetch --quiet origin "$ref"; else git clone --quiet "$repo" "$dir"; git -C "$dir" fetch --quiet origin "$ref"; fi
pool=$dir/operations/runner-pool
# .last-setup: commit of the last run that went through; .last-full: time of the last build without cache.
full=''; [[ -n $(find "$pool/.last-full" -mtime -6 2>/dev/null) ]] || full=1
if [[ $scheduled && ! $full && -z ${SF_POOL_SETUP_REEXEC:-} ]] &&
  git -C "$dir" diff --quiet "$(cat "$pool/.last-setup" 2>/dev/null || echo none)" FETCH_HEAD -- operations/runner operations/runner-pool 2>/dev/null; then
  echo "runner pool is current"; exit 0
fi
git -C "$dir" checkout --quiet --detach FETCH_HEAD
# An update can bring a new version of this script; run that one instead of the rest of the old one.
if [[ -z ${SF_POOL_SETUP_REEXEC:-} && $self != "$(sha256sum < "$pool/setup.sh")" ]]; then
  SF_POOL_SETUP_REEXEC=1 exec bash "$pool/setup.sh" "${args[@]}"
fi
echo "runner pool at $(git -C "$dir" rev-parse --short HEAD)"

if [[ ! -s $pool/.env ]]; then
  read -r -p "Broker URL (https://…): " url
  [[ $url == https://* ]] || { echo "the broker URL must start with https://" >&2; exit 1; }
  printf 'SF_POOL_BROKER_URL=%s\n' "$url" > "$pool/.env"
fi
if [[ ! -s $pool/pool-token ]]; then
  read -r -s -p "Pool token (FACTORY_RUNNER_POOL_TOKEN, input hidden): " token; echo
  # Terminals wrap pasted text in bracketed-paste markers (ESC[200~ … ESC[201~), which read keeps; drop them and
  # surrounding blanks, then accept only characters a bearer token may hold.
  token=${token//$'\e[200~'/}; token=${token//$'\e[201~'/}; token=${token//[[:space:]]/}
  [[ $token =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { echo "the pool token holds characters a token cannot have (paste it again)" >&2; exit 1; }
  (( ${#token} >= 32 )) || { echo "the pool token needs at least 32 characters" >&2; exit 1; }
  umask 077; printf '%s\n' "$token" > "$pool/pool-token"; unset token
fi
# Only the agent's user (node, uid 1000) reads the token; the runners never mount it.
chown 1000:1000 "$pool/pool-token"; chmod 0400 "$pool/pool-token"

# Plain "docker compose" in the pool directory then uses both files.
grep -q '^COMPOSE_FILE=' "$pool/.env" || printf 'COMPOSE_FILE=compose.yaml:compose.slots.yaml\n' >> "$pool/.env"
# Also sets up what the Codex sandbox needs (sandbox.sh); a failure there stops here, before any container is touched.
bash "$pool/slots.sh" "$pool"
cd "$pool"
# Built before anything stops, so a failing build leaves the pool as it was. Every slot uses the image runner-1 builds.
# Without cache once a week: only that brings the image new Ubuntu packages and the current Chrome.
if [[ $full ]]; then docker compose build --pull --no-cache runner-1; else docker compose build runner-1; fi

# Running runner containers with a job (or a configuration they are about to take), also of slots .env no longer lists.
busy_slots() {
  local id service
  while read -r id service; do
    [[ $service =~ ^runner-[0-9]+$ ]] || continue
    if docker exec "$id" sh -c '[ -e /jit/busy ] || [ -s /jit/jitconfig ]' </dev/null 2>/dev/null; then echo "$service"; fi
  done < <(docker ps --filter label=com.docker.compose.project=sf-runner-pool --format '{{.ID}} {{.Label "com.docker.compose.service"}}')
}
# Without the agent no slot gets a new job; whatever happens from here on, it must run again.
trap 'docker compose up -d --no-deps agent || true' EXIT
if [[ ! $now ]]; then
  docker compose stop agent
  until=$(( SECONDS + ${SF_POOL_DRAIN_MINUTES:-180} * 60 ))
  while busy=$(busy_slots) && [[ -n $busy ]]; do
    (( SECONDS < until )) || { echo "still busy, nothing changed: ${busy//$'\n'/ }" >&2; exit 1; }
    sleep "${SF_POOL_DRAIN_SECONDS:-15}"
  done
fi
# The machine's own updates, Docker included, belong here: upgrading Docker restarts every container.
upgrade=ok
if [[ $scheduled && $full ]]; then
  { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confold upgrade; } || upgrade=failed
fi
# --remove-orphans also stops slots beyond a lowered SF_POOL_SLOTS.
docker compose up -d --remove-orphans
# The agent mounts its script as a single file; a checkout replaces that file, so recreate the agent to read the new one.
docker compose up -d --no-deps --force-recreate agent
docker compose ps
trap - EXIT
git -C "$dir" rev-parse HEAD > "$pool/.last-setup"
# After a failed package upgrade the next night tries the whole run again.
[[ ! $full || $upgrade == failed ]] || touch "$pool/.last-full"
docker image prune --force >/dev/null || true
docker builder prune --force --filter until=168h >/dev/null || true

units=${SF_POOL_UNITS:-/etc/systemd/system}
if [[ $ref == main ]]; then
  cat > "$units/sf-runner-pool-update.service" <<UNIT
[Unit]
Description=Update the Software Factory runner pool
Wants=network-online.target
After=network-online.target docker.service
[Service]
Type=oneshot
ExecStart=/bin/bash $pool/setup.sh --scheduled
UNIT
  cat > "$units/sf-runner-pool-update.timer" <<'UNIT'
[Unit]
Description=Nightly update of the Software Factory runner pool
[Timer]
OnCalendar=*-*-* 01:30:00 UTC
RandomizedDelaySec=15m
Persistent=true
[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now sf-runner-pool-update.timer
elif [[ -e $units/sf-runner-pool-update.timer ]]; then
  systemctl disable --now sf-runner-pool-update.timer
  echo "automatic updates are off while the pool is held at $ref; run setup.sh without --ref to switch them on again"
fi
echo "pool started; agent log: cd $pool && docker compose logs -f agent"
[[ $upgrade == ok ]] || { echo "the machine's package upgrade failed" >&2; exit 1; }
# A new kernel. The containers come back by themselves (restart: unless-stopped).
if [[ $scheduled && -e /var/run/reboot-required ]]; then systemctl reboot; fi
