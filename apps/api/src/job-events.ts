import type BetterSqlite3 from "better-sqlite3";
import type { JobRecord } from "@wireguard-ops-cockpit/domain";

import { OPERATION_PATTERN } from "./circuit-breaker.js";
import { EVENT_STREAM_DEFAULTS, type EventStreamSettings } from "./config.js";
import { sseMessage, type StreamFormat } from "./event-stream.js";
import { filterSensitiveContent } from "./sensitive-content.js";

// Ereignisjournal der Jobs (Karte t_7bde8a77, doc/setup/agent-events.md): jede
// Statusänderung (und jeder Phasenwechsel) eines Jobs als eine Zeile mit
// fortlaufender seq. Quelle von Reihenfolge und Last-Event-ID des Stroms
// GET /api/hermes/events. Geschrieben nur aus Database.createJob/updateJob und
// dem Fristen-Takt; nie Plan, Intent, evidence, Manifest, Entscheidungskarte
// oder Befundtexte, vom Plan nur der vorhandene Hash.

export const EVENT_VERSION = "cockpit-event/v1";
export const EXPLANATION_MAX = 240;

// Ereigniskanal-Arten, identisch zur Tabelle in kanban-wache/cockpit_ereignisse.py
// (`ableiten`). Status, die die Tabelle nicht kennt, sind `unbekannt`.
export const ARTEN = ["freigabe_erteilt", "freigabe_abgelehnt", "job_fertig", "job_gescheitert", "freigabe_abgelaufen", "abstimmung_wartet", "unbekannt"] as const;
export type Art = (typeof ARTEN)[number];

const WAITING = "blocked_user_approval";
// Plan-Abstimmung (PR #143): wartet auf die Antwort des Bestellers, nicht auf den Operator.
const PLAN_REVIEW = "blocked_plan_review";
const RUNNING = new Set(["pending", "queued", "running"]);
const PROGRESS = new Set([...RUNNING, "pending_approval", WAITING]);
const REJECTED = new Set(["rejected", "denied", "withdrawn", "cancelled", "canceled"]);

export function deriveArten(from: string | null, to: string, deadlinePassed = false): Art[] {
  if (to === PLAN_REVIEW) return from === PLAN_REVIEW ? [] : ["abstimmung_wartet"];
  if (to === WAITING || to === from) return deadlinePassed ? ["freigabe_abgelaufen"] : [];
  const arten: Art[] = [];
  if (from === WAITING && (RUNNING.has(to) || to === "completed")) arten.push("freigabe_erteilt");
  if (REJECTED.has(to)) arten.push("freigabe_abgelehnt");
  else if (to === "expired") arten.push("freigabe_abgelaufen");
  else if (to === "completed") arten.push("job_fertig");
  else if (to === "failed" || to.startsWith("failed_")) arten.push("job_gescheitert");
  else if (!PROGRESS.has(to)) arten.push("unbekannt");
  return arten;
}

export interface CockpitEvent {
  version: typeof EVENT_VERSION;
  id: number;
  instance: string | null;
  job: string;
  operation: string | null;
  status: { from: string | null; to: string };
  phase: string | null;
  arten: Art[];
  at: string;
  erklaerung: string;
  operatorLink: string | null;
  planHash: string | null;
}

// Eine Journalzeile: das Ereignis nach außen plus der Besitzer (nur für den
// Filter, nie im Strom).
export interface StoredJobEvent {
  ownerId: string | null;
  event: CockpitEvent;
}

interface JobEventRow {
  seq: number;
  job_id: string;
  owner_id: string | null;
  operation: string | null;
  status_from: string | null;
  status_to: string;
  phase: string | null;
  arten_json: string;
  explanation: string;
  plan_hash: string | null;
  operator_link: string | null;
  instance: string | null;
  at: string;
}

