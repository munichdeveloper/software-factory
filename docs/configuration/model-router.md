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
        model: claude-sonnet-5-6
        reasoningEffort: medium
        description: Clearly specified, contained changes in one area; bug fixes, small features, texts, tests.
      - id: opus-high
        agent: claude
        model: claude-opus-5-6
        reasoningEffort: high
        description: Changes across several modules, new architecture, migrations, security or hard debugging.
  review:                       # merge review; likewise planner (llm.provider openai); the merge risk is never routed
    candidates:
      - id: sonnet-medium
        provider: claude
        model: claude-sonnet-5-6
        reasoningEffort: medium
        description: Small pull requests with few files and a clear purpose.
      - id: opus-high
        provider: claude
        model: claude-opus-5-6
        reasoningEffort: high
        description: Large pull requests, security-relevant or behaviour-changing code.
```

A candidate's `model` may be a short name (`opus`, `sonnet`, `haiku`, `fable`, `sol`, `astra`, `terra`, `luna`) instead of an
exact model ID, see [Short model names](overview.md#short-model-names). Jev, the decision comments, costs and the router
evaluation see the exact ID. A new version is entered in `src/llm/model-catalog.ts` and takes effect with a deploy of the broker;
the candidates of the repositories stay as they are.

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
routed, and each purpose (`coding`, `review`, `planner`) takes 2 to 16 candidates with unique ids; the candidates are also the floor, so leave out cheap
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

1. Built-in paths (Factory configuration, AGENTS.md, CODEOWNERS, own actions) and workflow files do not decide the class.
   They count as sensitive areas: the floor is `high`, the risk comment carries a hint, and the model still assesses
   (unless configured areas cover every changed file). For workflow files the content counts: a change that only touches
   neutral content has the floor `medium` (see [merging](../merging/risk-based-auto-merge.md#risk-based-auto-merge)).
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
