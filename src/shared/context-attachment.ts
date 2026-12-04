import { stripAnsiAndControl } from "./ansi";
import {
  CONTEXT_ATTACH_COMPACT_MAX_BYTES,
  CONTEXT_ATTACH_FULL_MAX_BYTES,
  type CONTEXT_ATTACH_GRANULARITIES,
  CONTEXT_ATTACH_SESSION_ALERT_LOG_BYTES,
  CONTEXT_ATTACH_SESSION_ALERT_LOG_LINES,
  CONTEXT_ATTACH_SESSION_MAX_ALERTS,
  CONTEXT_ATTACH_SINGLE_LOG_MAX_BYTES,
  CONTEXT_ATTACH_SINGLE_LOG_MAX_LINES,
} from "./constants";
import { getEffectiveHealthState } from "./lineage";
import { redactLogForCopy } from "./redaction";
import {
  getTaskCompositeId,
  type HealthState,
  type TelemetrySession,
  type TelemetryTask,
} from "./types";

const UTF8_ENCODER = new TextEncoder();
const CONTEXT_FOOTER_LINE =
  "Next: Read-only snapshot; call vitals_get_diagnostics for deeper inspection if needed.";
const NO_LOG_OUTPUT_TEXT = "No log output yet";
const LOG_FINGERPRINT_BUCKET_BYTES = 4_096;

export type ContextAttachmentGranularity = (typeof CONTEXT_ATTACH_GRANULARITIES)[number];

export interface TaskContextAttachmentInput {
  task: TelemetryTask;
  session?: TelemetrySession;
  granularity: ContextAttachmentGranularity;
  rawLogText?: string;
  maxBytes?: number;
}

export interface SessionAlertsContextAttachmentInput {
  session?: TelemetrySession;
  scope?: "focused" | "all";
  tasks: readonly TelemetryTask[];
  granularity: ContextAttachmentGranularity;
  logTextByTaskId?: ReadonlyMap<string, string> | Record<string, string | undefined>;
  maxBytes?: number;
}

export interface BuiltContextAttachment {
  text: string;
  bytes: number;
  truncated: boolean;
  granularity: ContextAttachmentGranularity;
  includedTaskCount: number;
  omittedTaskCount: number;
}

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function resolveDefaultBudget(
  granularity: ContextAttachmentGranularity,
  maxBytes?: number,
): number {
  const defaultMax =
    granularity === "with_log_tail"
      ? CONTEXT_ATTACH_FULL_MAX_BYTES
      : CONTEXT_ATTACH_COMPACT_MAX_BYTES;
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes)) {
    return defaultMax;
  }
  return Math.max(0, Math.floor(maxBytes));
}

function formatDurationCompact(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs === 0 ? `${mins}m` : `${mins}m${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h${remMins}m`;
}

function sanitizeInlineSnippet(raw: string | undefined, maxChars = 160): string | undefined {
  if (!raw) {
    return undefined;
  }
  const cleaned = redactLogForCopy(stripAnsiAndControl(raw)).replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  const sliceEnd = adjustPrefixEndForSurrogates(cleaned, Math.max(0, maxChars - 3));
  return `${cleaned.slice(0, sliceEnd)}...`;
}

function adjustPrefixEndForSurrogates(text: string, end: number): number {
  if (end <= 0 || end >= text.length) {
    return Math.max(0, Math.min(text.length, end));
  }
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return end - 1;
  }
  return end;
}

function adjustSuffixStartForSurrogates(text: string, start: number): number {
  if (start <= 0 || start >= text.length) {
    return Math.max(0, Math.min(text.length, start));
  }
  if (isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    return start + 1;
  }
  return start;
}

/**
 * Binary-searches the longest UTF-16 prefix whose UTF-8 byte length is <= `maxBytes`
 * without splitting UTF-16 surrogate pairs.
 */
export function trimUtf8PrefixToBytes(text: string, maxBytes: number): string {
  const safeMax = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0;
  if (safeMax <= 0 || text.length === 0) {
    return "";
  }
  if (utf8ByteLength(text) <= safeMax) {
    return text;
  }

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    const end = adjustPrefixEndForSurrogates(text, mid);
    if (end === low) {
      const pairEnd = Math.min(text.length, low + 2);
      if (utf8ByteLength(text.slice(0, pairEnd)) <= safeMax) {
        low = pairEnd;
      } else {
        high = low;
      }
      continue;
    }
    if (utf8ByteLength(text.slice(0, end)) <= safeMax) {
      low = end;
    } else {
      high = end - 1;
    }
  }

  return text.slice(0, adjustPrefixEndForSurrogates(text, low));
}

