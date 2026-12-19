export type UserRole = "admin" | "automation";
export type TmuxBackend = "tmux" | "disabled";
// "ended": the session's tmux session is gone (finished job, API restart).
// The record stays (jobs refer to it); the next launch into it revives it.
export type SessionStatus = "active" | "ended";
export type JobKind = "session.ensure" | "execution.plan" | "runbook" | "agent";
export type JobStatus =
  | "pending"
  | "pending_approval"
  | "running"
  | "completed"
  | "blocked_user_approval"
  | "blocked_policy"
  | "blocked_prerequisite"
  // Der Host war mit einem anderen Lauf belegt, bis das Freigabefenster ablief;
  // auf dem Host lief nichts. Wiederholbar, zählt nicht zum Circuit Breaker.
  | "blocked_runner_busy"
  // Wartet auf die Abstimmung des Bestellers über die Plan-Vorschau
  // (COCKPIT_PLAN_REVIEW, Karte t_24e34c29); keine Freigabe, auf dem Host lief nichts.
  | "blocked_plan_review"
  | "failed_execution"
  | "failed_verification"
  | "rollback_completed"
  | "rejected"
  // Vom Besteller (James) zurückgezogen, bevor auf dem Host etwas lief.
  | "withdrawn"
  | "failed";
export type ApprovalStatus = "pending" | "approved" | "rejected";
export type PlanTargetType = "runbook" | "agent";
export type PlanStatus = "blocked" | "pending_approval" | "ready" | "executed" | "rejected";
export type ExecutionRiskClass = "low" | "moderate" | "high";
export type PlanReviewVerdict = "pending" | "passed" | "blocked" | "approval_required" | "not_run";

export interface UserSummary {
  id: string;
  username: string;
  role: UserRole;
}

export interface TerminalBridge {
  terminalUrl: string | null;
  status: "configured" | "pending_integration";
  note: string;
}

export interface CockpitSession {
  id: string;
  name: string;
  status: SessionStatus;
  tmuxSessionName: string;
  tmuxBackend: TmuxBackend;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  terminal: TerminalBridge;
}

export interface JobRecord {
  id: string;
  sessionId: string | null;
  kind: JobKind;
  subjectId: string | null;
  status: JobStatus;
  requiresApproval: boolean;
  approvalId: string | null;
  output: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ApprovalRecord {
  id: string;
  jobId: string;
  status: ApprovalStatus;
  requestedBy: string;
  decidedBy: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface AuditRecord {
  id: string;
  actorId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ExecutionReview {
  actorId: string | null;
  verdict: PlanReviewVerdict;
  summary: string;
  details: Record<string, unknown>;
}

export interface ExecutionPlan {
  id: string;
  sessionId: string | null;
  targetType: PlanTargetType;
  targetId: string;
  requestedBy: string;
  status: PlanStatus;
  riskClass: ExecutionRiskClass;
  requiresApproval: boolean;
  approvalId: string | null;
  executedJobId: string | null;
  planHash: string;
  planSummary: string;
  normalizedInput: Record<string, unknown>;
  plannerReview: ExecutionReview;
  safetyReview: ExecutionReview;
  policyReview: ExecutionReview;
  preExecutionHook: ExecutionReview;
  runtimeHook: ExecutionReview;
  postExecutionHook: ExecutionReview;
  createdAt: string;
  updatedAt: string;
}

export type ExecutionCheckpointKind = "analysis" | "operator-checkpoint" | "runbook" | "verify";
export type ExecutionCheckpointStatus = "planned" | "awaiting_operator" | "completed";

export interface ExecutionCheckpointDefinition {
  id: string;
  label: string;
  description: string;
  kind: ExecutionCheckpointKind;
  runbookId?: string;
}

export interface ExecutionCheckpointState extends ExecutionCheckpointDefinition {
  status: ExecutionCheckpointStatus;
}

export type RunbookWorkflowStepKind = "runbook" | "agent" | "approval" | "verify" | "operator-checkpoint";

export interface RunbookWorkflowStep {
  id: string;
  label: string;
  description: string;
  kind: RunbookWorkflowStepKind;
  runbookId?: string;
  agentId?: string;
  approvalHint?: string;
}

export interface RunbookDefinition {
  id: string;
  name: string;
  summary: string;
  requiresSession: boolean;
  requiresApproval: boolean;
  integration: "placeholder" | "host-tmux";
  privilegedHelperRequested: boolean;
  reviewStatus: "allowlisted";
  scriptIds: string[];
  workflowSteps: RunbookWorkflowStep[];
}

export interface ScriptDefinition {
  id: string;
  name: string;
  summary: string;
  integration: "host-tmux";
  privilegedHelperRequested: boolean;
  reviewStatus: "allowlisted";
  sourcePath: string;
}

export type ScheduledRunbookMode = "scheduled-plan-only" | "scheduled-auto";
export type ScheduledRunbookStatus = "draft" | "active" | "paused";
export type AgentSupervisionMode = "none" | "session-observed";
export type AgentExecutionAuthority = "advisory-only";

export interface ScheduledRunbook {
  id: string;
  ownerId: string;
  runbookId: string;
  sessionId: string;
  scheduleType: "weekly";
  weekday: number;
  timeUtc: string;
  timezone: string;
  requestedMode: ScheduledRunbookMode;
  effectiveMode: ScheduledRunbookMode;
  status: ScheduledRunbookStatus;
  runbookVersionHash: string;
  lastPlannedAt: string | null;
  lastRunAt: string | null;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentManifest {
  id: string;
  name: string;
  description: string;
  requiresApproval: boolean;
  privilegedHelperRequested: boolean;
  integration: "demo-local" | "control-plane" | "copilot-cli" | "opencode";
  supervisionMode: AgentSupervisionMode;
  executionAuthority: AgentExecutionAuthority;
  promptContractId: string;
  checkpointContractId: string | null;
  checkpointTemplate: ExecutionCheckpointDefinition[];
}

export interface SessionDetail {
  session: CockpitSession;
  plans: ExecutionPlan[];
  jobs: JobRecord[];
}
