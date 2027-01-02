## Stale branches and merge conflicts

With `merge.updateBranch: true` (the default) the Factory brings a branch that is
behind its base up to date itself, before any AI review: it merges the base into the
branch (GitHub "Update branch"), dispatches the validation workflow for the new head and
reviews only that head. A review of a stale state would only be repeated after the
update. Green required checks are no precondition (see below). With green required checks,
a head whose AI rejection still stands is not updated: a newer base alone does not change
the rejection. With red or pending required checks the update comes first, regardless of an
earlier rejection. Each head/base pair is updated at most once.

A moved base alone does not repeat a verdict (#728, #735). With the same own change (`ownKey`: the
change's own diff, the checks, the labels and the policy), a positive AI verdict (`merge_review` with that `ownKey` and no
rejection) is reused (`reusedOwn`) like a rejection: no new review, the verdict is not journaled again and no new
"KI-Entscheidung" comment is posted. A pull request whose only next step is a person's merge (a risk hand-over with
`aboveThreshold: block`) is held: the Factory journals `merge_human_wait` with its `ownKey` and, while the own change stays the
same, neither updates the branch nor reviews it nor comments when the base moves. Only after an own change it is updated and reviewed again.
The status hint is "Nur ein Mensch kann diesen PR mergen ...".

A red or pending required check does not skip this update: a branch behind its base (in the
same repository, without a block label, without unresolved review threads and with neither
`CHANGES_REQUESTED` nor `REVIEW_REQUIRED`) is
brought up to date first (note "Basis hat sich geändert; Branch wird aktualisiert und neu
geprüft"), without a rework attempt, and only an updated head that is still red goes to the
rework or hand-over described below (no automatic re-run of the checks; only the ops result
`rerun_failed_checks` restarts them). A PR handed over only because of checks is
picked up again when its base moved. A required check that is red on the base head as well
(same name, one cached read per base sha) no longer makes the PR wait (software-factory#837): it stays red like any
other red PR and becomes a hang for the ops agent, whose context says that the same check is red on the base
(`base-red`).

A branch that conflicts with its base (GitHub `mergeStateStatus` `DIRTY`, or an update
GitHub refuses with a merge conflict) gets no pull-request checks, so the Factory does
not wait for them and does not review it:

- A Factory pull request of the attempt the Manager can continue (the task's latest attempt when it succeeded or ended
  blocked by a failed validation, or the attempt that published the pull request when a later rework failed), with `execution.rework: true` and
  fewer than 6 conflict reworks of the task over all versions of its text (`maxConflictReworks`, a safety net against cost): the broker journals a
  `merge_changes_requested` event with `cause: conflict` on the task, once per head. A conflict is mechanical, so this
  happens whatever the state of the pull request or the task: also for a draft pull request (failed validation), for a task
  that ended `harness:blocked` or `harness:failed`, and for a task that used all its attempts. Only a task blocked on purpose
  (a `harness:blocked` label set by a person, an unresolved dependency), a closed task and a pull request a person locked
  with `sf:blocked` are not reworked; they stay as they are, without a hand-over, until the block is lifted. The merge pass handles the conflict after the `Depends on:` predecessors (a pull
  request waiting for one waits as before) and before the held-back files in the GitHub folder (#320): their approval
  waits for the rework's new pull request instead of a head that cannot merge. The merge pass journals the event only
  for the attempt the Manager starts the rework from: a pull request of an older attempt, or of an attempt the worker
  itself ended blocked (its validation did not fail), goes to a person instead of waiting for a rework that never comes. The
  Manager starts a rework. The executor applies the previous attempt to the current
  base and leaves git's conflict markers in the files where it collides; the worker
  resolves them and is told so in its review context. A conflict rework stays on
  `workers.coding.agents` and does not escalate to `retryAgents` by itself, nor does it become the rescue
  attempt (`execution.rescue`). A successful conflict rework uses no
  attempt of the task (a failed one counts like any failed attempt, but the attempt limit never stops a conflict rework): every merge into main can make the other open pull requests
  conflict, and counting that used up the attempts of tasks whose work was fine. Each one has a
  new reason by nature (new commits on the base: a rework's result merges cleanly on the base
  it was built on), and only `maxConflictReworks` bounds the series, also after a failed conflict rework. When the attempt it continues
  ended with a failed validation, the rework gets the failed checks and their output in its context as well, so the same
  run can fix them. The Manager marks such a rework in its intent with
  `urn:sf-conflict-rework`; only that marker, never the wording of a review, makes it a conflict rework. The
  rework's pull request replaces the old one and goes through checks, validation and review.
- Everything else (rework off, the conflict limit reached, a pull request adopted with
  `sf:automerge`, an attempt the Manager cannot continue): a `merge_handover` event with `decision: conflict` and the merge step `ops` make it a hang for the ops
  agent at once (no `sf:needs-human`, no "Bitte selbst beheben"; a person gets only the agent's dead end); with
  `notifications.slack.events.handover_required` that is announced on Slack. Commits a
  person with write access pushes to resolve it are adopted.

Later commits on a Factory pull request (after the published, validated commit) are adopted
when every commit author has write access or is in `manager.trustedActors`. Where an author
does not qualify (a Claude session commits as `Claude <noreply@anthropic.com>`, which GitHub
maps to the unrelated account `claude`), the **pusher** of the head decides: if that account
has write access (or is in `manager.trustedActors`), the commits are adopted whatever the
author identity. The pusher is read from the repository activity
(`GET /repos/{owner}/{repo}/activity`, `ref` = the branch, `activity_type=push`, the push whose
`after` is the head); this costs at most one extra request per adopted head and only when the
authors alone do not qualify. If neither qualifies, the message names the pusher and the
authors. The adopted head goes through checks, validation and review and stays in the monitor
queue under its task.

A failed update caused by a conflict no longer ends the merge pass for the other pull
requests.

Only the front pull request of the merge queue is updated per pass; see [Merge queue](../merging.md#merge-queue-921).
