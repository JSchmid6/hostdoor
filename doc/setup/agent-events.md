# Ereignisstrom für Agenten: Job-Ereignisse per Server-Sent Events

Stand 22.12.2026, Karte t_7bde8a77. Gilt für VPS, Lab0 und Box (gleiche API-Codebasis, gleiche Route).
Code: `apps/api/src/job-events.ts` (Journal, Arten-Tabelle, Kürzen, Filter),
`apps/api/src/event-stream.ts` (Ströme, Nachholen, Heartbeat, Grenzen), Route in `apps/api/src/app.ts`,
Grenzen in `apps/api/src/config.ts` (`EVENT_STREAM_DEFAULTS`). Tests: `apps/api/test/job-events.test.ts`,
`apps/api/test/event-stream.test.ts`, Lastprobe `test/events-load-probe.mjs`.

## Zweck

Agenten (James bzw. das Hermes-Plugin, Planer, Prüfer) bekommen Job-Ereignisse — Statuswechsel,
Freigabe erteilt/abgelehnt/abgelaufen, Lauf fertig/gescheitert — gepusht, statt
`GET /api/hermes/jobs/:jobId` zu pollen. Der Strom ist ein **zusätzlicher** Weg: Polling, seine Routen
und Antworten bleiben unverändert. Der Strom ist rein lesend und zeigt dieselben Jobs wie die Job-API.

Die Karte sprach von `/agent/events`. Eine Agenten-API unter `/agent/*` gibt es nicht: Die
Schnittstelle der Agenten ist `/api/hermes/*` mit dem route-scoped Automation-Token;
`/run/cockpit-agent/agent.sock` ist der Broker der Planer-Runtime und gehört nicht dazu. Deshalb heißt
die Route `GET /api/hermes/events`.

## Schalter und Rückweg

`COCKPIT_EVENTS_SSE=on|off` in der Umgebung der API, **Vorgabe `off`**.

- **Aus:** Die Route antwortet nach der Anmeldung `503 {"message":"event stream disabled on this instance"}`
  (nach der Anmeldung, damit sie ohne Token nichts verrät). Kein Job-Schreibpfad schreibt ins Journal,
  kein Fristen-Takt läuft. Alle bestehenden Routen verhalten sich wie vorher.
- **Ein:** Journal und Strom laufen.
- **Rückweg:** Schalter auf `off` und API neu starten. Die Tabelle `job_events` bleibt harmlos liegen
  (`CREATE TABLE IF NOT EXISTS`, kein Eingriff in bestehende Tabellen).

## Scope

Die Route prüft wie jede andere den Scope des Tokens: genau `GET /api/hermes/events` (Methode und
Routenmuster, ohne Query; `requireActor` in `app.ts`). Ein Token ohne diesen Scope bekommt
`403 {"message":"API token is not authorized for this endpoint"}`, ohne Token `401`. Eine
Admin-Sitzung (Cookie) braucht keinen Scope.

`deploy/config/automation-scopes.json` (Saat für eine neue Instanz) führt den Scope. **Auf den laufenden
Instanzen muss der Betreiber den Scope am Token je Instanz ergänzen** (Rotation über
`plugins/cockpit/schluessel.py`). Das ist eine Rechteänderung und nicht Teil dieses PRs.

## Format `cockpit-event/v1`

Jedes Ereignis ist eine SSE-Nachricht mit `id:` (die fortlaufende seq des Journals, dezimal),
`event: job` und einer JSON-Zeile in `data:`:

```
id: 123
event: job
data: {"version":"cockpit-event/v1","id":123,"instance":"vps","job":"0b6e2f1c-3d4a-4b5c-8d9e-0f1a2b3c4d5e","operation":"t_7bde8a77","status":{"from":"running","to":"blocked_user_approval"},"phase":"finished","arten":[],"at":"2026-12-22T15:04:05.123Z","erklaerung":"The doorkeeper found 1 evidenced finding(s).","operatorLink":"https://<cockpit>/#karte-job-0b6e2f1c-3d4a-4b5c-8d9e-0f1a2b3c4d5e","planHash":"9f2c…(64 hex)"}
```

