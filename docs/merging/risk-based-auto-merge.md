## Risk-based auto-merge

With `merge.risk.enabled` every merge candidate also gets a risk class (`low`,
`medium`, `high`, `critical`), decided in parallel to the AI review once the
required checks are green. The class only tightens `merge_pr: allow`: within
`autoMergeUpTo` (default `medium`) the Factory merges on its own, above it a
person approves with `/harness approve <id>` (the id also binds the assessment)
or, with `aboveThreshold: block`, merges by hand. `critical` means a
suspected bug or serious problem named by the assessment (the reason states the concrete
mechanism); it is never merged automatically, not even by the objection check: a
person approves (button or `/harness approve`). A failed assessment is treated
like `critical` as a precaution and says so.

Touching sensitive areas (the Factory configuration, `AGENTS.md`, code owners,
own actions, workflow files with a sensitive change) is no risk class but a hint
("Hinweis: berührt sensible Bereiche") with its own safeguard: the class is at
least `high`, and such a pull request never merges on its class alone. The
objection check always runs for it (when `objectionCheckFrom` is set); without
it, or if it fails, a person approves. With
`merge_pr: approval` the class is only shown.

### Objection check (merge by default)

With `merge.risk.objectionCheckFrom: high | critical` (optional, off when absent)
a pull request above `autoMergeUpTo` whose review decided `merge`, and whose
class is at or above that value (or which touches sensitive areas, whatever its
class), is looked at once more by a model that asks one
question: is there a concrete reason not to merge this? It gets the diff (same
bounded context and parts as the review), the task text, the review result and
the risk record. A valid objection names the affected change, the concrete
mechanism, the possible impact and the evidence; size, importance or touching a
sensitive path alone are no reason, an intended widening of permissions with a
large blast radius is.

- **No objection:** the Factory merges as if a person had approved (not for a real `critical`: there the check gets the stated mechanism as a finding to verify and must raise an objection itself if it is plausible in the diff; without one, a person still decides and the comment names the contradiction). It journals
  `merge_objection_check` (head, base, class, model, result) and writes a
  Mergeprüfung comment saying so.
- **Objection:** an objection is one more review finding, not a reason to ask a
  person. It is journaled on the task like a `request_changes` review (blocking
  findings from the reasons) and the Factory reworks the PR branch, counted
  against the usual rework budget. No `merge_approval_required` event and no
  `/harness approve` line is written; the status says "Einwandprüfung: Einwand,
  Nacharbeit läuft". Once no rework is left, the PR is a rejected review
  (`review_rejected`), which the ops agent takes like any other. A person is asked
  only when a run reports `blocked`. The review of the next head counts the
  objection among the earlier findings.
