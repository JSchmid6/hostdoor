import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { useHelperProcessTimeout } from "./zeitlimit.js";

useHelperProcessTimeout();

// Jeder relative Import eines installierten Helfers muss im selben Deploy
// mitinstalliert werden (16.10.2026: Lab0 installierte cockpit-host-run ohne
// cockpit-state-steps.mjs → ERR_MODULE_NOT_FOUND im Root-Helfer). Die Helfer
// liegen nebeneinander in LIB, also muss `./x.mjs` dort als genau diese Quelle liegen.

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const LIB = "/usr/local/lib/wireguard-ops-cockpit";

type Installed = Map<string, string>; // Zielname in LIB → Quelle (repo-relativ)

// Die Module der Helfer installieren beide Skripte per Muster (Karte t_51bf42a2):
// jedes nicht ausführbare deploy/helpers/*.mjs, wie es im Checkout liegt.
const VPS_MODULE_LOOP = /^ {2}for source in deploy\/helpers\/\*\.mjs; do\n {4}\[ -f "\$source" \] && \[ ! -x "\$source" \] \|\| continue\n {4}target="\$LIB\/\$\(basename "\$source"\)"\n[\s\S]*?\n {4}FOOTPRINT\+=\("\$source\|\$target\|644"\)\n {2}done$/m;
const LAB0_MODULE_LOOP = /^for f in "\$COCKPIT_DIR"\/deploy\/helpers\/\*\.mjs; do\n {2}\[ -f "\$f" \] && \[ ! -x "\$f" \] \|\| continue\n {2}install -m 644 -o root -g root "\$f" "\/usr\/local\/lib\/wireguard-ops-cockpit\/\$\(basename "\$f"\)"\ndone$/m;

function helperModules(): string[] {
  return readdirSync(join(REPO, "deploy/helpers")).filter((name) => name.endsWith(".mjs"))
    .filter((name) => (statSync(join(REPO, "deploy/helpers", name)).mode & 0o111) === 0)
    .map((name) => `deploy/helpers/${name}`);
}

function withModules(text: string, loop: RegExp, out: Installed): Installed {
  if (loop.test(text)) for (const source of helperModules()) if (!out.has(basename(source))) out.set(basename(source), source);
  return out;
}

function vpsInstalled(): Installed {
  const text = readFileSync(join(REPO, "deploy/vps/vps-cockpit-deploy.sh"), "utf8");
  const out: Installed = new Map();
  for (const m of text.matchAll(/^\s*"([^"|#]+)\|\$LIB\/([^"|]+)\|\d+"/gm)) {
    out.set(m[2], m[1]);
  }
  return withModules(text, VPS_MODULE_LOOP, out);
}

// Dasselbe Skript mit COCKPIT_ROLE=box: Blöcke, die nur für lab0 laufen
// (`if [ "$COCKPIT_ROLE" = "lab0" ]; then` … `fi` am Zeilenanfang), fehlen dort.
function boxInstalled(): Installed {
  return lab0Installed((text) => text.replace(/^if \[ "\$COCKPIT_ROLE" = "lab0" \]; then\n[\s\S]*?^fi\b[^\n]*\n/gm, ""));
}

function lab0Installed(filter: (text: string) => string = (text) => text): Installed {
  const text = filter(readFileSync(join(REPO, "deploy/lab0/homeserver-cockpit-deploy.sh"), "utf8"));
  const out: Installed = new Map();
  const re = /^install\b[^\n]*"\$COCKPIT_DIR\/([^"]+)"\s*\\\n\s*(\S+)/gm;
  for (const m of text.matchAll(re)) {
    if (m[2].startsWith(`${LIB}/`)) out.set(m[2].slice(LIB.length + 1), m[1]);
  }
  return withModules(text, LAB0_MODULE_LOOP, out);
}

function relativeImports(source: string): string[] {
  const text = readFileSync(join(REPO, source), "utf8");
  const specs = new Set<string>();
  for (const m of text.matchAll(/\b(?:import|export)\b[^;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g)) specs.add(m[1]);
  for (const m of text.matchAll(/\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) specs.add(m[1]);
  for (const m of text.matchAll(/^\s*import\s*["'](\.{1,2}\/[^"']+)["']/gm)) specs.add(m[1]);
  return [...specs].map((spec) => relative(REPO, join(REPO, dirname(source), spec)));
}

// Fehlende Importe, transitiv über alle installierten Module: "<importeur> → <ziel>".
function missingImports(installed: Installed): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  const queue = [...installed.entries()];
  while (queue.length > 0) {
    const [name, source] = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const dep of relativeImports(source)) {
      const want = basename(dep);
      if (installed.get(want) !== dep) {
        missing.push(`${name} → ${want} (Quelle ${dep})`);
        continue;
      }
      queue.push([want, dep]);
    }
  }
  return missing;
}

