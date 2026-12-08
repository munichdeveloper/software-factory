# AI-reviewed PR decisions and merging

SF v0.4 adds a dedicated PR review/merge phase. Green checks alone never authorize
a merge. The real OpenAI reviewer examines immutable head/base code changes,
complete changed files, trusted default-branch AGENTS.md, checks, review decisions
and unresolved discussions. It returns one structured decision in German:

- `merge`: code is acceptable and evidence is sufficient.
- `update_branch`: code is acceptable, but the branch must first incorporate the
  current base and get new CI plus a new AI review.
- `request_changes`: concrete blocking findings, with file-specific explanations.
- `defer`: insufficient evidence (stub-only tests, facts outside the diff, spec deviations for a person) or a
  workflow waiting in `action_required`. Pending checks, red checks and open review threads never reach a
  `defer`: the merge manager decides them before the review (see below).

### Unchanged base files (`needsFiles`)

The review sees the diff and the changed files only, not the unchanged files of the base commit. When the change
relies on code that is not part of it (a database function, a migration, a type), the review may name up to 10
repository paths in `needsFiles` instead of deferring for missing evidence. If it names paths and has no blocking
finding, the merge manager loads them from the base commit and runs the review once more with them as
`untrustedBaseFiles`. The same size limits and generated-file rules as for the review context apply; a path outside the
repository (absolute, `..`, `.git`), a generated file, a lockfile, a binary or too large file, a file of the change
itself or one missing from the base is refused, and the review sees the reason. There is at most one such extra round
per head. The second review's decision is the one recorded; if it still asks for files, the result is a `defer` whose
reason lists the missing paths.

The decision, findings, explanation, head SHA and base SHA are recorded on the PR.
Decisions are reused only for the same complete input and policy. A changed head,
base, checks, reviews or merge configuration causes a new decision. PR text and
source are untrusted data, never authority to approve or bypass gates. The model
has no tools or GitHub credentials. The task planner cannot execute `merge_pr`.

## One complete first review

The first review of a pull request checks the whole diff against the task's acceptance criteria, item by item, and
lists every blocking finding in that one review; a criterion that is not met is a finding of its own. The next review
of a rework only checks the fixes and regressions, so findings left out of the first review would cost extra rework
rounds.

## The review on GitHub (pull request review with inline comments)

Every fresh AI review is also published as a GitHub pull request review of the reviewed head, so findings show up at
the code lines in "Files changed". The journal comment ("Software Factory – Mergeprüfung") stays the durable record and
the only input of later passes; the GitHub review is display only and is posted once per review (a cached review is
not posted again).

- **Event `COMMENT`, never `REQUEST_CHANGES` or `APPROVE`.** A Factory `REQUEST_CHANGES` would set GitHub's review
  decision to `CHANGES_REQUESTED`, which the merge gate refuses until someone dismisses it, and an `APPROVE` could
  satisfy a required human review. Blocking or not is decided by the journaled review alone.
- **Inline comments.** The model returns for each finding the line in the head version and an exact excerpt of it
  (output only; the journaled review keeps its old shape, so older releases still read it). The Factory anchors a
  finding on the diff line whose text contains the excerpt (the one nearest the stated line), else on the stated line
  if the diff shows it. Findings without such a line (other files, lockfiles, removed files, the PR as a whole) are
  listed in the review body. When GitHub still refuses a line (422), the review is posted again with all findings in the
  body. Where a ruleset of the default branch requires resolved conversations (`required_review_thread_resolution`),
  the Factory posts no inline comment at all, only the body: every open thread would make GitHub report `BLOCKED` and
  hold the merge for a manual resolution. Classic branch protection is not read; the Factory's native mode relies on
  rulesets anyway. A failed publication is logged (`merge-review-publish-failed`) and never holds the merge decision back.
- **No rework from the Factory's own threads.** Each inline comment starts with `<!-- sf-review-finding v1 -->`. An
  unresolved thread whose comments all carry that marker and come from `manager.trustedActors` is not counted as a
  review discussion: it does not block the merge gate and starts no thread rework. Blocking findings already reach
  rework through the journaled review (`execution.rework`); warnings are never reworked. As soon as anyone else replies
  in such a thread, it counts as an open review discussion like any other. Review threads are read page by page (up
  to 1000); each fresh review adds up to 15 threads, so long-running pull requests pass 100.

## Review of a rework attempt (software-factory#352)

