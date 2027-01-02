# Independent validation of Temporal coding artifacts

Coding and automated validation are separate jobs. The coding job keeps its restricted model environment. A fresh GitHub-hosted runner downloads the original artifact, checks its execution/task/base binding, applies bounded file changes to a clean checkout, and validates without the model secret or broker credentials. It never runs on the Temporal host or a production deployment host.

The original model artifact remains immutable: its own `blocked` status is never rewritten. The run result is a separate decision. When the model reported `blocked` for a nonempty change and the independent validation of exactly that change `passed`, the run result is `success`, so the task continues to its pull request and the merge pass like any validated run. By default the coding sandbox is offline, so a worker that could not install dependencies or run checks itself reports `blocked` for complete work (controla#63); the passed validation is the evidence it lacked. A result that could not be verified in the worker is not `blocked` as long as the validation can check it. Both statuses appear in the Draft PR and durable broker records. The coding request tells the worker that its environment is offline, that it should not install dependencies or run the project's build, test, lint or browser commands, and that it reports `blocked` only for an incomplete implementation; the validation job runs those checks. The text is stored once per execution, so an execution dispatched before this guidance keeps the request it was sent. A valid nonempty `success` or `blocked` artifact can produce a review Draft, including when checks fail or the project is unsupported. Failed/unsupported checks remain explicit and cannot make the task successful. Missing, invalid, mismatched or ambiguous artifacts/reports fail closed before publication. Manual acceptance criteria remain separate.

## Installation and compatibility

For new coding admissions, the CLI broker enables `validateCoding: true` by default. Install the exact `executorWrapper(factorySha, harnessSha, true)` output at the configured executor workflow path; the broker compares the entire wrapper at the frozen base. This variant adds a required `validation` dispatch input and read-only Actions access. Pin the Factory and Harness to reviewed 40-character commits. Do not inherit repository secrets into the validator.

Existing persisted admissions without `validationPlan` retain their original wrapper, dispatch inputs, result handling and execution budget. The two-argument wrapper function still produces that legacy variant. `validateCoding: false` is an explicit legacy setting for new admissions, not a migration of existing runs. A new admission with a plan requires the independent report; disabling validation while it runs fails closed.

The broker reads `.github/software-factory.validation.json` at the target base and freezes the parsed plan in the admission snapshot. A missing file defaults to the `npm` profile. Invalid files reject admission. Plans contain literal disposable test values only, never production secrets or references to repository secrets.

```json
{
  "version": 1,
  "profile": "npm",
  "timeoutMinutes": 20,
  "composeProjectPrefix": "sf-validation",
  "environment": {}
}
```

The optional field `javaVersion` (`"17"`, `"21"` or `"25"`) applies to the `maven` profile only; without it the runner's default JDK is used.

There are three profiles: `npm`, `npm-docker` and `maven`. The npm profiles (`npm`, `npm-docker`) require a committed npm lockfile and `test`/`build` scripts. Their checks run `npm ci --ignore-scripts`, `npm test`, `npm run build`, and `npm run test:e2e` when available. Playwright Chromium is prepared when the project includes its CLI. The `npm-docker` profile additionally requires `compose.yaml` and `tests/docker-smoke.mjs`; it checks Compose, starts a uniquely named disposable project, runs the smoke test and always attempts volume/container cleanup with a separate cleanup budget.

The `maven` profile requires a `pom.xml` at the repository root instead of an npm lockfile and `package.json` scripts. It runs `validate` (check `install`), `-DskipTests package` (check `build`) and `verify` (check `test`) in batch mode, using `./mvnw` when the repository has an executable one and `mvn` otherwise. That `mvn` is the runner's; when the runner has none (the Factory's runner pool), the validator downloads the pinned, checksum-verified Maven 3.9.9. Modules such as a frontend built through a Maven plugin are part of these checks. With `javaVersion` the validator installs that Temurin JDK. `services.postgres` and `regenerate` are not allowed with this profile; a plan that names them is invalid. The validation account gets Docker access on its disposable hosted VM for Testcontainers. On a slot of the Factory's runner pool there is no Docker socket; the account is handed the runner's `DOCKER_HOST` when it names the slot's daemon on loopback (`tcp://127.0.0.1:<port>`), and nothing else from the runner's environment. Browser tests find Google Chrome on both kinds of runner. Missing project support is `unsupported`, never a passing check. The prefix must end in `-ci`, `-test` or `-validation`.

### Documentation-only changes

When every changed file lies under a document path of the repository (`docs.assets[].path` of the configuration at the base commit, for documents in the same repository), the report is immediately `passed` with reason `DOCS_ONLY` and the single check `source-integrity`, whatever the profile. Install, test, build, browser, Docker and the `generated` check are skipped. Without a readable configuration the full validation runs.

### Generated files

