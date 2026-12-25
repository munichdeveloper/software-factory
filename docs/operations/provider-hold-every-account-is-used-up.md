## Provider hold: every account is used up

When every account configured for a purpose is verifiably used up, the broker holds that purpose per repository
instead of letting each run or review fail on its own (SF #393). Only definite provider answers count, the same ones the
credit probe uses (`src/runtime/agent-selection.ts`): Anthropic 400 "credit balance" or "reached your specified API
usage limits", the enforced spend limit (or 402); OpenAI 429 `insufficient_quota` or "Quota exceeded"; the Claude
subscription's usage limit (its 5-hour or weekly window, a 429 or Claude Code's usage-limit message); and, for coding,
the Factory's own daily subscription cap. A timeout, a rate limit without a quota code, a 5xx or a network error never
starts a hold.

- **Coding.** When every agent of `workers.coding.agents` (`retryAgents` for an escalated attempt, plus the router's
  coding candidates) is used up or capped, the runtime preflight refuses the start with `PROVIDER_HOLD` before any
  intent exists: no run is dispatched, no attempt is counted and no `harness:failed` is set. The task stays queued; its
  status comment and the monitor queue show the reason, e.g. "Alle konfigurierten Konten erschöpft: Anthropic API, Abo
  (Tageslimit), OpenAI". A run whose probed agents all answered exhausted, or whose agent's provider answered so during
  the run (a run of at most two turns and a few cents whose code job log shows the provider's own answer), ends with
  `PROVIDER_EXHAUSTED` and costs no attempt either, without the limit of three that applies to
  `EXECUTOR_INFRASTRUCTURE_FAILURE`.
- **Lost runs.** A run whose workflow ended without an inner error code (`WORKFLOW_FAILED`, e.g. a deploy restarted the
  runtime while it ran) is a run the runtime lost, not a failure of the agent (SF #458). Like
  `EXECUTOR_INFRASTRUCTURE_FAILURE` it costs no attempt, within the same three free failures per task version, and does
  not escalate to `retryAgents`. A lost rework starts again as the same rework of the same attempt (a conflict rework
  stays a conflict rework and still counts toward `maxConflictReworks`).
- **Merge review and risk assessment.** When the reviewer chain (Claude, OpenAI, the subscription, or the routed
  candidates) or the risk chain answers only with exhaustion, the merge pass makes no further review or risk call. Pull
  requests that wait for one get the step `waiting` with "KI-Review pausiert: alle Review-Konten erschöpft" instead of
  a per-PR error, keep their order, and are reviewed in the next pass after the hold ends. Checks, branch updates and
  merges of already reviewed heads go on.
- **The subscription's usage window.** A usage-limit answer of the Claude subscription counts as exhaustion of that
  account and never asks a person for approval: the subscription is held until the reset time the answer names, or,
  without one, probed again every 15 minutes, and used again on its own. The Factory's own daily cap
  (`FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY`) and its per-run approval (`SUBSCRIPTION_APPROVAL_REQUIRED`) stay as they are.

**Account limits are global and stored (SF #590).** The broker keeps one limit state per account (`anthropic`, `openai`,
`subscription`, `chatgpt`) across all repositories and purposes: account, kind (`api` or `subscription`), when the limit
was seen and, where the provider names one, the reset time of a subscription. It is stored in the broker's database and
restored when the broker starts, so a restart does not lose it. The holds are derived from this state and are not stored
themselves: after a restart the next start or review check builds them again, with a new start message. While an account
is remembered as used up, reviews, risk assessments and coding starts leave it out (a subscription without a reset time
only for 15 minutes).

**Recovery.** The first successful probe or call of an account that is not deactivated lifts the hold, and the queue
continues in its previous order; nobody needs to re-apply labels. When an account comes back depends on its kind:

- **Subscription with a reported reset time.** It is used again from that time on, without a probe.
- **Subscription without a reset time.** The broker asks again at most once per purpose and repository every 15 minutes:
  for coding, one start goes through and its executor probes the agents before the run; for reviews, the broker probes
  its own account (one tiny Claude Code call). The 15-minute check applies to these accounts only.
- **API account (Anthropic API, OpenAI).** On exhaustion it is deactivated, with its own Slack message
  "SF API-Konto deaktiviert". No run or review uses it, and a late successful answer does not bring it back. The broker
  asks it once per hour with a minimal request, first one hour after the deactivation, and reactivates it when that
  request answers. The time of the last request is not stored: after a broker restart, an account deactivated more than
  an hour ago is asked at once. After a top-up a person can reactivate it at once.

**Reactivation by a person.** `POST /v1/limits/reactivate` on the broker with the body
`{"account": "anthropic"|"openai"|"subscription"|"chatgpt"}` and the manager or monitor token forgets the account's
limit. It answers `{"account": …, "reactivated": true|false}`; `false` means the account was not remembered as used up.

**How to recognise it.** One Slack message when a purpose pauses ("SF Coding pausiert" or "SF KI-Review pausiert", with
the used-up accounts) and one when it runs again ("… läuft wieder"), never one per task or pull request. Because the
limits are global, there is one start message per purpose (coding, review), triggered by the first affected repository;
further repositories add none. The end message follows only when the last hold of that purpose ends and goes to the
repository of the start message. The messages use the repository's `attention_required` channel (`#factory-todo`).

`GET /v1/queue` lists the active holds per repository in `providerHolds` (purpose, since, reason, accounts, next probe)
and the global limits in `accountLimits` (see [Job queue view](../temporal-runtime.md#job-queue-view-get-v1queue)); held
tasks are at stage `queued` with the hold reason, and pull requests show the paused step. The broker logs
`factory-provider-hold` with `outcome: started` or `ended`, `factory-account-limits` for restored, deactivated, probed
and reactivated accounts, and the report of each reconciliation names `PROVIDER_HOLD` for the held starts.

**Busy is not used up.** The ChatGPT subscription serves one run at a time. While another run holds its lease the token
route answers 409 with outcome `busy`, which starts no hold, sends no notice about used-up accounts and makes no
repository skip the subscription. Only a real usage limit (429, `CODEX_SUBSCRIPTION_EXHAUSTED`) does that, with its
reset time.

- With another usable account in the start's agent list (not capped, not used up), the broker leaves the ChatGPT entry
  out of the coding request and the run uses the next account.
- Without one the preflight refuses the start with `CHATGPT_BUSY` before any intent exists: no Actions run, no attempt,
  no `harness:failed`. The task stays queued with "Das ChatGPT-Abo wird gerade von einem anderen Lauf genutzt".
- The release of the lease (a run completes, ends or is cancelled) reconciles the repositories that waited, so the task
  starts by itself. An expired lease, and a broker restart in between, are picked up by the scheduled reconciliation
  (`FACTORY_RECONCILE_INTERVAL_SECONDS`).
- Where two starts pass the check at almost the same time, the second one meets `busy` in its run. The broker records
  that it answered so and ignores the probe's "exhausted" for that entry. If no other agent could run, the run ends with
  `PROVIDER_EXHAUSTED` (no attempt), its summary naming the busy subscription when nothing else was skipped.
