#!/bin/bash
# ============================================================================
# cockpit-self-update-action.test.sh — offline simulation harness for the
# typed self-update module:
#   deploy/helpers/cockpit-self-update-action   (outer, sudo target)
#   deploy/helpers/cockpit-self-update-run      (inner deploy/activate runner)
#
# Runs entirely against fixtures: a local bare "origin" repository, a stub
# deploy script, stub systemctl/systemd-run/curl/ip binaries and real unix
# sockets below a mktemp directory. Nothing outside the fixture directory is
# touched. The systemctl stub simulates the one-shot deploy unit by executing
# the runner exactly like wireguard-ops-cockpit-self-update@.service would;
# the systemd-run stub runs `--pipe` commands (the review diff unit) in place.
#
# Call (as root; the helper refuses to run as anything else):
#   sudo bash test/cockpit-self-update-action.test.sh
#
# Exit 0 = all checks green.
# ============================================================================
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
HELPER="$REPO/deploy/helpers/cockpit-self-update-action"
RUNNER="$REPO/deploy/helpers/cockpit-self-update-run"

if [ "$(id -u)" -ne 0 ]; then
  echo "FEHLER: bitte als root ausführen: sudo bash $0" >&2
  exit 2
fi
for tool in git python3 flock; do
  command -v "$tool" >/dev/null 2>&1 || { echo "FEHLER: $tool fehlt" >&2; exit 2; }
done
[ -f "$HELPER" ] && [ -x "$RUNNER" ] || { echo "FEHLER: Moduldateien fehlen in $REPO/deploy/helpers" >&2; exit 2; }

FIX="$(mktemp -d "${TMPDIR:-/tmp}/cockpit-selfupd-test.XXXXXX")"
SOCK_PID=""
KEEP_FIXTURE="${COCKPIT_SELFUPD_KEEP:-0}"
cleanup() {
  [ -n "$SOCK_PID" ] && kill "$SOCK_PID" 2>/dev/null
  if [ "$KEEP_FIXTURE" != "1" ]; then rm -rf "$FIX"; fi
}
trap cleanup EXIT

PASS=0
FAIL=0
check() { # check <name> <rc:0=ok> [detail]
  if [ "$2" -eq 0 ]; then
    PASS=$((PASS + 1))
    echo "PASS  $1"
  else
    FAIL=$((FAIL + 1))
    echo "FAIL  $1${3:+ — $3}"
  fi
}
json_get() { # json_get <file> <dotted.path>; prints value (strings raw, bools true/false)
  python3 - "$1" "$2" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        value = json.load(handle)
except Exception:
    print("unreadable")
    raise SystemExit
for part in sys.argv[2].split("."):
    value = value.get(part) if isinstance(value, dict) else None
if value is None:
    print("null")
elif value is True:
    print("true")
elif value is False:
    print("false")
else:
    print(value)
PY
}
expect_json() { # expect_json <name> <file> <path> <expected>
  local got
  got="$(json_get "$2" "$3")"
  check "$1" "$([ "$got" = "$4" ] && echo 0 || echo 1)" "want=$4 got=$got"
}

# --------------------------------------------------------------------------
# Fixture repository: origin with merged C1, C2, C4 and unmerged C3
# --------------------------------------------------------------------------
export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@test
export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@test
ORIGIN="$FIX/origin.git"
WORK="$FIX/work"
CLONE="$FIX/repo"
git init --bare -q --initial-branch=main "$ORIGIN"
git init -q --initial-branch=main "$WORK"
git -C "$WORK" remote add origin "$ORIGIN"
echo one > "$WORK/a.txt"
# Base versions of the files the pre-install review classifies (S10-S12).
mkdir -p "$WORK/apps/api/src" "$WORK/apps/executor-broker/src" "$WORK/deploy/helpers" "$WORK/deploy/sudoers" \
  "$WORK/.github/workflows" "$WORK/test"
cat > "$WORK/apps/api/src/hermes-security.ts" <<'FIXTURE'
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export function hashCanonical(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function signEnvelope(unsigned: Record<string, unknown>, signingSecret: string): string {
  return createHmac("sha256", signingSecret).update(JSON.stringify(unsigned)).digest("hex");
}

export function verifyExecutionEnvelopeSignature(envelope: { digest: string }, signingSecret: string): boolean {
  const { digest, ...unsigned } = envelope;
  const expected = signEnvelope(unsigned, signingSecret);
  if (!/^[a-f0-9]{64}$/.test(digest)) return false;
  return timingSafeEqual(Buffer.from(digest, "hex"), Buffer.from(expected, "hex"));
}

export function normalizeEvidence(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
FIXTURE
cat > "$WORK/apps/executor-broker/src/index.mjs" <<'FIXTURE'
import { createHmac } from "node:crypto";
const secret = process.env.SECRET || "";
function signature(payload) { return createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex"); }
export function validateRequest(value) {
  if (!value || typeof value.signature !== "string") throw new Error("invalid signed request");
  if (value.signature !== signature(value.payload)) throw new Error("invalid request signature");
  return value.payload;
}
// fixture padding so the execute() hunk stays separate
// fixture padding
// fixture padding
// fixture padding
// fixture padding
// fixture padding
// fixture padding
export function execute(payload) {
  return { ok: true, action: payload.action };
}
FIXTURE
cat > "$WORK/deploy/helpers/cockpit-capability-action" <<'FIXTURE'
#!/usr/bin/node
function fail(message) { process.stderr.write(message); process.exit(64); }
function verifyEnvelope(envelope) {
  if (!envelope || typeof envelope.digest !== "string") fail("invalid execution envelope");
  return true;
}
verifyEnvelope(JSON.parse("{}"));
FIXTURE
echo 'echo fixture self-update helper' > "$WORK/deploy/helpers/cockpit-self-update-action"
echo 'cockpit-executor ALL=(root) NOPASSWD: /usr/local/sbin/cockpit-service-action *' > "$WORK/deploy/sudoers/cockpit-executor"
echo 'Defaults:wgops !requiretty' > "$WORK/deploy/sudoers/wireguard-ops-cockpit"
echo 'export const port = 3001;' > "$WORK/apps/api/src/app.ts"
printf '{\n  "name": "fixture",\n  "dependencies": {}\n}\n' > "$WORK/package.json"
cat > "$WORK/package-lock.json" <<'FIXTURE'
{
  "name": "fixture",
  "lockfileVersion": 3,
  "packages": {
    "": {
      "name": "fixture"
    }
  }
}
FIXTURE
printf 'name: ci\non: push\n' > "$WORK/.github/workflows/ci.yml"
echo 'exit 0' > "$WORK/test/example.test.sh"
echo 'fixture readme' > "$WORK/README.md"
git -C "$WORK" add -A && git -C "$WORK" commit -qm "C1 initial"
git -C "$WORK" push -q origin main
echo two > "$WORK/b.txt"
git -C "$WORK" add b.txt && git -C "$WORK" commit -qm "C2 merged"
git -C "$WORK" push -q origin main
git -C "$WORK" checkout -qb feat
echo three > "$WORK/c.txt"
git -C "$WORK" add c.txt && git -C "$WORK" commit -qm "C3 unmerged"
git -C "$WORK" push -q origin feat
git -C "$WORK" checkout -q main
echo four > "$WORK/d.txt"
git -C "$WORK" add d.txt && git -C "$WORK" commit -qm "C4 merged"
git -C "$WORK" push -q origin main
C1="$(git -C "$WORK" rev-parse main~2)"
C2="$(git -C "$WORK" rev-parse main~1)"
C4="$(git -C "$WORK" rev-parse main)"
C3="$(git -C "$WORK" rev-parse feat)"
git clone -q "$ORIGIN" "$CLONE"

# Like a real deployment: the state file already exists (written by the
# reviewed deploy script of the last rollout) before the first self-update.
mkdir -p "$FIX/state"
cat > "$FIX/state/state.json" <<EOF
{"version":1,"deployed_commit":"$C1","previous_commit":null,"updated_at":"2026-09-25T17:00:00Z","updated_by":"manual-rollout","web_url":"https://10.0.0.5:18181","activation":{"status":"synchronous","checked_at":"2026-09-25T17:00:00Z"}}
EOF

# --------------------------------------------------------------------------
# Stub tools and fixture scripts
# --------------------------------------------------------------------------
mkdir -p "$FIX/bin" "$FIX/state" "$FIX/logs"

cat > "$FIX/bin/systemctl" <<EOF
#!/bin/bash
# fixture stub: simulates systemctl for helper + runner. "start" of the
# self-update deploy unit executes the runner like the real unit would.
case "\${1:-}" in
  reset-failed) exit 0 ;;
  start)
    unit="\${2:-}"
    instance="\${unit#wireguard-ops-cockpit-self-update@}"
    instance="\${instance%.service}"
    [ -n "\$instance" ] && [ "\$instance" != "\$unit" ] || exit 1
    echo "start: \$unit" >> "$FIX/record.log"
    # like the real unit: the runner's output goes to the journal, not to the
    # caller's stdout; the helper reads the result file afterwards.
    exec "\$COCKPIT_SELF_UPDATE_RUN_PATH" deploy "\$instance" >> "$FIX/unit.log" 2>&1
    ;;
  restart)
    echo "restart: \$*" >> "$FIX/record.log"
    # S16: the restart swaps the web container onto the tagged image, unless
    # the test simulates a web unit that leaves the old container running.
    if [ -e "$FIX/docker-tag" ] && [ ! -e "$FIX/web-stale" ]; then cp "$FIX/docker-tag" "$FIX/docker-running"; fi
    # S17d: one failing restart (the activation), the rollback's restart works
    if [ -e "$FIX/restart-fail-once" ]; then rm -f "$FIX/restart-fail-once"; exit 1; fi
    # S17f: with a unit directory, a unit without a file is not found (rc 5 like systemctl)
    if [ -d "$FIX/units" ]; then
      for unit in "\${@:2}"; do
        [ -e "$FIX/units/\$unit" ] || { echo "Failed to restart \$unit.service: Unit \$unit.service not found." >&2; exit 5; }
      done
    fi
    exit "\${FIX_RESTART_RC:-0}"
    ;;
  stop)
    echo "stop: \$*" >> "$FIX/record.log"
    rm -f "$FIX/running/\${2:-}"
    exit 0 ;;
  is-active)
    # S17f: a unit without a file is active only while its orphan still runs
    if [ -d "$FIX/units" ] && [ ! -e "$FIX/units/\${3:-}" ]; then
      [ -e "$FIX/running/\${3:-}" ] && exit 0
      exit 3
    fi
    # S18: services still starting — the first N checks fail, then they are
    # up; the late broker socket comes up only with the call named in
    # late-sock-at (the last service check of the successful try), so the
    # first socket check, right after it, finds it still missing
    if [ -s "$FIX/late-sock-at" ]; then
      calls="\$(( \$(cat "$FIX/isactive-calls" 2>/dev/null || echo 0) + 1 ))"
      echo "\$calls" > "$FIX/isactive-calls"
      if [ "\$calls" -eq "\$(cat "$FIX/late-sock-at")" ]; then
        rm -f "$FIX/late-sock-at"
        ( sleep 0.5; exec python3 "$FIX/mksock.py" 60 "$FIX/sock-late.sock" ) > /dev/null 2>&1 &
        echo "\$!" > "$FIX/late-sock.pid"
      fi
    fi
    if [ -s "$FIX/isactive-fail-left" ]; then
      left="\$(cat "$FIX/isactive-fail-left")"
      if [ "\$left" -gt 0 ]; then echo "\$((left - 1))" > "$FIX/isactive-fail-left"; exit 3; fi
    fi
    exit "\${FIX_ISACTIVE_RC:-0}" ;;
  show)
    if [ -d "$FIX/units" ] && [ "\${2:-}" = "-p" ] && [ "\${3:-}" = "LoadState" ]; then
      [ -e "$FIX/units/\${5:-}" ] && echo loaded || echo not-found
      exit 0
    fi
    echo "Thu 2026-09-25 18:00:00 UTC"; exit 0 ;;
  *) exit 0 ;;
