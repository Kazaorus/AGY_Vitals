import { HEALTH_FILTER_KEYS, LINEAGE_MAX_INDENT_DEPTH, TERMINAL_VISIBLE_LIMIT } from "./constants";
import type {
  ConversationRunState,
  DualSourceDiscrepancy,
  HealthFilterKey,
  HealthState,
  SubagentSummary,
  TelemetrySession,
  TelemetrySnapshot,
  TelemetryTask,
} from "./types";
import { getTaskCompositeId } from "./types";

export interface LineageNode {
  conversationId: string;
  kind: "root" | "subagent";
  depth: number;
  visualIndentDepth: number;
  title: string;
  workspaceName?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  detachedParentId?: string;
  isOrphaned: boolean;
  isVirtual: boolean;
  session?: TelemetrySession;
  subagent?: SubagentSummary;
  lsRunState?: ConversationRunState;
  discrepancy?: DualSourceDiscrepancy;
  undeliveredCount: number;
  lastActivityAt: string;
  lastActivityMs: number;
  tasks: TelemetryTask[];
  children: LineageNode[];
  pastEmptySubagents: LineageNode[];
  isAliveEmptySubagent: boolean;
  directPendingApprovalCount: number;
  subtreePendingApprovalCount: number;
  hasPendingApprovalInSubtree: boolean;
  forceExpanded: boolean;
  defaultExpanded: boolean;
  subtreeActiveTaskCount: number;
  subtreeTerminalTaskCount: number;
  subtreeTotalTaskCount: number;
  hasWakeupNeededInSubtree: boolean;
  hasAlertTaskInSubtree: boolean;
  hasAliveSubagent: boolean;
  highestSeverityRank: number;
}

export interface LineageForest {
  roots: LineageNode[];
  hasCycleWarning: boolean;
  cycleCount: number;
  totalSessionCount: number;
  totalTaskCount: number;
  totalPendingApprovalCount: number;
}

export interface LineageFilterOptions {
  scopedSessionIds?: readonly string[] | ReadonlySet<string>;
  sessionId?: string;
  healthFilter?: HealthFilterKey;
  keyword?: string;
}

interface NodeSeed {
  conversationId: string;
  session?: TelemetrySession;
  subagent?: SubagentSummary;
  declaredParentId?: string;
  taskParentId?: string;
  rootConversationId?: string;
  lsRunState?: ConversationRunState;
  workspaceName?: string;
  title: string;
  discrepancy?: DualSourceDiscrepancy;
  undeliveredCount: number;
  lastActivityAt: string;
  hasPendingApproval: boolean;
  isVirtual: boolean;
  tasks: TelemetryTask[];
}

const NO_TASK_SEVERITY_RANK = 8;

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getTaskActivityMs(task: TelemetryTask): number {
  return Math.max(
    parseTimestampMs(task.finishedAt),
    parseTimestampMs(task.lastLogGrowthAt),
    parseTimestampMs(task.startedAt),
  );
}

/**
 * Resolves the effective 6-state HealthState for a TelemetryTask,
 * falling back deterministically from fsStatus and isApprovalPending when health is omitted.
 */
export function getEffectiveHealthState(task: TelemetryTask): HealthState {
  if (task.health?.healthState) {
    return task.health.healthState;
  }
  switch (task.status) {
    case "running":
      return "ACTIVE";
    case "silent":
      return "SILENT_COMPUTING";
    case "pending":
      return task.isApprovalPending ? "NEEDS_APPROVAL" : "ACTIVE";
    case "completed":
      return "DONE";
    case "failed":
      return "FAILED";
  }
}

/**
 * Returns true if the task requires operator attention (deadlock, zombie, approval, wakeup, or dual-source discrepancy).
 */
export function isAlertTask(task: TelemetryTask): boolean {
  const state = getEffectiveHealthState(task);
  return (
    state === "SUSPECTED_DEADLOCK" ||
    state === "ZOMBIE_STALE" ||
    state === "NEEDS_APPROVAL" ||
    task.isApprovalPending === true ||
    task.health?.wakeupNeeded === true ||
    task.dualSource.hasDiscrepancy === true
  );
}

/**
 * Returns true if the task's effective health state is terminal (DONE or FAILED).
 */
export function isTerminalTask(task: TelemetryTask): boolean {
  const state = getEffectiveHealthState(task);
  return state === "DONE" || state === "FAILED";
}

