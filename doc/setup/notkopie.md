# Notkopie: ein zweites, nur anfügendes borg-Repo auf der Box (Karte t_ca88f6db)

**Entscheidung (Jochen, 15.12.2026):** Seit dem 14.12.2026 ist das borg-Ziel (Lab0) aus. Jedes
Nachtbackup scheitert, die einzige aktuelle Kopie der VPS-Daten liegt auf dem VPS selbst, und die
allgemeine Tür sperrt jeden ändernden Lauf, weil kein Rückweg (Backup ≤ 30 h) da ist. Damit sich die
Sperre nicht selbst festhält, gibt es eine **dritte feste Ausnahme** von der 30-h-Regel:
`emergency-copy`, die Notkopie auf eine Platte an der Box. Sie ist kein neuer Weg auf den Host:
dieselbe Tür, dasselbe Schloss, derselbe Türsteher, derselbe Maschinen-Snapshot — nur die
Rückweg-Prüfung lässt genau diese Grammatik durch (`doc/setup/host-run.md`, „Drei feste Ausnahmen“).

## Was die Notkopie ist

| | |
|---|---|
| Repo | `ssh://notkopie@<Box>/mnt/notkopie/vps-borg` — fest im Helfer (`NOTKOPIE_REPO`), Box über WireGuard |
| Verschlüsselung | `repokey-blake2`, eigener Repo-Schlüssel (liegt im Repo), Passphrase aus der vorhandenen borgmatic-Konfiguration |
| SSH | eigener Schlüssel `/etc/cockpit-notkopie/id_ed25519` (0600 root, Verzeichnis 0700), gepinnter Host-Schlüssel `/etc/cockpit-notkopie/known_hosts`, `StrictHostKeyChecking=yes`, `BatchMode=yes` |
| Schutz auf der Box | `authorized_keys` erzwingt `borg serve --append-only --restrict-to-repository /mnt/notkopie/vps-borg` mit `restrict`: mit diesem Schlüssel erreicht niemand ein anderes Repo oder eine Shell, und nichts wird endgültig gelöscht (borg 1.x, append-only: ein delete/prune über diesen Schlüssel schreibt nur neue Transaktionen, die alten Segmente bleiben und lassen sich zurückrollen; compact räumt nichts ab) |
| Inhalt | dieselben Quellen (config.yaml + `cockpit-sources.patterns`) und dieselben DB-Dumps (`before_backup`-Hooks) wie das Nachtbackup |
| Hooks danach | `after_backup` ist per `--override after_backup=[]` leer: der Mailarchiv-Marker `.last-backup` kommt nie aus der Notkopie (unten, „Grenzen“) |
| Lab0-Repo | wird nie angesprochen; borgmatic läuft mit `--override repositories=[…nur Notkopie…]` |

Der Helfer liest weder `/etc/borgmatic/config.yaml` noch einen Schlüssel; borgmatic benutzt beide
selbst. Er übergibt genau drei `--override`: `repositories` (nur das Notkopie-Ziel), `ssh_command` (eigener
Schlüssel, gepinnter Host) und `after_backup=[]`. Gemessen mit borgmatic 1.8.3 (borg als Attrappe, 16.12.2026): `rcreate` → `borg init
--encryption repokey-blake2 --append-only <notkopie>` (ein vorhandenes Repo erkennt borgmatic und legt
nichts an), `create` → `borg create … <notkopie>::{hostname}-{now} <Quellen>`, `check --only repository`
→ `borg check --repository-only <notkopie>`, `extract --archive latest` → `borg extract
<notkopie>::<jüngstes>`; `BORG_RSH` ist in jedem Aufruf der eigene `ssh_command`.

## Die Verben (`cockpit-borg-action notkopie …`)

Nur aus einem Lauf der allgemeinen Tür (cgroup `cockpit-host-run-*.service`), nie über den Executor,
und dort nur als `/usr/local/sbin/cockpit-borg-action` (Selbstschutz wie `db-access`/`sources`).

