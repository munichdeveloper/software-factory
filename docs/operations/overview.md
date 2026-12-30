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

**A started task keeps its text.** From its first run on, a task is worked on, reviewed and merged with the title and
description it was started with (software-factory#1166). Later edits do not change the text in use: the task's version,
acceptance criteria, dependencies and pull request stay as they were, and while the text differs, the status comment says
`Textänderung nicht übernommen, bitte neue Aufgabe anlegen.` They can still cost the approval: if an account without
write access changes the title or description after the approval, the Manager removes `harness:managed` and
`harness:ready`, also from a started task (not in a dry run or with the advisory profile), and comments
`approval withdrawn`; the policy denies every action except `cancel_worker` until a maintainer approves again
(see [security](../security.md)). A change is ordered as a new task, and the old one is
closed. Closing the issue still stops a running worker. A start the runtime refused and a request the harness rejected
(`HARNESS_REQUEST_REJECTED`) are no run: until a run has started, editing works as described below. A start held for the
subscription approval is none either; a run that failed in the infrastructure was started. The text is taken
from the trusted journal: the latest started attempt (`src/state/frozen-text.ts`).

### Unblocking a task

Why a task is blocked decides how to resume it:

- **Blocked by a person** (`harness:blocked` applied by hand): remove the label.
- **Specification or dependencies** (missing acceptance criteria, an open `Depends on`, a text beyond the coding
  request limits): close the dependency, before or after the first run, or (before the first run only) fix the issue
  text; the block clears on the next reconciliation. A task that has run and needs another text is created anew.
- **Blocked by the worker** (its result was `blocked`, for example because the sandbox could not run a check): removing
  the label is not enough. The journal still holds that result for this task version, so the Manager applies the label
  again, and editing the text has no effect. Create a new task that says what changed, for example that a dependency is
  now available, and close this one.

By default the coding sandbox has no network; `workers.coding.registries` opens it to the package registries only
(see below). Coding runs install the root `package-lock.json` before the agent starts. A worker
that needs a new npm dependency adds it to `package.json` only; the harness then resolves `package-lock.json` after the
agent (on copies, `--package-lock-only --ignore-scripts`, public registry, no npm configuration of the checkout), and a
rework resolves it the same way before `npm ci` (letterflow#34). A merge-conflict rework that leaves conflict markers
in `package.json` or `package-lock.json` installs with the base's two files instead; the worker still gets the
conflicted versions and resolves them (#1097). If installing the locked dependencies still fails, the
run ends with `WORKSPACE_DEPENDENCIES_FAILED` and costs an attempt, unlike a runner failure. The merge review sees npm
lockfiles as their list of added, changed and removed packages, not as a raw diff. With a
validation plan the project's build and tests run in the separate hosted validation job; a worker that reports
`blocked` only because it could not run those checks counts as successful when that validation passes (controla#63).
Without `workers.coding.registries`, when `node_modules` exists in the workspace, the worker runs the project's offline checks itself (type check and unit
tests from the `package.json` scripts, each limited by `timeout` to at most 5 minutes, no installs, no network, no
browser or Docker), fixes what they find and reports which checks it ran; the validation still decides.

With `workers.coding.registries: true` the worker's network reaches the package registries (npm, Maven Central, GitHub
Packages with a read token) and nothing else. The worker is then told to install dependencies, build like the
repository's CI and run the relevant tests (for example `npm ci`, `npm test`, `mvn -B test`, each limited to at most
5 minutes), and to skip browser and Docker checks; the validation still decides. See
[Package registries for the worker](../temporal-validation.md#package-registries-for-the-worker). Executions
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
| Task closed, blocked or unmanaged (or its text edited before its first run) before the worker | Publish cancelled result for stale input |
| Native Issue closed | Done label; never automatically reopen |
| LLM failure/invalid output | Deterministic reconciliation continues |
| Task text beyond the harness request limits (`Blocked: Akzeptanzkriterium 6 ist 1214 Zeichen lang (höchstens 1000). Bitte kürzen oder aufteilen.`; also more than 20 criteria or a description over 20000 characters) | Blocked at intake: no run is dispatched and no attempt counted. Before the first run, shorten the named item or split the task; the edited text is a new task version and starts again (with a ready grant where `autonomy.startGrant` requires one). The limits are `harnessRequestLimits` in `src/runtime/coding-contract.ts`; context references the broker adds are trimmed to 1000 characters and capped at 30 |
| Harness rejected the request (`Coding request or artifact rejected:` in the run, `HARNESS_REQUEST_REJECTED`; `Blocked: Der Coding-Harness hat die Anfrage abgelehnt (…)`) | Not retried as an infrastructure failure: the task is blocked with the rejection text. Where no run has started yet, fix what it names in the issue; the edited text is a new task version and starts again (with a ready grant where required). After an earlier run, create a new task |

Completed runs without a worker callback are recorded as durable terminal
results by an allowed manager transition, so later Actions-run retention expiry
does not turn a known failure into an uncertain dispatch.
