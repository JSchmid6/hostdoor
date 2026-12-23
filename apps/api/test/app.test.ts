import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import type { SafetyReviewRunner } from "../src/safety-review.js";
import { useApiInstanceTimeout } from "./zeitlimit.js";

useApiInstanceTimeout();

type TestApp = Awaited<ReturnType<typeof createApp>>;

function buildConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    apiHost: "127.0.0.1",
    apiPort: 3001,
    dbPath: ":memory:",
    adminUsername: "admin",
    adminPassword: "test-password",
    sessionTtlHours: 12,
    cookieSecure: false,
    tmuxMode: "disabled",
    ttydBaseUrl: null,
    terminalSigningSecret: "test-terminal-secret",
    executionEnvelopeSecret: "test-envelope-secret",
    repoRoot: process.cwd(),
    plannerRuntime: "demo-local",
    copilotExecutable: "copilot",
    copilotModel: null,
    opencodeExecutable: "opencode",
    opencodeModel: null,
    safetyOpencodeModel: null,
    requireModelDiversity: false,
    approvalTtlMinutes: 30,
    maxFailedChangesPerHour: 3,
    agentBrokerSocket: null,
    executorBrokerSocket: null,
    executorBrokerSecret: null,
    nodeEnv: "development",
    ...overrides
  };
}

async function createTestApp(
  openApps: TestApp[],
  overrides: Partial<AppConfig> = {},
  options: {
    bootstrapUsers?: Array<{ username: string; password: string; role?: "admin" | "automation" }>;
    safetyReviewRunner?: SafetyReviewRunner;
    borgStatusReader?: () => Promise<string>;
    borgStatusLog?: (line: string) => void;
  } = {}
): Promise<TestApp> {
  const app = await createApp({
    config: buildConfig(overrides),
    bootstrapUsers: options.bootstrapUsers,
    safetyReviewRunner: options.safetyReviewRunner,
    borgStatusReader: options.borgStatusReader,
    borgStatusLog: options.borgStatusLog
  });
  openApps.push(app);
  return app;
}

async function login(app: TestApp, password = "test-password") {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: {
      username: "admin",
      password
    }
  });

  const cookie = response.headers["set-cookie"];
  expect(cookie).toContain("cockpit_session=");
  return cookie;
}

async function loginAs(app: TestApp, username: string, password: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: {
      username,
      password
    }
  });

  const cookie = response.headers["set-cookie"];
  expect(cookie).toContain("cockpit_session=");
  return cookie;
}

async function createSession(app: TestApp, cookie: string | string[], name = "Incident Debug") {
  const response = await app.inject({
    method: "POST",
    url: "/api/sessions",
    headers: { cookie },
    payload: { name }
  });

  expect(response.statusCode).toBe(201);
  return response.json().session as {
    id: string;
    name: string;
    tmuxBackend: string;
    terminal: { terminalUrl: string | null; note: string };
  };
}

function createTempDbPath(tempDirectories: string[]) {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-api-test-"));
  tempDirectories.push(tempDirectory);
  return path.join(tempDirectory, "cockpit.sqlite");
}

