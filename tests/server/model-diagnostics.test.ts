import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildModelDiagnosticsEnvelope } from "../../src/server/diagnostics/model-diagnostics";
import {
  type HealthState,
  isModelDiagnosticsResult,
  MAX_MODEL_DIAGNOSTICS_BYTES,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared/index";

function makeTask(
  overrides: Partial<TelemetryTask> & { healthState?: HealthState; wakeupNeeded?: boolean },
): TelemetryTask {
  const { healthState, wakeupNeeded, health, ...rest } = overrides;
  return {
    taskKey: "conv-a/task-1",
    conversationId: "conv-a",
    taskStepIndex: 1,
    title: "Run C:\\Users\\John Doe\\script.ps1",
    commandLine: "python C:\\Users\\John Doe\\worker.py API_KEY=supersecret99",
    status: "silent",
    logPath: "C:\\Users\\John Doe\\.gemini\\antigravity\\brain\\conv-a\\task-1.log",
    logFileUri: "file:///C:/Users/John%20Doe/.gemini/antigravity/brain/conv-a/task-1.log",
    logExists: true,
    logBytes: 4096,
    quietDurationMs: 45_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: health ?? {
      healthState: healthState ?? "SUSPECTED_DEADLOCK",
      rootCause: "STDIN_BLOCKED",
      wakeupNeeded: wakeupNeeded ?? true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      processTree: {
        rootPid: 1234,
        rootName: "python.exe",
        descendantPids: [1235],
        orphanPids: [],
        totalProcessCount: 2,
        hasOrphanGrandchild: false,
      },
      listeningPorts: [
        { localAddress: "127.0.0.1", localPort: 8080, owningProcess: 1234, state: "Listen" },
      ],
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-11-28T10:00:00Z",
    },
    ...rest,
  };
}

function makeSnapshot(sessions: TelemetrySession[]): TelemetrySnapshot {
  const tasks = sessions.flatMap((s) => s.tasks);
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-28T10:00:00Z",
    windowHours: 24,
    maxSessions: 20,
    focusedConversationId: sessions[0]?.conversationId,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T10:00:00Z",
    },
    summary: {
      activeSessionCount: sessions.length,
      totalTaskCount: tasks.length,
      runningTaskCount: 0,
      silentTaskCount: tasks.length,
      discrepancyCount: 0,
      undeliveredCount: 0,
      probeMode: "win32_cim",
    },
    sessions,
    tasks,
  };
}