/**
 * Binary-searches the longest UTF-16 suffix whose UTF-8 byte length is <= `maxBytes`
 * without splitting UTF-16 surrogate pairs.
 */
export function trimUtf8TailToBytes(text: string, maxBytes: number): string {
  const safeMax = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 0;
  if (safeMax <= 0 || text.length === 0) {
    return "";
  }
  if (utf8ByteLength(text) <= safeMax) {
    return text;
  }

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const start = adjustSuffixStartForSurrogates(text, mid);
    if (start === high) {
      const pairStart = Math.max(0, high - 2);
      if (utf8ByteLength(text.slice(pairStart)) <= safeMax) {
        high = pairStart;
      } else {
        low = high;
      }
      continue;
    }
    if (utf8ByteLength(text.slice(start)) <= safeMax) {
      high = start;
    } else {
      low = start + 1;
    }
  }

  return text.slice(adjustSuffixStartForSurrogates(text, low));
}

function extractRedactedSurrogateSafeLogTail(
  rawLogText: string | undefined,
  maxLines: number,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (!rawLogText || rawLogText.trim().length === 0) {
    return { text: NO_LOG_OUTPUT_TEXT, truncated: false };
  }

  const sanitized = redactLogForCopy(stripAnsiAndControl(rawLogText));
  const rawLines = sanitized.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0 || rawLines.every((line) => line.trim().length === 0)) {
    return { text: NO_LOG_OUTPUT_TEXT, truncated: false };
  }

  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const safeMaxBytes = Math.max(1, Math.floor(maxBytes));
  const candidates = rawLines.slice(-safeMaxLines);
  let truncated = rawLines.length > safeMaxLines;

  const keptReversed: string[] = [];
  let usedBytes = 0;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const line = candidates[i];
    const sepBytes = keptReversed.length > 0 ? 1 : 0;
    const lineBytes = utf8ByteLength(line);
    if (usedBytes + sepBytes + lineBytes <= safeMaxBytes) {
      keptReversed.push(line);
      usedBytes += sepBytes + lineBytes;
    } else {
      truncated = true;
      if (keptReversed.length === 0) {
        keptReversed.push(trimUtf8TailToBytes(line, safeMaxBytes));
      }
      break;
    }
  }

  keptReversed.reverse();
  const result = keptReversed.join("\n").trimEnd();
  return {
    text: result.length > 0 ? result : NO_LOG_OUTPUT_TEXT,
    truncated,
  };
}

function hardCapToBudget(text: string, budgetBytes: number): { text: string; truncated: boolean } {
  if (utf8ByteLength(text) <= budgetBytes) {
    return { text, truncated: false };
  }
  if (budgetBytes <= 0) {
    return { text: "", truncated: true };
  }
  const ellipsis = budgetBytes >= 16 ? "..." : "";
  const ellipsisBytes = utf8ByteLength(ellipsis);
  const trimmed = trimUtf8PrefixToBytes(text, Math.max(0, budgetBytes - ellipsisBytes));
  return {
    text: ellipsis ? `${trimmed}${ellipsis}` : trimmed,
    truncated: true,
  };
}

function getAlertSeverityWeight(task: TelemetryTask, state: HealthState): number {
  switch (state) {
    case "SUSPECTED_DEADLOCK":
      return 6;
    case "ZOMBIE_STALE":
      return 5;
    case "NEEDS_APPROVAL":
      return 4;
    case "FAILED":
      return 3;
    case "SILENT_COMPUTING":
      return 2;
    case "ACTIVE":
    case "DONE":
      if (
        task.health?.wakeupNeeded === true ||
        task.dualSource?.hasDiscrepancy === true ||
        task.isApprovalPending === true
      ) {
        return 1;
      }
      return 0;
  }
}

/**
 * Filters alert-worthy tasks and sorts deterministically by:
 * severity weight descending -> quietDurationMs descending -> taskKey ascending.
 */
