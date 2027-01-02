## Acceptance run (`acceptance`)

Optional section, **without a default**: a repository without `acceptance` gets no acceptance run (software-factory#602, [operations](../operations/acceptance-run-abnahmelauf.md#acceptance-run-abnahmelauf)). Unknown fields are rejected.

```yaml
acceptance:
  url: https://letterflow.example.com        # base URL of the deployed app (production or a test environment)
  login:
    usernameEnv: SF_ACCEPTANCE_1465464184_USERNAME      # names of environment variables of the acceptance service, never the values
    passwordEnv: SF_ACCEPTANCE_1465464184_PASSWORD   # 1465464184 = GitHub id of the repository
  maxTasksPerDay: 5                          # required, 1 to 50
  notes: "Test environment, invented data. Never click approval buttons."   # optional hints for the agent
```

- `url`: the browser may reach only this origin; all others are blocked.
- `login.usernameEnv`, `login.passwordEnv`: the test login. Only names with the prefix `SF_ACCEPTANCE_` are accepted (configuration check and service), so a repository can never point the login at a model credential or another secret of the stack. In addition the names must be exactly the repository's own: `SF_ACCEPTANCE_<repository id>_USERNAME` and `SF_ACCEPTANCE_<repository id>_PASSWORD`, with the numeric GitHub id of the repository (`gh api repos/<owner>/<name> --jq .id`). All logins share one `.sf-acceptance.env`, so without this binding one repository's configuration could name another repository's login and send it to a URL it controls; the id cannot collide the way encoded names do. Broker and service both check it; with other names no run starts (`factory-acceptance` log `login-not-bound` with the expected names). The values are secrets of the GitHub environment `production` of software-factory; the deploy wrapper passes them through the action's `acceptance-env` input (e.g. `SF_ACCEPTANCE_1465464184_USERNAME` / `_PASSWORD` for letterflow) and the deployment writes them to the release's `.sf-acceptance.env`. Nothing is kept on the host and nothing stands in the repository.
- `maxTasksPerDay`: the most tasks one daily run checks in this repository (required).
- `notes`: hints for the agent (at most 2000 characters), handed over as untrusted data.
- `testData` (optional, no default): `read-only` (behavior as before) or `may-change`; other values are rejected. With `may-change` the system prompt of the acceptance run (role `acceptance` only) is extended by rules of the Factory, not by untrusted data: the agent may create, change and reset its own, clearly named test data and settings in the test instance to establish the state a criterion needs, and approvals inside the test instance are allowed. Still forbidden: payments, mails to foreign addresses, changing password, e-mail address or 2FA of the login, "sign out all sessions", deleting the login. The agent names in its comment which test data it created or changed and whether it reset it. The trust comes from this configuration; `notes` stay untrusted data. Set it only for a real test instance. Without it prompt and behavior do not change.
- `deploymentEnvironment` (optional, 1 to 200 characters, no default): the GitHub deployment environment whose deployments the acceptance run and the bug hunt read (`deployed` and the deployed commit). Without it `production`. For a repository deployed through e.g. Coolify, set the environment name its deployments carry. Still only status `success`, only commits on the default branch, at most 10 deployments checked.
- `versionUrl` (optional, no default): a path on the app's origin that shows the running version, e.g. `/health` or `/version` (must start with `/`, no spaces, at most 300 characters; no full URL). If set, the agent of every role opens it in the browser at the start of the run and reads the running commit or version; the broker passes the path to the service. Without it the agent looks for a visible version (footer, meta tag, health response) with its tools and notes in `deployedState.app` that it found none (`nicht ermittelbar`). The target apps need no version endpoint for this.
- `privateRepository` (optional, `owner/name`, no default): a private companion repository (software-factory#796). When set, the bug hunt creates every security finding as an issue there (label `sf:fehlersuche`, same text as a public finding, with the link to the monitor run); the pentest does the same for every one of its findings (label `sf:pentest`, title `Pentest: …`, with CWE and CVSS) instead of a security advisory; `published` becomes `private-issue`, `reference` is `<owner>/<name>#<number>`; nothing is written to the public repository. Before reading or writing anything the Factory checks that the repository really is private; if it is public or cannot be reached, the earlier behavior applies (draft advisory, otherwise monitor only) and the `factory-acceptance` log names the reason (`private-repository-unavailable`: `not-private`, `unreachable`, `not-supported`). The next bug hunt gets the finding issues closed in the private repository since the last run and checks them again: the result is a comment at the issue (fixed, or still present); a finding that is still present reopens the issue. A person creates the repository and installs the GitHub App on it. Without the key nothing changes.
  - **Access (software-factory#995).** All access to the companion repository uses an own client: the broker looks up the App's installation on that repository at run time (no registration in the SF Manager), the installation id must be in `GITHUB_ALLOWED_INSTALLATION_IDS`, and the token is limited to the repository's numeric id with `issues: write` only (reading metadata is included). The tokens of other repositories are unchanged. Nothing is remembered after a failure: an approval granted later works without a restart.
  - **Catch-up.** Findings of completed `bug-hunt` (security findings only) and `pentest` runs with `published: monitor` become issues in the companion repository at the next regular pass, also when no role is due that day; they then show `private-issue` with `reference`. An open issue with the same title and label is never duplicated. While the repository stays unreachable the findings stay on `monitor` and the catch-up sends no Slack message.
  - **Reasons in the log** (`private-repository-unavailable`): `app-not-installed`, `installation-not-allowed`, `not-private`, `issue-not-permitted`, `unreachable` (any other error), `not-supported`. With `privateRepository` set, the neutral Slack notice names the reason in plain words, never details of a finding.
- `followUpRepository` (optional, `owner/name`, no default): a private repository for the follow-up issues a person has to work on (software-factory#1088). It is independent of `privateRepository` (security findings) and can be set together with it. Without the key nothing changes, the configuration hash included.
  - **Created there**, with the same titles and labels as without the key: follow-ups of `followUp.kind: precondition` („Abnahme nicht möglich: …“, „Abnahme fehlgeschlagen: …“), „Kette erreicht Höchstlänge“, „Abnahme nicht auswertbar“ and „Deploy-Stand passt nicht“. References to the checked issue, the pull request, `Abnahme-Ursprung` and `Abnahme-Vorgänger` are written as `owner/name#number`.
  - **Stays in the checked repository:** follow-ups of `followUp.kind: fix` (`harness:managed`, the Factory implements them there) unless the chain has reached its maximum length, and everything of the UI review, the bug hunt and the documentation check.
  - **Access:** the same own client as for `privateRepository` (installation looked up at run time and listed in `GITHUB_ALLOWED_INSTALLATION_IDS`, token for this repository only with `issues: write`). A person creates the repository and installs the GitHub App on it. Before every write the Factory checks that the repository is private.
  - **Result comment:** in the checked repository it only says that the follow-up issue is in the private repository, without name, number or link.
  - **Unusable repository:** no issue is created in the checked repository. Result comment and label are set, the run keeps the issue's draft (`pendingIssue`), and a later regular pass creates it, at most once. The log names the reason (`private-repository-unavailable`, same reasons as above). Drafts are lost when the run is removed after the retention of 30 days.
  - **Acceptance after closing (software-factory#1089):** a closed issue labelled `sf:abnahme` in that repository, created by the Factory's GitHub App, is a candidate for a new acceptance; issues of other authors are ignored. This requires the repository to be usable and private. Otherwise the acceptances of the checked repository run as usual and the log names the reason (`private-repository-unavailable`). Details: „Abnahme nach dem Schließen im privaten Repo“ in [operations](../operations/acceptance-run-abnahmelauf.md#acceptance-run-abnahmelauf).

**`acceptance.api` (optional): API-Aufrufe für Backend-Tickets**

Ohne diesen Unterabschnitt ändert sich nichts. Mit ihm bekommt der Abnahme-Agent das lesende Werkzeug `http_get` gegen die Test-API.

```yaml
acceptance:
  api:
    baseUrl: https://api.test.example.com   # Origin der Test-API
    tokenEnv: SF_ACCEPTANCE_<repository id>_API_TOKEN   # optional
```

- `baseUrl`: nur Aufrufe auf diesen Origin sind erlaubt.
- `tokenEnv`: muss exakt `SF_ACCEPTANCE_<GitHub-Repository-ID>_API_TOKEN` heißen (gleiche Bindung ans Repo wie beim Login); sonst startet kein Lauf. Der Wert steht nur in der Umgebung des Abnahmedienstes.
- `login` (optional, kein Default): Der API-Dienst meldet sich mit dem Test-Login des Repositorys (`acceptance.login`) selbst an. Für Apps ohne dauerhaften API-Schlüssel, deren Login ein kurzlebiges Token liefert. `login` schließt `tokenEnv` aus; beides zusammen lehnt die Konfigurationsprüfung ab.
  - `path`: Login-Pfad auf dem Origin von `baseUrl`, z. B. `/api/auth/login` (beginnt mit `/`, nicht mit `//`).
  - `tokenField`: Feld der JSON-Antwort, das das Token enthält, z. B. `token`.
  - `usernameField` (optional, kein Default): Name des JSON-Felds für den Benutzernamen, z. B. `email` für Apps, die `{ email, password }` erwarten. Nur Buchstaben, Ziffern, `_` und `-` (1 bis 100 Zeichen). Ohne den Schlüssel heißt das Feld `username` (auch der Hash der Konfiguration bleibt gleich). Das Passwortfeld heißt immer `password`. Gilt auch für `acceptance.instances[].api.login`.
  - Vor dem ersten Aufruf schickt der Dienst genau einmal einen POST mit JSON (`username` bzw. `usernameField`, `password`) an `path`; danach sendet er das Token als `Authorization: Bearer`. Antwortet die API mit 401, meldet er sich für diesen Aufruf höchstens einmal neu an und wiederholt ihn. Der Login-POST ist der einzige Nicht-GET-Aufruf; der Agent selbst darf weiterhin nur GET und HEAD. Benutzername, Passwort und Token erscheinen nie in Antworten an den Agenten, in `api-<n>.json` oder im Log.
  - Scheitert der Login, bekommt der Agent die Meldung „API-Login fehlgeschlagen, Status N“ (Status 0: keine Antwort) und wiederholt ihn nicht; der Lauf endet deshalb nicht mit einem Fehler, die Backend-Kriterien sind dann nicht prüfbar.
- Unbekannte Felder werden abgelehnt.

Beispiel für eine App mit Login-Token (`POST /api/auth/login` mit `username` und `password` liefert `{ "token": "…" }`):

```yaml
acceptance:
  api:
    baseUrl: https://api.test.example.com
    login:
      path: /api/auth/login
      tokenField: token
      # usernameField: email   # optional; ohne den Schlüssel: username
```

**`acceptance.database` (optional): lesende Datenbankabfragen für Backend-Tickets**

Ohne diesen Unterabschnitt ändert sich nichts. Mit ihm bekommt der Abnahme-Agent die lesenden Werkzeuge `sql_query` und `list_tables` gegen die Test-Datenbank.

```yaml
acceptance:
  database:
    urlEnv: SF_ACCEPTANCE_<repository id>_DATABASE_URL
    schemas: [public]   # erlaubte Schemas, mindestens eines
```

- `urlEnv`: muss exakt `SF_ACCEPTANCE_<GitHub-Repository-ID>_DATABASE_URL` heißen (gleiche Bindung ans Repo wie beim Login); sonst startet kein Lauf. Die URL steht nur in der Umgebung des Abnahmedienstes, der Agent sieht sie nie.
- `schemas`: erlaubte Schemas; sie bilden den `search_path`, Verweise auf andere Schemas werden abgelehnt.
- Unbekannte Felder werden abgelehnt.
- Die DB-Rolle muss eine eigene Rolle nur mit SELECT auf die erlaubten Schemas sein (kein Zugriff auf andere Schemas, `pg_catalog`-Funktionen mit Schreibwirkung usw.). Die Prüfungen des Werkzeugs (Textprüfung, `BEGIN READ ONLY`, ein Statement pro Aufruf im Extended-Query-Protokoll) sind nur eine zusätzliche Absicherung, keine alleinige: Die Schemaprüfung ist eine Textprüfung und erkennt z. B. Funktionen nicht, die SQL aus einem String-Literal ausführen.

**`acceptance.mailbox` (optional): Testpostfach für Bestätigungs-, Reset- und Hinweismails** `mailbox: { kind: mailpit, baseUrl: https://mail.test.example.com, authEnv: SF_ACCEPTANCE_<repository id>_MAILBOX_AUTH }` unter `acceptance`. Ohne den Schlüssel ändert sich nichts (auch der Hash der Konfiguration nicht). Mit ihm bekommt der Abnahme-Agent die lesenden Werkzeuge `mail_search` und `mail_read` gegen ein Testpostfach, in das die Testinstanzen ihre Mails zustellen. `kind`: nur `mailpit` (fängt Mails ab, versendet nichts). `baseUrl`: Origin des Postfachs, nur `https`; nur Aufrufe auf diesen Origin sind erlaubt. `authEnv`: muss exakt `SF_ACCEPTANCE_<GitHub-Repository-ID>_MAILBOX_AUTH` heißen (gleiche Bindung ans Repo wie beim Login). Die Konfigurationsprüfung prüft die Form des Namens, Broker und Dienst die Repository-ID; bei Abweichung startet kein Lauf (Log `mailbox-auth-not-bound`). Der Wert ist `user:password` (HTTP Basic auth) und steht nur in der Umgebung des Abnahmedienstes; der Agent sieht ihn nie. Fehlt er oder hat er nicht diese Form, läuft die Abnahme ohne das Werkzeug weiter (sie wird nicht ungültig); der Dienst loggt `mailbox-skipped` mit `reason: missing-credentials`. Das Postfach gehört zum Repository, nicht zu einer Instanz: jeder Abnahmelauf bekommt es; die Rollen (`bug-hunt`, `ui-review`, `pentest`) nicht. Die Browser-Sperre bleibt unverändert: der Origin des Postfachs wird nie freigegeben; einen Link aus einer Mail öffnet der Browser nur, wenn er auf einen Origin zeigt, den der Lauf ohnehin erlaubt (üblicherweise die App). Unbekannte Felder werden abgelehnt.

**`acceptance.instances` (optional): additional test instances**

The fields at the top level of `acceptance` stay the default instance. `instances` (1 to 3 entries, no default, so configurations without it keep their hash) adds named instances, e.g. a premium backend next to the community edition, so features that the frontend shows only when the backend reports their feature key can be checked.

```yaml
acceptance:
  url: https://controla.test.digitalsmallbusiness.de          # default instance: Community Edition
  login: { usernameEnv: SF_ACCEPTANCE_123456_USERNAME, passwordEnv: SF_ACCEPTANCE_123456_PASSWORD }
  maxTasksPerDay: 5
  instances:
    - id: PREMIUM                                              # 1 to 20 characters A-Z, 0-9; unique in the list
      url: https://controla-test.srv2127002.hstgr.cloud
      login: { usernameEnv: SF_ACCEPTANCE_123456_PREMIUM_USERNAME, passwordEnv: SF_ACCEPTANCE_123456_PREMIUM_PASSWORD }
      match:                                                   # labels and/or paths, at least one
        labels: [premium]                                      # labels of the issue
        paths: ["src/premium/**"]                              # globs on the changed files of the merged pull request
      # optional: deploymentEnvironment, versionUrl, notes, testData, api (as for the default instance)
```

- Main instance per task, chosen deterministically and without a model: the label `sf:abnahme-ziel-<id>` on the issue (set by a person) always wins; otherwise the first instance whose `match` fits; otherwise the default instance. `sf:abnahme-wiederholen` works unchanged; together with `sf:abnahme-ziel-<id>` the repeat starts on that instance.
- The run starts on the main instance and also gets all other instances of the repository (the default one too, when a named one is the main instance), each with its own `url`, login, `notes`, `testData`, `api` and `versionUrl`; `database` stays with the default instance and is available only when it is the main instance. There is no extra configuration key.
- Switch per criterion: the agent leaves the main instance only when a criterion cannot be checked there and another instance has the needed state (e.g. a missing feature key as the counter-check). `not_testable` and a `precondition` follow-up are allowed only when no instance of the run makes the criterion testable. On another instance that does not recognizably have the change of the pull request the criterion is `not_testable` there, not `failed`; the deploy check and `deployedState` refer to the main instance only.
- Browser placeholders: `USERNAME` / `PASSWORD` for the main instance, `<ID>_USERNAME` / `<ID>_PASSWORD` for each further one, `DEFAULT_USERNAME` / `DEFAULT_PASSWORD` for the default instance when it is not the main one. The id `DEFAULT` is therefore rejected by the configuration check. The browser reaches exactly the app and API origins of the instances of the run.
- Each instance with `api` has its own read-only API tool (with several instances the server is `api-default` or `api-<ID>`) with its own login or token; further instances store their evidence as `api-default-<n>.json` / `api-<ID>-<n>.json`, the main instance as `api-<n>.json`. `testData: may-change` applies only on the instance that sets it.
- A further instance whose login (or configured API token) is missing in the service's environment is left out of the run: the service logs `instance-skipped` with its id and the agent is not told about it. A missing login of the main instance makes the run invalid (`missing-credentials`) as before.
- Login names are bound to repository and instance: `SF_ACCEPTANCE_<repository id>_<ID>_USERNAME` / `…_PASSWORD`, with `api.tokenEnv` `SF_ACCEPTANCE_<repository id>_<ID>_API_TOKEN`. Other names are rejected (`factory-acceptance` log `instance-login-not-bound` / `instance-api-token-not-bound`) and no run starts.
- Deployment: the check "deployed" uses the instance's `deploymentEnvironment` (without it `production`, as for the default instance). **Deliberate weakening:** an additional instance without `deploymentEnvironment` counts a task as deployed as soon as it counts as deployed for the default instance; the run only records the running version through `versionUrl`.
- Every run stores the main instance (`instance`: `default` or the id), `GET /v1/acceptance` returns it, and the `factory-acceptance` log names it (`instance-chosen`). Each criterion has its own `instance` in `GET /v1/acceptance` (without a statement of the agent: the main instance; a name that does not belong to the run is dropped and logged as `unknown-instance-dropped`). When at least one criterion was checked on another instance, the result comment has a column with the instance per criterion.
- The roles `bug-hunt`, `ui-review` and `pentest` accept an optional `instance` (an id of the list); without it they run against the default instance. The pentest production lock compares the URL of the instance the pentest actually runs against.

**`acceptance.logins` (optional): zusätzliche Testkonten für die Rollen**

Ohne diesen Unterabschnitt ändert sich nichts. Die Konten verwenden die Rollen `bug-hunt` und `pentest` (Berechtigungsfehler zwischen Konten oder Mandanten); die Abnahme nutzt weiter nur `login`.

```yaml
acceptance:
  logins:
    - name: ADMIN
      usernameEnv: SF_ACCEPTANCE_<repository id>_ADMIN_USERNAME
      passwordEnv: SF_ACCEPTANCE_<repository id>_ADMIN_PASSWORD
    - name: MANDANT2
      usernameEnv: SF_ACCEPTANCE_<repository id>_MANDANT2_USERNAME
      passwordEnv: SF_ACCEPTANCE_<repository id>_MANDANT2_PASSWORD
```

- `name`: 1 bis 20 Zeichen aus `A–Z` und `0–9`, je Repository eindeutig (höchstens 10 Konten). Der Browser bekommt die Platzhalter `<NAME>_USERNAME` und `<NAME>_PASSWORD` (z. B. `ADMIN_USERNAME`); der Agent sieht die Werte nie.
- `usernameEnv`, `passwordEnv`: müssen exakt `SF_ACCEPTANCE_<GitHub-Repository-ID>_<NAME>_USERNAME` bzw. `…_PASSWORD` heißen (gleiche Bindung ans Repo wie beim Login). Broker und Dienst prüfen das; bei Abweichung startet kein Lauf (Log `login-not-bound` mit den erwarteten Namen). Die Werte stehen im GitHub-Environment `production` von software-factory und kommen über `acceptance-env` in `.sf-acceptance.env`.
- Unbekannte Felder werden abgelehnt.

**`acceptance.roles` (optional): weitere Rollen des Abnahme-Dienstes**

Eine Liste, **ohne Default**; ohne sie läuft nur die Abnahme, bestehende Konfigurationen bleiben unverändert. Jede Rollenart (`bug-hunt`, `ui-review`, `pentest`) höchstens einmal, unbekannte Felder und Arten werden abgelehnt. Siehe [Rollen im Betrieb](../operations/acceptance-run-abnahmelauf.md#rollen-roles-des-abnahme-dienstes).

```yaml
acceptance:
  roles:
    - kind: bug-hunt          # fest: die Fehlersuche
      weekday: wednesday      # monday … sunday (Berliner Tag); einmal je Repository und Woche
      maxMinutes: 30          # 5 bis 60
      maxCostUsd: 5           # bis 10; zusätzlich gilt der gemeinsame Tagesdeckel von 15 USD
      model: claude-opus-5-6  # optional, Standard Opus
      reasoningEffort: high   # optional (low, medium, high, xhigh, max), Standard high
      notes: "Konto ADMIN ist Admin, USER ein normaler Nutzer."   # optional, bis 2000 Zeichen, nicht vertrauenswürdige Hinweise
    - kind: ui-review         # fest: die UI-Prüfung (software-factory#717)
      weekday: friday
      maxMinutes: 30
      maxCostUsd: 3
      browsers: [chromium, firefox, webkit]   # optional, Teilmenge, Standard alle drei (je aktuelle Version)
      viewports: [390, 768, 1280]             # optional, Breiten in px (200 bis 3840, höchstens 6), Standard 390, 768, 1280
      # model / reasoningEffort / notes wie bei bug-hunt; Standard Sonnet (claude-sonnet-5-6), medium
    - kind: pentest           # fest: der Penetrationstest (software-factory#822)
      weekday: sunday
      maxMinutes: 60          # 5 bis 90
      maxCostUsd: 10          # bis 15; zusätzlich gilt der gemeinsame Tagesdeckel von 15 USD
      target: test            # Pflicht, nur der Wert test erlaubt (Testinstanz, nie Produktion)
      focus: [access-control, xss]   # optional, Prüfbereiche; ohne Angabe wechselt der Broker die Bereiche durch
      # model / reasoningEffort / notes wie bei bug-hunt; Standard Opus (claude-opus-5-6), high
```

- `kind: bug-hunt`: die wöchentliche Fehlersuche mit Quelltext (öffentliche Repositories) und den Konten aus `acceptance.logins`. Sie braucht `acceptance.url`, `login` und `maxTasksPerDay` wie die Abnahme; `acceptance.api` (Test-API) wird mitgenutzt, `acceptance.database` nicht.
- `kind: ui-review`: die wöchentliche UI-Prüfung: Layout und Design der Testinstanz je Browser und Bildschirmbreite. Gleiche Felder wie `bug-hunt` (Standard-Modell hier Sonnet, medium), zusätzlich `browsers` (Teilmenge von `chromium`, `firefox`, `webkit`, ohne Doppelte, mindestens einer) und `viewports` (Breiten in px, ohne Doppelte). Sie nutzt nur `login` (keine `acceptance.logins`, kein Quelltext); `acceptance.api` wird mitgenutzt. Darstellungsfehler werden Factory-Aufgaben (`harness:managed`, `sf:ui-pruefung`), Design-Vorschläge Issues ohne Automatik (`sf:ui-vorschlag`).
- `kind: pentest`: der wöchentliche Penetrationstest der Testinstanz ([Betrieb](../operations/acceptance-run-abnahmelauf.md#rollen-roles-des-abnahme-dienstes)): der Agent arbeitet wie ein Angreifer eine Prüfliste ab und hält je Prüfbereich fest, was er geprüft hat. Gleiche Felder wie `bug-hunt` (Standard Opus, high), aber `maxMinutes` 5 bis 90 und `maxCostUsd` bis 15, zusätzlich das **Pflichtfeld `target`** (nur `test`; ohne es oder mit einem anderen Wert ist die Konfiguration ungültig) und das optionale `focus`. Es gibt keinen Default: ohne den Eintrag läuft kein Pentest. Er nutzt `login`, `logins`, `api` und `privateRepository` wie die Fehlersuche, aber nur den privaten Befundweg (Label `sf:pentest`). Der Broker startet ihn nicht, wenn die Origin von `url` die der URL des letzten erfolgreichen Deployments der Umgebung `production` ist (Log `production-target`).
- `focus` (nur `pentest`, optional, mindestens ein Bereich, ohne Doppelte): Prüfbereiche, mit denen der Lauf beginnt. Erlaubt sind `authentication`, `session`, `access-control`, `input-validation`, `xss`, `csrf-cors`, `headers-tls`, `error-handling`, `file-upload`, `ssrf`, `business-logic`, `dependencies`. Ohne `focus` wählt der Broker je Lauf die vier Bereiche, die am längsten nicht getestet wurden.
- `target` (nur `pentest`, Pflicht): ausschließlich `test`.
- `weekday`: der Wochentag, an dem der Broker ab `FACTORY_ACCEPTANCE_AT` nach der Abnahme startet.
- `maxMinutes`, `maxCostUsd`: Laufzeit- und Kostengrenze des Laufs; der Broker kürzt das Budget auf den Rest des Tagesdeckels.
- `notes` der Rolle werden an `acceptance.notes` angehängt und wie diese als nicht vertrauenswürdige Daten übergeben.
