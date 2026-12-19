# Ausweichziel Box im Nachtbackup (Karte t_c0f49629)

**Auftrag (Jochen, 17.12.2026):** Die Notkopie-Platte an der Box (Repo `/mnt/notkopie/vps-borg`,
nur anfügend, `doc/setup/notkopie.md`) ist **nur Ausweichziel**. Beschrieben wird sie nur, wenn Lab0
nicht verfügbar ist; ist Lab0 da, läuft das Nachtbackup wie bisher nur dorthin. Kein paralleles
Doppel-Backup. Erkannt wird „Lab0 nicht verfügbar“ über SSH und Repo (nicht Ping), das Umschalten geht
hin und zurück ohne Handarbeit, das Lab0-Repo bleibt unverändert, die 30-h-Regel zählt das frischeste
verfügbare Ziel, und die Box-Kopie bleibt nach der Rückkehr von Lab0 als älterer Stand liegen
(Aufholen nur mit Jochens Ja).

Entwurf und Entscheidungen E1–E10: Karte t_c0f49629 (`ENTWURF.md` des Vorhabens). Diese Datei ist der
Vertrag im Repository.

## Ablauf einer Nacht

Das Nachtbackup bleibt `borgmatic.service`: dieselbe Unit, derselbe Timer, dasselbe Journal
(„Starting/Finished borgmatic“), dieselbe Sperre. Nur der Befehl wechselt — das Drop-in
`/etc/systemd/system/borgmatic.service.d/zz-cockpit-ausweichziel.conf` setzt

```
ExecStart=
ExecStart=systemd-inhibit --who="borgmatic" --what="sleep:shutdown" --why="Prevent interrupting scheduled backup" /usr/local/sbin/cockpit-borg-action nacht
```

(„zz-“: systemd liest die Drop-ins alphabetisch, das letzte `ExecStart=` gilt; so steht es nach dem
Hand-Drop-in `nur-sichern-und-pruefen.conf`, das ExecStart bis dahin setzt und liegen bleibt).

`cockpit-borg-action nacht` (keine Argumente, nur aus der cgroup `…/borgmatic.service`, sonst rc 64):

1. **Probe Lab0:** `timeout -k 10 90 /usr/bin/borgmatic --verbosity 0 rinfo` gegen die unveränderte
   Konfiguration — genau das Lab0-Repo, genau der Schlüssel und ssh-Weg des Nachtbackups; prüft SSH,
   Anmeldung, `borg serve` und das Öffnen des Repos. Zwei Versuche, 60 s Abstand.
2. **Lab0 da:** `/usr/bin/borgmatic --verbosity -2 --syslog-verbosity 1 create check` — dieselben
   Argumente wie bisher, keine Override, alle Hooks wie bisher (auch `after_backup`, der
   Mailarchiv-Marker). Er läuft als Kind des Helfers statt per `exec` (Drift zum Entwurf, siehe
   unten), der Rückgabecode geht unverändert an die Unit.
3. **Lab0 weg:** Journalzeile `cockpit-ziel: box (Lab0 nicht verfügbar: <Klasse>)`, dann
   `borgmatic create --verbosity -2 --syslog-verbosity 1 --stats` über `notkopie_borgmatic` — nur das
   Notkopie-Repo, eigener `ssh_command` mit gepinntem Host-Schlüssel, `after_backup=[]` (dieselben drei
   `--override` wie die Notkopie). **Kein `check`** (ein Repo-Check über USB dauert ~1,5 h; die
   Integrität prüft die Monatsprobe).
4. Rückgabecode des borgmatic-Laufs = Ergebnis der Unit (Erfolg → „Finished borgmatic“). Ist die Box
   nicht eingerichtet (kein Schlüssel, kein Pin), rc 67 mit Journalzeile.

Nie: prune, compact, delete, `--repair`, Lab0 im Ausweichzweig, Lesen von `config.yaml`, freie
Argumente.

**Klassen** (feste Aufzählung, nie die Rohausgabe der Probe): `timeout` (rc 124/137 von `timeout`),
`ssh` (Verbindung, Anmeldung, Host-Schlüssel, „Connection closed by remote host“), `repo` (Repo fehlt,
ungültig, Sperre am Repo, Passphrase), `andere` (alles Übrige).

