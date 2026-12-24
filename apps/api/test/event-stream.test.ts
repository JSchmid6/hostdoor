import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { JobRecord } from "@wireguard-ops-cockpit/domain";
import { createApp } from "../src/app.js";
import { EVENT_STREAM_DEFAULTS, type AppConfig, type EventStreamSettings } from "../src/config.js";
import { CockpitDatabase } from "../src/db.js";
import { EventStreamHub } from "../src/event-stream.js";
import { JOB_EVENT_FORMAT, eventMatcher } from "../src/job-events.js";

// Ereignisstrom GET /api/hermes/events (Karte t_7bde8a77): echte Verbindungen
// (app.listen auf Port 0, fetch mit AbortController), nicht nur inject.

type TestApp = Awaited<ReturnType<typeof createApp>>;
const cleanups: Array<() => Promise<void> | void> = [];
const SCOPE = "GET /api/hermes/events";

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function config(dbPath: string, sse: boolean, settings: Partial<EventStreamSettings> = {}): AppConfig {
  return {
    apiHost: "127.0.0.1", apiPort: 0, dbPath, adminUsername: "admin", adminPassword: "test-password",
    sessionTtlHours: 12, cookieSecure: false, tmuxMode: "disabled", ttydBaseUrl: null,
    terminalSigningSecret: "test-terminal-secret", executionEnvelopeSecret: "test-envelope-secret",
    repoRoot: process.cwd(), plannerRuntime: "demo-local", copilotExecutable: "copilot", copilotModel: null,
    opencodeExecutable: "opencode", opencodeModel: null, safetyOpencodeModel: null, requireModelDiversity: false,
    approvalTtlMinutes: 30, maxFailedChangesPerHour: 3, agentBrokerSocket: null, executorBrokerSocket: null,
    executorBrokerSecret: null, nodeEnv: "development", webUrl: "https://cockpit.example", instanceRole: "lab0",
    eventsSse: sse, eventStream: { ...EVENT_STREAM_DEFAULTS, heartbeatMs: 60_000, ...settings },
  };
}

async function setup(options: { sse?: boolean; settings?: Partial<EventStreamSettings> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "event-stream-"));
  const database = new CockpitDatabase(path.join(dir, "cockpit.sqlite"));
  const app = await createApp({ config: config(path.join(dir, "cockpit.sqlite"), options.sse ?? true, options.settings), database });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await app.close(); } };
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(close);
  const admin = database.authenticateUser("admin", "test-password")!;
  const james = database.createUser("hermes-automation", "unusable-random-password", "automation");
  const other = database.createUser("other-automation", "unusable-random-password", "automation");
  const tokens = {
    james: database.rotateApiToken(james.id, "hermes", [SCOPE, "GET /api/hermes/jobs/:jobId"]),
    other: database.rotateApiToken(other.id, "other", [SCOPE]),
  };
  const unscoped = database.rotateApiToken(database.createUser("unscoped", "unusable-random-password", "automation").id, "x", ["GET /api/hermes/jobs/:jobId"]);
  const sessions = {
    james: database.upsertSession({ name: "hermes-rb", ownerId: james.id, tmuxSessionName: "cockpit-hermes-rb", tmuxBackend: "disabled", terminalUrl: null }).id,
    other: database.upsertSession({ name: "other-rb", ownerId: other.id, tmuxSessionName: "cockpit-other-rb", tmuxBackend: "disabled", terminalUrl: null }).id,
  };
  const create = (owner: keyof typeof sessions, operation = "t_7bde8a77", extra: Record<string, unknown> = {}) => database.createJob({
    sessionId: sessions[owner], kind: "runbook", subjectId: "hermes-change", status: "running", requiresApproval: false,
    output: { explanation: { phase: "queued", intent: "Pakete aktualisieren.", reason: "Change job accepted." }, request: { operation }, ...extra },
  });
  const move = (job: JobRecord, status: JobRecord["status"], phase = "finished", extra: Record<string, unknown> = {}) => database.updateJob(job.id, {
    status, output: { ...database.getJob(job.id)!.output, ...extra, explanation: { phase, intent: "Pakete aktualisieren.", reason: `Job is ${status}.` } },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    app, database, base, close, create, move, james, other,
    auth: {
      james: { authorization: `Bearer ${tokens.james}` },
      other: { authorization: `Bearer ${tokens.other}` },
      unscoped: { authorization: `Bearer ${unscoped}` },
      admin: { cookie: `cockpit_session=${database.issueAuthSession(admin.id, 1)}` },
    },
  };
}

interface SseMessage { id: string | null; event: string | null; data: string | null; comment: string | null; retry: string | null }

