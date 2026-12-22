# Security boundary

SF credentials are scoped to the target repository: contents-read, issues-write,
PRs-read and Actions-write. They are used only by SF's reviewed bundled code.
The OpenAI key belongs to SF planning; worker mode receives an empty planner key.
The Harness subprocess inherits only OS temporary-directory/SystemRoot variables,
never GitHub/OpenAI credentials, NODE_OPTIONS or arbitrary caller environment.

No target application code is checked out or executed. Worker mode checks out
only the SHA-pinned public Harness, disables credential persistence and installs
locked dependencies with lifecycle scripts disabled. Runtime handlers are trusted
code, not dynamically loaded repository files. Incoming CI has contents-read only.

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