esac
EOF
chmod 755 "$FIX/bin/systemctl"

cat > "$FIX/bin/systemd-run" <<EOF
#!/bin/bash
echo "systemd-run: \$*" >> "$FIX/record.log"
# --pipe (the review diff unit): run the command in place like the transient
# unit would, output and exit code included. Otherwise (activation timer):
# record only.
for arg in "\$@"; do
  if [ "\$arg" = "--pipe" ]; then
    while [ "\$#" -gt 0 ] && [ "\${1#--}" != "\$1" ]; do shift; done
    exec "\$@"
  fi
done
exit "\${FIX_SYSTEMDRUN_RC:-0}"
EOF
chmod 755 "$FIX/bin/systemd-run"

cat > "$FIX/bin/curl" <<'EOF'
#!/bin/bash
# fixture stub: canned answers for the health checks; "-w %{http_code}" mode
# prints a status code, body mode prints the payload for health URLs.
url=""
want_code="no"
for a in "$@"; do
  case "$a" in
    '%{http_code}') want_code="yes" ;;
    http://*|https://*) url="$a" ;;
  esac
done
code="${FIX_CURL_CODE:-200}"
body='{"ok":true}'
case "$url" in
  *badapi*) body='{"ok":false}' ;;
  *badweb*) code=500 ;;
esac
# S19: FIX_HEALTH_SEQ names a file of health bodies, one per call; the last
# one stays (the API's job count while the activation waits).
if [ -n "${FIX_HEALTH_SEQ:-}" ] && [ -s "$FIX_HEALTH_SEQ" ] && [ "$want_code" = "no" ]; then
  body="$(head -n 1 "$FIX_HEALTH_SEQ")"
  [ "$(wc -l < "$FIX_HEALTH_SEQ")" -gt 1 ] && sed -i 1d "$FIX_HEALTH_SEQ"
fi
if [ "$want_code" = "yes" ]; then echo "$code"; exit 0; fi
[ "$code" = "200" ] || exit 22
printf '%s' "$body"
EOF
chmod 755 "$FIX/bin/curl"

cat > "$FIX/bin/docker" <<EOF
#!/bin/bash
# fixture stub (S16): the web image tag and the running web container.
case "\$*" in
  "image inspect --format {{.Id}} fixture-web") cat "$FIX/docker-tag" 2>/dev/null || exit 1 ;;
  "inspect --format {{.State.Running}} {{.Image}} fixture-web-1")
    [ -e "$FIX/docker-stopped" ] && running=false || running=true
    echo "\$running \$(cat "$FIX/docker-running")" ;;
  *) echo "unexpected docker call: \$*" >&2; exit 1 ;;
esac
EOF
chmod 755 "$FIX/bin/docker"

cat > "$FIX/bin/ip" <<'EOF'
#!/bin/bash
# fixture stub: reports a WireGuard address unless the test hides it.
echo "1: lo    inet 127.0.0.1/8 scope host lo"
if [ "${FIX_WG_PRESENT:-1}" = "1" ]; then
  echo "2: wg0   inet ${FIX_WG_IP:-10.0.0.5}/24 scope global wg0"
fi
EOF
chmod 755 "$FIX/bin/ip"

cat > "$FIX/write-state.py" <<'EOF'
import json
import os
import sys

fix = os.environ["DEPLOY_FIX"]
sha = sys.argv[1]
path = os.path.join(fix, "state", "state.json")
try:
    with open(path, "r", encoding="utf-8") as handle:
        old = json.load(handle)
except Exception:
    old = {}
previous = old.get("previous_commit")
if old.get("deployed_commit") and old.get("deployed_commit") != sha:
    previous = old.get("deployed_commit")
state = {
    "version": 1, "deployed_commit": sha, "previous_commit": previous,
    "updated_at": "2026-09-25T18:00:00Z", "updated_by": "self-update",
    "web_url": "https://10.0.0.5:18181", "activation": {"status": "pending"},
}
if os.path.exists(os.path.join(fix, "web-image-on")):  # S16: a deploy script that builds a web image
    state["web_image"] = {"commit": sha, "name": "fixture-web", "id": "sha256:neu", "container": "fixture-web-1"}
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(state, handle, sort_keys=True)
os.replace(tmp, path)
EOF
chmod 644 "$FIX/write-state.py"

make_deploy() { # make_deploy <path> <mode: ok|bad|slow>
  cat > "$1" <<EOF
#!/bin/bash
# fixture deploy script (mode=$2): mimics the reviewed deploy script contract.
set -euo pipefail
echo "deploy-call commit=\${REPO_COMMIT:-} restart_mode=\${COCKPIT_RESTART_MODE:-} source=\${COCKPIT_SELF_UPDATE_SOURCE:-}" >> "$FIX/invocations.log"
if [ "\${COCKPIT_RESTART_MODE:-}" != "defer" ] && [ "$2" = "ok" ]; then
  echo "deploy-call without deferred restarts" >> "$FIX/invocations.log"
fi
EOF
  case "$2" in
    ok)
      cat >> "$1" <<EOF
git -C "$CLONE" checkout --quiet --detach "\${REPO_COMMIT}"
DEPLOY_FIX="$FIX" python3 "$FIX/write-state.py" "\${REPO_COMMIT}"
exit 0
EOF
      ;;
    slow)
      cat >> "$1" <<EOF
sleep "\${DEPLOY_SLEEP:-2}"
git -C "$CLONE" checkout --quiet --detach "\${REPO_COMMIT}"
DEPLOY_FIX="$FIX" python3 "$FIX/write-state.py" "\${REPO_COMMIT}"
exit 0
EOF
      ;;
    bad)
      cat >> "$1" <<'EOF'
exit 7
EOF
      ;;
  esac
  chmod 755 "$1"
}
make_deploy "$FIX/deploy-ok.sh" ok
make_deploy "$FIX/deploy-bad.sh" bad
make_deploy "$FIX/deploy-slow.sh" slow

# Real unix sockets for the sockets check (bound by a sleeper process).
cat > "$FIX/mksock.py" <<'EOF'
import socket
import sys
import time

for path in sys.argv[2:]:
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    server.listen(1)
time.sleep(int(sys.argv[1]))
EOF
python3 "$FIX/mksock.py" 600 "$FIX/sock-a.sock" "$FIX/sock-b.sock" &
SOCK_PID=$!
sleep 0.5

# --------------------------------------------------------------------------
# Module environment (all hooks; production defaults are never touched)
# --------------------------------------------------------------------------
export COCKPIT_SELF_UPDATE_REPO_DIR="$CLONE"
export COCKPIT_SELF_UPDATE_DEPLOY_SH="$FIX/deploy-ok.sh"
export COCKPIT_SELF_UPDATE_STATE_DIR="$FIX/state"
export COCKPIT_SELF_UPDATE_LOG_DIR="$FIX/logs"
export COCKPIT_SELF_UPDATE_SYSTEMCTL="$FIX/bin/systemctl"
export COCKPIT_SELF_UPDATE_SYSTEMD_RUN="$FIX/bin/systemd-run"
export COCKPIT_SELF_UPDATE_CURL="$FIX/bin/curl"
export COCKPIT_SELF_UPDATE_IP="$FIX/bin/ip"
export COCKPIT_SELF_UPDATE_DOCKER="$FIX/bin/docker"
export COCKPIT_SELF_UPDATE_ALLOWED_REMOTE="$ORIGIN"
export COCKPIT_SELF_UPDATE_ACTIVATION_DELAY="1"
export COCKPIT_SELF_UPDATE_VERIFY_RETRIES="2"
export COCKPIT_SELF_UPDATE_VERIFY_DELAY="1"
export COCKPIT_SELF_UPDATE_SERVICES="fixture-svc-a fixture-svc-b"
export COCKPIT_SELF_UPDATE_SOCKETS="$FIX/sock-a.sock $FIX/sock-b.sock"
export COCKPIT_SELF_UPDATE_RUN_PATH="$RUNNER"
export COCKPIT_SELF_UPDATE_WG_IP="10.0.0.5"
export COCKPIT_SELF_UPDATE_API_HEALTH_URL="http://127.0.0.1:3001/api/health"
export COCKPIT_SELF_UPDATE_TTYD_URL="http://127.0.0.1:7681/terminal/"
# S1-S16 run without the Lab0 safety net (as on the VPS); S17 installs a stub.
export COCKPIT_SELF_UPDATE_SNAPSHOT="$FIX/no-snapshot-helper"
export DEPLOY_FIX="$FIX"
export FIX

echo "== cockpit self-update — Offline-Simulation =="
echo "Helper: $HELPER"
echo "Runner: $RUNNER"
echo "Fixture: $FIX"
echo

review_hash() { # review_hash <sha> <out-file>; runs the helper's diff form, prints diffSha256
  "$HELPER" diff "$1" > "$2" 2> "$2.err" || true
  json_get "$2" diffSha256
}
file_sum() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }
ZERO_HASH="$(printf '0%.0s' $(seq 1 64))"

