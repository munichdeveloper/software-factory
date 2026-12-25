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
- **Red checks of external apps** (software-factory#999; not GitHub Actions, not the Factory's own check run, not in
  `merge.requiredChecks` and not in the branch rules, e.g. a secret scanner such as GitGuardian). They start **no**
  rework, block no gate and do not hold the merge as `UNSTABLE`. Instead the AI review (and, where it runs, the objection
  check) gets name, title, summary and text of each failed external check as untrusted data (length limited) and must give
  a reasoned verdict per check in its review text on the PR. Obviously invented test values are a false alarm: the merge
  goes on. A possibly real secret or another real finding is a blocking finding and goes to rework like any other review
  finding. The red check alone is no reason to `defer`. The Factory never closes or dismisses a finding at the scanner.
  The check runs are read with an own token limited to `checks:read`; an installation without that right keeps working as
  before, and the Factory logs this once (`merge-external-checks-unreadable`). A required check, red or not, and a red
  Actions job act as before.
  - **Still running.** An external check that still runs on the head makes the review wait for it for at most 5 minutes;
    then the pass goes on without it.
  - **Turns red later.** The review is repeated for a head whose external check turns red (changed result) after the
    review; the same red check does not trigger another review. A check that turns red between the review and the merge
    stops that merge and the next pass reviews again.
- **Other red checks** (Actions jobs and other non-external checks that are not required). They go back to rework like
  `request_changes`; the task carries the check name and what it reports. Without rework
  (`execution.rework` off, `execution.maxRetries` used up, not the latest attempt, not a Factory PR) the PR gets the
  merge step `ops` (a hang for the ops agent at once, without the 30 minutes, no `sf:needs-human`) with the check named.
- **Open review threads.** Unresolved review comments go back to rework with their texts; the Factory resolves no
  thread itself. The new head is reviewed again after the rework push.
- **Unchanged.** A workflow in `action_required` stays a `defer` (the Factory never opens that gate), and so does
  insufficient evidence. Step and label names (`review-rejected`, `handover`, `sf:needs-human`) keep their meaning. `sf:needs-human` is set by the dead end of the ops agent (its `sf:ops` issue), by a pending approval (including held-back GitHub folder files and failures to push them), by a missing required check, by a `Depends on:` predecessor that cannot be fulfilled and by a head that can never be reviewed (for example too large). A rejected or deferred review without rework, a conflict that cannot be reworked and checks or threads that cannot be fixed set no label and remove an existing one.
