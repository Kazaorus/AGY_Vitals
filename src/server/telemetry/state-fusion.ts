import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ACTIVE_SESSION_WINDOW_MS,
  type BridgeEvent,
  type ConversationRecord,
  type ConversationRunState,
  type ConversationServiceStatus,
  type DualSourceDiscrepancy,
  type DualSourceStatus,
  type FsSessionTelemetry,
  type FsTaskTelemetry,
  MAX_ACTIVE_SESSIONS,
  type SessionCatalogEntry,
  type SessionFocusSource,
  type SubagentSummary,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
  type TelemetryTaskStatus,
} from "../../shared/index";
import { isPathWithinRoot } from "./log-tailer";
import { extractWorkspaceBasename } from "./transcript-parser";

/**
 * Input payload for pure dual-source telemetry state fusion.
 */
export interface FuseTelemetryInput {
  fsSessions: readonly FsSessionTelemetry[];
  lsConversations: readonly ConversationRecord[];
  conversationStatus: ConversationServiceStatus;
  hookEvents?: readonly BridgeEvent[];
  focusedConversationId?: string;
  focusSource?: SessionFocusSource;
  sessionCatalog?: readonly SessionCatalogEntry[];
  brainRoot?: string;
  generatedAt?: string;
  windowHours?: number;
  maxSessions?: number;
}

const ACTIVE_TASK_STATUSES = new Set<TelemetryTaskStatus>(["running", "silent", "pending"]);
const HOOK_PROXIMITY_WINDOW_MS = 10_000;

