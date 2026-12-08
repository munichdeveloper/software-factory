## Tasks that touch the same files wait (`execution.overlapCheck`)

Pull requests that change the same files conflict when one of them merges first. With `execution.overlapCheck: true` a task
does not start while an open pull request of the repository, or a task with an active execution, touches the files it is
expected to touch; it starts, on the new base, in the first pass after that work merged or closed.

- **Claim of a task** (its expected files): the paths named in the issue text, either in inline code (`` `src/merge/manager.ts` ``,
  `` `docs/` ``; a name without a slash needs a known file extension, so `execution.overlapCheck` is no path) or on a line of its
  own, `Touches: <path>, <path>` (read like `Depends on:`), plus the files changed by earlier attempts of the same task (its
  published pull requests). A path that names a directory claims everything below it. Prose never counts.
- **Occupied files**: the changed files of every open pull request against the default branch, whoever opened it (Factory,
  `sf:automerge`, a person, a Claude thread), read with the pull request files API and cached per head SHA, plus the claims of
  tasks with an active execution. Entries of the validation plan's `generated` list that regenerate or summarize their paths
  (`bundle/`, `schemas/`) never count as an overlap.
- **Hold reason**: `wartet auf #412 (gleiche Dateien: src/merge/manager.ts, docs/merging.md)`: the lowest-numbered blocking
  pull request or task and up to three shared paths. It shows in the status comment and the queue; it is a normal wait, not a hang
  (`heldStarts` does not report it).
  File names come from other pull requests, so only plain paths (letters, digits, `_`, `.`, `+`, `-`, `/`, at most 100 characters)
  are named; any other name is left out (`Dateinamen nicht darstellbar` if none is left). A pull request from a fork never counts as
  the task's own pull request, however it links the task. The files of unchanged pull requests are cached per repository and head SHA
  across passes, and the validation plan is read once per pass.
- A task with an empty claim is not held (the open pull request limit still applies). A rework or conflict rework of a task's own
  pull request is never held, and a task's own pull request never blocks it.
- Of two startable tasks with overlapping claims, only the one with higher priority (then lower number) starts in a pass; the
  other waits for it like for any running task.
- If the pull request files cannot be read, the task is not held on that account.
