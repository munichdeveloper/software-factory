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
