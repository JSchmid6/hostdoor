import path from "node:path";
import { fileURLToPath } from "node:url";

export interface AppConfig {
  apiHost: string;
  apiPort: number;
  dbPath: string;
  adminUsername: string;
  adminPassword: string;
  sessionTtlHours: number;
  cookieSecure: boolean;
  tmuxMode: "auto" | "disabled";
  ttydBaseUrl: string | null;
  terminalSigningSecret: string;
  executionEnvelopeSecret: string;
  repoRoot: string;
  plannerRuntime: "copilot-cli" | "demo-local" | "opencode";
  copilotExecutable: string;
  copilotModel: string | null;
  opencodeExecutable: string;
  opencodeModel: string | null;
  safetyOpencodeModel: string | null;
  requireModelDiversity: boolean;
  approvalTtlMinutes: number;
  // Circuit Breaker: Fehlläufe pro Vorgang (Schlüssel aus dem Auftrag) und als
  // höherer globaler Deckel über alle Vorgänge gegen echte Amok-Läufe.
  maxFailedChangesPerHour: number;
  maxFailedChangesPerHourGlobal?: number;
  agentBrokerSocket: string | null;
  // The runner's own broker (separate identity, card t_cb81637b). With the agent
  // broker configured and this one missing, the API starts no runner at all.
  runnerBrokerSocket?: string | null;
  executorBrokerSocket: string | null;
  executorBrokerSecret: string | null;
  nodeEnv: string;
  // Öffentliche Adresse der Weboberfläche (kein Geheimnis), für Direktlinks auf
  // Karten in "Wartet auf dich". Ohne sie bleibt der Link relativ.
  webUrl?: string | null;
  // Rolle der Instanz aus instance-role.env (vom Deploy root-eigen gelegt, von
  // der API-Unit als optionales EnvironmentFile gelesen). Sagt dem Türsteher,
  // auf welchem Host er steht; fehlt sie, gilt der strengste Text (VPS).
  instanceRole?: "vps" | "lab0" | "box" | null;
  // Backup-Bestände der Instanz als Daten für den Türsteher (Karte t_076d4419,
  // doc/setup/host-run.md „Backup-Bestände“): config/backup-paths/<rolle>.json
  // im Checkout, COCKPIT_BACKUP_PATHS_FILE lenkt um. Ohne Rolle keine Liste.
  backupPathsFile?: string | null;
  // Entscheidungskarte in "Wartet auf dich" (decision-card.ts, Karte t_b73103ef):
  // COCKPIT_DECISION_CARD=off schaltet Erklärer und Karte ab, die Startseite zeigt
  // dann die bisherige Ansicht (der Rückweg ohne neuen Build).
  decisionCards?: boolean;
  // Syntaxtest, Plan-Vorschau und Abstimmung vor dem Türsteher (Karte t_24e34c29,
  // doc/setup/host-run.md 2d): COCKPIT_PLAN_REVIEW=on schaltet sie ein; Vorgabe
  // aus, dann läuft ein host-run-Manifest wie bisher direkt zum Türsteher.
  planReview?: boolean;
  // Ereignisstrom für Agenten (GET /api/hermes/events, Karte t_7bde8a77,
  // doc/setup/agent-events.md): COCKPIT_EVENTS_SSE=on schaltet Strom und Journal
  // ein; Vorgabe aus, dann antwortet die Route 503 und kein Job-Schreibpfad
  // schreibt ins Journal (Rückweg: aus + API-Neustart).
  eventsSse?: boolean;
  eventStream?: EventStreamSettings;
  // Package source of the host door (card t_d7d34cf5, doc/setup/host-run.md 2c):
  // the operator's Forgejo, read with a read-only token from forgejo.env (root-
  // owned, read by the API unit as an optional EnvironmentFile). Without URL and
  // token a plan with a package stops as incomplete review material.
  forgejoUrl?: string | null;
  forgejoToken?: string | null;
  forgejoCaFile?: string | null;
  packageOwners?: string[];
  // Jochens Ja per Telegram für Klasse A (card t_1e9bc441,
  // doc/setup/telegram-freigabe.md): the Cockpit's own bot (token from
  // telegram.env, root-owned, read by the API unit as an optional
  // EnvironmentFile; the agents never see it) and the operator's Telegram user
  // id. Off unless switched on and complete; the Cockpit click always stays.
  telegramApproval?: TelegramApprovalSettings | null;
}