**Statistik im Journal** (gemessen mit borgmatic 1.8.3 und einer borg-Attrappe, 18.12.2026, Skript
und Ergebnis beim Vorhaben unter `messung-stats/`): mit `--verbosity -2 --syslog-verbosity 1` stehen
`This archive`/`All archives` nicht auf stdout/stderr, aber im syslog (Stufe ANSWER, `<12>`), das
journald der Unit zuordnet — also im Journal von `borgmatic.service`. borgmatic gibt borg dabei
`--info --stats`. Darum dieselbe Verbosity wie im Lab0-Zweig.

### Sperre

`nacht` nimmt `/run/lock/cockpit-borg.lock` **nicht**. Das Drop-in `cockpit-borg-lock.conf`
(`ExecStartPre=/usr/bin/flock /run/lock/cockpit-borg.lock /bin/true`) wartet nur, bis die Sperre frei
ist, und gibt sie sofort wieder frei; das Backup selbst hält sie nicht (anders als `check`/`repair`
und die Notkopie). Andere Läufe erkennen das Backup wie bisher am Zustand von `borgmatic.service`
(`unit_busy`). Würde `nacht` die Sperre nehmen, scheiterte das Backup, sobald gerade eine
`status`-Abfrage sie hält — also nein.

### Härtung von borgmatic.service

`nacht` läuft unter der Distro-Härtung (`ProtectSystem=full`, `NoNewPrivileges`, `PrivateTmp`,
`CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_NET_RAW`, kein `CAP_DAC_OVERRIDE`, `SystemCallFilter=@system-service`,
`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK`):

* `/var/lib/wireguard-ops-cockpit/borg` ist schreibbar (`ProtectSystem=full` schützt nur `/usr`,
  `/boot`, `/etc`). Das Verzeichnis gehört root (0750); anlegen könnte root es ohne
  `CAP_DAC_OVERRIDE` im Verzeichnis des Dienstnutzers (wgops, 0750) nicht — darum legt der Deploy es
  an. Scheitert das Schreiben trotzdem, läuft das Backup weiter (Journalzeile „nicht schreibbar“).
* `/etc/cockpit-notkopie` (0700 root) und seine Dateien (0600 root) liest root als Eigentümer ohne
  `CAP_DAC_OVERRIDE`; `/root/.cache/borg` und `/root/.config/borg` gehören root.
* `timeout`, `sleep`, `mktemp`, `mv`, `ssh` brauchen nichts ausserhalb von `@system-service`.

Nachgebildet ist das nur teilweise: die Offline-Prüfung läuft als root ohne systemd (Grenze, unten).

## Zustand

| Datei | Inhalt |
|---|---|
| `/var/lib/wireguard-ops-cockpit/borg/nacht.env` (root 0640, tmp + `mv` im selben Verzeichnis) | `ziel=lab0\|box`, `grund=<timeout\|ssh\|repo\|andere\|->`, `start=<ISO>`, `ende=<ISO>`, `rc=<n>`, dazu `erfolg_ziel`/`erfolg_ende` des letzten Laufs mit rc 0. Am Start ohne `ende`/`rc`, am Ende vollständig. |
| `/var/lib/wireguard-ops-cockpit/borg/ausweichprobe.env` (root 0640, atomar) | `ende=<ISO>` und `ergebnis=ok\|failed` der letzten durchgeführten Probe, `check_rc`, `probe=ok\|abweichend\|fehlgeschlagen`, `versuch=<ISO>` und `grund=-\|busy\|frist` des letzten Versuchs (ein übersprungener Versuch lässt Ergebnis und Ende stehen). |

Gelesen werden beide nur über enge Muster (Wert aus `[A-Za-z0-9:+.-]`, höchstens 40 Zeichen, dann
feste Aufzählung bzw. ISO-Zeit); ein fremder Wert wird `unknown`/`none`, nie durchgereicht.

## status und DATEN-Block

