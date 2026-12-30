# Merging

This document moved to [`docs/merging/`](merging/README.md), one file per topic. Start at [merging/README.md](merging/README.md).

Since software-factory#837 the merge pass starts no re-run of red required checks and does not wait on a red base; rejected or deferred reviews without rework and conflicts without rework are hangs for the ops agent (step `ops`, no `sf:needs-human`). Details: [checks](merging/checks-and-review-threads-before-the-review.md), [stale branches](merging/stale-branches-and-merge-conflicts.md), [deferral](merging/overruling-a-deferral.md).

Links to the old sections: see the [topic index](merging/README.md). The SF Manager's config pull requests merge without AI review (#1163): [config pull requests](merging/config-pull-requests-of-the-sf-manager.md).

## Merge queue (#921)

Per merge pass and repository, only the **front** pull request is brought up to date with the base (branch update, also on an open required check), checked and reviewed. The order is the one of the pass: pull requests that waited for budget first, then the others, and those whose step failed in the last pass last. The front is the first pull request that can advance without a person. A pull request waiting for a person (`sf:needs-human`, an open `/harness approve`, draft, `sf:blocked`, a rejected review without a new commit) or handed to the ops agent does not hold the queue; the next one moves up, so the queue never stands still.

Pull requests behind the front that lag behind the base get no branch update, no CI round and no new AI review; their status note says that they wait in the merge queue and at which place. A pull request that is already up to date is handled as before, even when it is not in front. Merge conflicts are detected for all pull requests at once and start the conflict rework regardless of the position. After the front merged, the next pass brings the next one up to date. There is no configuration key; it applies wherever `merge.updateBranch` is `true`. A pull request waiting for a person is only updated when it is the only candidate of the pass.
