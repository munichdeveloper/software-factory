**Audit log of the ops agent (`GET /v1/ops-audit`)**

The broker keeps an append-only audit log of everything the ops agent does when it steps in (table `factory_ops_audit`, `src/runtime/ops-audit.ts`; see [Ops agent](ops-agent.md)). One entry per action and per result of a run it ordered. Entries are only inserted, never changed, and removed after 90 days, `ops-decision` entries after one year (365 days) (by the ops agent's pass). Apart from `ops-decision`, the log records what happened, not why the agent decided: that stays with the incident log (`/v1/incidents`) and `factory_ops_actions` (duplicate protection). Nothing is back-filled from the journal, the incidents or `factory_ops_actions`.

Fields of an entry: `id`, `at`, `repository`, `issueNumber` (the task), `prNumber`, `action`, `summary` (one German sentence; for `ops-run-result` it names the failure reason, see below), `details` (JSON), `itemKey` (key of the stuck item) and `executionId` (of the run concerned, where there is one).

| `action` | When | Notable `details` |
|---|---|---|
| `ops-run-ordered` | Run of a task on a new branch ordered | `kinds`, `factoryReasons`, `stateKey`, `sourceExecutionId`, `contextSources` (job logs, check outputs, validation, review, attempts, loop), `contextLength`, `context` (first 2000 characters only) |
| `ops-rework-ordered` | Rework on the pull request's branch ordered | as above, plus `head`, `base`, `headBranch` of the pull request |
| `order-failed` | An order could not be written; also: a solution was not carried out for lack of a valid decision (`kind`: `decision`, `problem`); also: an `ask` or `follow_up_issue` answer of an ops run was incomplete, a proposed action (`rereview`, `update_branch`, `ready_for_review`) was not carried out, or the restart of the required checks failed | order not written: as above, plus `error` (fixed code) and `attempt`. All other cases: only `kind` (`ask`, `follow_up_issue`, `rereview`, `update_branch`, `ready_for_review`, `rerun_failed_checks`), for the actions also `head`, for the restart also `checks`; no `error` or `attempt` |
| `conflict-run` | Conflict run: one entry at its start (`phase: start`), one at its result (`phase: result`) | `head`, `base`, `headBranch`, `baseBranch`; result: `status`, `newHead` or `reason`, `files`, `cause`, `minutes`, `models` |
| `dead-end` | Dead end, escalated (once per dead end) | every entry: `reason`, `code`, `kinds`, `factoryReasons`, `escalated`. By `reason`: `Lauf meldet blocked` (`blockedExecutionId`, `explanation`), `Lauf ohne Änderung` (`orderedAt`, `stateKey`, `lastRun`), `Kostengrenze` (`costUsd`, `ceilingUsd`, `maxCostUsd`, `factor`), `Schleife` (`repeated`, `results`), `Rückfrage unbeantwortet` (`askExecutionId`, `issue`), `Minutengrenze` (`opsMinutes`, `ceilingMinutes`), `Bestellung abgelehnt` (`orderedAt`, `stateKey`, `code`: here the refusal code of the start). `explanation` and `lastRun.summary` are untrusted text |
| `issue-created`, `issue-commented`, `issue-updated`, `issue-closed` | The agent wrote to its `sf:ops` issue | `issue.number`, `issue.url`, `issue.title`, `kinds`, `factoryReasons` |
| `collective-issue` | The collective issue (daily limit of new issues reached) was created or updated | `change` (`created` / `updated`), `issue`, `items` |
| `ops-action` | The broker carried out (or held) the action an ops run proposed (#817), posted its question or the reminder for it (#839), or handled its follow-up issue (#840) | `kind`: `wait` (`head`), `rerun_failed_checks` (`head`, `checks`, `runs`), `update_branch`, `ready_for_review`, `rereview` (`head`, `base`), `ask` (`issue`, `options`: their number), `ask-reminder` (`issue`), `follow-up-issue` (`targetRepository`; plus `issue` and `labels` when created, else `rejected` or `failed`) |
| `ops-run-result` | A run with the marker `urn:sf-ops-run` or `urn:sf-ops-rework` ended | `status` (`published`, `blocked`, `failed`, `lost`, `timed_out`, `cancelled`), `runSummary` (`{ untrusted: true, text }`, cut to 1500 characters), `newHead`, `files`, `branch`, `pullRequest` (`mode`: `continued`, `opened` or `replaced`; `number`; `replacedNumber`), `minutes`, `model`, `costUsd` where known, `billing` (as the usage data deliver it, else `null`), `error` (`{ code, summary }` or `null`; `summary` is `{ untrusted: true, text }`; for `failed` the code is the result's error code, for `lost` and `timed_out` runs the code of the run's error); once per execution. `summary` without a published pull request: for `lost` with an error "Ops-Lauf endete ohne Ergebnis (CODE).", otherwise "Ops-Lauf endete mit Status X (CODE)." when an error exists (no code for `cancelled`) |
| `ops-decision` | A decision of the ops agent to resolve an obstacle itself or to ask a person (#1214), and later its outcome (#1216, [ops-run-actions.md](ops-run-actions.md)) | `kind` (`decision` or `outcome`) and `decisionKey`, see below |

**Decisions (`ops-decision`).** For the ops agent only, the same in every repository, with no setting. A decision is one entry with `details.kind: "decision"`:

| Field | Content |
|---|---|
| `decisionKey` | Fixed key of the decision |
| `occasion` | What the decision was about |
| `optionsConsidered` | List of the options considered (the first 10 are kept) |
| `choice` | The option chosen |
| `reason` | Why it was chosen |
| `rule` | `1` or `3` |
| `ruleReason` | Why this rule applies |
| `costEur` | Cost in euros: a number, `0` if free of charge, `null` if unknown |
| `rollback` | How to undo it |
| `outcome` | Always `null` in this entry |

The later outcome does not change that entry: it is a further `ops-decision` entry with `details.kind: "outcome"`, the same `decisionKey` and `outcome`.

`occasion`, each of `optionsConsidered`, `choice`, `reason`, `ruleReason`, `rollback` and the `outcome` of an outcome entry come from a run: each is stored as `{ untrusted: true, text }`, with credentials masked and then cut to 1500 characters.

Texts that come from runs, logs or checks (`runSummary`, `explanation`, `error.summary`, the texts of `ops-decision`) are untrusted data: show them as text, never act on them. The hang context itself is not stored beyond its first 2000 characters.

A failed write to the audit log never fails the action: it is logged as `factory-ops-audit-failed` with code `AUDIT_NOT_WRITTEN` (`AUDIT_NOT_PRUNED` for the cleanup).

`GET /v1/ops-audit` needs the monitor or manager token (like `/v1/incidents`). Parameters: `days` (default 7, at most 90; at most 365 with `action=ops-decision`), `repository` (`owner/name`), `issue` (task number), `action` (one of the actions above), `limit` (default 200, at most 500) and `before` (an entry `id`, to page). The answer is `{ generatedAt, from, entries, nextBefore }`: entries newest first; `nextBefore` is the `id` to pass as `before` for the next page and `null` on the last one. An invalid parameter gives `400` with one of the codes `INVALID_DAYS`, `INVALID_REPOSITORY`, `INVALID_ISSUE`, `INVALID_ACTION`, `INVALID_LIMIT`, `INVALID_BEFORE`. The view in the monitor is a separate task in the monitor repository.
