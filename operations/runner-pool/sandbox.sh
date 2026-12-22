#!/bin/bash
# Sets up what the Codex sandbox (bubblewrap) needs on the remote runner pool's machine (README.md). Run as root by
# setup.sh through slots.sh.
# Usage: sandbox.sh <pool directory>
set -euo pipefail
pool=${1:?pool directory}
for tool in curl jq; do command -v "$tool" >/dev/null || { apt-get update && apt-get install -y ca-certificates "$tool"; }; done
# The profile comes first: if it cannot be built, nothing on the machine changes.
bash "$(dirname "$0")/seccomp.sh" "$pool"
# Ubuntu 24.04 keeps unprivileged user namespaces from configuring their network; Debian has no such setting.
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  echo 'kernel.apparmor_restrict_unprivileged_userns=0' > /etc/sysctl.d/60-sf-runner-pool.conf
  chmod 0644 /etc/sysctl.d/60-sf-runner-pool.conf
  sysctl -p /etc/sysctl.d/60-sf-runner-pool.conf
fi
