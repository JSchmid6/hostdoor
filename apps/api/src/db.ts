import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import BetterSqlite3 from "better-sqlite3";
import type {
  ApprovalRecord,
  ApprovalStatus,
  AuditRecord,
  CockpitSession,
  ExecutionPlan,
  ExecutionReview,
  ExecutionRiskClass,
  JobRecord,
  JobStatus,
  PlanStatus,
  PlanTargetType,
  ScheduledRunbook,
  ScheduledRunbookMode,
  ScheduledRunbookStatus,
  SessionStatus,
  TerminalBridge,
  TmuxBackend,
  UserSummary
} from "@wireguard-ops-cockpit/domain";
import { createAuthToken, hashPassword, hashAuthToken, verifyPassword } from "./auth.js";
import { JobEventStore } from "./job-events.js";

type SqliteValue = string | number | null;

export interface TelegramOffer {
  id: string;
  jobId: string;
  nonceHash: string;
  binding: string;
  chatId: string;
  messageId: number;
  textHash: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
}

interface TelegramOfferRow {
  id: string;
  job_id: string;
  nonce_hash: string;
  binding: string;
  chat_id: string;
  message_id: number;
  text_hash: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

function mapTelegramOffer(row: TelegramOfferRow): TelegramOffer {
  return {
    id: row.id, jobId: row.job_id, nonceHash: row.nonce_hash, binding: row.binding, chatId: row.chat_id,
    messageId: row.message_id, textHash: row.text_hash, createdAt: row.created_at, expiresAt: row.expires_at, usedAt: row.used_at,
  };
}

interface SessionRow {
  id: string;
  name: string;
  status: string;
  owner_id: string | null;
  tmux_session_name: string;
  tmux_backend: TmuxBackend;
  terminal_url: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at: string;
}

interface JobRow {
  id: string;
  session_id: string | null;
  kind: string;
  subject_id: string | null;
  status: JobStatus;
  requires_approval: number;
  approval_id: string | null;
  output_json: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface ApprovalRow {
  id: string;
  job_id: string;
  status: ApprovalStatus;
  requested_by: string;
  decided_by: string | null;
  reason: string | null;
  created_at: string;
  decided_at: string | null;
}

interface AuditRow {
  id: string;
  actor_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  details_json: string;
  created_at: string;
}

interface ExecutionPlanRow {
  id: string;
  session_id: string | null;
  target_type: PlanTargetType;
  target_id: string;
  requested_by: string;
  status: PlanStatus;
  risk_class: ExecutionRiskClass;
  requires_approval: number;
  approval_id: string | null;
  executed_job_id: string | null;
  plan_hash: string;
  plan_summary: string;
  normalized_input_json: string;
  planner_review_json: string;
  safety_review_json: string;
  policy_review_json: string;
  pre_execution_hook_json: string;
  runtime_hook_json: string;
  post_execution_hook_json: string;
  created_at: string;
  updated_at: string;
}

interface ScheduledRunbookRow {
  id: string;
  owner_id: string;
  runbook_id: string;
  session_id: string;
  schedule_type: "weekly";
  weekday: number;
  time_utc: string;
  timezone: string;
  requested_mode: ScheduledRunbookMode;
  effective_mode: ScheduledRunbookMode;
  status: ScheduledRunbookStatus;
  runbook_version_hash: string;
  last_planned_at: string | null;
  last_run_at: string | null;
  next_run_at: string;
  created_at: string;
  updated_at: string;
}

interface UserRow extends UserSummary {
  password_hash: string;
}

interface ApiTokenRow extends UserSummary {
  scopes_json: string;
}

interface SessionRuntimeTarget {
  id: string;
  name: string;
  tmuxSessionName: string;
  tmuxBackend: TmuxBackend;
}

function now(): string {
  return new Date().toISOString();
}

function ensureParentDirectory(filePath: string): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
}

function parseJsonValue(value: string | null): Record<string, unknown> | null {
  if (!value) {
    return null;
  }

  return JSON.parse(value) as Record<string, unknown>;
}

function stringifyJsonValue(value: Record<string, unknown> | null | undefined): string | null {
  if (!value) {
    return null;
  }

  return JSON.stringify(value);
}

function parseReviewValue(value: string): ExecutionReview {
  return JSON.parse(value) as ExecutionReview;
}

function stringifyReviewValue(value: ExecutionReview): string {
  return JSON.stringify(value);
}

function terminalBridge(terminalUrl: string | null, tmuxBackend: TmuxBackend, tmuxSessionName: string): TerminalBridge {
  if (terminalUrl) {
    return {
      terminalUrl,
      status: "configured",
      note: "Browser terminal attachment is delegated to an external ttyd-compatible bridge."
    };
  }

  return {
    terminalUrl: null,
    status: "pending_integration",
    note:
      tmuxBackend === "tmux"
        ? `The tmux session exists on the host. Until a browser terminal is configured, attach manually with: sudo -u wgops tmux attach -t ${tmuxSessionName}`
        : "The session model is active, but tmux integration is disabled in this runtime."
  };
}

export class CockpitDatabase {
  private readonly database: BetterSqlite3.Database;
  // Ereignisjournal der Jobs (job-events.ts); schreibt nur, wenn eingeschaltet.
  readonly jobEvents: JobEventStore;

  constructor(filePath: string) {
    if (filePath !== ":memory:") {
      ensureParentDirectory(filePath);
    }

    this.database = new BetterSqlite3(filePath);
    this.database.pragma("journal_mode = WAL");
    this.jobEvents = new JobEventStore(this.database);
  }

