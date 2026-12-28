# Notkopie: ein zweites, nur anfügendes borg-Repo auf der Box (Karte t_ca88f6db)

**Entscheidung (Jochen, 15.12.2026):** Seit dem 14.12.2026 ist das borg-Ziel (Lab0) aus. Jedes
Nachtbackup scheitert, die einzige aktuelle Kopie der VPS-Daten liegt auf dem VPS selbst. Die Notkopie
schreibt darum ein zweites, nur anfügendes Repo auf eine Platte an der Box. Sie ist kein neuer Weg auf
den Host: dieselbe Tür, dasselbe Schloss, derselbe Türsteher, derselbe Maschinen-Snapshot.

**Neu gefasst 16.12.2026 (Jochen):** Die dritte feste Ausnahme `emergency-copy` (PR #137/#138) ist
entfallen. Ein altes oder unlesbares Backup verhindert seitdem nur die **automatische** Freigabe: ein
Lauf ohne Rückweg geht mit Grund und Freigabelink an Jochen, sein Klick startet ihn
(`doc/setup/host-run.md`, „Entscheidung 16.12.2026“, Backup-Riegel). Damit braucht die Notkopie keine
eigene Grammatik mehr. Ohne Rückweg läuft keine Schreibzeile (`key`, `trust`, `init`, `create`)
automatisch: das hält der Backup-Riegel im Code (getestet). Mit Rückweg hält sie ihr erklärtes Risiko
(unten) — das erklärt der Planer, und ob es zu den Schritten passt, prüft der Türsteher; eine
deterministische Sperre gibt es dort bewusst nicht (keine Textmuster-Riegel, Freigabe-Markierung im
Helfer verworfen, `doc/setup/borg-maintenance.md`).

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
| `list-archive <archiv\|latest> <pfadpraefix>` | zählt, was unter einem Pfadpräfix eines Archivs liegt — nichts wird extrahiert (Karte t_f88eb0a0, unten) | lesend |

### `list-archive` (Karte t_f88eb0a0)

`… notkopie list-archive <archiv|latest> <pfadpraefix>` gibt genau fünf Zeilen aus, nie Rohtext von
borg oder borgmatic:

```
archiv=<Name>            (bei latest der aufgelöste Name)
praefix=<wie angegeben>
eintraege=<Anzahl Einträge unter dem Präfix, das Präfix selbst eingeschlossen>
sha256sums=ja|nein       (gibt es genau <praefix>/SHA256SUMS?)
groesse_bytes=<Summe der Größen der gewöhnlichen Dateien>|unbekannt
```

* Eingaben (fest, sonst rc 64 ohne borgmatic-Aufruf): Archivname `[A-Za-z0-9._:-]+`, nicht mit `-`
  beginnend, höchstens 128 Zeichen, oder `latest`. Pfadpräfix: Teile aus `[A-Za-z0-9._-]` (nicht mit
  `-` beginnend), getrennt durch `/`, ein `/` vorn und hinten erlaubt, kein Teil `.` oder `..`, nicht
  leer, höchstens 256 Zeichen — also keine Leerzeichen, Globs, `:`-Musterstile oder Shell-Zeichen.
  Im Archiv stehen Pfade ohne führenden `/`; der Helfer gibt borgmatic die Archivform (`/srv/x/` →
  `srv/x`). borg vergleicht je Pfadteil: `srv/x` trifft `srv/x` und `srv/x/…`, nicht `srv/x2`
  (gemessen 28.12.2026 mit borg 1.2.8 aus Ubuntu noble: `--format` mit `{TAB}`, `{type}`, `{size}`,
  `{path}`, `{archive}`; fehlendes Archiv → rc 2).
* Aufruf: wie `list`/`probe` über `notkopie_ready`/`notkopie_need`, die Repo-Sperre
  (`notkopie_lock`, belegt → rc 3) und `notkopie_borgmatic` (alle drei `--override`, Nutzer
  `notkopie` auf der Box). `latest` löst `rlist --last 1` auf (borgmatic grenzt dabei auf die Archive
  dieses Hosts ein, `{hostname}-*`), danach `list --archive <name> --path <präfix> --format …`.
* borgmatic 1.8.3 schreibt auch bei `--verbosity 0` eine Kopfzeile („… Listing archive …“) und borgs
  Warnungen auf stdout (gemessen 28.12.2026, borg als Attrappe). Gezählt werden darum nur Zeilen mit
  der festen Marke `cockpit-nk<TAB>` vorn; awk zählt im Strom und liest bis zum Ende (kein großer
  Puffer, kein SIGPIPE unter `pipefail`). stderr von borgmatic wird verworfen.
* borg gibt `{path}` ungeschützt aus: ein Verzeichnisname mit Zeilenumbruch erzeugt Folgezeilen, die
  wie Einträge mit der Marke aussehen (gemessen mit borg 1.2.8, so ließe sich `sha256sums=ja`
  vortäuschen). Jeder Eintrag endet darum mit `<TAB>//` — `//` kommt in keinem borg-Pfad vor. Eine
  Zeile mit Marke, aber ohne dieses Ende, ist ein zerbrochener Eintrag: er zählt einmal, seine
  Folgezeilen bis zum Ende nie, und sein Pfad ist nie `<praefix>/SHA256SUMS`.
* Fehler (Archiv fehlt, Box nicht erreichbar): eine Zeile auf stderr mit dem rc, keine Zählzeilen,
  rc wie borgmatic; leeres Repo bei `latest` → rc 1. Ein Präfix ohne Treffer ist kein Fehler
  (`eintraege=0`).

Es gibt **kein** prune, compact, delete, rdelete, recreate, `key change`, `break-lock`, `--repair`:
`notkopie_borgmatic` nimmt nur `rcreate|create|rlist|rinfo|list|check|extract` (`rinfo --json` liest
seit dem Ausweichziel `status` für den Platz der Box) und weist `--repair`,
`--override`, `-c` ab. Backups löschen bleibt bei Jochen (Grundsatz 4).

## Ein Lauf der Notkopie (`cockpit-host-run`)

Ein gewöhnlicher Lauf der allgemeinen Tür. Ohne Rückweg (Lab0 aus) entscheidet Jochen per Klick
(Backup-Riegel); der Maschinen-Snapshot bleibt Pflicht. `…` = `/usr/local/sbin/cockpit-borg-action`.

Beispiel-Manifest (Erstlauf):

```json
{"version":"cockpit-host-run/v1","name":"notkopie erstlauf","purpose":"…","mutates":true,
 "steps":[{"name":"schlüssel","run":"/usr/local/sbin/cockpit-borg-action notkopie key","timeoutSeconds":120},
          {"name":"host pinnen","run":"/usr/local/sbin/cockpit-borg-action notkopie trust ssh-ed25519 AAAA…","timeoutSeconds":60},
          {"name":"repo","run":"/usr/local/sbin/cockpit-borg-action notkopie init","timeoutSeconds":600},
          {"name":"sichern","run":"/usr/local/sbin/cockpit-borg-action notkopie create","timeoutSeconds":600}],
 "checks":[{"name":"läuft","run":"/usr/local/sbin/cockpit-borg-action notkopie status","timeoutSeconds":600}],
 "rollback":["/usr/local/sbin/cockpit-borg-action notkopie stop"],"risk":["exposure","identity_or_secret"]}
```

`risk` ist `["exposure"]`, sobald `create` im Lauf steht: alle Daten des VPS gehen an ein neues Ziel.
`key` (neue SSH-Identität), `trust` (gepinnte Host-Identität der Box) und `init` (neuer Repo-Schlüssel)
sind `["identity_or_secret"]` (16.12.2026; bis dahin `contained`). Folge: der Risiko-Riegel
(`hostRunRisksNeedingApproval` in `apps/api/src/host-run.ts`, im Helfer `cockpit-host-run` vor dem
Start) schickt jeden schreibenden Notkopie-Lauf auch mit jungem Backup und nach `pass` des Türstehers
zu Jochen, ein Klick im Cockpit. Nur lesende Läufe (`status`, `list`, `check`, `probe`, `list-archive`) bleiben
`["contained"]`. Ob das erklärte Risiko zu den Schritten passt, prüft der Türsteher; ohne Rückweg
greift ohnehin der Backup-Riegel, unabhängig von der Erklärung.

Reihenfolge in der Praxis: (1) Lauf mit `key` → öffentliche Zeile; (2) Box vorbereiten (unten), Host-
Schlüssel der Box ablesen (`/etc/ssh/ssh_host_ed25519_key.pub` über die Tür der Box); (3) Lauf mit
`trust` und `init`; (4) Lauf mit `create`; Fortschritt `status`, danach `check` und `probe`.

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
* **Ein Notkopie-Lauf (`notkopie create`) ist kein Rückweg im Sinn der 30-h-Regel.** Die Tür prüft
  nur das Nachtbackup (`borgmatic.service`). Seit dem Ausweichziel (18.12.2026,
  `doc/setup/ausweichziel.md`) schreibt aber das Nachtbackup selbst auf die Box, wenn Lab0 nicht
  verfügbar ist — und **dieser** Lauf zählt als Rückweg wie ein Lauf nach Lab0 (das frischeste
  verfügbare Ziel). Der Handlauf `notkopie create` bleibt für Erstlauf und Sonderfälle.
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
* Ist Lab0 wieder da, bleibt die Box-Kopie als älterer Stand; das Nachtbackup läuft wieder nur nach
  Lab0 (Ausweichziel, Jochen 17.12.2026: kein paralleles Doppel-Backup). Aufholen oder Aufräumen nur
  mit Jochens Ja (`doc/setup/ausweichziel.md`).

## Prüfung

`test/cockpit-borg-action.test.sh` (Abschnitte „notkopie“): Grammatik und Herkunft, `key` überschreibt
nie und gibt den privaten Teil nie aus, `trust` pinnt einmal und lehnt Abweichungen ab, jeder
borgmatic-Aufruf nur mit allen drei `--override` (Notkopie-Ziel, eigener `ssh_command`, `after_backup=[]`), nie prune/compact/delete/
`--repair`, nie das Lab0-Repo, `create` als eigene Unit unter der Sperre, `stop`, `check`, `probe`,
`list-archive` (nur die fünf Schlüssel=Wert-Zeilen, kein Rohtext/Geheimnis, Präfix je Pfadteil, unter
der Sperre, kein extract, Pfad mit Zeilenumbruch täuscht nichts vor; Abweisungen ohne borgmatic-Aufruf: `..`, `.`, Leerzeichen, Zeilenumbruch,
Globs/Shell-Zeichen, `:`, leeres Präfix, `/`, führendes `-`, Überlänge, fremdes Argument, Executor,
fehlender Schlüssel).
`apps/api/test/host-run-helper.test.ts`: jede Schreibzeile (`key`, `trust` ed25519/ecdsa, `init`,
`create`) ist ohne Rückweg keine Ausnahme (`preflight_failed` ohne Freigabe); mit `operatorApproved`
läuft der Lauf samt Snapshot; `create` mit `exposure` startet ohne Freigabe nie.
`apps/api/test/host-run-flow.test.ts`: dieselben Zeilen enden in der API bei `blocked_user_approval`.
