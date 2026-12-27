import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryLedger } from "../../src/server/analytics/history-ledger";
import {
  ANALYTICS_META_FILENAME,
  type BridgeEvent,
  EVENTS_LOG_FILENAME,
  isAnalyticsMetaState,
  isHistoryLedgerEntry,
  RESCUE_AUDIT_FILENAME,
  type RescueAuditEntry,
  type RescueKillTreeRequest,
  type RescueKillTreeResult,
  TASK_HISTORY_FILENAME,
  type TelemetryTask,
} from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  const conversationId = overrides.conversationId ?? "conv-1";
  const taskKey = overrides.taskKey ?? `${conversationId}/task-1`;
  return {
    taskKey,
    conversationId,
    taskStepIndex: 1,
    taskKind: "shell",
    title: "Run script",
    commandLine: "python script.py",
    startedAt: "2026-12-03T10:00:00.000Z",
    status: "running",
    logExists: true,
    logBytes: 128,
    quietDurationMs: 0,
    recentBytesPerSec: 64,
    undeliveredCount: 0,
    dualSource: {
      fsStatus: overrides.status ?? "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeBridgeEvent(overrides: Partial<BridgeEvent> = {}): BridgeEvent {
  return {
    schemaVersion: 1,
    ts: "2026-12-03T10:05:00.000Z",
    hookEventName: "PreToolUse",
    conversationId: "conv-1",
    stepIdx: 2,
    toolCallId: "tc-1",
    toolName: "run_command",
    commandPreview: "Start-Process node.exe",
    decision: "deny",
    ...overrides,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("HistoryLedger", () => {
  it("merges task lifecycle via composite conversationId::taskKey without duplicate counting and preserves peak diagnostics", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-upsert-");
    let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => nowMs,
    });

    try {
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-1",
            parentConversationId: "root-conv",
            commandLine: "python C:\\Users\\Alice\\train.py --epochs 10",
            status: "running",
            quietDurationMs: 500,
            health: {
              healthState: "ACTIVE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: "2026-12-03T10:00:00.000Z",
            },
          }),
        ],
        nowMs,
      );

      nowMs += 32_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-1",
            parentConversationId: "root-conv",
            status: "silent",
            quietDurationMs: 32_000,
            health: {
              healthState: "SUSPECTED_DEADLOCK",
              rootCause: "STDOUT_BUFFERING",
              wakeupNeeded: true,
              wakeupReason: "deadlock_detected",
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 2,
              evaluatedAt: "2026-12-03T10:00:32.000Z",
              processTree: {
                rootPid: 4242,
                rootName: "python.exe",
                rootCommandLineRedacted: "python C:\\Users\\<USER>\\train.py --epochs 10",
                descendantPids: [],
                orphanPids: [],
                totalProcessCount: 1,
                hasOrphanGrandchild: false,
              },
            },
          }),
        ],
        nowMs,
      );

      nowMs += 10_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-1",
            parentConversationId: "root-conv",
            commandLine: undefined,
            status: "completed",
            finishedAt: "2026-12-03T10:00:42.000Z",
            quietDurationMs: 0,
            health: {
              healthState: "DONE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: "2026-12-03T10:00:42.000Z",
            },
          }),
        ],
        nowMs,
      );

      // Polling again with the same terminal task must not duplicate or inflate counts.
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-1",
            status: "completed",
            finishedAt: "2026-12-03T10:00:42.000Z",
            quietDurationMs: 0,
            health: {
              healthState: "DONE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: "2026-12-03T10:00:42.000Z",
            },
          }),
        ],
        nowMs + 2_500,
      );

      const analytics = await ledger.query({ scope: "all", timeWindow: "all" });
      expect(analytics.totalLedgerEntries).toBe(1);
      expect(analytics.kpi.totalTasks).toBe(1);
      expect(analytics.kpi.doneCount).toBe(1);
      expect(analytics.kpi.deadlockOrZombieCount).toBe(1);
      expect(analytics.kpi.avgQuietDurationMs).toBe(32_000);
      expect(analytics.topHangPatterns).toHaveLength(1);
      expect(analytics.topHangPatterns[0]).toMatchObject({
        fingerprint: "python <PATH> --epochs <NUM>",
        executable: "python",
        dominantRootCause: "STDOUT_BUFFERING",
        totalHits: 1,
        deadlockCount: 1,
        zombieCount: 0,
      });

      const rawLines = (await fs.readFile(path.join(dataDir, TASK_HISTORY_FILENAME), "utf8"))
        .trim()
        .split("\n");
      expect(rawLines).toHaveLength(1);
      const persisted: unknown = JSON.parse(rawLines[0]);
      expect(isHistoryLedgerEntry(persisted)).toBe(true);
      if (isHistoryLedgerEntry(persisted) && persisted.kind === "task") {
        expect(persisted.id).toBe("conv-1::conv-1/task-1");
        expect(persisted.hadDeadlock).toBe(true);
        expect(persisted.hadZombie).toBe(false);
        expect(persisted.peakHealthState).toBe("SUSPECTED_DEADLOCK");
        expect(persisted.finalHealthState).toBe("DONE");
        expect(persisted.rootCause).toBe("STDOUT_BUFFERING");
        expect(persisted.maxQuietDurationMs).toBe(32_000);
        expect(persisted.parentConversationId).toBe("root-conv");
      }
    } finally {
      await ledger.close();
    }
  });

  it("deduplicates PreToolUse governance blocks, skips allow/bypassed/PostToolUse, and infers rule IDs", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-gov-");
    const nowMs = Date.parse("2026-12-03T10:10:00.000Z");
    const ledger = new HistoryLedger({ dataDir, nowFn: () => nowMs });

    try {
      const events: BridgeEvent[] = [
        makeBridgeEvent({
          ts: "2026-12-03T10:05:00.000Z",
          toolCallId: "tc-deny",
          decision: "deny",
          commandPreview: "Start-Process node.exe -ArgumentList server.js",
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:06:00.000Z",
          toolCallId: "tc-rewrite",
          decision: "rewritten",
          commandPreview: "$env:PYTHONUNBUFFERED='1'; python C:\\Users\\Bob\\app.py",
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:07:00.000Z",
          toolCallId: "tc-ask",
          decision: "ask",
          commandPreview: "cmd /c start worker.bat",
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:08:00.000Z",
          toolCallId: "tc-force-ask",
          decision: "force_ask",
          commandPreview: "wscript helper.vbs",
          matchedRuleIds: ["wscript_detached", "custom_rule_x"],
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:08:10.000Z",
          toolCallId: "tc-allow",
          decision: "allow",
          commandPreview: "npm test",
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:08:20.000Z",
          toolCallId: "tc-bypassed",
          decision: "bypassed",
          commandPreview: "Start-Process app.exe # agy-vitals:allow",
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:08:30.000Z",
          hookEventName: "PostToolUse",
          toolCallId: "tc-post",
          decision: "deny",
          commandPreview: "Start-Process app.exe",
        }),
      ];

      await ledger.ingestBridgeEvents(events);
      // Duplicate ingestion must not create duplicate governance entries.
      await ledger.ingestBridgeEvents(events);

      const analytics = await ledger.query({ scope: "all", timeWindow: "all" });
      expect(analytics.kpi.governanceBlocksTotal).toBe(4);
      expect(analytics.kpi.denyCount).toBe(1);
      expect(analytics.kpi.overwriteCount).toBe(1);
      expect(analytics.kpi.warnCount).toBe(2);

      const ruleSets = analytics.topHangPatterns.map((p) => p.matchedRuleIds);
      expect(ruleSets).toContainEqual(["start_process_detached"]);
      expect(ruleSets).toContainEqual(["python_unbuffered"]);
      expect(ruleSets).toContainEqual(["cmd_c_start"]);
      expect(ruleSets).toContainEqual(["custom_rule_x", "wscript_detached"]);

      const pythonPattern = analytics.topHangPatterns.find((p) => p.executable === "python");
      expect(pythonPattern?.sampleCommandRedacted).not.toContain("Bob");
      expect(pythonPattern?.sampleCommandRedacted).toContain("<USER>");
    } finally {
      await ledger.close();
    }
  });

  it("maps PreToolUse decision 'warn' and forwards explicit singular matchedRuleId to layered attribution (D-15)", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-custom-warn-");
    const nowMs = Date.parse("2026-12-03T10:15:00.000Z");
    const ledger = new HistoryLedger({ dataDir, nowFn: () => nowMs });

    try {
      const events: BridgeEvent[] = [
        makeBridgeEvent({
          ts: "2026-12-03T10:10:00.000Z",
          toolCallId: "tc-custom-warn",
          decision: "warn",
          matchedRuleId: "cli-pack/pip-prompt",
          // Include Start-Process substring to prove explicit matchedRuleId overrides regex fallback
          commandPreview: "pip install requests # note: Start-Process",
        }),
        makeBridgeEvent({
          ts: "2026-12-03T10:11:00.000Z",
          toolCallId: "tc-custom-deny",
          decision: "deny",
          matchedRuleId: "cli-pack/pip-block",
          commandPreview: "pip install --index-url http://bad.local pkg",
        }),
      ];

      await ledger.ingestBridgeEvents(events);
      const analytics = await ledger.query({ scope: "all", timeWindow: "all" });

      expect(analytics.kpi.governanceBlocksTotal).toBe(2);
      expect(analytics.kpi.denyCount).toBe(1);
      expect(analytics.kpi.warnCount).toBe(1);

      const pipWarn = analytics.topHangPatterns.find((p) =>
        p.matchedRuleIds.includes("cli-pack/pip-prompt"),
      );
      expect(pipWarn).toBeDefined();
      expect(pipWarn).toMatchObject({
        matchedRuleIds: ["cli-pack/pip-prompt"],
        warnCount: 1,
        warnRuleIds: ["cli-pack/pip-prompt"],
      });

      const pipDeny = analytics.topHangPatterns.find((p) =>
        p.matchedRuleIds.includes("cli-pack/pip-block"),
      );
      expect(pipDeny).toBeDefined();
      expect(pipDeny).toMatchObject({
        matchedRuleIds: ["cli-pack/pip-block"],
        warnCount: 0,
        warnRuleIds: [],
      });
    } finally {
      await ledger.close();
    }
  });

  it("debounces non-terminal writes for 5s, flushes immediately on terminal/rescue/clear, and serializes writes via writeChain", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const startMs = Date.parse("2026-12-03T11:00:00.000Z");
    vi.setSystemTime(startMs);

    const dataDir = await makeTempDir("agy-vitals-ledger-debounce-");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => Date.now(),
    });
    const historyPath = path.join(dataDir, TASK_HISTORY_FILENAME);

    try {
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            taskKey: "conv-1/task-active",
            status: "running",
            quietDurationMs: 1_000,
          }),
        ],
        Date.now(),
      );

      // Not yet written before 5,000 ms debounce elapses.
      await vi.advanceTimersByTimeAsync(4_999);
      await expect(fs.stat(historyPath)).rejects.toMatchObject({ code: "ENOENT" });

      // Crossing 5,000 ms triggers writeTextAtomic; wait for writeChain completion.
      await vi.advanceTimersByTimeAsync(1);
      await ledger.flush();
      const afterDebounce = await fs.readFile(historyPath, "utf8");
      expect(afterDebounce).toContain("conv-1/task-active");

      // Terminal transition flushes immediately without waiting 5s.
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            taskKey: "conv-1/task-terminal",
            status: "failed",
            finishedAt: new Date(Date.now()).toISOString(),
            health: {
              healthState: "FAILED",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: new Date(Date.now()).toISOString(),
            },
          }),
        ],
        Date.now(),
      );
      const afterTerminal = await fs.readFile(historyPath, "utf8");
      expect(afterTerminal).toContain("conv-1/task-terminal");

      // Non-terminal update schedules debounce, then rescue outcome cancels timer and flushes immediately.
      const rescueTask = makeTask({
        taskKey: "conv-1/task-rescue",
        status: "silent",
        quietDurationMs: 35_000,
        health: {
          healthState: "SUSPECTED_DEADLOCK",
          rootCause: "STDIN_BLOCKED",
          wakeupNeeded: true,
          wakeupReason: "deadlock_detected",
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 2,
          evaluatedAt: new Date(Date.now()).toISOString(),
        },
      });
      await ledger.ingestSnapshotTasks([rescueTask], Date.now());
      expect(await fs.readFile(historyPath, "utf8")).not.toContain("conv-1/task-rescue");

      const rescueReq: RescueKillTreeRequest = {
        conversationId: "conv-1",
        taskKey: "conv-1/task-rescue",
        targetPids: [9999],
      };
      const rescueRes: RescueKillTreeResult = {
        ok: true,
        status: "killed",
        taskKey: "conv-1/task-rescue",
        conversationId: "conv-1",
        platform: "win32",
        summary: "Terminated process tree",
        pidResults: [{ pid: 9999, status: "killed", exitCode: 0 }],
        auditLogged: true,
        executedAt: new Date(Date.now() + 100).toISOString(),
      };
      await ledger.recordRescueOutcome(rescueReq, rescueTask, rescueRes);

      const afterRescue = await fs.readFile(historyPath, "utf8");
      expect(afterRescue).toContain("conv-1/task-rescue");
      expect(afterRescue).toContain('"rescued":true');

      // Concurrent operations + close() wait cleanly without corrupting JSONL.
      await Promise.all([
        ledger.ingestSnapshotTasks([makeTask({ taskKey: "conv-1/task-c1", status: "running" })]),
        ledger.ingestBridgeEvents([makeBridgeEvent({ toolCallId: "tc-concurrent" })]),
        ledger.close(),
      ]);

      const finalRaw = await fs.readFile(historyPath, "utf8");
      const finalLines = finalRaw.trim().split("\n").filter(Boolean);
      for (const line of finalLines) {
        expect(isHistoryLedgerEntry(JSON.parse(line))).toBe(true);
      }
      expect(finalRaw).toContain("conv-1/task-c1");
      expect(finalRaw).toContain("tc-concurrent");
    } finally {
      await ledger.close();
    }
  });

  it("rotates over maxRecords/maxBytes keeping newest entries, retries Windows NTFS rename errors, and skips corrupt JSONL lines", async () => {
    // 1. Corrupt line tolerance on startup
    const corruptDir = await makeTempDir("agy-vitals-ledger-corrupt-");
    const validRecord = {
      schemaVersion: 1,
      kind: "task",
      id: "conv-1::conv-1/task-valid",
      conversationId: "conv-1",
      taskKey: "conv-1/task-valid",
      firstSeenAt: "2026-12-03T09:00:00.000Z",
      lastSeenAt: "2026-12-03T09:05:00.000Z",
      finishedAt: "2026-12-03T09:05:00.000Z",
      finalStatus: "completed",
      finalHealthState: "DONE",
      peakHealthState: "DONE",
      hadDeadlock: false,
      hadZombie: false,
      maxQuietDurationMs: 0,
      rescued: false,
      fingerprint: "npm test",
      executable: "npm",
      sampleCommandRedacted: "npm test",
    };
    await fs.writeFile(
      path.join(corruptDir, TASK_HISTORY_FILENAME),
      `{not-valid-json\n{"schemaVersion":999,"kind":"task"}\n${JSON.stringify(validRecord)}\n`,
      "utf8",
    );

    const corruptLedger = new HistoryLedger({ dataDir: corruptDir });
    const loadedAnalytics = await corruptLedger.query({ scope: "all", timeWindow: "all" });
    expect(loadedAnalytics.totalLedgerEntries).toBe(1);
    expect(loadedAnalytics.kpi.doneCount).toBe(1);
    await corruptLedger.close();

    // 2. Count rotation + Windows NTFS EBUSY/EPERM retry backoff
    const rotDir = await makeTempDir("agy-vitals-ledger-rotate-count-");
    let renameAttempts = 0;
    const retryDelays: number[] = [];
    const baseMs = Date.parse("2026-12-03T08:00:00.000Z");

    const rotLedger = new HistoryLedger({
      dataDir: rotDir,
      maxRecords: 8,
      rotateKeepRecords: 5,
      nowFn: () => baseMs + 60_000,
      sleepFn: async (ms) => {
        retryDelays.push(ms);
      },
      renameFn: async (src, dst) => {
        renameAttempts += 1;
        if (renameAttempts === 1) {
          throw makeErrno("EBUSY");
        }
        if (renameAttempts === 2) {
          throw makeErrno("EPERM");
        }
        await fs.rename(src, dst);
      },
    });

    const tasks: TelemetryTask[] = [];
    for (let i = 0; i < 10; i += 1) {
      const ts = new Date(baseMs + i * 1_000).toISOString();
      tasks.push(
        makeTask({
          taskKey: `conv-1/task-${String(i).padStart(2, "0")}`,
          startedAt: ts,
          finishedAt: ts,
          status: "completed",
        }),
      );
    }
    await rotLedger.ingestSnapshotTasks(tasks, baseMs + 20_000);
    await rotLedger.close();

    expect(renameAttempts).toBeGreaterThanOrEqual(3);
    expect(retryDelays).toEqual([20, 40]);

    const rotatedLines = (await fs.readFile(path.join(rotDir, TASK_HISTORY_FILENAME), "utf8"))
      .trim()
      .split("\n");
    expect(rotatedLines).toHaveLength(5);
    expect(rotatedLines[0]).toContain("task-05");
    expect(rotatedLines[4]).toContain("task-09");
    expect(await fs.readdir(rotDir)).toEqual([TASK_HISTORY_FILENAME]);

    // 3. Byte-size rotation
    const byteDir = await makeTempDir("agy-vitals-ledger-rotate-bytes-");
    const byteLedger = new HistoryLedger({
      dataDir: byteDir,
      maxRecords: 2_000,
      maxBytes: 1_500,
      rotateKeepRecords: 2,
      nowFn: () => baseMs + 60_000,
    });

    const largeTasks: TelemetryTask[] = Array.from({ length: 6 }, (_, i) => {
      const ts = new Date(baseMs + i * 1_000).toISOString();
      return makeTask({
        taskKey: `conv-1/big-${i}`,
        commandLine: `python script_${i}.py ${"arg ".repeat(30)}`,
        startedAt: ts,
        finishedAt: ts,
        status: "completed",
      });
    });
    await byteLedger.ingestSnapshotTasks(largeTasks, baseMs + 10_000);
    await byteLedger.close();

    const byteFile = await fs.readFile(path.join(byteDir, TASK_HISTORY_FILENAME), "utf8");
    const byteLines = byteFile.trim().split("\n");
    expect(byteLines.length).toBeLessThanOrEqual(2);
    expect(Buffer.byteLength(byteFile, "utf8")).toBeLessThanOrEqual(1_500);
    expect(byteFile).toContain("big-5");
  });

  it("backfills existing events.jsonl & rescue-audit.jsonl read-only, blocks resurrection after clear(), and never mutates rescue-audit.jsonl", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-clear-");
    const oldEventTs = "2026-12-03T09:00:00.000Z";
    const oldRescueTs = "2026-12-03T09:05:00.000Z";
    const clearTimeMs = Date.parse("2026-12-03T10:00:00.000Z");
    let currentNowMs = clearTimeMs;

    const oldEvent: BridgeEvent = makeBridgeEvent({
      ts: oldEventTs,
      toolCallId: "tc-old-1",
      commandPreview: "Start-Process worker.exe",
      decision: "deny",
    });
    const oldAudit: RescueAuditEntry = {
      schemaVersion: 1,
      ts: oldRescueTs,
      action: "kill_tree",
      conversationId: "conv-1",
      taskKey: "conv-1/task-old-rescued",
      platform: "win32",
      healthState: "SUSPECTED_DEADLOCK",
      probeConfidence: "high",
      targetPids: [4321],
      status: "killed",
      pidResults: [{ pid: 4321, status: "killed", exitCode: 0 }],
      commandPreviewRedacted: "python C:\\Users\\<USER>\\stuck.py",
    };

    const auditPath = path.join(dataDir, RESCUE_AUDIT_FILENAME);
    const auditRaw = `${JSON.stringify(oldAudit)}\n`;
    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${JSON.stringify(oldEvent)}\n`,
      "utf8",
    );
    await fs.writeFile(auditPath, auditRaw, "utf8");
    const auditStatBefore = await fs.stat(auditPath);

    const ledger1 = new HistoryLedger({
      dataDir,
      nowFn: () => currentNowMs,
    });

    const beforeClear = await ledger1.query({ scope: "all", timeWindow: "all" });
    expect(beforeClear.kpi.governanceBlocksTotal).toBe(1);
    expect(beforeClear.kpi.rescueCount).toBe(1);
    expect(beforeClear.kpi.rescueSuccessCount).toBe(1);

    const cleared = await ledger1.clear();
    expect(cleared).toEqual({
      ok: true,
      clearedAt: new Date(clearTimeMs).toISOString(),
      clearedTaskRecords: 1,
      clearedGovernanceRecords: 1,
      auditLogPreserved: true,
    });

    const historyAfterClear = await fs.readFile(path.join(dataDir, TASK_HISTORY_FILENAME), "utf8");
    expect(historyAfterClear).toBe("");
    const metaRaw = JSON.parse(
      await fs.readFile(path.join(dataDir, ANALYTICS_META_FILENAME), "utf8"),
    ) as unknown;
    expect(isAnalyticsMetaState(metaRaw)).toBe(true);
    if (isAnalyticsMetaState(metaRaw)) {
      expect(metaRaw.clearedAt).toBe(new Date(clearTimeMs).toISOString());
    }

    // Attempt to ingest old terminal tasks and terminal task missing timestamps -> all must be ignored!
    currentNowMs = clearTimeMs + 5_000;
    await ledger1.ingestSnapshotTasks(
      [
        makeTask({
          taskKey: "conv-1/old-done-finished-at",
          status: "completed",
          startedAt: "2026-12-03T08:00:00.000Z",
          finishedAt: "2026-12-03T09:59:59.000Z",
        }),
        makeTask({
          taskKey: "conv-1/old-failed-missing-ts",
          status: "failed",
          startedAt: undefined,
          finishedAt: undefined,
          lastLogGrowthAt: undefined,
        }),
      ],
      currentNowMs,
    );

    const afterOldAttempt = await ledger1.query({ scope: "all", timeWindow: "all" });
    expect(afterOldAttempt.totalLedgerEntries).toBe(0);
    await ledger1.close();

    // Restart with a fresh HistoryLedger instance: old events.jsonl & rescue-audit.jsonl must NOT resurrect.
    const ledger2 = new HistoryLedger({
      dataDir,
      nowFn: () => clearTimeMs + 10_000,
    });
    const afterRestart = await ledger2.query({ scope: "all", timeWindow: "all" });
    expect(afterRestart.totalLedgerEntries).toBe(0);
    expect(afterRestart.clearedAt).toBe(new Date(clearTimeMs).toISOString());

    // A task active or newly completed after clearedAt MUST still be captured.
    const postClearDoneTs = new Date(clearTimeMs + 15_000).toISOString();
    await ledger2.ingestSnapshotTasks(
      [
        makeTask({
          taskKey: "conv-1/new-post-clear",
          status: "completed",
          startedAt: postClearDoneTs,
          finishedAt: postClearDoneTs,
        }),
      ],
      clearTimeMs + 15_000,
    );
    const afterNew = await ledger2.query({ scope: "all", timeWindow: "all" });
    expect(afterNew.kpi.totalTasks).toBe(1);
    expect(afterNew.kpi.doneCount).toBe(1);
    await ledger2.close();

    // Verify rescue-audit.jsonl remained completely untouched byte-for-byte.
    const auditContentAfter = await fs.readFile(auditPath, "utf8");
    const auditStatAfter = await fs.stat(auditPath);
    expect(auditContentAfter).toBe(auditRaw);
    expect(auditStatAfter.size).toBe(auditStatBefore.size);
  });

  it("ignores pre-watermark active snapshots and pre-watermark rescue outcomes racing with clear() (WR-01)", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-race-");
    let nowMs = Date.parse("2026-12-03T11:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      flushDebounceMs: 25,
      nowFn: () => nowMs,
    });

    try {
      const preClearSnapshotMs = nowMs;
      // Clear occurs while a snapshot captured at preClearSnapshotMs is still in flight (e.g., slow CIM probe).
      nowMs = preClearSnapshotMs + 500;
      const clearResult = await ledger.clear();
      expect(clearResult.ok).toBe(true);

      // Late-arriving active/deadlocked snapshot captured BEFORE clear() must be dropped.
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            taskKey: "conv-1/pre-clear-active",
            status: "silent",
            quietDurationMs: 40_000,
            startedAt: new Date(preClearSnapshotMs - 5_000).toISOString(),
            health: {
              healthState: "SUSPECTED_DEADLOCK",
              rootCause: "STDIN_BLOCKED",
              wakeupNeeded: true,
              wakeupReason: "deadlock_detected",
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 2,
              evaluatedAt: new Date(preClearSnapshotMs).toISOString(),
            },
          }),
        ],
        preClearSnapshotMs,
      );

      // Late-arriving rescue outcome whose executedAt <= clearedAt must also be dropped.
      await ledger.recordRescueOutcome(
        {
          conversationId: "conv-1",
          taskKey: "conv-1/pre-clear-rescue",
          targetPids: [1234],
        },
        makeTask({
          taskKey: "conv-1/pre-clear-rescue",
          status: "silent",
        }),
        {
          ok: true,
          status: "killed",
          taskKey: "conv-1/pre-clear-rescue",
          conversationId: "conv-1",
          platform: "win32",
          summary: "Terminated",
          pidResults: [{ pid: 1234, status: "killed", exitCode: 0 }],
          auditLogged: true,
          executedAt: new Date(preClearSnapshotMs + 500).toISOString(),
        },
      );

      await ledger.flush();

      const historyRaw = await fs.readFile(path.join(dataDir, TASK_HISTORY_FILENAME), "utf8");
      expect(historyRaw).toBe("");

      // Next clear() should report 0 cleared records (no pre-clear pollution).
      nowMs += 1_000;
      const secondClear = await ledger.clear();
      expect(secondClear.clearedTaskRecords).toBe(0);
      expect(secondClear.clearedGovernanceRecords).toBe(0);
    } finally {
      await ledger.close();
    }
  });

  it("writes consistent fallback peakHealthState and hadDeadlock when recordRescueOutcome runs without prior task context (IN-01)", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-rescue-fallback-");
    const baseMs = Date.parse("2026-12-03T12:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => baseMs,
    });

    try {
      await ledger.recordRescueOutcome(
        {
          conversationId: "conv-1",
          taskKey: "conv-1/orphan-rescue",
          targetPids: [4242],
        },
        undefined,
        {
          ok: true,
          status: "killed",
          taskKey: "conv-1/orphan-rescue",
          conversationId: "conv-1",
          platform: "win32",
          summary: "Terminated orphan",
          pidResults: [{ pid: 4242, status: "killed", exitCode: 0 }],
          auditLogged: true,
          executedAt: new Date(baseMs + 50).toISOString(),
        },
      );

      const raw = await fs.readFile(path.join(dataDir, TASK_HISTORY_FILENAME), "utf8");
      const parsed = JSON.parse(raw.trim()) as {
        finalHealthState: string;
        peakHealthState: string;
        hadDeadlock: boolean;
        hadZombie: boolean;
        rescued: boolean;
      };
      expect(parsed.finalHealthState).toBe("FAILED");
      expect(parsed.peakHealthState).toBe("FAILED");
      expect(parsed.hadDeadlock).toBe(false);
      expect(parsed.hadZombie).toBe(false);
      expect(parsed.rescued).toBe(true);

      const analytics = await ledger.query({ scope: "all", timeWindow: "all" });
      expect(analytics.kpi.deadlockOrZombieCount).toBe(0);
      expect(analytics.kpi.rescueCount).toBe(1);
    } finally {
      await ledger.close();
    }
  });

  it("skips transient pending approval-gate tasks without polluting task-history.jsonl", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-skip-pending-");
    const baseMs = Date.parse("2026-12-05T10:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => baseMs,
    });

    try {
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-9",
            taskStepIndex: 9,
            status: "pending",
            isApprovalPending: true,
            logExists: false,
            logBytes: 0,
            health: {
              healthState: "NEEDS_APPROVAL",
              rootCause: "APPROVAL_GATE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "none",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: new Date(baseMs).toISOString(),
            },
          }),
        ],
        baseMs,
      );

      await ledger.flush();
      const analyticsBefore = await ledger.query({ scope: "all", timeWindow: "all" });
      expect(analyticsBefore.totalLedgerEntries).toBe(0);
      await expect(fs.stat(path.join(dataDir, TASK_HISTORY_FILENAME))).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Once a real task at the same step completes, it is persisted normally.
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-9",
            taskStepIndex: 9,
            status: "completed",
            finishedAt: new Date(baseMs + 5_000).toISOString(),
          }),
        ],
        baseMs + 5_000,
      );

      const analyticsAfter = await ledger.query({ scope: "all", timeWindow: "all" });
      expect(analyticsAfter.totalLedgerEntries).toBe(1);
      expect(analyticsAfter.kpi.doneCount).toBe(1);
    } finally {
      await ledger.close();
    }
  });

  it("freezes maxQuietDurationMs for already-terminal tasks without rewriting task-history.jsonl (T6, Bug A)", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-freeze-quiet-");
    let nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => nowMs,
    });

    try {
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-2",
            status: "completed",
            finishedAt: "2026-12-23T10:00:10.000Z",
            quietDurationMs: 4_000,
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      const historyPath = path.join(dataDir, TASK_HISTORY_FILENAME);
      const firstRaw = await fs.readFile(historyPath, "utf8");
      const firstStat = await fs.stat(historyPath);

      // Subsequent poll with inflated quietDurationMs must NOT update maxQuietDurationMs or rewrite disk.
      nowMs += 300_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-2",
            status: "completed",
            finishedAt: "2026-12-23T10:00:10.000Z",
            quietDurationMs: 304_000,
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      const secondRaw = await fs.readFile(historyPath, "utf8");
      const secondStat = await fs.stat(historyPath);
      expect(secondRaw).toBe(firstRaw);
      expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);

      const analytics = await ledger.query({ scope: "all", timeWindow: "all" });
      expect(analytics.kpi.avgQuietDurationMs).toBe(4_000);
    } finally {
      await ledger.close();
    }
  });

  it("WR-05: resumes updating maxQuietDurationMs when a terminal task restarts under the same taskKey", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-restart-quiet-");
    let nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => nowMs,
    });

    try {
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-restart",
            status: "completed",
            finishedAt: "2026-12-23T10:00:10.000Z",
            quietDurationMs: 4_000,
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      // Same taskKey restarts into running state -> maxQuietDurationMs must unfreeze and update.
      nowMs += 60_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-restart",
            status: "running",
            startedAt: new Date(nowMs).toISOString(),
            quietDurationMs: 50_000,
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      const historyPath = path.join(dataDir, TASK_HISTORY_FILENAME);
      const restartedLine = JSON.parse((await fs.readFile(historyPath, "utf8")).trim()) as {
        finalStatus: string;
        maxQuietDurationMs: number;
      };
      expect(restartedLine.finalStatus).toBe("running");
      expect(restartedLine.maxQuietDurationMs).toBe(50_000);

      // Transitions back to completed with 60s -> captures 60s, then freezes on subsequent completed polls.
      nowMs += 10_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-restart",
            status: "completed",
            finishedAt: new Date(nowMs).toISOString(),
            quietDurationMs: 60_000,
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      nowMs += 120_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-restart",
            status: "completed",
            finishedAt: new Date(nowMs - 120_000).toISOString(),
            quietDurationMs: 180_000,
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      const finalLine = JSON.parse((await fs.readFile(historyPath, "utf8")).trim()) as {
        finalStatus: string;
        maxQuietDurationMs: number;
      };
      expect(finalLine.finalStatus).toBe("completed");
      expect(finalLine.maxQuietDurationMs).toBe(60_000);
    } finally {
      await ledger.close();
    }
  });

  it("aligns rootCause by peak health severity in both upsert and disk merge paths (T7, Bug C)", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-peak-rootcause-");
    let nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => nowMs,
    });

    try {
      // Incremental upsert: SUSPECTED_DEADLOCK (STDIN_BLOCKED) -> ZOMBIE_STALE (PROCESS_EXITED_STALE_STATE)
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-7",
            status: "silent",
            quietDurationMs: 45_000,
            health: {
              healthState: "SUSPECTED_DEADLOCK",
              rootCause: "STDIN_BLOCKED",
              wakeupNeeded: true,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 3,
              evaluatedAt: new Date(nowMs).toISOString(),
            },
          }),
        ],
        nowMs,
      );

      nowMs += 10_000;
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-1",
            taskKey: "conv-1/task-7",
            status: "silent",
            quietDurationMs: 55_000,
            health: {
              healthState: "ZOMBIE_STALE",
              rootCause: "PROCESS_EXITED_STALE_STATE",
              wakeupNeeded: true,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 4,
              evaluatedAt: new Date(nowMs).toISOString(),
            },
          }),
        ],
        nowMs,
      );
      await ledger.flush();

      const historyPath = path.join(dataDir, TASK_HISTORY_FILENAME);
      const rawLine = (await fs.readFile(historyPath, "utf8")).trim();
      const parsed = JSON.parse(rawLine) as {
        peakHealthState: string;
        rootCause: string;
      };
      expect(parsed.peakHealthState).toBe("SUSPECTED_DEADLOCK");
      expect(parsed.rootCause).toBe("STDIN_BLOCKED");

      // Also exercise mergeTaskRecords() by appending a duplicate ZOMBIE_STALE line and reloading.
      const lowerSeverityDuplicate = {
        ...JSON.parse(rawLine),
        lastSeenAt: new Date(nowMs + 5_000).toISOString(),
        peakHealthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
      };
      await fs.writeFile(
        historyPath,
        `${rawLine}\n${JSON.stringify(lowerSeverityDuplicate)}\n`,
        "utf8",
      );

      const reloaded = new HistoryLedger({ dataDir, nowFn: () => nowMs + 10_000 });
      try {
        const analytics = await reloaded.query({ scope: "all", timeWindow: "all" });
        expect(analytics.rootCauseDistribution).toEqual([
          { rootCause: "STDIN_BLOCKED", count: 1, percentage: 100 },
        ]);
      } finally {
        await reloaded.close();
      }
    } finally {
      await ledger.close();
    }
  });

  it("guards terminal records against undated or stale-timestamp non-terminal regression while allowing confirmed restarts", async () => {
    const dataDir = await makeTempDir("agy-vitals-ledger-terminal-guard-");
    const baseMs = Date.parse("2026-12-27T01:00:00.000Z");
    const finishedIso = new Date(baseMs + 30_000).toISOString();
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => baseMs + 60_000,
    });

    try {
      // Seed terminal DONE record with finishedAt
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-fork",
            taskKey: "conv-fork/task-349",
            taskStepIndex: 349,
            taskKind: "shell",
            status: "completed",
            startedAt: new Date(baseMs).toISOString(),
            finishedAt: finishedIso,
            quietDurationMs: 1_000,
            health: {
              healthState: "DONE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: finishedIso,
            },
          }),
        ],
        baseMs + 30_000,
      );
      await ledger.flush();

      // 1. Undated unknown ZOMBIE_STALE orphan must be ignored
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-fork",
            taskKey: "conv-fork/task-349",
            taskStepIndex: 349,
            taskKind: "unknown",
            status: "silent",
            startedAt: undefined,
            finishedAt: undefined,
            quietDurationMs: 120_000,
            health: {
              healthState: "ZOMBIE_STALE",
              rootCause: "PROCESS_EXITED_STALE_STATE",
              wakeupNeeded: true,
              wakeupReason: "zombie_stale_detected",
              probeMode: "win32_cim",
              probeConfidence: "none",
              listeningPorts: [],
              consecutiveZeroGrowth: 2,
              evaluatedAt: new Date(baseMs + 60_000).toISOString(),
            },
          }),
        ],
        baseMs + 60_000,
      );

      // 2. Non-terminal sample with startedAt <= existing.finishedAt must also be ignored
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-fork",
            taskKey: "conv-fork/task-349",
            taskStepIndex: 349,
            taskKind: "shell",
            status: "running",
            startedAt: finishedIso,
            finishedAt: undefined,
            quietDurationMs: 5_000,
            health: {
              healthState: "ACTIVE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: new Date(baseMs + 65_000).toISOString(),
            },
          }),
        ],
        baseMs + 65_000,
      );
      await ledger.flush();

      const historyPath = path.join(dataDir, TASK_HISTORY_FILENAME);
      const readLastForKey = async (key: string) => {
        const raw = await fs.readFile(historyPath, "utf8");
        const lines = raw
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        return lines.filter((item) => item.taskKey === key).at(-1);
      };

      const afterRejected = await readLastForKey("conv-fork/task-349");
      expect(afterRejected?.finalStatus).toBe("completed");
      expect(afterRejected?.finalHealthState).toBe("DONE");
      expect(afterRejected?.hadZombie).toBe(false);
      expect(afterRejected?.finishedAt).toBe(finishedIso);

      // 3. Confirmed restart (startedAt > existing.finishedAt) IS allowed
      const restartIso = new Date(baseMs + 40_000).toISOString();
      await ledger.ingestSnapshotTasks(
        [
          makeTask({
            conversationId: "conv-fork",
            taskKey: "conv-fork/task-349",
            taskStepIndex: 349,
            taskKind: "shell",
            status: "running",
            startedAt: restartIso,
            finishedAt: undefined,
            quietDurationMs: 1_000,
            health: {
              healthState: "ACTIVE",
              wakeupNeeded: false,
              probeMode: "win32_cim",
              probeConfidence: "high",
              listeningPorts: [],
              consecutiveZeroGrowth: 0,
              evaluatedAt: new Date(baseMs + 70_000).toISOString(),
            },
          }),
        ],
        baseMs + 70_000,
      );
      await ledger.flush();

      const afterRestart = await readLastForKey("conv-fork/task-349");
      expect(afterRestart?.finalStatus).toBe("running");
      expect(afterRestart?.finalHealthState).toBe("ACTIVE");

      // 4. Terminal record WITHOUT finishedAt (e.g. legacy JSONL entry):
      // rejects undated unknown, allows explicit startedAt or non-unknown taskKind.
      const legacyTerminalNoFinishedAt = {
        schemaVersion: 1,
        kind: "task",
        id: "conv-fork::conv-fork/task-400",
        conversationId: "conv-fork",
        taskKey: "conv-fork/task-400",
        firstSeenAt: new Date(baseMs).toISOString(),
        lastSeenAt: new Date(baseMs + 71_000).toISOString(),
        finalStatus: "completed",
        finalHealthState: "DONE",
        peakHealthState: "DONE",
        hadDeadlock: false,
        hadZombie: false,
        rescued: false,
        maxQuietDurationMs: 0,
        fingerprint: "npm run build",
        executable: "npm",
        sampleCommandRedacted: "npm run build",
      };
      await fs.appendFile(historyPath, `${JSON.stringify(legacyTerminalNoFinishedAt)}\n`, "utf8");
      const reloaded = new HistoryLedger({ dataDir, nowFn: () => baseMs + 75_000 });
      try {
        await reloaded.ingestSnapshotTasks(
          [
            makeTask({
              conversationId: "conv-fork",
              taskKey: "conv-fork/task-400",
              taskStepIndex: 400,
              taskKind: "unknown",
              status: "silent",
              startedAt: undefined,
              finishedAt: undefined,
              quietDurationMs: 90_000,
              health: {
                healthState: "ZOMBIE_STALE",
                rootCause: "PROCESS_EXITED_STALE_STATE",
                wakeupNeeded: true,
                wakeupReason: "zombie_stale_detected",
                probeMode: "win32_cim",
                probeConfidence: "none",
                listeningPorts: [],
                consecutiveZeroGrowth: 2,
                evaluatedAt: new Date(baseMs + 72_000).toISOString(),
              },
            }),
          ],
          baseMs + 72_000,
        );
        await reloaded.flush();

        const t400AfterOrphan = await readLastForKey("conv-fork/task-400");
        expect(t400AfterOrphan?.finalStatus).toBe("completed");
        expect(t400AfterOrphan?.hadZombie).toBe(false);

        await reloaded.ingestSnapshotTasks(
          [
            makeTask({
              conversationId: "conv-fork",
              taskKey: "conv-fork/task-400",
              taskStepIndex: 400,
              taskKind: "shell",
              status: "running",
              startedAt: undefined,
              finishedAt: undefined,
              quietDurationMs: 1_000,
              health: {
                healthState: "ACTIVE",
                wakeupNeeded: false,
                probeMode: "win32_cim",
                probeConfidence: "high",
                listeningPorts: [],
                consecutiveZeroGrowth: 0,
                evaluatedAt: new Date(baseMs + 73_000).toISOString(),
              },
            }),
          ],
          baseMs + 73_000,
        );
        await reloaded.flush();

        const t400AfterRestart = await readLastForKey("conv-fork/task-400");
        expect(t400AfterRestart?.finalStatus).toBe("running");
        expect(t400AfterRestart?.finalHealthState).toBe("ACTIVE");
      } finally {
        await reloaded.close();
      }
    } finally {
      await ledger.close();
    }
  });
});