  initialize(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        label TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS cockpit_sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        owner_id TEXT,
        tmux_session_name TEXT NOT NULL,
        tmux_backend TEXT NOT NULL,
        terminal_url TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        FOREIGN KEY (owner_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        kind TEXT NOT NULL,
        subject_id TEXT,
        status TEXT NOT NULL,
        requires_approval INTEGER NOT NULL,
        approval_id TEXT,
        output_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (session_id) REFERENCES cockpit_sessions(id)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        decided_by TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        FOREIGN KEY (job_id) REFERENCES jobs(id),
        FOREIGN KEY (requested_by) REFERENCES users(id),
        FOREIGN KEY (decided_by) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS execution_plans (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL,
        risk_class TEXT NOT NULL,
        requires_approval INTEGER NOT NULL,
        approval_id TEXT,
        executed_job_id TEXT,
        plan_hash TEXT NOT NULL,
        plan_summary TEXT NOT NULL,
        normalized_input_json TEXT NOT NULL,
        planner_review_json TEXT NOT NULL,
        safety_review_json TEXT NOT NULL,
        policy_review_json TEXT NOT NULL,
        pre_execution_hook_json TEXT NOT NULL,
        runtime_hook_json TEXT NOT NULL,
        post_execution_hook_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES cockpit_sessions(id),
        FOREIGN KEY (approval_id) REFERENCES approvals(id),
        FOREIGN KEY (executed_job_id) REFERENCES jobs(id),
        FOREIGN KEY (requested_by) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS audits (
        id TEXT PRIMARY KEY,
        actor_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (actor_id) REFERENCES users(id)
      );

      -- Jochens Ja per Telegram (card t_1e9bc441, telegram-approval.ts): one
      -- offer per job, the nonce only as its hash, single use.
      CREATE TABLE IF NOT EXISTS telegram_offers (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE,
        nonce_hash TEXT NOT NULL UNIQUE,
        binding TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        text_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        FOREIGN KEY (job_id) REFERENCES jobs(id)
      );

      CREATE TABLE IF NOT EXISTS scheduled_runbooks (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        runbook_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        schedule_type TEXT NOT NULL,
        weekday INTEGER NOT NULL,
        time_utc TEXT NOT NULL,
        timezone TEXT NOT NULL,
        requested_mode TEXT NOT NULL,
        effective_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        runbook_version_hash TEXT NOT NULL,
        last_planned_at TEXT,
        last_run_at TEXT,
        next_run_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (owner_id) REFERENCES users(id),
        FOREIGN KEY (session_id) REFERENCES cockpit_sessions(id)
      );
      CREATE TABLE IF NOT EXISTS dynamic_runbooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL,
        requires_approval INTEGER NOT NULL DEFAULT 0,
        privileged_helper BOOLEAN NOT NULL DEFAULT 0,
        script_id TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (created_by) REFERENCES users(id)
      );
      CREATE TABLE IF NOT EXISTS runbook_results (
        id TEXT PRIMARY KEY,
        runbook_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        output_text TEXT,
        output_path TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES cockpit_sessions(id)
      );
    `);
    this.jobEvents.initialize();

    const cockpitSessionColumns = this.database
      .prepare("PRAGMA table_info(cockpit_sessions)")
      .all() as Array<{ name: string }>;
    if (!cockpitSessionColumns.some((column) => column.name === "owner_id")) {
      this.database.exec("ALTER TABLE cockpit_sessions ADD COLUMN owner_id TEXT REFERENCES users(id)");
    }
  }

  seedAdmin(username: string, password: string): void {
    const userCount = this.database.prepare("SELECT COUNT(*) as count FROM users").get() as { count: number };
    if (userCount.count > 0) {
      return;
    }

    const passwordHash = hashPassword(password);
    this.database
      .prepare(
        "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)"
      )
      .run(randomUUID(), username, passwordHash, now());
  }

  createUser(username: string, password: string, role: UserSummary["role"] = "admin"): UserSummary {
    const existing = this.database
      .prepare("SELECT id, username, role FROM users WHERE username = ?")
      .get(username) as UserSummary | undefined;
    if (existing) {
      return existing;
    }

    const id = randomUUID();
    this.database
      .prepare(
        "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, username, hashPassword(password), role, now());

    return { id, username, role };
  }

  getUserByUsername(username: string): UserSummary | null {
    const row = this.database
      .prepare("SELECT id, username, role FROM users WHERE username = ?")
      .get(username) as UserSummary | undefined;

    return row || null;
  }

  getUserById(userId: string): UserSummary | null {
    const row = this.database
      .prepare("SELECT id, username, role FROM users WHERE id = ?")
      .get(userId) as UserSummary | undefined;

    return row || null;
  }

  authenticateUser(username: string, password: string): UserSummary | null {
    const row = this.database
      .prepare("SELECT id, username, role, password_hash FROM users WHERE username = ?")
      .get(username) as UserRow | undefined;

    if (!row || !verifyPassword(password, row.password_hash)) {
      return null;
    }

    return { id: row.id, username: row.username, role: row.role };
  }

  updateUserPassword(username: string, password: string): void {
    const user = this.database.prepare("SELECT id FROM users WHERE username = ?").get(username) as { id: string } | undefined;
    if (!user) throw new Error("user not found");
    this.database.transaction(() => {
      this.database.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(password), user.id);
      this.database.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(user.id);
    })();
  }

  rotateApiToken(userId: string, label: string, scopes: string[]): string {
    const token = createAuthToken();
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM api_tokens WHERE user_id = ? AND label = ?").run(userId, label);
      this.database.prepare(
        "INSERT INTO api_tokens (id, user_id, label, token_hash, scopes_json, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)"
      ).run(randomUUID(), userId, label, token.hash, JSON.stringify([...new Set(scopes)].sort()), now());
    })();
    return `cpt_${token.raw}`;
  }

  findUserByApiToken(rawToken: string): { actor: UserSummary; scopes: string[] } | null {
    if (!rawToken.startsWith("cpt_")) return null;
    const tokenHash = hashAuthToken(rawToken.slice(4));
    const row = this.database.prepare(
      `SELECT users.id, users.username, users.role, api_tokens.scopes_json
       FROM api_tokens JOIN users ON users.id = api_tokens.user_id
       WHERE api_tokens.token_hash = ?`
    ).get(tokenHash) as ApiTokenRow | undefined;
    if (!row) return null;
    this.database.prepare("UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?").run(now(), tokenHash);
    let scopes: string[] = [];
    try { scopes = JSON.parse(row.scopes_json) as string[]; } catch { return null; }
    return { actor: { id: row.id, username: row.username, role: row.role }, scopes };
  }

  issueAuthSession(userId: string, ttlHours: number): string {
    this.pruneExpiredSessions();
    const token = createAuthToken();
    const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();

    this.database
      .prepare(
        "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(randomUUID(), userId, token.hash, expiresAt, now());

    return token.raw;
  }

  findUserByAuthToken(rawToken: string): UserSummary | null {
    this.pruneExpiredSessions();

    const row = this.database
      .prepare(
        `SELECT users.id, users.username, users.role
         FROM auth_sessions
         JOIN users ON users.id = auth_sessions.user_id
         WHERE auth_sessions.token_hash = ?`
      )
      .get(hashAuthToken(rawToken)) as UserSummary | undefined;

    return row || null;
  }

  revokeAuthToken(rawToken: string): void {
    this.database.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(hashAuthToken(rawToken));
  }

  private pruneExpiredSessions(): void {
    this.database.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now());
  }

  listSessions(): CockpitSession[] {
    const rows = this.database
      .prepare(
        "SELECT * FROM cockpit_sessions ORDER BY datetime(last_activity_at) DESC, datetime(created_at) DESC"
      )
      .all() as SessionRow[];

    return rows.map((row) => this.mapSession(row));
  }

  listSessionsForActor(actorId: string): CockpitSession[] {
    const rows = this.database
      .prepare(
        "SELECT * FROM cockpit_sessions WHERE owner_id = ? ORDER BY datetime(last_activity_at) DESC, datetime(created_at) DESC"
      )
      .all(actorId) as SessionRow[];

    return rows.map((row) => this.mapSession(row));
  }

  getSessionById(id: string): CockpitSession | null {
    const row = this.database.prepare("SELECT * FROM cockpit_sessions WHERE id = ?").get(id) as
      | SessionRow
      | undefined;

    return row ? this.mapSession(row) : null;
  }

  getSessionByIdForActor(id: string, actorId: string): CockpitSession | null {
    const row = this.database
      .prepare("SELECT * FROM cockpit_sessions WHERE id = ? AND owner_id = ?")
      .get(id, actorId) as SessionRow | undefined;

    return row ? this.mapSession(row) : null;
  }

  getSessionRuntimeTarget(id: string): SessionRuntimeTarget | null {
    const row = this.database.prepare("SELECT * FROM cockpit_sessions WHERE id = ?").get(id) as
      | SessionRow
      | undefined;

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      name: row.name,
      tmuxSessionName: row.tmux_session_name,
      tmuxBackend: row.tmux_backend
    };
  }

  getSessionRuntimeTargetForActor(id: string, actorId: string): SessionRuntimeTarget | null {
    const row = this.database
      .prepare("SELECT * FROM cockpit_sessions WHERE id = ? AND owner_id = ?")
      .get(id, actorId) as SessionRow | undefined;

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      name: row.name,
      tmuxSessionName: row.tmux_session_name,
      tmuxBackend: row.tmux_backend
    };
  }

  upsertSession(input: {
    name: string;
    ownerId: string;
    tmuxSessionName: string;
    tmuxBackend: TmuxBackend;
    terminalUrl: string | null;
  }): CockpitSession {
    const existing = this.database
      .prepare("SELECT * FROM cockpit_sessions WHERE name = ?")
      .get(input.name) as SessionRow | undefined;
    const timestamp = now();

    if (existing) {
      if (existing.owner_id && existing.owner_id !== input.ownerId) {
        throw new Error("session name already belongs to another operator");
      }

      this.database
        .prepare(
          `UPDATE cockpit_sessions
           SET status = 'active', owner_id = ?, tmux_session_name = ?, tmux_backend = ?, terminal_url = ?, updated_at = ?, last_activity_at = ?
           WHERE id = ?`
        )
        .run(
          input.ownerId,
          input.tmuxSessionName,
          input.tmuxBackend,
          input.terminalUrl,
          timestamp,
          timestamp,
          existing.id
        );
      return this.getSessionById(existing.id)!;
    }

    const id = randomUUID();
    this.database
      .prepare(
        `INSERT INTO cockpit_sessions
         (id, name, status, owner_id, tmux_session_name, tmux_backend, terminal_url, created_at, updated_at, last_activity_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.ownerId,
        input.tmuxSessionName,
        input.tmuxBackend,
        input.terminalUrl,
        timestamp,
        timestamp,
        timestamp
      );

    return this.getSessionById(id)!;
  }

  setSessionStatus(sessionId: string, status: SessionStatus): void {
    this.database
      .prepare("UPDATE cockpit_sessions SET status = ?, updated_at = ? WHERE id = ? AND status <> ?")
      .run(status, now(), sessionId, status);
  }

  // Brings the status of every tmux-backed session in line with the tmux
  // sessions that actually exist (liveNames). Returns the ids it ended.
  syncTmuxSessionStatus(liveNames: string[]): string[] {
    const live = new Set(liveNames);
    const rows = this.database
      .prepare("SELECT id, status, tmux_session_name FROM cockpit_sessions WHERE tmux_backend = 'tmux'")
      .all() as Array<Pick<SessionRow, "id" | "status" | "tmux_session_name">>;
    const ended: string[] = [];
    for (const row of rows) {
      const status: SessionStatus = live.has(row.tmux_session_name) ? "active" : "ended";
      if (row.status === status) continue;
      this.setSessionStatus(row.id, status);
      if (status === "ended") ended.push(row.id);
    }
    return ended;
  }

  recordSessionActivity(sessionId: string): void {
    const timestamp = now();
    this.database
      .prepare("UPDATE cockpit_sessions SET updated_at = ?, last_activity_at = ? WHERE id = ?")
      .run(timestamp, timestamp, sessionId);
  }

  updateSessionTerminalUrl(sessionId: string, terminalUrl: string | null): CockpitSession {
    this.database
      .prepare("UPDATE cockpit_sessions SET terminal_url = ?, updated_at = ? WHERE id = ?")
      .run(terminalUrl, now(), sessionId);

    return this.getSessionById(sessionId)!;
  }

  createJob(input: {
    sessionId: string | null;
    kind: string;
    subjectId: string | null;
    status: JobStatus;
    requiresApproval: boolean;
    approvalId?: string | null;
    output?: Record<string, unknown> | null;
    completedAt?: string | null;
  }): JobRecord {
    const id = randomUUID();
    const timestamp = now();

    const event = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO jobs
           (id, session_id, kind, subject_id, status, requires_approval, approval_id, output_json, created_at, updated_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.sessionId,
          input.kind,
          input.subjectId,
          input.status,
          input.requiresApproval ? 1 : 0,
          input.approvalId || null,
          stringifyJsonValue(input.output),
          timestamp,
          timestamp,
          input.completedAt || null
        );
      return this.jobEvents.enabled ? this.jobEvents.recordChange(null, this.getJob(id)!) : null;
    })();
    this.jobEvents.publish(event);