export function selectAndSortSessionAlertTasks(
  tasks: readonly TelemetryTask[] | null | undefined,
): TelemetryTask[] {
  if (!tasks || tasks.length === 0) {
    return [];
  }

  const alertTasks: Array<{ task: TelemetryTask; weight: number; quietMs: number }> = [];
  for (const task of tasks) {
    const state = getEffectiveHealthState(task);
    const weight = getAlertSeverityWeight(task, state);
    if (weight > 0) {
      const quietMs = Number.isFinite(task.quietDurationMs) ? Math.max(0, task.quietDurationMs) : 0;
      alertTasks.push({ task, weight, quietMs });
    }
  }

  alertTasks.sort((a, b) => {
    if (b.weight !== a.weight) {
      return b.weight - a.weight;
    }
    if (b.quietMs !== a.quietMs) {
      return b.quietMs - a.quietMs;
    }
    if (a.task.taskKey < b.task.taskKey) {
      return -1;
    }
    if (a.task.taskKey > b.task.taskKey) {
      return 1;
    }
    return a.task.conversationId < b.task.conversationId
      ? -1
      : a.task.conversationId > b.task.conversationId
        ? 1
        : 0;
  });

  return alertTasks.map((entry) => entry.task);
}

function formatProcessTreeInline(task: TelemetryTask): string | undefined {
  const pt = task.health?.processTree;
  if (!pt) {
    return undefined;
  }
  const hasAny =
    pt.totalProcessCount > 0 ||
    pt.rootPid !== undefined ||
    pt.orphanPids.length > 0 ||
    pt.descendantPids.length > 0;
  if (!hasAny) {
    return undefined;
  }
  const rootName = sanitizeInlineSnippet(pt.rootName, 40);
  const orphans = [...pt.orphanPids].slice(0, 6).join(",");
  return `rootPid=${pt.rootPid ?? "none"}${rootName ? ` (${rootName})` : ""} total=${pt.totalProcessCount} orphans=[${orphans}]`;
}

function formatPortsInline(task: TelemetryTask): string | undefined {
  const ports = task.health?.listeningPorts ?? [];
  if (ports.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const port of ports) {
    const addr = sanitizeInlineSnippet(port.localAddress, 48) ?? "0.0.0.0";
    const label = `${addr}:${port.localPort}(pid=${port.owningProcess})`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
      if (labels.length >= 6) {
        break;
      }
    }
  }
  return labels.length > 0 ? labels.join(", ") : undefined;
}

function formatDiscrepancyInline(task: TelemetryTask): string | undefined {
  if (!task.dualSource?.hasDiscrepancy) {
    return undefined;
  }
  const d = task.dualSource.discrepancy;
  const label = sanitizeInlineSnippet(d?.label, 80) ?? "mismatch";
  const detail = sanitizeInlineSnippet(d?.detail, 140);
  return detail ? `${label}: ${detail}` : label;
}

/**
 * Computes a debounced fingerprint for a single task's diagnostic context.
 * Uses integer 4096-byte floor buckets for logBytes and excludes 1s quietDurationMs ticks,
 * recentBytesPerSec, evaluatedAt, and generatedAt.
 */
export function computeTaskContextFingerprint(task: TelemetryTask): string {
  const healthState = getEffectiveHealthState(task);
  const status = task.status;
  const exitCode = task.exitCode !== undefined ? String(task.exitCode) : "none";
  const rootCause = task.health?.rootCause ?? "none";
  const wakeupNeeded = task.health?.wakeupNeeded === true ? "1" : "0";
  const wakeupReason = task.health?.wakeupReason ?? "none";
  const approval = task.isApprovalPending === true ? "1" : "0";
  const lsState = task.dualSource?.lsRunState ?? "none";
  const discrepancy =
    task.dualSource?.hasDiscrepancy === true
      ? (task.dualSource.discrepancy?.kind ?? "yes")
      : "none";
  const pt = task.health?.processTree;
  const rootPid = pt?.rootPid !== undefined ? String(pt.rootPid) : "none";
  const totalProcs = pt ? String(pt.totalProcessCount) : "0";
  const orphanPids = [...(pt?.orphanPids ?? [])].sort((a, b) => a - b).join(",");
  const ports = [...(task.health?.listeningPorts ?? [])]
    .map((p) => `${p.localPort}:${p.owningProcess}`)
    .sort()
    .join(",");
  const logExists = task.logExists ? "1" : "0";
  const safeBytes = Number.isFinite(task.logBytes) ? Math.max(0, task.logBytes) : 0;
  const logBucket = Math.floor(safeBytes / LOG_FINGERPRINT_BUCKET_BYTES);

  return [
    healthState,
    status,
    exitCode,
    rootCause,
    wakeupNeeded,
    wakeupReason,
    approval,
    lsState,
    discrepancy,
    rootPid,
    totalProcs,
    orphanPids,
    ports,
    logExists,
    String(logBucket),
  ].join("|");
}