export interface JobEventContext {
  instance: string | null;
  // Der Direktlink auf die Karte, genau wie die Job-API ihn setzt (withOperatorLink).
  operatorLink: (job: JobRecord) => string | null;
  ownerOf: (jobId: string) => string | null;
  waitingJobs: () => JobRecord[];
  settings?: EventStreamSettings;
  log?: (line: string) => void;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function phaseOf(job: JobRecord | null): string | null {
  const phase = record(job?.output?.explanation).phase;
  return typeof phase === "string" && phase ? phase.slice(0, 40) : null;
}

function operationOf(job: JobRecord): string | null {
  const operation = record(job.output?.request).operation;
  return typeof operation === "string" && OPERATION_PATTERN.test(operation) ? operation : null;
}

function planHashOf(job: JobRecord): string | null {
  const hash = record(job.output?.envelope).planHash;
  return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? hash : null;
}

// Erster Satz des Grundes, ohne die Aufzählung hinter einem Doppelpunkt (dort
// stehen Befundtitel oder Helfer-Meldungen), geschwärzt und gekürzt.
export function shortExplanation(job: JobRecord): string {
  const reason = record(job.output?.explanation).reason;
  if (typeof reason !== "string") return "";
  const flat = filterSensitiveContent(reason).replace(/\s+/g, " ").trim();
  const sentence = flat.split(/(?<=[.!?])\s/)[0] ?? "";
  const head = sentence.split(/:\s/)[0] ?? "";
  const text = head === sentence ? head : `${head}.`;
  return text.length > EXPLANATION_MAX ? `${text.slice(0, EXPLANATION_MAX - 1)}…` : text;
}

// Freigabefristen eines wartenden Jobs wie cockpit_ereignisse.py `fristen`.
export function passedDeadline(job: JobRecord, nowMs: number): string | null {
  if (job.status !== WAITING) return null;
  const candidates = [record(job.output?.envelope).expiresAt, record(job.output?.breaker).approvalExpiresAt];
  const passed = candidates
    .filter((value): value is string => typeof value === "string" && Date.parse(value) < nowMs)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return passed.length ? new Date(Date.parse(passed[passed.length - 1]!)).toISOString() : null;
}

function mapRow(row: JobEventRow): StoredJobEvent {
  return {
    ownerId: row.owner_id,
    event: {
      version: EVENT_VERSION, id: row.seq, instance: row.instance, job: row.job_id, operation: row.operation,
      status: { from: row.status_from, to: row.status_to }, phase: row.phase,
      arten: JSON.parse(row.arten_json) as Art[], at: row.at, erklaerung: row.explanation,
      operatorLink: row.operator_link, planHash: row.plan_hash,
    },
  };
}

export class JobEventStore {
  private context: JobEventContext | null = null;
  private readonly listeners = new Set<(stored: StoredJobEvent) => void>();
  private writes = 0;

  constructor(private readonly database: BetterSqlite3.Database) {}

  initialize(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS job_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        owner_id TEXT,
        operation TEXT,
        status_from TEXT,
        status_to TEXT NOT NULL,
        phase TEXT,
        arten_json TEXT NOT NULL,
        explanation TEXT NOT NULL,
        plan_hash TEXT,
        operator_link TEXT,
        instance TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS job_events_job ON job_events(job_id, seq);
    `);
  }

  // Schalter COCKPIT_EVENTS_SSE: ohne enable() schreibt das Journal nichts.
  enable(context: JobEventContext): void {
    this.context = context;
    this.prune();
  }

  get enabled(): boolean {
    return this.context !== null;
  }

  private get settings(): EventStreamSettings {
    return this.context?.settings ?? EVENT_STREAM_DEFAULTS;
  }

  // Im selben SQLite-Zugriff wie der Job-Schreibpfad; scheitert nie nach außen.
  recordChange(previous: JobRecord | null, next: JobRecord): StoredJobEvent | null {
    if (!this.context) return null;
    if (previous && previous.status === next.status && phaseOf(previous) === phaseOf(next)) return null;
    try {
      return this.insert(previous?.status ?? null, next, deriveArten(previous?.status ?? null, next.status));
    } catch (error) {
      this.context.log?.(`job-events: journal write failed (${(error as Error).name})`);
      return null;
    }
  }

  private insert(from: string | null, job: JobRecord, arten: Art[], at = new Date()): StoredJobEvent {
    const context = this.context!;
    const link = job.status === WAITING ? context.operatorLink(job) : null;
    const row = this.database.prepare(
      `INSERT INTO job_events (job_id, owner_id, operation, status_from, status_to, phase, arten_json, explanation, plan_hash, operator_link, instance, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
    ).get(
      job.id, context.ownerOf(job.id), operationOf(job), from, job.status, phaseOf(job), JSON.stringify(arten),
      shortExplanation(job), planHashOf(job), link, context.instance, at.toISOString(),
    ) as JobEventRow;
    if (++this.writes % this.settings.pruneEvery === 0) this.prune();
    return mapRow(row);
  }

  // Nach dem Commit: an alle offenen Ströme. Ein Fehler eines Stroms trifft keinen anderen.
  publish(stored: StoredJobEvent | null): void {
    if (!stored) return;
    for (const listener of this.listeners) {
      try {
        listener(stored);
      } catch (error) {
        this.context?.log?.(`job-events: listener failed (${(error as Error).name})`);
      }
    }
  }