    return this.getJob(id)!;
  }

  getJob(id: string): JobRecord | null {
    const row = this.database.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
    return row ? this.mapJob(row) : null;
  }

  getJobForActor(id: string, actorId: string): JobRecord | null {
    const row = this.database
      .prepare(
        `SELECT jobs.* FROM jobs
         JOIN cockpit_sessions ON cockpit_sessions.id = jobs.session_id
         WHERE jobs.id = ? AND cockpit_sessions.owner_id = ?`
      )
      .get(id, actorId) as JobRow | undefined;
    return row ? this.mapJob(row) : null;
  }

  getJobOwnerId(id: string): string | null {
    const row = this.database
      .prepare(
        `SELECT cockpit_sessions.owner_id AS owner_id FROM jobs
         JOIN cockpit_sessions ON cockpit_sessions.id = jobs.session_id
         WHERE jobs.id = ?`
      )
      .get(id) as { owner_id: string | null } | undefined;
    return row?.owner_id || null;
  }

  // Jobs of one subject that are still running — after a restart the API
  // picks up host runs it was watching (a reboot takes the API down too).
  listRunningJobs(subjectId: string): JobRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM jobs WHERE subject_id = ? AND status = 'running' ORDER BY datetime(created_at) ASC")
      .all(subjectId) as JobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  // Jobs eines Gegenstands in einem Zustand, älteste zuerst ("Wartet auf dich").
  listJobsByStatus(subjectId: string, status: JobStatus): JobRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM jobs WHERE subject_id = ? AND status = ? ORDER BY datetime(created_at) ASC")
      .all(subjectId, status) as JobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  // Finished jobs of a subject whose record names a commit (host door, card
  // t_81392ccb: which job installed and reviewed a stand), newest first.
  listCompletedJobsNaming(subjectId: string, sha: string, limit = 20): JobRecord[] {
    if (!/^[a-f0-9]{40}$/.test(sha)) return [];
    const rows = this.database
      .prepare("SELECT * FROM jobs WHERE subject_id = ? AND status = 'completed' AND instr(output_json, ?) > 0 ORDER BY datetime(updated_at) DESC LIMIT ?")
      .all(subjectId, sha, limit) as JobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  listRecentJobs(subjectId: string, limit = 3): JobRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM jobs WHERE subject_id = ? ORDER BY datetime(updated_at) DESC LIMIT ?")
      .all(subjectId, limit) as JobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  // Every job touched since a point in time, newest first, whatever its door:
  // the doorkeeper's record of recent runs and NOTBETRIEB jobs (card t_f9c7dcec).
  // No row limit: a flood of other jobs must not push a window out of the record.
  listJobsUpdatedSince(sinceIso: string): JobRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM jobs WHERE datetime(updated_at) >= datetime(?) ORDER BY datetime(created_at) DESC")
      .all(sinceIso) as JobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  listJobsForSession(sessionId: string): JobRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM jobs WHERE session_id = ? ORDER BY datetime(created_at) DESC")
      .all(sessionId) as JobRow[];
    return rows.map((row) => this.mapJob(row));
  }

