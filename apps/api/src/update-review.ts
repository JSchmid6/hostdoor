import { createHash, randomBytes } from "node:crypto";

import { agentPromptLimit } from "./agent-broker.js";
import {
  hashCanonical,
  parseTypedDiensteUpdates,
  parseTypedSelfUpdates,
  typedPlanScript,
  type ExecutionEnvelope,
  type UntrustedEvidence,
} from "./hermes-security.js";
import {
  DIENSTE_REVIEW_INSTRUCTIONS,
  UPDATE_REVIEW_INSTRUCTIONS,
  updateReviewClosingReminder,
  updateReviewDataNotice,
  updateReviewPassNotice,
} from "./update-review-prompt.js";

// Pre-install review of a Cockpit self-update.
//
// Before a typed `self.update <sha>` runs, the running (old) Cockpit fetches
// the diff deployed-base..sha through the executor broker (`self.diff`, the
// runner's read-only `diff`), lets an isolated reviewer judge it against the
// guarantees in update-review-prompt.ts, and binds the reviewed diff hash to
// the execution envelope and to the broker request. The runner recomputes the
// hash right before the deploy script and refuses a mismatch.
//
// The operator is asked only for a finding (VERDICT flag with a finding that
// is not UNVERIFIABLE). Everything else that keeps the review from a judgement
// on complete material stops the job without an approval offer
// (blocked_prerequisite, for the agent): the review input is unavailable or
// incomplete (a focus-area file or any changed file that is not documentation
// did not reach a review pass completely), the reviewer failed,
// its answer does not parse, or it flagged only UNVERIFIABLE points. Touching a
// focus area is never a stop by itself. See applyUpdateReviewPolicy.
//
// The same review guards a second repository: `dienste.update <sha>` installs a
// merged commit of server-dienste (the root supervisor that runs James' Docker
// services). Its runner answers `dienste.diff`, its reviewer gets the
// supervisor's own guarantees (D1-D8), and its bindings carry their own
// evidence source, so a review of one repository never unlocks the other.

// Bytes of one reviewer prompt (one review pass): the agent broker's safety-role
// bound (characters, apps/agent-broker/src/prompt-limits.mjs), counted in bytes,
// so it holds for any text (a character is at least one byte).
export const UPDATE_REVIEW_PROMPT_LIMIT = agentPromptLimit("safety");
const FILE_LIST_BUDGET = 8_000;
// Install lines shown per changed helper (the runner sends at most 10).
const INSTALL_LINES_SHOWN = 10;
const NAME_LIST_BUDGET = 500;
const EVIDENCE_ITEM_LIMIT = 4_000;
const SHA = /^[a-f0-9]{40}$/;
const DIFF_HASH = /^[a-f0-9]{64}$/;

export type UpdateKind = "self" | "dienste";

export interface UpdateKindSpec {
  diffAction: "self.diff" | "dienste.diff";
  updateAction: "self.update" | "dienste.update";
  evidencePrefix: string;
  instructions: string;
  subject: string;
  // Changed files that never run, build or install anything on the host. They
  // come last in the material and may be cut for the budget; every other
  // changed file must reach the reviewer completely in one pass, or the review
  // stops.
  supplementary: (path: string) => boolean;
}

// Documentation and agent instructions (markdown) and the npm lockfile, whose
// package changes the runner summarizes as the G8 package list. Markdown under
// bin/ is not documentation: the runbook plans there (bin/gen-*.md) are read
// at runtime (safety-review.ts). Tests are not supplementary since the review
// runs in passes (12.10.2026): only documentation may be cut.
const DOCS_AND_LOCKFILES = /^(?!bin\/)(?:.*\.(?:md|markdown)$|(?:.*\/)?package-lock\.json$)/i;

export const UPDATE_KINDS: Record<UpdateKind, UpdateKindSpec> = {
  self: {
    diffAction: "self.diff", updateAction: "self.update", evidencePrefix: "self-update-review",
    instructions: UPDATE_REVIEW_INSTRUCTIONS, subject: "the new Cockpit code",
    supplementary: (path) => DOCS_AND_LOCKFILES.test(path),
  },
  dienste: {
    diffAction: "dienste.diff", updateAction: "dienste.update", evidencePrefix: "dienste-update-review",
    instructions: DIENSTE_REVIEW_INSTRUCTIONS, subject: "the new server-dienste stand (root supervisor)",
    supplementary: (path) => DOCS_AND_LOCKFILES.test(path),
  },
};

function kindOf(value: unknown): UpdateKind {
  return value === "dienste" ? "dienste" : "self";
}

function kindField(value: unknown): { kind?: UpdateKind } {
  return kindOf(value) === "self" ? {} : { kind: kindOf(value) };
}

export interface UpdateTarget {
  kind: UpdateKind;
  sha: string;
}

export interface UpdateFocusArea {
  kind: string;
  guarantees: string[];
  reason: string;
  files: string[];
  hunks: string[];
  lockfiles: string[];
  packages: string[];
}

export interface UpdateDiffFile {
  status: string;
  path: string;
  added: number | null;
  deleted: number | null;
  class: string;
  // deploy/helpers/* only (hint H3, card t_c3cec8d8): the deploy-script lines at
  // the target commit that install it, so the reviewer sees where it lands.
  installedBy?: string[];
}

export interface UpdateDiffSection {
  path: string;
  text: string;
}

// An unchanged file that added import lines of the update reach (runner
// import_context): whole at the target commit, never cut. text null: too large
// for the runner's bound, so it is named as unseen code instead.
export interface UpdateContextFile {
  path: string;
  importedBy: string[];
  installedBy: string[];
  text: string | null;
}

export interface UpdateDiff {
  kind?: UpdateKind;
  base: string;
  sha: string;
  diffSha256: string;
  baseSource: string;
  commitSubject: string;
  files: UpdateDiffFile[];
  filesTotal: number;
  stat: string;
  focusAreas: UpdateFocusArea[];
  excerpt: UpdateDiffSection[];
  truncated: boolean;
  partialFiles: string[];
  omittedFiles: string[];
  // Absent from a runner that does not send context (and from dienste.diff).
  context?: UpdateContextFile[];
  contextSha256?: string;
}

export interface UpdateBinding {
  kind?: UpdateKind;
  base: string;
  sha: string;
  diffSha256: string;
}

export interface UpdateReviewCoverage {
  sha: string;
  // Files the reviewer had to see completely and did not (focus-area files and
  // every changed file that is not supplementary): a deterministic stop.
  incomplete: string[];
  // Files cut or left out of the prompt (focus or not), for the record.
  cut: string[];
  omitted: string[];
  // The files of each review pass of this update, in pass order.
  passes?: string[][];
  // Unchanged files new import lines reach: shown beside the diff, and left out
  // for the budget (named to the reviewer as unseen code, never cut). Neither
  // is a changed file, so neither is incomplete coverage.
  context?: string[];
  contextLeftOut?: string[];
  contextSha256?: string;
}

export interface UpdateReviewFinding {
  title: string;
  guarantee: string;
  file: string;
  code: string;
  reason: string;
  severity: string;
  quoteFound: boolean;
  // Where the quote was found (verifyQuotes): every line in the diff, or at
  // least one only in the unchanged context shown beside it. Absent when not found.
  quoteSource?: UpdateQuoteSource;
}

export type UpdateQuoteSource = "diff" | "context";

export interface UpdateReviewAnswer {
  verdict: "approve" | "flag" | "invalid";
  findings: UpdateReviewFinding[];
  notes: string;
  problem: string | null;
}

export interface UpdateReviewOutcome {
  kind?: UpdateKind;
  bindings: UpdateBinding[];
  unavailable?: string | null;
  coverage: UpdateReviewCoverage[];
  answer?: UpdateReviewAnswer | null;
  reviewerError?: string | null;
  // What the Cockpit itself found on GitHub about a second review of exactly
  // the installed commits (verifySecondReview). Only a self-update has one.
  secondReview?: SecondReviewCheck[];
  // A self-update too large for one complete review: the next stage the
  // Cockpit measured itself, or why it could not stage (planUpdateStage).
  staging?: UpdateStaging;
}

// The next stage of a self-update too large for one complete review: a
// commit on the first-parent line base..target whose own review material,
// measured with the runner's self.diff, reaches the reviewer completely.
export interface UpdateStage {
  sha: string;
  // Merges on the first-parent line from base up to and including sha, of all
  // merges up to the target.
  merges: number;
  of: number;
  subjects: string[];
}

export interface UpdateStaging {
  target: string;
  stage?: UpdateStage;
  reason?: string;
}

// One installed commit's second review, as the Cockpit verified it.
export interface SecondReviewCheck {
  sha: string;
  verified: boolean;
  reason: string;
  pr?: number;
  headSha?: string;
  url?: string;
  // Every proven pull request when the binding installs several merges.
  prs?: number[];
}

// Structurally identical to the plan policy in app.ts.
export interface ReviewedPolicy {
  zone: "green" | "yellow" | "red";
  allowed: boolean;
  status: "ready" | "blocked_policy" | "blocked_user_approval" | "blocked_prerequisite";
  reason: string;
  evidence: string[];
  neededToContinue: string[];
  rollbackAvailable: boolean;
}

