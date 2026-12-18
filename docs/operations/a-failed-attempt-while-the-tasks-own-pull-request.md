## A failed attempt while the task's own pull request is open

- **Rework again.** If the latest attempt failed (not for infrastructure), the task's only open pull requests are its own
  Factory pull requests, and the merge review or a conflict (`merge_changes_requested`) was recorded for the attempt that
  published that pull request, the Manager proposes the same rework from that pull request again, within the attempt limit
  (the failed rework used an attempt, so the repeat stops there; a conflict rework is the exception: only `maxConflictReworks` bounds it, whatever attempts the task used).
  In ready-label mode the grant that admitted that attempt covers the rework (same task text): the Manager does not move
  the task to `ready` and never applies `harness:ready` itself.
  This also holds after the text was revised: when the pull request belongs to an attempt at the earlier text and a rework
  at the revised text failed, the next rework continues that pull request and names the failed rework too
  (`urn:sf-retry:<id>`). The grant for the revised text that admitted the failed rework carries over; the earlier text's
  grant never does.
- **No retry, no rework.** A plain retry never starts while a pull request of the task is open. If no rework applies
  either, the queue stage is `failed` with the reason `RETRY_BLOCKED_BY_OPEN_PR` (not `retry`), and the status comment
  says what to do: merge or close the open pull request (the Factory then retries on its own), or revise the task text.
- The queue lists every open pull request on the task's own branches (`sf/issue-<n>/<executionId>` of any attempt), also
  when the latest attempt published none.
- **One pull request per task.** The publisher titles a pull request like its issue as admitted (`<issue title> (#n)`,
  cut at a word boundary with `…` to 256 characters); the validation result is only in the body. A rework whose earlier
  attempt's pull request is still open publishes on that branch, with the head its worker continued as parent (and the
  base as second parent where the branch does not contain it yet), and updates title and body of that pull request: no
  new pull request, no "Superseded by". The branch moves only from that head (never forced). If it moved meanwhile, the publication stops with
  `EXECUTION_BRANCH_MOVED`, with one exception (`movedByBaseMerge`): the new head is a two-parent commit whose first parent
  is the head the run started from and whose second parent is contained in the base (the merge pass updated the branch
  from the base). The run's commit is then merged onto the new head, and the pull request record names the resulting head
  (`tip`). Any other move, or a 409 on that merge, still ends with `EXECUTION_BRANCH_MOVED`. While such a rework runs, or its publication is recorded but its result
  is not journaled yet, the merge pass neither reviews, merges nor updates the branch (step `waiting`); it reads the journal again right before
  the update and waits if a rework was registered meanwhile; status and
  published head always come from the same attempt. A head that a later rework without a result for this pull request
  could have pushed is never adopted as a later commit. Without an open earlier pull request (closed, or a fresh start) the
  attempt opens its own branch and pull request. Executions admitted before the issue title was recorded finish with
  the earlier naming (`Implement #n with <Agent>`, one pull request per attempt).
