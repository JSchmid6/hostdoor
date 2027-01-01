// "Wartet auf dich": alles, was Jochen entscheiden muss, als Karten.
//
// Reine Funktionen — sie lesen nur, was der Job oder die Freigabe ohnehin
// gespeichert hat, und bauen daraus die Karte für die Startseite. Entschieden
// wird weiter über die bestehenden Wege (POST /api/hermes/jobs/:id/approval,
// POST /api/approvals/:id/decision, POST /api/borg/retention/resume); die
// Karten ändern an Schloss und Türsteher nichts.
import type { ApprovalRecord, JobRecord } from "@wireguard-ops-cockpit/domain";
import { validDecisionCard, type DecisionCard } from "./decision-card.js";

export type InboxKind = "hermes-change" | "approval" | "retention-anomaly";

export interface InboxFinding {
  // Woher der Befund stammt: Türsteher (host-run), Update-Prüfer, Aufräum-Dienst auf Lab0.
  source: "doorkeeper" | "update-review" | "retention";
  title: string;
  // Garantie oder Klasse, gegen die der Befund steht (G1, X4, prune, ...).
  guarantee: string;
  // Datei und Zeile (Update-Prüfer) bzw. Schritt und Zeile (host-run, S2:L3).
  location: string;
  severity: string;
  // Begründung, ausklappbar: der Pfad zum Schaden und der zitierte Code.
  detail: string;
}

export interface InboxCard {
  id: string;
  kind: InboxKind;
  // Die Absicht in einem Satz.
  title: string;
  // Die ganze Absicht für die Detailansicht, wo sie länger ist als der Satz.
  intent?: string;
  // Warum gestoppt wurde.
  reason: string;
  findings: InboxFinding[];
  createdAt: string;
  // Ablauf des Envelopes bzw. der Freigabe; null, wo nichts abläuft.
  expiresAt: string | null;
  expired: boolean;
  // Nur hermes-change: die Frist ist abgelaufen, aber Jochen kann trotzdem
  // freigeben (POST /api/hermes/jobs/:id/approval erneuert den Envelope mit
  // demselben Inhalt), solange der Job jünger als 72 h ist (13.11.2026).
  approvableAfterExpiry?: boolean;
  // Nur hermes-change: die Entscheidungskarte des Erklärers in Klartext
  // (decision-card.ts), wenn sie zum Prüfstand des Jobs passt. Fehlt sie, zeigt
  // die Startseite die bisherige Ansicht. `warum` folgt `findings` Satz für Satz.
  decision?: DecisionCard;
  // Nur hermes-change mit Vorrang-Lauf (force, Karte t_2f6931f2): was beim
  // Bestellen auf dem Host lief, roh aus dem Status des Helfers (forceContext).
  force?: InboxForce;
  // Direktlink auf die Karte (Hash-Anker der Startseite).
  link: string;
  jobId?: string;
  approvalId?: string;
  anomalyId?: string;
}

export interface InboxForce {
  reason: string;
  stops: string | null;
  readAt: string;
  note: string | null;
  active: Array<{
    jobId: string; intent: string; phase: string; status: string; startedAt: string | null;
    step: string | null; stepSince: string | null; attention: string | null; logChars: number | null;
    lastMarker: string | null; lastLine: string | null; error: string | null;
  }>;
}

const clip = (value: string, limit: number) => (value.length > limit ? `${value.slice(0, limit - 1)}…` : value);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : []);
const str = (value: unknown) => (typeof value === "string" ? value : "");

/** Ein Satz: bis zum ersten Satzende oder Zeilenumbruch, höchstens 200 Zeichen. */
export function oneSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const match = flat.match(/^.+?[.!?](?=\s|$)/);
  return clip(match ? match[0] : flat, 200);
}

export function cardLink(cardId: string, webUrl: string | null): string {
  const base = webUrl ? webUrl.replace(/\/+$/, "") : "";
  return `${base}/#karte-${cardId}`;
}

function isExpired(expiresAt: string | null, now: number): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isNaN(at) || now > at;
}

