import { spawn } from "node:child_process";

import type { HostRunManifest } from "./host-run.js";
import { type Command, splitShell, type Word } from "./host-run-shell-split.js";

// ── Static syntax test of a host-run manifest (card t_24e34c29) ───────────
// Job 803d78f3 (17.12.2026) died in step 1 on `python3 -I -B -c "…\n…"` with
// a literal backslash-n: "unexpected character after line continuation
// character". The doorkeeper had passed it, and `bash -n` passes it too (the
// shell text is fine, the Python inside is not). So the test does both, and
// nothing of the plan is ever executed:
//   - every `run` of steps and checks through
//     `/bin/bash --noprofile --norc -n` (the helper's shell, script on stdin,
//     environment only LANG=C.UTF-8, short limit); what passes only with
//     `-O extglob` is "not checked: extglob-dependent";
//   - the Python inside: the argument of `python3 -c` (also -I/-B, python,
//     /usr/bin/python3, behind env/timeout/nice/sudo, inside $(…), `bash -c`,
//     a static here-document fed to bash) and the body of a here-document or
//     here-string fed to `python3 -`, parsed with ast.parse by `python3 -I`
//     over stdin.
// The shell text is split the way bash splits it (quotes, $'…', line
// continuation, comments, operators, here-documents). What cannot be split or
// is not static (code built from variables or substitutions, a command name
// from an expansion, a wrapper with an expanded word, `bash -c`/`eval` with
// shell text built at run time, a shell or `source` reading a pipe, an
// expanding here-document/here-string or `<(…)`, Python reading a pipe or a
// file, python named as another command's argument) is reported as
// "not checked" with the step — never silently as ok. A finding stops the job
// before any model runs; it names a broken plan and is no security decision
// (that stays with the doorkeeper).

export interface SyntaxFinding {
  where: string;
  tool: "bash" | "python";
  line: number | null;
  message: string;
}

export interface SyntaxUnchecked {
  where: string;
  reason: string;
}

export interface HostRunSyntaxResult {
  errors: SyntaxFinding[];
  unchecked: SyntaxUnchecked[];
  shellChecked: number;
  pythonChecked: number;
}

export interface SyntaxTools {
  bash: string;
  python: string;
  timeoutMs: number;
}

export const DEFAULT_SYNTAX_TOOLS: SyntaxTools = { bash: "/bin/bash", python: "python3", timeoutMs: 5_000 };

export interface PythonSnippet { via: string; code: string }
export interface ShellPython { snippets: PythonSnippet[]; unchecked: string[] }

const PYTHON = /^python(?:3(?:\.\d+)?)?$/;
const SHELLS = /^(?:ba|da)?sh$/;
// Commands that run their arguments as the next command.
const WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "exec", "command", "ionice", "setsid", "stdbuf", "sudo", "runuser", "chroot"]);
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const MAX_DEPTH = 4;

const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

// Where the interpreter's options end: the code of -c, stdin, a script or a module.
type PythonUse = { kind: "code"; word: Word | undefined } | { kind: "stdin" } | { kind: "other" };

function pythonUse(words: Word[], from: number): PythonUse {
  for (let j = from; j < words.length; j++) {
    const w = words[j].text;
    if (w === "-") return { kind: "stdin" };
    if (w === "--") return words[j + 1] ? { kind: "other" } : { kind: "stdin" };
    if (w.startsWith("--")) continue;
    if (!w.startsWith("-")) return { kind: "other" };
    for (let k = 1; k < w.length; k++) {
      const flag = w[k];
      if (flag === "c") return { kind: "code", word: k + 1 < w.length ? { ...words[j], text: w.slice(k + 1) } : words[j + 1] };
      if (flag === "m") return { kind: "other" };
      if (flag === "W" || flag === "X") {
        if (k + 1 === w.length) j++;
        break;
      }
    }
  }
  return { kind: "stdin" };
}

// What an interpreter reading stdin gets: the last stdin redirection wins.
type Input = { kind: "pipe" } | { kind: "none" } | { kind: "file" } | { kind: "process" } | { kind: "dynamic"; label: string } | { kind: "text"; label: string; text: string };

function commandInput(command: Command): Input {
  const input = command.stdin[command.stdin.length - 1];
  if (!input) return command.piped ? { kind: "pipe" } : { kind: "none" };
  if (input.kind === "file" || input.kind === "process") return { kind: input.kind };
  const label = input.kind === "heredoc" ? "here-document" : "here-string";
  return input.dynamic ? { kind: "dynamic", label } : { kind: "text", label, text: input.text };
}

