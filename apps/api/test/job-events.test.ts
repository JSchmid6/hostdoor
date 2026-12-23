import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { JobRecord } from "@wireguard-ops-cockpit/domain";
import { EVENT_STREAM_DEFAULTS } from "../src/config.js";
import { CockpitDatabase } from "../src/db.js";
import { EXPLANATION_MAX, deriveArten, eventMatcher, parseEventFilter, shortExplanation, type StoredJobEvent } from "../src/job-events.js";

// Ereignisjournal (Karte t_7bde8a77): Arten-Tabelle wie kanban-wache/cockpit_ereignisse.py,
// Schreiben nur in createJob/updateJob, nur eingeschaltet, nie Plan/Intent/Befunde.

describe("deriveArten: one test per row of the event channel table (cockpit_ereignisse.py ableiten)", () => {
  it.each([
    ["blocked_user_approval", "pending", ["freigabe_erteilt"]],
    ["blocked_user_approval", "queued", ["freigabe_erteilt"]],
    ["blocked_user_approval", "running", ["freigabe_erteilt"]],
  ])("%s → %s = freigabe_erteilt", (from, to, arten) => {
    expect(deriveArten(from, to)).toEqual(arten);
  });

  it("blocked_user_approval → completed = freigabe_erteilt + job_fertig", () => {
    expect(deriveArten("blocked_user_approval", "completed")).toEqual(["freigabe_erteilt", "job_fertig"]);
  });

  it.each(["rejected", "denied", "withdrawn", "cancelled", "canceled"])("* → %s = freigabe_abgelehnt", (to) => {
    expect(deriveArten("running", to)).toEqual(["freigabe_abgelehnt"]);
    expect(deriveArten("blocked_user_approval", to)).toEqual(["freigabe_abgelehnt"]);
  });

  it("* → expired, or the approval deadline passed while waiting = freigabe_abgelaufen", () => {
    expect(deriveArten("blocked_user_approval", "expired")).toEqual(["freigabe_abgelaufen"]);
    expect(deriveArten("blocked_user_approval", "blocked_user_approval", true)).toEqual(["freigabe_abgelaufen"]);
    expect(deriveArten("running", "blocked_user_approval", true)).toEqual(["freigabe_abgelaufen"]);
  });

  it("* → completed = job_fertig", () => {
    expect(deriveArten("running", "completed")).toEqual(["job_fertig"]);
    expect(deriveArten(null, "completed")).toEqual(["job_fertig"]);
  });

  it.each(["failed", "failed_execution", "failed_verification"])("* → %s = job_gescheitert", (to) => {
    expect(deriveArten("running", to)).toEqual(["job_gescheitert"]);
  });

  it.each(["pending", "queued", "running", "pending_approval", "blocked_user_approval"])("progress → %s = no kind (event still sent)", (to) => {
    expect(deriveArten(null, to)).toEqual([]);
  });

  it("* (also the first state seen) → blocked_plan_review = abstimmung_wartet; staying there = no kind", () => {
    expect(deriveArten("running", "blocked_plan_review")).toEqual(["abstimmung_wartet"]);
    expect(deriveArten(null, "blocked_plan_review")).toEqual(["abstimmung_wartet"]);
    expect(deriveArten("blocked_plan_review", "blocked_plan_review")).toEqual([]);
    expect(deriveArten("blocked_plan_review", "blocked_plan_review", true)).toEqual([]);
  });

  it("blocked_plan_review → withdrawn (nachschaerfen/so_nicht/deadline) = freigabe_abgelehnt; → running = progress", () => {
    expect(deriveArten("blocked_plan_review", "withdrawn")).toEqual(["freigabe_abgelehnt"]);
    expect(deriveArten("blocked_plan_review", "running")).toEqual([]);
  });

  it.each(["blocked_policy", "blocked_prerequisite", "blocked_runner_busy", "rollback_completed", "mystery"])("* → %s (not in the table) = unbekannt", (to) => {
    expect(deriveArten("running", to)).toEqual(["unbekannt"]);
  });

  it("same status without a passed deadline = no kind", () => {
    expect(deriveArten("running", "running")).toEqual([]);
  });
});