/**
 * Returns true for terminal tasks that must stay pinned above folded history
 * because they carry wakeupNeeded or a dual-source discrepancy.
 */
export function isProtectedTerminalTask(task: TelemetryTask): boolean {
  return (
    isTerminalTask(task) &&
    (task.health?.wakeupNeeded === true || task.dualSource.hasDiscrepancy === true)
  );
}

/**
 * Checks whether a single task matches the active HealthFilterKey.
 */
export function matchesHealthFilter(task: TelemetryTask, filter: HealthFilterKey): boolean {
  if (filter === "all") {
    return true;
  }
  if (filter === "alerts") {
    return isAlertTask(task);
  }
  if (filter === "terminal") {
    return isTerminalTask(task);
  }
  return getEffectiveHealthState(task) === filter;
}

/**
 * Computes single-pass counts across all 8 fixed HealthFilterKey slots with deduplicated alerts.
 */
export function computeHealthFilterCounts(
  tasks: readonly TelemetryTask[],
): Record<HealthFilterKey, number> {
  const counts = {} as Record<HealthFilterKey, number>;
  for (const key of HEALTH_FILTER_KEYS) {
    counts[key] = 0;
  }

  for (const task of tasks) {
    counts.all += 1;
    if (isAlertTask(task)) {
      counts.alerts += 1;
    }
    const state = getEffectiveHealthState(task);
    if (state === "DONE" || state === "FAILED") {
      counts.terminal += 1;
    } else {
      counts[state] += 1;
    }
  }

  return counts;
}

/**
 * Assigns a numeric severity rank (lower = higher urgency) for task and session sorting.
 */
export function getTaskSeverityRank(task: TelemetryTask): number {
  const state = getEffectiveHealthState(task);
  if (state === "SUSPECTED_DEADLOCK") {
    return 0;
  }
  if (state === "ZOMBIE_STALE") {
    return 1;
  }
  if (state === "NEEDS_APPROVAL") {
    return 2;
  }
  if (task.health?.wakeupNeeded === true || task.dualSource.hasDiscrepancy === true) {
    return 3;
  }
  switch (state) {
    case "ACTIVE":
      return 4;
    case "SILENT_COMPUTING":
      return 5;
    case "FAILED":
      return 6;
    case "DONE":
      return 7;
  }
}

/**
 * Sorts tasks by severity rank ascending, then latest activity descending, then taskStepIndex descending.
 */
export function sortTasksBySeverity(tasks: readonly TelemetryTask[]): TelemetryTask[] {
  return [...tasks].sort((a, b) => {
    const rankDiff = getTaskSeverityRank(a) - getTaskSeverityRank(b);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const activityDiff = getTaskActivityMs(b) - getTaskActivityMs(a);
    if (activityDiff !== 0) {
      return activityDiff;
    }
    const stepDiff = b.taskStepIndex - a.taskStepIndex;
    if (stepDiff !== 0) {
      return stepDiff;
    }
    return a.taskKey.localeCompare(b.taskKey);
  });
}

/**
 * Partitions sorted tasks into visible and collapsed lists:
 * non-terminal and protected terminal tasks always remain pinned in visibleTasks,
 * while ordinary terminal tasks beyond `limit` (default 3) move to collapsedTasks unless disabled or filtering terminal.
 */
export function partitionTerminalTasks(
  sortedTasks: readonly TelemetryTask[],
  options: { collapseTerminal: boolean; activeFilter: HealthFilterKey; limit?: number },
): { visibleTasks: TelemetryTask[]; collapsedTasks: TelemetryTask[] } {
  if (!options.collapseTerminal || options.activeFilter === "terminal") {
    return { visibleTasks: [...sortedTasks], collapsedTasks: [] };
  }

  const limit = Math.max(0, options.limit ?? TERMINAL_VISIBLE_LIMIT);
  const priorityVisible: TelemetryTask[] = [];
  const ordinaryTerminal: TelemetryTask[] = [];

  for (const task of sortedTasks) {
    if (!isTerminalTask(task) || isProtectedTerminalTask(task)) {
      priorityVisible.push(task);
    } else {
      ordinaryTerminal.push(task);
    }
  }

  return {
    visibleTasks: [...priorityVisible, ...ordinaryTerminal.slice(0, limit)],
    collapsedTasks: ordinaryTerminal.slice(limit),
  };
}