function interpreterInput(command: Command, via: string, snippets: PythonSnippet[], unchecked: string[], use: PythonUse): void {
  if (use.kind === "code") {
    if (!use.word) unchecked.push(`${via} -c without code`);
    else if (use.word.dynamic) unchecked.push(`${via} -c with code built by the shell (expansion or substitution)`);
    else snippets.push({ via: `${via} -c`, code: use.word.text });
    return;
  }
  if (use.kind === "other") return;
  const input = commandInput(command);
  if (input.kind === "pipe") unchecked.push(`${via} reads its code from a pipe`);
  else if (input.kind === "none") unchecked.push(`${via} reads its code from stdin without a here-document`);
  else if (input.kind === "file") unchecked.push(`${via} reads its code from a file`);
  else if (input.kind === "process") unchecked.push(`${via} reads its code from a process substitution <(…)`);
  else if (input.kind === "dynamic") unchecked.push(`${via} ${input.label} with shell expansion (unquoted delimiter)`);
  else snippets.push({ via: `${via} ${input.label}`, code: input.text });
}

// A shell's script operand (`bash x.sh`), or -1 when it reads stdin (`-s`, none).
function shellOperand(words: Word[], from: number): number {
  for (let j = from; j < words.length; j++) {
    const w = words[j].text;
    if (w === "--" || w === "-") return j + 1 < words.length ? j + 1 : -1;
    if (!/^[-+]./.test(w)) return j;
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(w)) return -1;
    if (/^[-+][oO]$/.test(w) || w === "--rcfile" || w === "--init-file") j++;
  }
  return -1;
}

const processSubstitution = (word: Word | undefined) => Boolean(word?.dynamic && word.text.startsWith("<("));
const STDIN_PATH = /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/;

// Shell text a shell or `source` reads over stdin (B2, t_acca7726): a static
// here-document or here-string is followed, text built at run time is named.
function shellStdin(command: Command, name: string, deeper: (text: string) => void, unchecked: string[]): boolean {
  const input = commandInput(command);
  if (input.kind === "pipe") unchecked.push(`${name} reads shell text from a pipe; not checked`);
  else if (input.kind === "process") unchecked.push(`${name} reads shell text from a process substitution <(…); not checked`);
  else if (input.kind === "dynamic") unchecked.push(`${name} ${input.label} with shell expansion; shell text built at run time is not checked`);
  else if (input.kind === "text") deeper(input.text);
  else return false;
  return true;
}

// What a shell or `source` at `at` runs: its `-c` text, a script operand or
// stdin. Static text is followed; text built at run time is named.
function shellRuns(command: Command, at: number, deeper: (text: string) => void, unchecked: string[]): void {
  const words = command.words;
  const name = basename(words[at].text);
  const source = name === "source" || name === ".";
  const flag = source ? -1 : words.findIndex((w, index) => index > at && /^-[A-Za-z]*c[A-Za-z]*$/.test(w.text));
  const code = flag >= 0 ? words[flag + 1] : undefined;
  if (code && !code.dynamic) return deeper(code.text);
  if (code) { unchecked.push(`${name} -c runs shell text built at run time (expansion or substitution); not checked`); return; }
  const script = flag >= 0 ? undefined : source ? words[at + 1] : words[shellOperand(words, at + 1)];
  if (processSubstitution(script)) { unchecked.push(`${name} runs shell text from a process substitution <(…); not checked`); return; }
  const readsStdin = flag < 0 && (script ? STDIN_PATH.test(script.text) : !source);
  if (readsStdin && shellStdin(command, name, deeper, unchecked)) return;
  if (!source && words.some((w) => /python/.test(w.text))) unchecked.push(`${name} runs shell text built at run time that mentions python`);
}

