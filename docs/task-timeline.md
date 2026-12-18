# Task timeline (Gantt, software-factory#744)

`GET /v1/timeline?repository=<owner>/<name>&issue=<n>` (monitor or manager token, read-only) answers where the time of one task went:
lanes of bars from the grant (`harness:ready`, or `harness:managed` where that is the grant) to the last step after the merge. The
monitor draws it as a Gantt chart on its page `/timeline`.

- **Aufgabe**: `Warten auf Start` from the grant to the first intent; markers for creation, grant, refused starts, closing.
- **Lauf n** (one lane per execution, from the journal's `intent`): `Vorbereitung` (intent until the executor's Actions run exists:
  context, survey, router, dispatch), `Runner-Warteschlange` (run created until its first job starts), the executor's own jobs
  (`Coding`, `Validierung`, other jobs as preparation), `Ergebnis übernehmen` (last job until the result is journaled: poll and
  publication). Without a matching Actions run one bar `Lauf` spans intent to result.
- **PR #n**: the open pull request, the `pull_request` runs of its last 8 heads (the pull request's commits, the heads named in the journal and the current head), markers for review, handover, rework request and merge.
- **Nach Merge #n**: the runs on the merge commit (CI on the default branch, deploy).

`totals` sums the bars per kind; `busyMs` is the union of all bars except waiting and the open pull request, `idleMs` the rest of
`leadMs`: time in which nothing of the task ran (queue, poll intervals, waiting for a slot or a person).

The broker reads it from GitHub on demand, bounded (issue, 3 pages of its timeline, 5 of comments, up to 4 pull requests, the runs of
the last 12 executions with their jobs, the runs of each head and merge commit, plus the pull request's commits (`pulls.listCommits`); usually 15 to 50 requests, `requests` in the
answer, `truncated` when something was left out) and caches it for two minutes per task. Nothing is stored.
