// Pre-install review of an update: types, update kinds and shared helpers
// (split from update-review.ts, card t_f0ef0657).

import { DIENSTE_REVIEW_INSTRUCTIONS, UPDATE_REVIEW_INSTRUCTIONS } from "./update-review-prompt.js";

export const SHA = /^[a-f0-9]{40}$/;
export const DIFF_HASH = /^[a-f0-9]{64}$/;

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

export function kindOf(value: unknown): UpdateKind {
  return value === "dienste" ? "dienste" : "self";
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

export function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n[... clipped ...]` : value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function field(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>((current, key) => record(current)[key], value);
}
