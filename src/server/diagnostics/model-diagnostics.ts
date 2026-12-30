import {
  getEffectiveHealthState,
  HEALTH_STATES,
  type HealthState,
  type HealthStateCounts,
  isAlertTask,
  isTerminalTask,
  MAX_MODEL_DIAGNOSTICS_BYTES,
  MODEL_DIAGNOSTICS_DEFAULT_LOG_LINES,
  type ModelDiagnosticsLineageSummary,
  type ModelDiagnosticsRequest,
  type ModelDiagnosticsResult,
  type ModelDiagnosticsTaskSummary,
  redactLogForCopy,
  sortTasksBySeverity,
  stripAnsiAndControl,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../shared/index";
import { readLogTailWindow } from "../telemetry/log-tailer";

const MAX_MODEL_LOG_TAIL_LINES = 40;
const MODEL_LOG_TAIL_CHUNK_BYTES = 12 * 1024;
const MAX_LINE_CHARS = 240;
const MAX_COMMAND_CHARS = 200;

export interface BuildModelDiagnosticsOptions {
  snapshot: TelemetrySnapshot;
  request?: ModelDiagnosticsRequest;
  metaConversationId?: string;
  brainRoot: string;
  hostUiSupported?: boolean;
  readLogTailFn?: (logPath: string) => Promise<string | undefined>;
}

export interface ModelDiagnosticsEnvelope {
  content: [{ type: "text"; text: string }];
  structuredContent: ModelDiagnosticsResult;
}

function sanitizeLine(raw: string, maxChars = MAX_LINE_CHARS): string {
  const cleaned = redactLogForCopy(stripAnsiAndControl(raw)).replace(/\r/g, "").trimEnd();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
}

function sanitizeInline(raw: string | undefined, maxChars = MAX_COMMAND_CHARS): string | undefined {
  if (!raw) {
    return undefined;
  }
  const cleaned = redactLogForCopy(stripAnsiAndControl(raw)).replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 3)}...`;
}

function createZeroHealthCounts(): HealthStateCounts {
  const counts = {} as HealthStateCounts;
  for (const state of HEALTH_STATES) {
    counts[state] = 0;
  }
  return counts;
}

function resolveSessionSubtreeIds(
  sessions: readonly TelemetrySession[],
  targetConversationId: string,
): Set<string> | null {
  const knownIds = new Set<string>(sessions.map((s) => s.conversationId));
  if (!knownIds.has(targetConversationId)) {
    return null;
  }

  const childrenByParent = new Map<string, Set<string>>();
  const addLink = (parentId: string, childId: string): void => {
    if (!parentId || !childId || parentId === childId) {
      return;
    }
    let bucket = childrenByParent.get(parentId);
    if (!bucket) {
      bucket = new Set<string>();
      childrenByParent.set(parentId, bucket);
    }
    bucket.add(childId);
  };

  for (const session of sessions) {
    if (session.parentConversationId) {
      addLink(session.parentConversationId, session.conversationId);
    }
    if (session.rootConversationId) {
      addLink(session.rootConversationId, session.conversationId);
    }
    for (const sub of session.subagents) {
      addLink(session.conversationId, sub.conversationId);
    }
  }

  const visited = new Set<string>([targetConversationId]);
  const queue: string[] = [targetConversationId];
  while (queue.length > 0) {
    const curr = queue.shift() as string;
    const children = childrenByParent.get(curr);
    if (!children) {
      continue;
    }
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }

  return visited;
}

function buildReadOnlyTaskActions(
  task: TelemetryTask,
  healthState: HealthState,
  hostUiSupported = true,
): string[] {
  const actions: string[] = [];
  if (healthState === "NEEDS_APPROVAL" || task.isApprovalPending === true) {
    actions.push(
      hostUiSupported
        ? "Wait for the user to approve or reject the pending command in Antigravity UI."
        : "Wait for the user to approve or reject the pending command in the host UI or CLI prompt.",
    );
    return actions;
  }

  if (healthState === "SUSPECTED_DEADLOCK") {
    switch (task.health?.rootCause) {
      case "GRANDCHILD_HANDLE_LEAK":
        actions.push(
          hostUiSupported
            ? "Grandchild process likely holds inherited stdout/stderr pipes; rewrite detached launches to redirect stdout/stderr or use Start-Process -Wait, and ask the user to terminate stuck processes from the AGY Vitals panel."
            : "Grandchild process likely holds inherited stdout/stderr pipes; rewrite detached launches to redirect stdout/stderr or use Start-Process -Wait, and confirm with the user before terminating the stuck process tree manually.",
        );
        break;
      case "STDIN_BLOCKED":
        actions.push(
          hostUiSupported
            ? "Process appears blocked awaiting stdin input; pass non-interactive flags (--yes / --no-input) or redirect stdin from NUL, and ask the user to terminate the stalled process in AGY Vitals."
            : "Process appears blocked awaiting stdin input; pass non-interactive flags (--yes / --no-input) or redirect stdin from NUL, and confirm with the user before terminating the stalled process manually.",
        );
        break;
      case "STDOUT_BUFFERING":
        actions.push(
          "Process may be buffering output; run with unbuffered flags (e.g. python -u / PYTHONUNBUFFERED=1).",
        );
        break;
      case "OPAQUE_PROXY_WAIT":
        actions.push(
          "Process is crossing an opaque boundary (WSL2 / SSH / container) where Windows counters cannot see remote activity. Inspect the log tail before assuming a hang; Auto-Escalate is disabled for timeout-only alerts.",
        );
        break;
      case "UNKNOWN_SILENT":
        actions.push(
          "Process counters are flat without a specific stdin/buffer signature. Inspect the log tail and listening ports, and confirm with the user before terminating the process tree.",
        );
        break;
      default:
        actions.push(
          hostUiSupported
            ? "Inspect log tail and listening ports; ask the user to terminate stuck processes via the AGY Vitals UI before retrying."
            : "Inspect log tail and listening ports; confirm with the user before terminating stuck processes manually and retrying.",
        );
        break;
    }
  } else if (healthState === "ZOMBIE_STALE") {
    actions.push(
      hostUiSupported
        ? "OS process appears exited while session state stayed running; review log tail and continue the workflow or ask the user to wake/retry the session."
        : "OS process appears exited while session state stayed running; review log tail and continue the workflow or ask the user to retry/resume the session.",
    );
  } else if ((healthState === "DONE" || healthState === "FAILED") && task.health?.wakeupNeeded) {
    actions.push(
      "Task already reached a terminal state on disk without waking the UI; review its outcome and continue the main workflow.",
    );
  } else if (healthState === "SILENT_COMPUTING") {
    if (task.health?.exitDeliveryPending === true) {
      actions.push(
        "OS process appears exited and exit delivery is briefly waiting on the same-session main loop; if it does not arrive shortly, this task will escalate to ZOMBIE_STALE.",
      );
    } else {
      actions.push(
        "Task is actively computing (OS CPU/I/O progressing); wait reactively without polling.",
      );
    }
  } else if (healthState === "ACTIVE") {
    actions.push("Task is actively producing output; let it run.");
  } else {
    actions.push("Task settled; inspect output if needed.");
  }

  if (task.health?.wslGuest?.probeStatus === "ok") {
    switch (task.health.wslGuest.verdict) {
      case "active_compute":
        actions.push("WSL2 guest CPU/I/O is actively progressing; avoid killing.");
        break;
      case "remote_wait":
        actions.push(
          "WSL2 guest is waiting on an active TCP connection; wait or inspect the remote endpoint.",
        );
        break;
      case "stdin_blocked":
        actions.push(
          hostUiSupported
            ? "WSL2 guest confirmed stdin/TTY read wait with zero CPU/I/O growth; consider Kill Tree on the Win32 client subtree."
            : "WSL2 guest confirmed stdin/TTY read wait with zero CPU/I/O growth; confirm with the user before terminating the Win32 client subtree manually.",
        );
        break;
      default:
        break;
    }
  }

  return actions;
}

function shouldAttachDefaultLogTail(task: TelemetryTask, healthState: HealthState): boolean {
  return (
    healthState === "SUSPECTED_DEADLOCK" ||
    healthState === "ZOMBIE_STALE" ||
    healthState === "NEEDS_APPROVAL" ||
    task.health?.wakeupNeeded === true
  );
}

function extractTailLines(rawText: string | undefined, maxLines: number): string[] | undefined {
  if (!rawText || rawText.trim().length === 0) {
    return undefined;
  }
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => sanitizeLine(line))
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return undefined;
  }
  return lines.slice(-maxLines);
}

function formatQuietDuration(quietDurationMs: number): string {
  const totalSec = Math.max(0, Math.round(quietDurationMs / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

function formatModelDiagnosticsText(result: ModelDiagnosticsResult): string {
  const parts = [
    `AGY Vitals Diagnostics (${result.scope}${result.fallbackToGlobal ? "/fallback" : ""})`,
    `tasks=${result.totalTaskCount}`,
    `alerts=${result.alertTaskCount}`,
    `deadlock=${result.healthCounts.SUSPECTED_DEADLOCK}`,
    `zombie=${result.healthCounts.ZOMBIE_STALE}`,
    `approval=${result.healthCounts.NEEDS_APPROVAL}`,
    `wakeup=${result.wakeupNeededCount}`,
  ];
  if (result.truncated) {
    parts.push("truncated=true");
  }

  const lines: string[] = [parts.join(" | ")];

  for (const task of result.tasks) {
    const taskFields = [
      `[${task.healthState}] ${task.taskKey}`,
      task.title,
      ...(task.rootCause ? [`cause=${task.rootCause}`] : []),
      `quiet=${formatQuietDuration(task.quietDurationMs)}`,
      ...(task.processTreeSummary?.rootPid !== undefined
        ? [`pid=${task.processTreeSummary.rootPid}`]
        : []),
      ...(task.listeningPorts.length > 0 ? [`ports=${task.listeningPorts.join(",")}`] : []),
      ...(task.wslGuestSummary?.probeStatus === "ok" && task.wslGuestSummary.verdict
        ? [`wsl=${task.wslGuestSummary.verdict}`]
        : []),
    ];
    lines.push(`- ${taskFields.join(" | ")}`);

    if (task.suggestedNextActions.length > 0) {
      lines.push(`  action: ${task.suggestedNextActions.join(" ")}`);
    }

    if (task.logTailLines && task.logTailLines.length > 0) {
      lines.push("  tail:");
      for (const tailLine of task.logTailLines) {
        lines.push(`    ${tailLine}`);
      }
    }
  }

  if (result.suggestedNextActions.length > 0) {
    lines.push(`Next: ${result.suggestedNextActions.join(" ")}`);
  }

  return lines.join("\n");
}

function envelopeByteLength(result: ModelDiagnosticsResult): number {
  const envelope: ModelDiagnosticsEnvelope = {
    content: [{ type: "text", text: formatModelDiagnosticsText(result) }],
    structuredContent: result,
  };
  return Buffer.byteLength(JSON.stringify(envelope), "utf8");
}

function trimDiagnosticsToBudget(result: ModelDiagnosticsResult): ModelDiagnosticsEnvelope {
  const fits = (): boolean => envelopeByteLength(result) < MAX_MODEL_DIAGNOSTICS_BYTES;

  if (!fits()) {
    result.truncated = true;

    // Stage 1a: cap logTailLines to 5 lines
    for (const task of result.tasks) {
      if (task.logTailLines && task.logTailLines.length > 5) {
        task.logTailLines = task.logTailLines.slice(-5);
      }
    }
  }

  if (!fits()) {
    // Stage 1b: drop logTailLines on non-alert tasks, cap alert tasks to 2 lines
    for (const task of result.tasks) {
      const isAlert =
        task.healthState === "SUSPECTED_DEADLOCK" ||
        task.healthState === "ZOMBIE_STALE" ||
        task.healthState === "NEEDS_APPROVAL" ||
        task.wakeupNeeded;
      if (!isAlert) {
        delete task.logTailLines;
      } else if (task.logTailLines && task.logTailLines.length > 2) {
        task.logTailLines = task.logTailLines.slice(-2);
      }
    }
  }

  if (!fits()) {
    // Stage 1c: drop all remaining logTailLines
    for (const task of result.tasks) {
      delete task.logTailLines;
    }
  }

  if (!fits()) {
    // Stage 2: drop ordinary terminal tasks (DONE/FAILED without wakeup)
    result.tasks = result.tasks.filter(
      (task) =>
        !((task.healthState === "DONE" || task.healthState === "FAILED") && !task.wakeupNeeded),
    );
  }

  if (!fits()) {
    // Stage 3: drop non-alert active/silent tasks
    result.tasks = result.tasks.filter(
      (task) =>
        task.healthState === "SUSPECTED_DEADLOCK" ||
        task.healthState === "ZOMBIE_STALE" ||
        task.healthState === "NEEDS_APPROVAL" ||
        task.wakeupNeeded,
    );
  }

  // Stage 4: progressively trim remaining tasks (lowest severity at end) and lineage entries
  while (!fits() && result.tasks.length > 1) {
    result.tasks = result.tasks.slice(0, Math.max(1, Math.floor(result.tasks.length * 0.6)));
  }

  while (!fits() && result.lineage.length > 1) {
    result.lineage = result.lineage.slice(0, Math.max(1, Math.floor(result.lineage.length * 0.6)));
  }

  if (!fits() && result.tasks.length > 0) {
    result.tasks = [];
  }

  return {
    content: [{ type: "text", text: formatModelDiagnosticsText(result) }],
    structuredContent: result,
  };
}

/**
 * Builds a strictly read-only, fully redacted, `< 50 KB` model diagnostics envelope
 * for `vitals_get_diagnostics` (`RESC-05`, D-09..D-12).
 */
export async function buildModelDiagnosticsEnvelope(
  options: BuildModelDiagnosticsOptions,
): Promise<ModelDiagnosticsEnvelope> {
  const { snapshot, request, metaConversationId, brainRoot, hostUiSupported = true } = options;
  const requestedScope = request?.scope;
  const preferredConversationId =
    request?.conversationId?.trim() || metaConversationId?.trim() || snapshot.focusedConversationId;

  let resolvedScope: "session" | "global" = "global";
  let resolvedConversationId: string | undefined;
  let fallbackToGlobal = false;
  let scopedIds: Set<string> | null = null;

  if (requestedScope === "global") {
    resolvedScope = "global";
    fallbackToGlobal = false;
  } else if (preferredConversationId) {
    const subtree = resolveSessionSubtreeIds(snapshot.sessions, preferredConversationId);
    if (subtree) {
      resolvedScope = "session";
      resolvedConversationId = preferredConversationId;
      scopedIds = subtree;
    } else {
      resolvedScope = "global";
      fallbackToGlobal = true;
    }
  } else {
    resolvedScope = "global";
    fallbackToGlobal = true;
  }

  const scopedSessions = scopedIds
    ? snapshot.sessions.filter((s) => scopedIds.has(s.conversationId))
    : snapshot.sessions;

  const scopedTasksRaw = scopedIds
    ? snapshot.tasks.filter((t) => scopedIds.has(t.conversationId))
    : snapshot.tasks;

  const healthCounts = createZeroHealthCounts();
  let wakeupNeededCount = 0;
  let alertTaskCount = 0;

  for (const task of scopedTasksRaw) {
    const hs = getEffectiveHealthState(task);
    healthCounts[hs] += 1;
    if (task.health?.wakeupNeeded) {
      wakeupNeededCount += 1;
    }
    if (isAlertTask(task)) {
      alertTaskCount += 1;
    }
  }

  const filteredTasks =
    request?.onlyAlerts === true
      ? scopedTasksRaw.filter((task) => isAlertTask(task))
      : scopedTasksRaw;
  const sortedTasks = sortTasksBySeverity(filteredTasks);

  const maxLogLines = Math.min(
    Math.max(1, Math.floor(request?.maxLogLines ?? MODEL_DIAGNOSTICS_DEFAULT_LOG_LINES)),
    MAX_MODEL_LOG_TAIL_LINES,
  );
  const includeAllLogs = request?.includeLogTail === true;

  const readTail =
    options.readLogTailFn ??
    (async (logPath: string): Promise<string | undefined> => {
      const res = await readLogTailWindow({
        brainRoot,
        request: {
          logPath,
          mode: "tail",
          chunkBytes: MODEL_LOG_TAIL_CHUNK_BYTES,
        },
      });
      return res.ok ? res.content : undefined;
    });

  const taskSummaries: ModelDiagnosticsTaskSummary[] = [];
  for (const task of sortedTasks) {
    const healthState = getEffectiveHealthState(task);
    let logTailLines: string[] | undefined;

    if (
      task.logExists &&
      task.logPath &&
      (includeAllLogs || shouldAttachDefaultLogTail(task, healthState))
    ) {
      try {
        const rawTail = await readTail(task.logPath);
        logTailLines = extractTailLines(rawTail, maxLogLines);
      } catch {
        logTailLines = undefined;
      }
    }

    const pt = task.health?.processTree;
    const ports = [...new Set((task.health?.listeningPorts ?? []).map((p) => p.localPort))];
    const commandPreview = sanitizeInline(
      pt?.rootCommandLineRedacted ?? task.commandLine,
      MAX_COMMAND_CHARS,
    );

    taskSummaries.push({
      taskKey: redactLogForCopy(task.taskKey),
      conversationId: task.conversationId,
      ...(task.parentConversationId ? { parentConversationId: task.parentConversationId } : {}),
      title: sanitizeInline(task.title, 160) ?? redactLogForCopy(task.taskKey),
      ...(commandPreview ? { commandPreviewRedacted: commandPreview } : {}),
      status: task.status,
      healthState,
      ...(task.health?.rootCause ? { rootCause: task.health.rootCause } : {}),
      wakeupNeeded: task.health?.wakeupNeeded === true,
      ...(task.health?.wakeupReason ? { wakeupReason: task.health.wakeupReason } : {}),
      probeConfidence: task.health?.probeConfidence ?? "none",
      ...(task.health?.exitDeliveryPending !== undefined
        ? { exitDeliveryPending: task.health.exitDeliveryPending }
        : {}),
      quietDurationMs: Math.max(0, Math.round(task.quietDurationMs)),
      logBytes: Math.max(0, Math.round(task.logBytes)),
      logExists: task.logExists,
      ...(pt
        ? {
            processTreeSummary: {
              ...(pt.rootPid !== undefined ? { rootPid: pt.rootPid } : {}),
              ...(pt.rootName ? { rootName: pt.rootName } : {}),
              orphanPids: [...pt.orphanPids],
              totalProcessCount: pt.totalProcessCount,
              hasOrphanGrandchild: pt.hasOrphanGrandchild,
            },
          }
        : {}),
      listeningPorts: ports,
      ...(task.health?.wslGuest ? { wslGuestSummary: { ...task.health.wslGuest } } : {}),
      ...(task.dualSource.discrepancy?.label
        ? { discrepancyLabel: redactLogForCopy(task.dualSource.discrepancy.label) }
        : {}),
      ...(logTailLines ? { logTailLines } : {}),
      suggestedNextActions: buildReadOnlyTaskActions(task, healthState, hostUiSupported),
    });
  }

  const lineage: ModelDiagnosticsLineageSummary[] = scopedSessions.map((session) => ({
    conversationId: session.conversationId,
    ...(session.parentConversationId ? { parentConversationId: session.parentConversationId } : {}),
    ...(session.rootConversationId ? { rootConversationId: session.rootConversationId } : {}),
    ...(session.title ? { title: sanitizeInline(session.title, 120) } : {}),
    ...(session.lsRunState ? { lsRunState: session.lsRunState } : {}),
    taskCount: session.tasks.length,
    alertCount: session.tasks.filter((task) => isAlertTask(task)).length,
    hasPendingApproval:
      session.hasPendingApproval === true ||
      session.tasks.some((t) => getEffectiveHealthState(t) === "NEEDS_APPROVAL"),
    aliveSubagentCount: session.subagents.filter((s) => s.state === "SUBAGENT_STATE_ALIVE").length,
  }));

  const globalActions: string[] = [];
  if (healthCounts.NEEDS_APPROVAL > 0) {
    globalActions.push(
      `${healthCounts.NEEDS_APPROVAL} task(s) are waiting for user approval; do not bypass approval gates.`,
    );
  }
  if (healthCounts.SUSPECTED_DEADLOCK > 0) {
    globalActions.push(
      hostUiSupported
        ? `${healthCounts.SUSPECTED_DEADLOCK} task(s) are suspected deadlocked; inspect root causes and ask the user to terminate stuck process trees in AGY Vitals before retrying.`
        : `${healthCounts.SUSPECTED_DEADLOCK} task(s) are suspected deadlocked; inspect root causes and confirm with the user before terminating stuck process trees manually.`,
    );
  }
  if (healthCounts.ZOMBIE_STALE > 0) {
    globalActions.push(
      hostUiSupported
        ? `${healthCounts.ZOMBIE_STALE} zombie/stale task(s) detected; verify log tails and proceed or ask the user to wake the session.`
        : `${healthCounts.ZOMBIE_STALE} zombie/stale task(s) detected; verify log tails and proceed or ask the user to retry/resume the session.`,
    );
  }
  if (
    wakeupNeededCount > 0 &&
    healthCounts.SUSPECTED_DEADLOCK === 0 &&
    healthCounts.ZOMBIE_STALE === 0
  ) {
    globalActions.push(
      `${wakeupNeededCount} finished task(s) need session wakeup; review results and continue the main workflow.`,
    );
  }
  if (globalActions.length === 0) {
    const activeCount = scopedTasksRaw.filter((t) => !isTerminalTask(t)).length;
    globalActions.push(
      activeCount > 0
        ? `${activeCount} active/computing task(s) progressing normally; wait reactively without polling.`
        : "No active alerts detected.",
    );
  }

  const result: ModelDiagnosticsResult = {
    schemaVersion: 1,
    generatedAt: snapshot.generatedAt,
    scope: resolvedScope,
    ...(resolvedConversationId ? { resolvedConversationId } : {}),
    fallbackToGlobal,
    probeMode: snapshot.summary.probeMode ?? "noop_fallback",
    conversationServiceMode: snapshot.conversationStatus.mode,
    truncated: false,
    healthCounts,
    wakeupNeededCount,
    alertTaskCount,
    totalTaskCount: scopedTasksRaw.length,
    lineage,
    tasks: taskSummaries,
    suggestedNextActions: globalActions,
  };

  return trimDiagnosticsToBudget(result);
}
