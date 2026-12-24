import type {
  SessionCatalogEntry,
  SubagentSummary,
  TelemetrySession,
  TelemetrySnapshot,
  TelemetryTask,
} from "../../shared/index";

export const MAX_WIRE_COMMAND_LINE_CHARS = 512;
export const COMPACT_WIRE_COMMAND_LINE_CHARS = 240;
export const MAX_WIRE_TITLE_CHARS = 200;
export const COMPACT_WIRE_TITLE_CHARS = 120;

const COMPACT_WIRE_HEALTH_SUMMARY_CHARS = 160;
const SUBAGENT_TRIM_TIERS = [20, 5, 0] as const;
const MAX_STAGE3_SESSION_CATALOG_ENTRIES = 10;
const MAX_STAGE4_FOCUSED_SESSION_IDS = 32;

const PROTECTED_HEALTH_STATES: ReadonlySet<string> = new Set([
  "ACTIVE",
  "SILENT_COMPUTING",
  "NEEDS_APPROVAL",
  "SUSPECTED_DEADLOCK",
  "ZOMBIE_STALE",
]);

export interface FitTelemetrySnapshotParams {
  snapshot: TelemetrySnapshot;
  formatText: (snapshot: TelemetrySnapshot) => string;
  toolName: string;
  budgetBytes: number;
}

export interface FitTelemetrySnapshotResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  trimmed: boolean;
}

export function truncateText(text: string | undefined, maxChars: number): string | undefined {
  if (text === undefined || text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 1) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return `${text.slice(0, maxChars - 1)}…`;
}

export function measureResponseBytes(response: unknown): number {
  return Buffer.byteLength(JSON.stringify(response), "utf8");
}

export function isProtectedTask(task: TelemetryTask): boolean {
  if (task.status === "running" || task.status === "silent" || task.status === "pending") {
    return true;
  }
  if (task.isApprovalPending === true) {
    return true;
  }
  if (task.health?.wakeupNeeded === true) {
    return true;
  }
  if (task.dualSource.hasDiscrepancy === true) {
    return true;
  }
  return (
    task.health?.healthState !== undefined && PROTECTED_HEALTH_STATES.has(task.health.healthState)
  );
}

