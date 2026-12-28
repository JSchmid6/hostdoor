#!/usr/bin/env bash
# =============================================================================
# cockpit-borg-action.test.sh — Offline-Harness für den Borg-Helfer.
# -----------------------------------------------------------------------------
# Prüft den ORIGINALEN deploy/helpers/cockpit-borg-action ohne borgmatic, Borg,
# systemd oder ein Repo: borgmatic/systemctl/journalctl/systemd-run/curl sind
# PATH-Stubs, Sperr-, Zustands- und Statuspfade kommen über die
# COCKPIT_BORG_ACTION_*-Hooks in ein Wegwerf-Verzeichnis. Der systemd-run-Stub
# bildet die Unit-Semantik nach, die der Helfer benutzt: `--wait --pipe --collect`
# läuft im Vordergrund und gibt den Rückgabecode der Nutzlast weiter; ein Start
# ohne `--wait` läuft abgesetzt weiter und ist "aktiv", solange keine
# rc-Datei existiert (so wie systemd eine Unit mit --collect erst nach dem Ende
# abräumt).
#
# Geprüft werden:
#   * die gepinnte Grammatik (kein Argument, unbekanntes Verb, Extra-Argument,
#     Payload-Verben nur aus der eigenen Unit),
#   * status im VPS-Fall über eine eigene Unit (--wait --pipe --collect),
#     inklusive Frist-, Timer- und Journalangaben,
#   * status im Kiste-Fall (kein borgmatic: Repo-Verzeichnis + Mount),
#   * status bei unerreichbarem Repo (rc=2 durch die Unit hindurch),
#   * status bei belegtem Repo: Backup oder Wartungs-Unit aktiv => keine
#     list/info-Abfrage, "repo: belegt", rc=0 (Befund B4),
#   * W1: das oneshot-Backup steht während des Laufs auf `activating` (bzw. beim
#     Stoppen auf `deactivating`) und `systemctl is-active` gibt dafür rc=3 wie
#     für `inactive` — der systemctl-Stub stellt genau das nach. status meldet
#     dann `borgmatic_busy: ja` und "repo: belegt (Backup läuft, <Zustand>)" ohne
#     list/info (rc=0); check UND repair werden mit rc=3 und dem Zustand im
#     Grund abgewiesen, ohne systemd-run-Start; eine Wartungs-Unit im Zustand
#     `deactivating` zählt ebenfalls als laufende Wartung,
#   * N1: status nimmt für list/info die Repo-Sperre selbst — einmal um beide
#     Abfragen (der borgmatic-Stub prüft bei jeder Abfrage, dass die Sperre
#     gehalten ist, das nächtliche Backup also warten würde); ist sie belegt,
#     wartet status bis zur Grenze (LOCK_WAIT_SEC) und meldet "belegt", rc=0,
#     ohne list/info; wird sie im Wartefenster frei, fragt status danach ab;
#     ist sie nicht nehmbar (flock mit anderem rc als 0/1), endet status mit
#     rc=67 und fragt nicht ab,
#   * dass /etc/borgmatic/config.yaml NIE im Ausgabestrom landet,
#   * check mit --force (Befund B2) und repair mit --repair --force + Freigabe,
#   * check/repair als benannte Unit ohne Warten, Laufzustand über die Unit und
#     ihr Journal statt PID-Datei (Befund B1),
#   * Ablehnung während borgmatic läuft, bei laufender Wartungs-Unit und bei
#     belegter Sperre (rc=3),
#   * die Fristprüfung gegen den nächsten borgmatic.timer-Lauf (Befund B3, R1):
#     die Zeit kommt als Zahl aus `systemctl list-timers --output=json`, dazu das
#     CEST-Beispiel aus dem Review mit festgelegtem „jetzt", fail closed bei
#     `null`, leerer Liste und unlesbarem Wert, inaktiver Timer ohne Frist,
#   * Nice=10 und IOSchedulingClass=idle auf den check/repair-Units (R3) — und
#     nicht auf der kurzen status-Abfrage,
#   * check/repair ohne borgmatic (Kiste) => rc=67, Startfehler => rc=69,
#   * notkopie list-archive: nur feste Schlüssel=Wert-Zeilen, kein borg-Rohtext,
#     strenge Eingaben (Archivname, Pfadpräfix), lesend unter der Sperre,
#   * das Ausweichziel Box (nacht, status je Ziel, ausweichprobe; Abschnitt
#     „Ausweichziel“ am Ende, doc/setup/ausweichziel.md).
#
# Aufruf (braucht root wegen der Rechteprüfung des Helfers):
#   docker --context werkstatt run --rm \
#     --mount type=bind,src=<HOST-Pfad des Klons>,dst=/w,readonly \
#     ubuntu:24.04 bash /w/test/cockpit-borg-action.test.sh
#
# Aus dem Hermes-Container derselbe Lauf über den Austauschordner (die Werkstatt
# sieht ihn unter /austausch):
#   docker --context werkstatt run --rm -v /austausch/<klon>:/w:ro \
#     ubuntu:24.04 bash /w/test/cockpit-borg-action.test.sh
# Den B1-Mountfall (tmpfs unter einer Quelle) fährt das Harness nur, wenn es
# mounten darf; im rootless Daemon zusätzlich (--privileged geht dort nicht):
#   --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt apparmor=unconfined
# Den Fall „hängendes du“ (gut 130 s) fährt erst COCKPIT_BORG_HARNESS_LANGSAM=1 (-e).
# Das Image braucht util-linux-flock wie der Host (`flock -w`): das BusyBox-flock
# in bash:5 kennt kein -w und endet mit rc=1, was der Helfer als
# Zeitüberschreitung liest — die N1-Fälle wären dort rot.
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HELPER="$(cd "$HERE/.." && pwd)/deploy/helpers/cockpit-borg-action"
[ -f "$HELPER" ] || { echo "FEHLER: $HELPER nicht gefunden" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  echo "FEHLER: bitte als root ausführen (der Helfer prüft seine Rechte)." >&2
  exit 2
fi

WORK="$(mktemp -d /tmp/cockpit-borg-action-test.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
STUBS="$WORK/bin"; mkdir -p "$STUBS" "$WORK/units"
BASH_BIN="$(command -v bash)"   # im Prüf-Image liegt bash nicht unter /bin/bash

# Die Unit startet den Helfer direkt (Shebang #!/bin/bash). Auf den Zielsystemen
# (Ubuntu) liegt bash dort auch — im Prüf-Image nicht, also nachlegen, damit der
# Unit-Start wirklich denselben Weg nimmt wie in Produktion.
if [ ! -x /bin/bash ]; then
  mkdir -p /bin
  ln -sf "$BASH_BIN" /bin/bash
fi
PREFIX="cockpit-borg"           # Unit-Präfix wie in Produktion (Vorgabe im Helfer)

PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"
  if [ "${HARNESS_DEBUG:-0}" = "1" ]; then
    printf '  ---- letzte Helfer-Ausgabe ----\n%s\n' "$(printf '%s' "${OUT:-}" | head -n 40)"
    printf '  ---- letzte Helfer-Fehlerausgabe ----\n%s\n' "$(printf '%s' "${ERR:-}" | head -n 20)"
    printf '  ---- Units ----\n%s\n' "$(ls -1 "$WORK/units" 2>/dev/null | tr '\n' ' ')"
    for f in "$WORK"/units/*.log; do
      [ -f "$f" ] || continue
      printf '  ---- Unit-Log %s ----\n%s\n' "$(basename "$f")" "$(cat "$f")"
    done
  fi
}
assert_rc() { if [ "$RC" -eq "$2" ]; then ok "$1 (rc=$2)"; else bad "$1 (rc=$RC, erwartet $2)"; fi; }
# Here-Strings statt `printf | grep -q`: unter pipefail bekäme printf SIGPIPE,
# sobald grep -q beim ersten Treffer aufhört — ein Treffer sähe dann zufällig
# wie keiner aus (unter Last beobachtet).
assert_out() { if grep -qF -- "$2" <<<"$OUT"; then ok "$1"; else bad "$1 — Ausgabe ohne: $2"; fi; }
assert_no_out() { if grep -qF -- "$2" <<<"$OUT"; then bad "$1 — Ausgabe enthält unerwartet: $2"; else ok "$1"; fi; }
assert_err() { if grep -qF -- "$2" <<<"$ERR"; then ok "$1"; else bad "$1 — stderr ohne: $2"; fi; }
assert_file() { if [ -f "$2" ]; then ok "$1"; else bad "$1 — fehlt: $2"; fi; }
assert_no_file() { if [ -e "$2" ]; then bad "$1 — existiert: $2"; else ok "$1"; fi; }

run_helper() { # alle Argumente an den Helfer
  # über `bash` gestartet: im Prüf-Image (bash:5) liegt bash nicht unter
  # /bin/bash, auf den Zielsystemen (Ubuntu) schon — der Shebang bleibt dort.
  OUT="$(PATH="$STUBS:$PATH" "$BASH_BIN" "$HELPER" "$@" 2>"$WORK/stderr")"; RC=$?
  ERR="$(cat "$WORK/stderr")"
}

run_helper_env() { # run_helper_env VAR=WERT [VAR=WERT …] -- <Argumente…>
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ "$1" = "--" ] && shift
  OUT="$(PATH="$STUBS:$PATH" env "${envs[@]}" "$BASH_BIN" "$HELPER" "$@" 2>"$WORK/stderr")"; RC=$?
  ERR="$(cat "$WORK/stderr")"
}

run_helper_clock() { # wie run_helper_env, aber mit festgelegtem „jetzt“ (R1)
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ "$1" = "--" ] && shift
  OUT="$(PATH="$WORK/clock:$STUBS:$PATH" env "${envs[@]}" "$BASH_BIN" "$HELPER" "$@" 2>"$WORK/stderr")"; RC=$?
  ERR="$(cat "$WORK/stderr")"
}

wait_for_file() { # wait_for_file <pfad> [sekunden]
  local i limit="${2:-60}"
  for _ in $(seq 1 "$limit"); do [ -e "$1" ] && return 0; sleep 0.1; done
  return 1
}

wait_for_rc_file() { # wait_for_rc_file <unit> — bis die Unit abgeräumt ist
  wait_for_file "$WORK/units/$1.rc" "${2:-100}"
}

# --- Fixtures ---------------------------------------------------------------
mkdir -p "$WORK/state" "$WORK/repo/data"
printf '%s\n' "# borgmatic — Klartext-Zugangsdaten" "PASSWORD=GEHEIM" > "$WORK/config.yaml"
# Marker: dieser Host hat borgmatic (der VPS). Die Kiste-Prüfung nimmt ihn weg —
# dort gibt es weder Dienst noch Journal, und der Datenblock muss das "unbekannt"
# nennen statt eines erfundenen Erfolgs.
: > "$WORK/borgmatic-here"
# borgmatic.service gilt als aktiv, solange "$WORK/borgmatic-busy" existiert; die
# Tests setzen die Datei dort, wo das nächtliche Backup laufen soll. W1:
# "$WORK/borgmatic-activating" bzw. "-deactivating" stellen den Zustand nach, den
# echtes systemd für die oneshot-Unit meldet — Text `activating`, aber rc=3.
FIXTURE_STATUS="$WORK/status.txt"
cat > "$FIXTURE_STATUS" <<'EOF'
DATE: 2026-09-27T23:09:42+02:00
LOAD: 11.73 12.23 12.57
FAILED: 4 units
FAILED-UNIT: ● coturn.service loaded failed failed coTURN STUN/TURN Server
MDSTAT:
md126 : active raid10 sda[4] sdb[2] sdc[1] sdd[0]
      5860528128 blocks super external:/md127/0 64K chunks 2 near-copies [4/4] [UUUU]
DF: /dev/md126      5,5T    4,7T  787G   86% /media/RAID
EOF
# Frist bis zum nächsten Timer-Lauf: der Helfer liest `systemctl list-timers
# --output=json`. Dort steht `next` in Mikrosekunden seit der Epoche (systemd
# 255), `null`, wenn kein nächster Lauf feststeht. Der Stub gibt genau diese Form
# aus — die alten Wanduhr-Formen „Tue 2026-09-29 01:53:08 CEST“ gibt es hier
# bewusst nicht mehr.
NOW="$(date -u +%s)"
timer_json() { # timer_json <next-Wert>: Mikrosekunden, null, [] oder Unsinn
  printf '[{"next":%s,"left":%s,"last":1780017744000000,"passed":1780017744000000,"unit":"borgmatic.timer","activates":"borgmatic.service"}]\n' \
    "$1" "$1" > "$WORK/list-timers.json"
}
timer_usec() { printf '%s\n' "$(( $1 * 1000000 ))"; }
timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"

# Uhr des Helfers: nur `date -u +%s` wird auf $WORK/fake-now festgelegt, alles
# andere geht an das echte date. Die CEST-Probe (R1) ist ein fester Zeitpunkt und
# braucht ein festes „jetzt"; die übrigen Proben rechnen relativ zu NOW.
REAL_DATE="$(command -v date)"
mkdir -p "$WORK/clock"
cat > "$WORK/clock/date" <<CLOCK
#!/bin/sh
[ "\$*" = "-u +%s" ] && [ -f "$WORK/fake-now" ] && { cat "$WORK/fake-now"; exit 0; }
exec "$REAL_DATE" "\$@"
CLOCK
chmod 755 "$WORK/clock/date"
# Das Beispiel aus dem Review als Epoche: „Tue 2026-09-29 01:53:08 CEST“ ist
# 2026-09-28 23:53:08 UTC = 1790639588 s.
CEST_NEXT=1790639588
fake_now() { # fake_now <Epoche> — „jetzt“ für den Helfer festlegen
  printf '%s\n' "$1" > "$WORK/fake-now"
}

cat > "$STUBS/borgmatic" <<EOF
#!/usr/bin/env bash
echo "borgmatic \$*" >> "$WORK/borgmatic.log"
# Ausweichziel (nacht): die Lab0-Probe `--verbosity 0 rinfo` ohne Override scheitert
# nach \$WORK/lab0-probe (timeout|ssh|repo|andere), mit lab0-probe-once nur beim
# ersten Mal; der Lab0-Lauf endet mit dem rc aus \$WORK/nacht-create-rc.
case "\$*" in
  "--verbosity 0 rinfo")
    printf 'rinfo\n' >> "$WORK/lab0-probe.log"
    if [ -e "$WORK/lab0-probe" ]; then
      mode="\$(cat "$WORK/lab0-probe")"
      if [ -e "$WORK/lab0-probe-once" ]; then rm -f "$WORK/lab0-probe" "$WORK/lab0-probe-once"; fi
      case "\$mode" in
        timeout) exec sleep 5 ;;
        ssh) echo "ssh: connect to host 10.0.0.5 port 22: Connection timed out" >&2; echo "Connection closed by remote host. Is borg working on the server?" >&2; exit 2 ;;
        repo) echo "Repository /media/RAID/backup_VServer/borg does not exist." >&2; exit 2 ;;
        andere) echo "ROH-AUSGABE-GEHEIM etwas ganz anderes" >&2; exit 1 ;;
      esac
    fi
    echo "Repository ID: 0123 Location: ssh://borg@10.0.0.5/media/RAID/backup_VServer/borg ROH-AUSGABE-GEHEIM"
    exit 0 ;;
  "--verbosity -2 --syslog-verbosity 1 create check")
    printf '%s\n' "\$*" >> "$WORK/lab0-create.log"
    exit "\$(cat "$WORK/nacht-create-rc" 2>/dev/null || echo 0)" ;;
esac
# Notkopie: jeder Aufruf mit --override geht in ein eigenes Protokoll (eine
# Zeile je Aufruf, Argumente durch | getrennt) und bildet das Repo auf der Box
# nach — rcreate legt es einmal an (danach wie borgmatic 1.8.3: "already
# exists"), create hält auf Wunsch (nk-hold) und notiert, ob die Sperre
# gehalten ist, extract legt die archivierte Probe-Datei unter --destination ab.
case "\$*" in
  *"--override repositories="*)
    ( IFS='|'; printf '%s\n' "\$*" ) >> "$WORK/nk-borgmatic.log"
    [ -e "$WORK/nk-fail" ] && { echo "ssh: connect to host 10.0.0.6 port 22: Connection timed out" >&2; exit 2; }
    case "\$1" in
      rcreate)
        if [ -e "$WORK/nk-repo" ]; then echo "ssh://notkopie@10.0.0.6/mnt/notkopie/vps-borg: Repository already exists. Skipping creation."
        else : > "$WORK/nk-repo"; fi ;;
      create)
        if flock -n "\${COCKPIT_BORG_ACTION_LOCK:-/run/lock/cockpit-borg.lock}" true 2>/dev/null; then echo frei; else echo gehalten; fi >> "$WORK/nk-lock.log"
        : > "$WORK/nk-holding"
        h=0; while [ -e "$WORK/nk-hold" ] && [ "\$h" -lt 1200 ]; do sleep 0.1; h=\$((h + 1)); done
        echo "encryption_passphrase: GEHEIM-NK Archive name: vmd61162-2026-12-16T01:00:00" ;;
      rlist|list)
        case "\$*" in
          *"--format"*)
            # list-archive: borgmatic 1.8.3 schreibt auch bei --verbosity 0 eine
            # Kopfzeile und borgs Warnungen auf stdout — beides darf nie durch.
            if flock -n "\${COCKPIT_BORG_ACTION_LOCK:-/run/lock/cockpit-borg.lock}" true 2>/dev/null; then echo frei; else echo gehalten; fi >> "$WORK/nk-la-lock.log"
            echo "ssh://notkopie@10.0.0.6/mnt/notkopie/vps-borg: Listing archive"
            echo "encryption_passphrase: GEHEIM-NK warning: borg-Rohtext"
            if [ "\$1" = rlist ]; then
              [ -e "$WORK/nk-empty-repo" ] || printf 'cockpit-nk\t%s\n' vmd61162-2026-12-16T01:00:00
            else
              arch=""; path=""; prev=""
              for a in "\$@"; do case "\$prev" in --archive) arch="\$a" ;; --path) path="\$a" ;; esac; prev="\$a"; done
              [ "\$arch" = vmd61162-2026-12-16T01:00:00 ] || { echo "Archive \$arch does not exist GEHEIM-NK" >&2; exit 2; }
              # borg list <archiv> <pfad>: Präfix je Pfadteil, wie borg (pp:)
              awk -F'\t' -v p="\$path" '\$3 == p || index(\$3, p "/") == 1 { print "cockpit-nk\t" \$0 "\t//" }' "$WORK/nk-items"
              # Verzeichnis srv/x/„a<NL>cockpit-nk<TAB>-<TAB>0<TAB>srv“ mit x/SHA256SUMS
              # darunter: borg gibt den Pfad ungeschützt aus (gemessen mit borg 1.2.8),
              # die Folgezeilen sehen aus wie srv, srv/x und srv/x/SHA256SUMS.
              if [ -e "$WORK/nk-forged" ] && [ "\$path" = srv/x ]; then
                printf 'cockpit-nk\t%s\t0\tsrv/x/a\ncockpit-nk\t-\t0\t%s\t//\n' d srv d srv/x - srv/x/SHA256SUMS
              fi
            fi ;;
          *) echo "vmd61162-2026-12-16T01:00:00  Wed, 2026-12-16 01:00:01" ;;
        esac ;;
      rinfo)
        if flock -n "\${COCKPIT_BORG_ACTION_LOCK:-/run/lock/cockpit-borg.lock}" true 2>/dev/null; then echo frei; else echo gehalten; fi >> "$WORK/nk-rinfo-lock.log"
        echo '[{"repository": {"location": "ssh://notkopie@10.0.0.6/mnt/notkopie/vps-borg"}, "cache": {"stats": {"total_size": 999, "unique_csize": 123456789, "unique_size": 222}}}]' ;;
      check) [ -e "$WORK/nk-check-fail" ] && { echo "Index object count mismatch" >&2; exit 1; }; echo "notkopie: repository check ok" ;;
      extract)
        dest=""; path=""; prev=""
        for a in "\$@"; do case "\$prev" in --destination) dest="\$a" ;; --path) path="\$a" ;; esac; prev="\$a"; done
        [ -e "$WORK/nk-no-extract" ] && exit 0
        mkdir -p "\$dest/\$(dirname "\$path")" && cp "$WORK/nk-archived-probe" "\$dest/\$path"
        printf '%s\n' "\$dest" > "$WORK/nk-extract-dest" ;;
    esac
    exit 0 ;;
esac
case "\$*" in
  *" list --last 5"*|*" info --last 1"*)
    if [ -e "$WORK/state/fail-repo" ]; then
      echo "ssh: connect to host 10.0.0.5 port 22: Connection refused" >&2
      exit 2
    fi
    ;;
esac
# N1: bei jeder Repo-Abfrage festhalten, ob die Sperre frei ist — frei hiesse,
# ein gleichzeitig startendes Backup liefe an der Repo-Sperre von borg vorbei.
case "\$*" in
  *" list --last 5"*|*" info --last 1"*)
    if flock -n "\${COCKPIT_BORG_ACTION_LOCK:-/run/lock/cockpit-borg.lock}" true 2>/dev/null; then
      probe=frei
    else
      probe=gehalten
    fi
    case "\$*" in *" list "*) what=list ;; *) what=info ;; esac
    printf '%s: %s\n' "\$what" "\$probe" >> "$WORK/lock-probe.log"
    ;;
esac
# sources: validate zitiert zur Probe die Konfiguration (wie es borgmatic bei
# einem Schemafehler mit Werten tut) — der Helfer darf davon nichts zeigen.
case "\$*" in
  *"config validate"*)
    cat "\${COCKPIT_BORG_ACTION_CONFIG:-/dev/null}"; cat "\${COCKPIT_BORG_ACTION_CONFIG:-/dev/null}" >&2
    [ -e "$WORK/validate-fail" ] && exit 1
    exit 0
    ;;
esac
case "\$*" in
  *" list --last 5"*) printf '%s\n' "home_server: Listing archives" "vmd61162-2026-09-27T02:40:56.874046  Sun, 2026-09-27 02:41:08" ;;
  *" info --last 1"*) printf '%s\n' "Archive name: vmd61162-2026-09-27T02:40:56.874046" "Duration: 8 minutes 26.47 seconds" "All archives:                3.52 TB              3.37 TB            581.67 GB" ;;
  *"check"*"--repair"*) printf 'REPAIR args=%s env=%s\n' "\$*" "\${BORG_CHECK_I_KNOW_WHAT_I_AM_DOING:-unset}" >> "$WORK/repo/data/repair.run" ;;
  *"check"*) printf 'CHECK args=%s env=%s\n' "\$*" "\${BORG_CHECK_I_KNOW_WHAT_I_AM_DOING:-unset}" >> "$WORK/repo/data/check.run" ;;
esac
# Halten, bis der Test den Marker löst (statt fester Frist: unter Last reichten 6 s nicht).
hold=0; while [ -e "$WORK/hold-check" ] && [ "\$hold" -lt 1200 ]; do sleep 0.1; hold=\$((hold + 1)); done
exit 0
EOF

# Fixture: Journal des borgmatic-Dienstes in der Form `-o short-iso` (so liest es
# der VPS). Enthält bewusst beides: den übersprungenen Konsistenz-Check des
# nächtlichen Laufs (borgmatic fährt ihn nur nach seiner Frequenz — deshalb ist
# "kein Check" kein grüner Check) und eine ältere CRITICAL-Zeile eines echten
# fehlgeschlagenen Checks. Tests, die den roten Fall wollen, überschreiben die
# Fixture über $WORK/journal-borgmatic.txt.
cat > "$WORK/journal-borgmatic.default" <<'EOF'
2026-09-21T03:45:06+02:00 vmd61162 borgmatic[456]: CRITICAL Command 'borg check --glob-archives {hostname}-* --info ssh://borg@10.0.0.5/media/RAID/backup_VServer/borg' returned non-zero exit status 2.
2026-09-27T02:39:04+02:00 vmd61162 systemd[1]: Starting borgmatic.service - borgmatic backup...
2026-09-27T02:49:36+02:00 vmd61162 borgmatic[123]: INFO home_server: Running consistency checks
2026-09-27T02:49:36+02:00 vmd61162 borgmatic[123]: INFO Skipping archives check due to configured frequency; 25 days, 1:21:54.018526 until next check (use --force to check anyway)
2026-09-27T02:49:36+02:00 vmd61162 systemd[1]: Finished borgmatic.service - borgmatic backup.
2026-09-27T02:49:36+02:00 vmd61162 systemd[1]: borgmatic.service: Succeeded.
EOF

# _payload-run: führt eine gestartete (nicht wartende) Unit aus und schreibt
# ihren Rückgabecode weg — damit ist "aktiv" = "noch keine rc-Datei".
cat > "$STUBS/_payload-run" <<EOF
#!/usr/bin/env bash
unit="\$1"; shift
rc=0
"\$@" || rc=\$?
printf '%s\n' "\$rc" > "$WORK/units/\$unit.rc"
exit 0
EOF

cat > "$STUBS/systemd-run" <<EOF
#!/usr/bin/env bash
# systemd-run-Stub: --wait läuft im Vordergrund und gibt den Rückgabecode der
# Nutzlast weiter (wie --wait --pipe), ohne --wait läuft die Nutzlast abgesetzt.
UNITDIR="$WORK/units"
printf '%s\n' "\$*" >> "$WORK/systemd-run.log"
unit=""; wait=0; seen_sep=0
payload=(); setenvs=()
for a in "\$@"; do
  if [ "\$seen_sep" -eq 1 ]; then payload+=("\$a"); continue; fi
  case "\$a" in
    --) seen_sep=1 ;;
    --wait) wait=1 ;;
    --unit=*) unit="\${a#--unit=}" ;;
    --setenv=*) setenvs+=("\${a#--setenv=}") ;;
  esac
done
[ -n "\$unit" ] || { echo "systemd-run-Stub: Aufruf ohne --unit" >&2; exit 99; }
for kv in \${setenvs[@]+"\${setenvs[@]}"}; do export "\$kv"; done
if [ "\$wait" -eq 1 ]; then
  out="\$(mktemp)"; err="\$(mktemp)"
  "\${payload[@]}" >"\$out" 2>"\$err"; rc=\$?
  cat "\$err" >>"\$UNITDIR/\$unit.log"; cat "\$out" >>"\$UNITDIR/\$unit.log"
  printf '%s\n' "\$rc" > "\$UNITDIR/\$unit.rc"
  cat "\$err" >&2; cat "\$out"
  rm -f "\$out" "\$err"
  exit "\$rc"
fi
setsid "$STUBS/_payload-run" "\$unit" "\${payload[@]}" </dev/null >>"\$UNITDIR/\$unit.log" 2>&1 &
exit 0
EOF

cat > "$STUBS/systemctl" <<EOF
#!/usr/bin/env bash
UNITDIR="$WORK/units"
cmd="\$1"; shift || true
case "\$cmd" in
  is-active)
    quiet=0; unit=""
    for a in "\$@"; do case "\$a" in --quiet|-q) quiet=1 ;; -*) ;; *) unit="\$a" ;; esac; done
    case "\$unit" in
      borgmatic.service)
        # W1: wie echtes systemd — nur active gibt rc=0; activating (oneshot
        # während des ganzen Laufs) und deactivating geben rc=3 wie inactive.
        if [ -e "$WORK/borgmatic-busy" ]; then state=active; rc=0
        elif [ -e "$WORK/borgmatic-activating" ]; then state=activating; rc=3
        elif [ -e "$WORK/borgmatic-deactivating" ]; then state=deactivating; rc=3
        else state=inactive; rc=3; fi ;;
      borgmatic.timer)
        if [ -e "$WORK/timer-off" ]; then state=inactive; rc=3; else state=active; rc=0; fi ;;
      cockpit-borg-ausweichprobe.service)
        if [ -e "$WORK/ausweichprobe-busy" ]; then state=activating; rc=3; else state=inactive; rc=3; fi ;;
      *)
        if [ -f "\$UNITDIR/\${unit%.service}.state" ]; then
          # W1: fester Zustand einer Wartungs-Unit; rc=0 nur für active.
          state="\$(cat "\$UNITDIR/\${unit%.service}.state")"
          [ "\$state" = active ] && rc=0 || rc=3
        elif [ -f "\$UNITDIR/\${unit%.service}.rc" ]; then
          [ "\$(cat "\$UNITDIR/\${unit%.service}.rc")" = 0 ] && state=inactive || state=failed
          rc=3
        else
          state=active; rc=0
        fi ;;
    esac
    [ "\$quiet" -eq 1 ] || echo "\$state"
    exit "\$rc" ;;
  list-timers)
    # Der Weg der Fristprüfung (R1) ist --output=json; der Aufruf wird
    # protokolliert, damit die Prüfung ihn belegen kann. Ohne --output=json bleibt
    # die menschliche Tabelle für status.
    case " \$* " in
      *" --output=json "*)
        printf '%s\n' "list-timers \$*" >> "$WORK/list-timers.log"
        cat "$WORK/list-timers.json" 2>/dev/null || true
        exit 0 ;;
    esac
    printf '%s\n' "NEXT                         LEFT     LAST                         PASSED UNIT            ACTIVATES" "Mon 2026-09-28 02:26:08 CEST 3h 10min Sun 2026-09-27 02:39:04 CEST 20h ago borgmatic.timer borgmatic.service"
    exit 0 ;;
  show)
    # systemctl show <unit> -p Result -p ExecMainStatus: genau die zwei Werte,
    # die der Datenblock für den letzten Backup-Lauf übernimmt. Über
    # \$WORK/borgmatic-failed lässt sich ein fehlgeschlagener Lauf nachstellen.
    unit=""; prop=""
    while [ "\$#" -gt 0 ]; do
      case "\$1" in
        -p|--property) prop="\$2"; shift 2 ;;
        -*) shift ;;
        *) unit="\$1"; shift ;;
      esac
    done
    case "\$unit" in
      borgmatic.service)
        [ -f "$WORK/borgmatic-here" ] || { printf 'Unit %s could not be found.\\n' "\$unit" >&2; exit 4; }
        if [ -e "$WORK/borgmatic-failed" ]; then
          printf 'Result=exit-code\nExecMainStatus=1\n'
        else
          printf 'Result=success\nExecMainStatus=0\n'
        fi
        exit 0 ;;
      mariadb.service)
        # -p Environment|EnvironmentFiles --value: Drop-in bzw. EnvironmentFile nachstellen.
        case "\$prop" in
          Environment) cat "$WORK/mariadb-unit-env" 2>/dev/null; echo ;;
          EnvironmentFiles) cat "$WORK/mariadb-unit-envfiles" 2>/dev/null ;;
        esac
        exit 0 ;;
      *)
        # Wie echtes systemd für eine unbekannte Unit: keine Eigenschaften, rc=4.
        # Auf der Kiste gibt es keinen borgmatic-Dienst — dort bleiben die Werte
        # „unbekannt" statt eines erfundenen Erfolgs.
        printf 'Unit %s could not be found.\\n' "\$unit" >&2
        exit 4 ;;
    esac ;;
  show-environment) cat "$WORK/manager-env" 2>/dev/null; exit 0 ;;
  set-environment)
    for a in "\$@"; do printf '%s\n' "\$a" >> "$WORK/manager-env"; done
    exit 0 ;;
  unset-environment)
    [ -e "$WORK/unset-broken" ] && exit 1
    for a in "\$@"; do
      [ -f "$WORK/manager-env" ] || continue
      grep -v "^\$a=" "$WORK/manager-env" > "$WORK/manager-env.neu"; mv "$WORK/manager-env.neu" "$WORK/manager-env"
    done
    exit 0 ;;
  restart)
    # Nur die Datenbank (bootstrap, Weg A): die Nachbildung von mariadbd liegt
    # im db-access-Abschnitt (\$WORK/bin/mariadb-restart-sim).
    case "\$1" in mariadb.service) exec "$WORK/bin/mariadb-restart-sim" ;; esac
    exit 0 ;;
  list-units)
    # Nur noch nicht abgeräumte (aktive) borg-Unit-*.service zeigen — genau das,
    # was systemd mit --collect übrig lässt; nur die, auf die eines der
    # übergebenen Muster passt (wie systemd; die Notkopie fragt ihr eigenes).
    pats=()
    for a in "\$@"; do case "\$a" in *.service) pats+=("\$a") ;; esac; done
    for f in "\$UNITDIR"/*.log; do
      [ -f "\$f" ] || continue
      n="\$(basename "\$f" .log)"
      case "\$n" in
        $PREFIX-check-*|$PREFIX-repair-*|$PREFIX-notkopie-*) ;;
        *) continue ;;
      esac
      hit=0
      for p in \${pats[@]+"\${pats[@]}"}; do
        # shellcheck disable=SC2254
        case "\$n.service" in \$p) hit=1 ;; esac
      done
      [ "\$hit" -eq 1 ] || continue
      [ -f "\$UNITDIR/\$n.rc" ] && continue
      printf '%s %s %s %s %s\n' "\$n.service" loaded active running "stub"
    done
    exit 0 ;;
  stop)
    # Nur die Notkopie stoppt eine Unit (Rückweg notkopie stop): wie systemd —
    # danach ist sie nicht mehr aktiv; die gehaltene Nutzlast endet.
    printf 'stop %s\n' "\$*" >> "$WORK/systemctl-stop.log"
    u="\${1%.service}"
    printf '143\n' > "\$UNITDIR/\$u.rc"
    rm -f "$WORK/nk-hold"
    exit 0 ;;
esac
exit 0
EOF

cat > "$STUBS/journalctl" <<EOF
#!/usr/bin/env bash
unit=""; lines=""
while [ "\$#" -gt 0 ]; do
  case "\$1" in
    -u|--unit) unit="\$2"; shift 2 ;;
    -n|--lines) lines="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "\$unit" in
  $PREFIX-*)
    f="$WORK/units/\${unit%.service}.log"
    [ -f "\$f" ] || { echo "-- No entries --" >&2; exit 1; }
    if [ -n "\$lines" ]; then tail -n "\$lines" "\$f"; else cat "\$f"; fi
    exit 0 ;;
esac
[ -f "$WORK/borgmatic-here" ] || exit 0
if [ -f "$WORK/journal-borgmatic.txt" ]; then cat "$WORK/journal-borgmatic.txt"; else cat "$WORK/journal-borgmatic.default"; fi
exit 0
EOF
cat > "$STUBS/curl" <<EOF
#!/usr/bin/env bash
[ -f "$WORK/curl-fail" ] && { echo "curl: (7) Failed to connect" >&2; exit 7; }
cat "$FIXTURE_STATUS"
EOF

# Kaputter systemd-run: der Start muss als rc=69 auffallen, nicht still scheitern.
mkdir -p "$WORK/bin-broken"
cat > "$WORK/bin-broken/systemd-run" <<'EOF'
#!/usr/bin/env bash
echo "systemd-run: Failed to start transient service unit" >&2
exit 1
EOF
# Kaputtes flock: weder genommen (0) noch Zeitüberschreitung (1) — die Sperre
# ist nicht nehmbar, status darf dann nicht ohne sie abfragen (rc=67).
mkdir -p "$WORK/bin-flock-broken"
cat > "$WORK/bin-flock-broken/flock" <<'EOF'
#!/usr/bin/env bash
echo "flock: kaputt" >&2
exit 3
EOF
chmod 755 "$STUBS"/* "$WORK/bin-broken"/* "$WORK/bin-flock-broken"/*

export PATH="$STUBS:$PATH"
export COCKPIT_BORG_ACTION_LOCK="$WORK/borg.lock"
export COCKPIT_BORG_ACTION_STATE_DIR="$WORK/state"
export COCKPIT_BORG_ACTION_CONFIG="$WORK/config.yaml"
export COCKPIT_BORG_ACTION_KISTE_URL="http://10.0.0.5:8088/status.txt"
export COCKPIT_BORG_ACTION_KISTE_REPO="$WORK/repo"

echo "== Grammatik =="
run_helper; assert_rc "kein Argument wird abgelehnt" 64; assert_err "Usage auf stderr" "cockpit-borg-action"
run_helper bogus; assert_rc "unbekanntes Verb wird abgelehnt" 64
run_helper status extra; assert_rc "zweites Argument wird abgelehnt" 64
run_helper check extra; assert_rc "check mit Argument wird abgelehnt" 64
run_helper repair --force; assert_rc "repair mit --force wird abgelehnt" 64
run_helper --payload status
assert_rc "Payload-Verb ohne Unit-Kontext wird abgelehnt" 64
assert_err "Grund genannt (nur aus der Unit)" "nur aus der eigenen Unit"
run_helper_env COCKPIT_BORG_ACTION_IN_UNIT=fremd-status-1 -- --payload status
assert_rc "Payload-Verb mit fremdem Unit-Namen wird abgelehnt" 64
run_helper_env COCKPIT_BORG_ACTION_IN_UNIT="$PREFIX-status-1" -- --payload bogus
assert_rc "unbekanntes Payload-Verb wird abgelehnt" 64
if grep -q "last.pid" "$HELPER"; then
  bad "Helfer kennt noch eine PID-Datei"
else
  ok "Helfer kennt keine PID-Datei mehr"
fi

echo "== status (VPS, über eine eigene Unit) =="
: > "$WORK/systemd-run.log"
run_helper status
assert_rc "status läuft durch" 0
assert_out "Rolle erkannt" "Rolle: VPS"
assert_out "Timerzustand" "Timer: active"
assert_out "Journalzeile des Backups" "borgmatic.service: Succeeded."
assert_out "Archivliste" "vmd61162-2026-09-27T02:40:56.874046"
assert_out "Repo-Kennzahlen" "All archives:"
assert_out "Repo erreichbar" "repo_erreichbar: ja"
assert_out "keine Wartung gemeldet" "wartung_laeuft: nein"
assert_out "Kiste: Array vollständig" "Array vollständig (4/4, [UUUU])"
assert_out "Kiste: Platz" "86% /media/RAID"
assert_no_out "Konfigdatei bleibt draussen" "GEHEIM"
if grep -q -- "--wait --pipe --collect --quiet --unit=$PREFIX-status-" "$WORK/systemd-run.log"; then
  ok "status läuft als Unit mit --wait --pipe --collect"
else
  bad "status nicht als Unit gestartet: $(cat "$WORK/systemd-run.log")"
fi
if ls "$WORK/units/$PREFIX-status-"*.log >/dev/null 2>&1; then
  ok "status-Nutzlast lief in der Unit (Unit-Log vorhanden)"
else
  bad "kein Unit-Log für status"
fi

echo "== status (Repo unerreichbar) =="
: > "$WORK/state/fail-repo"
run_helper status
assert_rc "unerreichbares Repo meldet rc=2 (durch die Unit hindurch)" 2
assert_out "Repo nicht erreichbar" "repo_erreichbar: nein"
rm -f "$WORK/state/fail-repo"

echo "== status (Kiste, kein borgmatic) =="
# borgmatic wird über einen PATH ohne borgmatic-Stub ausgeblendet (die Kiste hat
# keins); systemctl/journalctl/curl/systemd-run bleiben sichtbar.
mkdir -p "$WORK/kiste-bin"
for tool in systemctl journalctl curl systemd-run; do ln -sf "$STUBS/$tool" "$WORK/kiste-bin/$tool"; done
OUT="$(PATH="$WORK/kiste-bin:/usr/bin:/bin" COCKPIT_BORG_ACTION_LOCK="$WORK/borg.lock" \
  COCKPIT_BORG_ACTION_STATE_DIR="$WORK/state" COCKPIT_BORG_ACTION_CONFIG="$WORK/config.yaml" \
  COCKPIT_BORG_ACTION_KISTE_REPO="$WORK/repo" \
  COCKPIT_BORG_ACTION_KISTE_URL="http://10.0.0.5:8088/status.txt" "$BASH_BIN" "$HELPER" status 2>"$WORK/stderr")"; RC=$?
ERR="$(cat "$WORK/stderr")"
assert_rc "status auf der Kiste läuft durch" 0
assert_out "Rolle Kiste" "Rolle: Kiste"
assert_out "Repo-Verzeichnis vorhanden" "vorhanden: ja"
assert_out "jüngstes Segment" "jüngstes Datensegment:"
assert_out "Mountzeile der Kiste" "/media/RAID"

echo "== B4: status bei belegtem Repo (Backup läuft) =="
: > "$WORK/borgmatic-busy"
: > "$WORK/borgmatic.log"
run_helper status
assert_rc "status bleibt rc=0, wenn nur das Backup läuft" 0
assert_out "Repo als belegt gemeldet" "repo: belegt (Backup läuft, active)"
assert_out "Zusammenfassung nennt belegt" "repo_erreichbar: belegt (nicht abgefragt)"
assert_out "Backup aktiv gemeldet" "borgmatic_busy: ja"
if grep -qE "list --last 5|info --last 1" "$WORK/borgmatic.log"; then
  bad "status hat das Repo trotz laufendem Backup abgefragt: $(cat "$WORK/borgmatic.log")"
else
  ok "status überspringt list/info während des Backups"
fi
rm -f "$WORK/borgmatic-busy"

# W1: borgmatic.service ist Type=oneshot und steht während des Backups auf
# `activating` (rc=3). status muss das als belegt lesen, nicht als "läuft nicht".
for w1_state in activating deactivating; do
  echo "== W1: status bei Backup im Zustand $w1_state =="
  : > "$WORK/borgmatic-$w1_state"
  : > "$WORK/borgmatic.log"
  run_helper status
  assert_rc "W1: status bleibt rc=0 bei $w1_state" 0
  assert_out "W1: Backup $w1_state gilt als belegt" "borgmatic_busy: ja"
  assert_out "W1: Repo als belegt gemeldet, Zustand genannt ($w1_state)" "repo: belegt (Backup läuft, $w1_state)"
  assert_out "W1: Zusammenfassung nennt belegt ($w1_state)" "repo_erreichbar: belegt (nicht abgefragt)"
  if grep -qE "list --last 5|info --last 1" "$WORK/borgmatic.log"; then
    bad "W1: status hat das Repo bei $w1_state abgefragt: $(cat "$WORK/borgmatic.log")"
  else
    ok "W1: status überspringt list/info bei $w1_state"
  fi
  rm -f "$WORK/borgmatic-$w1_state"
done

echo "== N1: status hält die Repo-Sperre während list/info =="
: > "$WORK/borgmatic.log"; : > "$WORK/lock-probe.log"
run_helper status
assert_rc "status bei freier Sperre läuft durch" 0
assert_out "Repo erreichbar" "repo_erreichbar: ja"
if grep -q "^list: gehalten$" "$WORK/lock-probe.log" && grep -q "^info: gehalten$" "$WORK/lock-probe.log" \
   && ! grep -q "frei" "$WORK/lock-probe.log"; then
  ok "list und info laufen unter der Sperre (das Backup würde warten)"
else
  bad "Sperre während der Abfrage nicht gehalten: $(tr '\n' ' ' < "$WORK/lock-probe.log")"
fi
if flock -n "$WORK/borg.lock" true; then
  ok "Sperre nach status wieder frei"
else
  bad "status hat die Sperre nicht freigegeben"
fi

echo "== N1: status bei belegter Sperre =="
: > "$WORK/borgmatic.log"
exec 9>>"$WORK/borg.lock"
flock -n 9 && ok "Sperre im Harness gehalten" || bad "Sperre nicht haltbar"
T0="$(date +%s)"
run_helper_env COCKPIT_BORG_ACTION_LOCK_WAIT_SEC=1 -- status
T1="$(date +%s)"
assert_rc "status bleibt rc=0 bei belegter Sperre" 0
assert_out "Repo als belegt gemeldet (Sperre)" "repo: belegt (Sperre $WORK/borg.lock nach 1 s nicht frei)"
assert_out "Zusammenfassung nennt belegt" "repo_erreichbar: belegt (nicht abgefragt)"
assert_no_out "kein falsches nicht erreichbar" "repo_erreichbar: nein"
if [ $(( T1 - T0 )) -ge 1 ]; then ok "status hat bis zur Grenze gewartet"; else bad "status hat nicht gewartet ($(( T1 - T0 )) s)"; fi
if grep -qE "list --last 5|info --last 1" "$WORK/borgmatic.log"; then
  bad "status hat das Repo trotz belegter Sperre abgefragt: $(cat "$WORK/borgmatic.log")"
else
  ok "status überspringt list/info bei belegter Sperre"
fi
flock -u 9; exec 9>&-

echo "== N1: Sperre wird im Wartefenster frei =="
: > "$WORK/borgmatic.log"; : > "$WORK/lock-probe.log"; rm -f "$WORK/lock-taken"
flock "$WORK/borg.lock" sh -c ": > '$WORK/lock-taken'; sleep 2" &
HOLDER=$!
wait_for_file "$WORK/lock-taken" || bad "Hintergrundprozess hat die Sperre nicht genommen"
run_helper_env COCKPIT_BORG_ACTION_LOCK_WAIT_SEC=10 -- status
wait "$HOLDER" 2>/dev/null
assert_rc "status wartet und fragt danach ab" 0
assert_out "Repo erreichbar nach dem Warten" "repo_erreichbar: ja"
if grep -q "list --last 5" "$WORK/borgmatic.log" && grep -q "info --last 1" "$WORK/borgmatic.log"; then
  ok "list/info nach freigewordener Sperre abgefragt"
else
  bad "list/info fehlen nach dem Warten: $(cat "$WORK/borgmatic.log")"
fi
if grep -q "frei" "$WORK/lock-probe.log"; then bad "Abfrage lief ohne Sperre"; else ok "auch nach dem Warten unter der Sperre abgefragt"; fi

echo "== N1: Sperre nicht nehmbar =="
: > "$WORK/borgmatic.log"
OUT="$(PATH="$WORK/bin-flock-broken:$STUBS:$PATH" "$BASH_BIN" "$HELPER" status 2>"$WORK/stderr")"; RC=$?
ERR="$(cat "$WORK/stderr")"
assert_rc "nicht nehmbare Sperre => rc=67" 67
assert_err "Grund genannt (flock rc)" "nicht nehmbar (flock rc=3)"
assert_no_out "keine falsche Belegt-Meldung" "repo: belegt"
assert_no_out "keine Belegt-Zusammenfassung" "repo_erreichbar: belegt"
if grep -qE "list --last 5|info --last 1" "$WORK/borgmatic.log"; then
  bad "status hat ohne Sperre abgefragt: $(cat "$WORK/borgmatic.log")"
else
  ok "ohne Sperre keine list/info-Abfrage"
fi

echo "== B1: check/repair als benannte Unit ohne Warten =="
run_helper check
assert_rc "check startet" 0
assert_out "Kommando benannt" "gestartet: borgmatic --verbosity 1 check --force"
assert_out "Frist wird berichtet" "Frist: nächster borgmatic.timer-Lauf in"
assert_out "Unit wird benannt" "Unit: $PREFIX-check-"
assert_no_out "kein PID mehr" "PID:"
CHECK_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT" | head -n 1)"
if grep -qF -- "--unit=$CHECK_UNIT --description=Cockpit borg check" "$WORK/systemd-run.log" \
   && ! grep -q -- "--wait.*--unit=$CHECK_UNIT" "$WORK/systemd-run.log"; then
  ok "check-Unit wurde ohne --wait gestartet"
else
  bad "check-Unit-Aufruf falsch: $(grep -- "$CHECK_UNIT" "$WORK/systemd-run.log")"
fi
if grep -q -- "--collect" "$WORK/systemd-run.log" \
   && grep -q -- "--property=Type=exec" "$WORK/systemd-run.log" \
   && grep -q -- "--setenv=COCKPIT_BORG_ACTION_IN_UNIT=$CHECK_UNIT" "$WORK/systemd-run.log"; then
  ok "check-Unit mit --collect, Type=exec und Unit-Kontext gestartet"
else
  bad "check-Unit ohne --collect/Type=exec/setenv"
fi
assert_file "Zustand: last.unit" "$WORK/state/last.unit"
assert_file "Zustand: last.kind" "$WORK/state/last.kind"
assert_no_file "Zustand: keine last.pid" "$WORK/state/last.pid"
if [ "$(cat "$WORK/state/last.kind")" = "check" ]; then ok "last.kind = check"; else bad "last.kind falsch: $(cat "$WORK/state/last.kind")"; fi
wait_for_file "$WORK/repo/data/check.run" && ok "die Unit hat borgmatic wirklich gestartet" || bad "die Unit hat borgmatic nicht gestartet"
if grep -q -- "check --force" "$WORK/repo/data/check.run"; then
  ok "B2: check läuft mit --force"
else
  bad "B2: check ohne --force: $(cat "$WORK/repo/data/check.run")"
fi
if wait_for_rc_file "$CHECK_UNIT" 100 && [ "$(cat "$WORK/units/$CHECK_UNIT.rc")" = "0" ]; then
  ok "Unit beendet sich mit rc=0"
else
  bad "Unit-Ergebnis: $(cat "$WORK/units/$CHECK_UNIT.rc" 2>/dev/null)"
fi

echo "== status nach der Wartung: Laufzustand aus Unit + Journal =="
run_helper status
assert_rc "status läuft durch" 0
assert_out "letzte Wartung aus dem Zustand" "letzte Wartung: $CHECK_UNIT (Art check)"
assert_out "Journal der Unit wird gezeigt" "Unit $CHECK_UNIT: borgmatic --verbosity 1 check --force"
assert_out "keine Wartung aktiv" "wartung_laeuft: nein"
assert_no_out "kein PID-Log mehr" "letztes Log:"

echo "== B4b: status während eine Wartungs-Unit läuft =="
: > "$WORK/hold-check"
: > "$WORK/borgmatic.log"
run_helper check
assert_rc "Wartung mit Halte-Marker startet" 0
HOLD_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT" | head -n 1)"
wait_for_file "$WORK/repo/data/check.run" && sleep 0.3
run_helper status
assert_rc "status bleibt rc=0, wenn nur die Wartung läuft" 0
assert_out "laufende Wartung mit Unit und Art" "läuft: ja (Unit $HOLD_UNIT, Art check)"
assert_out "Repo als belegt gemeldet" "repo: belegt (check läuft, active)"
assert_out "Wartung in der Zusammenfassung" "wartung_laeuft: ja"
assert_out "Unit in der Zusammenfassung" "wartung_unit: $HOLD_UNIT"
assert_out "Journal der laufenden Unit" "Unit $HOLD_UNIT: borgmatic --verbosity 1 check --force"
if grep -qE "list --last 5|info --last 1" "$WORK/borgmatic.log"; then
  bad "status hat das Repo trotz laufender Wartung abgefragt"
else
  ok "status überspringt list/info während der Wartung"
fi
run_helper check
assert_rc "zweiter check bei laufender Wartung wird abgewiesen" 3
assert_err "Grund nennt die Unit" "es läuft bereits eine Wartung: Unit $HOLD_UNIT"
rm -f "$WORK/hold-check"
wait_for_rc_file "$HOLD_UNIT" 200

echo "== repair =="
run_helper repair
assert_rc "repair startet" 0
assert_out "Repair-Form benannt" "--verbosity 1 check --repair --force"
REPAIR_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT" | head -n 1)"
assert_out "repair-Unit benannt" "Unit: $PREFIX-repair-"
wait_for_file "$WORK/repo/data/repair.run" && ok "die Unit hat borgmatic wirklich gestartet" || bad "repair lief nicht"
if grep -q "env=YES" "$WORK/repo/data/repair.run" 2>/dev/null; then
  ok "repair setzt BORG_CHECK_I_KNOW_WHAT_I_AM_DOING=YES"
else
  bad "repair ohne Freigabe-Variable: $(cat "$WORK/repo/data/repair.run" 2>/dev/null)"
fi
if grep -q -- "check --repair --force" "$WORK/repo/data/repair.run"; then
  ok "repair ruft check --force mit --repair auf"
else
  bad "repair-Aufruf falsch: $(cat "$WORK/repo/data/repair.run")"
fi
wait_for_rc_file "$REPAIR_UNIT" 100
if [ "$(cat "$WORK/state/last.kind")" = "repair" ]; then ok "last.kind = repair"; else bad "last.kind falsch: $(cat "$WORK/state/last.kind")"; fi

echo "== R3: Wartungs-Units laufen mit Nice=10 und IOSchedulingClass=idle =="
# Ein Repo-Check über Stunden darf Nextcloud und GitLab nicht ausbremsen: die
# Wartungs-Units bekommen CPU und Platte nur, wenn sonst niemand will. `status`
# ist eine kurze Abfrage und bleibt davon unberührt.
for probe in "$CHECK_UNIT" "$HOLD_UNIT" "$REPAIR_UNIT"; do
  line="$(grep -F -- "--unit=$probe" "$WORK/systemd-run.log" | head -n 1)"
  if [ -n "$line" ] && [[ "$line" == *"--property=Nice=10"* && "$line" == *"--property=IOSchedulingClass=idle"* ]]; then
    ok "R3: $probe läuft mit Nice=10 und IOSchedulingClass=idle"
  else
    bad "R3: $probe ohne Nice/IOSchedulingClass: $line"
  fi
done
STATUS_CALL="$(grep -F -- "--unit=$PREFIX-status-" "$WORK/systemd-run.log" | head -n 1)"
if [ -n "$STATUS_CALL" ] && [[ "$STATUS_CALL" != *"Nice="* ]]; then
  ok "R3: status bleibt ohne Nice (kurze Abfrage)"
else
  bad "R3: status-Aufruf unerwartet: $STATUS_CALL"
fi

echo "== Ablehnungen (rc=3) =="
: > "$WORK/borgmatic-busy"
run_helper check
assert_rc "check während borgmatic läuft wird abgewiesen" 3
assert_err "Grund genannt" "nächtliches Backup"
assert_err "Zustand genannt" "Backup läuft (active)"
rm -f "$WORK/borgmatic-busy"

# W1: dieselbe Ablehnung, wenn das oneshot-Backup auf `activating` bzw.
# `deactivating` steht (rc=3 von is-active) — und KEIN systemd-run-Start.
for w1_state in activating deactivating; do
  : > "$WORK/borgmatic-$w1_state"
  for w1_verb in check repair; do
    : > "$WORK/systemd-run.log"
    run_helper "$w1_verb"
    assert_rc "W1: $w1_verb bei Backup $w1_state wird abgewiesen" 3
    assert_err "W1: $w1_verb nennt den Zustand ($w1_state)" "Backup läuft ($w1_state)"
    if [ -s "$WORK/systemd-run.log" ]; then
      bad "W1: $w1_verb bei $w1_state hat trotzdem eine Unit gestartet: $(cat "$WORK/systemd-run.log")"
    else
      ok "W1: $w1_verb bei $w1_state startet keine Unit"
    fi
  done
  rm -f "$WORK/borgmatic-$w1_state"
done

# W1: eine Wartungs-Unit, die gerade gestoppt wird (`deactivating`, rc=3),
# hält die Repo-Sperre noch — auch sie zählt als laufende Wartung.
W1_UNIT="$PREFIX-check-20260928T000000Z"
W1_LAST_UNIT="$(cat "$WORK/state/last.unit" 2>/dev/null || true)"
W1_LAST_KIND="$(cat "$WORK/state/last.kind" 2>/dev/null || true)"
printf '%s\n' "$W1_UNIT" > "$WORK/state/last.unit"; printf 'check\n' > "$WORK/state/last.kind"
printf 'deactivating\n' > "$WORK/units/$W1_UNIT.state"
: > "$WORK/systemd-run.log"
run_helper check
assert_rc "W1: check bei Wartungs-Unit im Zustand deactivating wird abgewiesen" 3
assert_err "W1: Grund nennt Unit und Zustand" "es läuft bereits eine Wartung: Unit $W1_UNIT (check, deactivating)"
if [ -s "$WORK/systemd-run.log" ]; then bad "W1: trotzdem gestartet"; else ok "W1: keine neue Unit neben der stoppenden"; fi
rm -f "$WORK/units/$W1_UNIT.state"
printf '%s\n' "$W1_LAST_UNIT" > "$WORK/state/last.unit"; printf '%s\n' "$W1_LAST_KIND" > "$WORK/state/last.kind"

exec 9>>"$WORK/borg.lock"
flock -n 9 && ok "Sperre im Harness gehalten" || bad "Sperre nicht haltbar"
run_helper check
assert_rc "check bei belegter Sperre wird abgewiesen" 3
assert_err "Grund genannt (Sperre)" "$WORK/borg.lock ist belegt"
flock -u 9; exec 9>&-

echo "== R1/B3: Frist bis zum nächsten borgmatic.timer-Lauf =="
# R1: der Helfer holt die Zeit als Zahl aus `systemctl list-timers --output=json`.
# Eine formatierte Wanduhr — und damit jede Zeitzonen- oder Sommerzeitrechnung —
# kommt im Helfer nicht mehr vor.
if grep -qE "NextElapseUSecRealtime|parse_next_elapse" "$HELPER"; then
  bad "R1: Helfer parst noch eine formatierte Timerzeit"
else
  ok "R1: Helfer kennt keine formatierte Timerzeit mehr"
fi

timer_json "$(timer_usec "$(( NOW + 2 * 3600 ))")"
RUNS_BEFORE="$(wc -l < "$WORK/systemd-run.log")"
run_helper check
assert_rc "weniger als 8 h bis zum Timer => rc=3" 3
assert_err "Abstand genannt" "zu wenig Abstand"
if grep -qF "list-timers --output=json --no-pager borgmatic.timer" "$WORK/list-timers.log"; then
  ok "R1: Frist kommt aus systemctl list-timers --output=json"
else
  bad "R1: Aufruf ohne --output=json: $(tr '\n' ' ' < "$WORK/list-timers.log")"
fi
RUNS_AFTER="$(wc -l < "$WORK/systemd-run.log")"
if [ "$RUNS_BEFORE" = "$RUNS_AFTER" ]; then ok "trotz Fristverletzung keine Unit gestartet"; else bad "trotz Fristverletzung gestartet"; fi

timer_json "$(timer_usec "$(( NOW + 2 * 3600 ))")"
run_helper repair
assert_rc "repair mit weniger als 8 h => rc=3" 3

timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"
run_helper check
assert_rc "Mikrosekundenform mit Abstand => rc=0" 0
assert_out "Frist in Ordnung" "in Ordnung"
SHORT_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT" | head -n 1)"
wait_for_rc_file "$SHORT_UNIT" 100

timer_json "$(timer_usec "$(( NOW + 3600 ))")"
run_helper check
assert_rc "Mikrosekundenform mit 1 h => rc=3" 3

# `null` ist systemds „kein nächster Lauf steht fest" (`next` ist dann nicht
# gesetzt), `[]` ein leeres Ergebnis. Beides heisst: keine Frist — also fail closed
# wie bei einem unlesbaren Wert, nicht „kein Grund zur Vorsicht".
timer_json null
run_helper check
assert_rc "next=null => rc=3 (fail closed)" 3
printf '[]\n' > "$WORK/list-timers.json"
run_helper check
assert_rc "leere Timerliste => rc=3 (fail closed)" 3

printf '%s\n' "kaputt" > "$WORK/list-timers.json"
RUNS_BEFORE="$(wc -l < "$WORK/systemd-run.log")"
run_helper check
assert_rc "unlesbarer Timerwert => rc=3 (fail closed)" 3
assert_err "Wert wird zitiert" "list-timers --output=json: 'kaputt'"
RUNS_AFTER="$(wc -l < "$WORK/systemd-run.log")"
if [ "$RUNS_BEFORE" = "$RUNS_AFTER" ]; then ok "bei unlesbarem Wert keine Unit gestartet"; else bad "trotz unlesbarem Wert gestartet"; fi

echo "== R1: das CEST-Beispiel aus dem Review =="
# Auf dem Host lieferte `systemctl show -p NextElapseUSecRealtime` die Wanduhr
# „Tue 2026-09-29 01:53:08 CEST". Der alte Weg entfernte das Zonenkürzel und las
# die Wanduhr als UTC (03:53:08 UTC) — zwei Stunden zu viel Frist; im Winter eine.
# Hier steht dieselbe Zeit als das, was systemd im JSON ausgibt, und das „jetzt"
# wird festgelegt, damit die Zahl selbst geprüft wird.
# Der feste Wert wird gegen die Datumsrechnung des Prüf-Images geprüft: mit tzdata
# als „Tue 2026-09-29 01:53:08 CEST", ohne tzdata (bash:5, ubuntu:24.04) als
# derselbe Zeitpunkt in UTC — Sommerzeit heisst hier +2 h.
if [ "$(TZ=Europe/Berlin date -d "@$CEST_NEXT" '+%a %F %T %Z' 2>/dev/null)" = "Tue 2026-09-29 01:53:08 CEST" ]; then
  ok "CEST-Beispiel: $CEST_NEXT s = Tue 2026-09-29 01:53:08 CEST"
elif [ "$(TZ=UTC date -u -d "@$CEST_NEXT" '+%a %F %T UTC' 2>/dev/null)" = "Mon 2026-09-28 23:53:08 UTC" ]; then
  ok "CEST-Beispiel: $CEST_NEXT s = 2026-09-28 23:53:08 UTC (= 01:53:08 CEST beim Prüf-Image ohne tzdata)"
else
  bad "CEST-Beispiel: $CEST_NEXT s passt nicht (Image: $(TZ=UTC date -u -d "@$CEST_NEXT" 2>&1))"
fi
timer_json "$(timer_usec "$CEST_NEXT")"

fake_now "$(( CEST_NEXT - 6 * 3600 ))"
RUNS_BEFORE="$(wc -l < "$WORK/systemd-run.log")"
run_helper_clock -- check
assert_rc "CEST: 6 h bis zum Termin => rc=3" 3
assert_err "CEST: Abstand mit 6 h gerechnet (alt: 8 h => Start)" "in 6 h 0 min"
RUNS_AFTER="$(wc -l < "$WORK/systemd-run.log")"
if [ "$RUNS_BEFORE" = "$RUNS_AFTER" ]; then ok "CEST: keine Unit gestartet"; else bad "CEST: trotz Fristverletzung gestartet"; fi

fake_now "$(( CEST_NEXT - 10 * 3600 ))"
run_helper_clock -- check
assert_rc "CEST: 10 h bis zum Termin => rc=0" 0
assert_out "CEST: Frist mit 10 h gerechnet (alt: 12 h)" "in 10 h 0 min"
CEST_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT" | head -n 1)"
wait_for_rc_file "$CEST_UNIT" 100
rm -f "$WORK/fake-now"

: > "$WORK/timer-off"
run_helper check
assert_rc "Timer nicht aktiv => kein Fristgrund, Lauf startet" 0
assert_out "Hinweis zum inaktiven Timer" "ist nicht aktiv"
OFF_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT" | head -n 1)"
wait_for_rc_file "$OFF_UNIT" 100
rm -f "$WORK/timer-off"
timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"

echo "== Startfehler und falscher Host =="
OUT="$(PATH="$WORK/bin-broken:$STUBS:$PATH" COCKPIT_BORG_ACTION_LOCK="$WORK/borg.lock" \
  COCKPIT_BORG_ACTION_STATE_DIR="$WORK/state" COCKPIT_BORG_ACTION_CONFIG="$WORK/config.yaml" \
  COCKPIT_BORG_ACTION_KISTE_REPO="$WORK/repo" "$BASH_BIN" "$HELPER" check 2>"$WORK/stderr")"; RC=$?
ERR="$(cat "$WORK/stderr")"
assert_rc "Startfehler der Unit => rc=69" 69
assert_err "Grund genannt (Unit nicht gestartet)" "konnte nicht starten"

OUT="$(PATH="$WORK/kiste-bin:/usr/bin:/bin" COCKPIT_BORG_ACTION_LOCK="$WORK/borg.lock" \
  COCKPIT_BORG_ACTION_STATE_DIR="$WORK/state" COCKPIT_BORG_ACTION_CONFIG="$WORK/config.yaml" \
  COCKPIT_BORG_ACTION_KISTE_REPO="$WORK/repo" "$BASH_BIN" "$HELPER" repair 2>"$WORK/stderr")"; RC=$?
ERR="$(cat "$WORK/stderr")"
assert_rc "repair ohne borgmatic (Kiste) wird abgewiesen" 67
assert_err "Grund genannt (VPS nötig)" "check/repair laufen auf dem VPS"

echo "== status: Datenblock für die Cockpit-Anzeige =="
# Der Datenblock ist die einzige Schnittstelle zwischen Helfer und Anzeige
# (apps/api/src/borg-status.ts). Geprüft wird nicht nur, dass er da ist, sondern
# dass er nur trägt, was er tragen darf: ISO-Zeit mit Zone, Zahlen, Einheiten,
# feste Aufzählungen — keine Pfade, keine Zugangsdaten, keine leeren Werte.
block_has() { if grep -qF -- "$2" <<<"$BLOCK"; then ok "$1"; else bad "$1 — Block ohne: $2"; fi; }
block_grep() { if grep -qE -- "$2" <<<"$BLOCK"; then ok "$1"; else bad "$1 — Block ohne Muster: $2"; fi; }
read_block() { BLOCK="$(sed -n '/^== DATEN (cockpit-borg-status\/v1) ==$/,$p' <<<"$OUT")"; }

# Ein abgeschlossener Cockpit-Check: die Unit räumt sich mit --collect selbst ab,
# ihr Journal bleibt — daraus kommt rc.
printf '%s\n' \
  "Unit $PREFIX-check-block1: borgmatic --verbosity 1 check --force" \
  "Start: 2026-09-28T11:00:00+02:00" \
  "Ende: 2026-09-28T12:41:12+02:00 (rc=0)" > "$WORK/units/$PREFIX-check-block1.log"
printf '0\n' > "$WORK/units/$PREFIX-check-block1.rc"
printf '%s\n' "$PREFIX-check-block1" > "$WORK/state/last.unit"
printf '%s\n' "check" > "$WORK/state/last.kind"

run_helper status
assert_rc "status liefert den Datenblock" 0
read_block
if [ -n "$BLOCK" ]; then ok "Datenblock vorhanden"; else bad "Datenblock fehlt"; fi
block_has "Schema" "schema=cockpit-borg-status/v1"
block_grep "Messzeitpunkt mit Zone" '^measured_at=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2}$'
block_has "Rolle VPS" "role=vps"
block_has "letzter Lauf: Beginn aus dem Journal" "last_run_start=2026-09-27T02:39:04+02:00"
block_has "letzter Lauf: Ende aus dem Journal" "last_run_end=2026-09-27T02:49:36+02:00"
block_has "letzter Lauf: Ergebnis aus systemd" "last_run_result=success"
block_has "letzter Lauf: Exit-Status aus systemd" "last_run_exit=0"
block_has "Nachtcheck ist übersprungen (kein grüner Check)" "scheduled_check=skipped"
block_has "Nachtcheck mit seinem Zeitstempel" "scheduled_check_at=2026-09-27T02:49:36+02:00"
block_has "Wartung: Ergebnis aus dem Unit-Journal" "maintenance_rc=0"
block_has "Wartung: Ende aus dem Unit-Journal" "maintenance_end=2026-09-28T12:41:12+02:00"
block_has "Wartung: Quelle benannt" "maintenance_source=unit-journal"
block_has "Wartung: Art benannt" "maintenance_kind=check"
block_has "Wartung: läuft nicht" "maintenance_running=no"
block_grep "Timer: nächster Lauf als UTC-Zeit" '^timer_next=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'

VALUES="$(grep -E '^[a-z][a-z0-9_]*=' <<<"$BLOCK" | grep -v '^schema=')"
if grep -q '/' <<<"$VALUES"; then bad "Datenblock enthält einen Pfad"; else ok "Datenblock enthält keinen Pfad"; fi
if grep -qE 'GEHEIM|passphrase|password|ssh://|BEGIN ' <<<"$BLOCK"; then bad "Datenblock enthält Zugangsdaten"; else ok "Datenblock enthält keine Zugangsdaten"; fi
if grep -qE '^[a-z][a-z0-9_]*=$' <<<"$VALUES"; then bad "Datenblock enthält einen leeren Wert"; else ok "Datenblock enthält keine leeren Werte"; fi
if grep -qE '^[A-Za-z_]+=.*[;|&$`]' <<<"$VALUES"; then bad "Datenblock enthält Shell-Metazeichen"; else ok "Datenblock enthält keine Shell-Metazeichen"; fi

echo "== status: roter Check im nächtlichen Journal =="
cat > "$WORK/journal-borgmatic.txt" <<'EOF'
2026-09-28T02:26:10+02:00 vmd61162 systemd[1]: Starting borgmatic.service - borgmatic backup...
2026-09-28T02:56:06+02:00 vmd61162 borgmatic[123]: CRITICAL Command 'borg check --glob-archives {hostname}-* --info ssh://borg@10.0.0.5/media/RAID/backup_VServer/borg' returned non-zero exit status 2.
EOF
run_helper status
read_block
block_has "roter Nachtcheck wird als failed gemeldet" "scheduled_check=failed"
block_has "roter Nachtcheck mit seinem Zeitstempel" "scheduled_check_at=2026-09-28T02:56:06+02:00"
# Die alte CRITICAL-Zeile bleibt im Block draussen — nur die jüngste zählt, und
# die ist der übersprungene Check. Genau das war der Befund vom 28.09.
rm -f "$WORK/journal-borgmatic.txt"
run_helper status
read_block
block_has "jüngste Zeile entscheidet (wieder skipped)" "scheduled_check=skipped"
if grep -q 'returned non-zero exit status' <<<"$BLOCK"; then
  bad "Block trägt Journal-Prosa (die alte CRITICAL-Zeile) hinein"
else
  ok "Block trägt nur Werte, keine Journal-Prosa"
fi

echo "== status: fehlgeschlagener Backup-Lauf =="
: > "$WORK/borgmatic-failed"
run_helper status
read_block
block_has "Ergebnis des Laufs kommt von systemd" "last_run_result=exit-code"
block_has "Exit-Status des Laufs" "last_run_exit=1"
rm -f "$WORK/borgmatic-failed"

echo "== status: laufende Wartung =="
printf '%s\n' "Unit $PREFIX-repair-block2: borgmatic --verbosity 1 check --repair --force" \
  "Start: 2026-09-28T13:00:00+02:00" > "$WORK/units/$PREFIX-repair-block2.log"
printf '%s\n' "$PREFIX-repair-block2" > "$WORK/state/last.unit"
printf '%s\n' "repair" > "$WORK/state/last.kind"
run_helper status
read_block
block_has "laufende Wartung gemeldet" "maintenance_running=yes"
block_has "laufende Wartung: Art repair" "maintenance_kind=repair"
block_has "laufende Wartung: noch kein Ergebnis" "maintenance_rc=unknown"
block_has "laufende Wartung: Quelle ist der Laufzustand" "maintenance_source=running-unit"
rm -f "$WORK/units/$PREFIX-repair-block2.log"
printf '%s\n' "$PREFIX-check-block1" > "$WORK/state/last.unit"
printf '%s\n' "check" > "$WORK/state/last.kind"

echo "== status: Datenblock bleibt bei unerreichbarem Repo =="
: > "$WORK/state/fail-repo"
run_helper status
assert_rc "unerreichbares Repo meldet weiter rc=2" 2
read_block
if [ -n "$BLOCK" ]; then ok "Datenblock kommt auch bei rc=2"; else bad "Datenblock fehlt bei rc=2"; fi
block_has "Befund und Zustand gleichzeitig" "last_run_exit=0"
rm -f "$WORK/state/fail-repo"

echo "== status (Kiste): Datenblock erfindet nichts =="
rm -f "$WORK/state/last.unit" "$WORK/state/last.kind" "$WORK/borgmatic-here"
OUT="$(PATH="$WORK/kiste-bin:/usr/bin:/bin" COCKPIT_BORG_ACTION_LOCK="$WORK/borg.lock" \
  COCKPIT_BORG_ACTION_STATE_DIR="$WORK/state" COCKPIT_BORG_ACTION_CONFIG="$WORK/config.yaml" \
  COCKPIT_BORG_ACTION_KISTE_REPO="$WORK/repo" \
  COCKPIT_BORG_ACTION_KISTE_URL="http://10.0.0.5:8088/status.txt" "$BASH_BIN" "$HELPER" status 2>"$WORK/stderr")"; RC=$?
ERR="$(cat "$WORK/stderr")"
assert_rc "status auf der Kiste liefert den Block" 0
read_block
block_has "Kiste: Rolle" "role=kiste"
block_has "Kiste: kein Backup-Lauf bekannt" "last_run_end=unknown"
block_has "Kiste: kein Ergebnis behauptet" "last_run_result=unknown"
block_has "Kiste: keine Wartung bekannt" "maintenance_rc=unknown"
: > "$WORK/borgmatic-here"

# --- db-access: DB-Zugang des Backups (Karte t_30c9ea52) ---------------------
# mysql/mysqldump/runuser/php sind Attrappen. mysql liest die Optionsdatei aus
# --defaults-extra-file wie das echte (user/password unter [client]): das
# Nextcloud-Konto (nextDB/NCPASS-…) darf Konten anlegen, das alte Passwort der
# Backup-Datei (ALTPW-…) ist ungültig, das neue Backup-Konto gilt mit genau dem
# Passwort, das sein CREATE/ALTER USER gesetzt hat. Geprüft wird ausserdem, dass
# kein Passwort in Ausgabe oder Fehlerausgabe des Helfers steht.
DB="$WORK/db"; mkdir -p "$DB"
NCPASS="NCPASS-$(date +%s%N)"; ALTPW="ALTPW-0123456789"
printf '%s\n' "0::/system.slice/cockpit-host-run-job-1.service" > "$DB/cgroup-run"
printf '%s\n' "0::/system.slice/wireguard-ops-cockpit-executor.service" > "$DB/cgroup-executor"
printf 'nextDB\n%s\nlocalhost\n' "$NCPASS" > "$DB/nc-creds"
cat > "$STUBS/runuser" <<EOF
#!/bin/bash
[ "\$1" = -u ] && [ "\$2" = www-data ] || { echo "runuser: falscher Aufruf \$*" >&2; exit 1; }
echo "runuser \$2" >> "$DB/runuser.log"
cat "$DB/nc-creds"
EOF
printf '#!/bin/bash\nexit 0\n' > "$STUBS/php"
cat > "$STUBS/mysql" <<EOF
#!/bin/bash
# Attrappe: Anmeldung aus der Optionsdatei, Abfragen aus -e oder stdin.
hash() { python3 -c 'import hashlib, sys; print("*" + hashlib.sha1(hashlib.sha1(sys.stdin.buffer.read()).digest()).hexdigest().upper())'; }
f=""; q=""; nod=0; cu=""
while [ "\$#" -gt 0 ]; do case "\$1" in --defaults-extra-file=*) f="\${1#*=}";; --no-defaults) nod=1;; -u) shift; cu="\$1";; -e) shift; q="\$1";; esac; shift; done
if [ -n "\$f" ]; then
  c="\$(cat "\$f")"  # einmal lesen: /dev/fd aus <(…) ist eine Pipe
  u="\$(sed -n 's/^user=//p' <<<"\$c" | head -n 1)"; p="\$(sed -n 's/^password="\{0,1\}\([^"]*\)"\{0,1\}\$/\1/p' <<<"\$c" | head -n 1)"
elif [ "\$nod" = 1 ] && [ "\$cu" = root ]; then
  # root über den Socket: geht erst, wenn die Init-Datei root unix_socket gegeben hat.
  [ -e "$DB/root-socket" ] || { echo "ERROR 1045 (28000): Access denied for user 'root'@'localhost' (using password: NO)" >&2; exit 1; }
  u=root
else
  echo "ERROR 1045 (28000): Access denied for user ''@'localhost' (using password: NO)" >&2; exit 1
fi
echo "login \$u" >> "$DB/mysql.log"
case "\$u" in
  root) : ;;
  nextDB) [ "\$p" = "$NCPASS" ] || { echo "ERROR 1045 (28000): Access denied for user 'nextDB'@'localhost' (using password: YES)" >&2; exit 1; } ;;
  cockpit_backup) [ -f "$DB/created-hash" ] && [ "\$(printf '%s' "\$p" | hash)" = "\$(cat "$DB/created-hash")" ] || { echo "ERROR 1045 (28000): Access denied for user 'cockpit_backup'@'localhost' (using password: YES)" >&2; exit 1; } ;;
  *) echo "ERROR 1045 (28000): Access denied for user '\$u'@'localhost' (using password: YES)" >&2; exit 1 ;;
esac
if [ -z "\$q" ]; then
  sql="\$(cat)"; printf '%s\n' "\$sql" >> "$DB/sql.log"
  [ -e "$DB/admin-denied" ] && { echo "ERROR 1227 (42000) at line 1: Access denied; you need (at least one of) the CREATE USER privilege(s) for this operation" >&2; exit 1; }
  case "\$sql" in *"IDENTIFIED BY '"*) echo "Klartext-Passwort im SQL" >> "$DB/plaintext-sql";; esac
  h="\$(printf '%s\n' "\$sql" | sed -n "s/^ALTER USER .* IDENTIFIED BY PASSWORD '\([^']*\)';\$/\1/p")"
  [ -n "\$h" ] && printf '%s' "\$h" > "$DB/created-hash"
  case "\$sql" in DROP*) rm -f "$DB/created-hash";; esac
  exit 0
fi
case "\$q" in
  "SELECT CURRENT_USER()") if [ "\$u" = root ] && [ -f "$DB/socket-user" ]; then cat "$DB/socket-user"; else echo "\$u@localhost"; fi ;;
  "SELECT 1") echo 1 ;;
  "SELECT COUNT(*) FROM mysql.user"*) if [ -e "$DB/frame-line" ]; then echo "--------------" >&2; echo "ERROR 1227 (42000): Access denied; you need the CREATE USER privilege" >&2; exit 1; fi; [ -f "$DB/created-hash" ] && echo 1 || echo 0 ;;
  "SHOW DATABASES") printf '%s\n' information_schema mysql nextDB wordpress ;;
  "SELECT VERSION()") echo "10.11.14-MariaDB-0ubuntu0.24.04.1" ;;
  "SELECT PLUGIN_STATUS FROM information_schema.PLUGINS"*) echo ACTIVE ;;
  "SELECT CONCAT(Host, ' ', IF("*"FROM mysql.global_priv WHERE User = 'root' AND Host = IF(EXISTS("*)
    # root-socket: Bedingung am Ziel-Eintrag, gelesen mit dem Konto der Datei
    printf '%s\n' "\$u \$q" >> "$DB/root-cond.log"
    [ "\$u" = nextDB ] && { echo "ERROR 1142 (42000): SELECT command denied to user 'nextDB'@'localhost' for table global_priv" >&2; exit 1; }
    cat "$DB/root-cond" 2>/dev/null ;;
  "SELECT CONCAT_WS"*"FROM mysql.global_priv WHERE User = 'root'"*)
    # root-auth: nur cockpit_backup (SELECT auf *.*) und root lesen mysql.*
    printf '%s\n' "\$u \$q" >> "$DB/root-auth.log"
    [ "\$u" = nextDB ] && { echo "ERROR 1142 (42000): SELECT command denied to user 'nextDB'@'localhost' for table global_priv" >&2; exit 1; }
    cat "$DB/root-priv" ;;
  *) echo "ERROR 1064: unerwartete Abfrage \$q" >&2; exit 1 ;;
esac
EOF
cat > "$STUBS/mysqldump" <<EOF
#!/bin/bash
hash() { python3 -c 'import hashlib, sys; print("*" + hashlib.sha1(hashlib.sha1(sys.stdin.buffer.read()).digest()).hexdigest().upper())'; }
f=""; for a in "\$@"; do case "\$a" in --defaults-extra-file=*) f="\${a#*=}";; esac; done
c="\$(cat "\$f")"  # einmal lesen: /dev/fd aus <(…) ist eine Pipe
u="\$(sed -n 's/^user=//p' <<<"\$c" | head -n 1)"; p="\$(sed -n 's/^password="\{0,1\}\([^"]*\)"\{0,1\}\$/\1/p' <<<"\$c" | head -n 1)"
{ [ "\$u" = cockpit_backup ] && [ "\$(printf '%s' "\$p" | hash)" = "\$(cat "$DB/created-hash" 2>/dev/null)" ]; } || { [ "\$u" = nextDB ] && [ "\$p" = "$NCPASS" ]; } || { echo "mysqldump: Got error: 1045: Access denied" >&2; exit 2; }
[ -e "$DB/dump-denied" ] && { echo "mysqldump: Couldn't execute 'SHOW CREATE TRIGGER': 1142 TRIGGER command denied" >&2; exit 2; }
echo "-- Dump completed"
EOF
chmod 755 "$STUBS/runuser" "$STUBS/php" "$STUBS/mysql" "$STUBS/mysqldump"
reset_db() {
  rm -f "$DB"/frame-line "$DB"/created-hash "$DB"/plaintext-sql "$DB"/sql.log "$DB"/mysql.log "$DB"/admin-denied "$DB"/dump-denied "$DB"/mysqldump.cnf*
  rm -f "$DB"/root-socket "$DB"/runuser.log "$DB"/restart.log "$DB"/init-* "$WORK/manager-env" "$WORK/mariadb-unit-env" "$WORK/mariadb-unit-envfiles" "$WORK/unset-broken" "$WORK/units/mariadb.state"
  printf '[client]\nuser=nextDB\npassword=%s\n[mysqldump]\nmax_allowed_packet=64M\n' "$ALTPW" > "$DB/mysqldump.cnf"
  chmod 600 "$DB/mysqldump.cnf"; cp -a "$DB/mysqldump.cnf" "$DB/cnf-original"
}
db() { # db <cgroup-datei> <verb>
  run_helper_env COCKPIT_BORG_ACTION_DB_CNF="$DB/mysqldump.cnf" COCKPIT_BORG_ACTION_NC_CONFIG="$DB/config.php" \
    COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/$1" -- db-access "$2"
}
no_secret_out() { # weder Ausgabe noch Fehlerausgabe nennen ein Passwort
  local pw; pw="$(sed -n 's/^password="\(.*\)"$/\1/p' "$DB/mysqldump.cnf" 2>/dev/null | head -n 1)"
  if grep -qF -- "$NCPASS" <<<"$OUT$ERR" || grep -qF -- "$ALTPW" <<<"$OUT$ERR" || { [ -n "$pw" ] && grep -qF -- "$pw" <<<"$OUT$ERR"; }; then
    bad "$1 — ein Passwort steht in der Ausgabe"
  else ok "$1"; fi
}
cnf_unchanged() { if cmp -s "$DB/mysqldump.cnf" "$DB/cnf-original" && ! ls "$DB"/mysqldump.cnf.vor-* >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }

echo "== db-access: Grammatik und Herkunft =="
reset_db
db cgroup-executor ensure
assert_rc "db-access ausserhalb eines Laufs der allgemeinen Tür (Executor/sudo) abgewiesen" 64
assert_err "Grund nennt die Tür" "nur in einem Lauf der allgemeinen Tür"
cnf_unchanged "abgewiesen: Datei unverändert"
db cgroup-run drop
assert_rc "unbekanntes db-access-Verb" 64
run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/cgroup-run" -- db-access ensure extra
assert_rc "db-access mit Extra-Argument" 64

echo "== db-access status: Konto und Anmeldung, nie Werte =="
db cgroup-run status
assert_rc "status" 0
assert_out "status nennt das Konto der Datei" "konto: nextDB"
assert_out "status zeigt die gescheiterte Anmeldung" "Access denied for user 'nextDB'"
no_secret_out "status ohne Passwort"

echo "== db-access ensure: Verwaltungs-Konto darf keine Konten anlegen =="
reset_db; : > "$DB/admin-denied"
db cgroup-run ensure
assert_rc "ensure ohne CREATE USER scheitert" 1
assert_err "Grund aus der Datenbank" "CREATE USER privilege"
cnf_unchanged "ohne Konto: Datei unverändert, keine Sicherung"
no_secret_out "Fehlschlag ohne Passwort"

echo "== db-access ensure: neues Konto liest nicht alles =="
reset_db; : > "$DB/dump-denied"
db cgroup-run ensure
assert_rc "ensure mit unvollständigen Rechten scheitert" 1
assert_err "Grund aus mysqldump" "TRIGGER command denied"
cnf_unchanged "unvollständige Rechte: Datei unverändert"
assert_no_file "das in diesem Aufruf angelegte Konto ist wieder entfernt" "$DB/created-hash"
if ls "$DB"/mysqldump.cnf.neu.* >/dev/null 2>&1; then bad "Arbeitsdatei bleibt liegen"; else ok "Arbeitsdatei weggeräumt"; fi

echo "== db-access ensure: Backup läuft gerade =="
reset_db; : > "$WORK/borgmatic-busy"
db cgroup-run ensure
assert_rc "ensure während des Backups abgewiesen" 3
rm -f "$WORK/borgmatic-busy"
cnf_unchanged "während des Backups: Datei unverändert"

echo "== db-access ensure: Repo-Sperre belegt (Re-Review: kein Nachtlauf mitten im Tausch) =="
reset_db
rm -f "$WORK/unlock"
( exec 9>>"$COCKPIT_BORG_ACTION_LOCK"; flock 9; n=0; while [ ! -e "$WORK/unlock" ] && [ "$n" -lt 300 ]; do sleep 0.1; n=$((n+1)); done ) & LOCKER=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do flock -n "$COCKPIT_BORG_ACTION_LOCK" true 2>/dev/null || break; sleep 0.2; done
db cgroup-run ensure
assert_rc "ensure bei belegter Sperre abgewiesen" 3
: > "$WORK/unlock"; wait "$LOCKER" 2>/dev/null; rm -f "$WORK/unlock"
cnf_unchanged "bei belegter Sperre: Datei unverändert"
assert_no_file "bei belegter Sperre: kein Konto angelegt" "$DB/created-hash"

echo "== db-access ensure: fremder Datenbank-Host =="
reset_db; printf 'nextDB\n%s\ndb.example.org\n' "$NCPASS" > "$DB/nc-creds"
db cgroup-run ensure
assert_rc "ensure mit entfernter Datenbank abgewiesen" 67
printf 'nextDB\n%s\nlocalhost\n' "$NCPASS" > "$DB/nc-creds"
cnf_unchanged "entfernte Datenbank: Datei unverändert"

echo "== db-access ensure: eigenes Konto, Datei getauscht, alte gesichert =="
reset_db
db cgroup-run ensure
assert_rc "ensure" 0
no_secret_out "ensure ohne Passwort in der Ausgabe"
assert_out "Konto genannt" "konto: cockpit_backup@localhost (Rechte: SELECT, SHOW VIEW, TRIGGER, LOCK TABLES, SHOW DATABASES auf *.*)"
assert_out "neue Anmeldung geht" "anmeldung: ok cockpit_backup@localhost"
if grep -q '^user=cockpit_backup$' "$DB/mysqldump.cnf" && ! grep -qF "$ALTPW" "$DB/mysqldump.cnf" && ! grep -q '^user=nextDB' "$DB/mysqldump.cnf"; then ok "Datei trägt nur das neue Konto"; else bad "Datei trägt nicht nur das neue Konto"; fi
if grep -q '^max_allowed_packet=64M$' "$DB/mysqldump.cnf"; then ok "übrige Optionen der alten Datei bleiben"; else bad "übrige Optionen verloren"; fi
[ "$(stat -c '%U:%G %a' "$DB/mysqldump.cnf")" = "root:root 600" ] && ok "Datei root:root 0600" || bad "Datei nicht root:root 0600 ($(stat -c '%U:%G %a' "$DB/mysqldump.cnf"))"
VOR="$(ls -1 "$DB"/mysqldump.cnf.vor-* 2>/dev/null | head -n 1)"
if [ -n "$VOR" ] && cmp -s "$VOR" "$DB/cnf-original" && [ "$(stat -c %a "$VOR")" = 600 ]; then ok "alte Datei als .vor-<Zeit> gesichert (0600)"; else bad "keine passende Sicherung der alten Datei"; fi
NEWPW="$(sed -n 's/^password="\(.*\)"$/\1/p' "$DB/mysqldump.cnf" | head -n 1)"
[[ "$NEWPW" =~ ^[A-Za-z0-9]{40}$ ]] && ok "Passwort 40 Zeichen [A-Za-z0-9]" || bad "Passwort nicht 40 Zeichen [A-Za-z0-9]"
if grep -qF -- "$NEWPW" "$DB/sql.log"; then bad "Klartext-Passwort an die Datenbank gegeben"; else ok "die Datenbank bekommt nur den Hash"; fi
assert_no_file "kein IDENTIFIED BY '<klartext>' im SQL" "$DB/plaintext-sql"
if grep -qF "GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES, SHOW DATABASES ON *.* TO 'cockpit_backup'@'localhost';" "$DB/sql.log" \
  && grep -qF "REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'cockpit_backup'@'localhost';" "$DB/sql.log"; then ok "nur lesende Rechte, vorher alle anderen entzogen"; else bad "Rechte-SQL anders als erwartet"; fi
if grep -qE '(^|[^A-Z])(ALL PRIVILEGES ON|WITH GRANT OPTION|SUPER|RELOAD|FILE|EVENT)' "$DB/sql.log"; then bad "zu weite Rechte vergeben"; else ok "keine weiten Rechte (auch kein EVENT)"; fi
db cgroup-run check
assert_rc "check nach ensure" 0
assert_out "check meldet alle Datenbanken lesbar" "ok: cockpit_backup meldet sich an und liest alle Datenbanken"

echo "== db-access ensure: Rotation scheitert, alte Datei bleibt gültig (Befund 2) =="
cp -a "$DB/mysqldump.cnf" "$DB/cnf-rotation"; : > "$DB/dump-denied"
db cgroup-run ensure
assert_rc "Rotation mit unvollständigen Rechten scheitert" 1
rm -f "$DB/dump-denied"
if cmp -s "$DB/mysqldump.cnf" "$DB/cnf-rotation"; then ok "Datei nach gescheiterter Rotation unverändert"; else bad "Datei nach gescheiterter Rotation verändert"; fi
db cgroup-run check
assert_rc "die alte Datei meldet sich nach der gescheiterten Rotation weiter an" 0

echo "== db-access ensure: Rotation =="
db cgroup-run ensure
assert_rc "ensure ein zweites Mal (neues Passwort)" 0
no_secret_out "Rotation ohne Passwort in der Ausgabe"
[ "$(sed -n 's/^password="\(.*\)"$/\1/p' "$DB/mysqldump.cnf")" != "$NEWPW" ] && ok "zweites ensure dreht das Passwort" || bad "zweites ensure behält das Passwort"

echo "== db-access restore: Backup läuft gerade / Sperre belegt =="
cp -a "$DB/mysqldump.cnf" "$WORK/cnf-vor-restore"
: > "$WORK/borgmatic-busy"
db cgroup-run restore
assert_rc "restore während des Backups abgewiesen" 3
rm -f "$WORK/borgmatic-busy"
rm -f "$WORK/unlock"
( exec 9>>"$COCKPIT_BORG_ACTION_LOCK"; flock 9; n=0; while [ ! -e "$WORK/unlock" ] && [ "$n" -lt 300 ]; do sleep 0.1; n=$((n+1)); done ) & LOCKER=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do flock -n "$COCKPIT_BORG_ACTION_LOCK" true 2>/dev/null || break; sleep 0.2; done
db cgroup-run restore
assert_rc "restore bei belegter Sperre abgewiesen" 3
: > "$WORK/unlock"; wait "$LOCKER" 2>/dev/null; rm -f "$WORK/unlock"
if cmp -s "$DB/mysqldump.cnf" "$WORK/cnf-vor-restore"; then ok "abgewiesenes restore: Datei unverändert"; else bad "abgewiesenes restore hat die Datei verändert"; fi

echo "== db-access restore: Rückweg =="
sleep 1
db cgroup-run restore
assert_rc "restore" 0
if [ "$(sed -n 's/^password="\(.*\)"$/\1/p' "$DB/mysqldump.cnf")" = "$NEWPW" ]; then ok "restore nimmt die jüngste Sicherung (Stand vor der Rotation)"; else bad "restore nahm nicht die jüngste Sicherung"; fi
db cgroup-run check
assert_rc "nach restore meldet sich die zurückgespielte Datei an (Konto auf ihren Hash gesetzt)" 0
no_secret_out "restore ohne Passwort in der Ausgabe"

echo "== db-access: Prüf-Haken biegen das Konto nicht um, xtrace verrät nichts (Befunde 1, 5) =="
run_helper_env COCKPIT_BORG_ACTION_DB_CNF="$DB/mysqldump.cnf" COCKPIT_BORG_ACTION_NC_CONFIG="$DB/config.php" \
  COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/cgroup-run" COCKPIT_BORG_ACTION_DB_USER=root -- db-access ensure
assert_rc "ensure mit COCKPIT_BORG_ACTION_DB_USER=root" 0
if grep -q "'root'@" "$DB/sql.log"; then bad "Konto root angefasst"; else ok "das Konto bleibt cockpit_backup"; fi
OUT="$(PATH="$STUBS:$PATH" COCKPIT_BORG_ACTION_DB_CNF="$DB/mysqldump.cnf" COCKPIT_BORG_ACTION_NC_CONFIG="$DB/config.php" \
  COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/cgroup-run" "$BASH_BIN" -x "$HELPER" db-access ensure 2>"$WORK/stderr")"; RC=$?
ERR="$(cat "$WORK/stderr")"
assert_rc "ensure unter bash -x" 0
no_secret_out "bash -x schreibt kein Passwort mit"
if grep -c '^+' <<<"$ERR" | grep -qx '[0-3]'; then ok "xtrace endet in der ersten Zeile"; else bad "xtrace läuft weiter ($(grep -c '^+' <<<"$ERR") Zeilen)"; fi

reset_db
db cgroup-run restore
assert_rc "restore ohne Sicherung" 1
cnf_unchanged "restore ohne Sicherung: Datei unverändert"

echo "== db-access adopt: Zwischenweg B — Nextcloud-Konto in die Datei, Datenbank unberührt =="
reset_db
db cgroup-run adopt
assert_rc "adopt" 0
no_secret_out "adopt ohne Passwort in der Ausgabe"
assert_out "adopt nennt das Konto" "konto: nextDB (das Nextcloud-Konto"
assert_out "adopt: Anmeldung geht" "anmeldung: ok nextDB@localhost"
if grep -q '^user=nextDB$' "$DB/mysqldump.cnf" && grep -qF "password=\"$NCPASS\"" "$DB/mysqldump.cnf" && ! grep -qF "$ALTPW" "$DB/mysqldump.cnf"; then ok "Datei trägt das aktuelle Nextcloud-Passwort, nicht das alte"; else bad "Datei trägt nicht das aktuelle Nextcloud-Passwort"; fi
if grep -q '^max_allowed_packet=64M$' "$DB/mysqldump.cnf"; then ok "adopt: übrige Optionen bleiben"; else bad "adopt: übrige Optionen verloren"; fi
[ "$(stat -c '%U:%G %a' "$DB/mysqldump.cnf")" = "root:root 600" ] && ok "adopt: Datei root:root 0600" || bad "adopt: Datei nicht root:root 0600"
VOR="$(ls -1 "$DB"/mysqldump.cnf.vor-* 2>/dev/null | head -n 1)"
if [ -n "$VOR" ] && cmp -s "$VOR" "$DB/cnf-original"; then ok "adopt: alte Datei als .vor-<Zeit> gesichert"; else bad "adopt: keine Sicherung der alten Datei"; fi
assert_no_file "adopt ändert an der Datenbank nichts (kein SQL)" "$DB/sql.log"
db cgroup-run check
assert_rc "check nach adopt" 0
db cgroup-run restore
assert_rc "restore nach adopt" 0
if cmp -s "$DB/mysqldump.cnf" "$DB/cnf-original"; then ok "restore nach adopt: alte Datei zurück"; else bad "restore nach adopt: nicht die alte Datei"; fi

echo "== db-access adopt: Anmeldung geht nicht → Datei unverändert =="
reset_db; printf 'nextDB\nFALSCH-%s\nlocalhost\n' "$NCPASS" > "$DB/nc-creds"
db cgroup-run adopt
assert_rc "adopt mit ungültiger Anmeldung scheitert" 1
no_secret_out "adopt-Fehlschlag ohne Passwort in der Ausgabe"
assert_err "Grund aus der Datenbank" "Access denied"
cnf_unchanged "adopt gescheitert: Datei unverändert, keine Sicherung"
if ls "$DB"/mysqldump.cnf.neu.* >/dev/null 2>&1; then bad "adopt: Arbeitsdatei bleibt liegen"; else ok "adopt: Arbeitsdatei weggeräumt"; fi
printf 'nextDB\n%s\nlocalhost\n' "$NCPASS" > "$DB/nc-creds"

echo "== db-access adopt: Backup läuft / Executor =="
reset_db; : > "$WORK/borgmatic-busy"
db cgroup-run adopt
assert_rc "adopt während des Backups abgewiesen" 3
rm -f "$WORK/borgmatic-busy"
cnf_unchanged "adopt während des Backups: Datei unverändert"
db cgroup-executor adopt
assert_rc "adopt über den Executor abgewiesen" 64

echo "== db-access: Fehlerzeile hinter einer Rahmenzeile (Job a0545b06) =="
reset_db; : > "$DB/admin-denied"; : > "$DB/frame-line"
db cgroup-run ensure
assert_rc "ensure ohne CREATE USER scheitert (mit Rahmenzeile)" 1
assert_err "die ERROR-Zeile wird genannt, nicht der Rahmen" "ERROR 1227"
rm -f "$DB/frame-line"

# --- db-access bootstrap: Weg A, Neustart mit --init-file (Karte t_58a51884) ---
# mariadb-restart-sim bildet mariadbd nach, wie die Werkstatt-Probe vom
# 13.11.2026 (MariaDB 10.11.14) es zeigte: steht --init-file in MYSQLD_OPTS, liest
# der Server die Datei als Gruppe mysql — kann er sie nicht lesen, bricht der
# Start ab ("Aborting"); sonst wirkt sie (Hash des Kontos, root unix_socket).
# init-abort: der Start mit der Datei scheitert; init-noop: der Server startet,
# die Datei wirkt aber nicht (SQL-Fehler in der ersten Zeile).
INIT_GROUP="$(id -gn nobody)"
INIT_BASE="$DB/run"; mkdir -p "$INIT_BASE"
cat > "$STUBS/mariadb-restart-sim" <<EOF
#!/bin/bash
opts="\$(sed -n 's/^MYSQLD_OPTS=//p' "$WORK/manager-env" 2>/dev/null | tail -n 1)"
echo "restart opts=\$opts" >> "$DB/restart.log"
rm -f "$WORK/units/mariadb.state"
case "\$opts" in
  --init-file=*)
    f="\${opts#--init-file=}"
    stat -c '%U:%G %a' "\$f" > "$DB/init-stat" 2>/dev/null; stat -c '%U:%G %a' "\$(dirname "\$f")" > "$DB/init-dirstat" 2>/dev/null
    cp "\$f" "$DB/init-seen.sql" 2>/dev/null
    if [ -e "$DB/init-abort" ] || [ "\$(stat -c '%G' "\$f" 2>/dev/null)" != "$INIT_GROUP" ] || [ "\$(stat -c '%a' "\$f" 2>/dev/null)" != 640 ]; then
      echo inactive > "$WORK/units/mariadb.state"; exit 1
    fi
    [ -e "$DB/init-noop" ] && exit 0
    # Nur eine Datei mit dem Konto ändert dessen Hash (root-socket schreibt keins).
    h="\$(sed -n "s/^ALTER USER 'cockpit_backup'@'localhost' IDENTIFIED BY PASSWORD '\([^']*\)';\$/\1/p" "\$f" | tr -d '\n')"
    [ -n "\$h" ] && printf '%s' "\$h" > "$DB/created-hash"
    grep -q "IDENTIFIED VIA unix_socket OR " "\$f" && : > "$DB/root-socket"
    ;;
esac
exit 0
EOF
chmod 755 "$STUBS/mariadb-restart-sim"
boot() { # boot <cgroup-datei>
  run_helper_env COCKPIT_BORG_ACTION_DB_CNF="$DB/mysqldump.cnf" COCKPIT_BORG_ACTION_NC_CONFIG="$DB/config.php" \
    COCKPIT_BORG_ACTION_DB_INIT_GROUP="$INIT_GROUP" COCKPIT_BORG_ACTION_DB_INIT_BASE="$INIT_BASE" \
    COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/$1" -- db-access bootstrap
}
restarts() { [ -f "$DB/restart.log" ] && wc -l < "$DB/restart.log" || echo 0; }
clean_after() { # Manager-Umgebung zurück, keine Init-Datei übrig
  if grep -q '^MYSQLD_OPTS=' "$WORK/manager-env" 2>/dev/null; then bad "$1: MYSQLD_OPTS bleibt im Manager"; else ok "$1: MYSQLD_OPTS zurückgenommen"; fi
  if ls -d "$INIT_BASE"/cockpit-db-init.* >/dev/null 2>&1; then bad "$1: Init-Datei/-Verzeichnis bleibt liegen"; else ok "$1: Init-Datei gelöscht"; fi
}

echo "== db-access bootstrap: Herkunft und Vorbedingungen (nichts verändert, kein Neustart) =="
reset_db
boot cgroup-executor
assert_rc "bootstrap über den Executor abgewiesen" 64
: > "$WORK/borgmatic-busy"; boot cgroup-run; rm -f "$WORK/borgmatic-busy"
assert_rc "bootstrap während des Backups abgewiesen" 3
echo inactive > "$WORK/units/mariadb.state"; boot cgroup-run; rm -f "$WORK/units/mariadb.state"
assert_rc "bootstrap bei gestoppter Datenbank abgewiesen" 67
printf 'MYSQLD_OPTS=--skip-name-resolve\n' > "$WORK/manager-env"; boot cgroup-run
assert_rc "fremdes MYSQLD_OPTS im Manager: abgewiesen" 67
if grep -qx 'MYSQLD_OPTS=--skip-name-resolve' "$WORK/manager-env"; then ok "fremdes MYSQLD_OPTS bleibt stehen"; else bad "fremdes MYSQLD_OPTS überschrieben/entfernt"; fi
rm -f "$WORK/manager-env"
printf 'MYSQLD_OPTS=--x\n' > "$WORK/mariadb-unit-env"; boot cgroup-run; rm -f "$WORK/mariadb-unit-env"
assert_rc "MYSQLD_OPTS im Drop-in: abgewiesen" 67
printf 'export MYSQLD_OPTS=--y\n' > "$DB/envfile"; printf '%s (ignore_errors=no)\n' "$DB/envfile" > "$WORK/mariadb-unit-envfiles"
boot cgroup-run
assert_rc "MYSQLD_OPTS aus einem EnvironmentFile: abgewiesen" 67
assert_err "Grund nennt das EnvironmentFile" "(EnvironmentFile)"
printf 'OTHER=1\n' > "$DB/envfile"; printf '%s (ignore_errors=no)\n' "$DB/nicht-da" >> "$WORK/mariadb-unit-envfiles"
boot cgroup-run
assert_rc "nicht lesbares EnvironmentFile: abgewiesen" 67
rm -f "$WORK/mariadb-unit-envfiles"
[ "$(restarts)" = 0 ] && ok "kein Neustart bei abgewiesenen Vorbedingungen" || bad "Neustart trotz abgewiesener Vorbedingung"
cnf_unchanged "Vorbedingungen: Datei unverändert"
assert_no_file "Vorbedingungen: kein Konto angelegt" "$DB/created-hash"
printf 'OTHER=1\n' > "$DB/envfile"; printf '%s (ignore_errors=no)\n%s (ignore_errors=yes)\n' "$DB/envfile" "$DB/optional-fehlt" > "$WORK/mariadb-unit-envfiles"
: > "$DB/init-noop"; boot cgroup-run; rm -f "$DB/init-noop"
assert_rc "fehlendes optionales EnvironmentFile (-…) hält nicht an" 1
assert_err "… der Lauf kommt bis zum Neustart" "die Init-Datei hat nicht (ganz) gewirkt"
[ "$(restarts)" = 1 ] && ok "… genau ein Neustart" || bad "optionales EnvironmentFile: nicht genau ein Neustart ($(restarts))"
rm -f "$WORK/mariadb-unit-envfiles" "$DB/envfile"

echo "== db-access bootstrap: Start mit der Init-Datei scheitert → normal neu gestartet =="
reset_db; : > "$DB/init-abort"
boot cgroup-run
assert_rc "bootstrap mit abgebrochenem Start" 1
no_secret_out "Abbruch ohne Passwort in der Ausgabe"
[ "$(restarts)" = 2 ] && ok "zweiter, normaler Start" || bad "nicht genau zwei Starts ($(restarts))"
if tail -n 1 "$DB/restart.log" | grep -qx 'restart opts='; then ok "der zweite Start läuft ohne Init-Datei"; else bad "der zweite Start hat noch MYSQLD_OPTS"; fi
[ ! -e "$WORK/units/mariadb.state" ] && ok "Datenbank läuft danach wieder" || bad "Datenbank nach dem Rückweg nicht aktiv"
assert_err "Grund nennt den Rückweg" "normal neu gestartet: active"
clean_after "Abbruch"
cnf_unchanged "Abbruch: Datei unverändert"
if ls "$DB"/mysqldump.cnf.neu.* >/dev/null 2>&1; then bad "Abbruch: Arbeitsdatei bleibt liegen"; else ok "Abbruch: Arbeitsdatei weggeräumt"; fi

echo "== db-access bootstrap: MYSQLD_OPTS lässt sich nicht zurücknehmen → kein Rückweg-Neustart, laut =="
reset_db; : > "$WORK/unset-broken"; : > "$DB/init-abort"
boot cgroup-run
assert_rc "bootstrap bei nicht rücknehmbarem MYSQLD_OPTS" 1
assert_err "Warnung nennt den Handgriff" "systemctl unset-environment MYSQLD_OPTS"
[ "$(restarts)" = 1 ] && ok "kein zweiter Start mit stehengebliebenem --init-file" || bad "Rückweg-Neustart trotz stehengebliebenem MYSQLD_OPTS ($(restarts))"
assert_no_out "keine falsche Meldung 'zurückgenommen'" "MYSQLD_OPTS zurückgenommen"
cnf_unchanged "nicht rücknehmbar: Datei unverändert"
if ls -d "$INIT_BASE"/cockpit-db-init.* >/dev/null 2>&1; then bad "nicht rücknehmbar: Init-Datei bleibt liegen"; else ok "nicht rücknehmbar: Init-Datei trotzdem gelöscht"; fi
rm -f "$WORK/unset-broken" "$DB/init-abort" "$WORK/manager-env"

echo "== db-access bootstrap: Init-Datei wirkt nicht → Datei unverändert =="
reset_db; : > "$DB/init-noop"
boot cgroup-run
assert_rc "bootstrap ohne Wirkung der Init-Datei" 1
assert_err "Grund genannt" "die Init-Datei hat nicht (ganz) gewirkt"
[ "$(restarts)" = 1 ] && ok "nur ein Start" || bad "nicht genau ein Start ($(restarts))"
clean_after "ohne Wirkung"
cnf_unchanged "ohne Wirkung: Datei unverändert"

echo "== db-access bootstrap: Weg A — Konto per Init-Datei, Datei getauscht =="
reset_db
boot cgroup-run
assert_rc "bootstrap" 0
no_secret_out "bootstrap ohne Passwort in der Ausgabe"
[ "$(restarts)" = 1 ] && ok "genau ein Neustart (init_file wird nur beim Start gelesen)" || bad "nicht genau ein Neustart ($(restarts))"
[ "$(cat "$DB/init-stat" 2>/dev/null)" = "root:$INIT_GROUP 640" ] && ok "Init-Datei root:<mysql> 0640 (mariadbd muss sie lesen)" || bad "Init-Datei: $(cat "$DB/init-stat" 2>/dev/null)"
[ "$(cat "$DB/init-dirstat" 2>/dev/null)" = "root:$INIT_GROUP 750" ] && ok "Init-Verzeichnis root:<mysql> 0750" || bad "Init-Verzeichnis: $(cat "$DB/init-dirstat" 2>/dev/null)"
clean_after "bootstrap"
NEWPW="$(sed -n 's/^password="\(.*\)"$/\1/p' "$DB/mysqldump.cnf" | head -n 1)"
[[ "$NEWPW" =~ ^[A-Za-z0-9]{40}$ ]] && ok "Passwort 40 Zeichen [A-Za-z0-9]" || bad "Passwort nicht 40 Zeichen"
if grep -qF -- "$NEWPW" "$DB/init-seen.sql"; then bad "Klartext-Passwort in der Init-Datei"; else ok "die Init-Datei trägt nur den Hash"; fi
if grep -qF "GRANT SELECT, SHOW VIEW, TRIGGER, LOCK TABLES, SHOW DATABASES ON *.* TO 'cockpit_backup'@'localhost';" "$DB/init-seen.sql" \
  && grep -qF "REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'cockpit_backup'@'localhost';" "$DB/init-seen.sql"; then ok "Init-Datei: nur lesende Rechte, vorher alle entzogen"; else bad "Init-Datei: Rechte-SQL anders als erwartet"; fi
if grep -qE '(^|[^A-Z])(ALL PRIVILEGES ON|WITH GRANT OPTION|SUPER|FILE|EVENT)' "$DB/init-seen.sql"; then bad "Init-Datei: zu weite Rechte"; else ok "Init-Datei: keine weiten Rechte"; fi
ROOTLINE="$(grep -F 'SET @cockpit_root = (SELECT' "$DB/init-seen.sql")"
sed -n '/^SET @cockpit_root = (SELECT/,$p' "$DB/init-seen.sql" > "$WORK/root-sql-boot"
db_root_lines() { grep -c . "$WORK/root-sql-boot"; }
if grep -qF "'ALTER USER ''root''@', QUOTE(Host), ' IDENTIFIED VIA unix_socket OR ', JSON_VALUE(Priv, '\$.plugin'), ' USING ', QUOTE(JSON_VALUE(Priv, '\$.authentication_string'))" <<<"$ROOTLINE" \
  && grep -qF "IFNULL(JSON_LENGTH(Priv, '\$.auth_or'), 0) <= 1" <<<"$ROOTLINE" \
  && grep -qF "FROM mysql.global_priv WHERE User = 'root' AND Host = IF(EXISTS(SELECT 1 FROM mysql.global_priv WHERE User = 'root' AND Host = 'localhost'), 'localhost', '%'))" <<<"$ROOTLINE" \
  && grep -qF "'DO 0')" <<<"$ROOTLINE" && [ "$(grep -o 'IDENTIFIED VIA' <<<"$ROOTLINE" | wc -l)" = 1 ]; then
  ok "root: unix_socket nur ZUSÄTZLICH zum bisherigen Verfahren, sonst DO 0 (kein Zweig nimmt root etwas)"
else bad "root-Zeile anders als erwartet"; fi
if grep -qiE "DROP USER|SET PASSWORD|IDENTIFIED BY '" "$DB/init-seen.sql"; then bad "Init-Datei setzt/löscht Passwörter im Klartext"; else ok "Init-Datei ohne DROP USER/SET PASSWORD/Klartext"; fi
if grep -q '^user=cockpit_backup$' "$DB/mysqldump.cnf" && grep -q '^max_allowed_packet=64M$' "$DB/mysqldump.cnf"; then ok "Datei: neues Konto, übrige Optionen bleiben"; else bad "Datei nicht wie erwartet"; fi
[ "$(stat -c '%U:%G %a' "$DB/mysqldump.cnf")" = "root:root 600" ] && ok "Datei root:root 0600" || bad "Datei nicht root:root 0600"
VOR="$(ls -1 "$DB"/mysqldump.cnf.vor-* 2>/dev/null | head -n 1)"
if [ -n "$VOR" ] && cmp -s "$VOR" "$DB/cnf-original"; then ok "alte Datei als .vor-<Zeit> gesichert"; else bad "keine passende Sicherung der alten Datei"; fi
assert_out "Ausgabe nennt das Konto" "konto: cockpit_backup@localhost (Rechte: SELECT, SHOW VIEW, TRIGGER, LOCK TABLES, SHOW DATABASES auf *.*)"
assert_out "Ausgabe nennt wordpress unter den Datenbanken" "wordpress"
assert_out "root per Socket gemeldet" "root per socket: ok root@localhost"
db cgroup-run check
assert_rc "check nach bootstrap" 0

echo "== db-access bootstrap: zweiter Aufruf ändert nichts =="
cp -a "$DB/mysqldump.cnf" "$WORK/cnf-nach-boot"
boot cgroup-run
assert_rc "bootstrap ein zweites Mal" 0
assert_out "schon eingerichtet gemeldet" "kein Neustart"
[ "$(restarts)" = 1 ] && ok "kein weiterer Neustart" || bad "zweiter Aufruf startet neu"
cmp -s "$DB/mysqldump.cnf" "$WORK/cnf-nach-boot" && ok "Datei unverändert" || bad "Datei verändert"

echo "== db-access adopt nach bootstrap: liest weiter das Nextcloud-Konto (Zweitprüfung PR #105) =="
cp -a "$DB/mysqldump.cnf" "$WORK/cnf-vor-adopt"; rm -f "$DB/runuser.log"
db cgroup-run adopt
assert_rc "adopt nach bootstrap" 0
if grep -q '^user=nextDB$' "$DB/mysqldump.cnf" && grep -qF "password=\"$NCPASS\"" "$DB/mysqldump.cnf"; then ok "adopt schreibt das Nextcloud-Konto, kein leeres Konto"; else bad "adopt nach bootstrap: Datei ohne Nextcloud-Konto"; fi
assert_file "adopt liest config.php (runuser)" "$DB/runuser.log"
no_secret_out "adopt nach bootstrap ohne Passwort in der Ausgabe"
cp -a "$WORK/cnf-vor-adopt" "$DB/mysqldump.cnf"

echo "== db-access ensure nach bootstrap: root per Socket statt Nextcloud-Passwort =="
rm -f "$DB/runuser.log"
db cgroup-run ensure
assert_rc "ensure (Rotation) über root per Socket" 0
assert_no_file "config.php nicht gelesen (kein runuser)" "$DB/runuser.log"
no_secret_out "Rotation ohne Passwort in der Ausgabe"
db cgroup-run check
assert_rc "check nach der Rotation" 0

# --- db-access root-socket: nur root bekommt unix_socket (Karte t_f0718728) ---
# Stand wie auf dem VPS nach bootstrap: die Datei trägt cockpit_backup, root per
# Socket scheitert (es gibt nur root@%). root-cond ist die Antwort der
# Bedingungsabfrage ("<host> erfuellt|nicht-erfuellt").
rs() { # rs <cgroup-datei>
  run_helper_env COCKPIT_BORG_ACTION_DB_CNF="$DB/mysqldump.cnf" COCKPIT_BORG_ACTION_NC_CONFIG="$DB/config.php" \
    COCKPIT_BORG_ACTION_DB_INIT_GROUP="$INIT_GROUP" COCKPIT_BORG_ACTION_DB_INIT_BASE="$INIT_BASE" \
    COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/$1" -- db-access root-socket
}
rs_reset() { # wie nach bootstrap ohne unix_socket für root
  rm -f "$DB/root-socket" "$DB/socket-user" "$DB/restart.log" "$DB"/init-* "$DB/root-cond.log" "$WORK/manager-env" "$WORK/unset-broken" "$WORK/units/mariadb.state"
  cp -a "$WORK/cnf-vor-rs" "$DB/mysqldump.cnf"
  printf '%% erfuellt\n' > "$DB/root-cond"
}
cp -a "$DB/mysqldump.cnf" "$WORK/cnf-vor-rs" # Stand nach bootstrap und Rotation (cockpit_backup gilt)
echo "== db-access root-socket: Herkunft und Vorbedingungen (nichts verändert, kein Neustart) =="
rs_reset
rs cgroup-executor
assert_rc "root-socket über den Executor abgewiesen" 64
: > "$WORK/borgmatic-busy"; rs cgroup-run; rm -f "$WORK/borgmatic-busy"
assert_rc "root-socket während des Backups abgewiesen" 3
echo inactive > "$WORK/units/mariadb.state"; rs cgroup-run; rm -f "$WORK/units/mariadb.state"
assert_rc "root-socket bei gestoppter Datenbank abgewiesen" 67
printf '%% nicht-erfuellt\n' > "$DB/root-cond"; rs cgroup-run
assert_rc "root erfüllt die Bedingung nicht: abgewiesen" 67
assert_err "Grund nennt den Eintrag" "root@% erfüllt die Bedingung nicht"
: > "$DB/root-cond"; rs cgroup-run
assert_rc "kein Ziel-Eintrag für root: abgewiesen" 67
printf '%% erfuellt\nlocalhost erfuellt\n' > "$DB/root-cond"; rs cgroup-run
assert_rc "zwei Ziel-Einträge: abgewiesen" 67
printf '%% erfuellt\n' > "$DB/root-cond"
cp -a "$DB/cnf-original" "$DB/mysqldump.cnf"; rs cgroup-run; cp -a "$WORK/cnf-vor-rs" "$DB/mysqldump.cnf"
assert_rc "Datei auf nextDB (global_priv nicht lesbar): abgewiesen" 67
assert_err "Grund: Bedingung nicht lesbar" "ist nicht lesbar"
printf 'MYSQLD_OPTS=--irgendwas\n' > "$WORK/manager-env"; rs cgroup-run; rm -f "$WORK/manager-env"
assert_rc "fremdes MYSQLD_OPTS im Manager: abgewiesen" 67
[ "$(restarts)" = 0 ] && ok "root-socket: kein Neustart bei abgewiesenen Vorbedingungen" || bad "root-socket: Neustart trotz abgewiesener Vorbedingung ($(restarts))"
cmp -s "$DB/mysqldump.cnf" "$WORK/cnf-vor-rs" && ok "root-socket: Datei nie verändert" || bad "root-socket: Datei verändert"
if grep -q '^cockpit_backup ' "$DB/root-cond.log" 2>/dev/null && ! grep -qv '^cockpit_backup ' "$DB/root-cond.log"; then ok "Bedingung gelesen mit dem Konto der Datei"; else bad "Bedingung nicht mit dem Konto der Datei gelesen"; fi
assert_no_file "root-socket liest config.php nie" "$DB/runuser.log"

echo "== db-access root-socket: Optionsdatei fehlt → Bedingung nicht lesbar, kein Neustart =="
rs_reset; rm -f "$DB/mysqldump.cnf"
rs cgroup-run
assert_rc "root-socket ohne Optionsdatei" 67
[ "$(restarts)" = 0 ] && ok "ohne Optionsdatei kein Neustart" || bad "ohne Optionsdatei: Neustart ($(restarts))"

echo "== db-access root-socket: anonymer Nutzer meldet sich per Socket an → zählt nicht als root =="
rs_reset; : > "$DB/root-socket"; printf '@localhost\n' > "$DB/socket-user"
rs cgroup-run; rm -f "$DB/socket-user"
assert_rc "anonymer Nutzer statt root" 1
assert_no_out "kein 'schon eingerichtet' für einen anonymen Nutzer" "kein Neustart"
assert_err "Nachprüfung verlangt root" "die Init-Datei hat nicht gewirkt"
[ "$(restarts)" = 1 ] && ok "anonymer Nutzer: ein Neustart, dann laut" || bad "anonymer Nutzer: nicht genau ein Neustart ($(restarts))"

echo "== db-access root-socket: Start mit der Init-Datei scheitert → normal neu gestartet =="
rs_reset; : > "$DB/init-abort"
rs cgroup-run; rm -f "$DB/init-abort"
assert_rc "root-socket mit abgebrochenem Start" 1
[ "$(restarts)" = 2 ] && ok "zweiter, normaler Start" || bad "nicht genau zwei Starts ($(restarts))"
if tail -n 1 "$DB/restart.log" | grep -qx 'restart opts='; then ok "der zweite Start läuft ohne Init-Datei"; else bad "der zweite Start hat noch MYSQLD_OPTS"; fi
assert_err "Grund nennt den Rückweg" "normal neu gestartet: active"
clean_after "root-socket Abbruch"

echo "== db-access root-socket: MYSQLD_OPTS lässt sich nicht zurücknehmen → kein Rückweg-Neustart =="
rs_reset; : > "$WORK/unset-broken"; : > "$DB/init-abort"
rs cgroup-run; rm -f "$WORK/unset-broken" "$DB/init-abort"
assert_rc "root-socket bei nicht rücknehmbarem MYSQLD_OPTS" 1
assert_err "Warnung nennt den Handgriff" "systemctl unset-environment MYSQLD_OPTS"
[ "$(restarts)" = 1 ] && ok "kein zweiter Start mit stehengebliebenem --init-file" || bad "Rückweg-Neustart trotz stehengebliebenem MYSQLD_OPTS ($(restarts))"
rm -f "$WORK/manager-env"

echo "== db-access root-socket: Init-Datei wirkt nicht → rc=1, Datenbank läuft =="
rs_reset; : > "$DB/init-noop"
rs cgroup-run; rm -f "$DB/init-noop"
assert_rc "root-socket ohne Wirkung der Init-Datei" 1
assert_err "Grund genannt" "die Init-Datei hat nicht gewirkt"
[ "$(restarts)" = 1 ] && ok "nur ein Start" || bad "nicht genau ein Start ($(restarts))"
clean_after "root-socket ohne Wirkung"

echo "== db-access root-socket: root@% bekommt unix_socket, ein Neustart =="
rs_reset
rs cgroup-run
assert_rc "root-socket" 0
no_secret_out "root-socket ohne Passwort in der Ausgabe"
[ "$(restarts)" = 1 ] && ok "genau ein Neustart" || bad "nicht genau ein Neustart ($(restarts))"
[ "$(cat "$DB/init-stat" 2>/dev/null)" = "root:$INIT_GROUP 640" ] && ok "Init-Datei root:<mysql> 0640" || bad "Init-Datei: $(cat "$DB/init-stat" 2>/dev/null)"
clean_after "root-socket"
if [ "$(grep -c . "$DB/init-seen.sql")" = "$(db_root_lines)" ] && ! grep -qiE "cockpit_backup|IDENTIFIED BY|GRANT|REVOKE|DROP|CREATE USER|SET PASSWORD" "$DB/init-seen.sql"; then
  ok "Init-Datei enthält nur die root-Sätze (kein Konto, kein Hash, keine Rechte)"
else bad "Init-Datei von root-socket enthält mehr als die root-Sätze"; fi
cmp -s "$DB/init-seen.sql" "$WORK/root-sql-boot" && ok "dieselben root-Sätze wie bootstrap (eine Stelle)" || bad "root-socket schreibt andere root-Sätze als bootstrap"
cmp -s "$DB/mysqldump.cnf" "$WORK/cnf-vor-rs" && ok "Datei unverändert" || bad "Datei verändert"
assert_out "Ausgabe nennt das Ziel" "root@%: unix_socket zusätzlich zum bisherigen Verfahren"
assert_out "root per Socket gemeldet" "root per socket: ok root@localhost"

echo "== db-access root-socket: zweiter Aufruf ändert nichts =="
rs cgroup-run
assert_rc "root-socket ein zweites Mal" 0
assert_out "schon eingerichtet gemeldet" "kein Neustart"
[ "$(restarts)" = 1 ] && ok "kein weiterer Neustart" || bad "zweiter Aufruf startet neu"

# --- db-access root-auth: lesender Befund zur Anmeldung von root (Karte t_f0718728)
printf '%s\n' "root@localhost plugin=mysql_native_password hash=ja auth_or=0[] gesperrt=nein bootstrap-bedingung=erfuellt" \
  "root@% plugin=mysql_native_password hash=ja auth_or=0[] gesperrt=nein" > "$DB/root-priv"
echo "== db-access root-auth: über root per Socket =="
rm -f "$DB/runuser.log" "$DB/root-auth.log"
db cgroup-run root-auth
assert_rc "root-auth" 0
assert_out "gelesen als root per Socket" "gelesen als root-socket"
assert_out "nennt root@localhost mit Plugin" "root@localhost plugin=mysql_native_password"
assert_out "nennt die bootstrap-Bedingung" "bootstrap-bedingung=erfuellt"
assert_out "nennt den Zustand des unix_socket-Plugins" "plugin unix_socket: ACTIVE"
assert_no_file "config.php nicht gelesen (kein runuser, kein X1)" "$DB/runuser.log"
# Jeder Bezug auf den Hash steht nur in einem Vergleich (= '' / = 'invalid' / <> '').
if [ -s "$DB/root-auth.log" ] && ! grep -o "authentication_string')[^A-Za-z]\{0,10\}" "$DB/root-auth.log" | grep -vE "^authentication_string'\)(, ''\) (=|<>) | = )" | grep -q .; then
  ok "root-auth nutzt authentication_string nur im Vergleich"
else bad "root-auth gibt authentication_string womöglich aus"; fi
# Priv nur über die erlaubten Pfade (Plugin, Vergleich auf den Hash, Sperre, Länge
# von auth_or, deren Plugins) — nie Priv oder auth_or als Ganzes (Zweitprüfung #116).
pz="$(grep -o 'Priv' "$DB/root-auth.log" 2>/dev/null | wc -l)"
pe="$(grep -oE "(JSON_VALUE\(Priv, '\\\$\.(plugin|authentication_string|account_locked)'|JSON_LENGTH\(Priv, '\\\$\.auth_or'|JSON_EXTRACT\(Priv, '\\\$\.auth_or\[\*\]\.plugin')\)" "$DB/root-auth.log" 2>/dev/null | wc -l)"
if [ "$pz" -gt 0 ] && [ "$pz" = "$pe" ]; then ok "root-auth liest Priv nur über erlaubte Pfade ($pe)"; else bad "root-auth liest Priv über einen anderen Pfad ($pe von $pz erlaubt)"; fi
no_secret_out "root-auth ohne Passwort"
echo "== db-access root-auth: ohne Socket über das Backup-Konto der Datei =="
rm -f "$DB/root-socket" "$DB/root-auth.log"
db cgroup-run root-auth
assert_rc "root-auth über die Optionsdatei" 0
assert_out "gelesen als cockpit_backup" "gelesen als cockpit_backup (Optionsdatei)"
assert_out "root per Socket als Fehlerzeile" "root per socket: ERROR 1045"
if grep -q '^cockpit_backup ' "$DB/root-auth.log" 2>/dev/null; then ok "Abfrage lief als cockpit_backup"; else bad "Abfrage lief nicht als cockpit_backup"; fi
assert_no_file "config.php nicht gelesen" "$DB/runuser.log"
no_secret_out "root-auth über die Datei ohne Passwort"
echo "== db-access root-auth: Datei auf nextDB → global_priv nicht lesbar, rc=1, kein X1 =="
cp -a "$DB/mysqldump.cnf" "$WORK/cnf-vor-rootauth"
printf '[client]\nuser=nextDB\npassword="%s"\n' "$NCPASS" > "$DB/mysqldump.cnf"
db cgroup-run root-auth
assert_rc "root-auth ohne Leserecht auf mysql.*" 1
assert_out "nennt die Fehlerzeile" "mysql.global_priv: ERROR 1142"
assert_no_file "auch dann kein runuser" "$DB/runuser.log"
no_secret_out "root-auth mit nextDB ohne Passwort"
cp -a "$WORK/cnf-vor-rootauth" "$DB/mysqldump.cnf"; touch "$DB/root-socket"
db cgroup-executor root-auth
assert_rc "root-auth über den Executor abgewiesen" 64

# --- sources: Backup-Quellen ergänzen (Karte t_2b394537) ---------------------
# Hinzufügen frei, Schwächen beim Riegel: geprüft werden die Grammatik und die
# Herkunft (nur ein Lauf der allgemeinen Tür), die Pfadregeln, der einmalige
# Anschluss samt Rückweg, dass validate jede Änderung zurückrollt und dass weder
# config.yaml noch die Ausgabe von validate je nach aussen gehen (der
# borgmatic-Stub zitiert bei validate die ganze Konfiguration).
SRC="$WORK/sources"; mkdir -p "$SRC/stacks/wejos-wp/data" "$SRC/srv/daten" "$SRC/geheim" "$SRC/stacks/gross"
# 64 KiB echter Inhalt für die Größengrenze (du -sxb zählt Verzeichnisse auf
# overlayfs mit 0, auf ext4 mit 4096 Byte — darum eine Datei).
head -c 65536 /dev/zero > "$SRC/stacks/gross/daten.bin"
ln -s "$SRC/geheim" "$SRC/stacks/verweis"
printf '%s\n' "# borgmatic — Klartext-Zugangsdaten" "encryption_passphrase: GEHEIM-QUELLEN" > "$SRC/config.yaml"
chmod 600 "$SRC/config.yaml"; cp -a "$SRC/config.yaml" "$SRC/config-original"
PAT="$SRC/cockpit-sources.patterns"
# H1 (Zweitprüfung PR #83): add nimmt den freien Platz nur aus einer höchstens
# 24 h alten Statusdatei — für die sources-Fälle bekommt sie ein frisches DATE;
# die Statusdatei der übrigen Fälle (festes DATE) kommt am Ende zurück.
cp -a "$FIXTURE_STATUS" "$WORK/status-orig"
sed -i "s/^DATE: .*/DATE: $(date -u +%Y-%m-%dT%H:%M:%S+00:00)/" "$FIXTURE_STATUS"
# du-Stub für B1/B2: protokolliert die Argumente; mit $WORK/du-partial liefert er
# die echte Ausgabe, endet aber mit rc=1 (wie bei einem unlesbaren Unterordner);
# mit $WORK/du-hang hängt er und ignoriert TERM (wie ein hängender Mount).
REAL_DU="$(PATH="${PATH#"$STUBS:"}" command -v du)"
cat > "$STUBS/du" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$WORK/du-args"
[ -f "$WORK/du-hang" ] && { trap "" TERM; sleep 400; }
"$REAL_DU" "\$@"; rc=\$?
[ -f "$WORK/du-partial" ] && exit 1
exit \$rc
EOF
chmod 755 "$STUBS/du"
src() { # src <cgroup-datei> <argumente…>
  local cg="$1"; shift
  run_helper_env COCKPIT_BORG_ACTION_CONFIG="$SRC/config.yaml" COCKPIT_BORG_ACTION_SOURCES_FILE="$PAT" \
    COCKPIT_BORG_ACTION_SOURCES_ROOTS="$SRC/srv $SRC/stacks" COCKPIT_BORG_ACTION_CGROUP_FILE="$DB/$cg" -- sources "$@"
}
no_config_out() { if grep -qF -- "GEHEIM-QUELLEN" <<<"$OUT$ERR"; then bad "$1 — config.yaml steht in der Ausgabe"; else ok "$1"; fi; }
r_lines() { grep -c '^R ' "$PAT" 2>/dev/null || true; }

echo "== sources: Grammatik und Herkunft =="
src cgroup-executor status
assert_rc "sources ausserhalb eines Laufs der allgemeinen Tür (Executor/sudo) abgewiesen" 64
src cgroup-run remove "$SRC/stacks/wejos-wp"
assert_rc "Entfernen ist kein Verb" 64
src cgroup-run add
assert_rc "add ohne Pfad" 64
src cgroup-run add "$SRC/stacks/wejos-wp" "$SRC/srv/daten"
assert_rc "add mit zwei Pfaden" 64
src cgroup-run add-large
assert_rc "add-large ohne Pfad" 64
src cgroup-run add-large "$SRC/stacks/wejos-wp" "$SRC/srv/daten"
assert_rc "add-large mit zwei Pfaden" 64
src cgroup-run status extra
assert_rc "status mit Extra-Argument" 64

echo "== sources status / add vor dem Anschluss =="
src cgroup-run status
assert_rc "status vor dem Anschluss" 0
assert_out "status: nicht angeschlossen" "angeschlossen: nein"
no_config_out "status zeigt config.yaml nicht"
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_rc "add vor dem Anschluss abgewiesen" 1
assert_no_file "add vor dem Anschluss legt keine Musterdatei an" "$PAT"

echo "== sources connect: validate lehnt ab → alte config.yaml zurück =="
: > "$WORK/validate-fail"
src cgroup-run connect
assert_rc "connect bei ungültiger Konfiguration" 1
rm -f "$WORK/validate-fail"
if cmp -s "$SRC/config.yaml" "$SRC/config-original" && ! ls "$SRC"/config.yaml.vor-* >/dev/null 2>&1; then ok "config.yaml unverändert, keine Sicherung liegen geblieben"; else bad "config.yaml nach gescheitertem connect verändert"; fi
assert_no_file "neu angelegte Musterdatei wieder entfernt" "$PAT"
no_config_out "gescheitertes connect zitiert config.yaml nicht"

echo "== sources connect: Backup läuft =="
: > "$WORK/borgmatic-busy"
src cgroup-run connect
assert_rc "connect während des Backups abgewiesen" 3
rm -f "$WORK/borgmatic-busy"

echo "== sources connect =="
src cgroup-run connect
assert_rc "connect" 0
assert_out "connect meldet den Anschluss" "angeschlossen: $PAT"
no_config_out "connect zitiert config.yaml nicht"
if grep -qxF -- "    - $PAT" "$SRC/config.yaml" && grep -qx 'patterns_from:' "$SRC/config.yaml"; then ok "config.yaml nennt die Musterdatei per patterns_from"; else bad "patterns_from fehlt in config.yaml"; fi
if [ "$(stat -c %a "$SRC"/config.yaml.vor-*)" = 600 ]; then ok "Sicherung von config.yaml bleibt 0600"; else bad "Sicherung von config.yaml nicht 0600"; fi
assert_file "leere Musterdatei angelegt" "$PAT"
src cgroup-run connect
assert_rc "connect ein zweites Mal" 0
assert_out "zweites connect ändert nichts" "schon angeschlossen"

echo "== sources add: Pfadregeln =="
for bad_path in "stacks/wejos-wp" "$SRC/stacks" "$SRC/geheim" "$SRC/stacks/verweis" "$SRC/stacks/fehlt" "$SRC/stacks/wejos-wp/../../geheim" "$SRC/stacks/wejos-wp/" "--exclude" "$SRC/stacks/a b"; do
  src cgroup-run add "$bad_path"
  assert_rc "abgewiesen: ${bad_path#"$SRC"/}" 64
done
if [ "$(r_lines)" = 0 ]; then ok "abgewiesene Pfade stehen nicht in der Musterdatei"; else bad "abgewiesener Pfad in der Musterdatei"; fi

echo "== sources add: Backup läuft =="
: > "$WORK/borgmatic-busy"
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_rc "add während des Backups abgewiesen" 3
rm -f "$WORK/borgmatic-busy"

# Größengrenze (Hinweis H2, Karte t_0ea98639): die Quelle darf höchstens ein
# Viertel des freien Platzes aus der Statusdatei (DF … /media/RAID) belegen; ist
# Größe oder Platz nicht lesbar, verändert add nichts.
cp -a "$FIXTURE_STATUS" "$WORK/status-normal"
kiste_df() { # kiste_df <Avail-Spalte>|ohne: Statusdatei mit diesem freien Platz
  grep -v '^DF:' "$WORK/status-normal" > "$FIXTURE_STATUS"
  [ "$1" = ohne ] || printf 'DF: /dev/md126      5,5T    5,5T  %s  100%% /media/RAID\n' "$1" >> "$FIXTURE_STATUS"
}
pat_unchanged() { # pat_unchanged <name>: Musterdatei und Sicherungen wie in $SRC/pat-h2
  if cmp -s "$PAT" "$SRC/pat-h2" && [ "$(ls -1 "$PAT".vor-* 2>/dev/null | wc -l)" = "$h2_backups" ]; then ok "$1"; else bad "$1 — Musterdatei oder Sicherungen verändert"; fi
}
echo "== sources add: Quelle zu groß für den freien Platz (H2) =="
cp -a "$PAT" "$SRC/pat-h2"; h2_backups="$(ls -1 "$PAT".vor-* 2>/dev/null | wc -l)"
kiste_df 8,0K
src cgroup-run add "$SRC/stacks/gross"
assert_rc "große Quelle abgewiesen" 1
assert_err "Abweisung sagt: braucht Jochen" "Braucht Jochen"
assert_err "Abweisung nennt den Weg add-large" "sources add-large $SRC/stacks/gross"
assert_err "Abweisung nennt Grösse und Grenze" "Quellen zusammen 65536 Byte (neu + 0 vorhandene), frei auf der Kiste 8192 Byte, Grenze 1/4 davon = 2048 Byte"
pat_unchanged "große Quelle: Musterdatei unverändert, keine Sicherung"
no_config_out "große Quelle: config.yaml nicht in der Ausgabe"
echo "== sources add: freier Platz nicht lesbar (H2) =="
kiste_df ohne
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_rc "ohne DF-Zeile abgewiesen" 1
assert_err "ohne DF-Zeile: Platz nicht lesbar" "freier Platz auf der Kiste nicht lesbar"
kiste_df "viel"
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_rc "unlesbare Avail-Spalte abgewiesen" 1
cp -a "$WORK/status-normal" "$FIXTURE_STATUS"; : > "$WORK/curl-fail"
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_rc "Statusdatei nicht erreichbar → abgewiesen" 1
assert_err "nicht erreichbar: braucht Jochen" "Braucht Jochen"
rm -f "$WORK/curl-fail"
pat_unchanged "nicht prüfbar: Musterdatei unverändert"
echo "== sources add: kleine Quelle, freier Platz in Punkt-Schreibweise (H2) =="
kiste_df 1.5G
src cgroup-run add "$SRC/stacks/gross"
assert_rc "kleine Quelle bei 1.5G frei" 0
assert_out "add nennt die bestandene Größenprüfung" "größenprüfung: Quellen zusammen 65536 Byte (neu + 0 vorhandene) ≤ 1/4"
assert_out "freier Platz 1.5G als Byte gelesen" "von 1610612736 Byte frei"
src cgroup-run restore
assert_rc "restore nach der Probe" 0
pat_unchanged "Probe zurückgenommen"
cp -a "$WORK/status-normal" "$FIXTURE_STATUS"

echo "== sources add: zweites add vor dem nächsten Backup zählt das erste mit (B3, Zweitprüfung PR #83) =="
mkdir -p "$SRC/stacks/gross2"; head -c 65536 /dev/zero > "$SRC/stacks/gross2/daten.bin"
kiste_df 400K   # Grenze 102400 Byte: eine Quelle passt, zwei zusammen (≥ 131072) nicht
src cgroup-run add "$SRC/stacks/gross"
assert_rc "erste Quelle unter der Grenze" 0
src cgroup-run add "$SRC/stacks/gross2"
assert_rc "zweite Quelle: zusammen über der Grenze abgewiesen" 1
assert_err "B3: Abweisung zählt die vorhandene Quelle mit" "(neu + 1 vorhandene), frei auf der Kiste 409600 Byte, Grenze 1/4 davon = 102400 Byte"
assert_err "B3: braucht Jochen" "Braucht Jochen"
if [ "$(r_lines)" = 1 ] && ! grep -qF -- "$SRC/stacks/gross2" "$PAT"; then ok "B3: zweite Quelle nicht eingetragen"; else bad "B3: R-Zeilen $(r_lines)"; fi
src cgroup-run restore
assert_rc "restore nach der B3-Probe" 0
pat_unchanged "B3-Probe zurückgenommen"

echo "== sources add: du endet mit rc≠0 trotz Ausgabe (B2, Zweitprüfung PR #83) =="
kiste_df 1.5G
: > "$WORK/du-partial"
src cgroup-run add "$SRC/stacks/gross"
assert_rc "du rc=1 mit Teilsumme → abgewiesen" 1
assert_err "B2: Größe nicht messbar" "Größe nicht messbar"
rm -f "$WORK/du-partial"
pat_unchanged "B2: Musterdatei unverändert"

# Hängendes du: timeout schickt TERM, nach weiteren 10 s KILL → abgewiesen. Der
# Fall wartet die feste Frist des Helfers ab (gut 130 s) und läuft deshalb nur
# mit COCKPIT_BORG_HARNESS_LANGSAM=1 (CI fährt dieses Harness nicht).
if [ "${COCKPIT_BORG_HARNESS_LANGSAM:-0}" = 1 ]; then
  echo "== sources add: hängendes du (TERM ignoriert) → nach Frist abgewiesen =="
  kiste_df 1.5G
  : > "$WORK/du-hang"; t0=$(date +%s)
  src cgroup-run add "$SRC/stacks/gross"
  echo "  (abgewiesen nach $(( $(date +%s) - t0 )) s)"
  assert_rc "hängendes du → abgewiesen" 1
  assert_err "hängendes du → nicht messbar" "Größe nicht messbar"
  rm -f "$WORK/du-hang"
  pat_unchanged "hängendes du: Musterdatei unverändert"
else
  echo "  (hängendes du übersprungen — COCKPIT_BORG_HARNESS_LANGSAM=1 fährt es, gut 130 s)"
fi

echo "== sources add: Messung über Mountpunkte hinweg (B1, Zweitprüfung PR #83) =="
: > "$WORK/du-args"
src cgroup-run add "$SRC/stacks/gross"
assert_rc "add für die Mount-Probe" 0
if [ -s "$WORK/du-args" ] && ! grep -qE '(^| )-[A-Za-z]*x' "$WORK/du-args" && ! grep -qF -- '--one-file-system' "$WORK/du-args"; then ok "B1: du misst ohne -x (zählt auch hinter Mountpunkten)"; else bad "B1: du mit -x: $(tr '\n' ';' < "$WORK/du-args")"; fi
# Mit echtem Mount, wo der Prüfstand mounten darf: der Inhalt hinter dem
# Mountpunkt zählt mit und reisst die Grenze. Ein tmpfs, kein Bind-Mount: ein
# Bind derselben Platte hat dieselbe st_dev, dort zählt auch `du -x` mit und der
# Fall finge einen Rückfall auf -x nicht (t_6cf8cdb6).
kiste_df 400K   # Grenze 102400 Byte; ohne den Mount läge die Quelle samt gross bei 65536
VOL="$SRC/stacks/mnt-quelle/vol"
mkdir -p "$VOL"
if mount -t tmpfs -o size=4m tmpfs "$VOL" 2>/dev/null; then
  if [ "$(stat -c %d "$VOL")" != "$(stat -c %d "$SRC/stacks/mnt-quelle")" ] \
     && head -c 262144 /dev/zero > "$VOL/daten.bin"; then
    ok "B1: tmpfs mit eigener st_dev unter der Quelle"
    src cgroup-run add "$SRC/stacks/mnt-quelle"
    assert_rc "B1: Quelle mit grossem Mount darunter abgewiesen" 1
  else
    bad "B1: tmpfs ohne eigene st_dev oder nicht beschreibbar"
  fi
  umount "$VOL"
else
  echo "  (Mount hier nicht erlaubt — nur die Argument-Probe)"
fi
rmdir "$VOL" "$SRC/stacks/mnt-quelle"
src cgroup-run restore
assert_rc "restore nach der B1-Probe" 0
pat_unchanged "B1-Probe zurückgenommen"

echo "== sources add: Statusdatei zu alt, ohne DATE oder in der Zukunft (H1, Zweitprüfung PR #83) =="
for when in "-25 hours" "+2 hours" ohne kaputt; do
  grep -v '^DATE:' "$WORK/status-normal" > "$FIXTURE_STATUS"
  case "$when" in
    ohne) ;;
    kaputt) printf 'DATE: gestern\n' >> "$FIXTURE_STATUS" ;;
    *) printf 'DATE: %s\n' "$(date -u -d "$when" +%Y-%m-%dT%H:%M:%S+00:00)" >> "$FIXTURE_STATUS" ;;
  esac
  src cgroup-run add "$SRC/stacks/gross"
  assert_rc "H1: DATE $when → abgewiesen" 1
  assert_err "H1: DATE $when → Platz nicht lesbar" "freier Platz auf der Kiste nicht lesbar"
