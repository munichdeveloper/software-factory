**Failed production deploys** (software-factory#1106, kind `deploy-failed`). The broker polls the Business OS event bus
(`GET <address>/api/events`, token as `Authorization: Bearer`) at its start and every 5 minutes, all pages until `hasMore` is false.
Only `deployment.completed` and `deployment.failed` events with `data.version` 1, `data.production` true and a registered
repository (by `data.repositoryId`) count; everything else is skipped. The cursor (`factory_deploy_cursor`) and the state per
repository and environment (`factory_deploy_state`) are stored in one transaction and survive a restart. The event's `time`
decides, so duplicate and late deliveries do not move the state wrongly. Once 30 minutes have passed since the first failure after
the last success, the item is stuck: repository-wide, one issue per repository and environment in the factory repository, no ops
run. Further failures neither reset the clock nor open a second issue. The issue names repository, environment, commit, time and
link of that first failure; check the current deploy state in the repository first. The next successful deploy of the environment
ends the hang and the agent closes the issue. Deploys that never start or never finish send no event and are not seen.

**Restart of a deploy that did not reach the server** (software-factory#1040). Runners of some clouds cannot connect to the
target; a new job gets a new runner. For each new failed deploy event the broker reads the log of the linked job
(`…/actions/runs/<run>/job/<job>`) and re-runs the failed jobs of that run if the upload ended because the SSH connection timed
out (`ssh: connect to host … port …: Connection timed out`, then `Deployment upload failed (exit 255)`). Nothing on the server
has changed at that point. Any other failure (build, canary, broken transfer, wrong key, unreadable log) is only reported.

- Only a completed run of the event's repository, and only for a job of the run's current attempt. So one event, also a repeated
  one after a broker restart, restarts an attempt at most once.
- Not if a newer deploy exists: a later success of the environment or a later failure of another run on the event bus (a
  failure whose link names no run counts as another one), or a
  newer run of the same workflow that is running, waiting or has run (also one that then deployed nothing; `skipped` ones do
  not count). A deploy of another workflow that is still running has sent no event and is not seen.
- From attempt 4 (`run_attempt` of GitHub) on there is no restart; there is no own counter.
- Each restart logs `factory-deploy-rerun` with repository id, run and attempt; an error while reading or restarting logs
  `factory-deploy-rerun-failed` and is not retried. Neither stops the polling.
- The 30 minutes above are unchanged: if the restart succeeds there is no issue, otherwise it opens as before.

- `FACTORY_EVENT_BUS_URL` (base address of the Business OS) and `FACTORY_EVENT_BUS_TOKEN`: if either is missing, nothing is
  polled, no `deploy-failed` item is reported (an open one is closed) and everything else runs unchanged. In the production
  stack the address stands in the Compose file and the token comes from the GitHub secret `BROKER_EVENT_BUS_TOKEN` through
  `.sf-deploy.env`.
- **Outage.** If the bus is unreachable, answers with an error or invalid JSON or takes longer than 15 seconds, the broker logs
  `factory-event-bus-failed` with a code (never the token or the address), keeps the cursor and tries again after 5 minutes.
  Reconciliation, starts, merges and ops passes go on; known failures stay reported.
