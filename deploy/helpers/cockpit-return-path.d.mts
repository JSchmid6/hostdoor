// Typen zu cockpit-return-path.mjs (die API importiert die eine Quelle).
export interface ReturnPathRecord {
  lastRunEnd: string;
  lastRunResult: string;
  ageHours: number;
}
export type ReturnPathAge =
  | { ok: true; record: ReturnPathRecord; why?: undefined }
  | { ok: false; why: string; record?: ReturnPathRecord };
export type ReturnPathTarget = "lab0" | "box" | "unknown";
export declare function returnPathTarget(value: string | null | undefined): ReturnPathTarget;
export declare function returnPathTargetLabel(target: string | null | undefined): string;
export type NetExceptionKind = "emergency-shutdown" | "backup-repair";
export declare const RETURN_PATH_MAX_AGE_HOURS: 30;
export declare const BORG_ACTION_BIN: "/usr/local/sbin/cockpit-borg-action";
export declare function returnPathAge(lastRunEnd: string | null | undefined, lastRunResult: string | null | undefined, nowMs?: number): ReturnPathAge;
export declare function netException(manifest: {
  mutates?: boolean;
  steps: Array<{ run?: string; reboot?: boolean }>;
  checks: Array<{ run: string }>;
  rollback: unknown[];
}): { kind: NetExceptionKind; why: string } | null;
