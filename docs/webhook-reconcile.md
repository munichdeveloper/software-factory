# Konzept: Abgleich per GitHub-Webhook statt Dauer-Polling

Stand: 2026-12-19 (Konzept vom 2026-11-18, #197). Status: Broker-Teil umgesetzt (Nudge, Serialisierung pro Repo, eigener Runner-Takt, Produktiv-Takt 900 s). Broker-Seite: `POST /v1/repositories/{id}/nudge` (Vertrag in §4.2); zusätzlich stößt `/v1/worker/publish` einen Nudge an (#919).

## 1. Ausgangslage und Problem

Der Runtime-Broker gleicht jedes registrierte Repository in einem festen Takt ab (`FACTORY_RECONCILE_INTERVAL_SECONDS`,
zur Zeit des Konzepts alle 180 s bzw. 360 s; Code-Standard ohne Variable ist heute 180 s, das Produktiv-Compose setzt 900 s). Ein Durchlauf über alle sechs Repositories kostet etwa 450 GitHub-Anfragen,
egal ob sich etwas geändert hat. Am 2026-11-18 hat der Broker damit allein das Kontingent der GitHub-App-Installation
(5.000 Anfragen pro Stunde) aufgebraucht. Danach scheiterte jeder Abgleich mit `GITHUB_HTTP_403`, und Slack meldete
„Abgleich scheitert wiederholt“ für alle Repos.

Fast alle diese Anfragen liefern dasselbe Ergebnis wie im Durchlauf davor. Gleichzeitig ist die Factory langsam: Ein
neues `harness:ready`-Label wird erst nach bis zu einem vollen Intervall bemerkt.

Die bisherigen Gegenmaßnahmen sind Notbehelfe. #140 hat das Intervall verdoppelt, #141 bringt bedingte Anfragen per
ETag (304 zählt nicht gegen das Limit). Sie senken den Verbrauch, ändern aber nichts daran, dass ohne Anlass gefragt
wird.

## 2. Ziel

- Der Broker gleicht ein Repository ab, **wenn sich dort etwas Relevantes geändert hat**, und zwar innerhalb von
  Sekunden statt Minuten.
- Ohne Ereignisse fragt er GitHub nur noch selten (Sicherheitsnetz).
- Der Broker bleibt aus dem Internet unerreichbar (loopback und internes Netz `sf-runtime-api`, software-factory #79).
- Kein neuer öffentlicher Dienst. Webhooks kommen dort an, wo sie heute schon ankommen: im SF Manager.

## 3. Was es schon gibt

- **SF Manager empfängt bereits Webhooks der GitHub App** (`POST /api/webhooks`, `src/lib/webhooks.ts`). Er prüft
  die Signatur (`GITHUB_WEBHOOK_SECRET`), die Installation und die Delivery-ID. Er speichert eine minimale Inbox
  (`webhook_deliveries`) und verarbeitet sie über die Job-Queue. Verlorene Übergaben repariert ein Inbox-Sweep.
  Heute ausgewertet: `installation`, `installation_repositories`, `repository`, `push`, `pull_request`,
  `workflow_run`, `release`.
- **Der Broker hat einen Abgleich-Endpunkt** `POST /v1/repositories/{id}/reconcile`. Der Manager ruft ihn schon
  heute über `factoryCommand(..., { operation: 'reconcile' })` auf (src/lib/factory-runtime.ts), und zwar über das
  interne Netz.
- Die Job-Queue des Managers dedupliziert über Schlüssel, etwa `repo:<id>`. Der alte Job `reconcile-factory-tasks`
  existiert noch als No-op (sf-manager #31).

Es fehlt also nur das Stück dazwischen: Webhook → „Factory-Abgleich für Repo X anstoßen“.

## 4. Lösung

```
GitHub App ──Webhook──▶ SF Manager /api/webhooks ──Queue: factory-reconcile (je Repo entprellt)──▶ Broker POST /v1/repositories/{id}/nudge
                                                                    ▲
                           Broker-Takt (Sicherheitsnetz, z. B. 15 min) ┘ ruft reconcileBinding selbst auf
```

### 4.1 Manager: Ereignisse auswerten

Zusätzlich abonnieren und auswerten (Einstellung der GitHub App plus Liste `events`):

| Ereignis | Warum |
| --- | --- |
| `issues` (opened, edited, labeled, unlabeled, closed, reopened) | Neue Aufgaben, `harness:ready`/`harness:blocked`, Abhängigkeiten im Text |
| `issue_comment` (created, edited) | Freigaben und Anweisungen in Kommentaren |
| `pull_request` (bereits abonniert) | PR geöffnet, aktualisiert, gemergt, geschlossen |
| `pull_request_review` | Merge-Gate, Review-Status |
| `check_suite` (completed), `status` | CI-Ergebnis als Merge-Voraussetzung |
| `workflow_run` (bereits abonniert) | Coding-Läufe auf Actions oder dem eigenen Runner fertig |

Für jedes dieser Ereignisse auf einem installierten, aktiven Repo wird ein Job `factory-reconcile` eingereiht, mit
dem Schlüssel `factory:<repoId>` und einer **Entprellzeit von etwa 20 s**. Ein Label plus Kommentar plus Bearbeitung
innerhalb weniger Sekunden ergibt so einen einzigen Abgleich. Die Payload-Inhalte (Texte, Kommentare) werden wie
heute nicht gespeichert. Der Broker liest den Stand selbst bei GitHub, der Webhook ist nur ein Anstoß. Damit kann
ein gefälschter oder veralteter Webhook nichts bewirken außer einem zusätzlichen Abgleich.

Ereignisse, die die Factory selbst auslöst (Bot-Kommentare, Labels des Brokers), stoßen ebenfalls einen Abgleich an.
Die Entprellung fängt das ab. Wenn das in den Logs zu viel wird, filtert der Manager Ereignisse heraus, deren
`sender` die App selbst ist und die kein Folgeereignis brauchen.

### 4.2 Broker: Abgleich serialisieren, Takt verlängern

- **Pro Repository ein Abgleich gleichzeitig (umgesetzt).** `startReconcileSchedule` (`src/runtime/schedule.ts`) hält eine
  Map pro Repo mit dem laufenden Abgleich und einem `again`-Flag. Nudges während eines Abgleichs setzen das Flag und
  ergeben genau einen Folgedurchlauf. Hält ein anderer Aufrufer den Repo-Lock (`BUSY`), wird der Nudge nach
  `busyRetryMs` (Standard 10 s) wiederholt. Der Takt-Durchlauf überspringt Repos mit laufendem Abgleich und wartet
  nicht darauf. Idle-Repos (letzter Abgleich ohne Arbeit) lässt er unter der Limit-Reserve aus (`deferred`).
- **Sicherheitsnetz-Takt** über `FACTORY_RECONCILE_INTERVAL_SECONDS`. Code-Standard ohne Variable ist 180 s (max. 3600,
  `0` = aus, Nudges funktionieren weiter). Das Produktiv-Compose (`operations/temporal-runtime/compose.production.yaml`)
  setzt 900 s (15 min). Er fängt verlorene Webhooks, einen ausgefallenen Manager und zeitgesteuerte Dinge ab.
- **Nudge-Endpunkt** `POST /v1/repositories/{id}/nudge`: Body optional `{event}` (Muster
  `^[a-z_]{1,40}(\.[a-z_]{1,40})?$`). Antwort 202 `{repositoryId, accepted: true}`; 404, wenn kein Nudge konfiguriert ist;
  409 `{code: "RUNTIME_OPERATION_BLOCKED"}` bei unbekanntem Repo (`UNKNOWN_REPOSITORY` steht nur als `reason` in der
  Logzeile `factory-runtime-blocked`); 400 `{code: "INVALID_REQUEST"}` bei ungültiger Eingabe. Der Broker loggt `factory-nudge` mit `trigger` (= `event`). Auch
  `/v1/worker/publish` löst einen Nudge aus, wenn unter den Artefakten eine PR-URL steht: Log `factory-nudge` mit
  `trigger: "result.published"` und `accepted` (#919).
- **Zeitbasierte Prüfungen unabhängig vom Takt (umgesetzt).** Der Sanity-Check misst Serien in Zeit, nicht in
  Durchläufen (`src/runtime/sanity.ts`): Eine Serie zählt, wenn sie mindestens zweimal gesehen wurde und mindestens
  9 × 180 s (27 Minuten) gedauert hat. So ändern unregelmäßige, webhookgetriebene Durchläufe ihre Bedeutung nicht.
  Retry-Wartezeiten
  hängen schon heute an Zeitstempeln. Ihre Auflösung wird höchstens so grob wie der Takt (15 min), was reicht.
- Der Runner-Fallback (`startRunnerFallback`) läuft mit eigenem Takt `FACTORY_RUNNER_INTERVAL_SECONDS` (Standard 180,
  erlaubt 60–3600), unabhängig von `FACTORY_RECONCILE_INTERVAL_SECONDS` (`src/runtime/main.ts`). Abgelehnte Jobs ziehen
  so schnell auf den eigenen Runner um.

### 4.3 Sicherheit

- Webhooks landen nur beim Manager, der schon heute signaturgeprüft annimmt. Der Broker bleibt intern.
- Der Anstoß an den Broker läuft über den bestehenden authentifizierten Aufruf. Neue Rechte sind nicht nötig.
- Der Webhook transportiert keine Entscheidung, nur „schau nach“. Freigaben (z. B. `harness:ready` nur von Menschen,
  siehe ready-label-grant) prüft der Broker wie bisher selbst bei GitHub.

## 5. Erwartete Wirkung

| | Heute (180 s, ohne ETag) | Mit Webhooks (15-min-Takt, ETag) |
| --- | --- | --- |
| Abgleiche pro Stunde (6 Repos) | ~120 (Takt) | ~24 (Takt) plus ein Abgleich je Änderungsschub |
| GitHub-Anfragen pro Stunde | ~5.000 (am Limit) | geschätzt unter 1.000, die meisten davon 304 |
| Reaktion auf neues `harness:ready` | bis 3 min (jetzt 6 min) | wenige Sekunden plus Entprellzeit |

Die Zahlen sind Schätzungen. Nach dem Umbau werden sie mit den `github-requests`-Zeilen des Brokers gemessen. Für die Zeiten loggt der Broker
je Abgleich `factory-reconcile-timing` (`repositoryId`, `startedAt`, `endedAt`, `durationMs`) und je Merge-Durchlauf
`factory-merge-pass` (`repository`, `startedAt`, `endedAt`, `durationMs`, je PR die Phasen mit `ms`). Nicht zu
verwechseln mit dem Manager-Queue-Job `factory-reconcile` aus §4.

## 6. Umsetzung in Schritten

1. **sf-manager**: Ereignisliste erweitern und Job `factory-reconcile` mit Entprellung pro Repo, Aufruf von
   `POST /v1/repositories/{id}/nudge` (§4.2). Den No-op-Job `reconcile-factory-tasks` dabei entfernen. Tests für Filter,
   Entprellung und nicht installierte Repos.
2. **GitHub-App-Einstellungen** (Johannes, einmalig): Ereignisse `issues`, `issue_comment`, `pull_request_review`,
   `check_suite`, `status` abonnieren. Manager und Factory-Runtime nutzen dieselbe App (Johannes, 2026-11-18). Die
   Webhook-URL und das Secret des Managers gelten also schon, es kommen nur Ereignisse hinzu.
3. **software-factory** (umgesetzt): Serialisierung pro Repo, eigener Runner-Takt und Sanity-Streaks nach Zeit.
4. **Umschalten** (Takt 900 s im Produktiv-Compose umgesetzt): eine Woche beobachten (Reaktionszeit, `github-requests`, verpasste
   Ereignisse). Die bisherigen Notbehelfe (#140, #141) bleiben als Grundlage bestehen.

## 7. Offene Fragen

- Manager und Factory-Runtime nutzen dieselbe GitHub App, teilen sich also auch das Kontingent einer Installation.
  Der Broker zeigte am 2026-11-18 trotzdem zwei getrennte Limit-Fenster (`core@…`). Vermutlich ist die App zweimal
  installiert, oder GitHub führt getrennte Fenster. Das wird beim Umbau geklärt, ändert aber den Plan nicht.
- Reichen 15 Minuten Sicherheitsnetz, oder soll der Takt für Repos mit aktiven Läufen kürzer sein?
- Soll der Manager die Ereignisse im Dashboard anzeigen („letzter Anstoß: issues.labeled vor 12 s“)?
