import { hashCanonical, type ExecutionEnvelope, type UntrustedEvidence } from "./hermes-security.js";
import { quoteLabel, unverifiable } from "./update-review-answer.js";
import { secondReviewCovers, secondReviewStops } from "./update-review-second.js";
import {
  DIFF_HASH,
  SHA,
  UPDATE_KINDS,
  clip,
  kindOf,
  type ReviewedPolicy,
  type UpdateBinding,
  type UpdateDiff,
  type UpdateKind,
  type UpdateReviewFinding,
  type UpdateReviewOutcome,
} from "./update-review-types.js";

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

export {
  UPDATE_KINDS,
  type ReviewedPolicy,
  type SecondReviewCheck,
  type UpdateBinding,
  type UpdateContextFile,
  type UpdateDiff,
  type UpdateDiffFile,
  type UpdateDiffSection,
  type UpdateFocusArea,
  type UpdateKind,
  type UpdateKindSpec,
  type UpdateQuoteSource,
  type UpdateReviewAnswer,
  type UpdateReviewCoverage,
  type UpdateReviewFinding,
  type UpdateReviewOutcome,
  type UpdateStage,
  type UpdateStaging,
  type UpdateTarget,
} from "./update-review-types.js";
export {
  focusFiles,
  materialOrder,
  parseUpdateDiff,
  redactSecrets,
  selfUpdateTargets,
  updateContextSha256,
  updateTargets,
} from "./update-review-diff.js";
export {
  UPDATE_REVIEW_MAX_PASSES,
  UPDATE_REVIEW_PROMPT_LIMIT,
  buildUpdateReviewPasses,
  splitAtHunks,
} from "./update-review-layout.js";
export {
  mergeUpdateReviewAnswers,
  parseUpdateReviewAnswer,
  quoteLabel,
  runUpdateReviewPasses,
  verifyQuotes,
} from "./update-review-answer.js";
export {
  SECOND_REVIEW_MARKER,
  SECOND_REVIEW_MAX_MERGES,
  SECOND_REVIEW_REPOSITORY_ID,
  SECOND_REVIEW_REPOSITORY_PATH,
  SECOND_REVIEW_RIGHTS_GUARANTEES,
  SECOND_REVIEW_STOP_GUARANTEES,
  githubApiFetch,
  secondReviewCovers,
  secondReviewStops,
  verifySecondReview,
  type GithubFetch,
} from "./update-review-second.js";
export {
  planUpdateStage,
  updateFirstParentLine,
  updateMaterialComplete,
} from "./update-review-staging.js";

const EVIDENCE_ITEM_LIMIT = 4_000;

function kindField(value: unknown): { kind?: UpdateKind } {
  return kindOf(value) === "self" ? {} : { kind: kindOf(value) };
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

// A review that is not a pass becomes a report instead of a stop: the proof
// covers every installed commit and no finding is beyond the severity cut.
export function secondReviewReports(outcome: UpdateReviewOutcome): boolean {
  return updateReviewFindings(outcome).result !== "pass" && secondReviewCovers(outcome) && secondReviewStops(outcome).length === 0;
}