- **An objection stays (#595):** an objection journaled for a head holds for every
  later head of the pull request, whatever risk class that head is rated (the
  risk model is not deterministic and must not decide it away). A head with the same
  own change (only base updates) gets no new check; the objection is journaled again
  as `carried` and reworked. A head with another own change is checked with the
  rework context: the objection among the earlier findings and the diff since the
  objected head (taken from the pull request's own journal, so also where the task
  journal holds no rework request, e.g. a pull request adopted by label). The
  objection ends only when the check states `earlierFixed` (journaled as `fixed`); with
  a check in parts, every part holding a file the objection names (all parts if it
  names none) must state it. A check that merely finds nothing new keeps the
  objection. Likewise a blocking review stands for a head with the same own change
  (`ownKey` of `merge_review`); a positive verdict of the same own change, checks, labels and policy is reused too
  (`reusedOwn`, #728): a moved base triggers no new review and the verdict is not journaled again. A person's approval (`/harness approve`) still
  overrules a standing objection; where the objection check is off, risk is not
  enforced or `merge_pr` needs approval anyway, no objection is enforced.
- **Model error, timeout, unparsable or empty answer:** no objection. Nothing is
  asked of a person and no rework starts; each failed try is journaled and the
  check runs again in the next pass for the same head.
- **Rework head:** the check gets the same rework context as the review (earlier
  findings including earlier objections, and the diff since the earlier reviewed
  head). It may object only if an earlier finding is not fixed, the change since
  the earlier head introduces the problem, or the PR contains a fatal defect
  anywhere (irreversible data loss or corruption, a security hole, a production
  outage). Any other new concern is a warning starting with "Folgeaufgabe:" that
  does not stop the merge and shows in the merge comment. Without a diff since the
  earlier head the whole PR is judged as before. A new head gets a fresh review,
  risk rating and check.

A result is keyed by head, base, review and risk key, so the check runs once per
head and base (failed tries excepted). Held-back GitHub folder changes go through it too (see below); it never runs for `aboveThreshold:
block`, `request_changes`, `defer`, failed risk assessments or stack part PRs. A
person's `/harness approve` for the head still works, and once a valid approval
exists the check is skipped.

### When an approval carries over a base update

A granted approval stays valid while the pull request's own change stays the same.
With each approval the merge manager journals (`merge_approval_granted`) the
fingerprint of the pull request's own change, the risk class, the task version and
the approver. The fingerprint is the hash of the changed files against the merge
base: per file its path (and the previous path of a rename), its status and its
diff, without the line numbers of the hunk headers, so a base that only moves the
change within the file keeps it. After a branch update (typically the Factory
merging the base in, no other commit) the earlier approval still applies, without
a new `/harness approve`, when all of this holds: the fingerprint is identical,
the risk class is not higher than the approved one, the approver's approval is not
revoked and the task is unchanged. The Factory compares the change itself, not who
updated the branch: a rebase that leaves the own diff identical keeps the approval
as well. The required checks, the merge gate and the new AI review (no
`request_changes`, no `blocking` finding) are checked as always. The pull request
gets the note "Freigabe von @name gilt weiter: eigene Änderung unverändert, nur
Basis aktualisiert."; the carried-over approval is journaled for the new id, so
it also holds in a later pass when the merge did not happen in the same pass
(merge budget `maxActionsPerRun`, a merge gate that is not `CLEAN` yet, a failed
merge call), for a new review of the same head and over further base updates. It
stays the approval of the id the person approved: `/harness revoke <id>` with
that id ends it.

Any other change needs a new approval, as before: a commit that changes the own
diff, a higher risk class, a blocking finding, a revised task, or, for an
approval a person gave for this very head, a new review or risk assessment of
that head. The Factory then says so on the
pull request, on the task and in the Slack approval message ("Die Freigabe von
@name gilt nicht mehr, weil ...") before it posts the new id. Held-back GitHub
folder changes keep their own approval, bound to the pushed head.

**Documentation orders (`sf:doku`, software-factory#805).**

An issue with the label `sf:doku` that the Factory's own GitHub App created (the author is the App, one of `manager.trustedActors`) and that
carries `harness:managed` is a documentation order. `sf:doku` set by a person or another account changes nothing about who may start a task.

- **Start right:** such an order counts as released in every `autonomy.startGrant` mode (`ready-label`, `managed-label`, `none`); it needs no
  `harness:ready`. The proof is the order itself (task number, the App, creation time). A text change by an account without write access
  after the creation revokes it (`READY_CONTENT_CHANGED`), like for any grant.
- **Protected paths:** the text check that does not start a task asking for protected paths does not apply to an order, because its text names
  such files as observations (#1049). A result that actually changes a protected file is still refused. An order that was blocked by this check
  loses `harness:blocked` with the next reconciliation.
- **Pull request:** the pull request of the order gets the label `sf:doku` in the merge pass. The Factory validates and reviews it like any
  pull request (rework after findings runs as usual, so does a branch update until the pull request waits for a person), and merges it only when its risk class for the reviewed head is `low` (it then takes the normal approval and merge step, repository settings such as `merge_pr: deny` unchanged); a pull request above `low` or without a risk class waits for a person, whatever `autoMergeUpTo` or the objection check say, and no `/harness approve` is asked. The status comment then says: "Eine Person mergt diesen PR". The Factory journals `merge_human_wait` with the `ownKey` (also for a risk hand-over with `aboveThreshold: block`, status hint "Nur ein Mensch kann diesen PR mergen ..."); while the own change stays the same, a moved base causes no branch update, no review and no comment (#735).
- **Queue and ops agent:** the task stands in the stage `awaiting-person` ("wartet auf eine Person", group "Wartet auf dich"), no hang. While the
  pull request is green the ops agent starts no run for it (#754: this holds for every pull request that only a person can merge, `humanMerge === true`, that is not a draft, is `CLEAN` and has no red required check; the merge steps `ops`, `review-rejected`, `handover`, `checks-failed`, `conflict` and `error` are excluded, so rejected or handed-over pull requests still get ops runs); a red or conflicting pull request is a hang as usual.
- **End:** a person merges the pull request and the order ends as done; a person closes it without a merge and the order ends too (the issue is closed
  as not planned, no restart).
