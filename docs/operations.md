# Operations and recovery

Bootstrap, then schedule/manual manager runs. Supervised workers require the
exact approval command from a decision or summary. `factory.enabled: false` on
the default branch prevents further activity; separately cancel already-running
Actions for immediate termination. Manual dry_run previews one manager run.

Keep the wrapper filename/config and `Factory worker <executionId>` run name
stable. Intents/results must remain in Issue comments; artifacts are optional.
An explicitly applied blocked label stays blocked until it is cleared, including
when dependencies are closed. Automatic blocks have a mandatory `block_intent`
record tied to the first native blocked-label change after that record's event
boundary. Specification/dependency blocks clear when their condition is fixed;
dispatch quarantine clears when the original execution resolves. This recovery
does not depend on `reporting.persistDecisions`. A later remove/reapply is a new
block and never inherits an older automatic origin, even for the same actor.
Unknown/legacy block provenance is treated as explicit and requires manual clearing.

### Unblocking a task

Why a task is blocked decides how to resume it:

- **Blocked by a person** (`harness:blocked` applied by hand): remove the label.
- **Specification or dependencies** (missing acceptance criteria, an open `Depends on`, a text beyond the coding
  request limits): fix the issue text or close the dependency; the block clears on the next reconciliation.
- **Blocked by the worker** (its result was `blocked`, for example because the sandbox could not run a check): removing
  the label is not enough. The journal still holds that result for this task version, so the Manager applies the label
  again. Revise the issue instead: any change to its title or body is a new task version without that result, so the
  block clears and the next attempt starts (with a ready grant where `autonomy.startGrant` requires one). Say in the
  revision what changed, for example that a dependency is now available.

The coding sandbox has no network. Coding runs install the root `package-lock.json` before it goes offline. A worker
that needs a new npm dependency adds it to `package.json` only; the harness then resolves `package-lock.json` after the
agent (on copies, `--package-lock-only --ignore-scripts`, public registry, no npm configuration of the checkout), and a
rework resolves it the same way before `npm ci` (letterflow#34). If installing the locked dependencies still fails, the
run ends with `WORKSPACE_DEPENDENCIES_FAILED` and costs an attempt, unlike a runner failure. The merge review sees npm
lockfiles as their list of added, changed and removed packages, not as a raw diff. With a
validation plan the project's build and tests run in the separate hosted validation job; a worker that reports
`blocked` only because it could not run those checks counts as successful when that validation passes (controla#63).
When `node_modules` exists in the workspace, the worker runs the project's offline checks itself (type check and unit
tests from the `package.json` scripts, each limited by `timeout` to at most 5 minutes, no installs, no network, no
browser or Docker), fixes what they find and reports which checks it ran; the validation still decides. Executions
dispatched earlier keep the text they were sent (the stored `coding-guidance` effect).

| Failure | Recovery |
|---|---|
| API failure before intent | Retry manager; no worker has been dispatched |
| Crash after intent/dispatch | Match actual runs by execution ID; never blindly dispatch twice |
| Run not yet visible | Intent occupies a slot during visibility grace |
| No run after grace | Block uncertain execution; investigate manually |
| Run exceeds timeout | Cancel overdue run; wait for completion before retry |
| Completed run without result | Treat failed/cancelled; bounded separately approved retry |
| Failed result | Failed lifecycle; propose next concrete attempt |
| Success | Awaiting-pr; digest is not application implementation |
| Task changed before worker | Publish cancelled result for stale input |
| Native Issue closed | Done label; never automatically reopen |
| LLM failure/invalid output | Deterministic reconciliation continues |
| Task text beyond the harness request limits (`Blocked: Akzeptanzkriterium 6 ist 1214 Zeichen lang (höchstens 1000). Bitte kürzen oder aufteilen.`; also more than 20 criteria or a description over 20000 characters) | Blocked at intake: no run is dispatched and no attempt counted. Shorten the named item or split the task; the edited text is a new task version and starts again (with a ready grant where `autonomy.startGrant` requires one). The limits are `harnessRequestLimits` in `src/runtime/coding-contract.ts`; context references the broker adds are trimmed to 1000 characters and capped at 30 |
| Harness rejected the request (`Coding request or artifact rejected:` in the run, `HARNESS_REQUEST_REJECTED`; `Blocked: Der Coding-Harness hat die Anfrage abgelehnt (…)`) | Not retried as an infrastructure failure: the task is blocked with the rejection text. Fix what it names in the issue; the edited text is a new task version and starts again (with a ready grant where required) |

Completed runs without a worker callback are recorded as durable terminal
results by an allowed manager transition, so later Actions-run retention expiry
does not turn a known failure into an uncertain dispatch.

## A failed attempt while the task's own pull request is open

- **Rework again.** If the latest attempt failed (not for infrastructure), the task's only open pull requests are its own
  Factory pull requests, and the merge review or a conflict (`merge_changes_requested`) was recorded for the attempt that
  published that pull request, the Manager proposes the same rework from that pull request again, within the attempt limit
  (the failed rework used an attempt, so the repeat stops there; a conflict rework is the exception: only `maxConflictReworks` bounds it, whatever attempts the task used).
  In ready-label mode the grant that admitted that attempt covers the rework (same task text): the Manager does not move
  the task to `ready` and never applies `harness:ready` itself.
  This also holds after the text was revised: when the pull request belongs to an attempt at the earlier text and a rework
  at the revised text failed, the next rework continues that pull request and names the failed rework too
  (`urn:sf-retry:<id>`). The grant for the revised text that admitted the failed rework carries over; the earlier text's
  grant never does.
- **No retry, no rework.** A plain retry never starts while a pull request of the task is open. If no rework applies
  either, the queue stage is `failed` with the reason `RETRY_BLOCKED_BY_OPEN_PR` (not `retry`), and the status comment
  says what to do: merge or close the open pull request (the Factory then retries on its own), or revise the task text.
- The queue lists every open pull request on the task's own branches (`sf/issue-<n>/<executionId>` of any attempt), also
  when the latest attempt published none.
- **One pull request per task.** The publisher titles a pull request like its issue as admitted (`<issue title> (#n)`,
  cut at a word boundary with `…` to 256 characters); the validation result is only in the body. A rework whose earlier
  attempt's pull request is still open publishes on that branch, with the head its worker continued as parent (and the
  base as second parent where the branch does not contain it yet), and updates title and body of that pull request: no
  new pull request, no "Superseded by". The branch moves only from that head (never forced); if it moved meanwhile, the
  publication stops with `EXECUTION_BRANCH_MOVED`. While such a rework runs, or its publication is recorded but its result
  is not journaled yet, the merge pass neither reviews, merges nor updates the branch (step `waiting`); status and
  published head always come from the same attempt. A head that a later rework without a result for this pull request
  could have pushed is never adopted as a later commit. Without an open earlier pull request (closed, or a fresh start) the
  attempt opens its own branch and pull request. Executions admitted before the issue title was recorded finish with
  the earlier naming (`Implement #n with <Agent>`, one pull request per attempt).

