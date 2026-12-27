## Ops agent

The ops agent (`src/runtime/ops-agent.ts`, software-factory#438) is the proactive part of the broker: no other module calls it,
and the merge pass and the reconciliation do not know it. At the earliest known due time (a state reaching 30 minutes, the end of a GitHub limit pause; every 15 minutes at the latest) it goes through all registered
repositories and looks for stuck work. The search is deterministic (queue view, merge pass state, sanity findings and the
GitHub API, no language model); a pass without a stuck item costs 0 tokens. Each pass writes one log line
(`factory-ops-agent`: repositories checked, stuck items found, conflict runs as `modelCalls`, ops runs ordered as `opsRuns`, and the stuck items per outcome as `ordered`, `waiting`, `deadEnds`, `issues`; `withoutRun` counts the stuck tasks that got no run, are no dead end and have no started run: an order the Manager has not started within 30 minutes counts too (`order-not-started`; for the start decision it stays an active run up to 160 minutes). These are the "Hänger ohne Lauf", which must be 0). An ops run continues the task's open pull request (also a draft on its `sf/issue-<n>/` branch) and starts directly on the agent's order: no block of the Manager holds it back (a harness rejection, protected paths, request limits, the planner, a worker's `blocked`), nor `execution.rework`, the attempt limit, the open pull request limit or the overlap hold. Only an active run, the parallel-worker slots, a runtime refusal, the subscription cap, a person's own `harness:blocked`, open dependencies and missing acceptance criteria stop it. A task that waits for an open dependency without `harness:managed` and without an open pull request is a hang at once (kind `dependency`, the run names the dependency). A refused stage, repository-wide refused starts and a required check that is red on the base commit as well ("main ist rot (Prüfung X)", once per repository and base commit) are hangs at once. Any other task that waits for open dependencies, for a person's own `harness:blocked` or for acceptance criteria is no stuck item at all (no run, no issue, no "Hänger ohne Lauf").
Every stuck item ends in exactly one outcome, logged per item as `factory-ops-item` (repository, task, pull request, `outcome`, `reason`): `ordered`, `waiting`
(reason `active-run`, `waits-for-person` for a closed, never granted or quota-held task, `already-ordered`, `order-failed` where the order itself failed and is tried again), `dead-end` or `issue`. Every stuck task without a run
shows "Hänger ohne Lauf: <reason>" in the monitor. There is no daily budget (software-factory#579). `FACTORY_OPS_AGENT=off` turns it off. A held loop (`ops-loop-held`, #676) is a dead end only while the Manager's loop check still holds the task (#1011). The hold ends once the input changes, e.g. a new pull request head, a new base commit (every config change and rollout is one) or a revised task text.

**Stuck** is: an open Factory pull request or one taken over with `sf:automerge` that conflicts with its base; a task or pull
request with `sf:needs-human`, `harness:failed` or `harness:blocked` (draft pull requests included); a task or pull request whose
state did not change for 30 minutes; a pull request the merge pass left to the agent (merge step `ops`: review `request_changes` without possible rework, `defer`, a conflict or red checks without possible rework, software-factory#837), at once and without `sf:needs-human` (the merge pass neither restarts a red required check nor waits on a red base, a restart is only the result `rerun_failed_checks`, a base-red context names `base-red`; `sf:needs-human` only comes from the agent's dead end and an approval above the risk threshold; the `/harness approve <id>` line of a `defer` stays); an open sanity finding. A Factory pull request (branch `sf/issue-<n>/…`) is no hang of its own once a newer open pull request of the same task exists: the newer one carries the task. Where the task does not list the pull request, the task is derived from the branch, so a red pull request without a linked task is a hang with `task: <n>` instead of `null`; a task in `awaiting-pr` does not block that. A merge approval above `autoMergeUpTo` or a deferred review is a hang
like any other and gets its run. Not stuck: a closed task, a task no person granted, a run at the approval gate, a run approval
above the subscription limit (the quota pause).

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

- `FACTORY_EVENT_BUS_URL` (base address of the Business OS) and `FACTORY_EVENT_BUS_TOKEN`: if either is missing, nothing is
  polled, no `deploy-failed` item is reported (an open one is closed) and everything else runs unchanged. In the production Compose
  stack both are Compose variables, empty by default; values in `broker.env` or `.sf-deploy.env` are overridden by these entries.
- **Outage.** If the bus is unreachable, answers with an error or invalid JSON or takes longer than 15 seconds, the broker logs
  `factory-event-bus-failed` with a code (never the token or the address), keeps the cursor and tries again after 5 minutes.
  Reconciliation, starts, merges and ops passes go on; known failures stay reported.

**Inbox and wake-up** (software-factory#482). The core modules still never call the agent. After every reconciliation the broker
derives its task events (`src/runtime/events.ts`); the newly recorded `attention_required` events (reasons `retries_exhausted`,
`rework_exhausted`, `blocked_without_pr` and `review_rejected`: the merge review rejected the task's own open pull request for its
current head and no rework is left or running, once per task version and head; a task that also used up its attempts keeps
`retries_exhausted`) also go into the agent's inbox, the table
`factory_ops_inbox` in the runtime PostgreSQL. Conflicts handed over are no events yet; they stay with the 15-minute pass.
- **Wake-up.** Every minute the agent looks into the inbox, a database read: with no new event there is no GitHub request and no
  model call. For each repository with a new event it runs a pass for that repository at once, at most once per repository and
  minute (events of the pause wait). A pass for one repository leaves the issues of other repositories and the collective issue to
  the full pass. The full 15-minute pass stays the safety net; it also takes new events and is tried again a minute later when an
  inbox pass was running at its time.
- **Consumed once, after the pass.** A new event is marked consumed only after the pass that read it has looked at its repository.
  A restart or a failed read of the repository before that leaves it new, so the next inbox check takes it; no event is lost.
- **The event becomes the stuck item.** The detection builds the item from the event (kind from the reason: `review-rejected`,
  `failed`, `blocked`; task; pull request) under the key the rest of the detection gives that task or pull request, with the same
  context, ops run, limits and fingerprints; an item whose ops run was ordered at this state gets no second one. A consumed event stays
  the item in every later pass (full or inbox) as long as the observation still shows it: the pull request is open at the event's
  head, the task is there and not closed or waiting for a person, and for `failed`/`blocked` the task is still failed or blocked.
  Then the event is removed and its issue closes like any other. So an issue opened from an event is not closed by the next pass,
  and the same state found as `stalled` after 30 minutes is the same item and state, with no second run.
- **Stalled clock.** "Unchanged for 30 minutes" stays only for hangs without an event. The first-seen time of a state is stored in
  `factory_ops_seen`, so a broker restart does not start the clock again, and the base commit is no part of the pull request's
  state, so a moved base alone is no progress.

**Actions instead of a change** (software-factory#817): besides code, an ops run may propose one of seven actions (`rerun_failed_checks`, `wait`, `update_branch`, `ready_for_review`, `rereview`, `ask`, `follow_up_issue`); see [ops-run-actions.md](ops-run-actions.md).

**Nothing while work runs.** An item whose task has an active run gets neither an ops run nor an issue, whether it comes from
an event, from `stalled` or from any other detection: the task is starting or running, its latest run (an ops run included) has no
result yet, or a rework ordered by the ops agent or the merge pass (cause `ops` or `conflict`) has not started. An issue it already
has stays open. The item is looked at again on the next event or pass (an event item stays in the inbox for that). A run or order
older than 160 minutes (2 h 40 min) no longer counts, so a hung run is still reported, after that time. The limit (`activeRunMaxAgeMs`) is the longest overall limit of a run: maximum coding limit (60 min) + validation allowance (40 min) + maximum dispatch grace (60 min), independent of the repository's configured values.

**Ops run** (software-factory#540, general since #579). A task has exactly two outcomes: **done** (merged) or a **dead end**
(reasons against the merge that cannot be solved without a person, stated in an `sf:ops` issue). The decision step with its tools
is gone (`decisionPrompt`, `decisionAnswerSchema`, the `OpsDecider`, the tools `close_pull_request`, `restart_task`, `wait`,
`escalate`). Instead **every stuck task** gets an **ops run**: the existing coding executor with one general instruction and the full
context of the hang. The run decides itself what to do. Detection (`detectStuck`) is unchanged: a task is stuck when it is `blocked`
or `failed`, or when its state did not change for 30 minutes.

- **Where it works.** With an open Factory pull request of the task (branch `sf/issue-<n>/…`): on that branch, as a rework with cause
  `ops` (the Manager marks the intent `urn:sf-ops-rework`). Without one (blocked or failed before publishing): on a new branch from
  the base, as a run of the task with cause `ops` (the agent journals an `ops_run_requested` event; the Manager marks the intent
  `urn:sf-ops-run`, names the latest attempt like a retry where it failed, and starts no rescue or escalation). Neither uses an
  attempt of the task unless it fails, needs no new grant and is one order, one run. **The status of the latest attempt no longer
  matters** (a failed, blocked, cancelled or infrastructure-failed attempt gets the run like any other); `startable()` and its
  "not continuable" refusal are removed.
- **Instruction** (`opsInstruction`, the same for every item): (1) find out the state of the task and of its pull request, (2) find
  where and why it hangs, (3) take the steps that solve it: change code or tests on the branch, finish the task, or report `blocked`.
  `blocked` is the dead end and comes with a one-paragraph explanation and what a person has to decide, for example a proposed split
  of a task that is too large, or a missing secret or credit. **Environment failures:** when the latest attempt's validation ended as `TEST_INFRASTRUCTURE_FAILED` and a failed check has a `cause` (`timeout`, `tool-missing`; see [../temporal-validation.md](../temporal-validation.md)), the context lists those checks with `cause`, `command` and the output excerpt, plus `environment: true`.
- **Context**, collected right before the order and put in as untrusted data (`<untrusted-data>` blocks, never instructions; at most
  14000 characters, `opsContextMax`, and what the task text leaves of the 20000): the task's stage, status and labels, the latest
  attempt, the kinds of hang, since when, the Factory's last status or failure reasons, and for a pull request its head, merge state
  and merge step; for each red required check the tail of its Actions job log (last 12000 characters, timestamps and terminal
  sequences removed, secrets masked) or a non-Actions check's output; the failed validation output of the latest attempt (also
  without a pull request); the latest merge review's reason, with its findings as `sf-context review-finding` references; the
  earlier attempts. The task text comes first in the description. Several checks share the room; a log keeps its tail.
- **Start decision.** It reads only an active run, the stage of the task, an adopted pull request and the cost ceiling:
  - no run while the task has an active run (starting, running, or an unfinished run or order; one older than 160 minutes counts as hung
    and gets the next run);
  - no run for a task that is no hang: `awaiting-grant`, `awaiting-approval`, `awaiting-subscription-approval`, `closed`. A task
    without a start grant is never started by the agent. A merge approval or a deferred review is a hang and gets its run;
  - no run for pull requests people opened (adopted) or that are not the task's own Factory pull request;
  - once per item state: the state is the kinds of hang without `stalled`, the pull request's head, base, merge state, labels,
    checks and merge step, the task's stage, status and labels, and the latest attempt (a new result, an infrastructure failure or
    a refused start is a new state). The agent goes on ordering runs as long as each one changes the state. The state holds `refusedStarts` (without refused ops orders) and `min(opsRefusals.count, 1)`: a refused ops order changes the state only once, the second refusal leaves it unchanged and ends as a dead end (e).
- **#634:** (1) The hang context carries the output of every red check of the head, required or not, in `<untrusted-data>` blocks, bounded like other check outputs. The annotations of each check run are read as well (`checkOutputs`) and added to the ops order as lines `Finding: path:line detector`; the detector is the annotation title, else its message. At most 20 lines per check; the texts are made inert and cut to 200 characters. (2) The instruction tells the run it may replace the pull request when the problem lies in earlier commits of the branch, not in the current files (secret scanner, huge or binary commit, broken merge history): a summary starting with `Replace:` makes the Factory publish the run's complete change as one commit on a new branch `sf/issue-<n>/<execution>` from the current base, open a new pull request saying `Replaces #<old>` and close the old Factory pull request (the run decides; no force push). `Replace:` is accepted only if the new tree differs from the head tree of the replaced pull request; otherwise `replaced` is cleared and the run goes on working on the same pull request. A continuation whose tree equals the continued head's tree throws `NO_CHANGES`: no commit, no branch movement, no new head. Runs with held-back files are not compared. (3) An ops run that ended without a published result (`failed`, `cancelled`, `timed_out`, not an infrastructure failure) counts as a run that changed nothing: lost runs leave the same state, so the dead end (b) follows instead of new orders.
- **Dead end** is the only stop, and it means exactly this: an ops run found a reason against the merge that it cannot solve (a
  decision only a person can make, a token, secret or setting that must exist before the merge, missing credit, contradictory
  requirements). Configuration that must exist before the merge is no state of its own, it is such a reason. A single refused start, a
  timeout, an infrastructure failure or a red check is **not** a dead end: it is a hang and gets the next ops run. Ops orders refused at the start are counted separately as `context.opsRefusals {count, code}`, not in `refusedStarts`; the first refusal still allows another order. An order the Manager silently does not start after a new task version is journaled as `ops_order_refused` (`reviewKey`, `executionId`, `code`), once per order: an ops order (`merge_changes_requested`, cause `ops`) that names an attempt of an earlier task version gets `OPS_ORDER_SOURCE_OUTDATED`; one that names an attempt that is not a source of the open pull request gets `OPS_ORDER_SOURCE_UNLINKED`. The agent counts these events after the latest intent in `opsRefusals` with the code (`ops-agent-github.ts`). A dead end comes
  from (a) a run that reports `blocked` (read back from the task's log, its explanation goes into the issue as a quote), (b) a run
  that changed nothing (the same state once the ordered run has ended and nothing runs: the next pass), (c) the cost ceiling:
  `workers.coding.maxCostUsd` (default 10 $) times 3 (`opsCostCeilingFactor`), summed over all runs of the task version, or (d) the
  minute ceiling (below), or (e) the second refusal of an ops order for the same state: no new order, but an `sf:ops` issue naming the refusal code (reason `ops-order-refused`). Each opens or updates the item's `sf:ops` issue (escalation) with the reason against the merge and what a
  person must decide, and writes an escalated incident. Reaching the ceiling names the cost; it is never a silent stop.
- **Run history and minute ceiling** (software-factory#781). The hang context lists the earlier ops runs of the same task version, newest first (at most 12): time of the order, result status, error code and the start of the summary, in an `<untrusted-data>` block within `opsContextMax`. The instruction tells the run: if its finding is the same as that of an earlier run (cause in the infrastructure, nothing to do, the same red check), it reports `blocked` with the reason instead of trying again; that becomes the dead end (a) with the `sf:ops` issue as before. Because subscription runs cost 0 $ and never reach the cost ceiling, the run minutes of all ops runs of the task version (order until result, subscription and API) are summed as well. At `opsMinutesCeiling` (180 minutes, a constant in `ops-agent.ts` next to `opsCostCeilingFactor`, no setting) the task ends as a dead end with an `sf:ops` issue and an escalated incident that name the minutes.
- **No budget** (software-factory#579): no daily limit and no limit per task version; the cost ceiling above ends a task visibly,
  and the global limit pause (credit, subscription quota, GitHub quota) holds every run. A run whose order could not be written is
  ordered again on the next pass (three times per state).
- **Result.** A successful run goes the normal way: validation, review, risk gate and merge. The task leaves `harness:blocked` or
  `harness:failed` through the normal lifecycle (pull request published, merged), not through label edits by the agent.
- **Analytics.** The model calls of an ops run are recorded under the step `ops-agent` (the coding usage of an execution whose
  intent carries `urn:sf-ops-rework`), no longer under `coding`.

The agent never merges, never approves, never sets a start or approval label, never changes repository configuration, workflow
files or servers. The action is approved in `approvedActions` (`ops-run`); `FACTORY_OPS_AGENT=off` turns everything off.

**Resolve a merge conflict** is prepared (`resolveConflict`: a
conflict run on the pull request's branch with a fixed short order, without using an attempt of the task, limits in the code:
one run per pair of head and base, 2 per pull request and day, 10 per repository and day, cost limit
`workers.coding.maxCostUsd`, model calls recorded as step `ops-agent`), but it is approved only once a runner on the coding
executor exists. Until then the merge pass reworks every conflict of a Factory pull request itself (`docs/merging.md`; also a draft, a `harness:blocked` or `harness:failed` task and a task without attempts left; it uses no attempt of the task, at most 6 per task over all versions of its text), and a conflict counts as stuck only
once it was handed over (`sf:needs-human`) or did not change for 30 minutes.

**Status comment.** A task whose own pull request the merge review rejected and which cannot rework any more says so ("the independent
merge review rejected the pull request and no rework is left") instead of "implemented and validated, waiting for a merge".

**Issues.** For every stuck item that ends as a dead end (a run that reported `blocked`, a run that changed nothing, the cost
ceiling), and for items out of the agent's scope (an adopted pull request, a broker that cannot order a run; each counts as a "Hänger ohne Lauf") the agent opens an issue in the repository of the item. Repository-wide items (all starts
refused, reconciliation failing) start no run: they are grouped into one open issue per cause and repository, only in the factory
repository (`FACTORY_OPS_HOME_REPOSITORY`; when that repository is not registered the agent logs `HOME_NOT_REGISTERED` and opens
no issue for them), and do not count toward the daily limit. Task and pull-request items always get their own issue. The text is
built from facts: task and pull request as links, kind, since when, the Factory's last status or error reason, what the agent
tried and a suggested next step; text from issues, pull requests and logs appears only as a quote. The issue carries the label
`sf:ops` and never a start label (`harness:managed`, `harness:ready`), so it never starts by itself. There is at most one open
issue per stuck item (recognized by a marker in its text); a changed state is added as a comment, and when the item is gone the
agent comments and closes the issue. At most 10 new issues of tasks and pull requests a day over all repositories; beyond that
one collective issue lists the rest.

**Incident log.** Every action, every ops run and every issue is an incident with actor `ops-agent` (module `merge-conflict` for conflicts, cause
from the conflicting files: only lockfiles, only generated files, source code; module from the kind of hang for an ops run, `result` open,
escalated or failed). An issue and an ops run that reported `blocked` count as an escalation, once.

**Decision after the deploy** (3 days or about 30 Factory runs per action): an approved action stays if the escalations of its
module and the overall intervention rate fall; otherwise it is taken out of the list. Every action comes as its own slice under
this rule, the conflict run first.

**Where it runs.** The agent is no service, container or workflow of its own. It runs inside the broker process
(`npm run runtime:serve`, in production the Compose service `runtime-broker` in
`operations/temporal-runtime/compose.production.yaml` on the runtime host) and ships with every broker deploy from `main`; no
rollout to the target repositories is needed. It looks only at repositories with `execution.engine: temporal`. It talks to
GitHub with each repository's scoped credential (App installation token or `githubTokenEnv`), the same client the
reconciliation uses. Settings:

- `FACTORY_OPS_AGENT=off` turns it off (default: on).
- `FACTORY_OPS_HOME_REPOSITORY` is the repository for repository-wide issues and the collective issue (default
  `munichdeveloper/software-factory`).
- `FACTORY_EVENT_BUS_URL` and `FACTORY_EVENT_BUS_TOKEN` turn on the failed-deploy detection (above).

**Files.**

| File | Role |
| --- | --- |
| `src/runtime/ops-agent.ts` | Core: detection (`detectStuck`, inbox events through `eventKind`), the ops run (`opsRunContext`, limits, masking), issue text, daily limits, `approvedActions`, `resolveConflict`, the `OpsAgent` timers (full pass, inbox check) |
| `src/runtime/ops-agent-github.ts` | One repository as the agent sees it: queue view, merge pass steps, open pull requests, sanity findings, the ops run's order and job-log tails, the `sf:ops` issue calls |
| `src/runtime/main.ts` | Builds one such repository view per binding and starts the agent next to the reconcile schedule |
| `src/runtime/store.ts` | Tables (runtime PostgreSQL) `factory_ops_actions`: every action and issue once per key, the counts behind the limits; `factory_ops_inbox`: the agent's inbox of events; `factory_ops_seen`: the first-seen time of each state (stalled clock) |
| `src/runtime/deploy-events.ts` | Deploy events of the event bus: poller, event filter, state per repository and environment |
| `src/runtime/incidents.ts` | Incident log and intervention rate (software-factory#437) it writes into |
| `tests/ops-agent.test.ts` | Tests |

**What survives a restart.** When a state was first seen unchanged is kept in the broker process and stored after every pass in
`factory_ops_seen`; a restarted broker reads it back, so a "state unchanged for 30 minutes" item and a conflict without
`sf:needs-human` (while the conflict action is not approved, a conflict counts only after 30 minutes unchanged) keep their clock.
Labels (`sf:needs-human`, `harness:failed`, `harness:blocked`) and sanity findings are found in the first pass, inbox events in
the first inbox check. Its actions, limits and issues survive a restart as well (`factory_ops_actions`, `factory_ops_inbox` and
the marker in each issue). Only the once-per-minute pause of the wake-up is kept in memory.

**Conflict run not wired yet.** `resolveConflict` needs a `ConflictRunner` on the repository view. `main.ts` passes none yet, so
even with the action in `approvedActions` a conflict would become an issue with the note that the broker cannot start a coding
run here. Approving the action therefore needs two changes: the runner and the entry in `approvedActions`.

**Public address for coding jobs.** The coding request names the broker's public address from `FACTORY_PUBLIC_URL` so the `validate` and `code` jobs can reach `POST /v1/codex-subscription/token`. The production stack sets it to the runner pool gateway's host (`https://${SF_RUNNER_POOL_HOST}`), which forwards exactly that route to the broker besides the runner pool's; the broker itself stays off the proxy network. Without it the request carries none and the probe counts a Codex subscription entry as `missing-key`. A Codex subscription entry is only sent for private repositories (see [Configuration](../configuration/chatgpt-subscription-codex.md#chatgpt-subscription-codex)).