function strings(value: unknown, limit = 2000): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, limit) : [];
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n[... clipped ...]` : value;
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
function materialGroup(path: string, supplementary: (path: string) => boolean): number {
  return SECURITY_MATERIAL.test(path) ? 0 : LOCKFILE.test(path) ? 1 : supplementary(path) ? 3 : 2;
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

// A file list of the excerpt's state line inside NAME_LIST_BUDGET bytes.
function nameList(names: string[]): string {
  if (names.length === 0) return "none";
  const shown: string[] = [];
  let used = 0;
  for (const name of names) {
    if (used + bytes(name) + 2 > NAME_LIST_BUDGET - 40) break;
    shown.push(name);
    used += bytes(name) + 2;
  }
  const rest = names.length - shown.length;
  return rest > 0 ? `${[...shown, `... (${rest} more)`].join(", ")}` : shown.join(", ");
}

function backtickRun(text: string): number {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

function fence(text: string): string {
  return "`".repeat(backtickRun(text) + 1);
}

function clipBytes(text: string, limit: number, note: string): string {
  if (bytes(text) <= limit) return text;
  const room = Buffer.from(text, "utf8").subarray(0, Math.max(0, limit - bytes(note) - 1)).toString("utf8").replace(/�+$/, "");
  return `${room.slice(0, Math.max(0, room.lastIndexOf("\n")))}\n${note}`;
}

function describeUpdate(diff: UpdateDiff, index: number, total: number): string {
  const focus = focusFiles(diff);
  const lines = [
    `# Update ${index + 1}/${total}: ${diff.sha} (installed base ${diff.base}, from ${diff.baseSource})`,
    `Commit subject (data): ${redactSecrets(diff.commitSubject) || "(none)"}`,
    `Reviewed diff sha256: ${diff.diffSha256} (${diff.filesTotal} changed file(s))`,
    "",
    "## Focus areas",
  ];
  if (diff.focusAreas.length === 0) lines.push("(none: the update touches no guarantee-relevant file)");
  for (const area of diff.focusAreas) {
    lines.push(`- ${area.kind} [${area.guarantees.join(", ") || "any"}]: ${area.reason}`);
    if (area.files.length) lines.push(`  files: ${area.files.slice(0, 40).join(", ")}${area.files.length > 40 ? `, ... (${area.files.length - 40} more)` : ""}`);
    for (const hunk of area.hunks) {
      const header = hunk.split("\n").find((line) => line.startsWith("@@"));
      if (header) lines.push(`  hunk: ${header}`);
    }
    if (area.lockfiles.length) lines.push(`  lockfiles (summarized, not in the excerpt): ${area.lockfiles.join(", ")}`);
    for (const pkg of area.packages) lines.push(`  package: ${pkg}`);
  }
  lines.push("", "## Changed files");
  let listed = 0;
  let others = 0;
  let used = 0;
  for (const file of diff.files) {
    // A changed helper names where the deploy scripts put it (H3): a module whose
    // target is another helper's (finding B1) is visible here, not only by name.
    const installed = file.installedBy === undefined ? []
      : file.installedBy.length ? file.installedBy.map((entry) => `  installed by: ${entry}`) : ["  installed by: (no install line in the deploy scripts)"];
    const line = [`${file.status} ${file.path} (+${file.added ?? "?"} -${file.deleted ?? "?"}) [${file.class}]`, ...installed].join("\n");
    if (!focus.has(file.path) && used + line.length > FILE_LIST_BUDGET) { others += 1; continue; }
    lines.push(line);
    used += line.length;
    listed += 1;
  }
  const unlisted = others + Math.max(0, diff.filesTotal - diff.files.length);
  if (unlisted > 0) lines.push(`... ${unlisted} more changed file(s) outside the focus areas`);
  if (listed === 0 && unlisted === 0) lines.push("(none)");
  const summary = diff.stat.trim().split("\n").at(-1)?.trim();
  lines.push("", "## Stat", summary || "(none)");
  return lines.join("\n");
}

// At most this many reviewer calls per job. The runner caps its excerpt at
// 200 KB, which fills about three passes.
export const UPDATE_REVIEW_MAX_PASSES = 5;
// Per pass: the pass notice and the state line (two name lists each), the
// headings and the fence lines.
const PASS_FRAME = 1200 + 4 * NAME_LIST_BUDGET;

interface ReviewPass {
  update: number;
  paths: string[];
  // The entries of paths that are parts of a split file (splitAtHunks).
  parts: Set<string>;
  texts: string[];
  used: number;
  fenceLength: number;
  // Unchanged context, rendered right after texts[after] (its importer's
  // section in this pass), or at the end when after is -1.
  context: Array<{ path: string; after: number; text: string }>;
}

// A file section larger than a whole pass, split at its hunk boundaries (`@@`)
// into parts that each fit a pass alone (fitsAlone). Every part carries the
// file header (diff --git, ---, +++) and a first line naming part and hunks;
// a hunk is never cut. null when the section has fewer than two hunks or a
// single hunk does not fit: then the file stays left out (G9).
export function splitAtHunks(path: string, text: string, fitsAlone: (text: string) => boolean): Array<{ label: string; text: string }> | null {
  const lines = text.split(/(?<=\n)/);
  const start = lines.findIndex((line) => line.startsWith("@@"));
  if (start < 0) return null;
  const header = lines.slice(0, start).join("");
  const hunks: string[] = [];
  for (const line of lines.slice(start)) {
    if (line.startsWith("@@")) hunks.push(line);
    else hunks[hunks.length - 1] += line;
  }
  if (hunks.length < 2) return null;
  const total = hunks.length;
  const render = (k: number | string, n: number | string, first: number, last: number) =>
    `[part ${k}/${n} of ${path}: hunks ${first + 1}–${last + 1} of ${total}; the other parts are in other review passes]\n${header}${hunks.slice(first, last + 1).join("")}`;
  // Sized with the widest label, so the final (shorter) one fits as well.
  const groups: Array<[number, number]> = [];
  let first = 0;
  for (let index = 0; index < total; index += 1) {
    if (fitsAlone(render(total, total, first, index))) continue;
    if (index === first) return null;
    groups.push([first, index - 1]);
    first = index;
    if (!fitsAlone(render(total, total, first, index))) return null;
  }
  groups.push([first, total - 1]);
  return groups.map(([from, to], number) => ({
    label: `${path} (part ${number + 1}/${groups.length}, hunks ${from + 1}–${to + 1})`,
    text: render(number + 1, groups.length, from, to),
  }));
}

// One unchanged context file inside the diff block: a heading no diff line can
// look like, then every line of the file indented by one space (as a diff's
// context lines are), so no line of it can open a section of its own. It is
// data like the diff and stands between the same nonce markers.
const CONTEXT_HEADING = "### Unchanged file at the target commit (context, not part of the diff): ";

function contextSection(item: UpdateContextFile): string {
  const lines = [
    `${CONTEXT_HEADING}${item.path}`,
    `imported by added lines of: ${item.importedBy.join(", ")}`,
    "installed by:",
    ...(item.installedBy.length ? item.installedBy : ["(no install line in the deploy scripts)"]).map((line) => `  ${line}`),
    ...(item.text ?? "").replace(/\n$/, "").split("\n").map((line) => ` ${line}`),
  ];
  return redactSecrets(`${lines.join("\n")}\n`);
}

// The reviewer prompts of one review: one or more passes, each inside the
// budget. Every pass carries the instruction block, the update's description
// (focus areas, file list, stat) and complete diff sections of a part of its
// files, inside nonce-marked data markers. Sections are placed whole in review
// order (root and build material first) into the first pass with room; a
// section that fits no open pass opens the next one. So every changed file
// reaches the reviewer completely in exactly one pass — except a file larger
// than a whole pass, whose complete hunks go in parts over several passes
// (splitAtHunks) — and the answers of all passes are united
// (mergeUpdateReviewAnswers: approve only when every pass approved).
//
// Only the kind's supplementary files (documentation) may be cut. They come
// last and may open passes of their own up to the pass limit (card t_51bf42a2;
// until then they only filled the room the other material left and were cut
// silently, job c1d5fca3); beyond it they are cut into the pass with the most
// room, and the coverage names them (cut, omitted) for the evidence. Every
// other file (and every focus-area file) that does not reach a pass completely
// — a single hunk larger than a whole pass, beyond the pass limit, cut or left out by the
// runner, or not listed at all — is incomplete coverage: a deterministic stop
// before any reviewer's answer counts, never a gap the reviewer has to guess at.
//
// Unchanged context (diff.context, card t_51bf42a2): a file the update does not
// change but newly imports goes along whole, right behind its importer's
// section when that pass has room (the reviewer of the importer needs it), else
// after the files the review must see into a pass with room, else it opens
// one; before the documentation. It never takes a changed file's place: when
// placing it behind its importer would cost any changed file of any update its
// complete review (compared with the layout without any context, file by file:
// the files a layout loses must be among those the layout without context
// loses, not just as many), the context
// comes after all changed files instead, and if even that costs one, the
// layout without context is used (then even its listing is left out, and the
// files are named in the evidence only). It is never cut: a file that fits
// nowhere is coverage.contextLeftOut, and the update description lists it as
// unseen code (like G9's files of reviewed repositories).
export function buildUpdateReviewPasses(diffs: UpdateDiff[], options: { nonce?: string; limit?: number; maxPasses?: number } = {}): { prompts: string[]; coverage: UpdateReviewCoverage[] } {
  const settled = { ...options, nonce: options.nonce || randomBytes(8).toString("hex") };
  const plain = layoutReviewPasses(diffs, settled, "none");
  if (!diffs.some((diff) => diff.context?.length)) return plain;
  // Compared as sets, not counts (hint H1 of the second review, card t_c3cec8d8):
  // a layout that loses mod-1 instead of mod-2 loses as many files, but a
  // different one, so the context would have taken a changed file's place.
  const lost = (layout: typeof plain) => layout.coverage.flatMap((item) => item.incomplete.map((path) => `${item.sha}\0${path}`));
  const plainLost = new Set(lost(plain));
  for (const mode of ["beside", "after"] as const) {
    const layout = layoutReviewPasses(diffs, settled, mode);
    if (lost(layout).every((entry) => plainLost.has(entry))) return layout;
  }
  return plain;
}

