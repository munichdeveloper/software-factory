## Documentation check (`docs`)

Optional section, **without a default**: a repository without `docs` gets no documentation check (software-factory#804, concept #801). The role `doc-check` of the [acceptance service](../operations/acceptance-run-abnahmelauf.md#acceptance-run-abnahmelauf) compares each document with the code; the broker creates the issues. Unknown fields are rejected.

Example: code repository `munichdeveloper/controla`, documentation in the private repository `munichdeveloper/n8n-instance-manager-doc` (Docusaurus, `docs/**`):

```yaml
docs:
  onMerge: true               # also check after merges on the default branch, see "Event mode"
  nightly: true               # check once per night, see FACTORY_DOCS_AT
  maxCostUsd: 3               # most one run may cost, at most 5
  assets:
    - id: handbuch                              # unique, 1 to 100 characters
      kind: manual                              # manual | spec | reference | readme
      path: docs                                # file or directory in the documentation repository; may be missing
      repository: munichdeveloper/n8n-instance-manager-doc   # owner/name; missing = this repository
      audience: Betreiber einer n8n-Instanz, die Controla einrichten   # free text, shortened to 500 characters
      covers: ["src/**", "prisma/schema.prisma"]            # optional list of globs of the code the document covers
```

- `onMerge`, `nightly`, `maxCostUsd`, `assets` are required inside the block; there are no default values. `assets` has 1 to 10 entries.
- `path` missing: the whole repository is meant (the agent gets `.`); for a `missing` result the issue asks for the document in the documentation repository.
- `repository` missing: the document lives in the repository of the configuration. Issues are created in the repository of the document. The GitHub App must be installed on it.
- **Registration of the documentation repository:** a `repository` that differs from the code repository is looked up at run time in the registry of the Factory (`findDocInstallation`), so a later registration counts. The names are compared without regard to upper and lower case. Only an entry with its own `githubInstallationId` counts. Without such an entry the broker falls back to the client of the code repository (`client: fallback`), and access to the documentation repository usually fails (see "Diagnosis in the broker log").

### Nightly run

The broker starts the check from the time in the broker variable `FACTORY_DOCS_AT` (`HH:MM`, Europe/Berlin; production: `02:30` in `operations/temporal-runtime/compose.production.yaml`; without a value nothing runs; the service address `FACTORY_ACCEPTANCE_SERVICE_URL` is needed as for the acceptance). For each repository with `docs.nightly` and each document at most one attempt per Berlin day, and only if the default branch of the code repository or of the documentation repository changed since the last valid check of that document (the checked commits stand in the `run.json` on the volume). The attempt is written to the volume before the service is called, so a restart starts no second run.

The broker loads the archive of the code commit and of the documentation commit with the token of the GitHub App (`GET /repos/{owner}/{repo}/tarball/{ref}`, also for private repositories) onto the shared volume, unpacks them read-only (same limits for archive and file size as the source text of the bug hunt) and hands the directories to the service. The service gets no token. The request also names the open `sf:doku` issues that the Factory App created for this document (title `Doku-Abgleich: <id>: …`) and the open `sf:doku` pull requests that concern it (title, shortened diff).

**Event mode (`docs.onMerge`)**

With `docs.onMerge: true` the broker also checks after merges on the default branch of the code repository (it polls every five minutes; no extra variable, but the service address `FACTORY_ACCEPTANCE_SERVICE_URL` is needed). `nightly` and `onMerge` are independent.

- **Pre-filter (deterministic, per document):** the files of the merged pull requests are matched against `covers`. Without `covers`, every change outside the document's own `path` counts (for a document in another repository: every change).
- **Loop protection:** a pull request with the label `sf:doku`, and a pull request that only changes files under document paths (`path` of the documents in this repository), trigger nothing and are not passed on.
- **Bundling:** at most one check per document and hour (whatever became of the previous attempt). Merges in the meantime are not lost: the next run gets all merged pull requests since the last valid check (at most 7 days, 50 pull requests) as `recentChanges` (number, title, shortened body, files). Open `sf:doku` issues or pull requests never block a check; they go into the request as `inProgress` ("already in work").
- **Shared with the nightly run:** same evaluation, same duplicate detection, same issues and the same daily cap (see Cost). An event run that stopped at a limit is not made up; the nightly run covers it. Event runs do not count as the nightly attempt of the day. Runs are marked `trigger: merge` in the record.

### Result

- `drift` or `missing`: an issue in the repository of the document, titled `Doku-Abgleich: <id>: <summary>`, labels `sf:doku` and `harness:managed`, with the deviations (places, observed, expected) or the outline for a new document, `## Acceptance criteria` (one per deviation; for `missing`: create the document under `path` and fill it by the outline) and the lines `Doku-Prüfung: <run id>` and `Code-Stand: <owner/repo>@<sha>`. A deviation with the same title as one in an open `sf:doku` issue is dropped (`duplicate`); without a new deviation no issue is created.
- `up-to-date`: nothing is created.
- Invalid answer: no issue, the next night checks again; after 3 days without a valid answer an `sf:ops` issue is opened in the code repository.
- A limit (cost, timeout, usage) is no result; the next night checks again.

### Diagnosis in the broker log

If a document is never checked, the broker log (JSON lines `event: factory-acceptance`, `role: doc-check`) tells why:

- `head-unavailable`: the head commit of the documentation repository could not be read. Written in the nightly run and in the merge run (`trigger: merge`); the document is skipped.
- `archive-failed`: the archive of the code or documentation commit could not be loaded or unpacked; the run is deferred (`reason: archive-failed`) and the next night tries again. The event also has `reason`.
- Both events carry `docRepository`, `httpStatus` (if known), `error` (the message, at most 200 characters) and `client` (`doc-installation` if the documentation repository is registered with its own installation, otherwise `fallback`).
- `doc-repository-not-registered`: the documentation repository differs from the code repository and the client is a fallback. Logged once per run and documentation repository, with `docRepository` and `client: fallback`. Register the repository with its own installation of the GitHub App.

### Cost

All `doc-check` runs together cost at most 5 USD per Berlin day, separate from the daily cap of the acceptance. The broker cuts the budget of a run (`docs.maxCostUsd`) to what is left of that cap; when nothing is left, no further run starts that day.

The runs appear in `GET /v1/acceptance` with `role: doc-check`, the document, `docStatus`, the deviations, the cost and the created issue (`followUpIssue`; `issue.number` and `pullRequest` are `0` as for the bug hunt).
