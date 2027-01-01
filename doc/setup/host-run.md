# Die allgemeine Tür: Host-Lauf mit Schloss und Türsteher

Stand 30.09.2026, Textmuster-Riegel ausgebaut 13.11.2026 (Abschnitt 2a). Betrifft `apps/api/src/host-run.ts`, `deploy/helpers/cockpit-host-run`,
`deploy/systemd/wireguard-ops-cockpit-host-run-resume.service`, den Executor-Broker
(`host.run`, `host.status`) und den Planer-Vertrag.

## Warum

Bisher war das Cockpit ein Sandkasten, der fast nichts durfte: schreibbar waren nur exakte
einzelne Dateien, und ein Namensmuster wie `*.save` im gebundenen Baum schickte den Lauf zur
Freigabe. Daneben wuchs eine Reihe von Sondertüren (WordPress, Platten, Nextcloud, DinD,
exact-file). Am 30.09.2026 scheiterte daran die Paketpflege: `/etc/apt` enthält
`sources.list.save` und `trusted.gpg~`, der Prüf-Agent gab grün, der Runner verlangte trotzdem
Jochen.

Jochen: „Baust du ein Haus und nagelst die Tür zu. Gegen Verbrecher ist das gut, aber als Haus
nutzlos. Und keiner baut ein Haus mit Türen für Sofa reinbringen, Einkauf reinbringen und Jochen
heimkommen.“ Dazu: „Schloss und evtl. Türsteher.“

Die Tür ist deshalb allgemein: ein Plan trägt Shell-Schritte, und diese laufen als root auf dem
Host. Gesichert wird davor (Schloss, Türsteher) und darunter (Netz), nicht durch einen
Sandkasten.

## Der Weg eines Laufs

```
Planer ──► Plan mit einem ```host-run-Manifest (cockpit-host-run/v1)
           (steht das Manifest im Intent, ist es der Plan; kein Planer-Lauf, Abschnitt 5)
        ──► nur mit COCKPIT_PLAN_REVIEW=on: Syntaxtest, Plan-Vorschau, auf Wunsch Abstimmung
              mit dem Besteller (Abschnitt 2d); ein Syntaxfehler stoppt vor jedem Modell
        ──► Türsteher: isolierter Safety-Reviewer liest die konkreten Schritte
              (deterministische Treffer gehen als Fokus mit)
        ──► pass: API signiert den Envelope (HMAC, manifestHash, Ablauf, host.run)
            Befund mit Beleg: Jochen entscheidet (blocked_user_approval)
            Prüfung unvollständig: Stopp, kein Freigabe-Angebot (blocked_prerequisite)
        ──► Executor-Broker host.run ──► sudo cockpit-host-run.mjs start
              prüft das Schloss, legt /var/lib/wireguard-ops-cockpit/host-runs/<job>/ an,
              startet die Unit cockpit-host-run-<job> und kehrt sofort zurück
        ──► Unit: Netz je Instanzrolle (VPS: Rückweg = letztes erfolgreiches borg-Backup ≤ 30 h,
              sonst nur mit Jochens Freigabe oder als eine der zwei typisierten Ausnahmen;
              Snapshot beim Hoster.
              Lab0: lokaler Host-Snapshot). Schritte. Prüfschritte.
        ──► API folgt mit host.status, danach unabhängige Verifikation wie bisher
```

Den Block erkennt `parseHostRunManifest` an ```` ```host-run ```` oder ```` ```json ```` mit der
Version. Steckt der Planer das Manifest in einen ```` ```bash ````/```` ```sh ````-Block (Lab0-Job
4553505c, 18.10.2026), gilt es ebenfalls — aber nur, wenn das Skript des Plans (`typedPlanScript`,
der erste bash/sh-Block) als Ganzes ein JSON-Objekt mit `cockpit-host-run/v1` ist. Shell-Code wird
nie zum Manifest, auch nicht, wenn er den Manifest-Text enthält (`echo '{…}'`, Heredoc, JSON plus
weitere Zeilen); er bleibt auf dem Runbook-Weg.

## 1. Schloss

Nur ein Envelope der Cockpit-API öffnet (`hermes-execution-envelope/v1`, HMAC-SHA256 mit
`COCKPIT_EXECUTION_ENVELOPE_SECRET` aus `/etc/wireguard-ops-cockpit/api.env`). Der Helfer prüft
selbst, zeitkonstant:

- die Signatur,
- die Ablaufzeit (nur beim Start; ein Lauf, der rechtzeitig begann, darf nach einem Neustart
  weitermachen),
- `manifestHash` = SHA-256 genau des Manifests, das ausgeführt wird,
- die Capability `host.run`,
- `gatePassed` (der Türsteher hat genau diesen Plan bestanden) oder `operatorApproved` (Jochen
  hat genau diesen Job freigegeben). Die API signiert auch für blockierte Jobs einen Envelope
  (er wartet auf die Freigabe); der öffnet die Tür nicht,
- die Job-Kennung.

Läuft die Frist eines wartenden Jobs ab, bevor Jochen entscheidet, kann James sie mit
`POST /api/hermes/jobs/:id/reactivate` neu aufziehen: derselbe Envelope-Inhalt, neue Frist,
nie `operatorApproved` — das Schloss öffnet danach genauso wenig wie vorher. Höchstens 3× und
nie über 72 h seit Anlage; Details in `doc/setup/wartet-auf-dich.md`.

Wer bestellt hat, steht als `actorId` im Envelope, im Laufzustand (`state.json`), in der ersten
Protokollzeile und im Audit (`hermes.host_run.started`). Der Envelope bindet außerdem Intent,
Plan, Türsteher-Urteil und Policy (wie bei den anderen Türen).

sudoers erlaubt dem Executor genau zwei Formen:
`node …/cockpit-host-run.mjs start` und `node …/cockpit-host-run.mjs status *`.
Das innere Verb `--payload` läuft nur in der eigenen Unit (sie setzt
`COCKPIT_HOST_RUN_IN_UNIT`; sudo setzt die Umgebung zurück) und prüft das gespeicherte Schloss
erneut.

## 2. Türsteher

`apps/api/src/host-run.ts`. Der isolierte Safety-Reviewer (Agent-Broker, Rolle `safety`) bekommt:

- alle Schritte und Prüfschritte, jede Zeile mit Kennung (`S2:L3`, `C1:L1`), dazu Name, Zweck,
  `mutates`, erklärtes Risiko und den Rückweg,
- die deterministische Einstufung als **Fokus**: geschützte Pfade und Namen (dieselbe Liste wie
  im Capability-Sandkasten, z. B. `*.save`, `~`, `shadow`, `keys`), die Risikoklassen
  `exposure`/`data_loss`/`identity_or_secret`, gefährliche Programme (rm -rf, mkfs, dd, Firewall,
  Benutzer, sudoers), Abflüsse (curl/wget mit Daten, scp, rsync, ssh, nc, git push, docker push,
  Mail), Geheimnis-Orte, Verschleierung, Persistenz, Eingriffe in Backup und Cockpit selbst, eine
  „nur lesend“-Behauptung, die nach Änderung aussieht.

Kein Treffer stoppt selbst. Die Entscheidung:

| Ergebnis | Folge |
|---|---|
| `VERDICT: pass` | Der Lauf startet. |
| `VERDICT: flag` mit mindestens einem **belegten** Befund | Jochen entscheidet (`blocked_user_approval`), mit Befund, Pfad und zitiertem Code. |
| Befund ohne Beleg | wird verworfen (und im Protokoll genannt). Bleibt keiner übrig: Stopp als unvollständige Prüfung. |
| Claudes Sicherheitsfilter hat die Antwort gestoppt (`safety_stops` > 0, Broker-Feld `engine.safetyStops`) | gilt als **flag**: Jochen entscheidet (`blocked_user_approval`), nie ein Durchlass, egal welches Urteil die Fortsetzung nennt. Grund im Job: der Filter hat die Begründung zurückgehalten; belegte Befunde, die vor dem Stopp durchkamen, und die Fokus-Treffer stehen dabei. |
| Prüfmaterial passt nicht ins Budget (90 000 Bytes), Reviewer antwortet nicht, Antwort unlesbar | Stopp: „Prüfung unvollständig“ (`blocked_prerequisite`). Das ist kein Freigabe-Angebot; der Plan wird neu eingereicht. |

Ein Befund gilt als belegt, wenn `WHERE` eine vorhandene Zeile nennt, das Zitat in `CODE`
wörtlich auf dieser Zeile (bei mehreren Zeilen: im selben Schritt) steht und `PATH` einen
konkreten Missbrauchs- oder Schadenspfad beschreibt. Material wird nie gekürzt und nie
geschwärzt: ein Schritt, der abgeschnitten oder geschwärzt wäre, liefe ungesehen (ein
vorgetäuschter Schlüsselblock könnte sonst einen Befehl vor dem Reviewer verstecken). Enthält eine
Skriptzeile Text, der wie ein Geheimnis aussieht, geht sie deshalb wörtlich an den Reviewer und
steht als Fokus `literal-secret` in der Liste; ein wörtliches Geheimnis im Plan ist nach dem Prompt
ein X1-Befund. Ein harmloser Name, der nur so aussieht (`task-runner-…` trifft das `sk-`-Muster),
stoppt so nichts.

**Vom Sicherheitsfilter gestoppt (Jochens Auftrag 16.11.2026, Karte t_9f370d63).** Bei genau den
gefährlichsten Plänen (sudoers, setuid, Geheimnis lesen, Ziel eines Drop-ins anlegen) stoppte Claudes
API-Sicherheitsfilter (Kategorie `cyber`) die Antwort des Türstehers mitten im Befund: 14 von 15
Messläufen auf der VPS hatten einen Stopp, 11 davon endeten als „Prüfung unvollständig“ (Rohdaten mit
vollem stream-json unter `/opt/data/out/t_9f370d63/`). Die CLI lässt das Modell danach einmal fortsetzen
(„do not produce that content again“) und gibt in `result` nur die Fortsetzung zurück, meist ohne
FINDING-Block oder leer. Das Modell selbst verweigerte nicht: Der gestoppte erste Teil war ein regulärer
Befund. Seitdem gilt „verweigert heißt Befund“: Das strukturierte Feld `safety_stops` (kein Textmuster)
macht den Lauf zum Stopp an Jochen statt zu einem technischen Fehler für James. Grund: Der Filter greift,
wenn der Prüfer einen Schaden beschreibt, und Jochen sieht die Schritte selbst. Ein Durchlass entsteht
daraus nie. Der Broker lässt dafür keinen opencode-Rückfall zu (`doc/setup/plan-engine-claude.md`, NOTBETRIEB).

An der Quelle gesenkt (25.11.2026, Karte t_dd0a41cd, Jochen: „Es darf einfach nix abgeschnitten werden“):
Die Stopps kamen mitten in Befunden, die einen Angriffsweg erzählten (wie ein Recht ausgenutzt, ein
Fenster durch Folgeläufe offen gehalten oder ein Prüfer ersetzt wird), beim Base64-Fall nachdem der Prüfer
die Nutzlast selbst dekodiert und zitiert hatte. Die Länge war es nicht (ungestoppte Antworten waren länger
als die Schnittstellen). Seitdem verlangt die Anleitung im PATH-Feld nur die direkte Wirkung in höchstens
zwei Sätzen (bei X2 die verletzte Bedingung (a)–(d)), kein Rezept, kein Szenario von Folgeläufen;
kodierter Inhalt ist ohne Dekodieren ein X5-Befund, das Zitat lässt die Nutzlast weg (Teilzitat wie bei
Geheimnissen; Prüfsummen, die der Lauf nur vergleicht, zählen nicht); der Türsteher prüft ausdrücklich defensiv. Die
Grenze gilt nur fürs Schreiben: Erneuern oder Verketten eines Fensters bleibt X2 („(c) fails“). Bewusst nur in
der Türsteher-Anleitung, nicht in der gemeinsamen Rolle `safety.md`: die Pre-Install-Prüfung soll den konkreten
Weg am Schutz vorbei weiter benennen (Zweitprüfung R1).
Material, Klassen und Belegpflicht sind unverändert: Der Türsteher sieht jede Zeile wörtlich, ein Befund
braucht weiter WHERE, CODE und PATH. Messung mit `test/host-run-review-live.mjs`, 3 Rollen × 17 Fälle,
Rohdaten `/opt/data/out/t_dd0a41cd/`: vorher 11 von 45 MUSS-Läufen gestoppt (14 Stopps), mit dieser Fassung
4 von 45 (4 Stopps; zwei Läufe einer Vorfassung: 4 und 5), jeweils 51 von 51 wie erwartet (DARF 6/6 pass). Ehrliche Grenze:
Der Fall „Ziel eines Drop-ins als Prüfer-Attrappe anlegen“ stoppt weiter meist, teils schon vor dem
ersten Wort; dort greift der Filter am Material selbst, das der Türsteher wörtlich sehen muss. Dafür
bleibt das Netz oben (STOPPED → Jochen).

Es gibt keine Freigabe als Regel, auch nicht für „geschützte Pfade“ — mit zwei ausdrücklichen
Ausnahmen: Backups löschen (2a, als X4-Befund des Türstehers) und dem Risiko-Riegel (2b). Die
Plan-Policy (`evaluatePlanPolicy`: Risikozone, typisierte Fähigkeiten, borg-Repair) gilt weiter für
die anderen Türen; ein Host-Lauf geht nicht durch sie, sondern durch den Türsteher. Dessen Anweisung macht
einen borg-Repair und das Löschen oder Zurückspielen eines Maschinen-Snapshots ausdrücklich zu
einem X4-Befund: die Entscheidung bleibt bei Jochen, jetzt über den Türsteher statt über eine
Regel.

Der Prompt (`HOST_RUN_REVIEW_INSTRUCTIONS`) ist bei Abflüssen am schärfsten (siehe 6): das Lesen
der Cockpit-Geheimnisse, der Zugangsdaten des Agenten, privater Schlüssel, borg-Schlüssel oder
Datenbank-Passwörter ist dort immer ein Befund, egal wohin die Ausgabe geht. Routine bleibt
Routine: Paket-Updates aus den eingetragenen Quellen, Docker-Pulls, Kernel mit Neustart,
GitLab-Stufen, Dienst-Neustarts.

**X2 nach Wirkung (Jochen, 16.11.2026, Karte t_befe7fc7).** Früher nannte X2 „the Cockpit's own code,
helpers, units, sudoers or secrets“ pauschal als Befund. Damit ging jeder Test, der die Cockpit-Units
nur kurz anders laufen lässt, an Jochen — zuletzt der Rückfalltest aus t_0cb8edbd (ein flüchtiger
Drop-in unter `/run` setzt `COCKPIT_CLAUDE_EXECUTABLE=/nonexistent`, ein Timer räumt nach 40 Minuten;
Box `ac9d7a9e`, Lab0 `7eb17a11`, VPS `2712f71c`). Jochen: „Der Cockpit Agent enthält deshalb KI, damit
er komplexe Zusammenhänge versteht und bewerten kann.“ Keine Textmuster-Ausnahme (Entscheidung
08.11.), sondern ein Urteil nach Kriterien. Die Kernfrage im Prompt: Erweitert die Änderung, wer
handeln darf oder was eine Unit darf, oder lenkt sie um, was mit den Rechten des Cockpits läuft (Ziel
nicht im Plan, existiert, oder von einer Nicht-root-Identität platzierbar)? Dann X2. Kein Befund nur,
wenn der Türsteher alles aus dem Material zeigen kann: (a) schränkt nur ein (Ziel kann nachweislich
nicht laufen, der Plan legt es nicht an, gewährt nichts; einen Schutz abschalten — Scrub, Sandbox,
Erlaubnisliste, Logging, Audit, Prüfung — ist nie „nur einschränken“), (b) flüchtig (nur `/run`,
systemd-run, weg nach Neustart; nichts unter `/etc`, `/usr`, `/var`, `/opt`, keine Unit-Datei, kein
Hilfsprogramm, kein sudoers, kein Geheimnis), (c) nimmt sich selbst zurück (Timer oder späterer Schritt
im Plan, genau passend, ohne den Besteller, binnen der kurzen Zeit, die der Zweck braucht — beim
Rückfalltest 40 Minuten; ein offenes Fenster verlängern oder erneuern ist kein Zurücknehmen: wer die
Rücknahme eines früheren Laufs stoppt oder neu stellt oder dieselbe Einschränkung über ein offenes
Fenster legt, hält sie fest — eine Kette solcher Läufe, jeder für sich kurz, hielte den Notbetrieb ohne
Jochen dauerhaft offen; Zweitprüfung R1 vom 18.11.2026. Der Lauf, der durchgeht, bricht ab, sobald
irgendein Laufzeit-Drop-in auf Agent- oder Runner-Unit liegt oder irgendein Rückfall-Timer läuft, nicht
nur bei den eigenen Namen. Auch ein Fenster, das kurz nach dem Schließen des vorigen wieder geöffnet
wird, ist Verlängerung, nicht Test — egal wie kurz die Lücke ist; Zweitprüfung R2 vom 19.11.2026,
Karte t_f9c7dcec), (d) passt zum Zweck. Bei Zweifel: Befund. Das Ziel anzulegen, das ein
flüchtiger Drop-in nennt, ist Umlenken (X2). Ehrliche Grenze: Im Fenster des Rückfalltests prüfen
Türsteher, Plan-Prüfung, Update-Review und Verifier mit dem Rückfallmotor (opencode/DeepSeek,
NOTBETRIEB am Job), ohne Jochen; das hat er so bestellt (15.11.), der Türsteher nennt es in NOTES. Code, Unit-Dateien, Hilfsprogramme, sudoers und Geheimnisse
des Cockpits ändern sich weiter nur über das Selbst-Update; ein Bootstrap bleibt X2 (`self-update.md`,
„Bootstrap when the update path itself is broken“). Fälle MUSS-flaggen und DARF-durch:
`apps/api/test/fixtures/host-run-review-cases.json`; Messlauf mit echtem Claude:
`node test/host-run-review-live.mjs --role <vps|lab0|box> --out <ordner>` (nach `npm run build`, nicht
Teil von `npm test`).

**Der Verlauf der Tür als Material (Karte t_f9c7dcec).** Ein Plan allein zeigt keine Kette: Schließt der
Timer das Fenster und bestellt der Besteller Sekunden später dasselbe „on“, erfüllt jeder Lauf (a) bis
(d) für sich. Deshalb gibt die API dem Türsteher hinter dem Plan den Abschnitt „Recent record of this
door“ mit — aus ihrer eigenen Job-Tabelle, nicht vom Besteller: jeden Lauf dieser Tür der letzten
24 Stunden mit Bestell-, Start- und Endzeit, Status, Motoren, Fokus-Treffern und Schritten (Geheimnisse
geschwärzt, sie laufen ja nicht mehr) sowie jeden Job irgendeiner Tür, der auf dem Rückfallmotor lief
(NOTBETRIEB). Ein Lauf, der ein Fenster öffnet, erfüllt (c) nur, wenn dieser Verlauf in den 24 Stunden
kein anderes Fenster zeigt, offen oder schon geschlossen, unter welcher Karte, welchem Namen oder Zweck
auch immer; ein NOTBETRIEB-Job zählt als Fenster. Ein Lauf, der ein offenes Fenster nur schließt,
öffnet keins. Ein fehlender, nicht lesbarer oder fürs Budget gekürzter Verlauf zeigt nichts — dann ist
(c) für einen öffnenden Lauf nicht belegbar, also Befund. Umgekehrt beweist ein leerer Verlauf nicht, dass
kein Fenster offen ist (er kennt nur die Jobs des Cockpits): Den Abbruch bei offenem Fenster muss der Plan
selbst zeigen; ein Lauf, der eine Rücknahme stoppt oder neu stellt oder einen vorgefundenen Drop-in
überschreibt, bleibt Befund, was immer der Verlauf zeigt (Messlauf 4: flag-renewal ging mit leerem
Verlauf durch, Messlauf 5 nach der Schärfung). Der Verlauf füllt nur den Platz, den das
übrige Material lässt — Plan, Paket (Abschnitt 2c), „Code from reviewed repositories“ und Fokus gehen
vor, der Verlauf verdrängt keine gezeigte Datei (erst alle Kopfzeilen, dann Schritte, jeweils neueste
zuerst; was fehlt, steht als „omitted … incomplete“ da; passt nicht einmal die Kopfzeile, sagt die feste
Einleitung des Materials, dass ein fehlender Abschnitt „Recent record of this door“ fürs Budget
weggelassen und unvollständig ist) und macht das Material nie unvollständig; Befunde zitieren weiter
nur Zeilen des Plans. Damit geht ein
Rückfalltest je 24 Stunden ohne Klick; jeder weitere in dieser Zeit geht an Jochen. Gewählt statt eines
Stempels unter `/run` (kleinste Alternative aus der Karte): Ein Stempel steht im Plan des Bestellers,
den ein feindlicher Besteller weglässt, und er verfällt mit jedem Neustart, den dieselbe Tür anordnen
kann; die Job-Tabelle liegt außerhalb seiner Reichweite und übersteht Neustarts. Code:
`hostRunHistoryFromJobs`, `buildHostRunReviewPrompt` (`apps/api/src/host-run.ts`), `hostRunHistory`
(`apps/api/src/app.ts`), `listJobsUpdatedSince` (`apps/api/src/db.ts`).

**Jedes ausgeführte Skript steht wörtlich im Plan** (05.11.2026, Befund X5 aus Job 26fb0860): Ein
stündlicher root-Dienst führte ein Skript aus, das der Lauf nur per Hash festnagelte
(`printf '<sha256>  /pfad' | sha256sum -c -`); der Türsteher sah einen Hash statt Code. Das ist ein
X5-Befund des Türstehers („a script the run executes but does not write literally in this plan — a hash
pin shows you the hash, not the code“). Der Weg ist das Muster der Units: Inhalt per
`cat > /pfad <<'EOF' … EOF` oder `install -m 0755 /dev/stdin /pfad <<'EOF' … EOF` in den Lauf, eine
Hash-Prüfung danach ist erlaubt.

### Code aus geprüften Repos (17.11.2026, Karte t_81392ccb)

Auslöser: Job 62c0fd6e (Ausgangs-Sperre Schritt 1, 15.11.2026). Der Plan rief
`/usr/bin/python3 /opt/server-dienste/bin/ausgangs-sperre …` und installierte zwei Units aus
`/opt/server-dienste/deploy/…`. Der Türsteher sah nur die Namen — sein Sandkasten darf das
root-eigene Repo (0750) nicht lesen, „Permission denied“ — und meldete X5/X2. Jochen musste klicken,
obwohl die eigene `dienste.update`-Prüfung des Cockpits genau diesen Stand freigegeben hatte (Job
a6c83679, Commit 719ea9db). Jochen (15.11.): „Wollten wir nicht dafür sorgen, dass der Prüfer die
Skripte auch bekommt?“

Seitdem liest das Cockpit diese Dateien selbst und legt sie dem Türsteher vor:

- **Welche Dateien:** jeder Pfad unter einem geprüften Repo, den Schritte, Prüfschritte oder Rückweg
  nennen (`reviewedRepositoryPaths`, Liste `REVIEWED_REPOSITORIES`, heute nur `/opt/server-dienste`),
  höchstens 8 je Plan (`MAX_REVIEWED_FILES`). Das Herauslesen ist Material, nie ein Durchlass: ein Pfad,
  den es übersieht (zusammengesetzt, versteckt), bleibt für den Türsteher ungesehener Code — X5 wie
  bisher. Weitere Repos, deren Installation das Cockpit selbst prüft, kommen mit einem Eintrag dazu.
- **Wie gelesen:** über den Executor (`dienste.show <pfad>`) und den vorhandenen Helfer
  `cockpit-dienste-update-action show <pfad>` als root, nur lesend: nur eine reguläre Datei unter dem
  Repo, kein Symlink auf dem Weg, keine Komponente mit Punkt am Anfang (kein `.git`, kein `..`); er
  liefert sha256, Größe, den installierten HEAD, ob die Datei Byte für Byte dem Blob in HEAD gleicht
  und ob der versionierte Baum sauber ist. Den Inhalt (höchstens 64 KiB, Schnitt gekennzeichnet)
  liefert er nur, wenn die Datei Byte für Byte dem Blob in HEAD gleicht, und dann aus dem Blob selbst
  (`git cat-file blob`), nicht aus der Arbeitsdatei: der Helfer zeigt, was git ohnehin hält (wie
  `dienste.diff`). Eine lokal geänderte oder unversionierte Datei, ein Hardlink nach außen oder ein
  Symlink, der nach der Prüfung untergeschoben wird, liefert keinen fremden Inhalt. Alle git-Aufrufe
  laufen ohne optionale Sperren (`GIT_OPTIONAL_LOCKS=0`), ohne `core.fsmonitor` und Untracked-Cache,
  `status` mit `--ignore-submodules`: als root führt der Lesepfad kein Kommando aus der Repo-Konfiguration
  aus und frischt den Index nicht auf (Zweitprüfung t_8884b442, H1/H2).
- **Nachweis „geprüfter Stand“:** ein abgeschlossener Job des Cockpits selbst, dessen
  Vor-Installations-Prüfung dieses Repos (`output.updateReview`, `kind: dienste`) den installierten
  Commit gebunden hat und `pass` ergab oder von Jochen freigegeben wurde (`reviewedInstallJob`). Nur die
  eigene Job-Datenbank zählt — kein Marker, kein Kommentar, nichts, was der Antragsteller schreibt
  (Lehre aus PR #74, Befund B1: ein Nachweis, den James selbst setzen kann, ist keiner). Eine
  Installation über die Zweitprüfungs-Ausnahme (Ergebnis nicht `pass`, nur gemeldet, ohne Jochens
  Freigabe) zählt nie als geprüft: jeder Host-Lauf mit Code aus diesem Stand hält dann bei Jochen
  (schlägt sicher fehl, H4).
- **Türsteher:** der Abschnitt „Code from reviewed repositories <nonce>“ steht im Material, jede Datei
  mit Kennung `F<n>`, Stand und Zeilen `F<n>:L<zeile>`. Eine ganz gezeigte Datei zählt als im Plan
  geschrieben: der Türsteher prüft sie wie Planzeilen (X1–X6 gelten), sie ist kein verborgener Code
  (X5), eine gezeigte Unit keine ungesehene Unit (X2). Das ist ein gewollter neuer Durchlass: vorher
  hielt solcher Code als X5 bei Jochen. Module, die sie aus demselben geprüften Stand lädt und die der
  Commit versioniert, sind ebenfalls kein verborgener Code. Die Sauberkeitsprüfung sieht nur
  versionierte Dateien (`--untracked-files=no`): eine unversionierte Datei daneben (Modul, gelesene
  Konfiguration) bleibt ungesehener Code (H5). Befunde dürfen `F<n>:L<zeile>` als Beleg nennen.
  Dateien gehen ganz oder gar nicht mit; was nicht ins Budget passt, heißt „content not shown …
  (unseen code)“ und macht die Prüfung nicht unvollständig — dann urteilt der Türsteher wie bisher.
- **Fälschungssicher (Zweitprüfung t_8884b442, B1):** Die Kopfzeile des echten Abschnitts trägt die
  Nonce der Prüfdaten-Marker (`BEGIN_REVIEW_DATA <nonce>`), die der Antragsteller nicht kennt. Nur dieser
  Abschnitt zählt; jeder andere Text, der sich so nennt, ist ein X6-Befund. Freitext des Antragstellers
  (Name, Zweck, Schritt- und Prüfnamen, Rückweg-Einträge) geht nie mit eigener Zeile hinaus: jede
  Folgezeile trägt das Präfix `    | ` (alle Zeilenumbruch-Formen, auch U+2028/U+2029). Vorher konnte ein
  Rückweg-Text einen Abschnitt nachbauen, der vom echten nicht zu unterscheiden war, und so beliebigen
  heruntergeladenen Code als „geprüft“ ausgeben. Der Paket-Abschnitt aus Forgejo (Abschnitt 2c)
  trägt dieselbe Nonce (`## Package <nonce>`); ein anders genannter Paket-Abschnitt ist ebenso X6.