describe("job event journal", () => {
  let database: CockpitDatabase;
  let sessionId: string;
  let ownerId: string;

  beforeEach(() => {
    database = new CockpitDatabase(":memory:");
    database.initialize();
    ownerId = database.createUser("hermes-automation", "unusable-random-password", "automation").id;
    sessionId = database.upsertSession({ name: "hermes-rb", ownerId, tmuxSessionName: "cockpit-hermes-rb", tmuxBackend: "disabled", terminalUrl: null }).id;
  });

  afterEach(() => database.close());

  function enable(settings = EVENT_STREAM_DEFAULTS) {
    database.jobEvents.enable({
      instance: "vps", settings,
      operatorLink: (job) => job.status === "blocked_user_approval" ? `https://cockpit.example/#karte-job-${job.id}` : null,
      ownerOf: (jobId) => database.getJobOwnerId(jobId),
      waitingJobs: () => database.listJobsByStatus("hermes-change", "blocked_user_approval"),
    });
  }

  function create(output: Record<string, unknown> = {}): JobRecord {
    return database.createJob({ sessionId, kind: "runbook", subjectId: "hermes-change", status: "running", requiresApproval: false,
      output: { explanation: { phase: "queued", intent: "x", reason: "Change job accepted." }, request: { operation: "t_7bde8a77" }, ...output } });
  }

  function update(job: JobRecord, status: JobRecord["status"], phase: string, extra: Record<string, unknown> = {}): JobRecord {
    return database.updateJob(job.id, { status, output: { ...job.output, ...extra, explanation: { phase, intent: "x", reason: `Now ${status}.` } } });
  }

  it("writes nothing while switched off (COCKPIT_EVENTS_SSE=off)", () => {
    const job = create();
    update(job, "completed", "finished");
    expect(database.jobEvents.latestSeq()).toBe(0);
    expect(database.jobEvents.listAfter(0, 10)).toEqual([]);
  });

  it("journals created and every status or phase change, nothing for an unchanged status and phase", () => {
    enable();
    const job = create();
    update(job, "running", "planning");
    update(job, "running", "planning");
    update(job, "blocked_user_approval", "finished", { envelope: { planHash: "a".repeat(64), expiresAt: "2099-01-01T00:00:00.000Z" } });
    const events = database.jobEvents.listAfter(0, 10).map((stored) => stored.event);
    expect(events.map((event) => [event.status.from, event.status.to, event.phase])).toEqual([
      [null, "running", "queued"], ["running", "running", "planning"], ["running", "blocked_user_approval", "finished"],
    ]);
    expect(events.map((event) => event.id)).toEqual([1, 2, 3]);
    expect(events[2]).toMatchObject({
      version: "cockpit-event/v1", instance: "vps", job: job.id, operation: "t_7bde8a77", arten: [],
      operatorLink: `https://cockpit.example/#karte-job-${job.id}`, planHash: "a".repeat(64), erklaerung: "Now blocked_user_approval.",
    });
    expect(events[0]!.operatorLink).toBeNull();
    expect(database.jobEvents.listAfter(0, 10)[0]!.ownerId).toBe(ownerId);
  });

  it("a failing journal write never fails the job write", () => {
    enable();
    const job = create();
    (database as unknown as { database: { exec(sql: string): void } }).database.exec("DROP TABLE job_events");
    expect(() => update(job, "completed", "finished")).not.toThrow();
    expect(database.getJob(job.id)?.status).toBe("completed");
  });

  it("freigabe_abgelaufen without a status change: exactly one event per passed deadline", () => {
    enable();
    const job = update(create(), "blocked_user_approval", "finished", { envelope: { expiresAt: "2026-12-22T10:00:00.000Z" } });
    const before = database.jobEvents.latestSeq();
    expect(database.jobEvents.recordExpiredApprovals(Date.parse("2026-12-22T09:59:00.000Z"))).toEqual([]);
    const first = database.jobEvents.recordExpiredApprovals(Date.parse("2026-12-22T10:00:30.000Z"));
    expect(first.map((stored) => [stored.event.status.from, stored.event.status.to, stored.event.arten])).toEqual([
      ["blocked_user_approval", "blocked_user_approval", ["freigabe_abgelaufen"]],
    ]);
    expect(database.jobEvents.recordExpiredApprovals(Date.parse("2026-12-22T10:01:00.000Z"))).toEqual([]);
    expect(database.jobEvents.recordExpiredApprovals(Date.parse("2026-12-23T10:01:00.000Z"))).toEqual([]);
    expect(database.jobEvents.latestSeq()).toBe(before + 1);
    // Reaktiviert (neue Frist, gleicher Status) und wieder abgelaufen: ein neues Ereignis.
    const renewed = new Date(Date.now() + 60_000).toISOString();
    database.updateJob(job.id, { status: "blocked_user_approval", output: { ...database.getJob(job.id)!.output, envelope: { expiresAt: renewed } } });
    expect(database.jobEvents.recordExpiredApprovals(Date.now())).toEqual([]);
    expect(database.jobEvents.recordExpiredApprovals(Date.now() + 120_000)).toHaveLength(1);
    expect(database.jobEvents.recordExpiredApprovals(Date.now() + 180_000)).toEqual([]);
  });

  it("keeps at most the configured rows and days", () => {
    enable({ ...EVENT_STREAM_DEFAULTS, retentionRows: 3, pruneEvery: 2 });
    const job = create();
    for (const phase of ["a", "b", "c", "d", "e", "f"]) update(job, "running", phase);
    const seqs = database.jobEvents.listAfter(0, 100).map((stored) => stored.event.id);
    expect(seqs.length).toBeLessThanOrEqual(4);
    expect(seqs[seqs.length - 1]).toBe(7);
    expect(database.jobEvents.latestSeq()).toBe(7);
    expect(database.jobEvents.earliestSeq()).toBe(seqs[0]);
  });

  it("explanation: first sentence, without the listing behind a colon, redacted, at most 240 characters", () => {
    const job = (reason: string) => ({ output: { explanation: { reason } } }) as unknown as JobRecord;
    expect(shortExplanation(job("The doorkeeper found 2 evidenced finding(s): S2:L3 secret-title; S3:L1 other. More."))).toBe("The doorkeeper found 2 evidenced finding(s).");
    expect(shortExplanation(job("Key sk-ant-abcdefghijklmnopqrstuvwxyz0123 leaked. Second."))).toBe("Key [REDACTED:CLAUDE_LOGIN] leaked.");
    expect(shortExplanation(job(`${"x".repeat(500)}.`)).length).toBe(EXPLANATION_MAX);
    expect(shortExplanation({ output: null } as unknown as JobRecord)).toBe("");
  });
});