function parseSse(text: string): SseMessage[] {
  return text.split("\n\n").filter((block) => block.trim()).map((block) => {
    const message: SseMessage = { id: null, event: null, data: null, comment: null, retry: null };
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) message.comment = line.slice(1).trim();
      else {
        const [field, ...rest] = line.split(": ");
        if (field === "id" || field === "event" || field === "data" || field === "retry") message[field] = rest.join(": ");
      }
    }
    return message;
  });
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function openStream(base: string, query: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/hermes/events${query}`, { headers, signal: controller.signal });
  let text = "";
  let ended = false;
  if (response.status === 200) {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
        }
      } catch { /* abgebrochen */ }
      ended = true;
    })();
  }
  cleanups.push(() => controller.abort());
  const jobEvents = () => parseSse(text).filter((message) => message.event === "job").map((message) => ({ id: Number(message.id), body: JSON.parse(message.data!) }));
  return {
    response, abort: () => controller.abort(), text: () => text, ended: () => ended, messages: () => parseSse(text), jobEvents,
    connected: () => until(() => /: connected \d+/.test(text) || /event: (job|resync)/.test(text)),
  };
}

describe("GET /api/hermes/events: auth, switch, validation", { timeout: 20_000 }, () => {
  it("401 without token, 403 for a token without the scope, 503 when switched off and nothing journaled", async () => {
    const off = await setup({ sse: false });
    expect((await off.app.inject({ method: "GET", url: "/api/hermes/events" })).statusCode).toBe(401);
    const forbidden = await off.app.inject({ method: "GET", url: "/api/hermes/events", headers: off.auth.unscoped });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ message: "API token is not authorized for this endpoint" });
    const disabled = await off.app.inject({ method: "GET", url: "/api/hermes/events?job=nonsense", headers: off.auth.james });
    expect(disabled.statusCode).toBe(503);
    expect(disabled.json()).toEqual({ message: "event stream disabled on this instance" });
    const job = off.create("james");
    off.move(job, "completed");
    expect(off.database.jobEvents.latestSeq()).toBe(0);
    // Polling bleibt unverändert.
    const polled = await off.app.inject({ method: "GET", url: `/api/hermes/jobs/${job.id}`, headers: off.auth.james });
    expect(polled.json().job.status).toBe("completed");
  });

  it.each([
    ["job=not-a-uuid", "job"], ["operation=-x", "operation"], ["status=Bad!", "status"], ["art=job_done", "art"],
    ["art=job_fertig&art=nope", "art"], ["lastEventId=abc", "lastEventId"],
  ])("invalid filter %s → 400 naming %s", async (query, field) => {
    const on = await setup();
    const response = await on.app.inject({ method: "GET", url: `/api/hermes/events?${query}`, headers: on.auth.james });
    expect(response.statusCode).toBe(400);
    expect(response.json().field).toBe(field);
  });
});

describe("GET /api/hermes/events: real streams", { timeout: 20_000 }, () => {
  it("delivers status changes of several jobs in seq order with matching id: lines and the stream headers", async () => {
    const on = await setup();
    const stream = await openStream(on.base, "", on.auth.james);
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(stream.response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(stream.response.headers.get("x-accel-buffering")).toBe("no");
    expect(stream.response.headers.get("content-encoding")).toBeNull();
    await stream.connected();
    expect(stream.text().startsWith("retry: 3000\n\n")).toBe(true);
    const first = on.create("james", "t_one");
    const second = on.create("james", "t_two");
    on.move(first, "blocked_user_approval");
    on.move(second, "failed_execution");
    on.move(first, "running", "executing");
    on.move(first, "completed");
    await until(() => stream.jobEvents().length === 6);
    const events = stream.jobEvents();
    const ids = events.map((event) => event.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(6);
    for (const event of events) expect(event.body.id).toBe(event.id);
    expect(events.map((event) => [event.body.job === first.id ? "first" : "second", event.body.status.to, event.body.arten])).toEqual([
      ["first", "running", []], ["second", "running", []], ["first", "blocked_user_approval", []],
      ["second", "failed_execution", ["job_gescheitert"]], ["first", "running", ["freigabe_erteilt"]], ["first", "completed", ["job_fertig"]],
    ]);
    expect(events[2]!.body).toMatchObject({ version: "cockpit-event/v1", instance: "lab0", operation: "t_one", operatorLink: `https://cockpit.example/#karte-job-${first.id}` });
  });

  it("without Last-Event-ID: no replay of the past, a connected comment with the current seq", async () => {
    const on = await setup();
    on.move(on.create("james"), "completed");
    const stream = await openStream(on.base, "", on.auth.james);
    await stream.connected();
    expect(stream.text()).toContain(`: connected ${on.database.jobEvents.latestSeq()}`);
    expect(stream.jobEvents()).toEqual([]);
  });

  it("Last-Event-ID: replays everything after it before live, no gap, no duplicate; query lastEventId too", async () => {
    const on = await setup();
    const job = on.create("james");
    for (const phase of ["a", "b", "c", "d"]) on.move(job, "running", phase);
    const stream = await openStream(on.base, "", { ...on.auth.james, "last-event-id": "2" });
    await until(() => stream.jobEvents().length === 3);
    on.move(job, "completed");
    await until(() => stream.jobEvents().length === 4);
    expect(stream.jobEvents().map((event) => event.id)).toEqual([3, 4, 5, 6]);
    const byQuery = await openStream(on.base, "?lastEventId=5", on.auth.james);
    await until(() => byQuery.jobEvents().length === 1);
    expect(byQuery.jobEvents().map((event) => event.id)).toEqual([6]);
  });

  it("a too old Last-Event-ID gets resync first, then live", async () => {
    const on = await setup({ settings: { retentionRows: 2, pruneEvery: 1 } });
    const job = on.create("james");
    for (const phase of ["a", "b", "c", "d", "e"]) on.move(job, "running", phase);
    const earliest = on.database.jobEvents.earliestSeq()!;
    expect(earliest).toBeGreaterThan(2);
    const stream = await openStream(on.base, "", { ...on.auth.james, "last-event-id": "1" });
    await stream.connected();
    const resync = stream.messages().find((message) => message.event === "resync")!;
    expect(JSON.parse(resync.data!)).toEqual({ version: "cockpit-event/v1", kind: "resync", earliestId: earliest });
    expect(Number(resync.id)).toBe(on.database.jobEvents.latestSeq());
    expect(stream.jobEvents()).toEqual([]);
    on.move(job, "completed");
    await until(() => stream.jobEvents().length === 1);
  });

  it("filters job, operation, status and art on replay and live alike", async () => {
    const on = await setup();
    const one = on.create("james", "t_one");
    const two = on.create("james", "t_two");
    on.move(one, "failed_execution");
    on.move(two, "completed");
    const cases: Array<[string, (body: { job: string; operation: string; status: { to: string }; arten: string[] }) => boolean]> = [
      [`?job=${one.id}`, (body) => body.job === one.id],
      ["?operation=t_two", (body) => body.operation === "t_two"],
      ["?status=completed,failed_execution", (body) => ["completed", "failed_execution"].includes(body.status.to)],
      ["?art=job_fertig&art=freigabe_abgelehnt", (body) => body.arten.includes("job_fertig") || body.arten.includes("freigabe_abgelehnt")],
    ];
    const streams = await Promise.all(cases.map(([query]) => openStream(on.base, query, { ...on.auth.james, "last-event-id": "0" })));
    await Promise.all(streams.map((stream) => until(() => stream.jobEvents().length > 0)));
    const live = on.create("james", "t_two");
    on.move(live, "rejected");
    on.move(one, "completed");
    const all = on.database.jobEvents.listAfter(0, 100).map((stored) => stored.event);
    for (const [index, [, wanted]] of cases.entries()) {
      const expected = all.filter((event) => wanted(event as never)).map((event) => event.id);
      await until(() => streams[index]!.jobEvents().length === expected.length);
      expect(streams[index]!.jobEvents().map((event) => event.id)).toEqual(expected);
    }
  });

  it("owner filter: another actor's job stays invisible, also when filtering on its id and operation; admin sees all", async () => {
    const on = await setup();
    const foreign = on.create("other", "t_foreign");
    const james = await openStream(on.base, `?job=${foreign.id}&operation=t_foreign`, { ...on.auth.james, "last-event-id": "0" });
    const jamesAll = await openStream(on.base, "", on.auth.james);
    const admin = await openStream(on.base, "", { ...on.auth.admin, "last-event-id": "0" });
    await Promise.all([james.connected(), jamesAll.connected(), admin.connected()]);
    on.move(foreign, "completed");
    const own = on.create("james");
    await until(() => admin.jobEvents().length === 3 && jamesAll.jobEvents().length === 1);
    expect(jamesAll.jobEvents()[0]!.body.job).toBe(own.id);
    expect(james.jobEvents()).toEqual([]);
    expect(james.text()).not.toContain(foreign.id);
    expect(jamesAll.text()).not.toContain(foreign.id);
  });

  it("never carries plan, intent, evidence, manifest, decision card or finding texts; erklaerung ≤ 240; planHash only a hash", async () => {
    const on = await setup();
    const marker = "GEHEIM-MARKER-7bde8a77";
    const stream = await openStream(on.base, "", on.auth.james);
    await stream.connected();
    const job = on.create("james", "t_probe", { evidence: [`${marker} evidence`] });
    on.database.updateJob(job.id, { status: "blocked_user_approval", output: {
      ...job.output,
      plan: `${marker} plan ${"p".repeat(5000)}`, manifest: { steps: [{ run: `echo ${marker}` }] },
      decisionCard: { was: `${marker} card` }, hostRunReview: { findings: [{ title: `${marker} finding` }] },
      envelope: { planHash: "b".repeat(64), expiresAt: "2099-01-01T00:00:00.000Z", plan: `${marker}` },
      explanation: { phase: "finished", intent: `${marker} intent`, evidence: [marker],
        reason: `The doorkeeper found 1 evidenced finding(s): S1:L1 ${marker} title ${"r".repeat(600)}. ${marker} second sentence.` },
    } });
    await until(() => stream.jobEvents().length === 2);
    expect(stream.text()).not.toContain(marker);
    const waiting = stream.jobEvents()[1]!.body;
    expect(waiting.erklaerung).toBe("The doorkeeper found 1 evidenced finding(s).");
    expect(waiting.planHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(waiting).sort()).toEqual(["arten", "at", "erklaerung", "id", "instance", "job", "operation", "operatorLink", "phase", "planHash", "status", "version"]);
    on.move(job, "running", `${"x".repeat(300)}`);
    await until(() => stream.jobEvents().length === 3);
    for (const event of stream.jobEvents()) expect(event.body.erklaerung.length).toBeLessThanOrEqual(240);
  });

  it("?art=abstimmung_wartet: 200, the plan review arrives once with its kind, staying there adds none", async () => {
    const on = await setup();
    const stream = await openStream(on.base, "?art=abstimmung_wartet", on.auth.james);
    await stream.connected();
    const job = on.create("james", "t_plan");
    on.move(job, "blocked_plan_review");
    await until(() => stream.jobEvents().length === 1);
    on.move(job, "blocked_plan_review", "reviewing");
    on.move(job, "withdrawn");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stream.jobEvents()).toHaveLength(1);
    expect(stream.jobEvents()[0]!.body.arten).toEqual(["abstimmung_wartet"]);
    expect(stream.jobEvents()[0]!.body.status.to).toBe("blocked_plan_review");
  });

  it("freigabe_abgelaufen: a passed deadline gives exactly one event", async () => {
    const on = await setup({ settings: { expiryCheckMs: 20 } });
    const stream = await openStream(on.base, "?art=freigabe_abgelaufen", on.auth.james);
    await stream.connected();
    on.move(on.create("james"), "blocked_user_approval", "finished", { envelope: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
    await until(() => stream.jobEvents().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(stream.jobEvents()).toHaveLength(1);
    expect(stream.jobEvents()[0]!.body.status).toEqual({ from: "blocked_user_approval", to: "blocked_user_approval" });
  });

  it("heartbeat comment in the configured interval", async () => {
    const on = await setup({ settings: { heartbeatMs: 30 } });
    const stream = await openStream(on.base, "", on.auth.james);
    await until(() => (stream.text().match(/: hb \d{4}-\d\d-\d\dT/g) ?? []).length >= 2);
  });

  it("client abort: connection count, subscription and timers are gone; server stop closes the streams", async () => {
    // Heartbeat- und Lebensdauer-Timer an ihren Fristen erkennen und prüfen, dass jeder wieder gelöscht wird.
    const created: unknown[] = [];
    const cleared = new Set<unknown>();
    const originals = { setInterval: setInterval.bind(globalThis), setTimeout: setTimeout.bind(globalThis), clearTimeout: clearTimeout.bind(globalThis) };
    const spies = [
      vi.spyOn(globalThis, "setInterval").mockImplementation(((original) => (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = original(fn, ms, ...args);
        if (ms === 31) created.push(handle);
        return handle;
      })(originals.setInterval) as typeof setInterval),
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((original) => (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        const handle = original(fn, ms, ...args);
        if (ms === 3_599_999) created.push(handle);
        return handle;
      })(originals.setTimeout) as typeof setTimeout),
      vi.spyOn(globalThis, "clearTimeout").mockImplementation(((original) => (handle?: unknown) => {
        cleared.add(handle);
        original(handle as NodeJS.Timeout);
      })(originals.clearTimeout) as typeof clearTimeout),
    ];
    cleanups.push(() => spies.forEach((spy) => spy.mockRestore()));
    const on = await setup({ settings: { heartbeatMs: 31, maxLifetimeMs: 3_599_999 } });
    const streams = await Promise.all([openStream(on.base, "", on.auth.james), openStream(on.base, "", on.auth.james)]);
    await Promise.all(streams.map((stream) => stream.connected()));
    expect(on.database.jobEvents.listenerCount).toBe(2);
    expect(created).toHaveLength(4);
    streams[0]!.abort();
    await until(() => on.database.jobEvents.listenerCount === 1);
    await until(() => created.filter((handle) => cleared.has(handle)).length === 2);
    await on.close();
    await until(() => streams[1]!.ended());
    expect(on.database.jobEvents.listenerCount).toBe(0);
    expect(created.every((handle) => cleared.has(handle))).toBe(true);
  });

  it("limits: the fifth stream of an actor gets 429 with Retry-After, the total cap and the connect rate too; one audit", async () => {
    const on = await setup({ settings: { maxTotal: 6, connectsPerMinute: 30 } });
    const four = await Promise.all([1, 2, 3, 4].map(() => openStream(on.base, "", on.auth.james)));
    await Promise.all(four.map((stream) => stream.connected()));
    const fifth = await openStream(on.base, "", on.auth.james);
    expect(fifth.response.status).toBe(429);
    expect(fifth.response.headers.get("retry-after")).toBe("5");
    expect(await fifth.response.json()).toEqual({ message: "too many event streams" });
    expect((await openStream(on.base, "", on.auth.james)).response.status).toBe(429);
    const audits = on.database.listAudits(50).filter((audit) => audit.action === "hermes.events.limit");
    expect(audits).toHaveLength(1);
    const others = await Promise.all([1, 2].map(() => openStream(on.base, "", on.auth.other)));
    expect(others.map((stream) => stream.response.status)).toEqual([200, 200]);
    expect((await openStream(on.base, "", on.auth.admin)).response.status).toBe(429);

    const rated = await setup({ settings: { connectsPerMinute: 2 } });
    for (const _ of [1, 2]) {
      const stream = await openStream(rated.base, "", rated.auth.james);
      await stream.connected();
      stream.abort();
    }
    expect((await openStream(rated.base, "", rated.auth.james)).response.status).toBe(429);
  });
});

