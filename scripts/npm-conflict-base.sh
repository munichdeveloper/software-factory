#!/usr/bin/env bash
# A merge-conflict rework leaves git's conflict markers in the workspace for the worker to resolve. npm cannot read a
# conflicted package.json or package-lock.json (EJSONPARSE), so the coding executor installs with the base's two files
# and puts the conflicted ones back before the worker starts (#1097). Run in the target checkout.
#   conflicted                   succeeds when one of the two files has conflict markers
#   swap <base-sha> <stash-dir>  if so, moves both files to the stash and writes the base's versions
#   restore <stash-dir>          puts the stashed files back; does nothing when swap did nothing
set -euo pipefail
files=(package.json package-lock.json)
conflicted() { grep -qE '^<<<<<<< ' -- "${files[@]}" 2>/dev/null; }

case "${1:-}" in
  conflicted)
    conflicted ;;
  swap)
    base="$2" stash="$3"
    conflicted || exit 0
    for file in "${files[@]}"; do
      [[ ! -e "$file" ]] || cp -P -- "$file" "$stash/$file"
      rm -f -- "$file"
      ! git cat-file -e "$base:$file" 2>/dev/null || git cat-file blob "$base:$file" > "$file"
    done
    : > "$stash/swapped"
    echo "Conflict markers in package.json or package-lock.json: installing the base's dependencies" ;;
  restore)
    stash="$2"
    [[ -e "$stash/swapped" ]] || exit 0
    for file in "${files[@]}"; do
      # Remove first: the install may have left a link here, which a copy would follow.
      rm -f -- "$file"
      [[ ! -e "$stash/$file" ]] || cp -P -- "$stash/$file" "$file"
    done ;;
  *)
    echo "usage: $0 conflicted | swap <base-sha> <stash-dir> | restore <stash-dir>" >&2; exit 2 ;;
esac