## Stacks: where the executor workflow comes from

A part of a stack builds on the stack branch `sf/stack-<origin>`, but the executor workflow and its release pin are
always the default branch's. Before its first check the broker resolves the head of the default branch once and stores
it as the `executor-base` effect; the wrapper check reads the executor workflow at exactly that commit, the dispatch
ref `sf-temporal-executor/<id>` is created there, and a found executor run must show it as its `head_sha` (also when it
is cancelled). The coding request still carries the stack head as `baseSha`, so the worker's workspace and the
published result build on the stack branch. A stack branch created before a rollout therefore needs no update, the
runtime never writes workflow files, and a rollout on the default branch while a part runs does not change that part's
wrapper. A part dispatched before this rule already has its executor ref at the stack head; `executor-base` then keeps
that commit, so the part finishes unchanged. For a normal task the ref is created at its base and the wrapper is read
there, as before.

A refusal before any executor run exists (`EXECUTOR_WRAPPER_RELEASE_MISMATCH`, `CODING_NOT_AUTHORIZED`,
`REPOSITORY_ID_MISMATCH`, `CODING_EXECUTOR_UNAVAILABLE`) is recorded as a refused start: it uses no attempt of
`execution.maxRetries`, the backoff of refused starts applies, and the start is offered again after it, also where the
ready label is not the grant. The runtime decides this from its own facts only (no stored worker result, no
`coding-dispatch` claim in any phase, a code of that fixed list), never from the text of a worker's result. Codes that
only arise once executor runs exist (`EXECUTOR_RUN_CONFLICT`, `MULTIPLE_EXECUTOR_RUNS`) count as attempts. The
observation field `dispatchRefused` is broker-internal like `route` and `usage`: the HTTP API leaves it out so clients of
earlier releases keep parsing, and only the broker's own Manager records refused starts this way.

## Uncertain dispatch

Dispatch and comment persistence are not a transaction; GitHub provides no
caller-supplied dispatch idempotency key. Automatic retry after an ambiguous
network failure cannot guarantee exactly once. This MVP keeps uncertain intents
active, preferring duplicate prevention over automatic liveness.