describe("EventStreamHub: replay meets live", { timeout: 20_000 }, () => {
  it("an event published during the replay is neither lost nor sent twice", async () => {
    const database = new CockpitDatabase(":memory:");
    database.initialize();
    cleanups.push(() => database.close());
    const owner = database.createUser("hermes-automation", "unusable-random-password", "automation");
    const sessionId = database.upsertSession({ name: "s", ownerId: owner.id, tmuxSessionName: "s", tmuxBackend: "disabled", terminalUrl: null }).id;
    database.jobEvents.enable({ instance: null, operatorLink: () => null, ownerOf: (id) => database.getJobOwnerId(id), waitingJobs: () => [] });
    const job = database.createJob({ sessionId, kind: "runbook", subjectId: "hermes-change", status: "running", requiresApproval: false, output: {} });
    for (const phase of ["a", "b", "c", "d", "e"]) database.updateJob(job.id, { status: "running", output: { explanation: { phase } } });
    let injected = false;
    const source = {
      latestSeq: () => database.jobEvents.latestSeq(),
      earliestSeq: () => database.jobEvents.earliestSeq(),
      subscribe: (listener: Parameters<typeof database.jobEvents.subscribe>[0]) => database.jobEvents.subscribe(listener),
      listAfter: (seq: number, limit: number) => {
        const page = database.jobEvents.listAfter(seq, limit);
        if (!injected) {
          injected = true;
          database.updateJob(job.id, { status: "completed", output: { explanation: { phase: "finished" } } });
        }
        return page;
      },
    };
    const hub = new EventStreamHub({ ...EVENT_STREAM_DEFAULTS, replayPageSize: 2 }, source, JOB_EVENT_FORMAT);
    const server = http.createServer((_req, res) => {
      void hub.stream(res, { actorKey: owner.id, lastEventId: 1, matches: eventMatcher({ job: [], operation: [], status: [], art: [] }, owner) });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { hub.closeAll(); server.close(() => resolve()); }));
    const stream = await openStream(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "", {});
    await until(() => stream.jobEvents().length === 6);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stream.jobEvents().map((event) => event.id)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(stream.jobEvents()[5]!.body.arten).toEqual(["job_fertig"]);
    expect(hub.size).toBe(1);
  });
});