done
grep -v '^DATE:' "$WORK/status-normal" > "$FIXTURE_STATUS"
printf 'DATE: %s\n' "$(TZ=Etc/GMT-2 date -d '-21 hours' +%Y-%m-%dT%H:%M:%S+02:00)" >> "$FIXTURE_STATUS"
src cgroup-run add "$SRC/stacks/gross"
assert_rc "H1: DATE 21 h alt (Ortszeit +02:00) → gilt" 0
src cgroup-run restore
assert_rc "restore nach der H1-Probe" 0
pat_unchanged "H1-Probe zurückgenommen"
cp -a "$WORK/status-normal" "$FIXTURE_STATUS"

echo "== sources add =="
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_rc "add" 0
assert_out "add meldet den Pfad" "hinzugefügt: $SRC/stacks/wejos-wp"
assert_out "kleine Quelle besteht die Größenprüfung (787G frei)" "≤ 1/4 von"
assert_out "add meldet die gültige Konfiguration" "konfiguration: gültig"
no_config_out "add zitiert config.yaml nicht"
if grep -qxF -- "R $SRC/stacks/wejos-wp" "$PAT"; then ok "R-Zeile in der Musterdatei"; else bad "R-Zeile fehlt"; fi
if [ "$(stat -c %a "$PAT")" = 644 ]; then ok "Musterdatei 0644"; else bad "Musterdatei nicht 0644"; fi
src cgroup-run add "$SRC/stacks/wejos-wp"
assert_out "derselbe Pfad noch einmal ändert nichts" "schon drin"
src cgroup-run add "$SRC/stacks/wejos-wp/data"
assert_out "ein Unterpfad ist schon abgedeckt" "schon abgedeckt durch $SRC/stacks/wejos-wp"
if [ "$(r_lines)" = 1 ]; then ok "weiter genau eine R-Zeile"; else bad "R-Zeilen: $(r_lines)"; fi