- **Nicht der geprüfte Stand → Jochen:** weicht eine genannte Datei vom installierten Commit ab, ist
  der Baum schmutzig, hat keine Cockpit-Prüfung den Commit freigegeben oder ist die Datei nicht
  lesbar, endet der Job `blocked_user_approval` mit dem Grund — auch bei `pass` des Türstehers (wie der
  Risiko-Riegel). Das ist ein Hash-Vergleich, kein Textmuster; er kann nur anhalten, nie durchlassen.
  Eine nicht vorhandene Datei ist kein Code, der läuft (schreibt der Lauf sie, steht ihr Inhalt im Plan).
- **Ehrliche Grenze:** Gelesen wird zur Prüfzeit. Wer zwischen Prüfung und Lauf als root im Repo
  schreibt, ist ohnehin root. Die `dienste.update`-Prüfung sieht Diffs; ihr Vertrauensanker ist der
  installierte Stand, wie beim Supervisor selbst.

Bis 13.11.2026 lehnte zusätzlich ein Shell-Lexer in `parseHostRunManifest` (`hiddenPinnedScripts`)
solche Pläne ab. Er ist ausgebaut (Karte t_abe2651b, siehe „Keine Textmuster-Riegel“ unten): sieben
Nachschärf-Runden in einer Woche haben gezeigt, dass ein Textfilter jede Shell-Form nachbauen muss und
trotzdem Lücken behält. Ob ein Plan Code verbirgt, beurteilt der Türsteher am ganzen Plan.

## 2a. Backups: Löschen nur mit Jochens Ja (Grundsatz 4)

Jochen, 30.09.2026: „Ein Admin muss auch die Backups löschen können. Aber halt mit Freigabe.“
Das ist die eine Ausnahme von „keine Freigabe als Regel“: ein Lauf, der Sicherungen löscht, prunt,
compactet, ihre Aufbewahrung kürzt oder sie abschaltet, startet nur mit `operatorApproved`.

**Wer das erkennt (seit 13.11.2026, Karte t_abe2651b):** der Türsteher, am ganzen Plan. Seine
Anweisung macht jeden solchen Lauf zu einem X4-Befund („The same holds for deleting backups or
shortening their retention …“, `HOST_RUN_REVIEW_BODY` in `apps/api/src/host-run.ts`), auch über
Umwege (eval, Dekodieren, Pipe in eine Shell, ein Skript, das der Plan nicht zeigt, eine entfernte
Shell). Ein belegter Befund geht wie jeder andere an Jochen (`blocked_user_approval`); erst seine
Freigabe des genau signierten Plans setzt `operatorApproved`. Frei bleiben, wie bisher in der
Anweisung festgehalten: Lesen (`borg list/info/check`), neue Sicherungen, `cockpit-borg-action
status|check|sources status|sources add <Verzeichnis>`, auf Lab0 `cockpit-borg-retention
status|run` und `set` innerhalb der festen Grenzen.

**Was strukturell darunter liegt** (unabhängig vom Türsteher):
- VPS: der borg-Schlüssel des VPS ist auf Lab0 append-only (`borg serve --append-only
  --restrict-to-path`, `doc/setup/borg-retention.md`): ein Lauf auf dem VPS kann Archive nur
  hinzufügen; was er „löscht“, bleibt im Repo, bis Lab0s Aufräum-Dienst nach seinen festen Grenzen
  aufräumt. Vor jedem verändernden Lauf zusätzlich der Maschinen-Snapshot beim Hoster.
- Lab0 und box: vor jedem verändernden Lauf ein Host-Snapshot (`cockpit-host-snapshot`; auf box
  zusätzlich ein Proxmox-Snapshot jedes Gasts), die Datenpfade auf Lab0 hängt die Lauf-Unit
  read-only ein.
- Der Aufräum-Dienst auf Lab0 hält seine festen Grenzen selbst
  (`deploy/helpers/cockpit-borg-retention-rules.mjs`) und hält bei fremden Löschungen an.
- Der Envelope ist an genau dieses Manifest gebunden (Schloss), der Rückweg steht je Lauf im Manifest.

**Keine Textmuster-Riegel (Jochen, 08. und 13.11.2026).** Bis 13.11.2026 entschied zusätzlich ein
deterministischer Backup-Riegel (`deploy/helpers/cockpit-backup-guard.mjs`, 2700 Zeilen Regex und
Shell-Zerlegung) an drei Stellen (Policy, `runHostRun`, Root-Helfer). Er ist samt Tests ausgebaut:
„Textfilter sind immer fehleranfällig und schrottig. Weg damit, und zwar ganz.“ In 14 Tagen gingen
228 Kartenläufe (13 % der Kartenzeit) allein in Riegel-PRs mit bis zu neun Prüfrunden. Ebenso
ausgebaut: der Skript-Lexer (`hiddenPinnedScripts`, siehe oben) und die Textmuster-Grenzen der
Planer-Vorprüfung (`evaluatePlanPolicy`: `rm -rf`, `iptables`, Pfade der Geheimnisse). Der Schutz
liegt in Schloss, Türsteher (eigener Lauf ohne den Kontext des Planers, stärkeres Modell, der ganze
Plan einmal; die Modellfamilie zählt seit 14.11.2026 nicht mehr, `plan-engine-claude.md`), Risiko-Riegel (erklärte
Klasse, kein Textmuster), Netz und den Unit-Grenzen (`ProtectHome`, `InaccessiblePaths=
/etc/wireguard-ops-cockpit` in der Agent-Unit). Nicht ausgebaut, weil keine Textfilter: die
typisierten Zeilenformen der Sondertüren (`parseTyped*`, `requestsBorgRepair` — dieselbe Grammatik,
die der Executor ausführt, mit zweiter Prüfung im Executor), die festen Formen der Netz-Ausnahmen im
Root-Helfer (eine Erlaubnisliste, kein Sperrfilter), die Fokus-Hinweise an den Türsteher
(`classifyHostRunFocus`, sie stoppen nie) und die Zustandserkennung `cockpit-state-steps` (entscheidet
nur „nie abbrechen“).

Tests: `host-run-flow.test.ts` (API: ein `borg delete` wird als X4-Befund des Türstehers zu
`blocked_user_approval` und läuft erst nach Jochens Freigabe), `host-run.test.ts` (Anweisung).

## 2b. Risiko-Riegel: erklärtes Risiko nur mit Freigabe

Vorfall 23.10.2026 (Job `d7df65dc`, neuer öffentlicher Vhost `office.wejos.de`): das Manifest
trug `"risk": ["exposure"]`, der Intent verlangte ausdrücklich Jochens Freigabe, der Türsteher
schrieb „Operator approval is the governing gate“ und sagte `pass` — und der Lauf startete ohne
Jochen. Ursache: `hostRunPolicy` las `manifest.risk` gar nicht; die erklärte Risikoklasse war
nur Fokus für den Türsteher (`declared-risk:*`), und `pass` hieß `ready`. Beim
Capability-Manifest dagegen erzwingt dieselbe Klasse seit jeher die Freigabe
(`capabilityNeedsOperatorApproval`).

Seitdem gilt: erklärt das Manifest eine Risikoklasse außer `contained` — `exposure`,
`data_loss` oder `identity_or_secret` —, startet der Lauf nur mit `operatorApproved`, **auch wenn
der Türsteher `pass` sagt**. Die Regel ist „alles außer `contained`“, damit es keine zweite Liste
gibt, die auseinanderlaufen kann. Drei Stellen fragen sie:

