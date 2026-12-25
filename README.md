# Software Factory

[![CI](https://github.com/munichdeveloper/software-factory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/munichdeveloper/software-factory/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/munichdeveloper/software-factory)](https://github.com/munichdeveloper/software-factory/releases/latest)

Software Factory turns GitHub issues into merged pull requests. You describe a task in an issue and release it with a
label. The Factory hands it to a coding agent (Claude Code or Codex), validates the result in a separate job, opens the
pull request, has it reviewed, and merges it if your rules allow that. If something fails, it sends the work back for
another attempt or tells you what it needs from you.

GitHub stays the place where everything happens: tasks are issues, state is labels and comments, results are pull
requests. The rules live in one YAML file per repository.

The Factory is also built with itself. A typical run looks like this: [issue #1007](https://github.com/munichdeveloper/software-factory/issues/1007)
became [pull request #1024](https://github.com/munichdeveloper/software-factory/pull/1024), written, validated, reviewed
and merged by the Factory. (Many issues here are in German; code and documentation are mostly in English.)

## How it works

```mermaid
flowchart LR
  issue[Issue] -->|released| code[Coding agent]
  code --> validate[Independent validation]
  validate --> pr[Pull request]
  pr --> review[AI review and risk class]
  review -->|within your threshold| merge[Merge]
  review -->|above it| person[Your approval]
  person --> merge
  merge --> deploy[Deploy and acceptance check]
  validate -.->|failed| code
  review -.->|changes requested| code
```

A task is an ordinary issue with a list of acceptance criteria:

```markdown
The invoice list can only be read on screen. Accounting needs it as a file.

## Acceptance criteria
- The invoice list has a button "Export as CSV".
- The file contains the rows of the current filter, not all invoices.
- An empty list produces a file with the header row only.

Depends on: #41
```

`harness:managed` puts the issue under the Factory's control. In the self-hosted setup, `harness:ready` from someone with
write access then starts the work by default. A status comment on the issue shows where the task stands and whether anything is needed from you.

## What you can do with it

- **Work through a backlog.** Tasks run by priority, wait for the issues they depend on, and share a limited number of
  parallel workers. Tasks that are too large can be [split into smaller ones](docs/configuration/jev-planner.md#size-split).
- **Choose the agents.** Set up a [priority list](docs/configuration/agent-priority-list.md) of Claude Code and Codex, on
  an API key or a subscription, with a stronger model for retries. A [model router](docs/configuration/model-router.md)
  can pick the model per task.
- **Decide how much runs without you.** From proposals only (`advisory`) to fully autonomous, with
  [overrides per action](docs/configuration/policy-defaults.md). [Merging](docs/merging/README.md) is off until you turn
  it on, and [risk classes](docs/merging/risk-based-auto-merge.md) decide which pull requests still need a person.
- **Deploy after the merge.** Ship the default branch to a [Docker host over SSH](docs/deploy.md), with health checks and
  rollback.
- **Check the running app.** An [acceptance agent](docs/operations/acceptance-run-abnahmelauf.md) opens the deployed
  app in a browser and tests the acceptance criteria. The same service can hunt for bugs, review the UI, run
  penetration tests and compare documentation with the code.
- **Get stuck work moving again.** The [ops agent](docs/operations/ops-agent.md) looks for failed, blocked or stalled
  tasks and starts a run to resolve them. If only a person can help, it opens an issue that says why.
- **Keep an eye on it.** [Slack messages](docs/slack.md), cost per task and model, and a
  [web dashboard](https://github.com/munichdeveloper/software-factory-monitor) for the queue.

## Getting started

There are two ways to run the Factory:

| | GitHub Actions only | Self-hosted runtime |
|---|---|---|
| Planning, labels, status comments | yes | yes |
| AI review and merging of pull requests | yes | yes |
| Deployment, Slack | yes | yes |
| Coding agents | no | yes |
| Ops agent, acceptance checks, dashboard | no | yes |
| You need | a GitHub repository | additionally a Docker host, PostgreSQL, Temporal and a GitHub App |

### Try it with GitHub Actions

This installs the planner in a repository. It does not write code yet, but shows how tasks, labels and approvals work.
You need Node.js 22.12 or newer, or 24.

```sh
git clone --branch v0.44.0 https://github.com/munichdeveloper/software-factory
cd software-factory
npm ci --ignore-scripts
npx tsx scripts/install.ts --directory /path/to/your/repo --ref "$(git rev-parse HEAD)"
```

The installer adds two files and leaves existing ones untouched: the configuration `.github/software-factory.yml` and the
workflow `.github/workflows/factory-manager.yml`, pinned to the exact commit of the release. Use the
[latest release](https://github.com/munichdeveloper/software-factory/releases/latest) for `--branch`.

Then, in your repository:

1. Describe in `factory.scope` what the Factory is there for, and merge both files into the default branch.
2. Create the labels once: `gh workflow run factory-manager.yml -f mode=bootstrap`
3. Label an issue `harness:managed` and start the manager: `gh workflow run factory-manager.yml`

The run summary lists what the manager decided. Where it needs your approval, it shows the `/harness approve <id>` line
to post on the issue. The only worker in this setup is a harmless test worker that computes a checksum.

After that the manager runs every two hours. The defaults are cautious: the profile is `supervised`, planning needs no
model or API key, and coding, merging and deployment are off. Add `-f dry_run=true` to see what a run would do without
changing anything.

### Run coding agents

Coding needs the self-hosted runtime: a broker that holds the GitHub credentials, Temporal for durable workflows, and
workers without access to either GitHub or the broker's secrets. The coding jobs themselves run in GitHub Actions of
the target repository. Setup is described in [Temporal runtime](docs/temporal-runtime.md); the production stack is in
[`operations/temporal-runtime`](operations/temporal-runtime).

Expect some work here. The author's installation is managed with SF Manager, a web interface for rollouts and
configuration that is not public. It is optional, and its [contract](docs/manager-contract.md) is documented, but
without it you register repositories with the broker yourself.

Independent validation supports npm projects (optionally with Docker Compose) and Maven projects, see
[validation](docs/temporal-validation.md).

## Configuration

Everything is set in `.github/software-factory.yml` on the default branch. An excerpt of a repository in which the
Factory writes code and merges low- and medium-risk changes on its own:

```yaml
autonomy:
  profile: autonomous
  overrides:
    merge_pr: allow          # denied by default, even in the autonomous profile
execution:
  engine: temporal
  maxParallelWorkers: 2
  rework: true               # failed validations and rejected reviews go back to the agent
workers:
  coding:
    enabled: true
    agents:                  # tried in this order
      - { agent: claude, model: claude-sonnet-5-6, reasoningEffort: medium }
      - { agent: codex, model: gpt-6.1-sol, reasoningEffort: high }
merge:
  enabled: true
  requiredChecks: [test]     # names of your CI jobs
  validationWorkflow: null   # your CI already runs on every push
  review:
    provider: openai
  risk:
    enabled: true
    autoMergeUpTo: medium
    assessor:
      provider: openai
```

The [configuration reference](docs/configuration/README.md) lists all settings and defaults.

## Safety

Coding agents work on text that others may have written, so the Factory does not trust their output:

- The agent never holds GitHub credentials. Only the broker publishes branches and pull requests.
- Validation runs in a separate job, on a clean checkout and without model or broker secrets.
- Only people with write access can release a task, with two exceptions. A documentation order needs no person: an
  issue the Factory's own GitHub App created with `sf:doku` and `harness:managed` counts as released in every
  `autonomy.startGrant` mode, provided the App and the accounts that set `sf:doku` are in `manager.trustedActors`
  ([documentation orders](docs/merging/risk-based-auto-merge.md)). And `autonomy.startGrant: none` asks for no release:
  every managed, runnable task starts within the autonomy policy and the execution limits.
- If someone without write access changes the text of a released issue, the release is withdrawn.
- Attempts, parallel runs and run time are limited, and `factory.enabled: false` stops all new activity.

This reduces risk but is not a sandbox for hostile code. Read the [security notes](docs/security.md) before you let the
Factory merge or deploy on its own.

## Architecture

| Part | Task | Where |
|---|---|---|
| Manager engine | Reads issues, plans, checks the rules, writes status and journal | [`src/manager`](src/manager) |
| Broker and Temporal runtime | Holds the credentials, starts and tracks runs, publishes results | [`src/runtime`](src/runtime) |
| Merge pass | Checks, AI review, risk class, merge | [`src/merge`](src/merge) |
| Ops agent | Finds stuck tasks and orders runs to resolve them | [`src/runtime/ops-agent.ts`](src/runtime/ops-agent.ts) |
| Acceptance service | Tests the deployed app and checks documentation | [`src/acceptance`](src/acceptance) |
| Dev Agent Harness | Executes a single run in its own process | [dev-agent-harness](https://github.com/munichdeveloper/dev-agent-harness) |
| Monitor | Dashboard for queue, timelines, costs and approvals | [software-factory-monitor](https://github.com/munichdeveloper/software-factory-monitor) |
| SF Manager | Installs and configures the Factory in repositories | not public |

More in [architecture](docs/architecture.md).

## Documentation

- [Configuration](docs/configuration/README.md)
- [Merging and risk classes](docs/merging/README.md)
- [Temporal runtime](docs/temporal-runtime.md) and [validation](docs/temporal-validation.md)
- [Deployment](docs/deploy.md)
- [Operations and recovery](docs/operations/README.md)
- [Self-hosted runners](docs/self-hosted-runners.md)
- [Security](docs/security.md)
- [Migration from older versions](docs/migration.md)

## Status

The Factory is in daily use on the author's own projects. It is still before 1.0, so configuration and internals can
change between releases. Pin a release and read its notes before you update.

## Development

```sh
npm ci --ignore-scripts
npm run check      # build, lint, tests, workflow validation
```

[Development](docs/development.md) covers integration tests, generated files and releases. Bug reports and questions are
welcome as [issues](https://github.com/munichdeveloper/software-factory/issues).

## License

[MIT](LICENSE)