echo "== sources add: validate lehnt ab → alte Musterdatei zurück =="
cp -a "$PAT" "$SRC/pat-vorher"; backups_before="$(ls -1 "$PAT".vor-* 2>/dev/null | wc -l)"
: > "$WORK/validate-fail"
src cgroup-run add "$SRC/srv/daten"
assert_rc "add bei ungültiger Konfiguration" 1
rm -f "$WORK/validate-fail"
if cmp -s "$PAT" "$SRC/pat-vorher" && [ "$(ls -1 "$PAT".vor-* 2>/dev/null | wc -l)" = "$backups_before" ]; then ok "Musterdatei unverändert, keine Sicherung liegen geblieben"; else bad "Musterdatei nach gescheitertem add verändert"; fi
no_config_out "gescheitertes add zitiert config.yaml nicht"

echo "== sources add (zweite Quelle), status, restore =="
src cgroup-run add "$SRC/srv/daten"
assert_rc "zweite Quelle" 0
assert_out "alte Musterdatei als Rückweg" "alte datei: $PAT.vor-"
src cgroup-run status
assert_out "status: angeschlossen" "angeschlossen: ja"
assert_out "status: zwei Quellen" "quellen: 2"
assert_out "status nennt die Quelle" "quelle: $SRC/srv/daten"
no_config_out "status zitiert config.yaml nicht"
src cgroup-run restore
assert_rc "restore" 0
if [ "$(r_lines)" = 1 ] && grep -qxF -- "R $SRC/stacks/wejos-wp" "$PAT"; then ok "restore: Stand vor der zweiten Quelle"; else bad "restore: R-Zeilen $(r_lines)"; fi

