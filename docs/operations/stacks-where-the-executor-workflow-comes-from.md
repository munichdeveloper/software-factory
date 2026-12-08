## Stacks: where the executor workflow comes from

A part of a stack builds on the stack branch `sf/stack-<origin>`, but the executor workflow and its release pin are
always the default branch's. Before its first check the broker resolves the head of the default branch once and stores
it as the `executor-base` effect; the wrapper check reads the executor workflow at exactly that commit, the dispatch
ref `sf-temporal-executor/<id>` is created there, and a found executor run must show it as its `head_sha` (also when it
is cancelled). The coding request still carries the stack head as `baseSha`, so the worker's workspace and the
published result build on the stack branch. A stack branch created before a rollout therefore needs no update, the
runtime never writes workflow files, and a rollout on the default branch while a part runs does not change that part's
wrapper. A part dispatched before this rule already has its executor ref at the stack head; `executor-base` then keeps
that commit, so the part finishes unchanged. For a normal task the ref is created at its base and the wrapper is read
there, as before.

A refusal before any executor run exists (`EXECUTOR_WRAPPER_RELEASE_MISMATCH`, `CODING_NOT_AUTHORIZED`,
`REPOSITORY_ID_MISMATCH`, `CODING_EXECUTOR_UNAVAILABLE`) is recorded as a refused start: it uses no attempt of
`execution.maxRetries`, the backoff of refused starts applies, and the start is offered again after it, also where the
ready label is not the grant. The runtime decides this from its own facts only (no stored worker result, no
`coding-dispatch` claim in any phase, a code of that fixed list), never from the text of a worker's result. Codes that
only arise once executor runs exist (`EXECUTOR_RUN_CONFLICT`, `MULTIPLE_EXECUTOR_RUNS`) count as attempts. The
observation field `dispatchRefused` is broker-internal like `route` and `usage`: the HTTP API leaves it out so clients of
earlier releases keep parsing, and only the broker's own Manager records refused starts this way.
