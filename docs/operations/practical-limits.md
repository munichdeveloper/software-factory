## Practical limits

- Install one canonical wrapper. It serializes manager/bootstrap runs. Local
  writes must not overlap it. GitHub has no compare-and-swap transaction across
  labels/comments/dispatches. Fresh snapshots and task-version checks reduce
  races, but a human label edit in the final REST update window can race. The
  implementation preserves all unrelated labels present in its final read; it
  does not claim a distributed transactional lock.
- Issues/comments/PRs paginate for correctness; only selected tasks reach the
  LLM. Large repositories can hit API limits and should retry later. More than
  100 closing links on one PR fails closed, never truncates proof. GitHub caps
  filtered run search results; old results remain durable in comments, while an
  unresolved missing run becomes uncertain rather than redispatched.
- Preserve the journal. Administrators can delete comments or alter trusted
  workflows; admin tampering is outside the persistence guarantee.
- Reusable workflow access, organization policies, registered default-branch
  wrapper and available compatible OpenAI model/secrets are installation
  dependencies. The `static` provider (the default; its former name `mock` is read
  as `static`) requires no paid API access.
