import { describe, expect, it } from "vitest";
import {
  COMPACT_WIRE_COMMAND_LINE_CHARS,
  COMPACT_WIRE_TITLE_CHARS,
  fitTelemetrySnapshotUnderBudget,
  MAX_WIRE_COMMAND_LINE_CHARS,
  MAX_WIRE_TITLE_CHARS,
  measureResponseBytes,
} from "../../src/server/mcp/telemetry-budget";
import {
  buildLineageForest,
  isTelemetrySnapshot,
  type SubagentSummary,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared/index";

const MAX_TELEMETRY_SNAPSHOT_BYTES = 512 * 1024;

function formatTestTelemetryText(snapshot: TelemetrySnapshot): string {
  return [
    "AGY Vitals Telemetry",
    `mode=${snapshot.conversationStatus.mode}`,
    `sessions=${snapshot.summary.activeSessionCount}`,
    `tasks=${snapshot.summary.totalTaskCount}`,
    `running=${snapshot.summary.runningTaskCount}`,
    `discrepancies=${snapshot.summary.discrepancyCount}`,
  ].join(" | ");
}

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1/task-1",
    conversationId: "conv-1",
    taskStepIndex: 1,
    title: "Run background check",
    commandLine: "npm run test",
    startedAt: "2026-12-16T10:00:00.000Z",
    finishedAt: "2026-12-16T10:01:00.000Z",
    exitCode: 0,
    status: "completed",
    logPath: "C:\\Users\\dev\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-1.log",
    logExists: true,
    logBytes: 2048,
    lastLogGrowthAt: "2026-12-16T10:01:00.000Z",
    quietDurationMs: 5000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_IDLE",
      fsStatus: "completed",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeSession(
  conversationId: string,
  tasks: TelemetryTask[],
  overrides: Partial<TelemetrySession> = {},
): TelemetrySession {
  return {
    conversationId,
    workspaceName: "agy-vitals",
    title: `Session ${conversationId}`,
    lsRunState: "RUN_STATE_IDLE",
    lastActivityAt: "2026-12-16T10:01:00.000Z",
    undeliveredCount: 0,
    subagents: [],
    tasks,
    ...overrides,
  };
}

function makeSnapshot(
  sessions: TelemetrySession[],
  tasks: TelemetryTask[],
  overrides: Partial<TelemetrySnapshot> = {},
): TelemetrySnapshot {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-16T10:05:00.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-12-16T10:05:00.000Z",
      lastSuccessAt: "2026-12-16T10:05:00.000Z",
      endpoint: "http://localhost:5387",
    },
    summary: {
      activeSessionCount: sessions.length,
      totalTaskCount: tasks.length,
      runningTaskCount: tasks.filter((t) => t.status === "running").length,
      silentTaskCount: tasks.filter((t) => t.status === "silent").length,
      discrepancyCount: tasks.filter((t) => t.dualSource.hasDiscrepancy).length,
      undeliveredCount: tasks.reduce((sum, t) => sum + t.undeliveredCount, 0),
      healthCounts: {
        ACTIVE: tasks.filter((t) => t.health?.healthState === "ACTIVE").length,
        SILENT_COMPUTING: tasks.filter((t) => t.health?.healthState === "SILENT_COMPUTING").length,
        NEEDS_APPROVAL: tasks.filter((t) => t.health?.healthState === "NEEDS_APPROVAL").length,
        SUSPECTED_DEADLOCK: tasks.filter((t) => t.health?.healthState === "SUSPECTED_DEADLOCK")
          .length,
        ZOMBIE_STALE: tasks.filter((t) => t.health?.healthState === "ZOMBIE_STALE").length,
        DONE: tasks.filter((t) => t.status === "completed").length,
        FAILED: tasks.filter((t) => t.status === "failed").length,
      },
      wakeupNeededCount: tasks.filter((t) => t.health?.wakeupNeeded === true).length,
      probeMode: "win32_cim",
    },
    sessions,
    tasks,
    ...overrides,
  };
}

