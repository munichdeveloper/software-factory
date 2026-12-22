#!/bin/bash
# Sets up or updates the remote runner pool (software-factory#360) on a fresh Debian 12/13 or Ubuntu 24.04 VM.
# Run as root:  sudo bash setup.sh [--ref <commit|tag|branch>]
# Asks once for the broker URL and the pool token, keeps both outside the checkout's tracked files, and starts the
# stack (compose.yaml plus compose.slots.yaml, written by slots.sh). Running it again updates the checkout to --ref
# and restarts the stack; it never asks again unless .env or pool-token is missing. The number of slots and the
# machine's slot name come from SF_POOL_SLOTS (default 2) and SF_POOL_NAME (needed for a second machine) in .env.
set -euo pipefail
ref=main dir=/opt/sf-runner-pool repo=https://github.com/munichdeveloper/software-factory.git args=("$@")
while (( $# )); do case "$1" in --ref) ref=$2; shift 2 ;; *) echo "unknown argument $1" >&2; exit 2 ;; esac; done
[[ $(id -u) == 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }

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
for tool in curl jq; do command -v "$tool" >/dev/null || { apt-get update && apt-get install -y ca-certificates "$tool"; }; done

if [[ -d $dir/.git ]]; then git -C "$dir" fetch --quiet origin "$ref"; else git clone --quiet "$repo" "$dir"; git -C "$dir" fetch --quiet origin "$ref"; fi
git -C "$dir" checkout --quiet --detach FETCH_HEAD
pool=$dir/operations/runner-pool
# An update can bring a new version of this script; run that one instead of the rest of the old one.
if [[ -z ${SF_POOL_SETUP_REEXEC:-} ]] && ! cmp -s "$0" "$pool/setup.sh"; then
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
bash "$pool/slots.sh" "$pool"
# The Codex sandbox (bubblewrap) needs both of these (README.md). The profile comes first: if it cannot be built, the
# script stops here, before any container is touched.
bash "$pool/seccomp.sh" "$pool"
# Ubuntu 24.04 keeps unprivileged user namespaces from configuring their network; Debian has no such setting.
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  echo 'kernel.apparmor_restrict_unprivileged_userns=0' > /etc/sysctl.d/60-sf-runner-pool.conf
  chmod 0644 /etc/sysctl.d/60-sf-runner-pool.conf
  sysctl -p /etc/sysctl.d/60-sf-runner-pool.conf
fi
cd "$pool"
# --remove-orphans also stops slots beyond a lowered SF_POOL_SLOTS.
docker compose up -d --build --remove-orphans
# The agent mounts its script as a single file; a checkout replaces that file, so recreate the agent to read the new one.
docker compose up -d --no-deps --force-recreate agent
docker compose ps
echo "pool started; agent log: cd $pool && docker compose logs -f agent"