interface HookCorrelationResult {
  toolCallId?: string;
  postToolError?: string;
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function isTaskActive(status: TelemetryTaskStatus): boolean {
  return ACTIVE_TASK_STATUSES.has(status);
}

function getTaskActivityMs(task: FsTaskTelemetry, sessionFallbackIso: string): number {
  const best = Math.max(
    parseTimestampMs(task.finishedAt),
    parseTimestampMs(task.lastLogGrowthAt),
    parseTimestampMs(task.startedAt),
  );
  return best > 0 ? best : parseTimestampMs(sessionFallbackIso);
}

/**
 * Evaluates task-level dual-source discrepancies between Language Server runState
 * and local filesystem telemetry.
 */
export function detectTaskDiscrepancy(
  lsRunState: ConversationRunState | undefined,
  task: FsTaskTelemetry,
  sessionHasActiveTasks: boolean,
  undeliveredCount: number,
): DualSourceDiscrepancy | undefined {
  if (!lsRunState || lsRunState === "RUN_STATE_UNKNOWN") {
    return undefined;
  }

  if (lsRunState === "RUN_STATE_RUNNING" && !sessionHasActiveTasks) {
    if (task.status === "failed") {
      const undeliveredNote =
        undeliveredCount > 0 ? ` (${undeliveredCount} undelivered message(s))` : "";
      return {
        kind: "ls_running_fs_failed",
        label: "LS: RUNNING / FS: Failed",
        detail: `Language Server still reports RUN_STATE_RUNNING while local task ${task.taskKey} failed${undeliveredNote}.`,
        severity: "err",
      };
    }

    if (task.status === "completed") {
      const undeliveredNote =
        undeliveredCount > 0 ? ` (${undeliveredCount} undelivered message(s) pending wakeup)` : "";
      return {
        kind: "ls_running_fs_completed",
        label: "LS: RUNNING / FS: Completed",
        detail: `Language Server still reports RUN_STATE_RUNNING while local task ${task.taskKey} already completed${undeliveredNote}.`,
        severity: "warn",
      };
    }
  }

  if (lsRunState === "RUN_STATE_IDLE" && (task.status === "running" || task.status === "silent")) {
    return {
      kind: "ls_idle_fs_running",
      label: "LS: IDLE / FS: Running",
      detail: `Language Server reports RUN_STATE_IDLE while local task ${task.taskKey} is still ${task.status}.`,
      severity: "warn",
    };
  }

  return undefined;
}

/**
 * Evaluates session-level dual-source discrepancies between Language Server runState
 * and aggregated local filesystem telemetry.
 */
export function detectSessionDiscrepancy(
  lsRunState: ConversationRunState | undefined,
  session: FsSessionTelemetry,
): DualSourceDiscrepancy | undefined {
  if (!lsRunState || lsRunState === "RUN_STATE_UNKNOWN") {
    return undefined;
  }

  const sessionHasActiveTasks = session.tasks.some((task) => isTaskActive(task.status));

  if (lsRunState === "RUN_STATE_RUNNING" && !sessionHasActiveTasks) {
    const failedTask = session.tasks.find((task) => task.status === "failed");
    if (failedTask) {
      return {
        kind: "ls_running_fs_failed",
        label: "LS: RUNNING / FS: Failed",
        detail: `Session reports RUN_STATE_RUNNING while task ${failedTask.taskKey} failed on disk.`,
        severity: "err",
      };
    }

    if (session.undeliveredCount > 0) {
      return {
        kind: "ls_running_fs_idle_undelivered",
        label: "LS: RUNNING / FS: Undelivered",
        detail: `Session reports RUN_STATE_RUNNING with no active local tasks and ${session.undeliveredCount} undelivered message(s).`,
        severity: "warn",
      };
    }

    const completedTask = session.tasks.find((task) => task.status === "completed");
    if (completedTask) {
      return {
        kind: "ls_running_fs_completed",
        label: "LS: RUNNING / FS: Completed",
        detail: `Session reports RUN_STATE_RUNNING while local tasks have already completed.`,
        severity: "warn",
      };
    }
  }

  if (lsRunState === "RUN_STATE_IDLE") {
    const activeTask = session.tasks.find(
      (task) => task.status === "running" || task.status === "silent",
    );
    if (activeTask) {
      return {
        kind: "ls_idle_fs_running",
        label: "LS: IDLE / FS: Running",
        detail: `Session reports RUN_STATE_IDLE while local task ${activeTask.taskKey} remains ${activeTask.status}.`,
        severity: "warn",
      };
    }
  }

  return undefined;
}

function correlateHookEventsForSession(
  tasks: readonly FsTaskTelemetry[],
  sessionEvents: readonly BridgeEvent[],
): Map<string, HookCorrelationResult> {
  const results = new Map<string, HookCorrelationResult>();
  if (tasks.length === 0 || sessionEvents.length === 0) {
    return results;
  }

  const toolEvents = sessionEvents.filter(
    (event) => event.hookEventName === "PreToolUse" || event.hookEventName === "PostToolUse",
  );
  if (toolEvents.length === 0) {
    return results;
  }

  const postErrorByToolCallId = new Map<string, string>();
  for (const event of toolEvents) {
    if (event.hookEventName === "PostToolUse" && event.toolCallId && event.error) {
      postErrorByToolCallId.set(event.toolCallId, event.error);
    }
  }

  const claimedIndices = new Set<number>();

  // Pass 1: exact stepIdx matching.
  for (const task of tasks) {
    const exactMatches: Array<{ index: number; event: BridgeEvent }> = [];
    for (let i = 0; i < toolEvents.length; i += 1) {
      const event = toolEvents[i];
      if (event.stepIdx === task.taskStepIndex) {
        exactMatches.push({ index: i, event });
      }
    }

    if (exactMatches.length > 0) {
      for (const match of exactMatches) {
        claimedIndices.add(match.index);
      }
      const withToolCall = [...exactMatches]
        .reverse()
        .find((m) => m.event.toolCallId !== undefined);
      const withError = [...exactMatches].reverse().find((m) => m.event.error !== undefined);
      const toolCallId = withToolCall?.event.toolCallId;
      const postToolError =
        (toolCallId ? postErrorByToolCallId.get(toolCallId) : undefined) ?? withError?.event.error;

      results.set(task.taskKey, {
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(postToolError !== undefined ? { postToolError } : {}),
      });
    }
  }

  // Pass 2: timestamp proximity or latest unclaimed run_command fallback.
  for (const task of tasks) {
    if (results.has(task.taskKey)) {
      continue;
    }

    const taskStartMs = parseTimestampMs(task.startedAt);
    let bestIndex = -1;
    let bestDelta = Number.POSITIVE_INFINITY;

    for (let i = 0; i < toolEvents.length; i += 1) {
      if (claimedIndices.has(i)) {
        continue;
      }
      const event = toolEvents[i];
      if (!event.toolCallId) {
        continue;
      }
      if (event.toolName && event.toolName !== "run_command") {
        continue;
      }

      if (taskStartMs > 0) {
        const delta = Math.abs(parseTimestampMs(event.ts) - taskStartMs);
        if (delta <= HOOK_PROXIMITY_WINDOW_MS && delta < bestDelta) {
          bestDelta = delta;
          bestIndex = i;
        }
      } else if (event.toolName === "run_command") {
        bestIndex = i;
      }
    }

    if (bestIndex >= 0) {
      claimedIndices.add(bestIndex);
      const matched = toolEvents[bestIndex];
      const toolCallId = matched.toolCallId;
      const postToolError =
        (toolCallId ? postErrorByToolCallId.get(toolCallId) : undefined) ??
        (matched.hookEventName === "PostToolUse" ? matched.error : undefined);

      results.set(task.taskKey, {
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(postToolError !== undefined ? { postToolError } : {}),
      });
    }
  }

  return results;
}

function getTaskSortGroup(task: TelemetryTask): number {
  if (task.dualSource.hasDiscrepancy) {
    return 0;
  }
  if (isTaskActive(task.status)) {
    return 1;
  }
  return 2;
}

function compareTelemetryTasks(
  a: TelemetryTask,
  b: TelemetryTask,
  sessionActivityByConv: ReadonlyMap<string, string>,
): number {
  const groupDiff = getTaskSortGroup(a) - getTaskSortGroup(b);
  if (groupDiff !== 0) {
    return groupDiff;
  }

  if (a.dualSource.hasDiscrepancy && b.dualSource.hasDiscrepancy) {
    const aErr = a.dualSource.discrepancy?.severity === "err" ? 0 : 1;
    const bErr = b.dualSource.discrepancy?.severity === "err" ? 0 : 1;
    if (aErr !== bErr) {
      return aErr - bErr;
    }
  }

  const aMs = getTaskActivityMs(a, sessionActivityByConv.get(a.conversationId) ?? "");
  const bMs = getTaskActivityMs(b, sessionActivityByConv.get(b.conversationId) ?? "");
  if (aMs !== bMs) {
    return bMs - aMs;
  }

  return a.taskKey.localeCompare(b.taskKey);
}

function getSessionSortGroup(session: TelemetrySession): number {
  if (
    session.discrepancy !== undefined ||
    session.tasks.some((task) => task.dualSource.hasDiscrepancy)
  ) {
    return 0;
  }
  if (
    session.lsRunState === "RUN_STATE_RUNNING" ||
    session.tasks.some((task) => isTaskActive(task.status))
  ) {
    return 1;
  }
  return 2;
}

function compareTelemetrySessions(a: TelemetrySession, b: TelemetrySession): number {
  const groupDiff = getSessionSortGroup(a) - getSessionSortGroup(b);
  if (groupDiff !== 0) {
    return groupDiff;
  }
  const timeDiff = parseTimestampMs(b.lastActivityAt) - parseTimestampMs(a.lastActivityAt);
  if (timeDiff !== 0) {
    return timeDiff;
  }
  return a.conversationId.localeCompare(b.conversationId);
}

/**
 * Pure dual-source fusion engine merging Language Server ConversationRecord[],
 * local filesystem telemetry FsSessionTelemetry[], and Hook BridgeEvent[].
 */
export function fuseTelemetryState(input: FuseTelemetryInput): TelemetrySnapshot {
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const windowHours = input.windowHours ?? Math.round(ACTIVE_SESSION_WINDOW_MS / (60 * 60 * 1000));
  const maxSessions = input.maxSessions ?? MAX_ACTIVE_SESSIONS;

  const lsById = new Map<string, ConversationRecord>();
  for (const record of input.lsConversations) {
    lsById.set(record.id, record);
  }

  const fsById = new Map<string, FsSessionTelemetry>();
  const parentBySubagentId = new Map<string, string>();
  const subagentSummaryById = new Map<string, SubagentSummary>();
  for (const fsSession of input.fsSessions) {
    fsById.set(fsSession.conversationId, fsSession);
    for (const subagent of fsSession.subagents) {
      if (!parentBySubagentId.has(subagent.conversationId)) {
        parentBySubagentId.set(subagent.conversationId, fsSession.conversationId);
      }
      if (!subagentSummaryById.has(subagent.conversationId)) {
        subagentSummaryById.set(subagent.conversationId, subagent);
      }
    }
  }

  for (const lsRecord of lsById.values()) {
    if (lsRecord.parentConversationId && !parentBySubagentId.has(lsRecord.id)) {
      parentBySubagentId.set(lsRecord.id, lsRecord.parentConversationId);
    }
  }

  const eventsByConversation = new Map<string, BridgeEvent[]>();
  const eventWorkspaceByConv = new Map<string, string>();
  for (const event of input.hookEvents ?? []) {
    if (!event.conversationId) {
      continue;
    }
    const bucket = eventsByConversation.get(event.conversationId);
    if (bucket) {
      bucket.push(event);
    } else {
      eventsByConversation.set(event.conversationId, [event]);
    }
    const cwdBasename = extractWorkspaceBasename(event.cwd);
    if (cwdBasename) {
      eventWorkspaceByConv.set(event.conversationId, cwdBasename);
    }
  }

  const allConversationIds = new Set<string>([...fsById.keys(), ...lsById.keys()]);
  const directWorkspaceByConv = new Map<string, string>();
  for (const conversationId of allConversationIds) {
    const fsSession = fsById.get(conversationId);
    const subagentMeta = subagentSummaryById.get(conversationId);
    let subagentWorkspace: string | undefined;
    if (subagentMeta) {
      for (const uri of subagentMeta.workspaceUris) {
        subagentWorkspace = extractWorkspaceBasename(uri);
        if (subagentWorkspace) {
          break;
        }
      }
    }
    const resolved =
      subagentWorkspace ?? fsSession?.workspaceName ?? eventWorkspaceByConv.get(conversationId);
    if (resolved) {
      directWorkspaceByConv.set(conversationId, resolved);
    }
  }

  const mergedSessions: TelemetrySession[] = [];

  for (const conversationId of allConversationIds) {
    const lsRecord = lsById.get(conversationId);
    const fsSession: FsSessionTelemetry = fsById.get(conversationId) ?? {
      conversationId,
      brainDir: "",
      lastActivityAt: lsRecord?.updateTime ?? lsRecord?.createTime ?? generatedAt,
      undeliveredCount: 0,
      tasks: [],
      subagents: [],
      hasPendingApproval: false,
    };

    const lsRunState = lsRecord?.runState;
    const parentConversationId =
      lsRecord?.parentConversationId ?? parentBySubagentId.get(conversationId);
    const rootConversationId = lsRecord?.rootConversationId;
    const subagentMeta = subagentSummaryById.get(conversationId);
    const subagentTitle =
      subagentMeta && (subagentMeta.role.trim() || subagentMeta.typeName.trim())
        ? subagentMeta.role.trim() || subagentMeta.typeName.trim()
        : undefined;
    const sessionTitle =
      lsRecord?.title?.trim() ||
      fsSession.annotationTitle?.trim() ||
      subagentTitle ||
      fsSession.sessionTitle?.trim() ||
      undefined;
    const workspaceName =
      directWorkspaceByConv.get(conversationId) ??
      (parentConversationId ? directWorkspaceByConv.get(parentConversationId) : undefined) ??
      (rootConversationId ? directWorkspaceByConv.get(rootConversationId) : undefined);
    const sessionHasActiveTasks = fsSession.tasks.some((task) => isTaskActive(task.status));

    const hookCorrelations = correlateHookEventsForSession(
      fsSession.tasks,
      eventsByConversation.get(conversationId) ?? [],
    );

    const lastActivityMs = Math.max(
      parseTimestampMs(fsSession.lastActivityAt),
      parseTimestampMs(lsRecord?.updateTime),
    );
    const lastActivityAt =
      lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : fsSession.lastActivityAt;

    const sessionDiscrepancy = detectSessionDiscrepancy(lsRunState, fsSession);

    const fusedTasks: TelemetryTask[] = fsSession.tasks.map((task) => {
      const correlation = hookCorrelations.get(task.taskKey);
      const taskUndeliveredCount = task.undeliveredCount ?? fsSession.undeliveredCount;
      let discrepancy = detectTaskDiscrepancy(
        lsRunState,
        task,
        sessionHasActiveTasks,
        taskUndeliveredCount,
      );

      if (discrepancy && correlation?.postToolError) {
        discrepancy = {
          ...discrepancy,
          detail: `${discrepancy.detail} Hook PostToolUse error: ${correlation.postToolError}`,
        };
      }

      const dualSource: DualSourceStatus = {
        ...(lsRunState !== undefined ? { lsRunState } : {}),
        fsStatus: task.status,
        hasDiscrepancy: discrepancy !== undefined,
        ...(discrepancy !== undefined ? { discrepancy } : {}),
      };

      const allowedLogRoot = input.brainRoot
        ? path.resolve(input.brainRoot)
        : fsSession.brainDir
          ? path.resolve(fsSession.brainDir)
          : undefined;
      let logFileUri: string | undefined;
      if (
        task.logExists &&
        task.logPath &&
        allowedLogRoot &&
        isPathWithinRoot(task.logPath, allowedLogRoot)
      ) {
        try {
          logFileUri = pathToFileURL(path.resolve(task.logPath)).href;
        } catch {
          logFileUri = undefined;
        }
      }

      return {
        ...task,
        ...(logFileUri !== undefined ? { logFileUri } : {}),
        ...(sessionTitle !== undefined ? { sessionTitle } : {}),
        ...(parentConversationId !== undefined ? { parentConversationId } : {}),
        undeliveredCount: taskUndeliveredCount,
        dualSource,
        ...(correlation?.toolCallId !== undefined
          ? { hookToolCallId: correlation.toolCallId }
          : {}),
      };
    });

    const sessionActivityByConv = new Map([[conversationId, lastActivityAt]]);
    fusedTasks.sort((a, b) => compareTelemetryTasks(a, b, sessionActivityByConv));

    mergedSessions.push({
      conversationId,
      ...(workspaceName !== undefined ? { workspaceName } : {}),
      ...(sessionTitle !== undefined ? { title: sessionTitle } : {}),
      ...(parentConversationId !== undefined ? { parentConversationId } : {}),
      ...(rootConversationId !== undefined ? { rootConversationId } : {}),
      ...(lsRunState !== undefined ? { lsRunState } : {}),
      lastActivityAt,
      undeliveredCount: fsSession.undeliveredCount,
      subagents: [...fsSession.subagents],
      tasks: fusedTasks,
      ...(sessionDiscrepancy !== undefined ? { discrepancy: sessionDiscrepancy } : {}),
      ...(fsSession.hasPendingApproval ? { hasPendingApproval: true } : {}),
    });
  }

  mergedSessions.sort(compareTelemetrySessions);
  const cappedSessions = mergedSessions.slice(0, maxSessions);

  // Resolve focused root conversation + descendant subagent IDs for aux_pane / inline scoping.
  const subagentIds = new Set<string>(parentBySubagentId.keys());
  const resolveRootAncestor = (convId: string): string => {
    let curr = convId;
    const seen = new Set<string>();
    while (parentBySubagentId.has(curr) && !seen.has(curr)) {
      seen.add(curr);
      const parent = parentBySubagentId.get(curr);
      if (!parent) {
        break;
      }
      curr = parent;
    }
    return curr;
  };

  let focusedConversationId = input.focusedConversationId?.trim() || undefined;
  let focusSource: SessionFocusSource | undefined;

  if (focusedConversationId) {
    focusSource = input.focusSource ?? "pinned";
    // Ensure an explicitly requested (host-bound or user-pinned) session is never dropped by maxSessions cap.
    if (
      maxSessions > 0 &&
      !cappedSessions.some((session) => session.conversationId === focusedConversationId)
    ) {
      const explicitSession = mergedSessions.find(
        (session) => session.conversationId === focusedConversationId,
      );
      if (explicitSession) {
        if (cappedSessions.length >= maxSessions) {
          cappedSessions.pop();
        }
        cappedSessions.unshift(explicitSession);
      }
    }
  } else {
    const events = input.hookEvents ?? [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      const candidate = event?.conversationId?.trim();
      if (!candidate) {
        continue;
      }
      focusedConversationId = subagentIds.has(candidate)
        ? resolveRootAncestor(candidate)
        : candidate;
      focusSource = "hook";
      break;
    }
  }
  if (!focusedConversationId) {
    const firstRootSession = cappedSessions.find((s) => !subagentIds.has(s.conversationId));
    focusedConversationId = firstRootSession?.conversationId ?? cappedSessions[0]?.conversationId;
    if (focusedConversationId) {
      focusSource = "activity";
    }
  }

  let sessionCatalog: SessionCatalogEntry[] | undefined;
  if (input.sessionCatalog && input.sessionCatalog.length > 0) {
    const sessionById = new Map<string, TelemetrySession>();
    for (const session of mergedSessions) {
      sessionById.set(session.conversationId, session);
    }
    const seenCatalogIds = new Set<string>();
    const enrichedCatalog: SessionCatalogEntry[] = [];

    for (const rawEntry of input.sessionCatalog) {
      if (subagentIds.has(rawEntry.conversationId) || seenCatalogIds.has(rawEntry.conversationId)) {
        continue;
      }
      seenCatalogIds.add(rawEntry.conversationId);
      const fusedSession = sessionById.get(rawEntry.conversationId);
      const title = fusedSession?.title ?? rawEntry.title;
      const workspaceName = fusedSession?.workspaceName ?? rawEntry.workspaceName;
      enrichedCatalog.push({
        conversationId: rawEntry.conversationId,
        ...(title !== undefined ? { title } : {}),
        ...(workspaceName !== undefined ? { workspaceName } : {}),
        lastActivityAt: fusedSession?.lastActivityAt ?? rawEntry.lastActivityAt,
        inActiveWindow: rawEntry.inActiveWindow || fusedSession !== undefined,
      });
    }

    for (const session of cappedSessions) {
      if (subagentIds.has(session.conversationId) || seenCatalogIds.has(session.conversationId)) {
        continue;
      }
      seenCatalogIds.add(session.conversationId);
      enrichedCatalog.unshift({
        conversationId: session.conversationId,
        ...(session.title !== undefined ? { title: session.title } : {}),
        ...(session.workspaceName !== undefined ? { workspaceName: session.workspaceName } : {}),
        lastActivityAt: session.lastActivityAt,
        inActiveWindow: true,
      });
    }

    sessionCatalog = enrichedCatalog;
  }

  let focusedSessionIds: string[] | undefined;
  if (focusedConversationId) {
    const childrenByParent = new Map<string, Set<string>>();
    const linkParentChild = (parentId: string, childId: string) => {
      let bucket = childrenByParent.get(parentId);
      if (!bucket) {
        bucket = new Set<string>();
        childrenByParent.set(parentId, bucket);
      }
      bucket.add(childId);
    };

    for (const [childId, parentId] of parentBySubagentId.entries()) {
      linkParentChild(parentId, childId);
    }
    for (const lsRecord of lsById.values()) {
      if (lsRecord.rootConversationId && lsRecord.rootConversationId !== lsRecord.id) {
        linkParentChild(lsRecord.rootConversationId, lsRecord.id);
      }
    }

    const visited = new Set<string>([focusedConversationId]);
    const queue = [focusedConversationId];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      const children = childrenByParent.get(current);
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
    focusedSessionIds = Array.from(visited);
  }

  const sessionActivityByConv = new Map<string, string>();
  const allTasks: TelemetryTask[] = [];
  let runningTaskCount = 0;
  let silentTaskCount = 0;
  let discrepancyCount = 0;
  let undeliveredCount = 0;

  for (const session of cappedSessions) {
    sessionActivityByConv.set(session.conversationId, session.lastActivityAt);
    undeliveredCount += session.undeliveredCount;

    let sessionHasTaskDiscrepancy = false;
    for (const task of session.tasks) {
      allTasks.push(task);
      if (task.status === "running") {
        runningTaskCount += 1;
      } else if (task.status === "silent") {
        silentTaskCount += 1;
      }
      if (task.dualSource.hasDiscrepancy) {
        discrepancyCount += 1;
        sessionHasTaskDiscrepancy = true;
      }
    }

    if (session.discrepancy !== undefined && !sessionHasTaskDiscrepancy) {
      discrepancyCount += 1;
    }
  }

  allTasks.sort((a, b) => compareTelemetryTasks(a, b, sessionActivityByConv));

  return {
    schemaVersion: 1,
    generatedAt,
    windowHours,
    maxSessions,
    ...(focusedConversationId !== undefined ? { focusedConversationId } : {}),
    ...(focusedSessionIds !== undefined ? { focusedSessionIds } : {}),
    ...(focusSource !== undefined ? { focusSource } : {}),
    ...(sessionCatalog !== undefined ? { sessionCatalog } : {}),
    conversationStatus: { ...input.conversationStatus },
    summary: {
      activeSessionCount: cappedSessions.length,
      totalTaskCount: allTasks.length,
      runningTaskCount,
      silentTaskCount,
      discrepancyCount,
      undeliveredCount,
    },
    sessions: cappedSessions,
    tasks: allTasks,
  };
}