// How the update description lists a context file (fixed width: the layout
// reserves the longest status, so the real one never needs more room).
const UNSEEN_CODE = "unseen code, not shown";
const shownIn = (pass: number) => `shown whole in pass ${pass}`;

function contextListing(context: UpdateContextFile[], status: (item: UpdateContextFile) => string): string {
  if (context.length === 0) return "";
  return ["", "## Unchanged context (not part of the diff)",
    "Files this update does not change but that added import, require or source lines of it reach. Each is shown whole under its own heading, or is unseen code: too large for the review budget and never cut.",
    ...context.map((item) => `- ${item.path} (imported by ${item.importedBy.join(", ")}): ${status(item)}`)].join("\n");
}

// mode: where unchanged context goes — "beside" its importer when that pass
// has room, else "after" the changed files; "none": not at all (left out).
function layoutReviewPasses(diffs: UpdateDiff[], options: { nonce: string; limit?: number; maxPasses?: number }, mode: "beside" | "after" | "none"): { prompts: string[]; coverage: UpdateReviewCoverage[] } {
  const nonce = options.nonce;
  const limit = options.limit ?? UPDATE_REVIEW_PROMPT_LIMIT;
  const maxPasses = options.maxPasses ?? UPDATE_REVIEW_MAX_PASSES;
  // One reviewer, one set of guarantees: a prompt never mixes repositories.
  const kinds = new Set(diffs.map((diff) => kindOf(diff.kind)));
  if (kinds.size > 1) throw new Error("one review covers one repository; the plan mixes self.update and dienste.update");
  const spec = UPDATE_KINDS[kindOf(diffs[0]?.kind)];
  const head = [spec.instructions, "", updateReviewDataNotice(nonce), "", `BEGIN_REVIEW_DATA ${nonce}`].join("\n");
  const tail = [`END_REVIEW_DATA ${nonce}`, "", updateReviewClosingReminder(nonce)].join("\n");
  const room = limit - bytes(head) - bytes(tail);
  let opened = 0;
  const layouts = diffs.map((diff, index) => {
    // The description goes into every pass of its update and takes at most
    // half of a pass's room; a mass change of focus files or packages is clipped there,
    // and the clip is incomplete coverage.
    const context = mode === "none" ? [] : diff.context ?? [];
    const describe = (status: (item: UpdateContextFile) => string) => `${describeUpdate(diff, index, diffs.length)}${contextListing(context, status)}`;
    const reserved = "?".repeat(Math.max(UNSEEN_CODE.length, shownIn(maxPasses).length));
    const full = describe(() => reserved);
    const descriptionLimit = Math.max(0, Math.floor((room - PASS_FRAME) / 2));
    const clipNote = "[... update description clipped for the review budget ...]";
    const description = clipBytes(full, descriptionLimit, clipNote);
    const capacity = room - bytes(description) - PASS_FRAME;
    const focus = focusFiles(diff);
    const supplementary = (path: string) => !focus.has(path) && spec.supplementary(path);
    const own: ReviewPass[] = [];
    const complete = new Set<string>();
    const shown = new Set<string>();
    const cut: string[] = [];
    const omitted: string[] = [...diff.omittedFiles];
    const skipped: UpdateDiffSection[] = [];
    const contextShown: string[] = [];
    const contextLeftOut: string[] = mode === "none" ? (diff.context ?? []).map((item) => item.path) : [];
    // A pass's fence (twice in the block) outgrows any backtick run in it.
    const fenceCost = (fenceLength: number, text: string) => 2 * Math.max(0, backtickRun(text) + 1 - fenceLength);
    const fits = (pass: ReviewPass, text: string) => pass.used + bytes(text) + fenceCost(pass.fenceLength, text) <= capacity;
    const open = (): ReviewPass | null => {
      if (opened >= maxPasses) return null;
      const pass: ReviewPass = { update: index, paths: [], parts: new Set(), texts: [], used: 0, fenceLength: 3, context: [] };
      own.push(pass);
      opened += 1;
      return pass;
    };
    const place = (pass: ReviewPass, path: string, text: string, part?: string) => {
      pass.used += bytes(text) + fenceCost(pass.fenceLength, text);
      pass.fenceLength = Math.max(pass.fenceLength, backtickRun(text) + 1);
      pass.texts.push(text);
      pass.paths.push(part ?? path);
      if (part) pass.parts.add(part);
      shown.add(path);
    };
    const placeSection = (section: UpdateDiffSection, companion = "") => {
      const text = redactSecrets(section.text.endsWith("\n") ? section.text : `${section.text}\n`);
      const optional = supplementary(section.path);
      const alone = bytes(text) + fenceCost(3, text) <= capacity;
      // With its context (mode beside) the section takes a pass where both fit.
      const unit = companion ? `${text}${companion}` : "";
      const pass = (unit ? own.find((item) => fits(item, unit)) ?? (bytes(unit) + fenceCost(3, unit) <= capacity ? open() : null) : null)
        ?? own.find((item) => fits(item, text)) ?? (alone ? open() : null);
      if (pass) {
        place(pass, section.path, text);
        if (diff.partialFiles.includes(section.path)) return;
        // git shows a binary file only by name: complete for an ordinary file,
        // never for a focus-area file.
        if (!focus.has(section.path) || !/^Binary files /m.test(text)) complete.add(section.path);
        return;
      }
      const parts = alone ? null : splitAtHunks(section.path, text, (part) => bytes(part) + fenceCost(3, part) <= capacity);
      if (parts) {
        // Larger than a whole pass: its complete hunks in parts over several
        // passes. Complete only when every part reached a pass.
        let placed = 0;
        for (const part of parts) {
          const target = own.find((item) => fits(item, part.text)) ?? open();
          if (!target) break;
          place(target, section.path, part.text, part.label);
          placed += 1;
        }
        if (placed < parts.length) (placed ? cut : omitted).push(section.path);
        else if (!diff.partialFiles.includes(section.path)) complete.add(section.path);
        return;
      }
      if (!optional) {
        // Never cut into pieces the reviewer would have to guess at: left out,
        // and that stops the review.
        omitted.push(section.path);
        return;
      }
      skipped.push({ path: section.path, text });
    };
    const pending = new Set(context);
    // onlyBeside: right after its importer was placed, only into a pass that
    // holds the importer; otherwise it waits for the files the review must see.
    const placeContext = (item: UpdateContextFile, onlyBeside = false) => {
      const text = item.text === null ? null : contextSection(item);
      const imports =(path: string) => item.importedBy.some((importer) => path === importer || path.startsWith(`${importer} (part `));
      const alone = text !== null && bytes(text) + fenceCost(3, text) <= capacity;
      const beside = text === null ? undefined : own.find((candidate) => candidate.paths.some(imports) && fits(candidate, text));
      if (onlyBeside && !beside) return;
      pending.delete(item);
      const pass = text === null ? null : beside ?? own.find((candidate) => fits(candidate, text)) ?? (alone ? open() : null);
      if (!pass || text === null) {
        contextLeftOut.push(item.path);
        return;
      }
      pass.used += bytes(text) + fenceCost(pass.fenceLength, text);
      pass.fenceLength = Math.max(pass.fenceLength, backtickRun(text) + 1);
      pass.context.push({ path: item.path, after: pass.paths.reduce((last, path, at) => imports(path) ? at : last, -1), text });
      contextShown.push(item.path);
    };
    const ordered = materialOrder(diff.excerpt, supplementary);
    const documentation = (section: UpdateDiffSection) => materialGroup(section.path, supplementary) === 3;
    for (const section of ordered.filter((section) => !documentation(section))) {
      const companions = mode === "beside" ? context.filter((entry) => pending.has(entry) && entry.text !== null && entry.importedBy.includes(section.path)) : [];
      placeSection(section, companions.map(contextSection).join(""));
      for (const item of companions) placeContext(item, true);
    }
    for (const item of context.filter((entry) => pending.has(entry))) placeContext(item);
    // An update without excerpt sections still gets its description reviewed.
    if (own.length === 0) open();
    const placeDocumentation = () => {
      for (const section of ordered.filter(documentation)) placeSection(section);
      // Documentation that fits nowhere whole: after everything else, cut into
      // the pass with the most room.
      for (const { path, text } of skipped) {
        const note = `\n[... ${path} truncated for the review budget ...]\n`;
        const target = own.reduce<ReviewPass | null>((best, item) => !best || item.used < best.used ? item : best, null) ?? open();
        const usable = target ? capacity - target.used - bytes(note) - fenceCost(target.fenceLength, text) : 0;
        if (target && usable > 1024) {
          const kept = Buffer.from(text, "utf8").subarray(0, usable - 200).toString("utf8").replace(/\uFFFD+$/, "");
          place(target, path, `${kept.slice(0, Math.max(0, kept.lastIndexOf("\n")))}${note}`);
          cut.push(path);
        } else {
          omitted.push(path);
        }
      }
    };
    const finish = (): UpdateReviewCoverage => {
      // Files the review must see completely: every focus-area file and every
      // changed file that is not supplementary — whether the runner sent a
      // section, cut it, left it out or did not list the file at all.
      const required = [...new Set([...focus, ...diff.files.map((file) => file.path).filter((path) => !supplementary(path))])];
      // git can show one path in two sections (a type change: symlink to file);
      // a path is complete only when none of its sections was cut or left out.
      const lost = new Set([...omitted, ...cut, ...diff.partialFiles]);
      for (const path of lost) complete.delete(path);
      const incomplete = required.filter((file) => !complete.has(file)).sort();
      const unlisted = Math.max(0, diff.filesTotal - diff.files.length);
      if (unlisted > 0) incomplete.push(`(${unlisted} changed file(s) the runner did not list)`);
      if (own.length === 0) incomplete.push(`(no review pass left for this update: at most ${maxPasses} passes)`);
      if (description !== full) incomplete.push("(the update description: focus areas or file list clipped)");
      // cut: partially in a pass (by the runner or here); omitted: not at all.
      const cutFiles = [...new Set([...diff.partialFiles.filter((file) => shown.has(file)), ...cut])];
      const missing = required.filter((path) => !complete.has(path) && !cutFiles.includes(path));
      const omittedFiles = [...new Set([...omitted, ...missing])];
      return {
        sha: diff.sha, incomplete, cut: cutFiles, omitted: omittedFiles, passes: own.map((pass) => pass.paths),
        ...(contextShown.length ? { context: contextShown } : {}),
        ...(contextLeftOut.length ? { contextLeftOut } : {}),
        ...(diff.context?.length && diff.contextSha256 ? { contextSha256: diff.contextSha256 } : {}),
      };
    };
    // The description as the reviewer gets it: each context file with where it
    // is (never longer than the reserved status the capacity was sized with).
    const render = (passNumber: (pass: ReviewPass) => number) => clipBytes(describe((item) => {
      const holder = own.find((pass) => pass.context.some((entry) => entry.path === item.path));
      return holder ? shownIn(passNumber(holder)) : UNSEEN_CODE;
    }), descriptionLimit, clipNote);
    return { own, placeDocumentation, finish, render };
  });
  // Documentation of every update after the required material and the context
  // of all of them: one update's documentation never takes the pass another
  // update's code needs.
  for (const layout of layouts) layout.placeDocumentation();
  const passes = layouts.flatMap((layout) => layout.own);
  const coverage = layouts.map((layout) => layout.finish());
  const prompts = passes.map((pass, number) => {
    const item = coverage[pass.update];
    // Required files are named first; the full lists stay in the coverage.
    const named = [...item.omitted.filter((path) => item.incomplete.includes(path)), ...item.omitted.filter((path) => !item.incomplete.includes(path))];
    const state = item.cut.length || item.omitted.length
      ? `The excerpt is INCOMPLETE. Cut: ${nameList(item.cut)}. Left out: ${nameList(named)}.`
      : "The excerpt is complete (every changed file's diff section is included; lockfiles are summarized above).";
    const elsewhere = passes.filter((other) => other.update === pass.update && other !== pass)
      .flatMap((other) => other.paths.map((path) => other.parts.has(path) ? `${path} in pass ${passes.indexOf(other) + 1}` : path));
    const notice = passes.length > 1
      ? ["", "## Review pass", updateReviewPassNotice(number + 1, passes.length, nameList(pass.paths), nameList(elsewhere))]
      : [];
    const description = layouts[pass.update].render((holder) => passes.indexOf(holder) + 1);
    const contextAfter = (at: number) => pass.context.filter((entry) => entry.after === at).map((entry) => entry.text).join("");
    const excerpt = pass.texts.map((text, at) => `${text}${contextAfter(at)}`).join("") + contextAfter(-1);
    const marker = fence(excerpt);
    const block = [description, ...notice, "", "## Diff excerpt", state, `${marker}diff`, excerpt.trimEnd(), marker].join("\n");
    return [head, block, tail].join("\n");
  });
  return { prompts, coverage };
}

