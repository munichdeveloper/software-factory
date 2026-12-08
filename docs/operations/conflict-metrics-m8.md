## Conflict metrics (M8)

`GET /v1/metrics` carries a `conflicts` object (same period and `repository` filter; monitor or manager token): `repositories[]` and
`total`, each with

- `pullRequests`: Factory pull requests merged or closed (abandoned) in the period; `withConflict` and `conflictShare`: how many of
  them had at least one conflict, and the share. **Target: `conflictShare` under 0.1 (10 %), and no conflict in generated files.**
- `resolved`: conflicts of the period by `regenerated` (generated files regenerated), `rework` (conflict rework, `merge_changes_requested`
  with cause `conflict`) and `person` (`merge_handover` with decision `conflict`).
- `conflictRework`: `runs` and `costUsd` of the conflict reworks, from the usage records of their executions.
- `startWaits`: starts held by the open pull request limit (`prLimit`) or the file overlap check (`overlap`) and their total
  `waitedMs`; `total` adds both.

The broker stores these as runtime events (`GET /v1/events`): `pr_conflict` (`resolution` rework, person, regenerate),
`conflict_rework_run` and `start_wait_ended`. A wait in progress when the broker restarts is not counted. The resolution
`regenerate` is counted when an event carries it; no broker step writes it yet, so it is 0 until one does.
