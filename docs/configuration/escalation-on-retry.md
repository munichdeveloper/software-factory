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
