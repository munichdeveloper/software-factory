# Security boundary

SF credentials are scoped to the target repository and used only by SF's reviewed bundled code.
The broker's GitHub App installation tokens are limited to one repository and request Contents, Issues,
Pull requests and Actions, each with write. A few separate uses request their own tokens with their own
permissions (for example Checks for the merge check run, or Contents and Workflows to push held-back
`.github/` files). The broker pushes those files after a person's approval. Where `merge.risk.objectionCheckFrom`
is set and the objection check applies, it also pushes them without a person's approval, when the review says `merge`
and the check finds no objection
([held-back GitHub folder changes](merging/held-back-github-folder-changes-software-factory32.md), step 3).

In the Actions wrapper (`templates/factory-manager.yml`) the workflow grants nothing by default and each job
names its rights:

| Job | Rights of its `GITHUB_TOKEN` |
|---|---|
| `factory` | contents read; issues, pull-requests and actions write |
| `merge` | contents, pull-requests, issues and actions write; checks and statuses read |
| `merge-notifications` | contents and actions read; pull-requests and issues write |

## Running target code

Coding runs only in the [Temporal runtime](temporal-runtime.md). Its executor
(`.github/workflows/temporal-coding-executor.yml`) **checks out the target repository** at the admitted base
commit, and the coding agent works on that checkout. Target code is therefore treated as untrusted:

- **Separate jobs.** Request validation, coding and [independent validation](temporal-validation.md) run as
  separate jobs. The validation job runs the target's build and tests on a fresh runner with a clean checkout;
  it declares no model secret.
- **No persisted credentials.** Checkouts use `persist-credentials: false`. The coding job's own token has
  contents and packages read (plus `id-token: write` for the ChatGPT subscription).
- **Isolation.** The pinned Harness runs the agent under its own unprivileged account with an empty
  environment, without network access for its commands unless the repository opts in
  (`workers.coding.loopback`, `workers.coding.registries`). Model credentials stay with the Harness's proxy.
  Installation steps that run target content (`npm ci`, the Playwright browser install) run as
  `sf-validator` with an empty environment.
- **Regeneration has network.** Generated files that the validation plan declares with `regenerate: true` are
  rebuilt from a new checkout of the target with the agent's changes applied, with network access, as
  `sf-validator` with an empty environment. Only changes inside the declared paths are adopted
  ([regeneration](temporal-validation.md#regeneration-after-the-run)).

The deterministic Actions path (`mode: worker` of the SF Action) is narrower: it checks out and executes no
target application code. It checks out only the SHA-pinned public Harness, disables credential persistence and
installs locked dependencies with lifecycle scripts disabled. There the OpenAI key belongs to SF planning;
worker mode receives an empty planner key, and the Harness subprocess inherits only OS
temporary-directory/SystemRoot variables, never GitHub/OpenAI credentials, NODE_OPTIONS or arbitrary caller
environment. Runtime handlers are trusted code, not dynamically loaded repository files. Incoming CI has
contents-read only.

Issue/PR text and comments are untrusted data. Applying `harness:managed` (and, under
Temporal, `harness:ready`) approves the title and body as they are at that moment. An issue
author keeps edit rights, also on public repositories, so SF reads the native title changes and
body revisions of every managed issue. A change after the latest approval by an account without
write access withdraws it: the Manager removes `harness:managed` and `harness:ready` and explains
why, the policy denies every action except cancelling a worker, a ready grant is refused with
`READY_CONTENT_CHANGED`, and the merge pass does not merge a Factory PR of such a task. Changes by
people with write access keep the approval. A maintainer re-approves by applying `harness:managed`
again after reading the new text. An unreadable edit history fails the run instead of being
treated as unchanged. The planner has no API tools; plans
are schema validated and independently checked against policy, current facts,
concrete approvals and budgets. Trusted journal authors and native label timeline
events distinguish automatic block provenance from later human blocks.

Advisory, dry run, global disable, retry/action/parallelism limits, protected
branches and explicit denials remain active. Pull requests are merged only by the
optional merge pass (`merge.enabled`), with a commit-bound AI review. A risk gate
applies only where `merge.risk.enabled` is set (default `false`) with `merge.risk.mode:
enforce`; `observe` only classifies and shows (see [merging](merging/README.md)). The
planner action `merge_pr` is always denied by the policy. Standalone scope actions
remain unsupported. Audit logging may be disabled; recovery journals are mandatory.

SF was made public with owner approval for its v0.1.0 release. Public and private
targets can use its SHA-pinned Action, subject to their Actions policies. No
cross-repository PAT is necessary. The bundle is
generated deterministically and checked for drift in CI. Protect changes to SF,
its action, its bundle and its independent Harness pin together through review.

GitHub has no multi-operation transaction across comments, labels and dispatch.
An uncertain intent occupies a worker slot and is quarantined instead of blindly
redispatched. Recheck failures stop the run. This is duplicate prevention with
explicit recovery, not a claim of distributed exactly-once delivery.

## Where credentials live

Credentials and settings sit on two levels. Keep them apart: a value of one level never reaches the other by itself.

**A. What Factory runs need** (planning, coding, review, deployment), all in the target repository on GitHub:

| What | Where | Read by |
|---|---|---|
| Settings | `.github/software-factory.yml` on the default branch ([configuration](configuration/README.md)); changed by pull request, normally from the SF Manager's Config tab | broker, wrappers |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` | repository secrets, passed by the installed `factory-manager.yml` to the pinned executor | only the executor's `validate` step (credit probe) and the coding job's credential proxy; never the validator, the broker or the worker process (it sees a placeholder) |
| `SLACK_BOT_TOKEN` | repository secret (legacy Actions manager) | notifications |
| `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_HOST`, `DEPLOY_USER` (`DEPLOY_PORT` variable) | secrets of the GitHub environment `deploy.environment` (default `production`) | only the deploy job ([deploy](deploy.md#repository-setup)) |
| `SF_RUNNER` | repository variable, optional | the runner choice of every wrapper job ([self-hosted runners](self-hosted-runners.md)) |

The SF Manager's **Credentials** tab derives from the installed configuration and release which of these a repository
needs and whether GitHub lists them; its Vault deploys values into GitHub. GitHub never returns a secret value, so
"present" means the name exists, not that the value works.

**B. What the deployed application needs at runtime:** the host's hand-kept `.env` plus the values of `deploy.secrets`,
which travel from secrets of the deploy environment through the wrapper's `deploy-env` into `.sf-deploy.env`
([how the two combine](deploy.md#host-env-and-sf-deployenv-together)). The coding and validation jobs never receive
these values; tests that need a database get a throwaway one from the validation plan
([`services.postgres`](configuration/test-database-for-the-validation-servicespostgres.md#test-database-for-the-validation-servicespostgres)), never a runtime credential.

The Factory's own runtime (broker, workers, Temporal) follows level B for its host: `broker.env`, `worker.env` and
`runtime-db.env` stay hand-kept in `SFM_CONFIG_DIR` on the host, and the keys the broker needs from GitHub
are secrets of this repository's `production` environment passed through `deploy-env` (full list there)
([the Factory's own runtime](deploy.md#the-factorys-own-runtime)). Changes go through a deployment, never by editing
files on the host.
