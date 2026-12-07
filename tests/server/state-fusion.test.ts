import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectSessionDiscrepancy,
  detectTaskDiscrepancy,
  fuseTelemetryState,
} from "../../src/server/telemetry/state-fusion";
import {
  type BridgeEvent,
  type ConversationRecord,
  type ConversationServiceStatus,
  type FsSessionTelemetry,
  type FsTaskTelemetry,
  isTelemetrySnapshot,
} from "../../src/shared/index";

function makeTask(overrides: Partial<FsTaskTelemetry> = {}): FsTaskTelemetry {
  const step = overrides.taskStepIndex ?? 10;
  const convId = overrides.conversationId ?? "conv-1";
  return {
    taskKey: overrides.taskKey ?? `${convId}/task-${step}`,
    conversationId: convId,
    taskStepIndex: step,
    title: overrides.title ?? `Task ${step}`,
    status: overrides.status ?? "running",
    logExists: overrides.logExists ?? true,
    logBytes: overrides.logBytes ?? 1024,
    quietDurationMs: overrides.quietDurationMs ?? 500,
    recentBytesPerSec: overrides.recentBytesPerSec ?? 256,
    ...overrides,
  };
}

function makeSession(overrides: Partial<FsSessionTelemetry> = {}): FsSessionTelemetry {
  return {
    conversationId: overrides.conversationId ?? "conv-1",
    brainDir: overrides.brainDir ?? "C:\\Users\\alice\\.gemini\\antigravity\\brain\\conv-1",
    ...(overrides.workspaceName !== undefined ? { workspaceName: overrides.workspaceName } : {}),
    ...(overrides.annotationTitle !== undefined
      ? { annotationTitle: overrides.annotationTitle }
      : {}),
    ...(overrides.sessionTitle !== undefined ? { sessionTitle: overrides.sessionTitle } : {}),
    ...(overrides.lastUserViewTimeMs !== undefined
      ? { lastUserViewTimeMs: overrides.lastUserViewTimeMs }
      : {}),
    lastActivityAt: overrides.lastActivityAt ?? "2026-11-27T01:00:00.000Z",
    undeliveredCount: overrides.undeliveredCount ?? 0,
    tasks: overrides.tasks ?? [],
    subagents: overrides.subagents ?? [],
    hasPendingApproval: overrides.hasPendingApproval ?? false,
    ...(overrides.resolvedStepIndices !== undefined
      ? { resolvedStepIndices: overrides.resolvedStepIndices }
      : {}),
    ...(overrides.pendingRunCommands !== undefined
      ? { pendingRunCommands: overrides.pendingRunCommands }
      : {}),
  };
}

const LS_CONNECTED: ConversationServiceStatus = {
  mode: "ls_and_fs",
  lastAttemptAt: "2026-11-27T01:10:00.000Z",
  lastSuccessAt: "2026-11-27T01:10:00.000Z",
  endpoint: "localhost:9335",
};

const FS_ONLY_STATUS: ConversationServiceStatus = {
  mode: "fs_only",
  degradedReason: "missing_env",
  degradedDetail: "Missing ANTIGRAVITY_CSRF_TOKEN",
  lastAttemptAt: "2026-11-27T01:10:00.000Z",
};

describe("detectTaskDiscrepancy & detectSessionDiscrepancy", () => {
  it("flags LS: RUNNING / FS: Completed and LS: RUNNING / FS: Failed per D-09", () => {
    const completedTask = makeTask({ status: "completed", finishedAt: "2026-11-27T01:05:00Z" });
    const failedTask = makeTask({
      taskStepIndex: 11,
      status: "failed",
      exitCode: 1,
      finishedAt: "2026-11-27T01:06:00Z",
    });

    const completedDisc = detectTaskDiscrepancy("RUN_STATE_RUNNING", completedTask, false, 0);
    expect(completedDisc).toMatchObject({
      kind: "ls_running_fs_completed",
      label: "LS: RUNNING / FS: Completed",
      severity: "warn",
    });

    const failedDisc = detectTaskDiscrepancy("RUN_STATE_RUNNING", failedTask, false, 1);
    expect(failedDisc).toMatchObject({
      kind: "ls_running_fs_failed",
      label: "LS: RUNNING / FS: Failed",
      severity: "err",
    });

    // When another task in the session is still running, completed task should not trigger false positive.
    expect(detectTaskDiscrepancy("RUN_STATE_RUNNING", completedTask, true, 0)).toBeUndefined();
  });

  it("flags LS: IDLE / FS: Running and LS: RUNNING / FS: Undelivered", () => {
    const runningTask = makeTask({ status: "running" });
    const idleDisc = detectTaskDiscrepancy("RUN_STATE_IDLE", runningTask, true, 0);
    expect(idleDisc).toMatchObject({
      kind: "ls_idle_fs_running",
      label: "LS: IDLE / FS: Running",
      severity: "warn",
    });

    const undeliveredSession = makeSession({
      conversationId: "conv-undelivered",
      undeliveredCount: 2,
      tasks: [],
    });
    const sessionDisc = detectSessionDiscrepancy("RUN_STATE_RUNNING", undeliveredSession);
    expect(sessionDisc).toMatchObject({
      kind: "ls_running_fs_idle_undelivered",
      label: "LS: RUNNING / FS: Undelivered",
      severity: "warn",
    });
  });
});

