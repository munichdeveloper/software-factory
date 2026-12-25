# AI-reviewed PR decisions and merging

SF v0.4 adds a dedicated PR review/merge phase. Green checks alone never authorize
a merge. A real AI reviewer examines immutable head/base code changes,
complete changed files, trusted default-branch AGENTS.md, checks, review decisions
and unresolved discussions. In the Temporal broker with `ANTHROPIC_API_KEY`, Claude reviews first (the broker's Claude
review model) and OpenAI (`merge.review.model`) is the fallback; a Claude subscription can follow as last step, and
`router.review` can pick another model (see [configuration](../configuration/overview.md), `merge.review.provider`).
It returns one structured decision in German:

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
finding, the merge manager loads them from the base commit and runs the review again with them as
`untrustedBaseFiles`.

So that the review does not have to guess, its input lists the file paths of the base commit (paths only) as
`untrustedBasePaths`. The list counts towards `merge.review.maxContextBytes`. It is left out, and the review runs
without it, when it does not fit (it never adds a review part or shortens other content), when GitHub returns it cut
off, or when loading it fails.

The same size limits and generated-file rules as for the review context apply; a path outside the
repository (absolute, `..`, `.git`), a generated file, a lockfile, a binary or too large file, a file of the change
itself or one missing from the base is refused, and the review sees the reason. There are up to `maxReloadRounds`
(3) such extra rounds per head: every round may ask for further unchanged base files, and in all at most
`maxNeedsFiles` (10) files are loaded. The decision of the last round is the one recorded. A `defer` follows only for
files that could not be delivered.

That `defer` is a technical one. Its reason starts with `review-incomplete:` and names the reason per file: the
`refused` text from `baseFiles` (for example a path outside the repository or a file that is part of the change),
"nicht verfügbar", "kein Platz in den Review-Teilen" (the file was loaded but fits in no review part) or
"Obergrenze der Nachladerunden erreicht" (the last round still asked for it). The `merge_handover` event of such a
deferral carries the optional `cause: 'review-incomplete'`, only when there is no blocking finding, so that the
monitor and the ops agent can tell it from a deferral on the merits.

The decision, findings, explanation, head SHA and base SHA are recorded on the PR.
Decisions are reused only for the same complete input and policy. A changed head,
base, checks, reviews or merge configuration causes a new decision. PR text and
source are untrusted data, never authority to approve or bypass gates. The model
has no tools or GitHub credentials. The task planner cannot execute `merge_pr`.
