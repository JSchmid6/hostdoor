import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { RETENTION_MARKER } from "../src/borg-retention.js";
import type { AppConfig } from "../src/config.js";
import { CockpitDatabase } from "../src/db.js";
import { createExecutionEnvelope } from "../src/hermes-security.js";
import { approvalCard, cardLink, hermesJobCard, jobFindings, oneSentence, retentionAnomalyCard, sortCards } from "../src/inbox.js";
import { useApiInstanceTimeout } from "./zeitlimit.js";

useApiInstanceTimeout();

// "Wartet auf dich": die Karten lesen nur, was Job und Freigabe gespeichert
// haben; entschieden wird über die bestehenden Wege. Geprüft wird, dass jede
// Entscheidungslage als Karte erscheint, mit Frist und belegten Befunden, und
// dass "Neu bestellen lassen" einen abgelaufenen Job endgültig schließt.

type TestApp = Awaited<ReturnType<typeof createApp>>;
const openApps: TestApp[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (openApps.length) await openApps.pop()!.close();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const NOW = Date.parse("2026-10-02T12:00:00.000Z");

function job(output: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    id: "job-1", sessionId: "s", kind: "runbook", subjectId: "hermes-change", status: "blocked_user_approval",
    requiresApproval: false, approvalId: null, output, createdAt: "2026-10-02T11:50:00.000Z",
    updatedAt: "2026-10-02T11:50:00.000Z", completedAt: null, ...overrides,
  } as Parameters<typeof hermesJobCard>[0];
}

const hostRunOutput = {
  explanation: { intent: "Selbstupdate auf PR #25 einspielen. Danach die Dienste prüfen.", reason: "fallback" },
  policy: { reason: "The doorkeeper found 1 evidenced finding(s): S3:L1 borg repair." },
  envelope: { expiresAt: "2026-10-02T12:20:00.000Z" },
  safety: { details: {
    findings: [
      { title: "borg repair without the operator", class: "X4", where: "S3:L1", code: "cockpit-borg-action repair", path: "a repair can drop archives", severity: "high", evidenced: true },
      { title: "unproven guess", class: "X5", where: "nowhere", code: "", path: "", severity: "low", evidenced: false },
    ],
  } },
  updateReview: { findings: [{ title: "Doorkeeper approves root", guarantee: "G1", file: "apps/api/src/host-run.ts:461", code: "allowed: true", reason: "no operator in the loop", severity: "high", quoteFound: true }] },
};