  subscribe(listener: (stored: StoredJobEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  // Die höchste je vergebene seq (AUTOINCREMENT), auch wenn die Zeile schon gelöscht ist.
  latestSeq(): number {
    const row = this.database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'job_events'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  earliestSeq(): number | null {
    const row = this.database.prepare("SELECT MIN(seq) AS seq FROM job_events").get() as { seq: number | null };
    return row.seq;
  }

  listAfter(seq: number, limit: number): StoredJobEvent[] {
    const rows = this.database.prepare("SELECT * FROM job_events WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(seq, limit) as JobEventRow[];
    return rows.map(mapRow);
  }

  // Aufbewahrung: höchstens retentionDays und retentionRows Zeilen.
  prune(): void {
    const { retentionDays, retentionRows } = this.settings;
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60_000).toISOString();
    this.database.prepare("DELETE FROM job_events WHERE at < ?").run(cutoff);
    this.database.prepare("DELETE FROM job_events WHERE seq <= (SELECT MAX(seq) FROM job_events) - ?").run(retentionRows);
  }

  // Fristen-Takt: je wartendem Job mit abgelaufener Frist genau ein Ereignis
  // freigabe_abgelaufen (Merker: das Journal selbst, seit dem letzten Statuswechsel
  // und nach dieser Frist noch keines).
  recordExpiredApprovals(nowMs = Date.now()): StoredJobEvent[] {
    if (!this.context) return [];
    const recorded: StoredJobEvent[] = [];
    for (const job of this.context.waitingJobs()) {
      const deadline = passedDeadline(job, nowMs);
      if (!deadline || this.expiryRecorded(job.id, deadline)) continue;
      try {
        recorded.push(this.insert(job.status, job, deriveArten(job.status, job.status, true), new Date(nowMs)));
      } catch (error) {
        this.context.log?.(`job-events: expiry write failed (${(error as Error).name})`);
      }
    }
    for (const stored of recorded) this.publish(stored);
    return recorded;
  }

  private expiryRecorded(jobId: string, deadline: string): boolean {
    const row = this.database.prepare(
      `SELECT 1 FROM job_events WHERE job_id = ? AND arten_json LIKE '%"freigabe_abgelaufen"%' AND at >= ?
         AND seq > COALESCE((SELECT MAX(seq) FROM job_events WHERE job_id = ? AND (status_from IS NULL OR status_from <> status_to)), 0)`
    ).get(jobId, deadline, jobId);
    return row !== undefined;
  }
}

// Filter des Stroms (Query, UND-verknüpft, je Feld kommagetrennt oder wiederholt).
export interface EventFilter {
  job: string[];
  operation: string[];
  status: string[];
  art: string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUS_PATTERN = /^[a-z][a-z_]{0,39}$/;
const FILTER_FIELDS: Array<[keyof EventFilter, (value: string) => boolean]> = [
  ["job", (value) => UUID_PATTERN.test(value)],
  ["operation", (value) => OPERATION_PATTERN.test(value)],
  ["status", (value) => STATUS_PATTERN.test(value)],
  ["art", (value) => (ARTEN as readonly string[]).includes(value)],
];

function filterValues(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean);
}

// Liest den Filter aus der Query; ungültig → der Name des Felds.
export function parseEventFilter(query: Record<string, unknown>): { filter: EventFilter } | { field: string } {
  const filter: EventFilter = { job: [], operation: [], status: [], art: [] };
  for (const [field, valid] of FILTER_FIELDS) {
    const values = filterValues(query[field]);
    if (values.some((value) => !valid(value))) return { field };
    filter[field] = values;
  }
  return { filter };
}

// Sichtbarkeit wie GET /api/hermes/jobs/:jobId (Besitzer der Sitzung, Admin alle) und Filter.
export function eventMatcher(filter: EventFilter, actor: { id: string; role: string }): (stored: StoredJobEvent) => boolean {
  return ({ ownerId, event }) =>
    (actor.role === "admin" || ownerId === actor.id)
    && (!filter.job.length || filter.job.includes(event.job))
    && (!filter.operation.length || (event.operation !== null && filter.operation.includes(event.operation)))
    && (!filter.status.length || filter.status.includes(event.status.to))
    && (!filter.art.length || event.arten.some((art) => filter.art.includes(art)));
}

// Darstellung im Strom: `id:` = seq, `event: job`, eine JSON-Zeile in `data:`.
// Nach resync trägt `id:` die aktuelle seq, damit ein Neuverbinden dort weitermacht.
export const JOB_EVENT_FORMAT: StreamFormat<StoredJobEvent> = {
  seqOf: (stored) => stored.event.id,
  render: (stored) => sseMessage(stored.event.id, "job", JSON.stringify(stored.event)),
  resync: (earliestId, latestId) => sseMessage(latestId, "resync", JSON.stringify({ version: EVENT_VERSION, kind: "resync", earliestId })),
};