echo "== sources add-large: ohne Größengrenze (Freigabe Jochen), schon drin ohne Messung (H2) =="
kiste_df 8,0K
src cgroup-run add "$SRC/stacks/wejos-wp/data"
assert_rc "schon abgedeckt: auch bei vollem RAID rc=0" 0
assert_out "schon abgedeckt: ohne Messung" "schon abgedeckt durch $SRC/stacks/wejos-wp"
src cgroup-run add "$SRC/stacks/gross"
assert_rc "große Quelle bei vollem RAID abgewiesen" 1
src cgroup-run add-large "$SRC/stacks/gross"
assert_rc "add-large bei vollem RAID" 0
assert_out "add-large meldet den Pfad" "hinzugefügt: $SRC/stacks/gross"
assert_out "add-large nennt die übersprungene Prüfung" "größenprüfung: übersprungen (add-large, Freigabe Jochen)"
src cgroup-run add-large "$SRC/geheim"
assert_rc "add-large hält die Pfadregeln" 64
src cgroup-run restore
assert_rc "restore nach add-large" 0
if [ "$(r_lines)" = 1 ]; then ok "add-large zurückgenommen"; else bad "nach restore R-Zeilen: $(r_lines)"; fi
cp -a "$WORK/status-normal" "$FIXTURE_STATUS"

