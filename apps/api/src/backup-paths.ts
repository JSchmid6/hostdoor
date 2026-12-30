import { readFileSync } from "node:fs";

// Backup holdings of this instance (card t_076d4419, doc/setup/host-run.md
// „Backup-Bestände“): data for the doorkeeper's prompt, never a lock. The list
// lives in the repository (config/backup-paths/<role>.json), so it changes
// only through a reviewed self-update like the Cockpit's code. No pattern and
// no path comparison decides anything with it: the doorkeeper judges by effect.
export interface BackupPath {
  path: string;
  what: string;
}

export interface BackupPaths {
  paths: BackupPath[];
  // Why a list that exists could not be used; null when there is none or it was read.
  problem: string | null;
}

const MAX_ENTRIES = 64;
const MAX_PATH = 512;
const MAX_WHAT = 400;
const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/;

function field(entry: Record<string, unknown>, key: "path" | "what", max: number, index: number): string {
  const value = entry[key];
  if (typeof value !== "string" || !value.trim() || value.length > max || LINE_BREAK.test(value)) {
    throw new Error(`entry ${index + 1}: "${key}" must be one line of text, at most ${max} characters`);
  }
  return value.trim();
}

export function parseBackupPaths(text: string): BackupPath[] {
  const data: unknown = JSON.parse(text);
  const paths = (data as { paths?: unknown } | null)?.paths;
  if (!Array.isArray(paths)) throw new Error("\"paths\" must be a list");
  if (paths.length > MAX_ENTRIES) throw new Error(`at most ${MAX_ENTRIES} entries`);
  return paths.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`entry ${index + 1} is not an object`);
    const entry = item as Record<string, unknown>;
    const path = field(entry, "path", MAX_PATH, index);
    if (!path.startsWith("/")) throw new Error(`entry ${index + 1}: "path" must be absolute`);
    return { path, what: field(entry, "what", MAX_WHAT, index) };
  });
}

// A missing file is no list (the prompt then carries no block); an unreadable
// or malformed one is named, so the doorkeeper and the log see the gap.
export function loadBackupPaths(file: string | null | undefined): BackupPaths {
  if (!file) return { paths: [], problem: null };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { paths: [], problem: null };
    return { paths: [], problem: `${file} is not readable (${(error as Error).message})` };
  }
  try {
    return { paths: parseBackupPaths(text), problem: null };
  } catch (error) {
    return { paths: [], problem: `${file} is not a valid list (${(error as Error).message})` };
  }
}