`cockpit-borg-action status` fragt **das Repo des letzten erfolgreichen Laufs** ab
(`last_run_target`); rc 2 heisst „dieses Repo ist nicht erreichbar“. Steht das Ziel auf `box` und ist
die Box erreichbar, endet `status` mit rc 0 — auch wenn Lab0 tot ist. Danach fragt es das andere Ziel
(zählt nicht für rc). Jede Abfrage nimmt die Sperre für sich (höchstens 60 s warten) und gibt sie
gleich wieder frei — nie über beide Netzwege hinweg; war sie für das erste Ziel belegt, wartet das
zweite nicht noch einmal. Laufen Backup, Wartung, Notkopie oder Ausweichprobe, wird nichts abgefragt
(beide `busy`, rc 0). Ist die Box nicht abfragbar (kein Schlüssel) und sie ist das Ziel: rc 2.

Neue Schlüssel im Block `cockpit-borg-status/v1` (nur feste Werte, Zahlen, ISO-Zeiten):

| Schlüssel | Werte | Quelle |
|---|---|---|
| `last_run_target` | `lab0\|box\|unknown` | `erfolg_ziel` aus `nacht.env`; `box` nur, wenn danach kein Lauf ohne `nacht` erfolgreich endete (jüngstes „Finished“ mehr als 600 s nach `erfolg_ende` → `lab0`); ohne `nacht.env` (Läufe vor diesem Stand) `lab0`; auf der Kiste `unknown` |
| `last_attempt_target` | `lab0\|box\|unknown` | `ziel` aus `nacht.env` |
| `last_attempt_reason` | `timeout\|ssh\|repo\|andere\|none\|unknown` | `grund` (Lab0-Lauf: `none`) |
| `lab0_reachable`, `box_reachable` | `yes\|no\|busy\|unknown` | die Abfragen dieses `status` (`list --last 5`) |
| `box_repo_bytes` | Zahl\|`unknown` | `unique_csize` aus `borgmatic rinfo --json` der Box (eindeutig, komprimiert) |
| `box_quota_bytes` | `966367641600` | Konstante `NOTKOPIE_QUOTA_BYTES` (900 GiB) |
| `box_probe_end` | ISO\|`unknown` | `ende` aus `ausweichprobe.env` |
| `box_probe_result` | `ok\|failed\|none` | `ergebnis` aus `ausweichprobe.env` (`none`: noch keine Probe) |

Die API (`apps/api/src/borg-status.ts`) übernimmt sie mit denselben strengen Mustern:
`lastRun.target` und `fallback` (`lastAttemptTarget`, `lastAttemptReason`, `lab0Reachable`,
`boxReachable`, `boxRepoBytes`, `boxQuotaBytes`, `boxProbeEnd`, `boxProbeResult`); Fremdzeilen und
ungültige Werte werden `null`.

## Rückweg-Regel (30 h)

Unverändert in `deploy/helpers/cockpit-return-path.mjs`: das jüngste erfolgreich beendete Nachtbackup
(„Finished borgmatic“) ist höchstens 30 h alt, und `status` endet mit rc 0. Weil der Ausweichlauf
derselbe `borgmatic.service`-Lauf ist, zählt er ohne eigene Logik mit — das frischeste verfügbare Ziel.
`borgFresh()` im Helfer der Tür und `hostRunReturnPath` in der API tragen das Ziel im Datensatz
(`state.borg.target`) und im Protokoll: „last successful backup … (5 h ago; box, fallback target)“
bzw. „(…; lab0)“. Die Texte für Planer und Türsteher (`host-run.ts`) nennen „Lab0 or the fallback
target on box“.

## Kurze Netzfristen (`/etc/ssh/ssh_config.d/cockpit-borg-ziele.conf`)

`Match host` auf die WireGuard-Adressen von Lab0 und Box mit `ConnectTimeout 15`,
`ServerAliveInterval 30`, `ServerAliveCountMax 6` (Quelle `deploy/ssh/cockpit-borg-ziele.conf`, die
Adressen stehen nur dort). Gilt für jedes ssh zu den Zielen — Nachtbackup, Probe, `status`, Wache,
API-Anzeige —, auch mit eigenem `ssh_command`: der Notkopie-`ssh_command` hat kein `-F`, die
Systemkonfiguration gilt also mit. Ein toter Lab0 kostet so ~15 s statt ~2 min 14 s. Der Deploy
installiert die Datei nur, wenn `/etc/ssh/ssh_config` das Verzeichnis per
`Include /etc/ssh/ssh_config.d/*.conf` lädt; sonst bricht er vor dem Checkout mit rc 72 ab, nichts
verändert.