echo "== sources: Musterdatei als Symlink oder Hardlink, fremde Zeilen (Zweitprüfung PR #69, Befund 3) =="
cp -a "$PAT" "$SRC/pat-echt"
rm -f "$PAT"; ln -s "$SRC/config.yaml" "$PAT"
src cgroup-run add "$SRC/srv/daten"
assert_rc "add auf eine Musterdatei als Symlink abgewiesen" 1
no_config_out "Symlink: config.yaml nicht in der Ausgabe"
if [ -L "$PAT" ]; then ok "Symlink unverändert"; else bad "Symlink ersetzt"; fi
rm -f "$PAT"; ln "$SRC/config.yaml" "$PAT"
src cgroup-run add "$SRC/srv/daten"
assert_rc "add auf eine Musterdatei als Hardlink abgewiesen" 1
src cgroup-run status
assert_rc "status auf eine Musterdatei als Hardlink abgewiesen" 1
no_config_out "Hardlink: config.yaml nicht in der Ausgabe"
rm -f "$PAT"; cp -a "$SRC/pat-echt" "$PAT"
printf '! %s\n' "$SRC/stacks" >> "$PAT"
src cgroup-run status
assert_out "status meldet fremde Zeilen" "fremde zeilen: 1"
cp -a "$SRC/pat-echt" "$PAT"
src cgroup-run status
assert_out "status ohne fremde Zeilen" "fremde zeilen: 0"