  createExecutionPlan(input: {
    sessionId: string | null;
    targetType: PlanTargetType;
    targetId: string;
    requestedBy: string;
    status: PlanStatus;
    riskClass: ExecutionRiskClass;
    requiresApproval: boolean;
    approvalId?: string | null;
    executedJobId?: string | null;
    planHash: string;
    planSummary: string;
    normalizedInput: Record<string, unknown>;
    plannerReview: ExecutionReview;
    safetyReview: ExecutionReview;
    policyReview: ExecutionReview;
    preExecutionHook: ExecutionReview;
    runtimeHook: ExecutionReview;
    postExecutionHook: ExecutionReview;
  }): ExecutionPlan {
    const id = randomUUID();
    const timestamp = now();

    this.database
      .prepare(
        `INSERT INTO execution_plans
         (id, session_id, target_type, target_id, requested_by, status, risk_class, requires_approval, approval_id,
          executed_job_id, plan_hash, plan_summary, normalized_input_json, planner_review_json, safety_review_json,
          policy_review_json, pre_execution_hook_json, runtime_hook_json, post_execution_hook_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sessionId,
        input.targetType,
        input.targetId,
        input.requestedBy,
        input.status,
        input.riskClass,
        input.requiresApproval ? 1 : 0,
        input.approvalId || null,
        input.executedJobId || null,
        input.planHash,
        input.planSummary,
        JSON.stringify(input.normalizedInput),
        stringifyReviewValue(input.plannerReview),
        stringifyReviewValue(input.safetyReview),
        stringifyReviewValue(input.policyReview),
        stringifyReviewValue(input.preExecutionHook),
        stringifyReviewValue(input.runtimeHook),
        stringifyReviewValue(input.postExecutionHook),
        timestamp,
        timestamp
      );

    return this.getExecutionPlan(id)!;
  }

  getExecutionPlan(id: string): ExecutionPlan | null {
    const row = this.database.prepare("SELECT * FROM execution_plans WHERE id = ?").get(id) as
      | ExecutionPlanRow
      | undefined;
    return row ? this.mapExecutionPlan(row) : null;
  }

  createScheduledRunbook(input: {
    ownerId: string;
    runbookId: string;
    sessionId: string;
    weekday: number;
    timeUtc: string;
    timezone: string;
    requestedMode: ScheduledRunbookMode;
    effectiveMode: ScheduledRunbookMode;
    status: ScheduledRunbookStatus;
    runbookVersionHash: string;
    nextRunAt: string;
  }): ScheduledRunbook {
    const id = randomUUID();
    const timestamp = now();

    this.database
      .prepare(
        `INSERT INTO scheduled_runbooks
         (id, owner_id, runbook_id, session_id, schedule_type, weekday, time_utc, timezone, requested_mode, effective_mode,
          status, runbook_version_hash, last_planned_at, last_run_at, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'weekly', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`
      )
      .run(
        id,
        input.ownerId,
        input.runbookId,
        input.sessionId,
        input.weekday,
        input.timeUtc,
        input.timezone,
        input.requestedMode,
        input.effectiveMode,
        input.status,
        input.runbookVersionHash,
        input.nextRunAt,
        timestamp,
        timestamp
      );

    return this.getScheduledRunbook(id)!;
  }

  getScheduledRunbook(id: string): ScheduledRunbook | null {
    const row = this.database.prepare("SELECT * FROM scheduled_runbooks WHERE id = ?").get(id) as
      | ScheduledRunbookRow
      | undefined;
    return row ? this.mapScheduledRunbook(row) : null;
  }

  getScheduledRunbookForActor(id: string, actorId: string): ScheduledRunbook | null {
    const row = this.database
      .prepare("SELECT * FROM scheduled_runbooks WHERE id = ? AND owner_id = ?")
      .get(id, actorId) as ScheduledRunbookRow | undefined;
    return row ? this.mapScheduledRunbook(row) : null;
  }

  listScheduledRunbooksForActor(actorId: string): ScheduledRunbook[] {
    const rows = this.database
      .prepare("SELECT * FROM scheduled_runbooks WHERE owner_id = ? ORDER BY datetime(created_at) DESC")
      .all(actorId) as ScheduledRunbookRow[];
    return rows.map((row) => this.mapScheduledRunbook(row));
  }

  listDueScheduledRunbooks(beforeIso: string, limit = 25): ScheduledRunbook[] {
    const rows = this.database
      .prepare(
        "SELECT * FROM scheduled_runbooks WHERE status = 'active' AND datetime(next_run_at) <= datetime(?) ORDER BY datetime(next_run_at) ASC LIMIT ?"
      )
      .all(beforeIso, limit) as ScheduledRunbookRow[];
    return rows.map((row) => this.mapScheduledRunbook(row));
  }

  updateScheduledRunbook(
    scheduleId: string,
    input: {
      requestedMode?: ScheduledRunbookMode;
      effectiveMode?: ScheduledRunbookMode;
      status?: ScheduledRunbookStatus;
      runbookVersionHash?: string;
      lastPlannedAt?: string | null;
      lastRunAt?: string | null;
      nextRunAt?: string;
    }
  ): ScheduledRunbook {
    const current = this.getScheduledRunbook(scheduleId);
    if (!current) {
      throw new Error("scheduled runbook not found");
    }

    this.database
      .prepare(
        `UPDATE scheduled_runbooks
         SET requested_mode = ?, effective_mode = ?, status = ?, runbook_version_hash = ?, last_planned_at = ?,
             last_run_at = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.requestedMode ?? current.requestedMode,
        input.effectiveMode ?? current.effectiveMode,
        input.status ?? current.status,
        input.runbookVersionHash ?? current.runbookVersionHash,
        input.lastPlannedAt !== undefined ? input.lastPlannedAt : current.lastPlannedAt,
        input.lastRunAt !== undefined ? input.lastRunAt : current.lastRunAt,
        input.nextRunAt ?? current.nextRunAt,
        now(),
        scheduleId
      );

    return this.getScheduledRunbook(scheduleId)!;
  }

  listExecutionPlansForSession(sessionId: string): ExecutionPlan[] {
    const rows = this.database
      .prepare("SELECT * FROM execution_plans WHERE session_id = ? ORDER BY datetime(created_at) DESC")
      .all(sessionId) as ExecutionPlanRow[];
    return rows.map((row) => this.mapExecutionPlan(row));
  }

  updateExecutionPlan(
    planId: string,
    input: {
      status?: PlanStatus;
      approvalId?: string | null;
      executedJobId?: string | null;
      planSummary?: string;
      normalizedInput?: Record<string, unknown>;
      plannerReview?: ExecutionReview;
      safetyReview?: ExecutionReview;
      policyReview?: ExecutionReview;
      preExecutionHook?: ExecutionReview;
      runtimeHook?: ExecutionReview;
      postExecutionHook?: ExecutionReview;
    }
  ): ExecutionPlan {
    const current = this.getExecutionPlan(planId);
    if (!current) {
      throw new Error("execution plan not found");
    }

    this.database
      .prepare(
        `UPDATE execution_plans
         SET status = ?, approval_id = ?, executed_job_id = ?, plan_summary = ?, normalized_input_json = ?,
             planner_review_json = ?, safety_review_json = ?, policy_review_json = ?, pre_execution_hook_json = ?,
             runtime_hook_json = ?, post_execution_hook_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        input.status ?? current.status,
        input.approvalId !== undefined ? input.approvalId : current.approvalId,
        input.executedJobId !== undefined ? input.executedJobId : current.executedJobId,
        input.planSummary ?? current.planSummary,
        JSON.stringify(input.normalizedInput ?? current.normalizedInput),
        stringifyReviewValue(input.plannerReview ?? current.plannerReview),
        stringifyReviewValue(input.safetyReview ?? current.safetyReview),
        stringifyReviewValue(input.policyReview ?? current.policyReview),
        stringifyReviewValue(input.preExecutionHook ?? current.preExecutionHook),
        stringifyReviewValue(input.runtimeHook ?? current.runtimeHook),
        stringifyReviewValue(input.postExecutionHook ?? current.postExecutionHook),
        now(),
        planId
      );

    return this.getExecutionPlan(planId)!;
  }

  updateJob(
    jobId: string,
    input: {
      status: JobStatus;
      approvalId?: string | null;
      output?: Record<string, unknown> | null;
      completedAt?: string | null;
    }
  ): JobRecord {
    const current = this.getJob(jobId);
    if (!current) {
      throw new Error("job not found");
    }

    const event = this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE jobs
           SET status = ?, approval_id = ?, output_json = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`
        )
        .run(
          input.status,
          input.approvalId ?? current.approvalId,
          stringifyJsonValue(input.output ?? current.output),
          now(),
          // null clears it (a job running again after the operator's approval); undefined keeps it.
          input.completedAt === undefined ? current.completedAt : input.completedAt,
          jobId
        );
      return this.jobEvents.enabled ? this.jobEvents.recordChange(current, this.getJob(jobId)!) : null;
    })();
    this.jobEvents.publish(event);

