# Ownership and execution boundary

SF owns the project: objectives/scope, semantic and deterministic planning,
priorities, dependencies, action proposals, autonomy/approvals, Issue/PR state,
persistent journals, worker selection, Actions dispatch, worker supervision,
repository-wide budgets, retry decisions, cancellation decisions and reporting.

Harness owns one supplied run: request validation, technical capability checks,
execution of the selected trusted worker handler, per-run deadline/cancellation,
output bounds and result validation. It has no GitHub client or SF policy import.

```mermaid
flowchart LR
  GitHub[Issues PRs comments and Actions] --> SF[Software Factory]
  SF -->|authorized contract 2.0 on stdin| Harness[Separate Harness process]
  Harness -->|one structured result on stdout| SF
  SF -->|journal and lifecycle updates| GitHub
```

## Components

- **Software Factory (SF)**: planning, policy, journal and reporting (`src/`),
  run as a pinned composite Action in the target repository or by the broker.
- **Broker with Temporal runtime** (`src/runtime/`, see temporal-runtime.md): a
  private service that owns repository-scoped GitHub credentials and PostgreSQL
  receipts. It reconciles every bound repository, admits runs, starts Temporal
  workflows, runs the human gates and publishes results. A pinned worker
  (`src/runtime/worker.ts`) executes the workflow and the Harness; workers get
  no GitHub, planning or broker credentials.
- **Ops agent** (`src/runtime/ops-agent.ts`): the proactive part of the broker.
  It deterministically looks for stuck work in all registered repositories and
  starts an ops run (a rework or run with cause `ops`) or opens an `sf:ops`
  issue when a task is a dead end. It never merges, approves or sets approval
  labels.
- **Acceptance service** (`src/acceptance/`): a separate service that runs one
  Claude Code session at a time (no shell, no GitHub token). It checks
  acceptance criteria and also serves bug hunts, UI reviews, pentests and
  documentation checks; the broker calls it through
  `src/runtime/acceptance-client.ts`. The tools depend on the role and the
  request: against the deployed app a browser (Playwright), plus API, HTTP,
  database and source-code tools where the request calls for them. The
  `doc-check` role runs without browser, login, API or database: it only reads
  the unpacked archives of code and documentation through the read-only source
  tool.
- **Manager engine** (`src/manager/`): the Factory's reconciliation, planning,
  report and status view. It has no user interface.
- **SF Manager**: an optional, separate control plane with a UI, not part of
  `src/manager/`. It supplies the actor for human gates and installs repositories
  (see manager-contract.md).
- **Harness**: a separate repository and process, described below.

Coding runs only in the Temporal runtime. `install.ts` refuses a coding
installation together with a Manager installation (`--no-manager`, or install
through the SF Manager).

SF's `executeDelegation` validates current task/version, explicit blocks, policy
identity and concrete approval. `HarnessProcessClient` maps its delegation envelope
1.0 to generic run contract 2.0 and launches the pinned CLI with a restricted
environment. No GitHub/OpenAI credential is inherited. Returned schema, execution
ID, task ID and task version are checked before SF persists a result. Only SF
interprets it for lifecycle, follow-ups or retries.

The adapter applies a subprocess deadline and output cap; the runtime also checks
its own per-run limits. Process separation is not an OS sandbox for hostile code.
The digest test worker and isolated Codex coding adapter are implemented solely
in the Harness repository. Coding uses request/artifact contract 3.0 and a
prepare/execution/publish workflow of the Temporal runtime. Only SF (the broker)
owns GitHub publication; see [Temporal runtime](temporal-runtime.md).

For deterministic (non-coding) installations the target's wrapper owns cron and
concurrency and calls a pinned SF composite Action. SF is public; GitHub downloads the pinned action and its checked-in deterministic
bundle. Worker mode checks out only the independently pinned public Harness for
execution. `runtime.json` records that pin and contract version. CI validates the
real protocol, vendored schemas and bundle reproducibility.

Legacy `harness:*` labels and v1 journal envelopes remain SF-owned compatibility
data. Neither their interpretation nor legacy workflow recovery enters Harness.
See migration.md before switching an installation with active runs.
