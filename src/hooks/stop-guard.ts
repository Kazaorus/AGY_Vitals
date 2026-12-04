import {
  STOP_GUARD_DEDUPE_TTL_MS,
  STOP_GUARD_MAX_ENTRIES,
  STOP_GUARD_STATE_FILENAME,
} from "../shared/constants";
import type { StopGuardDedupeEntry } from "../shared/types";
import {
  isNonNegNum,
  isPlainRecord,
  readVersionedStateDoc,
  trimNonEmpty,
  writeVersionedStateDoc,
} from "./hook-utils";

export type StopGuardTrigger =
  | "continuation_active"
  | "non_idle_termination"
  | "not_fully_idle"
  | "idempotency_dedupe"
  | "none";

export interface StopGuardResult {
  allowedToProceed: boolean;
  guardTriggered: StopGuardTrigger;
  dedupeKey?: string;
  stdoutObj: Record<string, never>;
}

const TERMINATION_REASON_PREFIX = "EXECUTOR_TERMINATION_REASON_";

function isValidStopGuardEntries(entries: Record<string, unknown>): boolean {
  return Object.values(entries).every(
    (entry) =>
      isPlainRecord(entry) &&
      isNonNegNum(entry.recordedAtMs) &&
      typeof entry.terminationReason === "string" &&
      entry.terminationReason.length > 0,
  );
}

function blockedStopResult(guardTriggered: StopGuardTrigger, dedupeKey?: string): StopGuardResult {
  return dedupeKey === undefined
    ? { allowedToProceed: false, guardTriggered, stdoutObj: {} }
    : { allowedToProceed: false, guardTriggered, dedupeKey, stdoutObj: {} };
}

/**
 * Executes the Phase 4 Stop 4-guard circuit breaker in strict D-07 priority order:
 * 1) continuationActive, 2) non-idle terminationReason, 3) fullyIdle !== true, 4) persistent idempotency lock.
 * Phase 4 never forces continuation and always returns `stdoutObj: {}`.
 */
export function evaluateStopGuard(
  payload: Record<string, unknown> | null,
  pluginDataDir = "",
  nowMs = Date.now(),
): StopGuardResult {
  try {
    if ((payload?.continuationActive ?? payload?.continuation_active) === true) {
      return blockedStopResult("continuation_active");
    }

    const rawReason = payload?.terminationReason ?? payload?.termination_reason;
    const upper = typeof rawReason === "string" ? rawReason.trim().toUpperCase() : "";
    const normalizedReason = upper.startsWith(TERMINATION_REASON_PREFIX)
      ? upper.slice(TERMINATION_REASON_PREFIX.length)
      : upper;
    if (normalizedReason !== "NO_TOOL_CALL") {
      return blockedStopResult("non_idle_termination");
    }

    if ((payload?.fullyIdle ?? payload?.fully_idle) !== true) {
      return blockedStopResult("not_fully_idle");
    }

    const convId = trimNonEmpty(payload?.conversationId ?? payload?.conversation_id) ?? "unknown";
    const rawExecNum = payload?.executionNum ?? payload?.execution_num;
    const execNum = isNonNegNum(rawExecNum) ? rawExecNum : undefined;
    const dedupeKey = `${convId}::${execNum ?? "na"}::${normalizedReason}`;

    const state = readVersionedStateDoc(
      pluginDataDir,
      STOP_GUARD_STATE_FILENAME,
      isValidStopGuardEntries,
    );
    const existing = state.entries[dedupeKey] as StopGuardDedupeEntry | undefined;
    if (existing !== undefined && nowMs - existing.recordedAtMs < STOP_GUARD_DEDUPE_TTL_MS) {
      return blockedStopResult("idempotency_dedupe", dedupeKey);
    }

    const nextEntries = { ...state.entries } as Record<string, StopGuardDedupeEntry>;
    const newEntry: StopGuardDedupeEntry = {
      recordedAtMs: nowMs,
      terminationReason: normalizedReason,
    };
    if (execNum !== undefined) {
      newEntry.executionNum = execNum;
    }
    nextEntries[dedupeKey] = newEntry;
    writeVersionedStateDoc(
      pluginDataDir,
      STOP_GUARD_STATE_FILENAME,
      nextEntries,
      STOP_GUARD_MAX_ENTRIES,
      (entry) => entry.recordedAtMs,
      (entry) => nowMs - entry.recordedAtMs < STOP_GUARD_DEDUPE_TTL_MS,
      nowMs,
    );

    return {
      allowedToProceed: true,
      guardTriggered: "none",
      dedupeKey,
      stdoutObj: {},
    };
  } catch {
    return blockedStopResult("non_idle_termination");
  }
}