describe("inbox cards", () => {
  it("cuts the intent to one sentence and builds a direct link", () => {
    expect(oneSentence("Selbstupdate einspielen. Danach prüfen.")).toBe("Selbstupdate einspielen.");
    expect(oneSentence("ohne Satzende\nzweite Zeile")).toBe("ohne Satzende zweite Zeile");
    expect(oneSentence("x".repeat(300))).toHaveLength(200);
    expect(cardLink("job-1", null)).toBe("/#karte-job-1");
    expect(cardLink("job-1", "https://cockpit.example/")).toBe("https://cockpit.example/#karte-job-1");
  });

  it("shows only evidenced doorkeeper findings and the update reviewer", () => {
    const findings = jobFindings(hostRunOutput);
    expect(findings.map((finding) => [finding.source, finding.guarantee, finding.location])).toEqual([
      ["doorkeeper", "X4", "S3:L1"],
      ["update-review", "G1", "apps/api/src/host-run.ts:461"],
    ]);
    expect(findings[0].detail).toContain("a repair can drop archives");
    expect(findings[1].detail).toContain("no operator in the loop");
    expect(jobFindings({})).toEqual([]);
  });

  it("turns a blocked Hermes job into a card with countdown data", () => {
    const card = hermesJobCard(job(hostRunOutput), NOW, null);
    expect(card).toMatchObject({
      id: "job-job-1", kind: "hermes-change", jobId: "job-1",
      title: "Selbstupdate auf PR #25 einspielen.",
      reason: "The doorkeeper found 1 evidenced finding(s): S3:L1 borg repair.",
      expiresAt: "2026-10-02T12:20:00.000Z", expired: false, link: "/#karte-job-job-1",
    });
    // Die ganze Absicht für die Detailansicht, wenn der eine Satz sie nicht trägt.
    expect(card.intent).toBe("Selbstupdate auf PR #25 einspielen. Danach die Dienste prüfen.");
    expect(hermesJobCard(job({ explanation: { intent: "Nur ein Satz." } }), NOW, null).intent).toBeUndefined();
    expect(hermesJobCard(job(hostRunOutput), Date.parse("2026-10-02T12:21:00.000Z"), null).expired).toBe(true);
    // Ohne Envelope gibt es nichts freizugeben.
    const bare = hermesJobCard(job({ explanation: { reason: "why" } }), NOW, null);
    expect(bare).toMatchObject({ kind: "hermes-change", title: "Änderung von James", reason: "why", expiresAt: null, expired: true });
  });

  // Zweitprüfung PR #158, H4 (card t_8410686e): the priority-run block only
  // while the job's current manifest carries force.
  it("shows the force block only when the current manifest carries force", () => {
    const forceContext = { readAt: "2026-10-02T11:49:00.000Z", reason: "hängt", stops: null, note: null, active: [] };
    const forced = { ...hostRunOutput, hostRun: { name: "x", force: { reason: "hängt" } }, forceContext };
    expect(hermesJobCard(job(forced), NOW, null).force).toMatchObject({ reason: "hängt", active: [] });
    for (const hostRun of [{ name: "x" }, { name: "x", force: null }, undefined]) {
      expect(hermesJobCard(job({ ...hostRunOutput, hostRun, forceContext }), NOW, null).force).toBeUndefined();
    }
  });

  it("gives approvals the TTL as deadline and the retention anomaly no deadline", () => {
    const approval = { id: "a1", jobId: "j1", status: "pending", requestedBy: "u", decidedBy: null, reason: "risky", createdAt: "2026-10-02T11:45:00.000Z", decidedAt: null } as Parameters<typeof approvalCard>[0];
    const card = approvalCard(approval, job({ summary: "Restart Apache. Then check." }, { id: "j1", kind: "execution.plan" }), 30, NOW, null);
    expect(card).toMatchObject({ id: "approval-a1", kind: "approval", title: "Restart Apache.", reason: "risky", expiresAt: "2026-10-02T12:15:00.000Z", expired: false, approvalId: "a1" });
    expect(approvalCard(approval, null, 30, NOW, null).title).toBe("Freigabe");
    expect(card.intent).toBe("Restart Apache. Then check.");
    expect(approvalCard(approval, null, 30, NOW, null).intent).toBeUndefined();

    const anomaly = retentionAnomalyCard({ id: "0123456789abcdef", detectedAt: "2026-10-02T04:00:05.000Z", phase: "before-prune", count: 1, missing: [{ id: "a", name: "vmd61162-2026-09-30T00:37:11" }] }, NOW, null);
    expect(anomaly).toMatchObject({ id: "retention-0123456789abcdef", kind: "retention-anomaly", expiresAt: null, expired: false, anomalyId: "0123456789abcdef" });
    expect(anomaly.findings[0].detail).toContain("vmd61162-2026-09-30T00:37:11");
  });

  it("puts the nearest deadline first and expired cards last", () => {
    const at = (id: string, expiresAt: string | null, expired: boolean) => ({ ...hermesJobCard(job(hostRunOutput), NOW, null), id, expiresAt, expired });
    const sorted = sortCards([at("expired", "2026-10-02T11:00:00.000Z", true), at("none", null, false), at("late", "2026-10-02T12:25:00.000Z", false), at("soon", "2026-10-02T12:05:00.000Z", false)]);
    expect(sorted.map((card) => card.id)).toEqual(["soon", "late", "none", "expired"]);
  });
});

function config(dbPath: string): AppConfig {
  return {
    apiHost: "127.0.0.1", apiPort: 3001, dbPath, adminUsername: "admin", adminPassword: "test-password",
    sessionTtlHours: 12, cookieSecure: false, tmuxMode: "disabled", ttydBaseUrl: null,
    terminalSigningSecret: "test-terminal-secret", executionEnvelopeSecret: "test-envelope-secret",
    repoRoot: process.cwd(), plannerRuntime: "demo-local", copilotExecutable: "copilot", copilotModel: null,
    opencodeExecutable: "opencode", opencodeModel: null, safetyOpencodeModel: null, requireModelDiversity: false,
    approvalTtlMinutes: 30, maxFailedChangesPerHour: 3, agentBrokerSocket: null, executorBrokerSocket: null,
    executorBrokerSecret: null, nodeEnv: "development", webUrl: "https://cockpit.example",
  };
}

