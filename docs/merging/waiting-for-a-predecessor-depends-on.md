## Waiting for a predecessor (`Depends on:`)

A line `Depends on: #12, #13` in the PR text names predecessors, with the same syntax as for tasks (`src/state/lifecycle.ts`).
The numbers may be pull requests or issues. The merge pass reads only the `#n` form (this repository); `owner/repo#n` references are a task feature, see "Links between tasks and pull requests". The merge pass looks at this line first, before anything else:

- **Open predecessor** (PR not merged, issue not closed): no AI review, no risk assessment, no merge. The check
  "Software Factory / Merge" shows "Wartet auf Vorgänger #n" (neutral) and the status comment says the same.
- **Predecessor PR closed without merge**: it keeps blocking and is reported as "Vorgänger #n ohne Merge geschlossen".
  The PR is handed over to a person (`sf:needs-human`).
- **Predecessor merged** (or issue closed): the normal flow (branch update, checks, review, risk) runs in the next pass.
- **Cycle** (e.g. #5 depends on #6 and #6 on #5): reported as a block and handed over to a person.

Typical use: the critical part lives in its own PR; the rest carries `Depends on: #n` and merges by risk afterwards.
