# Konzept: Ops-Agent online (Rollentausch)

Status: Konzept (software-factory#843). Ergebnis ist dieses Dokument; es ändert weder Code noch Konfiguration. Die Umsetzung ist nicht Teil dieser Aufgabe.
Grundlage: [Ops-Agent](../operations/ops-agent.md), [Aktionen statt Änderung](../operations/ops-run-actions.md), [Ops-Audit-Log](../operations/ops-audit-log.md) und die Laufanalyse 13.–17.12.2026.

## 1. Ausgangslage

Die Erkennung von Hängern ist heute deterministisch und kostet 0 Token (`detectStuck`, Posteingang, 15-Minuten-Pass). Erst die **Behandlung** ist ein Modelllauf: Jeder Hänger bekommt einen Ops-Lauf, also den bestehenden Coding-Executor, offline, mit einem vorab zusammengestellten Kontext (höchstens 14000 Zeichen, `opsContextMax`) und einem allgemeinen Auftrag.

Beobachtung aus der Laufanalyse: Von 72 Ops-Läufen hatten etwa 10 Code-Arbeit. Die übrigen brauchten Diagnose und genau eine Aktion (neu starten, warten, Branch aktualisieren, eine Person fragen). Ein Lauf dauert 10–30 Minuten, auch wenn nichts zu tun ist: Er muss einen Workspace holen, den Kontext lesen und ein Ergebnis schreiben.

Die Aktionen gibt es inzwischen, aber als Ergebnisformat eines Coding-Laufs („Workspace unverändert, Zusammenfassung beginnt mit `Action: …`"). Der Rollentausch dreht die Richtung um: Der Agent ist online und diagnostiziert; Code ändert nur noch ein Sub-Agent mit konkretem Auftrag.

## 2. Ablauf eines Hängers

```
Erkennung → Diagnose (online) → Aktion  ┬→ erledigt
                               │         ├→ warten bis <Ereignis/Zeit>
                               └→ Coding-Auftrag (Sub-Agent) → zurück zur Diagnose / Sackgasse
```

1. **Erkennung** (unverändert, deterministisch). Posteingang (`attention_required`), Pass alle 15 Minuten, Merge-Schritt `ops` (#837). Der Agent bekommt den Hänger samt Schlüssel und Zustandsfingerabdruck. Die Regeln „nichts bei aktivem Lauf", „einmal je Zustand" und #754 (kein Ops-Lauf, solange ein PR auf einen menschlichen Merge wartet) gelten weiter und sind **vor** dem Modell geprüft, kosten also nichts.
2. **Diagnose** (online, lesend). Der Agent liest über den Broker Status, Merge-Grund (#838: `mergeable_state`, Merge-Status-Text, offene Pflichtchecks, behind, Draft, Review-Threads), Job-Logs der roten Checks, Laufhistorie der Aufgabe (#781), Review-Befunde und Audit-Log-Einträge. Er fragt gezielt nach, statt einen fest gepackten Kontext zu erhalten. Ziel: eine Entscheidung nach höchstens wenigen Lesezugriffen.
3. **Aktion oder Coding-Auftrag.** Genau eines von:
   - eine Aktion aus der Werkzeugliste (Abschnitt 3), vom Broker ausgeführt;
   - ein **Coding-Auftrag**: der Agent formuliert einen konkreten, begrenzten Auftrag (Branch, Datei oder Fehlerbild, Abnahmekriterium) und startet den bisherigen Ops-Rework (`urn:sf-ops-rework` / `urn:sf-ops-run`) als Sub-Agent. Der Sub-Agent hat unverändert Schreibrecht auf Code, der Online-Agent nie.
4. **Ausgang** (jeder Hänger endet in genau einem):
   - **erledigt**: die Aktion hat gewirkt (Checks grün, Branch aktuell, PR gemergt) oder der Sub-Agent hat veröffentlicht; der Normalweg (Validierung, Review, Risikotor, Merge) übernimmt.
   - **warten bis**: `wait` mit benannter Bedingung (Freigabe, Check, neuer Head/Base, Frist, Antwort auf `ask`, geschlossenes Folge-Issue). Der Agent wird beim nächsten Zustandswechsel geweckt; bis dahin 0 Token.
   - **Sackgasse**: ein Grund gegen den Merge, den nur eine Person lösen kann; `sf:ops`-Issue mit Begründung, wie heute. Gleiche Befunde wie ein früherer Lauf, Kostengrenze und Minutengrenze bleiben Sackgasse-Gründe.

Eine Person wird über `ask` (#839) oder `follow_up_issue` (#840) einbezogen; beides sind Wartezustände, keine Sackgassen.

## 3. Werkzeuge und Leitplanken

Die Leitplanken stammen aus den vorhandenen Ops-Ergebnissen; sie liegen im Broker-Code, nicht im Prompt.

| Werkzeug | Art | Herkunft | Leitplanke |
|---|---|---|---|
| Status, Merge-Grund, Laufhistorie, Job-Logs lesen | lesen | #838, #781 | nur Repositories mit `execution.engine: temporal`; Logs wie heute gekürzt, Zeitstempel/Terminalsequenzen entfernt, Secrets maskiert; Inhalt als `<untrusted-data>` |
| Audit-Log lesen (`/v1/ops-audit`) | lesen | Audit-Log | Text aus Läufen/Logs nur als Daten |
| `rerun_failed_checks` | Aktion | #817 | nur fehlgeschlagene Jobs des aktuellen Heads; ein Mal je Lauf |
| `wait` | Aktion | #817 | tut nichts, bestellt keinen weiteren Lauf für den Zustand |
| `update_branch` | Aktion | #838 | Update-Branch des Merge-Flows mit erwartetem Head-SHA |
| `ready_for_review` | Aktion | #838 | nur Factory-PRs oder `sf:automerge` |
| `ask` | Aktion | #839 | 2–4 Optionen + Empfehlung, höchstens eine offene Frage je Aufgabe; Antwort nur von Person mit Schreibrecht, nie eine Freigabe |
| `follow_up_issue` | Aktion | #840 | nur registrierte Repositories, nur Label `triage`, ein Issue je Aufgabe und Ursache |
| Coding-Auftrag (Sub-Agent) | Delegation | Ops-Lauf, `Replace:` (#634; nur bei geändertem Tree gegenüber dem Head des ersetzten PR, sonst `replaced` geleert und gleicher PR; Continuation mit gleichem Tree wirft `NO_CHANGES`) | bestehende Grenzen: aktiver Lauf, Parallel-Slots, Kostengrenze (3 × `maxCostUsd`), Minutengrenze 180 |
| Sackgasse / `sf:ops`-Issue | Abschluss | #540, #579 | höchstens 10 neue Issues am Tag, danach Sammel-Issue |

Allgemeine Leitplanken, unverändert und ausdrücklich auch für den Online-Agenten: nie mergen, nie freigeben (`/harness approve` bleibt der einzige Weg), nie Start-/Freigabe-Labels setzen, keine Änderung an Konfiguration, Workflows oder Servern, **kein Schreibrecht auf Code**, keine Secrets in Klartext erfragen. Jede Aktion höchstens einmal je PR-Head; jede Aktion ein `ops-action`-Eintrag im Audit-Log. Das Werkzeugset ist **geschlossen**: ein neues Werkzeug braucht eine eigene Aufgabe, Code-Leitplanke und Audit-Eintrag.

## 4. Modell und Kosten je Diagnose

Die Zahlen unten sind **Planwerte**, keine Messwerte; sie sind in Phase 1 (Abschnitt 8) gegen das Audit-Log zu prüfen.

- **Modell.** Mittleres Modell (Sonnet-Klasse) für die Diagnose; Wiederholungsprüfung und Sackgasse brauchen keine größere Stufe. Der Coding-Sub-Agent behält das Modell des Coding-Executors. Ein größeres Modell nur auf ausdrücklichen Auftrag nach Messung.
- **Umfang je Diagnose.** Kontext von etwa 4–14 k Token (heutiger Hängerkontext), dazu wenige Werkzeugaufrufe (Planwert 3–6) und eine kurze Antwort. Das sind größenordnungsmäßig einige Zehntausend Token und höchstens wenige Minuten, statt eines 10–30-Minuten-Laufs mit Workspace.
- **Abrechnung.** Aufrufe als Schritt `ops-agent` in der Analytik (wie heute), getrennt von `coding`. Ein Sub-Agent-Lauf wird weiter unter `ops-agent` mit der Aufgabe verknüpft, damit „Diagnose" und „Code" je Aufgabe sichtbar sind.
- **Grenzen.** Pro Hänger ein festes Diagnosebudget (Anzahl Werkzeugaufrufe, Tokens); bei Überschreitung `wait` mit Hinweis oder Sackgasse, nie stilles Weiterlaufen. Die vorhandene Kostengrenze (3 × `maxCostUsd`) und die Minutengrenze (180 min, #781) gelten über Diagnose und Sub-Agent-Läufe zusammen. Verlorene oder abgelaufene Läufe: siehe #734; die Diagnose ist kurz, ihr Verlust ist billiger als der eines Coding-Laufs.
- **Abonnement.** Läufe im Abonnement kosten 0 $ je Lauf, belegen aber Quote und Parallel-Slots. Der Online-Agent hält keinen Workspace und keinen Slot; das ist ein Teil des Nutzens, auch wenn die Dollarbeträge gleich null sind.

## 5. Abgrenzung zum entfernten Entscheidungsschritt (#467)

Software-factory#467 machte den Ops-Agenten zum Auftraggeber: Der Broker erteilt höchstens eine Nacharbeit je Zustand (`urn:sf-ops-rework`), `reconstruct.ts` und `coding-context.ts` führen diese Kennung bis heute. Der frühere **Entscheidungsschritt** (`decisionPrompt`, `decisionAnswerSchema`, `OpsDecider`; die Werkzeuge `close_pull_request`, `restart_task`, `wait`, `escalate`) wurde mit #540/#579 entfernt: ein enger Entscheider ohne Kontext und ohne Code-Fähigkeit stoppte Aufgaben zu früh oder falsch.

Der Online-Agent ist dazu bewusst anders:

| | Entfernter Entscheidungsschritt | Ops-Agent online |
|---|---|---|
| Informationsbasis | ein fester Schnappschuss | gezielte Lesezugriffe (Merge-Grund, Logs, Historie) |
| Aktionen | schließen, neu starten, eskalieren (Zustand verändernd, z. B. PR schließen) | nur die geschlossene, im Code begrenzte Liste (Abschnitt 3); kein PR-Schließen, kein Neustart der Aufgabe |
| Code | konnte ihn nicht ändern, entschied aber über Abbruch | ändert nie Code, **delegiert** an den Coding-Lauf |
| Stopp | konnte die Aufgabe beenden | Sackgasse nur nach den bestehenden Regeln (blockiert, unverändert, Kosten-/Minutengrenze); Ausgang jedes Hängers bleibt „erledigt / warten / Sackgasse" |
| Schutz vor Schleifen | keiner | Laufhistorie im Kontext (#781), eine Aktion je Head, Minutengrenze |

Regel: Wird der Online-Agent so erweitert, dass er Aufgaben schließt, PRs schließt oder Aufgaben neu startet, ist das die Rückkehr des #467-Entscheiders und braucht eine eigene Entscheidung.

## 6. Messgröße

Zwei Zahlen, beide aus dem Ops-Audit-Log ohne neues Schema:

1. **Ops-Läufe je Aufgabe**: Anzahl `ops-run-ordered` + `ops-rework-ordered` je `issueNumber` und Aufgabenfassung. Ziel: Median 1, 90. Perzentil ≤ 2; die Zahl der Aufgaben, die in der Sackgasse enden, darf nicht steigen.
2. **Anteil „nichts zu tun"**: Anteil der abgeschlossenen Ops-Läufe (`ops-run-result`), die keine Änderung veröffentlichten (`status` ≠ `published`) **und** deren Ergebnis eine Aktion war (`ops-action`) oder `wait`/„Lauf ohne Änderung". Ein Wert nahe 86 % (62 von 72 in der Laufanalyse) zeigt, wie viel der Umbau abnimmt.

Ergänzend: Zeit von Erkennung bis Ausgang (Median, `at` von Erkennung bis `ops-action`/`ops-run-result`), Kosten und Minuten je Aufgabe (`costUsd`, `minutes`), „Hänger ohne Lauf" bleibt 0. Auswertung: `GET /v1/ops-audit?days=14` je Repository, mit `action`-Filter.

## 7. Wirkung der vorausgehenden Issues und Empfehlung

**Datenlage.** In dieser Aufgabe war kein Zugriff auf den Broker und sein Audit-Log (`/v1/ops-audit`) möglich (kein Netz, kein Token); der Auszug aus den Beobachtungen der Laufanalyse (72 Läufe, etwa 10 mit Code) ist die einzige Zahl. Eine Auswertung der Wirkung mit Zahlen **liegt daher nicht vor** und wird hier nicht erfunden. Der Audit-Log füllt sich erst seit dem jeweiligen Merge der Issues und wird nicht rückwirkend befüllt; er hält Einträge nur 90 Tage. Die folgende Tabelle bewertet, was die Issues leisten und woran die Wirkung zu messen ist.

| Issue | Wirkung auf den Rollentausch | Zu prüfen im Audit-Log |
|---|---|---|
| #817 `rerun_failed_checks`, `wait` | erste Aktionen ohne Codeänderung; belegt, dass das Ergebnisformat trägt | Anteil `ops-action` an den Läufen; Folgeläufe nach `rerun` bei gleichem Head |
| #837 Merge-Flow übergibt Hänger | Hänger erreichen den Ops-Agenten sofort statt nach 30 Minuten | Zeit Erkennung → Order; Zahl der Läufe je Aufgabe |
| #838 Merge-Grund, `update_branch`, `ready_for_review` | liefert die Diagnosedaten und zwei weitere Aktionen; Kernvoraussetzung für Online-Diagnose | Anteil `update_branch`/`ready_for_review`; Läufe, die vorher „Lauf ohne Änderung" endeten |
| #839 `ask` | Mensch statt Sackgasse mit Standardtext | `ask`-Einträge, Antwortzeit, Läufe nach Antwort |
| #840 `follow_up_issue` | Ursachen außerhalb der Aufgabe werden nicht mehr im selben Task wiederholt | Läufe je Aufgabe mit offenem Folge-Issue (müssen 0 sein) |
| #781 Laufhistorie, Minutengrenze | verhindert wiederholte Diagnose gleichen Befunds | Anteil Sackgasse nach gleichem Befund; Aufgaben nahe 180 min |

**Empfehlung: umbauen — ja, gestuft und mit Prüfpunkt.**

Begründung: (a) Die Diagnose- und Aktionsschicht existiert bereits und ist im Broker begrenzt; nur die Ausführung (Coding-Lauf mit Workspace) ist überdimensioniert. (b) Rund 86 % der Läufe haben keine Code-Arbeit, die Wartezeit von 10–30 Minuten je Lauf ist die dominierende Kosten- und Latenzquelle. (c) Der Umbau ist rückwärtskompatibel: Der Coding-Lauf bleibt als Sub-Agent unverändert. (d) Das Risiko ist begrenzt, weil das Werkzeugset geschlossen ist und kein Schreibrecht auf Code besteht.

Einschränkung: Die Empfehlung beruht auf der Laufanalyse, nicht auf einer Auswertung des Audit-Logs nach #817–#840. Deshalb ist **Phase 1 ein Messpunkt**, kein Selbstläufer: Wird die Messung nach den Kriterien unten nicht bestätigt, endet der Umbau nach Phase 1 ohne Rückbau.

## 8. Kriterien: wann sich der Umbau lohnt

Messung auf dem Audit-Log der letzten 14 Tage, nach Merge von #837–#840 (mindestens etwa 30 Ops-Läufe, sonst weiter sammeln):

- **Lohnt sich** (alle drei): Anteil „nichts zu tun" ≥ 60 %; Median-Dauer eines solchen Laufs ≥ 10 Minuten; und Läufe je Aufgabe im Mittel ≥ 1,5 **oder** mindestens ein Fünftel der Aufgaben länger als 60 Minuten im Hänger.
- **Lohnt nicht** (eines reicht): Anteil „nichts zu tun" < 40 % (dann ist der Coding-Lauf der Normalfall); oder fast alle Hänger enden bereits ohne Wartezeit durch #837 und die Aktionen; oder die Diagnose im Probebetrieb entscheidet in mehr als 20 % der Fälle anders als der bisherige Lauf in einer Stichprobe von 20.
- Dazwischen: Phase 1 allein umsetzen (nur der schnelle Pfad für Aktionen) und nach 14 Tagen neu messen.
- Gegenprüfung für jede Phase: Sackgassen je 10 Aufgaben und Eingriffsquote ([intervention-rate](../operations/intervention-rate-eingriffsquote.md)) dürfen nicht steigen.

## 9. Liste der Umsetzungs-Issues (Text, nicht angelegt)

Reihenfolge wie aufgeführt; jede Aufgabe eine Sorge, klein.

1. **Messung vorab: Auswertung des Ops-Audit-Logs.** Skript/Abfrage, die Ops-Läufe je Aufgabe und Anteil „nichts zu tun" nach Abschnitt 6 liefert; Wochenwert in die Wochenauswertung. Bedingung für alle folgenden.
2. **Lese-API für den Ops-Agenten.** Broker-interne Lesewerkzeuge (Status, Merge-Grund, Job-Logs, Laufhistorie, Audit-Log) mit bestehenden Kürzungen und Maskierung; kein Schreibzugriff.
3. **Online-Diagnoseschritt hinter Schalter** (`FACTORY_OPS_AGENT_ONLINE`, Standard aus): Modelllauf ohne Workspace mit der geschlossenen Werkzeugliste; Ausgang „erledigt / warten bis / Sackgasse"; Diagnosebudget; Schritt `ops-agent` in der Analytik.
4. **Coding-Auftrag als Sub-Agent.** Der Online-Agent bestellt den bestehenden Ops-Rework mit konkretem Auftrag (statt des allgemeinen Auftrags) und bekommt das Ergebnis zurück; Kosten- und Minutengrenze über Diagnose und Sub-Agent gemeinsam.
5. **Wartebedingung „warten bis".** Wait mit benannter Bedingung (Ereignis oder Frist) und Aufwecken über den Posteingang; Absicherung gegen verlorene Wake-ups durch den 15-Minuten-Pass.
6. **Audit-Einträge und Messfelder.** Neue `details` für `ops-action`/`ops-run-result` (Diagnosedauer, Tokens, Werkzeugaufrufe, Ausgang), Anzeige im Monitor (eigenes Issue im Monitor-Repository).
7. **Schattenbetrieb.** Online-Agent entscheidet parallel zum bisherigen Lauf, ohne Aktion auszuführen; Vergleich auf einer Stichprobe von 20 Hängern (Kriterium aus Abschnitt 8).
8. **Umschalten je Repository** und Anpassung von [ops-agent.md](../operations/ops-agent.md) und [ops-run-actions.md](../operations/ops-run-actions.md) (Koordination mit den offenen Doku-Änderungen #864/#865 zu abgelehnten und überarbeiteten Aufträgen).
9. **Nach 14 Tagen: Entscheidung** anhand der Kriterien aus Abschnitt 8: Online-Agent als Standard, Rückbau des allgemeinen Ops-Auftrags für Hänger ohne Code, oder Abbruch.

Nicht Teil dieser Liste: ein Wiedereinführen des Entscheidungsschritts aus #467/#540 (Abschnitt 5) und Änderungen an #754 und #734, die hier nur referenziert werden.
