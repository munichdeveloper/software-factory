# Deployment after pushes (docker-ssh)

SF v0.5 can deploy the default branch to a Docker host over SSH, for example a
Hostinger VPS with Docker. It is disabled by default and independent of planning,
workers, merging and notifications: none of them changes behaviour.

## Flow

1. A push to the default branch triggers either directly (`trigger: push`) or,
   by default, after the listed CI workflows succeeded (`trigger: checks`).
   With `checks`, the wrapper also starts on the push itself and deploys immediately when the merge commit's tree
   equals the tree of the head of the merged pull request and the latest `pull_request` run of every listed workflow
   on that head succeeded (squash or merge without the base having moved). A moved base, a red, pending or missing
   check, or a direct push never qualifies: the run then ends with `waiting-for-checks` and the deploy follows the
   successful CI of the merge commit as before. The listed workflows must therefore also run on `pull_request`.
   Edge case: a `pull_request` run normally checked the merge of the PR head with the base at check time, and a later
   re-run may have used another base. Equal trees of merge commit and head rule this out for practical purposes, but
   not strictly; the green PR check is the trusted test state. When the deploy shortcut ran, the CI run of the merge
   commit that arrives later skips that commit (`already-deployed`). Only the deployment record the action creates
   itself counts for this (`deploy.githubDeployment: true`, description starting with
   `Software Factory docker-ssh deploy of`, status `success`); the record GitHub creates for the wrapper's
   `environment:` does not, as it exists for runs that deployed nothing too. Without `githubDeployment`, the later CI
   run deploys the same commit once more (harmless, but it costs the deploy time again).
2. SF deploys only the **current head** of the default branch. An older commit is
   skipped (`superseded`) because the newer commit's own run deploys it. With
   `checks`, every listed workflow must have succeeded for exactly that commit.
   Documentation-only changes are not deployed on `push` or `workflow_run`: when everything that changed since the
   last successfully deployed commit lies under the document paths of this repository (`docs.assets[].path`), the run
   ends with `docs-only` and a notice in the job log. A manual `workflow_dispatch` still deploys. The last deployed
   commit is read from the action's own deployment records (`deploy.githubDeployment: true`); without such a record,
   without a `docs` block or without a complete list of changed files nothing is skipped.
3. The wrapper checks out that commit; `git archive` (tracked files only, no
   `.env` or build output) is streamed over SSH to `<path>/releases/<sha>`.
4. On the host: the env file `<path>/.env` is linked into the release, then
   `docker compose --project-name <project> up --detach --build --remove-orphans --wait`
   starts it with `SF_RELEASE_SHA` set to the release commit, so the compose file can pass it on as a
   build argument or image label. Healthchecks defined in the compose file must pass; optionally an
   additional HTTP check (`healthcheck.url`) runs on the host.
5. With `deploy.verify.script` set, that script of the release runs with bash on the host once the release is
   healthy (`SF_RELEASE_SHA`, `SF_DEPLOY_PROJECT`, `SF_DEPLOY_COMPOSE_FILE`, `SF_DEPLOY_RELEASE_DIR`; at most
   `verify.timeoutSeconds`). A failing script fails the deployment: with `verify.rollback: true` the previous release is
   started again (`rolled-back`), otherwise the new release stays active (`verify-failed`). The Factory runtime uses it
   for its end-to-end canary (`operations/temporal-runtime/canary.sh`).
6. Success switches the `<path>/current` link, keeps `keepReleases` releases and
   prunes dangling images of the project. Pruning is best effort: a release the deploy user cannot remove (for
   example files owned by another user) stays in place, is named as a warning in the job log and does not fail the
   deployment. Failure prints recent container logs and,
   with `rollback: true`, starts the previous release again. The job then fails.

Deployments are serialized (wrapper concurrency plus a `flock` on the host). Only runs that can deploy (default branch, successful CI) enter the shared concurrency group; CI of PR branches gets a group of its own, because GitHub keeps one waiting run per group and would otherwise replace a waiting deploy of a merged commit. The
Compose project name stays fixed across releases, so named volumes keep their data.
If the application already runs on the host, set `project` to its existing Compose
project name (by default the directory it was started from), otherwise Docker
creates new, empty volumes.

## Host setup (Hostinger VPS)

