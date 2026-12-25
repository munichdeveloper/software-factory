## Jev planner

`llm.provider: jev` (broker, Temporal engine; elsewhere it plans like `static`) keeps the static planner's selection of
startable tasks and lets TypeSafe Jev, the model router's decision model, make two decisions on them:

- **Start order.** When more tasks are startable than worker slots are free (`execution.maxParallelWorkers`), Jev is
  asked which task to implement first (at most 16 options). Its probabilities rank the tasks; a priority label
  (`harness:priority-high` / `-low`) still comes first.
- **Start readiness.** Before a task starts, Jev classifies its text as `ready`, `unclear` or `too-large`. A too large
  task is cut into smaller tasks by the Factory ([Size split](#size-split)); only when that split fails, is switched off or
  the task is already a part at the deepest level is it blocked like an unclear one. An unclear task is not started; the
  planner blocks it for its current text, and the status comment says so. A revised
  text lifts the block and is judged again; a person who removes `harness:blocked` starts it as it is. Readiness is
  asked for at most two tasks beyond the free slots per reconciliation.
- **Risk isolation (SF #210).** With risk-based merging enforced (`merge.risk.enabled`, `mode: enforce`) readiness has a
  fourth verdict, `mixed-risk`: the task mixes a risky part (authentication, permissions or roles, money, data
  migrations) with routine work. A text model (Claude first, OpenAI second; Claude uses the broker's planner model, `FACTORY_CLAUDE_PLANNER_MODEL`, default `claude-opus-5-6`, with effort and timeout of `merge.risk.assessor`; `merge.risk.assessor.model` applies only to the OpenAI fallback)
  then writes two follow-up tasks, a routine part that merges automatically and a small risky part that a person
  approves (only where the routine part is releasable to production on its own; otherwise the task is built whole), and the original task is blocked as their origin. If the model finds the parts inseparable, the task starts
  as it is; if it fails, the task is blocked with the reason. The parts themselves are never split again.
  Under `autonomy.startGrant: ready-label` the parts are created with `harness:ready` and admitted on the origin's
  grant (a person with write access labelled the origin ready, and nobody but the Factory changed that label since).

### Size split

A task that is too large for one run is cut by the Factory itself (Johannes, 2026-11-28, SF #315):

1. **Signal.** The Jev planner's readiness verdict `too-large` before the run (`llm.provider: jev`), or, with any planner,
   a run that ended `blocked` with a summary starting `Split:` (the small pull request rule asks the coding agent for
   that).
2. **Parts.** A text model (Claude first, OpenAI second; Claude uses the broker's planner model, `FACTORY_CLAUDE_PLANNER_MODEL`, default `claude-opus-5-6`, with effort and timeout of `merge.risk.assessor`; `merge.risk.assessor.model` applies only to the OpenAI fallback) writes two to four
   tasks in build order, each with a goal and acceptance criteria taken from the original, and marks a part that needs
   the previous one merged first. If it finds no sensible split, a planner-time task starts as it is; if it fails, the
   task is blocked as before. One answer per task text.
3. **Creation.** The parts are ordinary follow-ups (`Origin: #n`, policy `create_followup`, budget
   `execution.maxNewIssues`). Each carries the marker `<!-- harness:size-split-part origin=… part=… of=… depth=… -->`;
   its key is its position, so retries and restarts never create a part twice, and a split whose budget ran out is
   completed in the next reconciliation. A task with parts never starts itself.
4. **Closing.** Once every part exists, the reconciliation closes the original as *not planned* with one comment that
   links all parts.
5. **Start.** Under `autonomy.startGrant: ready-label` the parts are created with `harness:ready` and admitted on the
   original's grant by a person (also for a part of a part, up the chain); under `managed-label` they inherit the
   original's `harness:managed` grant, under `none` they start like any task. A part that builds on the previous one is
   not started while that part is open; this is a planner hold, not a `Depends on:` line, so its ready label and the
   inherited grant stay in place.
6. **Limits.** A part may be split once more (depth 2), never deeper; parts of a risk split are never size-split.
7. **Stack.** The parts form a [stack](#stacks): they are built on and merged into `sf/stack-<origin>`, and reach the
   default branch together.

### Stacks

The parts of a split task reach the default branch, and with it production, only together (Johannes, 2026-11-29). A
part alone is an unfinished feature.

- **Members.** Every part of a [size split](#size-split), and every managed task a person split by hand with a line
  `Stack: #<origin> (<part>/<parts>)` in its text, for example `Stack: #60 (2/3)` (or the `stack` key of the
  [metadata block](links-between-tasks-and-pull-requests.md#links-between-tasks-and-pull-requests)). The count is optional but keeps the
  stack from being proposed before every part exists. Risk splits (risk isolation, SF #210) are no stacks: their
  routine part is only split off when it is releasable on its own, and merges and deploys alone.
- **Building.** A part runs on the stack branch `sf/stack-<origin>` (created from the default branch for the first
  part) and its pull request targets that branch. Parts of one stack run one at a time: a part starts only while no
  other part of its stack has an open pull request or a running attempt (planner hold), so each part builds on the ones
  before it and the branch never moves under a run. A `Depends on:` line between parts keeps working: the part it names
  is closed once it is merged into the stack.
- **Merging a part.** The merge pass reviews a part like any Factory pull request and merges it into the stack branch
  without a person's approval; its risk is assessed and shown, the gate applies to the stack's pull request. No
  `merge.postMergeWorkflows` run, deployments follow the default branch only. The Factory then closes the part's task
  (GitHub closes issues only for merges into the default branch).
- **The stack's pull request.** Once every part is closed, the merge pass opens one pull request from the stack branch
  to the default branch with `merge.adoptLabel`. It is reviewed, risk-assessed and merged like an adopted pull request:
  the review sees the whole change, and above `merge.risk.autoMergeUpTo` a person approves it. One pull request per
  stack: one a person closed without merging is not opened again.
- **Guard.** The Factory never merges a stack part into the default branch, and nothing that is no part of the stack
  into a stack branch.

Jev's settings come from the `router` block (`enabled`, `model`, `minConfidence`, `timeoutSeconds`; no candidates
needed). Without the broker's Jev key, when Jev is unreachable, gives no usable answer or stays below
`router.minConfidence`, the static plan runs. Answers are kept per task version and per set of candidates, so Jev is
asked when something changed, not on every reconciliation. Each decision is logged (`factory-router`, purpose
`planner`) and reported to the router's Slack channel like other routing decisions.