export function getTaskRecencyMs(task: TelemetryTask): number {
  for (const iso of [task.finishedAt, task.lastLogGrowthAt, task.startedAt]) {
    if (iso) {
      const parsed = Date.parse(iso);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return 0;
}

export function getTaskSeverityRank(task: TelemetryTask): number {
  const healthState = task.health?.healthState;
  if (healthState === "SUSPECTED_DEADLOCK") {
    return 6;
  }
  if (healthState === "ZOMBIE_STALE") {
    return 5;
  }
  if (healthState === "NEEDS_APPROVAL" || task.isApprovalPending === true) {
    return 4;
  }
  if (task.health?.wakeupNeeded === true || task.dualSource.hasDiscrepancy === true) {
    return 3;
  }
  if (healthState === "SILENT_COMPUTING" || task.status === "silent") {
    return 2;
  }
  if (healthState === "ACTIVE" || task.status === "running" || task.status === "pending") {
    return 1;
  }
  return 0;
}

function cloneTaskForWire(
  task: TelemetryTask,
  maxCmdChars: number,
  maxTitleChars: number,
): TelemetryTask {
  const nextCommandLine = truncateText(task.commandLine, maxCmdChars);
  const nextTitle = truncateText(task.title, maxTitleChars) ?? "";

  let nextHealth = task.health;
  if (task.health) {
    const nextProcessTree = task.health.processTree
      ? {
          ...task.health.processTree,
          ...(task.health.processTree.rootCommandLineRedacted !== undefined
            ? {
                rootCommandLineRedacted: truncateText(
                  task.health.processTree.rootCommandLineRedacted,
                  maxCmdChars,
                ),
              }
            : {}),
          descendantPids: [...task.health.processTree.descendantPids],
          orphanPids: [...task.health.processTree.orphanPids],
          ...(task.health.processTree.pidCreationDates
            ? { pidCreationDates: { ...task.health.processTree.pidCreationDates } }
            : {}),
        }
      : undefined;

    nextHealth = {
      ...task.health,
      listeningPorts: task.health.listeningPorts.map((port) => ({ ...port })),
      ...(nextProcessTree ? { processTree: nextProcessTree } : {}),
      ...(task.health.wslGuest ? { wslGuest: { ...task.health.wslGuest } } : {}),
    };
  }

  return {
    ...task,
    title: nextTitle,
    ...(nextCommandLine !== undefined ? { commandLine: nextCommandLine } : {}),
    dualSource: {
      ...task.dualSource,
      ...(task.dualSource.discrepancy ? { discrepancy: { ...task.dualSource.discrepancy } } : {}),
    },
    ...(nextHealth ? { health: nextHealth } : {}),
  };
}

function cloneSessionForWire(session: TelemetrySession): TelemetrySession {
  return {
    ...session,
    subagents: session.subagents.map((sub) => ({
      ...sub,
      workspaceUris: [...sub.workspaceUris],
    })),
    // Eliminate duplicate per-session task serialization; snapshot.tasks is the single source of truth.
    tasks: [],
    ...(session.discrepancy ? { discrepancy: { ...session.discrepancy } } : {}),
  };
}

function cloneSnapshotStage0(snapshot: TelemetrySnapshot): TelemetrySnapshot {
  return {
    ...snapshot,
    ...(snapshot.focusedSessionIds ? { focusedSessionIds: [...snapshot.focusedSessionIds] } : {}),
    ...(snapshot.sessionCatalog
      ? { sessionCatalog: snapshot.sessionCatalog.map((entry) => ({ ...entry })) }
      : {}),
    conversationStatus: { ...snapshot.conversationStatus },
    summary: {
      ...snapshot.summary,
      ...(snapshot.summary.healthCounts
        ? { healthCounts: { ...snapshot.summary.healthCounts } }
        : {}),
    },
    sessions: snapshot.sessions.map(cloneSessionForWire),
    tasks: snapshot.tasks.map((task) =>
      cloneTaskForWire(task, MAX_WIRE_COMMAND_LINE_CHARS, MAX_WIRE_TITLE_CHARS),
    ),
  };
}

function compactSnapshotStage1(working: TelemetrySnapshot): void {
  working.tasks = working.tasks.map((task) => {
    const compacted = cloneTaskForWire(
      task,
      COMPACT_WIRE_COMMAND_LINE_CHARS,
      COMPACT_WIRE_TITLE_CHARS,
    );
    if (compacted.health?.summary !== undefined) {
      compacted.health = {
        ...compacted.health,
        summary: truncateText(compacted.health.summary, COMPACT_WIRE_HEALTH_SUMMARY_CHARS),
      };
    }
    return compacted;
  });

  working.sessions = working.sessions.map((session) => ({
    ...session,
    subagents: session.subagents.map((sub) => ({
      ...sub,
      workspaceUris: [],
    })),
  }));
}

function collectReferencedSubagentIds(working: TelemetrySnapshot): Set<string> {
  const referenced = new Set<string>();
  for (const session of working.sessions) {
    referenced.add(session.conversationId);
    if (session.parentConversationId) {
      referenced.add(session.parentConversationId);
    }
    if (session.rootConversationId) {
      referenced.add(session.rootConversationId);
    }
  }
  for (const task of working.tasks) {
    referenced.add(task.conversationId);
    if (task.parentConversationId) {
      referenced.add(task.parentConversationId);
    }
  }
  return referenced;
}

function trimSessionSubagents(
  subagents: readonly SubagentSummary[],
  referencedIds: ReadonlySet<string>,
  maxUnreferenced: number,
): SubagentSummary[] {
  const referenced: SubagentSummary[] = [];
  const unreferenced: SubagentSummary[] = [];
  for (const sub of subagents) {
    if (referencedIds.has(sub.conversationId)) {
      referenced.push(sub);
    } else {
      unreferenced.push(sub);
    }
  }

  if (unreferenced.length <= maxUnreferenced) {
    return [...subagents];
  }

  unreferenced.sort((a, b) => {
    const stepDiff = (b.spawnStepIndex ?? -1) - (a.spawnStepIndex ?? -1);
    if (stepDiff !== 0) {
      return stepDiff;
    }
    return a.conversationId.localeCompare(b.conversationId);
  });

  return [...referenced, ...unreferenced.slice(0, maxUnreferenced)];
}

function buildFocusedSet(working: TelemetrySnapshot): Set<string> {
  const focused = new Set<string>();
  if (working.focusedConversationId) {
    focused.add(working.focusedConversationId);
  }
  if (working.focusedSessionIds) {
    for (const id of working.focusedSessionIds) {
      if (id) {
        focused.add(id);
      }
    }
  }
  return focused;
}

function compareTasksByRecencyDesc(a: TelemetryTask, b: TelemetryTask): number {
  const recencyDiff = getTaskRecencyMs(b) - getTaskRecencyMs(a);
  if (recencyDiff !== 0) {
    return recencyDiff;
  }
  const stepDiff = b.taskStepIndex - a.taskStepIndex;
  if (stepDiff !== 0) {
    return stepDiff;
  }
  return a.taskKey.localeCompare(b.taskKey);
}

function compactSessionCatalogStage3(
  catalog: readonly SessionCatalogEntry[],
  focusedSet: ReadonlySet<string>,
): SessionCatalogEntry[] {
  const focusedEntries: SessionCatalogEntry[] = [];
  const otherEntries: SessionCatalogEntry[] = [];
  for (const entry of catalog) {
    if (focusedSet.has(entry.conversationId)) {
      focusedEntries.push(entry);
    } else {
      otherEntries.push(entry);
    }
  }

  otherEntries.sort((a, b) => {
    const msB = Date.parse(b.lastActivityAt);
    const msA = Date.parse(a.lastActivityAt);
    const diff = (Number.isFinite(msB) ? msB : 0) - (Number.isFinite(msA) ? msA : 0);
    if (diff !== 0) {
      return diff;
    }
    return a.conversationId.localeCompare(b.conversationId);
  });

  return [...focusedEntries, ...otherEntries.slice(0, MAX_STAGE3_SESSION_CATALOG_ENTRIES)];
}

function buildEnvelope(
  working: TelemetrySnapshot,
  formatText: (snapshot: TelemetrySnapshot) => string,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
} {
  return {
    content: [{ type: "text", text: formatText(working) }],
    structuredContent: working as unknown as Record<string, unknown>,
  };
}

function binarySearchTaskPrefix(
  working: TelemetrySnapshot,
  prefixTasks: readonly TelemetryTask[],
  candidateTasks: readonly TelemetryTask[],
  formatText: (snapshot: TelemetrySnapshot) => string,
  budgetBytes: number,
): number {
  let lo = 0;
  let hi = candidateTasks.length;
  let bestCount = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    working.tasks = [...prefixTasks, ...candidateTasks.slice(0, mid)];
    if (measureResponseBytes(buildEnvelope(working, formatText)) < budgetBytes) {
      bestCount = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return bestCount;
}

/**
 * Produces an outbound TelemetrySnapshot response guaranteed to fit under `budgetBytes`
 * (without mutating the caller's snapshot) by deduplicating `sessions[].tasks`,
 * bounding wire command/title lengths, and progressively trimming low-priority history.
 */
export function fitTelemetrySnapshotUnderBudget(
  params: FitTelemetrySnapshotParams,
): FitTelemetrySnapshotResult {
  const { snapshot, formatText, toolName, budgetBytes } = params;

  // Stage 0: Always deduplicate sessions[].tasks on the outbound copy and cap commandLine/title lengths.
  const working = cloneSnapshotStage0(snapshot);
  let envelope = buildEnvelope(working, formatText);
  if (measureResponseBytes(envelope) < budgetBytes) {
    return { ...envelope, trimmed: false };
  }

  // Stage 1: Compact text fields and strip non-essential subagent workspaceUris.
  compactSnapshotStage1(working);
  envelope = buildEnvelope(working, formatText);
  if (measureResponseBytes(envelope) < budgetBytes) {
    return { ...envelope, trimmed: true };
  }

  // Stage 2: Trim unreferenced empty historical session.subagents by spawnStepIndex descending.
  const referencedSubIds = collectReferencedSubagentIds(working);
  const originalSubagentsBySession = working.sessions.map((session) => session.subagents);
  for (const tier of SUBAGENT_TRIM_TIERS) {
    working.sessions = working.sessions.map((session, idx) => ({
      ...session,
      subagents: trimSessionSubagents(
        originalSubagentsBySession[idx] ?? session.subagents,
        referencedSubIds,
        tier,
      ),
    }));
    envelope = buildEnvelope(working, formatText);
    if (measureResponseBytes(envelope) < budgetBytes) {
      return { ...envelope, trimmed: true };
    }
  }

  // Stage 3: Prioritize protected tasks > focused terminal tasks > other terminal tasks.
  const focusedSet = buildFocusedSet(working);
  const protectedTasks: TelemetryTask[] = [];
  const focusedTerminal: TelemetryTask[] = [];
  const otherTerminal: TelemetryTask[] = [];

  for (const task of working.tasks) {
    if (isProtectedTask(task)) {
      protectedTasks.push(task);
    } else if (
      focusedSet.has(task.conversationId) ||
      (task.parentConversationId !== undefined && focusedSet.has(task.parentConversationId))
    ) {
      focusedTerminal.push(task);
    } else {
      otherTerminal.push(task);
    }
  }

  focusedTerminal.sort(compareTasksByRecencyDesc);
  otherTerminal.sort(compareTasksByRecencyDesc);

  // Stage 3a: Binary-trim non-focused terminal tasks while keeping all protected + focused tasks.
  const stage3aPrefix = [...protectedTasks, ...focusedTerminal];
  const bestOtherCount = binarySearchTaskPrefix(
    working,
    stage3aPrefix,
    otherTerminal,
    formatText,
    budgetBytes,
  );
  if (bestOtherCount >= 0) {
    working.tasks = [...stage3aPrefix, ...otherTerminal.slice(0, bestOtherCount)];
    envelope = buildEnvelope(working, formatText);
    return { ...envelope, trimmed: true };
  }
  working.tasks = stage3aPrefix;

  // Stage 3b: Compact sessionCatalog to focused entries + 10 newest entries.
  if (
    working.sessionCatalog &&
    working.sessionCatalog.length > MAX_STAGE3_SESSION_CATALOG_ENTRIES
  ) {
    working.sessionCatalog = compactSessionCatalogStage3(working.sessionCatalog, focusedSet);
    envelope = buildEnvelope(working, formatText);
    if (measureResponseBytes(envelope) < budgetBytes) {
      return { ...envelope, trimmed: true };
    }
  }

  // Stage 3c: Binary-trim focused terminal tasks while keeping all protected tasks.
  const bestFocusedCount = binarySearchTaskPrefix(
    working,
    protectedTasks,
    focusedTerminal,
    formatText,
    budgetBytes,
  );
  if (bestFocusedCount >= 0) {
    working.tasks = [...protectedTasks, ...focusedTerminal.slice(0, bestFocusedCount)];
    envelope = buildEnvelope(working, formatText);
    return { ...envelope, trimmed: true };
  }
  working.tasks = [...protectedTasks];

  // Stage 4: Extreme fallback — compact focusedSessionIds, drop non-focused sessionCatalog,
  // and binary-trim protectedTasks by (severityRank, recencyMs) descending.
  if (
    working.focusedSessionIds &&
    working.focusedSessionIds.length > MAX_STAGE4_FOCUSED_SESSION_IDS
  ) {
    const activeIds = new Set<string>();
    if (working.focusedConversationId) {
      activeIds.add(working.focusedConversationId);
    }
    for (const session of working.sessions) {
      activeIds.add(session.conversationId);
    }
    for (const task of working.tasks) {
      activeIds.add(task.conversationId);
    }
    const filteredIds = working.focusedSessionIds.filter((id) => activeIds.has(id));
    working.focusedSessionIds = filteredIds.slice(0, MAX_STAGE4_FOCUSED_SESSION_IDS);
  }

  if (working.sessionCatalog && working.sessionCatalog.length > 0) {
    working.sessionCatalog = working.sessionCatalog.filter((entry) =>
      focusedSet.has(entry.conversationId),
    );
  }

  envelope = buildEnvelope(working, formatText);
  if (measureResponseBytes(envelope) < budgetBytes) {
    return { ...envelope, trimmed: true };
  }

  const sortedProtected = [...protectedTasks].sort((a, b) => {
    const rankDiff = getTaskSeverityRank(b) - getTaskSeverityRank(a);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const recencyDiff = getTaskRecencyMs(b) - getTaskRecencyMs(a);
    if (recencyDiff !== 0) {
      return recencyDiff;
    }
    return a.taskKey.localeCompare(b.taskKey);
  });

  const bestProtectedCount = binarySearchTaskPrefix(
    working,
    [],
    sortedProtected,
    formatText,
    budgetBytes,
  );
  working.tasks = bestProtectedCount >= 0 ? sortedProtected.slice(0, bestProtectedCount) : [];

  envelope = buildEnvelope(working, formatText);
  const finalBytes = measureResponseBytes(envelope);
  if (finalBytes >= budgetBytes) {
    throw new Error(
      `Tool ${toolName} payload (${finalBytes} bytes) exceeds ${budgetBytes} byte budget`,
    );
  }

  return { ...envelope, trimmed: true };
}
