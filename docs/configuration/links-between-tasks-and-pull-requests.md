## Links between tasks and pull requests

Links come from explicit metadata only, never from mentions in prose (software-factory#324). A pull request that
merely writes `#72` in its description does not belong to task 72: it neither moves the task to `awaiting-pr` nor
removes its ready grant. GitHub's own relation fields are authoritative; a small metadata block is the fallback.

- **Pull request to task.** A pull request belongs to a task when (1) it is the Factory's own pull request for the
  task (branch `sf/issue-<n>/…` in this repository; the same name in a fork links nothing), (2) GitHub lists the task under the pull request's closing references (the
  "Development" link, set by `Closes #<n>` / `Fixes #<n>` or by hand in the sidebar), or (3) its description carries
  the metadata block with `task: <n>`. The `#<n>` mentions in a description are read for the reconcile survey as plain
  context only.
- **Dependencies.** GitHub's native "blocked by" relations of a task are read as its dependencies. The
  `Depends on: #12, #13` line and the block's `depends-on` keep working; all sources are merged, block the task until
  every named issue is closed, and are listed together on the task's status comment. The line also takes
  references to other repositories, `Depends on: <owner>/<repo>#<n>`: they are lower-cased and de-duplicated, and
  `.` or `..` as the repository name is rejected. An open foreign issue holds the task ("Unresolved dependencies",
  with the full reference); a closed one releases it. A repository that cannot be read is named on the status
  (`… (not readable: …)`). A fully qualified reference to the task's own repository is also checked through the
  API. A native blocker in another
  repository holds the task as well while it is open (named `owner/repo#n` in the block reason; a `harness:ready`
  grant is kept while it waits); a closed one is ignored.
- **Stack membership.** The position i/n has no GitHub field: it stays in the `Stack: #<origin> (<part>/<parts>)`
  line or in the block's `stack` key.
- **The metadata block.** One block per text:

  ```
  <!-- sf:meta
  task: 72
  depends-on: [70, 68]
  stack: { origin: 60, part: 2, of: 2 }
  -->
  ```

  `task` is read in pull request descriptions, `depends-on` and `stack` in task text (`stack` is `origin` alone, or
  `origin`, `part` and `of` together). Parsing is strict: the opening line `<!-- sf:meta` stands alone, each key sits on
  its own line, numbers are plain digits. A second block, a malformed value or a malformed line makes the whole block
  ignored; an unknown key is ignored. A malformed line is named by its line number within the block, never by its
  text. What was ignored is named on the status comment of the task (for pull requests, of
  the task they are linked to by other means); nothing is guessed.
- **Trust.** The block is honoured only in text written by an account with write access: for a pull request its
  author must have write access, and so must its last editor if the description was edited (the author or another
  maintainer; an edited description whose editor GitHub no longer resolves is not trusted); for a task the same rule as for the rest of the task text applies
  (a change after the approval by an account without write access is not approved text). Native relations need
  write (triage) access on GitHub itself.
- **Request budget.** The native relations of all open managed tasks, with the state of each blocker, come from one
  GraphQL request per 100 open managed tasks and reconciliation, not one request per issue. Blockers named only by a
  `Depends on:` line or the block still cost one request per distinct issue, as before. The pull request's author is
  and last editor are checked for write access only for a pull request that carries a block, once per account and pass.
