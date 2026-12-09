## The review on GitHub (pull request review with inline comments)

Every fresh AI review is also published as a GitHub pull request review of the reviewed head, so findings show up at
the code lines in "Files changed". The journal comment ("Software Factory – Mergeprüfung") stays the durable record and
the only input of later passes; the GitHub review is display only and is posted once per review (a cached review is
not posted again).

- **Event `COMMENT`, never `REQUEST_CHANGES` or `APPROVE`.** A Factory `REQUEST_CHANGES` would set GitHub's review
  decision to `CHANGES_REQUESTED`, which the merge gate refuses until someone dismisses it, and an `APPROVE` could
  satisfy a required human review. Blocking or not is decided by the journaled review alone.
- **Inline comments.** The model returns for each finding the line in the head version and an exact excerpt of it
  (output only; the journaled review keeps its old shape, so older releases still read it). The Factory anchors a
  finding on the diff line whose text contains the excerpt (the one nearest the stated line), else on the stated line
  if the diff shows it. Findings without such a line (other files, lockfiles, removed files, the PR as a whole) are
  listed in the review body. When GitHub still refuses a line (422), the review is posted again with all findings in the
  body. Where a ruleset of the default branch requires resolved conversations (`required_review_thread_resolution`),
  the Factory posts no inline comment at all, only the body: every open thread would make GitHub report `BLOCKED` and
  hold the merge for a manual resolution. Classic branch protection is not read; the Factory's native mode relies on
  rulesets anyway. A failed publication is logged (`merge-review-publish-failed`) and never holds the merge decision back.
- **No rework from the Factory's own threads.** Each inline comment starts with `<!-- sf-review-finding v1 -->`. An
  unresolved thread whose comments all carry that marker and come from `manager.trustedActors` is not counted as a
  review discussion: it does not block the merge gate and starts no thread rework. Blocking findings already reach
  rework through the journaled review (`execution.rework`); warnings are never reworked. As soon as anyone else replies
  in such a thread, it counts as an open review discussion like any other. Review threads are read page by page (up
  to 1000); each fresh review adds up to 15 threads, so long-running pull requests pass 100.