| Verb | Wirkung | Art |
|---|---|---|
| `key` | legt den SSH-Schlüssel an, **falls er fehlt** — ein vorhandener wird nie überschrieben; gibt nur den öffentlichen Teil und die fertige `authorized_keys`-Zeile aus | ändernd |
| `trust <typ> <base64>` | pinnt den Host-Schlüssel der Box (`ssh-ed25519` oder `ecdsa-sha2-nistp256`, Typ, Länge und Wire-Format geprüft); derselbe Schlüssel noch einmal: nichts zu tun; ein **abweichender** wird abgelehnt (rc 1, kein stilles Umschreiben — ein neuer Host-Schlüssel der Box ist ein Befund für Jochen) | ändernd |
| `init` | `borgmatic rcreate --encryption repokey-blake2 --append-only` nur gegen das Notkopie-Ziel, unter `/run/lock/cockpit-borg.lock` | ändernd (am Ziel) |
| `create` | startet `borgmatic create --verbosity 1 --stats` als eigene, abgelöste Unit `cockpit-borg-notkopie-<stamp>-<pid>` (RuntimeMaxSec 48 h, Nice 10, IO best-effort 7); die Unit hält die Sperre, das Nachtbackup wartet (Drop-in); dieselben Abweisungen wie `check`/`repair` (Backup läuft, Wartung läuft, Sperre belegt, Frist zum nächsten Timer-Lauf < 8 h); kein zweiter Lauf | ändernd |
| `stop` | **Rückweg:** stoppt nur die laufende Notkopie-Unit; borg-Checkpoints (alle 30 min) bleiben, ein neuer `create` setzt dort fort; gelöscht wird nichts | Rückweg |
| `status` | Ziel, Schlüssel, Pin, Unit und Journal (geschwärzt), ohne laufende Unit `borgmatic list --last 3` | lesend |
| `list` | `borgmatic rlist` | lesend |
| `check` | `borgmatic check --only repository --force`; nie `--repair` (ein Befund geht an Jochen) | lesend |
| `probe` | Wiederherstellungsprobe: `borgmatic extract --archive latest --path etc/borgmatic/cockpit-sources.patterns` in ein Wegwerf-Verzeichnis, sha256 gegen die Live-Datei | lesend |

Es gibt **kein** prune, compact, delete, rdelete, recreate, `key change`, `break-lock`, `--repair`:
`notkopie_borgmatic` nimmt nur `rcreate|create|rlist|list|check|extract` und weist `--repair`,
`--override`, `-c` ab. Backups löschen bleibt bei Jochen (Grundsatz 4).

## Die Ausnahme `emergency-copy` (`cockpit-host-run`)

Ohne Rückweg startet ein ändernder Lauf nur, wenn **jede** Zeile in dieser Grammatik steht (ganze
Zeile, exakter Vergleich, keine Shell-Zeichen):

| Schritte | Prüfungen | Rückweg |
|---|---|---|
| `… notkopie key\|init\|create`, `… notkopie trust <ssh-ed25519\|ecdsa-sha2-nistp256> <base64>` (wenigstens eins davon), dazu `… notkopie status\|list\|check\|probe`, `… status` | `… notkopie status\|list\|check\|probe`, `… status` | `… notkopie stop` |

`…` = `/usr/local/sbin/cockpit-borg-action`. Der Host-Schlüssel in `trust` muss dieselbe Prüfung
bestehen wie im Helfer (Typ, Länge, Wire-Präfix, kanonisches base64). Kein Neustart, kein anderes
Verb, keine Mischung mit den anderen Ausnahmen. Der Maschinen-Snapshot bleibt Pflicht.

### Schreibende Läufe: immer Jochens Klick (16.12.2026)

Jeder Lauf mit einer Zeile in der **Schreibform** — `… notkopie key`, `… notkopie init`, `… notkopie create`,
`… notkopie trust <typ> <base64>` — wartet auf Jochens Freigabe (`blocked_user_approval`, Freigabe-Link im
Cockpit), **auch nach `pass` des Türstehers, gleich welches `risk` das Manifest erklärt und ob der Rückweg
jung ist** (also auch in einem gewöhnlichen Lauf und in einem Lauf mit `mutates: false`). Anlass: Die
Pre-install-Review des Selbstupdates auf 404fb04 (Jobs 58900a15 VPS, de290563 Box) fand, dass ein `create`
mit `risk: ["contained"]` allein am Türsteher hinge; `trust` pinnt zudem einen Host-Schlüssel, den der
Anfragende liefert. Gefragt wird an denselben drei Stellen wie beim Risiko-Riegel (`doc/setup/host-run.md`, 2b):

1. `hostRunPolicy` (`hostRunCopyWritesNeedingApproval` in `apps/api/src/host-run.ts`): aus `pass` wird
   `blocked_user_approval` mit dem Grund „emergency-copy write verbs need the operator's approval“ und je
   Zeile dem Beleg `emergency-copy write line: …`; bei einem Befund oder Filter-Stopp steht der Grund dabei,
   eine unvollständige Prüfung bleibt `blocked_prerequisite`. Kein Formfehler: Jochen kann klicken.