const anomalyId = "0123456789abcdef";

async function setup(options: { halted?: boolean; approvedAnomaly?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-api-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "cockpit.sqlite");
  const app = await createApp({
    config: config(dbPath),
    bootstrapUsers: [{ username: "hermes-automation", password: "unusable-random-password", role: "automation" }],
    borgRetentionRunner: async (action) => {
      if (action !== "borg.retention.status") return "{}\n";
      return `${RETENTION_MARKER}\n${JSON.stringify({
        version: "cockpit-borg-retention/v1", measuredAt: "2026-10-02T10:00:00.000Z", host: "lab0",
        installed: { service: true, timer: true, passphrase: "ok" }, settings: null, settingsError: null,
        timer: { active: "active", next: null }, service: { active: "inactive" },
        state: options.halted
          ? { status: "angehalten", anomaly: { id: anomalyId, detectedAt: "2026-10-02T04:00:05.000Z", phase: "before-prune", count: 1, missing: [{ id: "a".repeat(64), name: "vmd61162-2026-09-30T00:37:11" }] }, approval: options.approvedAnomaly ? { anomalyId, at: "2026-10-02T09:00:00.000Z" } : null, baselineAt: null }
          : { status: "ok", anomaly: null, approval: null, baselineAt: null },
        inventory: { at: null, count: 0, archives: [] }, space: null, repoStats: null, runs: [],
      })}\n`;
    },
  });
  openApps.push(app);
  const database = new CockpitDatabase(dbPath);
  database.initialize();
  const admin = database.authenticateUser("admin", "test-password")!;
  const automation = database.authenticateUser("hermes-automation", "unusable-random-password")!;
  const token = database.rotateApiToken(automation.id, "hermes", ["GET /api/inbox", "GET /api/hermes/jobs/:jobId", "POST /api/inbox/jobs/:jobId/reorder"]);
  const other = database.createUser("other-automation", "unusable-random-password", "automation");
  const unscopedToken = database.rotateApiToken(other.id, "other", ["GET /api/runbooks"]);
  const jamesSession = database.upsertSession({ name: "hermes-rb", ownerId: automation.id, tmuxSessionName: "cockpit-hermes-rb", tmuxBackend: "tmux", terminalUrl: null });
  const adminSession = database.upsertSession({ name: "admin-own", ownerId: admin.id, tmuxSessionName: "cockpit-admin-own", tmuxBackend: "tmux", terminalUrl: null });
  const blocked = (sessionId: string, expiresAt: string) => database.createJob({
    sessionId, kind: "runbook", subjectId: "hermes-change", status: "blocked_user_approval", requiresApproval: false,
    output: { ...hostRunOutput, envelope: { expiresAt } },
  });
  const fresh = blocked(jamesSession.id, new Date(Date.now() + 20 * 60_000).toISOString());
  const stale = blocked(jamesSession.id, new Date(Date.now() - 60_000).toISOString());
  const foreign = blocked(adminSession.id, new Date(Date.now() + 10 * 60_000).toISOString());
  const foreignStale = blocked(adminSession.id, new Date(Date.now() - 60_000).toISOString());
  database.close();
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "test-password" } });
  const inspect = () => { const db = new CockpitDatabase(dbPath); db.initialize(); return db; };
  const backdate = (jobId: string, hours: number) => {
    const raw = new BetterSqlite3(dbPath);
    raw.prepare("UPDATE jobs SET created_at = ? WHERE id = ?").run(new Date(Date.now() - hours * 3_600_000).toISOString(), jobId);
    raw.close();
  };
  return { app, backdate, admin: { cookie: login.headers["set-cookie"] as string }, automation: { authorization: `Bearer ${token}` }, unscoped: { authorization: `Bearer ${unscopedToken}` }, fresh, stale, foreign, foreignStale, inspect };
}

