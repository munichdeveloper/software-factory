**Inbox and wake-up** (software-factory#482). The core modules still never call the agent. After every reconciliation the broker
derives its task events (`src/runtime/events.ts`); the newly recorded `attention_required` events (reasons `retries_exhausted`,
`rework_exhausted`, `blocked_without_pr` and `review_rejected`: the merge review rejected the task's own open pull request for its
current head and no rework is left or running, once per task version and head; a task that also used up its attempts keeps
`retries_exhausted`) also go into the agent's inbox, the table
`factory_ops_inbox` in the runtime PostgreSQL. Conflicts handed over are no events yet; they stay with the 15-minute pass.
- **Wake-up.** Every minute the agent looks into the inbox, a database read: with no new event there is no GitHub request and no
  model call. For each repository with a new event it runs a pass for that repository at once, at most once per repository and
  minute (events of the pause wait). A pass for one repository leaves the issues of other repositories and the collective issue to
  the full pass. The full 15-minute pass stays the safety net; it also takes new events and is tried again a minute later when an
  inbox pass was running at its time.
- **Consumed once, after the pass.** A new event is marked consumed only after the pass that read it has looked at its repository.
  A restart or a failed read of the repository before that leaves it new, so the next inbox check takes it; no event is lost.
- **The event becomes the stuck item.** The detection builds the item from the event (kind from the reason: `review-rejected`,
  `failed`, `blocked`; task; pull request) under the key the rest of the detection gives that task or pull request, with the same
  context, ops run, limits and fingerprints; an item whose ops run was ordered at this state gets no second one. A consumed event stays
  the item in every later pass (full or inbox) as long as the observation still shows it: the pull request is open at the event's
  head, the task is there and not closed or waiting for a person, and for `failed`/`blocked` the task is still failed or blocked.
  Then the event is removed and its issue closes like any other. So an issue opened from an event is not closed by the next pass,
  and the same state found as `stalled` after 30 minutes is the same item and state, with no second run.
- **Stalled clock.** "Unchanged for 30 minutes" stays only for hangs without an event. The first-seen time of a state is stored in
  `factory_ops_seen`, so a broker restart does not start the clock again, and the base commit is no part of the pull request's
  state, so a moved base alone is no progress.