    return this.getJob(jobId)!;
  }

  listApprovals(status?: ApprovalStatus): ApprovalRecord[] {
    const statement = status
      ? this.database.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY datetime(created_at) DESC")
      : this.database.prepare("SELECT * FROM approvals ORDER BY datetime(created_at) DESC");
    const rows = (status ? statement.all(status) : statement.all()) as ApprovalRow[];
    return rows.map((row) => this.mapApproval(row));
  }

  listApprovalsForActor(actorId: string, status?: ApprovalStatus): ApprovalRecord[] {
    const statement = status
      ? this.database.prepare(
          "SELECT * FROM approvals WHERE requested_by = ? AND status = ? ORDER BY datetime(created_at) DESC"
        )
      : this.database.prepare("SELECT * FROM approvals WHERE requested_by = ? ORDER BY datetime(created_at) DESC");
    const rows = (status ? statement.all(actorId, status) : statement.all(actorId)) as ApprovalRow[];
    return rows.map((row) => this.mapApproval(row));
  }

  createApproval(input: {
    jobId: string;
    requestedBy: string;
    reason: string | null;
  }): ApprovalRecord {
    const id = randomUUID();
    const timestamp = now();
    this.database
      .prepare(
        `INSERT INTO approvals
         (id, job_id, status, requested_by, reason, created_at)
         VALUES (?, ?, 'pending', ?, ?, ?)`
      )
      .run(id, input.jobId, input.requestedBy, input.reason, timestamp);

    return this.getApproval(id)!;
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.database.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as
      | ApprovalRow
      | undefined;
    return row ? this.mapApproval(row) : null;
  }

  decideApproval(
    id: string,
    input: { status: Exclude<ApprovalStatus, "pending">; decidedBy: string; reason: string | null }
  ): ApprovalRecord {
    this.database
      .prepare(
        "UPDATE approvals SET status = ?, decided_by = ?, reason = ?, decided_at = ? WHERE id = ?"
      )
      .run(input.status, input.decidedBy, input.reason, now(), id);
    return this.getApproval(id)!;
  }

  createAudit(input: {
    actorId: string | null;
    action: string;
    targetType: string;
    targetId: string | null;
    details: Record<string, unknown>;
  }): AuditRecord {
    const id = randomUUID();
    const timestamp = now();
    this.database
      .prepare(
        "INSERT INTO audits (id, actor_id, action, target_type, target_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.actorId,
        input.action,
        input.targetType,
        input.targetId,
        JSON.stringify(input.details),
        timestamp
      );

    return this.getAudit(id)!;
  }

  listAudits(limit = 50): AuditRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM audits ORDER BY datetime(created_at) DESC LIMIT ?")
      .all(limit) as AuditRow[];
    return rows.map((row) => this.mapAudit(row));
  }

  listAuditsForActor(actorId: string, limit = 50): AuditRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM audits WHERE actor_id = ? ORDER BY datetime(created_at) DESC LIMIT ?")
      .all(actorId, limit) as AuditRow[];
    return rows.map((row) => this.mapAudit(row));
  }

  countAuditsSince(action: string, sinceIso: string): number {
    const row = this.database
      .prepare("SELECT COUNT(*) AS count FROM audits WHERE action = ? AND datetime(created_at) >= datetime(?)")
      .get(action, sinceIso) as { count: number };
    return row.count;
  }

  countAuditsSinceForRuntime(action: string, sinceIso: string, runtimeFingerprint: string): number {
    const row = this.database
      .prepare(
        "SELECT COUNT(*) AS count FROM audits WHERE action = ? AND datetime(created_at) >= datetime(?) AND json_extract(details_json, '$.runtimeFingerprint') = ?"
      )
      .get(action, sinceIso, runtimeFingerprint) as { count: number };
    return row.count;
  }

  // Für den Circuit Breaker: die Fehlläufe im Fenster unter dieser Laufzeit,
  // mit Job, Zeitpunkt und Vorgangsschlüssel (ältere Einträge ohne Schlüssel).
  listChangeFailuresSince(sinceIso: string, runtimeFingerprint: string): Array<{ jobId: string; at: string; key: string | null }> {
    const rows = this.database
      .prepare(
        "SELECT target_id, created_at, json_extract(details_json, '$.breakerKey') AS breaker_key FROM audits WHERE action = 'hermes.change.failed' AND datetime(created_at) >= datetime(?) AND json_extract(details_json, '$.runtimeFingerprint') = ? ORDER BY datetime(created_at) ASC"
      )
      .all(sinceIso, runtimeFingerprint) as Array<{ target_id: string | null; created_at: string; breaker_key: string | null }>;
    return rows.map((row) => ({ jobId: row.target_id ?? "", at: row.created_at, key: typeof row.breaker_key === "string" ? row.breaker_key : null }));
  }

  // Für "Wartet auf dich": gibt es zu diesem Ziel schon eine Entscheidung?
  hasAudit(action: string, targetId: string): boolean {
    const row = this.database
      .prepare("SELECT 1 AS hit FROM audits WHERE action = ? AND target_id = ? LIMIT 1")
      .get(action, targetId) as { hit: number } | undefined;
    return Boolean(row);
  }

  listAuditsSince(action: string, sinceIso: string, limit = 50): AuditRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM audits WHERE action = ? AND datetime(created_at) >= datetime(?) ORDER BY datetime(created_at) DESC LIMIT ?")
      .all(action, sinceIso, limit) as AuditRow[];
    return rows.map((row) => this.mapAudit(row));
  }

  getAudit(id: string): AuditRecord | null {
    const row = this.database.prepare("SELECT * FROM audits WHERE id = ?").get(id) as AuditRow | undefined;
    return row ? this.mapAudit(row) : null;
  }

  createTelegramOffer(input: Omit<TelegramOffer, "id" | "createdAt" | "usedAt">): TelegramOffer {
    const offer: TelegramOffer = { id: randomUUID(), ...input, createdAt: now(), usedAt: null };
    this.database
      .prepare("INSERT INTO telegram_offers (id, job_id, nonce_hash, binding, chat_id, message_id, text_hash, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)")
      .run(offer.id, offer.jobId, offer.nonceHash, offer.binding, offer.chatId, offer.messageId, offer.textHash, offer.createdAt, offer.expiresAt);
    return offer;
  }

  getTelegramOfferForJob(jobId: string): TelegramOffer | null {
    const row = this.database.prepare("SELECT * FROM telegram_offers WHERE job_id = ?").get(jobId) as TelegramOfferRow | undefined;
    return row ? mapTelegramOffer(row) : null;
  }

  getTelegramOfferByNonceHash(nonceHash: string): TelegramOffer | null {
    const row = this.database.prepare("SELECT * FROM telegram_offers WHERE nonce_hash = ?").get(nonceHash) as TelegramOfferRow | undefined;
    return row ? mapTelegramOffer(row) : null;
  }

  // Single use: only the first caller gets true (replay of the same tap fails).
  useTelegramOffer(id: string): boolean {
    return this.database.prepare("UPDATE telegram_offers SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now(), id).changes === 1;
  }

  close(): void {
    this.database.close();
  }

  private mapSession(row: SessionRow): CockpitSession {
    return {
      id: row.id,
      name: row.name,
      status: row.status === "ended" ? "ended" : "active",
      tmuxSessionName: row.tmux_session_name,
      tmuxBackend: row.tmux_backend,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastActivityAt: row.last_activity_at,
      terminal: terminalBridge(row.terminal_url, row.tmux_backend, row.tmux_session_name)
    };
  }

  private mapJob(row: JobRow): JobRecord {
    return {
      id: row.id,
      sessionId: row.session_id,
      kind: row.kind as JobRecord["kind"],
      subjectId: row.subject_id,
      status: row.status,
      requiresApproval: row.requires_approval === 1,
      approvalId: row.approval_id,
      output: parseJsonValue(row.output_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at
    };
  }

  private mapApproval(row: ApprovalRow): ApprovalRecord {
    return {
      id: row.id,
      jobId: row.job_id,
      status: row.status,
      requestedBy: row.requested_by,
      decidedBy: row.decided_by,
      reason: row.reason,
      createdAt: row.created_at,
      decidedAt: row.decided_at
    };
  }

  private mapAudit(row: AuditRow): AuditRecord {
    return {
      id: row.id,
      actorId: row.actor_id,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      details: parseJsonValue(row.details_json) || {},
      createdAt: row.created_at
    };
  }

  private mapExecutionPlan(row: ExecutionPlanRow): ExecutionPlan {
    return {
      id: row.id,
      sessionId: row.session_id,
      targetType: row.target_type,
      targetId: row.target_id,
      requestedBy: row.requested_by,
      status: row.status,
      riskClass: row.risk_class,
      requiresApproval: row.requires_approval === 1,
      approvalId: row.approval_id,
      executedJobId: row.executed_job_id,
      planHash: row.plan_hash,
      planSummary: row.plan_summary,
      normalizedInput: JSON.parse(row.normalized_input_json) as Record<string, unknown>,
      plannerReview: parseReviewValue(row.planner_review_json),
      safetyReview: parseReviewValue(row.safety_review_json),
      policyReview: parseReviewValue(row.policy_review_json),
      preExecutionHook: parseReviewValue(row.pre_execution_hook_json),
      runtimeHook: parseReviewValue(row.runtime_hook_json),
      postExecutionHook: parseReviewValue(row.post_execution_hook_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapScheduledRunbook(row: ScheduledRunbookRow): ScheduledRunbook {
    return {
      id: row.id,
      ownerId: row.owner_id,
      runbookId: row.runbook_id,
      sessionId: row.session_id,
      scheduleType: row.schedule_type,
      weekday: row.weekday,
      timeUtc: row.time_utc,
      timezone: row.timezone,
      requestedMode: row.requested_mode,
      effectiveMode: row.effective_mode,
      status: row.status,
      runbookVersionHash: row.runbook_version_hash,
      lastPlannedAt: row.last_planned_at,
      lastRunAt: row.last_run_at,
      nextRunAt: row.next_run_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  // --- Dynamic runbooks ---

  createDynamicRunbook(input: {
    id: string;
    name: string;
    summary: string;
    requiresApproval: boolean;
    privilegedHelper: boolean;
    scriptId: string;
    createdBy: string;
  }): void {
    this.database
      .prepare(
        `INSERT INTO dynamic_runbooks (id, name, summary, requires_approval, privileged_helper, script_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(input.id, input.name, input.summary, input.requiresApproval ? 1 : 0, input.privilegedHelper ? 1 : 0, input.scriptId, input.createdBy, new Date().toISOString());
  }

  listDynamicRunbooks(): Array<{ id: string; name: string; summary: string; requiresApproval: boolean; scriptId: string }> {
    const rows = this.database.prepare("SELECT * FROM dynamic_runbooks ORDER BY created_at DESC").all() as Array<Record<string, unknown>>;
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      name: r.name as string,
      summary: r.summary as string,
      requiresApproval: !!(r.requires_approval as number),
      scriptId: r.script_id as string,
    }));
  }

  deleteDynamicRunbook(id: string, actorId: string): boolean {
    const result = this.database.prepare("DELETE FROM dynamic_runbooks WHERE id = ? AND created_by = ?").run(id, actorId);
    return result.changes > 0;
  }

  // --- Runbook results ---

  saveRunbookResult(input: {
    id: string;
    runbookId: string;
    sessionId: string;
    status: string;
    exitCode: number | null;
    outputText: string;
    outputPath: string;
  }): void {
    this.database.prepare(
      "INSERT OR REPLACE INTO runbook_results (id, runbook_id, session_id, status, exit_code, output_text, output_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(input.id, input.runbookId, input.sessionId, input.status, input.exitCode, input.outputText, input.outputPath, new Date().toISOString());
  }

  getRunbookResults(runbookId: string): Array<Record<string, unknown>> {
    return this.database.prepare("SELECT * FROM runbook_results WHERE runbook_id = ? ORDER BY created_at DESC LIMIT 10").all(runbookId) as Array<Record<string, unknown>>;
  }

  getRunbookResultsForSession(sessionId: string): Array<Record<string, unknown>> {
    return this.database.prepare("SELECT * FROM runbook_results WHERE session_id = ? ORDER BY created_at DESC LIMIT 5").all(sessionId) as Array<Record<string, unknown>>;
  }

  getLatestPipelineRuns(): { lastPlanner: string | null; lastRunner: string | null; activeSessions: number } {
    const lastPlanner = this.database.prepare("SELECT created_at FROM runbook_results WHERE status = 'planned' ORDER BY created_at DESC LIMIT 1").get() as { created_at: string } | undefined;
    const lastRunner = this.database.prepare("SELECT created_at FROM runbook_results WHERE status = 'executed' ORDER BY created_at DESC LIMIT 1").get() as { created_at: string } | undefined;
    const active = this.database.prepare("SELECT COUNT(*) as count FROM cockpit_sessions WHERE status = 'active'").get() as { count: number };
    return {
      lastPlanner: lastPlanner?.created_at ?? null,
      lastRunner: lastRunner?.created_at ?? null,
      activeSessions: active?.count ?? 0,
    };
  }
}