describe("fuseTelemetryState", () => {
  it("aggregates FS sessions in FS-Only Mode with zero false discrepancies and preserves subagent lineage", () => {
    const rootFs = makeSession({
      conversationId: "conv-root",
      lastActivityAt: "2026-11-27T01:05:00.000Z",
      subagents: [
        {
          conversationId: "conv-sub-1",
          typeName: "worker",
          role: "Swarm Worker",
          state: "SUBAGENT_STATE_ALIVE",
          spawnStepIndex: 5,
          workspaceUris: ["file:///f:/neiproj/agy-vitals"],
        },
      ],
      tasks: [makeTask({ conversationId: "conv-root", taskStepIndex: 4, status: "running" })],
    });

    const childFs = makeSession({
      conversationId: "conv-sub-1",
      lastActivityAt: "2026-11-27T01:06:00.000Z",
      tasks: [makeTask({ conversationId: "conv-sub-1", taskStepIndex: 2, status: "silent" })],
    });

    const snapshot = fuseTelemetryState({
      fsSessions: [rootFs, childFs],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      generatedAt: "2026-11-27T01:10:00.000Z",
    });

    expect(isTelemetrySnapshot(snapshot)).toBe(true);
    expect(snapshot.conversationStatus.mode).toBe("fs_only");
    expect(snapshot.summary.discrepancyCount).toBe(0);
    expect(snapshot.summary.activeSessionCount).toBe(2);
    expect(snapshot.summary.runningTaskCount).toBe(1);
    expect(snapshot.summary.silentTaskCount).toBe(1);

    const childTask = snapshot.tasks.find((t) => t.conversationId === "conv-sub-1");
    expect(childTask?.parentConversationId).toBe("conv-root");
    expect(childTask?.dualSource.hasDiscrepancy).toBe(false);
    expect(childTask?.dualSource.lsRunState).toBeUndefined();
  });

  it("correlates Hook BridgeEvent toolCallId by exact stepIdx or timestamp proximity and includes PostToolUse error clue", () => {
    const fsSession = makeSession({
      conversationId: "conv-hook",
      undeliveredCount: 1,
      tasks: [
        makeTask({
          conversationId: "conv-hook",
          taskStepIndex: 12,
          status: "failed",
          startedAt: "2026-11-27T01:02:00.000Z",
          finishedAt: "2026-11-27T01:03:00.000Z",
        }),
        makeTask({
          conversationId: "conv-hook",
          taskStepIndex: 15,
          status: "running",
          startedAt: "2026-11-27T01:04:00.000Z",
        }),
      ],
    });

    const lsConversations: ConversationRecord[] = [
      {
        id: "conv-hook",
        title: "Hook Correlation Session",
        runState: "RUN_STATE_RUNNING",
        updateTime: "2026-11-27T01:04:05.000Z",
      },
    ];

    const hookEvents: BridgeEvent[] = [
      {
        schemaVersion: 1,
        ts: "2026-11-27T01:02:00.100Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-hook",
        stepIdx: 12,
        toolCallId: "call_exact_12",
        toolName: "run_command",
      },
      {
        schemaVersion: 1,
        ts: "2026-11-27T01:03:00.050Z",
        hookEventName: "PostToolUse",
        conversationId: "conv-hook",
        stepIdx: 12,
        toolCallId: "call_exact_12",
        toolName: "run_command",
        error: "Process exited with status 1",
      },
      {
        schemaVersion: 1,
        ts: "2026-11-27T01:04:01.000Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-hook",
        toolCallId: "call_prox_15",
        toolName: "run_command",
      },
    ];

    // Also verify discrepancy detail gets enriched when session has no active tasks
    const singleFailedSession = makeSession({
      conversationId: "conv-hook-done",
      tasks: [
        makeTask({
          conversationId: "conv-hook-done",
          taskStepIndex: 12,
          status: "failed",
          startedAt: "2026-11-27T01:02:00.000Z",
          finishedAt: "2026-11-27T01:03:00.000Z",
        }),
      ],
    });

    const snapshot = fuseTelemetryState({
      fsSessions: [fsSession, singleFailedSession],
      lsConversations: [
        ...lsConversations,
        { id: "conv-hook-done", title: "Done Hook", runState: "RUN_STATE_RUNNING" },
      ],
      conversationStatus: LS_CONNECTED,
      hookEvents: [
        ...hookEvents,
        {
          schemaVersion: 1,
          ts: "2026-11-27T01:03:00.050Z",
          hookEventName: "PostToolUse",
          conversationId: "conv-hook-done",
          stepIdx: 12,
          toolCallId: "call_done_12",
          toolName: "run_command",
          error: "Command crashed",
        },
      ],
      generatedAt: "2026-11-27T01:10:00.000Z",
    });

    expect(isTelemetrySnapshot(snapshot)).toBe(true);
    const exactTask = snapshot.tasks.find((t) => t.taskKey === "conv-hook/task-12");
    const proxTask = snapshot.tasks.find((t) => t.taskKey === "conv-hook/task-15");
    const crashedTask = snapshot.tasks.find((t) => t.taskKey === "conv-hook-done/task-12");

    expect(exactTask?.hookToolCallId).toBe("call_exact_12");
    expect(proxTask?.hookToolCallId).toBe("call_prox_15");
    expect(crashedTask?.hookToolCallId).toBe("call_done_12");
    expect(crashedTask?.dualSource.discrepancy?.detail).toContain("Command crashed");
  });

  it("sorts discrepancy tasks first, then active tasks by recency, then terminal tasks, and merges LS-only sessions", () => {
    const fsSessions: FsSessionTelemetry[] = [
      makeSession({
        conversationId: "conv-normal",
        lastActivityAt: "2026-11-27T01:09:00.000Z",
        tasks: [
          makeTask({
            conversationId: "conv-normal",
            taskStepIndex: 1,
            status: "completed",
            finishedAt: "2026-11-27T01:01:00.000Z",
          }),
          makeTask({
            conversationId: "conv-normal",
            taskStepIndex: 2,
            status: "running",
            startedAt: "2026-11-27T01:03:00.000Z",
            lastLogGrowthAt: "2026-11-27T01:08:00.000Z",
          }),
          makeTask({
            conversationId: "conv-normal",
            taskStepIndex: 3,
            status: "silent",
            startedAt: "2026-11-27T01:04:00.000Z",
            lastLogGrowthAt: "2026-11-27T01:09:00.000Z",
          }),
        ],
      }),
      makeSession({
        conversationId: "conv-stuck",
        lastActivityAt: "2026-11-27T01:02:00.000Z",
        undeliveredCount: 1,
        tasks: [
          makeTask({
            conversationId: "conv-stuck",
            taskStepIndex: 9,
            status: "completed",
            finishedAt: "2026-11-27T01:02:00.000Z",
          }),
        ],
      }),
      makeSession({
        conversationId: "conv-undeliv-only",
        lastActivityAt: "2026-11-27T01:00:00.000Z",
        undeliveredCount: 3,
        tasks: [],
      }),
    ];

    const lsConversations: ConversationRecord[] = [
      { id: "conv-normal", title: "Normal", runState: "RUN_STATE_RUNNING" },
      { id: "conv-stuck", title: "Stuck Wakeup", runState: "RUN_STATE_RUNNING" },
      { id: "conv-undeliv-only", title: "Undelivered Only", runState: "RUN_STATE_RUNNING" },
      {
        id: "conv-ls-only",
        title: "Brand New LS Session",
        runState: "RUN_STATE_RUNNING",
        updateTime: "2026-11-27T01:09:30.000Z",
      },
    ];

    const snapshot = fuseTelemetryState({
      fsSessions,
      lsConversations,
      conversationStatus: LS_CONNECTED,
      generatedAt: "2026-11-27T01:10:00.000Z",
    });

    expect(isTelemetrySnapshot(snapshot)).toBe(true);
    expect(snapshot.tasks.map((t) => t.taskKey)).toEqual([
      "conv-stuck/task-9",
      "conv-normal/task-3",
      "conv-normal/task-2",
      "conv-normal/task-1",
    ]);

    expect(snapshot.sessions.some((s) => s.conversationId === "conv-ls-only")).toBe(true);
    expect(snapshot.summary).toEqual({
      activeSessionCount: 4,
      totalTaskCount: 4,
      runningTaskCount: 1,
      silentTaskCount: 1,
      discrepancyCount: 2,
      undeliveredCount: 4,
    });
  });

  it("resolves focusedConversationId + descendant focusedSessionIds and inherits workspaceName and subagent role titles", () => {
    const rootFs = makeSession({
      conversationId: "root-conv-1",
      workspaceName: "agy-vitals",
      sessionTitle: "Fix UAT issues",
      lastActivityAt: "2026-11-27T02:00:00.000Z",
      subagents: [
        {
          conversationId: "child-sub-1",
          typeName: "worker",
          role: "Swarm Worker (bugfix)",
          state: "SUBAGENT_STATE_ALIVE",
          spawnStepIndex: 10,
          workspaceUris: ["file:///f%3A/neiproj/agy-vitals"],
        },
      ],
      tasks: [makeTask({ conversationId: "root-conv-1", taskStepIndex: 1 })],
    });

    const childFs = makeSession({
      conversationId: "child-sub-1",
      lastActivityAt: "2026-11-27T02:01:00.000Z",
      tasks: [makeTask({ conversationId: "child-sub-1", taskStepIndex: 2 })],
    });

    const otherRootFs = makeSession({
      conversationId: "other-conv-2",
      lastActivityAt: "2026-11-27T02:05:00.000Z",
      tasks: [makeTask({ conversationId: "other-conv-2", taskStepIndex: 5 })],
    });

    const hookEvents: BridgeEvent[] = [
      {
        schemaVersion: 1,
        ts: "2026-11-27T02:00:00.000Z",
        hookEventName: "PreToolUse",
        conversationId: "root-conv-1",
        cwd: "f:\\neiproj\\agy-vitals",
      },
      // Most recent event is from a child subagent; resolver should still focus its non-subagent root!
      {
        schemaVersion: 1,
        ts: "2026-11-27T02:01:30.000Z",
        hookEventName: "PostToolUse",
        conversationId: "child-sub-1",
      },
    ];

    const snapshot = fuseTelemetryState({
      fsSessions: [rootFs, childFs, otherRootFs],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents,
      generatedAt: "2026-11-27T02:06:00.000Z",
    });

    expect(isTelemetrySnapshot(snapshot)).toBe(true);
    expect(snapshot.focusedConversationId).toBe("root-conv-1");
    expect(snapshot.focusedSessionIds).toEqual(["root-conv-1", "child-sub-1"]);

    const childSession = snapshot.sessions.find((s) => s.conversationId === "child-sub-1");
    expect(childSession?.workspaceName).toBe("agy-vitals");
    expect(childSession?.title).toBe("Swarm Worker (bugfix)");

    // Explicit focusedConversationId overrides events.jsonl heuristic
    const explicitSnapshot = fuseTelemetryState({
      fsSessions: [rootFs, childFs, otherRootFs],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents,
      focusedConversationId: "other-conv-2",
      generatedAt: "2026-11-27T02:06:00.000Z",
    });
    expect(explicitSnapshot.focusedConversationId).toBe("other-conv-2");
    expect(explicitSnapshot.focusedSessionIds).toEqual(["other-conv-2"]);
  });

  it("enforces session title priority: LS title > annotations pbtxt > subagent role > USER_INPUT fallback", () => {
    const rootWithPbtxt = makeSession({
      conversationId: "root-pbtxt",
      annotationTitle: "AGY Vitals Project Initialization",
      sessionTitle: "Raw prompt text from USER_INPUT",
      subagents: [
        {
          conversationId: "sub-role-only",
          typeName: "worker",
          role: "Swarm Worker (monitor)",
          state: "SUBAGENT_STATE_ALIVE",
          workspaceUris: ["file:///f:/neiproj/agy-vitals"],
        },
      ],
    });

    const subWithoutPbtxtTitle = makeSession({
      conversationId: "sub-role-only",
      sessionTitle: "You are p2-title-fix-dev...",
    });

    const rootUserFallback = makeSession({
      conversationId: "root-fallback",
      sessionTitle: "Fallback USER_INPUT excerpt",
    });

    const fsOnlySnapshot = fuseTelemetryState({
      fsSessions: [rootWithPbtxt, subWithoutPbtxtTitle, rootUserFallback],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      generatedAt: "2026-11-27T02:10:00.000Z",
    });

    expect(fsOnlySnapshot.sessions.find((s) => s.conversationId === "root-pbtxt")?.title).toBe(
      "AGY Vitals Project Initialization",
    );
    expect(fsOnlySnapshot.sessions.find((s) => s.conversationId === "sub-role-only")?.title).toBe(
      "Swarm Worker (monitor)",
    );
    expect(fsOnlySnapshot.sessions.find((s) => s.conversationId === "root-fallback")?.title).toBe(
      "Fallback USER_INPUT excerpt",
    );

    // When LS is connected, ConversationService title wins over .pbtxt and subagent role
    const lsSnapshot = fuseTelemetryState({
      fsSessions: [rootWithPbtxt, subWithoutPbtxtTitle],
      lsConversations: [
        {
          id: "root-pbtxt",
          title: "LS Live Title",
          runState: "RUN_STATE_RUNNING",
        },
        {
          id: "sub-role-only",
          title: "LS Subagent Title",
          runState: "RUN_STATE_RUNNING",
        },
      ],
      conversationStatus: LS_CONNECTED,
      generatedAt: "2026-11-27T02:10:00.000Z",
    });

    expect(lsSnapshot.sessions.find((s) => s.conversationId === "root-pbtxt")?.title).toBe(
      "LS Live Title",
    );
    expect(lsSnapshot.sessions.find((s) => s.conversationId === "sub-role-only")?.title).toBe(
      "LS Subagent Title",
    );
  });

  it("populates RFC 8089 logFileUri via pathToFileURL only for existing log paths inside brainRoot", () => {
    const brainRoot = path.resolve(process.cwd(), "tmp-brain-root");
    const insideLog = path.join(brainRoot, "conv-uri", ".system_generated", "tasks", "task #1.log");
    const outsideLog = path.resolve(brainRoot, "..", "outside-secret.log");

    const session = makeSession({
      conversationId: "conv-uri",
      brainDir: path.join(brainRoot, "conv-uri"),
      tasks: [
        makeTask({
          conversationId: "conv-uri",
          taskStepIndex: 1,
          logPath: insideLog,
          logExists: true,
        }),
        makeTask({
          conversationId: "conv-uri",
          taskStepIndex: 2,
          logPath: insideLog,
          logExists: false,
        }),
        makeTask({
          conversationId: "conv-uri",
          taskStepIndex: 3,
          logPath: outsideLog,
          logExists: true,
        }),
      ],
    });

    const snapshot = fuseTelemetryState({
      fsSessions: [session],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      brainRoot,
      generatedAt: "2026-11-28T10:00:00.000Z",
    });

    expect(isTelemetrySnapshot(snapshot)).toBe(true);
    const t1 = snapshot.tasks.find((t) => t.taskStepIndex === 1);
    const t2 = snapshot.tasks.find((t) => t.taskStepIndex === 2);
    const t3 = snapshot.tasks.find((t) => t.taskStepIndex === 3);

    expect(t1?.logFileUri).toMatch(/^file:\/\/\//);
    expect(t1?.logFileUri).toContain("task%20%231.log");
    expect(t2?.logFileUri).toBeUndefined();
    expect(t3?.logFileUri).toBeUndefined();
  });

  it("ignores on-blur lastUserViewTimeMs when resolving auto focus and follows latest PreInvocation/tool hook events instead", () => {
    const devSession = makeSession({
      conversationId: "conv-dev",
      workspaceName: "agy-vitals",
      sessionTitle: "AGY Vitals Dev",
      lastUserViewTimeMs: Date.parse("2026-11-29T14:46:00.000Z"),
      tasks: [makeTask({ conversationId: "conv-dev", taskStepIndex: 1 })],
    });
    const demoSession = makeSession({
      conversationId: "conv-demo",
      workspaceName: "other-workspace",
      sessionTitle: "Other Workspace Demo",
      // Newer on-blur view time from leaving conv-demo must NOT steal auto focus.
      lastUserViewTimeMs: Date.parse("2026-11-29T14:56:47.000Z"),
      tasks: [makeTask({ conversationId: "conv-demo", taskStepIndex: 2 })],
    });

    const snapshot = fuseTelemetryState({
      fsSessions: [devSession, demoSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: [
        {
          schemaVersion: 1,
          ts: "2026-11-29T14:46:21.000Z",
          hookEventName: "PostToolUse",
          conversationId: "conv-dev",
          toolName: "run_command",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-29T14:50:00.000Z",
          hookEventName: "PreInvocation",
          conversationId: "conv-dev",
          cwd: "f:\\neiproj\\agy-vitals",
        },
      ],
      sessionCatalog: [
        {
          conversationId: "conv-old-7d",
          title: "Old Plugin Install Session",
          lastActivityAt: "2026-11-22T10:00:00.000Z",
          inActiveWindow: false,
        },
      ],
      generatedAt: "2026-11-29T14:57:00.000Z",
    });

    expect(isTelemetrySnapshot(snapshot)).toBe(true);
    expect(snapshot.focusedConversationId).toBe("conv-dev");
    expect(snapshot.focusSource).toBe("hook");
    expect(snapshot.focusedSessionIds).toEqual(["conv-dev"]);
    expect(snapshot.sessionCatalog?.some((entry) => entry.conversationId === "conv-old-7d")).toBe(
      true,
    );

    // Explicit pinned focus is preserved even when maxSessions cap is tight.
    const pinnedSnapshot = fuseTelemetryState({
      fsSessions: [devSession, demoSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      focusedConversationId: "conv-demo",
      focusSource: "pinned",
      maxSessions: 1,
      generatedAt: "2026-11-29T14:57:00.000Z",
    });
    expect(pinnedSnapshot.focusedConversationId).toBe("conv-demo");
    expect(pinnedSnapshot.focusSource).toBe("pinned");
    expect(pinnedSnapshot.sessions.map((s) => s.conversationId)).toEqual(["conv-demo"]);
  });

  it("synthesizes NEEDS_APPROVAL tasks for dangling run_command PreToolUse across ask, bypassSandbox, and waitMsBeforeAsync thresholds", () => {
    const baseSession = makeSession({
      conversationId: "conv-dangling",
      pendingRunCommands: [
        {
          stepIndex: 12,
          title: "Transcript bypass command",
          commandLine: "npm run deploy-check",
          bypassSandbox: true,
        },
      ],
    });

    const preTs = "2026-12-05T10:00:00.000Z";
    const baseEvents: BridgeEvent[] = [
      // ask -> 0ms immediate
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-dangling",
        stepIdx: 10,
        toolCallId: "tc-ask",
        toolName: "run_command",
        commandPreview: "Start-Process worker.exe",
        decision: "ask",
      },
      // bypassSandbox: true in hook -> 2,000ms
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-dangling",
        stepIdx: 11,
        toolCallId: "tc-bypass-hook",
        toolName: "run_command",
        commandPreview: "curl https://api.example.com",
        decision: "allow",
        bypassSandbox: true,
      },
      // bypassSandbox: true via transcript pendingRunCommands -> 2,000ms
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-dangling",
        stepIdx: 12,
        toolCallId: "tc-bypass-transcript",
        toolName: "run_command",
        commandPreview: "npm run deploy-check",
        decision: "allow",
      },
      // WaitMsBeforeAsync: 500 -> max(8000, min(500, 10000) + 4000) = 8,000ms
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-dangling",
        stepIdx: 13,
        toolCallId: "tc-fast-bg",
        toolName: "run_command",
        commandPreview: "npm run dev",
        decision: "allow",
        waitMsBeforeAsync: 500,
      },
      // WaitMsBeforeAsync: 10000 -> max(8000, min(10000, 10000) + 4000) = 14,000ms
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-dangling",
        stepIdx: 14,
        toolCallId: "tc-sync-10s",
        toolName: "run_command",
        commandPreview: "npm test",
        decision: "allow",
        waitMsBeforeAsync: 10_000,
      },
    ];

    // t = +0ms: only decision="ask" triggers immediately
    const snap0 = fuseTelemetryState({
      fsSessions: [baseSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: baseEvents,
      generatedAt: "2026-12-05T10:00:00.000Z",
    });
    expect(snap0.tasks.map((t) => t.taskStepIndex)).toEqual([10]);
    expect(snap0.tasks[0]?.status).toBe("pending");
    expect(snap0.tasks[0]?.isApprovalPending).toBe(true);
    expect(snap0.sessions[0]?.hasPendingApproval).toBe(true);

    // t = +2,000ms: step 11 (hook bypass) and step 12 (transcript bypass) also trigger
    const snap2s = fuseTelemetryState({
      fsSessions: [baseSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: baseEvents,
      generatedAt: "2026-12-05T10:00:02.000Z",
    });
    expect(snap2s.tasks.map((t) => t.taskStepIndex).sort((a, b) => a - b)).toEqual([10, 11, 12]);
    expect(snap2s.tasks.find((t) => t.taskStepIndex === 12)?.title).toBe(
      "Transcript bypass command",
    );

    // t = +6,100ms (normal Windows background startup window): step 13 (500ms) and step 14 (10s) must NOT false-positive
    const snap6100ms = fuseTelemetryState({
      fsSessions: [baseSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: baseEvents,
      generatedAt: "2026-12-05T10:00:06.100Z",
    });
    expect(snap6100ms.tasks.map((t) => t.taskStepIndex).sort((a, b) => a - b)).toEqual([
      10, 11, 12,
    ]);

    // t = +8,000ms: step 13 (waitMs=500 -> 8s) triggers, step 14 (waitMs=10s -> 14s) does NOT
    const snap8s = fuseTelemetryState({
      fsSessions: [baseSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: baseEvents,
      generatedAt: "2026-12-05T10:00:08.000Z",
    });
    expect(snap8s.tasks.map((t) => t.taskStepIndex).sort((a, b) => a - b)).toEqual([
      10, 11, 12, 13,
    ]);

    // t = +10,200ms (normal 10s sync command still returning): step 14 must NOT false-positive
    const snap10s = fuseTelemetryState({
      fsSessions: [baseSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: baseEvents,
      generatedAt: "2026-12-05T10:00:10.200Z",
    });
    expect(snap10s.tasks.find((t) => t.taskStepIndex === 14)).toBeUndefined();

    // t = +14,000ms: step 14 triggers
    const snap14s = fuseTelemetryState({
      fsSessions: [baseSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: baseEvents,
      generatedAt: "2026-12-05T10:00:14.000Z",
    });
    expect(snap14s.tasks.map((t) => t.taskStepIndex).sort((a, b) => a - b)).toEqual([
      10, 11, 12, 13, 14,
    ]);
  });

  it("clears dangling PreToolUse on PostToolUse, SessionStart/PreInvocation, real task, resolvedStepIndices, deny, and 30m TTL without clearing parallel sibling PreToolUse", () => {
    const preTs = "2026-12-05T10:00:00.000Z";
    const session = makeSession({
      conversationId: "conv-clear",
      tasks: [
        makeTask({
          conversationId: "conv-clear",
          taskStepIndex: 23,
          status: "running",
        }),
      ],
      resolvedStepIndices: [24],
    });

    const events: BridgeEvent[] = [
      // 20: cleared by matching PostToolUse (toolCallId)
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 20,
        toolCallId: "tc-20",
        toolName: "run_command",
        decision: "ask",
      },
      {
        schemaVersion: 1,
        ts: "2026-12-05T10:00:01.000Z",
        hookEventName: "PostToolUse",
        conversationId: "conv-clear",
        toolCallId: "tc-20",
        toolName: "run_command",
      },
      // 21: cleared by matching PostToolUse (same stepIdx, ts >= pre.ts)
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 21,
        toolName: "run_command",
        decision: "ask",
      },
      {
        schemaVersion: 1,
        ts: "2026-12-05T10:00:02.000Z",
        hookEventName: "PostToolUse",
        conversationId: "conv-clear",
        stepIdx: 21,
        toolName: "run_command",
      },
      // 22: cleared by subsequent PreInvocation (after pre.ts)
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 22,
        toolName: "run_command",
        decision: "ask",
      },
      // 23: cleared by existing task in fsSession.tasks
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 23,
        toolName: "run_command",
        decision: "ask",
      },
      // 24: cleared solely by resolvedStepIndices (placed after PreInvocation at +5s)
      {
        schemaVersion: 1,
        ts: "2026-12-05T10:00:06.800Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 24,
        toolName: "run_command",
        decision: "ask",
      },
      // 25: ignored because decision === "deny"
      {
        schemaVersion: 1,
        ts: preTs,
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 25,
        toolName: "run_command",
        decision: "deny",
      },
      // PreInvocation at +5s clears 22, NOT 26/27 which happen after it
      {
        schemaVersion: 1,
        ts: "2026-12-05T10:00:05.000Z",
        hookEventName: "PreInvocation",
        conversationId: "conv-clear",
      },
      // 26 & 27: parallel sibling PreToolUse calls in the same turn (must BOTH survive!)
      {
        schemaVersion: 1,
        ts: "2026-12-05T10:00:06.000Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 26,
        toolCallId: "tc-26",
        toolName: "run_command",
        commandPreview: "npm run lint",
        decision: "force_ask",
      },
      {
        schemaVersion: 1,
        ts: "2026-12-05T10:00:06.500Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-clear",
        stepIdx: 27,
        toolCallId: "tc-27",
        toolName: "run_command",
        commandPreview: "npm test",
        decision: "ask",
      },
    ];

    const snap = fuseTelemetryState({
      fsSessions: [session],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: events,
      generatedAt: "2026-12-05T10:00:15.000Z",
    });

    // Only real task 23 plus parallel dangling siblings 26 and 27 should exist.
    expect(snap.tasks.map((t) => t.taskStepIndex).sort((a, b) => a - b)).toEqual([23, 26, 27]);
    expect(snap.tasks.find((t) => t.taskStepIndex === 26)?.isApprovalPending).toBe(true);
    expect(snap.tasks.find((t) => t.taskStepIndex === 27)?.isApprovalPending).toBe(true);

    // Beyond 30m TTL (1,800,000 ms), dangling PreToolUse expires automatically.
    const expiredSnap = fuseTelemetryState({
      fsSessions: [session],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: events,
      generatedAt: "2026-12-05T10:31:00.000Z",
    });
    expect(expiredSnap.tasks.map((t) => t.taskStepIndex)).toEqual([23]);
    expect(expiredSnap.sessions[0]?.hasPendingApproval).toBeUndefined();
  });

  it("discovers registered subagents without brain subdirectories yet when they have dangling PreToolUse and propagates lineage approval", () => {
    const rootSession = makeSession({
      conversationId: "root-conv-1",
      sessionTitle: "Parent Root",
      subagents: [
        {
          conversationId: "sub-early-1",
          typeName: "worker",
          role: "Early Subagent",
          state: "SUBAGENT_STATE_ALIVE",
          workspaceUris: ["file:///f:/neiproj/agy-vitals"],
        },
      ],
    });

    const snapshot = fuseTelemetryState({
      fsSessions: [rootSession],
      lsConversations: [],
      conversationStatus: FS_ONLY_STATUS,
      hookEvents: [
        {
          schemaVersion: 1,
          ts: "2026-12-05T10:00:00.000Z",
          hookEventName: "PreToolUse",
          conversationId: "sub-early-1",
          stepIdx: 3,
          toolCallId: "tc-sub-3",
          toolName: "run_command",
          commandPreview: "npm run migrate",
          decision: "allow",
          bypassSandbox: true,
        },
      ],
      generatedAt: "2026-12-05T10:00:03.000Z",
    });

    const subSession = snapshot.sessions.find((s) => s.conversationId === "sub-early-1");
    expect(subSession).toBeDefined();
    expect(subSession?.parentConversationId).toBe("root-conv-1");
    expect(subSession?.hasPendingApproval).toBe(true);
    expect(subSession?.tasks).toHaveLength(1);
    expect(subSession?.tasks[0]?.taskKey).toBe("sub-early-1/task-3");
    expect(subSession?.tasks[0]?.status).toBe("pending");
    expect(subSession?.tasks[0]?.isApprovalPending).toBe(true);
    expect(subSession?.tasks[0]?.parentConversationId).toBe("root-conv-1");
    expect(snapshot.focusedSessionIds).toContain("sub-early-1");
  });
});
