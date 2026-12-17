## Checks and review threads before the review

The merge pass resolves these itself instead of handing the PR to a person (issue #251):

- **Pending checks.** While any check on the head is still running (the Factory's own merge check excluded), or a
  required check is missing, no AI review runs and none is recorded for the head. The pass waits and looks again on
  the next poll or webhook nudge. A required check that is missing once no check runs any more hands the PR over after a short grace of 5 minutes (a later workflow may still create it); running checks have no time limit (the ops agent's general stall applies). It hands the PR
  over (`handover`, `sf:needs-human`) with the check named.
- **Red required checks** (software-factory#817). The merge pass starts **no** rework and no re-run for a red required
  check, and `execution.maxRetries` no longer limits anything here (the key stays readable so existing configurations
  stay valid). The earlier one-time automatic re-run of a red required check and the wait on a red base are gone
  (software-factory#837): the only restart is the ops result `rerun_failed_checks`. It writes the check name into the PR status, gives no review and no merge for this head, and leaves the
  PR as it is. The ops agent picks it up (hang `stalled` after 30 minutes without change, or earlier by its other
  kinds) and decides: rework the code, restart the failed jobs (`Action: rerun_failed_checks`) or wait
  (`Action: wait`), see `docs/operations/ops-agent.md`. A network error of the CI (registry 429, mirror down) is thus no
  code rework any more. If the same check is red on the base as well (`base-red`), the PR stays red like any other
  and the status names that ("Dieselbe Prüfung ist auf der Basis ebenfalls rot"); it reaches the ops agent as an
  ordinary hang with this in its context.
- **Other red checks** (not required, e.g. a secret scanner). They go back to rework like `request_changes`; the task
  carries the check name and what it reports. A secret-scanner alert (e.g. GitGuardian) asks the worker to replace the
  flagged value with an obvious placeholder; the Factory never dismisses or marks a finding itself. Without rework
  (`execution.rework` off, `execution.maxRetries` used up, not the latest attempt, not a Factory PR) the PR gets the
  merge step `ops` (a hang for the ops agent at once, without the 30 minutes, no `sf:needs-human`) with the check named.
- **Open review threads.** Unresolved review comments go back to rework with their texts; the Factory resolves no
  thread itself. The new head is reviewed again after the rework push.
- **Unchanged.** A workflow in `action_required` stays a `defer` (the Factory never opens that gate), and so does
  insufficient evidence. Step and label names (`review-rejected`, `handover`, `sf:needs-human`) keep their meaning. `sf:needs-human` is set only by the dead end of the ops agent (its `sf:ops` issue) and by a pending approval above the risk threshold, no longer by a rejected or deferred review without rework or by a conflict that cannot be reworked.