| Feld | Inhalt |
|---|---|
| `instance` | Rolle der Instanz (`vps`, `lab0`, `box` aus `instance-role.env`), sonst `null` |
| `job` | Job-Id |
| `operation` | `output.request.operation` des Jobs (der Vorgang, z. B. die Karten-Id; Muster `OPERATION_PATTERN`), sonst `null` |
| `status` | `from` (`null` beim Anlegen) und `to` |
| `phase` | `output.explanation.phase` (`queued`, `planning`, `reviewing`, `executing`, `finished` …) |
| `arten` | Ereigniskanal-Arten (Tabelle unten); bei bloßem Fortgang `[]` — das Ereignis kommt trotzdem |
| `at` | Zeit des Eintrags, ISO-UTC |
| `erklaerung` | erster Satz von `output.explanation.reason`, ohne die Aufzählung hinter einem Doppelpunkt, geschwärzt (`filterSensitiveContent`), höchstens 240 Zeichen |
| `operatorLink` | Direktlink auf die Karte, nur bei `to = blocked_user_approval` und nur, wenn die Job-API ihn auch setzt (`withOperatorLink`: `hermes-change`, `COCKPIT_WEB_URL`) |
| `planHash` | der vorhandene Hash des geprüften Plans (`output.envelope.planHash`), sonst `null` |

Ein Ereignis entsteht beim Anlegen eines Jobs und bei jeder Änderung von Status oder Phase. Ein Update
mit unverändertem Status und unveränderter Phase schreibt kein Ereignis.

## Arten

Identisch zur Tabelle in `kanban-wache/cockpit_ereignisse.py` (`ableiten`), in TS nachgebildet
(`deriveArten`), ein Test je Zeile:

| alt → neu | Arten |
|---|---|
| `blocked_user_approval` → `pending`/`queued`/`running` | `freigabe_erteilt` |
| `blocked_user_approval` → `completed` | `freigabe_erteilt`, `job_fertig` |
| * → `rejected`/`denied`/`withdrawn`/`cancelled`/`canceled` | `freigabe_abgelehnt` |
| * → `expired`, oder Freigabefrist vorbei bei wartendem Job | `freigabe_abgelaufen` |
| * (auch erster gesehener Stand) → `blocked_plan_review` | `abstimmung_wartet` (kein Ende; bleibt der Status, `[]`) |
| * → `completed` | `job_fertig` |
| * → `failed`, `failed_*` | `job_gescheitert` |
| * → `pending`/`queued`/`running`/`pending_approval`/`blocked_user_approval` | `[]` (Fortgang) |
| `blocked_plan_review` → `withdrawn` (nachschärfen, so nicht, Frist verfallen) | `freigabe_abgelehnt` (Ende) |
| * → sonst | `unbekannt` |

Abgleich mit `JobStatus` (`packages/domain`): `queued`, `expired`, `denied`, `cancelled`/`canceled`
kommen als Status nicht vor (die Tabelle bleibt trotzdem gleich). `blocked_policy`,
`blocked_prerequisite`, `blocked_runner_busy` und `rollback_completed` stehen nicht in der Tabelle und
ergeben deshalb `unbekannt` — wie im Python-Vorbild. `blocked_plan_review` (Plan-Abstimmung,
`doc/setup/host-run.md` 2d) wartet auf die Antwort des Bestellers, nicht auf den Operator: Die Art
`abstimmung_wartet` kommt beim Eintritt (auch als erster gesehener Stand), damit die 30-min-Frist nicht
still verfällt.

