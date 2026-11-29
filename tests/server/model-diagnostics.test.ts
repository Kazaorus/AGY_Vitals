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
});