describe("GET /api/inbox", () => {
  it("lists every blocked Hermes job for the admin, with link, deadline and findings", async () => {
    const { app, admin, fresh, stale, foreign, foreignStale } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/inbox", headers: admin });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.cards.map((card: { jobId: string }) => card.jobId).slice(0, 2)).toEqual([foreign.id, fresh.id]);
    expect(body.cards.map((card: { jobId: string }) => card.jobId).slice(2).sort()).toEqual([stale.id, foreignStale.id].sort());
    const card = body.cards.find((item: { jobId: string }) => item.jobId === fresh.id);
    expect(card).toMatchObject({ kind: "hermes-change", expired: false, link: `https://cockpit.example/#karte-job-${fresh.id}` });
    expect(card.findings).toHaveLength(2);
    expect(body.cards.at(-1).expired).toBe(true);
    expect(body.status).toHaveProperty("lastRuns");
    expect(body.status).toHaveProperty("backup");
    expect(body.status.disk === null || body.status.disk.totalBytes > 0).toBe(true);
    expect(body.reorders).toEqual([]);
    expect(body.reviewFindings).toEqual([]);
  });

  it("shows James only his own jobs, and only with the scope", async () => {
    const { app, admin, automation, unscoped, fresh, stale, foreignStale } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/inbox", headers: automation });
    expect(response.statusCode).toBe(200);
    expect(response.json().cards.map((card: { jobId: string }) => card.jobId).sort()).toEqual([fresh.id, stale.id].sort());
    expect(response.json().status.lastRuns.map((run: { id: string }) => run.id).sort()).toEqual([fresh.id, stale.id].sort());
    expect((await app.inject({ method: "GET", url: "/api/inbox", headers: unscoped })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/inbox", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);

    // Die Neubestellung eines fremden Jobs landet nicht bei James.
    expect((await app.inject({ method: "POST", url: `/api/inbox/jobs/${foreignStale.id}/reorder`, headers: admin, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/inbox", headers: automation })).json().reorders).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/inbox", headers: admin })).json().reorders).toEqual([expect.objectContaining({ jobId: foreignStale.id })]);
  });

  it("lists a review finding over a plan blocked anyway, so it still reaches Jochen", async () => {
    const { app, admin, automation, fresh, inspect } = await setup();
    const db = inspect();
    const sessionId = db.getJob(fresh.id)!.sessionId!;
    const reviewed = (status: "blocked_prerequisite" | "blocked_policy" | "completed", result: string, reported = false) => db.createJob({
      sessionId, kind: "runbook", subjectId: "hermes-change", status, requiresApproval: false,
      output: { explanation: { intent: "update the cockpit" }, updateReview: { result, ...(reported ? { reported: true } : {}), findings: [
        { title: "repair runs on read-only runs", guarantee: "G5", file: "deploy/helpers/cockpit-host-run" },
        { title: "Dockerfile.api not in the material", guarantee: "UNVERIFIABLE", file: "Dockerfile.api" },
      ] } },
    });
    const prerequisite = reviewed("blocked_prerequisite", "finding");
    const policy = reviewed("blocked_policy", "finding");
    reviewed("blocked_prerequisite", "incomplete");
    // A finding that only reported (second review verified, 4b) is listed although the job ran.
    const reported = reviewed("completed", "finding", true);
    reviewed("completed", "finding");
    db.close();
    for (const headers of [admin, automation]) {
      const listed = (await app.inject({ method: "GET", url: "/api/inbox", headers })).json().reviewFindings;
      expect(listed.map((item: { jobId: string }) => item.jobId).sort()).toEqual([prerequisite.id, policy.id, reported.id].sort());
      expect(listed.find((item: { jobId: string }) => item.jobId === prerequisite.id)).toMatchObject({ intent: "update the cockpit", findings: [{ title: "repair runs on read-only runs", guarantee: "G5", file: "deploy/helpers/cockpit-host-run" }] });
      expect(listed.find((item: { jobId: string }) => item.jobId === reported.id)).toMatchObject({ status: "completed", reported: true, result: "finding" });
    }
  });

  it("hands James the direct link with a blocked job", async () => {
    const { app, automation, fresh } = await setup();
    const response = await app.inject({ method: "GET", url: `/api/hermes/jobs/${fresh.id}`, headers: automation });
    expect(response.json().job.operatorLink).toBe(`https://cockpit.example/#karte-job-${fresh.id}`);
  });

  it("shows a halted retention service until Jochen keeps it halted", async () => {
    const { app, admin, automation, inspect } = await setup({ halted: true });
    const first = await app.inject({ method: "GET", url: "/api/inbox", headers: admin });
    expect(first.json().cards.some((card: { anomalyId?: string }) => card.anomalyId === anomalyId)).toBe(true);

    expect((await app.inject({ method: "POST", url: `/api/inbox/retention/${anomalyId}/keep`, headers: admin, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/inbox/retention/not-an-id/keep", headers: admin, payload: { reason: "x" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/inbox/retention/${anomalyId}/keep`, headers: automation, payload: { reason: "x" } })).statusCode).toBe(403);
    const kept = await app.inject({ method: "POST", url: `/api/inbox/retention/${anomalyId}/keep`, headers: admin, payload: { reason: "erst klären, wer gelöscht hat" } });
    expect(kept.statusCode).toBe(200);

    const after = await app.inject({ method: "GET", url: "/api/inbox", headers: admin });
    expect(after.json().cards.some((card: { anomalyId?: string }) => card.anomalyId === anomalyId)).toBe(false);
    const db = inspect();
    expect(db.hasAudit("borg.retention.anomaly_kept", anomalyId)).toBe(true);
    db.close();
  });
});

describe("halted retention service after the approval", () => {
  it("shows no card while the approved run is still pending", async () => {
    const { app, admin } = await setup({ halted: true, approvedAnomaly: true });
    const body = (await app.inject({ method: "GET", url: "/api/inbox", headers: admin })).json();
    expect(body.cards.some((card: { anomalyId?: string }) => card.anomalyId === anomalyId)).toBe(false);
  });
});

describe("POST /api/inbox/jobs/:jobId/reorder", () => {
  it("still re-orders a job whose approval came just too late", async () => {
    const { app, admin, stale, inspect, backdate } = await setup();
    // Ein echt signierter, abgelaufener Envelope eines Jobs, der älter als 72 h
    // ist: die Freigabe-Route prüft ihn vollständig und schließt ihn mit
    // "execution envelope expired" (jünger erneuert sie die Frist, s. u.).
    const db = inspect();
    const current = db.getJob(stale.id)!;
    const intent = hostRunOutput.explanation.intent;
    const output = { ...current.output!, plan: "plan", policy: hostRunOutput.policy, capabilities: ["host.run"] };
    const envelope = createExecutionEnvelope({
      jobId: stale.id, actorId: db.getJobOwnerId(stale.id)!, sessionId: current.sessionId!, intent, evidence: [], plan: "plan",
      safety: output.safety, policy: output.policy, capabilities: ["host.run"], ttlMinutes: 30, signingSecret: "test-envelope-secret",
      now: new Date(Date.now() - 31 * 60_000),
    });
    db.updateJob(stale.id, { status: "blocked_user_approval", output: { ...output, envelope }, completedAt: null });
    db.close();
    backdate(stale.id, 73);
    const late = await app.inject({ method: "POST", url: `/api/hermes/jobs/${stale.id}/approval`, headers: admin, payload: { decision: "approved", reason: "eben noch" } });
    expect(late.statusCode).toBe(409);
    expect(late.json().job.status).toBe("blocked_policy");
    const reordered = await app.inject({ method: "POST", url: `/api/inbox/jobs/${stale.id}/reorder`, headers: admin, payload: {} });
    expect(reordered.statusCode).toBe(200);
    expect(reordered.json().job.output.reorder).toBeTruthy();
    expect((await app.inject({ method: "POST", url: `/api/inbox/jobs/${stale.id}/reorder`, headers: admin, payload: {} })).statusCode).toBe(409);
  });

  it("closes an expired job for good and queues the re-order for James", async () => {
    const { app, admin, automation, stale, inspect } = await setup();
    const response = await app.inject({ method: "POST", url: `/api/inbox/jobs/${stale.id}/reorder`, headers: admin, payload: { note: "bitte neu" } });
    expect(response.statusCode).toBe(200);
    expect(response.json().job.status).toBe("blocked_policy");
    expect(response.json().job.output.reorder).toMatchObject({ note: "bitte neu" });

    // Kein zweites Mal, keine Freigabe mehr.
    expect((await app.inject({ method: "POST", url: `/api/inbox/jobs/${stale.id}/reorder`, headers: admin, payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/hermes/jobs/${stale.id}/approval`, headers: admin, payload: { decision: "approved", reason: "zu spät" } })).statusCode).toBe(409);

    const inbox = (await app.inject({ method: "GET", url: "/api/inbox", headers: automation })).json();
    expect(inbox.cards.some((card: { jobId: string }) => card.jobId === stale.id)).toBe(false);
    expect(inbox.reorders).toEqual([expect.objectContaining({ jobId: stale.id, intent: hostRunOutput.explanation.intent, note: "bitte neu" })]);
    const db = inspect();
    expect(db.hasAudit("hermes.change.reorder_requested", stale.id)).toBe(true);
    db.close();
  });

  it("refuses while the envelope is valid, for unknown jobs and for the automation token", async () => {
    const { app, admin, automation, fresh, stale } = await setup();
    expect((await app.inject({ method: "POST", url: `/api/inbox/jobs/${fresh.id}/reorder`, headers: admin, payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/inbox/jobs/unknown/reorder", headers: admin, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/inbox/jobs/${stale.id}/reorder`, headers: automation, payload: {} })).statusCode).toBe(403);
  });
});

describe("decisions need a reason", () => {
  it("refuses a Hermes decision without a reason", async () => {
    const { app, admin, fresh } = await setup();
    const response = await app.inject({ method: "POST", url: `/api/hermes/jobs/${fresh.id}/approval`, headers: admin, payload: { decision: "rejected", reason: "   " } });
    expect(response.statusCode).toBe(400);
    const rejected = await app.inject({ method: "POST", url: `/api/hermes/jobs/${fresh.id}/approval`, headers: admin, payload: { decision: "rejected", reason: "nicht jetzt" } });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().job.status).toBe("rejected");
  });
});

// Fall Job d86b653c (12.10.2026): Die Karte zeigte noch Stunden Restzeit, und
// "abgelaufen" darf dann nie die Antwort sein. Karte und Freigabe-Route lesen
// dieselbe Frist (envelope.expiresAt); eine Freigabe kurz davor geht durch,
// und eine Ablehnung aus anderem Grund heißt nicht "expired".
describe("approval against the deadline the card shows", () => {
  async function signed(issuedMinutesAgo: number) {
    const fixture = await setup();
    const db = fixture.inspect();
    const current = db.getJob(fixture.stale.id)!;
    const intent = hostRunOutput.explanation.intent;
    const output = { ...current.output!, plan: "plan", policy: hostRunOutput.policy, capabilities: ["host.run"] };
    const envelope = createExecutionEnvelope({
      jobId: fixture.stale.id, actorId: db.getJobOwnerId(fixture.stale.id)!, sessionId: current.sessionId!, intent, evidence: [], plan: "plan",
      safety: output.safety, policy: output.policy, capabilities: ["host.run"], ttlMinutes: 30, signingSecret: "test-envelope-secret",
      now: new Date(Date.now() - issuedMinutesAgo * 60_000),
    });
    db.updateJob(fixture.stale.id, { status: "blocked_user_approval", output: { ...output, envelope }, completedAt: null });
    db.close();
    return { ...fixture, jobId: fixture.stale.id, envelope };
  }

  it("shows the envelope's own deadline and accepts an approval seconds before it", async () => {
    // Ausgestellt vor 29 min 50 s bei 30 min Frist: noch 10 s Zeit.
    const { app, admin, jobId, envelope, inspect } = await signed(29 + 50 / 60);
    const inbox = (await app.inject({ method: "GET", url: "/api/inbox", headers: admin })).json();
    const card = inbox.cards.find((item: { jobId: string }) => item.jobId === jobId);
    expect(card).toMatchObject({ expiresAt: envelope.expiresAt, expired: false });
    const response = await app.inject({ method: "POST", url: `/api/hermes/jobs/${jobId}/approval`, headers: admin, payload: { decision: "approved", reason: "kurz vor knapp" } });
    expect(response.json().message).not.toMatch(/expired|validation failed/);
    expect(response.json().job?.status).not.toBe("blocked_policy");
    const db = inspect();
    expect(db.hasAudit("hermes.change.approval_invalid", jobId)).toBe(false);
    expect(db.hasAudit("hermes.change.approved", jobId)).toBe(true);
    db.close();
  });

  it("approves a job whose envelope only expired: same content, new deadline, then approved (13.11.2026)", async () => {
    const { app, admin, automation, jobId, envelope, inspect } = await signed(31);
    const card = (await app.inject({ method: "GET", url: "/api/inbox", headers: admin })).json()
      .cards.find((item: { jobId: string }) => item.jobId === jobId);
    expect(card).toMatchObject({ expired: true, approvableAfterExpiry: true });
    // Nie ein Automation-Token.
    expect((await app.inject({ method: "POST", url: `/api/hermes/jobs/${jobId}/approval`, headers: automation, payload: { decision: "approved", reason: "x" } })).statusCode).toBe(403);
    const response = await app.inject({ method: "POST", url: `/api/hermes/jobs/${jobId}/approval`, headers: admin, payload: { decision: "approved", reason: "Go" } });
    expect(response.json().message).not.toMatch(/expired|validation failed/);
    expect(response.json().job?.status).not.toBe("blocked_policy");
    const db = inspect();
    expect(db.hasAudit("hermes.change.approved_after_expiry", jobId)).toBe(true);
    expect(db.hasAudit("hermes.change.approved", jobId)).toBe(true);
    // Der Rest des Laufs (Vorschlagsdatei, Runner) ist hier nicht aufgebaut; dass
    // der erneuerte Envelope signiert und freigegeben wird, prüft hermes-security.
    expect(envelope.expiresAt < new Date().toISOString()).toBe(true);
    db.close();
  });

  it("keeps every other drift a stop after expiry, and older than 72 h stays 'expired'", async () => {
    const drift = await signed(31);
    const db = drift.inspect();
    const current = db.getJob(drift.jobId)!;
    db.updateJob(drift.jobId, { status: "blocked_user_approval", output: { ...current.output, plan: "plan, nachträglich geändert" }, completedAt: null });
    db.close();
    const refused = await drift.app.inject({ method: "POST", url: `/api/hermes/jobs/${drift.jobId}/approval`, headers: drift.admin, payload: { decision: "approved", reason: "Go" } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().envelopeErrors).toEqual(expect.arrayContaining(["execution envelope expired", "reviewed plan drift"]));

    const old = await signed(31);
    old.backdate(old.jobId, 73);
    const card = (await old.app.inject({ method: "GET", url: "/api/inbox", headers: old.admin })).json()
      .cards.find((item: { jobId: string }) => item.jobId === old.jobId);
    expect(card.expired).toBe(true);
    expect(card.approvableAfterExpiry).toBeUndefined();
    const expired = await old.app.inject({ method: "POST", url: `/api/hermes/jobs/${old.jobId}/approval`, headers: old.admin, payload: { decision: "approved", reason: "zu spät" } });
    expect(expired.statusCode).toBe(409);
    expect(expired.json()).toMatchObject({ message: "execution envelope expired", envelopeErrors: ["execution envelope expired"] });
  });

  it("calls a refusal 'expired' only when the shown deadline has passed", async () => {
    const late = await signed(31);
    late.backdate(late.jobId, 73);
    const lateCard = (await late.app.inject({ method: "GET", url: "/api/inbox", headers: late.admin })).json()
      .cards.find((item: { jobId: string }) => item.jobId === late.jobId);
    expect(lateCard).toMatchObject({ expiresAt: late.envelope.expiresAt, expired: true });
    const expired = await late.app.inject({ method: "POST", url: `/api/hermes/jobs/${late.jobId}/approval`, headers: late.admin, payload: { decision: "approved", reason: "zu spät" } });
    expect(expired.statusCode).toBe(409);
    expect(expired.json()).toMatchObject({ message: "execution envelope expired", envelopeErrors: ["execution envelope expired"] });

    // Gültige Frist, aber der Plan hat sich nach der Prüfung geändert: Ablehnung, kein Ablauf.
    const drift = await signed(1);
    const db = drift.inspect();
    const current = db.getJob(drift.jobId)!;
    db.updateJob(drift.jobId, { status: "blocked_user_approval", output: { ...current.output, plan: "plan, nachträglich geändert" }, completedAt: null });
    db.close();
    const refused = await drift.app.inject({ method: "POST", url: `/api/hermes/jobs/${drift.jobId}/approval`, headers: drift.admin, payload: { decision: "approved", reason: "passt" } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toBe("execution envelope validation failed");
    expect(refused.json().message).not.toMatch(/expired/);
    expect(refused.json().envelopeErrors).toEqual(["reviewed plan drift"]);
  });
});
