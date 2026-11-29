import { stripAnsiAndControl } from "./ansi";
import { REPORT_LOG_MAX_BYTES, REPORT_LOG_MAX_LINES, WAKEUP_PROMPT_MAX_CHARS } from "./constants";
import { getEffectiveHealthState } from "./lineage";
import { redactLogForCopy } from "./redaction";
import type { DiagnosticReportData, TelemetrySession, TelemetryTask } from "./types";

const UTF8_ENCODER = new TextEncoder();
const NO_LOG_OUTPUT_TEXT = "No log output yet";

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function formatDurationCompact(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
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

function sanitizeInlineSnippet(raw: string | undefined, maxChars = 140): string | undefined {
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
  return `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
}

function trimSingleLineTailToBytes(line: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8ByteLength(line) <= maxBytes) {
    return line;
  }
  // Binary search shortest suffix start index whose UTF-8 byte length fits in maxBytes.
  let low = 0;
  let high = line.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const slice = line.slice(mid);
    if (utf8ByteLength(slice) <= maxBytes) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return line.slice(low);
}

/**
 * Strips ANSI/control sequences, redacts user paths & credentials, and trims to at most
 * `maxLines` trailing lines and `maxBytes` UTF-8 bytes. Returns "No log output yet" if empty.
 */
export function extractRedactedReportLogTail(
  rawLogText: string | undefined,
  maxLines = REPORT_LOG_MAX_LINES,
  maxBytes = REPORT_LOG_MAX_BYTES,
): string {
  if (!rawLogText || rawLogText.trim().length === 0) {
    return NO_LOG_OUTPUT_TEXT;
  }

  const sanitized = redactLogForCopy(stripAnsiAndControl(rawLogText));
  const rawLines = sanitized.split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0 || rawLines.every((line) => line.trim().length === 0)) {
    return NO_LOG_OUTPUT_TEXT;
  }

  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const safeMaxBytes = Math.max(1, Math.floor(maxBytes));
  const candidates = rawLines.slice(-safeMaxLines);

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
      if (keptReversed.length === 0) {
        keptReversed.push(trimSingleLineTailToBytes(line, safeMaxBytes));
      }
      break;
    }
  }

  keptReversed.reverse();
  const result = keptReversed.join("\n").trimEnd();
  return result.length > 0 ? result : NO_LOG_OUTPUT_TEXT;
}

/**
 * Builds a compact (<600 chars) redacted English wakeup prompt combining structured facts
 * and scenario-specific next-step guidance without raw filesystem paths or secrets (D-06).
 */
export function buildWakeupPrompt(task: TelemetryTask, session?: TelemetrySession): string {
  const healthState = getEffectiveHealthState(task);
  const rootCause = task.health?.rootCause;
  const wakeupReason = task.health?.wakeupReason;
  const quietLabel = formatDurationCompact(task.quietDurationMs);
  const taskIdLabel = sanitizeInlineSnippet(task.taskKey, 64) ?? "unknown-task";
  const titleLabel = sanitizeInlineSnippet(task.title, 72);
  const sessionLabel = sanitizeInlineSnippet(session?.title ?? task.sessionTitle, 48);

  const facts: string[] = [`[AGY Vitals] Task ${taskIdLabel}`];
  if (titleLabel && titleLabel !== taskIdLabel) {
    facts.push(`("${titleLabel}")`);
  }
  if (sessionLabel) {
    facts.push(`in session "${sessionLabel}"`);
  }

  const stateParts: string[] = [`state=${healthState}`];
  if (rootCause) {
    stateParts.push(`cause=${rootCause}`);
  } else if (wakeupReason) {
    stateParts.push(`reason=${wakeupReason}`);
  }
  stateParts.push(`quiet=${quietLabel}`);

  const processTree = task.health?.processTree;
  if (processTree && processTree.totalProcessCount > 0) {
    const pidLabel =
      processTree.rootPid !== undefined
        ? `pid=${processTree.rootPid}`
        : processTree.orphanPids.length > 0
          ? `orphans=${processTree.orphanPids.slice(0, 3).join(",")}`
          : "";
    const countLabel = `procs=${processTree.totalProcessCount}`;
    stateParts.push(pidLabel ? `${pidLabel}/${countLabel}` : countLabel);
  }

  const ports = (task.health?.listeningPorts ?? []).map((p) => p.localPort);
  if (ports.length > 0) {
    const uniquePorts = [...new Set(ports)].slice(0, 4);
    stateParts.push(`ports=${uniquePorts.join(",")}`);
  }

  let guidance: string;
  if (healthState === "DONE" || healthState === "FAILED") {
    guidance =
      "Next: Task finished silently without waking the UI. Call vitals_get_diagnostics to inspect the outcome, review output, and continue the main workflow.";
  } else if (healthState === "SUSPECTED_DEADLOCK" || healthState === "ZOMBIE_STALE") {
    guidance =
      "Next: Task appears stuck or stale. Call vitals_get_diagnostics to analyze the root cause and log tail, then decide whether to rewrite the command non-interactively, retry, or ask the user to terminate stuck processes in AGY Vitals.";
  } else {
    guidance =
      "Next: Call vitals_get_diagnostics to inspect current background task health and resume the main workflow.";
  }

  const rawPrompt = `${facts.join(" ")}: ${stateParts.join(", ")}. ${guidance}`;
  const redacted = redactLogForCopy(stripAnsiAndControl(rawPrompt)).replace(/\s+/g, " ").trim();

  if (redacted.length <= WAKEUP_PROMPT_MAX_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, WAKEUP_PROMPT_MAX_CHARS - 3)}...`;
}

/**
 * Builds the canonical redacted structured diagnostic report DTO for Markdown and JSON export (D-07, D-08).
 */
export function buildDiagnosticReportData(
  task: TelemetryTask,
  session?: TelemetrySession,
  rawLogText?: string,
  options?: { generatedAt?: string; maxLogLines?: number; maxLogBytes?: number },
): DiagnosticReportData {
  const healthState = getEffectiveHealthState(task);
  const processTree = task.health?.processTree;
  const discrepancy = task.dualSource.discrepancy;

  return {
    schemaVersion: 1,
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    taskKey: sanitizeInlineSnippet(task.taskKey, 128) ?? task.taskKey,
    conversationId: task.conversationId,
    ...(task.parentConversationId ? { parentConversationId: task.parentConversationId } : {}),
    ...(session?.title || task.sessionTitle
      ? { sessionTitle: sanitizeInlineSnippet(session?.title ?? task.sessionTitle, 120) }
      : {}),
    title: sanitizeInlineSnippet(task.title, 160) ?? task.taskKey,
    ...(task.commandLine ? { commandRedacted: sanitizeInlineSnippet(task.commandLine, 240) } : {}),
    status: task.status,
    healthState,
    ...(task.health?.rootCause ? { rootCause: task.health.rootCause } : {}),
    wakeupNeeded: task.health?.wakeupNeeded === true,
    ...(task.health?.wakeupReason ? { wakeupReason: task.health.wakeupReason } : {}),
    probeMode: task.health?.probeMode ?? "noop_fallback",
    probeConfidence: task.health?.probeConfidence ?? "none",
    quietDurationMs: Math.max(0, Math.round(task.quietDurationMs)),
    logBytes: Math.max(0, Math.round(task.logBytes)),
    logExists: task.logExists,
    dualSource: {
      ...(task.dualSource.lsRunState ? { lsRunState: task.dualSource.lsRunState } : {}),
      fsStatus: task.dualSource.fsStatus,
      hasDiscrepancy: task.dualSource.hasDiscrepancy,
      ...(discrepancy?.label ? { discrepancyLabel: redactLogForCopy(discrepancy.label) } : {}),
      ...(discrepancy?.detail ? { discrepancyDetail: redactLogForCopy(discrepancy.detail) } : {}),
    },
    ...(processTree
      ? {
          processTree: {
            ...(processTree.rootPid !== undefined ? { rootPid: processTree.rootPid } : {}),
            ...(processTree.rootName ? { rootName: processTree.rootName } : {}),
            descendantPids: [...processTree.descendantPids],
            orphanPids: [...processTree.orphanPids],
            totalProcessCount: processTree.totalProcessCount,
            hasOrphanGrandchild: processTree.hasOrphanGrandchild,
            ...(processTree.rootCommandLineRedacted
              ? {
                  rootCommandLineRedacted: redactLogForCopy(processTree.rootCommandLineRedacted),
                }
              : {}),
          },
        }
      : {}),
    listeningPorts: (task.health?.listeningPorts ?? []).map((port) => ({
      localAddress: port.localAddress,
      localPort: port.localPort,
      owningProcess: port.owningProcess,
      state: port.state,
    })),
    logTail: extractRedactedReportLogTail(
      rawLogText,
      options?.maxLogLines ?? REPORT_LOG_MAX_LINES,
      options?.maxLogBytes ?? REPORT_LOG_MAX_BYTES,
    ),
  };
}

/**
 * Formats a redacted Markdown diagnostic report suitable for pasting into chat or GitHub issues (D-07, D-08).
 */
export function formatDiagnosticReportMarkdown(
  task: TelemetryTask,
  session?: TelemetrySession,
  rawLogText?: string,
  options?: { generatedAt?: string; maxLogLines?: number; maxLogBytes?: number },
): string {
  const report = buildDiagnosticReportData(task, session, rawLogText, options);
  const lines: string[] = [
    `## AGY Vitals Diagnostic Report — ${report.taskKey}`,
    "",
    `- **Title:** ${report.title}`,
    `- **Conversation:** \`${report.conversationId}\`${report.sessionTitle ? ` (${report.sessionTitle})` : ""}`,
    ...(report.parentConversationId
      ? [`- **Parent Conversation:** \`${report.parentConversationId}\``]
      : []),
    ...(report.commandRedacted ? [`- **Command:** \`${report.commandRedacted}\``] : []),
    `- **Health State:** \`${report.healthState}\` (fsStatus: \`${report.status}\`, probe: \`${report.probeMode}\`, confidence: \`${report.probeConfidence}\`)`,
    ...(report.rootCause ? [`- **Root Cause:** \`${report.rootCause}\``] : []),
    `- **Wakeup Needed:** ${report.wakeupNeeded ? `yes (${report.wakeupReason ?? "detected"})` : "no"}`,
    `- **Quiet Duration:** ${formatDurationCompact(report.quietDurationMs)} (${report.quietDurationMs} ms)`,
    `- **Log Size:** ${report.logBytes} bytes (exists: ${report.logExists ? "yes" : "no"})`,
    `- **Dual-Source:** LS=\`${report.dualSource.lsRunState ?? "unavailable"}\`, FS=\`${report.dualSource.fsStatus}\`, discrepancy=${report.dualSource.hasDiscrepancy ? `yes (${report.dualSource.discrepancyLabel ?? "mismatch"}: ${report.dualSource.discrepancyDetail ?? ""})` : "no"}`,
  ];

  if (report.processTree) {
    const pt = report.processTree;
    lines.push(
      `- **Process Tree:** rootPid=${pt.rootPid ?? "none"}${pt.rootName ? ` (${pt.rootName})` : ""}, total=${pt.totalProcessCount}, descendants=[${pt.descendantPids.join(", ")}], orphans=[${pt.orphanPids.join(", ")}]`,
    );
  } else {
    lines.push("- **Process Tree:** none detected");
  }

  if (report.listeningPorts.length > 0) {
    const portList = report.listeningPorts
      .map((p) => `${p.localAddress}:${p.localPort} (pid ${p.owningProcess})`)
      .join(", ");
    lines.push(`- **Listening Ports:** ${portList}`);
  } else {
    lines.push("- **Listening Ports:** none");
  }

  lines.push("", "### Redacted Log Tail (up to 40 lines / 8 KB)", "```text", report.logTail, "```");

  return lines.join("\n");
}

/**
 * Formats a redacted structured JSON diagnostic report (D-07, D-08).
 */
export function formatDiagnosticReportJson(
  task: TelemetryTask,
  session?: TelemetrySession,
  rawLogText?: string,
  options?: { generatedAt?: string; maxLogLines?: number; maxLogBytes?: number },
): string {
  const report = buildDiagnosticReportData(task, session, rawLogText, options);
  return JSON.stringify(report, null, 2);
}
