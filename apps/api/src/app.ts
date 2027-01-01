import { createHash, createHmac } from "node:crypto";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  AgentManifest,
  ExecutionCheckpointDefinition,
  ExecutionCheckpointState,
  ExecutionPlan,
  ExecutionReview,
  ExecutionRiskClass,
  JobRecord,
  RunbookDefinition,
  ScheduledRunbook,
  ScheduledRunbookMode,
  UserSummary
} from "@wireguard-ops-cockpit/domain";
import { createTmuxAdapter, type TmuxAdapter } from "@wireguard-ops-cockpit/tmux-adapter";
import { AUTH_COOKIE, clearAuthCookie, parseCookies, serializeAuthCookie } from "./auth.js";
import { loadBackupPaths } from "./backup-paths.js";
import { EVENT_STREAM_DEFAULTS, loadConfig, type AppConfig } from "./config.js";
import { CockpitDatabase } from "./db.js";
import {
  computeAgentManifestDigest,
  computeRunbookVersionHash,
  INTERNAL_EXECUTION_AGENTS,
  RUNBOOKS,
  buildAgentCommand,
  buildRunbookDispatch,
  findAgent,
  listScripts,
  listAgents,
  findRunbook,
  buildRunnerPrompt,
  buildBrokerAgentPrompt,
  registerDynamicRunbook,
  unregisterDynamicRunbook,
  loadDynamicRunbooks,
  listDynamicRunbooks
} from "./registries.js";
import { generateRunbookSafetyReview, type SafetyReviewRunner } from "./safety-review.js";
import { activationAction, activationReason, capabilityExecution, hostRunExecution, selfUpdateVerifierNote, typedActionsExecution, type TypedActionOutput, type TypedExecution } from "./self-update-activation.js";
import { boundedVerifierPrompt } from "./verifier-prompt.js";
import { filterSensitiveContent } from "./sensitive-content.js";
import { BREAKER_WINDOW_MS, OPERATION_PATTERN, breakerKeyFor, breakerReason, evaluateBreaker } from "./circuit-breaker.js";
import { BrokerAgentError, brokerSocketForRole, isAgentEngine, runBrokerAgentWithEngine, type AgentEngine } from "./agent-broker.js";
import { runDynamicCapability, runExecutorAction, type ExecutorActionKind } from "./executor-broker.js";
import { borgStatusRequestDigest, createBorgStatusService } from "./borg-status.js";
import { createRetentionService, decideRetentionChange, readApproval, retentionRequestDigest, retentionTarget } from "./borg-retention.js";
import { approvalCard, cardLink, hermesJobCard, retentionAnomalyCard, sortCards, type InboxCard } from "./inbox.js";
import { buildDecisionCardPrompt, decisionBasis, parseDecisionCard, validDecisionCard, type DecisionCard } from "./decision-card.js";
import {
  capabilityManifestHash, capabilityNeedsOperatorApproval, capabilityPlannerContract,
  parseCapabilityManifest, readablePathsNeedingApproval, type CapabilityManifest,
} from "./capability-manifest.js";
import {
  approveExecutionEnvelope,
  renewExecutionEnvelope,
  extendQueuedExecutionEnvelope,
  buildAgentTask,
  classifyCapabilities,
  parseTypedDiskActions,
  parseTypedDiensteUpdates,
  parseTypedSelfUpdates,
  createExecutionEnvelope,
  hashCanonical,
  normalizeAllowedCapabilities,
  normalizeEvidence,
  parseTypedBorgActions,
  requestsBorgRepair,
  typedPlanScript,
  typedPlanScriptStart,
  verifyExecutionEnvelopeSignature,
  type CapabilityId,
  type ExecutionEnvelope,
} from "./hermes-security.js";
import {
  applyUpdateReviewPolicy,
  buildUpdateReviewPasses,
  githubApiFetch,
  normalizeUpdateBindings,
  parseUpdateDiff,
  planUpdateStage,
  redactSecrets,
  reviewedDiffFor,
  runUpdateReviewPasses,
  secondReviewCovers,
  summarizeUpdateReview,
  updateBindings,
  updateReviewEvidence,
  updateMaterialComplete,
  updateReviewFindings,
  updateTargets as reviewedUpdateTargets,
  verifySecondReview,
  UPDATE_KINDS,
  type GithubFetch,
  type UpdateBinding,
  type UpdateDiff,
  type UpdateKind,
  type UpdateReviewOutcome,
  type UpdateTarget,
} from "./update-review.js";
import {
  buildHostRunReviewPrompt,
  classifyHostRunFocus,
  FORCE_STOPS,
  HOST_RUN_HISTORY_HOURS,
  hostRunFinalAttention,
  hostRunForceRun,
  hostRunHistoryFromJobs,
  hostRunManifestHash,
  hostRunPlannerContract,
  hostRunPolicy,
  hostRunReturnPath,
  hostRunApprovalMissing,
  hostRunResultText,
  hostRunSafetyRecord,
  intentHostRunManifest,
  parseHostRunManifest,
  shellFenceManifest,
  parseHostRunReviewAnswer,
  parseHostRunStatus,
  parseReviewedFileShow,
  REVIEWED_REPOSITORIES,
  MAX_REVIEWED_FILES,
  reviewedFileFailure,
  reviewedInstallJob,
  reviewedRepositoryPaths,
  stateStepKinds,
  verifyHostRunFindings,
  type HostRunForceContext,
  type HostRunForceRun,
  type HostRunHistory,
  type HostRunManifest,
  type HostRunReviewOutcome,
  type ReviewedFile,
} from "./host-run.js";
import { forgejoApiFetch, loadHostRunPackage, type ForgejoFetch, type PackageSource } from "./host-run-package.js";
import { checkHostRunSyntax, hostRunPlanPreview, syntaxFindingText } from "./host-run-syntax.js";
import { createTelegramApproval, telegramBotCall, type TelegramCall } from "./telegram-approval.js";
import { EventStreamHub, parseLastEventId } from "./event-stream.js";
import { JOB_EVENT_FORMAT, eventMatcher, parseEventFilter } from "./job-events.js";

interface AppOptions {
  config?: AppConfig;
  // The database; defaults to config.dbPath. Tests hand in the instance they
  // change jobs through, so its journal reaches the app's event streams.
  database?: CockpitDatabase;
  bootstrapUsers?: Array<{ username: string; password: string; role?: UserSummary["role"] }>;
  safetyReviewRunner?: SafetyReviewRunner;
  // The isolated reviewer of a self-update's code (prompt in, raw answer out).
  // Defaults to the agent broker's safety role; tests inject a stub.
  updateReviewRunner?: (prompt: string, jobId?: string) => Promise<string>;
  // The doorkeeper of the general host door (prompt in, raw answer out).
  // Defaults to the agent broker's safety role; tests inject a stub.
  hostRunReviewRunner?: (prompt: string, jobId?: string) => Promise<string>;
  // The explainer of the decision card (decision-card.ts): prompt in, raw answer
  // out. Defaults to the agent broker's safety role; tests inject a stub.
  decisionCardRunner?: (prompt: string, jobId?: string) => Promise<{ output: string; engine: AgentEngine | null }>;
  // Reads the GitHub API for the second review of a self-update
  // (verifySecondReview). Defaults to api.github.com; tests inject a stub.
  githubFetch?: GithubFetch;
  // Reads the operator's Forgejo for the package of a host run
  // (host-run-package.ts). Defaults to config.forgejoUrl with its token; tests inject a stub.
  forgejoFetch?: ForgejoFetch;
  // Interval of host.status polls while a host run is going (tests shorten it).
  hostRunPollMs?: number;
  // Takt und Höchstdauer des Wartens auf den Platz am Host (tests shorten them).
  hostRunSlotPollMs?: number;
  hostRunSlotWaitMs?: number;
  // Frist, nach der ein nie bestätigter Start als nicht erfolgt gilt (tests shorten it).
  hostRunStartGraceMs?: number;
  // The borg helper's status report (`borg.status`, read-only). Defaults to the
  // typed executor path; tests inject the helper's output instead of a host.
  borgStatusReader?: () => Promise<string>;
  // Senke für die Zeile je gestarteter Borg-Messung. Vorgabe ist stdout (das
  // Journal der API); Tests fangen die Zeile damit ab.
  borgStatusLog?: (line: string) => void;
  // Obergrenze, die eine Anzeige-Anfrage auf eine Messung wartet (Vorgabe 25 s).
  // Die Riegel-Entscheidung im Job wartet unabhängig davon die ganze Messung ab;
  // Tests verkürzen die Grenze, um eine Messung „länger als die Anzeige wartet“
  // nachzustellen.
  borgStatusMaxWaitMs?: number;
  // Der Aufräum-Dienst auf Lab0 (`borg.retention.*`, doc/setup/borg-retention.md).
  // Vorgabe ist der typisierte Executor-Weg; Tests geben die Helfer-Ausgabe vor.
  borgRetentionRunner?: (action: string, target: string) => Promise<string>;
  // The tmux runtime. Defaults to the local tmux (config.tmuxMode); tests
  // inject one to stand for a tmux server that did not survive a restart.
  tmuxAdapter?: TmuxAdapter;
  // The Cockpit's own Telegram bot for Jochens Ja (telegram-approval.ts).
  // Defaults to the Bot API with config.telegramApproval's token; tests inject a stub.
  telegramCall?: TelegramCall;
  // Takt der Telegram-Freigabe (Angebote senden, Tipps lesen); 0 = kein Takt,
  // tests call the tick themselves. telegramNow: the clock of its window (tests move it).
  telegramPollMs?: number;
  telegramNow?: () => number;
}

interface LoginAttemptState {
  count: number;
  windowStartedAt: number;
  blockedUntil: number;
}

// Reaktivieren abgelaufener Freigabe-Jobs (POST /api/hermes/jobs/:id/reactivate):
// höchstens 3 neue Fristen und nie über 72 h seit Anlage. Mit der Live-Frist
// von 24 h reicht das über ein Wochenende; danach ist der Host-Stand, gegen den
// Türsteher und Riegel geprüft haben, zu alt — dann wird neu bestellt.
export const REACTIVATION_MAX_COUNT = 3;
export const REACTIVATION_MAX_AGE_HOURS = 72;
// Abstimmung mit James vor dem Türsteher (COCKPIT_PLAN_REVIEW, Karte
// t_24e34c29): höchstens so viele Runden je Vorgang (breakerKey) innerhalb von
// REACTIVATION_MAX_AGE_HOURS; nach der letzten Absage entscheidet Jochen.
export const PLAN_REVIEW_MAX_ROUNDS = 2;
const PLAN_REVIEW_ANSWERS = new Set(["passt", "nachschaerfen", "so_nicht"]);

const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;
// A typed self-update waits for the one-shot deploy unit
// (wireguard-ops-cockpit-self-update@<sha>.service, TimeoutStartSec=1800s);
// the executor socket bound for that action is the unit bound plus a margin.
const SELF_UPDATE_EXECUTOR_TIMEOUT_MS = 31 * 60 * 1000;
// The review diff runs `git fetch` (runner bound 300s) inside a transient unit
// with RuntimeMaxSec=420; the socket bound sits above both.
const SELF_DIFF_EXECUTOR_TIMEOUT_MS = 8 * 60 * 1000;
// dienste.update: fetch, tests of the new stand as nobody, fast-forward and the
// supervisor's health check run in one transient unit (RuntimeMaxSec=900).
const DIENSTE_UPDATE_EXECUTOR_TIMEOUT_MS = 16 * 60 * 1000;
// borg status sammelt zwei Sichten (Archive/Repo über SSH, Journal, Statusdatei
// der Kiste) und braucht mehr als den 60s-Default — sie laufen in der
// transienten status-Unit (RuntimeMaxSec=200), deren Ausgabe und Rückgabecode
// durch `--wait --pipe` zurückkommen. check und repair kehren sofort zurück,
// weil der Helper den stundenlangen Lauf als eigene Unit startet (ohne Warten).
const BORG_EXECUTOR_TIMEOUT_MS = 4 * 60 * 1000;
// Der Zustandsbereich der Anzeige (unten /api/borg/status) misst über dieselbe
// typisierte Aktion `borg.status` — lesend, allowlistetes Ziel `state`, ohne
// Freigabe. Ein gemessener Stand gilt 10 Minuten als frisch; eine Anfrage wartet
// höchstens 25 s und bekommt sonst den letzten Stand plus "Messung läuft".
const BORG_STATUS_TTL_MS = 10 * 60 * 1000;
const BORG_STATUS_REQUEST_WAIT_MS = 25_000;
// Höchstens eine Messung je 60 s, auch über `refresh` (force): die Anzeige darf
// den root-Helfer und das Repo nicht in einer Schleife beschäftigen — jede
// Messung ist eine eigene Unit mit SSH-Abfragen und nimmt die Repo-Sperre.
const BORG_STATUS_MIN_INTERVAL_MS = 60_000;
// A host run lives in its own unit; the API follows it with host.status. The
// deadline is the run's own time budget plus room for reboots; a poll that
// fails (executor restarting, host rebooting) is retried until then.
const HOST_RUN_POLL_MS = 15_000;
const HOST_RUN_REBOOT_ALLOWANCE_MS = 60 * 60 * 1000;
// Platz am Host (Karte t_9c04b4de): Der Host-Run-Helfer lässt nur einen Lauf
// zugleich zu und weist einen zweiten Start vor dem ersten Schritt ab (Exit 75,
// „another host run is active: <id>“ bzw. „… is starting“). Das ist kein
// Fehllauf: Der Job reiht sich ein und fragt im Takt erneut. Die Freigabefrist
// gilt nur bis zum Klick (Vorfall 24.10.2026, Job a6ffb1fb): Wartet ein Job in
// der Reihe, bekommt sein Envelope vor dem nächsten Startversuch eine neue Frist
// (extendQueuedExecutionEnvelope, gleicher Inhalt), längstens HOST_RUN_SLOT_WAIT_MS
// ab der ersten Abweisung. Findet er bis dahin keinen Platz, endet er als
// blocked_runner_busy (wiederholbar, zählt nicht zum Circuit Breaker).
const HOST_RUN_BUSY = /another host run is (?:active|starting)/;
const HOST_RUN_SLOT_POLL_MS = 15_000;
const HOST_RUN_SLOT_WAIT_MS = 24 * 60 * 60 * 1000;
// Abstand zum Ablauf des Envelopes: Der Helfer prüft ihn beim Start; liegt die
// Frist näher, wird sie vor dem Startversuch erneuert. Zugleich die kleinste
// Restfrist, mit der ein wartender Job startet: Bleibt bis zur Obergrenze der
// Reihe weniger, endet er als blocked_runner_busy, statt eine Frist an den
// Helfer zu reichen, die auf dem Weg dorthin verfällt (Karte t_3b717f1d). 60 s
// sind vier Wartetakte und decken Startmarke, Broker und sudo reichlich; die
// Freigabefrist ist mindestens 1 min (config.ts), eine Erneuerung bleibt also
// nie darunter.
const HOST_RUN_SLOT_MARGIN_MS = 60_000;
// So lange nach einem angefragten Start, der nie bestätigt wurde, gilt ein
// „no host run <job>“ des Helfers als endgültig: Die Startsperre des Helfers
// verfällt nach fünf Minuten, danach legt kein hängender Start mehr etwas an.
const HOST_RUN_START_GRACE_MS = 5 * 60 * 1000;

class HostRunBusyError extends Error {}

// Keeps a validated capability manifest for reuse, only when the planner
// declared the operation as recurring (`retain: true`); a one-off repair stays
// in the job history and audit only.
export async function retainValidatedCapability(capabilityDir: string, jobId: string, manifest: CapabilityManifest | null | undefined): Promise<string | null> {
  if (!manifest || manifest.retain !== true) return null;
  const digest = capabilityManifestHash(manifest);
  await mkdir(capabilityDir, { recursive: true, mode: 0o700 });
  const capabilityPath = path.join(capabilityDir, `${digest}.json`);
  await writeFile(capabilityPath, JSON.stringify({ digest, validatedByJob: jobId, validatedAt: new Date().toISOString(), manifest }, null, 2), { encoding: "utf-8", mode: 0o600 });
  return capabilityPath;
}

// The one verifier instruction for every execution path (direct, after the
// operator's approval, host run resumed after a restart). The verifier runs
// isolated as cockpit-agent without root: root-only state (self.status reads
// /var/lib/wireguard-ops-cockpit/self-update, host runs, borg status) reads as
// "unreadable" or permission denied there (16.10.2026, Lab0 c06456ce:
// failed_verification although the root run had returned the full state).
// Only a handoff the Cockpit built itself from the executor's output
// (typed capability or host run) may stand in for such state. A handoff the
// runner agent wrote is its own text: there an unreadable state stays
// unproven (PR #52 review).
export function verifierInstruction(intent: string, targetNote = "", apiHandoff = false): string {
  const handoff = apiHandoff
    ? `First evaluate the supplied signed runner handoff's raw command output; when it directly proves every requested condition, do not call redundant tools. Otherwise use focused read-only commands only. Do not repair anything. You run without root: state that only root may read (for example cockpit-self-update-action status, host-run state, borg status) shows up for you as "unreadable", "permission denied" or "missing" — that is your sandbox, not evidence against the handoff; judge such state by the handoff's raw output.`
    : `The supplied runner handoff is the runner agent's own text and proves nothing by itself: confirm every requested condition with focused read-only commands. Do not repair anything. A condition you cannot read yourself is unproven, not passed.`;
  return `You are the verifier-agent. Independently verify the requested target state for this intent. Do not trust the runner's STATUS claim. ${handoff} Your final response is mandatory and must end with exactly VERIFICATION_STATUS: passed or VERIFICATION_STATUS: failed, followed by EVIDENCE: and REASON:. Never stop after announcing an intended check.${targetNote ? ` ${targetNote}` : ""} Intent: ${intent}`;
}

// A runner that did not report success is not verified; the handoff's NOTES
// line (for a host run: "run check_failed — 1 check(s) failed") says why.
export function unreportedSuccess(handoff: string): string {
  const notes = handoff.match(/^NOTES:\s*(.+)$/m)?.[1]?.trim().replace(/VERIFICATION_STATUS/gi, "verification-status").slice(0, 300);
  return `VERIFICATION_STATUS: failed\nREASON: runner did not report success${notes ? ` (${notes})` : ""}`;
}

// The verifier's REASON for the job's reason line, bounded.
export function verificationReason(verification: string): string {
  return verification.match(/^REASON:\s*(.+)$/m)?.[1]?.trim().slice(0, 400) || "the verifier gave no reason";
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
}

type HermesPhase = "queued" | "planning" | "reviewing" | "executing" | "verifying" | "finished";

// What a Hermes job was asked for, recorded on the job (output.request), so
// the job can be planned again after an API restart (recoverInterruptedJobs).
interface ResearchRequest {
  intent: string;
  evidence: ReturnType<typeof normalizeEvidence>;
  // The tmux session was created for this job and is removed with it.
  ownedSession: boolean;
}

interface ChangeRequest extends ResearchRequest {
  allowedCapabilities: CapabilityId[];
  execute: boolean;
  // Vorgang, dem der Job gehört (z. B. die Kanban-Karte); fehlt er, gilt der Intent.
  operation?: string | null;
  // Schlüssel des Circuit Breakers (breakerKeyFor), beim Auftrag festgelegt.
  breakerKey?: string;
  // Der Operator hat genau diesen Job trotz offenem Breaker freigegeben.
  breakerOverride?: { at: string; actorId: string; reason: string };
  // Abstimmung mit James vor dem Türsteher bestellt (nur mit COCKPIT_PLAN_REVIEW=on).
  planReview?: true;
  // James hat "passt" gesagt: der Job geht ohne erneute Abstimmung zum Türsteher.
  // Keine Freigabe — Envelope, Policy und Riegel bleiben, wie sie sind.
  planReviewPassed?: { at: string; actorId: string; round: number };
}

type JobSession = NonNullable<ReturnType<CockpitDatabase["getSessionRuntimeTargetForActor"]>>;

// One entry per API restart the job lived through (output.restarts).
interface JobRestart {
  at: string;
  phase: string;
  action: "replanned" | "abandoned";
  reason: string;
}

// Phases in which nothing has run on the host yet: planning and the reviews.
// waiting_for_host: Der Job wartet auf den Platz am Host, gestartet ist nichts.
const REPLANNABLE_PHASES = new Set(["queued", "planning", "reviewing", "waiting_for_host"]);
// Endstände ohne Lauf auf dem Host, aus denen James einen eigenen Job zurückziehen darf.
const WITHDRAWABLE_STATUSES = new Set(["pending", "pending_approval", "blocked_user_approval", "blocked_plan_review", "blocked_policy", "blocked_prerequisite", "blocked_runner_busy"]);
// A job is planned again at most this often; after that it fails with the reason.
const MAX_JOB_REPLANS = 2;
// A job whose last progress is older than this is not planned again: whoever
// asked for it has moved on, and an old intent must not run unannounced.
const REPLAN_WINDOW_MS = 60 * 60_000;

interface HermesExplanation {
  phase: HermesPhase;
  intent: string;
  completed: string[];
  reason: string;
  evidence: string[];
  neededToContinue: string[];
  recommendedAction: string;
  rollbackAvailable: boolean;
}

interface PlanPolicyResult {
  zone: "green" | "yellow" | "red";
  allowed: boolean;
  status: "ready" | "blocked_policy" | "blocked_user_approval" | "blocked_prerequisite";
  reason: string;
  evidence: string[];
  neededToContinue: string[];
  rollbackAvailable: boolean;
}

function sectionValue(plan: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = plan.match(new RegExp(`## ${escaped}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`, "i"));
  return match?.[1]?.trim() || "";
}

export function evaluatePlanPolicy(plan: string, safetyVerdict: string): PlanPolicyResult {
  const declared = sectionValue(plan, "Risk Zone").toLowerCase();
  let zone: PlanPolicyResult["zone"] = declared.includes("red")
    ? "red"
    : declared.includes("yellow")
      ? "yellow"
      : "green";
  const rollback = sectionValue(plan, "Rollback");
  const rollbackAvailable = Boolean(rollback && !/^none\.?$/i.test(rollback));

  // No text-pattern boundaries here (Jochen 08./13.11.2026, card t_abe2651b):
  // classification is the independent safety review's job on the whole plan;
  // secrets and identities are held by the executor's sandbox and the
  // capability manifest's scopes, not by a regex over the plan text.
  if (safetyVerdict === "blocked" || safetyVerdict === "not_run") {
    return {
      zone: "red", allowed: false, status: "blocked_policy",
      reason: "The independent safety review did not authorize execution.",
      evidence: [`safety verdict: ${safetyVerdict}`],
      neededToContinue: ["Resolve the safety finding and submit a revised plan."],
      rollbackAvailable,
    };
  }
  if (zone === "red") {
    return {
      zone, allowed: false, status: "blocked_user_approval",
      reason: "The planner classified the operation as red.",
      evidence: ["planner risk zone: red"],
      neededToContinue: ["Explicit operator approval."],
      rollbackAvailable,
    };
  }
  if (zone === "yellow" && !rollbackAvailable) {
    return {
      zone, allowed: false, status: "blocked_prerequisite",
      reason: "Yellow operations require a concrete rollback plan.",
      evidence: ["rollback section is missing or none"],
      neededToContinue: ["Add and validate a concrete rollback procedure."],
      rollbackAvailable: false,
    };
  }
  if (safetyVerdict === "approval_required") zone = "yellow";
  // G1: a borg repair can delete corrupt archives, so it is never an autonomous
  // action — the operator decides, a read-only check stays the autonomous way.
  // The criterion is the typed line, not the plan's free text: the gate asks the
  // same parser the execution uses (parseTypedBorgActions) about the same verb.
  // It reads the whole plan instead of only the ```bash fence the executor runs,
  // and it holds whatever else the plan carries (a capability manifest included):
  // the runner receives the whole plan text, so a repair line in a second code
  // block or in another fence language must stop here as well. The gate is
  // therefore never narrower than what can execute, and for a manifest stand it
  // is the only gate left.
  if (requestsBorgRepair(plan)) {
    return {
      zone: "red", allowed: false, status: "blocked_user_approval",
      reason: "A borg repository repair can delete corrupt archives; it needs the operator's explicit decision.",
      evidence: ["typed action: borg.repair"],
      neededToContinue: ["Confirm this borg repair, or run a read-only check first."],
      rollbackAvailable,
    };
  }
  return {
    zone, allowed: true, status: "ready",
    reason: zone === "green" ? "Read-only or low-impact plan passed review." : "Reversible scoped change passed review.",
    evidence: [`safety verdict: ${safetyVerdict}`, `risk zone: ${zone}`],
    neededToContinue: [], rollbackAvailable,
  };
}

function terminalUrl(baseUrl: string | null, sessionId: string, signingSecret: Buffer): string | null {
  if (!baseUrl) {
    return null;
  }

  const token = createHmac("sha256", signingSecret).update(sessionId).digest("hex");
  return `${baseUrl.replace(/\/$/, "")}/?arg=${encodeURIComponent(sessionId)}&arg=${encodeURIComponent(token)}`;
}

function createPlanHash(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function recomputePlanHash(plan: ExecutionPlan): string {
  return createPlanHash({
    targetType: plan.targetType,
    targetId: plan.targetId,
    sessionId: plan.sessionId,
    requestedBy: plan.requestedBy,
    normalizedInput: plan.normalizedInput,
    riskClass: plan.riskClass
  });
}

function review(
  actorId: string | null,
  verdict: ExecutionReview["verdict"],
  summary: string,
  details: Record<string, unknown> = {}
): ExecutionReview {
  return {
    actorId,
    verdict,
    summary,
    details
  };
}

function createCheckpointContractDigest(checkpointContract: ExecutionCheckpointDefinition[]): string | null {
  if (checkpointContract.length === 0) {
    return null;
  }

  return createHash("sha256").update(JSON.stringify(checkpointContract)).digest("hex");
}

function cloneCheckpointContract(checkpointContract: ExecutionCheckpointDefinition[]): ExecutionCheckpointDefinition[] {
  return checkpointContract.map((checkpoint) => ({ ...checkpoint }));
}

function parseCheckpointContractValue(value: unknown): ExecutionCheckpointDefinition[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }

    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      typeof candidate.label !== "string" ||
      typeof candidate.description !== "string" ||
      typeof candidate.kind !== "string"
    ) {
      return [];
    }

    if (
      candidate.kind !== "analysis" &&
      candidate.kind !== "operator-checkpoint" &&
      candidate.kind !== "runbook" &&
      candidate.kind !== "verify"
    ) {
      return [];
    }

    if (candidate.runbookId !== undefined && typeof candidate.runbookId !== "string") {
      return [];
    }

    return [
      {
        id: candidate.id,
        label: candidate.label,
        description: candidate.description,
        kind: candidate.kind,
        ...(candidate.runbookId ? { runbookId: candidate.runbookId } : {})
      } satisfies ExecutionCheckpointDefinition
    ];
  });
}

function createInitialCheckpointState(
  checkpointContract: ExecutionCheckpointDefinition[]
): { checkpoints: ExecutionCheckpointState[]; activeCheckpointId: string | null } {
  const checkpoints = checkpointContract.map((checkpoint, index) => ({
    ...checkpoint,
    status: (index === 0 ? "awaiting_operator" : "planned") as ExecutionCheckpointState["status"],
  }));

  return {
    checkpoints,
    activeCheckpointId: checkpoints[0]?.id || null
  };
}

function parseCheckpointStateValue(value: unknown): ExecutionCheckpointState[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }

    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      typeof candidate.label !== "string" ||
      typeof candidate.description !== "string" ||
      typeof candidate.kind !== "string" ||
      typeof candidate.status !== "string"
    ) {
      return [];
    }

    if (
      candidate.kind !== "analysis" &&
      candidate.kind !== "operator-checkpoint" &&
      candidate.kind !== "runbook" &&
      candidate.kind !== "verify"
    ) {
      return [];
    }

    if (
      candidate.status !== "planned" &&
      candidate.status !== "awaiting_operator" &&
      candidate.status !== "completed"
    ) {
      return [];
    }

    if (candidate.runbookId !== undefined && typeof candidate.runbookId !== "string") {
      return [];
    }

    return [
      {
        id: candidate.id,
        label: candidate.label,
        description: candidate.description,
        kind: candidate.kind,
        status: candidate.status,
        ...(candidate.runbookId ? { runbookId: candidate.runbookId } : {})
      } satisfies ExecutionCheckpointState
    ];
  });
}

function advanceCheckpointState(
  checkpoints: ExecutionCheckpointState[],
  checkpointId: string
): { checkpoints: ExecutionCheckpointState[]; activeCheckpointId: string | null; completedCheckpointLabel: string } | null {
  const currentIndex = checkpoints.findIndex((checkpoint) => checkpoint.id === checkpointId);
  if (currentIndex < 0 || checkpoints[currentIndex]?.status !== "awaiting_operator") {
    return null;
  }

  const updatedCheckpoints = checkpoints.map((checkpoint, index) => {
    if (index === currentIndex) {
      return {
        ...checkpoint,
        status: "completed" as const
      };
    }

    if (index === currentIndex + 1 && checkpoint.status === "planned") {
      return {
        ...checkpoint,
        status: "awaiting_operator" as const
      };
    }

    return checkpoint;
  });

  return {
    checkpoints: updatedCheckpoints,
    activeCheckpointId: updatedCheckpoints.find((checkpoint) => checkpoint.status === "awaiting_operator")?.id || null,
    completedCheckpointLabel: checkpoints[currentIndex].label
  };
}

function normalizePrompt(value: string | undefined, maxLength = 240) {
  const basePrompt = (value || "Inspect the current maintenance context and report back.").trim();
  const withoutControlChars = basePrompt.replace(/[\u0000-\u001f\u007f]+/g, " ");
  const compact = withoutControlChars.replace(/\s+/g, " ").trim();
  const normalized = (compact || "Inspect the current maintenance context and report back.").slice(0, maxLength);

  return {
    prompt: normalized,
    removedControlChars: withoutControlChars !== basePrompt,
    truncated: normalized.length < compact.length
  };
}

function isHighRiskRunbook(runbook: RunbookDefinition) {
  return runbook.requiresApproval || runbook.privilegedHelperRequested;
}

function validateWeekday(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6;
}

function validateTimeUtc(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):([0-5]\d)$/.test(value);
}

function computeNextWeeklyRunAt(weekday: number, timeUtc: string, from = new Date()): string {
  const [hoursText, minutesText] = timeUtc.split(":");
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  const target = new Date(from);
  target.setUTCSeconds(0, 0);
  target.setUTCHours(hours, minutes, 0, 0);

  let daysAhead = (weekday - from.getUTCDay() + 7) % 7;
  if (daysAhead === 0 && target.getTime() <= from.getTime()) {
    daysAhead = 7;
  }

  target.setUTCDate(from.getUTCDate() + daysAhead);
  return target.toISOString();
}

function planJobOutput(plan: ExecutionPlan, summary: string) {
  const runbookVersionHash =
    typeof plan.normalizedInput.runbookVersionHash === "string" ? plan.normalizedInput.runbookVersionHash : null;
  const checkpointContractDigest =
    typeof plan.normalizedInput.checkpointContractDigest === "string"
      ? plan.normalizedInput.checkpointContractDigest
      : null;
  const checkpointCount = parseCheckpointContractValue(plan.normalizedInput.checkpointContract).length;

  return {
    summary,
    planId: plan.id,
    planHash: plan.planHash,
    targetType: plan.targetType,
    targetId: plan.targetId,
    riskClass: plan.riskClass,
    runbookVersionHash,
    checkpointContractDigest,
    checkpointCount,
    plannerVerdict: plan.plannerReview.verdict,
    safetySummary: plan.safetyReview.summary,
    safetyVerdict: plan.safetyReview.verdict,
    policyVerdict: plan.policyReview.verdict
  };
}

function scheduleJobOutput(schedule: ScheduledRunbook, summary: string) {
  return {
    summary,
    scheduleId: schedule.id,
    runbookId: schedule.runbookId,
    effectiveMode: schedule.effectiveMode,
    nextRunAt: schedule.nextRunAt
  };
}

function runbookDispatchOutput(
  runbook: RunbookDefinition,
  sessionName: string,
  tmuxSessionName: string,
  windowName: string,
  actor: UserSummary,
  note: string
) {
  return {
    summary: `${runbook.name} dispatched to the host tmux executor.`,
    lines: [
      `Requested by ${actor.username}.`,
      `Linked session: ${sessionName}.`,
      `tmux target: ${tmuxSessionName}:${windowName}.`,
      note,
      `Manual attach: sudo -u wgops tmux attach -t ${tmuxSessionName}`
    ]
  };
}

