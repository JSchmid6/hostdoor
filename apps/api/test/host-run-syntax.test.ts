import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { classifyHostRunFocus, type HostRunManifest } from "../src/host-run.js";
import {
  bashSyntaxError,
  checkHostRunSyntax,
  DEFAULT_SYNTAX_TOOLS,
  hostRunPlanPreview,
  PLAN_PREVIEW_MAX_LINES,
  shellPython,
  syntaxSummary,
} from "../src/host-run-syntax.js";
import { useHelperProcessTimeout } from "./zeitlimit.js";

useHelperProcessTimeout();

// The static syntax test before the doorkeeper (card t_24e34c29). Regression
// case: job 803d78f3 (17.12.2026), step 1 ran `python3 -I -B -c "…\n…"` with a
// literal backslash-n and failed with "unexpected character after line
// continuation character" — after the doorkeeper had passed it.

const fixture = JSON.parse(readFileSync(new URL("./fixtures/job-803d78f3-manifest.json", import.meta.url), "utf8")) as HostRunManifest;

const manifest = (steps: HostRunManifest["steps"], checks: HostRunManifest["checks"] = []): HostRunManifest => ({
  version: "cockpit-host-run/v1", name: "probe", purpose: "syntax test probe", mutates: false,
  steps, checks, rollback: ["nothing to undo"], risk: ["contained"],
});

