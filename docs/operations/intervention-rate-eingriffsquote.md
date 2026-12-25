## Intervention rate (Eingriffsquote)

The central measure of how autonomous the Factory is: how often does someone from outside have to step in? The broker keeps
an incident log and computes the rate from it. It only measures; nothing in the Factory reacts to an incident.

**Definition.** An *intervention* (incident) is a write action from outside on a Factory task or its pull request, or the
Factory's hand-over to a person (escalation). Runs ordered by the Factory's [ops agent](ops-agent.md) count as well:

- (a) commits of an account other than the Factory's on the branch of a Factory pull request;
- (b) a Factory task is closed through a pull request the Factory did not create (head branch `sf/issue-<n>/…` or `sf/stack-<n>`);
- (c) a person closes a Factory pull request without a replacement, removes `harness:failed`, `harness:blocked`, `sf:needs-human` or `sf:blocked`, or edits the issue text while the task is blocked or failed;
- (d) escalation: the Factory sets `sf:needs-human` on its own pull request to hand it over (not when the label only asks for a merge approval), gives a task up (attempts used up, review rework exhausted, blocked without a pull request) or the worker reports `blocked`;
- (e) a run the ops agent ordered (ops run or conflict run): stored with the trigger `ops-action`, `actor: ops-agent` and `escalation: false`, one incident per ordered run (no 24-hour grouping). It counts in `incidents` and `interventionRate`.

*Not* an incident, but counted separately per repository and day as approvals (`approvals`): the start grant
(`harness:managed`, `harness:ready`), merge approvals (`/harness approve`, the monitor button) and run approvals above the
subscription limit. Actions on the same task with the same trigger within 24 hours are one incident (`actions` counts them);
a person's later action on an escalated incident sets it to `gelöst`. A *completed task* is a Factory issue whose pull
request was merged (a stack pull request into the default branch counts once) or that was given up. The rate is
incidents ÷ completed tasks in the window. Both count on the day the task completed: an incident reported late (an old
hang the ops agent finds) lands on its task's day, not on the day it was reported. Incidents of tasks not completed yet are left out of the rate and reported as `openIncidents` until the task
completes.

**Detection** uses what each reconciliation reads anyway, plus what the merge pass sees; it needs no extra GitHub request.
Label removals are found by comparing with the previous reconciliation, kept in memory: after a broker restart the first
reconciliation detects none. The Factory's own removal of `sf:needs-human` (on the pull request or only on the task) is no
person's reset. Recording an action runs under a database lock per task, so concurrent reconciliations create no duplicates. Only facts of the last 24 hours become incidents; history before the deploy is not filled in.
The module (`start`, `coding`, `validation`, `merge-review`, `merge-conflict`, `checks`, `deploy`, `other`) comes from the last
Factory state before the intervention (merge step, validation, attempts used); nothing detects `deploy` yet.

**Fields** of an incident (table `factory_incidents`): `occurredAt`, `repository`, `issueNumber`, `prNumber`, `trigger`
(`foreign-commits`, `replacement-pr`, `person-reset`, `issue-edit`, `escalation`, `ops-action`), `symptom`, `cause` (default `unklar`),
`measure`, `actor` (`factory`, `person`, `ops-agent`), `result` (`offen`, `gelöst`, `eskaliert`, `fehlgeschlagen`),
`effort` (`actions`, `durationMs` until resolved, `costUsd` of the task's known model calls since, otherwise null),
`module`, `escalation`, `lastActionAt`, `resolvedAt`. Open incidents become `gelöst` when the task is merged and
`fehlgeschlagen` when it is given up.

**Endpoints** (same authentication as `/v1/metrics`: manager or monitor token, read-only):

- `GET /v1/incidents?days=&repository=` – the incidents with all fields, newest first (default 7 days).
- `GET /v1/intervention-rate?days=&bucket=day|week&repository=` – per repository and in total (`total`, `repositories[]`):
  `incidents`, `escalations`, `completedTasks`, `interventionRate`, `tasksWithIncidentShare`, `codingRuns` and
  `incidentsPerCodingRun` (every coding run, rework included), `approvals`, `openIncidents`, as the sum over the window and as `series`
  per day or week, plus `modules` (incidents per module). Default: 7 days, per day. Without completed tasks
  `interventionRate` is `null`, not 0.
