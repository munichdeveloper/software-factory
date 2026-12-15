/** Single-quotes a value for POSIX shells (the remote side of `ssh` always runs a shell). */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Remote command line that runs `script` with positional arguments in bash. */
export function bashCommand(script: string, args: string[]): string {
  return ['bash', '-c', script, 'sf-deploy', ...args].map(shellQuote).join(' ');
}

/**
 * Receives a tar stream of the release on stdin and unpacks it atomically to
 * `<root>/releases/<sha>`. Arguments: root, sha, budget (seconds the unpacking may take; `timeout` ends it so no process outlives the call).
 */
export const uploadScript = `set -euo pipefail
root=$1 sha=$2 budget=\${3:-300}
release="$root/releases/$sha"
mkdir -p "$root/releases"
rm -rf -- "$release.upload"
mkdir -p "$release.upload"
timeout --kill-after=5 "$budget" tar -x -C "$release.upload"
rm -rf -- "$release"
mv -- "$release.upload" "$release"
echo "SF_DEPLOY_UPLOADED=$sha"
`;

/**
 * Writes the deployment environment received on stdin to
 * `<root>/releases/<sha>/.sf-deploy.env` (mode 600), in the Compose project directory.
 * It is always written, empty when the wrapper passes none, so a compose file
 * can reference it unconditionally. The values travel only through stdin,
 * never through arguments. Arguments: root, sha, budget (seconds the unpacking may take; `timeout` ends it so no process outlives the call).
 */
export const environmentScript = `set -euo pipefail
root=$1 sha=$2 budget=\${3:-300}
release="$root/releases/$sha"
[ -d "$release" ] || { echo "SF_DEPLOY_ERROR=release-missing"; exit 4; }
umask 077
timeout --kill-after=5 "$budget" cat > "$release/.sf-deploy.env.tmp"
mv -f -- "$release/.sf-deploy.env.tmp" "$release/.sf-deploy.env"
echo "SF_DEPLOY_ENVIRONMENT=$sha"
`;

/**
 * Writes the acceptance service's environment received on stdin to
 * `<root>/releases/<sha>/.sf-acceptance.env` (mode 600). Always written, empty when the wrapper passes none.
 * A file of its own: it never holds the deployment environment (.sf-deploy.env) and vice versa. The values
 * travel only through stdin. Arguments: root, sha, budget (seconds the unpacking may take; `timeout` ends it so no process outlives the call).
 */
export const acceptanceEnvironmentScript = `set -euo pipefail
root=$1 sha=$2 budget=\${3:-300}
release="$root/releases/$sha"
[ -d "$release" ] || { echo "SF_DEPLOY_ERROR=release-missing"; exit 4; }
umask 077
timeout --kill-after=5 "$budget" cat > "$release/.sf-acceptance.env.tmp"
mv -f -- "$release/.sf-acceptance.env.tmp" "$release/.sf-acceptance.env"
echo "SF_DEPLOY_ACCEPTANCE_ENVIRONMENT=$sha"
`;

/**
 * Starts a release with Docker Compose under a stable project name (so named
 * volumes persist), verifies it, switches the "current" link and prunes old
 * releases (best effort: a release that cannot be removed is reported as SF_DEPLOY_PRUNE_FAILED and kept).
 * On failure the previous release is started again when enabled.
 * Compose runs with SF_RELEASE_SHA set to the commit of the release it starts.
 * A verify script of the release (path relative to it) runs once the release is healthy; it gets SF_RELEASE_SHA,
 * SF_DEPLOY_PROJECT, SF_DEPLOY_COMPOSE_FILE and SF_DEPLOY_RELEASE_DIR. If it fails, the previous release is started
 * again when verify rollback is enabled; otherwise the new release stays active and the deployment still fails.
 * Arguments: root, sha, project, composeFile, envFile, keep, healthUrl, healthTimeout, rollback, verifyScript,
 * verifyTimeout, verifyRollback, budget.
 * budget is the time in seconds the whole script may use (the rest of deploy.timeoutMinutes): every step runs under
 * `timeout --kill-after` with what is left of it, so no child outlives the script and the lock (owned by the script) is released.
 * Exit codes: 0 deployed, 2 failed, 3 rolled back, 4 precondition failed, 5 verification failed (release active).
 */
