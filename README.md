# Software Factory

Optional [Slack notifications](docs/slack.md) route individually enabled SF issue
creation and bot-performed SF PR merge events to configurable channels. Use a
`chat:write` bot connection through `SLACK_BOT_TOKEN`; default is disabled.

GitHub-native orchestration extracted from Dev Agent Harness v0.1 (source commit
`615fbee4775c3eea46270531d8a13648d998d835`). SF owns planning, project autonomy,
approval, Issue/PR lifecycle, dependencies, priority, persistent journals, worker
selection/dispatch/supervision, global concurrency, retries and reporting.

[Dev Agent Harness](https://github.com/munichdeveloper/dev-agent-harness) executes
one supplied test run through contract 2.0 or coding run through contract 3.0. SF validates authorization before invoking
its standalone CLI, strips credentials from its subprocess environment, validates
the result and persists it. SF never implements the digest worker itself.

## Install

Run `npm ci --ignore-scripts`, then
`npx tsx scripts/install.ts --directory TARGET --ref FULL_FACTORY_COMMIT_SHA`.
This preserves existing files and installs `.github/software-factory.yml` and
`.github/workflows/factory-manager.yml`. Merge into the target default branch.
The bundled composite Action is pinned by the wrapper; `runtime.json` records
the independently pinned public Harness. No checkout of private SF code with a
target token is needed. The checked-in bundle is rebuilt only for releases, see
[Development](#development).

This repository is public. Public and private targets can consume its pinned
Action when their Actions policy permits it, without a cross-repository PAT or
private-action sharing setup. Pin the full commit SHA of the
[latest release](https://github.com/munichdeveloper/software-factory/releases/latest):
`git ls-remote https://github.com/munichdeveloper/software-factory refs/tags/vX.Y.Z`
prints it. After CI passes on the default branch, a GitHub release `vX.Y.Z` is
published automatically for the version in `package.json` if it does not exist
yet. The SF Manager offers only published releases that are not prereleases.

Dispatch bootstrap once to create missing labels, then manager. Defaults are
supervised and static planning (deterministic, no model: every startable issue
by priority label, then number; the former name `mock` is still accepted). To enable OpenAI, set `llm.provider: openai` and
the target Actions secret `OPENAI_API_KEY`. All project-level settings, including
`factory.enabled`, `factory.scope`, autonomy overrides, worker limits and retries,
belong in the SF configuration. The Harness has no such configuration.

For persisted-state compatibility, SF retains existing `harness:*` GitHub labels,
follow-up keys and SF delegation envelope 1.0. New journals use
`software-factory:v1`; legacy `dev-agent-harness:v1` comments and old worker run
names are accepted. These are SF's storage compatibility, not Harness features.
See [migration](docs/migration.md) and [configuration](docs/configuration/README.md).

## Development

`npm run check`, `npm run test:coverage`, `npm run schemas`, `npm run bundle`.
Build the pinned Harness separately, set `HARNESS_ENTRYPOINT` to its absolute
`dist/cli.js` path, then run `npm run test:integration`. CI checks out that exact
runtime and runs the real cross-repository protocol test.

CI neither builds nor commits the bundle for you. Ordinary pull requests leave
`bundle/` untouched, so between releases the bundle on `main` may lag behind the
source. A release pull request (version bump) rebuilds it with `npm run bundle`
and checks it in. CI rejects changes to `bundle/` without a version bump, and
with a version bump requires `bundle/factory.cjs` to equal a fresh build. Drift
in `schemas/` or `installation-contract.json` (`npm run schemas`,
`npm run contract`) is always rejected.

Optional [AI-reviewed PR merging](docs/merging/README.md) is disabled by default.
It requires a real code-review decision and native GitHub gates; green CI alone
does not authorize a merge. Existing PRs can be explicitly enrolled by label.
A [concept for per-PR preview environments](docs/preview-environments.md) on Coolify
(not implemented) describes an additional E2E gate before merging. Optional
[risk-based auto-merge](docs/merging/risk-based-auto-merge.md#risk-based-auto-merge) lets the Factory merge
low- and medium-risk PRs on its own and ask for approval above a threshold.
A [concept for failure events](docs/failure-events.md) (in progress) publishes failed
validation steps and refused starts and resumes a refused start once its cause is gone.
Event derivation and storage, read endpoints, Slack notifications, signed webhooks, resuming
refused starts (`start_resumed` with `trigger: cause_cleared`) and the rescue attempt
(`rescue_started`) are implemented; only the Claude subscriber is open.

## Deployment after pushes (v0.5.0)

Optional [docker-ssh deployment](docs/deploy.md) ships the default branch to a
Docker host such as a Hostinger VPS: after the configured CI workflows succeeded
(or directly after the push), SF uploads the exact commit over SSH with a pinned
host key, runs `docker compose up --build --wait`, verifies health, switches the
release and rolls back on failure. Disabled by default; install the wrapper with
`--deploy` (optionally `--no-manager` for deployment only).

Which credentials and settings live where (Factory runs vs. the deployed application, GitHub vs. host)
is summarised in [security: where credentials live](docs/security.md#where-credentials-live).

## Architecture today

The Factory consists of these parts (overview: [architecture](docs/architecture.md)):

- **Broker with Temporal runtime**: the private broker owns the repository-scoped GitHub credentials and PostgreSQL
  receipts, reconciles all bound repositories and starts durable Temporal workflows; pinned workers execute the
  runs. See [docs/temporal-runtime.md](docs/temporal-runtime.md).
- **Ops agent** (`src/runtime/ops-agent.ts`): the proactive part of the broker. It looks deterministically for stuck
  work (conflicting or red pull requests, tasks without progress), orders ops runs and writes an audit log. See
  [Ops agent](docs/operations/ops-agent.md), [run actions](docs/operations/ops-run-actions.md) and
  [audit log](docs/operations/ops-audit-log.md).
- **Acceptance service** (`src/acceptance/`): checks recently merged tasks against the deployed app, with the roles
  `acceptance`, `bug-hunt`, `pentest` and `doc-check` (and `ui-review`). Failures become ordinary tasks. See
  [Acceptance run](docs/operations/acceptance-run-abnahmelauf.md) and its
  [configuration](docs/configuration/acceptance-run-acceptance.md).
- **SF Manager**: the tool to roll out and configure the Factory in a repository (for example "Mit Temporal
  ausrollen") and the place of human approvals. See [manager contract](docs/manager-contract.md).
- **Monitor** ([software-factory-monitor](https://github.com/munichdeveloper/software-factory-monitor)): view of the
  broker's data. Its monitor token reads the queue, timelines, acceptance results (with report files and run
  schedule), events, cost analytics, metrics, the incident log and intervention rate, and the ops audit and weekly
  ops review. It is read-only with one exception: `POST /v1/limits/reactivate` reactivates a provider account
  remembered as exhausted, and the broker records `monitor` as the actor.

Operations and recovery are described in [docs/operations/](docs/operations/README.md).

## Coding worker

Since 0.27.0 coding runs only in the Temporal runtime: install it through the SF Manager ("Mit Temporal
ausrollen"), see [docs/temporal-runtime.md](docs/temporal-runtime.md). The GitHub Actions coding wrapper
(`templates/factory-manager-coding.yml`, reusable `coding-worker.yml`, installation variants `coding` and
`coding-deploy`) was removed; installations pinned to an older release keep working, their wrappers reference the
reusable workflow at their own commit. `scripts/install.ts --coding` now needs `--no-manager` (configuration only).

Maximum policy autonomy is `profile: autonomous` with `expand_scope: allow`
(all other supported actions already allow by default). Resource budgets still
apply; autonomy does not imply unlimited parallelism or API spending. Protected
configuration and automatic merging are not granted to the coding agent.