/** Befunde aus dem gespeicherten Prüfmaterial des Jobs, nur die belegten. */
export function jobFindings(output: Record<string, unknown>): InboxFinding[] {
  const findings: InboxFinding[] = [];
  const safetyDetails = record(record(output.safety).details);
  for (const finding of list(safetyDetails.findings)) {
    // Der Türsteher verwirft unbelegte Befunde selbst; sie stoppen nichts und
    // gehören nicht auf die Karte.
    if (finding.evidenced !== true) continue;
    findings.push({
      source: "doorkeeper",
      title: clip(str(finding.title) || "(ohne Titel)", 200),
      guarantee: clip(str(finding.class), 40),
      location: clip(str(finding.where), 60),
      severity: clip(str(finding.severity), 20),
      detail: clip([str(finding.path), str(finding.code) ? `Code:\n${str(finding.code)}` : ""].filter(Boolean).join("\n\n"), 4000),
    });
  }
  for (const finding of list(record(output.updateReview).findings)) {
    findings.push({
      source: "update-review",
      title: clip(str(finding.title) || "(ohne Titel)", 200),
      guarantee: clip(str(finding.guarantee), 40),
      location: clip(str(finding.file), 300),
      severity: clip(str(finding.severity), 20),
      detail: clip([str(finding.reason), str(finding.code) ? `Code:\n${str(finding.code)}` : ""].filter(Boolean).join("\n\n"), 4000),
    });
  }
  return findings;
}

/** Der Zustand der aktiven Läufe beim Bestellen eines Vorrang-Laufs, für die Karte. */
export function jobForce(output: Record<string, unknown>): InboxForce | null {
  if (!output.forceContext || typeof output.forceContext !== "object") return null;
  // Nur, wenn das aktuelle Manifest des Jobs force trägt: ein Kontext aus einem
  // früheren Prüfstand ist kein Vorrang-Block (Zweitprüfung PR #158, H4).
  if (!str(record(record(output.hostRun).force).reason)) return null;
  const context = record(output.forceContext);
  const orNull = (value: unknown, limit: number) => (str(value) ? clip(str(value), limit) : null);
  return {
    reason: clip(str(context.reason), 500),
    stops: orNull(context.stops, 64),
    readAt: str(context.readAt),
    note: orNull(context.note, 300),
    active: list(context.active).slice(0, 4).map((run) => {
      const step = record(run.step);
      const attention = record(run.attention);
      return {
        jobId: clip(str(run.jobId), 64), intent: clip(str(run.intent), 300), phase: clip(str(run.phase), 30), status: clip(str(run.status), 30),
        startedAt: orNull(run.startedAt, 40),
        step: str(step.name) ? clip(`${typeof step.index === "number" ? `${step.index} ` : ""}${str(step.name)}`, 200) : null,
        stepSince: orNull(step.startedAt, 40),
        attention: str(attention.message) ? clip(`${str(attention.level)}: ${str(attention.message)}`, 300) : null,
        logChars: typeof run.logChars === "number" ? run.logChars : null,
        lastMarker: orNull(run.lastMarker, 300), lastLine: orNull(run.lastLine, 300), error: orNull(run.error, 300),
      };
    }),
  };
}

/** Die ganze Absicht, nur wenn der eine Satz sie nicht schon vollständig trägt. */
function fullIntent(text: string, title: string): { intent?: string } {
  const flat = text.trim();
  return flat && flat.replace(/\s+/g, " ") !== title ? { intent: clip(flat, 4000) } : {};
}

