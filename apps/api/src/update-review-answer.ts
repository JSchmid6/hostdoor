// Pre-install review of an update: reading and uniting the reviewer's answers
// (split from update-review.ts, card t_f0ef0657).

import { redactSecrets } from "./update-review-diff.js";
import { CONTEXT_HEADING } from "./update-review-layout.js";
import {
  clip,
  field,
  type UpdateQuoteSource,
  type UpdateReviewAnswer,
  type UpdateReviewFinding,
  type UpdateReviewOutcome,
} from "./update-review-types.js";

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

export function unverifiable(finding: UpdateReviewFinding): boolean {
  return /^UNVERIFIABLE\b/.test(finding.guarantee);
}