function compareLineageNodes(a: LineageNode, b: LineageNode): number {
  if (a.highestSeverityRank !== b.highestSeverityRank) {
    return a.highestSeverityRank - b.highestSeverityRank;
  }
  if (a.subtreeActiveTaskCount !== b.subtreeActiveTaskCount) {
    return b.subtreeActiveTaskCount - a.subtreeActiveTaskCount;
  }
  if (a.hasAliveSubagent !== b.hasAliveSubagent) {
    return a.hasAliveSubagent ? -1 : 1;
  }
  if (a.lastActivityMs !== b.lastActivityMs) {
    return b.lastActivityMs - a.lastActivityMs;
  }
  return a.conversationId.localeCompare(b.conversationId);
}

function summarizeNode(params: {
  conversationId: string;
  kind: "root" | "subagent";
  depth: number;
  title: string;
  workspaceName?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  detachedParentId?: string;
  isOrphaned: boolean;
  isVirtual: boolean;
  session?: TelemetrySession;
  subagent?: SubagentSummary;
  lsRunState?: ConversationRunState;
  discrepancy?: DualSourceDiscrepancy;
  undeliveredCount: number;
  lastActivityAt: string;
  ownHasPendingApproval: boolean;
  tasks: TelemetryTask[];
  rawChildren: LineageNode[];
  preSplitPastEmpty?: LineageNode[];
}): LineageNode {
  const {
    conversationId,
    kind,
    depth,
    title,
    workspaceName,
    parentConversationId,
    rootConversationId,
    detachedParentId,
    isOrphaned,
    isVirtual,
    session,
    subagent,
    lsRunState,
    discrepancy,
    undeliveredCount,
    lastActivityAt,
    ownHasPendingApproval,
    tasks,
    rawChildren,
    preSplitPastEmpty,
  } = params;

  const sortedTasks = sortTasksBySeverity(tasks);
  const keptChildren: LineageNode[] = [];
  const pastEmptySubagents: LineageNode[] = preSplitPastEmpty ? [...preSplitPastEmpty] : [];

  for (const child of rawChildren) {
    if (
      child.kind === "subagent" &&
      child.tasks.length === 0 &&
      child.children.length === 0 &&
      child.pastEmptySubagents.length === 0 &&
      !child.isAliveEmptySubagent
    ) {
      pastEmptySubagents.push(child);
    } else {
      keptChildren.push(child);
    }
  }

  keptChildren.sort(compareLineageNodes);
  pastEmptySubagents.sort(compareLineageNodes);

  let taskPendingCount = 0;
  let ownActiveCount = 0;
  let ownTerminalCount = 0;
  let ownWakeup = false;
  let ownAlert = ownHasPendingApproval;
  let ownSeverityRank = NO_TASK_SEVERITY_RANK;

  for (const task of sortedTasks) {
    const state = getEffectiveHealthState(task);
    if (state === "NEEDS_APPROVAL" || task.isApprovalPending === true) {
      taskPendingCount += 1;
    }
    if (isTerminalTask(task)) {
      ownTerminalCount += 1;
    } else {
      ownActiveCount += 1;
    }
    if (task.health?.wakeupNeeded === true) {
      ownWakeup = true;
    }
    if (isAlertTask(task)) {
      ownAlert = true;
    }
    const rank = getTaskSeverityRank(task);
    if (rank < ownSeverityRank) {
      ownSeverityRank = rank;
    }
  }

  const directPendingApprovalCount =
    ownHasPendingApproval && taskPendingCount === 0 ? 1 : taskPendingCount;
  if (directPendingApprovalCount > 0 && ownSeverityRank > 2) {
    ownSeverityRank = 2;
  }

  let subtreePendingApprovalCount = directPendingApprovalCount;
  let subtreeActiveTaskCount = ownActiveCount;
  let subtreeTerminalTaskCount = ownTerminalCount;
  let subtreeTotalTaskCount = sortedTasks.length;
  let hasWakeupNeededInSubtree = ownWakeup;
  let hasAlertTaskInSubtree = ownAlert;
  let highestSeverityRank = ownSeverityRank;

  const isNodeAlive =
    subagent?.state === "SUBAGENT_STATE_ALIVE" || lsRunState === "RUN_STATE_RUNNING";
  let hasAliveSubagent = isNodeAlive;

  for (const child of keptChildren) {
    subtreePendingApprovalCount += child.subtreePendingApprovalCount;
    subtreeActiveTaskCount += child.subtreeActiveTaskCount;
    subtreeTerminalTaskCount += child.subtreeTerminalTaskCount;
    subtreeTotalTaskCount += child.subtreeTotalTaskCount;
    if (child.hasWakeupNeededInSubtree) {
      hasWakeupNeededInSubtree = true;
    }
    if (child.hasAlertTaskInSubtree) {
      hasAlertTaskInSubtree = true;
    }
    if (child.hasAliveSubagent) {
      hasAliveSubagent = true;
    }
    if (child.highestSeverityRank < highestSeverityRank) {
      highestSeverityRank = child.highestSeverityRank;
    }
  }

  let lastActivityMs = parseTimestampMs(lastActivityAt);
  for (const task of sortedTasks) {
    const taskMs = getTaskActivityMs(task);
    if (taskMs > lastActivityMs) {
      lastActivityMs = taskMs;
    }
  }
  for (const child of keptChildren) {
    if (child.lastActivityMs > lastActivityMs) {
      lastActivityMs = child.lastActivityMs;
    }
  }

  const hasPendingApprovalInSubtree = subtreePendingApprovalCount > 0;
  const forceExpanded = hasPendingApprovalInSubtree;
  const isAliveEmptySubagent =
    kind === "subagent" &&
    sortedTasks.length === 0 &&
    keptChildren.length === 0 &&
    pastEmptySubagents.length === 0 &&
    (isNodeAlive || directPendingApprovalCount > 0);

  const defaultExpanded =
    (depth === 0 && kind === "root") ||
    isNodeAlive ||
    hasPendingApprovalInSubtree ||
    subtreeActiveTaskCount > 0 ||
    hasWakeupNeededInSubtree ||
    hasAlertTaskInSubtree ||
    keptChildren.some((child) => child.hasAliveSubagent);

  return {
    conversationId,
    kind,
    depth,
    visualIndentDepth: Math.min(depth, LINEAGE_MAX_INDENT_DEPTH),
    title,
    workspaceName,
    parentConversationId,
    rootConversationId,
    detachedParentId,
    isOrphaned,
    isVirtual,
    session,
    subagent,
    lsRunState,
    discrepancy,
    undeliveredCount,
    lastActivityAt,
    lastActivityMs,
    tasks: sortedTasks,
    children: keptChildren,
    pastEmptySubagents,
    isAliveEmptySubagent,
    directPendingApprovalCount,
    subtreePendingApprovalCount,
    hasPendingApprovalInSubtree,
    forceExpanded,
    defaultExpanded,
    subtreeActiveTaskCount,
    subtreeTerminalTaskCount,
    subtreeTotalTaskCount,
    hasWakeupNeededInSubtree,
    hasAlertTaskInSubtree,
    hasAliveSubagent,
    highestSeverityRank,
  };
}

