#!/usr/bin/env bash
# Deployment canary of the runtime host (software-factory#27), run by the docker-ssh deployment as deploy.verify once
# the new release is healthy. One small task in the acceptance repository (FACTORY_CANARY_REPOSITORY in the broker's
# deployment environment) has to get from start to journaled result; see docs/temporal-runtime.md. Without that
# variable the canary is skipped. Exit 0: passed or skipped; anything else fails the deployment.
set -euo pipefail
compose() { docker compose --project-name "$SF_DEPLOY_PROJECT" --project-directory "$SF_DEPLOY_RELEASE_DIR" --file "$SF_DEPLOY_RELEASE_DIR/$SF_DEPLOY_COMPOSE_FILE" "$@"; }
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
status=0
line=$(compose exec -T runtime-broker node dist/runtime/main.js canary --release "$SF_RELEASE_SHA" --timeout "${SF_CANARY_TIMEOUT_SECONDS:-840}" | tail -n 1) || status=$?
echo "$line"
[ "$status" = 0 ] || { echo "Canary failed (exit $status)"; exit 1; }
case "$line" in *'"outcome":"skipped"'*) exit 0 ;; esac
# The broker's own reconciliation of the acceptance repository must not have reported an error meanwhile.
repository_id=$(printf '%s' "$line" | sed -n 's/.*"repositoryId":\([0-9]*\).*/\1/p')
# Transient GitHub gateway errors (502, 503, 504) followed by a successful reconcile are ignored by the broker's own filter.
reconcile_status=0
compose logs --no-color --since "$since" runtime-broker 2>/dev/null \
  | { grep -E '"event":"factory-reconcile(-failed)?"' || true; } \
  | compose exec -T runtime-broker node dist/runtime/main.js canary-reconcile --repository-id "$repository_id" || reconcile_status=$?
[ "$reconcile_status" = 0 ] || exit 1
echo "Canary passed"