echo "== sources disconnect =="
cp -a "$SRC/config.yaml" "$SRC/config-angeschlossen"
printf 'keep_daily: 1\n' >> "$SRC/config.yaml"
src cgroup-run disconnect
assert_rc "disconnect nach fremder Änderung an config.yaml abgewiesen" 1
if grep -qx 'keep_daily: 1' "$SRC/config.yaml"; then ok "fremde Änderung bleibt stehen"; else bad "disconnect hat config.yaml trotzdem getauscht"; fi
cp -a "$SRC/config-angeschlossen" "$SRC/config.yaml"
src cgroup-run disconnect
assert_rc "disconnect" 0
if cmp -s "$SRC/config.yaml" "$SRC/config-original"; then ok "config.yaml wieder wie vor dem Anschluss"; else bad "config.yaml nach disconnect nicht wie vorher"; fi
no_config_out "disconnect zitiert config.yaml nicht"
src cgroup-run add "$SRC/srv/daten"
assert_rc "add nach disconnect abgewiesen" 1
cp -a "$WORK/status-orig" "$FIXTURE_STATUS"; rm -f "$STUBS/du"

# ---------------------------------------------------------------------------
# Notkopie (Karte t_ca88f6db): zweites, nur anfügendes Repo auf der Box.
# Geprüft: Grammatik und Herkunft (nur aus einem Lauf der Tür), key überschreibt
# nie und zeigt nie den privaten Teil, trust pinnt einmal und lehnt jede
# Abweichung ab, jeder borgmatic-Aufruf geht NUR gegen das Notkopie-Ziel (alle drei
# --override, after_backup geleert, nie prune/compact/delete/--repair, nie das Lab0-Repo), create als
# eigene Unit unter der Sperre, stop als Rückweg, check/list/probe lesend.
# ---------------------------------------------------------------------------
NK_DIR="$WORK/notkopie-keys"
NK_ROOT="$WORK/nk-root"
NK_LOG="$WORK/nk-borgmatic.log"
NK_REPO_OVERRIDE='--override|repositories=[{"path": "ssh://notkopie@10.0.0.6/mnt/notkopie/vps-borg", "label": "notkopie"}]'
NK_SSH_OVERRIDE="--override|ssh_command=ssh -i $NK_DIR/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=$NK_DIR/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes"
# after_backup schreibt auf dem VPS den Mailarchiv-Marker .last-backup; den darf nur
# das Nachtbackup setzen, die Notkopie leert den Hook (before_backup läuft weiter).
NK_HOOK_OVERRIDE='--override|after_backup=[]'
# Öffentliche Schlüssel im echten SSH-Wire-Format (ssh-keygen, nur Prüfdaten).
NK_CLIENT_PUB="AAAAC3NzaC1lZDI1NTE5AAAAIEyCzS3J5ofHpjqNDWoVHf0i5b02ZSGpM1qVtzhPKV//"
NK_HOST_ED="AAAAC3NzaC1lZDI1NTE5AAAAIN6ozvbdb2yydn++xCqkJerYAJ4ncwWMngu2TK6pioSV"
NK_HOST_OTHER="AAAAC3NzaC1lZDI1NTE5AAAAIJy7jgKuKHCN45lLGg7HgdF6tUwRGhTAtaMF7mvl+Ql1"
NK_HOST_ECDSA="AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEi6EfcxxOu4ysxTh+bH8YmZRxdSAHwRwZxPGKMmTdLYe6gEULszjwKlOviHTHKVRinp0J6XJkYq4ecmUYBfMo4="
printf '%s\n' "0::/system.slice/cockpit-host-run-0123abcd.service" > "$WORK/nk-cgroup-run"
printf '%s\n' "0::/system.slice/wireguard-ops-cockpit-executor.service" > "$WORK/nk-cgroup-executor"
mkdir -p "$NK_ROOT/etc/borgmatic"
printf '%s\n' "R /etc" "R /opt/nextcloud" > "$NK_ROOT/etc/borgmatic/cockpit-sources.patterns"
cp "$NK_ROOT/etc/borgmatic/cockpit-sources.patterns" "$WORK/nk-archived-probe"
# ssh-keygen-Stub: erzeugt einen Schein-Privatschlüssel mit Markierung, damit die
# Prüfung belegt, dass er nie in einer Ausgabe landet.
cat > "$STUBS/ssh-keygen" <<EOF
#!/usr/bin/env bash
printf 'ssh-keygen %s\n' "\$*" >> "$WORK/nk-keygen.log"
f=""; mode=gen; prev=""
for a in "\$@"; do case "\$prev" in -f) f="\$a" ;; esac; case "\$a" in -y) mode=pub ;; -l) mode=fp ;; esac; prev="\$a"; done
case "\$mode" in
  gen)
    [ -e "\$f" ] && { echo "\$f already exists" >&2; exit 1; }
    printf '%s\n' "-----BEGIN OPENSSH PRIVATE KEY-----" "PRIVAT-NK-GEHEIM" "-----END OPENSSH PRIVATE KEY-----" > "\$f"
    printf 'ssh-ed25519 %s cockpit-notkopie\n' "$NK_CLIENT_PUB" > "\$f.pub" ;;
  pub) grep -q PRIVAT-NK-GEHEIM "\$f" || exit 1; printf 'ssh-ed25519 %s cockpit-notkopie\n' "$NK_CLIENT_PUB" ;;
  fp) echo "256 SHA256:stubfingerprint cockpit-notkopie (ED25519)" ;;
esac
EOF
chmod 755 "$STUBS/ssh-keygen"
: > "$WORK/borgmatic-here"
rm -f "$WORK/borgmatic-busy" "$WORK/borgmatic-activating" "$WORK/borgmatic-deactivating" "$WORK/timer-off" "$WORK/fake-now"
timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"
export COCKPIT_BORG_ACTION_CONFIG="$WORK/config.yaml"

nk() { # nk <cgroup-fixture> <argumente…> — der Helfer als Lauf der Tür (oder nicht)
  local cg="$1"; shift
  run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/$cg" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$NK_DIR" \
    COCKPIT_BORG_ACTION_NOTKOPIE_PROBE_ROOT="$NK_ROOT" COCKPIT_BORG_ACTION_LOCK_WAIT_SEC=1 -- notkopie "$@"
}
nk_secret_free() { # weder der private Schlüssel noch die Konfiguration in Ausgabe/Fehlerausgabe
  if grep -qE 'PRIVAT-NK-GEHEIM|BEGIN OPENSSH PRIVATE|GEHEIM' <<<"$OUT$ERR"; then bad "$1 — Geheimnis in der Ausgabe"; else ok "$1"; fi
}

echo "== notkopie: Grammatik und Herkunft =="
nk nk-cgroup-run; assert_rc "notkopie ohne Unterverb abgewiesen" 64
nk nk-cgroup-run bogus; assert_rc "unbekanntes notkopie-Verb abgewiesen" 64
for verb in prune compact delete rdelete recreate repair break-lock; do
  nk nk-cgroup-run "$verb"; assert_rc "notkopie $verb gibt es nicht" 64
done
nk nk-cgroup-run key extra; assert_rc "key mit Extra-Argument abgewiesen" 64
nk nk-cgroup-run create --repair; assert_rc "create mit Extra-Argument abgewiesen" 64
nk nk-cgroup-run trust ssh-ed25519; assert_rc "trust ohne Schlüssel abgewiesen" 64
nk nk-cgroup-run trust ssh-ed25519 "$NK_HOST_ED" extra; assert_rc "trust mit Extra-Argument abgewiesen" 64
nk nk-cgroup-executor key
assert_rc "notkopie über den Executor (nicht aus einem Lauf der Tür) abgewiesen" 64
assert_err "Grund genannt (nur aus einem Lauf der Tür)" "nur in einem Lauf der allgemeinen Tür"
assert_no_file "Executor-Aufruf legt kein Schlüsselverzeichnis an" "$NK_DIR"
nk nk-cgroup-run status
assert_rc "status ohne Schlüssel läuft (lesend)" 0
assert_out "status nennt das feste Ziel" "repo: ssh://notkopie@10.0.0.6/mnt/notkopie/vps-borg"
assert_out "status: Schlüssel fehlt" "schluessel: fehlt"
assert_out "status fragt ohne Schlüssel nicht ab" "nicht abgefragt: kein SSH-Schlüssel"
nk nk-cgroup-run init
assert_rc "init ohne Schlüssel abgewiesen" 67
assert_err "Grund: erst key" "erst: notkopie key"

echo "== notkopie key =="
nk nk-cgroup-run key
assert_rc "key legt den Schlüssel an" 0
assert_out "neu angelegt gemeldet" "schluessel: neu angelegt"
assert_out "öffentlicher Schlüssel ausgegeben" "oeffentlich: ssh-ed25519 $NK_CLIENT_PUB cockpit-notkopie"
assert_out "authorized_keys-Zeile: append-only, restrict, nur dieses Repo" \
  "command=\"borg serve --append-only --restrict-to-repository /mnt/notkopie/vps-borg\",restrict ssh-ed25519 $NK_CLIENT_PUB"
