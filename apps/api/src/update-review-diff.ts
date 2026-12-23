// Pre-install review of an update: reading the runner's diff, secret
// redaction and review order (split from update-review.ts, card t_f0ef0657).

import { createHash } from "node:crypto";

import { parseTypedDiensteUpdates, parseTypedSelfUpdates, typedPlanScript } from "./hermes-security.js";
import {
  DIFF_HASH,
  SHA,
  UPDATE_KINDS,
  type UpdateContextFile,
  type UpdateDiff,
  type UpdateDiffFile,
  type UpdateDiffSection,
  type UpdateFocusArea,
  type UpdateKind,
  type UpdateTarget,
} from "./update-review-types.js";

// Install lines shown per changed helper (the runner sends at most 10).
const INSTALL_LINES_SHOWN = 10;

function strings(value: unknown, limit = 2000): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, limit) : [];
}

export function selfUpdateTargets(plan: string): string[] {
  return updateTargets(plan).filter((target) => target.kind === "self").map((target) => target.sha);
}

// Every reviewed install a plan would run, in plan order, deduplicated.
export function updateTargets(plan: string): UpdateTarget[] {
  const script = typedPlanScript(plan);
  const found: UpdateTarget[] = [
    ...parseTypedSelfUpdates(script).actions.filter((action) => action.action === "self.update").map((action) => ({ kind: "self" as const, sha: action.target })),
    ...parseTypedDiensteUpdates(script).actions.filter((action) => action.action === "dienste.update").map((action) => ({ kind: "dienste" as const, sha: action.target })),
  ];
  const seen = new Set<string>();
  return found.filter((target) => {
    const key = `${target.kind}:${target.sha}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Strict reading of the runner's `diff` JSON: anything malformed is an
// unavailable review input, never a partially trusted one.
export function parseUpdateDiff(raw: string, expectedSha: string, kind: UpdateKind = "self"): UpdateDiff {
  const action = UPDATE_KINDS[kind].diffAction;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(`${action} returned no JSON`); }
  if (!value || typeof value !== "object") throw new Error(`${action} returned no object`);
  const data = value as Record<string, unknown>;
  if (data.ok !== true || data.action !== action) throw new Error(`${action} returned an unexpected answer`);
  if (data.sha !== expectedSha) throw new Error(`${action} answered for a different commit`);
  if (typeof data.base !== "string" || !SHA.test(data.base)) throw new Error(`${action} returned no valid base commit`);
  if (typeof data.diffSha256 !== "string" || !DIFF_HASH.test(data.diffSha256)) throw new Error(`${action} returned no valid diff sha256`);
  if (!Array.isArray(data.files) || !Array.isArray(data.focusAreas) || !Array.isArray(data.excerpt)) throw new Error(`${action} returned an incomplete review input`);
  const files = data.files.flatMap((item): UpdateDiffFile[] => {
    if (!item || typeof item !== "object") return [];
    const file = item as Record<string, unknown>;
    if (typeof file.path !== "string" || typeof file.status !== "string") return [];
    return [{
      status: file.status.slice(0, 2), path: file.path,
      added: typeof file.added === "number" ? file.added : null,
      deleted: typeof file.deleted === "number" ? file.deleted : null,
      class: typeof file.class === "string" ? file.class : "other",
      ...(Array.isArray(file.installedBy) && file.installedBy.every((line) => typeof line === "string")
        ? { installedBy: (file.installedBy as string[]).slice(0, INSTALL_LINES_SHOWN).map((line) => line.slice(0, 300)) } : {}),
    }];
  });
  const focusAreas = data.focusAreas.flatMap((item): UpdateFocusArea[] => {
    if (!item || typeof item !== "object") return [];
    const area = item as Record<string, unknown>;
    if (typeof area.kind !== "string") return [];
    return [{
      kind: area.kind.slice(0, 60), guarantees: strings(area.guarantees, 8), reason: typeof area.reason === "string" ? area.reason.slice(0, 400) : "",
      files: strings(area.files), hunks: strings(area.hunks, 6), lockfiles: strings(area.lockfiles, 20), packages: strings(area.packages, 400),
    }];
  });
  const excerpt = data.excerpt.flatMap((item): UpdateDiffSection[] => {
    if (!item || typeof item !== "object") return [];
    const section = item as Record<string, unknown>;
    return typeof section.path === "string" && typeof section.text === "string" ? [{ path: section.path, text: section.text }] : [];
  });
  if (excerpt.length !== data.excerpt.length) throw new Error(`${action} returned a malformed excerpt`);
  const context = parseUpdateContext(data, action);
  return {
    kind,
    base: data.base, sha: data.sha, diffSha256: data.diffSha256,
    baseSource: typeof data.baseSource === "string" ? data.baseSource : "unknown",
    commitSubject: typeof data.commitSubject === "string" ? data.commitSubject.slice(0, 200) : "",
    files, filesTotal: typeof data.filesTotal === "number" ? data.filesTotal : files.length,
    stat: typeof data.stat === "string" ? data.stat : "",
    focusAreas, excerpt, truncated: data.truncated === true,
    partialFiles: strings(data.partialFiles), omittedFiles: strings(data.omittedFiles),
    ...context,
  };
}

// sha256 over path NUL text NUL of every context file, in order (a file
// without text counts as empty): the runner's contextSha256.
export function updateContextSha256(context: UpdateContextFile[]): string {
  const hash = createHash("sha256");
  for (const item of context) hash.update(`${item.path}\0${item.text ?? ""}\0`, "utf8");
  return hash.digest("hex");
}

// The runner's context, read as strictly as the excerpt: a malformed item or a
// digest that does not match the texts is an unavailable review input.
function parseUpdateContext(data: Record<string, unknown>, action: string): Pick<UpdateDiff, "context" | "contextSha256"> {
  if (data.context === undefined) return {};
  if (!Array.isArray(data.context)) throw new Error(`${action} returned a malformed context`);
  const list = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");
  const context = data.context.flatMap((item): UpdateContextFile[] => {
    if (!item || typeof item !== "object") return [];
    const file = item as Record<string, unknown>;
    if (typeof file.path !== "string" || !list(file.importedBy) || !list(file.installedBy)) return [];
    if (typeof file.text !== "string" && file.text !== null) return [];
    return [{ path: file.path, importedBy: file.importedBy, installedBy: file.installedBy, text: file.text }];
  });
  if (context.length !== data.context.length) throw new Error(`${action} returned a malformed context`);
  if (typeof data.contextSha256 !== "string" || data.contextSha256 !== updateContextSha256(context)) {
    throw new Error(`${action} returned a context that does not match its sha256`);
  }
  return { context, contextSha256: data.contextSha256 };
}

// High-confidence secret formats only (G6): the reviewer must still see code
// such as `password: string` to judge the auth guarantees.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED:PRIVATE_KEY]"],
  [/sk-[a-zA-Z0-9_-]{20,}/g, "[REDACTED:API_KEY]"],
  [/glpat-[a-zA-Z0-9_.-]{20,}/g, "[REDACTED:TOKEN]"],
  [/gh[pousr]_[A-Za-z0-9]{30,}/g, "[REDACTED:TOKEN]"],
  [/eyJ[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,}/g, "[REDACTED:JWT]"],
];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);
}

export function focusFiles(diff: UpdateDiff): Set<string> {
  return new Set(diff.focusAreas.flatMap((area) => area.files));
}

// Material that runs as root on the host or goes into the service images: the
// deploy tree (installer, root helpers, systemd units, sudoers sources), the
// helper copies under ops/, Dockerfiles, compose files, systemd units anywhere
// and the npm manifests. It comes first, so it lands complete in the first
// review pass. The runner orders its sections by file class, which put
// deploy/vps/vps-cockpit-deploy.sh behind tests and docs in the rollout review
// of 28.09.2026, and Dockerfile.api in the review of cba7628 (11.10.2026).
const SECURITY_MATERIAL = /^(?:deploy|ops)\/|(?:^|\/)(?:Dockerfile[^/]*|(?:docker-)?compose[^/]*\.ya?ml|package\.json)$|\.(?:service|timer|socket|path)$|(?:^|\/)sudoers(?:\.d)?\//;
// The npm lockfile: summarized by the runner as the G8 package list, shown
// whole when it fits a pass.
const LOCKFILE = /(?:^|\/)package-lock\.json$/;

// The diff sections in review order: root and build material first, then the
// lockfile, then every other file the review must see, supplementary files
// (documentation) last; stable inside each group, so a focus area still
// precedes the rest.
export function materialOrder(sections: UpdateDiffSection[], supplementary: (path: string) => boolean = () => false): UpdateDiffSection[] {
  return [0, 1, 2, 3].flatMap((rank) => sections.filter((section) => materialGroup(section.path, supplementary) === rank));
}

// 3 is the documentation that comes last (and after the unchanged context).
export function materialGroup(path: string, supplementary: (path: string) => boolean): number {
  return SECURITY_MATERIAL.test(path) ? 0 : LOCKFILE.test(path) ? 1 : supplementary(path) ? 3 : 2;
}