describe("buildModelDiagnosticsEnvelope (RESC-05)", () => {
  it("prioritizes current session + descendant subagents, falls back to global, redacts paths/secrets, and attaches <=10 tail lines only on alert/wakeup tasks by default", async () => {
    const alertTask = makeTask({
      taskKey: "conv-a/task-1",
      conversationId: "conv-a",
      healthState: "SUSPECTED_DEADLOCK",
    });
    const activeSubTask = makeTask({
      taskKey: "sub-a/task-2",
      conversationId: "sub-a",
      parentConversationId: "conv-a",
      healthState: "ACTIVE",
      wakeupNeeded: false,
    });
    const otherTask = makeTask({
      taskKey: "conv-b/task-9",
      conversationId: "conv-b",
      healthState: "ZOMBIE_STALE",
    });

    const snapshot = makeSnapshot([
      {
        conversationId: "conv-a",
        title: "Session A C:\\Users\\John Doe\\repo",
        lastActivityAt: "2026-11-28T10:00:00Z",
        undeliveredCount: 0,
        subagents: [
          {
            conversationId: "sub-a",
            typeName: "worker",
            role: "Subagent",
            state: "SUBAGENT_STATE_ALIVE",
            workspaceUris: [],
          },
        ],
        tasks: [alertTask],
      },
      {
        conversationId: "sub-a",
        parentConversationId: "conv-a",
        rootConversationId: "conv-a",
        title: "Subagent A",
        lastActivityAt: "2026-11-28T10:00:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [activeSubTask],
      },
      {
        conversationId: "conv-b",
        title: "Other Session B",
        lastActivityAt: "2026-11-28T09:50:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [otherTask],
      },
    ]);

    const fakeLog = Array.from({ length: 20 }, (_, i) => {
      return `\x1b[33mLog ${i + 1} C:\\Users\\John Doe\\work Bearer secret_tok_${i}\x1b[0m`;
    }).join("\n");

    const envSession = await buildModelDiagnosticsEnvelope({
      snapshot,
      metaConversationId: "conv-a",
      brainRoot: os.tmpdir(),
      readLogTailFn: async () => fakeLog,
    });

    expect(isModelDiagnosticsResult(envSession.structuredContent)).toBe(true);
    expect(envSession.structuredContent.scope).toBe("session");
    expect(envSession.structuredContent.resolvedConversationId).toBe("conv-a");
    expect(envSession.structuredContent.fallbackToGlobal).toBe(false);
    expect(envSession.structuredContent.tasks.map((t) => t.taskKey)).toEqual([
      "conv-a/task-1",
      "sub-a/task-2",
    ]);

    const alertSummary = envSession.structuredContent.tasks[0];
    const activeSummary = envSession.structuredContent.tasks[1];
    expect(alertSummary.logTailLines).toHaveLength(10);
    expect(activeSummary.logTailLines).toBeUndefined();

    // Verify full redaction, zero raw paths/logFileUri, and read-only action boundary
    const rawJson = JSON.stringify(envSession);
    expect(rawJson).not.toContain("John Doe");
    expect(rawJson).not.toContain("supersecret99");
    expect(rawJson).not.toContain("secret_tok_");
    expect(rawJson).not.toContain("file:///");
    expect(rawJson).not.toContain("logPath");
    expect(rawJson).not.toContain("logFileUri");
    expect(rawJson).not.toContain("vitals_rescue_kill_tree");
    expect(rawJson).not.toContain("\x1b[");

    // Unmatched conversationId falls back cleanly to global
    const envFallback = await buildModelDiagnosticsEnvelope({
      snapshot,
      request: { conversationId: "non-existent" },
      brainRoot: os.tmpdir(),
      readLogTailFn: async () => fakeLog,
    });
    expect(envFallback.structuredContent.scope).toBe("global");
    expect(envFallback.structuredContent.fallbackToGlobal).toBe(true);
    expect(envFallback.structuredContent.tasks).toHaveLength(3);
  });

  it("progressively trims huge snapshots strictly under MAX_MODEL_DIAGNOSTICS_BYTES (50 KB) with truncated=true", async () => {
    const manyTasks = Array.from({ length: 120 }, (_, i) =>
      makeTask({
        taskKey: `conv-huge/task-${i}`,
        conversationId: "conv-huge",
        taskStepIndex: i,
        title: `Heavy task #${i} ${"x".repeat(120)}`,
        healthState: i < 10 ? "SUSPECTED_DEADLOCK" : "DONE",
        wakeupNeeded: i < 10,
      }),
    );

    const snapshot = makeSnapshot([
      {
        conversationId: "conv-huge",
        title: "Huge Session",
        lastActivityAt: "2026-11-28T10:00:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: manyTasks,
      },
    ]);

    const hugeLog = Array.from({ length: 30 }, (_, i) => `Line ${i}: ${"A".repeat(220)}`).join(
      "\n",
    );

    const env = await buildModelDiagnosticsEnvelope({
      snapshot,
      request: { scope: "global", includeLogTail: true, maxLogLines: 30 },
      brainRoot: path.join(os.tmpdir(), "brain"),
      readLogTailFn: async () => hugeLog,
    });

    const totalBytes = Buffer.byteLength(JSON.stringify(env), "utf8");
    expect(totalBytes).toBeLessThan(MAX_MODEL_DIAGNOSTICS_BYTES);
    expect(env.structuredContent.truncated).toBe(true);
    expect(isModelDiagnosticsResult(env.structuredContent)).toBe(true);
  });

  it("emits English read-only recommendations for OPAQUE_PROXY_WAIT and UNKNOWN_SILENT", async () => {
    const opaqueTask = makeTask({
      taskKey: "conv-a/task-opaque",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "OPAQUE_PROXY_WAIT",
        boundaryKind: "wsl_vm",
        opaqueTimeoutOnly: true,
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-12-23T12:00:00Z",
      },
    });
    const unknownTask = makeTask({
      taskKey: "conv-a/task-unknown",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "UNKNOWN_SILENT",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-12-23T12:00:00Z",
      },
    });

    const snapshot = makeSnapshot([
      {
        conversationId: "conv-a",
        title: "Session A",
        lastActivityAt: "2026-12-23T12:00:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [opaqueTask, unknownTask],
      },
    ]);

    const env = await buildModelDiagnosticsEnvelope({
      snapshot,
      metaConversationId: "conv-a",
      brainRoot: os.tmpdir(),
      readLogTailFn: async () => undefined,
    });

    const byKey = new Map(env.structuredContent.tasks.map((t) => [t.taskKey, t]));
    expect(byKey.get("conv-a/task-opaque")?.suggestedNextActions.join(" ")).toContain(
      "opaque boundary",
    );
    expect(byKey.get("conv-a/task-unknown")?.suggestedNextActions.join(" ")).toContain(
      "without a specific stdin/buffer signature",
    );
  });

  it("passes through redacted wslGuestSummary and appends concise English verdict actions (D-07, D-08)", async () => {
    const activeComputeTask = makeTask({
      taskKey: "conv-a/task-wsl-active",
      health: {
        healthState: "SILENT_COMPUTING",
        boundaryKind: "wsl_vm",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 1,
        evaluatedAt: "2026-12-24T12:00:00Z",
        wslGuest: {
          probeStatus: "ok",
          verdict: "active_compute",
          distro: "Ubuntu",
          leafPid: 4210,
          leafComm: "python3",
          wchan: "0",
          stdinKind: "dev_null",
          establishedTcpCount: 0,
          sampledAt: "2026-12-24T12:00:00Z",
          consecutiveZeroGrowth: 0,
        },
      },
    });
    const remoteWaitTask = makeTask({
      taskKey: "conv-a/task-wsl-remote",
      health: {
        healthState: "SILENT_COMPUTING",
        boundaryKind: "wsl_vm",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 1,
        evaluatedAt: "2026-12-24T12:00:00Z",
        wslGuest: {
          probeStatus: "ok",
          verdict: "remote_wait",
          distro: "Ubuntu",
          leafPid: 4211,
          leafComm: "ssh",
          wchan: "do_poll",
          stdinKind: "dev_null",
          establishedTcpCount: 2,
          sampledAt: "2026-12-24T12:00:00Z",
          consecutiveZeroGrowth: 1,
        },
      },
    });
    const stdinBlockedTask = makeTask({
      taskKey: "conv-a/task-wsl-stdin",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDIN_BLOCKED",
        boundaryKind: "wsl_vm",
        opaqueTimeoutOnly: false,
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-12-24T12:00:00Z",
        wslGuest: {
          probeStatus: "ok",
          verdict: "stdin_blocked",
          distro: "Ubuntu",
          leafPid: 4212,
          leafComm: "cat",
          wchan: "pipe_read",
          stdinKind: "pipe",
          establishedTcpCount: 0,
          sampledAt: "2026-12-24T12:00:00Z",
          consecutiveZeroGrowth: 2,
        },
      },
    });

    const snapshot = makeSnapshot([
      {
        conversationId: "conv-a",
        title: "Session A",
        lastActivityAt: "2026-12-24T12:00:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [activeComputeTask, remoteWaitTask, stdinBlockedTask],
      },
    ]);

    const env = await buildModelDiagnosticsEnvelope({
      snapshot,
      metaConversationId: "conv-a",
      brainRoot: os.tmpdir(),
      readLogTailFn: async () => undefined,
    });

    expect(isModelDiagnosticsResult(env.structuredContent)).toBe(true);
    const byKey = new Map(env.structuredContent.tasks.map((t) => [t.taskKey, t]));

    expect(byKey.get("conv-a/task-wsl-active")?.wslGuestSummary).toEqual({
      probeStatus: "ok",
      verdict: "active_compute",
      distro: "Ubuntu",
      leafPid: 4210,
      leafComm: "python3",
      wchan: "0",
      stdinKind: "dev_null",
      establishedTcpCount: 0,
      sampledAt: "2026-12-24T12:00:00Z",
      consecutiveZeroGrowth: 0,
    });
    expect(byKey.get("conv-a/task-wsl-active")?.suggestedNextActions).toContain(
      "WSL2 guest CPU/I/O is actively progressing; avoid killing.",
    );

    expect(byKey.get("conv-a/task-wsl-remote")?.wslGuestSummary?.verdict).toBe("remote_wait");
    expect(byKey.get("conv-a/task-wsl-remote")?.suggestedNextActions).toContain(
      "WSL2 guest is waiting on an active TCP connection; wait or inspect the remote endpoint.",
    );

    expect(byKey.get("conv-a/task-wsl-stdin")?.wslGuestSummary?.verdict).toBe("stdin_blocked");
    expect(byKey.get("conv-a/task-wsl-stdin")?.suggestedNextActions).toContain(
      "WSL2 guest confirmed stdin/TTY read wait with zero CPU/I/O growth; consider Kill Tree on the Win32 client subtree.",
    );
  });

  it("surfaces exitDeliveryPending and accurate read-only guidance in ModelDiagnosticsTaskSummary", async () => {
    const exitPendingTask = makeTask({
      taskKey: "conv-a/task-exit-pending",
      conversationId: "conv-a",
      status: "silent",
      quietDurationMs: 40_000,
      health: {
        healthState: "SILENT_COMPUTING",
        exitDeliveryPending: true,
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "none",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-12-27T01:00:00Z",
      },
    });

    const snapshot = makeSnapshot([
      {
        conversationId: "conv-a",
        title: "Session A",
        lastActivityAt: "2026-12-27T01:00:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [exitPendingTask],
      },
    ]);

    const env = await buildModelDiagnosticsEnvelope({
      snapshot,
      metaConversationId: "conv-a",
      brainRoot: os.tmpdir(),
      readLogTailFn: async () => undefined,
    });

    expect(isModelDiagnosticsResult(env.structuredContent)).toBe(true);
    const summary = env.structuredContent.tasks.find(
      (t) => t.taskKey === "conv-a/task-exit-pending",
    );
    expect(summary?.exitDeliveryPending).toBe(true);
    expect(summary?.suggestedNextActions.join(" ")).not.toContain("OS CPU/I/O progressing");
    expect(summary?.suggestedNextActions.join(" ").toLowerCase()).toContain("exit");

    // Runtime type guard rejects non-boolean exitDeliveryPending
    const invalid = structuredClone(env.structuredContent);
    (invalid.tasks[0] as unknown as Record<string, unknown>).exitDeliveryPending = "yes";
    expect(isModelDiagnosticsResult(invalid)).toBe(false);
  });

  it("renders rich redacted plain-text summary preserving line 1 compatibility and adapts actions for non-UI hosts", async () => {
    const deadlockTask = makeTask({
      taskKey: "conv-a/task-dl",
      conversationId: "conv-a",
      title: "Run C:\\Users\\Alice Doe\\job.py",
      healthState: "SUSPECTED_DEADLOCK",
      quietDurationMs: 125_000,
    });
    const wslTask = makeTask({
      taskKey: "conv-a/task-wsl",
      conversationId: "conv-a",
      title: "WSL2 stdin wait",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDIN_BLOCKED",
        boundaryKind: "wsl_vm",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-12-30T10:00:00Z",
        wslGuest: {
          probeStatus: "ok",
          verdict: "stdin_blocked",
          distro: "Ubuntu",
          leafPid: 5510,
          leafComm: "cat",
          wchan: "pipe_read",
          stdinKind: "pipe",
          establishedTcpCount: 0,
          sampledAt: "2026-12-30T10:00:00Z",
          consecutiveZeroGrowth: 2,
        },
      },
    });

    const snapshot = makeSnapshot([
      {
        conversationId: "conv-a",
        title: "Session A",
        lastActivityAt: "2026-12-30T10:00:00Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [deadlockTask, wslTask],
      },
    ]);

    const env = await buildModelDiagnosticsEnvelope({
      snapshot,
      metaConversationId: "conv-a",
      brainRoot: os.tmpdir(),
      hostUiSupported: false,
      readLogTailFn: async () =>
        "line1 Bearer supersecret123\nline2 C:\\Users\\Alice Doe\\file.log",
    });

    const text = env.content[0].text;
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "AGY Vitals Diagnostics (session) | tasks=2 | alerts=2 | deadlock=2 | zombie=0 | approval=0 | wakeup=2",
    );
    expect(text).toContain("[SUSPECTED_DEADLOCK] conv-a/task-dl");
    expect(text).toContain("cause=STDIN_BLOCKED");
    expect(text).toContain("quiet=2m5s");
    expect(text).toContain("pid=1234");
    expect(text).toContain("ports=8080");
    expect(text).toContain("wsl=stdin_blocked");
    expect(text).toContain("tail:");
    expect(text).toContain("Next:");

    // Redaction check on plain-text output
    expect(text).not.toContain("Alice Doe");
    expect(text).not.toContain("supersecret123");

    // Non-UI guidance must not tell the user to click AGY Vitals panel or Kill Tree button
    expect(text).not.toContain("AGY Vitals panel");
    expect(text).not.toContain("in AGY Vitals");
    expect(text).not.toContain("Kill Tree");
    expect(env.structuredContent.suggestedNextActions.join(" ")).not.toContain("AGY Vitals");
    expect(env.structuredContent.suggestedNextActions.join(" ")).toContain("manually");
    expect(Buffer.byteLength(JSON.stringify(env), "utf8")).toBeLessThan(
      MAX_MODEL_DIAGNOSTICS_BYTES,
    );
  });
});