/**
 * Computes a debounced fingerprint for the current session alert set.
 * Ignores 1s quietDurationMs ticks while reacting to alert additions/removals,
 * health state transitions, PID/port changes, or 4 KB log growth buckets.
 */
export function computeSessionAlertsContextFingerprint(
  tasks: readonly TelemetryTask[] | null | undefined,
): string {
  const alerts = selectAndSortSessionAlertTasks(tasks);
  if (alerts.length === 0) {
    return "empty";
  }
  const top = alerts.slice(0, CONTEXT_ATTACH_SESSION_MAX_ALERTS);
  // Sort selected tasks by composite id inside the fingerprint so identical alert sets
  // do not flicker when two equal-severity tasks experience tick jitter.
  const entries = [...top]
    .sort((a, b) => {
      const idA = getTaskCompositeId(a);
      const idB = getTaskCompositeId(b);
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    })
    .map((task) => `${getTaskCompositeId(task)}=${computeTaskContextFingerprint(task)}`);

  return `count=${alerts.length};${entries.join(";")}`;
}

/**
 * Builds a redacted, UTF-8 byte-budgeted English diagnostic context block for a single task.
 * Never emits task.logPath, task.logFileUri, ANSI control codes, or raw secrets.
 */
export function buildTaskContextAttachment(
  input: TaskContextAttachmentInput,
): BuiltContextAttachment {
  const { task, session, granularity, rawLogText } = input;
  const budgetBytes = resolveDefaultBudget(granularity, input.maxBytes);

  const healthState = getEffectiveHealthState(task);
  const taskKey = sanitizeInlineSnippet(task.taskKey, 80) ?? "unknown-task";
  const title = sanitizeInlineSnippet(task.title, 120) ?? taskKey;
  const conversationId = sanitizeInlineSnippet(task.conversationId, 64) ?? "unknown-session";
  const sessionTitle = sanitizeInlineSnippet(session?.title ?? task.sessionTitle, 80);
  const lsState = task.dualSource?.lsRunState ?? "unavailable";
  const probeMode = task.health?.probeMode ?? "noop_fallback";
  const probeConfidence = task.health?.probeConfidence ?? "none";
  const rootCause = task.health?.rootCause ?? "none";
  const wakeupText =
    task.health?.wakeupNeeded === true ? `yes (${task.health.wakeupReason ?? "detected"})` : "no";
  const quietLabel = formatDurationCompact(task.quietDurationMs);
  const logBytes = Number.isFinite(task.logBytes) ? Math.max(0, Math.round(task.logBytes)) : 0;

  const requiredHeaderLines = [
    `[AGY Vitals Diagnostic Context] task=${taskKey} title="${title}"`,
    `conversation=${conversationId}${sessionTitle ? ` (${sessionTitle})` : ""} | state=${healthState} | fsStatus=${task.status} | lsState=${lsState} | probe=${probeMode}/${probeConfidence}`,
    `cause=${rootCause} | wakeup=${wakeupText} | quiet=${quietLabel} | log=${logBytes}B (exists=${task.logExists ? "yes" : "no"})`,
  ];

  const optionalLines: string[] = [];
  const processTreeInline = formatProcessTreeInline(task);
  if (processTreeInline) {
    optionalLines.push(`processTree: ${processTreeInline}`);
  }
  const portsInline = formatPortsInline(task);
  if (portsInline) {
    optionalLines.push(`ports: ${portsInline}`);
  }
  const discrepancyInline = formatDiscrepancyInline(task);
  if (discrepancyInline) {
    optionalLines.push(`discrepancy: ${discrepancyInline}`);
  }
  const commandInline = sanitizeInlineSnippet(task.commandLine, 180);
  if (commandInline) {
    optionalLines.push(`command: ${commandInline}`);
  }

  const extractedLog =
    granularity === "with_log_tail"
      ? extractRedactedSurrogateSafeLogTail(
          rawLogText,
          CONTEXT_ATTACH_SINGLE_LOG_MAX_LINES,
          CONTEXT_ATTACH_SINGLE_LOG_MAX_BYTES,
        )
      : undefined;
  let logTail = extractedLog?.text;

  const assemble = (optLines: readonly string[], tailText: string | undefined): string => {
    const parts = [...requiredHeaderLines, ...optLines];
    if (tailText !== undefined) {
      parts.push("Log tail (redacted):", tailText);
    }
    parts.push(CONTEXT_FOOTER_LINE);
    return parts.join("\n");
  };

  let truncated = extractedLog?.truncated ?? false;
  let candidateText = assemble(optionalLines, logTail);

  if (utf8ByteLength(candidateText) > budgetBytes && logTail !== undefined) {
    truncated = true;
    const overhead = utf8ByteLength(assemble(optionalLines, ""));
    const availableForLog = budgetBytes - overhead;
    if (availableForLog >= 16) {
      const trimmedTail = trimUtf8TailToBytes(logTail, availableForLog);
      logTail = trimmedTail.length > 0 ? trimmedTail : NO_LOG_OUTPUT_TEXT;
    } else {
      logTail = undefined;
    }
    candidateText = assemble(optionalLines, logTail);
  }

  const keptOptional = [...optionalLines];
  while (utf8ByteLength(candidateText) > budgetBytes && keptOptional.length > 0) {
    truncated = true;
    keptOptional.pop();
    candidateText = assemble(keptOptional, logTail);
  }

  if (utf8ByteLength(candidateText) > budgetBytes && logTail !== undefined) {
    truncated = true;
    const overhead = utf8ByteLength(assemble(keptOptional, ""));
    const availableForLog = budgetBytes - overhead;
    if (availableForLog >= 8) {
      logTail = trimUtf8TailToBytes(logTail, availableForLog);
    } else {
      logTail = undefined;
    }
    candidateText = assemble(keptOptional, logTail);
  }

  const capped = hardCapToBudget(candidateText, budgetBytes);
  return {
    text: capped.text,
    bytes: utf8ByteLength(capped.text),
    truncated: truncated || capped.truncated,
    granularity,
    includedTaskCount: 1,
    omittedTaskCount: 0,
  };
}