describe("syntax test: job 803d78f3", () => {
  it("rejects the manifest with step, line and Python's message", async () => {
    const result = await checkHostRunSyntax(fixture);
    expect(result.errors.length).toBeGreaterThan(0);
    for (const error of result.errors) {
      expect(error).toMatchObject({ tool: "python", line: 1 });
      expect(error.where).toMatch(/^S1 \(one root step: check hashes and \.pyc/);
      expect(error.message).toContain("unexpected character after line continuation character");
    }
    expect(syntaxSummary(result)).toMatch(/^FEHLER \(\d+\): S1 \(.*\): Python, Zeile 1: python3 -c: unexpected character after line continuation character/);
  });

  it("bash -n alone lets every step and check of it through", async () => {
    const runs = [...fixture.steps.map((step) => step.run), ...fixture.checks.map((check) => check.run)].filter((run): run is string => Boolean(run));
    expect(runs.length).toBe(5);
    for (const run of runs) expect(await bashSyntaxError(run, DEFAULT_SYNTAX_TOOLS)).toBeNull();
  });
});

describe("syntax test: what passes and what fails", () => {
  it("lets a good manifest through: python -c, a quoted here-document, a check", async () => {
    const good = manifest([
      { name: "inline", run: "set -e\n/usr/bin/python3 -I -B -c 'import json, sys\nprint(json.dumps({\"a\": 1}))'" },
      { name: "heredoc", run: "python3 - <<'PY'\nimport os\nfor name in sorted(os.listdir('/etc'))[:3]:\n    print(name)\nPY\necho done" },
    ], [{ name: "check", run: "python3 -c \"import sys; sys.exit(0)\" && test -d /etc", timeoutSeconds: 10 }]);
    const result = await checkHostRunSyntax(good);
    expect(result.errors).toEqual([]);
    expect(result.unchecked).toEqual([]);
    expect(result).toMatchObject({ shellChecked: 3, pythonChecked: 3 });
    expect(syntaxSummary(result)).toBe("ok (bash -n 3, Python 3)");
  });

  it("names a shell error with its step and line", async () => {
    const result = await checkHostRunSyntax(manifest([{ name: "ok", run: "true" }, { name: "broken if", run: "echo a\nif true; then\necho b\n" }]));
    // Der Wortlaut hängt von der bash-Version ab (neuere nennen zusätzlich das offene `if`); Schritt, Werkzeug, Zeile und Kern sind fest.
    expect(result.errors).toEqual([{ where: "S2 (broken if)", tool: "bash", line: 4, message: expect.stringContaining("syntax error: unexpected end of file") }]);
  });

  it("finds broken Python in a here-document and in a check", async () => {
    const result = await checkHostRunSyntax(manifest(
      [{ name: "heredoc", run: "python3 - <<'EOF'\nprint('a'\nEOF" }],
      [{ name: "check", run: "python3 -Ic 'x = = 1'", timeoutSeconds: 5 }],
    ));
    expect(result.errors.map((error) => [error.where, error.line, error.message.split(":")[0]])).toEqual([
      ["S1 (heredoc)", 1, "python3 here-document"],
      ["C1 (check)", 1, "python3 -c"],
    ]);
  });
});

describe("syntax test: bash-faithful splitting", () => {
  const code = (run: string) => shellPython(run).snippets.map((snippet) => snippet.code);

  it("single quotes keep everything, double quotes unescape only $ ` \" \\ and newline", () => {
    expect(code(`python3 -c 'a = "\\n"'`)).toEqual([`a = "\\n"`]);
    expect(code(`python3 -c "a = \\"x\\" \\\\ \\$ \\n"`)).toEqual([`a = "x" \\ $ \\n`]);
    expect(code("python3 -c \"a = 1\\\nb\"")).toEqual(["a = 1b"]);
  });

  it("decodes $'…' and joins continued lines", () => {
    expect(code("python3 -c $'import os\\nprint(1)\\t\\x41'")).toEqual(["import os\nprint(1)\tA"]);
    expect(code("FOO=1 timeout 5 \\\n  /usr/bin/python3 -I \\\n  -B -c 'print(2)'")).toEqual(["print(2)"]);
  });

  it("splits at ; && || | and newlines, skips comments, follows $( ) and bash -c", () => {
    expect(code("true; python3 -c 'a=1' && python3 -c 'b=2' || echo x | cat\n# python3 -c 'broken ='\npython3 -c 'c=3'")).toEqual(["a=1", "b=2", "c=3"]);
    expect(code(`x="$(python3 -c 'print(4)')"; bash -c "python3 -c 'print(5)'"`)).toEqual(["print(5)", "print(4)"]);
    expect(code("python3 -IBc'print(6)'")).toEqual(["print(6)"]);
  });

  it("takes the body of a here-document or here-string fed to python", () => {
    expect(code("python3 - <<-'X'\n\tprint(7)\n\tX\n")).toEqual(["print(7)\n"]);
    expect(code("python3 <<< 'print(8)'")).toEqual(["print(8)\n"]);
    expect(code("cat <<EOF | grep a\nnot python\nEOF\npython3 -c 'print(9)' 2>&1 >/dev/null")).toEqual(["print(9)"]);
  });

  it("leaves scripts, modules and plain words alone", () => {
    expect(shellPython("python3 /opt/x.py --flag; python3 -m json.tool f; apt-get install -y python3; echo python3")).toEqual({ snippets: [], unchecked: [] });
  });
});

describe("syntax test: what cannot be checked is named, never ok", () => {
  it("reports dynamic code, pipes, files and an unquoted here-document as not checked", async () => {
    const result = await checkHostRunSyntax(manifest([
      { name: "variable", run: "CODE='print(1)'; python3 -c \"$CODE\"" },
      { name: "pipe", run: "curl -fsS https://example.invalid/x.py | python3" },
      { name: "file", run: "python3 - < /tmp/x.py" },
      { name: "expanding heredoc", run: "python3 - <<EOF\nprint($HOME)\nEOF" },
      { name: "find", run: "find /etc -name '*.conf' -exec python3 -c 'x' {} \\;" },
      { name: "unsplittable", run: "echo 'open" },
    ]));
    expect(result.unchecked.map((item) => item.where)).toEqual([
      "S1 (variable)", "S2 (pipe)", "S3 (file)", "S4 (expanding heredoc)", "S5 (find)", "S6 (unsplittable)",
    ]);
    expect(result.unchecked[5].reason).toMatch(/^shell text not splittable/);
    // bash -n finds the open quote; the Python part says it could not look.
    expect(result.errors).toEqual([expect.objectContaining({ where: "S6 (unsplittable)", tool: "bash" })]);
    expect(result.pythonChecked).toBe(0);
    expect(syntaxSummary(result)).toContain("nicht geprüft: S1 (variable), S2 (pipe), S3 (file), S4 (expanding heredoc) (+2)");
  });

  it("without python3 on the API host the Python part is not checked, bash -n still runs", async () => {
    const result = await checkHostRunSyntax(manifest([{ name: "inline", run: "python3 -c 'print(1)'" }]), { ...DEFAULT_SYNTAX_TOOLS, python: "/nonexistent/python3" });
    expect(result.errors).toEqual([]);
    expect(result.shellChecked).toBe(1);
    expect(result.pythonChecked).toBe(0);
    expect(result.unchecked).toEqual([{ where: "S1 (inline)", reason: expect.stringContaining("python3 not usable on the API host") }]);
    expect(syntaxSummary(result)).toBe("ok (bash -n 1, Python 0); nicht geprüft: S1 (inline)");
  });
});

describe("plan preview", () => {
  it("has at most eight lines from the manifest's fields, never the step text", async () => {
    const syntax = await checkHostRunSyntax(fixture);
    const preview = hostRunPlanPreview(fixture, syntax, classifyHostRunFocus(fixture));
    expect(preview.length).toBeLessThanOrEqual(PLAN_PREVIEW_MAX_LINES);
    expect(preview[0]).toMatch(/^Plan: schutz-aussen-referenz-t_1286a04b — Renew the schutz-aussen reference/);
    expect(preview).toContain("Wirkung: ändert das System (mutates: true)");
    expect(preview).toContain("Umfang: 2 Schritte, 3 Checks, 0 Neustarts");
    expect(preview).toContain("Risiko: contained");
    expect(preview.find((line) => line.startsWith("Syntaxtest: FEHLER"))).toBeDefined();
    expect(preview.find((line) => line.startsWith("Hinweise (deterministisch): "))).toBeDefined();
    for (const line of preview) {
      expect(line.length).toBeLessThanOrEqual(300);
      expect(line).not.toContain("\n");
      expect(line).not.toContain("hashlib");
    }
  });

  it("counts reboots apart and says when the plan only reads", async () => {
    const reading = manifest([{ name: "look", run: "uptime" }, { name: "restart", reboot: true }], [{ name: "up", run: "true", timeoutSeconds: 5 }]);
    const preview = hostRunPlanPreview(reading, await checkHostRunSyntax(reading), classifyHostRunFocus(reading));
    expect(preview).toEqual([
      "Plan: probe — syntax test probe",
      "Wirkung: nur lesen (mutates: false)",
      "Umfang: 1 Schritte, 1 Checks, 1 Neustarts",
      "Risiko: contained",
      "Rückweg: nothing to undo",
      "Syntaxtest: ok (bash -n 2, Python 0)",
      "Hinweise (deterministisch): reboot",
    ]);
  });
});
