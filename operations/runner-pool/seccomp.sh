#!/bin/bash
# Writes seccomp-runner.json for the remote runner pool: Docker's default seccomp profile at a fixed commit plus one
# entry for pivot_root, which the Codex sandbox (bubblewrap) needs and the default profile does not list. The entry
# applies only to containers with CAP_SYS_ADMIN. A failed download or a wrong checksum exits non-zero and leaves an
# earlier seccomp-runner.json as it was.
# Usage: seccomp.sh <pool directory> [<profile url> <sha256>]   (url and sha256 are given by the tests only)
set -euo pipefail
pool=${1:?pool directory}
url=${2:-https://raw.githubusercontent.com/moby/profiles/8c7b0d245fcc96dcb12ded02e1c2a976933cda90/seccomp/default.json}
sha256=${3:-3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406}

tmp=$(mktemp -d "$pool/.seccomp.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 -o "$tmp/default.json" "$url" || { echo "cannot download the seccomp profile from $url" >&2; exit 1; }
echo "$sha256  $tmp/default.json" | sha256sum --check --status || { echo "wrong checksum for the seccomp profile from $url" >&2; exit 1; }
jq '.syscalls += [{"names":["pivot_root"],"action":"SCMP_ACT_ALLOW","includes":{"caps":["CAP_SYS_ADMIN"]}}]' \
  "$tmp/default.json" > "$tmp/seccomp-runner.json"
mv "$tmp/seccomp-runner.json" "$pool/seccomp-runner.json"
