**Weekly review (Wochenauswertung)**

Every Monday at 06:00 (Europe/Berlin) the broker reviews the previous ISO week of the Factory and opens one issue with the result. This replaces the hand-made analyses of runs per task, loops, ops runs without effect and lost runs (concept #380, task #841). Code: `src/runtime/ops-review.ts`.

**What is counted.** The numbers are computed deterministically from the broker's own records (runs, the [ops audit log](ops-audit-log.md), closed tasks), in total and for each registered repository:

- runs by kind: first run (`Erstlauf`), rework (`Nacharbeit`, including retries), conflict run, ops run (markers `urn:sf-ops-run` and `urn:sf-ops-rework`);
- results: `success`, `blocked`, lost (failed, cancelled, timed out or without result) and still open;
- tasks completed in the week and their runs (average, maximum, per task);
- ops runs without a code change and the ops outcomes (`code_change`, `rerun_failed_checks`, `wait`, otherwise the run's status);
- tasks with more than 5 runs in the week;
- dead ends (`dead-end` entries of the audit log, by reason).

**What the model does.** A model gets only these numbers and the list of conspicuous tasks (repository, issue number, reason; no task text). It writes findings and at most 5 proposals, preferring removals over additions ("first remove, then build"). It runs on the merge review's provider chain (Claude, then OpenAI, then the subscription where configured) as analytics step `ops-review`. If it gives no answer, the issue is created with the numbers only.

**The issue.** Title `Wochenauswertung KW <n>` in the home repository (`munichdeveloper/software-factory`, or `FACTORY_OPS_HOME_REPOSITORY`) with the label `triage` and no start label, so nothing starts from it. Proposals are a checklist (`- [ ]`); a person decides which to turn into tasks. Nothing is implemented automatically. There is at most one issue per week: the issue carries the hidden marker `<!-- sf-ops-review:<week> -->`, and the broker looks for it (open and closed `triage` issues) before it creates one. A broker restart, a repeated run or a second broker therefore never creates a second issue. After a failed attempt the broker tries again every 30 minutes for the rest of the week. The weekly schedule is on by default; the broker variable `FACTORY_OPS_REVIEW=off` turns it off: its schedule is then not started. It is separate from `FACTORY_OPS_AGENT=off`, which turns off the ops agent only.

**`GET /v1/ops-review?week=<iso-week>`** returns the numbers of a week (for example `2026-W51`; default: the previous week) as JSON: `{ generatedAt, week, from, to, total, repositories, conspicuous }`. It needs the monitor or manager token, like `/v1/ops-audit`. An invalid week gives `400` with `INVALID_WEEK`. The endpoint computes on demand and has no model part; the issue text is not stored. A view in the monitor is not part of this.
