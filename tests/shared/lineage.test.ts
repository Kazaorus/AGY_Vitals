import { describe, expect, it } from "vitest";
import {
  buildLineageForest,
  collectForestTasks,
  computeHealthFilterCounts,
  filterLineageForest,
  getEffectiveHealthState,
  type HealthState,
  isAlertTask,
  isProtectedTerminalTask,
  isTerminalTask,
  matchesHealthFilter,
  partitionTerminalTasks,
  type SubagentSummary,
  sortTasksBySeverity,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared/index";

function makeTask(
  overrides: Partial<TelemetryTask> & { conversationId: string; taskKey: string },
): TelemetryTask {
  return {
    taskStepIndex: 1,
    title: overrides.title ?? "run task",
    commandLine: overrides.commandLine ?? "echo ok",
    status: overrides.status ?? "running",
    logExists: true,
    logBytes: 512,
    quietDurationMs: 0,
    recentBytesPerSec: 128,
    undeliveredCount: 0,
    dualSource: overrides.dualSource ?? {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: overrides.status ?? "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeHealth(
  healthState: HealthState,
  extras?: Partial<NonNullable<TelemetryTask["health"]>>,
) {
  return {
    healthState,
    wakeupNeeded: false,
    probeMode: "win32_cim" as const,
    probeConfidence: "high" as const,
    listeningPorts: [],
    consecutiveZeroGrowth: 0,
    evaluatedAt: "2026-11-28T09:00:00Z",
    ...extras,
  };
}

function makeSession(
  overrides: Partial<TelemetrySession> & { conversationId: string },
): TelemetrySession {
  return {
    lastActivityAt: "2026-11-28T09:00:00Z",
    undeliveredCount: 0,
    subagents: [],
    tasks: [],
    ...overrides,
  };
}

function makeSubagent(
  overrides: Partial<SubagentSummary> & { conversationId: string },
): SubagentSummary {
  return {
    typeName: "explorer",
    role: "Researcher",
    state: "SUBAGENT_STATE_ALIVE",
    workspaceUris: ["file:///f:/workspace/agy-vitals"],
    ...overrides,
  };
}

function makeSnapshot(sessions: TelemetrySession[], tasks?: TelemetryTask[]): TelemetrySnapshot {
  const allTasks = tasks ?? sessions.flatMap((s) => s.tasks);
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-28T09:00:00Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T09:00:00Z",
      lastSuccessAt: "2026-11-28T09:00:00Z",
    },
    summary: {
      activeSessionCount: sessions.length,
      totalTaskCount: allTasks.length,
      runningTaskCount: 0,
      silentTaskCount: 0,
      discrepancyCount: 0,
      undeliveredCount: 0,
    },
    sessions,
    tasks: allTasks,
  };
}

describe("Phase 5 lineage tree engine: multi-level nesting & visual indent cap", () => {
  it("builds a 5-level hierarchy using parentConversationId rather than flattening via rootConversationId", () => {
    const root = makeSession({
      conversationId: "root",
      title: "Root Session",
      workspaceName: "agy-vitals",
      subagents: [makeSubagent({ conversationId: "l1", role: "Planner" })],
    });
    const l1 = makeSession({
      conversationId: "l1",
      parentConversationId: "root",
      rootConversationId: "root",
      subagents: [makeSubagent({ conversationId: "l2", role: "Worker" })],
    });
    const l2 = makeSession({
      conversationId: "l2",
      parentConversationId: "l1",
      rootConversationId: "root",
      subagents: [makeSubagent({ conversationId: "l3", role: "Verifier" })],
    });
    const l3 = makeSession({
      conversationId: "l3",
      parentConversationId: "l2",
      rootConversationId: "root",
      subagents: [makeSubagent({ conversationId: "l4", role: "Leaf Runner" })],
    });
    const l4 = makeSession({
      conversationId: "l4",
      parentConversationId: "l3",
      rootConversationId: "root",
      tasks: [
        makeTask({
          conversationId: "l4",
          taskKey: "l4/task-1",
          title: "Deep command",
          health: makeHealth("ACTIVE"),
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, l1, l2, l3, l4]));
    expect(forest.hasCycleWarning).toBe(false);
    expect(forest.roots).toHaveLength(1);

    const n0 = forest.roots[0];
    expect(n0.conversationId).toBe("root");
    expect(n0.depth).toBe(0);
    expect(n0.visualIndentDepth).toBe(0);
    expect(n0.children).toHaveLength(1);

    const n1 = n0.children[0];
    expect(n1.conversationId).toBe("l1");
    expect(n1.depth).toBe(1);
    expect(n1.visualIndentDepth).toBe(1);
    expect(n1.children).toHaveLength(1);

    const n2 = n1.children[0];
    expect(n2.conversationId).toBe("l2");
    expect(n2.depth).toBe(2);
    expect(n2.visualIndentDepth).toBe(2);
    expect(n2.children).toHaveLength(1);

    const n3 = n2.children[0];
    expect(n3.conversationId).toBe("l3");
    expect(n3.depth).toBe(3);
    expect(n3.visualIndentDepth).toBe(3);
    expect(n3.children).toHaveLength(1);

    const n4 = n3.children[0];
    expect(n4.conversationId).toBe("l4");
    expect(n4.depth).toBe(4);
    expect(n4.visualIndentDepth).toBe(3);
    expect(n4.tasks).toHaveLength(1);
  });
});

describe("Phase 5 lineage tree engine: virtual subagents & empty subagent partitioning (D-11)", () => {
  it("merges session-backed subagents, keeps alive empty virtual subagents, and separates killed empty subagents", () => {
    const root = makeSession({
      conversationId: "root",
      title: "Root",
      subagents: [
        makeSubagent({
          conversationId: "sub-backed",
          role: "Builder",
          typeName: "coder",
          state: "SUBAGENT_STATE_ALIVE",
        }),
        makeSubagent({
          conversationId: "sub-alive-empty",
          role: "Planner",
          typeName: "research",
          state: "SUBAGENT_STATE_ALIVE",
        }),
        makeSubagent({
          conversationId: "sub-killed-empty",
          role: "Old Scout",
          typeName: "explorer",
          state: "SUBAGENT_STATE_KILLED",
        }),
      ],
    });
    const backed = makeSession({
      conversationId: "sub-backed",
      parentConversationId: "root",
      tasks: [
        makeTask({
          conversationId: "sub-backed",
          taskKey: "sub-backed/task-1",
          health: makeHealth("ACTIVE"),
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, backed]));
    expect(forest.roots).toHaveLength(1);
    const rootNode = forest.roots[0];

    expect(rootNode.children.map((c) => c.conversationId)).toEqual([
      "sub-backed",
      "sub-alive-empty",
    ]);
    const backedNode = rootNode.children[0];
    expect(backedNode.isVirtual).toBe(false);
    expect(backedNode.subagent?.role).toBe("Builder");
    expect(backedNode.subagent?.typeName).toBe("coder");
    expect(backedNode.isAliveEmptySubagent).toBe(false);

    const aliveEmptyNode = rootNode.children[1];
    expect(aliveEmptyNode.isVirtual).toBe(true);
    expect(aliveEmptyNode.isAliveEmptySubagent).toBe(true);
    expect(aliveEmptyNode.defaultExpanded).toBe(true);

    expect(rootNode.pastEmptySubagents).toHaveLength(1);
    expect(rootNode.pastEmptySubagents[0].conversationId).toBe("sub-killed-empty");
    expect(rootNode.pastEmptySubagents[0].isVirtual).toBe(true);
    expect(rootNode.pastEmptySubagents[0].isAliveEmptySubagent).toBe(false);
  });
});

describe("Phase 5 lineage tree engine: cycle defense & orphan promotion", () => {
  it("breaks self-loops and mutual parent cycles safely without dropping tasks", () => {
    const selfLoop = makeSession({
      conversationId: "self",
      parentConversationId: "self",
      tasks: [
        makeTask({
          conversationId: "self",
          taskKey: "self/task-1",
          health: makeHealth("ACTIVE"),
        }),
      ],
    });
    const cycleA = makeSession({
      conversationId: "cycle-a",
      parentConversationId: "cycle-b",
      tasks: [
        makeTask({
          conversationId: "cycle-a",
          taskKey: "cycle-a/task-1",
          health: makeHealth("SILENT_COMPUTING"),
        }),
      ],
    });
    const cycleB = makeSession({
      conversationId: "cycle-b",
      parentConversationId: "cycle-a",
      tasks: [
        makeTask({
          conversationId: "cycle-b",
          taskKey: "cycle-b/task-1",
          health: makeHealth("DONE"),
          status: "completed",
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([selfLoop, cycleA, cycleB]));
    expect(forest.hasCycleWarning).toBe(true);
    expect(forest.cycleCount).toBeGreaterThanOrEqual(2);

    const collected = collectForestTasks(forest.roots);
    expect(collected.map((t) => t.taskKey).sort()).toEqual([
      "cycle-a/task-1",
      "cycle-b/task-1",
      "self/task-1",
    ]);
  });

  it("attaches detached children to rootConversationId and promotes true orphans to top-level", () => {
    const root = makeSession({
      conversationId: "root",
      title: "Root",
    });
    const detachedChild = makeSession({
      conversationId: "detached",
      parentConversationId: "missing-middle",
      rootConversationId: "root",
      tasks: [
        makeTask({
          conversationId: "detached",
          taskKey: "detached/task-1",
          health: makeHealth("ACTIVE"),
        }),
      ],
    });
    const orphanChild = makeSession({
      conversationId: "orphan",
      parentConversationId: "missing-root",
      tasks: [
        makeTask({
          conversationId: "orphan",
          taskKey: "orphan/task-1",
          health: makeHealth("SUSPECTED_DEADLOCK"),
          status: "silent",
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, detachedChild, orphanChild]));
    expect(forest.roots.map((r) => r.conversationId)).toEqual(["orphan", "root"]);

    const orphanNode = forest.roots[0];
    expect(orphanNode.isOrphaned).toBe(true);
    expect(orphanNode.depth).toBe(0);
    expect(orphanNode.tasks).toHaveLength(1);

    const rootNode = forest.roots[1];
    expect(rootNode.children).toHaveLength(1);
    expect(rootNode.children[0].conversationId).toBe("detached");
    expect(rootNode.children[0].detachedParentId).toBe("missing-middle");
    expect(rootNode.children[0].isOrphaned).toBe(false);
  });
});

describe("Phase 5 lineage tree engine: NEEDS_APPROVAL propagation & defaultExpanded (D-10, D-12)", () => {
  it("propagates NEEDS_APPROVAL counts bottom-up, forces ancestor expansion, and collapses killed terminal branches", () => {
    const root = makeSession({
      conversationId: "root",
      subagents: [
        makeSubagent({ conversationId: "l1", state: "SUBAGENT_STATE_KILLED" }),
        makeSubagent({ conversationId: "killed-done", state: "SUBAGENT_STATE_KILLED" }),
      ],
    });
    const l1 = makeSession({
      conversationId: "l1",
      parentConversationId: "root",
      subagents: [makeSubagent({ conversationId: "l2", state: "SUBAGENT_STATE_KILLED" })],
    });
    const l2 = makeSession({
      conversationId: "l2",
      parentConversationId: "l1",
      subagents: [makeSubagent({ conversationId: "l3", state: "SUBAGENT_STATE_ALIVE" })],
    });
    const l3 = makeSession({
      conversationId: "l3",
      parentConversationId: "l2",
      hasPendingApproval: true,
      tasks: [
        makeTask({
          conversationId: "l3",
          taskKey: "l3/approval-1",
          status: "pending",
          isApprovalPending: true,
          health: makeHealth("NEEDS_APPROVAL", { rootCause: "APPROVAL_GATE" }),
        }),
      ],
    });
    const killedDone = makeSession({
      conversationId: "killed-done",
      parentConversationId: "root",
      lsRunState: "RUN_STATE_IDLE",
      tasks: [
        makeTask({
          conversationId: "killed-done",
          taskKey: "kd/task-1",
          status: "completed",
          health: makeHealth("DONE"),
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, l1, l2, l3, killedDone]));
    expect(forest.totalPendingApprovalCount).toBe(1);

    const nRoot = forest.roots[0];
    expect(nRoot.subtreePendingApprovalCount).toBe(1);
    expect(nRoot.hasPendingApprovalInSubtree).toBe(true);
    expect(nRoot.forceExpanded).toBe(true);
    expect(nRoot.defaultExpanded).toBe(true);

    const nL1 = nRoot.children[0];
    expect(nL1.conversationId).toBe("l1");
    expect(nL1.subtreePendingApprovalCount).toBe(1);
    expect(nL1.forceExpanded).toBe(true);
    expect(nL1.defaultExpanded).toBe(true);

    const nL2 = nL1.children[0];
    expect(nL2.conversationId).toBe("l2");
    expect(nL2.subtreePendingApprovalCount).toBe(1);
    expect(nL2.forceExpanded).toBe(true);
    expect(nL2.defaultExpanded).toBe(true);

    const nL3 = nL2.children[0];
    expect(nL3.conversationId).toBe("l3");
    expect(nL3.directPendingApprovalCount).toBe(1);
    expect(nL3.subtreePendingApprovalCount).toBe(1);
    expect(nL3.forceExpanded).toBe(true);
    expect(nL3.defaultExpanded).toBe(true);

    const nKilledDone = nRoot.children[1];
    expect(nKilledDone.conversationId).toBe("killed-done");
    expect(nKilledDone.forceExpanded).toBe(false);
    expect(nKilledDone.defaultExpanded).toBe(false);

    // Session with hasPendingApproval=true and 0 tasks still propagates >= 1
    const zeroTaskApproval = makeSession({
      conversationId: "root-zero",
      hasPendingApproval: true,
      tasks: [],
    });
    const zeroForest = buildLineageForest(makeSnapshot([zeroTaskApproval]));
    expect(zeroForest.totalPendingApprovalCount).toBe(1);
    expect(zeroForest.roots[0].directPendingApprovalCount).toBe(1);
    expect(zeroForest.roots[0].forceExpanded).toBe(true);
  });
});

describe("Phase 5 lineage tree engine: severity ranking, filter counts, terminal folding & tree filtering", () => {
  it("deduplicates alerts count, partitions >3 ordinary terminal tasks, and preserves protected terminal tasks", () => {
    const deadlockWakeupDiscrepancy = makeTask({
      conversationId: "s1",
      taskKey: "s1/t-deadlock",
      taskStepIndex: 1,
      status: "silent",
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "silent",
        hasDiscrepancy: true,
      },
      health: makeHealth("SUSPECTED_DEADLOCK", { wakeupNeeded: true }),
    });
    const doneWithWakeup = makeTask({
      conversationId: "s1",
      taskKey: "s1/t-done-wakeup",
      taskStepIndex: 2,
      status: "completed",
      finishedAt: "2026-11-28T08:00:00Z",
      health: makeHealth("DONE", { wakeupNeeded: true, wakeupReason: "ls_running_fs_terminal" }),
    });
    const activeTask = makeTask({
      conversationId: "s1",
      taskKey: "s1/t-active",
      taskStepIndex: 3,
      status: "running",
      health: makeHealth("ACTIVE"),
    });
    const doneTasks = [1, 2, 3, 4, 5].map((i) =>
      makeTask({
        conversationId: "s1",
        taskKey: `s1/t-done-${i}`,
        taskStepIndex: 10 + i,
        status: "completed",
        finishedAt: `2026-11-28T08:0${i}:00Z`,
        health: makeHealth("DONE"),
      }),
    );

    const allTasks = [...doneTasks, activeTask, doneWithWakeup, deadlockWakeupDiscrepancy];
    const counts = computeHealthFilterCounts(allTasks);
    expect(counts).toEqual({
      all: 8,
      alerts: 2, // deadlockWakeupDiscrepancy (count=1 deduplicated) + doneWithWakeup (count=1)
      ACTIVE: 1,
      SILENT_COMPUTING: 0,
      NEEDS_APPROVAL: 0,
      SUSPECTED_DEADLOCK: 1,
      ZOMBIE_STALE: 0,
      terminal: 6,
    });

    expect(getEffectiveHealthState(doneWithWakeup)).toBe("DONE");
    expect(isAlertTask(deadlockWakeupDiscrepancy)).toBe(true);
    expect(isTerminalTask(doneWithWakeup)).toBe(true);
    expect(isProtectedTerminalTask(doneWithWakeup)).toBe(true);
    expect(matchesHealthFilter(doneWithWakeup, "alerts")).toBe(true);
    expect(matchesHealthFilter(doneWithWakeup, "terminal")).toBe(true);

    const sorted = sortTasksBySeverity(allTasks);
    expect(sorted[0].taskKey).toBe("s1/t-deadlock");
    expect(sorted[1].taskKey).toBe("s1/t-done-wakeup");
    expect(sorted[2].taskKey).toBe("s1/t-active");

    const partitioned = partitionTerminalTasks(sorted, {
      collapseTerminal: true,
      activeFilter: "all",
    });
    expect(partitioned.visibleTasks.map((t) => t.taskKey)).toEqual([
      "s1/t-deadlock",
      "s1/t-done-wakeup",
      "s1/t-active",
      "s1/t-done-5",
      "s1/t-done-4",
      "s1/t-done-3",
    ]);
    expect(partitioned.collapsedTasks.map((t) => t.taskKey)).toEqual([
      "s1/t-done-2",
      "s1/t-done-1",
    ]);

    // When activeFilter === "terminal", terminal tasks must NOT be collapsed
    const terminalFiltered = partitionTerminalTasks(sorted, {
      collapseTerminal: true,
      activeFilter: "terminal",
    });
    expect(terminalFiltered.collapsedTasks).toHaveLength(0);
    expect(terminalFiltered.visibleTasks).toHaveLength(allTasks.length);
  });

  it("sorts root sessions by severity -> active -> alive -> activity and preserves ancestor paths during filterLineageForest", () => {
    const healthyRoot = makeSession({
      conversationId: "healthy",
      title: "Healthy Workspace",
      lastActivityAt: "2026-11-28T09:50:00Z",
      tasks: [
        makeTask({
          conversationId: "healthy",
          taskKey: "healthy/t1",
          commandLine: "npm run lint",
          status: "completed",
          health: makeHealth("DONE"),
        }),
      ],
    });

    const approvalRoot = makeSession({
      conversationId: "approval-root",
      title: "Feature Branch",
      lastActivityAt: "2026-11-28T08:00:00Z",
      subagents: [makeSubagent({ conversationId: "approval-child", role: "Deployer" })],
    });
    const approvalChild = makeSession({
      conversationId: "approval-child",
      parentConversationId: "approval-root",
      tasks: [
        makeTask({
          conversationId: "approval-child",
          taskKey: "approval-child/t1",
          title: "Deploy release",
          commandLine: "powershell -File deploy-prod.ps1",
          status: "pending",
          isApprovalPending: true,
          health: makeHealth("NEEDS_APPROVAL"),
        }),
      ],
    });

    const deadlockRoot = makeSession({
      conversationId: "deadlock-root",
      title: "Stuck Build",
      lastActivityAt: "2026-11-28T07:00:00Z",
      tasks: [
        makeTask({
          conversationId: "deadlock-root",
          taskKey: "deadlock-root/t1",
          status: "silent",
          health: makeHealth("SUSPECTED_DEADLOCK"),
        }),
      ],
    });

    const forest = buildLineageForest(
      makeSnapshot([healthyRoot, approvalRoot, approvalChild, deadlockRoot]),
    );
    expect(forest.roots.map((r) => r.conversationId)).toEqual([
      "deadlock-root",
      "approval-root",
      "healthy",
    ]);

    const approvalOnly = filterLineageForest(forest, { healthFilter: "NEEDS_APPROVAL" });
    expect(approvalOnly.roots).toHaveLength(1);
    expect(approvalOnly.roots[0].conversationId).toBe("approval-root");
    expect(approvalOnly.roots[0].children).toHaveLength(1);
    expect(approvalOnly.roots[0].children[0].conversationId).toBe("approval-child");
    expect(approvalOnly.roots[0].subtreePendingApprovalCount).toBe(1);
    expect(approvalOnly.roots[0].forceExpanded).toBe(true);

    const keywordMatch = filterLineageForest(forest, { keyword: "deploy-prod" });
    expect(keywordMatch.roots).toHaveLength(1);
    expect(keywordMatch.roots[0].conversationId).toBe("approval-root");
    expect(keywordMatch.roots[0].children[0].tasks[0].taskKey).toBe("approval-child/t1");
  });
});
