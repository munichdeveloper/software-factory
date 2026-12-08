## Change already on the base

If the head adds nothing to the base (an empty comparison, e.g. after a branch update because the same commit
reached the base through another pull request), there is nothing to review. This is not the file limit
(`merge.review.maxFiles`, which only applies when more files changed than it allows). The merge manager closes the
adopted or Factory pull request without merging, with a comment that its changes are already on the base (naming the
base commit), and records it as `stopped` with that reason. A task of the Factory behind the pull request is closed like
a merged one: no rework, no retry.

The decision holds only for the head and base whose comparison was empty. Right before closing, the pull request and its
task are read again: a new commit, a new base, a withdrawn adoption, a block label, or a task that was closed, blocked,
unmanaged or revised meanwhile leaves both open, and the next pass evaluates them again. The decision is journaled on the
pull request (`merge_already_on_base`, with the task and its version) before it is closed; if closing the task fails, a
later pass completes it from that record, as long as the task is still open, managed, unblocked and unrevised. Partially
applied changes are not detected.