describe.each([
  ["vps", vpsInstalled],
  ["lab0", () => lab0Installed()],
  ["box", boxInstalled],
])("%s deploy: installierte Helfer bringen ihre Importe mit", (_name, collect) => {
  const installed = collect();

  it("findet die Tür im Deploy (Parser greift)", () => {
    expect(installed.get("cockpit-host-run.mjs")).toBe("deploy/helpers/cockpit-host-run");
    expect(installed.get("cockpit-state-steps.mjs")).toBe("deploy/helpers/cockpit-state-steps.mjs");
  });

  it("jeder relative Import liegt als dieselbe Quelle in LIB", () => {
    expect(missingImports(installed)).toEqual([]);
  });

  it("installiert jedes Modul der Helfer per Muster, keines per eigener Zeile", () => {
    expect(helperModules()).toEqual(expect.arrayContaining(["deploy/helpers/cockpit-return-path.mjs", "deploy/helpers/cockpit-state-steps.mjs"]));
    for (const source of helperModules()) expect(installed.get(basename(source))).toBe(source);
    // Ausführbare .mjs (Einstiegspunkte wie cockpit-borg-retention.mjs) fasst das Muster nicht an.
    expect(helperModules()).not.toContain("deploy/helpers/cockpit-borg-retention.mjs");
  });
});