nk_secret_free "key gibt den privaten Schlüssel nie aus"
[ "$(stat -c %a "$NK_DIR")" = 700 ] && ok "Schlüsselverzeichnis 0700" || bad "Schlüsselverzeichnis $(stat -c %a "$NK_DIR")"
[ "$(stat -c %a "$NK_DIR/id_ed25519")" = 600 ] && ok "Schlüssel 0600" || bad "Schlüssel $(stat -c %a "$NK_DIR/id_ed25519")"
KEY_SUM="$(sha256sum < "$NK_DIR/id_ed25519")"
nk nk-cgroup-run key
assert_rc "key ein zweites Mal" 0
assert_out "vorhandener Schlüssel bleibt" "vorhanden (nicht überschrieben)"
[ "$(sha256sum < "$NK_DIR/id_ed25519")" = "$KEY_SUM" ] && ok "key überschreibt keinen vorhandenen Schlüssel" || bad "key hat den Schlüssel verändert"
[ "$(grep -c -- '-t ed25519' "$WORK/nk-keygen.log")" = 1 ] && ok "genau eine Schlüsselerzeugung" || bad "ssh-keygen erzeugte mehr als einmal"
# Ein Symlink an der Stelle des Schlüssels wird nie verfolgt oder ersetzt.
mv "$NK_DIR/id_ed25519" "$WORK/nk-key-echt"
printf 'fremd\n' > "$WORK/nk-fremd"; ln -s "$WORK/nk-fremd" "$NK_DIR/id_ed25519"
nk nk-cgroup-run key
assert_rc "key mit Symlink an der Schlüsselstelle abgewiesen" 1
[ "$(cat "$WORK/nk-fremd")" = fremd ] && ok "Symlink-Ziel unverändert" || bad "Symlink-Ziel verändert"
rm -f "$NK_DIR/id_ed25519"; mv "$WORK/nk-key-echt" "$NK_DIR/id_ed25519"

echo "== notkopie trust =="
nk nk-cgroup-run trust ssh-rsa "$NK_HOST_ED"; assert_rc "trust: fremder Typ abgewiesen" 64
nk nk-cgroup-run trust ssh-ed25519 "$NK_HOST_ECDSA"; assert_rc "trust: ecdsa-Blob als ed25519 abgewiesen" 64
nk nk-cgroup-run trust ssh-ed25519 "${NK_HOST_ED%?}"; assert_rc "trust: abgeschnittenes base64 abgewiesen" 64
nk nk-cgroup-run trust ssh-ed25519 'AAAA;rm -rf /'; assert_rc "trust: Shell-Zeichen abgewiesen" 64
nk nk-cgroup-run trust ssh-ed25519 "$NK_HOST_ED$NK_HOST_ED"; assert_rc "trust: zu langer Schlüssel abgewiesen" 64
assert_no_file "abgewiesene trust-Aufrufe schreiben nichts" "$NK_DIR/known_hosts"
nk nk-cgroup-run trust ssh-ed25519 "$NK_HOST_ED"
assert_rc "trust pinnt den Host-Schlüssel" 0
[ "$(cat "$NK_DIR/known_hosts")" = "10.0.0.6 ssh-ed25519 $NK_HOST_ED" ] && ok "known_hosts genau eine Zeile für die Box" || bad "known_hosts: $(cat "$NK_DIR/known_hosts")"
[ "$(stat -c %a "$NK_DIR/known_hosts")" = 600 ] && ok "known_hosts 0600" || bad "known_hosts $(stat -c %a "$NK_DIR/known_hosts")"
nk nk-cgroup-run trust ssh-ed25519 "$NK_HOST_ED"
assert_rc "derselbe Schlüssel noch einmal: nichts zu tun" 0
assert_out "schon gepinnt gemeldet" "schon gepinnt"
KH_SUM="$(sha256sum < "$NK_DIR/known_hosts")"
nk nk-cgroup-run trust ssh-ed25519 "$NK_HOST_OTHER"
assert_rc "trust lehnt einen abweichenden Host-Schlüssel ab" 1
assert_err "Grund: kein stilles Umschreiben" "kein stilles Umschreiben"
nk nk-cgroup-run trust ecdsa-sha2-nistp256 "$NK_HOST_ECDSA"
assert_rc "trust lehnt auch einen zweiten Typ neben dem gepinnten ab" 1
[ "$(sha256sum < "$NK_DIR/known_hosts")" = "$KH_SUM" ] && ok "known_hosts nach Abweisung unverändert" || bad "known_hosts verändert"
# ecdsa-sha2-nistp256 ist als Typ zulässig (frisches Verzeichnis).
run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/nk-cgroup-run" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$WORK/nk-ecdsa" -- \
  notkopie trust ecdsa-sha2-nistp256 "$NK_HOST_ECDSA"
assert_rc "trust nimmt ecdsa-sha2-nistp256" 0

echo "== notkopie init =="
rm -f "$NK_LOG"
nk nk-cgroup-run init
assert_rc "init legt das Repo an" 0
assert_out "angelegt gemeldet" "angelegt (repokey-blake2, append-only"
grep -qF 'rcreate|--encryption|repokey-blake2|--append-only' "$NK_LOG" && ok "rcreate mit repokey-blake2 und --append-only" || bad "rcreate-Argumente: $(cat "$NK_LOG")"
nk nk-cgroup-run init
assert_rc "init auf vorhandenem Repo" 0
assert_out "vorhandenes Repo bleibt" "schon vorhanden — nicht neu angelegt"
: > "$WORK/nk-fail"
nk nk-cgroup-run init
assert_rc "init bei unerreichbarer Box scheitert" 1
rm -f "$WORK/nk-fail"
exec 6>>"$WORK/borg.lock"; flock 6
nk nk-cgroup-run init
assert_rc "init bei belegter Sperre: rc=3" 3
flock -u 6; exec 6>&-

echo "== notkopie create / status / stop =="
rm -f "$WORK/nk-lock.log"
: > "$WORK/nk-hold"
nk nk-cgroup-run create
assert_rc "create startet die Unit" 0
assert_out "Unit benannt" "Unit: $PREFIX-notkopie-"
assert_out "Rückweg genannt" "notkopie stop"
NK_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT")"
grep -F -- "--unit=$NK_UNIT" "$WORK/systemd-run.log" | grep -qF -- '--property=Nice=10' && ok "create-Unit mit Nice=10" || bad "create-Unit ohne Nice=10"
# B1 (t_cc8f6363): die before_backup-Hooks schreiben DB-Dumps nach /tmp/backup_dumps —
# wie das Nachtbackup (borgmatic.service PrivateTmp=yes) nur in ein privates /tmp,
# das mit der Unit verschwindet, nie lesbar ins Host-/tmp.
grep -F -- "--unit=$NK_UNIT" "$WORK/systemd-run.log" | grep -qF -- '--property=PrivateTmp=yes' && ok "create-Unit mit PrivateTmp=yes (Dumps nie im Host-/tmp)" || bad "create-Unit ohne PrivateTmp=yes — DB-Dumps landen im Host-/tmp"
grep -F -- "--unit=$NK_UNIT" "$WORK/systemd-run.log" | grep -qF -- '--payload notkopie-create' && ok "Nutzlast notkopie-create" || bad "Nutzlast fehlt"
grep -F -- "--unit=$NK_UNIT" "$WORK/systemd-run.log" | grep -qF -- '--wait' && bad "create wartet (soll abgelöst laufen)" || ok "create läuft abgelöst (ohne --wait)"
wait_for_file "$WORK/nk-holding" 100 && ok "borgmatic create läuft in der Unit" || bad "borgmatic create nicht gestartet"
[ "$(cat "$WORK/nk-lock.log" 2>/dev/null)" = gehalten ] && ok "create hält die Repo-Sperre (Nachtbackup wartet)" || bad "Sperre während create: $(cat "$WORK/nk-lock.log" 2>/dev/null)"
grep -qF 'create|--verbosity|1|--stats|--override' "$NK_LOG" && ok "create: borgmatic create --verbosity 1 --stats" || bad "create-Argumente: $(grep '^create' "$NK_LOG")"
nk nk-cgroup-run create
assert_rc "zweiter create während des Laufs abgewiesen" 3
assert_err "Grund: läuft schon" "läuft schon"
run_helper check
assert_rc "Wartung (check) während der Notkopie abgewiesen (Sperre)" 3
NK_CALLS="$(wc -l < "$NK_LOG")"
nk nk-cgroup-run status
assert_rc "status während des Laufs" 0
assert_out "status: läuft" "laeuft: ja (Unit $NK_UNIT"
assert_out "status fragt das Repo während des Laufs nicht ab" "nicht abgefragt: die laufende Notkopie hält das Repo."
[ "$(wc -l < "$NK_LOG")" = "$NK_CALLS" ] && ok "kein borgmatic-Aufruf neben dem laufenden create" || bad "status rief borgmatic neben create"
nk nk-cgroup-run stop
assert_rc "stop (Rückweg) stoppt die Notkopie" 0
assert_out "gestoppt gemeldet" "gestoppt: $NK_UNIT"
assert_out "stop löscht nichts" "gelöscht wurde nichts"
grep -qF "stop $NK_UNIT.service" "$WORK/systemctl-stop.log" && ok "systemctl stop genau dieser Unit" || bad "stop-Aufruf: $(cat "$WORK/systemctl-stop.log" 2>/dev/null)"
# Die gestoppte Nutzlast gibt die Sperre erst mit ihrem Ende frei (wie unter systemd).
for _ in $(seq 1 100); do grep -q '^Ende:' "$WORK/units/$NK_UNIT.log" 2>/dev/null && break; sleep 0.1; done
sleep 0.3
nk nk-cgroup-run stop
assert_rc "stop ohne laufende Notkopie" 0
assert_out "nichts zu stoppen" "läuft nicht — nichts zu stoppen"
# Ein abgeschlossener Lauf: status zeigt Archive, Geheimnisse geschwärzt.
nk nk-cgroup-run create
assert_rc "create ohne Halt" 0
NK_UNIT="$(sed -n 's/^Unit: //p' <<<"$OUT")"
wait_for_rc_file "$NK_UNIT" && ok "Notkopie-Unit fertig" || bad "Notkopie-Unit nicht fertig"
[ "$(cat "$WORK/units/$NK_UNIT.rc")" = 0 ] && ok "Notkopie-Lauf rc=0" || bad "Notkopie-Lauf rc=$(cat "$WORK/units/$NK_UNIT.rc")"
nk nk-cgroup-run status
assert_rc "status nach dem Lauf" 0
assert_out "status: läuft nicht" "laeuft: nein"
assert_out "letzter Lauf genannt" "letzter Lauf: $NK_UNIT"
assert_out "letzter Lauf rc=0" "letzter_lauf_rc: 0"
assert_out "Archiv gelistet" "vmd61162-2026-12-16T01:00:00"
assert_out "Passphrase im Journal geschwärzt" "encryption_passphrase: [REDACTED]"
nk_secret_free "status zeigt weder Konfiguration noch Schlüssel"
: > "$WORK/borgmatic-busy"
nk nk-cgroup-run create
assert_rc "create während des Nachtbackups abgewiesen" 3
rm -f "$WORK/borgmatic-busy"
timer_json "$(timer_usec "$(( NOW + 2 * 3600 ))")"
nk nk-cgroup-run create
assert_rc "create kurz vor dem Nachtbackup abgewiesen (Frist)" 3
timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"

echo "== notkopie list / check / probe =="
nk nk-cgroup-run list
assert_rc "list" 0
assert_out "list zeigt die Archive" "vmd61162-2026-12-16T01:00:00"
nk nk-cgroup-run check
assert_rc "check ohne Befund" 0
assert_out "check: ok" "check: ok"
grep -qF 'check|--only|repository|--force|--verbosity|1|--override' "$NK_LOG" && ok "check --only repository --force" || bad "check-Argumente: $(grep '^check' "$NK_LOG")"
: > "$WORK/nk-check-fail"
nk nk-cgroup-run check
assert_rc "check mit Befund: rc=1" 1
assert_out "Befund ohne Reparatur" "reparieren nur mit Jochen"
rm -f "$WORK/nk-check-fail"
nk nk-cgroup-run probe
assert_rc "probe: Datei aus dem Archiv gleich der Live-Datei" 0
assert_out "probe: ok" "probe: ok"
grep -qF 'extract|--archive|latest|--path|etc/borgmatic/cockpit-sources.patterns|--destination|' "$NK_LOG" && ok "probe: extract der festen Datei aus dem jüngsten Archiv" || bad "extract-Argumente: $(grep '^extract' "$NK_LOG")"
NK_DEST="$(cat "$WORK/nk-extract-dest")"
assert_no_file "Probe-Verzeichnis wieder weg" "$NK_DEST"
printf 'geändert\n' >> "$NK_ROOT/etc/borgmatic/cockpit-sources.patterns"
nk nk-cgroup-run probe
assert_rc "probe: abweichende Datei => rc=1" 1
assert_out "probe: abweichend gemeldet" "probe: abweichend"
: > "$WORK/nk-no-extract"
nk nk-cgroup-run probe
assert_rc "probe: nichts extrahiert => rc=1" 1
assert_out "probe: fehlgeschlagen gemeldet" "probe: fehlgeschlagen"
rm -f "$WORK/nk-no-extract"

echo "== notkopie list-archive =="
# Archivinhalt als Fixture (Typ, Größe, Pfad wie borg list --format): srv/export2
# beginnt wie srv/export, gehört aber nicht darunter (Präfix je Pfadteil).
printf '%s\t%s\t%s\n' d 0 srv/export - 100 srv/export/a.bin - 23 srv/export/SHA256SUMS d 0 srv/export/sub \
  - 7 "srv/export/sub/b dat" l 0 srv/export/link - 999 srv/export2/x - 5 etc/x > "$WORK/nk-items"
: > "$WORK/nk-la-lock.log"
nk nk-cgroup-run list-archive latest /srv/export/
assert_rc "list-archive latest" 0
assert_out "archiv aufgelöst" "archiv=vmd61162-2026-12-16T01:00:00"
assert_out "praefix wie angegeben" "praefix=/srv/export/"
assert_out "eintraege unter dem Präfix (ohne srv/export2)" "eintraege=6"
assert_out "SHA256SUMS erkannt" "sha256sums=ja"
assert_out "Summe der Dateigrößen" "groesse_bytes=130"
[ "$(grep -cvE '^(archiv|praefix|eintraege|sha256sums|groesse_bytes)=' <<<"$OUT")" = 0 ] && [ "$(wc -l <<<"$OUT")" = 5 ] \
  && ok "nur die fünf festen Schlüssel=Wert-Zeilen" || bad "fremde Zeilen in der Ausgabe: $OUT"
assert_no_out "keine borgmatic-Kopfzeile" "Listing archive"
nk_secret_free "list-archive: kein borg-Rohtext, kein Geheimnis"
grep -qE '^rlist\|--last\|1\|--format\|cockpit-nk\{TAB\}\{archive\}\{NL\}\|' "$NK_LOG" && ok "latest über rlist --last 1" || bad "rlist-Argumente: $(grep '^rlist' "$NK_LOG")"
grep -qF 'list|--archive|vmd61162-2026-12-16T01:00:00|--path|srv/export|--format|' "$NK_LOG" \
  && ok "list mit festem Archiv und Präfix ohne / (Archivform)" || bad "list-Argumente: $(grep '^list|--archive' "$NK_LOG")"
grep -qE '^extract' <<<"$(grep -F 'srv/export' "$NK_LOG")" && bad "list-archive extrahiert" || ok "list-archive extrahiert nichts"
[ "$(sort -u "$WORK/nk-la-lock.log")" = gehalten ] && ok "rlist und list unter der Repo-Sperre" || bad "Sperre nicht gehalten: $(cat "$WORK/nk-la-lock.log")"
nk nk-cgroup-run list-archive vmd61162-2026-12-16T01:00:00 srv/export/sub
assert_rc "list-archive mit Archivname" 0
assert_out "archiv wie angegeben" "archiv=vmd61162-2026-12-16T01:00:00"
assert_out "Unterverzeichnis: zwei Einträge" "eintraege=2"
assert_out "Unterverzeichnis: kein SHA256SUMS" "sha256sums=nein"
assert_out "Unterverzeichnis: Größe" "groesse_bytes=7"
: > "$WORK/nk-forged"
nk nk-cgroup-run list-archive latest srv/x
rm -f "$WORK/nk-forged"
assert_rc "Pfad mit Zeilenumbruch" 0
assert_out "Pfad mit Zeilenumbruch täuscht kein SHA256SUMS vor" "sha256sums=nein"
assert_out "Pfad mit Zeilenumbruch: drei Einträge, keine Folgezeile gezählt" "eintraege=3"
nk nk-cgroup-run list-archive latest srv/fehlt
assert_rc "leerer Treffer ist kein Fehler" 0
assert_out "leerer Treffer: 0 Einträge" "eintraege=0"
assert_out "leerer Treffer: Größe 0" "groesse_bytes=0"
nk nk-cgroup-run list-archive vmd61162-2099-01-01T00:00:00 srv/export
assert_rc "fehlendes Archiv: rc von borgmatic" 2
assert_err "fehlendes Archiv: Grund ohne Rohtext" "list fehlgeschlagen (rc=2)"
nk_secret_free "fehlendes Archiv: kein borg-Rohtext"
assert_no_out "fehlendes Archiv: keine Zählzeilen" "eintraege="
: > "$WORK/nk-empty-repo"
nk nk-cgroup-run list-archive latest srv/export
assert_rc "leeres Repo: latest nicht auflösbar" 1
assert_err "leeres Repo: Grund" "kein jüngstes Archiv"
rm -f "$WORK/nk-empty-repo"
: > "$WORK/nk-fail"
nk nk-cgroup-run list-archive latest srv/export
assert_rc "Box nicht erreichbar: rc von borgmatic" 2
nk_secret_free "Box nicht erreichbar: kein Rohtext"
assert_no_out "Box nicht erreichbar: kein ssh-Rohtext" "Connection timed out"
rm -f "$WORK/nk-fail"
NK_BEFORE="$(wc -l < "$NK_LOG")"
for bad_args in "latest srv/../etc" "latest ../etc" "latest .." "latest ./srv" "latest srv/./x" "latest /" "latest //srv" \
  "latest -c" "latest srv/*" "latest srv;id" 'latest $(id)' "latest srv:x" "latest re:srv" "a;b srv" "-x srv" "a/b srv" "lat%est srv"; do
  # shellcheck disable=SC2086 # bewusst getrennt: Archiv und Präfix
  nk nk-cgroup-run list-archive $bad_args
  assert_rc "list-archive abgewiesen: $bad_args" 64
  assert_err "Grund aus der Eingabeprüfung: $bad_args" "abgewiesen:"
done
nk nk-cgroup-run list-archive latest "srv/ex port"; assert_rc "list-archive abgewiesen: Leerzeichen im Präfix" 64
assert_err "Grund: Pfadpräfix" "abgewiesen: Pfadpräfix"
nk nk-cgroup-run list-archive latest $'srv\nx'; assert_rc "list-archive abgewiesen: Zeilenumbruch im Präfix" 64
nk nk-cgroup-run list-archive "vmd 1" srv; assert_rc "list-archive abgewiesen: Leerzeichen im Archivnamen" 64
nk nk-cgroup-run list-archive latest ""; assert_rc "list-archive abgewiesen: leeres Präfix" 64
assert_err "Grund: Pfadpräfix" "abgewiesen: Pfadpräfix"
nk nk-cgroup-run list-archive "" srv; assert_rc "list-archive abgewiesen: leerer Archivname" 64
nk nk-cgroup-run list-archive latest "$(printf 'a%.0s' $(seq 1 257))"; assert_rc "list-archive abgewiesen: Präfix länger als 256" 64
nk nk-cgroup-run list-archive "$(printf 'a%.0s' $(seq 1 129))" srv; assert_rc "list-archive abgewiesen: Archivname länger als 128" 64
nk nk-cgroup-run list-archive latest; assert_rc "list-archive ohne Präfix abgewiesen" 64
nk nk-cgroup-run list-archive latest srv extra; assert_rc "list-archive mit fremdem Argument abgewiesen" 64
nk nk-cgroup-run list-archive latest srv --repair; assert_rc "list-archive mit --repair abgewiesen" 64
[ "$(wc -l < "$NK_LOG")" = "$NK_BEFORE" ] && ok "abgewiesene list-archive starten kein borgmatic" || bad "borgmatic lief trotz Abweisung: $(tail -n 2 "$NK_LOG")"
nk nk-cgroup-executor list-archive latest srv
assert_rc "list-archive über den Executor abgewiesen" 64
run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/nk-cgroup-run" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$WORK/nk-leer" \
  COCKPIT_BORG_ACTION_LOCK_WAIT_SEC=1 -- notkopie list-archive latest srv
assert_rc "list-archive ohne Schlüssel abgewiesen" 67
[ "$(wc -l < "$NK_LOG")" = "$NK_BEFORE" ] && ok "ohne Herkunft/Schlüssel kein borgmatic" || bad "borgmatic lief ohne Herkunft/Schlüssel"

echo "== notkopie: nur das Notkopie-Ziel, nie löschen =="
NK_TOTAL="$(wc -l < "$NK_LOG")"
[ "$NK_TOTAL" -gt 5 ] && ok "Notkopie-Aufrufe protokolliert ($NK_TOTAL)" || bad "zu wenige Notkopie-Aufrufe ($NK_TOTAL)"
[ "$(grep -cF -- "$NK_REPO_OVERRIDE" "$NK_LOG")" = "$NK_TOTAL" ] && ok "jeder Aufruf nur gegen ssh://notkopie@…/mnt/notkopie/vps-borg" || bad "Aufruf ohne Notkopie-Ziel"
[ "$(grep -cF -- "$NK_SSH_OVERRIDE" "$NK_LOG")" = "$NK_TOTAL" ] && ok "jeder Aufruf mit eigenem Schlüssel und gepinntem Host" || bad "Aufruf ohne eigenen ssh_command"
[ "$(grep -cF -- "$NK_HOOK_OVERRIDE" "$NK_LOG")" = "$NK_TOTAL" ] && ok "jeder Aufruf leert after_backup (kein Mailarchiv-Marker aus der Notkopie)" || bad "Aufruf ohne --override after_backup=[]: der Mailarchiv-Marker käme aus der Notkopie"
grep -E '^create\|' "$NK_LOG" | grep -qF -- "$NK_HOOK_OVERRIDE" && ok "create leert after_backup" || bad "create ohne --override after_backup=[]"
if grep -qE '(^|\|)(prune|compact|delete|rdelete|recreate|borg|key|break-lock)(\||$)|--repair|backup_VServer|10\.0\.0\.5' "$NK_LOG"; then
  bad "verbotene Aktion oder Lab0-Repo in einem Notkopie-Aufruf: $(grep -E 'prune|compact|delete|recreate|--repair|backup_VServer|10\.0\.0\.5' "$NK_LOG" | head -n 2)"
else
  ok "nie prune/compact/delete/recreate/--repair, nie das Lab0-Repo"
fi
awk -F'|' '{ print $1 }' "$NK_LOG" | sort -u | grep -vxE 'rcreate|create|rlist|list|check|extract' >/dev/null \
  && bad "borgmatic-Aktion ausserhalb der Positivliste: $(awk -F'|' '{ print $1 }' "$NK_LOG" | sort -u | tr '\n' ' ')" \
  || ok "nur die Aktionen rcreate/create/list/check/extract"
grep -E '^-c\b|config' <(awk -F'|' '{ print $2 }' "$NK_LOG") >/dev/null && bad "eigene Konfiguration übergeben" || ok "keine eigene Konfiguration (-c) übergeben"
if sed -n '/^notkopie_borgmatic()/,/^}/p' "$HELPER" | grep -qE '\b(prune|compact|delete|rdelete|recreate)\b'; then
  bad "notkopie_borgmatic kennt eine löschende Aktion"
else
  ok "notkopie_borgmatic kennt keine löschende Aktion (Quelltext)"
fi

# ---------------------------------------------------------------------------
# Ausweichziel Box im Nachtbackup (Karte t_c0f49629, doc/setup/ausweichziel.md).
# Geprüft: nacht nur aus borgmatic.service (cgroup), Probe Lab0 (2 Versuche),
# Lab0 da → genau der bisherige Befehl, Lab0 weg → create --stats nur auf die Box
# mit allen drei Overrides und ohne check, die festen Klassen timeout|ssh|repo|andere
# (nie die Rohausgabe), nacht.env (Inhalt, 0640, atomar), der Rückgabecode des
# borgmatic-Laufs; status je Ziel (rc nur nach dem Repo des letzten Erfolgs);
# ausweichprobe (Herkunft, Überspringen, Ergebnisdatei); nie prune/compact/delete/repair.
# ---------------------------------------------------------------------------
printf '%s\n' "0::/system.slice/borgmatic.service" > "$WORK/cg-borgmatic"
printf '%s\n' "0::/system.slice/cockpit-borg-ausweichprobe.service" > "$WORK/cg-ausweichprobe"
AW_STATE="$WORK/state"
rm -f "$AW_STATE/nacht.env" "$AW_STATE/ausweichprobe.env" "$WORK/borgmatic-busy" "$WORK/state/fail-repo" "$WORK/nk-fail" "$WORK/nk-hold"
: > "$WORK/borgmatic.log"; : > "$NK_LOG"; : > "$WORK/lab0-probe.log"; : > "$WORK/lab0-create.log"
timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"

nacht() { # nacht <cgroup-fixture> [argumente…] — der Helfer als ExecStart von borgmatic.service (oder nicht)
  local cg="$1"; shift
  run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/$cg" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$NK_DIR" \
    COCKPIT_BORG_ACTION_BORGMATIC_BIN="$STUBS/borgmatic" COCKPIT_BORG_ACTION_NACHT_PROBE_GAP_SEC=0 \
    COCKPIT_BORG_ACTION_NACHT_PROBE_TIMEOUT_SEC=2 -- nacht "$@"
}
aw_value() { sed -n "s/^$2=//p" "$AW_STATE/$1" 2>/dev/null | tail -n 1; }
aw_status() { # status mit Notkopie-Schlüsseln (Box abfragbar)
  run_helper_env COCKPIT_BORG_ACTION_NOTKOPIE_DIR="${1:-$NK_DIR}" COCKPIT_BORG_ACTION_LOCK_WAIT_SEC=1 -- status
}
aw_probe() { # aw_probe <cgroup-fixture>
  run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/$1" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$NK_DIR" \
    COCKPIT_BORG_ACTION_NOTKOPIE_PROBE_ROOT="$NK_ROOT" COCKPIT_BORG_ACTION_LOCK_WAIT_SEC=1 -- ausweichprobe
}
data() { sed -n "s/^$1=//p" <<<"$OUT" | tail -n 1; }
# Die Live-Datei der Probe gleich dem Archiv (die notkopie-Fälle oben haben sie geändert).
cp "$WORK/nk-archived-probe" "$NK_ROOT/etc/borgmatic/cockpit-sources.patterns"