**Freigabe abgelaufen ohne Statuswechsel:** Ein wartender Job bleibt nach Ablauf seiner Frist
(`output.envelope.expiresAt` bzw. `output.breaker.approvalExpiresAt`) in `blocked_user_approval`. Ein
Takt in der API (alle 30 s, `unref`, nur bei Schalter `on`, immer — nicht nur bei offenem Strom, damit
das Journal auch für späteres Nachholen vollständig ist) prüft die wartenden `hermes-change`-Jobs und
schreibt je Job und abgelaufener Frist **ein** Ereignis (`status.from = status.to =
blocked_user_approval`, `arten: ["freigabe_abgelaufen"]`). Merker ist das Journal selbst: Gibt es seit
dem letzten Statuswechsel schon eines nach dieser Frist, kommt keines mehr. Eine Reaktivierung (neue
Frist) kann nach erneutem Ablauf wieder eines auslösen.

## Filter

Query-Parameter, alle optional, UND-verknüpft; je Feld kommagetrennt oder wiederholt (ODER innerhalb
des Felds; Leerzeichen um einen Wert werden entfernt, leere Werte ignoriert). Ein ungültiger Wert ergibt `400` mit dem Feldnamen (`{"message":"field job: invalid filter value","field":"job"}`).

| Parameter | wirkt auf | gültig |
|---|---|---|
| `job` | `job` | UUID |
| `operation` | `operation` | `OPERATION_PATTERN` |
| `status` | `status.to` | `[a-z_]`, bis 40 Zeichen |
| `art` | `arten` (eine genügt) | eine Art aus der Tabelle |

Die Filter wirken gleich auf Nachholen und Live. Vor allen Filtern gilt die Sichtbarkeit der Job-API:
Ein Automation-Token sieht nur Jobs in Sitzungen seines Kontos (`cockpit_sessions.owner_id`), ein
Admin alle. Ein fremder Job bleibt unsichtbar, auch wenn man nach seiner Id oder Operation filtert.

## Nachholen: Last-Event-ID und resync

- **Ohne `Last-Event-ID`:** nur neue Ereignisse. Der Server schickt gleich `retry: 3000` und die
  Kommentarzeile `: connected <höchste seq>`.
- **Mit `Last-Event-ID: <n>`** (Header, wie ihn `EventSource` beim Neuverbinden schickt, oder Query
  `lastEventId=<n>`): erst alle sichtbaren Ereignisse mit seq > n in seq-Reihenfolge, dann live — ohne
  Lücke und ohne Doppel (der Strom registriert sich vor dem Nachholen, puffert Live-Ereignisse und
  verwirft alles mit seq ≤ zuletzt gesendet). Nach dem Nachholen folgt `: connected <seq>`.
- **Zu alte oder unbekannte Id** (das Journal hat die Lücke schon gelöscht, oder die Id ist größer als
  alles Vergebene): zuerst

  ```
  id: <aktuelle seq>
  event: resync
  data: {"version":"cockpit-event/v1","kind":"resync","earliestId":<n>}
  ```

  dann live. Der Client liest den Stand der Jobs, die ihn interessieren, per `GET /api/hermes/jobs/:jobId` nach.

## Journal

Tabelle `job_events` in der SQLite-Datenbank der API (nicht flüchtig): `seq` (AUTOINCREMENT), `job_id`,
`owner_id`, `operation`, `status_from`, `status_to`, `phase`, `arten_json`, `explanation`, `plan_hash`,
`operator_link`, `instance`, `at`. Geschrieben **an einer Stelle**: `Database.createJob` und
`Database.updateJob`, in derselben Transaktion wie der Job. Ein Fehler beim Journal lässt den Job-Schreibpfad
nie scheitern (Log-Zeile ohne Inhalt). Aufbewahrung: höchstens 14 Tage und 20 000 Zeilen, gelöscht beim
Start und alle 500 Einträge.

## Strom

- Antwort `200`, `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`,
  `X-Accel-Buffering: no`, `Connection: keep-alive`, keine Kompression; erste Zeile `retry: 3000`.