describe("event filter", () => {
  const uuid = "0b6e2f1c-3d4a-4b5c-8d9e-0f1a2b3c4d5e";

  it("parses comma separated and repeated values", () => {
    expect(parseEventFilter({ job: `${uuid}`, operation: ["t_1,t_2", "t_3"], status: "completed", art: "job_fertig,freigabe_erteilt" })).toEqual({
      filter: { job: [uuid], operation: ["t_1", "t_2", "t_3"], status: ["completed"], art: ["job_fertig", "freigabe_erteilt"] },
    });
  });

  it("accepts the kind abstimmung_wartet as art filter (values are trimmed)", () => {
    expect(parseEventFilter({ art: " abstimmung_wartet " })).toEqual({ filter: { job: [], operation: [], status: [], art: ["abstimmung_wartet"] } });
  });

  it.each([["job", "not-a-uuid"], ["operation", "-bad"], ["status", "Completed!"], ["art", "job_done"]])("invalid %s → names the field", (field, value) => {
    expect(parseEventFilter({ [field]: value })).toEqual({ field });
  });

  it("matches the owner unless admin, and every given field", () => {
    const stored: StoredJobEvent = { ownerId: "james", event: {
      version: "cockpit-event/v1", id: 1, instance: null, job: uuid, operation: "t_1", status: { from: "running", to: "completed" },
      phase: "finished", arten: ["job_fertig"], at: "2026-12-22T00:00:00.000Z", erklaerung: "", operatorLink: null, planHash: null,
    } };
    const none = { job: [], operation: [], status: [], art: [] };
    expect(eventMatcher(none, { id: "james", role: "automation" })(stored)).toBe(true);
    expect(eventMatcher(none, { id: "other", role: "automation" })(stored)).toBe(false);
    expect(eventMatcher(none, { id: "admin", role: "admin" })(stored)).toBe(true);
    expect(eventMatcher({ ...none, art: ["job_gescheitert"] }, { id: "james", role: "automation" })(stored)).toBe(false);
    expect(eventMatcher({ ...none, status: ["completed"], operation: ["t_1"], job: [uuid] }, { id: "james", role: "automation" })(stored)).toBe(true);
  });
});
