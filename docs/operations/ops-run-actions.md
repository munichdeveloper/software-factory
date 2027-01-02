**Actions instead of a change** (software-factory#817). One place decides what a hanging pull request needs: the ops run. The merge
pass starts no rework for a red required check; `execution.maxRetries` does not limit it. Besides changing code, a run may propose
one of seven actions, by leaving the workspace unchanged and starting its summary with `Action: <kind>`: `rerun_failed_checks`, `wait`,
`update_branch`, `ready_for_review`, `rereview`, `ask` or `follow_up_issue` (the instruction of every run names them). The broker carries
it out, once per run. The first two are described here, the others below:
- `rerun_failed_checks`: it restarts the failed jobs (`rerun-failed-jobs`) of the workflow runs of the current head that contain a red
  required check, without a new commit. If the checks are red again, the changed state gets the next run.
- `wait`: it does nothing and orders no further run for this state. The agent looks again at the next change of state (an approval
  given, a check that ran again, a new head or base).
The run decides from the context: job-log tails, merge status and held-back changes. A pull request that waits for the approval of a
held-back GitHub folder change and reports nothing else blocking is named in the context with the approval ID and the files; the fitting
outcome is `wait`. Each action is one `ops-action` entry of the audit log. The agent still never merges and never approves.


**Merge reason and two more actions** (software-factory#838). The hang context of a pull request names why the merge step hangs:
GitHub's `mergeable_state`, the last explanation of the merge flow (phase and text of the merge status display), the required checks
that are not green yet, whether the branch is behind the base, draft yes/no and the number of open review threads. Two further results
use the same format (`Action: <kind>` as the first line of the summary, workspace unchanged):
- `update_branch`: the broker updates the branch to the base with the merge flow's own branch update (GitHub update-branch, expected
  head sha). It fits when the merge waits for strictly current required checks and the branch is behind (`BEHIND`).
- `ready_for_review`: the broker marks a draft ready for review. Only for pull requests of the Factory or with `sf:automerge`.
Guardrail in code: only these actions; the agent never merges, never approves and changes no configuration. Each action runs at most
once per pull request head (a second proposal for the same head is not carried out). Each one is an `ops-action` entry of the audit log.

**New AI review: `rereview`** (software-factory#977). The merge pass checks a rejected or deferred head only after a new commit, a changed task or
changed configuration. That does not help when the review failed for a technical reason without a finding about the change (a missing base
file, the context limit, a time limit, a model error). The run leaves the workspace unchanged and starts its summary with `Action: rereview`.
It does not fit findings about the content: a code change solves those.
- The broker journals a `merge_rereview` event on the pull request (status text: "Neues KI-Review auf Anforderung des Ops-Laufs"). The next
  merge pass reviews the same head against the same base afresh; stored review results of that head are not reused. The risk assessment may be
  reused. The fresh result is stored like any review.
- At most one `rereview` per head and base. A further one is not carried out and is audited as `order-failed` ("nicht ausgeführt").
  Each executed `rereview` is an `ops-action` entry of the audit log.
- The hang context of a pull request names the last step reached (coding, validation, PR checks, AI review, merge), the AI review's decision with
  its full reason, and the number and list of its findings, explicitly also "none (keine Befunde)". A review without findings is not solved by a code
  change; this is context for the run's decision, not a lock.

**Asking a person: `ask`** (software-factory#839). A hang that needs a person (a decision, a release, a missing detail) no longer ends as a
dead end with standard text. The run leaves the workspace unchanged and writes its summary as
```
Action: ask
Question: <at most 500 characters>
Options:
- <option 1>
- <option 2>
Recommendation: <the recommended option and why>
```
with 2 to 4 options and a recommendation (an incomplete question is not posted). The Factory then
- comments once in the task's `sf:ops` issue (created if none is open) with question, options, recommendation and the link to the pull
  request or task, and posts a message to Slack `#factory-todo` (the `attention_required` channel) where Slack is configured. The monitor
  lists the task under "Wartet auf dich".
- keeps at most one open question per task. While it is open the ops agent orders no further run for the task.
- reads the answers: a comment of a person (not a bot) with write access to the repository on that issue, made after the question. The
  next ops run gets question and answer in its context as `<untrusted-data>`. Comments of others are ignored. **An answer is never an
  approval**: `/harness approve` stays the only way to approve; the run still never merges and never approves.
- without an answer after 24 hours, reminds once (comment and Slack); after that the task stays visible as a dead end (`sf:ops` issue)
  and no run is ordered until someone answers.
Guardrail: the run never asks for secrets in plain text. The instruction says that credentials come through the usual ways (the Vault or
SF Manager). The question is shown as data (`@` defused, secrets masked). The question is an `ops-action` entry of the audit log.
- Details: question, options and recommendation are the run's own text and shown as data (`@` defused; in the Slack message also `&`, `<`, `>`
  escaped). The Factory's question and reminder comments carry the marker `<!-- sf:ops-ask -->` and never count as an answer. An incomplete
  `ask` is audited once and the next run is told why its question was not asked.

**Follow-up issue for a cause outside the task: `follow_up_issue`** (software-factory#840). A hang can lie outside the task: a red base nobody
repairs, a missing build environment, a fault of the Factory itself. The run leaves the workspace unchanged and writes its summary as
```
Action: follow_up_issue
Repository: <owner/name of the affected repository, or munichdeveloper/software-factory for a Factory fault>
Title: <one line>
Description: <observation, goal, suggestion; may span lines>
```
(an incomplete result is not carried out; it is audited once and the next run is told). The Factory then
- creates the issue in that repository with the label `triage` only, never `harness:managed` or `harness:ready`; it names the task and the ops
  run, and nothing starts it automatically. Text is the run's own: secrets masked, `@` and `/harness` defused.
- creates at most one issue per task and cause: the key is task, repository and title (case and spacing ignored). A later run that names the
  same cause gets the existing issue.
- marks the task: a comment on the task issue and the monitor text "wartet auf <repo>#<n>". While the follow-up issue is open the task gets no
  further ops run. Once it is closed, the next ops run starts with a note about it in its context.
Guardrail in code: only repositories registered with the Factory (otherwise nothing is created, the rejection is audited and the next run is told),
only the label `triage`. Creating, rejecting and failing are `ops-action` entries of the audit log (#802).

**Rules and the decision block** (software-factory#1216, step 1 of #1207). Every solution of an ops run is assigned to a rule:

- **Rule 1, do it at once and report afterwards:** it costs nothing, is easy to reverse and has no real downside.
- **Rule 3, ask first** (`Action: ask`, with a recommendation and alternatives): everything that concerns money, login, permissions or database
  migrations. **If the assignment is unclear, Rule 3 applies.**
- Until further notice a new service or a new package is Rule 3: it is only named as an option in a question, never built in.
- Before replacing something (another service or package) the run checks whether the cause can be fixed under Rule 1.
- Throttled mails or notifications: a new error reports at once, an ongoing one appears in a summary with its count and since when. Outages,
  security messages and login mails to users are never throttled.
- Every report names the cause, what was done, the way back and further options.

These rules lift nothing: a person still releases migrations, login, relaxed permissions and money (#1112), the stop after repeated errors or a
spent budget stays (#1115), and checks, AI review and risk assessment apply as to every change. Credentials are never asked for in plain text
(Vault or SF Manager).

A run that changes code or proposes an action other than `wait` ends its summary with this block (`blocked` and `wait` need none). The whole
summary stays within 1600 characters, as a longer one is cut in the journal and the block is then incomplete.
```
Decision:
Rule: <1 or 3>
Rule reason: <why this rule>
Occasion: <the cause>
Options considered:
- <option>
Choice: <what is done>
Reason: <why>
Cost: <euros, 0 if free>
Rollback: <how to undo>
```
For `Action: ask` the block is required as well. It counts as Rule 3, and the question's options and recommendation are the options considered and
the choice (`Options considered:` and `Choice:` may be left out).

**No entry, no solution.** The Factory reads the block and writes exactly one `ops-decision` entry (`details.kind: "decision"`, see
[ops-audit-log.md](ops-audit-log.md)) per run with a decision, before it publishes the change, runs the action or posts the question. It does none
of these when

| `problem` | Reason |
|---|---|
| `missing` | there is no block |
| `incomplete` | a line is missing, empty or given twice, or `Rule:` is not plainly 1 or 3 |
| `rule3` | the block says Rule 3, but the run changes code or proposes an action instead of asking |
| `cost` | Rule 1 with a cost that is not 0 (also unknown) |
| `restricted` | Rule 1 whose `Rule reason:` or `Occasion:` names money, login, permissions or migrations (a word list; a denial counts as well) |
| `package` | the change adds a dependency to a `package.json` that neither the base nor the continued pull request has |

Then the Factory writes `order-failed` with `kind: "decision"` and `problem`, and tells the next ops run why. A refused change gives the run's
result the status `blocked` (no dead end of its own) and the artifact `urn:sf-ops-decision-refused:<problem>`. If the entry cannot be written,
nothing is published and no action runs. New services and packages of other ecosystems than npm are not detected by code; only the run's own
assignment covers them.

**Report.** After publishing a solution under Rule 1 the Factory comments once on the task issue: cause, what was done (with the pull request
link), way back, further options, the rule with its reason, and that a reply starting with `Veto` has the solution taken back (recognizing the
veto is a follow-up task). The run's texts are quoted, `@` is defused and credentials are masked. Actions without a pull request get the entry,
not this comment. Once the pull request is merged or closed, the ops agent writes a further `ops-decision` entry with `details.kind: "outcome"`
and `merged` or `closed`.
