import {
  ALERT_COOLDOWN_MS,
  ALERT_STATE_FILENAME,
  ALERT_STATE_MAX_ENTRIES,
  HEALTH_SNAP_FILENAME,
} from "../shared/constants";
import { redactLogForCopy } from "../shared/redaction";
import type { AlertReadState, AlertReadStateEntry, HealthUnreadAlert } from "../shared/types";
import {
  isNonNegNum,
  isPlainRecord,
  path,
  readJsonSync,
  readVersionedStateDoc,
  writeJsonAtomicSync,
  writeVersionedStateDoc,
} from "./hook-utils";

export { writeJsonAtomicSync };

const ALERT_ENTRY_MAX_AGE_MS = 86_400_000;

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isValidUnreadAlertItem(value: unknown): value is HealthUnreadAlert {
  return (
    isPlainRecord(value) &&
    isNonEmptyStr(value.id) &&
    isNonEmptyStr(value.taskKey) &&
    isNonEmptyStr(value.conversationId) &&
    typeof value.healthState === "string" &&
    typeof value.summary === "string" &&
    isNonEmptyStr(value.detectedAt)
  );
}

function isValidAlertEntries(entries: Record<string, unknown>): boolean {
  return Object.values(entries).every(
    (entry) =>
      isPlainRecord(entry) &&
      isNonNegNum(entry.lastShownAtMs) &&
      typeof entry.healthState === "string" &&
      Number.isInteger(entry.showCount) &&
      (entry.showCount as number) >= 0,
  );
}

/**
 * Returns the composite dedupe/cooldown key `${conversationId}::${id}` for an alert.
 */
export function makeAlertStateKey(alert: Pick<HealthUnreadAlert, "conversationId" | "id">): string {
  return `${alert.conversationId}::${alert.id}`;
}

/**
 * Reads `unreadAlerts` from `${pluginDataDir}/health-snap.json`, failing open to `[]`.
 */
export function readHealthSnapUnreadAlertsSync(pluginDataDir: string): HealthUnreadAlert[] {
  const trimmedDir = pluginDataDir.trim();
  if (trimmedDir.length === 0) {
    return [];
  }

  const parsed = readJsonSync(path.join(trimmedDir, HEALTH_SNAP_FILENAME));
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.unreadAlerts)) {
    return [];
  }
  return parsed.unreadAlerts.filter(isValidUnreadAlertItem);
}

/**
 * Reads persisted alert cooldown state from `${pluginDataDir}/alert-state.json`, failing open.
 */
export function readAlertStateSync(pluginDataDir: string): AlertReadState {
  return readVersionedStateDoc(
    pluginDataDir,
    ALERT_STATE_FILENAME,
    isValidAlertEntries,
  ) as unknown as AlertReadState;
}

/**
 * Prunes entries older than 24h, enforces `ALERT_STATE_MAX_ENTRIES`, and persists atomically.
 */
export function writeAlertStateSync(
  pluginDataDir: string,
  state: AlertReadState,
  nowMs = Date.now(),
): boolean {
  return writeVersionedStateDoc(
    pluginDataDir,
    ALERT_STATE_FILENAME,
    state.entries,
    ALERT_STATE_MAX_ENTRIES,
    (entry) => entry.lastShownAtMs,
    (entry) => nowMs - entry.lastShownAtMs <= ALERT_ENTRY_MAX_AGE_MS,
    nowMs,
  );
}

/**
 * Returns `true` for high-severity states requiring immediate user attention.
 */
export function isHighSeverityAlert(alert: HealthUnreadAlert): boolean {
  return (
    alert.healthState === "SUSPECTED_DEADLOCK" ||
    alert.healthState === "ZOMBIE_STALE" ||
    alert.healthState === "NEEDS_APPROVAL"
  );
}

/**
 * Excludes normal `ACTIVE` and unflagged `SILENT_COMPUTING` tasks; allows high-severity or wakeup alerts.
 */
export function isAlertActionable(alert: HealthUnreadAlert): boolean {
  return isHighSeverityAlert(alert) || alert.wakeupReason !== undefined;
}

/**
 * Evaluates D-08/D-09 eligibility for rendering an alert in `PreInvocation` or `PostInvocation`.
 */
export function isAlertEligibleForRender(
  alert: HealthUnreadAlert,
  state: AlertReadState,
  nowMs: number,
  mode: "PreInvocation" | "PostInvocation",
): boolean {
  if (!isAlertActionable(alert)) {
    return false;
  }

  const prev = state.entries[makeAlertStateKey(alert)];
  const stateChanged =
    prev !== undefined &&
    (prev.healthState !== alert.healthState ||
      prev.rootCause !== alert.rootCause ||
      prev.wakeupReason !== alert.wakeupReason);

  if (mode === "PreInvocation") {
    return isHighSeverityAlert(alert) && (prev === undefined || stateChanged);
  }

  return prev === undefined || stateChanged || nowMs - prev.lastShownAtMs >= ALERT_COOLDOWN_MS;
}

/**
 * Updates and persists cooldown state for all rendered/summarized alerts.
 */
export function recordRenderedAlertsSync(
  pluginDataDir: string,
  state: AlertReadState,
  alerts: readonly HealthUnreadAlert[],
  nowMs: number,
): AlertReadState {
  if (alerts.length === 0) {
    return state;
  }

  const entries: Record<string, AlertReadStateEntry> = { ...state.entries };
  for (const alert of alerts) {
    const key = makeAlertStateKey(alert);
    const prev = entries[key];
    const nextEntry: AlertReadStateEntry = {
      lastShownAtMs: nowMs,
      healthState: alert.healthState,
      showCount: (prev?.showCount ?? 0) + 1,
    };
    if (alert.rootCause !== undefined) {
      nextEntry.rootCause = alert.rootCause;
    }
    if (alert.wakeupReason !== undefined) {
      nextEntry.wakeupReason = alert.wakeupReason;
    }
    entries[key] = nextEntry;
  }

  const nextState: AlertReadState = {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    entries,
  };
  writeAlertStateSync(pluginDataDir, nextState, nowMs);
  return nextState;
}

/**
 * Redacts an alert summary string into a safe single-line snippet.
 */
export function sanitizeAlertSummary(summary: string, maxChars = 140): string {
  const redacted = redactLogForCopy(summary.replace(/\s+/g, " ").trim());
  if (redacted.length <= maxChars) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(0, maxChars - 3))}...`;
}