function lookupTaskLogText(
  mapOrRecord: ReadonlyMap<string, string> | Record<string, string | undefined> | undefined,
  task: TelemetryTask,
): string | undefined {
  if (!mapOrRecord) {
    return undefined;
  }
  const compositeId = getTaskCompositeId(task);
  if (mapOrRecord instanceof Map) {
    return mapOrRecord.get(compositeId) ?? mapOrRecord.get(task.taskKey);
  }
  const record = mapOrRecord as Record<string, string | undefined>;
  return record[compositeId] ?? record[task.taskKey];
}

function buildAlertEntrySummaryLine(task: TelemetryTask, includeConversationTag = false): string {
  const state = getEffectiveHealthState(task);
  const taskKey = sanitizeInlineSnippet(task.taskKey, 64) ?? "unknown-task";
  const parts = [`- ${taskKey}`];
  if (includeConversationTag) {
    const convShort = sanitizeInlineSnippet(task.conversationId, 64)?.slice(0, 8) ?? "unknown";
    parts.push(`conv=${convShort}`);
  }
  parts.push(`state=${state}`);
  if (task.health?.rootCause) {
    parts.push(`cause=${task.health.rootCause}`);
  } else if (task.health?.wakeupNeeded) {
    parts.push(`wakeup=${task.health.wakeupReason ?? "detected"}`);
  }
  parts.push(`quiet=${formatDurationCompact(task.quietDurationMs)}`);
  const pt = task.health?.processTree;
  if (pt && (pt.rootPid !== undefined || pt.totalProcessCount > 0)) {
    parts.push(`pid=${pt.rootPid ?? "none"}/${pt.totalProcessCount}`);
  }
  const ports = (task.health?.listeningPorts ?? []).slice(0, 3).map((p) => p.localPort);
  if (ports.length > 0) {
    parts.push(`ports=${ports.join(",")}`);
  }
  if (task.dualSource?.hasDiscrepancy) {
    const label = sanitizeInlineSnippet(task.dualSource.discrepancy?.label, 48) ?? "mismatch";
    parts.push(`discrepancy=${label}`);
  }
  return parts.join(" | ");
}