// The Python a shell text runs: the code of each interpreter call, and what is
// there but cannot be checked statically.
export function shellPython(run: string, depth = 0): ShellPython {
  const snippets: PythonSnippet[] = [];
  const unchecked: string[] = [];
  const nested: string[] = [];
  let commands: Command[];
  try {
    commands = splitShell(run, nested);
  } catch (error) {
    return { snippets, unchecked: [`shell text not splittable (${(error as Error).message}); Python in it not checked`] };
  }
  const deeper = (text: string) => {
    if (depth >= MAX_DEPTH) { unchecked.push("shell text nested too deeply; Python in it not checked"); return; }
    const inner = shellPython(text, depth + 1);
    snippets.push(...inner.snippets);
    unchecked.push(...inner.unchecked);
  };
  for (const command of commands) {
    const words = command.words;
    let start = 0;
    while (start < words.length && (RESERVED.has(words[start].text) || ASSIGNMENT.test(words[start].text))) start++;
    const name = words[start] ? basename(words[start].text) : "";
    const later = words.findIndex((w, index) => index > start && PYTHON.test(basename(w.text)));
    // Behind a wrapper the command it runs is its first python or shell word.
    const inner = WRAPPERS.has(name) ? words.findIndex((w, index) => index > start && (PYTHON.test(basename(w.text)) || SHELLS.test(basename(w.text)))) : start;
    const runs = words[inner] ? basename(words[inner].text) : "";
    // A command name from an expansion (`$PY -c …`, `"${PYTHON:-python3}" -c …`)
    // can be any interpreter: not checked (H3, t_913be6c4). Behind a wrapper
    // that names no python or shell, any expanded word may be the command
    // (`timeout 5 $PY -I -c …`, `sudo -u root "$PY" - <<…`; B2, t_acca7726).
    const wrapped = inner < 0 ? words.findIndex((w, index) => index > start && w.dynamic) : -1;
    if (words[start]?.dynamic) {
      unchecked.push(`command named through a shell expansion (${words[start].text.slice(0, 60)}); what it runs is not checked`);
    } else if (wrapped >= 0) {
      unchecked.push(`${name.slice(0, 40)} runs a command with a word from a shell expansion (${words[wrapped].text.slice(0, 60)}); what it runs is not checked`);
    } else if (words[inner]?.dynamic && (PYTHON.test(runs) || SHELLS.test(runs))) {
      unchecked.push(`interpreter named through a shell expansion: ${runs.slice(0, 60)}`);
    } else if (PYTHON.test(runs)) {
      interpreterInput(command, runs, snippets, unchecked, pythonUse(words, inner + 1));
    } else if (SHELLS.test(runs) || runs === "source" || runs === ".") {
      shellRuns(command, inner, deeper, unchecked);
    } else if (name === "eval") {
      const args = words.slice(start + 1);
      if (args.some((w) => w.dynamic)) unchecked.push("eval runs shell text built at run time (expansion or substitution); not checked");
      else if (args.some((w) => /python/.test(w.text))) unchecked.push("eval builds shell text at run time that mentions python");
    } else if (later >= 0 && words.slice(later + 1).some((w) => /^-[A-Za-z]*c/.test(w.text))) {
      // find -exec, xargs, ssh …: python as another command's argument.
      unchecked.push(`${basename(words[later].text)} -c as an argument of ${name.slice(0, 40)}`);
    }
  }
  for (const text of nested) deeper(text);
  return { snippets, unchecked };
}

// ── Running the parsers (nothing of the plan is executed) ──────────────────

interface Spawned { code: number | null; stdout: string; stderr: string; error: string | null }

