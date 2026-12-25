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
  # additionalBaseBranches: [premium/backend]   # optional: PRs with sf:automerge on these side branches are merged like those on the default branch
  method: squash
  updateBranch: true
  requiredChecks: [test-backend, test-frontend, test-docker]
  validationWorkflow: test.yml # Started after a branch update only when it declares workflow_dispatch.
  maxReviewsPerRun: 2 # Fresh AI reviews per pass.
  maxActionsPerRun: 1 # Merges per pass; branch updates follow the merge queue.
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

**Required checks (`merge.requiredChecks`)**

`merge.requiredChecks` lists the checks that must be green on the exact head before the Factory merges. Put
**only names of Actions jobs** there. The broker's token reads the jobs of the Actions workflows, not the check runs of
external apps (GitGuardian, code-scanning services and the like). A required check of an external app is never seen
and counts as missing for good: the pull request waits for it ("Prüfung … fehlt oder läuft noch") and never merges.

`requiredChecks: []` is valid and means: this repository deliberately has **no required check**, for example a
documentation repository without a test on pull requests. The default (`test-backend`, `test-frontend`, `test-docker`)
and the upper bound of 30 entries stay as they are.

- With `protection: factory` a validated pull request without any visible check goes through the checks step, the AI
  review and the merge without waiting for a check. The review is told that the repository has no required check by
  design; missing checks alone are then no reason to defer. Independent validation, the AI review, the risk class and
  the approval rules stay prerequisites of every merge.
- With `protection: github` the required checks of the branch rules remain mandatory, as before: without server-side
  rules with strictly up-to-date required checks the Factory does not merge, whatever the list says.
- A check the broker can see that is running or red still holds the merge, with or without a list. A red check run of an
  external app that is not readable does not: GitHub then reports `UNSTABLE`, and the Factory merges as long as every
  visible check is green and its own check run is set.

Every pass reads every candidate pull request (#381). Per pass and repository, only the **front** pull request, the first
one that can advance without a person, is brought up to date with its base, checked and reviewed (merge queue, #921).
Pull requests behind it that lag behind the base get no branch update and no new AI review; their status shows their
place in the queue. A pull request waiting for a person or handed to the ops agent does not hold the queue. See
[Merge queue](../merging.md#merge-queue-921). In addition, fresh AI reviews (`maxReviewsPerRun`) and merges
(`maxActionsPerRun`) are limited: a merge moves the base, so further merges wait for the next pass, which checks them
against the new base. A pull request left for lack of review or merge budget is handled first in the next pass.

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
must already exist. Pull requests on the side branches in `merge.additionalBaseBranches`
take the same merge path as those on the default branch, and the parts of a stack are merged into
their stack branch. Fork PRs, drafts, other non-default targets and explicit blocks are
excluded. Closed/blocked source tasks stop Factory PR merges. Candidate discovery
uses the 100 most recently updated PRs; enrolling an older PR updates its position.

`merge_pr: approval` additionally requires an authorized `/harness approve <id>`
comment tied to the exact reviewed head/base, decision and policy. Revocations
are honored. Advisory, dry-run, global disable and merge disable perform no review
or merge mutations. Notifications and merge policy changes do not invalidate
unrelated coding-worker approvals; merge approvals include their own full policy.