1. Inspect queued, pending and completed runs for the exact execution run name.
   A later manager automatically recovers when the run becomes visible.
2. Only after establishing there is no worker (including delayed delivery), an
   administrator may manually dispatch worker mode with the **original** execution
   ID and Issue number. A trusted intent is required. Identical IDs serialize;
   a durable result makes later duplicate invocations no-ops. Never create a new
   competing intent or delete the old one to bypass uncertainty.
3. To abandon work, disable the harness, cancel applicable runs and administratively
   resolve the task. Do not silently mark an uncertain execution failed and retry.

With `execution.engine: temporal` the steps above are automatic: the Manager re-presents an intent without a
runtime record using the original execution ID, and the runtime either starts that one run or returns a definite
rejection that closes the intent. Manual resolution is only needed while the runtime itself is unavailable.

## A pool job is not served

Jobs of switched repositories (`SF_RUNNER=sf-self-hosted`) wait for the runner pool. Every dispense pass (60 s) lists
one run status per switched repository, whatever the creation time, so a re-run of a days-old run counts: `queued`
every other pass, `in_progress` and `waiting` in between. A run found with pool jobs is read on every pass until it
ends, so a matrix or follow-up job queued in a run that is already in progress is seen too. A list returns at most
50 runs; when the page is full, the next list of the same status reads the next page, and after the last page it starts
over at the first. While at most 50 runs are queued, a newly queued run is seen within two passes. With a longer
backlog the queued lists walk through the pages first, so a new run is seen within two passes per page of queued runs
(for example within six passes with 120 queued runs), and from then on read every pass.

The dispense passes run while any repository is switched (checked every `FACTORY_RUNNER_INTERVAL_SECONDS`) and, after
the last repository left the pool (month start), as long as waiting jobs are still tracked, so these jobs are reported
as `repository-not-switched`.

When a pass finds waiting jobs but hands out nothing, the broker logs `runner-not-served` with `repository`, `runIds`
and `reason`, at most once per repository and reason per 10 minutes. This holds for the local slots and while the
remote pool is live:

- `no-idle-slot`: every slot runs a job or holds a configuration; the job is served when a slot ends its job.
- `no-runner-slots`: `FACTORY_RUNNER_SLOTS_DIR` holds no slot directory; check the runner containers.
- `configuration-pending-pickup`: a handed-out configuration is not yet picked up by its runner.
- `jit-configuration-refused (HTTP_nnn)`: GitHub refused the just-in-time configuration, for a local slot or a claim
  of the remote pool; see also `runner-fallback-failed` with `stage: jit`.
- `no-remote-claim`: the remote runner pool is live (local slots drain), but none of its slots claimed a
  configuration for the job yet.
- `repository-not-switched`: the repository left the pool (for example at the month start) while jobs still waited;
  those jobs keep the pool label and need a re-run.

