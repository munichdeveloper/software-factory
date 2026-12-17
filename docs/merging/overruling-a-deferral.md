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
id, one comment). A `defer` (like `request_changes` without possible rework) sets no `sf:needs-human`: the PR is
at once a hang for the ops agent, and the `/harness approve <id>` line stays on the PR so a person can still release it
directly. The override is journaled (`merge_defer_overridden`), noted on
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

The concept and its reasoning are in [risk-based-merge.md](../risk-based-merge.md).