2. `runHostRun` in der API (`apps/api/src/app.ts`) vor dem Aufruf des Executors.
3. der Root-Helfer `cockpit-host-run` (`verifyRequest`, beim Start und bei jeder Fortsetzung): ohne
   `operatorApproved` Abbruch mit Code 77, bevor etwas angelegt ist.

Erkannt wird genau die Schreibform der Ausnahme: ganze, getrimmte Zeile, exakter Vergleich, bei `trust`
mit der Prüfung des Host-Schlüssels (Typ, Länge, Wire-Präfix, kanonisches base64) — in Schritten,
Prüfungen und Rückweg. Die API spiegelt die Funktion `notkopieWriteLine` des Helfers (der Helfer ist ein
Skript und lässt sich nicht einbinden); `host-run-helper.test.ts` fährt beide gegen dieselben Zeilen. Eine
Zeile mit Zusatz (`… create; …`, `… create --x`, `true && … create`) ist keine Notkopie-Zeile, sondern
gewöhnliche Shell und Sache des Türstehers, wie bisher. Frei bleiben die lesenden Verben
(`status|list|check|probe`, `… status`) und der Rückweg `notkopie stop`.

Reihenfolge in der Praxis, jeder schreibende Lauf mit Freigabe-Link:

| Lauf | Schritte | `risk` | Freigabe |
|---|---|---|---|
| 1 | `notkopie key` → öffentliche Zeile für die Box | `["contained"]` | Jochens Klick |
| 2 | Box vorbereiten (unten, über die Tür der Box), Host-Schlüssel der Box ablesen (`/etc/ssh/ssh_host_ed25519_key.pub`) | — | wie jeder Box-Lauf |
| 3 | `notkopie trust <typ> <base64>` und `notkopie init` | `["contained"]` | Jochens Klick |
| 4 | `notkopie create`; Fortschritt `status`, danach `check` und `probe` (lesend, frei) | `["exposure"]` | Jochens Klick |

Beispiel-Manifest (Lauf 4, die Kopie):

```json
{"version":"cockpit-host-run/v1","name":"notkopie create","purpose":"…","mutates":true,
 "steps":[{"name":"sichern","run":"/usr/local/sbin/cockpit-borg-action notkopie create","timeoutSeconds":600}],
 "checks":[{"name":"läuft","run":"/usr/local/sbin/cockpit-borg-action notkopie status","timeoutSeconds":600}],
 "rollback":["/usr/local/sbin/cockpit-borg-action notkopie stop"],"risk":["exposure"]}
```

`risk` ist `["exposure"]`, sobald `create` im Lauf steht: alle Daten des VPS gehen an ein neues Ziel. Der
Klick hängt daran nicht mehr (die Schreibzeile verlangt ihn ohnehin), die ehrliche Erklärung bleibt.

## Box-Seite (über die Tür der Box, kein eigener Helfer)

Ein gewöhnlicher Lauf der allgemeinen Tür der Box (Rolle `box`: Host-Snapshot und Gast-Snapshots
bleiben). Kein neuer Box-Helfer — die Schritte sind einmalig und gewöhnliche Verwaltung:

1. **Platte erkennen:** `cockpit-disk-action smart sdX` (Modell, Seriennummer, Kapazität über `-i`,
   Gesundheit) — nur so ist sicher, welche Platte die USB-Platte ist; `lsblk -o NAME,SIZE,MODEL,SERIAL,TRAN`.
2. **borg installieren:** `apt-get install -y borgbackup` (dieselbe Hauptversion wie der VPS, 1.2.x).
3. **Dateisystem und Mount:** ext4 auf der leeren Platte (nur nach Prüfung, dass sie leer ist), Mount
   `/mnt/notkopie` per UUID in `/etc/fstab` mit `nofail` (die Box startet auch ohne Platte),
   `mount /mnt/notkopie`.
4. **Nutzer:** `useradd --system --create-home --shell /bin/sh notkopie`, `/mnt/notkopie` gehört
   `notkopie:notkopie` (0700).
5. **authorized_keys** (`~notkopie/.ssh/authorized_keys`, 0600, Verzeichnis 0700) mit genau der Zeile,
   die `notkopie key` ausgibt:
   `command="borg serve --append-only --restrict-to-repository /mnt/notkopie/vps-borg",restrict ssh-ed25519 AAAA… cockpit-notkopie`
6. sshd der Box lässt den Nutzer zu (Passwort-Anmeldung bleibt aus); vom VPS ist Port 22 der Box über
   WireGuard erreichbar.

