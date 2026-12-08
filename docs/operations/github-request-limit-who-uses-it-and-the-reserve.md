## GitHub request limit: who uses it, and the reserve

The broker, the SF Manager and everything else that acts as the same GitHub App installation share one core limit
(5000 requests per hour). On 2026-12-06 it stood at 0 for 11 minutes: every reconcile failed with 403, and two finished
coding executions failed at publication. The broker now shows who consumes the limit and keeps a reserve.

- **`github-requests`** (one line per minute with requests) has a `foreign` field per limit window (`core@HH:MM`, the
  window's reset time in UTC): the growth of `used` in that interval minus the requests the broker itself counted (not
  counting `304` answers). It is what other users of the installation (mainly the SF Manager) consumed in that minute.
- **`github-quota-low`** is written once per window when `remaining` falls below 20 %, with `remaining`, `limit` and the
  `own` and `foreign` share of the window so far.
- **`github-quota-reserve`** is written once per window when `remaining` falls below 10 %. Until the reset time GitHub
  reports (`until`), the broker defers non-essential reads: the ops agent's observation pass (no `OBSERVE_FAILED`
  lines meanwhile), the runner fallback's lookups (it keeps its last answer) and the scheduled reconcile of
  repositories whose last reconcile did nothing. Webhook nudges, repositories with running work, publication of
  finished executions, merges and status comments of running tasks keep going.
- **Publication after a rate limit.** A coding execution whose Actions run finished, but whose authorisation or publication
  meets a rate-limit 403 (`x-ratelimit-remaining: 0`, reported as `GITHUB_RATE_LIMITED`), is not failed. The workflow waits
  until the reset time GitHub reports and publishes the stored artifact of the finished run: no new coding run, no attempt
  of the task is used. It waits at most four times (up to an hour each). A 403 that is not a rate limit fails as before
  (`GITHUB_HTTP_403`).
- **`runner-fallback-failed`** with a 403 or 429 is written once per repository, stage and limit window, not once per minute.
