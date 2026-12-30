## Config pull requests of the SF Manager (#1163)

The merge pass merges the SF Manager's config changes itself, without AI review, risk assessment or objection check: a person approved the content in the SF Manager. A step of its own handles an open pull request only when all of this holds:

- its branch is `sf-manager/config/<uuid>` in the same repository and its target is the default branch,
- its author is the SF Manager's bot (a `[bot]` login in `manager.trustedActors`, not `github-actions[bot]`),
- it modifies the Factory config file and nothing else.

The pull request keeps its author when someone else replaces its commit, so the first commit must also have been pushed by that bot (GitHub's repository activity of the branch; the commit author is free text and does not count), After a base update, each merge commit must have been pushed by a trusted account, and the config file at the head must be exactly the first commit's change, at the same place, applied to the base the head contains. A head where the base changed the same or adjacent lines, or that applies the change elsewhere in the file, is not merged automatically.

Every other pull request is handled as before. The pull request is not merged automatically when its branch holds commits beyond the first one that are no base update of the Factory. It waits while a coding run or rework of the repository is active (a task waiting for its pull request does not count). Then the usual [merge gate](technical-gates-remain-mandatory.md) applies, and every check must have passed, including those of external apps that are not required (no review judges them here); a stale branch is updated, and on a conflict the pull request stays open with one note to prepare a new change in the SF Manager. Head, files, checks and active runs are read again right before the merge, which is always a squash of the checked head and counts towards `merge.maxActionsPerRun`.

`merge.enabled: false` or a denied `merge_pr` switch this off, as for every other merge; the config of the default branch counts, never the one in the pull request. A broker registration whose `baseRef` is another branch, or one limited to single issues (`issueNumbers`), does not merge config pull requests. There is no configuration key.
