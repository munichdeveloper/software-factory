### ChatGPT subscription (Codex)

```yaml
workers:
  coding:
    agents:
      - agent: codex
        model: gpt-6.1-sol
        credential: subscription
      - agent: claude
        model: claude-opus-5-6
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
it) mean exhausted, 401/403 rejected; the next agent is tried in the last three cases. Any other answer (for example 404
from a route that is not wired, or 5xx), a network error and a timeout count as `missing-key`, and the next agent of the list
runs as well. When it is chosen, the selection
artifact reports `credential: subscription` and the `credential` output of the `validate` job is `subscription`, as with the
Claude subscription.

**Provider hold and limits.** The account is its own, "ChatGPT-Abo", apart from the Claude subscription and OpenAI API: the
provider hold and the Slack notices name it so. The daily cap `FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY` and the per-run
approval apply to the Claude subscription only (ChatGPT-Abo runs do not count towards the cap). A Codex run that meets the
subscription's usage limit during the run (Codex's own error line `ERROR:`/`stream error:` "You've hit your usage limit", or
an error of type `usage_limit_reached`; the phrase quoted elsewhere in the log does not count) ends as provider exhaustion (no attempt is spent, however much the run
did) and marks the account as used up in the broker until the named reset time (otherwise for an hour). Probe answers never
mark it: a 409 only means another execution holds the login, and a 429 already comes from the broker's mark.

**Busy and used up.** The released probe reports every 409 as `exhausted`, but the broker knows which of its 409 answers
meant `busy` and never treats that as used up: no provider hold, no alert, no account limit. A start whose lease is held
by another run leaves the entry out when another account of the list is usable; otherwise it is refused with
`CHATGPT_BUSY` (no run, no attempt) and starts once the lease is released. A free or expired lease, a lease of the same
execution and a public repository change nothing. A usage limit (429) starts the provider hold as before. Details:
[provider hold](../operations/provider-hold-every-account-is-used-up.md).

Setting up the ChatGPT login and the broker's token route: see [docs/operations.md](../operations/README.md) (ChatGPT subscription,
secrets `BROKER_CODEX_AUTH_JSON` and `BROKER_CODEX_AUTH_KEY`).