A repository whose switch or runs cannot be read logs `runner-fallback-failed` (`stage: visibility`, `variable` or
`demand`); its waiting jobs keep their wait time until the next successful read. A pool job waiting longer than
30 minutes posts one Slack message per run (also when further matrix or follow-up jobs of the same run wait later;
the run's alert state is kept until GitHub reports the run itself as completed, not only all of its jobs seen so far) to `FACTORY_RUNNER_ALERT_CHANNEL` with repository, run and the last logged
reason, and logs `runner-wait-alert`. A failed delivery logs `runner-alert-failed` and is retried after 1, 2, 4, …
minutes, at most every 30 minutes. To find out why a job is not served, search the broker log for the run id in
`runner-not-served` and `runner-wait-alert`.

## Provider hold: every account is used up

When every account configured for a purpose is verifiably used up, the broker holds that purpose per repository
instead of letting each run or review fail on its own (SF #393). Only definite provider answers count, the same ones the
credit probe uses (`src/runtime/agent-selection.ts`): Anthropic 400 "credit balance" or "reached your specified API
usage limits", the enforced spend limit (or 402); OpenAI 429 `insufficient_quota` or "Quota exceeded"; the Claude
subscription's usage limit (its 5-hour or weekly window, a 429 or Claude Code's usage-limit message); and, for coding,
the Factory's own daily subscription cap. A timeout, a rate limit without a quota code, a 5xx or a network error never
starts a hold.

- **Coding.** When every agent of `workers.coding.agents` (`retryAgents` for an escalated attempt, plus the router's
  coding candidates) is used up or capped, the runtime preflight refuses the start with `PROVIDER_HOLD` before any
  intent exists: no run is dispatched, no attempt is counted and no `harness:failed` is set. The task stays queued; its
  status comment and the monitor queue show the reason, e.g. "Alle konfigurierten Konten erschöpft: Anthropic API, Abo
  (Tageslimit), OpenAI". A run whose probed agents all answered exhausted, or whose agent's provider answered so during
  the run (a run of at most two turns and a few cents whose code job log shows the provider's own answer), ends with
  `PROVIDER_EXHAUSTED` and costs no attempt either, without the limit of three that applies to
  `EXECUTOR_INFRASTRUCTURE_FAILURE`.
- **Lost runs.** A run whose workflow ended without an inner error code (`WORKFLOW_FAILED`, e.g. a deploy restarted the
  runtime while it ran) is a run the runtime lost, not a failure of the agent (SF #458). Like
  `EXECUTOR_INFRASTRUCTURE_FAILURE` it costs no attempt, within the same three free failures per task version, and does
  not escalate to `retryAgents`. A lost rework starts again as the same rework of the same attempt (a conflict rework
  stays a conflict rework and still counts toward `maxConflictReworks`).
- **Merge review and risk assessment.** When the reviewer chain (Claude, OpenAI, the subscription, or the routed
  candidates) or the risk chain answers only with exhaustion, the merge pass makes no further review or risk call. Pull
  requests that wait for one get the step `waiting` with "KI-Review pausiert: alle Review-Konten erschöpft" instead of
  a per-PR error, keep their order, and are reviewed in the next pass after the hold ends. Checks, branch updates and
  merges of already reviewed heads go on.
- **The subscription's usage window.** A usage-limit answer of the Claude subscription counts as exhaustion of that
  account and never asks a person for approval: the subscription is held until the reset time the answer names, or,
  without one, probed again every 15 minutes, and used again on its own. The Factory's own daily cap
  (`FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY`) and its per-run approval (`SUBSCRIPTION_APPROVAL_REQUIRED`) stay as they are.

**Recovery.** While a hold lasts, the broker asks at most once per purpose and repository every 15 minutes with the
existing probe request: for coding, one start goes through and its executor probes every agent before the agent runs;
for reviews, the broker probes its own accounts (the minimal Messages and Responses requests, one tiny Claude Code call
for the subscription). The first successful probe or call lifts the hold and the queue continues in its previous order;
nobody needs to re-apply labels. Topping up a balance only shortens the wait until the next probe.

**How to recognise it.** One Slack message when a hold starts ("SF Coding pausiert" or "SF KI-Review pausiert", with
the used-up accounts) and one when it ends ("… läuft wieder"), in the repository's `attention_required` channel
(`#factory-todo`), never one per task or pull request. `GET /v1/queue` lists the active holds per repository in
`providerHolds` (purpose, since, reason, accounts, next probe); held tasks are at stage `queued` with the hold reason,
and pull requests show the paused step. The broker logs `factory-provider-hold` with `outcome: started` or `ended`, and
the report of each reconciliation names `PROVIDER_HOLD` for the held starts. The hold is kept in the broker's memory: after
a restart the first run or review finds out again.

## Intervention rate (Eingriffsquote)

The central measure of how autonomous the Factory is: how often does someone from outside have to step in? The broker keeps
an incident log and computes the rate from it. It only measures; nothing in the Factory reacts to an incident.

**Definition.** An *intervention* (incident) is a write action from outside on a Factory task or its pull request, or the
Factory's hand-over to a person (escalation):

- (a) commits of an account other than the Factory's on the branch of a Factory pull request;
- (b) a Factory task is closed through a pull request the Factory did not create (head branch `sf/issue-<n>/…` or `sf/stack-<n>`);
- (c) a person closes a Factory pull request without a replacement, removes `harness:failed`, `harness:blocked`, `sf:needs-human` or `sf:blocked`, or edits the issue text while the task is blocked or failed;
- (d) escalation: the Factory sets `sf:needs-human` on its own pull request to hand it over (not when the label only asks for a merge approval), gives a task up (attempts used up, review rework exhausted, blocked without a pull request) or the worker reports `blocked`.

*Not* an incident, but counted separately per repository and day as approvals (`approvals`): the start grant
(`harness:managed`, `harness:ready`), merge approvals (`/harness approve`, the monitor button) and run approvals above the
subscription limit. Actions on the same task with the same trigger within 24 hours are one incident (`actions` counts them);
a person's later action on an escalated incident sets it to `gelöst`. A *completed task* is a Factory issue whose pull
request was merged (a stack pull request into the default branch counts once) or that was given up. The rate is
incidents ÷ completed tasks in the window. Both count on the day the task completed: an incident reported late (an old
hang the ops agent finds) lands on its task's day, not on the day it was reported. Incidents of tasks not completed yet are left out of the rate and reported as `openIncidents` until the task
completes.

**Detection** uses what each reconciliation reads anyway, plus what the merge pass sees; it needs no extra GitHub request.
Label removals are found by comparing with the previous reconciliation, kept in memory: after a broker restart the first
reconciliation detects none. The Factory's own removal of `sf:needs-human` (on the pull request or only on the task) is no
person's reset. Recording an action runs under a database lock per task, so concurrent reconciliations create no duplicates. Only facts of the last 24 hours become incidents; history before the deploy is not filled in.
The module (`start`, `coding`, `validation`, `merge-review`, `merge-conflict`, `checks`, `deploy`, `other`) comes from the last
Factory state before the intervention (merge step, validation, attempts used); nothing detects `deploy` yet.

**Fields** of an incident (table `factory_incidents`): `occurredAt`, `repository`, `issueNumber`, `prNumber`, `trigger`
(`foreign-commits`, `replacement-pr`, `person-reset`, `issue-edit`, `escalation`), `symptom`, `cause` (default `unklar`),
`measure`, `actor` (`factory`, `person`, `ops-agent`), `result` (`offen`, `gelöst`, `eskaliert`, `fehlgeschlagen`),
`effort` (`actions`, `durationMs` until resolved, `costUsd` of the task's known model calls since, otherwise null),
`module`, `escalation`, `lastActionAt`, `resolvedAt`. Open incidents become `gelöst` when the task is merged and
`fehlgeschlagen` when it is given up.

**Endpoints** (same authentication as `/v1/metrics`: manager or monitor token, read-only):

- `GET /v1/incidents?days=&repository=` – the incidents with all fields, newest first (default 7 days).
- `GET /v1/intervention-rate?days=&bucket=day|week&repository=` – per repository and in total (`total`, `repositories[]`):
  `incidents`, `escalations`, `completedTasks`, `interventionRate`, `tasksWithIncidentShare`, `codingRuns` and
  `incidentsPerCodingRun` (every coding run, rework included), `approvals`, `openIncidents`, as the sum over the window and as `series`
  per day or week, plus `modules` (incidents per module). Default: 7 days, per day. Without completed tasks
  `interventionRate` is `null`, not 0.

## GitHub request limit: who uses it, and the reserve

The broker, the SF Manager and everything else that acts as the same GitHub App installation share one core limit
(5000 requests per hour). On 2026-12-06 it stood at 0 for 11 minutes: every reconcile failed with 403, and two finished
coding executions failed at publication. The broker now shows who consumes the limit and keeps a reserve.

- **`github-requests`** (one line per minute with requests) has a `foreign` field per limit window (`core@HH:MM`, the
  window's reset time in UTC): the growth of `used` in that interval minus the requests the broker itself counted (not
  counting `304` answers). It is what other users of the installation (mainly the SF Manager) consumed in that minute.
- **`github-quota-low`** is written once per window when `remaining` falls below 20 %, with `remaining`, `limit` and the
  `own` and `foreign` share of the window so far.
- **`github-quota-reserve`** is written once per window when `remaining` falls below 10 %. Until the reset time GitHub
  reports (`until`), the broker defers non-essential reads: the ops agent's observation pass (no `OBSERVE_FAILED`
  lines meanwhile), the runner fallback's lookups (it keeps its last answer) and the scheduled reconcile of
  repositories whose last reconcile did nothing. Webhook nudges, repositories with running work, publication of
  finished executions, merges and status comments of running tasks keep going.
- **Publication after a rate limit.** A coding execution whose Actions run finished, but whose authorisation or publication
  meets a rate-limit 403 (`x-ratelimit-remaining: 0`, reported as `GITHUB_RATE_LIMITED`), is not failed. The workflow waits
  until the reset time GitHub reports and publishes the stored artifact of the finished run: no new coding run, no attempt
  of the task is used. It waits at most four times (up to an hour each). A 403 that is not a rate limit fails as before
  (`GITHUB_HTTP_403`).
- **`runner-fallback-failed`** with a 403 or 429 is written once per repository, stage and limit window, not once per minute.

## Practical limits

- Install one canonical wrapper. It serializes manager/bootstrap runs. Local
  writes must not overlap it. GitHub has no compare-and-swap transaction across
  labels/comments/dispatches. Fresh snapshots and task-version checks reduce
  races, but a human label edit in the final REST update window can race. The
  implementation preserves all unrelated labels present in its final read; it
  does not claim a distributed transactional lock.
- Issues/comments/PRs paginate for correctness; only selected tasks reach the
  LLM. Large repositories can hit API limits and should retry later. More than
  100 closing links on one PR fails closed, never truncates proof. GitHub caps
  filtered run search results; old results remain durable in comments, while an
  unresolved missing run becomes uncertain rather than redispatched.
- Preserve the journal. Administrators can delete comments or alter trusted
  workflows; admin tampering is outside the persistence guarantee.
- Reusable workflow access, organization policies, registered default-branch
  wrapper and available compatible OpenAI model/secrets are installation
  dependencies. Mock mode requires no paid API access.

## Releases

After review, merge and tag the intended commit `v0.1.0` through normal repository
release procedures. Resolve the release tag to its SHA and install both pins at
that SHA. Upgrades require review of workflow/runtime/config changes and both
pin updates, validation and dry run. Merging and release publication are not
performed automatically by this implementation task.

### The committed bundle

`bundle/factory.cjs` is read only at release commits (installations pin the action to a release commit). Ordinary
pull requests therefore do not touch `bundle/`; this keeps parallel pull requests from conflicting in the 3 MB file.
The release pull request bumps the version in `package.json` and rebuilds the bundle (`npm run bundle`). Between
releases `main` may hold an older bundle; nothing runs from `main`, and the runtime image builds its own bundle from
source. `npm run check:bundle -- <base-ref>` fails when `bundle/` changed without a version change, and when the
version changed unless `bundle/factory.cjs` equals a fresh `npm run bundle`.

## Ops agent

The ops agent (`src/runtime/ops-agent.ts`, software-factory#438) is the proactive part of the broker: no other module calls it,
and the merge pass and the reconciliation do not know it. Every 15 minutes (never more often) it goes through all registered
repositories and looks for stuck work. The search is deterministic (queue view, merge pass state, sanity findings and the
GitHub API, no language model); a pass without a stuck item costs 0 tokens. Each pass writes one log line
(`factory-ops-agent`: repositories checked, stuck items found, model calls). `FACTORY_OPS_AGENT=off` turns it off.

**Stuck** is: an open Factory pull request or one taken over with `sf:automerge` that conflicts with its base; a task or pull
request with `sf:needs-human`, `harness:failed` or `harness:blocked`; a task or pull request whose state did not change for
2 hours; an open sanity finding. States that wait for a person on purpose are not stuck: a missing start grant, a merge approval
above `autoMergeUpTo`, a run approval above the subscription limit.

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
  context, decision step, tools, limits and fingerprints; an item decided at this state is not decided again. A consumed event stays
  the item in every later pass (full or inbox) as long as the observation still shows it: the pull request is open at the event's
  head, the task is there and not closed or waiting for a person, and for `failed`/`blocked` the task is still failed or blocked.
  Then the event is removed and its issue closes like any other. So an issue opened from an event is not closed by the next pass,
  and the same state found as `stalled` after 2 hours is the same item and state, with no second decision.
- **Stalled clock.** "Unchanged for 2 hours" stays only for hangs without an event. The first-seen time of a state is stored in
  `factory_ops_seen`, so a broker restart does not start the clock again, and the base commit is no part of the pull request's
  state, so a moved base alone is no progress.

**No decision while work runs.** An item whose task has an active run gets neither a model call nor an issue, whether it comes from
an event, from `stalled` or from any other detection, and with or without the decision step: the task is starting or running, its
latest run has no result yet, or a rework ordered by the ops agent or the merge pass (cause `ops` or `conflict`) has not started.
An issue it already has stays open. The item is looked at again on the next event or pass (an event item stays in the inbox for
that). A run or order older than 6 hours no longer counts, so a hung run is still reported, after 6 instead of 2 hours.

**Decision step** (software-factory#467). Detection stays deterministic and cheap. For each stuck item of a task or pull request
(new, or whose state fingerprint changed since the last decision) the agent asks a language model **once** what to do: the broker's
text model with the same provider chain as the merge review (Claude API key, OpenAI with the repository's `merge.review.model`, Claude
subscription; `src/runtime/ops-agent-model.ts`), recorded as step `ops-agent`. It gets the facts the broker already has (kind of hang, task text, the task's attempts and results, the latest
merge review with its findings, check state, labels incl. the risk label, the agent's earlier actions on this task version) and a system
prompt with the goal (get the work merged, spend as few tokens as possible, keep existing work, escalate when a person is needed) and the
list of approved tools. The answer is structured: one tool, its argument and a short reason. The state fingerprint is the kinds of hang
plus the pull request's head, base, merge state, labels, checks and merge step and the task's stage and labels; the same state is never
decided twice, so a pass without a stuck item or without a changed state makes no model call.

**Tools:**

| Tool | Effect |
| --- | --- |
| `rework_pull_request(instruction)` | One rework on the open pull request's branch, from the attempt that published it, with the instruction and the review's findings as context. The agent journals a `merge_changes_requested` event with cause `ops` on the task; the Manager starts the rework from it like any review rework (`reworkFrom`, `reworkReview`), marks the intent with `urn:sf-ops-rework`. It needs no new grant, uses no attempt of the task (like a conflict rework; a failed one counts) and never becomes the rescue attempt. One order starts exactly one rework: when it fails, the Manager starts no further one by itself, the decision step runs again. It is allowed in three cases: the merge review rejected the current head (`request_changes`); the task's latest attempt ended blocked by a failed validation (`CHECK_FAILED`) and published this pull request's branch; or a required check (`merge.requiredChecks` or the branch rules' required checks) of the pull request's current head failed (`failure`, `timed_out`, `startup_failure`, `error`; a `cancelled` run or an optional check is no reason). The last two are what ends most tasks as `harness:blocked`. Open threads are no reason, and a merge conflict alone is none either: the merge pass reworks it itself (its conflict rework runs whatever the state of the pull request or task, `docs/merging.md`). With one of the reasons above the order is accepted on a conflicting pull request too; the rework continues on the current base and resolves the conflict as well (the tool text tells the model so). For failed checks the guard also requires that the Manager can continue the branch: it belongs to the latest attempt (which succeeded or ended blocked by its failed validation), or the latest attempt failed after the branch's attempt published it; otherwise (for example a later attempt that ended blocked without publishing) the order would start nothing, so it is refused and the item escalates. The Manager accepts the order (cause `ops`) for an attempt blocked by its failed validation as well, beyond the task's attempts; of the other causes only a merge conflict starts a rework for such an attempt (its conflict rework, `docs/merging.md`), a review's event starts nothing. The rework continues the same branch (no fresh start) and gets the failed checks and their output in its context like a rework after a failed validation (`sf-context validation-failed` / `validation-output`), plus the agent's instruction; for red checks of the head the check names and their reported summary are passed as findings. The decision facts name the failed checks (name, state, whether it is required and an inert excerpt of at most 600 characters of their output: `pullRequest.checks`, `failedValidationChecks`), so the model can judge whether a rework can fix them: an advisory in a dependency audit cannot be fixed by code, there it escalates. All guardrails apply as before (2 actions per task version, repository and daily limits, nothing while the task starts, runs, is queued or in retry, only Factory pull requests of the same repository, nothing for items that wait for a person). It works for a task with no rework left and for a `harness:failed` task with an open rejected pull request. |
| `close_pull_request(reason)` | Closes the pull request with a comment, for work that cannot be saved. |
| `restart_task(instruction)` | Closes the open pull request and records a fresh run from the default branch with the instruction on the task. This costs the most; the prompt says so. |
| `escalate(summary)` | Opens or updates the `sf:ops` issue as before, with the model's summary added. |
| `wait(reason)` | Does nothing, for example when something is already running. A wait holds for at most 2 hours of an unchanged state; then the item becomes an issue. |

**Guardrails** are code, not prompt: at most one action per item and state fingerprint; at most 2 reworks or restarts per task version
(`agentActionLimits.perTaskVersion`); at most 6 actions per repository and 15 over all repositories per day
(`perRepositoryAndDay`, `perDay`); the cost limit `workers.coding.maxCostUsd` applies to the coding run a rework or restart starts. The
agent never merges, never approves, never sets a start or approval label, never changes repository configuration, workflow files or
servers. Items that wait for a person on purpose (merge approval, start grant, a review that deferred) only ever get `escalate` or
`wait`. A tool that is not approved, not applicable (not the task's own attempt, no review that asked for changes, the task runs by
itself, port missing) or over a limit is not executed and becomes `escalate`. Model error, timeout (2 minutes), unparsable answer and
unknown tool become `escalate` as well. A second rejection or failure after an action changes the state, so the decision step runs again
with the earlier actions in its context; the limits keep that bounded.

**Switch.** A tool is used only when it is in `approvedActions` (`src/runtime/ops-agent.ts`): this slice approves `rework_pull_request`,
`escalate` and `wait`. `close_pull_request` and `restart_task` are built and tested but not approved; the model is not offered them and an
answer naming them becomes `escalate`. Without any model key in the broker's environment the agent makes no decision and opens issues as
before. `FACTORY_OPS_AGENT=off` turns everything off.

**Resolve a merge conflict** is prepared (`resolveConflict`: a
conflict run on the pull request's branch with a fixed short order, without using an attempt of the task, limits in the code:
one run per pair of head and base, 2 per pull request and day, 10 per repository and day, cost limit
`workers.coding.maxCostUsd`, model calls recorded as step `ops-agent`), but it is approved only once a runner on the coding
executor exists. Until then the merge pass reworks every conflict of a Factory pull request itself (`docs/merging.md`; also a draft, a `harness:blocked` or `harness:failed` task and a task without attempts left; it uses no attempt of the task, at most 6 per task over all versions of its text), and a conflict counts as stuck only
once it was handed over (`sf:needs-human`) or did not change for 2 hours.

**Status comment.** A task whose own pull request the merge review rejected and which cannot rework any more says so ("the independent
merge review rejected the pull request and no rework is left") instead of "implemented and validated, waiting for a merge".

**Issues.** For every stuck item without a matching action (or whose decision is `escalate`) the agent opens an issue in the repository of the item (repository-wide
items, such as all starts refused, only in the factory repository, `FACTORY_OPS_HOME_REPOSITORY`; when that repository is not
registered the agent logs `HOME_NOT_REGISTERED` and opens no issue for them) and does nothing else. The text is
built from facts: task and pull request as links, kind, since when, the Factory's last status or error reason, what the agent
tried and a suggested next step; text from issues, pull requests and logs appears only as a quote. The issue carries the label
`sf:ops` and never a start label (`harness:managed`, `harness:ready`), so it never starts by itself. There is at most one open
issue per stuck item (recognized by a marker in its text); a changed state is added as a comment, and when the item is gone the
agent comments and closes the issue. At most 10 new issues a day over all repositories; beyond that one collective issue lists
the rest.

**Incident log.** Every action, every decision and every issue is an incident with actor `ops-agent` (module `merge-conflict` for conflicts, cause
from the conflicting files: only lockfiles, only generated files, source code; module from the kind of hang for a decision, `measure` = tool and
reason, `result` open, escalated or failed). An issue and an `escalate` decision count as an escalation, once.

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

**Files.**

| File | Role |
| --- | --- |
| `src/runtime/ops-agent.ts` | Core: detection (`detectStuck`, inbox events through `eventKind`), issue text, daily limits, `approvedActions`, `resolveConflict`, the `OpsAgent` timers (full pass, inbox check) |
| `src/runtime/ops-agent-model.ts` | The decision step's model call (Claude, OpenAI, subscription) |
| `src/runtime/ops-agent-github.ts` | One repository as the agent sees it: queue view, merge pass steps, open pull requests, sanity findings, the `sf:ops` issue calls |
| `src/runtime/main.ts` | Builds one such repository view per binding and starts the agent next to the reconcile schedule |
| `src/runtime/store.ts` | Tables (runtime PostgreSQL) `factory_ops_actions`: every action and issue once per key, the counts behind the limits; `factory_ops_inbox`: the agent's inbox of events; `factory_ops_seen`: the first-seen time of each state (stalled clock) |
| `src/runtime/incidents.ts` | Incident log and intervention rate (software-factory#437) it writes into |
| `tests/ops-agent.test.ts` | Tests |

**What survives a restart.** When a state was first seen unchanged is kept in the broker process and stored after every pass in
`factory_ops_seen`; a restarted broker reads it back, so a "state unchanged for 2 hours" item and a conflict without
`sf:needs-human` (while the conflict action is not approved, a conflict counts only after 2 hours unchanged) keep their clock.
Labels (`sf:needs-human`, `harness:failed`, `harness:blocked`) and sanity findings are found in the first pass, inbox events in
the first inbox check. Its actions, limits and issues survive a restart as well (`factory_ops_actions`, `factory_ops_inbox` and
the marker in each issue). Only the once-per-minute pause of the wake-up is kept in memory.

**Conflict run not wired yet.** `resolveConflict` needs a `ConflictRunner` on the repository view. `main.ts` passes none yet, so
even with the action in `approvedActions` a conflict would become an issue with the note that the broker cannot start a coding
run here. Approving the action therefore needs two changes: the runner and the entry in `approvedActions`.