- Heartbeat: Kommentarzeile `: hb <ISO-Zeit>` alle 15 s.
- Höchstdauer einer Verbindung 1 h; danach schließt der Server, der Client verbindet mit Last-Event-ID neu.
- Rückdruck: Liegt mehr als 1 MiB ungesendet im Puffer, endet die Verbindung (nie unbegrenzt puffern).
- Beim Stopp der API werden alle Ströme geschlossen.
- Verbindung auf/ab wird nicht auditiert; Tokens, Header und Query stehen in keinem Log.

## Grenzen

| Grenze | Wert | bei Überschreitung |
|---|---|---|
| gleichzeitige Ströme je Akteur (Token-Konto bzw. Admin-Sitzung) | 4 (`COCKPIT_EVENTS_MAX_PER_ACTOR`) | `429`, `Retry-After: 5`, `{"message":"too many event streams"}` |
| gleichzeitige Ströme gesamt | 32 (`COCKPIT_EVENTS_MAX_TOTAL`) | ebenso |
| neue Verbindungen je Akteur und Minute | 30 | ebenso |

Bei Überschreitung höchstens ein Audit `hermes.events.limit` je Akteur und 10 Minuten.

Ehrliche Grenzen: kein Mehrinstanz-Fan-in — je Instanz (VPS, Lab0, Box) ein eigener Strom mit eigener
seq; ein Client, der alle Instanzen beobachtet, hält je Instanz eine Verbindung und eine Last-Event-ID.
Ins Journal schreibt nur der API-Prozess selbst (er schaltet es beim Start ein); ein anderer Prozess,
der dieselbe Datenbank beschreibt, erzeugt keine Ereignisse.

## Proxy

Ohne eigene Einstellungen puffert nginx den Strom. Je Front gibt es einen eigenen Block vor `location /api/`:

```
location = /api/hermes/events {
  proxy_pass http://127.0.0.1:3001;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Connection "";
  proxy_buffering off;
  proxy_cache off;
  proxy_read_timeout 3700s;
}
```

VPS: `config/nginx.vps.conf` (im Web-Container, `Dockerfile.web`). Lab0 und Box: `site_render` in
`deploy/lab0/homeserver-cockpit-deploy.sh` (die Box nutzt dasselbe Skript). Der nächste Deploy schreibt
die Site deshalb einmal neu (mit Sicherung `*.bak-<zeit>`).

## Beispiel

```
curl -N -H "Authorization: Bearer $TOKEN" \
  "https://<cockpit>/api/hermes/events?operation=t_7bde8a77&art=freigabe_erteilt,job_fertig,job_gescheitert"

# nach einer Unterbrechung ab der letzten gesehenen id weiter:
curl -N -H "Authorization: Bearer $TOKEN" -H "Last-Event-ID: 123" "https://<cockpit>/api/hermes/events"
```

## Was nie im Strom steht

Plan, Intent, `evidence`, Manifest, Schritt-Ausgaben, Tokens, Pfade mit Geheimnissen, Entscheidungskarte
und Texte von Prüfbefunden. Vom Plan nur der Hash, den der Job schon trägt (nie neu berechnet). Die
`erklaerung` ist der erste Satz des Grundes ohne die Aufzählung hinter einem Doppelpunkt (dort stehen
beim Türsteher die Befundtitel), geschwärzt und gekürzt. Der Test schickt einen Job mit Geheimnis-Marker in
Plan, Intent, evidence, Manifest, Karte, Befund und im Grund durch den Strom; der Marker erscheint nirgends.

## Lastprobe

`node test/events-load-probe.mjs [--actors 4] [--streams 4] [--rate 20] [--duration 30]` (nach `npm run build`)
startet die gebaute API mit in-memory-DB und Schalter `on` in einem Kindprozess, öffnet actors × streams
Ströme, lässt rate Statuswechsel je Sekunde schreiben und gibt CPU-Zeit und RSS des API-Prozesses
vorher/nachher sowie die Latenz Wechsel → Ereignis (p50/p95/max) als JSON aus. Nicht Teil von `npm test`.
