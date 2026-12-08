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
[model router](model-router.md#model-router) each entry keeps its place and account and takes the model and effort of the best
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
