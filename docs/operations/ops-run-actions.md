**Actions instead of a change** (software-factory#817). One place decides what a hanging pull request needs: the ops run. The merge
pass starts no rework for a red required check; `execution.maxRetries` does not limit it. Besides changing code, a run may propose
one of two actions, by leaving the workspace unchanged and starting its summary with `Action: rerun_failed_checks` or `Action: wait`
(the context of every run names both). The broker carries it out, once per run:
- `rerun_failed_checks`: it restarts the failed jobs (`rerun-failed-jobs`) of the workflow runs of the current head that contain a red
  required check, without a new commit. If the checks are red again, the changed state gets the next run.
- `wait`: it does nothing and orders no further run for this state. The agent looks again at the next change of state (an approval
  given, a check that ran again, a new head or base).
The run decides from the context: job-log tails, merge status and held-back changes. A pull request that waits for the approval of a
held-back GitHub folder change and reports nothing else blocking is named in the context with the approval ID and the files; the fitting
outcome is `wait`. Each action is one `ops-action` entry of the audit log. The agent still never merges and never approves.