# --------------------------------------------------------------------------
# S1: happy path — review diff C1..C2, update to C2 with the reviewed hash,
# pre-activation verify, scheduled activation, then run the activation (as
# the timer unit would) and check the outcome.
# --------------------------------------------------------------------------
echo "--- S1: happy path (C2)"
: > "$FIX/record.log"
"$HELPER" diff "$C2" > "$FIX/s1-diff.out" 2> "$FIX/s1-diff.err"
rc=$?
check "S1 diff rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc stderr=$(head -c 300 "$FIX/s1-diff.err")"
expect_json "S1 diff base=C1 (state)" "$FIX/s1-diff.out" "base" "$C1"
expect_json "S1 diff sha=C2" "$FIX/s1-diff.out" "sha" "$C2"
check "S1 diff ran as a transient piped unit" \
  "$(grep -q -- "systemd-run: --wait --pipe --collect --quiet --unit=wireguard-ops-cockpit-self-update-diff-" "$FIX/record.log" && echo 0 || echo 1)" \
  "$(cat "$FIX/record.log" 2>/dev/null)"
H2="$(json_get "$FIX/s1-diff.out" diffSha256)"
: > "$FIX/record.log"
: > "$FIX/invocations.log"
"$HELPER" "$C2" "$H2" > "$FIX/s1.out" 2> "$FIX/s1.err"
rc=$?
check "S1 helper rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc stderr=$(head -c 300 "$FIX/s1.err")"
expect_json "S1 stdout ok:true" "$FIX/s1.out" "ok" "true"
expect_json "S1 stdout sha=C2" "$FIX/s1.out" "sha" "$C2"
expect_json "S1 stdout phase=awaiting-activation" "$FIX/s1.out" "phase" "awaiting-activation"
expect_json "S1 stdout activation scheduled" "$FIX/s1.out" "activation.status" "scheduled"
expect_json "S1 result file sha=C2" "$FIX/state/last-result.json" "sha" "$C2"
expect_json "S1 result verification ok" "$FIX/state/last-result.json" "verification.api_health" "ok"
expect_json "S1 result web ok" "$FIX/state/last-result.json" "verification.web" "ok"
expect_json "S1 result review matched" "$FIX/state/last-result.json" "review.match" "true"
expect_json "S1 result review base=C1" "$FIX/state/last-result.json" "review.base" "$C1"
expect_json "S1 state deployed=C2" "$FIX/state/state.json" "deployed_commit" "$C2"
expect_json "S1 state previous=C1" "$FIX/state/state.json" "previous_commit" "$C1"
check "S1 unit instance carries the reviewed hash" \
  "$(grep -q "start: wireguard-ops-cockpit-self-update@$C2-$H2.service" "$FIX/record.log" && echo 0 || echo 1)" \
  "$(cat "$FIX/record.log" 2>/dev/null)"
check "S1 deploy ran with REPO_COMMIT=C2 and defer" \
  "$(grep -q "deploy-call commit=$C2 restart_mode=defer source=self-update" "$FIX/invocations.log" && echo 0 || echo 1)" \
  "$(cat "$FIX/invocations.log" 2>/dev/null)"
check "S1 activation scheduled via systemd-run" \
  "$(grep -q "systemd-run:.*activate $C2" "$FIX/record.log" && echo 0 || echo 1)" \
  "$(cat "$FIX/record.log" 2>/dev/null)"
check "S1 no service restart before activation" \
  "$(grep -q "restart:" "$FIX/record.log" && echo 1 || echo 0)" ""

"$RUNNER" activate "$C2" > "$FIX/s1-act.out" 2>&1
arc=$?
check "S1 activate rc=0" "$([ "$arc" -eq 0 ] && echo 0 || echo 1)" "rc=$arc $(head -c 300 "$FIX/s1-act.out")"
check "S1 activate restarted the services" \
  "$(grep -q "restart: restart fixture-svc-a fixture-svc-b" "$FIX/record.log" && echo 0 || echo 1)" \
  "$(cat "$FIX/record.log" 2>/dev/null)"
expect_json "S1 state activation ok" "$FIX/state/state.json" "activation.status" "ok"
expect_json "S1 result activation ok" "$FIX/state/last-result.json" "activation.status" "ok"
expect_json "S1 result phase=activated" "$FIX/state/last-result.json" "phase" "activated"

# --------------------------------------------------------------------------
# S2: usage refusals (helper argument form); nothing reaches the deploy script
# --------------------------------------------------------------------------
echo "--- S2: usage refusals"
: > "$FIX/invocations.log"
"$HELPER" > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 no argument -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" status extra > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 status with extra argument -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" abc123 > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 short sha -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" "$(printf '%s' "$C2" | tr '[:lower:]' '[:upper:]')" "$H2" > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 uppercase sha -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" --help > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 option form -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" "$C4" > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 bare sha (unreviewed update) -> 65" \
  "$([ "$rc" -eq 65 ] && grep -q "unreviewed update refused" "$FIX/s2.err" && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s2.err")"
"$HELPER" "$C4" "$(printf '%s' "$H2" | tr '[:lower:]' '[:upper:]')" > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 uppercase diff hash -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" "$C4" "${H2:0:63}" > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 short diff hash -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" "$C4" "$H2" extra > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 update with extra argument -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" diff > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 diff without sha -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" diff "$C4" extra > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 diff with extra argument -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" diff abc123 > /dev/null 2> "$FIX/s2.err"; rc=$?
check "S2 diff short sha -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc"
check "S2 no deploy script call" "$([ -s "$FIX/invocations.log" ] && echo 1 || echo 0)" "$(cat "$FIX/invocations.log")"

# --------------------------------------------------------------------------
# S3: unmerged commit refused (merged review chains only), also for diff
# --------------------------------------------------------------------------
echo "--- S3: unmerged commit"
"$HELPER" "$C3" "$ZERO_HASH" > /dev/null 2> "$FIX/s3.err"; rc=$?
check "S3 helper rc=65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s3.err")"
expect_json "S3 result code=65" "$FIX/state/last-result.json" "code" "65"
expect_json "S3 result phase=check" "$FIX/state/last-result.json" "phase" "check"
expect_json "S3 state deployed unchanged (C2)" "$FIX/state/state.json" "deployed_commit" "$C2"
before="$(file_sum "$FIX/state/last-result.json")"
"$HELPER" diff "$C3" > /dev/null 2> "$FIX/s3-diff.err"; rc=$?
check "S3 diff of unmerged commit -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s3-diff.err")"
check "S3 refused diff leaves last-result untouched" "$([ "$before" = "$(file_sum "$FIX/state/last-result.json")" ] && echo 0 || echo 1)" ""

# --------------------------------------------------------------------------
# S4: deploy script failure (rc=7) -> 69, state of the last good stand stays
# --------------------------------------------------------------------------
echo "--- S4: deploy failure"
H4="$(review_hash "$C4" "$FIX/s4-diff.out")"
: > "$FIX/record.log"
COCKPIT_SELF_UPDATE_DEPLOY_SH="$FIX/deploy-bad.sh" "$HELPER" "$C4" "$H4" > /dev/null 2> "$FIX/s4.err"; rc=$?
check "S4 helper rc=69" "$([ "$rc" -eq 69 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s4.err")"
expect_json "S4 result phase=deploy" "$FIX/state/last-result.json" "phase" "deploy"
expect_json "S4 result deploy exit_code=7" "$FIX/state/last-result.json" "deploy.exit_code" "7"
expect_json "S4 state deployed unchanged (C2)" "$FIX/state/state.json" "deployed_commit" "$C2"
expect_json "S4 rollback reference = C2" "$FIX/state/last-result.json" "previous_commit" "$C2"
check "S4 no activation scheduled" "$(grep -q "systemd-run:.*activate" "$FIX/record.log" && echo 1 || echo 0)" ""

# --------------------------------------------------------------------------
# S5: pre-activation verification failure -> 68, activation stays unscheduled
# --------------------------------------------------------------------------
echo "--- S5: verification failure"
: > "$FIX/record.log"
COCKPIT_SELF_UPDATE_API_HEALTH_URL="http://127.0.0.1:3001/api/health-badapi" "$HELPER" "$C4" "$H4" > /dev/null 2> "$FIX/s5.err"; rc=$?
check "S5 helper rc=68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s5.err")"
expect_json "S5 result phase=verify" "$FIX/state/last-result.json" "phase" "verify"
expect_json "S5 state activation not-activated" "$FIX/state/state.json" "activation.status" "not-activated"
expect_json "S5 rollback reference = C2" "$FIX/state/last-result.json" "previous_commit" "$C2"
check "S5 no activation scheduled" "$(grep -q "systemd-run:.*activate" "$FIX/record.log" && echo 1 || echo 0)" ""

# --------------------------------------------------------------------------
# S6: concurrency — second attempt while one is running -> 66
# (S5's deploy script already recorded C4, so the reviewed diff is C4..C4.)
# --------------------------------------------------------------------------
echo "--- S6: concurrency"
H6="$(review_hash "$C4" "$FIX/s6-diff.out")"
: > "$FIX/invocations.log"
DEPLOY_SLEEP=3 COCKPIT_SELF_UPDATE_DEPLOY_SH="$FIX/deploy-slow.sh" "$HELPER" "$C4" "$H6" > "$FIX/s6a.out" 2>&1 &
BG=$!
sleep 1
COCKPIT_SELF_UPDATE_DEPLOY_SH="$FIX/deploy-slow.sh" "$HELPER" "$C1" "$ZERO_HASH" > /dev/null 2> "$FIX/s6b.err"; rc=$?
wait "$BG"
check "S6 second attempt -> 66" "$([ "$rc" -eq 66 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s6b.err")"
expect_json "S6 first attempt completed ok" "$FIX/s6a.out" "ok" "true"

# --------------------------------------------------------------------------
# S7: deploy script permission refusal -> 67
# --------------------------------------------------------------------------
echo "--- S7: deploy script permissions"
chmod 777 "$FIX/deploy-ok.sh"
"$HELPER" "$C4" "$H6" > /dev/null 2> "$FIX/s7.err"; rc=$?
chmod 755 "$FIX/deploy-ok.sh"
check "S7 world-writable deploy script -> 67" "$([ "$rc" -eq 67 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s7.err")"

# --------------------------------------------------------------------------
# S8: origin mismatch (allowlisted repository only) -> 65
# --------------------------------------------------------------------------
echo "--- S8: origin mismatch"
COCKPIT_SELF_UPDATE_ALLOWED_REMOTE="$FIX/other.git" "$HELPER" "$C4" "$H6" > /dev/null 2> "$FIX/s8.err"; rc=$?
check "S8 foreign origin -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s8.err")"
COCKPIT_SELF_UPDATE_ALLOWED_REMOTE="$FIX/other.git" "$HELPER" diff "$C4" > /dev/null 2> "$FIX/s8-diff.err"; rc=$?
check "S8 diff with foreign origin -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s8-diff.err")"

