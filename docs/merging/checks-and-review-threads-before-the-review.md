## Checks and review threads before the review

The merge pass resolves these itself instead of handing the PR to a person (issue #251):

- **Pending checks.** While any check on the head is still running (the Factory's own merge check excluded), or a
  required check is missing, no AI review runs and none is recorded for the head. The pass waits and looks again on
  the next poll or webhook nudge. A required check that is missing once no check runs any more hands the PR over after a short grace of 5 minutes (a later workflow may still create it); running checks have no time limit (the ops agent's general stall applies). It hands the PR
  over (`handover`, `sf:needs-human`) with the check named.
- **Red checks.** A failed check goes back to rework like `request_changes`; the task carries the check name and what
  it reports (check summary, failed steps). A secret-scanner alert (e.g. GitGuardian) asks the worker to replace the
  flagged value with an obvious placeholder; the Factory never dismisses or marks a finding itself. Without rework
  (`execution.rework` off, `execution.maxRetries` used up, not the latest attempt, not a Factory PR) the PR is handed
  over with the check named. A required check that failed is re-run once first, as before.
- **Open review threads.** Unresolved review comments go back to rework with their texts; the Factory resolves no
  thread itself. The new head is reviewed again after the rework push.
- **Unchanged.** A workflow in `action_required` stays a `defer` (the Factory never opens that gate), and so does
  insufficient evidence. Step and label names (`review-rejected`, `handover`, `sf:needs-human`) keep their meaning.
