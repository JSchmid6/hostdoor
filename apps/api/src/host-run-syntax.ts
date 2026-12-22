import { spawn } from "node:child_process";

import type { HostRunFocus, HostRunManifest } from "./host-run.js";

// ── Static syntax test of a host-run manifest (card t_24e34c29) ───────────
// Job 803d78f3 (17.12.2026) died in step 1 on `python3 -I -B -c "…\n…"` with
// a literal backslash-n: "unexpected character after line continuation
// character". The doorkeeper had passed it, and `bash -n` passes it too (the
// shell text is fine, the Python inside is not). So the test does both, and
// nothing of the plan is ever executed:
//   - every `run` of steps and checks through `/bin/bash --noprofile --norc -n`
//     (the helper's shell, script on stdin, empty environment, short limit);
//   - the Python inside: the argument of `python3 -c` (also -I/-B, python,
//     /usr/bin/python3, behind env/timeout/nice/sudo, inside $(…), `bash -c`)
//     and the body of a here-document or here-string fed to `python3 -`,
//     parsed with ast.parse by `python3 -I` over stdin.
// The shell text is split the way bash splits it (quotes, $'…', line
// continuation, comments, operators, here-documents). What cannot be split or
// is not static (code built from variables or substitutions, Python reading a
// pipe or a file, python named as another command's argument) is reported as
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

// ── Shell splitting ────────────────────────────────────────────────────────

interface Word { text: string; dynamic: boolean; quoted: boolean }
type Stdin = { kind: "heredoc" | "herestring"; text: string; dynamic: boolean } | { kind: "file" };
interface Command { words: Word[]; stdin: Stdin[]; piped: boolean }

export interface PythonSnippet { via: string; code: string }
export interface ShellPython { snippets: PythonSnippet[]; unchecked: string[] }

class ShellSplitError extends Error {}

const PYTHON = /^python(?:3(?:\.\d+)?)?$/;
const SHELLS = /^(?:ba|da)?sh$/;
// Commands that run their arguments as the next command.
const WRAPPERS = new Set(["env", "timeout", "nice", "nohup", "exec", "command", "ionice", "setsid", "stdbuf", "sudo", "runuser", "chroot"]);
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const PARAMETER_START = /[A-Za-z0-9_@*#?$!-]/;
const MAX_DEPTH = 4;

const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

function closingSingleQuote(s: string, open: number): number {
  const end = s.indexOf("'", open + 1);
  if (end < 0) throw new ShellSplitError("unclosed single quote");
  return end;
}

// Index after the parenthesis that closes the one at `open`.
function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") { i++; continue; }
    if (c === "'") { i = closingSingleQuote(s, i); continue; }
    if (c === "\"") { i = closingDoubleQuote(s, i); continue; }
    if (c === "`") { i = closingBacktick(s, i); continue; }
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return i + 1;
  }
  throw new ShellSplitError("unclosed $( or ( substitution");
}

function closingDoubleQuote(s: string, open: number): number {
  for (let i = open + 1; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === "$" && s[i + 1] === "(") { i = closingParen(s, i + 1) - 1; continue; }
    if (s[i] === "`") { i = closingBacktick(s, i); continue; }
    if (s[i] === "\"") return i;
  }
  throw new ShellSplitError("unclosed double quote");
}

function closingBacktick(s: string, open: number): number {
  for (let i = open + 1; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === "`") return i;
  }
  throw new ShellSplitError("unclosed backtick");
}

function closingBrace(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") { i++; continue; }
    if (c === "'") { i = closingSingleQuote(s, i); continue; }
    if (c === "\"") { i = closingDoubleQuote(s, i); continue; }
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) return i + 1;
  }
  throw new ShellSplitError("unclosed ${ expansion");
}

const ANSI_ESCAPES: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", "\"": "\"", "?": "?" };
const ANSI_HEX: Record<string, RegExp> = { x: /^[0-9A-Fa-f]{1,2}/, u: /^[0-9A-Fa-f]{1,4}/, U: /^[0-9A-Fa-f]{1,8}/ };

