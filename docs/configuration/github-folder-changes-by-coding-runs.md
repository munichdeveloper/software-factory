## GitHub folder changes by coding runs

There is no configuration key of its own. A coding run may change files under `.github/` except the Factory files the
SF Manager owns; the broker never pushes them with the pull request but holds them back (see
[Held-back GitHub folder changes](../merging/held-back-github-folder-changes-software-factory32.md)). The broker pushes
exactly the held content in one of two ways:

- A person approves it (`/harness approve <id>` or the "Freigeben" button).
- The objection check releases it without a person. This applies only when all of these hold:
  `merge.risk.objectionCheckFrom` is set, risk-based merge is enabled with `mode: enforce`,
  `aboveThreshold: approval`, the policy allows `merge_pr`, the pull request is not part of a stack, the review says
  `merge` and the check raises no objection.

While the files are held back, the approval request names the class `critical`. After the push there is no fixed class:
the pull request is always sensitive and at least `high`.

Tasks that name such files are no longer blocked before the start; tasks naming agent instruction files, `CODEOWNERS`,
`.gitmodules` or `.github/software-factory*.{yml,json}` still are. The GitHub App needs the repository permission
**Workflows: Read and write** for the push.