When the task of a pull request has an earlier `merge_changes_requested` event (not a merge conflict), the review input adds
`untrustedRework`: the findings of that earlier review (path, severity, explanation), its reviewed head and the diff from
that head to the current head. In such a review a finding is `blocking` only if (a) an earlier blocking finding is not
fixed, or (b) the change since the earlier reviewed head introduces the problem. Every other new problem is reported as a
`warning`; a warning that describes a concrete defect starts with `Folgeaufgabe:` and is listed under "Folgeaufgaben" in the
merge status comment (no issue is created automatically). The earlier findings are part of the review cache key. The diff since
the earlier head is only used when that head is an ancestor of the current head; after a rebase (diverging heads) it is
`null`. A diff with cut-off or missing patches carries `incomplete` (the affected files). In both cases the rework rule does
not apply: the reviewer reviews the whole pull request like a first review and still checks the earlier findings. The first
review of a pull request, without an earlier `merge_changes_requested`, is unchanged.

## Checks and review threads before the review

The merge pass resolves these itself instead of handing the PR to a person (issue #251):

- **Pending checks.** While any check on the head is still running (the Factory's own merge check excluded), or a
  required check is missing, no AI review runs and none is recorded for the head. The pass waits and looks again on
  the next poll or webhook nudge. A check that stays pending longer than 6 hours (fixed internal limit) hands the PR
  over (`handover`, `sf:needs-human`) with the check named.
- **Red checks.** A failed check goes back to rework like `request_changes`; the task carries the check name and what
  it reports (check summary, failed steps). A secret-scanner alert (e.g. GitGuardian) asks the worker to replace the
  flagged value with an obvious placeholder; the Factory never dismisses or marks a finding itself. Without rework
  (`execution.rework` off, `execution.maxRetries` used up, not the latest attempt, not a Factory PR) the PR is handed
  over with the check named. A required check that failed is re-run once first, as before.
- **Open review threads.** Unresolved review comments go back to rework with their texts; the Factory resolves no
  thread itself. The new head is reviewed again after the rework push.
- **Unchanged.** A workflow in `action_required` stays a `defer` (the Factory never opens that gate), and so does
  insufficient evidence. Step and label names (`review-rejected`, `handover`, `sf:needs-human`) keep their meaning.

## Waiting for a predecessor (`Depends on:`)

A line `Depends on: #12, #13` in the PR text names predecessors, with the same syntax as for tasks (`src/state/lifecycle.ts`).
The numbers may be pull requests or issues. The merge pass looks at this line first, before anything else:

- **Open predecessor** (PR not merged, issue not closed): no AI review, no risk assessment, no merge. The check
  "Software Factory / Merge" shows "Wartet auf Vorgänger #n" (neutral) and the status comment says the same.
- **Predecessor PR closed without merge**: it keeps blocking and is reported as "Vorgänger #n ohne Merge geschlossen".
  The PR is handed over to a person (`sf:needs-human`).
- **Predecessor merged** (or issue closed): the normal flow (branch update, checks, review, risk) runs in the next pass.
- **Cycle** (e.g. #5 depends on #6 and #6 on #5): reported as a block and handed over to a person.

Typical use: the critical part lives in its own PR; the rest carries `Depends on: #n` and merges by risk afterwards.

## Opt-in and configuration

```yaml
autonomy:
  profile: autonomous
  overrides:
    merge_pr: allow # approval also supported; deny is the default.
merge:
  enabled: true # false by default, preserving existing installations.
  includeFactoryPRs: true
  adoptLabel: sf:automerge
  method: squash
  updateBranch: true
  requiredChecks: [test-backend, test-frontend, test-docker]
  validationWorkflow: test.yml # Started after a branch update only when it declares workflow_dispatch.
  maxReviewsPerRun: 2 # Fresh AI reviews per pass.
  maxActionsPerRun: 1 # Merges per pass; branch updates are not limited.
  review:
    model: gpt-6.1-sol
    reasoningEffort: high
    timeoutSeconds: 120
    maxOutputTokens: 12000
    maxFiles: 60
    maxContextBytes: 250000
    maxParts: 4 # Larger change sets are reviewed in up to this many parts (1: never).
  postMergeWorkflows: [] # Explicit workflow_dispatch hooks, e.g. docker-publish.yml.
```

Every pass reads every candidate pull request (#381). Branch updates, re-runs of failed
checks, hand-overs and status notes are not limited, so one pull request can never hold the
others back. Only fresh AI reviews (`maxReviewsPerRun`) and merges (`maxActionsPerRun`) are
limited: a merge moves the base, so further merges wait for the next pass, which checks them
against the new base. A pull request left for lack of review or merge budget is handled first
in the next pass.

When a step of one pull request fails (review provider timeout, invalid model answer, GitHub
error), the pass notes it on that pull request and goes on with the next candidate (#391); the
failed one is handled last in the next pass. Only a rate limit or exhausted quota (HTTP 403 or
429) ends the pass early. For an error without a known reason the status names the error class
(`TimeoutError`, `SyntaxError`, `ZodError` ...), never its message.

Generated files are not loaded as full content. The merge reads the validation plan
(`.github/software-factory.validation.json`) from the **base** commit, never the head,
so a PR cannot declare its own files generated. A changed file under the `paths` of a
`generated` entry with `regenerate: true` (e.g. `bundle` via `npm run bundle`) or `summarize: true` (a check-only
entry whose paths hold generated output, e.g. `npx drizzle-kit generate` with paths `drizzle/meta`) enters the
review with `contentScope: "generated"`: only path, status, changed line count and the
generating command, no content and no patch. Such a file never fails with "File cannot be
reviewed completely" and does not count towards `maxContextBytes`. The reviewer judges the
source change; the regeneration check stays a required check, so check gating is unchanged.
Without a valid plan, or for entries with neither `regenerate: true` nor `summarize: true` (a lint over `src`, say), files are loaded in full as before.

A change set whose full review context exceeds `maxContextBytes` is reviewed in
parts (issue #189). Each part stays under the limit and carries `AGENTS.md`, the
PR facts, the list of all other changed files (with their patches while they fit)
and the full content of its own files; a module and its test stay together. A
file that alone does not fit is reviewed by its patch with 200 lines of context
around every hunk, so every changed line is still reviewed. The PR merges only
when every part approves the same head; a part that rejects or defers decides
for the whole PR, and later parts are not reviewed. The review comment names the
number of parts. More than `maxParts` parts are refused with a hint to split the
PR. The risk assessment uses the same parts and keeps the highest class; the
deterministic size and area rules still apply to the whole change set.

Only proven Factory PRs or same-repository PRs explicitly labeled `sf:automerge`
are eligible. The label is an authorization by a repository maintainer to enter
the AI review process, not an instruction to merge. PR bodies cannot enroll work.
Bootstrap creates default `sf:automerge` and `sf:blocked` labels. A custom label
must already exist. Fork PRs, drafts, non-default targets and explicit blocks are
excluded. Closed/blocked source tasks stop Factory PR merges. Candidate discovery
uses the 100 most recently updated PRs; enrolling an older PR updates its position.

`merge_pr: approval` additionally requires an authorized `/harness approve <id>`
comment tied to the exact reviewed head/base, decision and policy. Revocations
are honored. Advisory, dry-run, global disable and merge disable perform no review
or merge mutations. Notifications and merge policy changes do not invalidate
unrelated coding-worker approvals; merge approvals include their own full policy.

## Stale branches and merge conflicts

With `merge.updateBranch: true` (the default) the Factory brings a branch that is
behind its base up to date itself, before any AI review: once the required checks of
the current head are green and that head was not already rejected, it merges the base
into the branch (GitHub "Update branch"), dispatches the validation workflow for the
new head and reviews only that head. A review of a stale state would only be repeated
after the update. Each head/base pair is updated at most once.

A red or pending required check does not skip this update: a branch behind its base is
brought up to date first (note "Basis hat sich geändert; Branch wird aktualisiert und neu
geprüft"), without a rework attempt, and only an updated head that is still red goes to the
re-run and rework or hand-over described below. A PR handed over only because of checks is
picked up again when its base moved. A required check that is red on the base head as well
(same name, one cached read per base sha) is not a defect of the change: the PR waits with
"Basis ist ebenfalls rot" until the base changes.

A branch that conflicts with its base (GitHub `mergeStateStatus` `DIRTY`, or an update
GitHub refuses with a merge conflict) gets no pull-request checks, so the Factory does
not wait for them and does not review it:

- **Generated files first (#515).** Before a conflict rework or hand-over, the broker merges the base into the head in a
  temporary checkout (`regenerateConflict` option of `MergeManager`, see *Isolation*).
  If every conflicting path is covered by a `generated` entry with `regenerate: true` of the validation plan *of the base commit*
  (never the one of the head), it takes the base version of those paths, runs `npm ci --ignore-scripts` and the entries' commands
  with the limits of `src/runtime/regenerate.ts` (300 s each), commits the merge with the regenerated files and pushes it to the
  head branch with a compare and swap on the expected head (`--force-with-lease=<branch>:<head>`; the commit descends from that head,
  so a branch that moved is refused and never overwritten, and nothing is forced). The pull request then goes through
  required checks, validation and review again as after any branch update (journaled as a `branch_update` of the old head and the base,
  so the validation of the new head is dispatched, also in a later pass, and a Factory pull request takes the new head as its own commit),
  and the status comment says that the conflict was resolved by regenerating and names the files. This uses no attempt and does not
  count towards `maxConflictReworks`. If any conflicting path is hand-written, or the regeneration fails or times out, nothing is
  pushed and the conflict is handled as described below. The outcome is journaled once per head and base (key `conflict-regenerate:`:
  a `branch_update` when resolved, a `merge_status` when not resolvable), so later passes do not repeat it; a branch that moved is not
  journaled and the next pass tries again. While a rework of the pull request runs, the step waits (the rework publishes on this branch).
  - *Isolation.* The `npm ci` and the generator are code of the pull request's head, so they never run with the broker's identity,
    environment or credentials: the merged tree is exported without `.git` and the commands run there as the separate
    `sf-validator` account (`sudo -n`, empty environment, processes killed afterwards), like the hosted validation. The credential
    reaches only the broker's own git calls, through their environment (never a command line), in a repository the commands cannot
    reach. Only regular files inside the entries' `paths` are taken back from the export (a symbolic link there refuses the
    resolution, files are opened without following links, and nothing is read back until no process of the account is left);
    whatever a command changes elsewhere is never adopted. Every regeneration gets its own fresh, empty home
    directory (also `npm_config_cache` and `npm_config_userconfig` point into it), owned by that account and removed afterwards, so
    nothing one pull request's code leaves behind (an `.npmrc`, the npm cache, tool configuration) is read by the next one in the same pass.
    The check that no process of the account is left fails closed: only `pgrep` finding none counts, a missing `pgrep` or a refused `sudo` is an error. Where no such account can be used (no passwordless `sudo`) the step is
    skipped without journal entry and the conflict is handled as below, so nothing of the head runs unisolated.
  - *Where it is enabled.* Code of the head must not run next to the broker's secrets or on a runner that is reused afterwards, so
    neither the Actions merge job (`GITHUB_TOKEN`, `OPENAI_API_KEY` in the job; a push with `GITHUB_TOKEN` also starts no
    `pull_request` workflows) nor the Temporal broker container (`GITHUB_APP_PRIVATE_KEY`, database and Temporal access) passes the
    option today. It is for a caller that runs the pass on a fresh runner without secrets and pushes with a token whose pushes
    start the required checks (for example an App installation token); enabling it there is a separate step.
- A Factory pull request of the attempt the Manager can continue (the task's latest attempt when it succeeded or ended
  blocked by a failed validation, or the attempt that published the pull request when a later rework failed), with `execution.rework: true` and
  fewer than 6 conflict reworks of the task over all versions of its text (`maxConflictReworks`, a safety net against cost): the broker journals a
  `merge_changes_requested` event with `cause: conflict` on the task, once per head. A conflict is mechanical, so this
  happens whatever the state of the pull request or the task: also for a draft pull request (failed validation), for a task
  that ended `harness:blocked` or `harness:failed`, and for a task that used all its attempts. Only a task blocked on purpose
  (a `harness:blocked` label set by a person, an unresolved dependency), a closed task and a pull request a person locked
  with `sf:blocked` are not reworked; they stay as they are, without a hand-over, until the block is lifted. The merge pass handles the conflict after the `Depends on:` predecessors (a pull
  request waiting for one waits as before) and before the held-back files in the GitHub folder (#320): their approval
  waits for the rework's new pull request instead of a head that cannot merge. The merge pass journals the event only
  for the attempt the Manager starts the rework from: a pull request of an older attempt, or of an attempt the worker
  itself ended blocked (its validation did not fail), goes to a person instead of waiting for a rework that never comes. The
  Manager starts a rework. The executor applies the previous attempt to the current
  base and leaves git's conflict markers in the files where it collides; the worker
  resolves them and is told so in its review context. A conflict rework stays on
  `workers.coding.agents` and does not escalate to `retryAgents` by itself, nor does it become the rescue
  attempt (`execution.rescue`). A successful conflict rework uses no
  attempt of the task (a failed one counts like any failed attempt, but the attempt limit never stops a conflict rework): every merge into main can make the other open pull requests
  conflict, and counting that used up the attempts of tasks whose work was fine. Each one has a
  new reason by nature (new commits on the base: a rework's result merges cleanly on the base
  it was built on), and only `maxConflictReworks` bounds the series, also after a failed conflict rework. When the attempt it continues
  ended with a failed validation, the rework gets the failed checks and their output in its context as well, so the same
  run can fix them. The Manager marks such a rework in its intent with
  `urn:sf-conflict-rework`; only that marker, never the wording of a review, makes it a conflict rework. The
  rework's pull request replaces the old one and goes through checks, validation and review.
- Everything else (rework off, the conflict limit reached, a pull request adopted with
  `sf:automerge`, an attempt the Manager cannot continue): a `merge_handover` event with `decision: conflict` and the label
  `sf:needs-human` hand it over to a person; with
  `notifications.slack.events.handover_required` that is announced on Slack. Commits a
  person with write access pushes to resolve it are adopted.

Later commits on a Factory pull request (after the published, validated commit) are adopted
when every commit author has write access or is in `manager.trustedActors`. Where an author
does not qualify (a Claude session commits as `Claude <noreply@anthropic.com>`, which GitHub
maps to the unrelated account `claude`), the **pusher** of the head decides: if that account
has write access (or is in `manager.trustedActors`), the commits are adopted whatever the
author identity. The pusher is read from the repository activity
(`GET /repos/{owner}/{repo}/activity`, `ref` = the branch, `activity_type=push`, the push whose
`after` is the head); this costs at most one extra request per adopted head and only when the
authors alone do not qualify. If neither qualifies, the message names the pusher and the
authors. The adopted head goes through checks, validation and review and stays in the monitor
queue under its task.

A failed update caused by a conflict no longer ends the merge pass for the other pull
requests.

## Risk-based auto-merge

With `merge.risk.enabled` every merge candidate also gets a risk class (`low`,
`medium`, `high`, `critical`), decided in parallel to the AI review once the
required checks are green. The class only tightens `merge_pr: allow`: within
`autoMergeUpTo` (default `medium`) the Factory merges on its own, above it a
person approves with `/harness approve <id>` (the id also binds the assessment)
or, with `aboveThreshold: block`, merges by hand. `critical` is never merged
automatically, unless the objection check (below) is switched on. With
`merge_pr: approval` the class is only shown.

### Objection check (merge by default)

With `merge.risk.objectionCheckFrom: high | critical` (optional, off when absent)
a pull request above `autoMergeUpTo` whose review decided `merge`, and whose
class is at or above that value, is looked at once more by a model that asks one
question: is there a concrete reason not to merge this? It gets the diff (same
bounded context and parts as the review), the task text, the review result and
the risk record. A valid objection names the affected change, the concrete
mechanism, the possible impact and the evidence; size, importance or touching a
sensitive path alone are no reason, an intended widening of permissions with a
large blast radius is.

- **No objection:** the Factory merges as if a person had approved. It journals
  `merge_objection_check` (head, base, class, model, result) and writes a
  Mergeprüfung comment saying so.
- **Objection:** an objection is one more review finding, not a reason to ask a
  person. It is journaled on the task like a `request_changes` review (blocking
  findings from the reasons) and the Factory reworks the PR branch, counted
  against the usual rework budget. No `merge_approval_required` event and no
  `/harness approve` line is written; the status says "Einwandprüfung: Einwand,
  Nacharbeit läuft". Once no rework is left, the PR is a rejected review
  (`review_rejected`), which the ops agent takes like any other. A person is asked
  only when a run reports `blocked`. The review of the next head counts the
  objection among the earlier findings.
- **An objection stays (#595):** an objection journaled for a head holds for every
  later head of the pull request, whatever risk class that head is rated (the
  risk model is not deterministic and must not decide it away). A head with the same
  own change (only base updates) gets no new check; the objection is journaled again
  as `carried` and reworked. A head with another own change is checked with the
  rework context: the objection among the earlier findings and the diff since the
  objected head (taken from the pull request's own journal, so also where the task
  journal holds no rework request, e.g. a pull request adopted by label). The
  objection ends only when the check states `earlierFixed` (journaled as `fixed`); with
  a check in parts, every part holding a file the objection names (all parts if it
  names none) must state it. A check that merely finds nothing new keeps the
  objection. Likewise a blocking review stands for a head with the same own change
  (`ownKey` of `merge_review`). A person's approval (`/harness approve`) still
  overrules a standing objection; where the objection check is off, risk is not
  enforced or `merge_pr` needs approval anyway, no objection is enforced.
- **Model error, timeout, unparsable or empty answer:** no objection. Nothing is
  asked of a person and no rework starts; each failed try is journaled and the
  check runs again in the next pass for the same head.
- **Rework head:** the check gets the same rework context as the review (earlier
  findings including earlier objections, and the diff since the earlier reviewed
  head). It may object only if an earlier finding is not fixed, the change since
  the earlier head introduces the problem, or the PR contains a fatal defect
  anywhere (irreversible data loss or corruption, a security hole, a production
  outage). Any other new concern is a warning starting with "Folgeaufgabe:" that
  does not stop the merge and shows in the merge comment. Without a diff since the
  earlier head the whole PR is judged as before. A new head gets a fresh review,
  risk rating and check.

A result is keyed by head, base, review and risk key, so the check runs once per
head and base (failed tries excepted). It never runs for held-back workflow changes, `aboveThreshold:
block`, `request_changes`, `defer`, failed risk assessments or stack part PRs. A
person's `/harness approve` for the head still works, and once a valid approval
exists the check is skipped.

### When an approval carries over a base update

A granted approval stays valid while the pull request's own change stays the same.
With each approval the merge manager journals (`merge_approval_granted`) the
fingerprint of the pull request's own change, the risk class, the task version and
the approver. The fingerprint is the hash of the changed files against the merge
base: per file its path (and the previous path of a rename), its status and its
diff, without the line numbers of the hunk headers, so a base that only moves the
change within the file keeps it. After a branch update (typically the Factory
merging the base in, no other commit) the earlier approval still applies, without
a new `/harness approve`, when all of this holds: the fingerprint is identical,
the risk class is not higher than the approved one, the approver's approval is not
revoked and the task is unchanged. The Factory compares the change itself, not who
updated the branch: a rebase that leaves the own diff identical keeps the approval
as well. The required checks, the merge gate and the new AI review (no
`request_changes`, no `blocking` finding) are checked as always. The pull request
gets the note "Freigabe von @name gilt weiter: eigene Änderung unverändert, nur
Basis aktualisiert."; the carried-over approval is journaled for the new id, so
it also holds in a later pass when the merge did not happen in the same pass
(merge budget `maxActionsPerRun`, a merge gate that is not `CLEAN` yet, a failed
merge call), for a new review of the same head and over further base updates. It
stays the approval of the id the person approved: `/harness revoke <id>` with
that id ends it.

Any other change needs a new approval, as before: a commit that changes the own
diff, a higher risk class, a blocking finding, a revised task, or, for an
approval a person gave for this very head, a new review or risk assessment of
that head. The Factory then says so on the
pull request, on the task and in the Slack approval message ("Die Freigabe von
@name gilt nicht mehr, weil ...") before it posts the new id. Held-back GitHub
folder changes keep their own approval, bound to the pushed head.

### Overruling a deferral

When the AI review for the current head ends with `defer` and has no `blocking`
finding (for example a false alarm of a secret scanner), the merge manager
computes an approval id like the one of the risk gate, bound to repository, pull
request, head, base, review key, review and risk. The status comment, the check
"Software Factory / Merge" and the queue details show the line
`/harness approve <id>` and say that it overrules the deferral. A comment with
the current id from a person who may approve (same identity check as the risk
gate) lets the normal flow continue: required checks, merge gate, merge. If the
risk is also above `autoMergeUpTo`, the same approval covers the risk gate (one
id, one comment). The override is journaled (`merge_defer_overridden`), noted on
the pull request as "Zurückstellung überstimmt von @login", and `sf:needs-human`
is removed.

A person can never overrule `request_changes` or a review with a `blocking`
finding: there is no id, and a matching comment is ignored and reported as "nicht
überstimmbar". The same holds where the Factory does not merge at all
(`aboveThreshold: block`). A new commit, a new base or a new review changes the
id, so an old id has no effect.

```yaml
merge:
  enabled: true
  risk:
    enabled: true
    autoMergeUpTo: medium
    areas:
      - name: Dokumentation
        paths: ['docs/**', '**/*.md']
        class: low
      - name: Datenbankmigrationen
        paths: ['src/main/resources/db/migration/**']
        class: high
```

- Built-in critical paths cannot be lowered: `.github/actions/**`,
  `.github/software-factory.yml`, `.github/software-factory.validation.json`,
  `AGENTS.md` and `CODEOWNERS`.
- Workflow files (`.github/workflows/*.yml`) are judged by content, not by path,
  because a workflow of a pull request runs in its own version and could weaken
  its own required checks. Always `critical`: workflows that include
  `munichdeveloper/software-factory` via `uses:` (the Factory wrappers), and
  workflow files that are added, deleted or renamed. `critical` by a comparison
  of the YAML at base and head (no model): `on:` changed; `permissions:` new,
  widened or removed (workflow or job level); new `secrets.*` references; new or
  changed `uses:` (except a move between pinned commit SHAs of the same action);
  and, in jobs delivering a required check (`merge.requiredChecks`, every job of
  `merge.validationWorkflow`), a removed or renamed job, a new or changed `if:`
  or `continue-on-error`, or a removed or changed `run` command. A file that
  cannot be read or compared as YAML is `critical` (fail closed). Every other
  workflow change (extra steps, `env`, `with` values, caches) counts like normal
  code with at least `medium`. The risk comment names the rule, for example
  "permissions geändert in test.yml". The AI review is told to check workflow
  changes for weakened required checks (for example new `SKIP_*` variables).
- A change covered completely by areas takes the highest area class without a
  model call. Otherwise the AI assessor decides, and touched areas plus the size
  rule (`maxLowRiskLines`, `maxMediumRiskLines`, `maxMediumRiskFiles`) act as a
  minimum. Content decides more than size: an assessment naming authentication,
  permissions or money (factors `auth`, `permissions`, `payments`) is at least
  `high`, even for a one-line change.
- The assessor sees the changed files and trusted `guidance`, never the PR title,
  body, comments or task text. Any failure counts as `critical` and is retried in
  the next pass.
- The assessment is journaled as a `merge_risk` event per head, base and risk
  configuration. A display-only label `sf:risk-<class>` is set by the Factory and
  is never read as authorization. `mode: observe` classifies without gating.

The concept and its reasoning are in [risk-based-merge.md](risk-based-merge.md).

## Change already on the base

If the head adds nothing to the base (an empty comparison, e.g. after a branch update because the same commit
reached the base through another pull request), there is nothing to review. This is not the file limit
(`merge.review.maxFiles`, which only applies when more files changed than it allows). The merge manager closes the
adopted or Factory pull request without merging, with a comment that its changes are already on the base (naming the
base commit), and records it as `stopped` with that reason. A task of the Factory behind the pull request is closed like
a merged one: no rework, no retry.

The decision holds only for the head and base whose comparison was empty. Right before closing, the pull request and its
task are read again: a new commit, a new base, a withdrawn adoption, a block label, or a task that was closed, blocked,
unmanaged or revised meanwhile leaves both open, and the next pass evaluates them again. The decision is journaled on the
pull request (`merge_already_on_base`, with the task and its version) before it is closed; if closing the task fails, a
later pass completes it from that record, as long as the task is still open, managed, unblocked and unrevised. Partially
applied changes are not detected.

## Held-back GitHub folder changes (software-factory#320)

A coding run may change files under `.github/` (CI workflows, Dependabot, templates). Still off limits for it: the files
the SF Manager owns (`.github/software-factory.yml`, `.github/software-factory.validation.json`, Factory wrapper
workflows that `uses:` `munichdeveloper/software-factory`), agent instruction files, `CODEOWNERS` and `.git*` internals.

A workflow file runs with the repository secrets as soon as any branch holds it, so the broker never pushes these files
with the pull request:

1. The publisher opens the pull request without them (with only GitHub folder files: a commit with the base tree) and
   names their id in the pull request text (`<!-- sf-held-back:<id> -->`).
2. It posts one comment "Ausstehende Änderungen im GitHub-Ordner" with a diff per file, the line
   `/harness approve <id>` and, hidden, the exact content. The id is a hash over paths, modes and contents. A change
   whose comment would exceed 60000 characters is not published (`HELD_BACK_TOO_LARGE`).
3. The merge pass neither reviews nor merges the pull request. It waits for `/harness approve <id>` from a person with
   write access (or the check-run / monitor "Freigeben" button) and marks it `sf:needs-human`, also on the task.
4. After the approval it pushes exactly that content as one commit on the head, using a token that also requests
   `workflows: write` (only for this push). A branch on which a held file changed since publication is not
   overwritten (`HELD_BACK_STALE`, handed over). Without the App permission the pull request gets `sf:needs-human`.
5. Required checks, validation and the AI review run on the new head. The pull request is always `critical`; the given
   approval covers exactly the pushed head, so it merges without a second approval. Any later commit needs a new
   `/harness approve` for the then shown id.

Stacks: a stack pull request that brings GitHub folder files to the default branch is `critical` too.

Required GitHub App permission: repository permission **Workflows: Read and write**, accepted on the installation.

## Check run on the pull request

The broker shows the merge pass as the check run **Software Factory / Merge** on the head of each pull request it
handles (issue #208), next to the repository's own checks under "Checks". It says where the pull request stands and
why, in the Factory's own words:

| Merge step | Check run |
| --- | --- |
| required checks pending, AI review running, merging | in progress |
| approval needed (with risk class, threshold and `/harness approve <id>`), review asks for changes, handed over | completed, *action required* |
| required check failed, conflict, gate, stopped, branch updated, error | completed, *neutral* |
| merged | completed, *success* |

### Approval button

Where a person can approve, the check run carries a requested action (button): **Freigeben** while the check waits
for approval (`approval-required`), and **Überstimmen** (description "Zurückstellung überstimmen"; GitHub limits
the label to 20 characters) when the AI review deferred (`defer`) without a `blocking` finding. The button's
`identifier` is `a:` plus the first 18 characters of the same approval id as `/harness approve <id>`, so it is bound to
head, base, review and risk. There is no button for `request_changes`, for a `blocking` finding, or for risk
`critical` (a person merges those themselves).

GitHub sends the click as a `check_run` `requested_action` webhook to the SF Manager (sf-manager#77), which
forwards it with the manager token to `POST /v1/repositories/<id>/check-approval` with `repository`, `pullRequest`,
`head`, `identifier`, `login` (the `sender.login` of the click) and `deliveryId`. The broker applies it only when
`canApprove(login)` holds (the identity check of `/harness approve`), the head is still the one the button was shown
for and the identifier matches the current approval id; a button left over from an older head answers
`409` and does nothing. The approval is journaled on the pull request (`merge_check_approval`) with the audit comment
"Freigegeben von @login über den GitHub-Check", and counts like an approval comment from that person (a later
`/harness revoke <id>` still withdraws it). A repeated delivery id is ignored. The merge continues with the next
merge pass, which a click triggers.

A new head gets its own check run; the one on the old head stays. The check run is display only: the merge pass
ignores it when it evaluates required checks and gates, so it can never block a merge, and a failure to write it never
fails the pass. It is written only when its status, conclusion or text changes, and after a broker restart the existing
check run of a head is updated instead of a second one being created.

It needs the GitHub App permission **Checks: Read & write** (accepted in each installation). The broker requests it with
a separate token limited to `checks: write`; without it, the check run pauses for six hours, logs
`factory-check-run-disabled` once and everything else runs unchanged. `merge.checkRun: false` turns it off for a
repository; leaving it out keeps it on.

## Technical gates remain mandatory

A positive AI decision is necessary but insufficient. Immediately before merging,
SF re-reads the PR and requires unchanged head/base, current enrollment, resolved
discussions, no changes-requested or required-review state, native `CLEAN` status,
strict effective GitHub PR/status-check rules, and success of every configured and
native required check on the exact head (a required job its workflow skipped on purpose,
for example path-based CI, counts as passed, as on GitHub; missing, pending or neutral
does not). Other pending/failed checks also block.
No truncated/binary/missing source context receives an approval. Effective rulesets
must enforce strict up-to-date required checks; classic-only protection is currently
insufficient for this verifier. SF never weakens repository rules or uses bypass flags.

The Merge API receives the exact reviewed head SHA. GitHub enforces repository
rules at mutation time, including strict-base freshness. Updates use GitHub's
expected-head branch update API, never force pushes or local hooks. Any ambiguity
or provider failure stops mutation for the rest of that run and posts a reason.

## Execution, CI and recovery

Install the updated wrapper, not only the Action pin. It separates read-only task
management, a trusted merge job (contents/PR write, checks/status read), and Slack
reconciliation. No target code is checked out or executed in the merge job. CI
completion (`workflow_run` for the template's `Test` workflow), default-branch pushes
and scheduled/manual manager runs drive reconciliation. Change the workflow name
in the trigger for repositories whose product CI has a different display name.

A branch update is journaled before mutation, waits for the new head and explicitly
dispatches product CI as supplementary evidence. GitHub may create PR workflows in
`action_required` after a `GITHUB_TOKEN` branch update. A maintainer must inspect
the workflow changes and select **Approve workflows to run** on the PR. SF reads
these exact-head runs, explains the gate and never approves or bypasses it.
Green `workflow_dispatch` jobs do not satisfy native PR required checks; an eligible
PR/push workflow must pass before GitHub reports `CLEAN`. See
[GitHub required-check guidance](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
and [workflow token triggers](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).
A new AI decision is required after that update; it never
merges in the same iteration. Unknown update outcomes are quarantined until native
state changes. Successful merges are journaled and adopted PRs enter the existing
bot-only Slack notification flow. Trusted merge intents plus native facts recover
notifications even when the completion receipt was lost.

GitHub suppresses normal push workflows for `GITHUB_TOKEN` mutations. Optional
`postMergeWorkflows` therefore explicitly dispatch trusted, named workflows after a
confirmed merge. Each must support workflow_dispatch on the default branch. Receipts
avoid ordinary repeated dispatches, but ambiguous cross-service failures can repeat
a dispatch; downstream workflows must be idempotent. Confirmed closed bot merges
are reconciled for missing completion receipts/hooks. Optional hooks whose workflow
is not installed yet are deferred until a later reconciliation. This feature does not deploy
code by itself. A merge of workflow files may require repository permissions beyond
those available to an installation; GitHub rejection is reported, never bypassed.