# S8b: without the override both names of the one repository pass the origin
# check (rename wireguard-ops-cockpit -> hostdoor, card t_05754d79), nothing else
# does. GIT_ALLOW_PROTOCOL=file keeps the test offline: a GitHub origin that
# passes the check ends at the fetch (67), a refused one before it (65).
echo "--- S8b: both repository names without the override"
env -u COCKPIT_SELF_UPDATE_ALLOWED_REMOTE "$HELPER" diff "$C4" > /dev/null 2> "$FIX/s8b-local.err"; rc=$?
check "S8b default list refuses a local origin -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s8b-local.err")"
for s8b_url in https://github.com/JSchmid6/hostdoor.git https://github.com/JSchmid6/wireguard-ops-cockpit.git \
    https://github.com/JSchmid6/hostdoor https://github.com/evil/hostdoor.git; do
  git -C "$CLONE" remote set-url origin "$s8b_url"
  env -u COCKPIT_SELF_UPDATE_ALLOWED_REMOTE GIT_ALLOW_PROTOCOL=file "$HELPER" diff "$C4" > /dev/null 2> "$FIX/s8b.err"; rc=$?
  case "$s8b_url" in
    *JSchmid6/hostdoor.git|*JSchmid6/wireguard-ops-cockpit.git)
      check "S8b $s8b_url passes the origin check (fetch -> 67)" "$([ "$rc" -eq 67 ] && grep -q 'git fetch failed' "$FIX/s8b.err" && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s8b.err")" ;;
    *)
      check "S8b $s8b_url refused -> 65" "$([ "$rc" -eq 65 ] && grep -q 'not the allowlisted repository' "$FIX/s8b.err" && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s8b.err")" ;;
  esac
done
git -C "$CLONE" remote set-url origin "$ORIGIN"

# --------------------------------------------------------------------------
# S9: status (read-only) after the runs above
# --------------------------------------------------------------------------
echo "--- S9: status"
"$HELPER" status > "$FIX/s9.out" 2> "$FIX/s9.err"; rc=$?
check "S9 status rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s9.err")"
expect_json "S9 status ok:true" "$FIX/s9.out" "ok" "true"
expect_json "S9 status has deployed_commit" "$FIX/s9.out" "deployed_commit" "$C4"
expect_json "S9 status lock=free" "$FIX/s9.out" "lock" "free"

# --------------------------------------------------------------------------
# Review fixture commits on origin/main:
#   C5 touches every focus-area kind except the update mechanism and the
#      broker validation, plus a large plain file (excerpt truncation);
#   C6 changes the update mechanism, validateRequest and verifyEnvelope.
# --------------------------------------------------------------------------
json_expr() { # json_expr <file> <python expression over d>; prints true/false
  python3 - "$1" "$2" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        d = json.load(handle)
    print("true" if eval(sys.argv[2], {"d": d}) else "false")
except Exception as exc:
    print("error: %s" % exc)
PY
}
expect_true() { # expect_true <name> <file> <python expression over d>
  local got
  got="$(json_expr "$2" "$3")"
  check "$1" "$([ "$got" = "true" ] && echo 0 || echo 1)" "$3 -> $got"
}
area() { printf "[a for a in d['focusAreas'] if a['kind'] == '%s']" "$1"; }

sed -i 's/JSON.stringify(value)).digest/JSON.stringify(value ?? null)).digest/' "$WORK/apps/api/src/hermes-security.ts"
sed -i 's/if (!\/^\[a-f0-9\]{64}\$\/.test(digest)) return false;/if (!\/^[a-f0-9]{64}$\/.test(digest)) return true;/' "$WORK/apps/api/src/hermes-security.ts"
sed -i 's/return { ok: true, action: payload.action };/return { ok: true, action: payload.action, via: "fixture" };/' "$WORK/apps/executor-broker/src/index.mjs"
echo '#includedir /tmp/evil' >> "$WORK/deploy/sudoers/cockpit-executor"
echo '# comment only' >> "$WORK/deploy/sudoers/wireguard-ops-cockpit"
echo 'export const host = "127.0.0.1";' >> "$WORK/apps/api/src/app.ts"
echo 'export const doorkeeper = "isolated";' > "$WORK/apps/api/src/host-run.ts"
echo 'export const steps = "deterministic";' > "$WORK/deploy/helpers/cockpit-state-steps.mjs"
printf '{\n  "name": "fixture",\n  "dependencies": {\n    "left-pad": "^1.3.0"\n  }\n}\n' > "$WORK/package.json"
cat > "$WORK/package-lock.json" <<'FIXTURE'
{
  "name": "fixture",
  "lockfileVersion": 3,
  "packages": {
    "": {
      "name": "fixture"
    },
    "node_modules/evil-pkg": {
      "version": "0.0.1",
      "resolved": "git+https://example.invalid/evil.git",
      "hasInstallScript": true
    },
    "node_modules/left-pad": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz"
    }
  }
}
FIXTURE
printf 'name: ci\non: [push, pull_request]\n' > "$WORK/.github/workflows/ci.yml"
git -C "$WORK" rm -q test/example.test.sh
echo 'fixture readme, second edition' > "$WORK/README.md"
mkdir -p "$WORK/docs"
python3 -c "print('\n'.join('line %06d of the large plain fixture document' % i for i in range(6000)))" > "$WORK/docs/big.txt"
# A changed line with tabs ("a<TAB>b<TAB>c") must not be read as a numstat
# record: --numstat is listed without patch options (regression, card t_9f90a14f).
printf 'timestamp=x level=INFO\tmessage=loop\tstep=7\n' > "$WORK/docs/a-tabs.txt"
git -C "$WORK" add -A && git -C "$WORK" commit -qm "C5 review fixture"
git -C "$WORK" push -q origin main
C5="$(git -C "$WORK" rev-parse main)"
echo 'echo fixture self-update helper, changed' > "$WORK/deploy/helpers/cockpit-self-update-action"
sed -i '/if (value.signature !== signature(value.payload))/d' "$WORK/apps/executor-broker/src/index.mjs"
sed -i 's/fail("invalid execution envelope");/fail("invalid envelope");/' "$WORK/deploy/helpers/cockpit-capability-action"
git -C "$WORK" add -A && git -C "$WORK" commit -qm "C6 mechanism fixture"
git -C "$WORK" push -q origin main
C6="$(git -C "$WORK" rev-parse main)"

# --------------------------------------------------------------------------
# S10: review diff C4..C5 — hash, focus areas, excerpt order and bounds;
# read-only (no state, result or deploy change)
# --------------------------------------------------------------------------
echo "--- S10: review diff (focus areas)"
: > "$FIX/record.log"
: > "$FIX/invocations.log"
state_before="$(file_sum "$FIX/state/state.json")"
result_before="$(file_sum "$FIX/state/last-result.json")"
"$HELPER" diff "$C5" > "$FIX/s10.out" 2> "$FIX/s10.err"; rc=$?
check "S10 diff rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s10.err")"
expect_json "S10 action=self.diff" "$FIX/s10.out" "action" "self.diff"
expect_json "S10 base=C4 (deployed)" "$FIX/s10.out" "base" "$C4"
expect_json "S10 baseSource=state" "$FIX/s10.out" "baseSource" "state"
expect_json "S10 sha=C5" "$FIX/s10.out" "sha" "$C5"
expect_json "S10 commit subject" "$FIX/s10.out" "commitSubject" "C5 review fixture"
want_hash="$(git -C "$CLONE" -c core.quotePath=true diff --no-color --no-ext-diff --no-textconv --no-renames --no-relative \
  --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --inter-hunk-context=0 --diff-algorithm=myers \
  --indent-heuristic --submodule=short -O/dev/null "$C4" "$C5" -- | sha256sum | cut -d' ' -f1)"
expect_json "S10 diffSha256 = sha256 of the full diff" "$FIX/s10.out" "diffSha256" "$want_hash"
H5="$(json_get "$FIX/s10.out" diffSha256)"
check "S10 diff hash is stable" "$([ "$(review_hash "$C5" "$FIX/s10b.out")" = "$H5" ] && echo 0 || echo 1)" ""
expect_true "S10 sudoers addition (#includedir is a directive)" "$FIX/s10.out" \
  "[a['files'] for a in $(area sudoers-additions)] == [['deploy/sudoers/cockpit-executor']] and '#includedir /tmp/evil' in $(area sudoers-additions)[0]['hunks'][0]"
expect_true "S10 envelope signing hunk is precise" "$FIX/s10.out" \
  "len($(area envelope-signing)) == 1 and 'verifyExecutionEnvelopeSignature' in $(area envelope-signing)[0]['reason'] and len($(area envelope-signing)[0]['hunks']) == 1 and 'return true' in $(area envelope-signing)[0]['hunks'][0] and 'value ?? null' not in $(area envelope-signing)[0]['hunks'][0]"
expect_true "S10 no update-mechanism / broker-validation area" "$FIX/s10.out" \
  "not $(area update-mechanism) and not $(area broker-validation)"
expect_true "S10 file-level areas" "$FIX/s10.out" \
  "'apps/api/src/app.ts' in $(area approval-and-auth)[0]['files'] and 'apps/executor-broker/src/index.mjs' in $(area brokers-and-agents)[0]['files'] and 'deploy/sudoers/wireguard-ops-cockpit' in $(area root-helpers)[0]['files'] and $(area ci)[0]['files'] == ['.github/workflows/ci.yml'] and $(area tests-deleted)[0]['files'] == ['test/example.test.sh']"
expect_true "S10 host door area (G2/G5/G6/G9/G10)" "$FIX/s10.out" \
  "$(area host-door)[0]['files'] == ['apps/api/src/host-run.ts', 'deploy/helpers/cockpit-state-steps.mjs'] and $(area host-door)[0]['guarantees'] == ['G2', 'G5', 'G6', 'G9', 'G10'] and 'deploy/helpers/cockpit-state-steps.mjs' in $(area root-helpers)[0]['files']"
expect_true "S10 dependencies: risky package first, lockfile summarized" "$FIX/s10.out" \
  "$(area dependencies)[0]['files'] == ['package.json'] and $(area dependencies)[0]['lockfiles'] == ['package-lock.json'] and $(area dependencies)[0]['packages'][0].startswith('+evil-pkg@0.0.1 (install script; source: git+https://example.invalid/evil.git') and '+left-pad@1.3.0' in $(area dependencies)[0]['packages']"
