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
3. Without `merge.risk.objectionCheckFrom` the merge pass neither reviews nor merges the pull request. It waits for `/harness approve <id>` from a person with
   write access (or the check-run / monitor "Freigeben" button) and marks it `sf:needs-human`, also on the task.
   With `objectionCheckFrom` set (#538) the pull request is reviewed first (the held files are part of the context; only with `aboveThreshold: approval`) and,
   when the review says `merge`, the objection check judges the held files and the rest of the diff, with extra rules for
   workflow changes (permissions, secrets, triggers, unpinned actions, weakened required checks). No objection: the broker
   pushes the files as after an approval (`held_back_pushed` with `objection-check:<key>` as approver) and the merge
   follows on that head. Objection or error: the approval flow above stays; a person's approval replaces the check, and a
   later commit after the push needs a new check. See `docs/risk-based-merge.md`.
4. After the approval it pushes exactly that content as one commit on the head, using a token that also requests
   `workflows: write` (only for this push). A branch on which a held file changed since publication is not
   overwritten (`HELD_BACK_STALE`, handed over). Without the App permission the pull request gets `sf:needs-human`.
5. Required checks, validation and the AI review run on the new head. Its risk has no fixed class `critical`, but a pull
   request with held-back files is always sensitive (hit `.github/` in the risk record) and a successful assessment is at
   least `high`, also for neutral workflow changes and other files under `.github/`; the other rules or the model can
   decide higher (`critical` is named only in the approval request while the files are held back). The given approval
   covers exactly the pushed head, so it merges without a second approval. A later commit is not covered by it and never
   merges on its class alone: it needs a new `/harness approve` for the then shown id or, with `objectionCheckFrom` set
   (step 3), a new objection check without objection.

Stacks: a stack pull request (`sf/stack-<n>`) that brings GitHub folder files to the default branch has no fixed class
`critical` either, but it is always sensitive (`.github/`) and at least `high`. It never merges on its class alone: the
objection check judges it, or a person approves (with `aboveThreshold: block` a person merges).

Required GitHub App permission: repository permission **Workflows: Read and write**, accepted on the installation.