## Platz auf der Box (zwei Stellen)

* Konstante `NOTKOPIE_QUOTA_BYTES=966367641600` (900 GiB) in `deploy/helpers/cockpit-borg-action`,
  im DATEN-Block `box_quota_bytes`.
* Harte Grenze auf der Box: `--storage-quota 966367641600` an der `authorized_keys`-Zeile des Nutzers
  `notkopie` (`borg serve --append-only --storage-quota 966367641600 --restrict-to-repository …`). borg
  weist Schreiben darüber sauber ab, das Repo bleibt heil. Gesetzt über die Tür der Box (Freigabelink,
  Karte t_c0f49629); beide Stellen gleich halten.
* **Falle Einheit:** borg liest Größen dezimal (`parse_file_size`: `G` = 10⁹). `--storage-quota 900G`
  wären nur 838 GiB, das Cockpit meldet aber 900 GiB als Quote. Darum an der Box immer die genaue
  Bytezahl der Konstante eintragen, nie eine Größe mit Suffix.

Keine feste Warnschwelle im Skript: jede Ausweichmeldung nennt belegt/Quote und den Zuwachs, James
urteilt (Meldungen: hermes-scripts, eigene Karte).

## Monatsprobe (`ausweichprobe`)

`cockpit-borg-ausweichprobe.timer` (`OnCalendar=*-*-07 11:00`, `RandomizedDelaySec=1h`,
`Persistent=true`, vom Deploy aktiviert) startet `cockpit-borg-ausweichprobe.service` (oneshot, Härtung
wie `borgmatic.service`, `Nice=10`, `IOSchedulingClass=idle`). `cockpit-borg-action ausweichprobe`
(nur aus dieser cgroup, sonst rc 64):

* überspringt mit Grund (`busy`), wenn ein Backup, eine Wartung oder die Notkopie läuft, und mit Grund
  `frist`, wenn der nächste `borgmatic.timer`-Lauf weniger als 3 h entfernt ist (dieselbe
  Fristprüfung wie `check`, mit 3 h statt 8 h); rc 0, das letzte Ergebnis bleibt stehen;
* sonst `notkopie check` (`check --only repository --force`, nie `--repair`) und `notkopie probe`
  (eine feste Datei aus dem jüngsten Box-Archiv gegen die Live-Datei), beide unter der Sperre;
* `ok`, wenn der Check ohne Befund ist und die Datei extrahiert wurde — `abweichend` zählt als ok
  (borg prüft beim Extrahieren die Prüfsummen; abweichend heisst nur, dass die Live-Datei nach dem
  jüngsten Box-Archiv geändert wurde, und Box-Archive entstehen nur beim Ausweichen); sonst `failed`,
  rc 1 (Unit `failed`).

Läuft auch, wenn Lab0 da ist (die Platte altert trotzdem). Lab0 behält seinen wöchentlichen
Rücksicherungstest (server-dienste).

## Rückkehr von Lab0

Nichts von Hand: die Probe gelingt wieder, die Nacht schreibt wieder nach Lab0 (das erste Archiv nach
der Lücke ist größer, dedupliziert gegen den alten Lab0-Stand). Die Box-Archive bleiben als älterer
Stand. Archive von der Box nach Lab0 kopieren („Aufholen“) oder die Box aufräumen gibt es nur auf
Jochens Ja.

## Rückweg dieses Stands

* `rm /etc/systemd/system/borgmatic.service.d/zz-cockpit-ausweichziel.conf && systemctl daemon-reload`
  → exakt der bisherige Lauf (`nur-sichern-und-pruefen.conf`). `status` zählt Läufe danach als `lab0`
  (jüngeres „Finished“ ohne `nacht`); `nacht.env` darf liegen bleiben.
* Monatsprobe aus: `systemctl disable --now cockpit-borg-ausweichprobe.timer`.
* Netzfristen aus: `/etc/ssh/ssh_config.d/cockpit-borg-ziele.conf` entfernen.
* Ein self.update auf einen Stand davor ist **kein** Rückweg: Es läuft das installierte (neuere)
  Deploy-Skript samt neuerer Tabelle gegen den älteren Checkout, erwartet dort die neuen Dateien,
  `install_table` scheitert, und der Rollback lässt den Host fail-safe auf diesem Stand. Rückweg ist der
  Handweg (die Punkte oben) oder ein Vorwärts-Revert (neuer Commit, der die Änderung zurücknimmt, dann
  self.update). Das Zustandsverzeichnis bleibt in jedem Fall (leer oder mit den zwei Dateien, harmlos).