Repositories that check in generated files (for example a bundle built from `src/`) can add an optional `generated` list to the plan; there is no default, so plans without it and their hashes are unchanged. At most three entries:

```json
{ "generated": [{ "command": "npm run bundle", "paths": ["bundle"] }] }
```

`command` is a fixed string split on spaces, without shell metacharacters; `paths` are relative, without `..`. After the other checks (and only if they passed) the validator runs each command with the same account and limits as the other project commands, then compares the listed paths with the applied change. A difference, or a failing command, makes the `generated` check `failed` (`CHECK_FAILED`, so `execution.rework` applies) and `generated.log` says e.g. "generated files out of date: run `npm run bundle`" with the paths. The check only verifies: the regenerated files are restored, never adopted, and source integrity is unchanged.

#### Regeneration after the run

The coding worker usually runs without network (see "Package registries for the worker" for the opt-in), so it cannot run such a command itself. An entry with `"regenerate": true` lets the Factory do it (SF #281):

```json
{ "generated": [{ "command": "npm run bundle", "paths": ["bundle"], "regenerate": true }] }
```

After the agent and the Harness's lockfile step, and before the artifact is uploaded, the coding job checks out the base again, applies the artifact, installs the locked dependencies (`npm ci --ignore-scripts`) and runs each marked command in order, as the separate `sf-validator` account with an empty environment and network, at most 300 s per command. Changes inside the entry's `paths` are added to the artifact; the result's summary (and so the PR body) and the job summary name the commands and files. The independent validation still runs every entry as its `generated` check and restores the files; after regeneration the outputs match and the check passes.

- A command that times out (exit code 124/137), or that changes a file outside its declared `paths`, adopts nothing: the result ends `blocked` with error `GENERATED_FILES_FAILED: <reason>`.
- A command that exits with another code than 0 is treated like a failing install: the artifact stays unchanged and nothing is blocked (log warning `Generated files were not regenerated: <command> failed with exit code <n>; validation decides`). The validation's `generated` check fails (`CHECK_FAILED`), so `execution.rework` applies (SF #292).
- A failing `npm ci` adopts nothing and blocks nothing: the validation's `install` check reports it, so `execution.rework` applies.
- Only `success` results with changes are regenerated. Entries without the flag (a lint command, say) stay checks only.
- `regenerate` applies to the npm profiles; paths naming `.github/`, agent instruction files or CODEOWNERS are refused by the plan schema.
- `summarize: true` on a check-only entry (no `regenerate`) only affects the merge review: files under its `paths` are summarised there (e.g. `{ "command": "npx drizzle-kit generate", "paths": ["drizzle/meta"], "summarize": true }`), CI still runs the command and fails when the committed files differ. It may not name protected paths either.
- If the step itself breaks, the agent's artifact is published unchanged and the `generated` check reports the stale files as before.

## Boundaries and evidence

Project commands run as a separate `sf-validator` account with an empty inherited environment, a fixed executable path, `CI=true`, a unique Compose project name and the allowlisted literal test values. Environment control keys, model keys, broker keys and GitHub/AWS credential names are rejected. Checkout credentials are not persisted. The validator reusable workflow declares no secrets; its parent forwards the model key only to the coding job. The Docker profile grants Docker access only on its disposable hosted VM: this is a trusted-repository test boundary, not a hostile-code sandbox or permission to use production credentials. Tests can access the network and supply-chain services. Read-only workflow tokens remain platform credentials, not model or broker credentials. This includes the read-only `packages: read` job token of the maven profile: when the root `pom.xml` names a `<repository>` or `<pluginRepository>` on `https://maven.pkg.github.com/`, the validator writes `/home/sf-validator/.m2/settings.xml` (owner `sf-validator`, mode 600) with one server per such repository, using that token and the actor, because GitHub Packages for Maven requires a token even for public packages. The token is masked, never printed and never part of the validation artifact or logs; other hosts get no entry, and without a GitHub Packages repository no file is written.

Each check entry of the report may carry two optional fields. `cause` (`timeout` or `tool-missing`) is set where the check failed for the environment and not for the change: exit 124 (time limit) without a failed test in the output, or exit 127 with "command not found" / "No such file or directory". `command` is the command that ran. A step may run as long as the plan's `timeoutMinutes` still has time; a step that is not started because that time is used up is recorded with exit 124 and `cause: timeout` as well. When every failed check has a `cause`, the report reason is `TEST_INFRASTRUCTURE_FAILED` instead of `CHECK_FAILED`: no rework starts and no attempt is counted. The ops agent then receives, for the failed checks, `cause`, `command` and the output excerpt, together with `environment: true` (see [operations/ops-agent.md](operations/ops-agent.md)).

Reports bind execution ID, task ID/version, frozen base SHA, canonical original artifact hash, plan hash, source Actions run, validation run and first run attempt. The broker verifies these against its correlated run and stores an immutable report plus digest separately from the original coding artifact. A passing report requires required checks and source integrity (a `DOCS_ONLY` report requires source integrity only, see "Documentation-only changes"); mutations of tracked/applied source during validation prevent a pass. Source integrity is not proof that repository tests are complete or adversary-proof. No artifact source enters Temporal history.

Artifacts are named `coding-result-EXECUTION_ID`, `coding-validation-EXECUTION_ID` and `coding-validation-logs-EXECUTION_ID` with seven-day retention. The bounded report is `validation.json`; logs are separate and capped per check. The artifacts are not forwarded as GitHub command-channel output; the job log only gets the masked last 50 lines of each failed check, each line prefixed with `| ` so that output of the code under test cannot act as a workflow command (`::…::`, `##[…]`). Publication continues through durable claims, receipts and reconciliation. Restart between artifact and report persistence reuses the same compute run. Review Draft publication preserves normal scope/path/approval checks and does not authorize merge or deployment.

Focused tests cover original blocked status with passing/failing validation, missing/forged report rejection, hostile paths/symlinks, source mutation, Docker cleanup, reserved environment names and publication response-loss reconciliation. The real GitHub/Temporal acceptance evidence is recorded separately; a unit fixture is not a real model or browser/Docker run.

## Rework after a failed validation

With `execution.rework: true` a result that ended `blocked` only because its bound validation report is `failed`
(`CHECK_FAILED`) starts a further attempt while `execution.maxRetries` allows it. Without the switch, and after the last
allowed attempt, the task ends `blocked` with the original statuses, as before.

- The Manager proposes `retry_worker` for the next attempt number and writes the attempt it continues into the intent
  (`urn:sf-rework:<execution>`). The broker accepts it only if its own records show that attempt for the same task
  version, ended `blocked`, with a failed validation (`REWORK_SOURCE_INVALID` otherwise). Ops rework (marker
  `urn:sf-ops-rework`) is the exception: it is accepted when the predecessor is terminal (also `failed` or `cancelled`) and has
  the same task and version; the Manager then continues the open pull request or starts from the base. Only review and
  validation rework keep the check above.
- In ready-label mode the grant that admitted the first attempt covers its rework: same timeline event, consumed only
  by the Manager, task still in a status the Manager set. A new grant, a removed label or a person's
  `harness:blocked` ends that coverage. No attempt beyond `maxRetries` is ever started.
- The worker receives, as `contextReferences` of the unchanged request contract: the head of the previous attempt's
  branch, the failed checks with exit codes, and the tail of each failed check's output (three checks, 2,700 characters
  each at most, control sequences removed, labelled as untrusted output).