```sh
# as root on the VPS (Ubuntu with Docker, e.g. Hostinger's Docker template)
adduser --disabled-password --gecos "" deploy
usermod -aG docker deploy
mkdir -p /opt/backofficer && chown deploy:deploy /opt/backofficer
# copy the application's .env to /opt/backofficer/.env (owner deploy, mode 600)
```

Docker Compose v2.21 or newer is required (`docker compose version`). Membership
in the `docker` group is equivalent to root access on the host: use a dedicated
VPS or user for the application. Allow SSH in the Hostinger firewall; keep
application ports bound to 127.0.0.1 behind a reverse proxy where possible.

Create a dedicated key pair and pin the host key (no trust on first use):

```sh
ssh-keygen -t ed25519 -N "" -C "github-deploy" -f deploy_key
ssh-copy-id -i deploy_key.pub deploy@VPS_HOST
ssh-keyscan -t ed25519 VPS_HOST          # with a custom port: ssh-keyscan -p PORT VPS_HOST
```

Compare the scanned fingerprint with the one shown in the Hostinger panel or on
the VPS console (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`).

## Repository setup

Install the wrapper, e.g. only deployment without the planning manager:

```sh
npx tsx scripts/install.ts --directory TARGET --ref FULL_FACTORY_COMMIT_SHA --no-manager \
  --deploy --deploy-after "Application checks" --deploy-path /opt/backofficer
```

Existing files are preserved; add the `deploy` section from
`templates/software-factory.yml` and `templates/factory-deploy.yml` manually when
upgrading. Then add secrets to the GitHub environment (default `production`) or
the repository:

| Secret / variable | Content |
|---|---|
| `DEPLOY_SSH_KEY` | Private key (`deploy_key`), unencrypted |
| `DEPLOY_KNOWN_HOSTS` | Output of `ssh-keyscan` |
| `DEPLOY_HOST` | VPS host name or IP (secret or variable), unless `deploy.host` is set |
| `DEPLOY_USER` | SSH user (secret or variable), unless `deploy.user` is set |
| `DEPLOY_PORT` | Variable, optional (default 22), unless `deploy.port` is set |

Until key, host key, host and user exist the deployment is skipped with a
warning instead of failing. Environment protection rules (required reviewers,
branch restrictions) apply to every deployment. A manual `workflow_dispatch`
redeploys the current head (still gated by `checks`) or previews with `dry_run`.

## Configuration

```yaml
deploy:
  enabled: true
  provider: docker-ssh
  trigger: checks          # or push
  workflows: ["Application checks"] # names of the CI workflows; must match the wrapper's workflow_run list
  environment: production
  host: null               # null: DEPLOY_HOST
  port: null               # null: DEPLOY_PORT or 22
  user: null               # null: DEPLOY_USER
  path: /opt/backofficer
  composeFile: compose.yaml
  project: backofficer     # Compose project; default: last segment of path
  envFile: .env            # relative to path or absolute; null disables
  healthcheck:
    url: http://127.0.0.1:3000/  # optional, checked on the host (curl or wget)
    timeoutSeconds: 180    # also the docker compose --wait timeout
  rollback: true
  keepReleases: 5
  timeoutMinutes: 30       # total for all phases; the job is killed one minute later, naming the phase it hung in
  githubDeployment: false  # action's own deployment record; also lets the CI run skip a commit the push shortcut already deployed
  secrets:                 # application secrets from GitHub, see "Secrets from GitHub" below
    FACTORY_MONITOR_TOKEN: MONITOR_FACTORY_TOKEN   # variable on the host: GitHub secret name
```

`factory.enabled: false`, `execution.dryRun` and the `advisory` profile stop
deployments like every other mutation.

## Security

- The deploy job only has `contents: read`, `deployments: write`, `actions: read`
  and only receives deployment secrets; the OpenAI and Slack credentials are never
  passed to it. Deployment secrets are exposed only to the deploy steps of the action.
- SSH runs with `StrictHostKeyChecking=yes` against the pinned host key,
  `IdentitiesOnly`, no agent and batch mode. The key lives in a private temporary
  directory (mode 700/600) for the duration of the run.
- Configuration values passed to the host are validated (paths, names, user, host)
  and shell-quoted. Only tracked files of the exact verified commit are uploaded.
- The application's secrets stay on the host in the env file and never pass
  through GitHub, unless the wrapper passes them explicitly with `deploy-env`
  (see below).

## Acceptance secrets (`acceptance-env`)

The acceptance service (`runtime-acceptance`) gets its model credentials (`ANTHROPIC_API_KEY`, then
`CLAUDE_CODE_OAUTH_TOKEN`; taken from the secrets `BROKER_ANTHROPIC_API_KEY` and `BROKER_CLAUDE_CODE_OAUTH_TOKEN`),
the test logins (`SF_ACCEPTANCE_<repository id>_USERNAME` / `_PASSWORD`), the logins of further accounts and instances
(`SF_ACCEPTANCE_<repository id>_ADMIN_USERNAME` / `_PASSWORD`, `_PREMIUM_USERNAME` / `_PASSWORD`), the read-only
test database (`SF_ACCEPTANCE_<repository id>_DATABASE_URL`), the API tokens (`acceptance.api.tokenEnv`:
`SF_ACCEPTANCE_<repository id>_API_TOKEN`, for further instances `SF_ACCEPTANCE_<repository id>_<ID>_API_TOKEN`) and the
test mailbox credentials (`acceptance.mailbox`: `SF_ACCEPTANCE_<repository id>_MAILBOX_AUTH`, value `user:password`; if
missing or unusable, the acceptance run continues without the mail tools and logs `mailbox-skipped`) from the
secrets of the GitHub environment `production` of software-factory. The deploy wrapper passes them in the action's
`acceptance-env` input, same format as `deploy-env`; nothing is maintained on the host. Example with the letterflow
names:

```yaml
      - uses: munichdeveloper/software-factory@FACTORY_COMMIT_SHA
        with:
          mode: deploy
          acceptance-env: |
            ANTHROPIC_API_KEY=${{ secrets.BROKER_ANTHROPIC_API_KEY }}
            CLAUDE_CODE_OAUTH_TOKEN=${{ secrets.BROKER_CLAUDE_CODE_OAUTH_TOKEN }}
            SF_ACCEPTANCE_1465464184_USERNAME=${{ secrets.SF_ACCEPTANCE_1465464184_USERNAME }}
            SF_ACCEPTANCE_1465464184_PASSWORD=${{ secrets.SF_ACCEPTANCE_1465464184_PASSWORD }}
            SF_ACCEPTANCE_1465464184_DATABASE_URL=${{ secrets.SF_ACCEPTANCE_1465464184_DATABASE_URL }}
```

Every deployment writes them to `.sf-acceptance.env` (mode 600, atomically through a tmp file, over stdin, never
logged) in the release directory, always, empty when the input is empty. It is a file of its own: its content never
lands in `.sf-deploy.env` and vice versa, so the broker never sees the test logins and the service never sees the
broker secrets. Only `runtime-acceptance` lists it (`required: false`, so a deploy with an older action version does
not stop the stack).

## Secrets from GitHub (`deploy-env`)

Secrets that should not be maintained by hand on the host can come from GitHub.
The wrapper names them in the action's `deploy-env` input, one `NAME=value` per line:

```yaml
      - uses: munichdeveloper/software-factory@FACTORY_COMMIT_SHA
        with:
          mode: deploy
          deploy-env: |
            OPENAI_API_KEY=${{ secrets.BROKER_OPENAI_API_KEY }}
            ANTHROPIC_API_KEY=${{ secrets.BROKER_ANTHROPIC_API_KEY }}
            CLAUDE_CODE_OAUTH_TOKEN=${{ secrets.BROKER_CLAUDE_CODE_OAUTH_TOKEN }}
            OPENROUTER_API_KEY=${{ secrets.BROKER_OPENROUTER_API_KEY }}
            TYPESAFE_API_KEY=${{ secrets.BROKER_TYPESAFE_API_KEY }}
```

Every deployment writes these values to `.sf-deploy.env` (mode 600) in the release
directory on the host, i.e. the Compose project directory, before it starts the
release. The file is always written, empty when nothing is passed, so a service can
list it unconditionally, e.g. `env_file: [/opt/app/app.env, .sf-deploy.env]`; a later
file wins. The values travel over SSH stdin only, never as arguments, are written
single-quoted (literal, no Compose interpolation; a single quote is rejected) and
never logged; the log names the variables only. A name whose secret is unset arrives
empty, is left out and is reported as a warning. Rotating a secret is a redeploy
(`workflow_dispatch`). A rollback restarts the previous release with the values it was
deployed with. Only the deploy job receives these secrets, and only the services that
list the file see them.

### Declared in the configuration (`deploy.secrets`, 0.12.0)

Instead of editing the wrapper by hand, declare the secrets in `.github/software-factory.yml`:

```yaml
deploy:
  secrets:
    FACTORY_MONITOR_TOKEN: MONITOR_FACTORY_TOKEN   # NAME on the host: GitHub secret
    GITHUB_OAUTH_CLIENT_SECRET: MONITOR_OAUTH_SECRET
```

The SF Manager renders this map into the wrapper's `deploy-env` (`NAME=${{ secrets.SECRET }}`, sorted by name) in
the same pull request as the configuration change, and on every rollout. The map holds only names, never values;
set the secrets in the GitHub environment named by `deploy.environment` (default `production`). Secret names starting
with `GITHUB_` or `DEPLOY_` are refused, so the deployment's SSH credentials can never reach the application. At most
30 entries. A deployment whose wrapper does not pass a declared name warns that the wrapper is out of date.

### Host `.env` and `.sf-deploy.env` together

Two files reach the release directory, and the deployment treats them differently:

| File | Written by | Content |
|---|---|---|
| `.env` | a person, once, on the host (`deploy.envFile`, default `<path>/.env`) | Hand-kept values. The deployment never writes it; it only links it into each release as `<release>/.env` and fails with `env-file-missing` when it is configured but absent. `envFile: null` links nothing |
| `.sf-deploy.env` | every deployment, from the wrapper's `deploy-env` (`deploy.secrets`) | Values from the GitHub environment named by `deploy.environment`, rewritten on each deployment (mode 600), empty when nothing is passed |

Which values a container sees is decided by the application's compose file, not by the Factory:

- `env_file: [.env, .sf-deploy.env]` gives the container both files; for a name in both, the later file wins, so a
  value from GitHub overrides the hand-kept one while every other `.env` value stays in effect. A service that lists
  only `.env` never sees the GitHub values; one that lists only `.sf-deploy.env` (like the SF Monitor with
  `envFile: null`) needs no file on the host.
- Compose interpolation (`${NAME}` inside the compose file) takes the deploy shell's environment (for example
  `SF_RELEASE_SHA`) and then `<release>/.env`, because the release directory is the project directory.
  `.sf-deploy.env` is **not** an interpolation source; reference its values through `env_file` instead.
- A value only one service may see (for example a database URL with DDL rights that only a `migrate` service needs)
  can be withheld from the others by setting it empty in their `environment:` block, which beats `env_file`.

A secret declared in `deploy.secrets` but unset in GitHub arrives empty: the deployment leaves it out of
`.sf-deploy.env` and logs `Deployment environment left out (empty): NAME`. The container then keeps the `.env` value,
or has none. So the order for a new runtime secret is: put the value into the GitHub environment first (through the
SF Manager's Vault, see its user guide), then add the `deploy.secrets` entry, then check the deploy log for the name.
Changing a value needs a new deployment (`workflow_dispatch` of `factory-deploy.yml` or the next merge); a running
container keeps what it was started with.

### Test and production values

Some applications (letterflow) tell test from production by a prefix in the value itself, `test:` or `prod:`. The
Factory passes such values unchanged; it does not read the prefix. The guard sits in the SF Manager's Vault: a `prod:`
value may only go to the GitHub environment `production`, a `test:` value only to another named environment, and a
tagged value never becomes a repository-wide secret, because repository secrets also back the `production`
environment. Keep `deploy.environment` on the environment whose values the host should get.

## Recovery

| Situation | Effect |
|---|---|
| Upload or SSH fails | Job fails; nothing changed on the host |
| Precondition fails (`env-file-missing`, `compose-missing`, …) | Job fails before containers change |
| New release unhealthy | Previous release restarted (`rolled-back`), job fails |
| Rollback also fails | `rollback-failed`; inspect `docker compose ps/logs` on the host |
| Manual rollback | `ln -sfn /opt/app/releases/<sha> /opt/app/current` and run `docker compose --project-name <project> up -d --build` in it, or re-run an older workflow run via dispatch after reverting the commit |

## The Factory's own runtime

This repository deploys its own runtime stack (broker, worker and their database) the same way:
`.github/software-factory.yml` enables `deploy` after the `CI` workflow succeeded on `main`, and
`operations/temporal-runtime/compose.production.yaml` is the compose file of the release.

- The **broker** is built on the host from the deployed release (`SF_RELEASE_SHA`). A merge to `main`
  therefore replaces the broker. Broker and workers share one network namespace (the workers reach the broker on
  loopback), held by the idle container `runtime-net` (software-factory#194): a redeploy, a crash or
  `docker restart sfm-runtime-broker-1` replaces only the broker, and the workers keep their connection to Temporal.
  Before, they joined the broker's own namespace and lost all networking whenever the broker restarted.
  Running Temporal workflows keep their Run-ID across a broker restart.
- The **PINNED worker release** is named in the compose file itself (`x-worker-release`, a published Factory
  commit). Every deployment builds the worker image from that commit, with its package baked in, and the broker
  serves its repositories with exactly that release; the `release` entries of `registry.json` are superseded.
  Rolling out a worker release is therefore a pull request that changes this one commit, not a step on the host.
  A worker release rollout also moves the old commit to `PREVIOUS_WORKER_FACTORY_SHA`. Its worker
  (`runtime-worker-previous`, same deployment and queue) finishes the runs admitted before the rollout, and the
  broker retains that release for them only; every new run starts on the current release. So a rollout never
  waits for open runs and never unbinds a repository. A run of the previous release still open after
  `FACTORY_RETAINED_RUN_HOURS` (broker environment, default 2, `0` keeps it) is terminated with
  `RETAINED_RELEASE_EXPIRED`; the planner retries it on the current release with the original `harness:ready`
  grant (software-factory#102). Only runs of any other, older release still stop the broker from starting.
  Installed repositories additionally need their executor wrapper rolled to the same commit through the SF Manager.
- The **SF Manager** is deployed by its own repository: the Factory installed deploy-only in
  `munichdeveloper/sf-manager` builds and starts its web and job worker and runs its database on the host after
  each merge there (`operations/image/compose.yaml`, data in the volume `sfm_manager-data`). They reach the broker
  (`runtime-broker:8095`) through the internal network `sf-runtime-api`, which this stack creates, and Traefik
  through `sfm_front`. Nothing about the Manager is pinned here.
- Hand-kept credentials (`broker.env`, `worker.env`, `runtime-db.env` in `SFM_CONFIG_DIR`) and `registry.json` stay
  on the host and never pass through GitHub. The keys the broker takes from GitHub are secrets of this repository's
  `production` environment (the deploy job's environment), passed through the wrapper's `deploy-env`:
  `BROKER_OPENAI_API_KEY`, `BROKER_ANTHROPIC_API_KEY`, `BROKER_CLAUDE_CODE_OAUTH_TOKEN`, `BROKER_OPENROUTER_API_KEY`,
  `BROKER_TYPESAFE_API_KEY`, `SLACK_BOT_TOKEN`, `BROKER_WEBHOOK_SECRET`, `BROKER_MONITOR_TOKEN`,
  `BROKER_EVENT_BUS_TOKEN`, `BROKER_CODEX_AUTH_JSON`, `BROKER_CODEX_AUTH_KEY` and `BROKER_RUNNER_POOL_TOKEN` (arriving as
  `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENROUTER_API_KEY`, `TYPESAFE_API_KEY`,
  `SLACK_BOT_TOKEN`, `FACTORY_WEBHOOK_SECRET`, `FACTORY_MONITOR_TOKEN`, `FACTORY_EVENT_BUS_TOKEN`, `CODEX_AUTH_JSON`, `CODEX_AUTH_KEY`,
  `FACTORY_RUNNER_POOL_TOKEN`), plus the variable `FACTORY_SUBSCRIPTION_MAX_RUNS_PER_DAY`. The broker lists
  `.sf-deploy.env` after `broker.env`, so these override the host file. Rotating one is a redeploy
  (`workflow_dispatch` of `factory-deploy.yml`), which recreates every `sfm-*` container (see `docs/temporal-runtime.md`).
- The public host name of the Manager, `SFM_HOST` in the host's `.env`, is read by the Manager's own deployment
  (its `deploy.envFile` links that file).

One-time setup: add `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_HOST` and `DEPLOY_USER` to the
`production` environment of this repository. Until they exist every deployment is skipped with a warning.
The SSH user needs write access to the deploy path and membership in the `docker` group.

The first deployment takes over the already running Compose project `sfm`. It has no previous release to
roll back to: if it fails after containers changed, start the previous stack from the host's original
compose file in the deploy path.