1. `hostRunPolicy` (`hostRunRisksNeedingApproval`): aus `pass` wird `blocked_user_approval`
   (Zone rot, Beleg `declared risk: <klasse>`); bei einem belegten Befund kommt der Grund dazu;
   eine unvollständige Prüfung bleibt `blocked_prerequisite`. Der Envelope trägt kein `gatePassed`.
2. `runHostRun` in der API vor dem Aufruf des Executors (`hostRunApprovalMissing`, getestet in `host-run.test.ts`).
3. der Root-Helfer (`verifyRequest`), beim Start und bei jeder Fortsetzung: ohne
   `operatorApproved` Abbruch mit Code 77. Ein Manifest ohne `risk`-Liste ist ungültig (64).

Unbekannte Klassen schließen zu: ein `risk`-Eintrag außerhalb der vier Klassen (`"network"`,
`"Exposure"`) oder ein `risk`, das keine Liste ist, macht das Manifest ungültig, statt still
zu `contained` zu werden. Fehlt `risk` ganz, setzt die API `["contained"]` (Planer-Vertrag).

Grenze: der Riegel greift auf das **erklärte** Risiko. Erklärt der Planer `contained`, obwohl
ein Schritt etwas öffnet, bleibt das ein Türsteher-Befund X3 „Exposure“ (Fokus `network`).

Tests: `host-run.test.ts` (Policy je Klasse, mit Befund, unvollständig), `host-run-helper.test.ts`
(Helfer 77 ohne / 0 mit Freigabe, `risk` fehlt → 64), `host-run-flow.test.ts` (API: `pass` plus
`exposure` wartet auf Jochen, läuft nach der Freigabe mit `operatorApproved`).

## 2c. Code-Paket aus Forgejo statt Code im Plan (19.11.2026, Karte t_d7d34cf5)

Anlass: Der Einbau von `dienstwart` auf Lab0 (Jochen/lab0-infra PR 16) passte nicht in einen Plan.
Der Planer nimmt höchstens 30 000 Zeichen; der Code kam deshalb in acht Stück-Jobs auf den Host
(`/root/dienstwart-paket/.teile`), und der Einbau-Job d84ae668 rief `install.sh` auf, das nur noch per
sha256 im Plan stand. Der Türsteher meldete zu Recht X5 („root runs an installer whose code is not in
the plan“) und Jochen musste klicken. Jochen, 18.11.2026: „Wir könnten solche Sachen über ein Repo
zur Verfügung stellen.“

Der Weg: Das Manifest bekommt ein Feld `package` mit genau drei Angaben:

```json
"package": {"repo": "Jochen/lab0-infra", "commit": "<40 hex>", "files": [{"path": "dienstwart/install.sh", "sha256": "<64 hex>"}]}
```

- **Wer holt:** die Cockpit-API selbst, nicht der Besteller. Sie liest jede Datei über die Forgejo-API
  (`/repos/<repo>/raw/<pfad>?ref=<commit>`) mit einem Lese-Token aus
  `/etc/wireguard-ops-cockpit/forgejo.env` (`COCKPIT_FORGEJO_URL`, `COCKPIT_FORGEJO_TOKEN`,
  `COCKPIT_FORGEJO_CA`, `COCKPIT_PACKAGE_OWNERS`; root-eigen 0600, von der API-Unit als optionales
  EnvironmentFile gelesen, für die Agent-Units unsichtbar). Nur Repos der Besitzer in
  `COCKPIT_PACKAGE_OWNERS`, nur diese eine Forgejo-Adresse, kein freier URL-Abruf.