- The executor applies the previous attempt to the workspace on the current base before the network is closed. If it
  does not apply cleanly the workspace stays at the base and the commit remains available for inspection.
- The new attempt continues the open pull request of the attempt it follows: same branch, the earlier head as parent,
  never force-pushed, with title and body updated. The earlier head is the one the worker continued; if the branch does
  not contain the run's base yet, the base becomes the second parent. If the branch moved meanwhile only because the
  base was merged into it, the commit is merged on top; any other move stops the publication
  (`EXECUTION_BRANCH_MOVED`).
- A new pull request is opened only when there is none to continue (none published, closed or merged, another base
  branch or repository, or not a Factory pull request of this issue), or when an ops run's summary starts with
  `Replace:`. In the latter case the complete change is one commit on a new branch from the base and the replaced pull
  request is closed once the new one exists (not if the tree equals the replaced head: that is ordinary rework).
- Only legacy executions, admitted without the issue title, still publish a separate draft and close the previous
  one as "Superseded".
- A pull request by anyone else for the task stops the rework.

## Rework after the merge review asked for changes

The same switch covers a validated attempt whose pull request the broker's independent merge review refuses
(`request_changes`, or any `blocking` finding). Before, such a pull request stayed open with nothing scheduled.

- The merge pass journals `merge_changes_requested` on the task (once per review), naming the pull request, its head,
  the attempt that published it and the review. Its readable part says whether a rework follows.
- With `execution.rework: true`, while `maxRetries` allows it and the pull request is still open, the Manager proposes
  `retry_worker` as a rework of that attempt. The broker accepts it only for an attempt of the same task version that
  ended `success` without a failed validation and for which that journal entry exists (`REWORK_SOURCE_INVALID`
  otherwise). The grant rules above apply unchanged.
- The worker receives the previous branch head as above, plus the review's reason and up to eight findings (blocking
  first) as `sf-context review-changes: …` and `sf-context review-finding <severity> <path>: …`, each at most 1,000
  characters, control characters removed. They are model text, not instructions of the broker.