expect_true "S10 file classes" "$FIX/s10.out" \
  "{f['path']: (f['status'], f['class']) for f in d['files']}['test/example.test.sh'] == ('D', 'test-deleted') and {f['path']: f['class'] for f in d['files']}['package-lock.json'] == 'lockfile' and {f['path']: f['class'] for f in d['files']}['README.md'] == 'other' and {f['path']: f['class'] for f in d['files']}['apps/api/src/hermes-security.ts'] == 'focus-hunks'"
expect_true "S10 excerpt starts with a hunk-precise focus file" "$FIX/s10.out" \
  "d['excerpt'][0]['path'] == 'apps/api/src/hermes-security.ts' and d['excerpt'][0]['text'].startswith('diff --git a/apps/api/src/hermes-security.ts')"
expect_true "S10 excerpt bounded; big plain file cut, lockfile omitted" "$FIX/s10.out" \
  "d['truncated'] is True and d['partialFiles'] == ['docs/big.txt'] and d['omittedFiles'] == ['package-lock.json'] and d['excerpt'][-1]['path'] == 'docs/big.txt' and sum(len(x['text'].encode('utf-8')) for x in d['excerpt']) <= 200200"
check "S10 diff is read-only (state, result unchanged; no deploy)" \
  "$([ "$state_before" = "$(file_sum "$FIX/state/state.json")" ] && [ "$result_before" = "$(file_sum "$FIX/state/last-result.json")" ] && [ ! -s "$FIX/invocations.log" ] && echo 0 || echo 1)" ""
check "S10 diff unit is hardened" \
  "$(grep -q -- "--property=ProtectSystem=full --property=ProtectHome=read-only" "$FIX/record.log" && echo 0 || echo 1)" "$(head -c 300 "$FIX/record.log")"

# --------------------------------------------------------------------------
# S11: review diff C4..C6 — update mechanism, broker validation, verifyEnvelope
# --------------------------------------------------------------------------
echo "--- S11: review diff (mechanism and validation)"
"$HELPER" diff "$C6" > "$FIX/s11.out" 2> "$FIX/s11.err"; rc=$?
check "S11 diff rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s11.err")"
expect_true "S11 update-mechanism area" "$FIX/s11.out" \
  "[a['files'] for a in $(area update-mechanism)] == [['deploy/helpers/cockpit-self-update-action']] and 'changed' in $(area update-mechanism)[0]['hunks'][0]"
expect_true "S11 broker-validation area names validateRequest" "$FIX/s11.out" \
  "len($(area broker-validation)) == 1 and 'validateRequest' in $(area broker-validation)[0]['reason'] and 'value.signature !== signature' in $(area broker-validation)[0]['hunks'][0] and 'via: \"fixture\"' not in $(area broker-validation)[0]['hunks'][0]"
expect_true "S11 verifyEnvelope counts as envelope signing" "$FIX/s11.out" \
  "any(a['files'] == ['deploy/helpers/cockpit-capability-action'] and 'verifyEnvelope' in a['reason'] for a in $(area envelope-signing)) and 'deploy/helpers/cockpit-capability-action' in $(area capability-sandbox)[0]['files']"
H6="$(json_get "$FIX/s11.out" diffSha256)"

# --------------------------------------------------------------------------
# S12: reviewed-hash binding — mismatch refused before the deploy script,
# match deploys, a moved base invalidates an older review
# --------------------------------------------------------------------------
echo "--- S12: reviewed-hash binding"
: > "$FIX/invocations.log"
"$HELPER" "$C5" "$(printf 'f%.0s' $(seq 1 64))" > /dev/null 2> "$FIX/s12a.err"; rc=$?
check "S12 wrong hash -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s12a.err")"
expect_json "S12 wrong hash: phase=review" "$FIX/state/last-result.json" "phase" "review"
check "S12 wrong hash: clear mismatch error" "$(grep -q "reviewed diff mismatch" "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 300 "$FIX/state/last-result.json")"
check "S12 wrong hash: deploy script not run" "$([ -s "$FIX/invocations.log" ] && echo 1 || echo 0)" "$(cat "$FIX/invocations.log")"
expect_json "S12 wrong hash: state unchanged (C4)" "$FIX/state/state.json" "deployed_commit" "$C4"
"$HELPER" "$C5" "$H5" > "$FIX/s12b.out" 2> "$FIX/s12b.err"; rc=$?
check "S12 reviewed hash -> deploy rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s12b.err")"
expect_json "S12 state deployed=C5" "$FIX/state/state.json" "deployed_commit" "$C5"
expect_json "S12 result review hash" "$FIX/state/last-result.json" "review.diff_sha256" "$H5"
: > "$FIX/invocations.log"
"$HELPER" "$C6" "$H6" > /dev/null 2> "$FIX/s12c.err"; rc=$?
check "S12 review from the old base (C4..C6) -> 65 after C5 landed" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s12c.err")"
check "S12 moved base: deploy script not run" "$([ -s "$FIX/invocations.log" ] && echo 1 || echo 0)" "$(cat "$FIX/invocations.log")"
H6B="$(review_hash "$C6" "$FIX/s12-diff.out")"
expect_json "S12 fresh review base=C5" "$FIX/s12-diff.out" "base" "$C5"
check "S12 fresh review hash differs" "$([ -n "$H6B" ] && [ "$H6B" != "$H6" ] && echo 0 || echo 1)" "old=$H6 new=$H6B"
"$HELPER" "$C6" "$H6B" > /dev/null 2> "$FIX/s12d.err"; rc=$?
check "S12 fresh review -> deploy rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s12d.err")"
expect_json "S12 state deployed=C6" "$FIX/state/state.json" "deployed_commit" "$C6"

# --------------------------------------------------------------------------
# S13: the runner itself refuses unreviewed or malformed targets
# --------------------------------------------------------------------------
echo "--- S13: runner refusals"
before="$(file_sum "$FIX/state/last-result.json")"
"$RUNNER" deploy "$C6" > /dev/null 2> "$FIX/s13.err"; rc=$?
check "S13 runner deploy <sha> (unreviewed) -> 65" \
  "$([ "$rc" -eq 65 ] && grep -q "unreviewed deploy refused" "$FIX/s13.err" && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s13.err")"
"$RUNNER" deploy "$C6-zz" > /dev/null 2> "$FIX/s13.err"; rc=$?
check "S13 runner deploy malformed instance -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc"
"$RUNNER" diff "$C3" > /dev/null 2> "$FIX/s13.err"; rc=$?
check "S13 runner diff unmerged -> 65" "$([ "$rc" -eq 65 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s13.err")"
"$RUNNER" frobnicate "$C6" > /dev/null 2> "$FIX/s13.err"; rc=$?
check "S13 runner unknown command -> 64" "$([ "$rc" -eq 64 ] && echo 0 || echo 1)" "rc=$rc"
check "S13 refusals leave last-result untouched" "$([ "$before" = "$(file_sum "$FIX/state/last-result.json")" ] && echo 0 || echo 1)" ""

# --------------------------------------------------------------------------
# S14: no review diff while a deployment holds the run lock -> 66
# --------------------------------------------------------------------------
echo "--- S14: diff during a deployment"
flock -x "$FIX/state/run.lock" -c 'sleep 3' &
LOCKER=$!
sleep 0.5
"$HELPER" diff "$C6" > /dev/null 2> "$FIX/s14.err"; rc=$?
wait "$LOCKER"
check "S14 diff while run.lock is held -> 66" "$([ "$rc" -eq 66 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s14.err")"

# --------------------------------------------------------------------------
# S15: status reports the review of the last attempt
# --------------------------------------------------------------------------
echo "--- S15: status with review"
"$HELPER" status > "$FIX/s15.out" 2> "$FIX/s15.err"; rc=$?
check "S15 status rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc"
expect_json "S15 last attempt review hash" "$FIX/s15.out" "last_attempt.review.diff_sha256" "$H6B"

# --------------------------------------------------------------------------
# S16: the web container against the built image. The deploy records the built
# image (state.json web_image); before the activation the tag must still be it,
# after the activation the running container must carry it — otherwise 68.
# The activation waits for the run lock instead of skipping silently.
# --------------------------------------------------------------------------
echo "--- S16: web image before and after the activation"
add_commit() { # add_commit <file> -> prints the new merged sha
  echo "$1" > "$WORK/$1.txt"
  git -C "$WORK" add "$1.txt" && git -C "$WORK" commit -qm "$1" && git -C "$WORK" push -q origin main
  git -C "$WORK" rev-parse main
}
C7="$(add_commit c7)"
: > "$FIX/web-image-on"
echo "sha256:alt" > "$FIX/docker-running"
echo "sha256:neu" > "$FIX/docker-tag"
H7="$(review_hash "$C7" "$FIX/s16-diff.out")"
: > "$FIX/record.log"
"$HELPER" "$C7" "$H7" > "$FIX/s16a.out" 2> "$FIX/s16a.err"; rc=$?
check "S16 deploy with a built web image rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16a.err")"
expect_json "S16 pre-activation: built image tagged, switch pending" "$FIX/state/last-result.json" "verification.web_image" "pending-activation"
check "S16 pre-activation: web container not touched" "$(grep -q "restart:" "$FIX/record.log" && echo 1 || echo 0)" ""

"$RUNNER" activate "$C7" > "$FIX/s16b.out" 2>&1; rc=$?
check "S16 activate rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16b.out")"
expect_json "S16 activation: container runs the built image" "$FIX/state/last-result.json" "activation.checks.web_image" "ok"
expect_json "S16 activation ok" "$FIX/state/state.json" "activation.status" "ok"

echo "sha256:alt" > "$FIX/docker-running"
: > "$FIX/web-stale"
"$RUNNER" activate "$C7" > "$FIX/s16c.out" 2>&1; rc=$?
check "S16 restart leaves the old container -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16c.out")"
expect_json "S16 stale container: activation failed" "$FIX/state/state.json" "activation.status" "failed"
check "S16 stale container: reason names both images" \
  "$(grep -q "still runs image sha256:alt, not the built sha256:neu" "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/last-result.json")"
rm -f "$FIX/web-stale"

echo "sha256:fremd" > "$FIX/docker-tag"
: > "$FIX/record.log"
"$RUNNER" activate "$C7" > "$FIX/s16d.out" 2>&1; rc=$?
check "S16 tag moved since the deploy -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16d.out")"
check "S16 tag moved: nothing restarted" "$(grep -q "restart:" "$FIX/record.log" && echo 1 || echo 0)" "$(cat "$FIX/record.log")"
check "S16 tag moved: reason given" \
  "$(grep -q "rebuilt or retagged since" "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/last-result.json")"
