# Self-hosted runners as a fallback (#110)

GitHub-hosted runners stay the default. When the account's Actions budget is used up, GitHub refuses every job in
private repositories before it starts ("The job was not started because recent account payments have failed or your
spending limit needs to be increased"); public repositories are not affected. The Factory can then move the jobs of
private repositories to its own runner pool (a machine of its own) and back once the new billing month starts.

## Runner selection

Every job that runs in an installed repository takes its runner from the repository variable `SF_RUNNER`:

```yaml
runs-on: ${{ vars.SF_RUNNER || 'ubuntu-latest' }}
```

This applies to the wrapper templates (`factory-manager.yml`, `factory-deploy.yml`) and
to the reusable workflows that installed repositories call (`temporal-coding-executor.yml`,
`temporal-artifact-validator.yml`). In a reusable workflow `vars` are those of the calling repository. Without the
variable, or with it empty, nothing changes. `scripts/validate-workflows.ts` keeps every job of these files on this
expression.

A repository's own CI workflows (for example `test.yml`) need the same `runs-on` line to follow the switch.

| `SF_RUNNER`      | Jobs run on                                     |
| ---------------- | ----------------------------------------------- |
| unset or empty   | GitHub-hosted `ubuntu-latest`                   |
| `sf-self-hosted` | the Factory's remote runner pool (own machine)  |

## Runner pool

In production the pool runs on a machine of its own, away from the runtime host (`operations/runner-pool/`, see
[Remote pool](#remote-pool-software-factory359)); the runtime host runs no runners since software-factory#361. The
pool has a configurable number of runner slots per machine: `SF_POOL_SLOTS` in the pool's `.env` (default 2, 1 to 99).
`SF_POOL_NAME` prefixes the slot names (`<name>-<n>`, without it just `<n>`). Slot names must be unique across the whole
pool, so another machine in the same pool needs its own `SF_POOL_NAME`. Each slot is a runner container (`operations/runner/Dockerfile`, the official
`actions-runner` image) and its own Docker daemon (`docker:dind`) sharing one network namespace, so jobs can use
`docker`, `docker compose` and services on `localhost` as on a hosted runner. Per slot the daemon is limited to 2 CPUs
and 5 GB memory. At most as many jobs run at a time as all machines
together have slots; further jobs wait in GitHub's queue until a slot is free.

Runners are ephemeral just-in-time runners: each takes exactly one job and is then removed by GitHub. Between jobs
the slot wipes its workspace, temporary files and everything in its Docker daemon, running service containers
included. A slot that restarts in the middle of a job (a runtime deploy recreates the runner but not its Docker
daemon) does the same before it takes the next job; otherwise the killed job's service containers keep their ports
and the next job's services fail with "port is already allocated".

The Factory's coding job sets up its isolated coding account with `sudo` as on a hosted runner (Harness): it
bind-mounts the job's browser cache into the account's home and limits the account's egress with `iptables` owner
rules. The runner containers therefore have the capabilities `SYS_ADMIN` and `NET_ADMIN`, no AppArmor profile
(Docker's default profile denies `mount`) and `iptables` in their image. Between jobs the slot also removes the coding
accounts, what the job mounted into their homes and their egress rules; the rules live in the network namespace of
the slot's Docker daemon, which outlives the job.

The Codex coding agent runs shell commands in a bubblewrap sandbox. For it the pool's setup script sets
`kernel.apparmor_restrict_unprivileged_userns=0` on the machine where that setting exists (Ubuntu 24.04, which otherwise
refuses the sandbox's network setup) and gives the runner containers Docker's default seccomp profile plus `pivot_root`
(which the default does not list). How to undo both: [operations/runner-pool/README.md](../operations/runner-pool/README.md#codex-sandbox).

Independent validation runs a project's checks as an account without `sudo` and with an empty environment. Two things
a hosted runner provides are therefore part of the pool: the image carries Google Chrome (browser tests that select
it, and the system libraries of Playwright's own Chromium), and the validation account is handed the runner's
`DOCKER_HOST`, because a slot has no Docker socket and its daemon listens on loopback only. That daemon needs no
credentials: every process of a job can reach it, with or without the variable.

### Hand-out

The runners hold no credentials. The broker, which has a GitHub App token per repository, creates a just-in-time
configuration (`generate-jitconfig`, label `sf-self-hosted`) for an idle slot when a job with that label waits in a
switched repository; the remote pool's agent fetches it and writes it into the slot's volume. (With
`FACTORY_RUNNER_SLOTS_DIR` the broker can also write it into local slot volumes it shares; production no longer does.) A slot is idle when it has neither a `jitconfig` nor a `busy` file. The runner marks
itself `busy`, reads and deletes the configuration, runs the job and clears `busy` again. Configurations already
handed out count against waiting jobs, so a job never gets two runners.

How the broker finds waiting jobs: it lists the runs of each switched repository (`actions/runs?status=…`). This run
list is volatile: it is never cached and never sent with `If-None-Match`. Each pass reads only one status per
repository, rotating `queued`, `in_progress`, `queued`, `waiting`, `queued`, `pending`. A run created just now can therefore be noticed up
to two passes (about 2 minutes at the default interval) later.

### Switching

The broker checks every registered **private** repository for switching every `FACTORY_RUNNER_INTERVAL_SECONDS`,
independently of its reconcile interval (`src/runtime/runners.ts`). Handing out runners to local slots runs on a fixed
60-second interval.

- **To the pool:** a job GitHub never started (completed with failure, no runner, no steps, within 30 seconds, not
  on `sf-self-hosted`) is how a used-up budget shows. The budget is account-wide, so the broker sets
  `SF_RUNNER=sf-self-hosted` in every private repository that does not have it, re-runs each refused run once and
  posts to Slack.
- **Back:** once a new UTC month has started since the variable was set, the broker deletes it again and posts to
  Slack. If the budget is still used up, the next refusal switches again.
- A value a person set to anything other than `sf-self-hosted` is never touched.

### Remote pool (software-factory#359)

The pool can run on a separate machine, so jobs that take over their slot do not reach the runtime host. Such a pool
cannot share a volume with the broker: each of its slots asks the broker over HTTPS for work.

| Route                          | Body             | Answer                                                     |
| ------------------------------ | ---------------- | ---------------------------------------------------------- |
| `POST /v1/runner-pool/claim`   | `{"slot":"r1"}`  | `200 {"jitconfig":"…"}` for one waiting job, or `204`      |
| `POST /v1/runner-pool/release` | `{"slot":"r1"}`  | `200` after the slot ran its job and wiped itself          |

The routes exist only while `FACTORY_RUNNER_POOL_TOKEN` is set (at least 32 characters, different from every other
broker token); that token opens them and nothing else. Ten failed authentications within a minute close them with 429
for the rest of that minute (`runner-pool-auth-failed` in the log). The answer carries only the just-in-time
configuration: no App or installation token, no repository list. A configuration counts against waiting jobs for two
minutes (GitHub assigns the job within seconds), so a job never gets two runners. All slots' claims within 30 seconds
share one look at GitHub.

**Rolling transition.** While a remote pool is live (it claimed or released within the last five minutes) every new
job goes to it. Local slots finish what they hold and then idle (drain); the broker logs `runner-pool-mode` with
`local`, `draining` or `remote` and the number of busy local slots. When the remote pool stops asking for five
minutes, the local slots serve again, so jobs never wait for a pool that is not there. The local slots can be removed
once the mode is `remote`; on production they were removed in software-factory#361 after the remote pool had run a
real job (Backofficer CI, 2026-12-01).

On the runtime host the routes are reachable from outside only through `runner-pool-gateway`
(operations/temporal-runtime/runner-pool-gateway.mjs): Traefik routes `sf-runners.srv2127002.hstgr.cloud` (or
`SF_RUNNER_POOL_HOST` in the deploy path's `.env`) to it. It forwards exactly three POST routes to the broker: these
two and `/v1/codex-subscription/token`, over which coding jobs fetch the ChatGPT subscription's token; that route is
authenticated with the job's GitHub OIDC token, not the pool token. Apart from its own `GET /health` it answers
everything else with 404. The pool token comes from the GitHub environment secret `BROKER_RUNNER_POOL_TOKEN` through the deployment.

The pool's own stack, with the agent that holds the token and the setup script for the machine, is in
`operations/runner-pool/` (README there).

### Keeping the pool current

GitHub gives jobs only to runners that installed each new release within 30 days
([rule](https://github.blog/changelog/2026-06-12-github-actions-minimum-version-enforcement-timeline-for-self-hosted-runners/)).

1. Dependabot checks the pool's images daily (`.github/dependabot.yml`) and opens a pull request three days after a
   release at the earliest.
2. CI builds the runner image and starts one slot with it (`runner-pool` in `ci.yml`).
3. `.github/workflows/runner-updates.yml` merges the pull request once CI is green, if it changes nothing but pinned
   images within the same major version (`scripts/merge-runner-updates.mjs`). Major versions wait for a person.
4. The pool machine takes the change in its nightly update and rebuilds everything once a week
   ([README](../operations/runner-pool/README.md#automatic-updates)).

The broker warns when this chain breaks (software-factory#1151). Each slot writes its installed runner version to
`/jit/version` when it starts, and the pool agent sends it with every claim (`runnerVersion`, optional; an agent that
gets status 400 for it claims again without). The broker checks ten minutes after its start and then hourly, and posts
to `FACTORY_RUNNER_ALERT_CHANNEL` (in German):

- **Outdated slot:** a slot runs a version older than the latest release of `actions/runner` and that release is more
  than 10 days old. The message names the slot, both versions and the date GitHub stops giving it jobs (publication of
  the latest release plus 30 days). The same slot and release are reported again after 7 days at the earliest. The
  latest release is read from GitHub's public API at most every 12 hours; a failed lookup is logged as
  `runner-release-lookup-failed` and tried again at the next check.
- **Silent slot:** a slot seen before has not claimed or released for more than 24 hours (the pool does not answer).
  It is reported once, and again only after it was back in between. A slot removed on purpose is reported once too.

A message Slack did not accept is sent again at the next check. Versions, contacts and delivered warnings are kept in
`runner-pool-state.json` next to `FACTORY_RUNNER_LOG_FILE`, so they survive a broker restart; without that variable
they are lost with it.

### Configuration

| Broker environment             | Meaning                                                        |
| ------------------------------ | -------------------------------------------------------------- |
| `FACTORY_RUNNER_FALLBACK`      | `on` enables switching and hand-out; anything else disables it |
| `FACTORY_RUNNER_SLOTS_DIR`     | local slots only: directory with one subdirectory per slot (unset on production) |
| `FACTORY_RUNNER_ALERT_CHANNEL` | Slack channel for switch notices (needs `SLACK_BOT_TOKEN`)     |
| `FACTORY_RUNNER_REPOSITORIES`  | extra private repositories outside the registry, `id:owner/name` |
| `FACTORY_RUNNER_POOL_TOKEN`    | enables the remote pool routes; the pool's bearer token        |
| `FACTORY_RUNNER_INTERVAL_SECONDS` | check interval of switching only (hand-out to local slots is fixed at 60 s); integer 60–3600, default 180 |
| `FACTORY_RUNNER_LOG_FILE`      | also append every pool log line there as JSON (see "Pool log" below) |

The GitHub App needs, in addition to its usual permissions, **Administration: write** (just-in-time runners) and
**Variables: write** (`SF_RUNNER`). The broker requests these only in a separate token used for these two calls.

### Security

The Docker daemons run privileged and the runners can mount and change packet filter rules: a job can take over the
machine its slot runs on. That machine is therefore not the runtime host: it holds no runtime credentials, has no
inbound ports and no route to private networks, and reaches the broker only through the gateway's three routes: claim
and release with the pool token, the Codex subscription's token route with a job's GitHub OIDC token. The pool only serves the account's own private repositories, never public ones or forks.

## Pool log, wait per job and priority (#755)

- With `FACTORY_RUNNER_LOG_FILE` set (production: `/data/pool-log/pool.log` on the volume `pool-log`, owned by the broker user in the image) every pool log line is also appended there as JSON with a time stamp. The file survives a deploy; lines older than 48 h are dropped. A write that fails is logged once as `runner-log-file-failed`.
- `runner-pass-waiting` (`repositoryId`, `repository`, `jobs`, `runs`) is logged by `RunnerDispenser.pass()` for every pass and every repository with waiting jobs, so a job a pass overlooked is visible in the log (#780).
- `runner-job-served` (job, run, repository, `coding`, `waitMinutes`) is logged by the demand read, so it also works with the remote pool alone (no local slots): when a job that was waiting is no longer queued and has a runner. The wait counts from GitHub's creation time of the job (otherwise from the broker's first sighting). A job that vanished (cancelled, run deleted) gets no line.
- A repository with a waiting coding run (a run on the executor branch `sf-temporal-executor/<id>`, whatever the executor workflow is called) gets the next free slot, local or remote, before repositories with only CI jobs. A runner registers per repository, so within one repository GitHub still decides which queued job it takes.
- Remote pool: every claim reads the demand itself, so after a broker start the first claim already gets a configuration. Local slots: after a broker start the dispenser runs right after the first fallback check (about 5 s) instead of one dispense interval later.