/**
 * Builds a redacted, Top-8 severity-sorted, UTF-8 byte-budgeted English summary
 * of alert-worthy tasks in a session scope.
 */
export function buildSessionAlertsContextAttachment(
  input: SessionAlertsContextAttachmentInput,
): BuiltContextAttachment {
  const { session, scope, tasks, granularity, logTextByTaskId } = input;
  const budgetBytes = resolveDefaultBudget(granularity, input.maxBytes);
  const allAlerts = selectAndSortSessionAlertTasks(tasks);

  const distinctConversationIds = Array.from(
    new Set(allAlerts.map((task) => task.conversationId).filter((id) => id.length > 0)),
  );
  const hasMultipleConversations = distinctConversationIds.length > 1;
  const isAllSessionsScope = hasMultipleConversations || scope === "all";

  const sessionId =
    sanitizeInlineSnippet(session?.conversationId ?? allAlerts[0]?.conversationId, 64) ??
    "current-scope";
  const sessionTitle = sanitizeInlineSnippet(session?.title, 72);
  const headerSessionLabel = isAllSessionsScope
    ? `all-sessions (${distinctConversationIds.length} sessions)`
    : `${sessionId}${sessionTitle ? ` ("${sessionTitle}")` : ""}`;
  const headerLine = `[AGY Vitals Session Alerts Context] session=${headerSessionLabel} | alerts=${allAlerts.length}`;

  if (allAlerts.length === 0) {
    const emptyBody = `${headerLine}\nNo active or unresolved alert tasks in current scope.\n${CONTEXT_FOOTER_LINE}`;
    const capped = hardCapToBudget(emptyBody, budgetBytes);
    return {
      text: capped.text,
      bytes: utf8ByteLength(capped.text),
      truncated: capped.truncated,
      granularity,
      includedTaskCount: 0,
      omittedTaskCount: 0,
    };
  }

  const candidateAlerts = allAlerts.slice(0, CONTEXT_ATTACH_SESSION_MAX_ALERTS);
  const baseOmittedCount = Math.max(0, allAlerts.length - candidateAlerts.length);

  interface AlertBlock {
    summaryLine: string;
    logLines: string | undefined;
  }

  const blocks: AlertBlock[] = candidateAlerts.map((task) => {
    const summaryLine = buildAlertEntrySummaryLine(task, hasMultipleConversations);
    let logLines: string | undefined;
    if (granularity === "with_log_tail") {
      const raw = lookupTaskLogText(logTextByTaskId, task);
      if (raw && raw.trim().length > 0) {
        const extracted = extractRedactedSurrogateSafeLogTail(
          raw,
          CONTEXT_ATTACH_SESSION_ALERT_LOG_LINES,
          CONTEXT_ATTACH_SESSION_ALERT_LOG_BYTES,
        );
        if (extracted.text !== NO_LOG_OUTPUT_TEXT) {
          logLines = extracted.text
            .split("\n")
            .map((line) => `  ${line}`)
            .join("\n");
        }
      }
    }
    return { summaryLine, logLines };
  });

  const renderBlocks = (activeBlocks: readonly AlertBlock[], omittedCount: number): string => {
    const lines: string[] = [headerLine];
    for (const block of activeBlocks) {
      lines.push(block.summaryLine);
      if (block.logLines) {
        lines.push(block.logLines);
      }
    }
    if (omittedCount > 0) {
      lines.push(`... omitted ${omittedCount} lower-severity alert(s)`);
    }
    lines.push(CONTEXT_FOOTER_LINE);
    return lines.join("\n");
  };

  let truncated = baseOmittedCount > 0;
  let keptCount = blocks.length;
  let text = renderBlocks(blocks, baseOmittedCount);

  // Step 1: If over budget in with_log_tail, progressively trim or drop lower-priority log tails first.
  if (utf8ByteLength(text) > budgetBytes) {
    truncated = true;
    for (let i = blocks.length - 1; i >= 0 && utf8ByteLength(text) > budgetBytes; i -= 1) {
      if (blocks[i].logLines !== undefined) {
        blocks[i].logLines = undefined;
        text = renderBlocks(blocks, baseOmittedCount);
      }
    }
  }

  // Step 2: If still over budget, drop lowest-severity alert blocks until it fits.
  while (keptCount > 1 && utf8ByteLength(text) > budgetBytes) {
    truncated = true;
    keptCount -= 1;
    const omittedCount = allAlerts.length - keptCount;
    text = renderBlocks(blocks.slice(0, keptCount), omittedCount);
  }

  const finalOmittedCount = allAlerts.length - keptCount;
  const capped = hardCapToBudget(text, budgetBytes);

  return {
    text: capped.text,
    bytes: utf8ByteLength(capped.text),
    truncated: truncated || capped.truncated,
    granularity,
    includedTaskCount: keptCount,
    omittedTaskCount: finalOmittedCount,
  };
}

