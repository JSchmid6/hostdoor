import type { HostRunFocus, HostRunManifest } from "./host-run.js";
import { type HostRunSyntaxResult, syntaxSummary } from "./host-run-syntax.js";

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