function runWithInput(command: string, args: string[], input: string, timeoutMs: number, env: Record<string, string> = {}): Promise<Spawned> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: Spawned) => { if (!settled) { settled = true; resolve(result); } };
    // Empty environment (bash only gets LANG): no secret of the API reaches the parsers.
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { if (stdout.length < 1_000_000) stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < 100_000) stderr += chunk; });
    child.on("error", (error) => finish({ code: null, stdout, stderr, error: error.message }));
    child.on("close", (code, signal) => finish({ code, stdout, stderr, error: signal ? `ended by ${signal} (limit ${timeoutMs} ms)` : null }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

// Only ast.parse: builds the syntax tree, runs nothing of the code.
const AST_CHECK = [
  "import ast, json, sys",
  "out = []",
  "for code in json.loads(sys.stdin.buffer.read().decode('utf-8')):",
  "    try:",
  "        ast.parse(code)",
  "        out.append(None)",
  "    except SyntaxError as e:",
  "        out.append({'line': e.lineno, 'message': e.msg})",
  "    except Exception as e:",
  "        out.append({'unchecked': type(e).__name__})",
  "print(json.dumps(out))",
].join("\n");

type ParseResult = { line: number | null; message: string } | { unchecked: string } | null;

// Like the helper's step shell (deploy/helpers/cockpit-host-run: no extglob,
// LANG=C.UTF-8; H9, t_913be6c4).
export const BASH_SYNTAX_ARGS = ["--noprofile", "--norc", "-n"];
// Second look only when the first fails: bash parses line by line, so a plan's
// own `shopt -s extglob` on an earlier line of its own takes effect before
// `ls !(x)` is read when it runs, but `-n` executes no shopt. Whether the shopt
// really comes first (not on the same line, in an `if` or a function) `-n`
// cannot tell, so passing only with extglob is "not checked", never ok
// (B1, t_acca7726).
export const BASH_SYNTAX_EXTGLOB_ARGS = ["--noprofile", "--norc", "-O", "extglob", "-n"];
export const BASH_SYNTAX_ENV = { LANG: "C.UTF-8" };

export async function bashSyntaxError(run: string, tools: SyntaxTools): Promise<ParseResult> {
  const result = await runWithInput(tools.bash, BASH_SYNTAX_ARGS, run, tools.timeoutMs, BASH_SYNTAX_ENV);
  if (result.error) return { unchecked: `bash -n not available: ${result.error}` };
  if (result.code === 0) return null;
  const extglob = await runWithInput(tools.bash, BASH_SYNTAX_EXTGLOB_ARGS, run, tools.timeoutMs, BASH_SYNTAX_ENV);
  if (!extglob.error && extglob.code === 0) {
    return { unchecked: "bash -n: extglob-dependent (valid only if `shopt -s extglob` takes effect on an earlier line of its own); not checked" };
  }
  const text = result.stderr.trim().split("\n").find((line) => line.trim()) ?? `bash -n exit ${result.code}`;
  const line = /line (\d+):/.exec(text);
  return { line: line ? Number(line[1]) : null, message: text.replace(/^.*?bash: (?:line \d+: )?/, "").slice(0, 300) };
}

async function pythonResults(codes: string[], tools: SyntaxTools): Promise<ParseResult[]> {
  if (codes.length === 0) return [];
  const result = await runWithInput(tools.python, ["-I", "-S", "-c", AST_CHECK], JSON.stringify(codes), tools.timeoutMs);
  let parsed: unknown = null;
  try {
    if (result.code === 0) parsed = JSON.parse(result.stdout);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed) || parsed.length !== codes.length) {
    const why = result.error ?? (result.stderr.trim().split("\n").pop() || `exit ${result.code}`);
    return codes.map(() => ({ unchecked: `python3 not usable on the API host (${why.slice(0, 120)})` }));
  }
  return parsed.map((entry: Record<string, unknown> | null) => {
    if (entry === null) return null;
    if (typeof entry.unchecked === "string") return { unchecked: `ast.parse ended with ${entry.unchecked}` };
    return { line: typeof entry.line === "number" ? entry.line : null, message: String(entry.message ?? "syntax error") };
  });
}

function label(kind: "S" | "C", index: number, name: string): string {
  return `${kind}${index + 1} (${name.replace(/\s+/g, " ").slice(0, 60)})`;
}

export async function checkHostRunSyntax(manifest: HostRunManifest, tools: SyntaxTools = DEFAULT_SYNTAX_TOOLS): Promise<HostRunSyntaxResult> {
  const runs = [
    ...manifest.steps.map((step, index) => ({ where: label("S", index, step.name), run: step.reboot ? undefined : step.run })),
    ...manifest.checks.map((check, index) => ({ where: label("C", index, check.name), run: check.run })),
  ].filter((item): item is { where: string; run: string } => typeof item.run === "string");
  const errors: SyntaxFinding[] = [];
  const unchecked: SyntaxUnchecked[] = [];
  const python: Array<PythonSnippet & { where: string }> = [];
  let shellChecked = 0;
  for (const { where, run } of runs) {
    const bash = await bashSyntaxError(run, tools);
    if (bash && "unchecked" in bash) unchecked.push({ where, reason: bash.unchecked });
    else if (bash) errors.push({ where, tool: "bash", line: bash.line, message: bash.message });
    else shellChecked++;
    const found = shellPython(run);
    python.push(...found.snippets.map((snippet) => ({ where, ...snippet })));
    unchecked.push(...found.unchecked.map((reason) => ({ where, reason })));
  }
  const results = await pythonResults(python.map((item) => item.code), tools);
  let pythonChecked = 0;
  results.forEach((result, index) => {
    const { where, via } = python[index];
    if (result === null) pythonChecked++;
    else if ("unchecked" in result) unchecked.push({ where, reason: `${via}: ${result.unchecked}` });
    else errors.push({ where, tool: "python", line: result.line, message: `${via}: ${result.message}` });
  });
  return { errors, unchecked, shellChecked, pythonChecked };
}

export function syntaxFindingText(error: SyntaxFinding): string {
  return `${error.where}: ${error.tool === "bash" ? "bash -n" : "Python"}${error.line !== null ? `, Zeile ${error.line}` : ""}: ${error.message}`;
}

// "ok" only when nothing stayed unchecked; otherwise "teilweise geprüft" (H4, t_913be6c4).
export function syntaxSummary(result: HostRunSyntaxResult): string {
  const open = [...new Set(result.unchecked.map((item) => item.where))];
  const counts = `(bash -n ${result.shellChecked}, Python ${result.pythonChecked})`;
  const head = result.errors.length
    ? `FEHLER (${result.errors.length}): ${result.errors.slice(0, 2).map(syntaxFindingText).join("; ")}`
    : open.length ? `teilweise geprüft ${counts}` : `ok ${counts}`;
  return open.length ? `${head}; nicht geprüft: ${open.slice(0, 4).join(", ")}${open.length > 4 ? ` (+${open.length - 4})` : ""}` : head;
}
