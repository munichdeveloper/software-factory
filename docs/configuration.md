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
| `autonomy.splitTasks` | (on) | Size split (SF #315): a task that the Jev planner judges `too-large`, or whose run ended `blocked` with a summary starting `Split:`, is cut by the Factory into 2–4 smaller tasks that replace it; see [Size split](#size-split). `false` switches it off. It also needs `create_followup` to be permitted, so repositories that deny follow-ups never split. No default is written, so the configuration hash of running tasks stays the same |
| `execution.dryRun` | `false` | Evaluate without writes/dispatch; manual dry-run also enables this |
| `execution.maxParallelWorkers` | `1` | Active/uncertain executions, including old task versions, 1–20 |
| `execution.maxOpenPullRequests` | none | 1–20. Optional upper bound of open Factory pull requests (draft or not, stack parts on `sf/issue-<n>/…` and the stack pull request on `sf/stack-<origin>` included; pull requests not opened by the Factory do not count) plus active executions that have not published one yet. While reached, no new task starts (`wartet: N offene Factory-PRs, Grenze N` in the status comment and queue, no hang report); a rework of a task with its own open pull request is never held. The Jev planner counts it with the worker limit. Without the key nothing changes. |
| `execution.overlapCheck` | none | Boolean. With `true`, a task does not start while an open pull request of the repository (whoever opened it) or a task with an active execution touches the files it is expected to touch (its claim: paths in inline code of the issue text, a line `Touches: <path>, <path>`, and the files of earlier attempts of the task; a directory claims everything below it). The start waits as `wartet auf #<n> (gleiche Dateien: <up to 3 paths>)` in the status comment and the queue, without a hang report, and runs once that work merged or closed. Generated output of the validation plan never counts; reworks of a task's own pull request are never held. See [Operations](operations.md#tasks-that-touch-the-same-files-wait-executionoverlapcheck). Without the key nothing changes, nor does the configuration hash. |
| `execution.maxRetries` | `2` | Retries after initial attempt, 0–5; separately approved per attempt. A start the runtime refused before it ran does not count |
| `execution.maxNewIssues` | `3` | Follow-ups created/run, 0–20 |
| `execution.workerTimeoutMinutes` | `30` | Coding-agent cap inside the run, 1–60. The whole execution gets more: the Manager cancels an active run only after the overall limit `workerTimeoutMinutes + 40 + dispatchGraceMinutes` (coding limit + validation allowance of 40 min, the runtime's validation deadline + dispatch grace), counted from the start, and only if the run is still active right before the cancellation; a run that completed meanwhile (any conclusion), or whose work is done and whose result is only being read (`collect`: runtime publishing, or every Actions job ended), is collected instead. The result of a cancelled run names its phase at cancel time, read from the run and its jobs: `dispatch wait`, `coding`, `validation`, or `unknown`. The coding executor's job limit (85 min) leaves room for the maximum of 60 plus regeneration and upload |
| `execution.dispatchGraceMinutes` | `10` | Actions visibility grace, 1–60; expiry quarantines uncertain intents |
| `execution.rework` | `false` | Temporal coding with independent validation only: a failed validation, or a merge review that asks for changes to a validated pull request, starts a further attempt within `maxRetries` instead of waiting for a person. Enable only after the executor release that fetches task context is rolled out. With rework off, such a pull request is labeled `sf:needs-human` (and announced with `notifications.slack.events.handover_required`); Independently of rework, commits that accounts with write access push onto a Factory pull request after publication are adopted: the new head goes through the required checks, the validation workflow and a new review. Commits from other accounts, or a rewritten history, are still refused |
| `workers.coding.loopback` | `false` | Temporal executor only: the worker's commands may bind and connect on a private loopback interface (local server, browser tests) and get the locked Playwright browser; all other network stays closed. Needs the executor release that supports it |
| `monitoring.enabled` | `true` | Temporal: the broker's sanity check of this repository's runs after each reconciliation (no extra GitHub requests). The whole `monitoring` section is optional and leaves the configuration hash unchanged while absent |
| `monitoring.stuckRunMinutes` | `60` | A run still active this many minutes after its overall limit (see `execution.workerTimeoutMinutes`) is reported as stuck, 5–1440 |
| `monitoring.approvalWaitHours` | `48` | A run waiting at its approval gate this long is reported, 1–720 |
| `monitoring.repeatedFailures` | `3` | This many attempts in a row ending with the same error code are reported as an endless retry, 2–20 |
| `monitoring.stalledPasses` | `10` | Consecutive reconciliations a status label may differ from the derived status, or reconciliations may fail or report errors, before it is reported, 2–200 |
| `workers.coding.maxCostUsd` | none (broker uses `10`) | Spend cap per coding attempt in US dollars, Temporal engine: Claude Code stops at it (`--max-budget-usd`, result `error_max_budget_usd`); Codex has no cap. Fixed per execution when it is first dispatched. Usage of every run is recorded and reported, see [Temporal runtime](temporal-runtime.md) |
| `workers.coding.smallPullRequests` | `true` | Tells the coding worker to keep each change to the task's one concern (no drive-by refactoring, renaming or unrelated fixes) and, for a task that bundles several concerns or is too large for one reviewable change, to report `blocked` with a summary that starts with `Split:` and lists the parts, instead of one large PR; the Factory then cuts the task into those parts ([Size split](#size-split)). Fixed per execution when it is first dispatched. Risk-based merging (`merge.risk`, more than 800 changed lines are at least `high`) stays the hard limit |
| `monitoring.slack` | `true` | Posts new and resolved findings to Slack with the broker's bot (`SLACK_BOT_TOKEN`), one message per reconciliation that changed something, at most once |
| `monitoring.channel` | `null` | Slack channel for findings; `null` uses `notifications.slack.channel` where `notifications.slack.enabled`, otherwise nothing is posted |
| `llm.provider` | `static` | `static`: deterministic planner without a model (every startable issue by priority label, then issue number); `openai`: real Responses API. The former name `mock` is still accepted and read as `static`; `jev`: see [Jev planner](#jev-planner) |
| `llm.model` | `gpt-4.1-mini` | Explicit provider model string; account must have access |
| `llm.reasoningEffort` | `null` | Omit capability, or `none`, `minimal`, `low`, `medium`, `high`, `xhigh`; must match model |
| `llm.maxOutputTokens` | `4000` | Output cap, 256–16000 |
| `llm.timeoutSeconds` | `60` | Per call timeout, 1–120 |
| `llm.maxCalls` | `1` | Total calls incl. retries, 0–3; zero disables semantic planning only |
| `workers.test.enabled` | `true` | Bundled non-code-changing worker |
| `workers.test.operation` | `sha256` | Digest, deterministic `fail`, or deterministic `blocked` |
| `workers.coding` | `false` | Or `{enabled: true, agent: codex, model: gpt-6.1-sol, reasoningEffort: high}`; requires coding workflow wrapper. `agent: claude` runs Claude Code instead (Temporal engine only): name a Claude `model` such as `claude-opus-5-5` or `claude-sonnet-5-5`, `reasoningEffort` `low`…`max`, and set the repository secret `ANTHROPIC_API_KEY` instead of `OPENAI_API_KEY`. `agents` (instead of `agent`, Temporal engine only) is a priority list of up to four agents, each `{agent, model, reasoningEffort}`: see [Agent priority list](#agent-priority-list). `retryAgents` (optional, same shape) is the list for attempts after the agent failed: see [Escalation on retry](#escalation-on-retry). An entry may add `credential: subscription` to run on a Claude subscription ([Claude subscription as fallback](#claude-subscription-as-fallback)) or, for `agent: codex`, on the broker's ChatGPT subscription ([ChatGPT subscription](#chatgpt-subscription-codex)) |
| `workers.review` | `false` | Must be false; not implemented |
| `merge.checkRun` | on | Shows the merge pass as the check run `Software Factory / Merge` on each pull request, see [merging](merging.md#check-run-on-the-pull-request); needs the App permission Checks write; optional, leaving it out keeps the configuration hash |
| `merge.risk.enabled` | `false` | Risk-based auto-merge, see [merging](merging.md#risk-based-auto-merge); requires `merge.enabled` |
| `merge.risk.mode` | `enforce` | `enforce` gates merges by risk class; `observe` only classifies and shows |
| `merge.risk.autoMergeUpTo` | `medium` | Highest class the Factory merges on its own: `low`, `medium`, `high`; `critical` never |
| `merge.risk.aboveThreshold` | `approval` | `approval` asks for `/harness approve`; `block` leaves the merge to a person |
| `merge.risk.objectionCheckFrom` | none (off) | `high` or `critical`: from this class up, a PR above `autoMergeUpTo` with review `merge` is merged without approval unless a model finds a concrete objection (see [merging](merging.md)) |
| `merge.risk.maxLowRiskLines`/`maxMediumRiskLines` | `300`/`5000` | More changed lines make a change at least `medium`/`high` |
| `merge.risk.maxMediumRiskFiles` | `100` | More changed files make a change at least `high`; optional, leaving it out keeps the configuration hash |
| `merge.risk.assessor` | `{provider: llm, model: gpt-6.1-sol, reasoningEffort: medium, timeoutSeconds: 90}` | AI assessor; `llm` follows `llm.provider`, a static configuration fails closed (critical) |
| `merge.risk.guidance` | `null` | Trusted project hint for the assessor, at most 2000 characters |
| `merge.risk.areas` | `[]` | Up to 30 `{name, paths, class}` with relative globs (`*`, `?`, `**`); lower the class only when they cover every changed file, otherwise a minimum |
| `deploy.enabled` | `false` | Optional deployment of the default branch, see [deploy](deploy.md) |
| `deploy.trigger` | `checks` | `checks` (after `deploy.workflows` succeeded) or `push` |
| `deploy.workflows` | `[]` | CI workflow names; required for `checks` |
| `deploy.host`/`port`/`user` | `null` | Target; `null` uses `DEPLOY_HOST`/`DEPLOY_PORT` (22)/`DEPLOY_USER` |
| `deploy.path` | `/opt/app` | Absolute release root on the host |
| `deploy.composeFile` | `compose.yaml` | Compose file relative to the repository root |
| `deploy.project` | `null` | Compose project; default last path segment |
| `deploy.envFile` | `.env` | Host env file linked into each release; `null` disables |
| `deploy.healthcheck.url`/`timeoutSeconds` | `null`/`180` | Optional HTTP check on the host; wait timeout 10–900 |
| `deploy.rollback`/`keepReleases`/`timeoutMinutes` | `true`/`5`/`30` | Restart previous release on failure; releases kept 1–20; per-step timeout 5–60 |
| `deploy.githubDeployment` | `false` | Additional GitHub deployment record with outcome |
| `deploy.secrets` | `{}` | Application secrets from GitHub: `NAME: SECRET_NAME`; the SF Manager renders them into the wrapper's `deploy-env` (0.12.0, see [deploy](deploy.md#declared-in-the-configuration-deploysecrets-0120)) |
| `router` | absent | Model router (0.16.0): a decision model picks model and effort per call among the candidates of each purpose, see [Model router](#model-router) |
| `reporting.persistDecisions` | `true` | Deduplicated decision comments; execution intents/results and automatic block provenance always durable |

Every coding request also carries a fixed working rule on test secrets (no config key, independent of `workers.coding.smallPullRequests` and `merge.risk`): values for tokens, API keys, passwords, private keys and connection strings in tests, fixtures, examples, docs and seed data must be obvious placeholders such as `test-token` or be built at runtime from harmless parts, never a realistic vendor format, so secret scanners do not flag them. Like the other rules it is only appended when the description stays within 20000 characters.


## Policy defaults

| Action | Advisory | Supervised | Autonomous |
|---|---|---|---|
| `transition` | deny | allow | allow |
| `close_issue` | deny | allow with verified proof | allow with verified proof |
| `create_followup` | deny | approval | allow |
| `prioritize` | deny | allow | allow |
| `approve_task` | deny | approval | allow |
| `start_worker` | deny | approval | allow |
| `retry_worker` | deny | approval per attempt | allow within retry cap |
| `cancel_worker` | deny | allow for overdue runs | allow for overdue runs |
| `expand_scope` | deny | approval | deny |
| `merge_pr` | deny | deny (override approval/allow) | deny (override allow) |

Overrides replace defaults; technical constraints remain. Advisory and global
disable are absolute zero-mutation boundaries even with an allow override. Dry
run evaluates but never executes. `expand_scope` gates a follow-up explicitly
marked `expandsScope=true`; standalone scope changes are unsupported. PR merging
requires the separate opt-in AI review workflow documented in [merging](merging.md).
`approve_task` marks a well-specified task ready; it never grants worker permission.
`create_followup` answers a finished attempt: it is allowed only when the task's
latest attempt reported `blocked` or `success`, and not while a follow-up of the
task (`Origin: #n`) or a pull request of the task is still open, except for
further parts of a split proposed in the same run. A task that has not run, or whose run failed, is started or
retried itself, never copied. Fields of another operation in a planner proposal
(for example `status` on `start_worker`) are dropped before the policy decides.

```yaml
autonomy:
  profile: autonomous
  overrides:
    create_followup: approval
    retry_worker: deny
    expand_scope: deny
```

Priority labels are `harness:priority-high`, `harness:priority-normal`,
`harness:priority-low`. Mock planning orders priority then issue number; OpenAI
may recommend a new priority or a necessary follow-up under the same policy.

## Agent priority list

```yaml
workers:
  coding:
    enabled: true
    agents:
      - agent: claude
        model: claude-opus-5-5
        reasoningEffort: high
      - agent: codex
        model: gpt-6.1-sol
        reasoningEffort: high
```

`agents` takes one to four entries, in any order: the list is tried from the top, so the order is the repository's
choice, for example the Claude subscription first to save API credit (see
[Claude subscription as fallback](#claude-subscription-as-fallback)). A fifth entry is refused with
`at most 4 agents per list`. Each agent appears once per list; `claude` and `codex` may each appear once more with
`credential: subscription` (agent and credential pair are unique), so up to four distinct entries exist. With the
[model router](#model-router) each entry keeps its place and account and takes the model and effort of the best
candidate of its provider, so a request carries exactly the configured entries.

An entry may add `enabled: false` to switch it off without deleting it, for example while the credit of its API key is
empty. It is left out before the coding request, as if it were not in the list: it is neither main agent nor fallback,
gets no credit probe, does not appear in the `coding-agent-<id>` selection artifact and causes no credit Slack message.
The field has no default, so configurations without it keep their hash. Each list (`agents`, `retryAgents`) needs at
least one entry that is not switched off, and the uniqueness rule counts switched-off entries too. With the model router,
only switched-on entries get a candidate per account; when none of them gets one, the choice lapses: the switched-on
entries run as configured and the router result notes that the choice lapsed.

Neither Anthropic nor OpenAI publishes the remaining prepaid credit of an API key. Before each coding run the
executor's `validate` job therefore sends each agent's provider a minimal request (a few tokens, a fraction of a cent)
with the repository's key and the agent's model, in list order, and runs the first agent that can be used:

| Provider answer | Result |
| --- | --- |
| success, rate limit, overload, network error | the agent runs (a transient failure is the agent's to retry) |
| Anthropic `credit balance is too low`, HTTP 402, or the spend cap `enforced_spend_limit_reached`; OpenAI `insufficient_quota` | used-up credit: the next agent is tried |
| no key (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` missing) or a refused key (401/403) | the next agent is tried |

The choice is uploaded as the artifact `coding-agent-<executionId>`; the broker names the agent that ran in the commit
and PR title. When no agent can run the run fails without spending an attempt. With `FACTORY_CREDIT_ALERT_CHANNEL`
set, the broker posts a Slack message for each agent skipped for used-up credit, at most three times per agent; once
that agent has run again, a later shortage is announced anew. Each repository needs the secret of every agent in its
list. A single `agent` keeps the earlier behaviour without any check.

### Claude subscription as fallback

```yaml
    agents:
      - agent: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
      - agent: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
        credential: subscription
```

An entry with `credential: subscription` (agent `claude`, at any position of `agents` or `retryAgents`) runs Claude
Code with the OAuth token of a Claude Pro/Max subscription instead of the API key, for example when the API credit is
used up. The entry may also stand first, so the subscription runs before the API key is used:

```yaml
    agents:
      - agent: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
        credential: subscription
      - agent: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
```
 Create the token once with `claude setup-token` and store it as the repository secret
`CLAUDE_CODE_OAUTH_TOKEN` (the SF Manager checks it like the API keys). Its credit check is one print-mode call of the
pinned Claude Code in the `validate` job: an HTTP 429 means the subscription's 5-hour or weekly limit is reached, 401/403
a token that no longer works; either way the next agent is tried. The harness hands the token only to its credential
proxy (dev-agent-harness#16); the worker sees a placeholder, and GitHub masks the secret in logs.

The subscription shares its limits with the owner's own Claude use, so the broker takes at most
`FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY` runs on it in any 24 hours across all repositories (deploy variable: a number,
or `unlimited`; unset or empty means `unlimited` since 2026-12-02, before that the default was 12; finished runs count).
Unlimited leaves only the subscription's own 5-hour and weekly limits, which the credit check sees. At the cap the entry is left out of new requests, wherever it stands in the list, and the next entry runs; Slack hears it once a day. With
`FACTORY_CREDIT_ALERT_CHANNEL` every run the subscription takes over is announced. Its usage is stored with
`billing = subscription`: `cost_usd` is Claude Code's list-price estimate, left out of the daily spend threshold and
listed separately in the daily report. Check the subscription's terms before using it for unattended runs.

**Runs beyond the cap need a person's approval (SF #330).** When the cap is reached and all other agents of the list
report used-up credit, independent of the subscription's position (a list with only the subscription has no other agent
and is held right away), the task is not retried on the refusal backoff: the run ends with the fixed code
`SUBSCRIPTION_APPROVAL_REQUIRED`, costs no attempt, and the task is held. The hold has a 64-hex approval id bound to
repository, issue, task version and the held run. A person with write access releases exactly one run with the comment
`/harness approve <id>` on the issue (a bot's comment never counts); the approval is recorded as an event with the approver.
The next execution of exactly that task version then takes the subscription although the cap is reached, and counts toward
the 24-hour window; the approval is used up by it, a later task version or another task needs its own. Below the cap nothing
changes. `FACTORY_SUBSCRIPTION_APPROVAL_CHANNEL` (a Slack channel id; production: #factory-todo, `C0CJZDHJMSB`) receives one
German message per approval request with the issue link, the count ("12 von 12 Läufen in 24 Stunden") and the approve line; without it
no message is sent. The status comment shows the wait ("Wartet auf Freigabe für einen Lauf über das Claude-Abo-Tageslimit") with
the exact line, and `GET /v1/queue` lists the task at stage `awaiting-subscription-approval` with `subscriptionApproval`
(repository, issueNumber, taskVersion, approvalId, line, runs, max) for the monitor's approve button.

### ChatGPT subscription (Codex)

```yaml
workers:
  coding:
    agents:
      - agent: codex
        model: gpt-6.1-sol
        credential: subscription
      - agent: claude
        model: claude-opus-5-5
```

An entry `{ agent: codex, credential: subscription }` runs Codex on the broker's ChatGPT subscription (concept #440)
instead of `OPENAI_API_KEY`, at any position of `agents` or `retryAgents`. There are no defaults: the entry runs only where
a list names it. It is combined with `agent: codex` without a credential as a second entry (the pair agent + credential is
unique).

**Private repositories only.** The broker puts the entry into a request only for private repositories; in a public one it
is left out and the next entry runs (a list with only this entry ends the task blocked, and its status comment names
"ChatGPT-Abo nur für private Repos"). Otherwise the broker's stored agent selection of the execution (the record of
`coding-agent-<executionId>`, also when only one agent is left and the run uploads none) lists the entry as skipped with the
reason `private-only` ("ChatGPT-Abo nur für private Repos"), and the notice "Claude-Abo springt ein" names it too. The request carries `credential: subscription` and the
broker's public address (deploy variable `FACTORY_PUBLIC_URL`), where the job fetches the short-lived access token
(`POST /v1/codex-subscription/token`). The address is stored once per execution, so a later redeploy does not change a
dispatched request; an execution dispatched before keeps none.

**Probe.** In the `validate` job the entry is probed by fetching that token with the job's OIDC token (audience
`software-factory-broker`; the job needs `id-token: write`, without it the entry counts as `missing-key`). 200 means
available, 409 (the account is busy with another execution) and 429 (usage limit, with the reset time when the answer names
it) mean exhausted, 401/403 rejected; the next agent is tried in the last three cases. When it is chosen, the selection
artifact reports `credential: subscription` and the `credential` output of the `validate` job is `subscription`, as with the
Claude subscription.

**Provider hold and limits.** The account is its own, "ChatGPT-Abo", apart from the Claude subscription and OpenAI API: the
provider hold and the Slack notices name it so. The daily cap `FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY` and the per-run
approval apply to the Claude subscription only (ChatGPT-Abo runs do not count towards the cap). A Codex run that meets the
subscription's usage limit during the run (Codex's own error line `ERROR:`/`stream error:` "You've hit your usage limit", or
an error of type `usage_limit_reached`; the phrase quoted elsewhere in the log does not count) ends as provider exhaustion (no attempt is spent, however much the run
did) and marks the account as used up in the broker until the named reset time (otherwise for an hour). Probe answers never
mark it: a 409 only means another execution holds the login, and a 429 already comes from the broker's mark.

Setting up the ChatGPT login and the broker's token route: see [docs/operations.md](operations.md) (ChatGPT subscription,
secrets `BROKER_CODEX_AUTH_JSON` and `BROKER_CODEX_AUTH_KEY`).

## Escalation on retry

```yaml
workers:
  coding:
    enabled: true
    agents:
      - agent: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
      - agent: codex
        model: gpt-6.1-sol
        reasoningEffort: high
    retryAgents:
      - agent: claude
        model: claude-opus-5-5
        reasoningEffort: high
      - agent: codex
        model: gpt-6.1-sol
        reasoningEffort: high
```

The first attempt of a task runs the `agents` list. A further attempt runs `retryAgents` instead (with the same
credit check and fallback) once an earlier attempt of the same task version failed for a reason the agent owns: a
rework after a failed validation or a merge review's requested changes, or a failed, blocked, cancelled or timed-out
agent run. A retry after the runner failed before the agent started (`EXECUTOR_INFRASTRUCTURE_FAILURE`, e.g. a setup
step) keeps `agents`, since a stronger model would not change that outcome. The Manager marks an escalated intent with
`urn:sf-escalate`. Most tasks then cost the cheaper model, and only those the agent could not finish escalate.
`retryAgents` follows the same rules as `agents`: one to four entries in any order (a subscription entry may stand
first), each agent once, a fifth entry refused with `at most 4 agents per list`.
`retryAgents` is optional without a default: a configuration without it keeps its hash and every attempt uses `agents`.
Each repository needs the secret of every agent in both lists.

### Extra attempts while the reviews converge

When the attempts of a task version (`execution.maxRetries + 1`) are used up and the last failure is a merge review that
requested changes, the task gets one further rework attempt if that review has fewer blocking findings than the review of
the attempt before it and repeats none of the earlier blocking findings (same path and explanation). At most 2 such extra
attempts per task version; the limit is the constant `maxProgressAttempts` in `src/state/reconstruct.ts` and has no
configuration key. A review with as many or more blocking findings gets no extra attempt. `attempts.max` of `GET /v1/queue`
includes the extra attempts, and the status comment says why ("Fortschritt: 3 → 2 → 1 blockierende Funde").

## Model router

```yaml
router:
  enabled: true                 # default true
  model: typesafe/jev-1.14      # decision model (default; jev-1.14.0 at TypeSafe)
  minConfidence: 0.5            # minimum probability of Jev's choice; below it the configured models run
  timeoutSeconds: 10
  coding:                       # first attempts of coding runs (Temporal engine)
    candidates:
      - id: sonnet-medium
        agent: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
        description: Clearly specified, contained changes in one area; bug fixes, small features, texts, tests.
      - id: opus-high
        agent: claude
        model: claude-opus-5-5
        reasoningEffort: high
        description: Changes across several modules, new architecture, migrations, security or hard debugging.
  review:                       # merge review; likewise planner (llm.provider openai); the merge risk is never routed
    candidates:
      - id: sonnet-medium
        provider: claude
        model: claude-sonnet-5-5
        reasoningEffort: medium
        description: Small pull requests with few files and a clear purpose.
      - id: opus-high
        provider: claude
        model: claude-opus-5-5
        reasoningEffort: high
        description: Large pull requests, security-relevant or behaviour-changing code.
```

Before a model does the work, the broker asks the decision model TypeSafe Jev one choice question. Since 0.17.0 it asks
TypeSafe directly (`POST https://api.typesafe.ai/v1/systemone`, broker key `TYPESAFE_API_KEY`, deploy secret
`BROKER_TYPESAFE_API_KEY`) or through OpenRouter (Decisions API `POST /api/alpha/decisions`, `OPENROUTER_API_KEY`, deploy
secret `BROKER_OPENROUTER_API_KEY`). The broker setting `FACTORY_ROUTER_API` (`typesafe` or `openrouter`) chooses; without
it a TypeSafe key wins. `router.model` keeps OpenRouter's id: for TypeSafe, `typesafe/jev-1.14` becomes `jev-1.14.0`,
and TypeSafe's own names (`jev-latest`, `jev-preview`) pass unchanged. The question: the options are the candidates' ids with their descriptions, the
state is the request in short (a coding task's description and acceptance criteria; a pull request's title, body and
file list with changed lines, never its patches). Jev answers with a choice and a probability per candidate; the chosen candidate
then does the actual work with the same instructions, input and schema as the configured model, only model and effort
differ. For coding, Jev scores all candidates of both providers in one request, and the choice is made per account of
`workers.coding.agents` (an account is agent plus `credential`): each entry, in its configured order, takes model and
effort of the candidate with the highest probability whose `agent` fits it (Claude candidates for the Anthropic API and the
Claude subscription, Codex candidates for OpenAI) and keeps its `credential`. A provider without a candidate runs with its
configured model and effort. No account drops out of the chain, so the validate job still probes them in list order and
the first one with credit runs with the best candidate of its provider; the subscription's daily cap, the per-run release
and the provider hold work as before and see the routed models. Below `minConfidence` for Jev's top candidate, or without a
usable answer, the configured list runs unchanged. The `**Model:**` line of the status comment names the candidate that ran,
with its account and Jev's probability for it, and the router evaluation counts that candidate; a run on an account
without a candidate is named and counted as the configured model. The decision, with the
probabilities of all candidates, is stored per execution, so later polls send the identical request; decisions stored
before the per-account choice keep their former shape (routed agent first, the list behind it). Escalated attempts are not routed: they run
`retryAgents`. Broker-side candidates run with the broker's keys: `provider: claude` needs its Anthropic key, `openai`
its OpenAI key; a candidate that cannot run, or fails, falls back to the configured chain (Claude first, OpenAI second).
A static configuration (`provider: llm` with `llm.provider: static`) is never routed. A purpose without `candidates` is not
routed, and each purpose takes 2 to 6 candidates with unique ids; the candidates are also the floor, so leave out cheap
options where a cheap answer is not acceptable (e.g. no `low` effort for reviews).

The router never blocks. Without the broker's key for the chosen endpoint (deploy secrets in the environment
`production`), when Jev is unreachable or answers something unusable, and when the probability of its choice stays below
`minConfidence`, the configured models run as before. Since 0.17.1 `minConfidence` is compared with the probability Jev
gives its choice, not with TypeSafe's `confidence` ((p − 1/n) / (1 − 1/n), 0 for an even split): with two candidates a
66 % lean is only 32 % confidence. With two candidates the default 0.5 therefore always follows Jev's lean; set e.g.
0.65 to follow only clear leans. Since 0.16.1 the task's status comment names the agent of its
coding run (`**Model:**`, chosen by the router or the configured agents and why), and the merge review and risk
comments name the model that did the review (`Modellwahl: …`). Each decision is also logged as one `factory-router` line (purpose,
choice, confidence or reason and a fixed code). With `FACTORY_ROUTER_ALERT_CHANNEL` on the broker, every decision Jev made
goes to Slack (since 0.17.2: purpose, repository, chosen candidate with agent, model and effort, probability), and every
case in which the configured models ran instead too, at most once per repository, purpose and reason every six hours; the
next message counts the cases in between. Issue and pull request text reaches Jev as untrusted data it only classifies:
at worst it picks another of the configured candidates. `router` is optional without a default: a configuration without
it keeps its hash.

### Merge risk: fixed Haiku behind hard rules (since 0.26.0)

The merge risk is not routed (Johannes, 2026-11-22). Jev picks models for coding, review and planning, but neither
assesses the risk nor chooses who does: a mistake there means an automatic merge. The class comes from hard rules first
and a fixed model second:

1. Built-in critical paths (workflows, Factory configuration, AGENTS.md, CODEOWNERS) are `critical` without a model call.
2. Hard rules make a change at least `high`, whatever the model or a configured area says: database migrations
   (`migrations/`, `db/migrate/`, `schema.prisma`), authentication and permissions (path segments such as `auth`,
   `login`, `session`, `permissions`, `rbac`, `jwt`), and new interfaces to the outside (a new file under `api/`,
   `routes/`, `controllers/`, `webhooks/`, a new `route.ts`, any change to `openapi`/`swagger` files). Tests and
   documentation never trigger them. The risk comment names the rule and the paths (`Feste Regel: …`).
3. Areas and the size limits of `merge.risk` set their floors as before.
4. Claude Haiku (`claude-haiku-5-5`, fixed in the broker, not configurable) classifies with the instructions of the
   model assessor and the effort of `merge.risk.assessor.reasoningEffort`; it can only raise the class above the floors.
   Without a valid answer OpenAI (`merge.risk.assessor`) assesses; without any answer the change is `critical`.

`router.risk` (`candidates`, `certainty`) from older configurations is still accepted, so the configuration hash stays,
but has no effect.

## Jev planner

`llm.provider: jev` (broker, Temporal engine; elsewhere it plans like `static`) keeps the static planner's selection of
startable tasks and lets TypeSafe Jev, the model router's decision model, make two decisions on them:

- **Start order.** When more tasks are startable than worker slots are free (`execution.maxParallelWorkers`), Jev is
  asked which task to implement first (at most 16 options). Its probabilities rank the tasks; a priority label
  (`harness:priority-high` / `-low`) still comes first.
- **Start readiness.** Before a task starts, Jev classifies its text as `ready`, `unclear` or `too-large`. A too large
  task is cut into smaller tasks by the Factory ([Size split](#size-split)); only when that split fails, is switched off or
  the task is already a part at the deepest level is it blocked like an unclear one. An unclear task is not started; the
  planner blocks it for its current text, and the status comment says so. A revised
  text lifts the block and is judged again; a person who removes `harness:blocked` starts it as it is. Readiness is
  asked for at most two tasks beyond the free slots per reconciliation.
- **Risk isolation (SF #210).** With risk-based merging enforced (`merge.risk.enabled`, `mode: enforce`) readiness has a
  fourth verdict, `mixed-risk`: the task mixes a risky part (authentication, permissions or roles, money, data
  migrations) with routine work. A text model (Claude first, OpenAI second, model and effort of `merge.risk.assessor`)
  then writes two follow-up tasks, a routine part that merges automatically and a small risky part that a person
  approves (only where the routine part is releasable to production on its own; otherwise the task is built whole), and the original task is blocked as their origin. If the model finds the parts inseparable, the task starts
  as it is; if it fails, the task is blocked with the reason. The parts themselves are never split again.
  Under `autonomy.startGrant: ready-label` the parts are created with `harness:ready` and admitted on the origin's
  grant (a person with write access labelled the origin ready, and nobody but the Factory changed that label since).

### Size split

A task that is too large for one run is cut by the Factory itself (Johannes, 2026-11-28, SF #315):

1. **Signal.** The Jev planner's readiness verdict `too-large` before the run (`llm.provider: jev`), or, with any planner,
   a run that ended `blocked` with a summary starting `Split:` (the small pull request rule asks the coding agent for
   that).
2. **Parts.** A text model (Claude first, OpenAI second, model and effort of `merge.risk.assessor`) writes two to four
   tasks in build order, each with a goal and acceptance criteria taken from the original, and marks a part that needs
   the previous one merged first. If it finds no sensible split, a planner-time task starts as it is; if it fails, the
   task is blocked as before. One answer per task text.
3. **Creation.** The parts are ordinary follow-ups (`Origin: #n`, policy `create_followup`, budget
   `execution.maxNewIssues`). Each carries the marker `<!-- harness:size-split-part origin=… part=… of=… depth=… -->`;
   its key is its position, so retries and restarts never create a part twice, and a split whose budget ran out is
   completed in the next reconciliation. A task with parts never starts itself.
4. **Closing.** Once every part exists, the reconciliation closes the original as *not planned* with one comment that
   links all parts.
5. **Start.** Under `autonomy.startGrant: ready-label` the parts are created with `harness:ready` and admitted on the
   original's grant by a person (also for a part of a part, up the chain); under `managed-label` they inherit the
   original's `harness:managed` grant, under `none` they start like any task. A part that builds on the previous one is
   not started while that part is open; this is a planner hold, not a `Depends on:` line, so its ready label and the
   inherited grant stay in place.
6. **Limits.** A part may be split once more (depth 2), never deeper; parts of a risk split are never size-split.
7. **Stack.** The parts form a [stack](#stacks): they are built on and merged into `sf/stack-<origin>`, and reach the
   default branch together.

### Stacks

The parts of a split task reach the default branch, and with it production, only together (Johannes, 2026-11-29). A
part alone is an unfinished feature.

- **Members.** Every part of a [size split](#size-split), and every managed task a person split by hand with a line
  `Stack: #<origin> (<part>/<parts>)` in its text, for example `Stack: #60 (2/3)` (or the `stack` key of the
  [metadata block](#links-between-tasks-and-pull-requests)). The count is optional but keeps the
  stack from being proposed before every part exists. Risk splits (risk isolation, SF #210) are no stacks: their
  routine part is only split off when it is releasable on its own, and merges and deploys alone.
- **Building.** A part runs on the stack branch `sf/stack-<origin>` (created from the default branch for the first
  part) and its pull request targets that branch. Parts of one stack run one at a time: a part starts only while no
  other part of its stack has an open pull request or a running attempt (planner hold), so each part builds on the ones
  before it and the branch never moves under a run. A `Depends on:` line between parts keeps working: the part it names
  is closed once it is merged into the stack.
- **Merging a part.** The merge pass reviews a part like any Factory pull request and merges it into the stack branch
  without a person's approval; its risk is assessed and shown, the gate applies to the stack's pull request. No
  `merge.postMergeWorkflows` run, deployments follow the default branch only. The Factory then closes the part's task
  (GitHub closes issues only for merges into the default branch).
- **The stack's pull request.** Once every part is closed, the merge pass opens one pull request from the stack branch
  to the default branch with `merge.adoptLabel`. It is reviewed, risk-assessed and merged like an adopted pull request:
  the review sees the whole change, and above `merge.risk.autoMergeUpTo` a person approves it. One pull request per
  stack: one a person closed without merging is not opened again.
- **Guard.** The Factory never merges a stack part into the default branch, and nothing that is no part of the stack
  into a stack branch.

Jev's settings come from the `router` block (`enabled`, `model`, `minConfidence`, `timeoutSeconds`; no candidates
needed). Without the broker's Jev key, when Jev is unreachable, gives no usable answer or stays below
`router.minConfidence`, the static plan runs. Answers are kept per task version and per set of candidates, so Jev is
asked when something changed, not on every reconciliation. Each decision is logged (`factory-router`, purpose
`planner`) and reported to the router's Slack channel like other routing decisions.


## Links between tasks and pull requests

Links come from explicit metadata only, never from mentions in prose (software-factory#324). A pull request that
merely writes `#72` in its description does not belong to task 72: it neither moves the task to `awaiting-pr` nor
removes its ready grant. GitHub's own relation fields are authoritative; a small metadata block is the fallback.

- **Pull request to task.** A pull request belongs to a task when (1) it is the Factory's own pull request for the
  task (branch `sf/issue-<n>/…` in this repository; the same name in a fork links nothing), (2) GitHub lists the task under the pull request's closing references (the
  "Development" link, set by `Closes #<n>` / `Fixes #<n>` or by hand in the sidebar), or (3) its description carries
  the metadata block with `task: <n>`. The `#<n>` mentions in a description are read for the reconcile survey as plain
  context only.
- **Dependencies.** GitHub's native "blocked by" relations of a task are read as its dependencies. The
  `Depends on: #12, #13` line and the block's `depends-on` keep working; all sources are merged, block the task until
  every named issue is closed, and are listed together on the task's status comment. A native blocker in another
  repository holds the task as well while it is open (named `owner/repo#n` in the block reason; a `harness:ready`
  grant is kept while it waits); a closed one is ignored.
- **Stack membership.** The position i/n has no GitHub field: it stays in the `Stack: #<origin> (<part>/<parts>)`
  line or in the block's `stack` key.
- **The metadata block.** One block per text:

  ```
  <!-- sf:meta
  task: 72
  depends-on: [70, 68]
  stack: { origin: 60, part: 2, of: 2 }
  -->
  ```

  `task` is read in pull request descriptions, `depends-on` and `stack` in task text (`stack` is `origin` alone, or
  `origin`, `part` and `of` together). Parsing is strict: the opening line `<!-- sf:meta` stands alone, each key sits on
  its own line, numbers are plain digits. A second block, a malformed value or a malformed line makes the whole block
  ignored; an unknown key is ignored. A malformed line is named by its line number within the block, never by its
  text. What was ignored is named on the status comment of the task (for pull requests, of
  the task they are linked to by other means); nothing is guessed.
- **Trust.** The block is honoured only in text written by an account with write access: for a pull request its
  author must have write access, and so must its last editor if the description was edited (the author or another
  maintainer; an edited description whose editor GitHub no longer resolves is not trusted); for a task the same rule as for the rest of the task text applies
  (a change after the approval by an account without write access is not approved text). Native relations need
  write (triage) access on GitHub itself.
- **Request budget.** The native relations of all open managed tasks, with the state of each blocker, come from one
  GraphQL request per 100 open managed tasks and reconciliation, not one request per issue. Blockers named only by a
  `Depends on:` line or the block still cost one request per distinct issue, as before. The pull request's author is
  and last editor are checked for write access only for a pull request that carries a block, once per account and pass.

## GitHub folder changes by coding runs

There is no configuration key. A coding run may change files under `.github/` except the Factory files the SF Manager
owns; the broker holds them back until a person approves their exact content, then pushes them and merges the
pull request as `critical` (see [merging.md](merging.md), "Held-back GitHub folder changes"). Tasks that name such files
are no longer blocked before the start; tasks naming agent instruction files, `CODEOWNERS`, `.gitmodules` or
`.github/software-factory*.{yml,json}` still are. The GitHub App needs the repository permission
**Workflows: Read and write** for the push after the approval.

## Regenerating generated files (`regenerate`)

A `generated` entry in the validation plan with `"regenerate": true` is rerun by the Factory after the run (see [temporal-validation.md](temporal-validation.md)). Timeouts (exit code 124/137), changes outside the entry's `paths` and results beyond the artifact limits block the result (`GENERATED_FILES_FAILED`). A command that fails with any other non-zero exit code adopts nothing but does not block: the artifact is returned unchanged with the warning `Generated files were not regenerated: <command> failed with exit code <n>; validation decides`, the hosted validation's `generated` check fails (`CHECK_FAILED`) and `execution.rework` applies.

## Test database for the validation (`services.postgres`)

Tests that need a database can request one in the validation plan (`.github/software-factory.validation.json`, npm profiles only):

```json
{ "version": 1, "services": { "postgres": { "version": 16, "env": "TEST_DATABASE_URL" } } }
```

Without `services` nothing changes. With it, the hosted validation starts an empty `postgres:<version>` container before `install` and `test`, published on `127.0.0.1` only, with a fixed test user and database (`test`, no password, nothing secret), and passes the connection URL to every project command in the variable named by `env`. `env` follows the rules of `environment` (upper case, no reserved keys such as `DATABASE_URL`) and may not repeat an `environment` key. The container and its volumes are removed after the validation (`database-stop` check). Other services than Postgres are not supported.

A database that does not start (or is not ready within a minute) is reported as its own check `database-start`, the report reason is `TEST_INFRASTRUCTURE_FAILED`, and `install`, `test` and `browser` do not run. This is not a failure of the change: no rework starts (`execution.rework` only reacts to `CHECK_FAILED`), and the issue is blocked with a hint to fix the validation plan or the runner.

### Summarising generated output in the merge review (`summarize`)

A check-only `generated` entry (without `regenerate`) can set `"summarize": true`: the merge review then shows files under its `paths` as a short summary instead of their full content, like regenerated entries, while CI keeps running the command and fails when the committed files differ. The plan of the base commit decides; a PR cannot mark its own files. Paths naming protected files are refused, as for `regenerate`. Example: a Drizzle migration's snapshot, while the SQL migration stays reviewed in full:

```json
{ "generated": [{ "command": "npx drizzle-kit generate", "paths": ["drizzle/meta"], "summarize": true }] }
```

This repository summarises the committed bundle this way: `{ "command": "npm run check:bundle:validation", "paths": ["bundle"], "summarize": true }`. The command (`scripts/check-bundle-validation.mjs`) applies the rule of `check:bundle` and leaves `bundle/` untouched. It finds its base offline (`SF_BASE_REF`, `origin/$GITHUB_BASE_REF`, `origin/main`, `main`, `origin/HEAD`, at the merge base): an ordinary change must not touch `bundle/`, a release (changed version in `package.json`) must carry a bundle equal to a fresh `npm run bundle`. Without any base (base branch not fetched) only the release rule applies: when the version in `package.json` differs from the one recorded in `temporal-runtime.json` (`factoryVersion`) or in `package.json` at the last commit that touched `bundle/`, the bundle must equal a fresh build; otherwise the command passes.

### Browser tests (`test:e2e`)

When the project has Playwright, the hosted validation installs Chromium (`browser-install`), asks the project's own `playwright` package for its executable path and runs the `browser` check with `CHROMIUM_PATH` set to it, unless the validation plan's `environment` sets `CHROMIUM_PATH` itself. A failed `browser-install` skips `browser`, and a `browser` check whose output shows that the browser could not be launched (`Failed to launch`, `executable doesn't exist`) is not a defect of the change either: both end as `TEST_INFRASTRUCTURE_FAILED` (when no other check failed), start no rework and name the browser setup in the issue status comment. For every failed check the report keeps the last 40 lines of its output (secrets masked); they appear in the status comment and are passed to the next attempt, so the cause is readable without the validation artifacts.

## Acceptance run (`acceptance`)

Optional section, **without a default**: a repository without `acceptance` gets no acceptance run (software-factory#602, [operations](operations.md#acceptance-run-abnahmelauf)). Unknown fields are rejected.

```yaml
acceptance:
  url: https://letterflow.example.com        # base URL of the deployed app (production or a test environment)
  login:
    usernameEnv: SF_ACCEPTANCE_1465464184_USERNAME      # names of environment variables of the acceptance service, never the values
    passwordEnv: SF_ACCEPTANCE_1465464184_PASSWORD   # 1465464184 = GitHub id of the repository
  maxTasksPerDay: 5                          # required, 1 to 50
  notes: "Test environment, invented data. Never click approval buttons."   # optional hints for the agent
```

- `url`: the browser may reach only this origin; all others are blocked.
- `login.usernameEnv`, `login.passwordEnv`: the test login. Only names with the prefix `SF_ACCEPTANCE_` are accepted (configuration check and service), so a repository can never point the login at a model credential or another secret of the stack. In addition the names must be exactly the repository's own: `SF_ACCEPTANCE_<repository id>_USERNAME` and `SF_ACCEPTANCE_<repository id>_PASSWORD`, with the numeric GitHub id of the repository (`gh api repos/<owner>/<name> --jq .id`). All logins share one `.sf-acceptance.env`, so without this binding one repository's configuration could name another repository's login and send it to a URL it controls; the id cannot collide the way encoded names do. Broker and service both check it; with other names no run starts (`factory-acceptance` log `login-not-bound` with the expected names). The values are secrets of the GitHub environment `production` of software-factory; the deploy wrapper passes them through the action's `acceptance-env` input (e.g. `SF_ACCEPTANCE_1465464184_USERNAME` / `_PASSWORD` for letterflow) and the deployment writes them to the release's `.sf-acceptance.env`. Nothing is kept on the host and nothing stands in the repository.
- `maxTasksPerDay`: the most tasks one daily run checks in this repository (required).
- `notes`: hints for the agent (at most 2000 characters), handed over as untrusted data.