describe("fitTelemetrySnapshotUnderBudget", () => {
  it("Stage 0 deduplicates sessions[].tasks without mutating input and preserves lossless buildLineageForest", () => {
    const longCmd = "echo ".padEnd(700, "x");
    const longTitle = "Very long command title ".padEnd(260, "t");
    const rootTask = makeTask({
      taskKey: "root-1/task-1",
      conversationId: "root-1",
      taskStepIndex: 1,
      title: longTitle,
      commandLine: longCmd,
      status: "running",
      dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "running", hasDiscrepancy: false },
      health: {
        healthState: "ACTIVE",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-12-16T10:05:00.000Z",
        processTree: {
          rootPid: 4242,
          rootName: "node.exe",
          rootCommandLineRedacted: longCmd,
          descendantPids: [4243],
          orphanPids: [],
          totalProcessCount: 2,
          hasOrphanGrandchild: false,
        },
      },
    });
    const subTask = makeTask({
      taskKey: "sub-1/task-2",
      conversationId: "sub-1",
      parentConversationId: "root-1",
      taskStepIndex: 2,
      title: "Subagent verification",
    });

    const rootSession = makeSession("root-1", [rootTask], {
      subagents: [
        {
          conversationId: "sub-1",
          typeName: "research",
          role: "Explorer",
          state: "SUBAGENT_STATE_ALIVE",
          spawnStepIndex: 3,
          workspaceUris: ["file:///f:/neiproj/agy-vitals"],
        },
      ],
    });
    const subSession = makeSession("sub-1", [subTask], {
      parentConversationId: "root-1",
      rootConversationId: "root-1",
    });

    const original = makeSnapshot([rootSession, subSession], [rootTask, subTask]);
    const originalSerialized = JSON.stringify(original);
    const originalForest = buildLineageForest(original);

    const fitted = fitTelemetrySnapshotUnderBudget({
      snapshot: original,
      formatText: formatTestTelemetryText,
      toolName: "vitals_list_tasks",
      budgetBytes: MAX_TELEMETRY_SNAPSHOT_BYTES,
    });

    expect(fitted.trimmed).toBe(false);
    expect(JSON.stringify(original)).toBe(originalSerialized);
    expect(isTelemetrySnapshot(fitted.structuredContent)).toBe(true);

    const outSnapshot = fitted.structuredContent as unknown as TelemetrySnapshot;
    expect(outSnapshot.sessions.every((s) => s.tasks.length === 0)).toBe(true);
    expect(outSnapshot.tasks).toHaveLength(2);
    expect(outSnapshot.tasks[0]?.commandLine?.length).toBe(MAX_WIRE_COMMAND_LINE_CHARS);
    expect(outSnapshot.tasks[0]?.commandLine?.endsWith("…")).toBe(true);
    expect(outSnapshot.tasks[0]?.title.length).toBe(MAX_WIRE_TITLE_CHARS);
    expect(outSnapshot.tasks[0]?.health?.processTree?.rootCommandLineRedacted?.length).toBe(
      MAX_WIRE_COMMAND_LINE_CHARS,
    );

    const outForest = buildLineageForest(outSnapshot);
    expect(outForest.totalSessionCount).toBe(originalForest.totalSessionCount);
    expect(outForest.totalTaskCount).toBe(originalForest.totalTaskCount);
    expect(outForest.roots.map((r) => r.conversationId)).toEqual(
      originalForest.roots.map((r) => r.conversationId),
    );
    expect(outForest.roots[0]?.tasks.map((t) => t.taskKey)).toEqual(
      originalForest.roots[0]?.tasks.map((t) => t.taskKey),
    );
    expect(outForest.roots[0]?.children[0]?.tasks.map((t) => t.taskKey)).toEqual(
      originalForest.roots[0]?.children[0]?.tasks.map((t) => t.taskKey),
    );
  });

  it("compacts realistic heavy multi-session snapshot (> 900 KB raw) well below 512 KiB while preserving summary counts", () => {
    const hugeCmd = "node scripts/heavy-runner.mjs --payload=".padEnd(2100, "a");
    const sessions: TelemetrySession[] = [];
    const allTasks: TelemetryTask[] = [];

    for (let sIdx = 0; sIdx < 20; sIdx += 1) {
      const convId = `conv-heavy-${String(sIdx).padStart(2, "0")}`;
      const sessionTasks: TelemetryTask[] = [];
      for (let tIdx = 0; tIdx < 12; tIdx += 1) {
        const task = makeTask({
          taskKey: `${convId}/task-${tIdx}`,
          conversationId: convId,
          taskStepIndex: tIdx + 1,
          title: `Heavy terminal task ${tIdx} in session ${sIdx}`,
          commandLine: hugeCmd,
          finishedAt: new Date(
            Date.parse("2026-12-16T00:00:00.000Z") + tIdx * 60_000,
          ).toISOString(),
        });
        sessionTasks.push(task);
        allTasks.push(task);
      }

      const subagents: SubagentSummary[] = [];
      if (sIdx < 4) {
        for (let subIdx = 0; subIdx < 40; subIdx += 1) {
          subagents.push({
            conversationId: `${convId}-empty-sub-${subIdx}`,
            typeName: "worker",
            role: "Subagent Worker",
            state: "SUBAGENT_STATE_ALIVE",
            spawnStepIndex: subIdx + 1,
            workspaceUris: [
              `file:///f:/neiproj/agy-vitals/workspace-${sIdx}-${subIdx}`,
              `file:///f:/neiproj/agy-vitals/extra-${sIdx}-${subIdx}`,
            ],
          });
        }
      }

      sessions.push(makeSession(convId, sessionTasks, { subagents }));
    }

    const heavySnapshot = makeSnapshot(sessions, allTasks, {
      focusedConversationId: "conv-heavy-00",
    });
    const rawBytes = measureResponseBytes({
      content: [{ type: "text", text: formatTestTelemetryText(heavySnapshot) }],
      structuredContent: heavySnapshot,
    });
    expect(rawBytes).toBeGreaterThan(900_000);

    const fitted = fitTelemetrySnapshotUnderBudget({
      snapshot: heavySnapshot,
      formatText: formatTestTelemetryText,
      toolName: "vitals_list_tasks",
      budgetBytes: MAX_TELEMETRY_SNAPSHOT_BYTES,
    });

    const outBytes = measureResponseBytes({
      content: fitted.content,
      structuredContent: fitted.structuredContent,
    });
    expect(outBytes).toBeLessThan(MAX_TELEMETRY_SNAPSHOT_BYTES);
    expect(isTelemetrySnapshot(fitted.structuredContent)).toBe(true);

    const outSnapshot = fitted.structuredContent as unknown as TelemetrySnapshot;
    expect(outSnapshot.summary.totalTaskCount).toBe(240);
    expect(outSnapshot.summary.activeSessionCount).toBe(20);
    expect(fitted.content[0]?.text).toContain("tasks=240");
  });

  it("prioritizes protected alert/active tasks and focused session tasks ahead of non-focused terminal tasks in Stage 2/3", () => {
    const focusedConv = "conv-focused";
    const otherConv = "conv-other";
    const referencedSubByTask = "sub-with-task";
    const referencedSubBySession = "sub-with-session";

    const makeHealth = (
      healthState: NonNullable<TelemetryTask["health"]>["healthState"],
      wakeupNeeded = false,
    ): TelemetryTask["health"] => ({
      healthState,
      wakeupNeeded,
      probeMode: "win32_cim",
      probeConfidence: "high",
      listeningPorts: [],
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-12-16T10:04:00.000Z",
      summary: "Diagnostic summary ".padEnd(220, "s"),
      processTree: {
        rootPid: 9001,
        rootName: "cmd.exe",
        rootCommandLineRedacted: "cmd /c long-running-command ".padEnd(350, "c"),
        descendantPids: [],
        orphanPids: [],
        totalProcessCount: 1,
        hasOrphanGrandchild: false,
      },
    });

    const protectedTasks: TelemetryTask[] = [
      makeTask({
        taskKey: `${otherConv}/running`,
        conversationId: otherConv,
        taskStepIndex: 1,
        status: "running",
        dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "running", hasDiscrepancy: false },
        health: makeHealth("ACTIVE"),
      }),
      makeTask({
        taskKey: `${otherConv}/deadlock`,
        conversationId: otherConv,
        taskStepIndex: 2,
        status: "silent",
        dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "silent", hasDiscrepancy: false },
        health: makeHealth("SUSPECTED_DEADLOCK", true),
      }),
      makeTask({
        taskKey: `${otherConv}/approval`,
        conversationId: otherConv,
        taskStepIndex: 3,
        status: "pending",
        isApprovalPending: true,
        dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "pending", hasDiscrepancy: false },
        health: makeHealth("NEEDS_APPROVAL"),
      }),
      makeTask({
        taskKey: `${referencedSubByTask}/wakeup`,
        conversationId: referencedSubByTask,
        parentConversationId: focusedConv,
        taskStepIndex: 4,
        status: "completed",
        dualSource: {
          lsRunState: "RUN_STATE_RUNNING",
          fsStatus: "completed",
          hasDiscrepancy: true,
        },
        health: makeHealth("DONE", true),
      }),
    ];

    const focusedTerminalTasks: TelemetryTask[] = Array.from({ length: 4 }, (_, i) =>
      makeTask({
        taskKey: `${focusedConv}/done-${i}`,
        conversationId: focusedConv,
        taskStepIndex: 10 + i,
        title: `Focused terminal ${i} `.padEnd(180, "f"),
        commandLine: `echo focused-${i} `.padEnd(360, "z"),
        finishedAt: new Date(Date.parse("2026-12-16T09:00:00.000Z") + i * 60_000).toISOString(),
      }),
    );

    const otherTerminalTasks: TelemetryTask[] = Array.from({ length: 60 }, (_, i) =>
      makeTask({
        taskKey: `${otherConv}/done-${i}`,
        conversationId: otherConv,
        taskStepIndex: 100 + i,
        title: `Other terminal ${i} `.padEnd(180, "o"),
        commandLine: `echo other-${i} `.padEnd(360, "q"),
        finishedAt: new Date(Date.parse("2026-12-16T01:00:00.000Z") + i * 60_000).toISOString(),
      }),
    );

    const subagents: SubagentSummary[] = [
      {
        conversationId: referencedSubByTask,
        typeName: "worker",
        role: "Tasked subagent",
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 1,
        workspaceUris: ["file:///f:/neiproj/agy-vitals"],
      },
      {
        conversationId: referencedSubBySession,
        typeName: "worker",
        role: "Session subagent",
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 2,
        workspaceUris: ["file:///f:/neiproj/agy-vitals"],
      },
      ...Array.from({ length: 50 }, (_, i) => ({
        conversationId: `empty-sub-${i}`,
        typeName: "worker",
        role: `Empty subagent ${i}`,
        state: "SUBAGENT_STATE_ALIVE",
        spawnStepIndex: 10 + i,
        workspaceUris: ["file:///f:/neiproj/agy-vitals/long/workspace/uri/path"],
      })),
    ];

    const allTasks = [...protectedTasks, ...focusedTerminalTasks, ...otherTerminalTasks];
    const sessions = [
      makeSession(focusedConv, [], { subagents }),
      makeSession(otherConv, []),
      makeSession(referencedSubBySession, [], {
        parentConversationId: focusedConv,
        rootConversationId: focusedConv,
      }),
    ];
    const catalog = Array.from({ length: 16 }, (_, i) => ({
      conversationId: i === 0 ? focusedConv : `catalog-conv-${i}`,
      title: `Catalog ${i}`,
      lastActivityAt: new Date(Date.parse("2026-12-16T00:00:00.000Z") + i * 60_000).toISOString(),
      inActiveWindow: true,
    }));

    const snapshot = makeSnapshot(sessions, allTasks, {
      focusedConversationId: focusedConv,
      sessionCatalog: catalog,
    });

    const tightBudget = 24_000;
    const fitted = fitTelemetrySnapshotUnderBudget({
      snapshot,
      formatText: formatTestTelemetryText,
      toolName: "vitals_list_tasks",
      budgetBytes: tightBudget,
    });

    expect(fitted.trimmed).toBe(true);
    const outBytes = measureResponseBytes({
      content: fitted.content,
      structuredContent: fitted.structuredContent,
    });
    expect(outBytes).toBeLessThan(tightBudget);
    expect(isTelemetrySnapshot(fitted.structuredContent)).toBe(true);

    const out = fitted.structuredContent as unknown as TelemetrySnapshot;
    const outKeys = new Set(out.tasks.map((t) => t.taskKey));

    // All protected and focused terminal tasks must be preserved ahead of other terminal tasks.
    for (const task of protectedTasks) {
      expect(outKeys.has(task.taskKey)).toBe(true);
    }
    for (const task of focusedTerminalTasks) {
      expect(outKeys.has(task.taskKey)).toBe(true);
    }

    // Compacted text lengths from Stage 1 must be applied.
    const deadlockOut = out.tasks.find((t) => t.taskKey === `${otherConv}/deadlock`);
    expect(deadlockOut?.health?.processTree?.rootCommandLineRedacted?.length).toBeLessThanOrEqual(
      COMPACT_WIRE_COMMAND_LINE_CHARS,
    );
    expect(focusedTerminalTasks[0]?.title.length).toBeGreaterThan(COMPACT_WIRE_TITLE_CHARS);
    const focusedOut = out.tasks.find((t) => t.taskKey === `${focusedConv}/done-0`);
    expect(focusedOut?.title.length).toBeLessThanOrEqual(COMPACT_WIRE_TITLE_CHARS);

    // Referenced subagents must never be dropped when trimming empty historical subagents.
    const focusedSessionOut = out.sessions.find((s) => s.conversationId === focusedConv);
    const keptSubIds = new Set(focusedSessionOut?.subagents.map((s) => s.conversationId));
    expect(keptSubIds.has(referencedSubByTask)).toBe(true);
    expect(keptSubIds.has(referencedSubBySession)).toBe(true);
    expect(focusedSessionOut?.subagents.every((s) => s.workspaceUris.length === 0)).toBe(true);

    // Summary totals must remain faithful to the original snapshot.
    expect(out.summary.totalTaskCount).toBe(allTasks.length);
  });

  it("handles Stage 4 extreme fallback by severity rank and throws standard budget error if budget is impossibly small", () => {
    const conv = "conv-extreme";
    const activeTasks = Array.from({ length: 12 }, (_, i) =>
      makeTask({
        taskKey: `${conv}/active-${i}`,
        conversationId: conv,
        taskStepIndex: i + 1,
        status: "running",
        commandLine: `npm run worker-${i} `.padEnd(240, "a"),
        dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "running", hasDiscrepancy: false },
        health: {
          healthState: "ACTIVE",
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 0,
          evaluatedAt: "2026-12-16T10:04:00.000Z",
        },
      }),
    );
    const deadlockTask = makeTask({
      taskKey: `${conv}/deadlock`,
      conversationId: conv,
      taskStepIndex: 99,
      status: "silent",
      dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "silent", hasDiscrepancy: false },
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        wakeupNeeded: true,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 5,
        evaluatedAt: "2026-12-16T10:04:00.000Z",
      },
    });

    const snapshot = makeSnapshot([makeSession(conv, [])], [...activeTasks, deadlockTask], {
      focusedConversationId: conv,
      focusedSessionIds: [conv, ...Array.from({ length: 45 }, (_, i) => `stale-focused-${i}`)],
      sessionCatalog: Array.from({ length: 20 }, (_, i) => ({
        conversationId: i === 0 ? conv : `stale-cat-${i}`,
        lastActivityAt: "2026-12-16T10:00:00.000Z",
        inActiveWindow: true,
      })),
    });

    const stage4Budget = 6_000;
    const fitted = fitTelemetrySnapshotUnderBudget({
      snapshot,
      formatText: formatTestTelemetryText,
      toolName: "vitals_retry_conversation",
      budgetBytes: stage4Budget,
    });

    expect(fitted.trimmed).toBe(true);
    expect(
      measureResponseBytes({
        content: fitted.content,
        structuredContent: fitted.structuredContent,
      }),
    ).toBeLessThan(stage4Budget);
    expect(isTelemetrySnapshot(fitted.structuredContent)).toBe(true);

    const out = fitted.structuredContent as unknown as TelemetrySnapshot;
    expect(out.focusedSessionIds?.length).toBeLessThanOrEqual(32);
    expect(out.sessionCatalog?.every((entry) => entry.conversationId === conv)).toBe(true);
    expect(out.tasks.some((t) => t.taskKey === `${conv}/deadlock`)).toBe(true);

    expect(() =>
      fitTelemetrySnapshotUnderBudget({
        snapshot,
        formatText: formatTestTelemetryText,
        toolName: "vitals_list_tasks",
        budgetBytes: 200,
      }),
    ).toThrow(/Tool vitals_list_tasks payload \(\d+ bytes\) exceeds 200 byte budget/);
  });

  it("shallow-clones health.wslGuest so wire output preserves it without sharing references", () => {
    const wslGuest = {
      probeStatus: "ok" as const,
      verdict: "remote_wait" as const,
      distro: "Ubuntu-24.04",
      leafPid: 5510,
      leafComm: "ssh",
      wchan: "do_poll",
      stdinKind: "dev_null" as const,
      establishedTcpCount: 1,
      sampledAt: "2026-12-24T10:00:00.000Z",
      consecutiveZeroGrowth: 1,
    };

    const task = makeTask({
      taskKey: "conv-wsl/task-1",
      conversationId: "conv-wsl",
      status: "silent",
      dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "silent", hasDiscrepancy: false },
      health: {
        healthState: "SILENT_COMPUTING",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        boundaryKind: "wsl_vm",
        wslGuest,
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-12-24T10:00:00.000Z",
      },
    });

    const snapshot = makeSnapshot([makeSession("conv-wsl", [task])], [task]);
    const fitted = fitTelemetrySnapshotUnderBudget({
      snapshot,
      formatText: formatTestTelemetryText,
      toolName: "vitals_list_tasks",
      budgetBytes: MAX_TELEMETRY_SNAPSHOT_BYTES,
    });

    expect(isTelemetrySnapshot(fitted.structuredContent)).toBe(true);
    const outSnapshot = fitted.structuredContent as unknown as TelemetrySnapshot;
    const outGuest = outSnapshot.tasks[0]?.health?.wslGuest;
    expect(outGuest).toEqual(wslGuest);
    expect(outGuest).not.toBe(wslGuest);
  });
});