## Ausrollen

self.update ruft das **installierte** Deploy-Skript auf. Der erste self.update auf diesen Stand
installiert also Helfer und neues Deploy-Skript, aber noch nicht Drop-in, ssh-Datei, Units und
Zustandsverzeichnis — das ist ungefährlich (ohne Drop-in ruft niemand `nacht`, `status` zählt wie
bisher Lab0). Ein zweiter self.update (derselbe oder ein späterer Stand) lässt das neue Skript laufen
und installiert den Rest. Danach `--storage-quota 966367641600` auf der Box (oben).

## Grenzen (ehrlich, E10)

* **Box und Lab0 stehen im selben Haus:** Schutz gegen den Ausfall von Lab0 oder des VPS, nicht gegen
  Brand, Diebstahl oder Überspannung im Haus. Eine Kopie ausser Haus ist ein eigener Punkt, nur auf
  Jochens Ja (Geld).
* **Stirbt Lab0 mitten im Lauf** (Probe ok, `create` scheitert), weicht diese Nacht nicht aus; die
  nächste schon. Einfachheit vor Wiederholungslogik.
* **Mailarchiv-Marker nur aus einem Lab0-Lauf** (`after_backup=[]` auf der Box, wie die Notkopie):
  solange ausgewichen wird, löscht das Mailarchiv nichts auf dem IMAP-Server.
* **Ein toter Lab0 kostet jeden Nachtlauf zwei Proben** (~2 × 15 s + 60 s).
* **Append-only schützt nicht vor root auf der Box.**
* **Eine Sperre am Lab0-Repo** (etwa ein noch laufender Aufräum-Dienst auf Lab0) ist Klasse `repo` und
  lässt diese Nacht ausweichen.
* **Lab0-Fristen nur ohne `-F`:** ob der `ssh_command` in `config.yaml` ein eigenes `-F` setzt (dann
  gälte die Systemdatei für Lab0 nicht), ist von hier nicht prüfbar — die Datei wird nie gelesen.
* **Nicht nachgebildet:** die systemd-Härtung von `borgmatic.service` und der Probe-Unit (die
  Offline-Prüfung läuft als root ohne systemd und ohne Capability-Schranke), syslog/journald (die
  Statistik ist mit borgmatic 1.8.3 und einer borg-Attrappe gemessen, nicht mit echtem borg), echtes
  ssh. Erst die erste Ausweichnacht zeigt es live (Messung im Ausrollen: `journalctl -u
  borgmatic.service` mit `cockpit-ziel: box`, „Finished“, Statistik; `status` mit
  `last_run_target=box`, rc 0).

## Prüfung

* `test/cockpit-borg-action.test.sh`, Abschnitt „Ausweichziel“: Herkunft (rc 64 aus Executor, Tür,
  Probe-Unit, mit Argumenten), Lab0 da → genau der bisherige Befehl ohne Override, Lab0 weg → Box mit
  allen drei Overrides, ohne `check`, nie Lab0; die Klassen `timeout|ssh|repo|andere` ohne Rohausgabe;
  erster Versuch scheitert, zweiter gelingt → Lab0; `nacht.env` (Inhalt, 0640, keine Arbeitsdatei);
  Rückgabecode; Zustand nicht schreibbar; `status` je Ziel (rc-Matrix, fremde Werte, busy);
  `ausweichprobe` (Herkunft, busy, Frist, ok/abweichend/Befund, Ergebnisdatei); nie
  prune/compact/delete/repair.
* `test/vps-cockpit-deploy.test.sh`: neue Tabellenzeilen neben fremden Drop-ins und ssh-Dateien,
  Timer aktiviert, Rückfall nimmt sie (samt Aktivierungslink) weg, fehlendes Include → rc 72 ohne
  Änderung.
* `apps/api/test/borg-status.test.ts`, `host-run.test.ts`, `host-run-helper.test.ts`: neue Schlüssel,
  Fremdzeilen, Rückweg mit Box-Ziel.
