// Pre-install review of an update: the reviewer prompts, laid out in passes
// (split from update-review.ts, card t_f0ef0657).

import { randomBytes } from "node:crypto";

import { agentPromptLimit } from "./agent-broker.js";
import {
  focusFiles,
  materialGroup,
  materialOrder,
  redactSecrets,
} from "./update-review-diff.js";
import { updateReviewClosingReminder, updateReviewDataNotice, updateReviewPassNotice } from "./update-review-prompt.js";
import {
  UPDATE_KINDS,
  kindOf,
  type UpdateContextFile,
  type UpdateDiff,
  type UpdateDiffSection,
  type UpdateReviewCoverage,
} from "./update-review-types.js";

// Bytes of one reviewer prompt (one review pass): the agent broker's safety-role
// bound (characters, apps/agent-broker/src/prompt-limits.mjs), counted in bytes,
// so it holds for any text (a character is at least one byte).
export const UPDATE_REVIEW_PROMPT_LIMIT = agentPromptLimit("safety");
const FILE_LIST_BUDGET = 8_000;

const NAME_LIST_BUDGET = 500;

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
export const CONTEXT_HEADING = "### Unchanged file at the target commit (context, not part of the diff): ";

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
