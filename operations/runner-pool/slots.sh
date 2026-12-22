#!/bin/bash
# Writes compose.slots.yaml for the remote runner pool: SF_POOL_SLOTS slots (default 2) named
# "<SF_POOL_NAME>-<n>" (or just "<n>" without a name). Each slot is a Docker daemon (runner-docker-<n>) and an
# ephemeral runner (runner-<n>) sharing one network namespace, both extending the templates in compose.yaml, plus a
# volume the agent writes the slot's just-in-time configuration into. Slot names reach the broker and must be unique
# across all machines of the pool, so a second machine needs its own SF_POOL_NAME.
# Usage: slots.sh <pool directory>   (reads <pool directory>/.env, writes <pool directory>/compose.slots.yaml)
# Then runs sandbox.sh, unless SF_POOL_SLOTS_ONLY=1 (tests).
set -euo pipefail
pool=${1:?pool directory}
count=2 name=''
if [[ -f $pool/.env ]]; then
  count=$(sed -n 's/^SF_POOL_SLOTS=//p' "$pool/.env" | tail -1); count=${count:-2}
  name=$(sed -n 's/^SF_POOL_NAME=//p' "$pool/.env" | tail -1)
fi
[[ $count =~ ^[1-9][0-9]?$ ]] || { echo "SF_POOL_SLOTS must be a number from 1 to 99" >&2; exit 1; }
[[ -z $name || $name =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || { echo "SF_POOL_NAME may hold only a-z, 0-9 and -, at most 31 characters" >&2; exit 1; }

out=$pool/compose.slots.yaml tmp=$pool/.compose.slots.yaml.tmp
{
  echo "# Written by slots.sh from .env (SF_POOL_SLOTS=$count, SF_POOL_NAME=${name:-unset}); do not edit."
  echo "services:"
  echo "  agent:"
  echo "    volumes:"
  for ((n = 1; n <= count; n++)); do echo "      - slot-$n:/slots/${name:+$name-}$n"; done
  for ((n = 1; n <= count; n++)); do
    cat <<SLOT
  runner-docker-$n:
    extends: { file: compose.yaml, service: runner-docker }
    profiles: !reset []
    volumes: [runner-docker-$n:/var/lib/docker, runner-work-$n:/home/runner/work]
  runner-$n:
    extends: { file: compose.yaml, service: runner }
    profiles: !reset []
    network_mode: service:runner-docker-$n
    # The workspace is shared with the daemon so bind mounts of job files resolve to the same paths.
    volumes: [slot-$n:/jit, runner-work-$n:/home/runner/work]
    depends_on:
      runner-docker-$n: { condition: service_healthy }
SLOT
  done
  echo "volumes:"
  for ((n = 1; n <= count; n++)); do printf '  slot-%d: {}\n  runner-docker-%d: {}\n  runner-work-%d: {}\n' "$n" "$n" "$n"; done
} > "$tmp"
mv "$tmp" "$out"
echo "$count slot(s): $(for ((n = 1; n <= count; n++)); do printf '%s ' "${name:+$name-}$n"; done)"
# Called from here, not from setup.sh: on an update, a setup.sh from before sandbox.sh runs on with its own text after
# the checkout, and this script is what it calls from the new one.
[[ ${SF_POOL_SLOTS_ONLY:-} == 1 ]] || bash "$(dirname "$0")/sandbox.sh" "$pool"
