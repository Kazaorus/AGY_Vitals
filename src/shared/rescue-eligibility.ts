import { AUTO_ESCALATE_GRACE_DEADLOCK_MS, AUTO_ESCALATE_GRACE_TERMINAL_MS } from "./constants";
import { getEffectiveHealthState } from "./lineage";
import type {
  EscalationSeverityLevel,
  ProcessTreeDigest,
  RescueGuardCode,
  TelemetryTask,
} from "./types";

const MIN_KILLABLE_PID = 5;

export interface TaskKillEligibilityResult {
  eligible: boolean;
  targetPids: number[];
  reason?: RescueGuardCode;
}

/**
 * Collects deduplicated killable OS PIDs (>= 5) from a ProcessTreeDigest,
 * combining rootPid (if present) and all orphanPids in deterministic order.
 */
export function collectKillTargetPids(processTree: ProcessTreeDigest | undefined): number[] {
  if (!processTree) {
    return [];
  }
  const seen = new Set<number>();
  const pids: number[] = [];

  const pushIfKillable = (pid: number | undefined): void => {
    if (
      typeof pid === "number" &&
      Number.isInteger(pid) &&
      pid >= MIN_KILLABLE_PID &&
      !seen.has(pid)
    ) {
      seen.add(pid);
      pids.push(pid);
    }
  };

  pushIfKillable(processTree.rootPid);
  for (const orphanPid of processTree.orphanPids) {
    pushIfKillable(orphanPid);
  }
  return pids;
}

/**
 * Shared D-01 kill eligibility gate used identically by UI button visibility
 * and server-side Guard 2 validation.
 * Only SUSPECTED_DEADLOCK or ZOMBIE_STALE with high/medium probeConfidence
 * and at least one killable PID (rootPid or orphanPids) are eligible.
 */
export function isTaskKillEligible(task: TelemetryTask): TaskKillEligibilityResult {
  const healthState = getEffectiveHealthState(task);
  if (healthState !== "SUSPECTED_DEADLOCK" && healthState !== "ZOMBIE_STALE") {
    return {
      eligible: false,
      targetPids: [],
      reason: "GUARD_INELIGIBLE_STATE",
    };
  }

  const confidence = task.health?.probeConfidence ?? "none";
  if (confidence !== "high" && confidence !== "medium") {
    return {
      eligible: false,
      targetPids: [],
      reason: "GUARD_LOW_CONFIDENCE",
    };
  }

  const targetPids = collectKillTargetPids(task.health?.processTree);
  if (targetPids.length === 0) {
    return {
      eligible: false,
      targetPids: [],
      reason: "GUARD_INVALID_PID",
    };
  }

  return {
    eligible: true,
    targetPids,
  };
}

/**
 * Shared D-14 Auto-Escalate whitelist gate.
 * Allowed:
 * - SUSPECTED_DEADLOCK with high or medium probeConfidence
 * - ZOMBIE_STALE
 * - DONE or FAILED with wakeupNeeded === true
 * Strictly excluded: ACTIVE, SILENT_COMPUTING, NEEDS_APPROVAL, low/none deadlock guesses.
 */
export function isTaskAutoEscalateEligible(task: TelemetryTask): boolean {
  const healthState = getEffectiveHealthState(task);
  if (
    healthState === "NEEDS_APPROVAL" ||
    task.isApprovalPending === true ||
    healthState === "ACTIVE" ||
    healthState === "SILENT_COMPUTING"
  ) {
    return false;
  }

  if (healthState === "SUSPECTED_DEADLOCK") {
    if (task.health?.opaqueTimeoutOnly === true) {
      return false;
    }
    const confidence = task.health?.probeConfidence ?? "none";
    return confidence === "high" || confidence === "medium";
  }

  if (healthState === "ZOMBIE_STALE") {
    return true;
  }

  if (healthState === "DONE" || healthState === "FAILED") {
    return task.health?.wakeupNeeded === true;
  }

  return false;
}

/**
 * Maps an escalation-eligible task to a numeric severity level used to allow
 * severity worsening to break per-task cooldowns:
 * 1 = silent terminal wakeup (DONE/FAILED)
 * 2 = ZOMBIE_STALE
 * 3 = SUSPECTED_DEADLOCK
 */
export function getEscalationSeverityLevel(task: TelemetryTask): EscalationSeverityLevel {
  const healthState = getEffectiveHealthState(task);
  if (healthState === "SUSPECTED_DEADLOCK") {
    return 3;
  }
  if (healthState === "ZOMBIE_STALE") {
    return 2;
  }
  return 1;
}

/**
 * Returns the D-15 confirmation grace period before offering Auto-Escalate:
 * 30s for SUSPECTED_DEADLOCK / ZOMBIE_STALE, 20s for silent DONE / FAILED wakeup.
 */
export function getEscalationGraceMs(task: TelemetryTask): number {
  const healthState = getEffectiveHealthState(task);
  if (healthState === "SUSPECTED_DEADLOCK" || healthState === "ZOMBIE_STALE") {
    return AUTO_ESCALATE_GRACE_DEADLOCK_MS;
  }
  return AUTO_ESCALATE_GRACE_TERMINAL_MS;
}

/**
 * Computes a deterministic incident fingerprint so 0-cooldown / unlimited mode
 * never re-fires on identical 2.5s poll snapshots, while immediately allowing
 * re-evaluation when health state, root cause, PIDs, or log progress changes.
 */
export function computeEscalationIncidentFingerprint(task: TelemetryTask): string {
  const healthState = getEffectiveHealthState(task);
  const rootCause = task.health?.rootCause ?? "none";
  const wakeupReason = task.health?.wakeupReason ?? "none";
  const rootPid = task.health?.processTree?.rootPid ?? "none";
  const orphanPids = [...(task.health?.processTree?.orphanPids ?? [])]
    .sort((a, b) => a - b)
    .join(",");
  const logBytesBucket = Math.max(0, Math.floor(task.logBytes));
  return `${healthState}:${rootCause}:${wakeupReason}:${rootPid}:${orphanPids}:${logBytesBucket}`;
}
