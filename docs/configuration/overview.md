# Configuration reference (schema version 1)

The configuration is read by API from the target default branch. Unknown keys,
duplicate YAML keys, invalid limits/enums and unsupported workers fail validation.
Generated JSON schemas share the executable Zod source.

| Setting | Default | Meaning / range |
|---|---|---|
| `version` | required `1` | Configuration contract version |
| `factory.enabled` | `true` | Global kill switch, including bootstrap |
| `factory.scope` | required | Trusted mandate, 1–4000 characters |
| `manager.workflow` | `factory-manager.yml` | Installed wrapper filename; letters/digits/underscore/hyphen and YAML extension |
| `manager.maxActions` | `10` | Executed business actions/run, 1–100; journal bookkeeping does not consume proposal slots |
| `manager.timeoutMinutes` | `15` | Manager runtime cap, 1–30; Actions cap is 30 minutes including setup |
| `manager.maxContextTasks` | `20` | Tasks in semantic planner context, 1–100 |
| `manager.maxContextChars` | `20000` | Serialized task array character budget, 1000–100000; scope adds at most 4000 |
| `manager.trustedActors` | `[github-actions[bot]]` | Nonempty exact author-login allowlist for machine events |
| `autonomy.profile` | `supervised` | `advisory`, `supervised`, `autonomous` |
| `autonomy.overrides` | `{}` | Per-action `allow`, `deny`, `approval`; unknown actions fail |
| `autonomy.startGrant` | `ready-label` | Repositories the SF Manager registered: `ready-label` starts a run only on `harness:ready` applied by a person with write access; `managed-label` takes `harness:managed` applied by a person with write access as the grant, and follow-ups the Factory creates inherit their origin's grant (at most three levels); `none` needs no grant, every managed runnable task starts within the policy and execution limits. Labels can only be set by people with write access either way. Switching back to `ready-label` does not turn a `harness:ready` the Factory applied meanwhile into a grant. Under `ready-label` a task that only waits for open `Depends on:` issues keeps its `harness:ready` and starts on that grant once they are closed; without the label the Factory proposes no start |
| `autonomy.splitTasks` | (on) | Size split (SF #315): a task that the Jev planner judges `too-large`, or whose run ended `blocked` with a summary starting `Split:`, is cut by the Factory into 2–4 smaller tasks that replace it; see [Size split](jev-planner.md#size-split). `false` switches it off. It also needs `create_followup` to be permitted, so repositories that deny follow-ups never split. No default is written, so the configuration hash of running tasks stays the same |
| `execution.dryRun` | `false` | Evaluate without writes/dispatch; manual dry-run also enables this |
| `execution.engine` | `github-actions` | `github-actions` or `temporal`. Selects the execution engine. `temporal` is a prerequisite for `workers.coding.agents`, `workers.coding.retryAgents`, `workers.coding.agent: claude` and `router.coding`; with `github-actions` the configuration is rejected (`… requires execution.engine temporal`) |
| `execution.maxParallelWorkers` | `1` | Active/uncertain executions, including old task versions, 1–20 |
| `execution.maxOpenPullRequests` | none | 1–20. Optional upper bound of open Factory pull requests (draft or not, stack parts on `sf/issue-<n>/…` and the stack pull request on `sf/stack-<origin>` included; pull requests not opened by the Factory do not count) plus active executions that have not published one yet. While reached, no new task starts (`wartet: N offene Factory-PRs, Grenze N` in the status comment and queue, no hang report); a rework of a task with its own open pull request is never held. The Jev planner counts it with the worker limit. Without the key nothing changes. |
| `execution.overlapCheck` | none | Boolean. With `true`, a task does not start while an open pull request of the repository (whoever opened it) or a task with an active execution touches the files it is expected to touch (its claim: paths in inline code of the issue text, a line `Touches: <path>, <path>`, and the files of earlier attempts of the task; a directory claims everything below it). The start waits as `wartet auf #<n> (gleiche Dateien: <up to 3 paths>)` in the status comment and the queue, without a hang report, and runs once that work merged or closed. Generated output of the validation plan never counts; reworks of a task's own pull request are never held. See [Operations](../operations/tasks-that-touch-the-same-files-wait-executionover.md#tasks-that-touch-the-same-files-wait-executionoverlapcheck). Without the key nothing changes, nor does the configuration hash. |
| `execution.maxRetries` | `2` | Retries after initial attempt, 0–5; separately approved per attempt. A start the runtime refused before it ran does not count. A red required check starts no merge rework any more and is not limited by it (the ops agent decides, #817) |
| `execution.maxNewIssues` | `3` | Follow-ups created/run, 0–20 |
| `execution.workerTimeoutMinutes` | `30` | Coding-agent cap inside the run, 1–60. The whole execution gets more: the Manager cancels an active run only after the overall limit `workerTimeoutMinutes + 40 + dispatchGraceMinutes` (coding limit + validation allowance of 40 min, the runtime's validation deadline + dispatch grace), counted from the start, and only if the run is still active right before the cancellation; a run that completed meanwhile (any conclusion), or whose work is done and whose result is only being read (`collect`: runtime publishing, or every Actions job ended), is collected instead. The result of a cancelled run names its phase at cancel time, read from the run and its jobs: `dispatch wait`, `coding`, `validation`, or `unknown`. The coding executor's job limit (85 min) leaves room for the maximum of 60 plus regeneration and upload |
| `execution.dispatchGraceMinutes` | `10` | Actions visibility grace, 1–60; expiry quarantines uncertain intents |
| `execution.rework` | `false` | Temporal coding with independent validation only: a failed validation, or a merge review that asks for changes to a validated pull request, starts a further attempt within `maxRetries` instead of waiting for a person. Enable only after the executor release that fetches task context is rolled out. With rework off, such a pull request gets no `sf:needs-human` (an existing label is removed): it goes to the ops agent (merge step `ops`) and is still announced with `notifications.slack.events.handover_required`. Independently of rework, commits that accounts with write access push onto a Factory pull request after publication are adopted: the new head goes through the required checks, the validation workflow and a new review. Commits from other accounts, or a rewritten history, are still refused |
| `execution.rescue` | none (off) | `{enabled, maxPerDay}`. Rescue attempt: once `maxRetries` is used up for a reason the agent owns, one further attempt on `workers.coding.retryAgents`, at most once per task version. `enabled` `false`, `maxPerDay` 1–20 (default `3`) per repository. Optional, leaving it out keeps the configuration hash; see [failure events](../failure-events.md) |
| `workers.coding.validationWorkflow` | `null` | Workflow name (`name.yml`/`name.yaml`). No effect in Temporal operation: only the old CLI path `publish-coding` (`publishCoding`) reads it, and its Actions coding wrapper was [removed in 0.27.0](../migration.md#coding-through-github-actions-removed-in-0270). The Temporal runtime does not use it, and the Temporal installation sets `null`. For validation after a branch update, `merge.validationWorkflow` applies |
| `workers.coding.loopback` | `false` | Temporal executor only: the worker's commands may bind and connect on a private loopback interface (local server, browser tests) and get the locked Playwright browser; all other network stays closed. Needs the executor release that supports it |
| `workers.coding.registries` | unset (off) | Temporal executor only: tells the worker that its network reaches the package registries (npm, Maven Central, GitHub Packages) and nothing else, so it installs, compiles and tests like the repository's CI; the request carries `sf-context sandbox registries <hosts>` (list: `registryAllowlist`). Switch on only after the executor workflow and the Harness open exactly these hosts. See [Package registries for the worker](../temporal-validation.md#package-registries-for-the-worker) |
| `monitoring.enabled` | `true` | Temporal: the broker's sanity check of this repository's runs after each reconciliation (no extra GitHub requests). The whole `monitoring` section is optional and leaves the configuration hash unchanged while absent |
| `monitoring.approvalWaitHours` | `48` | A run waiting at its approval gate this long is reported, 1–720 |
| `monitoring.repeatedFailures` | `3` | This many attempts in a row ending with the same error code are reported as an endless retry, 2–20 |
| `monitoring.stuckRunMinutes`, `monitoring.stalledPasses` | removed | No longer used. Repositories that still set them keep loading: both keys are accepted and ignored for one release, then they fail validation as unknown keys. Remove them from the configuration |
| `workers.coding.maxCostUsd` | none (broker uses `10`) | Spend cap per coding attempt in US dollars, Temporal engine: Claude Code stops at it (`--max-budget-usd`, result `error_max_budget_usd`); Codex has no cap. Fixed per execution when it is first dispatched. Usage of every run is recorded and reported, see [Temporal runtime](../temporal-runtime.md) |
| `workers.coding.smallPullRequests` | `true` | Tells the coding worker to keep each change to the task's one concern (no drive-by refactoring, renaming or unrelated fixes) and, for a task that bundles several concerns or is too large for one reviewable change, to report `blocked` with a summary that starts with `Split:` and lists the parts, instead of one large PR; the Factory then cuts the task into those parts ([Size split](jev-planner.md#size-split)). Fixed per execution when it is first dispatched. Risk-based merging (`merge.risk`, more than 800 changed lines are at least `high`) stays the hard limit |
| `monitoring.slack` | `true` | Posts new and resolved findings to Slack with the broker's bot (`SLACK_BOT_TOKEN`), one message per reconciliation that changed something, at most once |
| `monitoring.channel` | `null` | Slack channel for findings; `null` uses `notifications.slack.channel` where `notifications.slack.enabled`, otherwise nothing is posted |
| `llm.provider` | `static` | `static`: deterministic planner without a model (every startable issue by priority label, then issue number); `openai`: real Responses API. The former name `mock` is still accepted and read as `static`; `jev`: see [Jev planner](jev-planner.md#jev-planner) |
| `llm.model` | `gpt-4.1-mini` | Provider model ID or [short name](#short-model-names); account must have access |
| `llm.reasoningEffort` | `null` | Omit capability, or `none`, `minimal`, `low`, `medium`, `high`, `xhigh`; must match model |
| `llm.maxOutputTokens` | `4000` | Output cap, 256–16000 |
| `llm.timeoutSeconds` | `60` | Per call timeout, 1–120 |
| `llm.maxCalls` | `1` | Total calls incl. retries, 0–3; zero disables semantic planning only |
| `workers.test.enabled` | `true` | Bundled non-code-changing worker |
| `workers.test.operation` | `sha256` | Digest, deterministic `fail`, or deterministic `blocked` |
| `workers.coding` | `false` | Or `{enabled: true, agent: codex, model: gpt-6.1-sol, reasoningEffort: high}`. Coding runs only in the [Temporal runtime](../temporal-runtime.md), so every coding setup needs `execution.engine: temporal` to operate, and is installed through the SF Manager (`install.ts --coding` works only with `--no-manager`, configuration only). The GitHub Actions coding wrapper and `coding-worker.yml` were [removed in 0.27.0](../migration.md#coding-through-github-actions-removed-in-0270); validation still accepts `agent: codex` with `github-actions`. `agent: claude` runs Claude Code instead (rejected without `temporal`): name a Claude `model` such as `claude-opus-5-6` or `claude-sonnet-5-6`, `reasoningEffort` `low`…`max`, and set the repository secret `ANTHROPIC_API_KEY` instead of `OPENAI_API_KEY`. `agents` (instead of `agent`, Temporal engine only) is a priority list of up to four agents, each `{agent, model, reasoningEffort}`: see [Agent priority list](agent-priority-list.md#agent-priority-list). `retryAgents` (optional, same shape) is the list for attempts after the agent failed: see [Escalation on retry](escalation-on-retry.md#escalation-on-retry). An entry may add `credential: subscription` to run on a Claude subscription ([Claude subscription as fallback](agent-priority-list.md#claude-subscription-as-fallback)) or, for `agent: codex`, on the broker's ChatGPT subscription ([ChatGPT subscription](chatgpt-subscription-codex.md#chatgpt-subscription-codex)) |
| `workers.review` | `false` | Must be false; not implemented |
| `merge.enabled` | `false` | Switches the merge pass on; `merge.risk.enabled` requires it |
| `merge.includeFactoryPRs` | `true` | Also handles pull requests the Factory opened |
| `merge.adoptLabel` | `sf:automerge` | Label (1–100 characters) with which a pull request not opened by the Factory is adopted |
| `merge.additionalBaseBranches` | none | 1–10 side branches (1–200 characters each) besides the default branch whose pull requests the merge pass handles alike, e.g. a promotion branch. Optional, leaving it out keeps the configuration hash |
| `merge.method` | `squash` | `squash`, `merge`, `rebase` |
| `merge.updateBranch` | `true` | Bring a pull request up to date with its base before merging |
| `merge.protection` | `github` | `github`: server-side branch rules with strict required checks are mandatory; `factory`: for repositories without branch rules the Factory itself requires `requiredChecks` on the exact head containing the current base (people with write access can still merge directly) |
| `merge.requiredChecks` | `[test-backend, test-frontend, test-docker]` | Up to 30 names (1–200 characters) of Actions jobs; checks of external apps are not readable and would count as missing forever. `[]` is valid: the repository deliberately has no required check and the Factory merges without one |
| `merge.validationWorkflow` | `test.yml` | Workflow (`name.yml`/`name.yaml`) dispatched for the new head after a branch update; `null` where the checks run on every push |
| `merge.maxReviewsPerRun`/`maxActionsPerRun` | `2`/`1` | Merge reviews per run 1–5; merge actions per run 1–3 |
| `merge.review.provider` | `llm` | `llm` follows `llm.provider`: with a non-OpenAI `llm.provider` (for example `static`) the review never approves a merge. `openai` lifts that block; it does not choose the reviewer. In the Temporal broker with `ANTHROPIC_API_KEY`, Claude (`FACTORY_CLAUDE_REVIEW_MODEL`, default `claude-opus-5-6`) reviews first and OpenAI (`merge.review.model`) is the fallback; a Claude subscription can follow as last step, and `router.review` can pick another model |
| `merge.review.model` | `gpt-6.1-sol` | OpenAI review model, 1–100 characters |
| `merge.review.reasoningEffort` | `high` | `low`, `medium`, `high`, `xhigh` |
| `merge.review.timeoutSeconds`/`maxOutputTokens` | `120`/`6000` | Per call timeout 10–120; output cap 1000–12000. The cap applies as configured only to the OpenAI call; the Claude calls of review and objection check use `max(maxOutputTokens, 16000)`, so always at least 16000 |
| `merge.review.maxFiles`/`maxContextBytes` | `60`/`250000` | Files in the review 1–100; context bytes per part 10000–500000 |
| `merge.review.maxParts` | none (`4` applies) | 1–8. A larger change set is reviewed in up to this many parts of `maxContextBytes` each; `1`: no parts. Optional, leaving it out keeps the configuration hash |
| `merge.postMergeWorkflows` | `[]` | Up to 10 workflows (`name.yml`/`name.yaml`) dispatched after a merge |
| `merge.checkRun` | on | Shows the merge pass as the check run `Software Factory / Merge` on each pull request, see [merging](../merging/check-run-on-the-pull-request.md#check-run-on-the-pull-request); needs the App permission Checks write; optional, leaving it out keeps the configuration hash |
| `merge.risk.enabled` | `false` | Risk-based auto-merge, see [merging](../merging/risk-based-auto-merge.md#risk-based-auto-merge); requires `merge.enabled` |
| `merge.risk.mode` | `enforce` | `enforce` gates merges by risk class; `observe` only classifies and shows |
| `merge.risk.autoMergeUpTo` | `medium` | Highest class the Factory merges on its own: `low`, `medium`, `high`; `critical` never |
| `merge.risk.aboveThreshold` | `approval` | `approval` asks for `/harness approve`; `block` leaves the merge to a person |
| `merge.risk.objectionCheckFrom` | none (off) | `high` or `critical`: from this class up, a PR above `autoMergeUpTo` with review `merge` is merged without approval unless a model finds a concrete objection (see [merging](../merging/README.md)) |
| `merge.risk.maxLowRiskLines`/`maxMediumRiskLines` | `300`/`5000` | More changed lines make a change at least `medium`/`high` |
| `merge.risk.maxMediumRiskFiles` | `100` | More changed files make a change at least `high`; optional, leaving it out keeps the configuration hash |
| `merge.risk.assessor` | `{provider: llm, model: gpt-6.1-sol, reasoningEffort: medium, timeoutSeconds: 90}` | AI assessor; `llm` follows `llm.provider`, a static configuration fails closed (critical) |
| `merge.risk.guidance` | `null` | Trusted project hint for the assessor, at most 2000 characters |
| `merge.risk.areas` | `[]` | Up to 30 `{name, paths, class}` with relative globs (`*`, `?`, `**`); lower the class only when they cover every changed file, otherwise a minimum |
| `deploy.enabled` | `false` | Optional deployment of the default branch, see [deploy](../deploy.md) |
| `deploy.provider` | `docker-ssh` | Only `docker-ssh` exists |
| `deploy.environment` | `production` | GitHub deployment environment, 1–100 characters (letters, digits, space, `.`, `_`, `-`) |
| `deploy.trigger` | `checks` | `checks` (after `deploy.workflows` succeeded) or `push` |
| `deploy.workflows` | `[]` | CI workflow names; required for `checks` |
| `deploy.host`/`port`/`user` | `null` | Target; `null` uses `DEPLOY_HOST`/`DEPLOY_PORT` (22)/`DEPLOY_USER` |
| `deploy.path` | `/opt/app` | Absolute release root on the host |
| `deploy.composeFile` | `compose.yaml` | Compose file relative to the repository root |
| `deploy.project` | `null` | Compose project; default last path segment |
| `deploy.envFile` | `.env` | Host env file linked into each release; `null` disables |
| `deploy.healthcheck.url`/`timeoutSeconds` | `null`/`180` | Optional HTTP check on the host; wait timeout 10–900 |
| `deploy.rollback`/`keepReleases`/`timeoutMinutes` | `true`/`5`/`30` | Restart previous release on failure; releases kept 1–20; total time limit for all deployment phases together, 5–60 (each remote call gets only what is left; the process is killed one minute later) |
| `deploy.verify.script` | `null` | Relative `.sh` path of an end-to-end check run after the release is healthy (e.g. the runtime canary); a failure fails the deployment. `null`: no check |
| `deploy.verify.timeoutSeconds` | `900` | 30–3600 |
| `deploy.verify.rollback` | `false` | `true`: a failed check starts the previous release again; otherwise the new release keeps running |
| `deploy.githubDeployment` | `false` | Additional GitHub deployment record with outcome |
| `deploy.secrets` | `{}` | Application secrets from GitHub: `NAME: SECRET_NAME`; the SF Manager renders them into the wrapper's `deploy-env` (0.12.0, see [deploy](../deploy.md#declared-in-the-configuration-deploysecrets-0120)) |
| `router` | absent | Model router (0.16.0): a decision model picks model and effort per call among the candidates of each purpose, see [Model router](model-router.md#model-router) |
| `notifications.slack.enabled` | `false` | Slack notifications, see [Slack](../slack.md) |
| `notifications.slack.channel` | `null` | Default channel (ID or `#name`) |
| `notifications.slack.maxPerRun` | `20` | Delivery attempts per run, 1–100 |
| `notifications.slack.since` | `null` | UTC cutoff (ISO date-time); `null` includes earlier provable events |
| `notifications.slack.events` | `issue_created`, `pr_merged` off | One rule `{enabled, channel}` per event, see [Slack](../slack.md) and [failure events](../failure-events.md) |
| `notifications.webhooks` | none | At most 5 rules `{url, events}` with an `https` URL: signed POSTs of runtime events, see [failure events](../failure-events.md) |
| `acceptance` | absent (off) | Optional section: acceptance run against the deployed app, see [Acceptance run](acceptance-run-acceptance.md) |
| `docs` | absent (off) | Optional section: documentation check, see [Documentation check](docs-check.md) |
| `reporting.persistDecisions` | `true` | Deduplicated decision comments; execution intents/results and automatic block provenance always durable |

Every coding request also carries a fixed working rule on test secrets (no config key, independent of `workers.coding.smallPullRequests` and `merge.risk`): values for tokens, API keys, passwords, private keys and connection strings in tests, fixtures, examples, docs and seed data must be obvious placeholders such as `test-token` or be built at runtime from harmless parts, never a realistic vendor format, so secret scanners do not flag them. Like the other rules it is only appended when the description stays within 20000 characters.

#### Short model names

Wherever the configuration names a model (`workers.coding.model`, `agents`, `retryAgents`, router candidates, `merge.review.model`,
`merge.risk.assessor.model`, `llm.model` and the models of the acceptance roles) a short name or an exact model ID may be used.
The list in `src/llm/model-catalog.ts` fixes the version of each short name:

| Short name | Model | Provider |
| --- | --- | --- |
| `opus` | `claude-opus-5-6` | Claude |
| `sonnet` | `claude-sonnet-5-6` | Claude |
| `haiku` | `claude-haiku-5-5` | Claude |
| `fable` | `claude-fable-5-2` | Claude |
| `sol` | `gpt-6.2-sol` | OpenAI (Codex) |
| `astra` | `gpt-6.3-astra` | OpenAI (Codex) |
| `terra` | `gpt-6.1-terra` | OpenAI (Codex) |
| `luna` | `gpt-6-luna` | OpenAI (Codex) |

The provider rules apply to short names too (`agent: claude` with `sol` and `agent: codex` with `opus` are rejected). A name
without a version number that is not in the list (for example `sonet`) is rejected when the configuration loads.

**Entering a new version:** change the one line of the name in `src/llm/model-catalog.ts` (and this table) and deploy the broker.
Repository configurations do not change. The loaded configuration keeps the short name, so its hash and running tasks are not
affected; a coding execution fixes its models once, so its request stays the same while it runs. Requests, probes, status
comments, costs and metrics show the exact model ID. The broker's model variables (`FACTORY_CLAUDE_PLANNER_MODEL`,
`FACTORY_CLAUDE_REVIEW_MODEL`, `FACTORY_COST_EVAL_MODEL`, `FACTORY_COST_REPORT_MODEL`) accept short names and exact IDs.
Defaults of the configuration schema are exact IDs and do not follow the list.
