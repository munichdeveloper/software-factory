## A pool job is not served

Jobs of switched repositories (`SF_RUNNER=sf-self-hosted`) wait for the runner pool. Every dispense pass (60 s) lists
one run status per switched repository, whatever the creation time, so a re-run of a days-old run counts: `queued`
every other pass, `in_progress`, `waiting` and `pending` in between. A run found with pool jobs is read on every pass until it
ends, so a matrix or follow-up job queued in a run that is already in progress is seen too. A list returns at most
50 runs; when the page is full, the next list of the same status reads the next page, and after the last page it starts
over at the first. While at most 50 runs are queued, a newly queued run is seen within two passes. With a longer
backlog the queued lists walk through the pages first, so a new run is seen within two passes per page of queued runs
(for example within six passes with 120 queued runs), and from then on read every pass.

The dispense passes run while any repository is switched (checked every `FACTORY_RUNNER_INTERVAL_SECONDS`) and, after
the last repository left the pool (month start), as long as waiting jobs are still tracked, so these jobs are reported
as `repository-not-switched`.

When a pass finds waiting jobs but hands out nothing, the broker logs `runner-not-served` with `repository`, `runIds`
and `reason`, at most once per repository and reason per 10 minutes. This holds for the local slots and while the
remote pool is live:

- `no-idle-slot`: every slot runs a job or holds a configuration; the job is served when a slot ends its job.
- `no-runner-slots`: `FACTORY_RUNNER_SLOTS_DIR` holds no slot directory; check the runner containers.
- `configuration-pending-pickup`: a handed-out configuration is not yet picked up by its runner.
- `jit-configuration-refused (HTTP_nnn)`: GitHub refused the just-in-time configuration, for a local slot or a claim
  of the remote pool; see also `runner-fallback-failed` with `stage: jit`.
- `no-remote-claim`: the remote runner pool is live (local slots drain), but none of its slots claimed a
  configuration for the job yet.
- `repository-not-switched`: the repository left the pool (for example at the month start) while jobs still waited;
  those jobs keep the pool label and need a re-run.

A repository whose switch or runs cannot be read logs `runner-fallback-failed` (`stage: visibility`, `variable` or
`demand`); its waiting jobs keep their wait time until the next successful read. A pool job waiting longer than
30 minutes posts one Slack message per run (also when further matrix or follow-up jobs of the same run wait later;
the run's alert state is kept until GitHub reports the run itself as completed, not only all of its jobs seen so far) to `FACTORY_RUNNER_ALERT_CHANNEL` with repository, run and the last logged
reason, and logs `runner-wait-alert`. A failed delivery logs `runner-alert-failed` and is retried after 1, 2, 4, …
minutes, at most every 30 minutes. To find out why a job is not served, search the broker log for the run id in
`runner-not-served` and `runner-wait-alert`.
