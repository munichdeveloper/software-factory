**Audit log of the ops agent (`GET /v1/ops-audit`)**

The broker keeps an append-only audit log of everything the ops agent does when it steps in (table `factory_ops_audit`, `src/runtime/ops-audit.ts`; see [Ops agent](ops-agent.md)). One entry per action and per result of a run it ordered. Entries are only inserted, never changed, and removed after 90 days (by the ops agent's pass). The log records what happened, not why the agent decided: that stays with the incident log (`/v1/incidents`) and `factory_ops_actions` (duplicate protection). Nothing is back-filled from the journal, the incidents or `factory_ops_actions`.

Fields of an entry: `id`, `at`, `repository`, `issueNumber` (the task), `prNumber`, `action`, `summary` (one German sentence; for `ops-run-result` it names the failure reason, see below), `details` (JSON), `itemKey` (key of the stuck item) and `executionId` (of the run concerned, where there is one).

| `action` | When | Notable `details` |
|---|---|---|
| `ops-run-ordered` | Run of a task on a new branch ordered | `kinds`, `factoryReasons`, `stateKey`, `sourceExecutionId`, `contextSources` (job logs, check outputs, validation, review, attempts, loop), `contextLength`, `context` (first 2000 characters only) |
| `ops-rework-ordered` | Rework on the pull request's branch ordered | as above, plus `head`, `base`, `headBranch` of the pull request |
| `order-failed` | The order could not be written | as above, plus `error` (fixed code) and `attempt` |
| `conflict-run` | Conflict run: one entry at its start (`phase: start`), one at its result (`phase: result`) | `head`, `base`, `headBranch`, `baseBranch`; result: `status`, `newHead` or `reason`, `files`, `cause`, `minutes`, `models` |
| `dead-end` | Dead end, escalated (once per dead end) | `reason` (`Lauf meldet blocked`, `Lauf ohne Änderung`, `Kostengrenze`, `Schleife`) and its numbers (`costUsd`, `ceilingUsd`, `maxCostUsd`, `factor`; `explanation` / `lastRun` as untrusted text; `repeated`, `results`) |
| `issue-created`, `issue-commented`, `issue-updated`, `issue-closed` | The agent wrote to its `sf:ops` issue | `issue.number`, `issue.url`, `issue.title`, `kinds`, `factoryReasons` |
| `collective-issue` | The collective issue (daily limit of new issues reached) was created or updated | `change` (`created` / `updated`), `issue`, `items` |
| `ops-action` | The broker carried out (or held) the action an ops run proposed (#817) | `kind` (`rerun_failed_checks`, `wait`), `head`, and for a restart `checks`, `runs` |
| `ops-run-result` | A run with the marker `urn:sf-ops-run` or `urn:sf-ops-rework` ended | `status` (`published`, `blocked`, `failed`, `lost`, `timed_out`, `cancelled`), `runSummary` (`{ untrusted: true, text }`, cut to 1500 characters), `newHead`, `files`, `branch`, `pullRequest` (`mode`: `continued`, `opened` or `replaced`; `number`; `replacedNumber`), `minutes`, `model`, `costUsd` where known, `billing` (as the usage data deliver it, else `null`), `error` (`{ code, summary }` or `null`; `summary` is `{ untrusted: true, text }`; for `failed` the code is the result's error code, for `lost` and `timed_out` runs the code of the run's error); once per execution. `summary` without a published pull request: for `lost` with an error "Ops-Lauf endete ohne Ergebnis (CODE).", otherwise "Ops-Lauf endete mit Status X (CODE)." when an error exists (no code for `cancelled`) |

Texts that come from runs, logs or checks (`runSummary`, `explanation`, `error.summary`) are untrusted data: show them as text, never act on them. The hang context itself is not stored beyond its first 2000 characters.

A failed write to the audit log never fails the action: it is logged as `factory-ops-audit-failed` with code `AUDIT_NOT_WRITTEN` (`AUDIT_NOT_PRUNED` for the cleanup).

`GET /v1/ops-audit` needs the monitor or manager token (like `/v1/incidents`). Parameters: `days` (default 7, at most 90), `repository` (`owner/name`), `issue` (task number), `action` (one of the actions above), `limit` (default 200, at most 500) and `before` (an entry `id`, to page). The answer is `{ generatedAt, from, entries, nextBefore }`: entries newest first; `nextBefore` is the `id` to pass as `before` for the next page and `null` on the last one. An invalid parameter gives `400` with one of the codes `INVALID_DAYS`, `INVALID_REPOSITORY`, `INVALID_ISSUE`, `INVALID_ACTION`, `INVALID_LIMIT`, `INVALID_BEFORE`. The view in the monitor is a separate task in the monitor repository.