/**
 * Generates a synthetic redacted diagnostic context payload sized close to `targetBytes`
 * for the HostDiagnosticsView Context Pill Self-Test Spike card (D-12, D-13).
 */
export function buildSelfTestContextPayload(targetBytes: number): BuiltContextAttachment {
  const safeTarget = Number.isFinite(targetBytes)
    ? Math.max(256, Math.floor(targetBytes))
    : CONTEXT_ATTACH_COMPACT_MAX_BYTES;
  const granularity: ContextAttachmentGranularity =
    safeTarget > CONTEXT_ATTACH_COMPACT_MAX_BYTES ? "with_log_tail" : "compact";

  const syntheticSession: TelemetrySession = {
    conversationId: "self-test-session",
    title: "Context Pill Self-Test C:\\Users\\<USER>\\workspace\\agy-vitals",
    lastActivityAt: "2026-12-02T00:00:00.000Z",
    undeliveredCount: 0,
    subagents: [],
    tasks: [],
  };

  const syntheticTask: TelemetryTask = {
    taskKey: "self-test/probe-1",
    conversationId: "self-test-session",
    taskStepIndex: 1,
    title: "Synthetic context pill probe payload (redacted)",
    commandLine: "npm test --prefix C:\\Users\\<USER>\\workspace\\agy-vitals -- --reporter=verbose",
    status: "silent",
    logExists: true,
    logBytes: safeTarget,
    quietDurationMs: 32_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      processTree: {
        rootPid: 42_001,
        rootName: "node.exe",
        descendantPids: [42_002],
        orphanPids: [42_003],
        totalProcessCount: 3,
        hasOrphanGrandchild: true,
      },
      listeningPorts: [
        { localAddress: "127.0.0.1", localPort: 4_321, owningProcess: 42_003, state: "Listen" },
      ],
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-12-02T00:00:00.000Z",
    },
  };

  const base = buildTaskContextAttachment({
    task: syntheticTask,
    session: syntheticSession,
    granularity,
    rawLogText:
      granularity === "with_log_tail"
        ? Array.from(
            { length: 20 },
            (_, idx) =>
              `[self-test ${String(idx + 1).padStart(2, "0")}] C:\\Users\\<USER>\\repo step=verify_context_pill status=silent zero_growth=3`,
          ).join("\n")
        : undefined,
    maxBytes: safeTarget,
  });

  const padLinePrefix = "[self-test] diagnostic_probe_padding=";
  const lines = base.text.split("\n");
  const footer = lines.pop() ?? CONTEXT_FOOTER_LINE;

  let current = `${lines.join("\n")}\n${footer}`;
  let padIdx = 1;
  while (utf8ByteLength(current) + 96 <= safeTarget) {
    const padChunk = `${padLinePrefix}block_${String(padIdx).padStart(2, "0")}_C:\\Users\\<USER>\\agy-vitals_ok_1234567890abcdef`;
    const nextCandidate = `${lines.join("\n")}\n${padChunk}\n${footer}`;
    if (utf8ByteLength(nextCandidate) > safeTarget) {
      break;
    }
    lines.push(padChunk);
    current = nextCandidate;
    padIdx += 1;
  }

  const remaining = safeTarget - utf8ByteLength(current);
  if (remaining > 20) {
    const filler = ".".repeat(remaining - 18);
    const tailLine = `[self-test] pad=${filler}`;
    const candidate = `${lines.join("\n")}\n${tailLine}\n${footer}`;
    if (utf8ByteLength(candidate) <= safeTarget) {
      current = candidate;
    }
  }

  const finalCapped = hardCapToBudget(current, safeTarget);
  return {
    text: finalCapped.text,
    bytes: utf8ByteLength(finalCapped.text),
    truncated: finalCapped.truncated,
    granularity,
    includedTaskCount: 1,
    omittedTaskCount: 0,
  };
}