export function hermesJobCard(job: JobRecord, now: number, webUrl: string | null, renewHours = 72, decisionCards = true): InboxCard {
  const output = record(job.output);
  const explanation = record(output.explanation);
  const policy = record(output.policy);
  const envelope = record(output.envelope);
  const findings = jobFindings(output);
  // Ein Job am offenen Circuit Breaker hat noch keinen Envelope: freigeben
  // lässt ihn durch, solange das Freigabefenster des Breakers offen ist.
  const breaker = record(output.breaker);
  const expiresAt = str(envelope.expiresAt) || str(breaker.approvalExpiresAt) || null;
  const id = `job-${job.id}`;
  const title = oneSentence(str(explanation.intent) || "Änderung von James");
  // Ohne Envelope gibt es nichts freizugeben: die Karte gilt als abgelaufen.
  const expired = expiresAt ? isExpired(expiresAt, now) : true;
  const decision = decisionCards ? validDecisionCard(output) : null;
  const force = jobForce(output);
  return {
    id,
    kind: "hermes-change",
    title,
    ...fullIntent(str(explanation.intent), title),
    reason: clip(str(policy.reason) || str(explanation.reason) || "Kein Grund gespeichert.", 1200),
    findings,
    createdAt: job.createdAt,
    expiresAt,
    expired,
    ...(expired && str(envelope.expiresAt) && envelope.operatorApproved !== true && now < Date.parse(job.createdAt) + renewHours * 3_600_000
      ? { approvableAfterExpiry: true } : {}),
    ...(decision ? { decision } : {}),
    ...(force ? { force } : {}),
    link: cardLink(id, webUrl),
    jobId: job.id,
  };
}

export function approvalCard(approval: ApprovalRecord, job: JobRecord | null, ttlMinutes: number, now: number, webUrl: string | null): InboxCard {
  const output = record(job?.output);
  const expiresAt = new Date(Date.parse(approval.createdAt) + ttlMinutes * 60_000).toISOString();
  const id = `approval-${approval.id}`;
  const summary = str(output.summary) || str(record(output.explanation).intent) || (job ? `${job.kind} ${job.subjectId ?? ""}`.trim() : "Freigabe");
  const title = oneSentence(summary);
  return {
    id,
    kind: "approval",
    title,
    ...fullIntent(summary, title),
    reason: clip(approval.reason || "Der Plan verlangt eine Freigabe.", 1200),
    findings: [],
    createdAt: approval.createdAt,
    expiresAt,
    expired: isExpired(expiresAt, now),
    link: cardLink(id, webUrl),
    jobId: approval.jobId,
    approvalId: approval.id,
  };
}

export interface RetentionAnomalyInput {
  id: string;
  detectedAt: string | null;
  phase: string | null;
  count: number;
  missing: Array<{ id: string; name: string }>;
}

export function retentionAnomalyCard(anomaly: RetentionAnomalyInput, now: number, webUrl: string | null): InboxCard {
  const id = `retention-${anomaly.id}`;
  const names = anomaly.missing.slice(0, 20).map((item) => item.name);
  return {
    id,
    kind: "retention-anomaly",
    title: `Der Aufräum-Dienst auf Lab0 ist angehalten: ${anomaly.count} Archiv(e) fehlen, die er nicht selbst entfernt hat.`,
    reason: "Bis zu deiner Freigabe räumt er nicht weiter auf und verdichtet nicht (compact). Prüfe zuerst, wer die Archive entfernt hat.",
    findings: names.length ? [{
      source: "retention",
      title: `${anomaly.count} fehlende(s) Archiv(e)${anomaly.phase ? ` (${anomaly.phase})` : ""}`,
      guarantee: "Anomalie",
      location: "Lab0 borg-Repo",
      severity: "",
      detail: names.join("\n") + (anomaly.missing.length > names.length ? `\n… ${anomaly.missing.length - names.length} weitere` : ""),
    }] : [],
    createdAt: anomaly.detectedAt || new Date(now).toISOString(),
    expiresAt: null,
    expired: false,
    link: cardLink(id, webUrl),
    anomalyId: anomaly.id,
  };
}

/** Älteste Frist zuerst, abgelaufene ans Ende. */
export function sortCards(cards: InboxCard[]): InboxCard[] {
  const key = (card: InboxCard) => (card.expired ? Number.MAX_SAFE_INTEGER : card.expiresAt ? Date.parse(card.expiresAt) : Number.MAX_SAFE_INTEGER - 1);
  return [...cards].sort((a, b) => key(a) - key(b) || a.createdAt.localeCompare(b.createdAt));
}