Rückweg auf der Box: Zeile aus `authorized_keys` entfernen, `umount /mnt/notkopie`, fstab-Zeile
entfernen — die Daten auf der Platte bleiben (löschen nur Jochen).

## Grenzen (ehrlich)

* **Append-only schützt vor endgültigem Löschen über diesen Schlüssel, nicht vor root auf der Box.** Wer root
  auf der Box ist, kann die Platte formatieren. Das Repo ist verschlüsselt; der Repo-Schlüssel liegt
  im Repo, die Passphrase nur auf dem VPS.
* **Append-only heisst auch: nichts wird je aufgeräumt.** Die Platte füllt sich mit jedem `create`.
  Aufräumen (prune/compact) braucht einen Schlüssel ohne `--append-only` und Jochens Freigabe — das
  liegt bewusst ausserhalb dieses Helfers.
* **Ein Lauf ist kein Rückweg im Sinn der 30-h-Regel.** Die Tür prüft weiter nur das Nachtbackup
  (`borgmatic.service`); die Notkopie hebt die Sperre nicht auf, sie macht nur einen Lauf möglich, der
  eine zweite Kopie schafft.
* Der Erstlauf (rund 600 GB über WireGuard) dauert viele Stunden. Während er läuft, wartet das
  Nachtbackup an der Sperre (es scheitert ohnehin, solange Lab0 aus ist); `stop` beendet ihn.
* Die Konfiguration liest der Helfer nicht. Ihre `before_backup`-Hooks laufen bei der Notkopie mit,
  `after_backup` leert er per `--override`. Konkret auf dem VPS:
  * `before_backup` schreibt DB-Dumps (`mysqldump --all-databases`, `pg_dump`) nach
    `/tmp/backup_dumps`. Die Notkopie-Unit läuft deshalb wie `borgmatic.service` mit
    `PrivateTmp=yes`: die Dumps liegen nur im privaten /tmp der Unit und verschwinden mit ihr,
    nie lesbar im Host-/tmp.
  * `after_backup` schreibt im Nachtbackup den Marker `.last-backup` ins Mailarchiv-Volume. Das
    Mailarchiv löscht auf dem IMAP-Server nur bei frischem Marker. **Die Notkopie leert `after_backup`**
    (`--override after_backup=[]`, jeder borgmatic-Aufruf des Helfers): Der Marker bleibt dem
    Nachtbackup vorbehalten, er heisst „Nachtbackup nach Lab0 frisch“. Das IMAP-Löschen bleibt aus,
    bis das Nachtbackup nach Lab0 wieder läuft.
  * Weitere Hooks (`on_error`, `before_everything`, `after_everything`, Monitoring) hat die VPS-Konfiguration
    nicht (live gelesen 16.12.2026). Kommt einer dazu, läuft er bei der Notkopie mit.
  * Die Overrides setzen das flache Layout voraus (Schlüssel auf oberster Ebene, so ist die VPS-Konfiguration).
    Mit dem alten Layout (`location:`/`storage:`/`hooks:`) überschreibt borgmatic 1.8.3 die Werte aus diesen
    Abschnitten wieder: gemessen greifen dann weder `after_backup=[]` noch `repositories`. Die
    Konfiguration bleibt deshalb flach.
* Ist Lab0 wieder da, bleibt die Notkopie eine zweite Kopie; ob sie weiterläuft (eigener Timer) oder
  stillgelegt wird, entscheidet Jochen.

## Prüfung

`test/cockpit-borg-action.test.sh` (Abschnitte „notkopie“): Grammatik und Herkunft, `key` überschreibt
nie und gibt den privaten Teil nie aus, `trust` pinnt einmal und lehnt Abweichungen ab, jeder
borgmatic-Aufruf nur mit allen drei `--override` (Notkopie-Ziel, eigener `ssh_command`, `after_backup=[]`), nie prune/compact/delete/
`--repair`, nie das Lab0-Repo, `create` als eigene Unit unter der Sperre, `stop`, `check`, `probe`.
`apps/api/test/host-run-helper.test.ts`: die Ausnahme `emergency-copy` (positiv und 23 Formen nah
daran, die keine sind), jede Schreibzeile ohne `operatorApproved` → 77 (auch `contained`, im gewöhnlichen
Lauf, in Prüfung, Rückweg und lesendem Lauf, nach einem Neustart), lesende Verben und `stop` frei, und die
Schreibform von API und Helfer gegen dieselben 30 Zeilen. `apps/api/test/host-run.test.ts` (Policy) und
`apps/api/test/host-run-flow.test.ts` (Weg durch die API, `runHostRun` einzeln mit einer Policy ohne Riegel).