function countForestNodes(roots: readonly LineageNode[]): number {
  let count = 0;
  const stack: LineageNode[] = [...roots];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    count += 1;
    for (const child of current.children) {
      stack.push(child);
    }
    for (const past of current.pastEmptySubagents) {
      stack.push(past);
    }
  }
  return count;
}

/**
 * Builds a cycle-safe, multi-level subagent lineage forest from a TelemetrySnapshot.
 * Merges snapshot.sessions, session.subagents[] (synthesizing virtual nodes when needed),
 * and any unattached snapshot.tasks without dropping tasks or looping on cycles.
 */
export function buildLineageForest(snapshot: TelemetrySnapshot): LineageForest {
  const seeds = new Map<string, NodeSeed>();
  const seenTaskIds = new Set<string>();

  for (const session of snapshot.sessions) {
    const tasks = [...session.tasks];
    for (const task of tasks) {
      seenTaskIds.add(getTaskCompositeId(task));
    }
    seeds.set(session.conversationId, {
      conversationId: session.conversationId,
      session,
      rootConversationId: session.rootConversationId,
      lsRunState: session.lsRunState,
      workspaceName: session.workspaceName,
      title: session.title || session.conversationId,
      discrepancy: session.discrepancy,
      undeliveredCount: session.undeliveredCount,
      lastActivityAt: session.lastActivityAt,
      hasPendingApproval: session.hasPendingApproval === true,
      isVirtual: false,
      tasks,
    });
  }

  // Ensure zero tasks are dropped even if snapshot.tasks contains an item without a matching session shell.
  for (const task of snapshot.tasks) {
    const compositeId = getTaskCompositeId(task);
    if (seenTaskIds.has(compositeId)) {
      continue;
    }
    seenTaskIds.add(compositeId);

    const existing = seeds.get(task.conversationId);
    if (existing) {
      existing.tasks.push(task);
      if (!existing.taskParentId && task.parentConversationId) {
        existing.taskParentId = task.parentConversationId;
      }
    } else {
      seeds.set(task.conversationId, {
        conversationId: task.conversationId,
        taskParentId: task.parentConversationId,
        title: task.sessionTitle || task.conversationId,
        undeliveredCount: task.undeliveredCount,
        lastActivityAt:
          task.finishedAt ?? task.lastLogGrowthAt ?? task.startedAt ?? snapshot.generatedAt,
        hasPendingApproval: task.isApprovalPending === true,
        isVirtual: true,
        tasks: [task],
      });
    }
  }

  // Merge SubagentSummary metadata and synthesize virtual nodes for subagents without TelemetrySession.
  for (const session of snapshot.sessions) {
    for (const sub of session.subagents) {
      const existing = seeds.get(sub.conversationId);
      const declaredParentId =
        sub.conversationId !== session.conversationId ? session.conversationId : undefined;
      if (existing) {
        if (!existing.subagent) {
          existing.subagent = sub;
        }
        if (!existing.declaredParentId && declaredParentId) {
          existing.declaredParentId = declaredParentId;
        }
        if (
          (!existing.session?.title || existing.title === existing.conversationId) &&
          (sub.role || sub.typeName)
        ) {
          existing.title = sub.role || sub.typeName;
        }
      } else {
        seeds.set(sub.conversationId, {
          conversationId: sub.conversationId,
          subagent: sub,
          declaredParentId,
          rootConversationId: session.rootConversationId ?? session.conversationId,
          title: sub.role || sub.typeName || sub.conversationId,
          undeliveredCount: 0,
          lastActivityAt: session.lastActivityAt,
          hasPendingApproval: false,
          isVirtual: true,
          tasks: [],
        });
      }
    }
  }

  let hasCycleWarning = false;
  let cycleCount = 0;

  const attachedParentById = new Map<string, string | undefined>();
  const detachedParentById = new Map<string, string>();
  const isOrphanedById = new Map<string, boolean>();
  const childrenByParent = new Map<string, string[]>();

  for (const seed of seeds.values()) {
    const id = seed.conversationId;
    const explicitParent = seed.session?.parentConversationId ?? seed.taskParentId;
    const declaredParent = seed.declaredParentId;
    const rootId = seed.rootConversationId;

    // Detect direct self-loops first.
    const directCandidate = explicitParent ?? declaredParent;
    if (directCandidate === id) {
      hasCycleWarning = true;
      cycleCount += 1;
    }

    let attachedParentId: string | undefined;
    let isOrphaned = false;

    if (explicitParent !== undefined && explicitParent !== id && seeds.has(explicitParent)) {
      attachedParentId = explicitParent;
    } else if (declaredParent !== undefined && declaredParent !== id && seeds.has(declaredParent)) {
      attachedParentId = declaredParent;
    } else if (directCandidate !== undefined && directCandidate !== id) {
      if (rootId !== undefined && rootId !== id && seeds.has(rootId)) {
        attachedParentId = rootId;
        detachedParentById.set(id, directCandidate);
      } else {
        attachedParentId = undefined;
        isOrphaned = true;
      }
    } else if (
      directCandidate === undefined &&
      rootId !== undefined &&
      rootId !== id &&
      seeds.has(rootId)
    ) {
      attachedParentId = rootId;
    }

    attachedParentById.set(id, attachedParentId);
    isOrphanedById.set(id, isOrphaned);

    if (attachedParentId !== undefined) {
      const list = childrenByParent.get(attachedParentId);
      if (list) {
        list.push(id);
      } else {
        childrenByParent.set(attachedParentId, [id]);
      }
    }
  }

  const visiting = new Set<string>();
  const placed = new Set<string>();

  function buildNode(id: string, depth: number): LineageNode {
    visiting.add(id);
    placed.add(id);

    const seed = seeds.get(id);
    const childIds = childrenByParent.get(id) ?? [];
    const rawChildren: LineageNode[] = [];

    for (const childId of childIds) {
      if (visiting.has(childId) || placed.has(childId)) {
        hasCycleWarning = true;
        cycleCount += 1;
        continue;
      }
      rawChildren.push(buildNode(childId, depth + 1));
    }

    visiting.delete(id);

    const isOrphaned = isOrphanedById.get(id) ?? false;
    const explicitParent = seed?.session?.parentConversationId ?? seed?.taskParentId;
    const parentConversationId = explicitParent ?? seed?.declaredParentId;
    const kind: "root" | "subagent" =
      depth > 0 || seed?.subagent !== undefined || isOrphaned || parentConversationId !== undefined
        ? "subagent"
        : "root";

    return summarizeNode({
      conversationId: id,
      kind,
      depth,
      title: seed?.title ?? id,
      workspaceName: seed?.workspaceName,
      parentConversationId,
      rootConversationId: seed?.rootConversationId,
      detachedParentId: detachedParentById.get(id),
      isOrphaned,
      isVirtual: seed?.isVirtual ?? true,
      session: seed?.session,
      subagent: seed?.subagent,
      lsRunState: seed?.lsRunState,
      discrepancy: seed?.discrepancy,
      undeliveredCount: seed?.undeliveredCount ?? 0,
      lastActivityAt: seed?.lastActivityAt ?? snapshot.generatedAt,
      ownHasPendingApproval: seed?.hasPendingApproval ?? false,
      tasks: seed?.tasks ?? [],
      rawChildren,
    });
  }

  const roots: LineageNode[] = [];

  for (const id of seeds.keys()) {
    if (attachedParentById.get(id) === undefined && !placed.has(id)) {
      roots.push(buildNode(id, 0));
    }
  }

  // Break any remaining disconnected cycles deterministically by lexicographic ID order.
  const remainingIds = [...seeds.keys()]
    .filter((id) => !placed.has(id))
    .sort((a, b) => a.localeCompare(b));
  for (const cycleRootId of remainingIds) {
    if (placed.has(cycleRootId)) {
      continue;
    }
    hasCycleWarning = true;
    roots.push(buildNode(cycleRootId, 0));
  }

  roots.sort(compareLineageNodes);

  let totalTaskCount = 0;
  let totalPendingApprovalCount = 0;
  for (const root of roots) {
    totalTaskCount += root.subtreeTotalTaskCount;
    totalPendingApprovalCount += root.subtreePendingApprovalCount;
  }

  return {
    roots,
    hasCycleWarning,
    cycleCount,
    totalSessionCount: countForestNodes(roots),
    totalTaskCount,
    totalPendingApprovalCount,
  };
}