// $'…' with its $ at `open`: the decoded text and the index of the closing quote.
function ansiCString(s: string, open: number): [string, number] {
  let out = "";
  for (let i = open + 2; i < s.length; i++) {
    const c = s[i];
    if (c === "'") return [out, i];
    if (c !== "\\") { out += c; continue; }
    const e = s[++i];
    if (e === undefined) break;
    if (e in ANSI_ESCAPES) { out += ANSI_ESCAPES[e]; continue; }
    const hex = e in ANSI_HEX ? ANSI_HEX[e].exec(s.slice(i + 1)) : null;
    if (hex) { out += String.fromCodePoint(parseInt(hex[0], 16)); i += hex[0].length; continue; }
    const octal = /^[0-7]{1,3}/.exec(s.slice(i));
    if (octal) { out += String.fromCharCode(parseInt(octal[0], 8)); i += octal[0].length - 1; continue; }
    if (e === "c" && s[i + 1] !== undefined) { out += String.fromCharCode(s.charCodeAt(++i) & 0x1f); continue; }
    out += "\\" + e;
  }
  throw new ShellSplitError("unclosed $' quote");
}

type Redirect = "file" | "stdin-file" | "heredoc" | "heredoc-strip" | "herestring";

// Splits shell text into simple commands the way bash does. The text of
// substitutions ($(…), `…`, <(…)) is collected in `nested`, to be split as
// shell text of its own.
function splitShell(s: string, nested: string[]): Command[] {
  const commands: Command[] = [];
  let command: Command = { words: [], stdin: [], piped: false };
  let word: Word | null = null;
  let redirect: Redirect | null = null;
  const pending: Array<{ command: Command; delimiter: string; strip: boolean; quoted: boolean }> = [];

  const current = (): Word => (word ??= { text: "", dynamic: false, quoted: false });
  const endWord = () => {
    if (!word) return;
    const done = word;
    word = null;
    if (redirect === "heredoc" || redirect === "heredoc-strip") {
      pending.push({ command, delimiter: done.text, strip: redirect === "heredoc-strip", quoted: done.quoted });
    } else if (redirect === "herestring") {
      command.stdin.push({ kind: "herestring", text: done.text + "\n", dynamic: done.dynamic });
    } else if (redirect === "stdin-file") {
      command.stdin.push({ kind: "file" });
    } else if (redirect === null) {
      command.words.push(done);
    }
    redirect = null;
  };
  const endCommand = () => {
    endWord();
    if (redirect) throw new ShellSplitError("redirection without a target");
    if (command.words.length || command.stdin.length) commands.push(command);
    command = { words: [], stdin: [], piped: false };
  };
  // $… at i (unquoted or inside double quotes): appends its raw text, marks
  // the word dynamic, returns the index of its last character.
  const expansion = (i: number): number => {
    const w = current();
    const next = s[i + 1];
    let end = i + 1;
    if (next === "(") {
      end = closingParen(s, i + 1);
      const inner = s.slice(i + 2, end - 1);
      if (!inner.startsWith("(")) nested.push(inner);
    } else if (next === "{") {
      end = closingBrace(s, i + 1);
    } else if (next !== undefined && PARAMETER_START.test(next)) {
      end = i + 2;
      if (/[A-Za-z_]/.test(next)) while (end < s.length && /[A-Za-z0-9_]/.test(s[end])) end++;
    } else {
      w.text += "$";
      return i;
    }
    w.text += s.slice(i, end);
    w.dynamic = true;
    return end - 1;
  };
  const backtick = (i: number): number => {
    const end = closingBacktick(s, i);
    nested.push(s.slice(i + 1, end).replace(/\\([`$\\])/g, "$1"));
    const w = current();
    w.text += s.slice(i, end + 1);
    w.dynamic = true;
    return end;
  };
  // Here-documents start on the line after the one that named them; returns
  // the index of the last character read.
  const readHeredocs = (i: number): number => {
    for (const doc of pending.splice(0)) {
      const lines: string[] = [];
      let found = false;
      while (i + 1 < s.length) {
        const eol = s.indexOf("\n", i + 1);
        const raw = s.slice(i + 1, eol < 0 ? s.length : eol);
        i = eol < 0 ? s.length : eol;
        const line = doc.strip ? raw.replace(/^\t+/, "") : raw;
        if (line === doc.delimiter) { found = true; break; }
        lines.push(line);
      }
      if (!found) throw new ShellSplitError(`here-document ${doc.delimiter} has no end line`);
      const text = lines.length ? lines.join("\n") + "\n" : "";
      doc.command.stdin.push({ kind: "heredoc", text, dynamic: !doc.quoted && /[$`\\]/.test(text) });
    }
    return i;
  };

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "#" && word === null) {
      while (i + 1 < s.length && s[i + 1] !== "\n") i++;
    } else if (c === "\\") {
      if (s[i + 1] !== "\n") {
        const w = current();
        w.text += s[i + 1] ?? "";
        w.quoted = true;
      }
      i++;
    } else if (c === "'") {
      const end = closingSingleQuote(s, i);
      const w = current();
      w.text += s.slice(i + 1, end);
      w.quoted = true;
      i = end;
    } else if (c === "$" && s[i + 1] === "'") {
      const [text, end] = ansiCString(s, i);
      const w = current();
      w.text += text;
      w.quoted = true;
      i = end;
    } else if (c === "\"" || (c === "$" && s[i + 1] === "\"")) {
      if (c === "$") i++;
      const w = current();
      w.quoted = true;
      let j = i + 1;
      for (; j < s.length && s[j] !== "\""; j++) {
        if (s[j] === "\\") {
          const e = s[j + 1];
          // Inside double quotes a backslash quotes only $ ` " \ and newline.
          if (e === "\n") j++;
          else if (e === "$" || e === "`" || e === "\"" || e === "\\") { w.text += e; j++; }
          else w.text += "\\";
        } else if (s[j] === "$") j = expansion(j);
        else if (s[j] === "`") j = backtick(j);
        else w.text += s[j];
      }
      if (j >= s.length) throw new ShellSplitError("unclosed double quote");
      i = j;
    } else if (c === "$") {
      i = expansion(i);
    } else if (c === "`") {
      i = backtick(i);
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (c === "\n") {
      endCommand();
      i = readHeredocs(i);
    } else if ((c === "<" || c === ">") && s[i + 1] === "(") {
      const end = closingParen(s, i + 1);
      nested.push(s.slice(i + 2, end - 1));
      const w = current();
      w.text += s.slice(i, end);
      w.dynamic = true;
      i = end - 1;
    } else if (c === "<" || c === ">" || (c === "&" && s[i + 1] === ">")) {
      const fd = word !== null && !(word as Word).quoted && /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test((word as Word).text) ? (word as Word).text : null;
      if (fd !== null) word = null;
      else endWord();
      if (redirect) throw new ShellSplitError("redirection without a target");
      const op = /^(?:<<<|<<-|<<|<>|<&|<|>>|>\||>&|>|&>>|&>)/.exec(s.slice(i))![0];
      redirect = op === "<<<" ? "herestring" : op === "<<-" ? "heredoc-strip" : op === "<<" ? "heredoc"
        : (op === "<" || op === "<&") && (fd === null || fd === "0") ? "stdin-file" : "file";
      i += op.length - 1;
    } else if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      endCommand();
      const next = s[i + 1];
      if (c === "|" && next !== "|") {
        command.piped = true;
        if (next === "&") i++;
      } else if (c !== "(" && c !== ")" && (next === c || (c === ";" && next === "&"))) {
        i++;
      }
    } else {
      current().text += c;
    }
  }
  endCommand();
  if (pending.length) throw new ShellSplitError(`here-document ${pending[0].delimiter} has no body`);
  return commands;
}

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

