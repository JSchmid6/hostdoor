// ── Shell splitting for the syntax test (card t_24e34c29) ─────────────────
// Splits shell text into simple commands the way bash does (quotes, $'…',
// line continuation, comments, operators, redirections, here-documents).
// Split out of host-run-syntax.ts (card t_913be6c4, H11); behavior unchanged.

export interface Word { text: string; dynamic: boolean; quoted: boolean }
export type Stdin = { kind: "heredoc" | "herestring"; text: string; dynamic: boolean } | { kind: "file" } | { kind: "process" };
export interface Command { words: Word[]; stdin: Stdin[]; piped: boolean }

export class ShellSplitError extends Error {}

const PARAMETER_START = /[A-Za-z0-9_@*#?$!-]/;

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
export function splitShell(s: string, nested: string[]): Command[] {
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
      // `< <(…)`: stdin is the output of a command, i.e. text built at run time.
      command.stdin.push(done.dynamic && done.text.startsWith("<(") ? { kind: "process" } : { kind: "file" });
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