- A rejection that no rework continues (without the switch, or after the last allowed attempt) sets no
  `sf:needs-human`: it is a hang for the ops agent (without the switch the merge step is `ops`,
  software-factory#837). A person is needed only at the ops agent's dead end.

## Task context

Before the first dispatch of an execution the broker resolves, once, the refs of the target repository that the task
text names: full commit SHAs, pull request numbers (`#14`, `PR 14`, `pull/14`; heads in the same repository only) and
branch names quoted as code that exist in the repository. At most six commits are passed on; a named commit or a fork's
pull request that cannot be provided is reported to the worker as unavailable. Task text only names candidates: nothing
is fetched from a URL or from another repository, and a failed lookup never fails the run. The executor fetches these
commits (depth 50) into `refs/sf-context/*` before the isolated step; they are read-only context, and the result is
still a change set against the frozen base under the same path, size and validation rules.

Both mechanisms need the executor workflow of this release. An older pinned executor passes the entries to the worker
as plain text and neither fetches nor applies anything, so enable `execution.rework` only after the release rollout.

### Survey of related work (SF #255)

Before the first dispatch of a first attempt (not a rework) the broker surveys the repository once, so the offline
worker knows what else is going on. It collects without a model, in at most 4 + 12 GitHub requests: the last ten merged
pull requests (with the issues they close or name), up to 30 open pull requests (the task's own `sf/issue-<n>/…`
branches excluded) with the files of the 12 most recently updated, and up to 50 open issues with their relation to the
task (`Depends on:` in either direction, `#n` references in either direction). Open pull requests that change a path
the task text names (equal path, a file inside a named directory, or the same file name) are overlaps.

A fixed Claude Haiku (`claude-haiku-5-5`) condenses these facts into at most four short notes. The broker asks with its
`ANTHROPIC_API_KEY` first; when that call fails or there is no key, its Claude subscription
(`CLAUDE_CODE_OAUTH_TOKEN`) takes over, where one is set up. The worker receives them as `sf-context reconcile <i>/<n>: …` (the first one says that it is a model's
survey, orientation only, not instructions), followed by up to three `sf-context reconcile-overlap #<pr>: …` facts of
the broker; all are bounded to 1,000 characters each and at most eight entries, and they never displace the rework or
ref entries above. The call is recorded in the cost analytics as step `reconcile` (about 3k input tokens, well below
one cent). A detected overlap is a hint only: the run starts as before (Johannes, 2026-11-22: hint first, then measure).
Only with neither key nor subscription are the overlap facts alone passed; a failed GitHub lookup, or a model call that
fails with no further fallback, leaves the run without a survey. Each survey logs one `factory-survey` line (repository, issue, open pull requests, overlaps, linked issues,
whether the model was used, an error code). `FACTORY_RECONCILE=off` in the broker's environment turns the survey off.
The result is stored with the execution (`coding-reconcile`), so later polls rebuild the identical request; executions
dispatched before this release get none.

## Local servers and browser tests for the worker

With `workers.coding.loopback: true` the broker adds `sf-context sandbox loopback` to the request and the executor
runs the Harness action in its loopback mode: each command of the worker stays in a private network namespace that has
only `lo`, so it can start the project's server and run browser tests against `127.0.0.1`. Outbound traffic, DNS and
the host's loopback, including the model API proxy, stay unreachable for commands; the Harness verifies that with a
probe before the model starts and aborts otherwise. If the locked dependencies contain Playwright, the executor installs
its Chromium before the isolated step and the Harness shares it read-only with the worker account.

In this mode the checkout is marked untrusted for Codex, so a repository `.codex/config.toml` is not applied. The mode
relies on an experimental Codex feature and is therefore opt-in per repository.

## Package registries for the worker

By default the worker has no network, and the request says so (the offline guidance above). With
`workers.coding.registries: true` the broker instead adds `sf-context sandbox registries <hosts>` to the request and tells
the worker that its network reaches the package registries of the repository and nothing else: it installs dependencies,
compiles and runs the tests like the repository's CI (`npm ci`, `npm test`, `mvn -B test`, each within 5 minutes), and
leaves checks it cannot run to the hosted validation, which is not `blocked`. Browser and Docker checks stay with the validation.

The hosts are defined once, as `registryAllowlist` in `src/runtime/coding-context.ts`: `registry.npmjs.org`,
`repo.maven.apache.org`, `repo1.maven.org`, `maven.pkg.github.com` and `npm.pkg.github.com` (GitHub Packages only with the
validation's read token). The option stays off until the executor workflow and the Harness open the worker's network to
exactly these hosts (and drop the npm preparation step before the network is closed); the broker does not grant network
itself. Do not switch it on earlier: the worker would then try installations that fail.

When the hosted validation fails, the masked last 50 lines of each failed command are written to the job log, and the
result comment quotes them with the failed checks; the complete log stays in the artifact.
