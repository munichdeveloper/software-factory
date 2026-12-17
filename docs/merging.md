# Merging

This document moved to [`docs/merging/`](merging/README.md), one file per topic. Start at [merging/README.md](merging/README.md).

Since software-factory#837 the merge pass starts no re-run of red required checks and does not wait on a red base; rejected or deferred reviews without rework and conflicts without rework are hangs for the ops agent (step `ops`, no `sf:needs-human`). Details: [checks](merging/checks-and-review-threads-before-the-review.md), [stale branches](merging/stale-branches-and-merge-conflicts.md), [deferral](merging/overruling-a-deferral.md).

Links to the old sections: see the [topic index](merging/README.md).