function nodeMatchesKeyword(node: LineageNode, normalizedKeyword: string): boolean {
  if (!normalizedKeyword) {
    return true;
  }
  const fields = [
    node.title,
    node.workspaceName,
    node.conversationId,
    node.subagent?.role,
    node.subagent?.typeName,
  ];
  return fields.some((field) => field?.toLowerCase().includes(normalizedKeyword) === true);
}

function taskMatchesKeyword(task: TelemetryTask, normalizedKeyword: string): boolean {
  if (!normalizedKeyword) {
    return true;
  }
  const fields = [task.title, task.commandLine, task.taskKey];
  return fields.some((field) => field?.toLowerCase().includes(normalizedKeyword) === true);
}

/**
 * Recursively filters a LineageForest by scopedSessionIds, sessionId, healthFilter, and keyword,
 * preserving full ancestor paths whenever any descendant matches and recomputing subtree metrics.
 */
export function filterLineageForest(
  forest: LineageForest,
  options: LineageFilterOptions,
): LineageForest {
  const scopedSet =
    options.scopedSessionIds === undefined
      ? undefined
      : options.scopedSessionIds instanceof Set
        ? options.scopedSessionIds
        : new Set(options.scopedSessionIds);

  const targetSessionId =
    options.sessionId && options.sessionId !== "all" ? options.sessionId : undefined;
  const healthFilter: HealthFilterKey = options.healthFilter ?? "all";
  const normalizedKeyword = options.keyword?.trim().toLowerCase() ?? "";

  function filterNode(
    node: LineageNode,
    scopeInherited: boolean,
    sessionInherited: boolean,
  ): LineageNode | null {
    const inScope = scopedSet === undefined || scopeInherited || scopedSet.has(node.conversationId);
    const inTargetSession =
      targetSessionId === undefined || sessionInherited || node.conversationId === targetSessionId;

    const filteredChildren: LineageNode[] = [];
    for (const child of node.children) {
      const nextChild = filterNode(child, inScope, inTargetSession);
      if (nextChild !== null) {
        filteredChildren.push(nextChild);
      }
    }

    const nodeScopeAllowed = inScope && inTargetSession;
    const selfKeywordMatch = nodeMatchesKeyword(node, normalizedKeyword);

    const filteredPastEmpty: LineageNode[] = [];
    if (healthFilter === "all" && nodeScopeAllowed) {
      for (const past of node.pastEmptySubagents) {
        if (!normalizedKeyword || nodeMatchesKeyword(past, normalizedKeyword)) {
          filteredPastEmpty.push(past);
        }
      }
    }

    const filteredTasks = nodeScopeAllowed
      ? node.tasks.filter((task) => {
          if (!matchesHealthFilter(task, healthFilter)) {
            return false;
          }
          if (!normalizedKeyword) {
            return true;
          }
          return selfKeywordMatch || taskMatchesKeyword(task, normalizedKeyword);
        })
      : [];

    const hasOwnApprovalMatch =
      nodeScopeAllowed &&
      node.directPendingApprovalCount > 0 &&
      (healthFilter === "all" || healthFilter === "alerts" || healthFilter === "NEEDS_APPROVAL") &&
      (!normalizedKeyword || selfKeywordMatch);

    const hasUnfilteredEmptyAlivePresence =
      nodeScopeAllowed &&
      healthFilter === "all" &&
      selfKeywordMatch &&
      (node.isAliveEmptySubagent || (node.kind === "root" && node.tasks.length === 0));

    const hasChildren = filteredChildren.length > 0 || filteredPastEmpty.length > 0;
    const hasOwnMatch =
      filteredTasks.length > 0 || hasOwnApprovalMatch || hasUnfilteredEmptyAlivePresence;

    if (!hasChildren && !hasOwnMatch) {
      return null;
    }

    const ownHasPendingApproval =
      nodeScopeAllowed &&
      node.session?.hasPendingApproval === true &&
      (healthFilter === "all" || healthFilter === "alerts" || healthFilter === "NEEDS_APPROVAL");

    return summarizeNode({
      conversationId: node.conversationId,
      kind: node.kind,
      depth: node.depth,
      title: node.title,
      workspaceName: node.workspaceName,
      parentConversationId: node.parentConversationId,
      rootConversationId: node.rootConversationId,
      detachedParentId: node.detachedParentId,
      isOrphaned: node.isOrphaned,
      isVirtual: node.isVirtual,
      session: node.session,
      subagent: node.subagent,
      lsRunState: node.lsRunState,
      discrepancy: node.discrepancy,
      undeliveredCount: node.undeliveredCount,
      lastActivityAt: node.lastActivityAt,
      ownHasPendingApproval,
      tasks: filteredTasks,
      rawChildren: filteredChildren,
      preSplitPastEmpty: filteredPastEmpty,
    });
  }

  const filteredRoots: LineageNode[] = [];
  for (const root of forest.roots) {
    const nextRoot = filterNode(root, false, false);
    if (nextRoot !== null) {
      filteredRoots.push(nextRoot);
    }
  }

  filteredRoots.sort(compareLineageNodes);

  let totalTaskCount = 0;
  let totalPendingApprovalCount = 0;
  for (const root of filteredRoots) {
    totalTaskCount += root.subtreeTotalTaskCount;
    totalPendingApprovalCount += root.subtreePendingApprovalCount;
  }

  return {
    roots: filteredRoots,
    hasCycleWarning: forest.hasCycleWarning,
    cycleCount: forest.cycleCount,
    totalSessionCount: countForestNodes(filteredRoots),
    totalTaskCount,
    totalPendingApprovalCount,
  };
}

/**
 * Collects all tasks across a forest's roots and descendants, deduplicated and sorted by severity.
 */
export function collectForestTasks(roots: readonly LineageNode[]): TelemetryTask[] {
  const byId = new Map<string, TelemetryTask>();
  const stack: LineageNode[] = [...roots];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }
    for (const task of current.tasks) {
      const compositeId = getTaskCompositeId(task);
      if (!byId.has(compositeId)) {
        byId.set(compositeId, task);
      }
    }
    for (const child of current.children) {
      stack.push(child);
    }
    for (const past of current.pastEmptySubagents) {
      stack.push(past);
    }
  }

  return sortTasksBySeverity([...byId.values()]);
}