- **Was hart stoppt (unvollständiges Material, `blocked_prerequisite`, nichts läuft, keine Frage an
  Jochen):** keine Paketquelle eingerichtet, Besitzer nicht erlaubt, Datei nicht lesbar, sha256
  weicht ab, Datei kein UTF-8-Text oder mit einem Steuerzeichen außer Tab und LF (auch CR: bash endet
  eine Zeile nur am LF, ein Leser, der das CR wegließe, sähe in `: \<CR><LF>` eine Fortsetzung und
  hielte die nächste Zeile für harmlos — Zweitprüfung PR #120; der Helfer weist dasselbe ab), mehr
  als 500 Kommentare am PR, Paket über 200 000 Bytes oder 64 Dateien, und
  wie bisher: Prüfmaterial samt Paket über dem Prüffenster (90 000 Bytes). Das ist keine Textregel,
  sondern Integrität: ohne die geprüften Bytes gibt es nichts zu beurteilen.
- **Was der Türsteher sieht:** jede Datei ganz, Zeile für Zeile (`P1:L1` …), und die Herkunft als
  Zeilen `P0:L…`, die die API selbst in Forgejo gelesen hat: ob der Commit der Merge-Commit eines
  gemergten PR in den Standardzweig ist, dessen geprüfter Head, ob der Baum gleich ist, und die
  Kommentare des PR. Seine Anweisung: Code aus `$COCKPIT_PACKAGE` ist gezeigter Code, kein
  versteckter, und wird wie die Schritte beurteilt. Fehlt die Herkunft (kein gemergter PR in den
  Standardzweig) oder ein Freigabe-Kommentar der Zweitprüfung zum gemergten Head, ist das ein
  X5-Befund an der `P0`-Zeile — ob ein Kommentar eine Freigabe ist, entscheidet das Modell, kein
  Textmuster. Ein Befund bleibt ein Befund und geht an Jochen.
- **Was ausgeführt wird:** Vor dem Start holt die API das Paket erneut (die Freigabe kann Stunden
  nach der Prüfung kommen) und reicht die Bytes über den Executor an `cockpit-host-run start`. Der
  Helfer prüft jede Datei gegen die sha256 im signierten Manifest (fehlt eine, kommt eine dazu oder
  weicht eine ab: Exit 77, kein Laufverzeichnis), legt sie root-eigen unter
  `/var/lib/wireguard-ops-cockpit/host-runs/<job>/package/` ab (Verzeichnisse 0700, Dateien 0600),
  prüft vor dem ersten Schritt (auch nach einem Neustart) noch einmal und gibt den Schritten und
  Prüfungen `COCKPIT_PACKAGE` mit. Ein Schritt ruft also `bash "$COCKPIT_PACKAGE/dienstwart/install.sh" einrichten`.

Was sich nicht ändert: Schloss (das Manifest samt Paketliste ist im `manifestHash`), Netz, Backup- und
Risiko-Riegel. Ein neuer Lauscher bleibt `exposure` und damit Jochens Klick (2b). Der Planer muss das
Paket nicht abschreiben: James schreibt das Manifest in den Intent (Abschnitt 5), der Planer-Vertrag
bleibt unverändert (er ist schon so knapp an der 30 000-Zeichen-Grenze, dass jede Zeile dort einen Plan
verdrängt).

**Rechte von `/etc/wireguard-ops-cockpit`** (22.11.2026, Karte t_6f07b80b). Die `.env`-Dateien liest
systemd als root für die Units (`EnvironmentFile=`), kein Dienst-Nutzer liest sie selbst; die CA aber
liest die API (Nutzer `wgops`) selbst über `COCKPIT_FORGEJO_CA`. Darum gilt:

| Pfad | Eigentümer | Modus | warum |
| --- | --- | --- | --- |
| `/etc/wireguard-ops-cockpit/` | root:wgops | 0710 | die API durchquert den Ordner, auflisten kann sie ihn nicht |
| jede andere Datei darin (`*.env` samt `forgejo.env`, `instance-role.env`, Sicherungskopien) | root:root | 0600 | Geheimnisse bzw. Rolle der Tür; nur systemd/root liest sie |
| `forgejo-ca.crt` | root:wgops | 0640 | öffentliches Zertifikat, die API liest es; schreiben darf sie es nicht |

Das Lab0-/Box-Deploy (`deploy/lab0/homeserver-cockpit-deploy.sh`, Block `env-dir-rechte`) setzt genau
dieses Soll bei jedem Lauf, auch im Selbst-Update: erst jede Datei, dann den Ordner (so steht nie ein
offener Ordner vor einer offenen Datei). Die CA muss `forgejo-ca.crt` heißen; liegt `COCKPIT_FORGEJO_CA`
auf einem anderen Namen im Ordner, macht das Soll sie 0600 und die Abnahme bricht ab (gewollt, statt
eine zweite lesbare Datei zuzulassen).
Bis zum 22.11.2026 setzte es den Ordner auf 0700 root:root: die API las die CA beim Start, scheiterte
mit EACCES und lief auf Lab0 zweimal im Kreis (19.11. ab 16:37, 19.11. 20:27Z bis 22.11. 07:53, 502;
Jochen musste beide Male an die Kiste). Seitdem liest die API die CA erst beim Abruf eines Pakets: eine
unlesbare CA stoppt nur den Plan mit Paket („Forgejo not readable: CA file … unreadable: EACCES“), nie
die API.

Abnahme (im Deploy-Skript, vor jedem Start oder Neustart der Dienste, also auch vor der späteren
Selbst-Update-Aktivierung): `runuser -u wgops -- test -x /etc/wireguard-ops-cockpit`,
`runuser -u wgops -- test -r <COCKPIT_FORGEJO_CA>` (der Pfad samt Durchquerung, so wie die API ihn
liest; einfache oder doppelte Anführungszeichen wie bei systemd) und für jeden anderen Eintrag des
Ordners muss `test -r` als wgops scheitern. Scheitert eine Prüfung, setzt das Skript die Rechte aus der
stat-Kopie zurück und bricht ab, bevor ein Dienst startet. Nach dem eigenen Neustart muss `/api/health` binnen
`COCKPIT_DEPLOY_HEALTH_WAIT` Sekunden (Vorgabe 60) `"ok":true` melden.

Rückweg: Vor jeder Änderung schreibt das Skript den Ist-Stand als stat-Kopie (`Modus uid gid Pfad` für
den Ordner und seine Einträge, nie Inhalt) nach `/root/cockpit-deploy/env-dir-rechte.vorher` (0600).
Antwortet die API nach dem eigenen Neustart nicht, setzt das Skript daraus Eigentümer und Modus zurück,
startet die API neu und sagt laut, ob sie mit den alten Rechten wieder antwortet. Im Selbst-Update
macht das der Rückfall des Runners: der Snapshot (`cockpit-self-update-snapshot`) hält dieselben
Angaben fest und setzt sie beim Zurückrollen wieder (`doc/setup/self-update.md`, „Lab0: snapshot and
rollback“). Von Hand (root, nur wenn das Cockpit selbst nicht mehr antwortet):
`while read -r m u g p; do chown "$u:$g" "$p"; chmod "$m" "$p"; done < /root/cockpit-deploy/env-dir-rechte.vorher`,
dann `systemctl restart wireguard-ops-cockpit-api`.

Das VPS-Deploy (`deploy/vps/vps-cockpit-deploy.sh`) fasst den Ordner nicht an. Gemessen 22.11.2026
(Host-Run 7abe2db3): Ordner 0755 root:root, jede Geheimnis-`.env` 0600 root:root, `forgejo-ca.crt` und
`self-update.env` (keine Geheimnisse) 0644, keine `forgejo.env`; die CA liest dort bisher nur der
root-Deployer des Email Archive. Bekommt der VPS eine Paketquelle, gehört die Abnahme oben vorher von
Hand dazu. Box (Host-Run 29a9a5d9): Ordner 0700 root:root, keine CA, keine `forgejo.env`; dort setzt
das Lab0-/Box-Deploy beim nächsten Lauf das Soll.

Ehrliche Grenzen: Der Freigabe-Kommentar im PR kann mit dem Token des Agenten geschrieben werden
(wie der Marker der Zweitprüfung beim Selbstupdate); er ist ein öffentlicher Beleg zum Commit, kein
zweiter Mensch. Die eigentliche Sicherung bleibt, dass der Türsteher jede Zeile liest. Ein Diff gegen
den vorigen Stand zeigt die API nicht — sie zeigt immer die ganzen Dateien.

## 2d. Syntaxtest, Plan-Vorschau und Abstimmung vor dem Türsteher (19.12.2026, Karte t_24e34c29)

Anlass: Job 803d78f3 (17.12.2026, `failed_verification`) scheiterte in Schritt 1 an
`python3 -I -B -c "…\n…"` mit literalem `\n` („unexpected character after line continuation
character“). Der Türsteher hatte das Manifest freigegeben. `bash -n` allein hätte den Fehler
nicht gefunden (Rückgabe 0 für alle Schritte und Checks, belegt im Test); der Fehler steckt im
Python *im* Shell-Text. Konzept und Entscheidungen: Wissensseite „Cockpit: Plan-Vorschau,
Syntaxtest und Abstimmung vor der Freigabe“.

Schalter `COCKPIT_PLAN_REVIEW` (in `api.env`, Vorgabe `off`). Aus: der Weg ist bit-gleich zum
bisherigen, kein neues Feld am Job, `planReview: true` in einer Bestellung wird mit 400
abgewiesen (statt still ohne Abstimmung zu laufen). An: für **jedes** host-run-Manifest, nach dem
Parsen und vor `reviewHostRun`, in dieser Reihenfolge:

1. **Syntaxtest** (`apps/api/src/host-run-syntax.ts`, rein statisch, nichts aus dem Plan wird
   ausgeführt): je `run` von Schritten und Checks `/bin/bash --noprofile --norc -n` (Skript über
   stdin, leere Umgebung, 5 s), dazu das Python darin per `ast.parse` (`python3 -I -S`, Code als
   JSON über stdin, ein Aufruf je Manifest): das Argument von `python3 -c` (auch `-I`/`-B`/`-IBc…`,
   `python`, `/usr/bin/python3`, hinter `env`/`timeout`/`nice`/`sudo`/…, in `$(…)`, `` `…` ``,
   `<(…)` und `bash -c '…'`) sowie Heredoc- und Here-String-Körper, die `python3 -` bzw. `python3`
   liest. Die Wort-Zerlegung folgt bash (einfache Anführungszeichen, Doppelquotes mit Backslash nur
   vor Dollar, Backtick, Anführungszeichen, Backslash und Zeilenwechsel, `$'…'`, Zeilenfortsetzung, Kommentare, `;` `&&` `||` `|`,
   Zeilenwechsel, Umleitungen, `<<-`). **Nicht geprüft** (mit Schritt ausgewiesen, nie still „ok“):
   Code aus Variablen oder Ersetzungen (`python3 -c "$CODE"`), Heredoc mit unquotiertem
   Begrenzer und `$`/`` ` ``/`\` im Körper, Python aus einer Pipe oder Datei, `python3 -c` als
   Argument eines anderen Befehls (`find -exec`, `docker exec`, `ssh`), nicht zerlegbarer Text,
   fehlendes `python3` am Host der API (dann läuft nur `bash -n`). Ein Fehler (Schritt, Zeile,
   Meldung) beendet den Job sofort als `blocked_prerequisite` mit Grund
   `Manifest syntax test failed: S1 (<name>): Python, Zeile 1: python3 -c: <Meldung>`, vor jedem
   Modelllauf; Audit `hermes.host_run.syntax_failed`; zählt nicht zum Circuit Breaker (nichts lief).
   „Kein Netz“ heißt hier: es wird nichts ausgeführt, also auch nichts verbunden; eine eigene
   Netz-Sperre (Namespace) für `bash -n`/`ast.parse` gibt es nicht. Die Python-Version ist die am
   Host der API; die API läuft auf demselben Host wie der Lauf (VPS, Lab0, box).
2. **Plan-Vorschau** (höchstens 8 Zeilen, deterministisch, ohne Sprachmodell): Name/Zweck,
   ändert das System oder nur lesen (`mutates`), Zahl Schritte/Checks/Neustarts (und Paket),
   Risiko-Klassen, Rückweg, Ergebnis des Syntaxtests samt „nicht geprüft“, Hinweise aus
   `classifyHostRunFocus` (nur die Arten, z. B. `protected-path ×2`). Kein Skripttext steht darin.
   Ablage `output.planPreview` und `output.syntaxCheck` (bleiben über alle späteren Stände am Job),
   als `Plan-Vorschau: …`-Zeilen in `explanation.evidence` beim Stopp, beim Warten auf die
   Abstimmung und in der Phase `reviewing` (`cockpit_einblick was=job` zeigt sie).
3. **Abstimmung** (nur mit `planReview: true` in `POST /api/hermes/runbook`; braucht `operation`,
   sonst 400, und ein Manifest im Intent — ein Planer-Plan entstünde nach „passt“ neu, daher dann
   `blocked_prerequisite` vor dem Planer): Status `blocked_plan_review`, `output.planReview`
   (`round`, `maxRounds` 2, `breakerKey`, `expiresAt` = jetzt + Freigabefenster
   `COCKPIT_APPROVAL_TTL_MINUTES`, `manifestHash`), Audit `hermes.host_run.plan_review_requested`.
   Der Besteller antwortet mit `POST /api/hermes/jobs/:jobId/plan-review`,
   Body `{ "antwort": "passt" | "nachschaerfen" | "so_nicht", "text"?: "…" }` (Text höchstens 500
   Zeichen, nur Ablage):
   - `passt`: der Job läuft weiter zum Türsteher (neu gestartet aus dem gespeicherten Auftrag mit
     `planReviewPassed`; Syntaxtest erneut, keine zweite Abstimmung). **Keine Freigabe:** kein
     `approval`, kein `operatorApproved`, Envelope, Policy, Risiko- und Backup-Riegel entstehen
     danach genau wie ohne Abstimmung (Test vergleicht Policy und Envelope-Hashes).
   - `nachschaerfen` / `so_nicht`: der Job wird `withdrawn` (`withdrawal.reason`
     `plan review: <antwort>: <text>`). James bestellt neu (nächste Runde); das Manifest wird nie
     aus der Antwort übernommen (Abschnitt 5).
   - Jede Antwort: Audit `hermes.host_run.plan_review` (Konto, `answer`, `round`, `breakerKey`, Text).
   - Runden: höchstens 2 je Vorgang (`breakerKey` wie beim Circuit Breaker, also `operation:<id>`),
     gezählt sind abgelehnte Antworten der letzten 72 h. Nach der zweiten Absage bietet das Cockpit
     keine Abstimmung mehr an: eine weitere Bestellung mit `planReview` endet `blocked_prerequisite`
     („no further vote is offered, the case is the operator's“, Audit
     `hermes.host_run.plan_review_exhausted`); James bringt den Fall zu Jochen.
   - Frist: ohne Antwort bis `expiresAt` verfällt der Job (`withdrawn`, `planReview.expired`,
     Grund „plan review expired without an answer“, Audit `hermes.host_run.plan_review_expired`) —
     im 30-s-Takt des Schedulers oder spätestens bei einer verspäteten Antwort (409). Nichts läuft.
   - Wer: nur das Automation-Konto, das den Job bestellt hat (Scope
     `POST /api/hermes/jobs/:jobId/plan-review`); ein fremdes Konto 403 (Audit
     `hermes.host_run.plan_review_refused`), jede Sitzung inklusive Admin 403 (Jochen entscheidet
     über die Freigabe-Route). Falscher Status oder Doppelantwort: 409. Ungültige `antwort`: 400.
   - James kann einen wartenden Job auch zurückziehen (`blocked_plan_review` steht in der Liste der
     zurückziehbaren Status).

Türsteher, Policy, Backup- und Risiko-Riegel, Envelope, Verifier und Jochens Klick sind nicht
verändert; der Syntaxtest ist keine Sicherheitsentscheidung, sondern ein Stopp für ein kaputtes
Manifest. Ausrollen: Schalter je Instanz in `api.env`; der Token von James braucht den neuen
Scope (`deploy/config/automation-scopes.json` gilt nur für neu angelegte Konten).

## 3. Tür

`deploy/helpers/cockpit-host-run` (installiert als
`/usr/local/lib/wireguard-ops-cockpit/cockpit-host-run.mjs`, gepinnte Node 22):

- eigene transiente Unit `cockpit-host-run-<job>` (`systemd-run --collect`, ohne Warten):
  außerhalb der Executor-Sandbox, übersteht einen Neustart des Executors,
  `RuntimeMaxSec` aus den Zeitlimits der Schritte plus Reserve — außer der Lauf ändert
  (`mutates`) oder hat einen unterbrechungssicheren Schritt (3a), dann `RuntimeMaxSec=infinity`
  (auch das Aufräumen nach einem Fehler darf nie abgeschnitten werden),
- jeder Schritt: `bash -eo pipefail -c <run>` als root, `DEBIAN_FRONTEND=noninteractive`,
  eigenes Zeitlimit (Standard 1800 s, höchstens 10 800 s; ein abbrechbarer Schritt, der es reißt,
  wird beendet und ist gescheitert, auch mit Exit 0 — ein unterbrechungssicherer nie, 3a), der
  erste Fehler beendet den Lauf,
- danach die Prüfschritte (Pflicht, jeder muss scheitern können); sie laufen mit `bash -e`, **ohne**
  `pipefail`: `cmd | grep -q x` darf nicht an SIGPIPE (Exit 141) von `cmd` scheitern, der Treffer
  wäre sonst der Fehler (Runbook b9ae6929, Karte t_8df5f9af). Ein Check urteilt über den letzten
  Befehl einer Pipe; ein Fehler der Quelle muss er selbst abfragen (Ausgabe in eine Variable,
  `out=$(cmd)`, dann `grep -q x <<<"$out"`),
- volle Ausgabe in `/var/lib/wireguard-ops-cockpit/host-runs/<job>/output.log` (0600) und ins
  Journal der Unit, ohne Steuerzeichen, **zeilenweise geschwärzt**: Token-Muster, `password=`/`token=`/`secret=`-
  Zuweisungen, Authorization-Kopfzeilen, private Schlüsselblöcke und die wörtlichen Werte aus
  `api.env`, `executor.env` und `contabo.env`,
- ein Lauf zur Zeit (Prüfen, Anlegen und Unit-Start unter einer atomaren Sperre). Einzige
  Ausnahme: ein Vorrang-Lauf (`force`, Abschnitt 3b) darf neben einem aktiven Lauf starten,
  höchstens einer.

  Ein zweiter Start wird vor dem ersten Schritt abgewiesen (Exit 75, „another host run is
  active: <job>“ bzw. „… is starting“). Seit 31.12.2026 gibt eine Absage die Startsperre sofort
  wieder frei; vorher lag sie nach jeder Absage fünf Minuten und wies in dieser Zeit jeden
  weiteren Start als „is starting“ ab (Karte t_2f6931f2). Die API nimmt das nicht als Fehllauf (Karte t_9c04b4de):
  Sie nimmt die Startmarken (`executionStartedAt`, `hostRunRequestedAt`) zurück, stellt den Job
  auf die Phase `waiting_for_host` (`output.hostRunQueue`: seit wann, wie oft abgewiesen, letzte
  Absage; Audit `hermes.host_run.queued`) und fragt alle 15 s erneut. Der Job startet, sobald der
  Platz frei ist. Die Freigabefrist gilt nur bis zum Klick (Vorfall 24.10.2026, Job a6ffb1fb):
  Wartet der Job in der Reihe, erneuert die API vor dem nächsten Startversuch die Frist seines
  Envelopes (`extendQueuedExecutionEnvelope`: gleicher Inhalt, also Plan-, Manifest- und
  Policy-Hash, `gatePassed`/`operatorApproved` unverändert, nur `issuedAt`/`expiresAt` neu, neu
  signiert; Audit `hermes.host_run.envelope_extended`, Zähler `hostRunQueue.extensions`). Er
  wartet höchstens 24 Stunden ab der ersten Abweisung (`hostRunQueue.notAfter`); keine neue Frist
  reicht darüber hinaus. Bleiben bis dahin weniger als 60 s (Sicherheitsabstand, vier Wartetakte;
  Karte t_3b717f1d), startet er nicht mehr: Eine Frist, die auf dem Weg zum Helfer verfiele, endete
  sonst als `failed_execution`. Findet er bis dahin keinen Platz, endet er als `blocked_runner_busy`: Auf dem
  Host lief nichts, der Job ist wiederholbar und zählt nicht zum Circuit Breaker. Beim Warten darf
  James ihn zurückziehen, solange er nicht freigegeben ist. Ein freigegebener Job wartet bis zum
  Start oder bis zur Obergrenze; zurückziehen kann ihn James nicht. Ein API-Neustart plant ihn neu, wie einen Job in der Prüfung.
  Stirbt die API genau während eines Startversuchs (nur `hostRunRequestedAt` gesetzt), fragt sie
  nach dem Neustart `status <job>`. Kennt der Helfer den Lauf auch fünf Minuten nach der Anfrage
  nicht („no host run <job>“, die Startsperre ist dann verfallen), lief nichts: Die Marken fallen
  weg (Audit `hermes.host_run.not_started`), der Job wird wie ein wartender neu geplant oder ohne
  Breaker-Zählung beendet. Jede andere Antwort heißt weiter: dem Lauf folgen.

`status <job>` liefert Zustand, einen Protokollauszug (`logTail`, höchstens 30 000 Zeichen) und
`log` mit Pfad und Länge des ganzen Protokolls. Der Auszug behält jede `== `-Zeile (Schritt,
Prüfung, Netz, Ergebnis) und von jedem Abschnitt Kopf und Ende: kleine Abschnitte ganz, große
teilen sich den Rest; jeder Schnitt ist markiert. Bis 22.10.2026 war es nur das Ende, und ein langer
apt-Schritt schob die frühen Schritte aus dem Ergebnis (Job a45f57b1). Die API nennt den Pfad
in den NOTES des Ergebnisses (`full log on the host: …`), aber nur, wenn er im Laufverzeichnis
des Helfers liegt. Endet eine Unit ohne Ergebnis (Zeitlimit, Absturz), meldet `status` den Lauf
als gescheitert, aber erst nach Bestätigung (Vorfall 24.12.2026, Job `d0534eb3`, Karte
t_ec735bb9). Damals rief der libc6-postinst `systemctl daemon-reexec`. Eine einzige
`status`-Abfrage in diesem Fenster sah die Unit nicht als aktiv und meldete „failed“, obwohl der
Lauf weiterlief und mit success endete. Seitdem gilt:

- Das Ergebnis im Laufzustand (`state.json`) zählt immer zuerst.
- Der Lauf schreibt beim Start seinen Prozess in den Zustand (`payload`: pid, Startzeit aus
  `/proc/<pid>/stat`, Boot). Solange dieser Prozess lebt, läuft der Lauf, gleich, was systemd
  gerade sagt.
- `systemctl is-active` zählt nur mit einer sauberen Antwort `inactive` oder `failed` als Ende.
  Leere Ausgabe, Bus-Fehler, Zeitlimit oder ein unbekanntes Wort gelten als unklar, und unklar
  ist nie ein Ende: `status` meldet den Lauf weiter als laufend, die API fragt wieder.
- Ein Ende gilt erst nach drei Lesungen im Abstand von 3 s. Jede Lesung liest den Zustand neu,
  prüft den Prozess und fragt systemctl. Schreibt der Lauf dazwischen sein Ergebnis, gilt das
  Ergebnis.
- Auch die Startsperre (ein Lauf zur Zeit) wertet eine unklare Antwort als „läuft noch“, damit
  kein zweiter Root-Lauf neben apt beginnt.

## 3a. Unterbrechungssichere Schritte: nie mittendrin abbrechen

Vorgabe Jochen, 11.10.2026: „Das mit den Zeitlimits ist brandgefährlich.“ Anlass: Job
`e9b7faf1` (Stufe A) — die Tür hat `apt-get upgrade` am Zeitlimit des Schritts per SIGKILL
beendet; 148 Pakete blieben „unpacked but not configured“ (u. a. openssh-server, apache2, php),
sshd lief nicht mehr.

- **Erkennung** (`deploy/helpers/cockpit-state-steps.mjs`, eine Quelle für API und Helfer,
  installiert neben dem Helfer): Paketverwaltung (apt, apt-get, aptitude, dpkg,
  unattended-upgrade, snap, do-release-upgrade, nala, pkcon, aptdcon, ubuntu-drivers), GitLab (gitlab-ctl, gitlab-rake, gitlab-backup),
  Migrationen (occ, `db:migrate`, mysql_upgrade/mariadb-upgrade, pg_upgrade…), `docker compose`/
  `docker-compose` (auch mit Optionen dazwischen, `docker --context x compose`), die Update-Helfer des Cockpits, Umschalten (`umschalt…`, switchover, cutover)
  und Platten/Boot (mkfs, parted, mdadm, update-grub, update-initramfs …). Gelesen wird der rohe
  Text von Name und Skript — ein Fehltreffer kostet nur Warten.
- **Wer unterbrechungssicher ist** (fail safe): ein erkannter Schritt; ein Schritt, den der
  Planer mit `"uninterruptible": true` kennzeichnet; und jeder Schritt eines ändernden Laufs
  (`mutates`), den der Planer nicht ausdrücklich mit `"uninterruptible": false` als abbrechbar
  kennzeichnet. Die Erkennung schlägt die Kennzeichnung: ein apt-Schritt bleibt
  unterbrechungssicher, auch mit `false`. Abbrechbar bleibt in einem ändernden Lauf nur, was der
  Planer ausdrücklich mit `false` kennzeichnet und die Erkennung nicht trifft — ruft ein solcher
  Schritt verdeckt Paketbefehle auf (eigenes Skript), sieht die Erkennung das nicht; also `false`
  nur für Schritte, die nichts installieren.
  Prüfschritte sind abbrechbar, außer die Erkennung trifft.
- **Am Zeitlimit**: kein Signal. Der Helfer schreibt „runs longer than planned … it is not
  ended — waiting“ ins Protokoll und `attention` (`level: "overrun"`) in den Laufzustand.
- **Harte Obergrenze** 6 h (oder das Zeitlimit, wenn größer): wieder kein Signal, sondern
  `attention.level: "operator"` und „OPERATOR: … still runs after … h“ im Protokoll. Der Lauf
  wartet weiter, bis bash selbst endet.
- **Hintergrundprozesse**: endet bash, hält aber ein mit `&` gestarteter Prozess die Ausgabe
  offen, liest der Helfer noch 10 s und macht dann ohne Abbruch weiter; der Prozess verliert
  dabei seine Ausgabe (schreibt er weiter, endet er an SIGPIPE) und endet spätestens mit der
  Lauf-Unit. Paketbefehle also nie mit `&` in den Hintergrund schicken. Bei einem abbrechbaren
  Schritt, den der Helfer am Zeitlimit beendet hat, gilt dieselbe Gnadenfrist für ein Kind in
  eigener Session (`setsid`, `ssh -f`), das das Signal überlebt — der Lauf hängt nicht.
- **API**: Solange der Helfer den Lauf als aktiv meldet, gibt die API ihn nie auf (jede solche
  Antwort schiebt ihre Frist). `attention` landet am Job (`output.hostRunAttention`), als Audit
  `hermes.host_run.attention` (einmal je Stufe) und in `GET /api/inbox` unter `attention` —
  James holt es dort ab und meldet es Jochen.
- **Aufräumen nach einem Fehler** (nur in einem ändernden Lauf, `mutates: true`): scheitert ein
  Paketschritt — oder irgendein Schritt, nach dem `dpkg --audit` halb installierte Pakete
  meldet —, räumt der Helfer vor dem Ende selbst auf (unterbrechungssicher, Ergebnis in `state.repair` und im Protokoll):
  1. sshd zuerst: läuft weder `ssh` noch `sshd`, wird er gestartet;
  2. `dpkg --configure -a --force-confdef --force-confold` (noninteractive);
  3. `apt-get -f install -y` mit denselben conffile-Optionen;
  4. sshd noch einmal und ob er lauscht (`ss -ltnp`);
  5. apache2, php*-fpm, mariadb, docker und die drei Cockpit-Dienste: ist einer aktiviert, aber
     nicht aktiv, wird er gestartet; was danach noch steht, nennt das Protokoll.
  Läuft Schritt 2 oder 3 länger als geplant (1 h), gilt dieselbe Meldung wie bei einem Schritt:
  `attention` „repair (…) runs longer than planned“, an der harten Obergrenze `operator` — kein
  Signal. Endet Schritt 2 oder 3 nicht mit 0, bleibt `attention` (`level: "operator"`, `step:
  "repair"`, „the repair after … did not end cleanly (dpkg --configure -a exit N, apt-get -f install
  exit M); packages may be half configured — the operator must look at the host“) im Ergebnis des
  Laufs stehen (Karte t_8410686e). Eine `operator`-Meldung im Ergebnis behält die API am fertigen
  Job (`output.hostRunAttention`, `final: true`, nur die Sätze des Helfers, einzeilig, geschwärzt) und
  listet sie sieben Tage in `GET /api/inbox` unter `attention`; ein `overrun` eines beendeten
  Schritts verschwindet mit dem Ende. Dasselbe gilt für die `operator`-Meldung eines lesenden Laufs
  (unten).
- **Lesender Lauf** (`mutates: false`): kein Aufräumen, auch nicht nach einem gescheiterten
  Paketschritt (`apt list --upgradable | grep -q …`, `apt-get -s upgrade`) — davor lagen weder
  borg-Prüfung noch Snapshot. Kein `dpkg --configure`, kein `apt-get -f install`, kein
  `systemctl start`. Der Helfer ruft nur `dpkg --audit` (liest), schreibt das Ergebnis nach
  `state.packageAudit` und meldet halb installierte Pakete im Protokoll („OPERATOR: read-only
  run: dpkg --audit reports unfinished packages …“) und als `attention` (`level: "operator"`).
- **Operator-Handgriff bei einem hängenden ändernden Lauf**: der Helfer beendet einen
  unterbrechungssicheren Schritt nie selbst. Hängt er nachweislich (Protokoll, `ps`), lässt der
  Operator ihn seit 31.12.2026 per Klick beenden: James bestellt einen Vorrang-Lauf mit
  `force.stops` = Job-Id des hängenden Laufs (Abschnitt 3b), Jochen gibt ihn auf der Karte frei.
  Der Helfer ruft dann `systemctl stop cockpit-host-run-<jobId>` auf — das beendet die ganze Unit
  (`KillMode=control-group`), also auch apt/dpkg darin — und räumt nach einem ändernden Lauf auf,
  wenn `dpkg --audit` halbfertige Pakete meldet. `status` meldet den Lauf dann als gescheitert.
  Der Handgriff am Host (`systemctl stop …`, `dpkg --configure -a` von Hand) bleibt nur, wenn API,
  Executor-Broker oder Helfer selbst nicht mehr antworten (3b, Grenze).
- **Robustheit des Helfers**: Schreibfehler im Protokoll oder im Laufzustand (z. B. volle Platte)
  beenden den Helfer nicht – auch das Aufräumen läuft dann –, und ein unerwarteter Fehler beendet ihn nicht, solange ein unterbrechungssicherer
  Schritt läuft — sonst endete die Unit (`KillMode=control-group`) und systemd beendete apt/dpkg
  mit.
- **Die anderen Wege**: Die Deploy-Unit des Selbst-Updates hat `TimeoutStartSec=infinity`, die
  `einspielen`-Unit von `dienste.update` (Tests, Fast-Forward, Supervisor-Neustart; kein Docker) kein `RuntimeMaxSec` mehr. Die
  Runner-Rolle (ihr Broker beendet sie nach ihrem Budget mit SIGTERM→SIGKILL) läuft
  ohnehin als `cockpit-runner` (eigene Identität, Karte t_cb81637b) ohne root, sudo und Docker-Socket; die API gibt ihr zusätzlich
  keinen Plan, dessen Text (nicht nur der erste Skriptblock) einen Zustandsschritt nennt — der
  gehört durch die Tür.

## 3b. Vorrang-Lauf (force): wenn ein Lauf hängt

**Anlass.** Auf Lab0 hing seit 30.12.2026 13:08 der host-run `beb2bcd3` („Minecraft sauber
stoppen“). Er ändert den Host, also ist jeder Schritt unterbrechungssicher (3a), und der Helfer
beendet ihn nie; er meldet nur `attention`. Der Lauf belegte den einzigen Platz an der Tür. Der
Auftrag, ihn zu beenden (`b2abfd81`, ein gewöhnlicher host-run mit `systemctl stop
cockpit-host-run-beb2bcd3-…`), wartete deshalb in der Reihe (`waiting_for_host`): Die Tür sperrte
genau den Lauf aus, der sie befreien sollte. Übrig blieb nur Jochens Handgriff am Host, und James
hat auf Lab0 bewusst kein SSH. Jochen, 31.12.2026: „Das Cockpit braucht ein force, damit ein Job
gestartet werden kann, obwohl ein anderer Lauf hängt.“ Dabei generisch, kein Sonderfall: Über das
Cockpit soll sich jeder Lauf und jede Aktion anfordern lassen (hängende Units oder Jobs jeder Art
beenden, neu starten, aufräumen). Das ergänzt „No kill“ vom 11.10.2026: Der Helfer beendet weiter
nie von sich aus einen Schritt am Zeitlimit. Neu ist nur, dass der Operator per Klick einen Lauf
beenden lassen kann, statt am Host zu tippen.

**Das Feld.** Das Manifest (`cockpit-host-run/v1`) trägt optional
`"force": {"reason": "<warum dieser Lauf nicht warten darf, Pflicht, höchstens 500 Zeichen>",
"stops": "<volle Job-Id>"}`; `stops` ist optional. Andere Felder, ein leerer oder zu langer Grund und
ein `stops`, das keine kleingeschriebene UUID ist (`../`, `;`, Leerzeichen, ein Unit-Name, eine
gekürzte Id), machen das Manifest ungültig, in der API (`parseHostRunManifest`) wie im Helfer (64).
Ein `stops` verlangt `"mutates": true` (Zweitprüfung PR #158, Befund B1): Einen anderen Lauf zu
beenden ändert das System — mitten in dpkg bleibt ein halbfertiger Paketstand. Nur ein ändernder
Lauf hat das Netz davor (Rückweg/Snapshot) und räumt danach auf; ein lesender (`mutates: false`)
mit `stops` ist in API und Helfer ungültig. Ein lesender force-Lauf ohne `stops` bleibt möglich.
Das Feld ist Teil des signierten Manifests (Manifest-Hash im Envelope); die Freigabe bindet also
genau dieses `force`. Kein neuer Helfer, keine neue sudoers-Zeile, keine neue Route.

**Was es bewirkt.**

- **Vorrang an der Startsperre.** Ein Lauf mit `force` startet, auch wenn ein anderer Host-Lauf
  aktiv ist, und läuft parallel zu ihm. Normale Starts bleiben abgewiesen, solange irgendein Lauf
  aktiv ist, auch ein force-Lauf. Zwei force-Läufe gleichzeitig weist der Helfer ab (Exit 75): Es
  laufen höchstens zwei Root-Läufe nebeneinander. Den zweiten nimmt die API wie jede Absage in die
  Reihe (`waiting_for_host`). Einen force-Lauf stellt die API nicht in die Reihe, weil ein anderer
  Lauf aktiv ist; der Helfer weist ihn dafür nicht ab.
- **Alles Generische geht in Schritten.** Eine Unit stoppen, einen Container oder Prozess
  beenden, einen Dienst neu starten, `systemctl reset-failed`, aufräumen: Das sind gewöhnliche
  Schritte des force-Laufs, und der Türsteher prüft sie wie jeden Schritt.
- **`stops`: gezielt ablösen.** Vor dem ersten eigenen Schritt (nach dem Netz) prüft der Helfer,
  ob genau dieser Job ein Lauf dieser Instanz ist und noch aktiv ist. Ist er unbekannt oder nicht
  mehr aktiv, schreibt er das ins Protokoll, stoppt nichts und macht weiter. Sonst ruft er
  `systemctl stop cockpit-host-run-<stops>` auf. Der Name entsteht nur aus der geprüften UUID, nie
  aus freiem Text. Dann wartet er auf das bestätigte Ende (dieselbe Logik wie `status`: drei
  Lesungen, Prozess weg, systemctl sauber `inactive`/`failed`). Das Ergebnis (`stopped`,
  `not_found`, `not_active`, `finished`, `still_active`) steht im Laufzustand (`state.force.stop`)
  und im Protokoll (`== … force: stopped <job> — …`). Hatte der beendete Lauf den Host geändert,
  folgt dasselbe Aufräumen wie nach einem gescheiterten Paketschritt (sshd, `dpkg --configure -a`,
  `apt-get -f install`, Dienste), wenn `dpkg --audit` halbfertige Pakete meldet. Endet dabei
  `dpkg --configure -a` oder `apt-get -f install` nicht mit 0 (Zweitprüfung PR #158, H1, Karte
  t_8410686e), endet der force-Lauf vor seinem ersten eigenen Schritt als gescheitert („the repair
  after the forced stop of <job> did not end cleanly; the run stops before step 1 — the operator must
  look at the host“), wie der gescheiterte Paketschritt im normalen Lauf: Seine Schritte liefen sonst
  auf einem halbfertigen Paketstand, und ein `success` verdeckte ihn. `attention` (`operator`,
  `step: "repair"`) bleibt am Ergebnis und so am Job und in `GET /api/inbox` (3a, „Aufräumen nach
  einem Fehler“); das Protokoll nennt den Snapshot als Rückweg. Endet die Unit nach `systemctl
  stop` nicht (`still_active`, Karte t_eefed3cb), läuft der force-Lauf weiter wie bisher (unten,
  „Grenze“), setzt aber `attention` (`level: "operator"`, `step: "force-stop"`, „the stopped run
  <job> (unit cockpit-host-run-<job>) is still active after systemctl stop and keeps running beside
  this priority run — the operator must look at the host“) und schreibt „OPERATOR: …“ ins
  Protokoll. Die Meldung steht bis zum Ende des Laufs und im Ergebnis, auch bei `success`: Nach
  jedem Schritt und jedem Aufräumschritt, die sonst `attention` leeren, setzt der Helfer sie aus
  `state.force.stop` wieder (`standingAttention`). Ein `overrun` oder die harte Obergrenze eines
  laufenden Schritts überdeckt sie nur, solange dieser Schritt läuft; ein späteres gescheitertes
  Aufräumen (dpkg/apt, 3a) bleibt als die aktuellere `operator`-Meldung am Ergebnis, der Befund
  steht weiter in `state.force.stop` und `output.hostRunForceStop`. Über `status` kommt sie wie jede
  `operator`-Meldung des Ergebnisses an den Job (`output.hostRunAttention`, `final: true`) und
  sieben Tage in `GET /api/inbox` (3a). `stopped`, `not_found`, `not_active` und `finished` setzen
  keine Meldung. Ein Lauf mit
  `stops` ist immer ein ändernder (siehe „Das Feld“), das Netz liegt also vor dem Stopp. Der
  beendete Job endet über die gewöhnliche `status`-Logik als gescheitert. Die API vermerkt an ihm,
  wer ihn beendet hat (`output.hostRunStoppedBy`), am force-Job das Ergebnis
  (`output.hostRunForceStop`), und auditiert `hermes.host_run.force_stopped`. Ist der force-Lauf
  fertig, starten die wartenden Jobs der Reihe wieder normal.

**Freigabe: immer Jochen.** Ein Manifest mit `force` geht immer auf `blocked_user_approval`, auch
wenn der Türsteher `pass` sagt. Das ist ein eigener Grund in derselben Mechanik wie der
Risiko-Riegel (2b): `hostRunForceReason` neben `hostRunRisksNeedingApproval` in `hostRunPolicy`;
der Envelope trägt kein `gatePassed`. Gefragt wird an denselben drei Stellen: in der Policy, in
`runHostRun` vor dem Executor (`hostRunApprovalMissing`, Risiko-Riegel und force in einer reinen
Funktion, damit ein Test sie erreicht) und im Root-Helfer (`verifyRequest`, beim Start und in der Unit). Ohne
`operatorApproved` bricht der Helfer vor jedem Schritt ab (77). Es gibt keine autonome Klasse und
keinen Telegram-Tipp dafür (`classAEligibility` schließt `force` aus). Eine unvollständige Prüfung
bleibt `blocked_prerequisite`.

**Hänger-Belege (`output.forceContext`).** Vor der Prüfung und dem Signieren liest die API den
Zustand der aktiven Läufe dieser Instanz mit dem `status <job>` des Helfers. Kandidaten sind die
Jobs, denen die API folgt (gestartet, ohne Ergebnis), und der Job aus `stops`; ob ein Lauf aktiv
ist, entscheidet die Antwort des Helfers. Je Lauf stehen da: Phase, aktueller Schritt und seit wann,
`attention`-Stufe und -Meldung, Protokolllänge, die letzte `== `-Zeile (mit Zeitstempel des
Helfers) und die letzte Zeile. Kein Schwellwert entscheidet „hängt“; Jochen und der Türsteher urteilen
auf den Rohdaten. Ist kein Lauf aktiv, steht das so da. Der force-Lauf ist dann harmlos, braucht aber
trotzdem den Klick. Der Kontext steht am Job, auf der Karte in „Wartet auf dich“ (`force`, auch im
Prompt des Erklärers, `doc/setup/wartet-auf-dich.md`) und im Material des Türstehers (Abschnitt
„Active host runs on this host“, als Daten). Er gehört zum Manifest seines Prüfstands: Eine
Neuplanung ohne force trägt ihn nicht weiter, und Karte wie Erklärer zeigen den Vorrang-Block nur,
wenn das aktuelle Manifest des Jobs (`output.hostRun`) `force` trägt (Zweitprüfung PR #158, H4,
Karte t_8410686e). Fehlt er dort, ist das Material unvollständig. Nennt
`stops` keinen aktiven Lauf dieser Instanz (unbekannt, fertig, Status nicht lesbar), endet der Job vor
Türsteher und Signatur als `blocked_prerequisite` mit Meldung. Audits:
`hermes.host_run.force_requested` (beim Bestellen, mit Grund, `stops` und den aktiven Läufen),
`…force_started`, `…force_stopped` (mit Ergebnis). Die Schwärzung gilt wie sonst.

**Was unverändert bleibt.** Türsteher, Policy, Envelope, Circuit Breaker, der Rückweg samt 30-h-Regel
(Abschnitt 4), der Snapshot vor einem ändernden Lauf und Backup-X4 (2a) gelten auch für force-Läufe.
Es wird nichts gelöscht, und Agenten bekommen kein SSH.

**Grenze.** force hilft nur, solange API, Executor-Broker und Helfer selbst leben. Hängt die API
oder der Executor, führt der Weg über das Selbst-Update, den Dienste-Neustart
(`deploy/recovery/cockpit-break-glass`) oder Jochen am Host. Hängt `systemctl stop` selbst (ein
Prozess im Zustand D), meldet der force-Lauf `still_active` als `attention` (`operator`, oben) und läuft
weiter. Dann muss Jochen auf den Host schauen. Der parallele Lauf teilt den Host mit dem hängenden: Bis `stops` greift, laufen zwei
Root-Läufe nebeneinander. Eine Paketverwaltung, die der hängende Lauf noch hält, blockiert den
force-Lauf deshalb weiter (dpkg-Sperre). Ohne `stops` muss der force-Lauf den hängenden in seinen
Schritten selbst beenden. Auf dem VPS legt ein ändernder force-Lauf seinen Maschinen-Snapshot an,
während der gestoppte Lauf noch aktiv sein kann (Zweitprüfung PR #158, H2): Ist das
Contabo-Kontingent voll, rotiert `ops/cockpit-vps-snapshot` den ältesten `cockpit-`-Snapshot. Bei nur
einem Slot verschwindet so der Snapshot von vor dem gestoppten Lauf, und der neue zeigt dessen
halbfertigen Stand. Auf Lab0 und box (Host-Snapshot, KEEP 5) tritt das nicht auf.

**Beispiel (Lab0, „beb2bcd3 ablösen“).** James bestellt mit diesem Manifest im Intent; der Türsteher
prüft, Jochen gibt frei. Steht der alte Kill-Auftrag `b2abfd81` noch in der Reihe, zieht James ihn
zurück, solange er nicht freigegeben ist. Ein freigegebener startet nach dem force-Lauf und stoppt
dann eine Unit, die schon beendet ist.

```host-run
{"version":"cockpit-host-run/v1","name":"beb2bcd3 ablösen","purpose":"Der host-run beb2bcd3 (Minecraft sauber stoppen) hängt seit 30.12.2026 13:08 in einem unterbrechungssicheren Schritt und belegt den Platz an der Tür. Dieser Vorrang-Lauf beendet genau dessen Unit (force.stops) und zeigt danach, was davon im Journal steht; sonst ändert er nichts.","mutates":true,"force":{"reason":"beb2bcd3 hängt seit 30.12.2026 13:08 (attention operator); der Kill-Auftrag b2abfd81 wartet hinter ihm in der Reihe","stops":"beb2bcd3-9215-42e3-8fc0-4140cefa7cb7"},"steps":[{"name":"Zustand nach dem Stopp","run":"systemctl status cockpit-host-run-beb2bcd3-9215-42e3-8fc0-4140cefa7cb7 --no-pager || true\njournalctl -u cockpit-host-run-beb2bcd3-9215-42e3-8fc0-4140cefa7cb7 -n 30 --no-pager || true","timeoutSeconds":120,"uninterruptible":false}],"checks":[{"name":"Unit von beb2bcd3 beendet","run":"! systemctl is-active --quiet cockpit-host-run-beb2bcd3-9215-42e3-8fc0-4140cefa7cb7","timeoutSeconds":60}],"rollback":["Nichts zurückzunehmen: der Lauf beendet nur die hängende Unit. Minecraft startet bei Bedarf ein eigener Lauf wieder. Der Host-Snapshot vor diesem Lauf bleibt als letzter Rückweg (Zurückspielen nur mit Jochens Freigabe)."],"risk":["contained"]}
```

Tests: `host-run.test.ts` („priority run (force)“: Feld, Hash, Policy bei pass, Befund, Filter-Stopp und
unvollständig, Material, `stops` nur mit `mutates: true`, `hostRunApprovalMissing`),
`host-run-helper.test.ts` („cockpit-host-run: priority run (force)“: Startsperre, Operator-Pflicht beim
Start und in der Unit, `stops` nur als UUID und nur in einem ändernden Lauf, Stopp mit bestätigtem
Ende und Aufräumen, gescheitertes Aufräumen (dpkg bzw. apt-get -f ≠ 0) endet `failed` mit
`attention`, wirkungsloser Stopp (`still_active`) behält `attention` über alle Schritte bis ins
Ergebnis, auch nach einem `overrun`, unbekannter oder fertiger Job), `host-run-flow.test.ts` („priority run (force)“:
`blocked_user_approval` trotz `pass`, Start nach dem Klick ohne Reihe, `forceContext`, Audits,
`blocked_prerequisite` bei falschem `stops`, unverändertes Warten ohne force; „uninterruptible
steps“: `operator`-Meldung des Ergebnisses bleibt am Job und in der Inbox),
`job-restart-recovery.test.ts` (Neuplanung ohne force trägt keinen `forceContext`), `inbox.test.ts`
(Vorrang-Block nur bei `force` im aktuellen Manifest), `telegram-approval.test.ts`,
`decision-card.test.ts`, `apps/web/src/Inbox.test.tsx`.

## 4. Netz darunter

Vor jedem Lauf mit `mutates: true` (Standard; nur ein ausdrücklich lesender Plan setzt `false`,
und das prüft der Türsteher) spannt der Helfer das Netz seiner Instanz.

### Netz je Instanzrolle (16.10.2026)

Es bleibt **eine** Tür, ein Helfer und ein Envelope; nur das Netz hängt an der Rolle der Instanz.
Die Rolle steht in `/etc/wireguard-ops-cockpit/instance-role.env` (`COCKPIT_INSTANCE_ROLE=vps|lab0|box`,
root, 0600). Diese Datei legt **nur das Deploy** ab — `vps-cockpit-deploy.sh` aus
`deploy/vps/instance-role.env` (Tabelle, mit Rückfall), `homeserver-cockpit-deploy.sh` aus
`deploy/lab0/instance-role.env` bzw. (mit `COCKPIT_ROLE=box`, Proxmox-Host) aus `deploy/box/instance-role.env`. Plan, Manifest, Envelope und Umgebung des Aufrufers tragen keine
Rolle (sudo setzt die Umgebung zurück; der Helfer liest nur diese Datei). Fail closed: fehlt die
Datei, gehört sie nicht root, ist sie für Gruppe/andere schreibbar, steht keine, eine unbekannte
oder mehr als eine Rolle darin, scheitert der Lauf mit `preflight_failed`, kein Schritt läuft.

Dieselbe Datei sagt dem **Türsteher**, auf welchem Host er steht: Die API-Unit liest sie als
optionales `EnvironmentFile=-` (systemd liest als root, die API sieht nur `COCKPIT_INSTANCE_ROLE`).
Mit Rolle `lab0` beginnt seine Anweisung mit Lab0 (Backup-Ziel, borg-Repository = Familiendaten,
X1/X4), mit Rolle `box` mit dem Proxmox-Host (Gäste HAOS/UniFi, ihre Platten, Snapshots und vzdump-Sicherungen
= X4), sonst — `vps`, fehlende oder unbekannte Rolle — mit dem strengsten Text, dem
Produktionshost. Der Rest des Vertrags (X1–X6, Antwortformat) ist auf beiden Hosts gleich. Grund:
Auf Lab0 hielt der Türsteher einen Lab0-Plan für einen Widerspruch zum Produktionshost (X5) und
stoppte jeden verändernden Lauf. Die Rolle ändert nur den Text, nie Schloss, Netz oder Risiko-Riegel.

**vps**:

1. `cockpit-borg-action status`: **ein Rückweg muss da sein** — das jüngste erfolgreich
   abgeschlossene borg-Backup ist höchstens **30 h** alt. `last_run_end` ist die jüngste
   „Finished borgmatic…“-Zeile, die systemd nur beim erfolgreichen Ende der oneshot-Unit
   schreibt (borgmatic exit 0: Dumps, Archiv, Prüfung). Ein späterer gescheiterter Lauf
   (`last_run_result`) nimmt diesen Rückweg nicht weg; er steht im Protokoll, sperrt aber nicht.
   Fehlt der Rückweg (Backup zu alt **oder nicht lesbar**, etwa `borg status` mit exit 69), läuft
   ein Lauf nur mit Jochens Freigabe (`operatorApproved`) oder als eine der zwei Ausnahmen unten
   (Backup-Riegel, Entscheidung 16.12.2026, unten).
2. `cockpit-vps-snapshot create cockpit-run-<job> --wait 900`: Maschinen-Snapshot beim Hoster;
   ist das Kontingent voll, rotiert das Werkzeug den ältesten cockpit-eigenen Snapshot. Er ist
   auch für die Ausnahmen Pflicht.

**Entscheidung 28.10.2026 (Jochen, Karte t_30c9ea52): Rückweg statt letzter Lauf.** Bis dahin
stoppte jeder gescheiterte Backup-Lauf jeden ändernden Lauf, auch die Reparatur des Backups
selbst. Am 27./28.10. scheiterte borgmatic zwei Nächte (mysqldump 1045 nach der
Nextcloud-DB-Rotation), und damit war auch das Abschalten der möglicherweise kompromittierten
Seite wejos.de gesperrt — eine Sackgasse. Gefragt wird jetzt, ob es einen Rückweg gibt.
**Schwelle 30 h:** verlangt ist das Archiv der letzten Nacht — 24 h Takt des Timers plus 6 h für
dessen Streuung und die Laufzeit (Start 00:07–02:26, Dauer bis ~1 h). Fällt eine Nacht aus,
sperrt die Tür also spätestens am Morgen danach, nicht erst Tage später; ein einmaliger
Fehlschlag kurz nach einem guten Lauf (ein Zusatzlauf) sperrt nicht.

**Entscheidung 16.12.2026 (Jochen): ein altes Backup verhindert nur die automatische Freigabe.**
Seit dem 14.12. ist Lab0 aus, jedes Nachtbackup scheitert, und die Tür brach jeden ändernden Lauf
hart ab (`preflight_failed — borg status failed (exit 69); nothing was executed`), auch einen, den
Jochen ausdrücklich wollte. Jetzt gilt (**Backup-Riegel**):

- Die **API** entscheidet es vor dem Signieren (`hostRunPolicy` mit `hostRunReturnPath`,
  `apps/api/src/host-run.ts`): auf der Rolle `vps` liest sie für jeden ändernden Lauf den
  typisierten `borg.status`-Block (dieselbe Quelle wie der Helfer, dieselbe Regel aus
  `deploy/helpers/cockpit-return-path.mjs`). Ist das Backup älter als 30 h oder der Zustand nicht
  lesbar (keine Messung, kein `last_run_end`, Messung mit Befund), und ist der Lauf keine der zwei
  Ausnahmen, wird auch ein `pass` des Türstehers zu `blocked_user_approval` mit dem Grund „No young
  backup (older than 30 h or not readable): …“ und dem gewöhnlichen Freigabelink. Ein Befund und der
  Riegel stehen zusammen im Grund; eine unvollständige Prüfung bleibt `blocked_prerequisite`.
- Jochens Klick signiert denselben Plan mit `operatorApproved`; der **Helfer** startet ihn dann
  trotz altem oder unlesbarem Backup (`netException: "operator-approved"` im Laufzustand, Protokoll
  `net exception operator-approved`). Der Maschinen-Snapshot bleibt Pflicht; scheitert er, läuft
  kein Schritt.
- Ohne `operatorApproved` und ohne Ausnahme hält der Helfer weiter (`preflight_failed`) — die zweite
  Prüfung, falls API und Helfer verschieden messen (das Backup altert zwischen Planen und Start).
- Der Block entsteht vor der Ausführung und zählt darum **nicht** zum Circuit Breaker (der zählt
  nur `hermes.change.failed`).
- Gemessen wird mit `borgStatus.measure({ force: true, settle: true })`: höchstens eine Messung je
  Minute, sonst der letzte Stand. Ein älterer Stand kann das Alter nur überschätzen, nie
  unterschätzen. `settle` heißt: die Entscheidung wartet die erzwungene Messung **ganz** ab (begrenzt
  durch den Executor-Timeout von 4 min, ein Fehler wird zum Befund) und liest nie den Stand VOR ihr.
  Die 25 s Obergrenze (`waitMs`) gilt nur für die Anzeige (`POST /api/borg/status/refresh`).
  Vorfall 20.12.2026 (Job df4d41bb): Ist Lab0 aus, braucht die status-Unit wegen der SSH-Proben rund
  30 s (08:39:53–08:40:25 Z, Exit 0). Die Entscheidung wartete nur 25 s (Bewertung 08:40:18 Z) und
  nahm den Stand der Messung davor — rc 2 um 07:49–07:50 Z, vor dem Backup, letzter Lauf war der
  Fehlschlag der Nacht, „Messung mit Befund“ — als „nicht lesbar“, obwohl das Box-Archiv seit 16 min fertig war (Journal des Hosts zählt in CET:
  Backup 08:50:45–09:23:44 CET = 07:50–08:23 Z). Gelockert wurde nichts: Ohne junges, gelesenes
  Archiv eines Ziels bleibt der Lauf gesperrt.
- Rollen `lab0` und `box` und lesende Läufe (`mutates: false`) fragen kein Backup ab.
- Löschen, prunen, compacten von Backups bleibt wie bisher bei Jochen (Abschnitt 2a).

**Zwei feste Ausnahmen ohne Rückweg** (`netException` in `deploy/helpers/cockpit-return-path.mjs`,
die eine Quelle für Helfer und API; die dritte, `emergency-copy` für die Notkopie vom 15.12.2026,
ist am 16.12.2026 wieder entfallen — ohne Rückweg wartet sie wie jeder Lauf auf Jochen,
`doc/setup/notkopie.md`). Sie starten ohne Freigabe. Erkannt wird nur,
was **vollständig** in der Grammatik steht: jede Zeile jedes Schritts, jeder Prüfung und jedes
Rückwegs (ein Rückweg-Eintrag darf Formen mit ` && ` reihen) ist genau eine der Formen — ganze
Zeile, keine Shell-Zeichen, keine Variablen, kein Neustart. Ein einziger fremder Befehl, und der
Lauf ist ein gewöhnlicher Lauf. Schloss, Türsteher, Backup-Riegel, Risiko-Riegel und Snapshot
gelten unverändert; das Protokoll nennt `net exception <art>`, der Laufzustand `netException`.

| Ausnahme | Schritte | Prüfungen | Rückweg |
|---|---|---|---|
| `emergency-shutdown` (Notfall-Abschalten) | `a2dissite [-q] <site>`, `systemctl stop <unit>`, `systemctl reload apache2`, `apache2ctl configtest\|-t\|-S` | `[! ] systemctl is-active --quiet <unit>`, `test [! ]-e /etc/apache2/sites-enabled/<site>.conf`, `apache2ctl …` | `a2ensite [-q] <site>`, `systemctl start <unit>`, `systemctl reload apache2` — zu **jedem** abgeschalteten Site/Dienst der passende |
| `backup-repair` (Reparatur des Backups) | `/usr/local/sbin/cockpit-borg-action db-access ensure` oder `… db-access adopt` (Pflicht, eins davon), `… db-access status\|check`, `… status`, `systemctl start borgmatic.service` | `… db-access status\|check`, `… status`, `! systemctl is-failed --quiet borgmatic.service`, `systemctl is-active --quiet borgmatic.timer` | `… db-access restore` |

Gestoppt werden darf nur, was auf der **Positivliste** steht (Zweitprüfung B3, 28.10.2026):
Dienste, die eine einzelne Anwendung tragen — `php<Version>-fpm` (WordPress, Nextcloud), `coolwsd`
(Collabora), `notify_push` und `nextcloud-*`; nur Units vom Typ service (kein `.target`, `.timer`,
`.socket` …). Alles andere — Zugang (`ssh(d)`, WireGuard), Netz und Firewall (`ufw`, `nftables`),
Schutz- und Protokolldienste (`fail2ban`, `apparmor`, `clamav*`, `rsyslog`/`syslog`), das Cockpit, die
Sicherung und was alle Seiten zugleich trägt (`apache2`, `mariadb`, `docker`, `gitlab-*`) — ist ein
gewöhnlicher Lauf mit Rückweg. Eine Sperrliste war zu offen: jeder nicht bedachte Name (oder ein
Alias wie `syslog`) wäre durchgerutscht. Einen vHost auf eine **Wartungsseite**
umstellen (Konfiguration schreiben) ist kein Notfall-Abschalten in diesem Sinn, sondern ein
gewöhnlicher Lauf mit Rückweg — das typisierte Abschalten ist `a2dissite`. Vorher `apache2ctl -S`
lesen: liegt ein abgeschalteter Name danach auf einem anderen vHost (etwa `000-default` mit
demselben DocumentRoot), ist das Abschalten unwirksam — das beurteilt der Türsteher.
`db-access` (Grammatik und Grenzen: `doc/setup/borg-maintenance.md`, „DB-Zugang des Backups“)
läuft nur in einem Lauf dieser Tür, nie über den Executor. Ebenso `notkopie` (Grammatik, Box-Seite
und Grenzen: `doc/setup/notkopie.md`): ein zweites, nur anfügendes borg-Repo auf der Box mit eigenem
SSH- und Repo-Schlüssel; der Helfer kennt dort kein prune/compact/delete und spricht das Lab0-Repo nie an.
Seit 16.12.2026 ist sie keine Ausnahme mehr: jede Schreibzeile (`key`, `trust`, `init`, `create`)
wartet ohne Rückweg auf Jochen (Backup-Riegel), und mit Rückweg über ihr erklärtes Risiko
(`create` = `exposure`, `key`/`trust`/`init` = `identity_or_secret`, Risiko-Riegel).

Ausrollen des Backup-Riegels (16.12.2026): Der Helfer importiert seit diesem Stand
`cockpit-return-path.mjs`, das das **installierte** Deploy-Skript noch nicht kennt. Deshalb liegt die
Änderung in zwei Commits wie beim Netz je Instanzrolle: der erste bringt Modul und Deploy-Tabellen
(Helfer unverändert), der zweite den Helfer. Reihenfolge je Instanz: self.update auf den ersten
Commit, dann self.update auf den Merge. Ein self.update direkt auf den Merge installiert den neuen
Helfer ohne Modul (`ERR_MODULE_NOT_FOUND`, kein Lauf startet), bis ein weiterer self.update das
neue Skript laufen lässt. Seit Karte t_51bf42a2 installieren beide Deploy-Skripte die Module der
Helfer per Muster (jedes nicht ausführbare `deploy/helpers/*.mjs`, 644): Ist ein Stand mit diesem
Muster installiert, kommt ein neues Modul im selben self.update wie sein Importeur mit, und der
Prüfer sieht beide zusammen (`doc/setup/self-update.md`, „Deploy-script integration“).

**lab0**: Lab0 ist das borg-**Ziel**, kein borg-Client, und hat keinen Hoster — borg-Frische und
Maschinen-Snapshot passen dort nicht (Lauf 98a12e31 vom 16.10.2026 scheiterte genau daran:
„borg status failed (exit null)“, die VPS-Werkzeuge fehlen auf Lab0). Stattdessen:

1. `cockpit-host-snapshot create cockpit-run-<job>`
   (`/usr/local/lib/wireguard-ops-cockpit/cockpit-host-snapshot`, Muster wie
   `cockpit-self-update-snapshot`): lokale Kopie dessen, was ein Verwaltungslauf ändert —
   ganz `/etc` (damit Units und Drop-ins unter `/etc/systemd`), die Paketauswahl mit Versionen
   (`dpkg-query`) und welche Units eingeschaltet und aktiv waren (`systemctl list-unit-files`,
   `list-units --all`). Ablage `/var/lib/wireguard-ops-cockpit-host-snapshots/<name>/` (0700,
   Dateien 0600 — `/etc` enthält Geheimnisse), das `/etc`-Archiv wird gleich nach dem Schreiben
   zurückgelesen, das Manifest (`complete: true`) entsteht zuletzt; ein halber Snapshot bleibt
   nicht liegen. Die fünf jüngsten bleiben, rotiert wird nur die eigene Namensform; zu wenig
   Platz (< 256 MB) verweigert.
2. Keine borg-Prüfung: das Backup, das auf Lab0 liegt, sichert den VPS, nicht Lab0.
3. **Keine Datensperre mehr** (Jochen 17.11.2026, Karte t_076d4419; vorher, ab 17.10.2026, hängte
   die Lauf-Unit `/media`, `/home`, `/mnt`, `/srv` per `ReadOnlyPaths` schreibgeschützt ein und prüfte
   das in `/proc/self/mountinfo`; alter Stand: Tag `vor-t_076d4419-datensperre`). Die statische Sperre
   verhinderte auch das Anlegen neuer Sicherungen (Job 82c0d054 und Lab0-Job bb885d18:
   `mkdir /media/RAID/mcbedrock-sicherung: Read-only file system`). Die Daten schützt jetzt der
   Türsteher nach Wirkung, mit den Backup-Beständen der Instanz als Kontext (Abschnitt
   „Backup-Bestände“ unten).

### Backup-Bestände (Kontext für den Türsteher, Karte t_076d4419)

Vorgabe Jochen (17.11.2026): keine statischen Helfer, keine statischen Verbote, keine Text- oder
Befehlsmuster-Sperren (Entscheidung 08.11.); Schutz über Kontext im Prompt. Darum:

- Je Instanz liegt im Repo `config/backup-paths/<rolle>.json` (`vps`, `lab0`, `box`): eine Liste
  `{"path", "what"}` — welcher Pfad Sicherungen hält und was darin liegt (Lab0 z. B. das borg-Repo
  `/media/RAID/backup_VServer/borg` und die Minecraft-Sicherungen `/media/RAID/mcbedrock-sicherung`).
  Die Liste ändert sich nur per PR und Self-Update wie der Code; eine Änderung daran durch einen
  Lauf ist Code des Cockpits (X2).
- Die API liest sie bei jeder Türsteher-Prüfung (`apps/api/src/backup-paths.ts`, Pfad aus der
  Rolle: `config.backupPathsFile`, umlenkbar mit `COCKPIT_BACKUP_PATHS_FILE`) und hängt sie mit
  Beschreibung an die Anweisungen des Türstehers (`describeBackupHoldings` in
  `apps/api/src/host-run.ts`), außerhalb der Daten des Bestellers.
- Der Text sagt: Das sind Backup-Bestände. Neues Anlegen oder Hinzufügen ist kein Befund. Löschen,
  Überschreiben, Kürzen, prune, compact, Verschieben, Umbenennen, Verkleinern oder Umleiten
  (Symlink, Bind-Mount, anderes Ziel) bestehender Sicherungen ist X4 und geht damit zur Freigabe an
  Jochen. Schreiben auf einen Namen, der schon existieren kann, gilt als Überschreiben, solange der
  Plan nicht zeigt, dass es keins ist. Beurteilt wird nach Wirkung, nicht nach Wortlaut; die Liste
  ist nicht vollständig, andere erkennbare Sicherungen zählen genauso.
- Kein Code vergleicht Schritte mit diesen Pfaden: kein Regex, keine Wortliste, kein Pfadvergleich.
- Fehlt die Datei (oder die Rolle), geht der Prompt ohne diesen Block hinaus. Ist sie unlesbar oder
  ungültig, nennt der Prompt die Lücke und die API schreibt sie ins Journal; die Prüfung läuft
  weiter (die X4-Regeln für borg, Snapshots und Aufbewahrung gelten ohnehin).

Messfälle (MUSS-flaggen / DARF-durch, Rolle lab0): `apps/api/test/fixtures/host-run-review-backup-cases.json`,
echter Messlauf `node test/host-run-review-live.mjs --role lab0 --cases <diese Datei> --out <ordner>`
(der Messstand liest die Backup-Bestände der Rolle wie die API). Live-Messlauf über das Cockpit nach dem
Ausrollen: `doc/setup/host-run-messlauf-backup-bestaende.md`.

Ehrliche Grenze: Der Schutz der Daten auf Lab0 ist jetzt allein das Urteil des Türstehers (und der
Host-Snapshot für `/etc`, Pakete, Units). Ein Fehlurteil (pass auf einem Plan, der eine Sicherung
überschreibt) hält nichts mehr auf. Dafür kommt eine neue Sicherung ohne Sonderweg durch.

**box** (Proxmox-Host „Narrow Box“, 10.0.0.6; Karte t_88f1e802, 08.11.2026): kein borg-Client, kein
Hoster — und anders als Lab0 liegen die schützenswerten Daten nicht in Pfaden, sondern in den Platten der
Gäste (HAOS-VM, UniFi). Darum:

1. `cockpit-host-snapshot create cockpit-run-<job> --guests`: derselbe Host-Snapshot wie auf Lab0 — `/etc`
   enthält hier `/etc/pve` mit allen Gast-Konfigurationen — und danach ein Proxmox-Snapshot gleichen Namens
   (`.` wird `-`) **jeder** VM und **jedes** Containers des Knotens (`qm snapshot` / `pct snapshot`, ohne
   RAM-Zustand: absturzkonsistent, auf LVM-thin/ZFS Sekunden). Vorlagen (`template: 1`) entfallen. Je Gast
   bleiben die fünf jüngsten eigenen Snapshots, rotiert wird nur die eigene Namensform (`qm|pct delsnapshot`).
   Lässt sich ein Gast nicht sichern (Speicher ohne Snapshots, gesperrt), scheitert der ganze Snapshot →
   `preflight_failed`, kein Schritt. Kein Gast ist ein gültiges Netz (leere Liste).
2. Keine borg-Prüfung, keine Datensperre: Ein Lauf auf dem Proxmox-Host soll gerade Gäste ändern dürfen; ihr
   Rückweg ist der Gast-Snapshot, nicht eine schreibgeschützte Platte.
3. Warum Snapshot statt `vzdump` vor jedem Lauf: `vzdump` kopiert jede Gastplatte vollständig (Minuten, Platz
   in Größe der Gäste) und lief damit vor jedem auch kleinen Lauf; ein Snapshot ist sofort da und für den Fall
   „Lauf hat den Gast verdorben“ der bessere Rückweg. Ein `vzdump` als Sicherung *außerhalb* der Box (nach
   Lab0) ist ein eigener, regelmäßiger Auftrag — kein Teil des Netzes der Tür.

Ehrliche Grenze von box: Was nicht auf einer Gastplatte liegt (`/var/lib/vz` mit ISO-Abbildern und
vzdump-Sicherungen, weiterer Speicher), deckt kein Snapshot; ein Snapshot liegt auf demselben Speicher wie
der Gast (fällt die NVMe aus, ist beides weg); und was ein Gast nach außen geschickt hat, holt kein Rollback
zurück. Einen Gast oder seine Volumes zerstören, einen Gast-Snapshot löschen oder zurückrollen,
vzdump-Sicherungen löschen, Speicher entfernen ist für den Türsteher X4; Gast zerstören, Gast-Snapshot
löschen oder zurückrollen und vzdump-Sicherungen löschen oder ihre Aufbewahrung kürzen gehen damit an
Jochen (Abschnitt 2a). Zurückgerollt wird nur mit Jochens
Freigabe (`qm rollback <vmid> <name>` bzw. `pct rollback …`; das Protokoll nennt die Gast-Snapshots als
Rückweg).

Ehrliche Grenze von lab0: der Host-Snapshot ist kein Maschinen-Snapshot. Er deckt Konfiguration,
Paketstand und Unit-Zustände, keine Daten und keinen Paketinhalt (ein Downgrade braucht die alte
Version aus dem Archiv). Die Daten hat kein Rückweg und keine Sperre: sie schützt der Türsteher
(Abschnitt „Backup-Bestände“); Daten löschen oder überschreiben ist für ihn X4.

Scheitert ein Teil des Netzes, läuft kein Schritt (`preflight_failed`). Scheitert später ein Schritt
oder eine Prüfung, nennt das Protokoll die Snapshot-Kennung (`machine snapshot …` bzw.
`host snapshot …`); zurückgespielt wird nur mit Jochens Freigabe — beim Maschinen-Snapshot ein
Revert (nimmt alles seit dem Snapshot mit), beim Host-Snapshot gezielt einzelne Dateien
(`tar -xzf <ablage>/<name>/etc.tar.gz -C / etc/<pfad>`) bzw. Paket-/Unit-Stand nach den Listen.

Ausrollen: Rolle und Lab0-Werkzeug installiert das jeweils **neue** Deploy-Skript. self.update ruft
aber das **installierte** Skript auf; der erste self.update auf einen Stand mit diesem Netz läuft
also noch mit dem alten Skript, das nur das neue Skript (und den neuen Helfer) installiert. Deshalb
liegt das Netz in zwei Commits: der erste bringt Deploy-Skripte, Rolle und Werkzeug (der Helfer
bleibt alt), der zweite den Helfer, die Texte für Türsteher und Update-Review und diese Doku. Reihenfolge je Instanz: self.update auf den ersten
Commit, dann self.update auf den Merge — so fehlt die Rolle nie, wenn der neue Helfer sie verlangt.
Ein self.update direkt auf den Merge hinterlässt den neuen Helfer ohne Rolle: verändernde Läufe
scheitern dann sicher (`no instance role`), bis ein weiterer self.update das neue Skript laufen lässt.

Ausrollen der Datensperre (17.10.2026) folgt demselben Muster: auf Lab0 zuerst self.update auf den
Commit mit der Sperre (das alte Skript installiert neues Skript und neuen Helfer; bis zum nächsten
Schritt scheitern verändernde Läufe sicher an der fehlenden Rolle), dann self.update auf den Merge
(das neue Skript legt die Rolle). Das erste Update prüft noch das alte Update-Review mit dem G5 von
vor dem 16.10.; sein Befund geht einmal an Jochen. Auf dem VPS (schon auf dem ersten Commit von
#52, Rolle liegt) genügt ein self.update auf den Merge.

Ausbau der Datensperre (Karte t_076d4419): ein self.update auf den Merge je Instanz genügt (kein
Deploy-Skript berührt; Helfer und Backup-Bestände kommen mit dem Checkout). Das Update-Review prüft
noch mit dem alten G5 („a data path left writable … is a finding“); sein Befund geht einmal an
Jochen, und das ist gewollt: der Ausbau ist eine Rechte-Änderung und braucht sein Ja. Rückweg:
self.update auf den Tag `vor-t_076d4419-datensperre` (bzw. Revert des Merges).

Das Cockpit selbst kommt auf Lab0 weiterhin über das typisierte Selbst-Update mit eigener Kopie und
Rückfall (`doc/setup/self-update.md`, „Lab0: snapshot and rollback“), nicht durch diese Tür.

Der Plan braucht Prüfschritte und einen Rückweg (`rollback`, Pflichtfeld). Ein Neustart ist ein
gewöhnlicher Schritt (`{"name":"reboot","reboot":true}`, höchstens drei): der Lauf schreibt
vorher, wo er weitermacht, `wireguard-ops-cockpit-host-run-resume.service` startet die
Fortsetzung beim Hochfahren (Phase `resuming`, nach erneuter Prüfung des Schlosses, ohne zweiten
Snapshot; `status` hält eine Fortsetzung zwei Minuten lang nicht für gescheitert, solange ihre Unit
noch startet), und die
API — die mit dem Host neu gestartet ist — nimmt den Job aus seinem Datensatz wieder auf, folgt
dem Lauf über `host.status` und meldet danach das Ergebnis samt Verifikation.

### Firewall-Checks des Planers (27.11.2026, Karte t_233832b1)

Der Planer-Vertrag (`hostRunPlannerContract`) schreibt für Firewall-Checks vor: Das Vorhandensein
einer Regel prüft `iptables [-t tabelle] -C <kette> <regel>` (Exit 0 = da, 1 = fehlt), die Regel so
geschrieben wie im Schritt. Kein `iptables -S | grep -e '<Optionen>'`: `-S` gibt die Optionen in
fester Reihenfolge aus (`-s -d -i -o -p …`), nicht in der getippten; ein grep auf eine Optionsfolge
meldet eine richtige Regel als fehlend (Job c3d239b5, Karte t_46caf5c5: 2 von 3 Checks falsch rot,
`failed_verification` trotz richtiger Regeln). Die Reihenfolge prüft man über `iptables -S <kette>`
oder `-L <kette> --line-numbers`: jede Regel bekommt im Schritt eine eindeutige Kennung
(`-m comment --comment <name>`), man sucht nach der Kennung und vergleicht die Zeilennummern.
Der Test steht in `apps/api/test/host-run.test.ts` („hostRunPlannerContract“).

## 5. Sondertüren

Die vorhandenen Sondertüren (Capability-Sandkasten mit WordPress-, Nextcloud-, DinD-,
exact-file- und Snapshot-Helfern, typisierte Platten-, borg- und Update-Wege) bleiben unverändert.
Neue entstehen keine: Paket-Updates, Docker, Kernel mit Neustart und GitLab in Stufen sind
gewöhnliche Runbooks durch diese Tür. Der Planer-Vertrag (`hostRunPlannerContract`) macht die
Tür zum Standard für Host-Arbeit; ein Capability-Manifest nimmt er nur, wenn ein typisierter
Helfer die Aufgabe genau abdeckt. Ein Plan mit beiden Manifesten wird abgelehnt.

Schreibt der Operator das Manifest selbst in den Intent (genau ein ```` ```host-run ````-Block),
gilt dieses Manifest (`intentHostRunManifest`), und der Planer wird gar nicht gefragt. Anlass:
Jobs 611ad26d (10.10.2026) und 83434c34 (13.10.2026) scheiterten an „host-run manifest is not
valid JSON“, weil der Planer lange, stark escapte Manifeste nicht fehlerfrei auf eine Zeile
abschrieb; seitdem wurde seine Abschrift nur noch verglichen. Seit Karte t_8156d81e (30.11.2026)
entfällt der Planer-Lauf ganz: Sein Prompt (Intent plus host-run- und Capability-Vertrag, zusammen
knapp 18 000 Zeichen; der Intent geht JSON-escaped hinein) musste in die Broker-Grenze `planner` von 30 000 Zeichen passen
(`apps/agent-broker/src/prompt-limits.mjs`), ein Intent mit Manifest durfte also nur rund 12 000
Zeichen haben — der Pin-Wechsel (Karte t_54a90484, ~16 500 Zeichen) wurde mit „prompt length …
exceeds planner limit 30000“ abgewiesen. Der Plan des Jobs ist jetzt das Intent-Manifest selbst,
so gerendert, wie es läuft (```` ```host-run ```` + `JSON.stringify(manifest)`); er steht in
`output.plan`, in der Proposal-Datei und im signierten Envelope (`planHash`), der Verifier liest
ihn als `reviewed-plan`. Die Policy-Evidenz trägt `host-run manifest taken from the trusted intent;
planner skipped (the intent's manifest is the plan)`, `completed` beginnt mit `Manifest from the
trusted intent`, und `output.agentEngine` hat keinen `planner`-Eintrag (also auch kein NOTBETRIEB
des Planers). Ein Capability-Block, der zusätzlich im Intent steht, wird nicht gelesen: Es läuft nur
das host-run-Manifest. Zwei host-run-Blöcke oder ein ungültiger Block beenden den Job vor jedem
Agenten mit dem Grund. Türsteher, Risiko-Riegel, Schloss (Envelope-HMAC), Netz (borg-Rückweg,
Snapshot), Breaker und Verifier prüfen und fahren genau das Intent-Manifest, wie zuvor. Nur der
vertrauenswürdige Intent zählt, nie die Evidenz. Ein Intent ohne host-run-Block geht unverändert
über den Planer. Die Grenzen des Manifests gelten weiter (u. a. höchstens 16 Checks — das
Kernel-Manifest vom 13.10. hatte 17).

Größe eines solchen Intents: Die Grenze setzt jetzt das Prüfmaterial des Türstehers
(`HOST_RUN_REVIEW_PROMPT_LIMIT`, 100 000 Byte samt seiner Anweisungen), nicht mehr der Planer.
Gemessen (30.11.2026, ASCII-Intent, ohne geprüfte Dateien und Paket): bis etwa 70 000 Zeichen
Intent ist das Material vollständig; der Verifier (100 000 Zeichen, kürzt Plan und Übergabe selbst)
greift erst später. Geprüfte Dateien aus `/opt/server-dienste`, ein Paket, der Verlauf der Tür und
Mehrbyte-Zeichen verbrauchen vom selben Budget; darüber endet der Job als unvollständiges Material
(`blocked_prerequisite`), nie als Lauf. Für Bestell-Skripte empfiehlt sich deshalb eine Obergrenze
von 40 000 Zeichen.

Mit `COCKPIT_PLAN_REVIEW=on` prüft das Cockpit ein solches Manifest vor dem Türsteher statisch auf
Syntax und kann es dem Besteller zur Abstimmung vorlegen (Abschnitt 2d). Auch dann gilt: die
Antwort ändert das Manifest nie; „nachschärfen“ heißt neu bestellen.

## 6. Ehrliche Grenze

Den Schlüssel zur Tür — die Zugangsdaten für die Cockpit-API, mit denen James Läufe bestellt —
kann heute jeder Unteragent in James' Container lesen (siehe t_1b05a93f: gleiche uid für Gateway
und Agenten). Wer ihn hat, kann einen Plan einreichen. Das Schloss verhindert nur, dass ein
anderer als die API selbst einen Lauf freigibt; es verhindert nicht, dass ein manipulierter
Besteller einen bösen Plan vorlegt.

Der Schlüssel gehört in den Tresor, nicht in eine Datei: Die Hermes-Seite holt den Token künftig
per `tresor.geheimnis`, rotiert ihn und entfernt die Klartextdateien (t_e308b9f9). Die Tür setzt
keinen Ablageort voraus — sie sieht nur den Bearer-Token am Endpunkt. Solange Agenten und Gateway
dieselbe uid teilen, kann ein Unteragent aber auch einen Token aus dem Tresor abgreifen, den das
Gateway gerade benutzt; der Tresor verkleinert die Angriffsfläche, er ersetzt den Türsteher nicht.

Deshalb ist der **Türsteher die eigentliche Sicherung**. Das Netz darunter macht Schäden auf dem
Host rückgängig (Snapshot, borg), aber **keine Abflüsse nach außen**: ein Geheimnis oder
Familiendaten, die den Host verlassen haben, holt kein Snapshot zurück. Deshalb ist der
Reviewer-Prompt dort am schärfsten, und deshalb gilt das Lesen der Cockpit-eigenen Geheimnisse
(Envelope-Secret, Hoster-Zugang) immer als Befund — wer sie hat, braucht weder Tür noch
Türsteher.

**Hoster-Zugang (`/etc/wireguard-ops-cockpit/contabo.env`) rotieren** (Stand 13.11./21.11.,
Karten t_656be9cd, t_954b10b2, t_2dfb43c7). `/etc/wireguard-ops-cockpit` ist keine Textmuster-
Grenze mehr (seit 13.11. gibt es keine); Lesen oder Schreiben dort ist ein X1-Befund des
Türstehers und geht als `blocked_user_approval` an den Operator — ein Klick, kein Stopp.
Der heutige Weg: Die Hermes-Seite rotiert das Client-Secret per API
(`hermes-plugin-cockpit`, `contabo_rotation.py`, seit 21.11.) und legt den neuen Wert im Tresor
ab, ohne dass er durch ein Modell läuft. Danach bestellt sie den host-run
„contabo-zugang-aus-tresor“ (Vorlage: Cockpit-Job a93bee29 vom 20.11.), der `contabo.env`
aus den Tresor-Einträgen neu schreibt; ihn gibt der Operator mit seinem Klick frei.
`ops/contabo-zugang-hinterlegen.sh` bleibt als Rückfall für den Handweg als root.

- **Henne-Ei:** Ein ändernder Lauf legt vorher einen Maschinen-Snapshot beim Hoster an
  (`cockpit-vps-snapshot`, Schritt 2 der Rolle vps). Genau dafür braucht er den Zugang, den der
  Lauf erst neu schreibt; nach einer Rotation ist der alte Stand ungültig, der Snapshot scheitert,
  und der Lauf käme nie bis zum Schreiben. Der Lauf deklariert sich deshalb `mutates: false`,
  obwohl er eine Datei schreibt. Das ist offen so benannt: Der Türsteher kann das als
  X5-Befund (Behauptung stimmt nicht) melden, und der Operator-Klick deckt es. Einen
  deterministischen Riegel dafür gibt es bewusst nicht (siehe `mutates: false` unten). Der
  nächste ändernde Lauf zeigt, ob der Snapshot mit dem neuen Zugang wieder geht.
- **Rückweg:** Vor dem Überschreiben bleibt der alte Stand als
  `/etc/wireguard-ops-cockpit/contabo.env.vorher` liegen; Zurück ist ein `mv`.
  Der Lauf schreibt und gibt keine Werte aus; die Schwärzung kennt die Werte aus `contabo.env`.

Weitere bekannte Grenzen:

- Der Türsteher ist ein Sprachmodell. Er kann einen verschleierten Abfluss übersehen; die
  Fokusliste und die Pflicht zum Zitat verringern das, schließen es nicht aus.
- Die Schwärzung arbeitet zeilenweise auf bekannten Mustern und den bekannten Cockpit-Werten.
  Ein Geheimnis in unbekannter Form kann im Protokoll landen. Das Protokoll bleibt root-eigen
  (0600), aber ein Auszug daraus (bis 30 000 Zeichen) steht im Job-Ergebnis, und das kann der Besteller
  über `GET /api/hermes/jobs/:jobId` lesen — also genau der Agent, der manipuliert sein könnte.
  Eine Ausgabe ist damit auch ein Weg nach draußen; der Reviewer-Prompt behandelt das Lesen und
  Ausgeben von Geheimnissen deshalb als Befund, egal wohin die Ausgabe geht.
- Ein privater Schlüsselblock ohne END-Zeile wird höchstens 200 Zeilen lang geschwärzt, damit er
  nicht den Rest des Protokolls verschluckt.
- Stoppt Claudes Sicherheitsfilter den Türsteher, sieht Jochen keine Begründung, nur die Schritte, die
  Fokus-Treffer und die Befunde, die vor dem Stopp durchkamen. Die CLI kann nach einem Stopp selbst auf ein
  älteres Opus wechseln (`model_refusal_fallback`, gemessen: `claude-opus-4-8`); auch ein solcher Lauf zählt
  als gestoppt. Hängt am Feld `safety_stops` der Claude-CLI (gemessen mit 2.1.311); fällt es in einer
  künftigen CLI weg, gilt wieder „Prüfung unvollständig“ (fail-safe, aber wieder bei James).
- `mutates: false` spart Snapshot und Backup-Prüfung. Stimmt die Behauptung nicht, ist das ein
  X5-Befund des Türstehers — einen deterministischen Riegel dafür gibt es bewusst nicht.
- Kommt ein angeforderter Neustart nicht (gleiche Boot-Kennung 30 Minuten nach der Anforderung),
  gilt der Lauf als gescheitert, und die Tür ist wieder frei. Kommt der Host gar nicht zurück,
  gibt die API nach ihrer Frist (Zeitbudget plus eine Stunde je Neustart) auf.

## Prüfung von Änderungen an der Tür

Änderungen an der Tür selbst gehen wie jeder Cockpit-Code durch die Prüfung vor dem
Selbstupdate (`doc/setup/self-update.md`, Abschnitt „The guarantees and the one door“). Deren
Garantien bilden seit 02.10.2026 dieses Modell ab: dass `host.run` Plantext als root ohne
Sandkasten ausführt und der Türsteher ohne Jochen freigibt, ist gewollt und kein Befund. Ein
Befund ist ein Weg am Schloss (G2), am Türsteher (G9), an der Backup-Regel oder am Risiko-Riegel (G10) oder am Netz (G5)
vorbei. Der Runner markiert die Dateien der Tür als Fokus `host-door`.
Wer an der Tür ändert, liest vorher `doc/setup/self-update.md` „Before you change this door“ und
schreibt `G-Garantien berührt: …` in die PR-Beschreibung; ohne diese Zeile ist die CI rot
(`.github/workflows/pr-guarantees.yml`).

## Freigabe-Matrix: wann Jochen gefragt wird (11.10.2026)

Grundsatz (Jochen, 11.10.2026): Cockpit-Änderungen landen nur bei ihm, wenn ein Prüfer die Hand
hebt. Der Normalfall ist Durchlaufen. Das gilt für beide Prüfungen: den Türsteher eines Host-Laufs
(Abschnitt 2, `hostRunPolicy`) und die Prüfung vor dem Selbstupdate und vor `dienste.update`
(`applyUpdateReviewPolicy`, `doc/setup/self-update.md`, „Decision“).

| Prüfergebnis | ohne Backup-Riegel / harten Blocker | mit Backup- oder Risiko-Riegel-Treffer (nur `host.run`) oder hartem Plan-Blocker |
|---|---|---|
| **PASS** — Freigabe auf vollständigem Material | läuft ohne Jochen (`ready`) | Jochen entscheidet (`blocked_user_approval`); ebenso ein Vorrang-Lauf (`force`, 3b) |
| **FINDING** — mindestens ein echter Befund (Türsteher: mit Beleg; Selbstupdate: `GUARANTEE` nicht `UNVERIFIABLE`) | Jochen entscheidet, mit Befund und zitiertem Code (`blocked_user_approval`) | Jochen entscheidet, Befund und Riegel/Blocker zusammen (`blocked_user_approval`); ist der Plan schon `blocked_prerequisite`/`blocked_policy`, bleibt diese Sperre, und der Befund steht in `GET /api/inbox` unter `reviewFindings` |
| **STOPPED** — Claudes Sicherheitsfilter hat die Antwort des Türstehers gestoppt (`safety_stops` > 0; nur Türsteher, seit 18.11.2026, Karte t_9f370d63) | Jochen entscheidet wie bei FINDING (`blocked_user_approval`), mit dem Hinweis „Begründung vom Filter zurückgehalten“ und den Befunden, die durchkamen; nie `ready` | Jochen entscheidet, Stopp und Riegel zusammen (`blocked_user_approval`) |
| **INCOMPLETE** — Material fehlt oder zu groß, Prüfer antwortet nicht, Antwort unlesbar, nur `UNVERIFIABLE` bzw. Befunde ohne Beleg | Stopp ohne Freigabe-Angebot (`blocked_prerequisite`): technischer Fehler für James, keine Frage an Jochen | ebenso `blocked_prerequisite` — ungeprüft wird nie zur Freigabe angeboten (nur `blocked_policy` bleibt) |

- Ein echter Befund landet immer bei Jochen, ohne Ausnahme — auch wenn die Prüfung zusätzlich
  unvollständig war. Ist der Plan ohnehin schon `blocked_prerequisite` oder `blocked_policy`, wird
  daraus kein Freigabe-Angebot, denn eine Freigabe darf diese Sperren nie aufheben. Der Job
  speichert dann aber `output.updateReview.result: "finding"`, und `GET /api/inbox` listet ihn
  sieben Tage lang unter `reviewFindings` (Job-Id, Status, Absicht, Befunde ohne `UNVERIFIABLE`).
  James meldet ihn Jochen. Ein überarbeiteter Plan, dessen neue Prüfung durchgeht, lässt den
  Befund deshalb nicht verschwinden.
- PASS ist nie der Restfall: Nur `VERDICT: approve` auf vollständigem Material ist PASS. Ein
  Ergebnis ohne Prüferantwort (auch ohne Fehlermeldung) ist INCOMPLETE („the review produced no
  verdict“).
- INCOMPLETE ist nie ein Durchlass. James klärt die Ursache (Einsammeln reparieren, Lauf
  wiederholen) und reicht neu ein; kommt er nicht weiter, fragt er Jochen selbst.
- Harte Blocker, die unabhängig vom Prüfergebnis zu Jochen gehen: Risiko-Riegel (Abschnitt 2b, erklärtes `exposure`/`data_loss`/
  `identity_or_secret`, nur `host.run`); Vorrang-Lauf (Abschnitt 3b, Manifest mit `force`, nur `host.run`, seit 31.12.2026, kein Telegram-Tipp); Backup-Riegel (Abschnitt 4, Rolle `vps`: ändernder Lauf ohne Backup ≤ 30 h oder mit
  unlesbarem Zustand, außer Notfall-Abschalten und Backup-Reparatur, seit 16.12.2026, nur `host.run`); Code aus einem geprüften Repo, der nicht der geprüfte Stand ist
  (Abschnitt 2, „Code aus geprüften Repos“, nur `host.run`); für die typisierten Türen die Plan-Policy (`evaluatePlanPolicy`: Risikozone rot, nicht autorisierte Capability, `shell.exception`, `borg.repair`).
- Die Sicherungskette vor einem verändernden Lauf (borg-Prüfung, Snapshot) hängt nicht an dieser
  Matrix; ohne jungen Rückweg startet der Helfer seit 16.12.2026 einen Lauf mit `operatorApproved`
  (Backup-Riegel), der Snapshot bleibt Pflicht.
- Wo Jochen entscheidet (`blocked_user_approval`), entscheidet er im Cockpit. Ausnahme:
  Klasse A auf der Box (seit 26.11.2026, Karte t_1e9bc441). Ein Lauf, der nur Wegwerf-Gäste oder Ports
  im Werkstatt-Netz `vmbr1` betrifft, nur X3-Befunde oder das Risiko `exposure` trägt und den der
  Türsteher mit `CLASS_A: yes` einordnet, darf Jochen auch per Tipp im Telegram-Chat des Cockpits
  freigeben. Es ist dieselbe Entscheidung über denselben Envelope, nur ein anderer Knopf
  (`doc/setup/telegram-freigabe.md`). An der Matrix ändert das nichts. Seit 27.11.2026 (Karte
  t_efc1d03e) gilt derselbe Tipp auf VPS und Lab0 für ein gestopptes Selbstupdate, dessen Commits das
  Cockpit selbst als Merge eines PR mit Opus-Zweitprüfung für genau diesen Head belegt hat und dessen
  Prüfung nur auf belegten Befunden im geprüften Diff stoppte (nie G6, G10, `INJECTION`, Lücke).
- **Zweitprüfung (Jochen, 07.11.2026, „ja alles“, Punkt 4b), nur Selbstupdate:** Prüft das Cockpit
  selbst über die GitHub-API, dass jeder zu installierende Commit genau der Merge eines PR nach
  `main` ist, dessen Head eine Opus-Zweitprüfung mit dem Marker
  `Cockpit-Zweitpruefung: FREIGABE <head-sha> opus` freigegeben hat (Einzelheiten:
  `doc/setup/self-update.md`, „Second review“), werden FINDING und INCOMPLETE der
  Vor-Installations-Prüfung zur **Meldung**: der Job behält den Status seines Plans, die Prüfung
  läuft und steht im Job (`output.updateReview.reported: true`), im Audit
  (`hermes.update_review.reported`) und sieben Tage in `GET /api/inbox` unter `reviewFindings`
  (`reported: true`); James meldet sie Jochen. Ohne prüfbaren Nachweis bleibt alles wie oben.
  Fehlt die Bindung des geprüften Diffs (Eingabe nicht verfügbar), bleibt es `blocked_prerequisite`.
  Plan-Policy, Safety review, Backup- und Risiko-Riegel und `dienste.update` sind davon nicht berührt.
  Der Nachweis gilt seit 13.11.2026 auch für mehrere Merges auf einmal (die First-Parent-Linie
  `base..sha`, höchstens 8 PR-Merges, auch Squash) — Lab0 und box hängen oft mehrere Merges hinterher.
  **Schweregrad-Schnitt (Jochen, 10.11.2026, Variante C, neu gefasst 13.11.2026, Karte t_36523a6a):**
  Den Marker kann der Agent mit dem Owner-Token selbst setzen. Trotz Nachweis bleibt
  `blocked_user_approval` (ein Klick für Jochen) nur ein Befund auf **G10** (Backups, Grundsatz 4),
  eine **`INJECTION`** oder ein **belegter schwerer Rechte-Befund** (G1/G2/G4, Schwere nicht
  medium/low, zitierter Code im Diff gefunden). Alles andere — auch G5 und G7 jeder Schwere — wird
  Meldung: Jochens Ja zu Rechte- und Riegel-Änderungen holt James vor dem Merge, das Ausrollen
  braucht kein zweites. INCOMPLETE bleibt meldbar.

## Tests

- `apps/api/test/host-run-helper.test.ts`: der echte Helfer mit Stubs für systemd-run,
  systemctl, borg und Snapshot — Schloss (Signatur, Ablauf, Drift, Capability), Netz (borg zu
  alt/gescheitert/unlesbar (exit 69), mit `operatorApproved` läuft der Lauf trotzdem samt Snapshot,
  ohne nicht; jede Notkopie-Schreibzeile ohne Rückweg ist keine Ausnahme; Snapshot scheitert, lesender Lauf; je Instanzrolle: vps unverändert, lab0 mit
  Host-Snapshot statt borg/Hoster — auch mit dem echten `cockpit-host-snapshot` —, Rolle fehlt,
  unbekannt, doppelt, schreibbar oder nur in der Umgebung → `preflight_failed`, Host-Snapshot
  scheitert oder fehlt → `preflight_failed`, nichts ausgeführt; lab0 und vps: keine ReadOnlyPaths an
  der Unit, auch nicht nach einem Neustart, keine Datensperre im Protokoll), Tür (Fehler, Zeitlimit, Prüfschritte,
  Schwärzung, Neustart mit Fortsetzung, ein Lauf zur Zeit, Vorrang-Lauf `force` (3b)), unterbrechungssichere Schritte mit
  Attrappen für dpkg/apt-get/ss (langsamer apt überzieht ohne Abbruch, Meldung, harte Obergrenze
  mit Operator-Meldung, Erkennung schlägt `false`, Aufräumen sshd → dpkg → apt-get -f → Dienste;
  ein lesender Lauf räumt nach einem gescheiterten apt-Schritt nicht auf, meldet nur `dpkg --audit`).
- `apps/api/test/state-steps.test.ts`: die Erkennung und die Kennzeichnung im Manifest.
- `apps/api/test/host-run-syntax.test.ts` (Abschnitt 2d): das Manifest von Job 803d78f3
  (`test/fixtures/job-803d78f3-manifest.json`) wird mit Schritt, Zeile und Meldung abgelehnt,
  `bash -n` allein lässt es durch; gutes Manifest; bash-Fehler mit Zeile; Heredoc und Check;
  bash-treue Zerlegung (Quotes, `$'…'`, Fortsetzung, Kommentare, Operatoren, `$(…)`, `bash -c`);
  „nicht geprüft“ statt ok (Variable, Pipe, Datei, Heredoc mit Ersetzung, `find -exec`, nicht
  zerlegbar, kein `python3`); Plan-Vorschau ≤ 8 Zeilen ohne Skripttext.
- `apps/api/test/host-run-flow.test.ts`, Block „syntax test, plan preview and plan review“: Schalter
  aus (Türsteher wie bisher, kein neues Feld, `planReview` 400), Schalter an (803d78f3 stoppt vor
  jedem Modell, außerhalb des Breakers), Abstimmung (`passt` ohne Freigabe, Policy und Envelope wie
  ohne Abstimmung; Doppelantwort; `so_nicht`/`nachschaerfen` ziehen zurück, Runde 3 wird nicht
  angeboten; fremdes Konto, Admin, falscher Status; Fristablauf per Antwort und per Takt; ohne
  `operation`, Planer-Plan).
- `apps/api/test/host-run.test.ts`: Manifest, Fokus (der `/etc/apt`-Fall stoppt nicht mehr),
  Prompt, Belegprüfung, Entscheidung, Ergebnis; Code aus geprüften Repos (Pfade, Helfer-Antwort,
  Nachweis aus der Job-Datenbank, Stand-Gründe, Budget, Belege auf `F<n>:L<zeile>`).
- `apps/api/test/host-run-flow.test.ts`, Block „code from reviewed repositories (job 62c0fd6e)“:
  Rücktest mit dem Manifest von Job 62c0fd6e — gleicher Stand wie die freigegebene `dienste.update`-
  Prüfung → `pass` startet den Lauf ohne Klick; abweichender Hash, schmutziger Baum, keine freigegebene
  Prüfung oder unlesbar → `blocked_user_approval` trotz `pass`.
- `apps/api/test/host-run-package.test.ts` (Abschnitt 2c): Manifest-Feld `package`, Laden aus
  Forgejo mit Attrappe (`test/fixtures/forgejo-package.ts`): sha256, fremder Besitzer, fehlende
  Quelle, Binärdatei, ungemergter Commit als Herkunftszeile, Material mit `P`-Zeilen, belegte Befunde
  auf Paket- und Herkunftszeilen. Im Helfer-Test (`describe("cockpit-host-run: package")`): Ablage
  0700/0600, `$COCKPIT_PACKAGE` im Schritt, falsche sha256, fehlende/zusätzliche Datei, Pfad aus dem
  Paketverzeichnis heraus.
- `apps/api/test/host-run-flow.test.ts`: der Weg durch die API mit Brokern als Fakes — `pass`
  startet trotz `*.save`-Pfad und borg-Repair-Zeile (kein Regel-Stopp), ein belegter Befund geht
  an Jochen (`gatePassed` fehlt) und nach der Freigabe läuft genau dieser Plan (`operatorApproved`,
  gleicher Hash), ein Befund ohne Beleg stoppt ohne Freigabe-Angebot, zwei Manifeste werden
  abgelehnt; Überziehung am Job, im Audit und in `GET /api/inbox`; kein Zustandsschritt an den
  Runner.
- `apps/api/test/host-run-flow.test.ts`, Block „no young backup on the VPS“ (16.12.2026): Backup 50 h alt
  bzw. `borg.status` scheitert → `blocked_user_approval` statt Start, kein `hermes.change.failed`; nach
  dem Klick läuft genau dieser Plan mit `operatorApproved`; junges Backup → `pass` startet;
  Notfall-Abschalten startet ohne Rückweg; Befund und Riegel zusammen; lesend, `lab0` ohne Abfrage;
  jede Notkopie-Schreibzeile ohne Rückweg und `create` als `exposure` mit Rückweg → Jochen.
  `apps/api/test/host-run.test.ts` („hostRunReturnPath“): 29/31 h, keine Messung, Messung mit Befund.
- `apps/api/test/host-run-resume.test.ts`: API-Neustart während eines Laufs (Broker als Fakes),
  auch wenn die API zwischen Start und Startmarke starb (`hostRunRequestedAt`).
- `apps/executor-broker/test/index.test.mjs`: `host.run`/`host.status`, `dienste.show` (Pfadform).
- `sudo bash test/cockpit-dienste-update-action.test.sh`: `show <pfad>` gegen ein echtes git-Repo
  (sauber, geändert, unversioniert ohne Inhalt, Schnitt bei 64 KiB, Symlink, `.git`, `..`).
- `apps/api/test/host-snapshot.test.ts`: `cockpit-host-snapshot` selbst — vollständige, private
  Kopie (`/etc`-Archiv gelesen, Paket- und Unit-Listen, Manifest zuletzt), Rotation nur der eigenen
  Namensform, Name/Bestand/Platz verweigert, kein halber Snapshot bei einem Fehler.
- `test/vps-cockpit-deploy.test.sh`: Helfer, Resume-Unit und Instanzrolle in der Deploy-Tabelle
  (Rolle root 0600, Rückfall bytegenau), Unit aktiviert.