echo "== nacht: Herkunft und Grammatik =="
nacht nk-cgroup-executor; assert_rc "nacht über den Executor abgewiesen" 64
assert_err "Grund: nur als Nachtbackup" "nur als Nachtbackup in borgmatic.service"
nacht nk-cgroup-run; assert_rc "nacht aus einem Lauf der allgemeinen Tür abgewiesen" 64
nacht cg-ausweichprobe; assert_rc "nacht aus der Probe-Unit abgewiesen" 64
nacht cg-borgmatic extra; assert_rc "nacht mit Argument abgewiesen" 64
nacht cg-borgmatic --override; assert_rc "nacht mit --override abgewiesen" 64
[ ! -s "$WORK/borgmatic.log" ] && ok "abgewiesene Aufrufe starten kein borgmatic" || bad "borgmatic lief: $(cat "$WORK/borgmatic.log")"
assert_no_file "abgewiesene Aufrufe schreiben keine nacht.env" "$AW_STATE/nacht.env"

echo "== nacht: Lab0 da → genau der bisherige Befehl =="
nacht cg-borgmatic
assert_rc "Lab0-Lauf rc=0" 0
assert_out "Journalzeile nennt das Ziel" "cockpit-ziel: lab0"
[ "$(cat "$WORK/lab0-probe.log")" = rinfo ] && ok "genau eine Probe (rinfo) bei erreichbarem Lab0" || bad "Proben: $(wc -l < "$WORK/lab0-probe.log")"
grep -qx -- "borgmatic --verbosity 0 rinfo" "$WORK/borgmatic.log" && ok "Probe: borgmatic --verbosity 0 rinfo ohne Override" || bad "Probe-Aufruf: $(head -n 2 "$WORK/borgmatic.log")"
[ "$(cat "$WORK/lab0-create.log")" = "--verbosity -2 --syslog-verbosity 1 create check" ] && ok "Lab0-Lauf: exakt --verbosity -2 --syslog-verbosity 1 create check" || bad "Lab0-Lauf: $(cat "$WORK/lab0-create.log")"
grep -q -- "--override" "$WORK/borgmatic.log" && bad "Lab0-Zweig mit --override" || ok "Lab0-Zweig ohne --override (Hooks wie bisher)"
[ ! -s "$NK_LOG" ] && ok "Lab0 da: die Box wird nicht angesprochen" || bad "Box angesprochen: $(cat "$NK_LOG")"
assert_no_out "Rohausgabe der Probe nicht im Journal" "ROH-AUSGABE-GEHEIM"
[ "$(aw_value nacht.env ziel)|$(aw_value nacht.env grund)|$(aw_value nacht.env rc)|$(aw_value nacht.env erfolg_ziel)" = "lab0|-|0|lab0" ] \
  && ok "nacht.env: ziel=lab0, grund=-, rc=0, erfolg_ziel=lab0" || bad "nacht.env: $(tr '\n' ' ' < "$AW_STATE/nacht.env")"
[[ "$(aw_value nacht.env start)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]] && [[ "$(aw_value nacht.env ende)" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T ]] \
  && ok "nacht.env: start und ende als ISO-Zeit" || bad "nacht.env ohne start/ende"
[ "$(stat -c '%a %U' "$AW_STATE/nacht.env")" = "640 root" ] && ok "nacht.env root 0640" || bad "nacht.env $(stat -c '%a %U' "$AW_STATE/nacht.env")"
ls "$AW_STATE"/nacht.env.neu.* >/dev/null 2>&1 && bad "Arbeitsdatei liegen geblieben" || ok "keine Arbeitsdatei liegen geblieben (tmp + mv)"
LAB0_OK_END="$(aw_value nacht.env erfolg_ende)"

echo "== nacht: Rückgabecode des Lab0-Laufs ist der der Unit =="
printf '1\n' > "$WORK/nacht-create-rc"
nacht cg-borgmatic
assert_rc "Lab0-Lauf scheitert: rc=1 durchgereicht" 1
[ "$(aw_value nacht.env rc)|$(aw_value nacht.env erfolg_ziel)|$(aw_value nacht.env erfolg_ende)" = "1|lab0|$LAB0_OK_END" ] \
  && ok "nacht.env: rc=1, letzter Erfolg bleibt stehen" || bad "nacht.env: $(tr '\n' ' ' < "$AW_STATE/nacht.env")"
rm -f "$WORK/nacht-create-rc"

echo "== nacht: Lab0 weg (ssh) → Box, alle drei Overrides, kein check =="
: > "$WORK/borgmatic.log"; : > "$NK_LOG"; : > "$WORK/lab0-probe.log"; : > "$WORK/lab0-create.log"
printf 'ssh\n' > "$WORK/lab0-probe"
nacht cg-borgmatic
assert_rc "Ausweichlauf rc=0" 0
assert_out "zwei gescheiterte Proben gemeldet" "cockpit-ziel: Probe Lab0 2/2 gescheitert (ssh)"
assert_out "Journalzeile: Ausweichziel mit Klasse" "cockpit-ziel: box (Lab0 nicht verfügbar: ssh)"
[ "$(wc -l < "$WORK/lab0-probe.log")" = 2 ] && ok "genau zwei Proben" || bad "Proben: $(wc -l < "$WORK/lab0-probe.log")"
[ ! -s "$WORK/lab0-create.log" ] && ok "kein Lauf gegen Lab0 im Ausweichzweig" || bad "Lab0-Lauf im Ausweichzweig"
[ "$(wc -l < "$NK_LOG")" = 1 ] && ok "genau ein borgmatic-Aufruf gegen die Box" || bad "Box-Aufrufe: $(cat "$NK_LOG")"
grep -qxF -- "create|--verbosity|-2|--syslog-verbosity|1|--stats|$NK_REPO_OVERRIDE|$NK_SSH_OVERRIDE|$NK_HOOK_OVERRIDE" "$NK_LOG" \
  && ok "Box: create --verbosity -2 --syslog-verbosity 1 --stats mit Notkopie-Repo, eigenem ssh_command, after_backup=[]" || bad "Box-Aufruf: $(cat "$NK_LOG")"
grep -qE '(^|\|)check(\||$)' "$NK_LOG" && bad "check im Ausweichlauf" || ok "kein check im Ausweichlauf"
grep -qE 'backup_VServer|10\.0\.0\.5' "$NK_LOG" && bad "Lab0 im Ausweichzweig" || ok "nie Lab0 im Ausweichzweig"
assert_no_out "Rohausgabe der Probe nicht im Journal" "Connection closed by remote host"
[ "$(aw_value nacht.env ziel)|$(aw_value nacht.env grund)|$(aw_value nacht.env rc)|$(aw_value nacht.env erfolg_ziel)" = "box|ssh|0|box" ] \
  && ok "nacht.env: ziel=box, grund=ssh, rc=0, erfolg_ziel=box" || bad "nacht.env: $(tr '\n' ' ' < "$AW_STATE/nacht.env")"

echo "== nacht: Klassen timeout|repo|andere, nie die Rohausgabe =="
for cls in timeout repo andere; do
  : > "$NK_LOG"; : > "$WORK/lab0-probe.log"
  printf '%s\n' "$cls" > "$WORK/lab0-probe"
  nacht cg-borgmatic
  assert_rc "Klasse $cls: Ausweichlauf rc=0" 0
  assert_out "Klasse $cls gemeldet" "cockpit-ziel: box (Lab0 nicht verfügbar: $cls)"
  [ "$(aw_value nacht.env grund)" = "$cls" ] && ok "nacht.env grund=$cls" || bad "nacht.env grund=$(aw_value nacht.env grund)"
  if grep -qF "ROH-AUSGABE-GEHEIM" <<<"$OUT$ERR" || grep -qF "does not exist" <<<"$OUT$ERR"; then bad "Klasse $cls: Rohausgabe im Journal"; else ok "Klasse $cls: keine Rohausgabe"; fi
done

echo "== nacht: erster Versuch scheitert, zweiter gelingt → Lab0 =="
: > "$NK_LOG"; : > "$WORK/lab0-probe.log"; : > "$WORK/lab0-create.log"
printf 'ssh\n' > "$WORK/lab0-probe"; : > "$WORK/lab0-probe-once"
nacht cg-borgmatic
assert_rc "zweiter Versuch: Lab0-Lauf rc=0" 0
assert_out "erster Versuch gemeldet" "cockpit-ziel: Probe Lab0 1/2 gescheitert (ssh)"
assert_out "Ziel lab0" "cockpit-ziel: lab0"
[ "$(wc -l < "$WORK/lab0-probe.log")" = 2 ] && [ -s "$WORK/lab0-create.log" ] && [ ! -s "$NK_LOG" ] \
  && ok "zwei Proben, dann der Lauf nach Lab0, die Box unberührt" || bad "Ablauf: Proben $(wc -l < "$WORK/lab0-probe.log"), Box $(wc -l < "$NK_LOG")"
LAB0_OK_END="$(aw_value nacht.env erfolg_ende)"

echo "== nacht: Ausweichlauf scheitert → rc durchgereicht, letzter Erfolg bleibt =="
printf 'ssh\n' > "$WORK/lab0-probe"; : > "$WORK/nk-fail"
nacht cg-borgmatic
assert_rc "Box nicht erreichbar: rc=2 der Unit" 2
[ "$(aw_value nacht.env ziel)|$(aw_value nacht.env rc)|$(aw_value nacht.env erfolg_ziel)|$(aw_value nacht.env erfolg_ende)" = "box|2|lab0|$LAB0_OK_END" ] \
  && ok "nacht.env: Versuch box rc=2, letzter Erfolg lab0" || bad "nacht.env: $(tr '\n' ' ' < "$AW_STATE/nacht.env")"
rm -f "$WORK/nk-fail"

echo "== nacht: Box nicht eingerichtet → rc=67, kein Aufruf =="
: > "$NK_LOG"
run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/cg-borgmatic" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$WORK/aw-leer" \
  COCKPIT_BORG_ACTION_BORGMATIC_BIN="$STUBS/borgmatic" COCKPIT_BORG_ACTION_NACHT_PROBE_GAP_SEC=0 -- nacht
assert_rc "ohne Notkopie-Schlüssel: rc=67" 67
assert_out "Grund genannt" "cockpit-ziel: box nicht eingerichtet"
[ ! -s "$NK_LOG" ] && ok "ohne Schlüssel kein borgmatic gegen die Box" || bad "Box-Aufruf ohne Schlüssel"

echo "== nacht: Zustand nicht schreibbar → das Backup läuft trotzdem =="
rm -f "$WORK/lab0-probe"; : > "$WORK/lab0-create.log"
: > "$WORK/aw-kein-verzeichnis"
run_helper_env COCKPIT_BORG_ACTION_CGROUP_FILE="$WORK/cg-borgmatic" COCKPIT_BORG_ACTION_NOTKOPIE_DIR="$NK_DIR" \
  COCKPIT_BORG_ACTION_STATE_DIR="$WORK/aw-kein-verzeichnis/x" COCKPIT_BORG_ACTION_BORGMATIC_BIN="$STUBS/borgmatic" -- nacht
assert_rc "Lab0-Lauf trotz unschreibbarem Zustand rc=0" 0
assert_out "Journalzeile: Zustand nicht schreibbar" "nicht schreibbar — das Backup läuft trotzdem"
[ -s "$WORK/lab0-create.log" ] && ok "borgmatic lief trotzdem" || bad "borgmatic lief nicht"

echo "== status: Ziel des letzten Erfolgs entscheidet über rc=2 =="
aw_env() { # aw_env <erfolg_ziel> <erfolg_ende> [<ziel> <grund>]
  printf '%s\n' "ziel=${3:-$1}" "grund=${4:--}" "start=$2" "ende=$2" "rc=0" "erfolg_ziel=$1" "erfolg_ende=$2" > "$AW_STATE/nacht.env"
}
# Journal-Fixture: jüngstes „Finished“ am 2026-09-27T02:49:36+02:00.
aw_env box 2026-09-27T02:49:30+02:00 box ssh
: > "$WORK/state/fail-repo"; rm -f "$WORK/nk-rinfo-lock.log"
aw_status
assert_rc "Ziel box, Box erreichbar, Lab0 tot: rc=0" 0
[ "$(data last_run_target)|$(data lab0_reachable)|$(data box_reachable)" = "box|no|yes" ] && ok "DATEN: last_run_target=box, lab0 no, box yes" || bad "DATEN: $(data last_run_target)|$(data lab0_reachable)|$(data box_reachable)"
[ "$(data box_repo_bytes)|$(data box_quota_bytes)" = "123456789|966367641600" ] && ok "DATEN: box_repo_bytes aus rinfo --json, Quote 900 GiB" || bad "DATEN: $(data box_repo_bytes)|$(data box_quota_bytes)"
[ "$(data last_attempt_target)|$(data last_attempt_reason)" = "box|ssh" ] && ok "DATEN: last_attempt_target=box, reason=ssh" || bad "DATEN: $(data last_attempt_target)|$(data last_attempt_reason)"
assert_out "Zusammenfassung: Box erreichbar" "repo_erreichbar: ja"
[ "$(sort -u "$WORK/nk-rinfo-lock.log")" = gehalten ] && ok "Box-Abfrage unter der Repo-Sperre" || bad "Sperre bei der Box-Abfrage: $(cat "$WORK/nk-rinfo-lock.log" 2>/dev/null)"
assert_no_out "kein Repo-Pfad der Box aus rinfo im Datenblock" "mnt/notkopie/vps-borg\"}"
: > "$WORK/nk-fail"
aw_status
assert_rc "Ziel box, Box tot: rc=2" 2
[ "$(data box_reachable)|$(data box_repo_bytes)" = "no|unknown" ] && ok "DATEN: box_reachable=no, Bytes unknown" || bad "DATEN: $(data box_reachable)|$(data box_repo_bytes)"
rm -f "$WORK/state/fail-repo"
aw_status
assert_rc "Ziel box, Box tot, Lab0 da: trotzdem rc=2 (Repo des letzten Erfolgs)" 2
rm -f "$WORK/nk-fail"
aw_env lab0 2026-09-27T02:49:30+02:00
: > "$WORK/state/fail-repo"
aw_status
assert_rc "Ziel lab0, Lab0 tot, Box da: rc=2" 2
[ "$(data last_run_target)|$(data lab0_reachable)|$(data box_reachable)|$(data last_attempt_reason)" = "lab0|no|yes|none" ] && ok "DATEN: lab0, lab0 no, box yes, reason none" || bad "DATEN: $(data last_run_target)|$(data lab0_reachable)|$(data box_reachable)|$(data last_attempt_reason)"
rm -f "$WORK/state/fail-repo"; : > "$WORK/nk-fail"
aw_status
assert_rc "Ziel lab0, Lab0 da, Box tot: rc=0" 0
rm -f "$WORK/nk-fail"
# Box-Erfolg verbucht, danach endete ein Lauf ohne nacht (Drop-in weg) → lab0.
aw_env box 2026-09-20T02:00:00+02:00
: > "$WORK/state/fail-repo"
aw_status
assert_rc "Lauf nach dem Box-Erfolg ohne nacht: Ziel lab0, Lab0 tot → rc=2" 2
[ "$(data last_run_target)" = lab0 ] && ok "jüngeres Finished ohne nacht gilt als lab0" || bad "last_run_target=$(data last_run_target)"
rm -f "$WORK/state/fail-repo"
# Box als Ziel, aber kein Schlüssel mehr: nicht abfragbar heisst kein Rückweg.
aw_env box 2026-09-27T02:49:30+02:00
aw_status "$WORK/aw-leer"
assert_rc "Ziel box ohne Schlüssel: rc=2" 2
[ "$(data box_reachable)" = unknown ] && ok "DATEN: box_reachable=unknown" || bad "box_reachable=$(data box_reachable)"
# Kein Stand dieses Helfers (keine nacht.env): lab0, unbekannte Versuche.
rm -f "$AW_STATE/nacht.env" "$AW_STATE/ausweichprobe.env"
aw_status
assert_rc "ohne nacht.env: wie bisher" 0
[ "$(data last_run_target)|$(data last_attempt_target)|$(data last_attempt_reason)|$(data box_probe_result)|$(data box_probe_end)" = "lab0|unknown|unknown|none|unknown" ] \
  && ok "DATEN ohne nacht.env: lab0, unknown, unknown, none, unknown" || bad "DATEN: $(data last_run_target)|$(data last_attempt_target)|$(data last_attempt_reason)|$(data box_probe_result)|$(data box_probe_end)"
# Fremde Werte in den Zustandsdateien werden nie durchgereicht.
printf '%s\n' 'ziel=$(rm -rf /)' 'grund=ssh;evil' 'erfolg_ziel=box2' 'erfolg_ende=gestern' > "$AW_STATE/nacht.env"
printf '%s\n' 'ende=morgen' 'ergebnis=yes' > "$AW_STATE/ausweichprobe.env"
aw_status
[ "$(data last_run_target)|$(data last_attempt_target)|$(data last_attempt_reason)|$(data box_probe_result)|$(data box_probe_end)" = "lab0|unknown|unknown|none|unknown" ] \
  && ok "ungültige Werte in nacht.env/ausweichprobe.env → lab0/unknown/none" || bad "DATEN: $(data last_run_target)|$(data last_attempt_target)|$(data last_attempt_reason)|$(data box_probe_result)|$(data box_probe_end)"
assert_no_out "kein Fremdwert im Ausgabestrom" "rm -rf"
# Backup läuft: keines der Ziele wird gefragt.
aw_env box 2026-09-27T02:49:30+02:00
: > "$WORK/borgmatic-busy"; : > "$NK_LOG"
aw_status
assert_rc "Backup läuft: rc=0" 0
[ "$(data lab0_reachable)|$(data box_reachable)" = "busy|busy" ] && ok "DATEN: beide busy" || bad "DATEN: $(data lab0_reachable)|$(data box_reachable)"
[ ! -s "$NK_LOG" ] && ok "Box während des Backups nicht abgefragt" || bad "Box abgefragt"
rm -f "$WORK/borgmatic-busy"
: > "$WORK/ausweichprobe-busy"
aw_status
[ "$(data box_reachable)" = busy ] && assert_out "Ausweichprobe läuft: belegt" "repo: belegt (Ausweichprobe läuft" || bad "Ausweichprobe läuft, box_reachable=$(data box_reachable)"
rm -f "$WORK/ausweichprobe-busy"

echo "== ausweichprobe: Herkunft =="
: > "$NK_LOG"
aw_probe nk-cgroup-executor; assert_rc "ausweichprobe über den Executor abgewiesen" 64
aw_probe nk-cgroup-run; assert_rc "ausweichprobe aus einem Lauf der Tür abgewiesen" 64
aw_probe cg-borgmatic; assert_rc "ausweichprobe aus dem Nachtbackup abgewiesen" 64
[ ! -s "$NK_LOG" ] && ok "abgewiesene Proben sprechen die Box nicht an" || bad "Box angesprochen"

echo "== ausweichprobe: überspringt, wenn das Backup läuft oder der Timer naht =="
rm -f "$AW_STATE/ausweichprobe.env"
: > "$WORK/borgmatic-busy"
aw_probe cg-ausweichprobe
assert_rc "Backup läuft: übersprungen (rc=0)" 0
assert_out "Grund busy" "übersprungen (busy)"
[ "$(aw_value ausweichprobe.env grund)|$(aw_value ausweichprobe.env ergebnis)" = "busy|none" ] && ok "ausweichprobe.env: grund=busy, ergebnis=none" || bad "ausweichprobe.env: $(tr '\n' ' ' < "$AW_STATE/ausweichprobe.env")"
rm -f "$WORK/borgmatic-busy"
timer_json "$(timer_usec "$(( NOW + 2 * 3600 ))")"
aw_probe cg-ausweichprobe
assert_rc "Timer in 2 h: übersprungen" 0
assert_out "Grund frist" "übersprungen (frist)"
[ ! -s "$NK_LOG" ] && ok "übersprungene Proben sprechen die Box nicht an" || bad "Box angesprochen: $(cat "$NK_LOG")"
timer_json "$(timer_usec "$(( NOW + 4 * 3600 ))")"

echo "== ausweichprobe: check + probe, Ergebnisdatei =="
aw_probe cg-ausweichprobe
assert_rc "Probe ok (Timer in 4 h reicht)" 0
assert_out "Ergebnis ok" "cockpit-ausweichprobe: ergebnis ok (check rc=0, probe ok)"
grep -qF 'check|--only|repository|--force|--verbosity|1|--override' "$NK_LOG" && grep -qF 'extract|--archive|latest|--path|etc/borgmatic/cockpit-sources.patterns' "$NK_LOG" \
  && ok "check --only repository und extract der Probe-Datei gegen die Box" || bad "Aufrufe: $(cut -d'|' -f1 "$NK_LOG" | tr '\n' ' ')"
[ "$(aw_value ausweichprobe.env ergebnis)|$(aw_value ausweichprobe.env check_rc)|$(aw_value ausweichprobe.env probe)|$(aw_value ausweichprobe.env grund)" = "ok|0|ok|-" ] \
  && ok "ausweichprobe.env: ok, check_rc=0, probe=ok" || bad "ausweichprobe.env: $(tr '\n' ' ' < "$AW_STATE/ausweichprobe.env")"
[ "$(stat -c '%a %U' "$AW_STATE/ausweichprobe.env")" = "640 root" ] && ok "ausweichprobe.env root 0640" || bad "ausweichprobe.env $(stat -c '%a %U' "$AW_STATE/ausweichprobe.env")"
PROBE_END="$(aw_value ausweichprobe.env ende)"
aw_status
[ "$(data box_probe_result)|$(data box_probe_end)" = "ok|$PROBE_END" ] && ok "DATEN: box_probe_result=ok, box_probe_end aus der Datei" || bad "DATEN: $(data box_probe_result)|$(data box_probe_end)"
timer_json "$(timer_usec "$(( NOW + 1 * 3600 ))")"
aw_probe cg-ausweichprobe
[ "$(aw_value ausweichprobe.env ergebnis)|$(aw_value ausweichprobe.env ende)|$(aw_value ausweichprobe.env grund)" = "ok|$PROBE_END|frist" ] \
  && ok "übersprungene Probe lässt das letzte Ergebnis stehen" || bad "ausweichprobe.env: $(tr '\n' ' ' < "$AW_STATE/ausweichprobe.env")"
timer_json "$(timer_usec "$(( NOW + 16 * 3600 ))")"
printf 'geändert\n' >> "$NK_ROOT/etc/borgmatic/cockpit-sources.patterns"
aw_probe cg-ausweichprobe
assert_rc "Live-Datei nach dem Archiv geändert: Wiederherstellung trotzdem bewiesen" 0
[ "$(aw_value ausweichprobe.env ergebnis)|$(aw_value ausweichprobe.env probe)" = "ok|abweichend" ] && ok "ausweichprobe.env: ok, probe=abweichend" || bad "ausweichprobe.env: $(tr '\n' ' ' < "$AW_STATE/ausweichprobe.env")"
cp "$WORK/nk-archived-probe" "$NK_ROOT/etc/borgmatic/cockpit-sources.patterns"
: > "$WORK/nk-check-fail"
aw_probe cg-ausweichprobe
assert_rc "check mit Befund: rc=1" 1
[ "$(aw_value ausweichprobe.env ergebnis)|$(aw_value ausweichprobe.env check_rc)" = "failed|1" ] && ok "ausweichprobe.env: failed, check_rc=1" || bad "ausweichprobe.env: $(tr '\n' ' ' < "$AW_STATE/ausweichprobe.env")"
aw_status
[ "$(data box_probe_result)" = failed ] && ok "DATEN: box_probe_result=failed" || bad "box_probe_result=$(data box_probe_result)"
rm -f "$WORK/nk-check-fail"
: > "$WORK/nk-no-extract"
aw_probe cg-ausweichprobe
assert_rc "nichts extrahiert: rc=1" 1
[ "$(aw_value ausweichprobe.env ergebnis)|$(aw_value ausweichprobe.env probe)" = "failed|fehlgeschlagen" ] && ok "ausweichprobe.env: failed, probe=fehlgeschlagen" || bad "ausweichprobe.env: $(tr '\n' ' ' < "$AW_STATE/ausweichprobe.env")"
rm -f "$WORK/nk-no-extract"

echo "== Ausweichziel: nie prune/compact/delete/repair, nie Lab0 über die Box-Overrides =="
if grep -qE '(^| )(prune|compact|delete|rdelete|recreate|break-lock)( |$)|--repair' "$WORK/borgmatic.log"; then
  bad "verbotene Aktion: $(grep -E 'prune|compact|delete|recreate|break-lock|--repair' "$WORK/borgmatic.log" | head -n 2)"
else
  ok "kein prune/compact/delete/recreate/break-lock/--repair in allen Pfaden"
fi
awk -F'|' '{ print $1 }' "$NK_LOG" | sort -u | grep -vxE 'create|list|rinfo|check|extract' >/dev/null \
  && bad "Box-Aktion ausserhalb der Liste: $(awk -F'|' '{ print $1 }' "$NK_LOG" | sort -u | tr '\n' ' ')" \
  || ok "gegen die Box nur create/list/rinfo/check/extract"
[ "$(grep -cF -- "$NK_REPO_OVERRIDE" "$NK_LOG")" = "$(wc -l < "$NK_LOG")" ] && ok "jeder Box-Aufruf nur gegen das Notkopie-Repo" || bad "Box-Aufruf ohne Notkopie-Ziel"
for fn in run_nacht run_ausweichprobe status_query nacht_state ausweichprobe_write; do
  if grep -qE '\b(prune|compact|rdelete|recreate|break-lock)\b|--repair|config\.yaml' < <(sed -n "/^$fn()/,/^}/p" "$HELPER"); then
    bad "$fn kennt eine löschende Aktion oder liest config.yaml"
  else
    ok "$fn: keine löschende Aktion, kein config.yaml (Quelltext)"
  fi
done

echo
printf 'bestanden: %s, fehlgeschlagen: %s\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