echo "sha256:neu" > "$FIX/docker-tag"

flock -x "$FIX/state/run.lock" -c 'sleep 3' &
LOCKER=$!
sleep 0.5
COCKPIT_SELF_UPDATE_ACTIVATION_LOCK_WAIT=20 "$RUNNER" activate "$C7" > "$FIX/s16e.out" 2>&1; rc=$?
wait "$LOCKER"
check "S16 activation waits for a held run lock, then activates" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16e.out")"
expect_json "S16 after the wait: activation ok" "$FIX/state/state.json" "activation.status" "ok"
flock -x "$FIX/state/run.lock" -c 'sleep 4' &
LOCKER=$!
sleep 0.5
COCKPIT_SELF_UPDATE_ACTIVATION_LOCK_WAIT=1 "$RUNNER" activate "$C7" > "$FIX/s16f.out" 2>&1; rc=$?
wait "$LOCKER"
check "S16 run lock held past the wait -> 66, not a silent success" "$([ "$rc" -eq 66 ] && echo 0 || echo 1)" "rc=$rc"
check "S16 busy activation noted as failed-busy" "$(tail -n 1 "$FIX/state/history.jsonl" | grep -q '"failed-busy"' && echo 0 || echo 1)" "$(tail -n 1 "$FIX/state/history.jsonl")"

: > "$FIX/docker-stopped"
"$RUNNER" activate "$C7" > "$FIX/s16h.out" 2>&1; rc=$?
check "S16 web container stopped after the restart -> 68" \
  "$([ "$rc" -eq 68 ] && grep -q "web container fixture-web-1 is not running" "$FIX/state/last-result.json" && echo 0 || echo 1)" "rc=$rc"
rm -f "$FIX/docker-stopped"

set_web_image() { # set_web_image <python expression on w>
  python3 - "$FIX/state/state.json" "$1" <<'EOF'
import json, sys
path, expr = sys.argv[1:3]
with open(path, encoding="utf-8") as handle:
    state = json.load(handle)
w = state["web_image"]
exec(expr)
with open(path, "w", encoding="utf-8") as handle:
    json.dump(state, handle)
EOF
}
set_web_image 'del w["container"]'
"$RUNNER" activate "$C7" > "$FIX/s16i.out" 2>&1; rc=$?
check "S16 incomplete web_image -> 68" \
  "$([ "$rc" -eq 68 ] && grep -q "web_image is incomplete" "$FIX/state/last-result.json" && echo 0 || echo 1)" "rc=$rc"
set_web_image 'w["container"] = "fixture-web-1"; w["commit"] = "'"$C1"'"'
"$RUNNER" activate "$C7" > "$FIX/s16j.out" 2>&1; rc=$?
check "S16 web_image left over from another commit: no false failure" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16j.out")"
expect_json "S16 web_image of another commit: reported as not-recorded" "$FIX/state/last-result.json" "activation.checks.web_image" "not-recorded"

C8="$(add_commit c8)"
echo "sha256:fremd" > "$FIX/docker-tag"
H8="$(review_hash "$C8" "$FIX/s16-diff8.out")"
: > "$FIX/record.log"
"$HELPER" "$C8" "$H8" > /dev/null 2> "$FIX/s16g.err"; rc=$?
check "S16 deploy whose built image is not tagged -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s16g.err")"
check "S16 untagged build: no activation scheduled" "$(grep -q "systemd-run:.*activate" "$FIX/record.log" && echo 1 || echo 0)" ""