describe("control API", () => {
  it("scopes automation bearer tokens and forbids interactive automation login", async () => {
    const dbPath = createTempDbPath(tempDirectories);
    const app = await createTestApp(openApps, { dbPath }, {
      bootstrapUsers: [{ username: "hermes-automation", password: "unusable-random-password", role: "automation" }],
    });
    const database = new (await import("../src/db.js")).CockpitDatabase(dbPath);
    database.initialize();
    const automation = database.authenticateUser("hermes-automation", "unusable-random-password")!;
    const token = database.rotateApiToken(automation.id, "hermes", ["GET /api/runbooks", "GET /api/hermes/jobs/:jobId"]);
    database.close();

    const allowed = await app.inject({ method: "GET", url: "/api/runbooks", headers: { authorization: `Bearer ${token}` } });
    expect(allowed.statusCode).toBe(200);
    const forbidden = await app.inject({ method: "GET", url: "/api/audits", headers: { authorization: `Bearer ${token}` } });
    expect(forbidden.statusCode).toBe(403);
    const loginResponse = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "hermes-automation", password: "unusable-random-password" } });
    expect(loginResponse.statusCode).toBe(403);
    expect(loginResponse.headers["set-cookie"]).toBeUndefined();
  });
  const openApps: TestApp[] = [];
  const tempDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(openApps.splice(0).map((app) => app.close()));
    tempDirectories.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }));
  });

  it("requires authentication for protected endpoints", async () => {
    const app = await createTestApp(openApps);

    const response = await app.inject({
      method: "GET",
      url: "/api/me"
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ message: "authentication required" });
  });

  it("supports a login and logout cycle", async () => {
    const app = await createTestApp(openApps);

    const cookie = await login(app);
    const me = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie }
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.username).toBe("admin");

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie }
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.headers["set-cookie"]).toContain("Max-Age=0");

    const afterLogout = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie }
    });
    expect(afterLogout.statusCode).toBe(401);
  });

  it("rate limits repeated failed login attempts", async () => {
    const app = await createTestApp(openApps);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: {
          username: "admin",
          password: "wrong-password"
        }
      });

      expect(response.statusCode).toBe(401);
    }

    const blocked = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        username: "admin",
        password: "wrong-password"
      }
    });

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ message: "too many login attempts, try again later" });
  });

  it("creates sessions and records audit output", async () => {
    const app = await createTestApp(openApps);

    const cookie = await login(app);

    const created = {
      session: await createSession(app, cookie)
    };
    expect(created.session.name).toBe("incident-debug");
    expect(created.session.tmuxBackend).toBe("disabled");

    const audits = await app.inject({
      method: "GET",
      url: "/api/audits",
      headers: { cookie }
    });

    expect(audits.statusCode).toBe(200);
    expect(audits.json().audits.some((entry: { action: string }) => entry.action === "session.ensure")).toBe(
      true
    );
  });

  it("rejects empty session names", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/sessions",
      headers: { cookie },
      payload: { name: "!!!" }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ message: "session name must include letters or numbers" });
  });

  it("configures terminal links when a ttyd base url exists", async () => {
    const app = await createTestApp(openApps, {
      ttydBaseUrl: "https://ttyd.example/bridge/"
    });
    const cookie = await login(app);

    const session = await createSession(app, cookie, "Terminal Attach");
    expect(session.terminal.terminalUrl).toContain("https://ttyd.example/bridge/");
    expect(session.terminal.terminalUrl).toContain("?arg=");
    expect(session.terminal.note).toContain("Browser terminal attachment");
  });

  it("returns dashboard data for authenticated users", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    await createSession(app, cookie, "Dashboard Session");

    const response = await app.inject({
      method: "GET",
      url: "/api/dashboard",
      headers: { cookie }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      user: { username: "admin" },
      sessions: [{ name: "dashboard-session" }],
      runbooks: expect.any(Array),
      schedules: expect.any(Array),
      scripts: expect.any(Array),
      agents: expect.any(Array),
      approvals: expect.any(Array),
      audits: expect.any(Array)
    });
  });

  it("creates and activates weekly schedules for low-risk runbooks", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Scheduled Disk Check");

    const created = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: { cookie },
      payload: {
        runbookId: "disk-health-check",
        sessionId: session.id,
        weekday: 5,
        timeUtc: "18:00",
        mode: "scheduled-auto"
      }
    });

    expect(created.statusCode).toBe(201);
    expect(created.json().schedule).toMatchObject({
      runbookId: "disk-health-check",
      sessionId: session.id,
      requestedMode: "scheduled-auto",
      effectiveMode: "scheduled-auto",
      status: "draft"
    });

    const activated = await app.inject({
      method: "POST",
      url: `/api/schedules/${created.json().schedule.id}/activate`,
      headers: { cookie }
    });

    expect(activated.statusCode).toBe(200);
    expect(activated.json().schedule.status).toBe("active");
  });

  it("blocks scheduled-auto for high-risk runbooks", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Scheduled Upgrade Review");

    const response = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: { cookie },
      payload: {
        runbookId: "nextcloud-update-plan",
        sessionId: session.id,
        weekday: 5,
        timeUtc: "18:00",
        mode: "scheduled-auto"
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ message: "high-risk runbooks can only use scheduled-plan-only" });
  });

  it("processes due low-risk schedules through the bounded executor path", async () => {
    const dbPath = createTempDbPath(tempDirectories);
    const app = await createTestApp(openApps, { dbPath });
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Automated Disk Check");

    const created = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers: { cookie },
      payload: {
        runbookId: "disk-health-check",
        sessionId: session.id,
        weekday: 5,
        timeUtc: "18:00",
        mode: "scheduled-auto"
      }
    });
    const scheduleId = created.json().schedule.id as string;

    await app.inject({
      method: "POST",
      url: `/api/schedules/${scheduleId}/activate`,
      headers: { cookie }
    });

    const database = new BetterSqlite3(dbPath);
    database.prepare("UPDATE scheduled_runbooks SET next_run_at = ? WHERE id = ?").run("2026-04-01T00:00:00.000Z", scheduleId);
    database.close();

    await (app as unknown as { processDueScheduledRunbooks: () => Promise<void> }).processDueScheduledRunbooks();

    const detail = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}`,
      headers: { cookie }
    });

    expect(detail.statusCode).toBe(200);
    expect(detail.json().plans[0]).toMatchObject({
      targetType: "runbook",
      targetId: "disk-health-check",
      status: "executed"
    });
    expect(detail.json().jobs.some((job: { kind: string; subjectId: string }) => job.kind === "runbook" && job.subjectId === "disk-health-check")).toBe(true);

    const schedules = await app.inject({
      method: "GET",
      url: "/api/schedules",
      headers: { cookie }
    });
    expect(schedules.statusCode).toBe(200);
    expect(schedules.json().schedules[0].lastRunAt).not.toBeNull();
  });

  it("returns reviewable runbook and script definitions", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);

    const runbooks = await app.inject({
      method: "GET",
      url: "/api/runbooks",
      headers: { cookie }
    });
    const scripts = await app.inject({
      method: "GET",
      url: "/api/scripts",
      headers: { cookie }
    });

    expect(runbooks.statusCode).toBe(200);
    expect(runbooks.json().runbooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "disk-health-check",
          reviewStatus: "allowlisted",
          scriptIds: ["script-disk-health-check"]
        }),
        expect.objectContaining({
          id: "nextcloud-rollback-restore",
          reviewStatus: "allowlisted",
          scriptIds: ["script-nextcloud-rollback-restore"]
        })
      ])
    );
    expect(scripts.statusCode).toBe(200);
    expect(scripts.json().scripts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "script-disk-health-check",
          sourcePath: "bin/disk-health-check.sh"
        }),
        expect.objectContaining({
          id: "script-nextcloud-rollback-verify",
          sourcePath: "bin/nextcloud-rollback-verify.sh"
        })
      ])
    );
  });

  it("executes safe runbooks immediately when approval is not required", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Disk Check");

    const response = await app.inject({
      method: "POST",
      url: "/api/runbooks/disk-health-check/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().plan).toMatchObject({
      targetType: "runbook",
      targetId: "disk-health-check",
      status: "executed",
      riskClass: "low"
    });
    expect(response.json().job).toMatchObject({
      kind: "runbook",
      status: "running",
      requiresApproval: false
    });
    expect(response.json().job.output.summary).toContain("dispatched to the host tmux executor");

    const detail = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}`,
      headers: { cookie }
    });

    expect(detail.statusCode).toBe(200);
    expect(detail.json().plans[0]).toMatchObject({
      targetType: "runbook",
      targetId: "disk-health-check",
      status: "executed"
    });
  });

  it("gates privileged-marked runbooks behind approvals", async () => {
    const app = await createTestApp(openApps);

    const cookie = await login(app);
    const session = await createSession(app, cookie, "Nextcloud Upgrade");

    const runbook = await app.inject({
      method: "POST",
      url: "/api/runbooks/nextcloud-update-plan/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });

    expect(runbook.statusCode).toBe(202);
    expect(runbook.json().plan.status).toBe("pending_approval");
    expect(runbook.json().job.status).toBe("pending_approval");

    const approval = runbook.json().approval;
    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "reviewed" }
    });

    expect(decision.statusCode).toBe(200);
    expect(decision.json().plan.status).toBe("executed");
    expect(decision.json().job.status).toBe("running");
    expect(decision.json().approval.status).toBe("approved");
  });

  it("gates rollback restore behind approvals", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Nextcloud Rollback");

    const runbook = await app.inject({
      method: "POST",
      url: "/api/runbooks/nextcloud-rollback-restore/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });

    expect(runbook.statusCode).toBe(202);
    expect(runbook.json().plan).toMatchObject({
      targetType: "runbook",
      targetId: "nextcloud-rollback-restore",
      status: "pending_approval",
      riskClass: "high"
    });
    expect(runbook.json().job.status).toBe("pending_approval");

    const approval = runbook.json().approval;
    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${approval.id}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "reviewed rollback manifest" }
    });

    expect(decision.statusCode).toBe(200);
    expect(decision.json().plan).toMatchObject({
      targetId: "nextcloud-rollback-restore",
      status: "executed"
    });
    expect(decision.json().job.status).toBe("running");
    expect(decision.json().approval.status).toBe("approved");
  });

  it("blocks approval dispatch when the stored plan hash no longer matches the approved payload", async () => {
    const dbPath = createTempDbPath(tempDirectories);
    const app = await createTestApp(openApps, { dbPath });
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Integrity Review");

    const queued = await app.inject({
      method: "POST",
      url: "/api/runbooks/nextcloud-update-plan/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });

    expect(queued.statusCode).toBe(202);

    const approvalId = queued.json().approval.id as string;
    const planId = queued.json().plan.id as string;
    const database = new BetterSqlite3(dbPath);
    database.prepare("UPDATE execution_plans SET plan_hash = ? WHERE id = ?").run("tampered-plan-hash", planId);
    database.close();

    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "reviewed" }
    });

    expect(decision.statusCode).toBe(409);
    expect(decision.json()).toMatchObject({
      message: "plan integrity check failed",
      approval: { id: approvalId, status: "approved" },
      plan: {
        id: planId,
        status: "blocked",
        preExecutionHook: { verdict: "blocked" }
      },
      job: {
        status: "failed",
        output: { integrityError: "plan hash mismatch" }
      }
    });
  });

  it("stores a reviewable safety report and can escalate a low-risk runbook to approval", async () => {
    const safetyReviewRunner: SafetyReviewRunner = async ({ runbookVersionHash }) => ({
      actorId: "safety-agent",
      verdict: "approval_required",
      summary: "Risk report requires human approval because the bounded helper could still delay operator visibility.",
      details: {
        schemaVersion: "runbook-safety-review/v1",
        source: "copilot-cli",
        parserVersion: "line-schema/v1",
        parseStatus: "ok",
        runbookId: "disk-health-check",
        runbookVersionHash,
        hazards: ["Disk pressure may hide backup headroom.", "Operator follow-up may still be required."],
        blastRadius: "single host",
        expectedImpact: "bounded diagnostics inside the selected task session",
        rollbackHint: "No rollback required for read-only diagnostics.",
        operatorChecks: ["Review the current disk usage snapshot."],
        inputHash: "input-hash",
        outputHash: "output-hash",
        exitCode: 0,
        model: "gpt-5.4"
      }
    });

    const app = await createTestApp(
      openApps,
      {
        plannerRuntime: "copilot-cli"
      },
      {
        safetyReviewRunner
      }
    );
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Risk Review");

    const response = await app.inject({
      method: "POST",
      url: "/api/runbooks/disk-health-check/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });

    expect(response.statusCode).toBe(202);
    expect(response.json().plan).toMatchObject({
      targetType: "runbook",
      targetId: "disk-health-check",
      status: "pending_approval",
      requiresApproval: true,
      safetyReview: {
        verdict: "approval_required",
        summary: "Risk report requires human approval because the bounded helper could still delay operator visibility."
      }
    });
    expect(response.json().plan.normalizedInput.runbookVersionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(response.json().plan.safetyReview.details.hazards).toContain("Disk pressure may hide backup headroom.");

    const detail = await app.inject({
      method: "GET",
      url: `/api/sessions/${session.id}`,
      headers: { cookie }
    });

    expect(detail.statusCode).toBe(200);
    expect(detail.json().plans[0]).toMatchObject({
      targetType: "runbook",
      targetId: "disk-health-check",
      status: "pending_approval",
      safetyReview: {
        verdict: "approval_required"
      }
    });
    expect(detail.json().plans[0].safetyReview.details.runbookVersionHash).toBe(
      response.json().plan.normalizedInput.runbookVersionHash
    );
  });

  it("blocks approval dispatch when the reviewed runbook version no longer matches the current allowlist", async () => {
    const dbPath = createTempDbPath(tempDirectories);
    const app = await createTestApp(openApps, { dbPath });
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Runbook Digest Review");

    const queued = await app.inject({
      method: "POST",
      url: "/api/runbooks/nextcloud-update-plan/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });

    expect(queued.statusCode).toBe(202);

    const approvalId = queued.json().approval.id as string;
    const planId = queued.json().plan.id as string;
    const database = new BetterSqlite3(dbPath);
    const storedPlan = database
      .prepare(
        "SELECT target_type, target_id, session_id, requested_by, risk_class, normalized_input_json FROM execution_plans WHERE id = ?"
      )
      .get(planId) as {
      target_type: string;
      target_id: string;
      session_id: string | null;
      requested_by: string;
      risk_class: string;
      normalized_input_json: string;
    };
    const normalizedInput = JSON.parse(storedPlan.normalized_input_json) as Record<string, unknown>;
    normalizedInput.runbookVersionHash = "tampered-runbook-hash";
    const planHash = createHash("sha256")
      .update(
        JSON.stringify({
          targetType: storedPlan.target_type,
          targetId: storedPlan.target_id,
          sessionId: storedPlan.session_id,
          requestedBy: storedPlan.requested_by,
          normalizedInput,
          riskClass: storedPlan.risk_class
        })
      )
      .digest("hex");
    database
      .prepare("UPDATE execution_plans SET normalized_input_json = ?, plan_hash = ? WHERE id = ?")
      .run(JSON.stringify(normalizedInput), planHash, planId);
    database.close();

    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "reviewed" }
    });

    expect(decision.statusCode).toBe(409);
    expect(decision.json()).toMatchObject({
      message: "runbook integrity check failed",
      approval: { id: approvalId, status: "approved" },
      plan: {
        id: planId,
        status: "blocked",
        preExecutionHook: { verdict: "blocked" }
      },
      job: {
        status: "failed",
        output: { integrityError: "runbook version hash mismatch" }
      }
    });
  });

  it("supports rejecting approvals and prevents double decisions", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Restart Review");

    const queued = await app.inject({
      method: "POST",
      url: "/api/runbooks/service-restart-request/execute",
      headers: { cookie },
      payload: { sessionId: session.id }
    });
    const approvalId = queued.json().approval.id as string;

    const rejected = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie },
      payload: { decision: "rejected", reason: "unsafe right now" }
    });

    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().approval.status).toBe("rejected");
    expect(rejected.json().plan.status).toBe("rejected");
    expect(rejected.json().job.status).toBe("rejected");

    const duplicate = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie },
      payload: { decision: "approved" }
    });

    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toEqual({ message: "approval already decided" });
  });

  it("validates agent launches and records successful launch jobs", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);

    const missingSession = await app.inject({
      method: "POST",
      url: "/api/agents/planner-agent/launch",
      headers: { cookie },
      payload: { prompt: "inspect current state" }
    });
    expect(missingSession.statusCode).toBe(400);
    expect(missingSession.json()).toEqual({ message: "sessionId is required" });

    const session = await createSession(app, cookie, "Agent Debug");
    const launch = await app.inject({
      method: "POST",
      url: "/api/agents/planner-agent/launch",
      headers: { cookie },
      payload: {
        sessionId: session.id,
        prompt: "x".repeat(300)
      }
    });

    expect(launch.statusCode).toBe(201);
    expect(launch.json().plan).toMatchObject({
      targetType: "agent",
      targetId: "planner-agent",
      status: "executed",
      riskClass: "moderate"
    });
    expect(launch.json().job).toMatchObject({
      kind: "agent",
      status: "completed"
    });
    expect(launch.json().job.output.prompt).toHaveLength(240);
    expect(launch.json().job.output.note).toContain("disabled");
  });

  it("requires approval for the supervised repair agent and binds approval to the reviewed manifest", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Supervised Repair");

    const queued = await app.inject({
      method: "POST",
      url: "/api/agents/supervised-repair-agent/launch",
      headers: { cookie },
      payload: {
        sessionId: session.id,
        prompt: "Review the current Nextcloud maintenance blockers."
      }
    });

    expect(queued.statusCode).toBe(202);
    expect(queued.json().plan).toMatchObject({
      targetType: "agent",
      targetId: "supervised-repair-agent",
      status: "pending_approval",
      requiresApproval: true,
      riskClass: "high",
      normalizedInput: {
        promptContractId: "supervised-repair-v1",
        checkpointContractId: "supervised-repair-checkpoints-v1",
        supervisionMode: "session-observed",
        executionAuthority: "advisory-only"
      }
    });
    expect(queued.json().plan.normalizedInput.agentManifestDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(queued.json().plan.normalizedInput.checkpointContractDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(queued.json().plan.normalizedInput.checkpointContract).toHaveLength(3);

    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${queued.json().approval.id as string}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "launch the observed checkpoint actor" }
    });

    expect(decision.statusCode).toBe(200);
    expect(decision.json().plan.status).toBe("executed");
    expect(decision.json().job.status).toBe("completed");
    expect(decision.json().job.output).toMatchObject({
      promptContractId: "supervised-repair-v1",
      checkpointContractId: "supervised-repair-checkpoints-v1",
      supervisionMode: "session-observed"
    });
    expect(decision.json().job.output.checkpointContractDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(decision.json().job.output.activeCheckpointId).toBe("checkpoint-review-scope");
    expect(decision.json().job.output.checkpoints).toEqual([
      expect.objectContaining({ id: "checkpoint-review-scope", status: "awaiting_operator" }),
      expect.objectContaining({ id: "checkpoint-choose-follow-up", status: "planned" }),
      expect.objectContaining({ id: "checkpoint-verify-outcome", status: "planned" })
    ]);
  });

  it("advances structured checkpoints on launched supervised agent jobs", async () => {
    const app = await createTestApp(openApps);
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Checkpoint Advance");

    const queued = await app.inject({
      method: "POST",
      url: "/api/agents/supervised-repair-agent/launch",
      headers: { cookie },
      payload: {
        sessionId: session.id,
        prompt: "Review the current Nextcloud maintenance blockers."
      }
    });

    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${queued.json().approval.id as string}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "launch the observed checkpoint actor" }
    });

    const firstCheckpointId = decision.json().job.output.activeCheckpointId as string;
    const advanced = await app.inject({
      method: "POST",
      url: `/api/jobs/${decision.json().job.id as string}/checkpoints/${firstCheckpointId}/advance`,
      headers: { cookie }
    });

    expect(advanced.statusCode).toBe(200);
    expect(advanced.json().job.output).toMatchObject({
      activeCheckpointId: "checkpoint-choose-follow-up",
      lastCompletedCheckpointId: "checkpoint-review-scope",
      lastCompletedCheckpointLabel: "Review current bounded scope"
    });
    expect(advanced.json().job.output.checkpoints).toEqual([
      expect.objectContaining({ id: "checkpoint-review-scope", status: "completed" }),
      expect.objectContaining({ id: "checkpoint-choose-follow-up", status: "awaiting_operator" }),
      expect.objectContaining({ id: "checkpoint-verify-outcome", status: "planned" })
    ]);
  });

  it("blocks supervised agent launch approval when the reviewed manifest digest drifts", async () => {
    const dbPath = createTempDbPath(tempDirectories);
    const app = await createTestApp(openApps, { dbPath });
    const cookie = await login(app);
    const session = await createSession(app, cookie, "Supervised Agent Digest Review");

    const queued = await app.inject({
      method: "POST",
      url: "/api/agents/supervised-repair-agent/launch",
      headers: { cookie },
      payload: {
        sessionId: session.id,
        prompt: "Review the current Nextcloud maintenance blockers."
      }
    });

    expect(queued.statusCode).toBe(202);

    const approvalId = queued.json().approval.id as string;
    const planId = queued.json().plan.id as string;
    const database = new BetterSqlite3(dbPath);
    const storedPlan = database
      .prepare(
        "SELECT target_type, target_id, session_id, requested_by, risk_class, normalized_input_json FROM execution_plans WHERE id = ?"
      )
      .get(planId) as {
      target_type: string;
      target_id: string;
      session_id: string | null;
      requested_by: string;
      risk_class: string;
      normalized_input_json: string;
    };
    const normalizedInput = JSON.parse(storedPlan.normalized_input_json) as Record<string, unknown>;
    normalizedInput.agentManifestDigest = "tampered-agent-digest";
    const planHash = createHash("sha256")
      .update(
        JSON.stringify({
          targetType: storedPlan.target_type,
          targetId: storedPlan.target_id,
          sessionId: storedPlan.session_id,
          requestedBy: storedPlan.requested_by,
          normalizedInput,
          riskClass: storedPlan.risk_class
        })
      )
      .digest("hex");
    database
      .prepare("UPDATE execution_plans SET normalized_input_json = ?, plan_hash = ? WHERE id = ?")
      .run(JSON.stringify(normalizedInput), planHash, planId);
    database.close();

    const decision = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie },
      payload: { decision: "approved", reason: "launch the observed checkpoint actor" }
    });

    expect(decision.statusCode).toBe(409);
    expect(decision.json()).toMatchObject({
      message: "agent integrity check failed",
      approval: { id: approvalId, status: "approved" },
      plan: {
        id: planId,
        status: "blocked",
        preExecutionHook: { verdict: "blocked" }
      },
      job: {
        status: "failed",
        output: { integrityError: "agent manifest digest mismatch" }
      }
    });
  });

  it("scopes sessions, approvals and audits to the requesting actor", async () => {
    const app = await createTestApp(openApps, {}, {
      bootstrapUsers: [{ username: "operator-two", password: "operator-two-password" }]
    });
    const adminCookie = await login(app);
    const otherCookie = await loginAs(app, "operator-two", "operator-two-password");
    const adminSession = await createSession(app, adminCookie, "Private Session");

    const otherSessions = await app.inject({
      method: "GET",
      url: "/api/sessions",
      headers: { cookie: otherCookie }
    });
    expect(otherSessions.statusCode).toBe(200);
    expect(otherSessions.json().sessions).toEqual([]);

    const missingSession = await app.inject({
      method: "GET",
      url: `/api/sessions/${adminSession.id}`,
      headers: { cookie: otherCookie }
    });
    expect(missingSession.statusCode).toBe(404);

    const queued = await app.inject({
      method: "POST",
      url: "/api/runbooks/nextcloud-update-plan/execute",
      headers: { cookie: adminCookie },
      payload: { sessionId: adminSession.id }
    });
    const approvalId = queued.json().approval.id as string;

    const otherApprovals = await app.inject({
      method: "GET",
      url: "/api/approvals?status=pending",
      headers: { cookie: otherCookie }
    });
    expect(otherApprovals.statusCode).toBe(200);
    expect(otherApprovals.json().approvals).toEqual([]);

    const forbiddenDecision = await app.inject({
      method: "POST",
      url: `/api/approvals/${approvalId}/decision`,
      headers: { cookie: otherCookie },
      payload: { decision: "approved" }
    });
    expect(forbiddenDecision.statusCode).toBe(404);

    const otherAudits = await app.inject({
      method: "GET",
      url: "/api/audits?limit=20",
      headers: { cookie: otherCookie }
    });
    expect(otherAudits.statusCode).toBe(200);
    expect(otherAudits.json().audits.some((entry: { action: string }) => entry.action === "session.ensure")).toBe(
      false
    );
  });

  // ── Hermes sync adapter tests ──────────────────────────────────────────

  describe("/api/hermes/research", () => {
    it("rejects unauthenticated requests", async () => {
      const app = await createTestApp(openApps);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/research",
        payload: { prompt: "test prompt long enough" },
      });
      expect(res.statusCode).toBe(401);
    });

    it("rejects missing prompt", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/research",
        headers: { cookie },
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects short prompt", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/research",
        headers: { cookie },
        payload: { prompt: "hi" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("returns an explainable prerequisite block when tmux is disabled", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/research",
        headers: { cookie },
        payload: { prompt: "What is the server time?" },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe("blocked_prerequisite");
      expect(body.sessionId).toBeTruthy();
      expect(body.output.explanation.neededToContinue).toContain("Enable the tmux backend.");
    }, 15000);

    it("reuses an existing session when sessionId is provided", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const session = await createSession(app, cookie, "research-reuse");
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/research",
        headers: { cookie },
        payload: { prompt: "test prompt long enough", sessionId: session.id },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().sessionId).toBe(session.id);
    }, 15000);
  });

  describe("/api/hermes/runbook", () => {
    it("rejects unauthenticated requests", async () => {
      const app = await createTestApp(openApps);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        payload: { prompt: "test prompt long enough" },
      });
      expect(res.statusCode).toBe(401);
    });

    it("rejects missing prompt", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        headers: { cookie },
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it("rejects short prompt", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        headers: { cookie },
        payload: { prompt: "short" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("returns an explainable prerequisite block when execution is unavailable", async () => {
      const app = await createTestApp(openApps);
      const cookie = await login(app);
      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        headers: { cookie },
        payload: { prompt: "Do something complex that needs a runbook" },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe("blocked_prerequisite");
      expect(body.sessionId).toBeTruthy();
    }, 15000);

    it("blocks execution when safety review says blocked", async () => {
      const blockedRunner: SafetyReviewRunner = async () => ({
        actorId: "safety-agent",
        verdict: "blocked",
        summary: "test blocked",
        details: {
          schemaVersion: "v1", source: "test", parserVersion: "v1", parseStatus: "ok",
          runbookId: "test", runbookVersionHash: "abc", scriptIds: [], integration: "host-tmux",
          requiresApproval: false, privilegedHelperRequested: false,
          sessionId: null, trigger: "manual", scheduleId: null, riskClass: "low",
          hazards: [], blastRadius: "none", expectedImpact: "none", rollbackHint: "none",
          operatorChecks: [], model: null, exitCode: 0,
          startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
          durationMs: 0, inputHash: "abc", outputHash: "abc",
          modelVerdict: "blocked", effectiveVerdict: "blocked",
        },
      });
      const app = await createTestApp(openApps, {}, { safetyReviewRunner: blockedRunner });
      const cookie = await login(app);

      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        headers: { cookie },
        payload: { prompt: "Delete all files under /etc/nginx/" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("blocked_prerequisite");
    }, 15000);

    it("requires approval when safety review says approval_required", async () => {
      const approvalRunner: SafetyReviewRunner = async () => ({
        actorId: "safety-agent",
        verdict: "approval_required",
        summary: "requires human approval",
        details: {
          schemaVersion: "v1", source: "test", parserVersion: "v1", parseStatus: "ok",
          runbookId: "test", runbookVersionHash: "abc", scriptIds: [], integration: "host-tmux",
          requiresApproval: false, privilegedHelperRequested: false,
          sessionId: null, trigger: "manual", scheduleId: null, riskClass: "low",
          hazards: ["system restart"], blastRadius: "service scope",
          expectedImpact: "service restart", rollbackHint: "revert config",
          operatorChecks: [], model: null, exitCode: 0,
          startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
          durationMs: 0, inputHash: "abc", outputHash: "abc",
          modelVerdict: "approval_required", effectiveVerdict: "approval_required",
        },
      });
      const app = await createTestApp(openApps, {}, { safetyReviewRunner: approvalRunner });
      const cookie = await login(app);

      const res = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        headers: { cookie },
        payload: { prompt: "Restart the Apache web server please" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe("blocked_prerequisite");
    }, 15000);

    it("records and explains an operator rejection for a red Hermes job", async () => {
      const dbPath = createTempDbPath(tempDirectories);
      const app = await createTestApp(openApps, { dbPath });
      const cookie = await login(app);
      const created = await app.inject({
        method: "POST",
        url: "/api/hermes/runbook",
        headers: { cookie },
        payload: { prompt: "Prepare a reviewed network exposure change with rollback" },
      });
      const jobId = created.json().id as string;
      const sqlite = new BetterSqlite3(dbPath);
      sqlite.prepare("UPDATE jobs SET status = ?, output_json = ? WHERE id = ?").run(
        "blocked_user_approval",
        JSON.stringify({
          explanation: { intent: "Expose a new service", phase: "finished" },
          policy: { rollbackAvailable: true },
          proposalPath: path.join(path.dirname(dbPath), "proposals", `${jobId}.md`),
        }),
        jobId,
      );
      sqlite.close();

      const rejected = await app.inject({
        method: "POST",
        url: `/api/hermes/jobs/${jobId}/approval`,
        headers: { cookie },
        payload: { decision: "rejected", reason: "Do not expose this service" },
      });

      expect(rejected.statusCode).toBe(200);
      expect(rejected.json().job.status).toBe("rejected");
      expect(rejected.json().job.output.explanation).toMatchObject({
        intent: "Expose a new service",
        reason: "Do not expose this service",
        rollbackAvailable: true,
      });
    });

    it("allows an admin to inspect and reject an automation-owned Hermes approval", async () => {
      const dbPath = createTempDbPath(tempDirectories);
      const app = await createTestApp(openApps, { dbPath }, {
        bootstrapUsers: [{ username: "hermes-automation", password: "unusable-random-password", role: "automation" }],
      });
      const adminCookie = await login(app);
      const database = new (await import("../src/db.js")).CockpitDatabase(dbPath);
      database.initialize();
      const automation = database.authenticateUser("hermes-automation", "unusable-random-password")!;
      const session = database.upsertSession({
        name: "hermes-owned-approval",
        ownerId: automation.id,
        tmuxSessionName: "cockpit-hermes-owned-approval",
        tmuxBackend: "tmux",
        terminalUrl: null,
      });
      const job = database.createJob({
        sessionId: session.id,
        kind: "runbook",
        subjectId: "hermes-change",
        status: "blocked_user_approval",
        requiresApproval: false,
        output: {
          explanation: { intent: "Deploy reviewed Email Archive image", phase: "finished" },
          policy: { rollbackAvailable: true },
        },
      });
      database.close();

      const inspected = await app.inject({
        method: "GET",
        url: `/api/hermes/jobs/${job.id}`,
        headers: { cookie: adminCookie },
      });
      expect(inspected.statusCode).toBe(200);
      expect(inspected.json().job.id).toBe(job.id);

      const rejected = await app.inject({
        method: "POST",
        url: `/api/hermes/jobs/${job.id}/approval`,
        headers: { cookie: adminCookie },
        payload: { decision: "rejected", reason: "Test operator rejection" },
      });
      expect(rejected.statusCode).toBe(200);
      expect(rejected.json().job.status).toBe("rejected");
    });
  });

  // Der Zustandsbereich für Borg: read-only, über die typisierte Leseaktion
  // `borg.status`. Die Tests schieben die Helfer-Ausgabe ein, damit die Route
  // ohne Host prüfbar ist — gemessen wird im echten Betrieb.
  describe("borg status", () => {
    const borgReport = [
      "cockpit-borg-action status — 2026-09-28T11:40:00+02:00",
      "== DATEN (cockpit-borg-status/v1) ==",
      "measured_at=2026-09-28T11:40:00+02:00",
      "host=vmd61162.contaboserver.net",
      "role=vps",
      "timer_unit=borgmatic.timer",
      "timer_active=active",
      "timer_next=2026-09-29T23:53:08Z",
      "last_run_start=2026-09-28T02:26:10+02:00",
      "last_run_end=2026-09-28T02:56:06+02:00",
      "last_run_result=success",
      "last_run_exit=0",
      "maintenance_running=no",
      "maintenance_unit=cockpit-borg-check-20260921T034512Z",
      "maintenance_kind=check",
      "maintenance_rc=2",
      "maintenance_end=2026-09-21T05:12:44+02:00",
      "maintenance_source=unit-journal",
      "scheduled_check=skipped",
      "scheduled_check_at=2026-09-28T02:56:05+02:00",
      // Die Ausgabe des Helfers kann Zugangsdaten enthalten (borgmatic schreibt
      // z. B. eine Passphrase mit). Die Anzeige darf nur die weißgelisteten
      // Felder übernehmen — deshalb steht der Wert hier im Bericht.
      "passphrase=hunter2",
      "",
    ].join("\n");

    it("verlangt Anmeldung und gibt einem fremden Token keinen Einblick", async () => {
      const dbPath = createTempDbPath(tempDirectories);
      const app = await createTestApp(openApps, { dbPath }, {
        bootstrapUsers: [{ username: "hermes-automation", password: "unusable-random-password", role: "automation" }],
        borgStatusReader: async () => borgReport,
      });

      const anonymous = await app.inject({ method: "GET", url: "/api/borg/status" });
      expect(anonymous.statusCode).toBe(401);

      const database = new (await import("../src/db.js")).CockpitDatabase(dbPath);
      database.initialize();
      const automation = database.authenticateUser("hermes-automation", "unusable-random-password")!;
      // Ohne den Scope dieser Route bleibt sie zu — die Anzeige ist kein
      // Nebeneingang zum Backup-Betrieb.
      const token = database.rotateApiToken(automation.id, "hermes", ["GET /api/runbooks"]);
      database.close();

      const forbidden = await app.inject({ method: "GET", url: "/api/borg/status", headers: { authorization: `Bearer ${token}` } });
      expect(forbidden.statusCode).toBe(403);
    });

    it("zeigt letzter Lauf, Exit-Status und Check-Ergebnis samt Quelle", async () => {
      const app = await createTestApp(openApps, {}, { borgStatusReader: async () => borgReport });
      const cookie = await login(app);

      const response = await app.inject({ method: "POST", url: "/api/borg/status/refresh", headers: { cookie } });
      expect(response.statusCode).toBe(200);

      const view = response.json();
      expect(view.state).toBe("fresh");
      expect(view.measuring).toBe(false);
      expect(view.measuredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(view.borg.host).toBe("vmd61162.contaboserver.net");
      expect(view.borg.lastRun.end).toBe("2026-09-28T02:56:06+02:00");
      expect(view.borg.lastRun.result).toBe("success");
      expect(view.borg.lastRun.exitStatus).toBe(0);
      expect(view.borg.lastRun.source).toContain("journalctl -u borgmatic");
      expect(view.borg.check.state).toBe("failed");
      expect(view.borg.check.rc).toBe(2);
      expect(view.borg.check.at).toBe("2026-09-21T05:12:44+02:00");
      expect(view.borg.check.source).toBe("journalctl -u cockpit-borg-check-20260921T034512Z");
      // Der übersprungene Nachtcheck steht getrennt: er sieht grün aus, ist
      // aber kein Check.
      expect(view.borg.scheduledCheck.state).toBe("skipped");
      // Die Passphrase aus dem Bericht darf nicht mitkommen. Eine Zusicherung
      // gegen das Wort "passphrase" konnte hier nie scheitern — die Vorlage
      // enthielt vorher keine. Jetzt steht der Wert im Bericht und muss fallen.
      expect(JSON.stringify(view)).not.toContain("hunter2");
    });

    it("sagt ohne Helfer ehrlich failed, statt Werte zu erfinden — und ohne Pfad in der Anzeige", async () => {
      const app = await createTestApp(openApps, {}, {
        borgStatusReader: async () => { throw new Error("sudo: /usr/local/sbin/cockpit-borg-action: command not found"); },
      });
      const cookie = await login(app);

      const response = await app.inject({ method: "POST", url: "/api/borg/status/refresh", headers: { cookie } });
      expect(response.statusCode).toBe(200);
      expect(response.json().state).toBe("failed");
      expect(response.json().borg).toBeNull();
      expect(response.json().note).toContain("command not found");
      expect(response.json().note).not.toContain("/usr/local/sbin");
    });

    it("stösst beim GET eine veraltete Messung an und antwortet sofort", async () => {
      let reads = 0;
      const app = await createTestApp(openApps, {}, {
        borgStatusReader: async () => { reads += 1; return borgReport; },
      });
      const cookie = await login(app);

      const first = await app.inject({ method: "GET", url: "/api/borg/status", headers: { cookie } });
      expect(first.statusCode).toBe(200);
      // "antwortet sofort": die Messung laeuft noch, also "measuring" - nicht
      // "fresh". Eine Liste ["measuring","fresh"] liesse eine wartende Route durch.
      expect(first.json().state).toBe("measuring");

      await new Promise((resolve) => setTimeout(resolve, 20));
      const second = await app.inject({ method: "GET", url: "/api/borg/status", headers: { cookie } });
      expect(second.json().state).toBe("fresh");
      expect(reads).toBe(1);
    });

    it("misst über refresh höchstens alle 60 s und schreibt je Messung eine Logzeile", async () => {
      let reads = 0;
      const lines: string[] = [];
      const app = await createTestApp(openApps, {}, {
        borgStatusReader: async () => { reads += 1; return borgReport; },
        borgStatusLog: (line) => lines.push(line),
      });
      const cookie = await login(app);

      const first = await app.inject({ method: "POST", url: "/api/borg/status/refresh", headers: { cookie } });
      const second = await app.inject({ method: "POST", url: "/api/borg/status/refresh", headers: { cookie } });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(reads).toBe(1);
      // Der gedrosselte Aufruf liefert den letzten Stand, keinen leeren.
      expect(second.json().state).toBe("fresh");
      expect(second.json().measuredAt).toBe(first.json().measuredAt);
      expect(second.json().borg.host).toBe("vmd61162.contaboserver.net");

      expect(lines).toHaveLength(1);
      const [line] = lines;
      expect(line).toMatch(/^borg-status: Messung gestartet \(refresh\) \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(line).not.toContain("/usr/local/sbin");
      expect(line).not.toContain("/");
      expect(line).not.toContain("10.0.0.5");
      expect(line).not.toContain("passphrase");
    });
  });
});
