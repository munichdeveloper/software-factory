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
- **Specification or dependencies** (missing acceptance criteria, an open `Depends on`): fix the issue text or close
  the dependency; the block clears on the next reconciliation.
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

Completed runs without a worker callback are recorded as durable terminal
results by an allowed manager transition, so later Actions-run retention expiry
does not turn a known failure into an uncertain dispatch.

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

## No progress (`no_progress`)

The broker's sanity check (`src/runtime/sanity.ts`, `monitoring:` in the configuration) reports every open task and every
Factory-managed pull request (own PRs and `sf:automerge` PRs) that has not moved for `monitoring.noProgressMinutes`
(default 120). Progress is a change of queue stage, status label, latest attempt or phase, pull request head, merge step
or check state. The finding names the issue or pull request, stage, the Factory's own reason and the minutes waited; it is
posted once to the monitoring Slack channel (recommended: `#factory-todo`), posted again as resolved when progress resumes,
and listed in `GET /v1/repositories/{id}/findings`. `GET /v1/queue` marks the entry or pull request with `stalledSince`
and `stalledReason` while the finding is open. The clocks live in the broker's memory: after a restart they start over and
the first pass opens no time-based finding.

What to do, by stage or step in the finding:

- `awaiting-grant`: set `harness:ready` (marked "waiting for a person").
- `awaiting-approval`, `awaiting-subscription-approval`: approve or cancel the run in the SF Manager or SF Monitor.
- Pull request step `approval-required` or `handover` (`sf:needs-human`): approve with `/harness approve` on the pull request, or review and merge it.
- `awaiting-pr`, `failed`, `blocked`: review and merge the pull request, revise the task text, or clear the block.
- `refused`, `retry`, `queued`, `running`, pull request steps `checks`, `checks-failed`, `conflict`: nothing a person must do by rule; look at the reason code, the queue entry and the broker log. A refusal with a waiting period ends by itself, red checks need a fix or a re-run.

A contradiction is reported at once, without waiting: stage `retry` ("the Factory retries on its own") although no run
is active, no retry is scheduled and none was started in the last reconciliation, for example a failed latest attempt
while the task's own pull request is open. Nothing acts on it automatically: close or revise the pull request, or
revise the task text, so that the Factory can start the next attempt.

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