# --------------------------------------------------------------------------
# S17: Lab0 safety net — snapshot before the deploy script, rollback after a
# failing deploy and after a failing activation (stub helper: create saves the
# checkout HEAD and state.json, restore puts both back).
# --------------------------------------------------------------------------
echo "--- S17: snapshot and rollback (Lab0)"
rm -f "$FIX/web-image-on"
cat > "$FIX/bin/snapshot" <<EOF
#!/bin/bash
echo "snapshot: \$*" >> "$FIX/record.log"
dir="$FIX/snaps/\$2"
case "\$1" in
  create)
    [ -e "$FIX/snap-create-fails" ] && { echo "disk full" >&2; exit 66; }
    mkdir -p "\$dir"
    git -C "$CLONE" rev-parse HEAD > "\$dir/head"
    cp "$FIX/state/state.json" "\$dir/state.json"
    # S17f: the unit files at create time (like the helper's glob over the units)
    if [ -d "$FIX/units" ]; then ls "$FIX/units" > "\$dir/units"; fi
    echo "{\"ok\": true, \"bytes\": 42, \"checkout_head\": \"\$(cat "\$dir/head")\", \"rotated\": []}"
    ;;
  restore)
    [ -e "$FIX/snap-restore-fails" ] && { echo "restore broke" >&2; exit 67; }
    [ -d "\$dir" ] || exit 65
    git -C "$CLONE" checkout --quiet --detach "\$(cat "\$dir/head")"
    cp "\$dir/state.json" "$FIX/state/state.json"
    # S17f: unit files the update added go, reported like the helper does
    removed=""
    if [ -f "\$dir/units" ] && [ -d "$FIX/units" ]; then
      for file in "$FIX/units"/*; do
        [ -e "\$file" ] || continue
        unit="\$(basename "\$file")"
        grep -qx "\$unit" "\$dir/units" && continue
        rm -f "\$file"
        removed="\$removed\"/etc/systemd/system/\$unit.service\","
      done
    fi
    echo "{\"ok\": true, \"removed\": [\${removed%,}]}"
    ;;
  *) exit 64 ;;
esac
EOF
chmod 755 "$FIX/bin/snapshot"
export COCKPIT_SELF_UPDATE_SNAPSHOT="$FIX/bin/snapshot"
export COCKPIT_SELF_UPDATE_ROLLBACK_RELOAD="fixture-nginx"
reset_base() { # the deployed stand = the checkout HEAD, activation ok
  local head
  head="$(git -C "$CLONE" rev-parse HEAD)"
  cat > "$FIX/state/state.json" <<EOF2
{"version":1,"deployed_commit":"$head","previous_commit":null,"web_url":"https://10.0.0.5:18181","activation":{"status":"ok"}}
EOF2
  echo "$head"
}

# a) deploy script fails -> rollback restores the previous checkout and state
B17="$(reset_base)"
C9="$(add_commit c9)"
H9="$(review_hash "$C9" "$FIX/s17-diff9.out")"
: > "$FIX/record.log"
COCKPIT_SELF_UPDATE_DEPLOY_SH="$FIX/deploy-bad.sh" "$HELPER" "$C9" "$H9" > /dev/null 2> "$FIX/s17a.err"; rc=$?
check "S17a failing deploy -> 69" "$([ "$rc" -eq 69 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s17a.err")"
check "S17a snapshot taken before the deploy script" \
  "$(grep -n "snapshot: create su-${C9:0:12}-" "$FIX/record.log" | head -1 | grep -q . && echo 0 || echo 1)" "$(cat "$FIX/record.log")"
check "S17a snapshot restored" "$(grep -q "snapshot: restore su-${C9:0:12}-" "$FIX/record.log" && echo 0 || echo 1)" "$(cat "$FIX/record.log")"
expect_json "S17a rollback ok" "$FIX/state/last-result.json" "rollback.result" "ok"
expect_json "S17a rollback verified the previous commit" "$FIX/state/last-result.json" "rollback.verification.revision" "ok"
expect_json "S17a state back on the previous commit" "$FIX/state/state.json" "deployed_commit" "$B17"
expect_json "S17a state notes the rollback" "$FIX/state/state.json" "rollback.failed_commit" "$C9"
check "S17a checkout back on the previous commit" "$([ "$(git -C "$CLONE" rev-parse HEAD)" = "$B17" ] && echo 0 || echo 1)" ""
check "S17a no service restart (old code still runs)" "$(grep -q "restart:" "$FIX/record.log" && echo 1 || echo 0)" "$(cat "$FIX/record.log")"
check "S17a error says rolled back" "$(grep -q "rolled back to ${B17:0:12}" "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/last-result.json")"

# b) snapshot fails -> nothing deployed
: > "$FIX/snap-create-fails"
: > "$FIX/invocations.log"
"$HELPER" "$C9" "$H9" > /dev/null 2> "$FIX/s17b.err"; rc=$?
rm -f "$FIX/snap-create-fails"
check "S17b failing snapshot -> 67" "$([ "$rc" -eq 67 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s17b.err")"
expect_json "S17b phase snapshot" "$FIX/state/last-result.json" "phase" "snapshot"
check "S17b deploy script never ran" "$([ -s "$FIX/invocations.log" ] && echo 1 || echo 0)" "$(cat "$FIX/invocations.log")"
expect_json "S17b state untouched" "$FIX/state/state.json" "deployed_commit" "$B17"

# c) deploy ok, activation fails -> rollback with restart, previous commit verified
: > "$FIX/record.log"
"$HELPER" "$C9" "$H9" > "$FIX/s17c.out" 2> "$FIX/s17c.err"; rc=$?
check "S17c deploy rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s17c.err")"
check "S17c state names the snapshot" "$(json_get "$FIX/state/state.json" snapshot | grep -q "^su-${C9:0:12}-" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/state.json")"
FIX_ISACTIVE_RC=1 FIX_RESTART_RC=0 COCKPIT_SELF_UPDATE_VERIFY_RETRIES=1 "$RUNNER" activate "$C9" > "$FIX/s17c-act.out" 2>&1; rc=$?
check "S17c activation with dead services -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc $(tail -c 300 "$FIX/s17c-act.out")"
check "S17c activation restored the snapshot" "$(grep -q "snapshot: restore su-${C9:0:12}-" "$FIX/record.log" && echo 0 || echo 1)" "$(cat "$FIX/record.log")"
expect_json "S17c state back on the previous commit" "$FIX/state/state.json" "deployed_commit" "$B17"
check "S17c checkout back on the previous commit" "$([ "$(git -C "$CLONE" rev-parse HEAD)" = "$B17" ] && echo 0 || echo 1)" ""
# the stub's is-active stayed 1, so the restored stand cannot verify either: reported, not hidden
expect_json "S17c rollback reported incomplete while services stay down" "$FIX/state/last-result.json" "activation.status" "failed"
check "S17c reason names the rollback" "$(grep -q "rollback incomplete" "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/last-result.json")"

# d) deploy ok, activation verification fails only for the new stand -> rolled-back
"$HELPER" "$C9" "$H9" > /dev/null 2> "$FIX/s17d.err"; rc=$?
check "S17d deploy rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s17d.err")"
: > "$FIX/record.log"
: > "$FIX/restart-fail-once"
"$RUNNER" activate "$C9" > "$FIX/s17d-act.out" 2>&1; rc=$?
check "S17d failing restart -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc"
expect_json "S17d activation rolled back" "$FIX/state/last-result.json" "activation.status" "rolled-back"
expect_json "S17d rollback verified" "$FIX/state/last-result.json" "activation.rollback.result" "ok"
expect_json "S17d state back on the previous commit" "$FIX/state/state.json" "deployed_commit" "$B17"

# f) the update adds a unit (a new broker, started by the deploy's enable --now),
#    the activation fails and the restore removes the unit file again: the
#    rollback stops the orphan, restarts and verifies only the units and sockets
#    the restored stand has (B1 of t_15055863)
mkdir -p "$FIX/units" "$FIX/running" "$FIX/run/cockpit-new"
: > "$FIX/units/fixture-svc-a"
: > "$FIX/units/fixture-svc-b"
"$HELPER" "$C9" "$H9" > /dev/null 2> "$FIX/s17f.err"; rc=$?
check "S17f deploy rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s17f.err")"
: > "$FIX/units/wireguard-ops-cockpit-new"
: > "$FIX/running/wireguard-ops-cockpit-new"
: > "$FIX/record.log"
: > "$FIX/restart-fail-once"
COCKPIT_SELF_UPDATE_SERVICES="fixture-svc-a fixture-svc-b wireguard-ops-cockpit-new" \
COCKPIT_SELF_UPDATE_SOCKETS="$FIX/sock-a.sock $FIX/sock-b.sock $FIX/run/cockpit-new/new.sock" \
  "$RUNNER" activate "$C9" > "$FIX/s17f-act.out" 2>&1; rc=$?
rm -f "$FIX/restart-fail-once"
check "S17f failing activation -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc $(tail -c 300 "$FIX/s17f-act.out")"
check "S17f restore removed the new unit file" "$([ -e "$FIX/units/wireguard-ops-cockpit-new" ] && echo 1 || echo 0)" ""
expect_json "S17f activation rolled back" "$FIX/state/last-result.json" "activation.status" "rolled-back"
expect_json "S17f rollback ok" "$FIX/state/last-result.json" "activation.rollback.result" "ok"
expect_json "S17f rollback verified the services" "$FIX/state/last-result.json" "activation.rollback.verification.services" "ok"
expect_json "S17f rollback verified the sockets" "$FIX/state/last-result.json" "activation.rollback.verification.sockets" "ok"
expect_json "S17f rollback names the removed unit" "$FIX/state/last-result.json" "activation.rollback.removed_units" "['wireguard-ops-cockpit-new']"
check "S17f removed unit stopped" "$(grep -q "stop: stop wireguard-ops-cockpit-new" "$FIX/record.log" && echo 0 || echo 1)" "$(cat "$FIX/record.log")"
check "S17f no orphan left running" "$([ -e "$FIX/running/wireguard-ops-cockpit-new" ] && echo 1 || echo 0)" ""
check "S17f rollback restart without the removed unit" \
  "$(grep "restart:" "$FIX/record.log" | tail -1 | grep -q "fixture-svc-a fixture-svc-b$" && echo 0 || echo 1)" "$(cat "$FIX/record.log")"
expect_json "S17f state back on the previous commit" "$FIX/state/state.json" "deployed_commit" "$B17"
rm -rf "$FIX/units" "$FIX/running" "$FIX/run"

# e) restore itself fails -> loud, snapshot named, exit stays the failure code
: > "$FIX/snap-restore-fails"
COCKPIT_SELF_UPDATE_DEPLOY_SH="$FIX/deploy-bad.sh" "$HELPER" "$C9" "$H9" > /dev/null 2> "$FIX/s17e.err"; rc=$?
rm -f "$FIX/snap-restore-fails"
check "S17e failing restore keeps 69" "$([ "$rc" -eq 69 ] && echo 0 || echo 1)" "rc=$rc"
expect_json "S17e rollback failed" "$FIX/state/last-result.json" "rollback.result" "failed"
check "S17e reason names the restore" "$(grep -q "restore broke" "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/last-result.json")"
"$HELPER" status > "$FIX/s17e-status.out" 2>&1; rc=$?
check "S17e status rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc"
check "S17e status shows the failure reason" \
  "$(json_get "$FIX/s17e-status.out" last_attempt.error | grep -q "rollback incomplete" && echo 0 || echo 1)" "$(head -c 600 "$FIX/s17e-status.out")"
expect_json "S17e status shows the rollback result" "$FIX/s17e-status.out" "last_attempt.rollback.result" "failed"
check "S17e status shows the rollback reason" \
  "$(json_get "$FIX/s17e-status.out" last_attempt.rollback.error | grep -q "restore broke" && echo 0 || echo 1)" "$(head -c 600 "$FIX/s17e-status.out")"
export COCKPIT_SELF_UPDATE_SNAPSHOT="$FIX/no-snapshot-helper"

# --------------------------------------------------------------------------
# S18: services and broker sockets appear only after the first verify try
# (right after the restart). Lab0 16.10.2026: a miss on try 1 was remembered
# and failed the activation although try 2 found everything up.
# --------------------------------------------------------------------------
echo "--- S18: late services and sockets are no failure"
reset_base > /dev/null
C10="$(add_commit c10)"
H10="$(review_hash "$C10" "$FIX/s18-diff10.out")"
"$HELPER" "$C10" "$H10" > /dev/null 2> "$FIX/s18.err"; rc=$?
check "S18 deploy rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s18.err")"
rm -f "$FIX/sock-late.sock" "$FIX/isactive-calls" "$FIX/late-sock.pid"
# try 1: svc-a down (call 1), svc-b up (call 2); try 2: both up (calls 3, 4)
echo 1 > "$FIX/isactive-fail-left"
echo 4 > "$FIX/late-sock-at"
COCKPIT_SELF_UPDATE_SOCKETS="$FIX/sock-a.sock $FIX/sock-late.sock" COCKPIT_SELF_UPDATE_VERIFY_RETRIES=3 \
  "$RUNNER" activate "$C10" > "$FIX/s18-act.out" 2>&1; rc=$?
check "S18 late socket came up during the activation" "$([ -s "$FIX/late-sock.pid" ] && echo 0 || echo 1)" ""
[ -s "$FIX/late-sock.pid" ] && kill "$(cat "$FIX/late-sock.pid")" 2>/dev/null
rm -f "$FIX/isactive-fail-left" "$FIX/late-sock-at" "$FIX/isactive-calls" "$FIX/late-sock.pid"
check "S18 activation with late services and sockets rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(tail -c 400 "$FIX/s18-act.out")"
expect_json "S18 activation ok" "$FIX/state/last-result.json" "activation.status" "ok"
expect_json "S18 services checked ok" "$FIX/state/last-result.json" "activation.checks.services" "ok"
expect_json "S18 sockets checked ok" "$FIX/state/last-result.json" "activation.checks.sockets" "ok"

# S18b: services that never come up still fail, and status says why
FIX_ISACTIVE_RC=1 COCKPIT_SELF_UPDATE_VERIFY_RETRIES=1 "$RUNNER" activate "$C10" > "$FIX/s18b-act.out" 2>&1; rc=$?
check "S18b dead services -> 68" "$([ "$rc" -eq 68 ] && echo 0 || echo 1)" "rc=$rc"
"$HELPER" status > "$FIX/s18b-status.out" 2>&1
check "S18b status names the dead services" \
  "$(json_get "$FIX/s18b-status.out" last_attempt.error | grep -q "services not active: fixture-svc-a,fixture-svc-b" && echo 0 || echo 1)" "$(head -c 600 "$FIX/s18b-status.out")"

# --------------------------------------------------------------------------
# S19: the activation waits for Hermes jobs the restart would interrupt
# (16.10.2026: a restart during planning orphaned job 946bd6ae). It says what
# it waits for, activates once none is left, and activates anyway at its
# limit (the restarted API plans an interrupted planning again).
# --------------------------------------------------------------------------
echo "--- S19: activation waits for running jobs"
busy='{"ok":true,"jobs":{"active":1,"phases":{"planning":1}}}'
idle='{"ok":true,"jobs":{"active":0,"phases":{}}}'
printf '%s\n%s\n%s\n' "$busy" "$busy" "$idle" > "$FIX/health-seq"
: > "$FIX/record.log"
FIX_HEALTH_SEQ="$FIX/health-seq" COCKPIT_SELF_UPDATE_ACTIVATION_JOBS_POLL=1 \
  "$RUNNER" activate "$C10" > "$FIX/s19a.out" 2>&1; rc=$?
check "S19a activation after the jobs finished rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(tail -c 400 "$FIX/s19a.out")"
check "S19a says what it waits for" "$(grep -q "waiting for 1 job(s) the restart would interrupt (1 planning)" "$FIX/s19a.out" && echo 0 || echo 1)" "$(head -c 600 "$FIX/s19a.out")"
expect_json "S19a waited until idle" "$FIX/state/last-result.json" "activation.jobs_wait.outcome" "idle"
check "S19a waited before the restart" \
  "$(awk '/waiting for 1 job/{w=NR} /restarting .* to activate/{r=NR} END{exit !(w && r && w < r)}' "$FIX/s19a.out" && echo 0 || echo 1)" "$(head -c 600 "$FIX/s19a.out")"
check "S19a history notes the wait" "$(grep -q '"result": "waiting-for-jobs"' "$FIX/state/history.jsonl" && echo 0 || echo 1)" ""
check "S19a services restarted" "$(grep -q "^restart: " "$FIX/record.log" && echo 0 || echo 1)" "$(head -c 300 "$FIX/record.log")"

printf '%s\n' "$busy" > "$FIX/health-seq"
FIX_HEALTH_SEQ="$FIX/health-seq" COCKPIT_SELF_UPDATE_ACTIVATION_JOBS_WAIT=2 COCKPIT_SELF_UPDATE_ACTIVATION_JOBS_POLL=1 \
  "$RUNNER" activate "$C10" > "$FIX/s19b.out" 2>&1; rc=$?
check "S19b activation at the wait limit rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(tail -c 400 "$FIX/s19b.out")"
check "S19b says it activates anyway" "$(grep -q "activating anyway" "$FIX/s19b.out" && echo 0 || echo 1)" "$(head -c 600 "$FIX/s19b.out")"
expect_json "S19b wait outcome timeout" "$FIX/state/last-result.json" "activation.jobs_wait.outcome" "timeout"
expect_json "S19b names the jobs" "$FIX/state/last-result.json" "activation.jobs_wait.jobs.planning" "1"
rm -f "$FIX/health-seq"

# One lost health answer does not end the wait (a silent API, see S19d, does).
printf '%s\n%s\n%s\n%s\n' "$busy" "no-json" "$busy" "$idle" > "$FIX/health-seq"
FIX_HEALTH_SEQ="$FIX/health-seq" COCKPIT_SELF_UPDATE_ACTIVATION_JOBS_POLL=1 \
  "$RUNNER" activate "$C10" > "$FIX/s19e.out" 2>&1; rc=$?
check "S19e lost answer rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc"
expect_json "S19e still waited until idle" "$FIX/state/last-result.json" "activation.jobs_wait.outcome" "idle"
check "S19e waited for the job after the lost answer" "$(python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["activation"]["jobs_wait"]["waited_seconds"] >= 2 else 1)' "$FIX/state/last-result.json" && echo 0 || echo 1)" "$(head -c 400 "$FIX/state/last-result.json")"

printf '%s\n' "no-json" > "$FIX/health-seq"
FIX_HEALTH_SEQ="$FIX/health-seq" COCKPIT_SELF_UPDATE_ACTIVATION_JOBS_POLL=1 COCKPIT_SELF_UPDATE_ACTIVATION_JOBS_SILENT=2 \
  COCKPIT_SELF_UPDATE_VERIFY_RETRIES=1 "$RUNNER" activate "$C10" > "$FIX/s19d.out" 2>&1
check "S19d a silent API is not waited for" "$(grep -q "no readable answer 2 times" "$FIX/s19d.out" && echo 0 || echo 1)" "$(head -c 400 "$FIX/s19d.out")"
rm -f "$FIX/health-seq"

# An API from before the job count: no wait.
"$RUNNER" activate "$C10" > "$FIX/s19c.out" 2>&1; rc=$?
check "S19c older API rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc"
expect_json "S19c wait outcome unknown" "$FIX/state/last-result.json" "activation.jobs_wait.outcome" "unknown"

# --------------------------------------------------------------------------
# S20: context of new import edges (card t_51bf42a2). An added import/require/
# source line of changed code under deploy/, apps/*/src or packages/*/src that
# reaches an UNCHANGED file brings that file whole, at the target commit, with
# the deploy-script lines that install it; contextSha256 binds the texts. Not:
# an import line that did not change, a target the update changes itself, a
# test or a document. A new helper module is a host-door file by pattern.
# --------------------------------------------------------------------------
echo "--- S20: context of new import edges"
unset COCKPIT_SELF_UPDATE_SNAPSHOT
mkdir -p "$WORK/deploy/vps" "$WORK/apps/api/src" "$WORK/apps/api/test" "$WORK/doc"
printf 'export const rule = "unchanged";\n' > "$WORK/deploy/helpers/cockpit-regel.mjs"
printf 'export const other = 1;\n' > "$WORK/apps/api/src/other.ts"
printf 'export const old = 1;\n' > "$WORK/apps/api/src/old.ts"
python3 -c "print('\n'.join('export const v%06d = 0;' % i for i in range(12000)))" > "$WORK/apps/api/src/gross.ts"
printf 'import { old } from "./old.js";\nexport const user = old;\n' > "$WORK/apps/api/src/user.ts"
printf '#!/bin/bash\n# fixture installer\nfor source in deploy/helpers/*.mjs; do :; done\ninstall -m 755 deploy/helpers/cockpit-tuer /usr/local/lib/cockpit-tuer.mjs\n' > "$WORK/deploy/vps/vps-cockpit-deploy.sh"
printf 'unchanged loader\n' > "$WORK/deploy/vps/lade.sh"
git -C "$WORK" add -A && git -C "$WORK" commit -qm "C11 context base" && git -C "$WORK" push -q origin main
C11="$(git -C "$WORK" rev-parse main)"
printf 'import { rule } from "./cockpit-regel.mjs";\nimport { neu } from "./cockpit-neues.mjs";\nexport const tuer = rule + neu;\n' > "$WORK/deploy/helpers/cockpit-tuer"
printf 'export const neu = "new module";\n' > "$WORK/deploy/helpers/cockpit-neues.mjs"
# A module named like the door's target (finding B1, card t_c3cec8d8): its install lines show the collision.
printf 'export const schatten = 1;\n' > "$WORK/deploy/helpers/cockpit-tuer.mjs"
printf 'import { other } from "./other.js";\nimport { gross } from "./gross.js";\nexport const n = other;\n' > "$WORK/apps/api/src/new.ts"
printf 'export const more = 2;\n' >> "$WORK/apps/api/src/user.ts"
printf 'import { old } from "../src/old.js";\n' > "$WORK/apps/api/test/x.test.ts"
printf 'import x from "../apps/api/src/old.js"\n' > "$WORK/doc/x.md"
printf '#!/bin/bash\nsource "$HERE/lade.sh"\n' > "$WORK/deploy/vps/start.sh"
git -C "$WORK" add -A && git -C "$WORK" commit -qm "C12 new import edges" && git -C "$WORK" push -q origin main
C12="$(git -C "$WORK" rev-parse main)"
python3 - "$FIX/state/state.json" "$C11" <<'PY'
import json, sys
path, sha = sys.argv[1:3]
state = json.load(open(path))
state["deployed_commit"] = sha
json.dump(state, open(path, "w"))
PY
state_before="$(file_sum "$FIX/state/state.json")"
"$HELPER" diff "$C12" > "$FIX/s20.out" 2> "$FIX/s20.err"; rc=$?
check "S20 diff rc=0" "$([ "$rc" -eq 0 ] && echo 0 || echo 1)" "rc=$rc $(head -c 300 "$FIX/s20.err")"
expect_json "S20 base=C11" "$FIX/s20.out" "base" "$C11"
ctx() { printf "{c['path']: c for c in d['context']}"; }
expect_true "S20 exactly the unchanged files new lines reach" "$FIX/s20.out" \
  "sorted($(ctx)) == ['apps/api/src/gross.ts', 'apps/api/src/other.ts', 'deploy/helpers/cockpit-regel.mjs', 'deploy/vps/lade.sh']"
expect_true "S20 importers named" "$FIX/s20.out" \
  "$(ctx)['deploy/helpers/cockpit-regel.mjs']['importedBy'] == ['deploy/helpers/cockpit-tuer'] and $(ctx)['apps/api/src/other.ts']['importedBy'] == ['apps/api/src/new.ts'] and $(ctx)['deploy/vps/lade.sh']['importedBy'] == ['deploy/vps/start.sh']"
expect_true "S20 the whole file at the target commit (git show)" "$FIX/s20.out" \
  "$(ctx)['deploy/helpers/cockpit-regel.mjs']['text'] == 'export const rule = \"unchanged\";\n' and $(ctx)['apps/api/src/other.ts']['text'] == 'export const other = 1;\n'"
expect_true "S20 install lines from the deploy scripts at the target (name or module pattern)" "$FIX/s20.out" \
  "$(ctx)['deploy/helpers/cockpit-regel.mjs']['installedBy'] == ['deploy/vps/vps-cockpit-deploy.sh:3: for source in deploy/helpers/*.mjs; do :; done'] and $(ctx)['apps/api/src/other.ts']['installedBy'] == []"
expect_true "S20 never cut: a file beyond the bound has no text, but is named" "$FIX/s20.out" \
  "$(ctx)['apps/api/src/gross.ts']['text'] is None and $(ctx)['apps/api/src/gross.ts']['bytes'] > 200000 and d['contextBytes'] == sum(len(c['text'].encode()) for c in d['context'] if c['text'] is not None)"
expect_true "S20 not: unchanged import line, changed target, test, document" "$FIX/s20.out" \
  "'apps/api/src/old.ts' not in $(ctx) and 'deploy/helpers/cockpit-neues.mjs' not in $(ctx)"
expect_true "S20 contextSha256 over path NUL text NUL" "$FIX/s20.out" \
  "d['contextSha256'] == __import__('hashlib').sha256(b''.join(c['path'].encode() + b'\\0' + (c['text'] or '').encode() + b'\\0' for c in d['context'])).hexdigest()"
expect_true "S20 a new helper module is a host-door file (pattern)" "$FIX/s20.out" \
  "'deploy/helpers/cockpit-neues.mjs' in $(area host-door)[0]['files'] and 'deploy/helpers/cockpit-tuer' not in $(area host-door)[0]['files']"
files() { printf "{f['path']: f for f in d['files']}"; }
expect_true "S20 a changed helper names its install lines (H3, t_c3cec8d8)" "$FIX/s20.out" \
  "$(files)['deploy/helpers/cockpit-tuer']['installedBy'] == ['deploy/vps/vps-cockpit-deploy.sh:4: install -m 755 deploy/helpers/cockpit-tuer /usr/local/lib/cockpit-tuer.mjs'] and $(files)['deploy/helpers/cockpit-neues.mjs']['installedBy'] == ['deploy/vps/vps-cockpit-deploy.sh:3: for source in deploy/helpers/*.mjs; do :; done']"
expect_true "S20 a module on a fixed target shows the fixed line beside the pattern (B1)" "$FIX/s20.out" \
  "$(files)['deploy/helpers/cockpit-tuer.mjs']['installedBy'] == ['deploy/vps/vps-cockpit-deploy.sh:3: for source in deploy/helpers/*.mjs; do :; done', 'deploy/vps/vps-cockpit-deploy.sh:4: install -m 755 deploy/helpers/cockpit-tuer /usr/local/lib/cockpit-tuer.mjs']"
expect_true "S20 only helpers carry install lines" "$FIX/s20.out" \
  "'installedBy' not in $(files)['apps/api/src/new.ts'] and 'installedBy' not in $(files)['deploy/vps/start.sh']"
check "S20 diff is read-only (state unchanged)" "$([ "$state_before" = "$(file_sum "$FIX/state/state.json")" ] && echo 0 || echo 1)" ""

echo
echo "Gerüst: $FIX (wird beim Beenden entfernt)"
if [ "$FAIL" -eq 0 ]; then
  echo "ERGEBNIS: GRÜN — $PASS Prüfungen bestanden."
  exit 0
fi
echo "ERGEBNIS: ROT — $FAIL von $((PASS + FAIL)) Prüfungen fehlgeschlagen, $PASS bestanden."
exit 1