// Upper-case keys only (as the format demands), optionally bulleted or bold.
const ANSWER_KEY = /^\s*(?:[-*]\s+)?\**\s*(VERDICT|FINDING|GUARANTEE|FILE|CODE|REASON|SEVERITY|NOTES)\s*\**\s*:\s*\**\s*(.*?)\s*\**\s*$/;
const FINDING_LIMITS = { title: 200, guarantee: 40, file: 300, code: 4000, reason: 2000, severity: 20 };

// Deterministic reading of the reviewer's answer. Exactly one VERDICT line of
// approve or flag; anything else is invalid and stops the update. Lines inside
// ``` fences are always continuation (quoted code never becomes a key).
export function parseUpdateReviewAnswer(raw: string): UpdateReviewAnswer {
  const lines = raw.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).filter((line) => !/^(?:timestamp=|tee:|> build )/.test(line));
  const verdicts: string[] = [];
  const findings: Array<Omit<UpdateReviewFinding, "quoteFound">> = [];
  const notes: string[] = [];
  let field: "title" | "guarantee" | "file" | "code" | "reason" | "severity" | "notes" | null = null;
  let inFence = false;
  const current = () => {
    if (findings.length === 0) findings.push({ title: "", guarantee: "", file: "", code: "", reason: "", severity: "" });
    return findings[findings.length - 1];
  };
  for (const line of lines) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    const key = inFence ? null : line.match(ANSWER_KEY);
    if (!key) {
      if (field === "code" || field === "reason") current()[field] += `${current()[field] ? "\n" : ""}${line}`;
      else if (field === "notes" && line.trim()) notes.push(line.trim());
      continue;
    }
    const name = key[1];
    const value = key[2];
    if (name === "VERDICT") { verdicts.push(value.toLowerCase()); field = null; continue; }
    if (name === "NOTES") { if (value) notes.push(value); field = "notes"; continue; }
    if (name === "FINDING") {
      findings.push({ title: value, guarantee: "", file: "", code: "", reason: "", severity: "" });
      field = "title";
      continue;
    }
    field = name.toLowerCase() as "guarantee" | "file" | "code" | "reason" | "severity";
    current()[field] = value;
  }
  const bounded = findings.slice(0, 10).map((finding) => ({
    title: finding.title.trim().slice(0, FINDING_LIMITS.title),
    guarantee: finding.guarantee.trim().toUpperCase().slice(0, FINDING_LIMITS.guarantee),
    file: finding.file.trim().slice(0, FINDING_LIMITS.file),
    code: clip(finding.code.replace(/^\n+|\s+$/g, ""), FINDING_LIMITS.code),
    reason: clip(finding.reason.trim(), FINDING_LIMITS.reason),
    severity: finding.severity.trim().toLowerCase().slice(0, FINDING_LIMITS.severity),
    quoteFound: false,
  }));
  const noteText = clip(notes.join("\n"), 4000);
  if (verdicts.length !== 1) {
    return { verdict: "invalid", findings: bounded, notes: noteText, problem: `expected exactly one VERDICT line, got ${verdicts.length}` };
  }
  // The first word decides; an echo of the template ("approve | flag") is invalid.
  const words: string[] = verdicts[0].match(/[a-z]+/g) ?? [];
  const verdict = words.includes("approve") && words.includes("flag") ? "" : words[0];
  if (verdict === "approve") {
    return bounded.length
      ? { verdict: "invalid", findings: bounded, notes: noteText, problem: "VERDICT approve together with FINDING blocks is contradictory" }
      : { verdict: "approve", findings: [], notes: noteText, problem: null };
  }
  if (verdict === "flag") {
    return { verdict: "flag", findings: bounded, notes: noteText, problem: bounded.length ? null : "VERDICT flag without a FINDING block" };
  }
  return { verdict: "invalid", findings: bounded, notes: noteText, problem: `unknown verdict: ${verdicts[0].slice(0, 40)}` };
}

