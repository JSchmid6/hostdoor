import type { ServerResponse } from "node:http";

import type { EventStreamSettings } from "./config.js";

// Server-Sent-Events-Ströme (Karte t_7bde8a77, doc/setup/agent-events.md):
// Verbindungsverwaltung, Nachholen per Last-Event-ID, Heartbeat, Grenzen. Kennt
// kein Datenbank-Schema; Quelle, Sichtbarkeit und Darstellung kommen von außen.

export interface StreamSource<E> {
  latestSeq(): number;
  earliestSeq(): number | null;
  listAfter(seq: number, limit: number): E[];
  subscribe(listener: (event: E) => void): () => void;
}

export interface StreamFormat<E> {
  seqOf(event: E): number;
  render(event: E): string;
  resync(earliestId: number, latestId: number): string;
}

export interface StreamRequest<E> {
  actorKey: string;
  lastEventId: number | null;
  matches(event: E): boolean;
}

export type Admission = { ok: true } | { ok: false; report: boolean };

const RETRY_MS = 3000;
const RATE_WINDOW_MS = 60_000;
const LIMIT_REPORT_MS = 10 * 60_000;

export const STREAM_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
  Connection: "keep-alive",
};

// Eine Zeile `id:`/`event:`/`data:` im SSE-Format; data ist eine JSON-Zeile.
export function sseMessage(id: number | null, event: string, data: string): string {
  return `${id === null ? "" : `id: ${id}\n`}event: ${event}\ndata: ${data}\n\n`;
}

// Die Last-Event-ID aus Header oder Query; ungültig → undefined (400 beim Aufrufer).
export function parseLastEventId(header: unknown, query: unknown): number | null | undefined {
  const raw = header ?? query;
  if (raw === undefined || raw === "") return null;
  const text = String(Array.isArray(raw) ? raw[0] : raw).trim();
  return /^\d{1,15}$/.test(text) ? Number(text) : undefined;
}

class Connection<E> {
  private lastSent = 0;
  private replaying = true;
  private readonly pending: E[] = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private unsubscribe: () => void = () => {};
  closed = false;

  constructor(
    private readonly res: ServerResponse,
    private readonly request: StreamRequest<E>,
    private readonly source: StreamSource<E>,
    private readonly format: StreamFormat<E>,
    private readonly settings: EventStreamSettings,
    private readonly onClosed: () => void,
  ) {}

  async start(): Promise<void> {
    // "close" der Antwort kommt beim Abbruch durch den Client wie beim eigenen Ende.
    this.res.on("close", () => this.close());
    this.res.writeHead(200, STREAM_HEADERS);
    this.write(`retry: ${RETRY_MS}\n\n`);
    this.timers.push(setInterval(() => this.write(`: hb ${new Date().toISOString()}\n\n`), this.settings.heartbeatMs));
    this.timers.push(setTimeout(() => this.close(), this.settings.maxLifetimeMs));
    // Zuerst registrieren, dann nachholen: Live-Ereignisse warten im Puffer.
    this.unsubscribe = this.source.subscribe((event) => this.onLive(event));
    if (this.request.lastEventId === null) {
      this.lastSent = this.source.latestSeq();
      this.write(`: connected ${this.lastSent}\n\n`);
    } else {
      await this.replay(this.request.lastEventId);
      this.write(`: connected ${this.lastSent}\n\n`);
    }
    this.replaying = false;
    for (const event of this.pending.splice(0)) this.send(event);
  }

  private async replay(from: number): Promise<void> {
    const latest = this.source.latestSeq();
    const earliest = this.source.earliestSeq() ?? latest + 1;
    if (from < earliest - 1 || from > latest) {
      this.lastSent = latest;
      this.write(this.format.resync(earliest, latest));
      return;
    }
    this.lastSent = from;
    for (;;) {
      const page = this.source.listAfter(this.lastSent, this.settings.replayPageSize);
      for (const event of page) this.send(event);
      if (page.length < this.settings.replayPageSize || this.closed) return;
      await this.drained();
    }
  }

  private drained(): Promise<void> {
    if (this.res.writableLength < this.settings.maxBufferedBytes / 2) return new Promise((resolve) => setImmediate(resolve));
    return new Promise((resolve) => {
      this.res.once("drain", resolve);
      this.res.once("close", resolve);
    });
  }

  private onLive(event: E): void {
    if (this.replaying) this.pending.push(event);
    else this.send(event);
  }

  // Ohne Lücke und ohne Doppel: nur seq > zuletzt gesendet, sichtbar oder nicht.
  private send(event: E): void {
    const seq = this.format.seqOf(event);
    if (seq <= this.lastSent) return;
    this.lastSent = seq;
    if (this.request.matches(event)) this.write(this.format.render(event));
  }

  // Rückdruck: nie unbegrenzt puffern; über der Grenze endet die Verbindung
  // (der Client verbindet mit Last-Event-ID neu).
  private write(text: string): void {
    if (this.closed) return;
    if (this.res.writableLength > this.settings.maxBufferedBytes) {
      this.close();
      return;
    }
    this.res.write(text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.unsubscribe();
    if (!this.res.writableEnded) this.res.end();
    this.onClosed();
  }
}

export class EventStreamHub<E> {
  private readonly open = new Set<Connection<E>>();
  private readonly perActor = new Map<string, number>();
  private readonly connects = new Map<string, number[]>();
  private readonly reported = new Map<string, number>();

  constructor(
    private readonly settings: EventStreamSettings,
    private readonly source: StreamSource<E>,
    private readonly format: StreamFormat<E>,
    private readonly now: () => number = Date.now,
  ) {}

  // Grenzen je Akteur und gesamt, Neuverbindungen je Minute. Eine abgewiesene
  // Verbindung meldet sich höchstens alle 10 Minuten je Akteur (report).
  admit(actorKey: string): Admission {
    const at = this.now();
    const recent = (this.connects.get(actorKey) ?? []).filter((time) => at - time < RATE_WINDOW_MS);
    this.connects.set(actorKey, recent);
    const full = (this.perActor.get(actorKey) ?? 0) >= this.settings.maxPerActor || this.open.size >= this.settings.maxTotal;
    if (full || recent.length >= this.settings.connectsPerMinute) return { ok: false, report: this.shouldReport(actorKey, at) };
    recent.push(at);
    return { ok: true };
  }

  private shouldReport(actorKey: string, at: number): boolean {
    const last = this.reported.get(actorKey);
    if (last !== undefined && at - last < LIMIT_REPORT_MS) return false;
    this.reported.set(actorKey, at);
    return true;
  }

  async stream(res: ServerResponse, request: StreamRequest<E>): Promise<void> {
    const connection: Connection<E> = new Connection(res, request, this.source, this.format, this.settings, () => {
      this.open.delete(connection);
      const left = (this.perActor.get(request.actorKey) ?? 1) - 1;
      if (left > 0) this.perActor.set(request.actorKey, left);
      else this.perActor.delete(request.actorKey);
    });
    this.open.add(connection);
    this.perActor.set(request.actorKey, (this.perActor.get(request.actorKey) ?? 0) + 1);
    await connection.start();
  }

  closeAll(): void {
    for (const connection of [...this.open]) connection.close();
  }

  get size(): number {
    return this.open.size;
  }

  countFor(actorKey: string): number {
    return this.perActor.get(actorKey) ?? 0;
  }
}
