## Config pull requests of the SF Manager (#1163)

The merge pass merges the SF Manager's config changes itself, without AI review, risk assessment or objection check: a person approved the content in the SF Manager. A step of its own handles an open pull request only when all of this holds:

- its branch is `sf-manager/config/<uuid>` in the same repository and its target is the default branch,
- its author is the SF Manager's bot (a `[bot]` login in `manager.trustedActors`, not `github-actions[bot]`),
- it modifies the Factory config file and nothing else.

The author of the first commit is not checked, so whoever may push to the branch can replace that commit.

Every other pull request is handled as before. The pull request is not merged automatically when its branch holds commits beyond the first one that are no base update of the Factory. It waits while a coding run or rework of the repository is active (a task waiting for its pull request does not count). Then the usual [merge gate](technical-gates-remain-mandatory.md) applies, and every check must have passed, including those of external apps that are not required (no review judges them here); a stale branch is updated, and on a conflict the pull request stays open with one note to prepare a new change in the SF Manager. Head, files, checks and active runs are read again right before the merge, which is always a squash of the checked head and counts towards `merge.maxActionsPerRun`.

`merge.enabled: false` or a denied `merge_pr` switch this off, as for every other merge; the config of the default branch counts, never the one in the pull request. A broker registration whose `baseRef` is another branch, or one limited to single issues (`issueNumbers`), does not merge config pull requests. There is no configuration key.