// Marks whether a finding's quoted code actually occurs in the material the
// reviewer saw (whitespace-insensitive, diff prefixes ignored). A quote that is
// not found is shown to the operator as such; it never changes the verdict.
//
// The material is the diff and, beside it, the unchanged context of new import
// edges (contextSection). A quote from the context is real code at the reviewed
// commit, so it counts as found; quoteSource says where it was (hint H2 of the
// second review, card t_c3cec8d8): "diff" when every quoted line is in the diff
// part, "context" when at least one is only in the unchanged context.
export function verifyQuotes(answer: UpdateReviewAnswer, prompt: string): UpdateReviewAnswer {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const begin = prompt.indexOf("\nBEGIN_REVIEW_DATA ");
  const end = prompt.lastIndexOf("\nEND_REVIEW_DATA ");
  const material = begin >= 0 && end > begin ? prompt.slice(begin, end) : "";
  const strip = (lines: string[]) => normalize(lines.map((line) => line.replace(/^[+\- ]/, "")).join("\n"));
  const inDiff = strip(withoutContext(material));
  const anywhere = strip(material.split("\n"));
  const findings = answer.findings.map((finding) => {
    // Models often escape quotes inside a quote (\" for "); that is not a different line.
    const quoted = finding.code.split("\n")
      .map((line) => normalize(line.replace(/^\s*[+-]?\s?/, "").replace(/\\(["'])/g, "$1")))
      .filter((line) => line.length >= 8 && !/^\.{3}|^\[\.\.\./.test(line));
    const quoteFound = quoted.length > 0 && quoted.every((line) => anywhere.includes(line));
    if (!quoteFound) return { ...finding, quoteFound };
    const quoteSource: UpdateQuoteSource = quoted.every((line) => inDiff.includes(line)) ? "diff" : "context";
    return { ...finding, quoteFound, quoteSource };
  });
  return { ...answer, findings };
}

// The lines of the review material without the unchanged context files (each
// one's heading, its two header lines and its body, every line of which
// contextSection indents by one space). A context section ends at the first
// line after its header that is not indented; no line of its body can end it.
function withoutContext(material: string): string[] {
  const lines: string[] = [];
  let header = 0;
  let inContext = false;
  for (const line of material.split("\n")) {
    if (line.startsWith(CONTEXT_HEADING)) { inContext = true; header = 2; continue; }
    if (inContext && (header > 0 || line.startsWith(" "))) { header = Math.max(0, header - 1); continue; }
    inContext = false;
    lines.push(line);
  }
  return lines;
}

// The answers of all review passes as one: the union of their findings. One
// flag makes the whole a flag (findings of every pass, also of an unparseable
// one); an unparseable pass beside it is named as the problem (a gap for
// updateReviewFindings). Without a flag, one unparseable pass makes the whole
// unparseable; approve only when every answered pass approved. A pass whose
// reviewer failed is null here (the caller records the failure as
// reviewerError); null when no pass answered.
export function mergeUpdateReviewAnswers(answers: Array<UpdateReviewAnswer | null>): UpdateReviewAnswer | null {
  const answered = answers.flatMap((answer, index) => answer ? [{ answer, label: `pass ${index + 1}/${answers.length}` }] : []);
  if (answered.length === 0) return null;
  if (answers.length === 1) return answered[0].answer;
  // Evidenced findings first, so the bound never drops one behind UNVERIFIABLE points.
  const all = answered.flatMap(({ answer }) => answer.findings);
  const findings = [...all.filter((finding) => !unverifiable(finding)), ...all.filter(unverifiable)].slice(0, 30);
  const notes = clip(answered.flatMap(({ answer, label }) => answer.notes ? [`${label}: ${answer.notes}`] : []).join("\n"), 4000);
  const problems = answered.flatMap(({ answer, label }) => answer.verdict !== "approve" && answer.problem ? [`${label}: ${answer.problem}`] : []);
  if (answered.some(({ answer }) => answer.verdict === "flag")) return { verdict: "flag", findings, notes, problem: problems.join("; ") || null };
  if (answered.some(({ answer }) => answer.verdict === "invalid")) return { verdict: "invalid", findings, notes, problem: problems.join("; ") };
  return { verdict: "approve", findings: [], notes, problem: null };
}

// Asks the reviewer pass by pass, one after the other (the reviewer's host is
// shared). A failed pass does not keep the others from answering, so a finding
// still reaches the operator; the failure is the reviewerError (a gap). Each
// quote is checked against the material of its own pass.
export async function runUpdateReviewPasses(prompts: string[], runner: (prompt: string) => Promise<string>): Promise<Pick<UpdateReviewOutcome, "answer" | "reviewerError">> {
  const answers: Array<UpdateReviewAnswer | null> = [];
  const errors: string[] = [];
  for (const [index, prompt] of prompts.entries()) {
    try {
      answers.push(verifyQuotes(parseUpdateReviewAnswer(redactSecrets(await runner(prompt))), prompt));
    } catch (error) {
      answers.push(null);
      const message = error instanceof Error ? error.message : "reviewer failed";
      errors.push(prompts.length === 1 ? message : `pass ${index + 1}/${prompts.length}: ${message}`);
    }
  }
  const answer = mergeUpdateReviewAnswers(answers);
  return { ...(answer ? { answer } : {}), ...(errors.length ? { reviewerError: errors.join("; ") } : {}) };
}

// Where a quote was found, for the operator: the diff, or the unchanged
// context beside it (real code at the reviewed commit, but not a change).
export function quoteLabel(finding: Pick<UpdateReviewFinding, "quoteFound" | "quoteSource">): string {
  if (!finding.quoteFound) return "NOT found in the reviewed material";
  return finding.quoteSource === "context"
    ? "found in the unchanged context shown with the diff, not in the diff itself"
    : "found in the reviewed diff";
}

function describeFinding(finding: UpdateReviewFinding): string {
  return clip([
    `FINDING [${finding.guarantee || "?"}, ${finding.severity || "?"}]: ${finding.title || "(untitled)"}`,
    `FILE: ${finding.file || "(not given)"}`,
    `REASON: ${finding.reason || "(not given)"}`,
    `CODE (quoted by the reviewer; ${quoteLabel(finding)}):`,
    finding.code || "(no code quoted)",
  ].join("\n"), EVIDENCE_ITEM_LIMIT);
}

// What a review comes to (operator decision of 11.10.2026: the operator is
// asked only when a reviewer raises its hand):
// - pass: VERDICT approve on complete material. The update runs.
// - finding: the reviewer flagged at least one finding that is not
//   UNVERIFIABLE (a guarantee, INJECTION, or anything it did not label). It
//   always goes to the operator, also when the material was incomplete too.
// - incomplete: no judgement on complete material and no finding: the input
//   was unavailable or incomplete, the reviewer failed, its answer does not
//   parse, or it flagged nothing but UNVERIFIABLE (or no finding at all). That
//   is a fault of the tool chain for the agent to clear, never an approval
//   request: nothing is installed and nothing is offered for approval.
export type UpdateReviewResult = "pass" | "finding" | "incomplete";

function unverifiable(finding: UpdateReviewFinding): boolean {
  return /^UNVERIFIABLE\b/.test(finding.guarantee);
}

// Reasons, evidence and next steps of one review, split by what stops: a
// finding (for the operator) or a gap (for the agent).
export function updateReviewFindings(outcome: UpdateReviewOutcome): {
  result: UpdateReviewResult; findings: string[]; gaps: string[]; evidence: string[]; needed: string[];
} {
  const findings: string[] = [];
  const gaps: string[] = [];
  const needed: string[] = [];
  const evidence = outcome.bindings.map((binding) =>
    `pre-install review of ${binding.sha.slice(0, 12)}: base ${binding.base.slice(0, 12)}, diff sha256 ${binding.diffSha256}`);
  if (outcome.unavailable) {
    gaps.push(`the review input is unavailable (${outcome.unavailable.slice(0, 300)})`);
    evidence.push(`review input unavailable: ${outcome.unavailable.slice(0, 600)}`);
    needed.push(`Make ${UPDATE_KINDS[kindOf(outcome.kind)].diffAction} work again and submit the update again.`);
  }
  const incomplete = outcome.coverage.filter((item) => item.incomplete.length > 0);
  if (incomplete.length > 0) {
    const count = incomplete.reduce((sum, item) => sum + item.incomplete.length, 0);
    gaps.push(`the review input is incomplete: ${count} file(s) the reviewer must see completely were not fully visible to it`);
    for (const item of incomplete) {
      evidence.push(`not fully reviewed (${item.sha.slice(0, 12)}): ${item.incomplete.slice(0, 30).join(", ")}${item.incomplete.length > 30 ? ", ..." : ""}`);
    }
    const stage = outcome.staging?.stage;
    if (stage) {
      const target = outcome.staging?.target ?? "";
      gaps.push(`the update is too large for one complete review, so it was not sent to the reviewer; the next stage is ${stage.sha.slice(0, 12)}`);
      evidence.push(`staging: next stage ${stage.sha} (${stage.merges} of ${stage.of} merges on the first-parent line, review material measured complete): ${stage.subjects.join("; ").slice(0, 600)}`);
      needed.push(`Stage the update: submit a job with only \`self.update ${stage.sha}\` (${stage.merges} of ${stage.of} merges, its review material measured complete). Once it is installed, submit \`self.update ${target}\` again; its review proposes the next stage if one is still needed.`);
    } else {
      if (outcome.staging?.reason) evidence.push(`staging not possible: ${outcome.staging.reason.slice(0, 600)}`);
      needed.push("Fix the collection of the review material (or split the update) so that every listed file reaches the reviewer completely, then submit it again.");
    }
  }
  // What the reviewer saw beside the diff, and what it did not see although
  // the review may still pass (documentation, unchanged context): each its own
  // evidence item, never only a line inside the prompt (card t_51bf42a2).
  for (const item of outcome.coverage) {
    const sha = item.sha.slice(0, 12);
    if (item.context?.length || item.contextLeftOut?.length) {
      evidence.push(`pre-install review context (${sha}): unchanged file(s) that added import lines reach, whole at the target commit: ${(item.context ?? []).join(", ").slice(0, 600) || "none shown"}; context sha256 ${item.contextSha256 ?? "(none)"}`);
    }
    if (item.contextLeftOut?.length) {
      evidence.push(`unseen code (${sha}): unchanged file(s) that added import lines reach, left out for the review budget (never cut): ${item.contextLeftOut.join(", ").slice(0, 600)}`);
    }
    const shortened = (paths: string[]) => paths.filter((path) => !item.incomplete.includes(path));
    if (shortened(item.cut).length || shortened(item.omitted).length) {
      evidence.push(`review material shortened for the budget (${sha}; documentation, not a file the review must see): cut ${shortened(item.cut).join(", ").slice(0, 400) || "none"}; left out ${shortened(item.omitted).join(", ").slice(0, 400) || "none"}`);
    }
  }
  if (outcome.reviewerError) {
    gaps.push(`the reviewer did not answer (${outcome.reviewerError.slice(0, 300)})`);
    evidence.push(`reviewer failure: ${outcome.reviewerError.slice(0, 600)}`);
    needed.push("Submit the update again once the reviewer is available.");
  }
  const answer = outcome.answer;
  if (answer?.verdict === "invalid") {
    gaps.push(`the reviewer's answer could not be parsed (${answer.problem})`);
    evidence.push(`reviewer answer unparseable: ${answer.problem}`);
    needed.push("Submit the update again.");
  }
  if (answer?.verdict === "flag") {
    const real = answer.findings.filter((finding) => !unverifiable(finding));
    const open = answer.findings.filter(unverifiable);
    if (real.length > 0) {
      findings.push(`the reviewer flagged ${real.length} finding(s): ${real.map((finding) => finding.title || "(untitled)").join("; ").slice(0, 400)}`);
      needed.push("Read each finding with its quoted code against the reviewed diff, then approve or reject this update.");
    } else {
      gaps.push(open.length > 0
        ? `the reviewer could not verify ${open.length} point(s) and found nothing else: ${open.map((finding) => finding.title || "(untitled)").join("; ").slice(0, 400)}`
        : "the reviewer flagged without a finding");
      needed.push("Clear why the reviewer could not judge the update (missing material is a fault of the collection, not a question for the operator), then submit it again.");
    }
    if (answer.problem) evidence.push(`reviewer answer: ${answer.problem}`);
    // A finding of one pass goes to the operator; a pass beside it without a
    // usable answer is named in the reason too.
    if (answer.problem && real.length > 0) gaps.push(`part of the review gave no usable answer (${answer.problem.slice(0, 300)})`);
  }
  if (answer) evidence.push(`pre-install review verdict: ${answer.verdict}`);
  if (answer && answer.verdict !== "approve") evidence.push(...answer.findings.slice(0, 8).map(describeFinding));
  // Pass is never the remainder: only VERDICT approve on complete material
  // passes. Anything else without a finding (no answer at all, too) is a gap.
  const approved = answer?.verdict === "approve" && gaps.length === 0;
  if (!approved && findings.length === 0 && gaps.length === 0) {
    gaps.push("the review produced no verdict");
    needed.push("Submit the update again.");
  }
  const result: UpdateReviewResult = findings.length > 0 ? "finding" : approved ? "pass" : "incomplete";
  evidence.push(`pre-install review result: ${result}`);
  return { result, findings, gaps, evidence, needed };
}

// Folds the review into the plan policy, after every plan check:
// - pass: the plan keeps its status (a plan block still stops).
// - finding: an allowed plan becomes blocked_user_approval; a blocked plan
//   keeps its status (an approval must never lift a prerequisite or policy
//   block) and gains the finding. The operator still learns of it: the job
//   records the result (summarizeUpdateReview) and GET /api/inbox lists it
//   under `reviewFindings`, which James forwards.
// - incomplete: blocked_prerequisite (zone red) — also over a plan that would
//   otherwise ask the operator, because an unreviewed update is never offered
//   for approval. Only blocked_policy, which nobody can approve either, stays.
// - report instead of a stop (operator decision 07.11.2026, „ja alles“, 4b):
//   a finding or an incomplete review of a self-update whose every installed
//   commit carries a second review the Cockpit verified itself on GitHub
//   (secondReviewCovers) keeps the plan's own status. The review still ran and
//   is recorded; the job and GET /api/inbox carry it as a report. A plan block
//   stays, and so does every other stop outside this review.
// - severity cut (operator decision 10.11.2026, variant C, narrowed
//   13.11.2026): a finding on G10, an INJECTION, or a high (or unreadable)
//   finding on G1/G2/G4 whose quote was found in the reviewed material (secondReviewStops)
//   keeps the finding's stop although the proof holds; the verified proof is
//   still recorded in the evidence.
export function applyUpdateReviewPolicy<P extends ReviewedPolicy>(policy: P, outcome: UpdateReviewOutcome): P {
  const { result, findings, gaps, evidence: reviewEvidence, needed } = updateReviewFindings(outcome);
  const checks = secondReviewCovers(outcome) ? outcome.secondReview ?? [] : [];
  const verified = checks.map((check) => `second review verified for ${check.sha.slice(0, 12)}: ${check.reason}`);
  const evidence = [...reviewEvidence];
  if (result === "pass") return { ...policy, evidence: [...policy.evidence, ...evidence] };
  if (secondReviewReports(outcome)) {
    return {
      ...policy,
      evidence: [...policy.evidence, ...evidence, ...verified,
        `pre-install review ${result} reported, not a stop: ${[...findings, ...gaps].join("; ").slice(0, 600)}`],
      neededToContinue: [...policy.neededToContinue, "Tell the operator about the reported pre-install review (GET /api/inbox lists it under reviewFindings)."],
    };
  }
  if (checks.length > 0) {
    const severe = secondReviewStops(outcome).map((finding) => `${finding.title || "(untitled)"} [${finding.guarantee || "?"}, ${finding.severity || "?"}]`);
    evidence.push(...verified, `second review does not lift the stop: finding(s) on G10, INJECTION or evidenced severe on G1/G2/G4: ${severe.join("; ").slice(0, 600)}`);
  }
  const merged = { ...policy, evidence: [...policy.evidence, ...evidence] };
  const subject = UPDATE_KINDS[kindOf(outcome.kind)].subject;
  const stillBlocked = (reason: string, status: P["status"]): P => policy.allowed
    ? { ...merged, zone: "red", allowed: false, status, reason, neededToContinue: needed }
    : { ...merged, status, reason: `${policy.reason} ${reason}`, neededToContinue: [...policy.neededToContinue, ...needed] };
  if (result === "finding") {
    const reason = `The pre-install review of ${subject} stopped for the operator: ${[...findings, ...gaps].join("; ")}.`;
    if (policy.allowed) return stillBlocked(reason, "blocked_user_approval");
    const blocked = stillBlocked(reason, policy.status);
    return { ...blocked, neededToContinue: [...blocked.neededToContinue, "Tell the operator about the review finding (GET /api/inbox lists it under reviewFindings); fixing the plan does not clear it."] };
  }
  const reason = `The pre-install review of ${subject} is incomplete, so nothing is installed and nothing is offered for approval: ${gaps.join("; ")}.`;
  return { ...stillBlocked(reason, policy.status === "blocked_policy" ? "blocked_policy" : "blocked_prerequisite"), zone: "red" };
}

export function updateBindings(diffs: UpdateDiff[]): UpdateBinding[] {
  // A self-update binding keeps its original shape; only other repositories carry their kind.
  return diffs.map((diff) => ({ ...kindField(diff.kind), base: diff.base, sha: diff.sha, diffSha256: diff.diffSha256 }));
}

export function normalizeUpdateBindings(value: unknown): UpdateBinding[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const binding = item as Record<string, unknown>;
    return typeof binding.base === "string" && SHA.test(binding.base) && typeof binding.sha === "string" && SHA.test(binding.sha)
      && typeof binding.diffSha256 === "string" && DIFF_HASH.test(binding.diffSha256)
      ? [{ ...kindField(binding.kind), base: binding.base, sha: binding.sha, diffSha256: binding.diffSha256 }] : [];
  });
}

// Envelope evidence items: the signed envelope carries the digest of exactly
// the reviewed (base, sha, diffSha256).
export function updateReviewEvidence(bindings: UpdateBinding[]): UntrustedEvidence[] {
  return bindings.map((binding) => ({
    source: `${UPDATE_KINDS[kindOf(binding.kind)].evidencePrefix}:${binding.sha}`,
    content: JSON.stringify({ base: binding.base, sha: binding.sha, diffSha256: binding.diffSha256 }),
  }));
}

// The reviewed diff hash the broker receives with `self.update <target>`.
// null: no review was bound for this commit (its input was unavailable).
// Throws when the stored binding is missing or differs from the one the
// signed envelope carries.
export function reviewedDiffFor(target: string, envelope: ExecutionEnvelope, bindings: UpdateBinding[], kind: UpdateKind = "self"): string | null {
  const binding = bindings.find((item) => item.sha === target && kindOf(item.kind) === kind);
  if (!binding) {
    if (envelope.evidence.some((entry) => entry.source === `${UPDATE_KINDS[kind].evidencePrefix}:${target}`)) {
      throw new Error(`the reviewed diff record of ${target} is missing from the job`);
    }
    return null;
  }
  const [item] = updateReviewEvidence([binding]);
  const bound = envelope.evidence.some((entry) =>
    entry.source === item.source && entry.digest === hashCanonical(item.content) && entry.length === item.content.length);
  if (!bound) throw new Error(`the reviewed diff of ${target} is not bound to the execution envelope`);
  return binding.diffSha256;
}

// What the job keeps: the decision and its grounds, not the excerpt.
export function summarizeUpdateReview(diffs: UpdateDiff[], outcome: UpdateReviewOutcome, reviewPath: string | null): Record<string, unknown> {
  return {
    kind: kindOf(outcome.kind),
    result: updateReviewFindings(outcome).result,
    reviewPath,
    bindings: outcome.bindings,
    updates: diffs.map((diff) => ({
      sha: diff.sha, base: diff.base, baseSource: diff.baseSource, diffSha256: diff.diffSha256, commitSubject: diff.commitSubject,
      filesTotal: diff.filesTotal, runnerTruncated: diff.truncated,
      focusAreas: diff.focusAreas.map((area) => ({ kind: area.kind, guarantees: area.guarantees, reason: area.reason, files: area.files.slice(0, 50) })),
    })),
    coverage: outcome.coverage,
    unavailable: outcome.unavailable || null,
    reviewerError: outcome.reviewerError || null,
    verdict: outcome.answer?.verdict ?? null,
    problem: outcome.answer?.problem ?? null,
    findings: outcome.answer?.findings ?? [],
    notes: outcome.answer?.notes ?? "",
    secondReview: outcome.secondReview ?? [],
    staging: outcome.staging ?? null,
    // A finding or gap that did not stop the job because of the second review.
    reported: secondReviewReports(outcome),
  };
}

// Second review (operator decision 07.11.2026, „ja alles“, 4b): when every
// installed commit is the merge of a pull request whose head an Opus second
// review approved, its own review becomes a report instead of a stop. The
// proof, all from the GitHub API of the allowlisted repository, for every
// installed binding base..sha:
// 1. The first-parent line from sha down to base (at most
//    SECOND_REVIEW_MAX_MERGES commits, 13.11.2026: a host that lags behind
//    installs several merges at once) consists only of pull-request merges;
//    a commit on that line that is not one breaks the proof.
// 2. Each of them, with its first parent p: a pull request into main, merged,
//    with merge_commit_sha == the commit; a merge commit has exactly two
//    parents and the second is the PR head, a squash merge has one parent and
//    the PR names its head.
// 3. The head contains p (compare p...head: behind_by 0) and the commit has
//    the tree of the head: the installed code is byte for byte the reviewed
//    head.
// 4. A comment or review on that pull request by an account with write access
//    (OWNER, MEMBER, COLLABORATOR) holds the marker line
//    `Cockpit-Zweitpruefung: FREIGABE <head sha, 40 hex> opus`.
// Anything not provable (network, rate limit, a page that does not parse, a
// missing step, a longer line) is no proof: the review keeps its stop.
// Honest limit: the marker proves that the review record exists for exactly
// this head, not who wrote it beyond the account's write access — the agent
// posts it with the owner's token. Its worth is the binding to the sha and the
// public, immutable record, not a second principal. Therefore it does not
// carry G10, INJECTION or evidenced severe rights findings (secondReviewStops).
// The repository is bound by its numeric GitHub id, not by its name (card
// t_05754d79, rename wireguard-ops-cockpit → hostdoor): the id never changes,
// /repositories/<id>/... answers before and after a rename without a redirect
// (githubApiFetch keeps redirect: "error"), and a pull request counts only when
// its base.repo.id is that id. A name could be given up and taken again by a
// new repository; the id cannot, so this is narrower than the name was.
export const SECOND_REVIEW_REPOSITORY_ID = 1214926797;
export const SECOND_REVIEW_REPOSITORY_PATH = `/repositories/${SECOND_REVIEW_REPOSITORY_ID}`;
export const SECOND_REVIEW_MARKER = /^Cockpit-Zweitpruefung: FREIGABE ([a-f0-9]{40}) opus[ \t]*$/m;
const SECOND_REVIEW_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// GET of one GitHub API path (relative to https://api.github.com), parsed JSON.
export type GithubFetch = (apiPath: string) => Promise<unknown>;

export function secondReviewCovers(outcome: UpdateReviewOutcome): boolean {
  if (kindOf(outcome.kind) !== "self" || outcome.unavailable || outcome.bindings.length === 0) return false;
  const checks = outcome.secondReview ?? [];
  return outcome.bindings.every((binding) => checks.some((check) => check.sha === binding.sha && check.verified));
}

// Severity cut (operator decision 10.11.2026, card t_e49f6254, variant C;
// narrowed 13.11.2026, card t_36523a6a: "Ausrollen entscheidet James, Jochen
// nur bei einem echten Befund"): the marker can be posted by the agent's own
// token, so it does not carry everything. A finding stays a stop for the
// operator, marker or not, when it
// - names G10 (backups and declared risk — Jochen's one standing exception),
// - is an INJECTION (someone addressed the reviewer), or
// - names G1, G2 or G4 (who approves, the lock, sudo — rights) with a severity
//   that is not medium or low (fail closed) AND its quoted code was found in
//   the reviewed diff (quoteFound): an evidenced rights finding with a damage
//   path, not an assertion.
// Every other finding — G7 and G5 included, of any severity — is a report:
// Jochen's Ja to a rights or backup-bolt change is asked before the merge, the
// rollout needs no second one. UNVERIFIABLE points are gaps, not findings, and
// an incomplete review stays reportable.
export const SECOND_REVIEW_STOP_GUARANTEES = new Set([10]);
export const SECOND_REVIEW_RIGHTS_GUARANTEES = new Set([1, 2, 4]);

function namedGuarantees(finding: UpdateReviewFinding): number[] {
  return [...finding.guarantee.matchAll(/\bG(\d+)\b/g)].map((match) => Number(match[1]));
}

function stopsDespiteSecondReview(finding: UpdateReviewFinding): boolean {
  if (unverifiable(finding)) return false;
  if (/\bINJECTION\b/.test(finding.guarantee)) return true;
  const named = namedGuarantees(finding);
  if (named.some((number) => SECOND_REVIEW_STOP_GUARANTEES.has(number))) return true;
  if (!named.some((number) => SECOND_REVIEW_RIGHTS_GUARANTEES.has(number))) return false;
  return !/^(?:medium|low)\b/.test(finding.severity) && finding.quoteFound === true;
}

// The findings the second review cannot turn into a report.
export function secondReviewStops(outcome: UpdateReviewOutcome): UpdateReviewFinding[] {
  return outcome.answer?.verdict === "flag" ? outcome.answer.findings.filter(stopsDespiteSecondReview) : [];
}

// A review that is not a pass becomes a report instead of a stop: the proof
// covers every installed commit and no finding is beyond the severity cut.
export function secondReviewReports(outcome: UpdateReviewOutcome): boolean {
  return updateReviewFindings(outcome).result !== "pass" && secondReviewCovers(outcome) && secondReviewStops(outcome).length === 0;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function field(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>((current, key) => record(current)[key], value);
}

// At most this many commits on the first-parent line base..sha are proven
// (each costs four or five requests; the unauthenticated API allows 60 an hour).
export const SECOND_REVIEW_MAX_MERGES = 8;

interface ProvenMerge { pr: number; head: string; url?: string; login: string }

function parentShas(commit: unknown): unknown[] {
  return Array.isArray(field(commit, "parents")) ? (field(commit, "parents") as unknown[]).map((parent) => field(parent, "sha")) : [];
}

// One commit on the first-parent line: the merge (or squash merge) of a pull
// request into main whose head carries the second-review marker and whose
// tree it has. Returns the reason it is not, or the proven pull request.
async function proveMerge(sha: string, commit: unknown, github: GithubFetch): Promise<ProvenMerge | string> {
  const repo = SECOND_REVIEW_REPOSITORY_PATH;
  const parents = parentShas(commit);
  if (parents.length !== 1 && parents.length !== 2) return `${sha.slice(0, 12)} is not the merge commit of one pull request`;
  const parent = parents[0];
  if (typeof parent !== "string" || !SHA.test(parent)) return `the first parent of ${sha.slice(0, 12)} is unreadable`;
  const pulls = await github(`${repo}/commits/${sha}/pulls`);
  const pr = (Array.isArray(pulls) ? pulls : []).find((item) =>
    typeof field(item, "merged_at") === "string" && field(item, "merge_commit_sha") === sha
    && (parents.length === 1 || field(item, "head", "sha") === parents[1]) && field(item, "base", "ref") === "main"
    && field(item, "base", "repo", "id") === SECOND_REVIEW_REPOSITORY_ID);
  const number = field(pr, "number");
  if (typeof number !== "number" || !Number.isInteger(number)) return `no merged pull request into main has ${sha.slice(0, 12)} as its merge commit`;
  const head = field(pr, "head", "sha");
  if (typeof head !== "string" || !SHA.test(head)) return "the merged head is unreadable";
  const compare = await github(`${repo}/compare/${parent}...${head}`);
  if (field(compare, "behind_by") !== 0) return `the head of #${number} does not contain ${parent.slice(0, 12)}`;
  const headCommit = await github(`${repo}/commits/${head}`);
  const tree = field(commit, "commit", "tree", "sha");
  if (typeof tree !== "string" || tree !== field(headCommit, "commit", "tree", "sha")) return `${sha.slice(0, 12)} does not carry the tree of the reviewed head`;
  const carries = (items: unknown) => (Array.isArray(items) ? items : []).find((item) => {
    const body = field(item, "body");
    const marker = typeof body === "string" ? SECOND_REVIEW_MARKER.exec(body) : null;
    return marker?.[1] === head && SECOND_REVIEW_ASSOCIATIONS.has(String(field(item, "author_association")));
  });
  const approval = carries(await github(`${repo}/issues/${number}/comments?per_page=100`))
    ?? carries(await github(`${repo}/pulls/${number}/reviews?per_page=100`));
  if (!approval) return `#${number} carries no second-review marker for head ${head.slice(0, 12)}`;
  const url = field(approval, "html_url");
  return { pr: number, head, ...(typeof url === "string" ? { url } : {}), login: String(field(approval, "user", "login") || "?") };
}

export async function verifySecondReview(binding: UpdateBinding, github: GithubFetch): Promise<SecondReviewCheck> {
  const { sha, base } = binding;
  const no = (reason: string): SecondReviewCheck => ({ sha, verified: false, reason });
  if (!SHA.test(sha) || !SHA.test(base)) return no("malformed sha");
  const repo = SECOND_REVIEW_REPOSITORY_PATH;
  try {
    const proven: ProvenMerge[] = [];
    let current = sha;
    while (current !== base) {
      if (proven.length >= SECOND_REVIEW_MAX_MERGES) return no(`more than ${SECOND_REVIEW_MAX_MERGES} commits between ${base.slice(0, 12)} and ${sha.slice(0, 12)}`);
      const commit = await github(`${repo}/commits/${current}`);
      const merge = await proveMerge(current, commit, github);
      if (typeof merge === "string") return no(merge);
      proven.push(merge);
      current = parentShas(commit)[0] as string;
    }
    if (proven.length === 0) return no("nothing installed between base and sha");
    const [top] = proven;
    const prs = proven.map((merge) => merge.pr);
    return {
      sha, verified: true, pr: top.pr, headSha: top.head, ...(top.url ? { url: top.url } : {}), ...(prs.length > 1 ? { prs } : {}),
      reason: proven.length === 1
        ? `merge of #${top.pr} (head ${top.head.slice(0, 12)}, same tree), second review by ${top.login}`
        : `merges of ${prs.map((pr) => `#${pr}`).join(", ")} (each the tree of its reviewed head), second reviews by ${[...new Set(proven.map((merge) => merge.login))].join(", ")}`,
    };
  } catch (error) {
    return no(`GitHub not readable: ${(error instanceof Error ? error.message : "request failed").slice(0, 200)}`);
  }
}

// The default GitHub reader: unauthenticated (public repository), bounded.
export function githubApiFetch(timeoutMs = 15_000): GithubFetch {
  return async (apiPath) => {
    const response = await fetch(`https://api.github.com${apiPath}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "wireguard-ops-cockpit-update-review", "x-github-api-version": "2022-11-28" },
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`GET ${apiPath.split("?")[0]} answered ${response.status}`);
    return await response.json();
  };
}

// Staging (card t_1606261a): a host that lags weeks behind (Lab0, box) brings
// an update whose material no review can see completely — the runner caps its
// excerpt at 200 KB, the review at UPDATE_REVIEW_MAX_PASSES passes — so every
// such update stopped as incomplete, and with it every fix behind it. When the
// material of one self.update is incomplete and no second review covers it,
// the Cockpit measures the next stage itself instead of asking the reviewer
// about a part:
// 1. The first-parent line base..target from one GitHub compare of this
//    repository (by its id, like the second review).
// 2. Candidates are the first SECOND_REVIEW_MAX_MERGES commits on that line
//    (never the target itself), so a stage can carry the second review's proof.
// 3. fits(sha) asks the runner for self.diff of that commit (base = the
//    deployed commit, the same base the stage will install on) and lays out
//    the passes exactly as the review would; it fits only when nothing the
//    reviewer must see is missing. The farthest fitting candidate is found by
//    bisection (the material grows with the line; every answer is measured,
//    never assumed).
// The stage is a plan for the agent, never an install: the job stays
// blocked_prerequisite, the agent submits `self.update <stage>` as its own job,
// which gets its own complete review, then the target again. Not even the
// first merge fitting, or anything unreadable, is an honest stop without
// staging (the review runs as before).
export async function updateFirstParentLine(base: string, sha: string, github: GithubFetch): Promise<Array<{ sha: string; subject: string }>> {
  if (!SHA.test(base) || !SHA.test(sha)) throw new Error("malformed sha");
  const compare = await github(`${SECOND_REVIEW_REPOSITORY_PATH}/compare/${base}...${sha}`);
  if (field(compare, "status") !== "ahead") throw new Error(`${sha.slice(0, 12)} is not ahead of ${base.slice(0, 12)}`);
  const commits = Array.isArray(field(compare, "commits")) ? field(compare, "commits") as unknown[] : [];
  if (field(compare, "total_commits") !== commits.length) throw new Error(`the compare lists ${commits.length} of ${String(field(compare, "total_commits"))} commits`);
  const byId = new Map(commits.map((commit) => [field(commit, "sha"), commit]));
  const line: Array<{ sha: string; subject: string }> = [];
  for (let current = sha; current !== base;) {
    const commit = byId.get(current);
    if (!commit || line.length >= commits.length) throw new Error(`the first-parent line leaves base..${sha.slice(0, 12)} at ${current.slice(0, 12)}`);
    const message = field(commit, "commit", "message");
    line.unshift({ sha: current, subject: typeof message === "string" ? message.split("\n")[0].slice(0, 120) : "" });
    const parent = parentShas(commit)[0];
    if (typeof parent !== "string" || !SHA.test(parent)) throw new Error(`the first parent of ${current.slice(0, 12)} is unreadable`);
    current = parent;
  }
  return line;
}

export async function planUpdateStage(
  binding: UpdateBinding, github: GithubFetch, fits: (sha: string) => Promise<boolean>, maxMerges = SECOND_REVIEW_MAX_MERGES,
): Promise<UpdateStaging> {
  const target = binding.sha;
  try {
    const line = await updateFirstParentLine(binding.base, target, github);
    if (line.length < 2) return { target, reason: "the update is a single commit on the first-parent line; it cannot be staged" };
    const candidates = line.slice(0, Math.min(maxMerges, line.length - 1));
    if (!await fits(candidates[0].sha)) return { target, reason: `even the first commit ${candidates[0].sha.slice(0, 12)} alone does not fit one complete review` };
    let low = 0;
    let high = candidates.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (await fits(candidates[middle].sha)) low = middle;
      else high = middle - 1;
    }
    const chosen = candidates.slice(0, low + 1);
    return { target, stage: { sha: chosen[low].sha, merges: chosen.length, of: line.length, subjects: chosen.map((item) => item.subject) } };
  } catch (error) {
    return { target, reason: (error instanceof Error ? error.message : "staging failed").slice(0, 300) };
  }
}

// Whether the review material of one diff reaches the reviewer completely
// (the measure of planUpdateStage): the same layout as the review.
export function updateMaterialComplete(diff: UpdateDiff): boolean {
  return buildUpdateReviewPasses([diff]).coverage.every((item) => item.incomplete.length === 0);
}
