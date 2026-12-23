import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// COCKPIT_PLAN_REVIEW kommt auf den Hosts aus einem geprüften API-Drop-in der
// Deploys (Karte t_b1d32bef, doc/setup/host-run.md 2d). systemd lässt jeden Wert
// aus einer EnvironmentFile der Unit (.env, api.env, …) ein Environment= aus
// einem Drop-in überstimmen, gleich in welcher Reihenfolge (systemd.exec(5)).
// Darum darf keine Vorlage und kein Deploy die Variable in eine Env-Datei bringen.

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const DROPIN = "deploy/systemd/wireguard-ops-cockpit-api-plan-review.conf";
const TARGET = "wireguard-ops-cockpit-api\\.service\\.d/zz-plan-review\\.conf";
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const codeLines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));

describe("plan-review switch from the API drop-in", () => {
  it("leaves no active COCKPIT_PLAN_REVIEW line in the env examples", () => {
    for (const example of [".env.example", ".env.vps.example"]) {
      expect(read(example), example).not.toMatch(/^\s*(export\s+)?COCKPIT_PLAN_REVIEW\s*=/m);
    }
  });

  it("never names the variable in a deploy script or another unit file", () => {
    const scripts = ["deploy/vps/vps-cockpit-deploy.sh", "deploy/lab0/homeserver-cockpit-deploy.sh",
      ...readdirSync(join(REPO, "deploy/box")).map((name) => `deploy/box/${name}`),
      ...readdirSync(join(REPO, "deploy/systemd")).map((name) => `deploy/systemd/${name}`).filter((path) => path !== DROPIN)];
    for (const script of scripts) expect(read(script), script).not.toContain("COCKPIT_PLAN_REVIEW");
  });

  it("sets exactly the switch in the drop-in, without an EnvironmentFile", () => {
    const lines = codeLines(read(DROPIN));
    expect(lines).toEqual(["[Service]", expect.stringMatching(/^Environment=COCKPIT_PLAN_REVIEW=(on|off)$/)]);
    expect(lines.filter((line) => /EnvironmentFile/.test(line))).toEqual([]);
  });

  it("is installed by the VPS table and by the Lab0/box deploy", () => {
    expect(read("deploy/vps/vps-cockpit-deploy.sh")).toMatch(
      new RegExp(`^\\s*"${DROPIN}\\|\\$UNITS/${TARGET}\\|644"$`, "m"));
    // Lab0 und Box fahren dasselbe Skript; Blöcke nur für lab0 fehlen auf der Box.
    const box = read("deploy/lab0/homeserver-cockpit-deploy.sh")
      .replace(/^if \[ "\$COCKPIT_ROLE" = "lab0" \]; then\n[\s\S]*?^fi\b[^\n]*\n/gm, "");
    expect(box).toMatch(new RegExp(
      `^install -m 644 "\\$COCKPIT_DIR/${DROPIN}" \\\\\\n\\s*/etc/systemd/system/${TARGET}$`, "m"));
  });
});