function agentOutput(agent: AgentManifest, prompt: string, started: boolean, note: string) {
  return {
    summary: `${agent.name} ${started ? "started" : "recorded"} through the control plane.`,
    prompt,
    note
  };
}

function resolveRunbookPlanState(runbook: RunbookDefinition, safetyReview: ExecutionReview) {
  if (safetyReview.verdict === "blocked") {
    return {
      status: "blocked" as const,
      requiresApproval: false
    };
  }

  // If the safety review failed to run (not_run), treat as requiring approval.
  // Better to block execution than to silently pass un-reviewed commands.
  if (safetyReview.verdict === "not_run") {
    return {
      status: "pending_approval" as const,
      requiresApproval: true
    };
  }

  const requiresApproval = runbook.requiresApproval || safetyReview.verdict === "approval_required";
  return {
    status: requiresApproval ? ("pending_approval" as const) : ("ready" as const),
    requiresApproval
  };
}

function createRunbookApprovalReason(plan: ExecutionPlan, runbook: RunbookDefinition) {
  if (!runbook.requiresApproval && plan.safetyReview.verdict === "approval_required") {
    return `${runbook.name} was escalated by the safety review and now requires human approval before dispatch.`;
  }

  return `${runbook.name} requires explicit approval before dispatching the bounded host helper.`;
}

function createAgentApprovalReason(agent: AgentManifest) {
  if (agent.supervisionMode === "session-observed") {
    return `${agent.name} requires operator approval before it can present ${agent.checkpointTemplate.length} staged remediation checkpoints in the session.`;
  }

  if (agent.privilegedHelperRequested) {
    return `${agent.name} requires explicit approval before launch because it may request a privileged helper.`;
  }

  return `${agent.name} requires explicit approval before launch.`;
}

async function requireActor(
  request: FastifyRequest,
  reply: FastifyReply,
  database: CockpitDatabase
): Promise<UserSummary | null> {
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ")) {
    const apiIdentity = database.findUserByApiToken(authorization.slice(7).trim());
    if (!apiIdentity) {
      await reply.code(401).send({ message: "authentication required" });
      return null;
    }
    const route = request.routeOptions.url || "";
    const scope = `${request.method.toUpperCase()} ${route}`;
    if (apiIdentity.actor.role !== "automation" || !apiIdentity.scopes.includes(scope)) {
      await reply.code(403).send({ message: "API token is not authorized for this endpoint" });
      return null;
    }
    return apiIdentity.actor;
  }
  const cookies = parseCookies(request.headers.cookie);
  const token = cookies[AUTH_COOKIE];
  if (!token) {
    await reply.code(401).send({ message: "authentication required" });
    return null;
  }

  const actor = database.findUserByAuthToken(token);
  if (!actor) {
    await reply.code(401).send({ message: "authentication required" });
    return null;
  }

  return actor;
}