describe("Module der Helfer per Muster (Karte t_51bf42a2)", () => {
  const vps = readFileSync(join(REPO, "deploy/vps/vps-cockpit-deploy.sh"), "utf8");
  const lab0 = readFileSync(join(REPO, "deploy/lab0/homeserver-cockpit-deploy.sh"), "utf8");

  it("beide Skripte tragen die Schleife, keines nennt ein Modul einzeln", () => {
    expect(vps).toMatch(VPS_MODULE_LOOP);
    expect(lab0).toMatch(LAB0_MODULE_LOOP);
    for (const source of helperModules()) {
      expect(vps).not.toContain(`"${source}|`);
      expect(lab0).not.toMatch(new RegExp(`^install [^\\n]*"\\$COCKPIT_DIR/${source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "m"));
    }
  });

  it("VPS: die Module kommen nach dem Checkout dazu, vor dem Sichern — der Rückfall nimmt genau sie zurück", () => {
    const flow = vps.slice(vps.indexOf('git checkout -q -B main "$REPO_COMMIT"'));
    expect(flow.indexOf("\nhelper_modules\n")).toBeGreaterThan(0);
    expect(flow.indexOf("\nhelper_modules\n")).toBeLessThan(flow.indexOf("\nsave_targets\n"));
    for (const name of ["save_targets", "install_table", "restore_targets"]) {
      const body = vps.slice(vps.indexOf(`\n${name}() {`), vps.indexOf("\n}\n", vps.indexOf(`\n${name}() {`)));
      expect(body).toContain('"${FOOTPRINT[@]}"');
      expect(body).not.toContain('"${TABLE[@]}"');
    }
  });
});

// Befund B1 der Zweitprüfung (Karte t_c3cec8d8): ein Modul, dessen Ziel schon fest
// belegt ist — deploy/helpers/cockpit-host-run.mjs auf den Root-Helfer der Tür, den
// sudo über node startet —, bricht beide Deploys ab, bevor etwas installiert wird.
describe("Module der Helfer überschreiben kein festes Ziel (Befund B1, Karte t_c3cec8d8)", () => {
  const vps = readFileSync(join(REPO, "deploy/vps/vps-cockpit-deploy.sh"), "utf8");
  const lab0 = readFileSync(join(REPO, "deploy/lab0/homeserver-cockpit-deploy.sh"), "utf8");
  const between = (text: string, start: string, end: string) => {
    const from = text.indexOf(start);
    expect(from, `${start} im Skript`).toBeGreaterThanOrEqual(0);
    const to = text.indexOf(end, from);
    expect(to, `${end} nach ${start}`).toBeGreaterThan(from);
    return text.slice(from, to + end.length);
  };
  // Ein Checkout mit den gegebenen Modulen (644) unter deploy/helpers.
  const checkout = (modules: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "b1-"));
    mkdirSync(join(dir, "deploy/helpers"), { recursive: true });
    for (const name of modules) writeFileSync(join(dir, "deploy/helpers", name), "export {};\n", { mode: 0o644 });
    return dir;
  };
  const bash = (script: string, cwd: string) => spawnSync("bash", ["-c", script], { cwd, encoding: "utf8" });

  // Der echte Text von TABLE und helper_modules, in einem Checkout ausgeführt.
  const vpsModules = (modules: string[]) => {
    const dir = checkout(modules);
    const table = between(vps, "readonly TABLE=(", "\n)\n");
    const fn = between(vps, "helper_modules() {", "\n}\n");
    try {
      return bash(["ROOT=/r LIB=/r/lib UNITS=/r/units SBIN=/r/sbin", 'log() { echo "$*"; }', table, 'FOOTPRINT=("${TABLE[@]}")', fn,
        "helper_modules || exit $?", 'printf "%s\\n" "${FOOTPRINT[@]}"'].join("\n"), dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const lab0Check = (modules: string[]) => {
    const dir = checkout(modules);
    const check = between(lab0, "LIB_FIXED_TARGETS=(", "\n  done\ndone\n");
    try {
      return bash([`COCKPIT_DIR=${JSON.stringify(dir)}`, 'die() { echo "FEHLER: $*" >&2; exit 1; }', check, "echo frei"].join("\n"), dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it("VPS: ein Modul auf einem Ziel der Tabelle bricht mit 73 ab, ohne es in den Fußabdruck zu nehmen", () => {
    for (const name of ["cockpit-host-run.mjs", "cockpit-capability-action.mjs"]) {
      const run = vpsModules(["cockpit-a.mjs", name]);
      expect(run.status).toBe(73);
      expect(run.stdout).toContain(`helper module deploy/helpers/${name} would overwrite /r/lib/${name}`);
      expect(run.stdout).not.toContain(`deploy/helpers/${name}|`);
    }
  });

  it("VPS: freie Module kommen in den Fußabdruck", () => {
    const run = vpsModules(["cockpit-a.mjs", "cockpit-b.mjs"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("deploy/helpers/cockpit-a.mjs|/r/lib/cockpit-a.mjs|644");
    expect(run.stdout).toContain("deploy/helpers/cockpit-b.mjs|/r/lib/cockpit-b.mjs|644");
  });

  it("Lab0: ein Modul auf einem fest installierten Ziel bricht ab; freie Module nicht", () => {
    for (const name of ["cockpit-host-run.mjs", "cockpit-capability-action.mjs", "cockpit-borg-retention.mjs"]) {
      const run = lab0Check(["cockpit-a.mjs", name]);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Modul deploy/helpers/${name} würde /usr/local/lib/wireguard-ops-cockpit/${name} überschreiben`);
      expect(run.stdout).not.toContain("frei");
    }
    const free = lab0Check(["cockpit-a.mjs", "cockpit-b.mjs"]);
    expect(free.status).toBe(0);
    expect(free.stdout).toContain("frei");
  });

  it("Lab0: die Prüfung läuft direkt nach dem Checkout, vor jeder Installation, und kennt jedes feste Ziel in LIB", () => {
    const check = lab0.indexOf("LIB_FIXED_TARGETS=(");
    expect(check).toBeGreaterThan(lab0.indexOf('checkout --quiet --detach "$REPO_COMMIT"'));
    expect(check).toBeLessThan(lab0.indexOf("npm ci --no-audit"));
    expect(check).toBeLessThan(lab0.indexOf("\n# 6) Secrets"));
    const listed = new Set(between(lab0, "LIB_FIXED_TARGETS=(", ")").slice("LIB_FIXED_TARGETS=(".length, -1).split(/\s+/).filter(Boolean));
    // Feste install-Zeilen nach LIB (ohne das Muster) und die for-Schleife mit tgt=…/$(basename "$f").
    const fixed = new Set([...lab0.matchAll(/^install\b[^\n]*"\$COCKPIT_DIR\/[^"]+"\s*\\\n\s*\/usr\/local\/lib\/wireguard-ops-cockpit\/(\S+)/gm)].map((m) => m[1]));
    for (const m of lab0.matchAll(/^for f in ([^;\n]+); do\n(?:[^\n]*\n){0,3}?\s*tgt="\/usr\/local\/lib\/wireguard-ops-cockpit\/\$\(basename "\$f"\)"/gm)) {
      for (const source of m[1].split(/\s+/)) fixed.add(basename(source));
    }
    expect([...fixed]).toEqual(expect.arrayContaining(["cockpit-host-run.mjs", "cockpit-capability-action.mjs", "homeserver-cockpit-deploy.sh"]));
    expect([...fixed].filter((name) => !listed.has(name))).toEqual([]);
  });
});