// Alle Grenzen des Ereignisstroms an einer Stelle (job-events.ts, event-stream.ts).
export interface EventStreamSettings {
  heartbeatMs: number;
  maxLifetimeMs: number;
  maxPerActor: number;
  maxTotal: number;
  connectsPerMinute: number;
  maxBufferedBytes: number;
  replayPageSize: number;
  retentionDays: number;
  retentionRows: number;
  pruneEvery: number;
  expiryCheckMs: number;
}

export const EVENT_STREAM_DEFAULTS: EventStreamSettings = {
  heartbeatMs: 15_000,
  maxLifetimeMs: 60 * 60_000,
  maxPerActor: 4,
  maxTotal: 32,
  connectsPerMinute: 30,
  maxBufferedBytes: 1024 * 1024,
  replayPageSize: 200,
  retentionDays: 14,
  retentionRows: 20_000,
  pruneEvery: 500,
  expiryCheckMs: 30_000,
};

export interface TelegramApprovalSettings {
  token: string;
  operatorId: string;
}

// A breaker limit from the environment: a positive whole number, else the
// default (an unreadable value must neither disable nor break the breaker).
function positiveCount(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value && Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

function currentDirectory(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const repoRoot = path.resolve(currentDirectory(), "../../..");
  const nodeEnv = env.NODE_ENV || "development";
  const cookieSecure =
    env.COCKPIT_COOKIE_SECURE === undefined ? nodeEnv === "production" : env.COCKPIT_COOKIE_SECURE === "true";

  const terminalSigningSecret = env.COCKPIT_TERMINAL_SIGNING_SECRET || "development-terminal-secret";
  return {
    apiHost: env.COCKPIT_API_HOST || "127.0.0.1",
    apiPort: Number(env.COCKPIT_API_PORT || "3001"),
    dbPath: env.COCKPIT_DB_PATH || path.join(repoRoot, "data", "cockpit.sqlite"),
    adminUsername: env.COCKPIT_ADMIN_USERNAME || "admin",
    adminPassword: env.COCKPIT_ADMIN_PASSWORD || "change-me-now",
    sessionTtlHours: Number(env.COCKPIT_SESSION_TTL_HOURS || "12"),
    cookieSecure,
    tmuxMode: env.COCKPIT_TMUX_MODE === "disabled" ? "disabled" : "auto",
    ttydBaseUrl: env.COCKPIT_TTYD_BASE_URL?.trim() || null,
    terminalSigningSecret,
    executionEnvelopeSecret: env.COCKPIT_EXECUTION_ENVELOPE_SECRET || terminalSigningSecret,
    repoRoot,
    plannerRuntime:
      env.COCKPIT_PLANNER_RUNTIME === "demo-local"
        ? "demo-local"
        : env.COCKPIT_PLANNER_RUNTIME === "opencode"
          ? "opencode"
          : "copilot-cli",
    copilotExecutable: env.COCKPIT_COPILOT_EXECUTABLE?.trim() || "copilot",
    copilotModel: env.COCKPIT_COPILOT_MODEL?.trim() || null,
    opencodeExecutable: env.COCKPIT_OPENCODE_EXECUTABLE?.trim() || "opencode",
    opencodeModel: env.COCKPIT_OPENCODE_MODEL?.trim() || null,
    safetyOpencodeModel: env.COCKPIT_SAFETY_OPENCODE_MODEL?.trim() || env.COCKPIT_OPENCODE_MODEL?.trim() || null,
    requireModelDiversity: env.COCKPIT_REQUIRE_MODEL_DIVERSITY === "true",
    approvalTtlMinutes: Math.max(1, Number(env.COCKPIT_APPROVAL_TTL_MINUTES || "30")),
    maxFailedChangesPerHour: positiveCount(env.COCKPIT_MAX_FAILED_CHANGES_PER_HOUR, 3),
    maxFailedChangesPerHourGlobal: positiveCount(env.COCKPIT_MAX_FAILED_CHANGES_PER_HOUR_GLOBAL, 10),
    agentBrokerSocket: env.COCKPIT_AGENT_BROKER_SOCKET?.trim() || null,
    runnerBrokerSocket: env.COCKPIT_RUNNER_BROKER_SOCKET?.trim() || null,
    executorBrokerSocket: env.COCKPIT_EXECUTOR_BROKER_SOCKET?.trim() || null,
    executorBrokerSecret: env.COCKPIT_EXECUTOR_BROKER_SECRET?.trim() || null,
    nodeEnv,
    webUrl: env.COCKPIT_WEB_URL?.trim() || null,
    instanceRole: instanceRoleOf(env.COCKPIT_INSTANCE_ROLE),
    backupPathsFile: backupPathsFileOf(env, repoRoot),
    decisionCards: (env.COCKPIT_DECISION_CARD || "on").trim().toLowerCase() !== "off",
    planReview: (env.COCKPIT_PLAN_REVIEW || "off").trim().toLowerCase() === "on",
    eventsSse: (env.COCKPIT_EVENTS_SSE || "off").trim().toLowerCase() === "on",
    eventStream: {
      ...EVENT_STREAM_DEFAULTS,
      maxPerActor: positiveCount(env.COCKPIT_EVENTS_MAX_PER_ACTOR, EVENT_STREAM_DEFAULTS.maxPerActor),
      maxTotal: positiveCount(env.COCKPIT_EVENTS_MAX_TOTAL, EVENT_STREAM_DEFAULTS.maxTotal),
    },
    forgejoUrl: env.COCKPIT_FORGEJO_URL?.trim() || null,
    forgejoToken: env.COCKPIT_FORGEJO_TOKEN?.trim() || null,
    forgejoCaFile: env.COCKPIT_FORGEJO_CA?.trim() || null,
    packageOwners: (env.COCKPIT_PACKAGE_OWNERS || "").split(",").map((owner) => owner.trim()).filter(Boolean),
    telegramApproval: telegramApprovalOf(env)
  };
}

// Fail closed: only the explicit switch "on", a token of the Bot API's form and
// a numeric user id switch it on; anything missing or malformed leaves only the
// Cockpit click.
function telegramApprovalOf(env: NodeJS.ProcessEnv): TelegramApprovalSettings | null {
  const token = env.COCKPIT_TELEGRAM_BOT_TOKEN?.trim() || "";
  const operatorId = env.COCKPIT_TELEGRAM_OPERATOR_ID?.trim() || "";
  if (env.COCKPIT_TELEGRAM_APPROVAL?.trim() !== "on") return null;
  if (!/^\d{5,16}:[A-Za-z0-9_-]{30,64}$/.test(token) || !/^\d{5,16}$/.test(operatorId)) return null;
  return { token, operatorId };
}

// Nur die drei bekannten Rollen; alles andere ist keine Rolle (strengster Text).
function instanceRoleOf(value: string | undefined): "vps" | "lab0" | "box" | null {
  const role = value?.trim();
  return role === "vps" || role === "lab0" || role === "box" ? role : null;
}

function backupPathsFileOf(env: NodeJS.ProcessEnv, repoRoot: string): string | null {
  const explicit = env.COCKPIT_BACKUP_PATHS_FILE?.trim();
  if (explicit) return explicit;
  const role = instanceRoleOf(env.COCKPIT_INSTANCE_ROLE);
  return role ? path.join(repoRoot, "config", "backup-paths", `${role}.json`) : null;
}