export const activateScript = `set -euo pipefail
root=$1 sha=$2 project=$3 compose_file=$4 env_file=$5 keep=$6 health_url=$7 health_timeout=$8 rollback=$9
verify_script=\${10:-} verify_timeout=\${11:-900} verify_rollback=\${12:-0} budget=\${13:-3600}
deadline=$((SECONDS + budget))
# Seconds left of the budget (at least 1) and the smaller of a step's own limit and that rest.
remaining() { local left=$((deadline - SECONDS)); (( left < 1 )) && left=1; echo "$left"; }
within() { local left; left=$(remaining); (( $1 < left )) && echo "$1" || echo "$left"; }
release="$root/releases/$sha"
fail() { echo "SF_DEPLOY_ERROR=$1"; exit 4; }
command -v docker >/dev/null || fail docker-missing
docker compose version >/dev/null 2>&1 || fail compose-missing
if command -v flock >/dev/null; then
  exec 9>"$root/.sf-deploy.lock"
  flock -w "$(within 600)" 9 || fail lock-timeout
fi
[ -d "$release" ] || fail release-missing
[ -f "$release/$compose_file" ] || fail compose-file-missing
if [ -n "$verify_script" ]; then [ -f "$release/$verify_script" ] || fail verify-script-missing; fi
if [ -n "$env_file" ]; then
  case "$env_file" in /*) env_path=$env_file ;; *) env_path="$root/$env_file" ;; esac
  [ -f "$env_path" ] || fail env-file-missing
  ln -sfn "$env_path" "$release/.env"
fi
previous=""
if [ -L "$root/current" ]; then previous=$(readlink "$root/current"); fi
echo "SF_DEPLOY_PREVIOUS=$(basename "\${previous:-none}")"
# The compose file may use SF_RELEASE_SHA, e.g. as a build argument or image label of the release.
compose() { local dir=$1; shift; SF_RELEASE_SHA=$(basename "$dir") timeout --kill-after=10 "$(remaining)" docker compose --project-name "$project" --project-directory "$dir" --file "$dir/$compose_file" "$@"; }
healthy() {
  [ -z "$health_url" ] && return 0
  local until=$((SECONDS + $(within "$health_timeout")))
  while (( SECONDS < until )); do
    if command -v curl >/dev/null; then
      curl -fsS -o /dev/null --max-time 10 "$health_url" && return 0
    elif command -v wget >/dev/null; then
      wget -q -O /dev/null -T 10 "$health_url" && return 0
    else
      echo "SF_DEPLOY_ERROR=http-client-missing"; return 1
    fi
    sleep 3
  done
  return 1
}
# Each phase reports itself when it starts and again with its start time and duration when it ends, so a hung deploy names its phase.
phase() {
  local name=$1 began=$SECONDS status=0 at; shift
  at=$(date -u +%H:%M:%SZ)
  echo "SF_DEPLOY_PHASE_START=$name"
  "$@" || status=$?
  echo "SF_DEPLOY_PHASE=$name start=$at duration=$((SECONDS - began))s status=$status"
  return "$status"
}
start() {
  phase build compose "$1" build || return 1
  phase up compose "$1" up --detach --build --remove-orphans --wait --wait-timeout "$(within "$health_timeout")" || return 1
  phase health healthy
}
verify() {
  [ -z "$verify_script" ] && return 0
  phase canary run_verify
}
run_verify() {
  local status=0
  ( cd "$release" && SF_RELEASE_SHA=$sha SF_DEPLOY_PROJECT=$project SF_DEPLOY_COMPOSE_FILE=$compose_file SF_DEPLOY_RELEASE_DIR=$release \
      timeout --kill-after=10 "$(within "$verify_timeout")" bash "$release/$verify_script" ) >&2 || status=$?
  if [ "$status" = 0 ]; then echo "SF_DEPLOY_VERIFY=passed"; return 0; fi
  echo "SF_DEPLOY_VERIFY=failed"; return 1
}
# Switches "current" to the new release and removes what it no longer needs.
reconcile() {
  local kept dir
  # phase runs this with "||", which disables set -e: a failed switch must be returned explicitly, not masked by the housekeeping below.
  timeout --kill-after=5 "$(remaining)" ln -sfn "$release" "$root/current.next" || return 1
  timeout --kill-after=5 "$(remaining)" mv -Tf "$root/current.next" "$root/current" || return 1
  kept=1
  while IFS= read -r dir; do
    dir=\${dir%/}
    [ "$dir" = "$release" ] && continue
    if (( kept < keep )); then kept=$((kept + 1)); continue; fi
    # Pruning is housekeeping: a release the deploy user cannot remove (e.g. files owned by another user)
    # must not fail a deployment whose new release is already active.
    timeout --kill-after=5 "$(remaining)" rm -rf -- "$dir" 2>/dev/null || echo "SF_DEPLOY_PRUNE_FAILED=$(basename "$dir")"
  done < <(ls -1dt "$root"/releases/*/ 2>/dev/null)
  # Every deployment builds images and build cache that nothing removed: only dangling images went, so each release
  # left its tagged images (app:<sha>) and the BuildKit cache grew without bound (Hostinger disk alerts 2026-11-23).
  # --all drops every image of this project no container uses; a rollback to a kept release rebuilds it. The build
  # cache is shared by all projects on the host, so only entries unused for three days go.
  timeout --kill-after=5 "$(remaining)" docker image prune --all --force --filter "label=com.docker.compose.project=$project" >/dev/null 2>&1 || true
  timeout --kill-after=5 "$(remaining)" docker builder prune --force --filter until=72h >/dev/null 2>&1 || true
}
verified=1
if start "$release" && { verify || { verified=0; [ "$verify_rollback" != 1 ]; }; }; then
  phase reconcile reconcile || exit 1
  if [ "$verified" = 0 ]; then echo "SF_DEPLOY_RESULT=verify-failed"; exit 5; fi
  echo "SF_DEPLOY_RESULT=deployed"
  exit 0
fi
if [ "$verified" = 0 ]; then
  echo "Release $sha failed its verification" >&2
  if [ -n "$previous" ] && [ -d "$previous" ] && [ "$previous" != "$release" ]; then
    if start "$previous"; then echo "SF_DEPLOY_RESULT=rolled-back"; exit 3; fi
    echo "SF_DEPLOY_RESULT=rollback-failed"; exit 2
  fi
  echo "SF_DEPLOY_RESULT=failed"; exit 2
fi
echo "Release $sha failed to start; recent logs:" >&2
compose "$release" logs --no-color --tail 80 >&2 || true
if [ "$rollback" = 1 ] && [ -n "$previous" ] && [ -d "$previous" ] && [ "$previous" != "$release" ]; then
  if start "$previous"; then echo "SF_DEPLOY_RESULT=rolled-back"; exit 3; fi
  echo "SF_DEPLOY_RESULT=rollback-failed"; exit 2
fi
echo "SF_DEPLOY_RESULT=failed"
exit 2
`;

export function remoteValue(output: string, key: string): string | undefined {
  return [...output.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].at(-1)?.[1]?.trim();
}
