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
- Unbekannte Felder werden abgelehnt.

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