function interpreterInput(command: Command, via: string, snippets: PythonSnippet[], unchecked: string[], use: PythonUse): void {
  if (use.kind === "code") {
    if (!use.word) unchecked.push(`${via} -c without code`);
    else if (use.word.dynamic) unchecked.push(`${via} -c with code built by the shell (expansion or substitution)`);
    else snippets.push({ via: `${via} -c`, code: use.word.text });
    return;
  }
  if (use.kind === "other") return;
  const input = command.stdin[command.stdin.length - 1];
  const kind = input?.kind === "heredoc" ? "here-document" : "here-string";
  if (!input) unchecked.push(command.piped ? `${via} reads its code from a pipe` : `${via} reads its code from stdin without a here-document`);
  else if (input.kind === "file") unchecked.push(`${via} reads its code from a file`);
  else if (input.dynamic) unchecked.push(`${via} ${kind} with shell expansion (unquoted delimiter)`);
  else snippets.push({ via: `${via} ${kind}`, code: input.text });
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
    const at = PYTHON.test(name) ? start : WRAPPERS.has(name) ? later : -1;
    if (at >= 0) {
      const via = basename(words[at].text);
      if (words[at].dynamic) unchecked.push(`interpreter named through a shell expansion: ${via.slice(0, 60)}`);
      else interpreterInput(command, via, snippets, unchecked, pythonUse(words, at + 1));
    } else if (SHELLS.test(name)) {
      const flag = words.findIndex((w, index) => index > start && /^-[A-Za-z]*c[A-Za-z]*$/.test(w.text));
      const code = flag >= 0 ? words[flag + 1] : undefined;
      if (code && !code.dynamic) deeper(code.text);
      else if (words.some((w) => /python/.test(w.text))) unchecked.push(`${name} runs shell text built at run time that mentions python`);
    } else if (name === "eval" && words.some((w) => /python/.test(w.text))) {
      unchecked.push("eval builds shell text at run time that mentions python");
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

function runWithInput(command: string, args: string[], input: string, timeoutMs: number): Promise<Spawned> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: Spawned) => { if (!settled) { settled = true; resolve(result); } };
    // Empty environment: no secret of the API reaches the parsers.
    const child = spawn(command, args, { env: {}, stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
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

export async function bashSyntaxError(run: string, tools: SyntaxTools): Promise<ParseResult> {
  const result = await runWithInput(tools.bash, ["--noprofile", "--norc", "-n"], run, tools.timeoutMs);
  if (result.error) return { unchecked: `bash -n not available: ${result.error}` };
  if (result.code === 0) return null;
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

export function syntaxSummary(result: HostRunSyntaxResult): string {
  const head = result.errors.length
    ? `FEHLER (${result.errors.length}): ${result.errors.slice(0, 2).map(syntaxFindingText).join("; ")}`
    : `ok (bash -n ${result.shellChecked}, Python ${result.pythonChecked})`;
  const open = [...new Set(result.unchecked.map((item) => item.where))];
  return open.length ? `${head}; nicht geprüft: ${open.slice(0, 4).join(", ")}${open.length > 4 ? ` (+${open.length - 4})` : ""}` : head;
}

// ── Plan preview (≤ 8 lines, deterministic, no model) ──────────────────────
// Built from the manifest's fields and the deterministic focus only, never
// from step text: nothing embedded in a script reaches a reader (or a model)
// as an instruction.

export const PLAN_PREVIEW_MAX_LINES = 8;
const PREVIEW_LINE_MAX = 300;
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
const cap = (text: string) => (text.length > PREVIEW_LINE_MAX ? `${text.slice(0, PREVIEW_LINE_MAX - 1)}…` : text);

export function hostRunPlanPreview(manifest: HostRunManifest, syntax: HostRunSyntaxResult, focus: HostRunFocus[]): string[] {
  const reboots = manifest.steps.filter((step) => step.reboot).length;
  const kinds = new Map<string, number>();
  for (const hit of focus) kinds.set(hit.kind, (kinds.get(hit.kind) ?? 0) + 1);
  const hints = [...kinds].map(([kind, count]) => (count > 1 ? `${kind} ×${count}` : kind));
  const pkg = manifest.package ? `, Paket ${manifest.package.repo}@${manifest.package.commit.slice(0, 7)} (${manifest.package.files.length} Dateien)` : "";
  return [
    `Plan: ${oneLine(manifest.name)} — ${oneLine(manifest.purpose)}`,
    `Wirkung: ${manifest.mutates ? "ändert das System (mutates: true)" : "nur lesen (mutates: false)"}`,
    `Umfang: ${manifest.steps.length - reboots} Schritte, ${manifest.checks.length} Checks, ${reboots} Neustarts${pkg}`,
    `Risiko: ${manifest.risk.join(", ") || "keins erklärt"}`,
    `Rückweg: ${manifest.rollback.length ? manifest.rollback.map(oneLine).join(" | ") : "keiner angegeben"}`,
    `Syntaxtest: ${syntaxSummary(syntax)}`,
    `Hinweise (deterministisch): ${hints.length ? hints.join(", ") : "keine"}`,
  ].map(cap);
}
