## Test database for the validation (`services.postgres`)

Tests that need a database can request one in the validation plan (`.github/software-factory.validation.json`, npm profiles only):

```json
{ "version": 1, "services": { "postgres": { "version": 16, "env": "TEST_DATABASE_URL" } } }
```

Without `services` nothing changes. With it, the hosted validation starts an empty `postgres:<version>` container before `install` and `test`, published on `127.0.0.1` only, with a fixed test user and database (`test`, no password, nothing secret), and passes the connection URL to every project command in the variable named by `env`. `env` follows the rules of `environment` (upper case, no reserved keys such as `DATABASE_URL`) and may not repeat an `environment` key. The container and its volumes are removed after the validation (`database-stop` check). Other services than Postgres are not supported.

A database that does not start (or is not ready within a minute) is reported as its own check `database-start`, the report reason is `TEST_INFRASTRUCTURE_FAILED`, and `install`, `test` and `browser` do not run. This is not a failure of the change: no rework starts (`execution.rework` only reacts to `CHECK_FAILED`), and the issue is blocked with a hint to fix the validation plan or the runner.

`TEST_INFRASTRUCTURE_FAILED` is not limited to the database and the browser. It is also set when **every** failed check ended for the environment and none for the change: a check that hit its time limit (exit 124 of `timeout`) with no failed test in its output (`cause: timeout`), or a program it calls was missing (exit 127 with "command not found" / "No such file or directory" in the output, `cause: tool-missing`). Then no rework starts and no attempt is counted; the ops agent decides. Red tests, TypeScript, build and lint errors stay `CHECK_FAILED`, and so does any report in which one failed check has no such cause.

### Summarising generated output in the merge review (`summarize`)

A check-only `generated` entry (without `regenerate`) can set `"summarize": true`: the merge review then shows files under its `paths` as a short summary instead of their full content, like regenerated entries, while CI keeps running the command and fails when the committed files differ. The plan of the base commit decides; a PR cannot mark its own files. Paths naming protected files are refused, as for `regenerate`. Example: a Drizzle migration's snapshot, while the SQL migration stays reviewed in full:

```json
{ "generated": [{ "command": "npx drizzle-kit generate", "paths": ["drizzle/meta"], "summarize": true }] }
```

This repository summarises the committed bundle this way: `{ "command": "npm run check:bundle:validation", "paths": ["bundle"], "summarize": true }`. The command (`scripts/check-bundle-validation.mjs`) applies the rule of `check:bundle` and leaves `bundle/` untouched. It finds its base offline (`SF_BASE_REF`, `origin/$GITHUB_BASE_REF`, `origin/main`, `main`, `origin/HEAD`, at the merge base): an ordinary change must not touch `bundle/`, a release (changed version in `package.json`) must carry a bundle equal to a fresh `npm run bundle`. Without any base (base branch not fetched) only the release rule applies: when the version in `package.json` differs from the one recorded in `temporal-runtime.json` (`factoryVersion`) or in `package.json` at the last commit that touched `bundle/`, the bundle must equal a fresh build; otherwise the command passes.

### Browser tests (`test:e2e`)

When the project has Playwright, the hosted validation installs Chromium (`browser-install`), asks the project's own `playwright` package for its executable path and runs the `browser` check with `CHROMIUM_PATH` set to it, unless the validation plan's `environment` sets `CHROMIUM_PATH` itself. A failed `browser-install` skips `browser`, and a `browser` check whose output shows that the browser could not be launched (`Failed to launch`, `executable doesn't exist`) is not a defect of the change either: both end as `TEST_INFRASTRUCTURE_FAILED` (when no other check failed), start no rework and name the browser setup in the issue status comment. For every failed check the report keeps the last 40 lines of its output (secrets masked); they appear in the status comment and are passed to the next attempt, so the cause is readable without the validation artifacts.
