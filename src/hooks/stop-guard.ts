import path from "node:path";
import {
  STOP_GUARD_DEDUPE_TTL_MS,
  STOP_GUARD_MAX_ENTRIES,
  STOP_GUARD_STATE_FILENAME,
} from "../shared/constants";
import type { StopGuardDedupeEntry, StopGuardState } from "../shared/types";
import {
  isPlainRecord,
  pruneBoundedEntries,
  readVersionedStateDoc,
  writeJsonAtomicSync,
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

function normalizeTerminationReason(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const upper = raw.trim().toUpperCase();
  if (upper.startsWith(TERMINATION_REASON_PREFIX)) {
    return upper.slice(TERMINATION_REASON_PREFIX.length);
  }
  return upper;
}

function isValidStopGuardEntries(entries: Record<string, unknown>): boolean {
  return Object.values(entries).every(
    (entry) =>
      isPlainRecord(entry) &&
      typeof entry.recordedAtMs === "number" &&
      Number.isFinite(entry.recordedAtMs) &&
      entry.recordedAtMs >= 0 &&
      typeof entry.terminationReason === "string" &&
      entry.terminationReason.length > 0,
  );
}

function readStopGuardStateSync(pluginDataDir: string): StopGuardState {
  const trimmedDir = pluginDataDir.trim();
  const empty: StopGuardState = {
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    entries: {},
  };
  if (trimmedDir.length === 0) {
    return empty;
  }

  const doc = readVersionedStateDoc(
    path.join(trimmedDir, STOP_GUARD_STATE_FILENAME),
    isValidStopGuardEntries,
  );
  return doc === null ? empty : (doc as unknown as StopGuardState);
}

function writeStopGuardStateSync(
  pluginDataDir: string,
  entries: Record<string, StopGuardDedupeEntry>,
  nowMs: number,
): void {
  const trimmedDir = pluginDataDir.trim();
  if (trimmedDir.length === 0) {
    return;
  }

  const prunedEntries = pruneBoundedEntries(
    entries,
    STOP_GUARD_MAX_ENTRIES,
    (entry) => entry.recordedAtMs,
    (entry) => nowMs - entry.recordedAtMs < STOP_GUARD_DEDUPE_TTL_MS,
  );

  const nextState: StopGuardState = {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    entries: prunedEntries,
  };
  writeJsonAtomicSync(path.join(trimmedDir, STOP_GUARD_STATE_FILENAME), nextState);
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
    const continuationActive = payload?.continuationActive ?? payload?.continuation_active;
    if (continuationActive === true) {
      return blockedStopResult("continuation_active");
    }

    const rawReason = payload?.terminationReason ?? payload?.termination_reason;
    const normalizedReason = normalizeTerminationReason(rawReason);
    if (normalizedReason !== "NO_TOOL_CALL") {
      return blockedStopResult("non_idle_termination");
    }

    const fullyIdle = payload?.fullyIdle ?? payload?.fully_idle;
    if (fullyIdle !== true) {
      return blockedStopResult("not_fully_idle");
    }

    const rawConvId = payload?.conversationId ?? payload?.conversation_id;
    const convId =
      typeof rawConvId === "string" && rawConvId.trim().length > 0 ? rawConvId.trim() : "unknown";
    const rawExecNum = payload?.executionNum ?? payload?.execution_num;
    const execNum =
      typeof rawExecNum === "number" && Number.isFinite(rawExecNum) && rawExecNum >= 0
        ? rawExecNum
        : undefined;
    const dedupeKey = `${convId}::${execNum ?? "na"}::${normalizedReason}`;

    const state = readStopGuardStateSync(pluginDataDir);
    const existing = state.entries[dedupeKey];
    if (existing !== undefined && nowMs - existing.recordedAtMs < STOP_GUARD_DEDUPE_TTL_MS) {
      return blockedStopResult("idempotency_dedupe", dedupeKey);
    }

    const nextEntries: Record<string, StopGuardDedupeEntry> = { ...state.entries };
    const newEntry: StopGuardDedupeEntry = {
      recordedAtMs: nowMs,
      terminationReason: normalizedReason,
    };
    if (execNum !== undefined) {
      newEntry.executionNum = execNum;
    }
    nextEntries[dedupeKey] = newEntry;
    writeStopGuardStateSync(pluginDataDir, nextEntries, nowMs);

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