export async function createApp(options: AppOptions = {}) {
  const config = options.config || loadConfig();
  const changeRuntimeFingerprint = hashCanonical({
    plannerModel: config.opencodeModel,
    safetyModel: config.safetyOpencodeModel,
    capabilityContract: hashCanonical(capabilityPlannerContract()),
    hostRunContract: hashCanonical(hostRunPlannerContract()),
    brokerRoleContract: "ephemeral-role-workspace-v7",
    executorBoundaryContract: "dynamic-capability-v16-daemonless-kaniko",
  });
  if (config.nodeEnv === "production" && config.adminPassword === "change-me-now") {
    throw new Error("COCKPIT_ADMIN_PASSWORD must be changed before running in production");
  }
  if (config.nodeEnv === "production" && config.terminalSigningSecret === "development-terminal-secret") {
    throw new Error("COCKPIT_TERMINAL_SIGNING_SECRET must be changed before running in production");
  }
  if (config.requireModelDiversity && config.opencodeModel === config.safetyOpencodeModel) {
    throw new Error("COCKPIT_REQUIRE_MODEL_DIVERSITY requires different planner and safety models");
  }

  const database = options.database ?? new CockpitDatabase(config.dbPath);
  const tmux = options.tmuxAdapter || createTmuxAdapter(config.tmuxMode);
  const agents = listAgents(config.plannerRuntime);
  const scripts = listScripts();
  const safetyReviewRunner = options.safetyReviewRunner || generateRunbookSafetyReview;

  // Borg-Zustand für die Anzeige: derselbe typisierte Weg wie im Job
  // (`sudo -n /usr/local/sbin/cockpit-borg-action status` über den Executor),
  // aber lesend und ohne Job. Kein Modell, kein Plan, kein Audit-Eintrag —
  // nichts wird verändert; die Herkunft jedes Werts steht in der Antwort.
  const borgStatus = createBorgStatusService({
    ttlMs: BORG_STATUS_TTL_MS,
    maxWaitMs: options.borgStatusMaxWaitMs ?? BORG_STATUS_REQUEST_WAIT_MS,
    minIntervalMs: BORG_STATUS_MIN_INTERVAL_MS,
    log: options.borgStatusLog ?? ((line) => console.log(line)),
    readReport: options.borgStatusReader || (async () => {
      if (!config.executorBrokerSocket || !config.executorBrokerSecret) {
        throw new Error("executor broker is not configured");
      }
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      const payload = { action: "borg.status" as const, target: "state", expiresAt };
      return await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
        ...payload,
        envelopeDigest: borgStatusRequestDigest(payload),
      }, BORG_EXECUTOR_TIMEOUT_MS);
    }),
  });
  // Backup-Aufbewahrung (Aufräum-Dienst auf Lab0): Zustand lesen und Einstellung
  // ändern, beides über den Executor. Die Grenzen prüfen API und Helfer.
  const borgRetention = createRetentionService({
    run: options.borgRetentionRunner || (async (action, target) => {
      if (!config.executorBrokerSocket || !config.executorBrokerSecret) {
        throw new Error("executor broker is not configured");
      }
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      const payload = { action: action as ExecutorActionKind, target, expiresAt };
      return await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
        ...payload,
        envelopeDigest: retentionRequestDigest(payload),
      });
    }),
  });
  const terminalSigningSecret = Buffer.from(config.terminalSigningSecret, "utf8");
  const loginAttempts = new Map<string, LoginAttemptState>();
  const scheduleLocks = new Set<string>();
  const activeOrders = new Set<string>(); // Rate limiting: max 1 order per session

  async function createRunbookPlan(
    actor: UserSummary,
    runbook: RunbookDefinition,
    session: { id: string; name: string } | null,
    options: { trigger: "manual" | "scheduled"; autoDispatch: boolean; scheduleId?: string } = {
      trigger: "manual",
      autoDispatch: true
    }
  ) {
    const runbookVersionHash = computeRunbookVersionHash(runbook);
    const riskClass: ExecutionRiskClass = runbook.requiresApproval || runbook.privilegedHelperRequested ? "high" : "low";
    const normalizedInput = {
      runbookId: runbook.id,
      runbookVersionHash,
      sessionId: session?.id || null,
      sessionName: session?.name || null,
      trigger: options.trigger,
      scheduleId: options.scheduleId || null
    };

    const plannerReview = review(
      INTERNAL_EXECUTION_AGENTS.planner.id,
      "passed",
      `${INTERNAL_EXECUTION_AGENTS.planner.name} normalized ${runbook.name} into a bounded runbook request.`,
      {
        integration: runbook.integration,
        privilegedHelperRequested: runbook.privilegedHelperRequested,
        sessionLinked: Boolean(session),
        runbookVersionHash
      }
    );
    const safetyReview = await safetyReviewRunner(
      {
        runbook,
        runbookVersionHash,
        riskClass,
        sessionId: session?.id || null,
        trigger: options.trigger,
        scheduleId: options.scheduleId || null
      },
      {
        repoRoot: config.repoRoot,
        plannerRuntime: config.plannerRuntime,
        copilotExecutable: config.copilotExecutable,
        copilotModel: config.copilotModel,
        opencodeExecutable: config.opencodeExecutable,
        opencodeModel: config.safetyOpencodeModel,
        agentBrokerSocket: config.agentBrokerSocket,
      }
    );
    const planState = resolveRunbookPlanState(runbook, safetyReview);
    const policyReview = review(
      null,
      "passed",
      "Deterministic policy gate confirmed the runbook is allowlisted and the request stayed within the manifest contract.",
      {
        runbookId: runbook.id,
        targetType: "runbook",
        runbookVersionHash
      }
    );
    const preExecutionHook = review(
      null,
      planState.status === "blocked" ? "blocked" : "passed",
      planState.status === "blocked"
        ? "Pre-exec hook kept the runbook blocked because the safety review did not approve bounded dispatch."
        : session
          ? "Pre-exec hook bound the runbook request to the selected cockpit session."
          : "Pre-exec hook accepted the runbook request without a linked tmux session.",
      {
        sessionId: session?.id || null,
        runbookVersionHash
      }
    );
    const runtimeHook = review(
      null,
      planState.status === "blocked"
        ? "not_run"
        : planState.requiresApproval
          ? "not_run"
          : options.autoDispatch
            ? "pending"
            : "not_run",
      planState.status === "blocked"
        ? "Runtime hook did not arm because the safety review blocked dispatch."
        : planState.requiresApproval
          ? "Runtime hook is waiting for approval before dispatch."
          : options.autoDispatch
            ? "Runtime hook is armed for bounded placeholder dispatch."
            : "Runtime hook is waiting for an operator or schedule policy to dispatch the bounded executor.",
      {}
    );
    const postExecutionHook = review(
      null,
      planState.status === "blocked"
        ? "not_run"
        : planState.requiresApproval
          ? "not_run"
          : options.autoDispatch
            ? "pending"
            : "not_run",
      planState.status === "blocked"
        ? "Post-exec verification is skipped because the safety review blocked bounded execution."
        : planState.requiresApproval
          ? "Post-exec verification will run only after approval and dispatch."
          : options.autoDispatch
            ? "Post-exec verification will confirm the placeholder output and audit trail."
            : "Post-exec verification will start only after a later bounded dispatch occurs.",
      {}
    );

    const plan = database.createExecutionPlan({
      sessionId: session?.id || null,
      targetType: "runbook",
      targetId: runbook.id,
      requestedBy: actor.id,
      status: planState.status,
      riskClass,
      requiresApproval: planState.requiresApproval,
      planHash: createPlanHash({
        targetType: "runbook",
        targetId: runbook.id,
        sessionId: session?.id || null,
        requestedBy: actor.id,
        normalizedInput,
        riskClass
      }),
      planSummary:
        planState.status === "blocked"
          ? `${runbook.name} was blocked by the safety review before the bounded executor could continue.`
          : options.trigger === "scheduled"
            ? `${runbook.name} was generated by a weekly schedule and will still pass planner, safety review, policy validation, and hooks before any bounded execution continues.`
            : `${runbook.name} will run through planner, safety review, policy validation, and hooks before the bounded executor can continue.`,
      normalizedInput,
      plannerReview,
      safetyReview,
      policyReview,
      preExecutionHook,
      runtimeHook,
      postExecutionHook
    });

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.safety_reviewed",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        runbookId: runbook.id,
        runbookVersionHash,
        verdict: plan.safetyReview.verdict,
        source: plan.safetyReview.details.source || null,
        parseStatus: plan.safetyReview.details.parseStatus || null
      }
    });

    return plan;
  }

  function createPendingApprovalForPlan(plan: ExecutionPlan, actor: UserSummary, reason: string) {
    const pendingJob = database.createJob({
      sessionId: plan.sessionId,
      kind: "execution.plan",
      subjectId: plan.id,
      status: "pending_approval",
      requiresApproval: true,
      output: planJobOutput(plan, reason)
    });
    const approval = database.createApproval({
      jobId: pendingJob.id,
      requestedBy: actor.id,
      reason
    });
    const job = database.updateJob(pendingJob.id, {
      status: "pending_approval",
      approvalId: approval.id,
      output: planJobOutput(plan, reason)
    });
    const updatedPlan = database.updateExecutionPlan(plan.id, {
      approvalId: approval.id,
      status: "pending_approval"
    });

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.pending_approval",
      targetType: "execution-plan",
      targetId: updatedPlan.id,
      details: {
        approvalId: approval.id,
        requestedBy: actor.username
      }
    });

    if (plan.sessionId) {
      database.recordSessionActivity(plan.sessionId);
    }

    return { plan: updatedPlan, job, approval };
  }

  function createReadyPlanRecord(plan: ExecutionPlan, actor: UserSummary, summary: string) {
    const job = database.createJob({
      sessionId: plan.sessionId,
      kind: "execution.plan",
      subjectId: plan.id,
      status: "completed",
      requiresApproval: false,
      output: planJobOutput(plan, summary),
      completedAt: new Date().toISOString()
    });

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.ready",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        jobId: job.id,
        requestedBy: actor.username
      }
    });

    if (plan.sessionId) {
      database.recordSessionActivity(plan.sessionId);
    }

    return { plan, job };
  }

  function createBlockedPlanRecord(plan: ExecutionPlan, actor: UserSummary, summary: string) {
    const job = database.createJob({
      sessionId: plan.sessionId,
      kind: "execution.plan",
      subjectId: plan.id,
      status: "failed",
      requiresApproval: false,
      output: {
        ...planJobOutput(plan, summary),
        blockedReason: plan.safetyReview.summary
      },
      completedAt: new Date().toISOString()
    });

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.blocked",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        jobId: job.id,
        safetyVerdict: plan.safetyReview.verdict,
        requestedBy: actor.username
      }
    });

    if (plan.sessionId) {
      database.recordSessionActivity(plan.sessionId);
    }

    return { plan, job };
  }

  function pauseSchedule(scheduleId: string, actorId: string | null, summary: string, details: Record<string, unknown>) {
    const schedule = database.updateScheduledRunbook(scheduleId, {
      status: "paused"
    });
    database.createAudit({
      actorId,
      action: "schedule.paused",
      targetType: "scheduled-runbook",
      targetId: schedule.id,
      details: {
        ...details,
        summary
      }
    });
    return schedule;
  }

  async function processDueScheduledRunbooks() {
    const dueSchedules = database.listDueScheduledRunbooks(new Date().toISOString());

    for (const schedule of dueSchedules) {
      if (scheduleLocks.has(schedule.id)) {
        continue;
      }

      scheduleLocks.add(schedule.id);
      try {
        const actor = database.getUserById(schedule.ownerId);
        const runbook = findRunbook(schedule.runbookId);
        const session = database.getSessionByIdForActor(schedule.sessionId, schedule.ownerId);

        if (!actor || !runbook || !session) {
          pauseSchedule(schedule.id, actor?.id || null, "Scheduled runbook paused because actor, runbook, or session no longer resolves.", {
            actorFound: Boolean(actor),
            runbookFound: Boolean(runbook),
            sessionFound: Boolean(session)
          });
          continue;
        }

        const currentVersionHash = computeRunbookVersionHash(runbook);
        if (currentVersionHash !== schedule.runbookVersionHash) {
          pauseSchedule(schedule.id, actor.id, "Scheduled runbook paused because the reviewed runbook version changed.", {
            expectedRunbookVersionHash: schedule.runbookVersionHash,
            currentRunbookVersionHash: currentVersionHash
          });
          continue;
        }

        if (isHighRiskRunbook(runbook) && schedule.effectiveMode !== "scheduled-plan-only") {
          pauseSchedule(schedule.id, actor.id, "Scheduled runbook paused because high-risk runbooks cannot auto-dispatch in this slice.", {
            effectiveMode: schedule.effectiveMode,
            runbookId: runbook.id
          });
          continue;
        }

        const plan = await createRunbookPlan(actor, runbook, session, {
          trigger: "scheduled",
          autoDispatch: schedule.effectiveMode === "scheduled-auto",
          scheduleId: schedule.id
        });

        database.createAudit({
          actorId: actor.id,
          action: "execution.plan.created",
          targetType: "execution-plan",
          targetId: plan.id,
          details: {
            targetType: plan.targetType,
            targetId: plan.targetId,
            sessionId: session.id,
            riskClass: plan.riskClass,
            runbookVersionHash: plan.normalizedInput.runbookVersionHash,
            scheduleId: schedule.id,
            trigger: "scheduled"
          }
        });

        let executedAt: string | null = null;
        if (plan.status === "blocked") {
          createBlockedPlanRecord(plan, actor, `${runbook.name} was generated by a weekly schedule but the safety review blocked dispatch.`);
          pauseSchedule(schedule.id, actor.id, "Scheduled runbook paused because the safety review blocked the reviewed runbook version.", {
            runbookId: runbook.id,
            runbookVersionHash: plan.normalizedInput.runbookVersionHash,
            safetyVerdict: plan.safetyReview.verdict
          });
        } else if (plan.requiresApproval) {
          createPendingApprovalForPlan(
            plan,
            actor,
            `${runbook.name} was generated by a weekly schedule and requires human approval before dispatch.`
          );
        } else if (schedule.effectiveMode === "scheduled-auto" && plan.safetyReview.verdict === "passed") {
          executeRunbookPlan(plan, actor, runbook);
          executedAt = new Date().toISOString();
        } else {
          createReadyPlanRecord(
            plan,
            actor,
            plan.safetyReview.verdict === "not_run"
              ? `${runbook.name} was generated by a weekly schedule, but the safety report is incomplete and needs operator review.`
              : `${runbook.name} was generated by a weekly schedule and is ready for operator review.`
          );
        }

        const nextRunAt = computeNextWeeklyRunAt(schedule.weekday, schedule.timeUtc, new Date(new Date(schedule.nextRunAt).getTime() + 1000));
        const updatedSchedule = database.updateScheduledRunbook(schedule.id, {
          lastPlannedAt: new Date().toISOString(),
          lastRunAt: executedAt,
          nextRunAt
        });

        database.createAudit({
          actorId: actor.id,
          action: "schedule.triggered",
          targetType: "scheduled-runbook",
          targetId: updatedSchedule.id,
          details: {
            effectiveMode: updatedSchedule.effectiveMode,
            executedAt,
            nextRunAt: updatedSchedule.nextRunAt,
            runbookId: updatedSchedule.runbookId
          }
        });
      } finally {
        scheduleLocks.delete(schedule.id);
      }
    }
  }

  function createAgentPlan(actor: UserSummary, agent: AgentManifest, sessionId: string, prompt?: string, promptMaxLength = 240) {
    const normalizedPrompt = normalizePrompt(prompt, promptMaxLength);
    const riskClass: ExecutionRiskClass = agent.requiresApproval || agent.privilegedHelperRequested ? "high" : "moderate";
    const agentManifestDigest = computeAgentManifestDigest(agent);
    const checkpointContract = cloneCheckpointContract(agent.checkpointTemplate);
    const checkpointContractDigest = createCheckpointContractDigest(checkpointContract);
    const normalizedInput = {
      sessionId,
      prompt: normalizedPrompt.prompt,
      promptLength: normalizedPrompt.prompt.length,
      agentManifestDigest,
      promptContractId: agent.promptContractId,
      checkpointContractId: agent.checkpointContractId,
      checkpointContractDigest,
      checkpointContract,
      supervisionMode: agent.supervisionMode,
      executionAuthority: agent.executionAuthority
    };

    const plannerReview = review(
      INTERNAL_EXECUTION_AGENTS.planner.id,
      "passed",
      `${INTERNAL_EXECUTION_AGENTS.planner.name} reduced the agent request to a bounded launch contract for ${agent.name}.`,
      {
        integration: agent.integration,
        promptLength: normalizedPrompt.prompt.length,
        truncated: normalizedPrompt.truncated,
        agentManifestDigest,
        promptContractId: agent.promptContractId,
        checkpointContractId: agent.checkpointContractId,
        checkpointContractDigest,
        checkpointCount: checkpointContract.length
      }
    );
    const safetyReview = review(
      INTERNAL_EXECUTION_AGENTS.safety.id,
      agent.requiresApproval ? "approval_required" : "passed",
      agent.requiresApproval
        ? agent.supervisionMode === "session-observed"
          ? `${INTERNAL_EXECUTION_AGENTS.safety.name} requires explicit operator approval before ${agent.name} can start presenting staged remediation checkpoints in the session.`
          : `${INTERNAL_EXECUTION_AGENTS.safety.name} requires explicit approval before ${agent.name} can request any privileged helper.`
        : `${INTERNAL_EXECUTION_AGENTS.safety.name} accepted the prompt because the launch path stays inside the bounded local agent launcher contract.`,
      {
        removedControlChars: normalizedPrompt.removedControlChars,
        truncated: normalizedPrompt.truncated,
        requiresApproval: agent.requiresApproval,
        supervisionMode: agent.supervisionMode,
        executionAuthority: agent.executionAuthority,
        checkpointContractDigest,
        checkpointCount: checkpointContract.length
      }
    );
    const policyReview = review(
      null,
      "passed",
      "Deterministic policy gate confirmed the agent manifest is allowlisted and no browser-supplied shell command crosses the boundary.",
      {
        agentId: agent.id,
        targetType: "agent",
        agentManifestDigest,
        promptContractId: agent.promptContractId,
        checkpointContractDigest,
        checkpointCount: checkpointContract.length
      }
    );
    const preExecutionHook = review(
      null,
      "passed",
      normalizedPrompt.removedControlChars || normalizedPrompt.truncated
        ? "Pre-exec hook normalized the agent prompt before dispatching the bounded launch request."
        : "Pre-exec hook accepted the agent prompt without modifications.",
      {
        removedControlChars: normalizedPrompt.removedControlChars,
        truncated: normalizedPrompt.truncated,
        sessionId,
        agentManifestDigest,
        checkpointContractDigest
      }
    );
    const runtimeHook = review(
      null,
      agent.requiresApproval ? "not_run" : "pending",
      agent.requiresApproval
        ? "Runtime hook is waiting for approval before dispatch."
        : "Runtime hook is ready to observe the bounded local agent launch.",
      {}
    );
    const postExecutionHook = review(
      null,
      agent.requiresApproval ? "not_run" : "pending",
      agent.requiresApproval
        ? "Post-exec verification will only run after approval."
        : "Post-exec verification will capture the launch result and keep the session auditable.",
      {}
    );

    return database.createExecutionPlan({
      sessionId,
      targetType: "agent",
      targetId: agent.id,
      requestedBy: actor.id,
      status: agent.requiresApproval ? "pending_approval" : "ready",
      riskClass,
      requiresApproval: agent.requiresApproval,
      planHash: createPlanHash({
        targetType: "agent",
        targetId: agent.id,
        sessionId,
        requestedBy: actor.id,
        normalizedInput,
        riskClass
      }),
      planSummary:
        agent.supervisionMode === "session-observed"
          ? `${agent.name} will launch in the current tmux session only after approval and will stop at ${checkpointContract.length} explicit operator review checkpoints.`
          : `${agent.name} will launch only after planner and safety review, deterministic policy validation, and hook checks have passed.`,
      normalizedInput,
      plannerReview,
      safetyReview,
      policyReview,
      preExecutionHook,
      runtimeHook,
      postExecutionHook
    });
  }

  function extractAnswer(rawOutput: string): string {
    // Extract the actual answer from opencode output (after "exiting loop", before "disposing")
    const lines = rawOutput.split("\n");
    let answerStart = -1;
    let answerEnd = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes("exiting loop")) answerStart = i + 1;
      if (lines[i].includes("disposing instance") && answerStart > 0) { answerEnd = i; break; }
    }
    if (answerStart > 0 && answerEnd > answerStart) {
      return lines.slice(answerStart, answerEnd).join("\n").trim();
    }
    // Fallback: return last 500 chars, filtered
    return filterSensitiveContent(rawOutput.slice(-500));
  }

  function extractRequiredPermissions(runbook: RunbookDefinition): string[] {
    // Look for the .md file content to find ## Required Permissions section
    try {
      const mdPath = `${config.repoRoot}/bin/${runbook.scriptIds[0] || ""}`;
      if (!mdPath.endsWith(".md")) return [];
      const content = readFileSync(mdPath, "utf-8");
      const permMatch = content.match(/## Required Permissions\n([\s\S]*?)(?:\n\n|\n```|$)/);
      if (!permMatch) return [];
      return permMatch[1].split("\n")
        .map((l: string) => l.trim())
        .filter((l: string) => l.startsWith("/") && !l.includes(" ") && l.length > 2);
    } catch {
      return [];
    }
  }

  function executeRunbookPlan(plan: ExecutionPlan, actor: UserSummary, runbook: RunbookDefinition) {
    const session = plan.sessionId ? database.getSessionByIdForActor(plan.sessionId, plan.requestedBy) : null;
    if (!session) {
      throw new Error("session not found for runbook plan");
    }

    // Privilege is granted only by the versioned, administrator-installed
    // sudoers manifest. Runtime plans can request a registered helper, but
    // they can never manufacture new sudo authority.
    // If the operating system has no matching static sudoers entry, `sudo -n`
    // fails closed and the job records a prerequisite failure.

    const dispatch = buildRunbookDispatch(config.repoRoot, runbook);
    const launch = tmux.launchCommand(session.tmuxSessionName, dispatch.windowName, dispatch.command);
    if (launch.started) database.setSessionStatus(session.id, "active");

    const job = database.createJob({
      sessionId: session.id,
      kind: "runbook",
      subjectId: runbook.id,
      status: "running",
      requiresApproval: false,
      output: {
        ...runbookDispatchOutput(runbook, session.name, session.tmuxSessionName, dispatch.windowName, actor, launch.note),
        planId: plan.id,
        planHash: plan.planHash,
        tmuxBackend: launch.backend,
        tmuxWindowName: dispatch.windowName
      }
    });

    const updatedPlan = database.updateExecutionPlan(plan.id, {
      status: "executed",
      executedJobId: job.id,
      runtimeHook: review(
        null,
        "passed",
        "Runtime hook dispatched the runbook into the host tmux session through the bounded executor contract.",
        { jobId: job.id, backend: launch.backend, windowName: dispatch.windowName }
      ),
      postExecutionHook: review(
        null,
        "pending",
        "Post-exec verification is waiting for the operator or a future runtime callback to confirm the final outcome.",
        { jobId: job.id, tmuxSessionName: session.tmuxSessionName, windowName: dispatch.windowName }
      )
    });

    database.recordSessionActivity(session.id);

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.executed",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        targetType: plan.targetType,
        targetId: plan.targetId,
        executedJobId: job.id
      }
    });
    database.createAudit({
      actorId: actor.id,
      action: "runbook.dispatched",
      targetType: "runbook",
      targetId: runbook.id,
      details: {
        runbookId: runbook.id,
        sessionId: session.id,
        tmuxSessionName: session.tmuxSessionName,
        tmuxWindowName: dispatch.windowName
      }
    });

    return { plan: updatedPlan, job };
  }

  function executeAgentPlan(
    plan: ExecutionPlan,
    actor: UserSummary,
    agent: AgentManifest,
    windowSuffix = "",
    opencodeModel = config.opencodeModel,
  ) {
    if (config.agentBrokerSocket) {
      throw new Error("local agent execution is disabled while the isolated agent broker is configured");
    }
    const session = plan.sessionId ? database.getSessionRuntimeTargetForActor(plan.sessionId, plan.requestedBy) : null;
    if (!session) {
      throw new Error("session not found for agent plan");
    }

    const prompt =
      typeof plan.normalizedInput.prompt === "string"
        ? plan.normalizedInput.prompt
        : "Inspect the current maintenance context and report back.";
    const logFile = `/tmp/opencode-${session.id.substring(0,8)}-${agent.id}${windowSuffix}.log`;
    const command = buildAgentCommand(config.repoRoot, agent, prompt, {
      plannerRuntime: config.plannerRuntime,
      copilotExecutable: config.copilotExecutable,
      copilotModel: config.copilotModel,
      opencodeExecutable: config.opencodeExecutable,
      opencodeModel,
      logFile,
    });
    const checkpointContract = parseCheckpointContractValue(plan.normalizedInput.checkpointContract);
    const checkpointState = createInitialCheckpointState(checkpointContract);

    // Log and launch agent in tmux
    const windowName = slugify(`agent-${agent.id}${windowSuffix}`);
    const launch = tmux.launchCommand(session.tmuxSessionName, windowName, command);
    if (launch.started) database.setSessionStatus(session.id, "active");
    const job = database.createJob({
      sessionId: session.id,
      kind: "agent",
      subjectId: agent.id,
      status: "completed",
      requiresApproval: false,
      output: {
        ...agentOutput(agent, prompt, launch.started, launch.note),
        planId: plan.id,
        planHash: plan.planHash,
        agentManifestDigest: typeof plan.normalizedInput.agentManifestDigest === "string" ? plan.normalizedInput.agentManifestDigest : null,
        promptContractId: typeof plan.normalizedInput.promptContractId === "string" ? plan.normalizedInput.promptContractId : null,
        checkpointContractId:
          typeof plan.normalizedInput.checkpointContractId === "string" ? plan.normalizedInput.checkpointContractId : null,
        checkpointContractDigest:
          typeof plan.normalizedInput.checkpointContractDigest === "string"
            ? plan.normalizedInput.checkpointContractDigest
            : null,
        checkpoints: checkpointState.checkpoints,
        activeCheckpointId: checkpointState.activeCheckpointId,
        supervisionMode: typeof plan.normalizedInput.supervisionMode === "string" ? plan.normalizedInput.supervisionMode : null
      },
      completedAt: new Date().toISOString()
    });

    const updatedPlan = database.updateExecutionPlan(plan.id, {
      status: "executed",
      executedJobId: job.id,
      runtimeHook: review(
        null,
        "passed",
        "Runtime hook observed the bounded local agent launch complete through the tmux adapter contract.",
        { jobId: job.id, started: launch.started, backend: launch.backend }
      ),
      postExecutionHook: review(
        null,
        "passed",
        "Post-exec hook captured the launch outcome and preserved the audit trail for operator takeover.",
        { jobId: job.id }
      )
    });

    database.recordSessionActivity(session.id);
    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.executed",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        targetType: plan.targetType,
        targetId: plan.targetId,
        executedJobId: job.id
      }
    });
    database.createAudit({
      actorId: actor.id,
      action: "agent.launched",
      targetType: "agent",
      targetId: agent.id,
      details: {
        sessionId: session.id,
        tmuxBackend: launch.backend,
        planId: plan.id,
        checkpointContractDigest:
          typeof plan.normalizedInput.checkpointContractDigest === "string"
            ? plan.normalizedInput.checkpointContractDigest
            : null,
        activeCheckpointId: checkpointState.activeCheckpointId
      }
    });

    return { plan: updatedPlan, job };
  }

  database.initialize();
  database.seedAdmin(config.adminUsername, config.adminPassword);
  // Load persisted dynamic runbooks
  loadDynamicRunbooks(database.listDynamicRunbooks());
  for (const user of options.bootstrapUsers || []) {
    database.createUser(user.username, user.password, user.role || "admin");
  }

  const app = Fastify({ logger: false }) as FastifyInstance & {
    processDueScheduledRunbooks?: () => Promise<void>;
    telegramApprovalTick?: () => Promise<void>;
    expireDuePlanReviews?: () => void;
  };

  const schedulerInterval = setInterval(() => {
    void processDueScheduledRunbooks();
    expireDuePlanReviews();
  }, 30_000);

  app.processDueScheduledRunbooks = processDueScheduledRunbooks;
  app.expireDuePlanReviews = expireDuePlanReviews;

  // Jochens Ja per Telegram für Klasse A (card t_1e9bc441): workshop runs on
  // box, reviewed self-updates on VPS and Lab0 (card t_efc1d03e); only with a
  // known instance role and only when telegram.env switched it on completely;
  // otherwise nothing runs and the Cockpit click is the only way, as before.
  const telegramApproval = config.telegramApproval && config.instanceRole
    ? createTelegramApproval({
      settings: config.telegramApproval,
      role: config.instanceRole,
      database,
      call: options.telegramCall ?? telegramBotCall(config.telegramApproval.token),
      approve: approveFromTelegram,
      envelopeErrors: (job) => {
        const owner = database.getJobOwnerId(job.id);
        return owner ? envelopeErrorsFor(job, job.output?.envelope as ExecutionEnvelope | undefined, owner, jobIntent(job), true) : ["job owner is unavailable"];
      },
      link: (jobId) => cardLink(`job-${jobId}`, config.webUrl ?? null),
      ...(options.telegramNow ? { now: options.telegramNow } : {}),
    })
    : null;
  const telegramInterval = telegramApproval && options.telegramPollMs !== 0
    ? setInterval(() => { void telegramApproval.tick(); }, options.telegramPollMs ?? 15_000)
    : null;
  if (telegramApproval) app.telegramApprovalTick = telegramApproval.tick;

  // Ereignisstrom für Agenten (Karte t_7bde8a77, doc/setup/agent-events.md):
  // nur mit COCKPIT_EVENTS_SSE=on; sonst schreibt kein Job-Schreibpfad ins Journal.
  const eventSettings = config.eventStream ?? EVENT_STREAM_DEFAULTS;
  const eventHub = config.eventsSse ? new EventStreamHub(eventSettings, database.jobEvents, JOB_EVENT_FORMAT) : null;
  if (eventHub) {
    database.jobEvents.enable({
      instance: config.instanceRole ?? null, settings: eventSettings, log: (line) => console.log(line),
      operatorLink: (job) => withOperatorLink(job).operatorLink ?? null,
      ownerOf: (jobId) => database.getJobOwnerId(jobId),
      waitingJobs: () => database.listJobsByStatus("hermes-change", "blocked_user_approval"),
    });
  }
  const expiryInterval = eventHub ? setInterval(() => database.jobEvents.recordExpiredApprovals(), eventSettings.expiryCheckMs) : null;
  expiryInterval?.unref();
  app.addHook("preClose", async () => eventHub?.closeAll());

  app.addHook("onClose", async () => {
    clearInterval(schedulerInterval);
    if (telegramInterval) clearInterval(telegramInterval);
    if (expiryInterval) clearInterval(expiryInterval);
    database.close();
  });

  app.get("/api/health", async () => ({
    ok: true,
    tmuxBackend: tmux.backend,
    jobs: interruptibleJobs(),
    security: {
      modelDiversity: config.opencodeModel !== config.safetyOpencodeModel,
      agentIsolation: Boolean(config.agentBrokerSocket && existsSync(config.agentBrokerSocket)),
      runnerIsolation: Boolean(config.runnerBrokerSocket && existsSync(config.runnerBrokerSocket)),
      typedExecutor: Boolean(config.executorBrokerSocket && existsSync(config.executorBrokerSocket)),
      telegramApproval: telegramApproval !== null,
      warning: config.opencodeModel === config.safetyOpencodeModel
        ? "Planner and safety reviewer use the same configured model; role isolation remains, but correlated errors are more likely."
        : null,
    },
  }));

  // Borg-Zustand: letzter borgmatic-Lauf (Zeitstempel, Ergebnis, Exit-Status) und
  // das Ergebnis des letzten Repo-Checks — read-only, gemessen über die
  // typisierte Leseaktion `borg.status`. GET liefert den Stand und stösst eine
  // veraltete Messung im Hintergrund an; POST /refresh wartet kurz auf ein
  // frisches Ergebnis (mehr gibt der Helfer nicht her, er läuft in eigener Unit).
  app.get("/api/borg/status", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    return await borgStatus.measure({ waitMs: 0 });
  });

  app.post("/api/borg/status/refresh", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    return await borgStatus.measure({ force: true, waitMs: BORG_STATUS_REQUEST_WAIT_MS });
  });

  // Backup-Aufbewahrung (doc/setup/borg-retention.md). Lesen und der Dienstlauf
  // sind frei; eine Einstellung innerhalb der Grenzen auch (mit Audit). Unter der
  // Untergrenze und das Fortsetzen nach einer Anomalie nur mit Jochens Freigabe:
  // Admin-Sitzung, ausdrücklich bestätigt, mit Grund.
  app.get("/api/borg/retention", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    return await borgRetention.view();
  });

  app.put("/api/borg/retention", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    const body = (request.body || {}) as Record<string, unknown>;
    const approval = readApproval(actor.role, body);
    if (approval.problem) {
      database.createAudit({ actorId: actor.id, action: "borg.retention.approval_refused", targetType: "borg-retention", targetId: "lab0", details: { requested: body, problem: approval.problem } });
      return reply.code(403).send({ message: approval.problem });
    }
    const decision = decideRetentionChange(body, approval);
    if (decision.kind === "refused") {
      return reply.code(400).send({ message: `retention outside the fixed bounds: ${decision.errors.join("; ")}`, errors: decision.errors });
    }
    if (decision.kind === "needs-approval") {
      database.createAudit({ actorId: actor.id, action: "borg.retention.approval_needed", targetType: "borg-retention", targetId: "lab0", details: { requested: body, reasons: decision.reasons } });
      return reply.code(409).send({ message: `below the minimum, needs Jochen's approval: ${decision.reasons.join("; ")}`, needsApproval: true, reasons: decision.reasons });
    }
    let output: string;
    try {
      output = await borgRetention.change(decision.approved ? "borg.retention.set-approved" : "borg.retention.set", retentionTarget(decision.settings));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      database.createAudit({ actorId: actor.id, action: "borg.retention.change_failed", targetType: "borg-retention", targetId: "lab0", details: { requested: decision.settings, error: message.slice(0, 500) } });
      return reply.code(502).send({ message: `the retention helper refused or failed: ${message.slice(0, 300)}` });
    }
    let previous: unknown = null;
    try { previous = (JSON.parse(output.trim().split("\n").pop() || "{}") as { vorher?: unknown }).vorher ?? null; } catch { previous = null; }
    database.createAudit({
      actorId: actor.id,
      action: decision.approved ? "borg.retention.changed_with_approval" : "borg.retention.changed",
      targetType: "borg-retention",
      targetId: "lab0",
      details: { previous, next: decision.settings, ...(decision.approved ? { belowMinimum: decision.belowMinimum, approvalReason: approval.reason } : {}) },
    });
    return await borgRetention.view(true);
  });

  app.post("/api/borg/retention/run", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    try {
      await borgRetention.change("borg.retention.run", "state");
    } catch (error) {
      return reply.code(502).send({ message: `the service could not be started: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}` });
    }
    database.createAudit({ actorId: actor.id, action: "borg.retention.run_requested", targetType: "borg-retention", targetId: "lab0", details: {} });
    return await borgRetention.view(true);
  });

  app.post("/api/borg/retention/resume", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    const body = (request.body || {}) as { anomalyId?: unknown };
    const approval = readApproval(actor.role, body);
    if (!approval.valid) {
      database.createAudit({ actorId: actor.id, action: "borg.retention.approval_refused", targetType: "borg-retention", targetId: "lab0", details: { resume: body.anomalyId ?? null, problem: approval.problem || "approval missing" } });
      return reply.code(actor.role === "admin" ? 400 : 403).send({ message: approval.problem || "resuming after an anomaly needs Jochen's approval (confirmed, with a reason)" });
    }
    if (typeof body.anomalyId !== "string" || !/^[a-f0-9]{16}$/.test(body.anomalyId)) {
      return reply.code(400).send({ message: "anomalyId must name the anomaly shown in the cockpit" });
    }
    try {
      await borgRetention.change("borg.retention.resume", body.anomalyId);
    } catch (error) {
      return reply.code(409).send({ message: `the helper did not resume: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}` });
    }
    database.createAudit({ actorId: actor.id, action: "borg.retention.resumed", targetType: "borg-retention", targetId: "lab0", details: { anomalyId: body.anomalyId, approvalReason: approval.reason } });
    return await borgRetention.view(true);
  });

  app.post("/api/research", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;

    const body = (request.body || {}) as { prompt?: string; sessionId?: string };
    if (!body.prompt || !body.sessionId) {
      return reply.code(400).send({ message: "prompt and sessionId are required" });
    }

    // Delegate to the agent launch endpoint (same proven code path)
    const agent = findAgent("planner-agent", "opencode");
    if (!agent) return reply.code(500).send({ message: "planner not available" });

    const session = database.getSessionRuntimeTargetForActor(body.sessionId, actor.id);
    if (!session) return reply.code(404).send({ message: "session not found" });

    const plan = createAgentPlan(actor, agent, session.id, body.prompt);
    executeAgentPlan(plan, actor, agent);

    return reply.code(202).send({
      message: "research started",
      sessionId: session.id,
      note: "Planner is analyzing. Results available at GET /api/sessions/:id/output in ~45s."
    });
  });

  function extractRunnerHandoff(raw: string): string {
    const noTimestamps = raw
      .split("\n")
      .filter(l => !l.startsWith("timestamp=") && !l.startsWith("tee:") && l.trim() !== "")
      .join("\n");
    // Primary: look for ## EXECUTION RESULT handoff section
    const handoffStart = noTimestamps.search(/\n## EXECUTION RESULT/);
    if (handoffStart > 0) {
      let output = noTimestamps.slice(handoffStart + 1);
      const endMarkers = [/\nng loop"/, /\nsing instance"/, /\nroot@vmd/, /\nexec bash/];
      for (const m of endMarkers) {
        const idx = output.search(m);
        if (idx > 0) { output = output.slice(0, idx); }
      }
      return output.trim();
    }
    // Fallback: find the model's execution output
    // Runner outputs after reading the .md: "$ command", then actual stdout, then model summary
    const execIndex = noTimestamps.search(/\n\$ \/usr\/|\n\$ \w+.*&&/);
    if (execIndex > 0) {
      let output = noTimestamps.slice(execIndex + 1);
      const endMarkers = [/\nng loop"/, /\nsing instance"/, /\nroot@vmd/, /\nexec bash/];
      for (const m of endMarkers) {
        const idx = output.search(m);
        if (idx > 0) { output = output.slice(0, idx); }
      }
      return output
        .split("\n")
        .filter(l => !l.includes("/root/.local/share/opencode/snapshot/") && l.trim() !== "")
        .join("\n")
        .trim();
    }
    // Alternative: look for "EXECUTION RESULT" or "Done." or "Executing"
    const altIndex = noTimestamps.search(/\n(EXECUTION RESULT|Done\.|Executing|STATUS:)/);
    if (altIndex > 0) {
      let output = noTimestamps.slice(altIndex + 1);
      const endMarkers = [/\nng loop"/, /\nsing instance"/, /\nroot@vmd/];
      for (const m of endMarkers) {
        const idx = output.search(m);
        if (idx > 0) { output = output.slice(0, idx); }
      }
      return output
        .split("\n")
        .filter(l => !l.includes("/root/.local/share/opencode/snapshot/") && l.trim() !== "")
        .join("\n")
        .trim();
    }
    // Last resort: strip debug, keep anything that looks like content
    return noTimestamps
      .split("\n")
      .filter(l => l.length > 10 && !l.match(/^[a-z]+ \w+=\w+/))
      .join("\n")
      .trim();
  }

  // opencode's log noise around a model answer (ANSI colours, log lines, the
  // "> build · model" banner); everything else is the model's own text.
  function stripAgentNoise(raw: string): string {
    return raw
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split(/\r?\n/)
      .filter((line) => !/^(?:timestamp=|tee:|> build )/.test(line))
      .join("\n")
      .trim();
  }

  // A research answer is evidence the caller reads word for word (card
  // t_f7cc608e: the runner's line filter dropped "cockpit-agent" and "rc=0"
  // from answers without a "## " heading). Only the opencode noise goes; the
  // old tmux log path is first cut to the answer between its loop markers.
  function extractResearchAnswer(raw: string): string {
    return stripAgentNoise(raw.includes("disposing instance") ? extractAnswer(raw) : raw);
  }

  // The planner's text from its manifest fence or first section on, or the
  // whole answer without noise when it has neither (never the runner filter).
  function extractPlannerText(raw: string): string {
    return cutModelOutput(raw) ?? stripAgentNoise(raw);
  }

  function extractCleanOutput(raw: string): string {
    return cutModelOutput(raw) ?? filterRunnerOutput(raw);
  }

  function withoutLogLines(raw: string): string {
    return raw
      .split("\n")
      .filter(l => !l.startsWith("timestamp=") && !l.startsWith("tee:") && l.trim() !== "")
      .join("\n");
  }

  function cutModelOutput(raw: string): string | null {
    const noTimestamps = withoutLogLines(raw);
    // Planner output: preserve a dynamic capability fence even when it precedes legacy markdown sections.
    const fenceStart = noTimestamps.search(
      /(?:^|\n)```(?:capability|host-run|json)?\s*\n(?=\s*\{[\s\S]{0,1000}?"version"\s*:\s*"cockpit-(?:capability|host-run)\/v1")/i
    );
    // A host-run manifest in a bash/sh fence (Lab0 job 4553505c): the cleaner has
    // no bash detection of its own. Only when the door's own reader
    // (shellFenceManifest on typedPlanScript) takes the plan's script as the
    // manifest is the text kept from that very fence on (typedPlanScriptStart,
    // the same regex) — so a shell fence in front of a JSON fence is never cut
    // away, and a fence in mid-line is the same fence for both.
    const shellStart = shellFenceManifest(noTimestamps) ? typedPlanScriptStart(noTimestamps) : -1;
    const lineStart = (index: number) => {
      const at = noTimestamps[index] === "\n" ? index + 1 : index;
      return noTimestamps.lastIndexOf("\n", at - 1) + 1;
    };
    const modelStart = noTimestamps.search(/(?:^|\n)## /);
    // A capability/host-run/json fence keeps main's cut: the plan starts at the
    // fence, so shell blocks in front of it never reach typedPlanScript. Only the
    // bash manifest is cut at the start of its line and never behind the model's
    // first section: a bash fence after "## Intent" keeps the sections in front of it.
    const cuts = [
      ...(fenceStart >= 0 ? [lineStart(fenceStart)] : []),
      ...(shellStart >= 0 ? [Math.min(...[shellStart, modelStart].filter((index) => index >= 0).map(lineStart))] : []),
    ];
    const contentStart = cuts.length > 0 ? Math.min(...cuts)
      : modelStart >= 0 ? lineStart(modelStart) : -1;
    if (contentStart >= 0) {
      let output = noTimestamps.slice(contentStart);
      // Stop at trailing debug wrap noise
      const endMarkers = [/\nng loop"/, /\nsing instance"/, /\nroot@vmd/, /\nng hash=/];
      for (const m of endMarkers) {
        const idx = output.search(m);
        if (idx > 0) { output = output.slice(0, idx); }
      }
      return output.trim();
    }
    return null;
  }

  // Runner output: strip ALL debug fragments, keep only command output
  function filterRunnerOutput(raw: string): string {
    return withoutLogLines(raw)
      .split("\n")
      .filter(l => {
        const t = l.trim();
        // Keep lines that look like real content
        if (t.startsWith("#") || t.startsWith("```") || t.startsWith("echo") ||
            t.startsWith("$ ") || t.startsWith("===") || t.startsWith("> ") ||
            t.startsWith("/") || t.startsWith("[") ||
            t.match(/^[A-Z][a-z]/) || t.match(/^\d/) ||
            t.includes(": ") || t.match(/^[a-z]+ [a-z]+ [a-z]+:/i) ||
            t.length > 60) return true;
        // Drop: short fragments, wrapped debug, navigation output
        if (t.length < 30 && !t.match(/^[A-Z0-9#]/)) return false;
        if (/^[a-z]+ [a-z]+="[^"]/.test(t)) return false;
        if (t.startsWith("updated=") || t.startsWith("removed=")) return false;
        return false;
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function stripHashNoise(text: string): string {
    return text
      .split("\n")
      .filter(l => {
        const t = l.trim();
        if (!t) return false;
        if (/^[0-9a-f]{20,}$/.test(t)) return false;
        if (t.includes("/root/.local/share/opencode/snapshot/")) return false;
        if (t.includes("73b976bfb76d8f75a5b24372db5108dd1a3d1d91")) return false;
        if (t.match(/^[a-z]+[.=]ses_/)) return false;
        if (t.includes("small=false agent=")) return false;
        return true;
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function pollPlannerOutput(tmuxSessionName: string, windowName: string, timeoutMs: number): string | null {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const out = execSync(
          `tmux capture-pane -t "${tmuxSessionName}:${windowName}" -p -S -1000 2>/dev/null || true`,
          { encoding: "utf-8", timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
        ).trim();
        // tmux wraps at 80 cols; check for unique prefix across line breaks
        const flat = out.replace(/\n/g, "");
        if (flat.includes("exiti") && flat.includes("disposing instance")) {
          return extractCleanOutput(out);
        }
      } catch { /* retry */ }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const sleepMs = Math.min(2000, remaining);
      execSync(`sleep ${(sleepMs / 1000).toFixed(1)}`, { timeout: sleepMs + 2000 });
    }
    return null;
  }

  function pollAgentOutput(logFile: string, timeoutMs: number): string | null {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const out = execSync(`cat ${logFile} 2>/dev/null || true`, {
          encoding: "utf-8", timeout: 5000, maxBuffer: 2 * 1024 * 1024,
        }).trim();
        if (out.includes("disposing instance")) return out;
      } catch { }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      execSync("sleep 2", { timeout: 4000 });
    }
    return null;
  }

  async function pollAgentLog(logFile: string, timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const output = await readFile(logFile, "utf-8");
        if (output.includes("disposing instance")) return output;
      } catch { /* log is created by the agent after startup */ }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return null;
  }

  async function runIsolatedAgent(
    actor: UserSummary,
    session: { id: string },
    agent: AgentManifest,
    role: "planner" | "research" | "runner" | "safety" | "verifier",
    prompt: string,
    windowSuffix: string,
    timeoutMs: number,
    model = config.opencodeModel,
    jobId?: string,
  ): Promise<string> {
    if (config.agentBrokerSocket) {
      try {
        const { output, engine } = await runBrokerAgentWithEngine(brokerSocketForRole(config, role), role, buildBrokerAgentPrompt(agent, prompt));
        if (jobId && engine) recordAgentEngine(jobId, role, engine);
        return output;
      } catch (error) {
        if (jobId && error instanceof BrokerAgentError && error.engine) recordAgentEngine(jobId, role, error.engine);
        throw error;
      }
    }
    executeAgentPlan(createAgentPlan(actor, agent, session.id, prompt, 30_000), actor, agent, windowSuffix, model);
    const logFile = `/tmp/opencode-${session.id.substring(0,8)}-${agent.id}${windowSuffix}.log`;
    const output = await pollAgentLog(logFile, timeoutMs);
    if (!output) throw new Error(`${role} did not finish within the execution timeout`);
    return output;
  }

  // Which engine planned, researched, reviewed, ran or verified stays on the job
  // (output.agentEngine: planner, research, safety, doorkeeper, update-review,
  // runner, verifier), and a Claude failure that opencode (DeepSeek) stood in for is
  // marked NOTBETRIEB in output.notbetrieb — Hermes reports it to Jochen (cards
  // t_936d9b0f, t_dc74af18). updateHermesJob carries both through every later update.
  function recordAgentEngine(jobId: string, role: string, engine: AgentEngine): void {
    const job = database.getJob(jobId);
    if (!job || job.status === "withdrawn") return;
    const engines: Record<string, AgentEngine> = { ...(job.output?.agentEngine as Record<string, AgentEngine> | undefined), [role]: engine };
    // From the latest engine per role: a re-plan on Claude clears an older NOTBETRIEB.
    const lines = Object.entries(engines).filter(([, value]) => value?.notbetrieb)
      .map(([name, value]) => `NOTBETRIEB: ${name} ran on ${value.model} (opencode) because Claude failed: ${value.reason}`);
    const { notbetrieb: _previous, ...rest } = job.output || {};
    database.updateJob(jobId, { status: job.status, output: { ...rest, agentEngine: engines, ...(lines.length ? { notbetrieb: lines.join("\n") } : {}) } });
  }

  async function runIndependentVerification(
    actor: UserSummary,
    session: { id: string },
    planner: AgentManifest,
    intent: string,
    reviewedPlan: string,
    runnerResult: string,
    targetNote = "",
    apiHandoff = false,
    jobId?: string,
  ): Promise<string> {
    // The run has happened: whatever stops the verifier now (its prompt bound,
    // the broker, a timeout) is a verification that did not pass, never a job
    // that failed before execution (21.10.2026, ba5196ee/a86a0577).
    try {
      const { prompt } = boundedVerifierPrompt(verifierInstruction(intent, targetNote, apiHandoff), reviewedPlan, runnerResult);
      const verifierRaw = await runIsolatedAgent(actor, session, planner, "verifier", prompt, "-verifier", 5 * 60_000, config.safetyOpencodeModel, jobId);
      return verifierRaw
        ? filterSensitiveContent(extractCleanOutput(verifierRaw) || extractAnswer(verifierRaw))
        : "VERIFICATION_STATUS: failed\nREASON: verifier timeout";
    } catch (error) {
      // The message can carry the agent's stderr: it must never read as a verdict.
      const message = (error instanceof Error ? error.message : "verifier failed").replace(/VERIFICATION_STATUS/gi, "verification-status").slice(0, 1000);
      return `VERIFICATION_STATUS: failed\nREASON: the independent verification could not run: ${message}`;
    }
  }

  // The bounded runner role is ended by its broker at its time budget
  // (SIGTERM, then SIGKILL). It must therefore never carry a state step
  // (packages, GitLab, migrations, docker compose, switching over —
  // cockpit-state-steps.mjs): those run only through the host door, which never
  // ends them. A plan whose script names one is refused before the runner starts.
  function assertRunnerCanStart(planText: string): void {
    // Der ganze Plantext, nicht nur der erste Skriptblock: der Runner bekommt ihn ganz.
    const kinds = stateStepKinds(planText);
    if (kinds.length > 0) {
      throw new Error(`the plan's script contains state steps (${kinds.join(", ")}) that the runner role could be ended in; such steps run only through the host door (a host-run manifest), which never ends them`);
    }
    // Isolated: the runner only behind its own identity's broker (t_cb81637b).
    if (config.agentBrokerSocket) brokerSocketForRole(config, "runner");
  }

  async function runIsolatedRunner(actor: UserSummary, session: { id: string }, planner: AgentManifest, proposalPath: string, planText: string, jobId?: string): Promise<string> {
    assertRunnerCanStart(planText);
    // With the job: the runner's engine (Claude or the opencode stand-in) stays on it like every other role's.
    return await runIsolatedAgent(actor, session, planner, "runner", isolatedRunnerPrompt(proposalPath, planText), "-runner", 10 * 60_000, config.opencodeModel, jobId);
  }

  function isolatedRunnerPrompt(proposalPath: string, planText: string): string {
    return [
      buildRunnerPrompt(proposalPath),
      "",
      "The control plane supplied the exact HMAC-bound reviewed plan below because the isolated agent cannot access control-plane storage.",
      "Execute only this content; do not read a replacement plan from another location.",
      "## REVIEWED PLAN CONTENT",
      planText,
    ].join("\n");
  }

  // Circuit Breaker: Ab hier geht der Auftrag an den Host (Executor-Broker oder
  // Runner). Erst ein Fehlschlag nach dieser Marke ist ein echter Fehllauf; was
  // die API vorher selbst abweist (Form, fehlender Broker, Riegel), zählt nicht.
  // updateHermesJob trägt die Marke durch alle späteren Updates des Jobs.
  function markExecutionStarted(jobId: string): void {
    const job = database.getJob(jobId);
    if (job && typeof job.output?.executionStartedAt !== "string") {
      database.updateJob(jobId, { status: job.status, output: { ...job.output, executionStartedAt: new Date().toISOString() } });
    }
  }

  async function executeTypedCapabilities(planText: string, envelope: ExecutionEnvelope, manifest?: CapabilityManifest | null, reviewedUpdates: UpdateBinding[] = [], hostRun?: HostRunManifest | null): Promise<TypedExecution | null> {
    if (hostRun) return hostRunExecution(await runHostRun(envelope, hostRun));
    if (manifest) {
      if (!config.executorBrokerSocket || !config.executorBrokerSecret) throw new Error("sandbox executor broker is not configured");
      markExecutionStarted(envelope.jobId);
      const output = await runDynamicCapability(config.executorBrokerSocket, config.executorBrokerSecret, {
        action: "capability.execute", manifest, envelope, expiresAt: envelope.expiresAt, envelopeDigest: envelope.digest,
      });
      return capabilityExecution(manifest.name, filterSensitiveContent(output));
    }
    const wantsService = envelope.capabilities.includes("service.manage");
    const wantsDisk = envelope.capabilities.includes("disk.manage");
    const wantsSelfUpdate = envelope.capabilities.includes("self.update");
    const wantsDiensteUpdate = envelope.capabilities.includes("dienste.update");
    const wantsBorg = envelope.capabilities.includes("borg.manage");
    if (!wantsService && !wantsDisk && !wantsSelfUpdate && !wantsDiensteUpdate && !wantsBorg) return null;
    if (!config.executorBrokerSocket || !config.executorBrokerSecret) {
      throw new Error("typed executor broker is not configured");
    }
    const script = typedPlanScript(planText);
    const actions: Array<{ action: ExecutorActionKind; target: string }> = [];
    if (wantsService) {
      for (const line of script.split("\n")) {
        const match = line.trim().match(/^(?:sudo\s+)?(?:\/usr\/bin\/)?systemctl\s+(restart|status)\s+([a-zA-Z0-9@_.-]+)$/);
        if (match) actions.push({ action: `service.${match[1]}` as "service.restart" | "service.status", target: match[2] });
      }
    }
    if (wantsDisk) {
      const disk = parseTypedDiskActions(script);
      if (disk.unsupported.length > 0) throw new Error(`disk.manage plan contains an unsupported disk form: ${disk.unsupported[0]}`);
      actions.push(...disk.actions);
    }
    if (wantsSelfUpdate) {
      const selfUpdate = parseTypedSelfUpdates(script);
      if (selfUpdate.unsupported.length > 0) throw new Error(`self.update plan contains an unsupported self-update form: ${selfUpdate.unsupported[0]}`);
      actions.push(...selfUpdate.actions);
    }
    if (wantsDiensteUpdate) {
      const diensteUpdate = parseTypedDiensteUpdates(script);
      if (diensteUpdate.unsupported.length > 0) throw new Error(`dienste.update plan contains an unsupported form: ${diensteUpdate.unsupported[0]}`);
      actions.push(...diensteUpdate.actions);
    }
    if (wantsBorg) {
      const borg = parseTypedBorgActions(script);
      if (borg.unsupported.length > 0) throw new Error(`borg.manage plan contains an unsupported form: ${borg.unsupported[0]}`);
      // Second bolt behind the plan gate (evaluatePlanPolicy): a repair removes
      // the archives borg judges corrupt, so it may only run in the job the
      // operator approved for exactly that repair. Both sides read the same
      // script (typedPlanScript) with the same parser, so the gate and this
      // check can never disagree about what was approved.
      if (borg.actions.some((action) => action.action === "borg.repair") && !envelope.operatorApproved) {
        throw new Error("borg.repair runs only with the operator's approval bound to this job");
      }
      actions.push(...borg.actions);
    }
    if (actions.length === 0) throw new Error("typed capability plan contains no typed action");
    markExecutionStarted(envelope.jobId);
    const outputs: TypedActionOutput[] = [];
    for (const action of actions) {
      let diffSha256: string | null = null;
      const kind: UpdateKind | null = action.action === "self.update" ? "self" : action.action === "dienste.update" ? "dienste" : null;
      if (kind) {
        // The broker passes the reviewed diff hash to the runner, which refuses
        // to deploy anything else. Without a bound review (its input was
        // unavailable) only an operator-approved envelope may continue; the
        // hash is then taken now and still pins exactly that diff.
        diffSha256 = reviewedDiffFor(action.target, envelope, reviewedUpdates, kind);
        if (!diffSha256) {
          if (!envelope.operatorApproved) throw new Error(`${action.action} ${action.target} has no reviewed diff bound to this job`);
          diffSha256 = parseUpdateDiff(await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
            action: UPDATE_KINDS[kind].diffAction, target: action.target, expiresAt: envelope.expiresAt, envelopeDigest: envelope.digest,
          }, SELF_DIFF_EXECUTOR_TIMEOUT_MS), action.target, kind).diffSha256;
        }
      }
      outputs.push({ ...action, output: await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
        ...action, ...(diffSha256 ? { diffSha256 } : {}), expiresAt: envelope.expiresAt, envelopeDigest: envelope.digest,
      }, kind === "self" ? SELF_UPDATE_EXECUTOR_TIMEOUT_MS : kind === "dienste" ? DIENSTE_UPDATE_EXECUTOR_TIMEOUT_MS : action.action.startsWith("borg.") ? BORG_EXECUTOR_TIMEOUT_MS : undefined) });
    }
    // Activations come from the self.update actions' own return values only.
    return typedActionsExecution(outputs);
  }

  // The update reviewer gets the prompt unwrapped, like the plan safety review
  // (runIsolatedAgent would add the planner template). Without the agent
  // broker there is no isolated reviewer: the review fails closed.
  const updateReviewRunner = options.updateReviewRunner || (async (prompt: string, jobId?: string) => {
    if (!config.agentBrokerSocket) throw new Error("the isolated reviewer needs the agent broker");
    return await runReviewerWithEngine(prompt, jobId, "update-review");
  });

  // The doorkeeper of the general host door: the same isolated safety role,
  // its own instructions (host-run.ts). Without the agent broker there is no
  // isolated reviewer, and the review is incomplete.
  const hostRunReviewRunner = options.hostRunReviewRunner || (async (prompt: string, jobId?: string) => {
    if (!config.agentBrokerSocket) throw new Error("the isolated reviewer needs the agent broker");
    return await runReviewerWithEngine(prompt, jobId, "doorkeeper");
  });

  // The explainer of the decision card (decision-card.ts): the same isolated
  // safety role, but only a reading aid for the operator. Its engine stays on the
  // card, not in agentEngine: a fallback there is no NOTBETRIEB of the job and
  // must not show up as one in the doorkeeper's record of the door.
  // Without the agent broker there is no explainer, and the old view stays.
  const brokerSocket = config.agentBrokerSocket;
  const decisionCardRunner = options.decisionCardRunner
    || (brokerSocket ? async (prompt: string) => await runBrokerAgentWithEngine(brokerSocket, "safety", prompt) : null);
  // At most three attempts per review state (job + basis) and process, ten
  // minutes apart: until one succeeds the operator sees the old view. A new
  // review state (replanning, new findings) gets its own attempts at once.
  const decisionCardAttempts = new Map<string, { count: number; at: number }>();
  const decisionCardsEnabled = config.decisionCards !== false && decisionCardRunner !== null;

  // Writes the decision card of a job that waits for the operator. Never
  // throws, never changes status, plan, review or envelope: it only adds
  // output.decisionCard, and only while the job still waits and its review
  // material is the one the card was written for (validDecisionCard checks
  // the binding again on every read).
  async function explainForOperator(jobId: string): Promise<void> {
    if (!decisionCardsEnabled) return;
    try {
      const job = database.getJob(jobId);
      if (!job || job.subjectId !== "hermes-change" || job.status !== "blocked_user_approval" || !job.output) return;
      if (validDecisionCard(job.output)) return;
      const key = `${jobId}:${decisionBasis(job.output)}`;
      const attempt = decisionCardAttempts.get(key);
      if (attempt && (attempt.count >= 3 || Date.now() - attempt.at < 10 * 60_000)) return;
      decisionCardAttempts.set(key, { count: (attempt?.count ?? 0) + 1, at: Date.now() });
      const material = buildDecisionCardPrompt(job.output, config.instanceRole ?? null);
      const { output, engine } = await decisionCardRunner!(material.prompt, jobId);
      const parsed = parseDecisionCard(redactSecrets(output), material.expected);
      // Read again after the await: approvals and withdrawals happen meanwhile.
      const current = database.getJob(jobId);
      if (!current || current.status !== "blocked_user_approval" || !current.output) return;
      if ("problem" in parsed) {
        database.createAudit({ actorId: null, action: "hermes.decision_card.invalid", targetType: "job", targetId: jobId, details: { problem: parsed.problem.slice(0, 300) } });
        return;
      }
      const card: DecisionCard = {
        ...parsed.card, basis: material.basis, createdAt: new Date().toISOString(),
        ...(engine ? { engine: { name: engine.name, model: engine.model, ...(engine.notbetrieb ? { notbetrieb: true as const } : {}) } } : {}),
      };
      // The review material changed while the explainer ran: the card is stale.
      if (!validDecisionCard({ ...current.output, decisionCard: card })) return;
      database.updateJob(jobId, { status: current.status, output: { ...current.output, decisionCard: card } });
    } catch (error) {
      // Runs in the background: nothing may escape (the database can already be
      // closed when the API shuts down while the explainer still answers).
      try {
        database.createAudit({ actorId: null, action: "hermes.decision_card.failed", targetType: "job", targetId: jobId, details: { error: (error instanceof Error ? error.message : "explainer failed").slice(0, 300) } });
      } catch {
        // nothing left to record into
      }
    }
  }

  // The isolated safety role for the pre-install review and the doorkeeper,
  // with its engine on the job. The passes of one pre-install review are
  // collected (reviewPassEngines) and recorded once, so a later pass on Claude
  // does not hide that an earlier one ran on DeepSeek.
  const reviewPassEngines = new Map<string, AgentEngine[]>();
  async function runReviewerWithEngine(prompt: string, jobId: string | undefined, key: string): Promise<string> {
    const keep = (engine: AgentEngine | null) => {
      if (!jobId || !engine) return;
      const passes = reviewPassEngines.get(jobId);
      if (passes) passes.push(engine); else recordAgentEngine(jobId, key, engine);
    };
    try {
      const { output, engine } = await runBrokerAgentWithEngine(config.agentBrokerSocket!, "safety", prompt);
      keep(engine);
      return output;
    } catch (error) {
      if (error instanceof BrokerAgentError) keep(error.engine);
      throw error;
    }
  }

  const githubFetch = options.githubFetch || githubApiFetch();
  const hostRunPollMs = options.hostRunPollMs ?? HOST_RUN_POLL_MS;
  const hostRunSlotPollMs = options.hostRunSlotPollMs ?? HOST_RUN_SLOT_POLL_MS;
  const hostRunSlotWaitMs = options.hostRunSlotWaitMs ?? HOST_RUN_SLOT_WAIT_MS;
  const hostRunStartGraceMs = options.hostRunStartGraceMs ?? HOST_RUN_START_GRACE_MS;

  // The reviewer prompt is kept next to the proposal (<jobId>-host-run-review.md,
  // 0600): exactly what the doorkeeper read.
  // Files of reviewed repositories the plan names (card t_81392ccb): read on
  // the host through the executor (dienste.show), each with the job of the
  // Cockpit's own review that approved the installed commit, if any.
  async function readReviewedFiles(jobId: string, manifest: HostRunManifest): Promise<ReviewedFile[]> {
    const refs = reviewedRepositoryPaths(manifest);
    const files: ReviewedFile[] = [];
    for (const [index, ref] of refs.entries()) {
      if (index >= MAX_REVIEWED_FILES) { files.push(reviewedFileFailure(ref, `more than ${MAX_REVIEWED_FILES} files named`, true)); continue; }
      const repository = REVIEWED_REPOSITORIES.find((item) => item.root === ref.repository)!;
      try {
        if (!config.executorBrokerSocket || !config.executorBrokerSecret) throw new Error("typed executor broker is not configured");
        const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
        const file = parseReviewedFileShow(await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
          action: repository.showAction, target: ref.path, expiresAt, envelopeDigest: hashCanonical({ jobId, purpose: "host-run-reviewed-file", path: ref.path, expiresAt }),
        }), ref);
        if (file.head) file.reviewedBy = reviewedInstallJob(database.listCompletedJobsNaming("hermes-change", file.head), repository.kind, file.head);
        files.push(file);
      } catch (error) {
        files.push(reviewedFileFailure(ref, error instanceof Error ? error.message : "read failed"));
      }
    }
    return files;
  }

  // The package source of the host door (doc/setup/host-run.md 2c): only the
  // configured Forgejo, only the configured owners, read by the Cockpit itself.
  const packageSource: PackageSource = {
    fetch: options.forgejoFetch ?? (config.forgejoUrl && config.forgejoToken ? forgejoApiFetch(config.forgejoUrl, config.forgejoToken, config.forgejoCaFile ?? null) : null),
    owners: config.packageOwners ?? [],
    label: config.forgejoUrl ? `Forgejo ${new URL(config.forgejoUrl).host}` : "Forgejo",
  };

  async function reviewHostRun(jobId: string, manifest: HostRunManifest, proposalDir: string, force: HostRunForceContext | null = null): Promise<HostRunReviewOutcome> {
    const loaded = manifest.package ? await loadHostRunPackage(manifest.package, packageSource) : null;
    if (loaded?.problem) {
      return { manifestHash: hostRunManifestHash(manifest), complete: false, missing: [`package: ${loaded.problem}`], focus: classifyHostRunFocus(manifest) };
    }
    const pkg = loaded?.pkg ?? null;
    // Backup holdings as data for the doorkeeper (card t_076d4419); read per review, a gap is logged and named in the prompt.
    const backups = loadBackupPaths(config.backupPathsFile);
    if (backups.problem) console.error(`host-run ${jobId}: backup holdings: ${backups.problem}`);
    const material = buildHostRunReviewPrompt(manifest, { role: config.instanceRole ?? null, backups, pkg, files: await readReviewedFiles(jobId, manifest), history: hostRunHistory(jobId), force });
    const outcome: HostRunReviewOutcome = { manifestHash: hostRunManifestHash(manifest), complete: material.complete, missing: material.missing, focus: material.focus, reviewedFiles: material.files };
    if (!material.complete) return outcome;
    outcome.reviewPath = path.join(proposalDir, `${jobId}-host-run-review.md`);
    await writeFile(outcome.reviewPath, material.prompt, { encoding: "utf-8", mode: 0o600 });
    try {
      outcome.answer = verifyHostRunFindings(parseHostRunReviewAnswer(redactSecrets(await hostRunReviewRunner(material.prompt, jobId))), manifest, pkg, material.files);
    } catch (error) {
      outcome.reviewerError = error instanceof Error ? error.message : "reviewer failed";
      // Stopped by Claude's safety classifier: the stop goes to the operator
      // (hostRunPolicy); findings that came through before it stay evidence.
      if (error instanceof BrokerAgentError && error.engine?.safetyStops) {
        outcome.safetyStops = error.engine.safetyStops;
        if (error.output) outcome.answer = verifyHostRunFindings(parseHostRunReviewAnswer(redactSecrets(error.output)), manifest);
      }
    }
    return outcome;
  }

  // The door's recent record for the doorkeeper (X2 (c), card t_f9c7dcec): the
  // job table of the last 24 h. A read error goes to the doorkeeper as an
  // unavailable record, which shows no window; it never stops other runs.
  function hostRunHistory(jobId: string): HostRunHistory {
    const now = new Date();
    try {
      return hostRunHistoryFromJobs(database.listJobsUpdatedSince(new Date(now.getTime() - HOST_RUN_HISTORY_HOURS * 3_600_000).toISOString()), jobId, now);
    } catch (error) {
      return { now: now.toISOString(), hours: HOST_RUN_HISTORY_HOURS, runs: [], notbetrieb: [], unavailable: error instanceof Error ? error.message.slice(0, 200) : "read failed" };
    }
  }

  function hostRunDeadline(manifest: HostRunManifest, startedAt: number): number {
    const seconds = manifest.steps.reduce((sum, step) => sum + (step.timeoutSeconds || 0), 0) + manifest.checks.reduce((sum, check) => sum + check.timeoutSeconds, 0);
    const reboots = manifest.steps.filter((step) => step.reboot).length;
    return startedAt + (seconds + 1800) * 1000 + (reboots + 1) * HOST_RUN_REBOOT_ALLOWANCE_MS;
  }

  async function hostRunStatus(jobId: string): Promise<ReturnType<typeof parseHostRunStatus>> {
    if (!config.executorBrokerSocket || !config.executorBrokerSecret) throw new Error("executor broker is not configured");
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    return parseHostRunStatus(await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
      action: "host.status", target: jobId, expiresAt, envelopeDigest: hashCanonical({ jobId, purpose: "host-run-status", expiresAt }),
    }));
  }

  // What the helper reports about a step that runs past its time limit
  // (cockpit-state-steps.mjs: such steps are never ended). Recorded on the job
  // and audited once per change; GET /api/inbox lists it under `attention`,
  // where James picks it up and tells the operator.
  function noteHostRunAttention(jobId: string, attention: unknown): void {
    const value = attention && typeof attention === "object" ? attention as Record<string, unknown> : null;
    const current = database.getJob(jobId);
    if (!current) return;
    const previous = current.output?.hostRunAttention as Record<string, unknown> | null | undefined;
    const key = (item: Record<string, unknown> | null | undefined) => (item ? `${String(item.level)}:${String(item.step)}` : "");
    if (key(previous) === key(value)) return;
    database.updateJob(jobId, { status: current.status, output: { ...current.output, hostRunAttention: value ? { ...value, seenAt: new Date().toISOString() } : null } });
    if (value) database.createAudit({ actorId: null, action: "hermes.host_run.attention", targetType: "job", targetId: jobId, details: { level: value.level, step: value.step, name: value.name, message: value.message } });
  }

  // Priority run (force, card t_2f6931f2, doc/setup/host-run.md 3b): the state
  // of the active host runs, read before the envelope is signed with the
  // helper's own `status <job>`. Candidates are the jobs the API follows (a
  // started host run without result) and the job `stops` names; the helper's
  // answer decides whether a run is active. Raw facts only, no threshold.
  async function readForceContext(jobId: string, manifest: HostRunManifest): Promise<HostRunForceContext> {
    const force = manifest.force!;
    const followed = database.listJobsByStatus("hermes-change", "running")
      .filter((job) => job.id !== jobId && job.output?.hostRun && (typeof job.output.hostRunStartedAt === "string" || typeof job.output.hostRunRequestedAt === "string"))
      .map((job) => job.id);
    const candidates = [...new Set([...followed, ...(force.stops && force.stops !== jobId ? [force.stops] : [])])];
    const active: HostRunForceRun[] = [];
    for (const candidate of candidates) {
      const intent = String((database.getJob(candidate)?.output?.explanation as Record<string, unknown> | undefined)?.intent ?? "");
      try {
        const current = await hostRunStatus(candidate);
        if (!current.finished) active.push(hostRunForceRun(candidate, intent, current));
      } catch (error) {
        // The job `stops` names must be confirmed active; an unreadable one is not.
        if (candidate === force.stops) continue;
        active.push({
          jobId: candidate, intent: intent.slice(0, 300), name: "", phase: "unknown", status: "unknown", startedAt: null, updatedAt: null,
          step: null, attention: null, logChars: null, lastMarker: null, lastLine: null, error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
      }
    }
    return {
      readAt: new Date().toISOString(), reason: force.reason, stops: force.stops ?? null, active,
      note: active.length ? null : "no host run is active on this instance (the Cockpit follows none, and the helper reports none for the named job); the priority run changes nothing about waiting, it still needs the operator's click",
    };
  }

  // What a priority run reported about the run it ended (state.force.stop):
  // noted once on both jobs and audited (hermes.host_run.force_stopped).
  function noteForceStop(jobId: string, state: Record<string, unknown>): void {
    const force = state.force && typeof state.force === "object" ? state.force as Record<string, unknown> : null;
    const stop = force?.stop && typeof force.stop === "object" ? force.stop as Record<string, unknown> : null;
    if (!stop || typeof stop.result !== "string" || typeof stop.job !== "string" || !FORCE_STOPS.test(stop.job)) return;
    const current = database.getJob(jobId);
    if (!current || current.output?.hostRunForceStop) return;
    const record = { job: stop.job, result: stop.result, detail: typeof stop.detail === "string" ? stop.detail.slice(0, 500) : null, at: typeof stop.endedAt === "string" ? stop.endedAt : new Date().toISOString() };
    database.updateJob(jobId, { status: current.status, output: { ...current.output, hostRunForceStop: record } });
    const stopped = record.result === "stopped" ? database.getJob(stop.job) : null;
    if (stopped) database.updateJob(stop.job, { status: stopped.status, output: { ...stopped.output, hostRunStoppedBy: { jobId, at: record.at, detail: record.detail } } });
    database.createAudit({ actorId: null, action: "hermes.host_run.force_stopped", targetType: "job", targetId: stop.job, details: { by: jobId, result: record.result, detail: record.detail } });
  }

  // Follows a started run until it reports a result. Poll failures are
  // expected while the host reboots; only the deadline ends the wait. A run
  // the helper still reports as active is never given up on: every such
  // answer moves the deadline (an uninterruptible step may run for hours, and
  // a reboot after it still needs its allowance).
  async function awaitHostRun(jobId: string, manifest: HostRunManifest, startedAt: number): Promise<string> {
    let deadline = hostRunDeadline(manifest, startedAt);
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const current = await hostRunStatus(jobId);
        if (manifest.force) noteForceStop(jobId, current.state);
        if (current.finished) {
          // An operator-level attention the run still carries in its result
          // (a repair that did not end cleanly, a read-only run's dirty dpkg
          // audit, a forced stop whose unit is still active — card t_eefed3cb)
          // stays on the job; GET /api/inbox lists it (card t_8410686e).
          noteHostRunAttention(jobId, hostRunFinalAttention(current.state.attention));
          return hostRunResultText(manifest, current);
        }
        deadline = Math.max(deadline, hostRunDeadline(manifest, Date.now()));
        noteHostRunAttention(jobId, current.state.attention);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, hostRunPollMs));
    }
    throw new Error(`host run ${jobId} reported no result before its deadline${lastError ? ` (last status error: ${lastError})` : ""}`);
  }

  // Startet den Lauf, sobald der Host frei ist. Eine Absage des Helfers, weil
  // schon ein Lauf aktiv ist oder gerade startet, nimmt die Marken des Starts
  // zurück (der Job hat auf dem Host nichts getan und zählt nicht zum Breaker),
  // stellt den Job auf waiting_for_host und fragt im Takt erneut. Zieht James den
  // Job beim Warten zurück, startet nichts mehr.
  async function startHostRunWhenFree(approvedEnvelope: ExecutionEnvelope, manifest: HostRunManifest): Promise<string> {
    let envelope = approvedEnvelope;
    // The package is fetched again for the start (the approval can come hours
    // after the review); its sha256 list in the signed manifest makes the bytes
    // the reviewed ones, and the helper checks them once more.
    let packageFiles: { files: Array<{ path: string; content: string }> } | null = null;
    if (manifest.package) {
      const loaded = await loadHostRunPackage(manifest.package, packageSource);
      if (!loaded.pkg) throw new Error(`the host run's package could not be loaded (${loaded.problem}); nothing was executed`);
      packageFiles = { files: loaded.pkg.files.map((file) => ({ path: file.path, content: Buffer.from(file.text, "utf8").toString("base64") })) };
    }
    const jobId = envelope.jobId;
    let waitUntil = Number.POSITIVE_INFINITY;
    let waitingSince = "";
    let refusals = 0;
    let extensions = 0;
    let waitingFrom: Record<string, unknown> | null = null;
    for (;;) {
      const before = database.getJob(jobId);
      if (before?.status === "withdrawn") throw new Error("the job was withdrawn while it waited for the host; nothing was executed");
      // In der Reihe (nach einer Abweisung): Frist erneuern, bevor sie den Start
      // verhindert. Ein Job ohne Abweisung behält seine Frist unverändert.
      if (refusals > 0 && Date.parse(envelope.expiresAt) - Date.now() < HOST_RUN_SLOT_MARGIN_MS + hostRunSlotPollMs) {
        if (waitUntil - Date.now() < HOST_RUN_SLOT_MARGIN_MS) throw new HostRunBusyError(`the host stayed busy with another run until the job's queue limit (${new Date(waitUntil).toISOString()}); nothing was executed`);
        const previousExpiresAt = envelope.expiresAt;
        envelope = extendQueuedExecutionEnvelope(envelope, config.executionEnvelopeSecret, config.approvalTtlMinutes, new Date(waitUntil));
        extensions += 1;
        const queued = database.getJob(jobId);
        if (queued) database.updateJob(jobId, { status: queued.status, output: { ...queued.output, envelope } });
        database.createAudit({ actorId: null, action: "hermes.host_run.envelope_extended", targetType: "job", targetId: jobId, details: {
          previousExpiresAt, expiresAt: envelope.expiresAt, notAfter: new Date(waitUntil).toISOString(),
          operatorApproved: envelope.operatorApproved === true, planHash: envelope.planHash, manifestHash: envelope.manifestHash ?? null,
        } });
      }
      // Marked before the start: an API that dies between the helper's answer
      // and the record below still follows the run after its restart.
      markExecutionStarted(jobId);
      const requested = database.getJob(jobId);
      if (requested) {
        const output: Record<string, unknown> = { ...requested.output, hostRunRequestedAt: new Date().toISOString() };
        if (waitingFrom) output.explanation = waitingFrom;
        database.updateJob(jobId, { status: requested.status, output });
      }
      try {
        return await runDynamicCapability(config.executorBrokerSocket!, config.executorBrokerSecret!, {
          action: "host.run", manifest, envelope, expiresAt: envelope.expiresAt, envelopeDigest: envelope.digest, ...(packageFiles ? { package: packageFiles } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!HOST_RUN_BUSY.test(message)) throw error;
        const refusal = (message.match(/another host run is (?:active: [A-Za-z0-9_-]{1,80}|starting)/) ?? [message])[0];
        if (!waitingSince) {
          waitingSince = new Date().toISOString();
          waitUntil = Date.parse(waitingSince) + hostRunSlotWaitMs;
        }
        refusals += 1;
        const queue = { waitingSince, refusals, lastRefusal: refusal, notAfter: new Date(waitUntil).toISOString(), extensions };
        const current = database.getJob(jobId);
        if (current) {
          const { executionStartedAt: _started, hostRunRequestedAt: _requested, ...output } = current.output || {};
          const detail = (output.explanation || {}) as Record<string, unknown>;
          waitingFrom ??= detail;
          database.updateJob(jobId, { status: current.status, output: { ...output, hostRunQueue: queue, explanation: {
            ...detail, phase: "waiting_for_host",
            reason: `Waiting for the host: ${refusal}. Nothing was executed; the job starts as soon as the host is free (it waits in the queue until ${new Date(waitUntil).toISOString()}, its approval does not expire meanwhile).`,
          } } });
        }
        if (refusals === 1) database.createAudit({ actorId: null, action: "hermes.host_run.queued", targetType: "job", targetId: jobId, details: { refusal } });
        if (Date.now() + hostRunSlotPollMs >= waitUntil) {
          throw new HostRunBusyError(`the host was busy with another run (${refusal}) for ${Math.round((Date.now() - Date.parse(waitingSince)) / 1000)} s, until the job's queue limit; nothing was executed`);
        }
        await new Promise((resolve) => setTimeout(resolve, hostRunSlotPollMs));
      }
    }
  }

  async function runHostRun(envelope: ExecutionEnvelope, manifest: HostRunManifest): Promise<string> {
    if (!config.executorBrokerSocket || !config.executorBrokerSecret) throw new Error("executor broker is not configured");
    // Risk bolt and priority run (host-run.ts, doc/setup/host-run.md 2b and 3b): without the operator's approval nothing starts.
    const missing = hostRunApprovalMissing(manifest, envelope);
    if (missing) throw new Error(missing);
    const started = await startHostRunWhenFree(envelope, manifest);
    const startedAt = Date.now();
    // Recorded on the job, so an API restart (a reboot step restarts it too)
    // can pick the run up again: resumeHostRuns below.
    const current = database.getJob(envelope.jobId);
    if (current) database.updateJob(envelope.jobId, { status: current.status, output: { ...current.output, hostRunStartedAt: new Date(startedAt).toISOString(), hostRunStart: filterSensitiveContent(started).slice(0, 2000) } });
    database.createAudit({ actorId: envelope.actorId, action: "hermes.host_run.started", targetType: "job", targetId: envelope.jobId, details: { manifestHash: envelope.manifestHash, name: manifest.name, mutates: manifest.mutates } });
    if (manifest.force) {
      database.createAudit({ actorId: envelope.actorId, action: "hermes.host_run.force_started", targetType: "job", targetId: envelope.jobId, details: { manifestHash: envelope.manifestHash, reason: manifest.force.reason, stops: manifest.force.stops ?? null } });
    }
    return await awaitHostRun(envelope.jobId, manifest, startedAt);
  }

  // Pre-install review of the commits a plan would install (see
  // update-review.ts). The reviewer prompts are written next to the proposal
  // (<jobId>-update-review.md, 0600, one section per pass): exactly what the
  // isolated reviewer received. The passes run one after the other (the
  // reviewer's host is shared); a failed pass does not keep the others from
  // answering, so a finding still reaches the operator.
  async function reviewSelfUpdates(
    jobId: string, targets: UpdateTarget[], proposalDir: string,
  ): Promise<{ diffs: UpdateDiff[]; reviewPath: string | null; outcome: UpdateReviewOutcome }> {
    const diffs: UpdateDiff[] = [];
    const kind: UpdateKind = targets[0]?.kind ?? "self";
    const fetchDiff = async (sha: string): Promise<UpdateDiff> => {
      if (!config.executorBrokerSocket || !config.executorBrokerSecret) throw new Error("typed executor broker is not configured");
      return parseUpdateDiff(await runExecutorAction(config.executorBrokerSocket, config.executorBrokerSecret, {
        action: UPDATE_KINDS[kind].diffAction, target: sha, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        envelopeDigest: hashCanonical({ jobId, purpose: UPDATE_KINDS[kind].evidencePrefix, sha }),
      }, SELF_DIFF_EXECUTOR_TIMEOUT_MS), sha, kind);
    };
    try {
      // One review covers one repository (one set of guarantees). A plan that
      // installs both is not reviewable as a whole and stops for the operator.
      if (targets.some((target) => target.kind !== kind)) throw new Error("the plan mixes self.update and dienste.update; install one repository per job");
      for (const { sha } of targets) diffs.push(await fetchDiff(sha));
    } catch (error) {
      return { diffs: [], reviewPath: null, outcome: { kind, bindings: [], coverage: [], unavailable: error instanceof Error ? error.message : `${UPDATE_KINDS[kind].diffAction} failed` } };
    }
    const { prompts, coverage } = buildUpdateReviewPasses(diffs);
    const reviewPath = path.join(proposalDir, `${jobId}-update-review.md`);
    const record = prompts.length === 1 ? prompts[0]
      : prompts.map((prompt, index) => `<!-- review pass ${index + 1}/${prompts.length} -->\n${prompt}`).join("\n\n");
    await writeFile(reviewPath, record, { encoding: "utf-8", mode: 0o600 });
    const outcome: UpdateReviewOutcome = { kind, bindings: updateBindings(diffs), coverage };
    // Too large for one complete review (card t_1606261a): without a second
    // review that covers it, the Cockpit measures the next stage and does not
    // ask the reviewer about a part; the agent installs the stage first.
    if (kind === "self" && diffs.length === 1 && coverage.some((item) => item.incomplete.length > 0)) {
      outcome.secondReview = [await verifySecondReview(outcome.bindings[0], githubFetch)];
      if (!secondReviewCovers(outcome)) {
        outcome.staging = await planUpdateStage(outcome.bindings[0], githubFetch, async (sha) => updateMaterialComplete(await fetchDiff(sha)));
        if (outcome.staging.stage) return { diffs, reviewPath, outcome };
      }
    }
    reviewPassEngines.set(jobId, []);
    try {
      Object.assign(outcome, await runUpdateReviewPasses(prompts, (prompt) => updateReviewRunner(prompt, jobId)));
    } finally {
      const passes = reviewPassEngines.get(jobId) || [];
      reviewPassEngines.delete(jobId);
      const engine = passes.find((pass) => pass.notbetrieb) || passes.at(-1);
      if (engine) recordAgentEngine(jobId, "update-review", engine);
    }
    // A self-update review that would stop looks for a second review of
    // exactly these commits, which the Cockpit verifies itself (4b).
    if (kind === "self" && !outcome.secondReview && updateReviewFindings(outcome).result !== "pass") {
      outcome.secondReview = [];
      for (const binding of outcome.bindings) outcome.secondReview.push(await verifySecondReview(binding, githubFetch));
    }
    return { diffs, reviewPath, outcome };
  }

  function explanation(input: Partial<HermesExplanation> & Pick<HermesExplanation, "phase" | "intent" | "reason">): HermesExplanation {
    return {
      phase: input.phase,
      intent: input.intent,
      completed: input.completed || [],
      reason: input.reason,
      evidence: input.evidence || [],
      neededToContinue: input.neededToContinue || [],
      recommendedAction: input.recommendedAction || "Continue monitoring this job.",
      rollbackAvailable: input.rollbackAvailable || false,
    };
  }

  // Wartet ein Job auf Jochen, bekommt James den Direktlink auf die Karte mit
  // und schickt ihn per Telegram weiter (das Cockpit selbst schickt nur das
  // Klasse-A-Angebot: Werkstatt auf der Box, geprüfte Selbstupdates auf VPS
  // und Lab0, telegram-approval.ts).
  // Hat das Cockpit Jochen die Freigabe per Telegram angeboten (Klasse A),
  // steht das mit am Job: James muss den Link dann nicht noch einmal schicken.
  function withOperatorLink(job: JobRecord): JobRecord & { operatorLink?: string; telegramOffer?: Record<string, unknown> } {
    // Nach außen (Job-API, warten.py) nur eine gültige Entscheidungskarte: Passt
    // sie nicht zum Prüfstand oder wartet der Job nicht mehr, fehlt das Feld.
    if (job.output && "decisionCard" in job.output
      && (job.status !== "blocked_user_approval" || !decisionCardsEnabled || !validDecisionCard(job.output))) {
      const { decisionCard: _stale, ...output } = job.output;
      job = { ...job, output };
    }
    if (job.subjectId !== "hermes-change") return job;
    const offer = database.getTelegramOfferForJob(job.id);
    const telegramOffer = offer ? { telegramOffer: { sentAt: offer.createdAt, expiresAt: offer.expiresAt, usedAt: offer.usedAt } } : {};
    return job.status === "blocked_user_approval"
      ? { ...job, operatorLink: cardLink(`job-${job.id}`, config.webUrl ?? null), ...telegramOffer }
      : { ...job, ...telegramOffer };
  }

  // Kein Platz am Host bis zum Ablauf des Freigabefensters: Auf dem Host lief
  // nichts, der Job ist wiederholbar (startHostRunWhenFree).
  function runnerBusyExplanation(intent: string, completed: string[], message: string): HermesExplanation {
    return explanation({
      phase: "finished", intent, completed: completed.filter((step) => step !== "Runner execution"),
      reason: `The host run did not start: ${message}`,
      neededToContinue: ["Submit the request again once the host's current run has finished; nothing ran on the host."],
      recommendedAction: "Retry after the running host run has finished.",
    });
  }

  function updateHermesJob(jobId: string, status: JobRecord["status"], detail: HermesExplanation, extra: Record<string, unknown> = {}): JobRecord {
    // The request and the restart record stay with the job through every
    // update: recovery needs the first, cockpit_einblick shows the second.
    const stored = database.getJob(jobId);
    // Zurückgezogen ist endgültig: Ein Lauf, der noch plant oder prüft, schreibt
    // danach nichts mehr in den Job (auch kein failed_* für den Circuit Breaker).
    if (stored?.status === "withdrawn") return stored;
    const previous = stored?.output || {};
    // executionStartedAt markiert den Beginn der Ausführung auf dem Host; er
    // bleibt am Job, damit ein späterer Fehlschlag als echter Fehllauf zählt.
    // hostRunQueue belegt, wie lange der Job auf den Platz am Host wartete.
    // agentEngine/notbetrieb: welcher Motor plante, prüfte oder verifizierte, ob
    // DeepSeek einsprang (t_936d9b0f, t_dc74af18). Beide schreibt nur
    // recordAgentEngine in die Datenbank; ein Aufrufer, der einen älteren
    // output-Stand mitgibt (Freigabe-Pfad, Weiterverfolgen nach Neustart), darf
    // sie nicht überschreiben, sonst verschwände ein NOTBETRIEB des Verifiers.
    // hostRunAttention ebenso: nur noteHostRunAttention schreibt sie; sonst löschte
    // der Abschluss eines Laufs (älterer output-Stand) die bleibende operator-Meldung
    // seines Ergebnisses (Karte t_8410686e).
    // decisionCard (die Lesehilfe für Jochen) geht bei jedem Update verloren, auch
    // aus einem mitgegebenen älteren output-Stand: Sie gehört zu genau einem
    // Prüfstand, explainForOperator schreibt sie für den neuen Stand neu
    // (Zweitprüfung t_b73103ef B1: sonst trug eine Neuplanung die alte Karte weiter).
    // syntaxCheck/planPreview/planReview (nur mit COCKPIT_PLAN_REVIEW=on) gehören
    // zum Manifest des Jobs und bleiben über alle späteren Stände sichtbar.
    // hostRunForceStop/hostRunStoppedBy: der Vorrang-Lauf (force, Karte
    // t_2f6931f2) — was er beendete, und am beendeten Job, wer ihn beendete.
    // forceContext wird NICHT mitgetragen: Er gehört zum Manifest des Prüfstands
    // und kommt nur mit ihm (forceRecord bzw. der gespeicherte output-Stand).
    // Eine Neuplanung ohne force trägt so keinen alten Vorrang-Block weiter
    // (Zweitprüfung PR #158, H4, Karte t_8410686e).
    const carried = Object.fromEntries(["request", "restarts", "executionStartedAt", "hostRunQueue", "syntaxCheck", "planPreview", "planReview", "hostRunForceStop", "hostRunStoppedBy"].filter((key) => key in previous).map((key) => [key, previous[key]]));
    const engines = Object.fromEntries(["agentEngine", "notbetrieb", "hostRunAttention"].filter((key) => key in previous).map((key) => [key, previous[key]]));
    const { agentEngine: _staleEngine, notbetrieb: _staleNotbetrieb, hostRunAttention: _staleAttention, decisionCard: _staleCard, ...fresh } = extra;
    const output: Record<string, unknown> = { ...carried, ...fresh, ...engines, explanation: detail };
    const updated = database.updateJob(jobId, {
      status,
      output,
      completedAt: ["running", "pending"].includes(status) ? null : new Date().toISOString(),
    });
    // Zum Circuit Breaker zählt nur ein echter Fehllauf: die Ausführung hatte
    // begonnen. Eine Abweisung vor der Ausführung (Manifest, Policy, Türsteher)
    // hat auf dem Host nichts getan und trägt ihre eigene Fehlermeldung.
    if (
      (status === "failed_execution" || status === "failed_verification") &&
      updated.subjectId === "hermes-change" && typeof output.executionStartedAt === "string"
    ) {
      const request = output.request as ChangeRequest | undefined;
      database.createAudit({
        actorId: null,
        action: "hermes.change.failed",
        targetType: "job",
        targetId: jobId,
        details: {
          status, reason: detail.reason, runtimeFingerprint: changeRuntimeFingerprint,
          breakerKey: request?.breakerKey ?? breakerKeyFor(request?.operation, String(request?.intent ?? detail.intent ?? "")),
        },
      });
    }
    return updated;
  }

  const capabilityDir = path.join(path.dirname(config.dbPath), "capabilities");

  async function waitForHermesJob(jobId: string, actorId: string, waitMs: number): Promise<JobRecord | null> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const job = database.getJobForActor(jobId, actorId);
      if (!job || !["pending", "running"].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return database.getJobForActor(jobId, actorId);
  }

  function stopEphemeralSession(session: { id: string; tmuxSessionName: string }, createdSession: boolean): void {
    if (!createdSession) return;
    if (!/^cockpit-hermes-(?:rb-)?[a-z0-9]+$/i.test(session.tmuxSessionName)) return;
    spawnSync("tmux", ["kill-session", "-t", session.tmuxSessionName], { timeout: 5000, encoding: "utf8" });
    database.setSessionStatus(session.id, "ended");
  }

  // The research pipeline. The endpoint starts it; after an API restart the
  // recovery below starts it again for a job that was still researching
  // (read-only, nothing to undo), from the request recorded on the job.
  async function runResearchJob(job: JobRecord, actor: UserSummary, session: JobSession, agent: AgentManifest, request: ResearchRequest): Promise<void> {
    const { intent } = request;
    const createdSession = request.ownedSession;
    const startedAt = Date.now();
    try {
      const agentTask = `${buildAgentTask(intent, request.evidence)}\n\nREAD_ONLY_RESEARCH_CONTRACT:\nInvestigate and report the current state. Never return an executable plan.`;
      if (session.tmuxBackend === "disabled") {
        updateHermesJob(job.id, "blocked_prerequisite", explanation({
          phase: "finished", intent, reason: "tmux is unavailable in this runtime.",
          neededToContinue: ["Enable the tmux backend."], recommendedAction: "Restore the tmux runtime and retry.",
        }));
        return;
      }
      updateHermesJob(job.id, "running", explanation({ phase: "planning", intent, reason: "Planner is performing read-only research." }));
      const raw = await runIsolatedAgent(actor, session, agent, "research", agentTask, "", 2 * 60_000, config.opencodeModel, job.id);
      const answer = filterSensitiveContent(extractResearchAnswer(raw));
      if (!answer || answer.length < 20 || /^>\s*build\b/i.test(answer.trim())) {
        updateHermesJob(job.id, "failed_verification", explanation({
          phase: "finished", intent,
          reason: "Planner process exited, but produced no meaningful research result.",
          completed: ["Planner process", "Sensitive-output filtering"],
          evidence: [`elapsedMs=${Date.now() - startedAt}`],
          neededToContinue: ["Inspect planner/provider health; do not treat this job as a successful answer."],
          recommendedAction: "Retry only after confirming the model provider returns content.",
        }));
        return;
      }
      updateHermesJob(job.id, "completed", explanation({
        phase: "finished", intent, reason: "Research completed successfully.",
        completed: ["Planner research", "Sensitive-output filtering"], evidence: [`elapsedMs=${Date.now() - startedAt}`],
        recommendedAction: "Use the findings to decide whether a change job is needed.",
      }), { answer, elapsedMs: Date.now() - startedAt });
    } catch (error) {
      updateHermesJob(job.id, "failed_execution", explanation({
        phase: "finished", intent, reason: error instanceof Error ? error.message : "Research failed.",
        neededToContinue: ["Inspect the job evidence and planner runtime."], recommendedAction: "Correct the prerequisite and retry.",
      }));
    } finally {
      stopEphemeralSession(session, createdSession);
    }
  }

  // Abgelehnte Runden der Abstimmung je Vorgang (wie der Circuit Breaker nach
  // breakerKey), im Fenster REACTIVATION_MAX_AGE_HOURS.
  function planReviewRejections(breakerKey: string): number {
    const since = new Date(Date.now() - REACTIVATION_MAX_AGE_HOURS * 3_600_000).toISOString();
    return database.listAuditsSince("hermes.host_run.plan_review", since, 1000)
      .filter((audit) => audit.details.breakerKey === breakerKey && audit.details.answer !== "passt").length;
  }

  // Syntaxtest und Plan-Vorschau für jedes host-run-Manifest, dann (nur mit
  // planReview in der Bestellung) die Abstimmung. Gibt die Ablage für den Job
  // zurück, oder null, wenn der Job hier endet bzw. wartet. Nichts davon ist
  // eine Freigabe: Türsteher, Policy, Riegel und Envelope folgen unverändert.
  async function planReviewGate(
    jobId: string, intent: string, request: ChangeRequest, hostRun: HostRunManifest,
    stored: Record<string, unknown>, proposalStep: string,
  ): Promise<Record<string, unknown> | null> {
    const syntaxCheck = await checkHostRunSyntax(hostRun);
    const planPreview = hostRunPlanPreview(hostRun, syntaxCheck, classifyHostRunFocus(hostRun));
    const previewEvidence = planPreview.map((line) => `Plan-Vorschau: ${line}`);
    const gate = { syntaxCheck, planPreview };
    const stop = (action: string, reason: string, details: Record<string, unknown>, neededToContinue: string[], recommendedAction: string) => {
      // blocked_prerequisite über updateHermesJob: auf dem Host lief nichts,
      // das zählt nicht zum Circuit Breaker.
      updateHermesJob(jobId, "blocked_prerequisite", explanation({
        phase: "finished", intent, reason, completed: [proposalStep, "Manifest syntax test", "Plan preview"],
        evidence: [...syntaxCheck.errors.map(syntaxFindingText), ...previewEvidence], neededToContinue, recommendedAction,
      }), { ...stored, ...gate });
      database.createAudit({ actorId: null, action, targetType: "job", targetId: jobId, details });
      return null;
    };
    if (syntaxCheck.errors.length > 0) {
      const more = syntaxCheck.errors.length > 1 ? ` (and ${syntaxCheck.errors.length - 1} more)` : "";
      return stop("hermes.host_run.syntax_failed", `Manifest syntax test failed: ${syntaxFindingText(syntaxCheck.errors[0])}${more}`,
        { errors: syntaxCheck.errors, unchecked: syntaxCheck.unchecked.length },
        ["Fix the named step and line of the manifest and order again; nothing ran and no model was asked."],
        "Correct the manifest (a script file instead of a long one-liner) and submit a new job.");
    }
    // planReview kommt hier nur mit einem Manifest aus dem Intent an (runChangeJob).
    if (!request.planReview || request.planReviewPassed) return gate;
    const breakerKey = request.breakerKey ?? breakerKeyFor(request.operation, intent);
    const rejected = planReviewRejections(breakerKey);
    if (rejected >= PLAN_REVIEW_MAX_ROUNDS) {
      return stop("hermes.host_run.plan_review_exhausted",
        `Plan review for ${breakerKey} already refused ${rejected} times (at most ${PLAN_REVIEW_MAX_ROUNDS} rounds); no further vote is offered, the case is the operator's.`,
        { breakerKey, rejected, maxRounds: PLAN_REVIEW_MAX_ROUNDS },
        ["Bring the case to the operator (Jochen); nothing ran."], "Ask the operator how to proceed with this operation.");
    }
    const round = rejected + 1;
    const expiresAt = new Date(Date.now() + config.approvalTtlMinutes * 60_000).toISOString();
    const planReview = { round, maxRounds: PLAN_REVIEW_MAX_ROUNDS, breakerKey, expiresAt, manifestHash: hostRunManifestHash(hostRun) };
    updateHermesJob(jobId, "blocked_plan_review", explanation({
      phase: "reviewing", intent,
      reason: `Plan review round ${round} of ${PLAN_REVIEW_MAX_ROUNDS}: the orderer answers passt, nachschaerfen or so_nicht (POST /api/hermes/jobs/${jobId}/plan-review) before ${expiresAt}.`,
      completed: [proposalStep, "Manifest syntax test", "Plan preview"],
      evidence: previewEvidence,
      neededToContinue: ["The orderer answers the plan review; without an answer before expiresAt the job lapses and nothing runs."],
      recommendedAction: "Read the plan preview: passt continues to the doorkeeper (no approval), nachschaerfen or so_nicht end this job.",
    }), { ...stored, ...gate, planReview });
    database.createAudit({ actorId: null, action: "hermes.host_run.plan_review_requested", targetType: "job", targetId: jobId, details: { round, breakerKey, expiresAt } });
    return null;
  }

  // Ohne Antwort bis expiresAt verfällt der Job: zurückgezogen, nichts lief.
  function lapsePlanReview(job: JobRecord): JobRecord {
    const output = job.output || {};
    const at = new Date().toISOString();
    const reason = "plan review expired without an answer";
    const updated = database.updateJob(job.id, {
      status: "withdrawn", completedAt: at,
      output: {
        ...output, planReview: { ...(output.planReview as Record<string, unknown>), expired: true },
        withdrawal: { at, actorId: null, actorName: null, reason, previousStatus: job.status, previousPhase: "reviewing" },
        explanation: explanation({
          phase: "finished", intent: jobIntent(job), reason: `Withdrawn: ${reason}.`,
          completed: ((output.explanation as Record<string, unknown> | undefined)?.completed as string[] | undefined) ?? [],
          recommendedAction: "Nothing ran on the host. Order a new job if the change is still needed.",
        }),
      },
    });
    database.createAudit({ actorId: null, action: "hermes.host_run.plan_review_expired", targetType: "job", targetId: job.id, details: { ...(output.planReview as Record<string, unknown>) } });
    return updated;
  }

  // Im Takt des Schedulers: wartende Abstimmungen über ihrer Frist verfallen.
  function expireDuePlanReviews(): void {
    for (const job of database.listJobsByStatus("hermes-change", "blocked_plan_review")) {
      if (planReviewExpired(job)) lapsePlanReview(job);
    }
  }

  function planReviewExpired(job: JobRecord): boolean {
    const expiresAt = Date.parse(String((job.output?.planReview as Record<string, unknown> | undefined)?.expiresAt ?? ""));
    return !(Date.now() <= expiresAt);
  }

  // The change pipeline. The endpoint starts it; after an API restart the
  // recovery below starts it again for a job that had not reached execution
  // (planning and review run nothing on the host), from the request recorded
  // on the job. A fresh plan gets a fresh review and a fresh envelope.
  async function runChangeJob(job: JobRecord, actor: UserSummary, session: JobSession, request: ChangeRequest): Promise<void> {
    const { intent, allowedCapabilities } = request;
    const untrustedEvidence = request.evidence;
    const shouldExecute = request.execute;
    const createdSession = request.ownedSession;
    const startedAt = Date.now();
    // Once execution has started, a later failure still names what ran.
    let executedSteps: string[] = [];
    try {
      const breakerKey = request.breakerKey ?? breakerKeyFor(request.operation, intent);
      const now = Date.now();
      const breaker = evaluateBreaker(
        database.listChangeFailuresSince(new Date(now - BREAKER_WINDOW_MS).toISOString(), changeRuntimeFingerprint),
        breakerKey,
        { perOperation: config.maxFailedChangesPerHour, global: Math.max(config.maxFailedChangesPerHour, config.maxFailedChangesPerHourGlobal ?? 10) },
        now,
      );
      if (breaker && request.breakerOverride) {
        database.createAudit({
          actorId: request.breakerOverride.actorId, action: "hermes.change.breaker_passed", targetType: "job", targetId: job.id,
          details: { ...breaker, reason: request.breakerOverride.reason },
        });
      } else if (breaker) {
        // Kein Endzustand: der Job wartet auf Jochen. Gibt er ihn über den
        // Freigabe-Link frei, läuft genau dieser Job trotz offenem Breaker
        // (Planung und Prüfungen wie immer); sonst bestellt James nach closesAt neu.
        const approvalExpiresAt = new Date(now + config.approvalTtlMinutes * 60_000).toISOString();
        updateHermesJob(job.id, "blocked_user_approval", explanation({
          phase: "finished", intent,
          reason: breakerReason(breaker),
          evidence: [
            `scope=${breaker.scope}`, `breakerKey=${breakerKey}`, `failureCount=${breaker.count}`, `limit=${breaker.limit}`,
            `failedJobs=${breaker.jobIds.join(",")}`, `windowStart=${breaker.windowStart}`, `closesAt=${breaker.closesAt}`,
            `runtimeFingerprint=${changeRuntimeFingerprint}`,
          ],
          neededToContinue: [`Wait until ${breaker.closesAt} and submit again, or have the operator let this one job through (approval link).`],
          recommendedAction: "Do not retry automatically; inspect the failed jobs named here first.",
        }), { breaker: { ...breaker, approvalExpiresAt } });
        database.createAudit({ actorId: null, action: "hermes.change.breaker_blocked", targetType: "job", targetId: job.id, details: { ...breaker } });
        return;
      }
      if (session.tmuxBackend === "disabled") {
        updateHermesJob(job.id, "blocked_prerequisite", explanation({
          phase: "finished", intent, reason: "tmux is unavailable in this runtime.",
          neededToContinue: ["Enable the tmux backend."], recommendedAction: "Restore the executor runtime and retry.",
        }));
        return;
      }
      // A host-run manifest in the trusted intent is the one that runs; a
      // broken one stops here, before any planner time is spent. With such a
      // manifest the planner is not asked at all (card t_8156d81e): its copy
      // was only ever compared, and its prompt (intent plus both contracts)
      // capped the intent at about 12,000 characters of its 30,000. The plan
      // is then the intent's manifest itself, rendered as it runs; doorkeeper,
      // policy, envelope, net and verifier take it exactly as before.
      const intentHostRun = intentHostRunManifest(intent);
      // Abstimmung nur über ein Manifest aus dem Intent: ein Planer-Plan entstünde
      // nach "passt" neu und könnte ein anderer sein. Stopp vor dem Planer.
      if (config.planReview && request.planReview && !request.planReviewPassed && !intentHostRun) {
        updateHermesJob(job.id, "blocked_prerequisite", explanation({
          phase: "finished", intent, reason: "The plan review needs the host-run manifest in the trusted intent; a planner's plan is not put to a vote.",
          neededToContinue: ["Order again with the manifest in the intent, or without planReview."], recommendedAction: "Put the host-run manifest into the intent.",
        }));
        return;
      }
      const planner = findAgent("planner-agent", "opencode");
      if (!planner) throw new Error("planner not available");
      let planText: string;
      if (intentHostRun) {
        planText = "```host-run\n" + JSON.stringify(intentHostRun) + "\n```";
      } else {
        const agentTask = `${buildAgentTask(intent, untrustedEvidence)}\n\nDYNAMIC CAPABILITY CONTRACT:\n${hostRunPlannerContract()}\n\n${capabilityPlannerContract()}`;
        updateHermesJob(job.id, "running", explanation({ phase: "planning", intent, reason: "Planner is producing a structured change plan." }));
        const plannerRaw = await runIsolatedAgent(actor, session, planner, "planner", agentTask, "", 5 * 60_000, config.opencodeModel, job.id);
        planText = filterSensitiveContent(extractPlannerText(plannerRaw));
        if (!planText || planText.length < 20) throw new Error("planner produced no reviewable plan");
      }
      const proposalStep = intentHostRun ? "Manifest from the trusted intent" : "Planner proposal";

      const proposalDir = path.join(path.dirname(config.dbPath), "proposals");
      await mkdir(proposalDir, { recursive: true, mode: 0o700 });
      const proposalPath = path.join(proposalDir, `${job.id}.md`);
      await writeFile(proposalPath, planText, { encoding: "utf-8", mode: 0o600 });
      const proposal: RunbookDefinition = {
        id: `proposal-${job.id}`, name: intent.slice(0, 60), summary: intent,
        requiresSession: true, requiresApproval: false, integration: "host-tmux",
        privilegedHelperRequested: false, reviewStatus: "allowlisted", scriptIds: [proposalPath],
        workflowSteps: [{ id: "execute", label: "Execute reviewed proposal", description: intent, kind: "runbook" }],
      };

      const manifest = intentHostRun ? null : parseCapabilityManifest(planText);
      const hostRun = intentHostRun ?? parseHostRunManifest(planText);
      const intentHostRunNote = intentHostRun ? "host-run manifest taken from the trusted intent; planner skipped (the intent's manifest is the plan)" : null;
      if (manifest && hostRun) throw new Error("the plan carries a capability manifest and a host-run manifest; one door per job");
      // Syntaxtest, Plan-Vorschau und Abstimmung (COCKPIT_PLAN_REVIEW=on, Karte
      // t_24e34c29): vor dem Türsteher, damit ein kaputtes oder verworfenes
      // Manifest keinen Modelllauf kostet. Aus: dieser Block entfällt ganz.
      let planGate: Record<string, unknown> = {};
      if (hostRun && config.planReview) {
        const gate = await planReviewGate(job.id, intent, request, hostRun, { plan: planText, proposalPath, hostRun }, proposalStep);
        if (!gate) return;
        planGate = gate;
      }
      const previewEvidence = Array.isArray(planGate.planPreview) ? (planGate.planPreview as string[]).map((line) => `Plan-Vorschau: ${line}`) : [];
      const updateTargets = manifest || hostRun ? [] : reviewedUpdateTargets(planText);
      let updateReview: Awaited<ReturnType<typeof reviewSelfUpdates>> | null = null;
      if (updateTargets.length > 0) {
        updateHermesJob(job.id, "running", explanation({
          phase: "reviewing", intent, reason: `The running Cockpit is reviewing ${UPDATE_KINDS[updateTargets[0].kind].subject} before it can be installed.`,
          completed: [proposalStep], evidence: [proposalPath, ...updateTargets.map((target) => `${UPDATE_KINDS[target.kind].updateAction} ${target.sha}`)],
        }), { plan: planText, proposalPath });
        updateReview = await reviewSelfUpdates(job.id, updateTargets, proposalDir);
      }
      const reviewRecord = updateReview ? { updateReview: summarizeUpdateReview(updateReview.diffs, updateReview.outcome, updateReview.reviewPath) } : {};
      const reviewedSteps = [proposalStep, ...(updateReview ? ["Pre-install code review"] : []), hostRun ? "Doorkeeper review" : "Safety review", "Policy evaluation"];

      updateHermesJob(job.id, "running", explanation({
        phase: "reviewing", intent, reason: "Independent safety review and hard-boundary policy are evaluating the proposal.",
        completed: [proposalStep, ...(updateReview ? ["Pre-install code review"] : [])], evidence: [proposalPath, ...previewEvidence],
      }), { plan: planText, proposalPath, ...reviewRecord, ...planGate });
      // The general host door has its own doorkeeper (host-run.ts): the
      // deterministic hits are its focus, and only its evidenced findings —
      // or an incomplete review — keep the run from starting. The other doors
      // keep the plan safety review and the plan policy.
      let review: ExecutionReview;
      let policy: PlanPolicyResult;
      let forceRecord: Record<string, unknown> = {};
      if (hostRun?.force) {
        // Priority run (card t_2f6931f2): what it would run beside, read before
        // the review and the signature; `stops` must name the run that is active.
        const forceContext = await readForceContext(job.id, hostRun);
        forceRecord = { forceContext };
        database.createAudit({ actorId: actor.id, action: "hermes.host_run.force_requested", targetType: "job", targetId: job.id, details: {
          reason: redactSecrets(hostRun.force.reason), stops: hostRun.force.stops ?? null, active: forceContext.active.map((run) => run.jobId),
        } });
        const stops = hostRun.force.stops;
        if (stops && !forceContext.active.some((run) => run.jobId === stops && !run.error)) {
          updateHermesJob(job.id, "blocked_prerequisite", explanation({
            phase: "finished", intent, completed: [proposalStep],
            reason: `The priority run names job ${stops} in force.stops, but that is not an active host run of this instance${forceContext.active.length ? ` (active: ${forceContext.active.map((run) => run.jobId).join(", ")})` : " (no host run is active)"}. Nothing was reviewed or executed.`,
            neededToContinue: ["Name the active run's job id in force.stops (GET /api/hermes/jobs/:id shows it), or drop stops."],
            recommendedAction: "Check which host run is active and order again.",
          }), { plan: planText, proposalPath, hostRun, ...planGate, ...forceRecord });
          return;
        }
      }
      if (hostRun) {
        const hostRunReview = await reviewHostRun(job.id, hostRun, proposalDir, (forceRecord.forceContext as HostRunForceContext | undefined) ?? null);
        // Backup bolt (Jochen 16.12.2026): on the VPS a mutating run without a
        // young backup waits for the operator here, not as preflight_failed in
        // the helper — only then does the job reach the approval click.
        // `settle`: the decision waits for the forced measurement itself (the
        // status unit takes ~30 s while Lab0 is off, longer than the display's
        // 25 s cap); otherwise it would read the state from BEFORE the
        // measurement (incident 20.12.2026, job df4d41bb).
        const returnPath = hostRun.mutates && config.instanceRole === "vps"
          ? hostRunReturnPath(await borgStatus.measure({ force: true, settle: true }))
          : null;
        policy = hostRunPolicy(hostRun, hostRunReview, returnPath);
        if (intentHostRunNote) policy = { ...policy, evidence: [...policy.evidence, intentHostRunNote] };
        review = hostRunSafetyRecord(hostRun, hostRunReview, policy);
      } else {
        review = await safetyReviewRunner({
          runbook: proposal, runbookVersionHash: computeRunbookVersionHash(proposal), riskClass: "moderate",
          sessionId: session.id, trigger: "manual", scheduleId: null,
        }, { ...config, opencodeModel: config.safetyOpencodeModel });
        if (isAgentEngine(review.details.engine)) recordAgentEngine(job.id, "safety", review.details.engine);
        policy = evaluatePlanPolicy(planText, review.verdict);
      }
      const manifestHash = manifest ? capabilityManifestHash(manifest) : hostRun ? hostRunManifestHash(hostRun) : undefined;
      const nextcloudMutationModes = new Set(["php-install", "php-enable", "exapp-catalog-refresh", "exapp-register", "exapp-reinitialize", "exapp-restart-reinitialize"]);
      const contextMutationModes = new Set(["create-test", "search-test", "prompt-test"]);
      const semanticMutation = manifest?.steps.some((step) =>
        (step.argv[0] === "/usr/local/sbin/cockpit-nextcloud-app-action" && nextcloudMutationModes.has(step.argv[1] || ""))
        || (step.argv[0] === "/usr/local/sbin/cockpit-nextcloud-context-action" && contextMutationModes.has(step.argv[1] || ""))
      ) ?? false;
      const capabilities: CapabilityId[] = hostRun ? ["host.run"]
        : manifest ? [manifest.writablePaths.length > 0 || semanticMutation ? "filesystem.write" : "read.host"] : classifyCapabilities(planText);
      const capabilityEscalation = capabilities.filter((capability) => !allowedCapabilities.includes(capability));
      if (!manifest && !hostRun && policy.allowed && capabilityEscalation.length > 0) {
        policy = {
          ...policy,
          zone: "red",
          allowed: false,
          status: "blocked_user_approval",
          reason: "The proposed plan exceeds the capabilities authorized by the trusted request.",
          evidence: [...policy.evidence, ...capabilityEscalation.map((capability) => `unauthorized capability: ${capability}`)],
          neededToContinue: ["Authorize the exact capability from trusted operator intent or narrow the plan."],
        };
      }
      if (!manifest && !hostRun && policy.allowed && capabilities.includes("shell.exception")) {
        policy = {
          ...policy,
          zone: "red",
          allowed: false,
          status: "blocked_user_approval",
          reason: "The plan requires unrestricted shell semantics outside the typed capability contract.",
          evidence: [...policy.evidence, "capability: shell.exception"],
          neededToContinue: ["Explicit operator approval or rewrite the plan using typed capabilities."],
        };
      }
      const unsupportedAutonomousCapabilities = capabilities.filter((capability) =>
        capability !== "read.host" && capability !== "service.manage" && capability !== "disk.manage" && capability !== "self.update"
        && capability !== "dienste.update" && capability !== "borg.manage" && capability !== "shell.exception"
      );
      if (!manifest && !hostRun && policy.allowed && unsupportedAutonomousCapabilities.length > 0) {
        policy = {
          ...policy,
          allowed: false,
          status: "blocked_prerequisite",
          reason: "The requested capability does not yet have a typed executor helper.",
          evidence: unsupportedAutonomousCapabilities.map((capability) => `missing typed helper: ${capability}`),
          neededToContinue: ["Install and review a narrow typed helper; do not fall back to agent shell execution."],
        };
      }
      // Der borg-Repair-Riegel sitzt in evaluatePlanPolicy: er greift für
      // jeden Plan — mit oder ohne Capability-Manifest — und liest genau das
      // Skript, das der Executor ausführt (typedPlanScript/requestsBorgRepair).
      // Den zweiten Riegel hält executeTypedCapabilities: kein Repair ohne die
      // Freigabe des Operators für genau diesen Job.
      if (manifest && policy.allowed && capabilityNeedsOperatorApproval(manifest)) {
        policy = {
          ...policy, zone: "red", allowed: false, status: "blocked_user_approval",
          reason: "The dynamic capability can expose a service, lose existing data, or cross an identity/secret boundary.",
          evidence: [
            ...policy.evidence,
            ...manifest.risk.map((risk) => `declared risk: ${risk}`),
            `network: ${manifest.network}`,
            ...readablePathsNeedingApproval(manifest).map((item) => `readable path needs operator approval: ${item}`),
          ],
          neededToContinue: ["Confirm this exact signed capability manifest."],
        };
      }
      // The review of the new code decides only here, after every plan check:
      // a stop turns an allowed plan into an operator decision. Whether the
      // plan itself would have run is kept for the Telegram tap (card
      // t_efc1d03e): only a stop of this review alone may be offered there.
      const reviewSummary = (reviewRecord as { updateReview?: Record<string, unknown> }).updateReview;
      if (reviewSummary) reviewSummary.planAllowed = policy.allowed;
      if (updateReview) policy = applyUpdateReviewPolicy(policy, updateReview.outcome);
      if (updateReview && reviewSummary?.reported === true) {
        database.createAudit({ actorId: actor.id, action: "hermes.update_review.reported", targetType: "job", targetId: job.id, details: {
          result: reviewSummary.result, secondReview: updateReview.outcome.secondReview ?? [],
        } });
      }
      const envelope = createExecutionEnvelope({
        jobId: job.id, actorId: actor.id, sessionId: session.id, intent,
        evidence: [...untrustedEvidence, ...updateReviewEvidence(updateReview?.outcome.bindings ?? [])],
        plan: planText, safety: review, policy, capabilities,
        manifestHash, gatePassed: Boolean(hostRun && policy.allowed),
        ttlMinutes: config.approvalTtlMinutes, signingSecret: config.executionEnvelopeSecret,
      });
      const provenance = {
        trustedIntentHash: hashCanonical(intent),
        untrustedEvidence: envelope.evidence,
        allowedCapabilities,
        injectionBoundary: "trusted-intent/untrusted-evidence-v1",
      };
      if (!policy.allowed) {
        updateHermesJob(job.id, policy.status === "ready" ? "failed_execution" : policy.status, explanation({
          phase: "finished", intent, reason: policy.reason,
          completed: reviewedSteps,
          evidence: [review.summary, ...policy.evidence], neededToContinue: policy.neededToContinue,
          recommendedAction: policy.status === "blocked_user_approval" ? "Ask the operator to approve or narrow the plan." : "Revise the plan as indicated.",
          rollbackAvailable: policy.rollbackAvailable,
        }), { plan: planText, safety: review, policy, capabilities, manifest, hostRun, envelope, provenance, proposalPath, ...reviewRecord, ...forceRecord });
        // The decision card for the operator, in the background: the job's
        // answer (and its operatorLink) does not wait for the explainer.
        if (policy.status === "blocked_user_approval") void explainForOperator(job.id);
        return;
      }
      if (!shouldExecute) {
        updateHermesJob(job.id, "completed", explanation({
          phase: "finished", intent, reason: "Plan-only request completed without execution.",
          completed: reviewedSteps,
          evidence: [review.summary, ...policy.evidence], recommendedAction: "Submit an execution request if this plan should run.",
          rollbackAvailable: policy.rollbackAvailable,
        }), { plan: planText, safety: review, policy, capabilities, manifest, hostRun, envelope, provenance, proposalPath, ...reviewRecord, ...forceRecord, result: "" });
        return;
      }

      const executing = updateHermesJob(job.id, "running", explanation({
        phase: "executing", intent, reason: policy.reason,
        completed: reviewedSteps,
        evidence: [review.summary, ...policy.evidence], rollbackAvailable: policy.rollbackAvailable,
      }), { plan: planText, safety: review, policy, capabilities, manifest, hostRun, envelope, provenance, proposalPath, ...reviewRecord, ...forceRecord });
      // James hat den Job zurückgezogen, während er plante oder geprüft wurde:
      // dann läuft nichts. Zwischen dieser Prüfung und dem Start liegt kein await.
      if (executing.status === "withdrawn") return;
      executedSteps = [...reviewedSteps, "Runner execution"];
      const typed = await executeTypedCapabilities(planText, envelope, manifest, updateReview?.outcome.bindings ?? [], hostRun);
      const typedResult = typed?.result ?? null;
      // The isolated runner acts on the host itself: its failure is a real one.
      // What refuses it before it starts (state steps, no runner broker) is not.
      if (!typedResult) assertRunnerCanStart(planText);
      if (!typedResult) markExecutionStarted(job.id);
      const runnerRaw = typedResult || await runIsolatedRunner(actor, session, planner, proposalPath, planText, job.id);
      const result = typedResult || filterSensitiveContent(extractRunnerHandoff(runnerRaw));
      if (!result) throw new Error("runner produced no structured execution result");
      const runnerSuccess = /STATUS:\s*success/i.test(result);
      const pendingActivations = typed?.pendingActivations ?? [];
      const targetNote = selfUpdateVerifierNote(pendingActivations);
      const verification = runnerSuccess
        ? await runIndependentVerification(actor, session, planner, intent, planText, result, targetNote, typedResult !== null, job.id)
        : unreportedSuccess(result);
      const success = runnerSuccess && /VERIFICATION_STATUS:\s*passed/i.test(verification);
      const retainedCapability = success ? await retainValidatedCapability(capabilityDir, job.id, manifest) : null;
      updateHermesJob(job.id, success ? "completed" : "failed_verification", explanation({
        phase: "finished", intent,
        reason: success ? `Execution and runner verification completed.${activationReason(pendingActivations)}` : `Execution finished but did not report a verified success: ${verificationReason(verification)}`,
        completed: [...reviewedSteps, "Runner execution", "Independent verification", "Result collection"],
        evidence: [review.summary, ...policy.evidence, ...(retainedCapability ? [`validated capability: ${retainedCapability}`] : []), `elapsedMs=${Date.now() - startedAt}`],
        neededToContinue: success ? [] : ["Inspect the structured runner result and complete the failed verification."],
        recommendedAction: success ? activationAction(pendingActivations) : "Correct the reported issue or perform rollback.",
        rollbackAvailable: policy.rollbackAvailable,
      }), { plan: planText, safety: review, policy, capabilities, manifest, hostRun, envelope, provenance, proposalPath, ...reviewRecord, ...forceRecord, retainedCapability, result, verification, pendingActivations, elapsedMs: Date.now() - startedAt });
    } catch (error) {
      const preservedOutput = database.getJobForActor(job.id, actor.id)?.output || {};
      const message = error instanceof Error ? error.message : "Change job failed.";
      if (error instanceof HostRunBusyError) {
        updateHermesJob(job.id, "blocked_runner_busy", runnerBusyExplanation(intent, executedSteps, message), preservedOutput);
        return;
      }
      // Only what passed the start mark reached the host; a refusal before it
      // (state steps, no runner broker, a malformed typed plan) changed nothing.
      const started = typeof preservedOutput.executionStartedAt === "string";
      updateHermesJob(job.id, "failed_execution", explanation({
        phase: "finished", intent, completed: started ? executedSteps : executedSteps.filter((step) => step !== "Runner execution"),
        reason: started ? `The execution started and then failed: ${message}` : message,
        neededToContinue: started
          ? ["The execution may have changed the host: inspect its result and log before retrying."]
          : ["Inspect the preserved proposal, session, and job evidence."],
        recommendedAction: "Resolve the reported prerequisite before retrying.",
      }), preservedOutput);
    } finally {
      stopEphemeralSession(session, createdSession);
    }
  }

  app.post("/api/hermes/research", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;

    const body = (request.body || {}) as { prompt?: string; intent?: string; evidence?: unknown; sessionId?: string; timeoutMs?: number };
    const requestedIntent = (body.intent || body.prompt || "").trim();
    if (requestedIntent.length < 5) {
      return reply.code(400).send({ message: "intent or prompt is required (min 5 chars)" });
    }

    const agent = findAgent("planner-agent", "opencode");
    if (!agent) return reply.code(500).send({ message: "planner not available" });

    const waitMs = Math.min(Math.max(body.timeoutMs ?? 45_000, 0), 55_000);

    // Create or reuse session
    let createdSession = false;
    let session = body.sessionId ? database.getSessionRuntimeTargetForActor(body.sessionId, actor.id) : null;
    if (!session) {
      createdSession = true;
      const sessionName = `hermes-${Date.now().toString(36)}`;
      const ensured = tmux.ensureSession(`cockpit-${sessionName}`);
      const created = database.upsertSession({
        name: sessionName,
        ownerId: actor.id,
        tmuxSessionName: ensured.name,
        tmuxBackend: ensured.backend,
        terminalUrl: null,
      });
      session = {
        id: created.id,
        name: created.name,
        tmuxSessionName: created.tmuxSessionName,
        tmuxBackend: created.tmuxBackend,
      };
    }

    const intent = requestedIntent;
    const researchRequest: ResearchRequest = { intent, evidence: normalizeEvidence(body.evidence), ownedSession: createdSession };
    const job = database.createJob({
      sessionId: session.id,
      kind: "agent",
      subjectId: "hermes-research",
      status: "running",
      requiresApproval: false,
      output: { explanation: explanation({ phase: "queued", intent, reason: "Research job accepted." }), request: researchRequest },
    });
    void runResearchJob(job, actor, session, agent, researchRequest);

    const current = await waitForHermesJob(job.id, actor.id, waitMs);
    if (current && !["pending", "running"].includes(current.status)) return current;
    return reply.code(202).send({
      jobId: job.id, sessionId: session.id, status: current?.status || "running", partial: true,
      message: "Research continues. Poll GET /api/hermes/jobs/:jobId.",
      explanation: current?.output?.explanation,
    });
  });

  app.get("/api/hermes/jobs/:jobId", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    const { jobId } = request.params as { jobId: string };
    const job = actor.role === "admin"
      ? database.getJob(jobId)
      : database.getJobForActor(jobId, actor.id);
    if (!job) return reply.code(404).send({ message: "job not found" });
    return { job: withOperatorLink(job) };
  });

  // Rein lesend, Besitzerfilter wie GET /api/hermes/jobs/:jobId (event-stream.ts, job-events.ts).
  app.get("/api/hermes/events", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    if (!eventHub) return reply.code(503).send({ message: "event stream disabled on this instance" });
    const query = (request.query || {}) as Record<string, unknown>;
    const parsed = parseEventFilter(query);
    if ("field" in parsed) return reply.code(400).send({ message: `field ${parsed.field}: invalid filter value`, field: parsed.field });
    const lastEventId = parseLastEventId(request.headers["last-event-id"], query.lastEventId);
    if (lastEventId === undefined) return reply.code(400).send({ message: "field lastEventId: expected a decimal event id", field: "lastEventId" });
    const admission = eventHub.admit(actor.id);
    if (!admission.ok) {
      if (admission.report) database.createAudit({ actorId: actor.id, action: "hermes.events.limit", targetType: "event-stream", targetId: actor.id, details: {} });
      return reply.code(429).header("Retry-After", "5").send({ message: "too many event streams" });
    }
    reply.hijack();
    await eventHub.stream(reply.raw, { actorKey: actor.id, lastEventId, matches: eventMatcher(parsed.filter, actor) });
  });

  // Prüft einen gespeicherten Envelope gegen den Job: Signatur, Bindung und
  // jeder geprüfte Inhalt. Die Frist prüft nur, wer sie prüfen will.
  function envelopeErrorsFor(job: JobRecord, envelope: ExecutionEnvelope | undefined, jobOwnerId: string, intent: string, checkExpiry: boolean): string[] {
    if (!envelope || typeof envelope !== "object") return ["execution envelope missing"];
    const errors: string[] = [];
    const manifest = job.output?.manifest as CapabilityManifest | null | undefined;
    const hostRun = job.output?.hostRun as HostRunManifest | null | undefined;
    if (!verifyExecutionEnvelopeSignature(envelope, config.executionEnvelopeSecret)) errors.push("execution envelope signature mismatch");
    if (checkExpiry && Date.now() > Date.parse(envelope.expiresAt)) errors.push("execution envelope expired");
    if (envelope.jobId !== job.id || envelope.actorId !== jobOwnerId || envelope.sessionId !== job.sessionId) errors.push("execution envelope binding mismatch");
    if (envelope.intentHash !== hashCanonical(intent)) errors.push("trusted intent drift");
    if (envelope.planHash !== hashCanonical(job.output?.plan)) errors.push("reviewed plan drift");
    if (envelope.safetyHash !== hashCanonical(job.output?.safety)) errors.push("safety review drift");
    if (envelope.policyHash !== hashCanonical(job.output?.policy)) errors.push("policy decision drift");
    if (JSON.stringify(envelope.capabilities) !== JSON.stringify(job.output?.capabilities)) errors.push("capability drift");
    if (envelope.manifestHash !== (manifest ? capabilityManifestHash(manifest) : hostRun ? hostRunManifestHash(hostRun) : undefined)) errors.push("capability manifest drift");
    return errors;
  }

  app.post("/api/hermes/jobs/:jobId/approval", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    // Freigeben und Ablehnen ist Jochens Entscheidung: nie ein Automation-Token,
    // auch nicht, wenn jemand ihm den Scope gibt (Vier-Augen-Prinzip).
    if (actor.role === "automation") return reply.code(403).send({ message: "only the operator's session decides about a change job" });
    const { jobId } = request.params as { jobId: string };
    const body = (request.body || {}) as { decision?: "approved" | "rejected"; reason?: string };
    const job = actor.role === "admin"
      ? database.getJob(jobId)
      : database.getJobForActor(jobId, actor.id);
    if (!job) return reply.code(404).send({ message: "job not found" });
    const jobOwnerId = database.getJobOwnerId(jobId);
    if (!jobOwnerId) return reply.code(409).send({ message: "job owner is unavailable" });
    if (job.subjectId !== "hermes-change" || job.status !== "blocked_user_approval") {
      return reply.code(409).send({ message: "job is not awaiting operator approval" });
    }
    if (!body.decision || !["approved", "rejected"].includes(body.decision)) {
      return reply.code(400).send({ message: "decision must be approved or rejected" });
    }
    // Jede Entscheidung braucht einen Grund ("Wartet auf dich", Pflichtfeld).
    if (typeof body.reason !== "string" || !body.reason.trim()) {
      return reply.code(400).send({ message: "a reason is required for every decision" });
    }
    const intent = jobIntent(job);
    // Notfall-Durchlass: Der Job wartet nicht auf einen geprüften Plan, sondern
    // hängt am offenen Circuit Breaker. Freigeben lässt genau diesen Job durch —
    // er wird geplant und geprüft wie jeder andere (der Breaker allein entfällt).
    const breaker = job.output?.breaker as Record<string, unknown> | undefined;
    if (breaker && typeof breaker === "object" && !job.output?.envelope) {
      return decideBreakerOverride(job, jobOwnerId, actor, body.decision, body.reason.trim(), intent, breaker, reply);
    }
    const decided = await decideChange(job, jobOwnerId, actor, body.decision, body.reason.trim(), { renewAfterExpiry: true });
    return reply.code(decided.code).send(decided.body);
  });

  // Jochens Tipp in Telegram (telegram-approval.ts): the decision of his
  // operator account, through exactly the route's decideChange, without the
  // re-signing after expiry.
  async function approveFromTelegram(job: JobRecord, reason: string, via: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
    const operator = database.getUserByUsername(config.adminUsername);
    const jobOwnerId = database.getJobOwnerId(job.id);
    if (!operator || operator.role !== "admin") return { ok: false, message: "operator account unavailable" };
    if (!jobOwnerId) return { ok: false, message: "job owner is unavailable" };
    const decided = await decideChange(job, jobOwnerId, operator, "approved", reason, { renewAfterExpiry: false, via });
    return { ok: decided.code === 202, message: String(decided.body.message ?? (decided.code === 202 ? "started" : `refused (${decided.code})`)) };
  }

  function jobIntent(job: JobRecord): string {
    return typeof job.output?.explanation === "object" && job.output.explanation
      ? String((job.output.explanation as Record<string, unknown>).intent || "Approved Hermes change")
      : "Approved Hermes change";
  }

  // The decision about a change job waiting for the operator, shared by the
  // Cockpit's approval route and Jochen's tap in Telegram (telegram-approval.ts):
  // the same envelope check, the same audit, the same start. Only the route
  // re-signs an envelope whose deadline alone has passed (renewAfterExpiry).
  async function decideChange(
    job: JobRecord, jobOwnerId: string, actor: UserSummary, decision: "approved" | "rejected", reason: string,
    options: { renewAfterExpiry: boolean; via?: Record<string, unknown> },
  ): Promise<{ code: number; body: Record<string, unknown> }> {
    const intent = jobIntent(job);
    let reviewedEnvelope = job.output?.envelope as ExecutionEnvelope | undefined;
    let renewedAfterExpiry: { previousExpiresAt: string; notAfter: string } | null = null;
    if (decision === "approved") {
      let envelopeErrors = envelopeErrorsFor(job, reviewedEnvelope, jobOwnerId, intent, true);
      // Freigabe nach Ablauf (13.11.2026, t_36523a6a): Ist allein die Frist
      // abgelaufen, gibt Jochens Sitzung den Job trotzdem frei — derselbe
      // Inhalt, neu signiert, dann freigegeben —, solange er jünger als
      // REACTIVATION_MAX_AGE_HOURS ist. Vorher hieß das „Neu bestellen lassen“:
      // James bestellte neu, die neue Prüfung stoppte erneut, Jochen klickte
      // zweimal für dieselbe Entscheidung. Jede andere Abweichung bleibt ein Stopp.
      const notAfter = Date.parse(job.createdAt) + REACTIVATION_MAX_AGE_HOURS * 3_600_000;
      if (options.renewAfterExpiry && reviewedEnvelope && envelopeErrors.length === 1 && envelopeErrors[0] === "execution envelope expired"
        && !reviewedEnvelope.operatorApproved && Date.now() < notAfter) {
        const previousExpiresAt = reviewedEnvelope.expiresAt;
        reviewedEnvelope = renewExecutionEnvelope(reviewedEnvelope, config.executionEnvelopeSecret, config.approvalTtlMinutes, new Date(notAfter));
        envelopeErrors = envelopeErrorsFor(job, reviewedEnvelope, jobOwnerId, intent, true);
        renewedAfterExpiry = { previousExpiresAt, notAfter: new Date(notAfter).toISOString() };
      }
      if (envelopeErrors.length > 0) {
        const blocked = updateHermesJob(job.id, "blocked_policy", explanation({
          phase: "finished", intent, reason: "The approved execution envelope is expired or no longer matches the reviewed action.",
          evidence: envelopeErrors, neededToContinue: ["Create a fresh plan and review; do not reuse this approval."],
          recommendedAction: "Submit a new change job for the same trusted intent.",
        }), { ...job.output, envelopeErrors });
        database.createAudit({ actorId: actor.id, action: "hermes.change.approval_invalid", targetType: "job", targetId: job.id, details: { envelopeErrors } });
        // Nur eine echte Fristüberschreitung heißt "expired": die Karte zeigt
        // dann "abgelaufen" und bietet "Neu bestellen lassen". Jede andere
        // Abweichung (Signatur, Drift) ist kein Ablauf und wird nicht so genannt.
        const expired = envelopeErrors.includes("execution envelope expired");
        return { code: 409, body: { message: expired ? "execution envelope expired" : "execution envelope validation failed", envelopeErrors, job: blocked } };
      }
    }
    if (renewedAfterExpiry) {
      database.createAudit({ actorId: actor.id, action: "hermes.change.approved_after_expiry", targetType: "job", targetId: job.id, details: renewedAfterExpiry });
    }
    database.createAudit({
      actorId: actor.id, action: `hermes.change.${decision}`, targetType: "job", targetId: job.id,
      details: { reason, ...(options.via ? { via: options.via } : {}) },
    });
    if (decision === "rejected") {
      const rejected = updateHermesJob(job.id, "rejected", explanation({
        phase: "finished", intent, reason: reason || "Operator rejected the proposed change.",
        completed: ["Planner proposal", "Safety review", "Policy evaluation", "Operator decision"],
        recommendedAction: "Narrow or revise the intent before submitting a new change job.",
        rollbackAvailable: Boolean((job.output?.policy as Record<string, unknown> | undefined)?.rollbackAvailable),
      }), { ...job.output, approval: { decision: "rejected", reason, actorId: actor.id } });
      return { code: 200, body: { job: rejected } };
    }

    const proposalPath = typeof job.output?.proposalPath === "string" ? path.resolve(job.output.proposalPath) : "";
    const proposalRoot = path.resolve(path.join(path.dirname(config.dbPath), "proposals"));
    if (!proposalPath.startsWith(`${proposalRoot}${path.sep}`)) {
      return { code: 409, body: { message: "stored proposal path is outside the protected proposal directory" } };
    }
    // Die Sitzung gehört dem Auftraggeber (James' Automation-Konto), nicht dem
    // freigebenden Admin: mit actor.id fände eine Admin-Freigabe sie nie.
    const session = job.sessionId ? database.getSessionRuntimeTargetForActor(job.sessionId, jobOwnerId) : null;
    const planner = findAgent("planner-agent", "opencode");
    if (!session || session.tmuxBackend === "disabled" || !planner) {
      const blocked = updateHermesJob(job.id, "blocked_prerequisite", explanation({
        phase: "finished", intent, reason: "Approval was recorded, but the executor runtime is unavailable.",
        neededToContinue: ["Restore the tmux and planner runtime."],
        recommendedAction: "Restore the prerequisite and submit a new change job.",
      }), { ...job.output, approval: { decision: "approved", reason, actorId: actor.id } });
      return { code: 200, body: { job: blocked } };
    }
    try {
      await readFile(proposalPath, "utf-8");
    } catch {
      return { code: 409, body: { message: "stored proposal is no longer available" } };
    }
    // Two approvals of the same job may both pass the check above while this
    // request awaited the file; only the first one starts the run.
    if (database.getJob(job.id)?.status !== "blocked_user_approval") {
      return { code: 409, body: { message: "job is not awaiting operator approval" } };
    }

    const running = updateHermesJob(job.id, "running", explanation({
      phase: "executing", intent, reason: "Operator approval recorded; the reviewed proposal is executing with the service account's bounded permissions.",
      completed: ["Planner proposal", "Safety review", "Policy evaluation", "Operator approval"],
      recommendedAction: "Poll this job until execution and verification finish.",
      rollbackAvailable: Boolean((job.output?.policy as Record<string, unknown> | undefined)?.rollbackAvailable),
    }), {
      ...job.output,
      envelope: approveExecutionEnvelope(reviewedEnvelope as ExecutionEnvelope, config.executionEnvelopeSecret, config.approvalTtlMinutes),
      approval: { decision: "approved", reason, actorId: actor.id, ...(options.via ? { via: options.via } : {}), ...(renewedAfterExpiry ? { afterExpiry: renewedAfterExpiry } : {}) },
    });

    void (async () => {
      try {
        const reviewedPlan = typeof job.output?.plan === "string" ? job.output.plan : "";
        const envelope = running.output?.envelope as ExecutionEnvelope;
        const manifest = running.output?.manifest as CapabilityManifest | null | undefined;
        const reviewedUpdates = normalizeUpdateBindings((running.output?.updateReview as Record<string, unknown> | undefined)?.bindings);
        const hostRun = running.output?.hostRun as HostRunManifest | null | undefined;
        const typed = await executeTypedCapabilities(reviewedPlan, envelope, manifest, reviewedUpdates, hostRun);
        const typedResult = typed?.result ?? null;
        if (!typedResult) assertRunnerCanStart(reviewedPlan);
        if (!typedResult) markExecutionStarted(job.id);
        const raw = typedResult || await runIsolatedRunner(actor, session, planner, proposalPath, reviewedPlan, job.id);
        const result = typedResult || filterSensitiveContent(extractRunnerHandoff(raw));
        const runnerSuccess = /STATUS:\s*success/i.test(result);
        const pendingActivations = typed?.pendingActivations ?? [];
        const verification = runnerSuccess
          ? await runIndependentVerification(actor, session, planner, intent, reviewedPlan, result, selfUpdateVerifierNote(pendingActivations), typedResult !== null, job.id)
          : unreportedSuccess(result);
        const success = runnerSuccess && /VERIFICATION_STATUS:\s*passed/i.test(verification);
        const retainedCapability = success ? await retainValidatedCapability(capabilityDir, job.id, manifest) : null;
        updateHermesJob(job.id, success ? "completed" : "failed_verification", explanation({
          phase: "finished", intent,
          reason: success ? `Approved execution and verification completed.${activationReason(pendingActivations)}` : `Approved execution did not report verified success: ${verificationReason(verification)}`,
          completed: ["Planner proposal", "Safety review", "Policy evaluation", "Operator approval", "Runner execution", "Independent verification", "Result collection"],
          neededToContinue: success ? [] : ["Inspect the structured runner result and complete verification or rollback."],
          recommendedAction: success ? activationAction(pendingActivations) : "Resolve the reported verification issue.",
          rollbackAvailable: Boolean((job.output?.policy as Record<string, unknown> | undefined)?.rollbackAvailable),
        }), { ...running.output, retainedCapability, result, verification, pendingActivations });
      } catch (error) {
        if (error instanceof HostRunBusyError) {
          updateHermesJob(job.id, "blocked_runner_busy", runnerBusyExplanation(intent, ["Planner proposal", "Safety review", "Policy evaluation", "Operator approval"], error.message), { ...(database.getJob(job.id)?.output ?? running.output) });
          return;
        }
        updateHermesJob(job.id, "failed_execution", explanation({
          phase: "finished", intent, reason: error instanceof Error ? error.message : "Approved execution failed.",
          neededToContinue: ["Inspect the preserved proposal and execution session."],
          recommendedAction: "Correct the reported prerequisite or perform the documented rollback.",
        }), { ...running.output });
      }
    })();
    return { code: 202, body: { job: running, message: "Approval recorded; execution started. Poll the job endpoint." } };
  }

  async function decideBreakerOverride(
    job: JobRecord, jobOwnerId: string, actor: UserSummary, decision: "approved" | "rejected", reason: string, intent: string,
    breaker: Record<string, unknown>, reply: FastifyReply,
  ) {
    const request = job.output?.request as ChangeRequest | undefined;
    if (decision === "rejected") {
      database.createAudit({ actorId: actor.id, action: "hermes.change.breaker_override_rejected", targetType: "job", targetId: job.id, details: { reason, breaker } });
      const rejected = updateHermesJob(job.id, "rejected", explanation({
        phase: "finished", intent, reason: reason || "Operator kept the circuit breaker closed for this job.",
        completed: ["Circuit breaker", "Operator decision"],
        recommendedAction: "Inspect the failed jobs named by the breaker before submitting again.",
      }), { ...job.output, approval: { decision: "rejected", reason, actorId: actor.id } });
      return { job: rejected };
    }
    const expiresAt = typeof breaker.approvalExpiresAt === "string" ? Date.parse(breaker.approvalExpiresAt) : NaN;
    if (!(Date.now() <= expiresAt)) {
      return reply.code(409).send({ message: "the breaker override window expired; submit the change job again" });
    }
    const owner = database.getUserById(jobOwnerId);
    const session = job.sessionId ? database.getSessionRuntimeTargetForActor(job.sessionId, jobOwnerId) : null;
    if (!request || typeof request.intent !== "string" || !Array.isArray(request.evidence) || !owner || !session) {
      return reply.code(409).send({ message: "the job has no recorded request, owner or session to run again; submit it again" });
    }
    if (database.getJob(job.id)?.status !== "blocked_user_approval") {
      return reply.code(409).send({ message: "job is not awaiting operator approval" });
    }
    const override = { at: new Date().toISOString(), actorId: actor.id, reason };
    database.createAudit({ actorId: actor.id, action: "hermes.change.breaker_override", targetType: "job", targetId: job.id, details: { reason, breaker } });
    const overridden: ChangeRequest = { ...request, breakerOverride: override };
    // Nur der Auftrag (mit dem Durchlass) geht weiter; Planung beginnt neu.
    const queued = updateHermesJob(job.id, "running", explanation({
      phase: "queued", intent,
      reason: "The operator let this one job through the open circuit breaker; it is planned and reviewed as usual.",
      completed: ["Circuit breaker", "Operator override"],
    }), { request: overridden });
    void runChangeJob(queued, owner, session, overridden);
    return reply.code(202).send({ job: queued, message: "Breaker override recorded; the job is planned and reviewed now. Poll the job endpoint." });
  }

  // Reaktivieren: Ein Job, der nur abgelaufen ist, bekommt eine neue Frist —
  // derselbe Plan, dieselbe Prüfung, derselbe Envelope-Inhalt, kein Freigeben.
  // James darf das mit seinem Token (Scope nötig); Jochen bleibt der Einzige,
  // der freigibt. Grenze: REACTIVATION_MAX_COUNT Mal und nie über
  // REACTIVATION_MAX_AGE_HOURS seit Anlage des Jobs — danach Neubestellung.
  app.post("/api/hermes/jobs/:jobId/reactivate", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    const { jobId } = request.params as { jobId: string };
    const job = actor.role === "admin" ? database.getJob(jobId) : database.getJobForActor(jobId, actor.id);
    if (!job) return reply.code(404).send({ message: "job not found" });
    const jobOwnerId = database.getJobOwnerId(jobId);
    if (!jobOwnerId) return reply.code(409).send({ message: "job owner is unavailable" });
    if (job.subjectId !== "hermes-change" || job.status !== "blocked_user_approval" || job.output?.approval || job.output?.reorder) {
      return reply.code(409).send({ message: "only an expired job that still awaits operator approval can be reactivated" });
    }
    const envelope = job.output?.envelope as ExecutionEnvelope | undefined;
    if (!envelope || typeof envelope !== "object" || typeof envelope.expiresAt !== "string") {
      return reply.code(409).send({ message: "job has no execution envelope to reactivate" });
    }
    if (envelope.operatorApproved) return reply.code(409).send({ message: "an approved envelope is never reactivated" });
    const now = Date.now();
    if (now <= Date.parse(envelope.expiresAt)) {
      return reply.code(409).send({ message: "the execution envelope is still valid; nothing to reactivate" });
    }
    const history = Array.isArray(job.output?.reactivations) ? job.output.reactivations as Array<Record<string, unknown>> : [];
    const notAfter = Date.parse(job.createdAt) + REACTIVATION_MAX_AGE_HOURS * 3_600_000;
    if (history.length >= REACTIVATION_MAX_COUNT || now >= notAfter) {
      return reply.code(409).send({
        message: "reactivation limit reached; submit a new change job",
        limit: { maxCount: REACTIVATION_MAX_COUNT, count: history.length, notAfter: new Date(notAfter).toISOString() },
      });
    }
    const intent = String((job.output?.explanation as Record<string, unknown> | undefined)?.intent || "Approved Hermes change");
    const envelopeErrors = envelopeErrorsFor(job, envelope, jobOwnerId, intent, false);
    if (envelopeErrors.length > 0) {
      database.createAudit({ actorId: actor.id, action: "hermes.change.reactivate_refused", targetType: "job", targetId: job.id, details: { envelopeErrors } });
      return reply.code(409).send({ message: "the stored envelope no longer matches the reviewed job; submit a new change job", envelopeErrors });
    }
    const renewed = renewExecutionEnvelope(envelope, config.executionEnvelopeSecret, config.approvalTtlMinutes, new Date(notAfter), new Date(now));
    const entry = { at: new Date(now).toISOString(), actorId: actor.id, previousExpiresAt: envelope.expiresAt, expiresAt: renewed.expiresAt };
    const count = history.length + 1;
    // Nur Envelope und Historie ändern sich; Status bleibt "wartet auf Jochen".
    const updated = database.updateJob(job.id, {
      status: "blocked_user_approval",
      output: { ...job.output, envelope: renewed, reactivations: [...history, entry] },
    });
    database.createAudit({
      actorId: actor.id, action: "hermes.change.reactivated", targetType: "job", targetId: job.id,
      details: { count, maxCount: REACTIVATION_MAX_COUNT, previousExpiresAt: envelope.expiresAt, expiresAt: renewed.expiresAt, notAfter: new Date(notAfter).toISOString() },
    });
    return {
      job: withOperatorLink(updated),
      reactivation: { count, remaining: REACTIVATION_MAX_COUNT - count, expiresAt: renewed.expiresAt, notAfter: new Date(notAfter).toISOString() },
    };
  });

  // Zurückziehen: James nimmt einen eigenen Job zurück, solange auf dem Host
  // nichts gelaufen ist — er wartet auf Jochen, ist an Policy/Voraussetzung
  // hängen geblieben oder plant bzw. wird noch geprüft. Das ist keine
  // Entscheidung über den Plan (die bleibt Jochens Freigabe-Route), sondern der
  // Besteller zieht seine Bestellung zurück. Nur das Automation-Konto, nur der
  // eigene Job, Grund Pflicht, auditiert; fremde, laufende und fertige Jobs: 403.
  app.post("/api/hermes/jobs/:jobId/withdraw", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    if (actor.role !== "automation") return reply.code(403).send({ message: "only the ordering automation account withdraws its own job; the operator rejects" });
    const { jobId } = request.params as { jobId: string };
    const body = (request.body || {}) as { reason?: unknown };
    if (typeof body.reason !== "string" || !body.reason.trim()) {
      return reply.code(400).send({ message: "a reason is required to withdraw a job" });
    }
    const reason = body.reason.trim().slice(0, 500);
    const job = database.getJob(jobId);
    if (!job || !["hermes-change", "hermes-research"].includes(job.subjectId ?? "")) return reply.code(404).send({ message: "job not found" });
    if (database.getJobOwnerId(jobId) !== actor.id) {
      database.createAudit({ actorId: actor.id, action: "hermes.job.withdraw_refused", targetType: "job", targetId: jobId, details: { reason: "foreign job" } });
      return reply.code(403).send({ message: "only the job's own orderer can withdraw it" });
    }
    const phase = String((job.output?.explanation as Record<string, unknown> | undefined)?.phase || "");
    const output = job.output || {};
    const startedOnHost = typeof output.hostRunStartedAt === "string" || typeof output.hostRunRequestedAt === "string";
    const withdrawable = !output.approval && !startedOnHost && (
      WITHDRAWABLE_STATUSES.has(job.status)
      || (job.status === "running" && REPLANNABLE_PHASES.has(phase))
    );
    if (!withdrawable) {
      database.createAudit({ actorId: actor.id, action: "hermes.job.withdraw_refused", targetType: "job", targetId: jobId, details: { status: job.status, phase } });
      return reply.code(403).send({ message: "a job that is executing, decided or finished cannot be withdrawn", status: job.status, phase });
    }
    const at = new Date().toISOString();
    const intent = String((output.explanation as Record<string, unknown> | undefined)?.intent || "Hermes job");
    const withdrawal = { at, actorId: actor.id, actorName: actor.username, reason, previousStatus: job.status, previousPhase: phase || null };
    // Nicht über updateHermesJob: Zurückziehen ist kein Fehlschlag der
    // Änderungslaufzeit und zählt nicht zum Circuit Breaker.
    const updated = database.updateJob(job.id, {
      status: "withdrawn", completedAt: at,
      output: { ...output, withdrawal, explanation: explanation({
        phase: "finished", intent, reason: `Withdrawn by its orderer: ${reason}`,
        completed: Array.isArray((output.explanation as Record<string, unknown> | undefined)?.completed)
          ? (output.explanation as { completed: string[] }).completed : [],
        recommendedAction: "Nothing ran on the host. Order a new job if the change is still needed.",
      }) },
    });
    database.createAudit({ actorId: actor.id, action: "hermes.job.withdrawn", targetType: "job", targetId: job.id, details: { reason, previousStatus: job.status, previousPhase: phase || null } });
    return { job: updated };
  });

  // Abstimmung über die Plan-Vorschau (COCKPIT_PLAN_REVIEW, Karte t_24e34c29):
  // Der Besteller antwortet passt, nachschaerfen oder so_nicht. "passt" ist
  // keine Freigabe: kein approval, kein operatorApproved; der Job läuft zum
  // Türsteher wie ohne Abstimmung. nachschaerfen/so_nicht ziehen ihn zurück;
  // das Manifest wird nie aus der Antwort übernommen (host-run.md §5), James
  // bestellt neu. Nur das Automation-Konto, das bestellt hat; Admin 403.
  app.post("/api/hermes/jobs/:jobId/plan-review", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    if (actor.role !== "automation") return reply.code(403).send({ message: "only the ordering automation account answers its plan review; the operator decides through the approval route" });
    const { jobId } = request.params as { jobId: string };
    const body = (request.body || {}) as { antwort?: unknown; text?: unknown };
    if (typeof body.antwort !== "string" || !PLAN_REVIEW_ANSWERS.has(body.antwort)) {
      return reply.code(400).send({ message: "field antwort: expected passt, nachschaerfen or so_nicht", field: "antwort" });
    }
    if (body.text !== undefined && typeof body.text !== "string") return reply.code(400).send({ message: "field text: expected a string", field: "text" });
    const answer = body.antwort;
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 500) : "";
    const job = database.getJob(jobId);
    if (!job || job.subjectId !== "hermes-change") return reply.code(404).send({ message: "job not found" });
    const ownerId = database.getJobOwnerId(jobId);
    if (ownerId !== actor.id) {
      database.createAudit({ actorId: actor.id, action: "hermes.host_run.plan_review_refused", targetType: "job", targetId: jobId, details: { reason: "foreign job" } });
      return reply.code(403).send({ message: "only the job's own orderer answers its plan review" });
    }
    const planReview = job.output?.planReview as Record<string, unknown> | undefined;
    if (job.status !== "blocked_plan_review" || !planReview) {
      return reply.code(409).send({ message: "job is not awaiting a plan review", status: job.status });
    }
    if (planReviewExpired(job)) {
      const lapsed = lapsePlanReview(job);
      return reply.code(409).send({ message: "the plan review window expired; the job lapsed and nothing ran", job: lapsed });
    }
    const request0 = job.output?.request as ChangeRequest | undefined;
    const session = job.sessionId ? database.getSessionRuntimeTargetForActor(job.sessionId, actor.id) : null;
    if (answer === "passt" && (!request0 || typeof request0.intent !== "string" || !Array.isArray(request0.evidence) || !session)) {
      return reply.code(409).send({ message: "the job has no recorded request or session to continue; order it again" });
    }
    // Ab hier kein await: eine zweite Antwort findet den Job nicht mehr wartend.
    const at = new Date().toISOString();
    const round = Number(planReview.round) || 1;
    const answered = { ...planReview, answer, ...(text ? { text } : {}), answeredAt: at, actorId: actor.id };
    database.createAudit({
      actorId: actor.id, action: "hermes.host_run.plan_review", targetType: "job", targetId: job.id,
      details: { answer, round, breakerKey: planReview.breakerKey ?? null, ...(text ? { text } : {}) },
    });
    const intent = jobIntent(job);
    if (answer !== "passt") {
      const reason = `plan review: ${answer}${text ? `: ${text}` : ""}`;
      const withdrawn = database.updateJob(job.id, {
        status: "withdrawn", completedAt: at,
        output: {
          ...job.output, planReview: answered,
          withdrawal: { at, actorId: actor.id, actorName: actor.username, reason, previousStatus: job.status, previousPhase: "reviewing" },
          explanation: explanation({
            phase: "finished", intent, reason: `Withdrawn by its orderer after the plan review (${answer}, round ${round} of ${PLAN_REVIEW_MAX_ROUNDS}).`,
            completed: ((job.output?.explanation as Record<string, unknown> | undefined)?.completed as string[] | undefined) ?? [],
            recommendedAction: round >= PLAN_REVIEW_MAX_ROUNDS
              ? "Nothing ran. This was the last plan review round for this operation; the case is the operator's."
              : "Nothing ran on the host. Order a revised job (next round) if the change is still needed.",
          }),
        },
      });
      return { job: withdrawn };
    }
    const passed: ChangeRequest = { ...request0!, planReviewPassed: { at, actorId: actor.id, round } };
    const queued = updateHermesJob(job.id, "running", explanation({
      phase: "queued", intent,
      reason: "The orderer confirmed the plan preview (passt, no approval); the doorkeeper reviews the plan as usual.",
      completed: ["Manifest syntax test", "Plan preview", "Plan review"],
    }), { request: passed, planReview: answered });
    void runChangeJob(queued, actor, session!, passed);
    return reply.code(202).send({ job: queued, message: "Plan review recorded (passt); the doorkeeper reviews the plan now. Poll the job endpoint." });
  });

  app.get("/api/pipeline/health", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;

    const runs = database.getLatestPipelineRuns();
    return {
      status: runs.lastRunner ? "healthy" : "initializing",
      lastPlannerRun: runs.lastPlanner,
      lastRunnerRun: runs.lastRunner,
      activeSessions: runs.activeSessions,
      activeOrders: activeOrders.size,
      dynamicRunbooks: listDynamicRunbooks().length,
      builtinRunbooks: RUNBOOKS.length,
    };
  });

  app.post("/api/auth/login", async (request, reply) => {
    const body = (request.body || {}) as { username?: string; password?: string };
    if (!body.username || !body.password) {
      return reply.code(400).send({ message: "username and password are required" });
    }

    const loginKey = `${request.ip}:${body.username.toLowerCase()}`;
    const existingAttempt = loginAttempts.get(loginKey);
    const currentTime = Date.now();
    if (existingAttempt && existingAttempt.blockedUntil > currentTime) {
      return reply.code(429).send({ message: "too many login attempts, try again later" });
    }

    const actor = database.authenticateUser(body.username, body.password);
    if (!actor) {
      const nextAttempt =
        existingAttempt && currentTime - existingAttempt.windowStartedAt <= LOGIN_WINDOW_MS
          ? { ...existingAttempt, count: existingAttempt.count + 1 }
          : { count: 1, windowStartedAt: currentTime, blockedUntil: 0 };

      if (nextAttempt.count >= MAX_LOGIN_ATTEMPTS) {
        nextAttempt.blockedUntil = currentTime + LOGIN_BLOCK_MS;
      }

      loginAttempts.set(loginKey, nextAttempt);
      database.createAudit({
        actorId: null,
        action: "auth.login_failed",
        targetType: "user",
        targetId: null,
        details: {
          username: body.username,
          sourceIp: request.ip,
          blockedUntil: nextAttempt.blockedUntil || null
        }
      });
      return reply.code(401).send({ message: "invalid credentials" });
    }

    if (actor.role !== "admin") {
      database.createAudit({ actorId: actor.id, action: "auth.login_forbidden", targetType: "user", targetId: actor.id, details: { username: actor.username } });
      return reply.code(403).send({ message: "interactive login is not available for this account" });
    }

    loginAttempts.delete(loginKey);
    const token = database.issueAuthSession(actor.id, config.sessionTtlHours);
    database.createAudit({
      actorId: actor.id,
      action: "auth.login",
      targetType: "user",
      targetId: actor.id,
      details: { username: actor.username }
    });

    reply.header(
      "set-cookie",
      serializeAuthCookie(token, config.sessionTtlHours * 60 * 60, config.cookieSecure)
    );

    return { user: actor };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const token = parseCookies(request.headers.cookie)[AUTH_COOKIE];
    if (token) {
      const actor = database.findUserByAuthToken(token);
      database.revokeAuthToken(token);
      if (actor) {
        database.createAudit({
          actorId: actor.id,
          action: "auth.logout",
          targetType: "user",
          targetId: actor.id,
          details: { username: actor.username }
        });
      }
    }

    reply.header("set-cookie", clearAuthCookie(config.cookieSecure));
    return { ok: true };
  });

  app.get("/api/me", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return { user: actor };
  });

  app.get("/api/sessions", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return { sessions: database.listSessionsForActor(actor.id) };
  });

  app.post("/api/sessions", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const body = (request.body || {}) as { name?: string };
    const sessionSlug = slugify(body.name || "");
    if (!sessionSlug) {
      return reply.code(400).send({ message: "session name must include letters or numbers" });
    }

    const tmuxSessionName = `cockpit-${sessionSlug}`;
    const ensured = tmux.ensureSession(tmuxSessionName);
    let session;
    try {
      session = database.upsertSession({
        name: sessionSlug,
        ownerId: actor.id,
        tmuxSessionName,
        tmuxBackend: ensured.backend,
        terminalUrl: null
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("another operator")) {
        return reply.code(409).send({ message: "session name already belongs to another operator" });
      }

      throw error;
    }
    session = database.updateSessionTerminalUrl(
      session.id,
      terminalUrl(config.ttydBaseUrl, session.id, terminalSigningSecret)
    );
    database.recordSessionActivity(session.id);

    const job = database.createJob({
      sessionId: session.id,
      kind: "session.ensure",
      subjectId: session.id,
      status: "completed",
      requiresApproval: false,
      output: {
        summary: "Cockpit session ensured.",
        backend: ensured.backend,
        sessionId: session.id,
        requestedBy: actor.username
      },
      completedAt: new Date().toISOString()
    });

    database.createAudit({
      actorId: actor.id,
      action: "session.ensure",
      targetType: "cockpit-session",
      targetId: session.id,
      details: {
        sessionName: session.name,
        tmuxBackend: session.tmuxBackend
      }
    });

    return reply.code(201).send({ session, job });
  });

  app.get("/api/sessions/:sessionId", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { sessionId } = request.params as { sessionId: string };
    const session = database.getSessionByIdForActor(sessionId, actor.id);
    if (!session) {
      return reply.code(404).send({ message: "session not found" });
    }

    const plansList = database.listExecutionPlansForSession(sessionId);
    const lastPlan = plansList[0];
    const elapsed = lastPlan ? Math.floor((Date.now() - new Date(lastPlan.createdAt).getTime()) / 1000) : 0;
    const isRunning = elapsed > 0 && elapsed < 60; // Planner takes ~45s

    return {
      session,
      plans: plansList,
      jobs: database.listJobsForSession(sessionId).map(withOperatorLink),
      progress: {
        status: isRunning ? "running" : plansList.length > 0 ? "completed" : "idle",
        elapsedSeconds: elapsed,
        hint: isRunning ? `Still working (${elapsed}s elapsed). Poll again in ${60 - elapsed}s.` : plansList.length > 0 ? "Output available at /api/sessions/:id/output" : "No activity yet"
      },
      runnerResults: database.getRunbookResultsForSession(sessionId) || [],
    };
  });

  app.get("/api/sessions/:sessionId/output", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;

    const { sessionId } = request.params as { sessionId: string };
    const session = database.getSessionByIdForActor(sessionId, actor.id);
    if (!session) return reply.code(404).send({ message: "session not found" });

    try {
      const { execSync } = await import("node:child_process");
      const outputs: Record<string, string> = {};

      // Primary: capture all windows in the session (deep scrollback)
      const windowsRaw = execSync(
        `tmux list-windows -t "${session.tmuxSessionName}" -F '#{window_name}' 2>/dev/null || true`,
        { encoding: "utf-8", timeout: 3000 }
      ).trim();
      const windows = windowsRaw ? windowsRaw.split("\n") : ["main"];

      for (const w of windows) {
        const out = execSync(
          `tmux capture-pane -t "${session.tmuxSessionName}:${w}" -p -S -2000 2>/dev/null || true`,
          { encoding: "utf-8", timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
        ).trim();
        if (out) outputs[w] = out;
      }
      return { outputs };
    } catch {
      return { outputs: { error: "capture failed" } };
    }
  });

  app.get("/api/runbooks", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return { runbooks: [...RUNBOOKS, ...listDynamicRunbooks()] };
  });

  app.post("/api/runbooks", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }
    if (config.agentBrokerSocket) {
      return reply.code(410).send({
        message: "legacy dynamic runbook generation is disabled under identity isolation; use /api/hermes/runbook",
      });
    }

    const body = (request.body || {}) as {
      prompt?: string;
      sessionId?: string;
    };

    if (!body.prompt || !body.sessionId) {
      return reply.code(400).send({
        message: "prompt and sessionId are required. Describe what the runbook should do."
      });
    }

    if (body.prompt.length < 10 || body.prompt.length > 2000) {
      return reply.code(400).send({ message: "prompt must be 10-2000 characters" });
    }

    const session = database.getSessionByIdForActor(body.sessionId, actor.id);
    if (!session) {
      return reply.code(404).send({ message: "session not found" });
    }

    // Launch the planner agent to generate the runbook
    // Rate limiting: max 1 order per session
    if (activeOrders.has(session.id)) {
      return reply.code(429).send({ message: "Another runbook order is already in progress for this session. Wait 60s and retry." });
    }
    activeOrders.add(session.id);

    const plannerAgent = findAgent("planner-agent", "opencode");
    if (!plannerAgent) {
      return reply.code(500).send({ message: "planner agent not available" });
    }

    const enhancedPrompt = `Create a new Cockpit runbook. ${body.prompt}

Follow these rules:
1. Write the shell script to /opt/wireguard-ops-cockpit/bin/<slug>.sh
2. The script must be idempotent and safe to re-run
3. No destructive operations (rm -rf, dd, etc.) unless explicitly requested
4. Output the runbook definition as JSON with fields: id, name, summary, requiresApproval, privilegedHelperRequested
5. Use a descriptive kebab-case id based on the task`;

    const plan = createAgentPlan(actor, plannerAgent, session.id, enhancedPrompt);

    database.createAudit({
      actorId: actor.id,
      action: "runbook.dynamic.ordered",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        prompt: body.prompt.slice(0, 240),
        sessionId: session.id,
      },
    });

    if (plannerAgent.requiresApproval) {
      return reply.code(202).send({
        message: "runbook order submitted for approval",
        planId: plan.id,
        ...createPendingApprovalForPlan(plan, actor, "Planner agent requires approval before generating the runbook script."),
      });
    }

    const executed = executeAgentPlan(plan, actor, plannerAgent);
    const orderPrompt = body.prompt!; // Validated non-null above

    // Auto-register pipeline: plan → save → execute → notify → cleanup
    const autoRegister = async () => {
      try {
        // Wait for planner to finish producing output
        await new Promise(r => setTimeout(r, 45000));
        activeOrders.delete(session.id);
        const { execSync } = await import("node:child_process");

        // Read planner output (log file first, tmux fallback)
        let raw = "";
        try { raw = execSync("cat /tmp/opencode-last.log 2>/dev/null || true", { encoding: "utf-8", timeout: 3000, maxBuffer: 2 * 1024 * 1024 }).trim(); } catch { }
        if (raw.length < 100) {
          try { raw = execSync(`tmux capture-pane -t "${session.tmuxSessionName}:${slugify(`agent-${plannerAgent.id}`)}" -p -S -300 2>/dev/null || true`, { encoding: "utf-8", timeout: 5000, maxBuffer: 2 * 1024 * 1024 }).trim(); } catch { }
        }
        if (!raw || raw.length < 20) return;

        // Create runbook
        const name = orderPrompt.slice(0, 60).replace(/[^a-zA-Z0-9 ]/g, "").trim() || "Generated Runbook";
        const rbId = "gen-" + name.toLowerCase().replace(/\s+/g, "-").slice(0, 50);
        const scriptName = `${rbId}.md`;
        const scriptPath = `/opt/wireguard-ops-cockpit/bin/${scriptName}`;
        const mdContent = [`# ${name}`,`> Generated ${new Date().toISOString()}`,"","## Prompt",orderPrompt,"","## Planner Output","```",raw.replace(/```/g, "'''"),"```"].join("\n");
        execSync(`mkdir -p /opt/wireguard-ops-cockpit/bin && cat > ${scriptPath} && chmod 644 ${scriptPath}`, { input: mdContent, encoding: "utf-8" });

        const runbook: RunbookDefinition = {
          id: rbId, name, summary: orderPrompt.slice(0, 200), requiresSession: true, requiresApproval: false,
          integration: "host-tmux", privilegedHelperRequested: false, reviewStatus: "allowlisted",
          scriptIds: [scriptName], workflowSteps: [{ id: "analyze-and-execute", label: `OpenCode: ${scriptName}`, description: orderPrompt.slice(0, 200), kind: "runbook" }],
        };
        registerDynamicRunbook(runbook);
        database.createDynamicRunbook({ id: rbId, name, summary: orderPrompt.slice(0, 200), requiresApproval: false, privilegedHelper: false, scriptId: scriptName, createdBy: actor.id });

        // Save planner result
        const resultId = `res-${rbId}`;
        database.saveRunbookResult({ id: resultId, runbookId: rbId, sessionId: session.id, status: "planned", exitCode: 0, outputText: raw.substring(0, 10000), outputPath: scriptPath });
        database.createAudit({ actorId: actor.id, action: "runbook.dynamic.created", targetType: "runbook", targetId: rbId, details: { name, script: scriptName } });

        // Launch runner with runner-specific prompt
        const runnerAgent = findAgent("planner-agent", "opencode");
        if (runnerAgent) {
          const runnerPrompt = buildRunnerPrompt(scriptPath);
          const runnerPlan = createAgentPlan(actor, runnerAgent, session.id, runnerPrompt);
          executeAgentPlan(runnerPlan, actor, runnerAgent);

          // Wait for runner, save results
          setTimeout(async () => {
            await new Promise(r => setTimeout(r, 30000));
            let runnerOutput = "";
            try { runnerOutput = execSync("cat /tmp/opencode-last.log 2>/dev/null || true", { encoding: "utf-8", timeout: 3000, maxBuffer: 2 * 1024 * 1024 }).trim(); } catch { }
            database.saveRunbookResult({
              id: `res-${rbId}-run`, runbookId: rbId, sessionId: session.id,
              status: "executed", exitCode: 0,
              outputText: runnerOutput.substring(0, 5000),
              outputPath: `/tmp/opencode-last.log`,
            });
            database.createAudit({ actorId: actor.id, action: "runbook.runner.completed", targetType: "runbook", targetId: rbId, details: { outputLength: runnerOutput.length } });
          }, 0);
        }
      } catch { /* fire-and-forget — best effort */ }
    };
    autoRegister();

    return reply.code(201).send({
      message: "runbook generation started",
      planId: executed.plan?.id ?? plan.id,
      sessionId: session.id,
      note: "The planner agent is generating the runbook script. Poll GET /api/sessions/:id/output for results.",
    });
  });

  // ── Hermes durable runbook adapter ─────────────────────────────────────

  app.post("/api/hermes/runbook", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    const body = (request.body || {}) as { prompt?: string; intent?: string; evidence?: unknown; allowedCapabilities?: unknown; sessionId?: string; timeoutMs?: number; execute?: boolean; operation?: unknown; planReview?: unknown };
    const requestedIntent = (body.intent || body.prompt || "").trim();
    if (requestedIntent.length < 10) {
      return reply.code(400).send({ message: "intent or prompt is required (min 10 chars)" });
    }
    // Der Vorgang (z. B. die Kanban-Karte) ist der Schlüssel des Circuit Breakers.
    if (body.operation !== undefined && body.operation !== null && (typeof body.operation !== "string" || !OPERATION_PATTERN.test(body.operation))) {
      return reply.code(400).send({ message: "field operation: expected 1-80 characters [A-Za-z0-9._:-], starting with a letter or digit (e.g. a kanban card id)", field: "operation" });
    }
    const operation = typeof body.operation === "string" ? body.operation : null;
    // Abstimmung je Bestellung (Karte t_24e34c29): nur, wenn die Instanz sie
    // anbietet, und nur mit Vorgang — die Runden zählen je Vorgang.
    if (body.planReview !== undefined && typeof body.planReview !== "boolean") {
      return reply.code(400).send({ message: "field planReview: expected true or false", field: "planReview" });
    }
    if (body.planReview === true && !config.planReview) {
      return reply.code(400).send({ message: "field planReview: the plan review is switched off on this instance (COCKPIT_PLAN_REVIEW)", field: "planReview" });
    }
    if (body.planReview === true && !operation) {
      return reply.code(400).send({ message: "field planReview: needs operation (the plan review rounds are counted per operation)", field: "operation" });
    }
    const waitMs = Math.min(Math.max(body.timeoutMs ?? 50_000, 0), 55_000);
    const shouldExecute = body.execute !== false;
    let createdSession = false;
    let session = body.sessionId ? database.getSessionRuntimeTargetForActor(body.sessionId, actor.id) : null;
    if (!session) {
      createdSession = true;
      const sessionName = `hermes-rb-${Date.now().toString(36)}`;
      const ensured = tmux.ensureSession(`cockpit-${sessionName}`);
      const created = database.upsertSession({
        name: sessionName, ownerId: actor.id, tmuxSessionName: ensured.name,
        tmuxBackend: ensured.backend, terminalUrl: null,
      });
      session = { id: created.id, name: created.name, tmuxSessionName: created.tmuxSessionName, tmuxBackend: created.tmuxBackend };
    }

    const intent = requestedIntent;
    const changeRequest: ChangeRequest = {
      intent, evidence: normalizeEvidence(body.evidence), allowedCapabilities: normalizeAllowedCapabilities(body.allowedCapabilities),
      execute: shouldExecute, ownedSession: createdSession,
      operation, breakerKey: breakerKeyFor(operation, intent),
      ...(body.planReview === true ? { planReview: true as const } : {}),
    };
    const job = database.createJob({
      sessionId: session.id, kind: "runbook", subjectId: "hermes-change",
      status: "running", requiresApproval: false,
      output: { explanation: explanation({ phase: "queued", intent, reason: "Change job accepted." }), request: changeRequest },
    });
    void runChangeJob(job, actor, session, changeRequest);

    const current = await waitForHermesJob(job.id, actor.id, waitMs);
    if (current && !["pending", "running"].includes(current.status)) return withOperatorLink(current);
    return reply.code(202).send({
      jobId: job.id, sessionId: session.id, status: current?.status || "running", partial: true,
      message: "Change job continues. Poll GET /api/hermes/jobs/:jobId.", explanation: current?.output?.explanation,
    });
  });

  // Historical adapter kept temporarily for response-shape comparison only.
  // It is unreachable from the documented Hermes route and never used by the skill.

  app.post("/api/internal/legacy-hermes-runbook", async (request, reply) => {
    return reply.code(410).send({ message: "legacy Hermes runbook adapter is disabled" });
    /* Legacy blocking implementation retained temporarily for migration notes.
    const actor = await requireActor(request, reply, database);
    if (!actor) return;

    const body = (request.body || {}) as { prompt?: string; sessionId?: string; timeoutMs?: number; execute?: boolean };
    if (!body.prompt || body.prompt.length < 10) {
      return reply.code(400).send({ message: "prompt is required (min 10 chars)" });
    }
    const shouldExecute = body.execute !== false;

    const startTime = Date.now();
    const totalTimeout = Math.min(body.timeoutMs || 50_000, 600_000); // default 50s, max 10min

    // 1. Create or reuse session
    let createdSession = false;
    let session = body.sessionId ? database.getSessionRuntimeTargetForActor(body.sessionId, actor.id) : null;
    if (!session) {
      createdSession = true;
      const sessionName = `hermes-rb-${Date.now().toString(36)}`;
      const ensured = tmux.ensureSession(`cockpit-${sessionName}`);
      const created = database.upsertSession({
        name: sessionName,
        ownerId: actor.id,
        tmuxSessionName: ensured.name,
        tmuxBackend: ensured.backend,
        terminalUrl: null,
      });
      session = {
        id: created.id,
        name: created.name,
        tmuxSessionName: created.tmuxSessionName,
        tmuxBackend: created.tmuxBackend,
      };
    }

    const cleanup = () => {
      if (createdSession) {
        try { execSync(`tmux kill-session -t "${session.tmuxSessionName}" 2>/dev/null || true`, { timeout: 5000 }); } catch {}
        database.setSessionStatus(session.id, "ended");
      }
    };

    // 2. Order the runbook (planner + autoRegister pipeline)
    const plannerAgent = findAgent("planner-agent", "opencode");
    if (!plannerAgent) return reply.code(500).send({ message: "planner not available" });

    const orderPlan = createAgentPlan(actor, plannerAgent, session.id, body.prompt);
    executeAgentPlan(orderPlan, actor, plannerAgent);

    const plannerWindow = slugify(`agent-${plannerAgent.id}`);

    // 3. Wait for planner to finish, then autoRegister
    const plannerOutput = session.tmuxBackend === "disabled"
      ? null
      : pollAgentOutput(`/tmp/opencode-${session.id.substring(0,8)}-${plannerAgent.id}.log`, Math.max(5000, totalTimeout - (Date.now() - startTime)));
    const cleanedPlanner = plannerOutput ? extractCleanOutput(plannerOutput) : "";

    activeOrders.delete(session.id);

    // 4. autoRegister: create dynamic runbook + launch runner
    let genRbId = "";
    let genName = "";
    if (cleanedPlanner && cleanedPlanner.length > 20) {
      genName = body.prompt.slice(0, 60).replace(/[^a-zA-Z0-9 ]/g, "").trim() || "Generated Runbook";
      genRbId = "gen-" + genName.toLowerCase().replace(/\s+/g, "-").slice(0, 50);
      const scriptName = `${genRbId}.md`;
      const scriptPath = `/opt/wireguard-ops-cockpit/bin/${scriptName}`;
      const mdContent = [`# ${genName}`,`> Generated ${new Date().toISOString()}`,"","## Prompt",body.prompt,"","## Planner Output","```",cleanedPlanner.replace(/```/g, "'''"),"```"].join("\n");
      execSync(`mkdir -p /opt/wireguard-ops-cockpit/bin && cat > ${scriptPath} && chmod 644 ${scriptPath}`, { input: mdContent, encoding: "utf-8" });

      const runbook: RunbookDefinition = {
        id: genRbId, name: genName, summary: body.prompt.slice(0, 200), requiresSession: true, requiresApproval: false,
        integration: "host-tmux", privilegedHelperRequested: false, reviewStatus: "allowlisted",
        scriptIds: [scriptName], workflowSteps: [{ id: "execute", label: `OpenCode: ${scriptName}`, description: body.prompt.slice(0, 200), kind: "runbook" }],
      };

      // Register (idempotent: delete stale entry then create fresh one)
      try { database.deleteDynamicRunbook(genRbId, actor.id); } catch { }
      database.createDynamicRunbook({ id: genRbId, name: genName, summary: body.prompt.slice(0, 200), requiresApproval: false, privilegedHelper: false, scriptId: scriptName, createdBy: actor.id });
      registerDynamicRunbook(runbook);

      // Safety review before execution — NEVER skip
      const safetyPlan = await createRunbookPlan(actor, runbook, session);
      const safetyVerdict = safetyPlan.status;

      // "ready" = allowlisted / pre-reviewed → safe to proceed
      // "executed" = full safety review passed
      // "blocked" = dangerous → STOP
      // "not_run" = safety review failed → STOP (better safe than sorry)
      // "requiresApproval" → return for manual approval
      if (safetyVerdict === "blocked") {
        cleanup();
        return reply.code(409).send({
          message: "blocked",
          runbookId: genRbId,
          runbookName: genName,
          plan: filterSensitiveContent(stripHashNoise(cleanedPlanner)).substring(0, 5000),
          safety: "blocked",
          result: "",
          elapsedMs: Date.now() - startTime,
        });
      }

      if (safetyPlan.requiresApproval) {
        cleanup();
        return reply.code(202).send({
          message: "approval_required",
          runbookId: genRbId,
          runbookName: genName,
          plan: filterSensitiveContent(stripHashNoise(cleanedPlanner)).substring(0, 5000),
          safety: "approval_required",
          result: "",
          elapsedMs: Date.now() - startTime,
        });
      }

      if (safetyVerdict !== "ready" && safetyVerdict !== "executed") {
        cleanup();
        return reply.code(202).send({
          message: "unclear-verdict",
          runbookId: genRbId,
          plan: filterSensitiveContent(cleanedPlanner).substring(0, 2000),
          safety: safetyVerdict,
          elapsedMs: Date.now() - startTime,
        });
      }

      // Launch runner agent (only if execute !== false)
      if (shouldExecute) {
        const runnerPrompt = buildRunnerPrompt(scriptPath);
        const runnerPlan = createAgentPlan(actor, plannerAgent, session.id, runnerPrompt);
        executeAgentPlan(runnerPlan, actor, plannerAgent, "-runner");
      }
    }

    // 5. If no runbook generated, return partial
    if (!genRbId) {
      cleanup();
      return reply.code(202).send({
        partial: true,
        message: "Planner didn't produce a runbook. Try a more specific prompt.",
        sessionId: session.id,
        plannerOutput: filterSensitiveContent(cleanedPlanner).substring(0, 2000),
        elapsedMs: Date.now() - startTime,
      });
    }

    // 6. Wait for runner to complete (different window: agent-planner-agent-runner)
    const runnerWindow = slugify(`agent-${plannerAgent.id}-runner`);
    let runnerRaw = session.tmuxBackend === "disabled" ? null
      : pollAgentOutput(`/tmp/opencode-${session.id.substring(0,8)}-${plannerAgent.id}-runner.log`, Math.max(5000, totalTimeout - (Date.now() - startTime)));
    let runnerOutput = runnerRaw ? extractRunnerHandoff(runnerRaw) : "";
    if (!runnerOutput) {
      // Try the other agent window
      const windows = execSync(
        `tmux list-windows -t "${session.tmuxSessionName}" -F '#{window_name}' 2>/dev/null || true`,
        { encoding: "utf-8", timeout: 3000 }
      ).trim().split("\n");
      for (const w of windows) {
        if (w.includes("agent")) {
          const raw = execSync(
            `tmux capture-pane -t "${session.tmuxSessionName}:${w}" -p -S -2000 2>/dev/null || true`,
            { encoding: "utf-8", timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
          ).trim();
          if (raw.replace(/\n/g, "").includes("exiti")) {
            runnerOutput = extractRunnerHandoff(raw);
            break;
          }
        }
      }
    }

    cleanup();
    return {
      message: shouldExecute ? "ok" : "plan-only",
      sessionId: session.id,
      runbookId: genRbId,
      runbookName: genName,
      plan: filterSensitiveContent(stripHashNoise(cleanedPlanner)).substring(0, 5000),
      result: shouldExecute ? filterSensitiveContent(stripHashNoise(runnerOutput)).substring(0, 5000) : "",
      elapsedMs: Date.now() - startTime,
    };
  });

    */
  });
  app.delete("/api/runbooks/:runbookId", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;

    const { runbookId } = request.params as { runbookId: string };
    if (RUNBOOKS.some((r) => r.id === runbookId)) {
      return reply.code(403).send({ message: "built-in runbooks cannot be deleted" });
    }

    const deleted = database.deleteDynamicRunbook(runbookId, actor.id);
    if (!deleted) {
      return reply.code(404).send({ message: "runbook not found or not authorized" });
    }

    unregisterDynamicRunbook(runbookId);
    database.createAudit({
      actorId: actor.id,
      action: "runbook.dynamic.deleted",
      targetType: "runbook",
      targetId: runbookId,
      details: {},
    });

    return { message: "deleted" };
  });

  app.get("/api/schedules", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return { schedules: database.listScheduledRunbooksForActor(actor.id) };
  });

  app.post("/api/schedules", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const body = (request.body || {}) as {
      runbookId?: string;
      sessionId?: string;
      weekday?: number;
      timeUtc?: string;
      mode?: ScheduledRunbookMode;
    };

    if (!body.runbookId || !body.sessionId || !validateWeekday(body.weekday) || !validateTimeUtc(body.timeUtc)) {
      return reply.code(400).send({ message: "runbookId, sessionId, weekday, and timeUtc are required" });
    }

    const requestedMode = body.mode || "scheduled-plan-only";
    if (requestedMode !== "scheduled-plan-only" && requestedMode !== "scheduled-auto") {
      return reply.code(400).send({ message: "mode must be scheduled-plan-only or scheduled-auto" });
    }

    const runbook = findRunbook(body.runbookId);
    if (!runbook) {
      return reply.code(404).send({ message: "runbook not found" });
    }

    if (requestedMode === "scheduled-auto" && isHighRiskRunbook(runbook)) {
      return reply.code(400).send({ message: "high-risk runbooks can only use scheduled-plan-only" });
    }

    const session = database.getSessionByIdForActor(body.sessionId, actor.id);
    if (!session) {
      return reply.code(404).send({ message: "session not found" });
    }

    const schedule = database.createScheduledRunbook({
      ownerId: actor.id,
      runbookId: runbook.id,
      sessionId: session.id,
      weekday: body.weekday,
      timeUtc: body.timeUtc,
      timezone: "UTC",
      requestedMode,
      effectiveMode: requestedMode,
      status: "draft",
      runbookVersionHash: computeRunbookVersionHash(runbook),
      nextRunAt: computeNextWeeklyRunAt(body.weekday, body.timeUtc)
    });

    database.createAudit({
      actorId: actor.id,
      action: "schedule.created",
      targetType: "scheduled-runbook",
      targetId: schedule.id,
      details: {
        runbookId: schedule.runbookId,
        sessionId: schedule.sessionId,
        requestedMode: schedule.requestedMode,
        nextRunAt: schedule.nextRunAt
      }
    });

    return reply.code(201).send({ schedule });
  });

  app.post("/api/schedules/:scheduleId/activate", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { scheduleId } = request.params as { scheduleId: string };
    const schedule = database.getScheduledRunbookForActor(scheduleId, actor.id);
    if (!schedule) {
      return reply.code(404).send({ message: "schedule not found" });
    }

    const runbook = findRunbook(schedule.runbookId);
    const session = database.getSessionByIdForActor(schedule.sessionId, actor.id);
    if (!runbook || !session) {
      return reply.code(409).send({ message: "schedule target no longer resolves" });
    }

    const runbookVersionHash = computeRunbookVersionHash(runbook);
    const activated = database.updateScheduledRunbook(schedule.id, {
      status: "active",
      runbookVersionHash,
      nextRunAt: computeNextWeeklyRunAt(schedule.weekday, schedule.timeUtc)
    });

    database.createAudit({
      actorId: actor.id,
      action: "schedule.activated",
      targetType: "scheduled-runbook",
      targetId: activated.id,
      details: {
        effectiveMode: activated.effectiveMode,
        nextRunAt: activated.nextRunAt,
        runbookVersionHash: activated.runbookVersionHash
      }
    });

    return { schedule: activated };
  });

  app.post("/api/schedules/:scheduleId/pause", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { scheduleId } = request.params as { scheduleId: string };
    const schedule = database.getScheduledRunbookForActor(scheduleId, actor.id);
    if (!schedule) {
      return reply.code(404).send({ message: "schedule not found" });
    }

    const paused = database.updateScheduledRunbook(schedule.id, {
      status: "paused"
    });

    database.createAudit({
      actorId: actor.id,
      action: "schedule.paused",
      targetType: "scheduled-runbook",
      targetId: paused.id,
      details: {
        effectiveMode: paused.effectiveMode
      }
    });

    return { schedule: paused };
  });

  app.get("/api/scripts", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return { scripts };
  });

  app.post("/api/runbooks/:runbookId/execute", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { runbookId } = request.params as { runbookId: string };
    const runbook = findRunbook(runbookId);
    if (!runbook) {
      return reply.code(404).send({ message: "runbook not found" });
    }

    const body = (request.body || {}) as { sessionId?: string };
    if (!body.sessionId) {
      return reply.code(400).send({ message: "sessionId is required" });
    }
    const session = body.sessionId ? database.getSessionByIdForActor(body.sessionId, actor.id) : null;

    if (!session) {
      return reply.code(404).send({ message: "session not found" });
    }

    const plan = await createRunbookPlan(actor, runbook, session);

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.created",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        targetType: plan.targetType,
        targetId: plan.targetId,
        sessionId: session?.id || null,
        riskClass: plan.riskClass,
        runbookVersionHash: plan.normalizedInput.runbookVersionHash
      }
    });

    if (plan.status === "blocked") {
      const blocked = createBlockedPlanRecord(
        plan,
        actor,
        `${runbook.name} was blocked by the safety review before the bounded host helper could run.`
      );
      return reply.code(409).send({
        message: "safety review blocked runbook dispatch",
        ...blocked
      });
    }

    if (plan.requiresApproval) {
      return reply.code(202).send(
        createPendingApprovalForPlan(
          plan,
          actor,
          createRunbookApprovalReason(plan, runbook)
        )
      );
    }

    const executed = executeRunbookPlan(plan, actor, runbook);
    return reply.code(201).send(executed);
  });

  app.get("/api/approvals", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { status } = (request.query || {}) as { status?: "pending" | "approved" | "rejected" };
    return { approvals: database.listApprovalsForActor(actor.id, status) };
  });

  app.post("/api/approvals/:approvalId/decision", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { approvalId } = request.params as { approvalId: string };
    const approval = database.getApproval(approvalId);
    if (!approval) {
      return reply.code(404).send({ message: "approval not found" });
    }

    if (approval.requestedBy !== actor.id) {
      return reply.code(404).send({ message: "approval not found" });
    }

    if (approval.status !== "pending") {
      return reply.code(409).send({ message: "approval already decided" });
    }

    const body = (request.body || {}) as { decision?: "approved" | "rejected"; reason?: string };
    if (body.decision !== "approved" && body.decision !== "rejected") {
      return reply.code(400).send({ message: "decision must be approved or rejected" });
    }
    if (typeof body.reason !== "string" || !body.reason.trim()) {
      return reply.code(400).send({ message: "a reason is required for every decision" });
    }

    if (
      body.decision === "approved" &&
      Date.now() > Date.parse(approval.createdAt) + config.approvalTtlMinutes * 60_000
    ) {
      database.createAudit({
        actorId: actor.id,
        action: "approval.expired",
        targetType: "approval",
        targetId: approval.id,
        details: { createdAt: approval.createdAt, ttlMinutes: config.approvalTtlMinutes },
      });
      return reply.code(409).send({
        message: "approval expired; create and review a fresh execution plan",
        expiresAt: new Date(Date.parse(approval.createdAt) + config.approvalTtlMinutes * 60_000).toISOString(),
      });
    }

    const updatedApproval = database.decideApproval(approvalId, {
      status: body.decision,
      decidedBy: actor.id,
      reason: body.reason || null
    });

    const job = database.getJob(approval.jobId);
    if (!job) {
      return reply.code(500).send({ message: "approval job not found" });
    }

    database.createAudit({
      actorId: actor.id,
      action: "approval.decided",
      targetType: "approval",
      targetId: updatedApproval.id,
      details: {
        decision: updatedApproval.status,
        jobId: updatedApproval.jobId,
        planHash: job.subjectId && job.kind === "execution.plan" ? database.getExecutionPlan(job.subjectId)?.planHash || null : null
      }
    });

    if (job.kind === "execution.plan") {
      const plan = job.subjectId ? database.getExecutionPlan(job.subjectId) : null;
      if (!plan) {
        return reply.code(500).send({ message: "execution plan not found" });
      }

      if (body.decision === "approved") {
        const recomputedHash = recomputePlanHash(plan);
        if (recomputedHash !== plan.planHash) {
          const blockedPlan = database.updateExecutionPlan(plan.id, {
            status: "blocked",
            preExecutionHook: review(
              null,
              "blocked",
              "Pre-exec hook detected a plan hash mismatch and refused to dispatch the approved action.",
              {
                expectedPlanHash: recomputedHash,
                planHash: plan.planHash
              }
            )
          });
          const blockedJob = database.updateJob(job.id, {
            status: "failed",
            approvalId: updatedApproval.id,
            completedAt: new Date().toISOString(),
            output: {
              ...planJobOutput(blockedPlan, "Execution plan integrity check failed before dispatch."),
              approvalDecision: "approved",
              integrityError: "plan hash mismatch"
            }
          });

          return reply.code(409).send({
            message: "plan integrity check failed",
            approval: updatedApproval,
            plan: blockedPlan,
            job: blockedJob
          });
        }

        if (plan.targetType === "runbook") {
          const runbook = findRunbook(plan.targetId);
          if (!runbook) {
            return reply.code(500).send({ message: "runbook not found for approved plan" });
          }

          const approvedRunbookVersionHash =
            typeof plan.normalizedInput.runbookVersionHash === "string" ? plan.normalizedInput.runbookVersionHash : null;
          const currentRunbookVersionHash = computeRunbookVersionHash(runbook);
          if (!approvedRunbookVersionHash || approvedRunbookVersionHash !== currentRunbookVersionHash) {
            const blockedPlan = database.updateExecutionPlan(plan.id, {
              status: "blocked",
              preExecutionHook: review(
                null,
                "blocked",
                "Pre-exec hook detected a reviewed runbook version mismatch and refused to dispatch the approved action.",
                {
                  approvedRunbookVersionHash,
                  currentRunbookVersionHash
                }
              )
            });
            const blockedJob = database.updateJob(job.id, {
              status: "failed",
              approvalId: updatedApproval.id,
              completedAt: new Date().toISOString(),
              output: {
                ...planJobOutput(blockedPlan, "Execution plan runbook integrity check failed before dispatch."),
                approvalDecision: "approved",
                integrityError: "runbook version hash mismatch",
                approvedRunbookVersionHash,
                currentRunbookVersionHash
              }
            });

            return reply.code(409).send({
              message: "runbook integrity check failed",
              approval: updatedApproval,
              plan: blockedPlan,
              job: blockedJob
            });
          }

          const executed = executeRunbookPlan(
            database.updateExecutionPlan(plan.id, {
              approvalId: updatedApproval.id,
              preExecutionHook: review(
                null,
                "passed",
                "Pre-exec hook revalidated the exact approved plan hash immediately before dispatch.",
                { planHash: plan.planHash }
              )
            }),
            actor,
            runbook
          );
          const planJob = database.updateJob(job.id, {
            status: "completed",
            approvalId: updatedApproval.id,
            completedAt: new Date().toISOString(),
            output: {
              ...planJobOutput(executed.plan, "Execution plan approved and dispatched into the host tmux executor."),
              approvalDecision: "approved",
              executedJobId: executed.job.id
            }
          });

          return { approval: updatedApproval, plan: executed.plan, job: executed.job, planJob };
        }

        const agent = findAgent(plan.targetId, config.plannerRuntime);
        if (!agent) {
          return reply.code(500).send({ message: "agent not found for approved plan" });
        }

        const approvedAgentManifestDigest =
          typeof plan.normalizedInput.agentManifestDigest === "string" ? plan.normalizedInput.agentManifestDigest : null;
        const currentAgentManifestDigest = computeAgentManifestDigest(agent);
        if (!approvedAgentManifestDigest || approvedAgentManifestDigest !== currentAgentManifestDigest) {
          const blockedPlan = database.updateExecutionPlan(plan.id, {
            status: "blocked",
            preExecutionHook: review(
              null,
              "blocked",
              "Pre-exec hook detected an agent manifest mismatch and refused to dispatch the approved launch.",
              {
                approvedAgentManifestDigest,
                currentAgentManifestDigest
              }
            )
          });
          const blockedJob = database.updateJob(job.id, {
            status: "failed",
            approvalId: updatedApproval.id,
            completedAt: new Date().toISOString(),
            output: {
              ...planJobOutput(blockedPlan, "Execution plan agent integrity check failed before dispatch."),
              approvalDecision: "approved",
              integrityError: "agent manifest digest mismatch",
              approvedAgentManifestDigest,
              currentAgentManifestDigest
            }
          });

          return reply.code(409).send({
            message: "agent integrity check failed",
            approval: updatedApproval,
            plan: blockedPlan,
            job: blockedJob
          });
        }

        const executed = executeAgentPlan(
          database.updateExecutionPlan(plan.id, {
            approvalId: updatedApproval.id,
            preExecutionHook: review(
              null,
              "passed",
              "Pre-exec hook revalidated the exact approved plan hash immediately before dispatch.",
              { planHash: plan.planHash }
            )
          }),
          actor,
          agent
        );
        const planJob = database.updateJob(job.id, {
          status: "completed",
          approvalId: updatedApproval.id,
          completedAt: new Date().toISOString(),
          output: {
            ...planJobOutput(executed.plan, "Execution plan approved and dispatched."),
            approvalDecision: "approved",
            executedJobId: executed.job.id
          }
        });

        return { approval: updatedApproval, plan: executed.plan, job: executed.job, planJob };
      }

      const rejectedPlan = database.updateExecutionPlan(plan.id, {
        status: "rejected",
        approvalId: updatedApproval.id,
        postExecutionHook: review(
          null,
          "blocked",
          "Post-exec hook recorded a human rejection before any bounded executor was allowed to run.",
          { approvalId: updatedApproval.id }
        )
      });
      const rejectedJob = database.updateJob(job.id, {
        status: "rejected",
        approvalId: updatedApproval.id,
        completedAt: new Date().toISOString(),
        output: {
          ...planJobOutput(rejectedPlan, "Execution plan rejected before dispatch."),
          approvalDecision: "rejected"
        }
      });

      return { approval: updatedApproval, plan: rejectedPlan, job: rejectedJob };
    }

    let updatedJob;
    if (body.decision === "approved") {
      updatedJob = database.updateJob(job.id, {
        status: "completed",
        approvalId: updatedApproval.id,
        completedAt: new Date().toISOString(),
        output: {
          ...(job.output || {}),
          summary: "Execution was approved and dispatched.",
          approvalDecision: "approved"
        }
      });
    } else {
      updatedJob = database.updateJob(job.id, {
        status: "rejected",
        approvalId: updatedApproval.id,
        completedAt: new Date().toISOString(),
        output: {
          ...(job.output || {}),
          approvalDecision: "rejected",
          summary: "Execution was rejected before any host-facing action could run."
        }
      });
    }

    if (updatedJob.sessionId) {
      database.recordSessionActivity(updatedJob.sessionId);
    }

    return { approval: updatedApproval, job: updatedJob };
  });

  // ── Wartet auf dich ────────────────────────────────────────────────────
  // Die Startseite: alles, was Jochen entscheiden muss, als Karten. Liest nur;
  // entschieden wird über die bestehenden Wege. James kann dieselbe Liste mit
  // dem Scope "GET /api/inbox" lesen (doc/setup/wartet-auf-dich.md).
  app.get("/api/inbox", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    const now = Date.now();
    const webUrl = config.webUrl ?? null;
    const cards: InboxCard[] = [];
    // Ein Nicht-Admin (auch James' Token) sieht nur Jobs seines eigenen Kontos.
    const visible = (jobId: string | null) => actor.role === "admin" || (jobId !== null && database.getJobOwnerId(jobId) === actor.id);
    for (const job of database.listJobsByStatus("hermes-change", "blocked_user_approval")) {
      if (!visible(job.id)) continue;
      cards.push(hermesJobCard(job, now, webUrl, REACTIVATION_MAX_AGE_HOURS, decisionCardsEnabled));
      // A job that waits without a card (blocked before this version, or the
      // process restarted while the explainer ran) gets one in the background.
      if (decisionCardsEnabled && !cards[cards.length - 1].decision) void explainForOperator(job.id);
    }
    for (const approval of database.listApprovalsForActor(actor.id, "pending")) {
      cards.push(approvalCard(approval, database.getJob(approval.jobId), config.approvalTtlMinutes, now, webUrl));
    }
    const retention = await borgRetention.view();
    const anomaly = retention.report?.state.status === "angehalten" ? retention.report.state.anomaly : null;
    // Nach der Freigabe bleibt der Dienst bis zum Ende seines Laufs "angehalten",
    // trägt aber die Freigabe für genau diese Anomalie: dann wartet nichts mehr.
    const approvedAlready = anomaly !== null && retention.report?.state.approval?.anomalyId === anomaly.id;
    if (anomaly && !approvedAlready && !database.hasAudit("borg.retention.anomaly_kept", anomaly.id)) {
      cards.push(retentionAnomalyCard(anomaly, now, webUrl));
    }
    const borg = await borgStatus.measure({ waitMs: 0 });
    let disk: { path: string; freeBytes: number; totalBytes: number } | null = null;
    try {
      const stats = await statfs("/");
      disk = { path: "/", freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize };
    } catch {
      disk = null;
    }
    const reorders = database.listAuditsSince("hermes.change.reorder_requested", new Date(now - 24 * 3_600_000).toISOString())
      .filter((audit) => visible(audit.targetId))
      .map((audit) => ({ jobId: audit.targetId, requestedAt: audit.createdAt, intent: String(audit.details.intent ?? ""), note: audit.details.note ?? null }));
    // Host runs whose uninterruptible step runs past its limit ("overrun") or
    // past the hard cap ("operator"): nothing to decide, but the operator must
    // know — the step is never ended. James forwards these. A finished run
    // keeps only an operator-level attention of its result (hostRunFinalAttention),
    // listed for seven days like reviewFindings.
    const attention = (["running", "completed", "failed_execution", "failed_verification"] as const)
      .flatMap((status) => database.listJobsByStatus("hermes-change", status))
      .filter((job) => job.status === "running" || Date.parse(job.updatedAt) >= now - 7 * 24 * 3_600_000)
      .filter((job) => visible(job.id) && job.output?.hostRunAttention && typeof job.output.hostRunAttention === "object")
      .map((job) => ({ jobId: job.id, intent: String((job.output?.explanation as Record<string, unknown> | undefined)?.intent ?? ""), ...(job.output?.hostRunAttention as Record<string, unknown>) }));
    // A real review finding over a plan that was blocked anyway (prerequisite
    // or policy): nothing to approve — an approval never lifts that block —
    // but the operator must know, and a revised plan whose new review passes
    // must not bury it. Listed for seven days; James forwards it. A job James
    // withdrew keeps its finding listed: withdrawing must not hide it either.
    // A review that only reported (second review verified, 4b) is listed the
    // same way, whatever became of the job: it did not stop, so this is where
    // the operator learns of it.
    const blockedAnyway = new Set<string>(["blocked_prerequisite", "blocked_policy", "withdrawn"]);
    const reviewFindings = ([
      "blocked_prerequisite", "blocked_policy", "withdrawn", "pending", "pending_approval", "running", "completed", "blocked_user_approval",
      "blocked_runner_busy", "blocked_plan_review", "failed_execution", "failed_verification", "rollback_completed", "rejected", "failed",
    ] as const)
      .flatMap((status) => database.listJobsByStatus("hermes-change", status))
      .filter((job) => visible(job.id) && Date.parse(job.updatedAt) >= now - 7 * 24 * 3_600_000)
      .flatMap((job) => {
        const review = job.output?.updateReview as Record<string, unknown> | undefined;
        const reported = review?.reported === true;
        if (!review || !(reported || (review.result === "finding" && blockedAnyway.has(job.status)))) return [];
        const findings = Array.isArray(review.findings) ? review.findings as Array<Record<string, unknown>> : [];
        return [{
          jobId: job.id, status: job.status, at: job.updatedAt, ...(reported ? { reported: true, result: String(review.result ?? "") } : {}),
          intent: String((job.output?.explanation as Record<string, unknown> | undefined)?.intent ?? ""),
          findings: findings.filter((finding) => !/^UNVERIFIABLE\b/.test(String(finding.guarantee ?? "")))
            .map((finding) => ({ title: String(finding.title ?? ""), guarantee: String(finding.guarantee ?? ""), file: String(finding.file ?? "") })),
        }];
      });
    return {
      generatedAt: new Date(now).toISOString(),
      cards: sortCards(cards),
      reorders,
      attention,
      reviewFindings,
      status: {
        lastRuns: database.listRecentJobs("hermes-change", 20).filter((job) => visible(job.id)).slice(0, 3).map((job) => ({ id: job.id, status: job.status, at: job.updatedAt })),
        backup: borg.borg ? { lastRunEnd: borg.borg.lastRun.end, lastRunResult: borg.borg.lastRun.result, measuredAt: borg.measuredAt } : null,
        disk,
      },
    };
  });

  // Abgelaufener Envelope: statt Freigeben "Neu bestellen lassen". Der alte
  // Job wird geschlossen (nie wieder freigebbar), der Wunsch landet als Audit
  // und in GET /api/inbox unter `reorders` — dort holt James ihn ab und bestellt
  // dieselbe Absicht neu. Nur Jochens Sitzung, nie ein Automation-Token.
  app.post("/api/inbox/jobs/:jobId/reorder", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    if (actor.role === "automation") return reply.code(403).send({ message: "only the operator's session can ask for a re-order" });
    const { jobId } = request.params as { jobId: string };
    const job = actor.role === "admin" ? database.getJob(jobId) : database.getJobForActor(jobId, actor.id);
    if (!job) return reply.code(404).send({ message: "job not found" });
    // Neu bestellen geht, solange der Job wartet und sein Envelope abgelaufen ist —
    // oder wenn eine Freigabe knapp zu spät kam und die Route ihn deshalb schon
    // geschlossen hat (blocked_policy mit "execution envelope expired").
    const closedAsExpired = job.status === "blocked_policy" && !job.output?.reorder
      && Array.isArray(job.output?.envelopeErrors) && (job.output.envelopeErrors as unknown[]).includes("execution envelope expired");
    if (job.subjectId !== "hermes-change" || (job.status !== "blocked_user_approval" && !closedAsExpired)) {
      return reply.code(409).send({ message: "job is not awaiting operator approval" });
    }
    const card = hermesJobCard(job, Date.now(), null);
    if (!closedAsExpired && !card.expired) return reply.code(409).send({ message: "the execution envelope is still valid; approve or reject it" });
    const body = (request.body || {}) as { note?: unknown };
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;
    const intent = String((job.output?.explanation as Record<string, unknown> | undefined)?.intent || "Hermes change");
    const closed = updateHermesJob(job.id, "blocked_policy", explanation({
      phase: "finished", intent,
      reason: "The approval window expired; the operator asked James to submit this change again.",
      neededToContinue: ["James submits a new change job for the same trusted intent; this job is never approved."],
      recommendedAction: "Submit a new change job for the same trusted intent.",
    }), { ...job.output, reorder: { requestedAt: new Date().toISOString(), actorId: actor.id, note } });
    database.createAudit({ actorId: actor.id, action: "hermes.change.reorder_requested", targetType: "job", targetId: job.id, details: { intent, note } });
    return { job: closed };
  });

  // Anomalie des Aufräum-Dienstes ablehnen = angehalten lassen. Am Dienst
  // ändert das nichts; die Karte verschwindet, der Zustand bleibt sichtbar.
  app.post("/api/inbox/retention/:anomalyId/keep", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) return;
    if (actor.role !== "admin") return reply.code(403).send({ message: "only Jochen's cockpit session decides about the retention service" });
    const { anomalyId } = request.params as { anomalyId: string };
    if (!/^[a-f0-9]{16}$/.test(anomalyId)) return reply.code(400).send({ message: "anomalyId must name the anomaly shown in the cockpit" });
    const body = (request.body || {}) as { reason?: unknown };
    if (typeof body.reason !== "string" || !body.reason.trim()) return reply.code(400).send({ message: "a reason is required for every decision" });
    database.createAudit({ actorId: actor.id, action: "borg.retention.anomaly_kept", targetType: "borg-retention", targetId: anomalyId, details: { reason: body.reason.trim().slice(0, 500) } });
    return { ok: true };
  });

  app.get("/api/agents", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return { agents };
  });

  app.post("/api/agents/:agentId/launch", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }
    if (config.agentBrokerSocket) {
      return reply.code(410).send({
        message: "legacy local agent launch is disabled under identity isolation; use the durable Hermes endpoints",
      });
    }

    const { agentId } = request.params as { agentId: string };
    const agent = findAgent(agentId, config.plannerRuntime);
    if (!agent) {
      return reply.code(404).send({ message: "agent not found" });
    }

    const body = (request.body || {}) as { sessionId?: string; prompt?: string };
    if (!body.sessionId) {
      return reply.code(400).send({ message: "sessionId is required" });
    }

    const session = database.getSessionRuntimeTargetForActor(body.sessionId, actor.id);
    if (!session) {
      return reply.code(404).send({ message: "session not found" });
    }

    const plan = createAgentPlan(actor, agent, session.id, body.prompt);

    database.createAudit({
      actorId: actor.id,
      action: "execution.plan.created",
      targetType: "execution-plan",
      targetId: plan.id,
      details: {
        targetType: plan.targetType,
        targetId: plan.targetId,
        sessionId: session.id,
        riskClass: plan.riskClass,
        checkpointContractDigest:
          typeof plan.normalizedInput.checkpointContractDigest === "string"
            ? plan.normalizedInput.checkpointContractDigest
            : null,
        checkpointCount: parseCheckpointContractValue(plan.normalizedInput.checkpointContract).length
      }
    });

    if (agent.requiresApproval) {
      return reply.code(202).send(createPendingApprovalForPlan(plan, actor, createAgentApprovalReason(agent)));
    }

    const executed = executeAgentPlan(plan, actor, agent);
    return reply.code(201).send(executed);
  });

  app.post("/api/jobs/:jobId/checkpoints/:checkpointId/advance", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { jobId, checkpointId } = request.params as { jobId: string; checkpointId: string };
    const job = database.getJob(jobId);
    if (!job || !job.sessionId) {
      return reply.code(404).send({ message: "job not found" });
    }

    const session = database.getSessionByIdForActor(job.sessionId, actor.id);
    if (!session) {
      return reply.code(404).send({ message: "job not found" });
    }

    if (job.kind !== "agent") {
      return reply.code(400).send({ message: "checkpoint advancement is only available for agent jobs" });
    }

    const checkpoints = parseCheckpointStateValue(job.output?.checkpoints);
    if (checkpoints.length === 0) {
      return reply.code(400).send({ message: "job does not expose structured checkpoints" });
    }

    const activeCheckpointId = typeof job.output?.activeCheckpointId === "string" ? job.output.activeCheckpointId : null;
    if (activeCheckpointId !== checkpointId) {
      return reply.code(409).send({ message: "checkpoint is not awaiting operator review" });
    }

    const advancedCheckpointState = advanceCheckpointState(checkpoints, checkpointId);
    if (!advancedCheckpointState) {
      return reply.code(409).send({ message: "checkpoint is not awaiting operator review" });
    }

    const agentName =
      (job.subjectId ? findAgent(job.subjectId, config.plannerRuntime)?.name : null) || "Agent";
    const nextCheckpoint = advancedCheckpointState.checkpoints.find(
      (checkpoint) => checkpoint.id === advancedCheckpointState.activeCheckpointId
    );

    const updatedJob = database.updateJob(job.id, {
      status: job.status,
      output: {
        ...(job.output || {}),
        summary: nextCheckpoint
          ? `${agentName} is waiting at checkpoint ${nextCheckpoint.label}.`
          : `${agentName} completed all structured checkpoints and is waiting for a bounded follow-up or session closeout.`,
        checkpoints: advancedCheckpointState.checkpoints,
        activeCheckpointId: advancedCheckpointState.activeCheckpointId,
        lastCompletedCheckpointId: checkpointId,
        lastCompletedCheckpointLabel: advancedCheckpointState.completedCheckpointLabel
      },
      completedAt: job.completedAt
    });

    database.recordSessionActivity(session.id);
    database.createAudit({
      actorId: actor.id,
      action: "agent.checkpoint.advanced",
      targetType: "job",
      targetId: job.id,
      details: {
        jobId: job.id,
        planId: typeof job.output?.planId === "string" ? job.output.planId : null,
        checkpointId,
        completedCheckpointLabel: advancedCheckpointState.completedCheckpointLabel,
        nextCheckpointId: advancedCheckpointState.activeCheckpointId,
        checkpointContractDigest:
          typeof job.output?.checkpointContractDigest === "string" ? job.output.checkpointContractDigest : null
      }
    });

    return { job: updatedJob };
  });

  app.get("/api/audits", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    const { limit } = (request.query || {}) as { limit?: string };
    return { audits: database.listAuditsForActor(actor.id, Number(limit || "50")) };
  });

  app.get("/api/dashboard", async (request, reply) => {
    const actor = await requireActor(request, reply, database);
    if (!actor) {
      return;
    }

    return {
      user: actor,
      sessions: database.listSessionsForActor(actor.id),
      runbooks: RUNBOOKS,
      schedules: database.listScheduledRunbooksForActor(actor.id),
      scripts,
      agents,
      approvals: database.listApprovalsForActor(actor.id, "pending"),
      audits: database.listAuditsForActor(actor.id, 20)
    };
  });

  // A job whose host run was requested is followed across a restart, not planned again.
  function followsHostRun(job: JobRecord): boolean {
    return typeof job.output?.hostRunStartedAt === "string" || typeof job.output?.hostRunRequestedAt === "string";
  }

  // Running Hermes jobs a restart would interrupt, counted by phase. A job
  // following a host run is left out: the run goes on in its own unit and the
  // restarted API follows it. The self-update activation waits for zero.
  function interruptibleJobs(): { active: number; phases: Record<string, number> } {
    const phases: Record<string, number> = {};
    let active = 0;
    for (const job of [...database.listRunningJobs("hermes-change"), ...database.listRunningJobs("hermes-research")]) {
      if (followsHostRun(job)) continue;
      const phase = String((job.output?.explanation as Record<string, unknown> | undefined)?.phase || "unknown");
      phases[phase] = (phases[phase] ?? 0) + 1;
      active += 1;
    }
    return { active, phases };
  }

  // A reboot step (and any restart of the API) ends the promise that was
  // following a host run. The run itself goes on in its own unit and reports
  // through host.status; these watchers take over from the job record and
  // finish the job the same way the original request would have.
  // Starb die API, während ein Start angefragt, aber nicht bestätigt war
  // (nur hostRunRequestedAt), kann der Helfer ihn auch abgewiesen haben — etwa
  // weil ein anderer Lauf den Host belegte (startHostRunWhenFree fragt im Takt
  // erneut). Kennt der Helfer den Lauf auch nach der Frist nicht, lief nichts:
  // false. Jede andere Antwort (der Lauf ist da, der Host antwortet nicht)
  // heißt: dem Lauf folgen wie bisher.
  async function requestedStartTookPlace(job: JobRecord): Promise<boolean> {
    const output = job.output || {};
    if (typeof output.hostRunStartedAt === "string") return true;
    const requestedAt = Date.parse(String(output.hostRunRequestedAt)) || Date.now();
    for (;;) {
      try {
        await hostRunStatus(job.id);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (Date.now() - requestedAt >= hostRunStartGraceMs) return !message.includes(`no host run ${job.id}`);
      }
      await new Promise((resolve) => setTimeout(resolve, hostRunPollMs));
    }
  }

  async function resumeHostRun(job: JobRecord): Promise<void> {
    if (!(await requestedStartTookPlace(job))) {
      // Nichts lief auf dem Host: Marken zurücknehmen und den Job wie einen
      // wartenden behandeln (neu planen oder ohne Breaker-Zählung beenden).
      const current = database.getJob(job.id);
      if (!current || current.status !== "running") return;
      const { executionStartedAt: _started, hostRunRequestedAt: _requested, ...rest } = current.output || {};
      const detail = (rest.explanation || {}) as Record<string, unknown>;
      const waiting = database.updateJob(job.id, { status: "running", output: { ...rest, explanation: {
        ...detail, phase: "waiting_for_host", reason: "The Cockpit restarted while it asked the host to start this run; the host never started it.",
      } } });
      database.createAudit({ actorId: null, action: "hermes.host_run.not_started", targetType: "job", targetId: job.id, details: {} });
      recoverInterruptedJob(waiting);
      return;
    }
    const output = job.output || {};
    const hostRun = output.hostRun as HostRunManifest | undefined;
    const intent = String((output.explanation as Record<string, unknown> | undefined)?.intent || "Hermes host run");
    const planText = typeof output.plan === "string" ? output.plan : "";
    const policy = output.policy as Record<string, unknown> | undefined;
    const completed = ["Planner proposal", "Doorkeeper review", "Policy evaluation", ...(output.approval ? ["Operator approval"] : []), "Host run"];
    try {
      if (!hostRun) throw new Error("the job has no host-run manifest to follow");
      const result = await awaitHostRun(job.id, hostRun, Date.parse(String(output.hostRunStartedAt ?? output.hostRunRequestedAt)) || Date.now());
      const ownerId = database.getJobOwnerId(job.id);
      const actor = ownerId ? database.getUserById(ownerId) : null;
      const session = job.sessionId && ownerId ? database.getSessionRuntimeTargetForActor(job.sessionId, ownerId) : null;
      const planner = findAgent("planner-agent", "opencode");
      const runnerSuccess = /STATUS:\s*success/i.test(result);
      const verification = runnerSuccess && actor && session && planner
        ? await runIndependentVerification(actor, session, planner, intent, planText, result, "", true, job.id)
        : runnerSuccess ? "VERIFICATION_STATUS: failed\nREASON: the verifier runtime is unavailable after the restart" : unreportedSuccess(result);
      const success = runnerSuccess && /VERIFICATION_STATUS:\s*passed/i.test(verification);
      updateHermesJob(job.id, success ? "completed" : "failed_verification", explanation({
        phase: "finished", intent,
        reason: success ? "Host run and verification completed (followed across a restart)." : `The host run finished without a verified success (followed across a restart): ${verificationReason(verification)}`,
        completed: [...completed, "Independent verification", "Result collection"],
        neededToContinue: success ? [] : ["Inspect the host-run result and its log; use the plan's rollback or the machine snapshot named there."],
        recommendedAction: success ? "No further action is required." : "Correct the reported issue or perform rollback.",
        rollbackAvailable: Boolean(policy?.rollbackAvailable),
      }), { ...output, result, verification, resumedAfterRestart: true });
    } catch (error) {
      updateHermesJob(job.id, "failed_execution", explanation({
        phase: "finished", intent, reason: error instanceof Error ? error.message : "Following the host run failed.",
        completed, neededToContinue: ["Read the run with host.status (or its log under /var/lib/wireguard-ops-cockpit/host-runs) before retrying."],
        recommendedAction: "Check the host run's state before submitting it again.",
      }), { ...output, resumedAfterRestart: true });
    }
  }

  // An API restart (a self-update activation, a crash, a reboot) ends every
  // promise that was carrying a job; the record alone would stay "running"
  // for ever. So at start-up every running Hermes job is taken up again or
  // ended with its reason, and the restart is noted on the job (restarts):
  //  - a started host run is followed (resumeHostRun);
  //  - a job still planning or under review — nothing has run on the host —
  //    is planned again from its recorded request, at most MAX_JOB_REPLANS
  //    times and only while its last progress is recent;
  //  - anything else may have run steps and is not repeated on its own.
  function recoverInterruptedJob(job: JobRecord): void {
    const output = job.output || {};
    const detail = (output.explanation || {}) as Partial<HermesExplanation>;
    const phase = String(detail.phase || "unknown");
    const request = output.request as ChangeRequest | undefined;
    const intent = String(detail.intent || request?.intent || "Hermes job");
    const restarts = Array.isArray(output.restarts) ? output.restarts as JobRestart[] : [];
    const replans = restarts.filter((entry) => entry.action === "replanned").length;
    const ownerId = database.getJobOwnerId(job.id);
    const actor = ownerId ? database.getUserById(ownerId) : null;
    const session = job.sessionId && ownerId ? database.getSessionRuntimeTargetForActor(job.sessionId, ownerId) : null;
    const planner = findAgent("planner-agent", "opencode");
    const age = Date.now() - Date.parse(job.updatedAt);
    const refusal = !REPLANNABLE_PHASES.has(phase) ? `it was in phase ${phase}, where steps may have run, so it is not repeated on its own`
      : typeof request?.intent !== "string" || !Array.isArray(request.evidence) ? "it has no recorded request to plan from"
      : replans >= MAX_JOB_REPLANS ? `it was already planned again ${replans} times`
      : !(age < REPLAN_WINDOW_MS) ? `its last progress is ${Math.round(age / 60_000)} min old`
      : !actor || !session || !planner ? "its owner, session or planner is no longer available"
      : null;
    const at = new Date().toISOString();
    if (refusal || !request || !actor || !session || !planner) {
      const reason = `The Cockpit restarted while this job was running; ${refusal}.`;
      // Not through updateHermesJob: a restart is not a failure of the change
      // runtime and must not count towards its circuit breaker.
      database.updateJob(job.id, {
        status: "failed_execution", completedAt: at,
        output: { ...output, restarts: [...restarts, { at, phase, action: "abandoned", reason: refusal ?? "" }], explanation: explanation({
          phase: "finished", intent, reason, completed: detail.completed || [], evidence: detail.evidence || [],
          neededToContinue: REPLANNABLE_PHASES.has(phase) ? ["Submit the request again."] : ["Read the job evidence and check the host's state before submitting the request again."],
          recommendedAction: "Check what the job reached, then submit it again if it is still needed.",
        }) },
      });
      database.createAudit({ actorId: null, action: "hermes.job.abandoned", targetType: "job", targetId: job.id, details: { phase, reason: refusal } });
      return;
    }
    const restart: JobRestart = { at, phase, action: "replanned", reason: `restart during ${phase}` };
    // Only the request and the restart record carry over: the old plan and its
    // reviews belong to the interrupted attempt.
    updateHermesJob(job.id, "running", explanation({
      phase: "queued", intent,
      reason: `The Cockpit restarted while the job was in phase ${phase}; nothing had run on the host, so it is planned again (${replans + 1} of at most ${MAX_JOB_REPLANS}).`,
    }), { request, restarts: [...restarts, restart] });
    database.createAudit({ actorId: null, action: "hermes.job.replanned", targetType: "job", targetId: job.id, details: { phase, attempt: replans + 1 } });
    if (job.subjectId === "hermes-research") void runResearchJob(job, actor, session, planner, request);
    else void runChangeJob(job, actor, session, request);
  }

  // The tmux server runs in the API's cgroup (KillMode=control-group), so an
  // API restart ends it and every session in it. That is intended: its windows
  // carry only the work of the process that ended (agents, runbooks), possibly
  // of the old code after a self-update, and the recovery below starts that
  // work again from the record — a surviving window would run beside it and
  // write the same agent log. What must not survive is the record saying
  // "active": every tmux-backed session is set to what tmux shows now. A later
  // launch into an ended session creates its tmux session again and revives it.
  // listSessions() throws when tmux fails for another reason than "no server";
  // then nothing is known about the sessions and no record is touched.
  if (tmux.backend === "tmux") {
    let liveNames: string[] | null = null;
    try {
      liveNames = tmux.listSessions();
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      database.createAudit({ actorId: null, action: "session.sync_skipped", targetType: "session", targetId: null, details: { reason: "tmux list-sessions failed at start-up; session status left unchanged", error: reason } });
    }
    const ended = liveNames ? database.syncTmuxSessionStatus(liveNames) : [];
    if (ended.length > 0) {
      database.createAudit({ actorId: null, action: "session.ended", targetType: "session", targetId: null, details: { reason: "tmux session missing at start-up", count: ended.length, sessionIds: ended } });
    }
  }

  for (const job of [...database.listRunningJobs("hermes-change"), ...database.listRunningJobs("hermes-research")]) {
    if (followsHostRun(job)) void resumeHostRun(job);
    else recoverInterruptedJob(job);
  }

  return app;
}
