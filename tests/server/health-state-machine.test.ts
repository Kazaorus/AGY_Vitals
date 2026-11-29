import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHealthUnreadAlerts,
  classifyDeadlockRootCause,
  type HealthEvaluationContext,
  HealthStateMachine,
  safeBigIntDelta,
  summarizeHealthCounts,
} from "../../src/server/diagnostics/health-state-machine";
import { buildCompactHealthSnapshot } from "../../src/server/telemetry/telemetry-service";
import {
  type BridgeEvent,
  DEFAULT_UI_PREFS,
  getTaskCompositeId,
  HEALTH_STATES,
  isHealthSnapshot,
  isHealthStateCounts,
  isHealthUnreadAlert,
  isTaskHealthDiagnostics,
  type OsProcessSample,
  type ProcessMatchResult,
  type ProcessTreeCounters,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared/index";

const ORPHAN_FIXTURE_PATH = path.resolve(
  process.cwd(),
  "tests/fixtures/probe/win32-orphan-grandchild.json",
);

interface RawFixtureProcess {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string | null;
  ExecutablePath?: string | null;
  CreationDateIso?: string | null;
  KernelModeTime: string;
  UserModeTime: string;
  ReadTransferCount: string;
  WriteTransferCount: string;
  OtherTransferCount: string;
  OtherOperationCount: string;
  WorkingSetSize?: number;
}

interface OrphanFixtureFile {
  snapshot1: RawFixtureProcess[];
  snapshot2: RawFixtureProcess[];
}

function loadSpikeCSample(
  snapshot: RawFixtureProcess[],
  pid: number,
): { sample: OsProcessSample; counters: ProcessTreeCounters } {
  const raw = snapshot.find((item) => item.ProcessId === pid);
  if (!raw) {
    throw new Error(`Fixture missing PID ${pid}`);
  }
  const kernelModeTime100ns = BigInt(raw.KernelModeTime);
  const userModeTime100ns = BigInt(raw.UserModeTime);
  const readTransferCount = BigInt(raw.ReadTransferCount);
  const writeTransferCount = BigInt(raw.WriteTransferCount);
  const otherTransferCount = BigInt(raw.OtherTransferCount);
  const otherOperationCount = BigInt(raw.OtherOperationCount);

  const sample: OsProcessSample = {
    pid: raw.ProcessId,
    parentPid: raw.ParentProcessId,
    name: raw.Name,
    commandLine: raw.CommandLine ?? undefined,
    executablePath: raw.ExecutablePath ?? undefined,
    creationDateIso: raw.CreationDateIso ?? undefined,
    creationTimeMs: raw.CreationDateIso ? Date.parse(raw.CreationDateIso) : undefined,
    kernelModeTime100ns,
    userModeTime100ns,
    readTransferCount,
    writeTransferCount,
    otherTransferCount,
    otherOperationCount,
    workingSetSizeBytes: raw.WorkingSetSize,
  };

  const counters: ProcessTreeCounters = {
    cpuTime100ns: kernelModeTime100ns + userModeTime100ns,
    ioTransferBytes: readTransferCount + writeTransferCount,
    otherTransferBytes: otherTransferCount,
    otherOperationCount,
  };

  return { sample, counters };
}

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1/task-1",
    conversationId: "conv-1",
    taskStepIndex: 1,
    taskKind: "shell",
    title: "Run background job",
    commandLine: "node worker.js",
    startedAt: "2026-11-27T07:57:00.000Z",
    status: "silent",
    logExists: true,
    logBytes: 128,
    quietDurationMs: 20_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      fsStatus: overrides.status ?? "silent",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeMatch(
  task: TelemetryTask,
  overrides: Partial<ProcessMatchResult> = {},
): ProcessMatchResult {
  const counters: ProcessTreeCounters = overrides.counters ?? {
    cpuTime100ns: 1_000_000n,
    ioTransferBytes: 4_096n,
    otherTransferBytes: 640n,
    otherOperationCount: 170n,
  };

  return {
    taskCompositeId: getTaskCompositeId(task),
    confidence: "high",
    score: 95,
    ambiguousTie: false,
    rootPid: 54524,
    rootName: "node.exe",
    rootCreationDateIso: "2026-11-27T07:57:30.2000000Z",
    rootCommandLineRedacted: "node worker.js",
    descendantPids: [],
    orphanPids: [],
    hasOrphanGrandchild: false,
    matchedProcesses: [],
    counters,
    dimensions: {
      ancestorOrOrphanChain: true,
      commandFingerprint: true,
      timeWindow: true,
      hookBoost: false,
    },
    ...overrides,
  };
}

function makeCtx(overrides: Partial<HealthEvaluationContext> = {}): HealthEvaluationContext {
  return {
    nowMs: Date.parse("2026-11-27T07:58:00.000Z"),
    silenceThresholdMs: DEFAULT_UI_PREFS.silenceThresholdMs,
    deadlockConfirmMs: DEFAULT_UI_PREFS.deadlockConfirmMs,
    probeMode: "win32_cim",
    probeExecuted: true,
    ...overrides,
  };
}

describe("HealthStateMachine", () => {
  it("enforces D-02 double-condition AND debounce, cached snapshot deduplication, and instant reset on activity", () => {
    const fsm = new HealthStateMachine();
    const baseTimeMs = Date.parse("2026-11-27T07:58:00.000Z");

    // Step 1: Enter silence window (16s) -> establish baseline as SILENT_COMPUTING (0)
    const task1 = makeTask({ quietDurationMs: 16_000, logBytes: 128 });
    const match1 = makeMatch(task1);
    const res1 = fsm.evaluateTask(
      task1,
      match1,
      makeCtx({ nowMs: baseTimeMs, snapshotCapturedAtMs: baseTimeMs }),
    );
    expect(isTaskHealthDiagnostics(res1)).toBe(true);
    expect(res1.healthState).toBe("SILENT_COMPUTING");
    expect(res1.consecutiveZeroGrowth).toBe(0);
    expect(res1.wakeupNeeded).toBe(false);

    // Step 2: 1st zero-growth sample even with quietDurationMs=35s -> still SILENT_COMPUTING (1)
    const task2 = makeTask({ quietDurationMs: 35_000, logBytes: 128 });
    const res2 = fsm.evaluateTask(
      task2,
      match1,
      makeCtx({ nowMs: baseTimeMs + 5_000, snapshotCapturedAtMs: baseTimeMs + 5_000 }),
    );
    expect(res2.healthState).toBe("SILENT_COMPUTING");
    expect(res2.consecutiveZeroGrowth).toBe(1);

    // Step 3: Duplicate cached snapshot (same snapshotCapturedAtMs) -> must NOT increment counter
    const resCached = fsm.evaluateTask(
      task2,
      match1,
      makeCtx({ nowMs: baseTimeMs + 6_000, snapshotCapturedAtMs: baseTimeMs + 5_000 }),
    );
    expect(resCached.healthState).toBe("SILENT_COMPUTING");
    expect(resCached.consecutiveZeroGrowth).toBe(1);

    // Step 4: 2nd new zero-growth sample, but quietDurationMs=25s < 30s -> still SILENT_COMPUTING (2)
    const task3 = makeTask({ quietDurationMs: 25_000, logBytes: 128 });
    const res3 = fsm.evaluateTask(
      task3,
      match1,
      makeCtx({ nowMs: baseTimeMs + 10_000, snapshotCapturedAtMs: baseTimeMs + 10_000 }),
    );
    expect(res3.healthState).toBe("SILENT_COMPUTING");
    expect(res3.consecutiveZeroGrowth).toBe(2);

    // Step 5: quietDurationMs >= 30s AND consecutiveZeroGrowth >= 2 -> upgrade to SUSPECTED_DEADLOCK
    const task4 = makeTask({
      quietDurationMs: 30_000,
      logBytes: 128,
      commandLine: "node -e 'process.stdin.resume()'",
    });
    const res4 = fsm.evaluateTask(
      task4,
      match1,
      makeCtx({ nowMs: baseTimeMs + 15_000, snapshotCapturedAtMs: baseTimeMs + 15_000 }),
    );
    expect(res4.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(res4.rootCause).toBe("STDIN_BLOCKED");
    expect(res4.consecutiveZeroGrowth).toBe(3);
    expect(res4.wakeupNeeded).toBe(true);
    expect(res4.wakeupReason).toBe("deadlock_detected");

    // Step 6a: Subsequent CPU activity resets consecutiveZeroGrowth to 0 and falls back to SILENT_COMPUTING
    const activeCpuMatch = makeMatch(task4, {
      counters: {
        cpuTime100ns: 1_500_000n,
        ioTransferBytes: 4_096n,
        otherTransferBytes: 640n,
        otherOperationCount: 170n,
      },
    });
    const resRecoveredCpu = fsm.evaluateTask(
      task4,
      activeCpuMatch,
      makeCtx({ nowMs: baseTimeMs + 20_000, snapshotCapturedAtMs: baseTimeMs + 20_000 }),
    );
    expect(resRecoveredCpu.healthState).toBe("SILENT_COMPUTING");
    expect(resRecoveredCpu.consecutiveZeroGrowth).toBe(0);
    expect(resRecoveredCpu.wakeupNeeded).toBe(false);

    // Step 6b: Subsequent log growth falls back to ACTIVE and resets consecutiveZeroGrowth
    const taskLogGrew = makeTask({
      status: "running",
      quietDurationMs: 500,
      logBytes: 512,
      recentBytesPerSec: 128,
    });
    const resRecoveredLog = fsm.evaluateTask(
      taskLogGrew,
      undefined,
      makeCtx({ nowMs: baseTimeMs + 22_500 }),
    );
    expect(resRecoveredLog.healthState).toBe("ACTIVE");
    expect(resRecoveredLog.consecutiveZeroGrowth).toBe(0);
  });

  it("validates D-03 4-dimension BigInt deltas, Spike C OtherOperationCount (+45), and rollover protection", () => {
    const fixture = JSON.parse(fs.readFileSync(ORPHAN_FIXTURE_PATH, "utf8")) as OrphanFixtureFile;
    const baseTimeMs = Date.parse("2026-11-27T07:59:00.000Z");

    // Rollover / counter reset protection
    expect(safeBigIntDelta(100n, 500n)).toBe(0n);
    expect(safeBigIntDelta(500n, 500n)).toBe(0n);
    expect(safeBigIntDelta(9_000_000_000_123n, 9_000_000_000_000n)).toBe(123n);

    // Spike C compute-only task (PID 44424): +41,250,000 CPU 100ns delta
    const fsm = new HealthStateMachine();
    const compute1 = loadSpikeCSample(fixture.snapshot1, 44424);
    const compute2 = loadSpikeCSample(fixture.snapshot2, 44424);
    const computeTask = makeTask({
      taskKey: "conv-1/task-compute",
      quietDurationMs: 45_000,
      commandLine: compute1.sample.commandLine,
    });

    fsm.evaluateTask(
      computeTask,
      makeMatch(computeTask, {
        rootPid: compute1.sample.pid,
        rootCreationDateIso: compute1.sample.creationDateIso,
        matchedProcesses: [compute1.sample],
        counters: compute1.counters,
      }),
      makeCtx({ nowMs: baseTimeMs, snapshotCapturedAtMs: baseTimeMs }),
    );
    const resCompute = fsm.evaluateTask(
      computeTask,
      makeMatch(computeTask, {
        rootPid: compute2.sample.pid,
        rootCreationDateIso: compute2.sample.creationDateIso,
        matchedProcesses: [compute2.sample],
        counters: compute2.counters,
      }),
      makeCtx({ nowMs: baseTimeMs + 2_500, snapshotCapturedAtMs: baseTimeMs + 2_500 }),
    );
    expect(resCompute.healthState).toBe("SILENT_COMPUTING");
    expect(resCompute.consecutiveZeroGrowth).toBe(0);
    expect(resCompute.processTree?.cpuDelta100ns).toBe("41250000");

    // Spike C HTTP small-packet task (PID 54380): OtherTransferCount delta 0, OtherOperationCount +45
    const http1 = loadSpikeCSample(fixture.snapshot1, 54380);
    const http2 = loadSpikeCSample(fixture.snapshot2, 54380);
    // Isolate OtherOperationCount only (hold CPU and transfer counts constant)
    const httpOnlyOtherOp2: ProcessTreeCounters = {
      ...http1.counters,
      otherOperationCount: http2.counters.otherOperationCount,
    };
    const httpTask = makeTask({
      taskKey: "conv-1/task-http",
      quietDurationMs: 45_000,
      commandLine: http1.sample.commandLine,
    });

    fsm.evaluateTask(
      httpTask,
      makeMatch(httpTask, {
        rootPid: http1.sample.pid,
        rootCreationDateIso: http1.sample.creationDateIso,
        matchedProcesses: [http1.sample],
        counters: http1.counters,
      }),
      makeCtx({ nowMs: baseTimeMs, snapshotCapturedAtMs: baseTimeMs }),
    );
    const resHttp = fsm.evaluateTask(
      httpTask,
      makeMatch(httpTask, {
        rootPid: http2.sample.pid,
        rootCreationDateIso: http2.sample.creationDateIso,
        matchedProcesses: [http2.sample],
        counters: httpOnlyOtherOp2,
      }),
      makeCtx({ nowMs: baseTimeMs + 2_500, snapshotCapturedAtMs: baseTimeMs + 2_500 }),
    );
    expect(resHttp.healthState).toBe("SILENT_COMPUTING");
    expect(resHttp.consecutiveZeroGrowth).toBe(0);
    expect(resHttp.processTree?.otherTransferDeltaBytes).toBe("0");
    expect(resHttp.processTree?.otherOperationDelta).toBe("45");

    // Isolated Read+Write transfer growth OR OtherTransferCount growth keeps SILENT_COMPUTING
    const rwTask = makeTask({ taskKey: "conv-1/task-rw", quietDurationMs: 40_000 });
    const rwBase: ProcessTreeCounters = {
      cpuTime100ns: 100n,
      ioTransferBytes: 0n,
      otherTransferBytes: 0n,
      otherOperationCount: 0n,
    };
    fsm.evaluateTask(
      rwTask,
      makeMatch(rwTask, { rootPid: 7001, counters: rwBase }),
      makeCtx({ nowMs: baseTimeMs, snapshotCapturedAtMs: baseTimeMs }),
    );
    const resRw = fsm.evaluateTask(
      rwTask,
      makeMatch(rwTask, {
        rootPid: 7001,
        counters: { ...rwBase, ioTransferBytes: 8_192n },
      }),
      makeCtx({ nowMs: baseTimeMs + 5_000, snapshotCapturedAtMs: baseTimeMs + 5_000 }),
    );
    expect(resRw.healthState).toBe("SILENT_COMPUTING");
    expect(resRw.consecutiveZeroGrowth).toBe(0);
    expect(resRw.processTree?.ioTransferDeltaBytes).toBe("8192");

    const otherXferTask = makeTask({ taskKey: "conv-1/task-other-xfer", quietDurationMs: 40_000 });
    fsm.evaluateTask(
      otherXferTask,
      makeMatch(otherXferTask, { rootPid: 7002, counters: rwBase }),
      makeCtx({ nowMs: baseTimeMs, snapshotCapturedAtMs: baseTimeMs }),
    );
    const resOtherXfer = fsm.evaluateTask(
      otherXferTask,
      makeMatch(otherXferTask, {
        rootPid: 7002,
        counters: { ...rwBase, otherTransferBytes: 512n },
      }),
      makeCtx({ nowMs: baseTimeMs + 5_000, snapshotCapturedAtMs: baseTimeMs + 5_000 }),
    );
    expect(resOtherXfer.healthState).toBe("SILENT_COMPUTING");
    expect(resOtherXfer.consecutiveZeroGrowth).toBe(0);
    expect(resOtherXfer.processTree?.otherTransferDeltaBytes).toBe("512");
  });

  it("enforces D-04 schedule exemption and D-06 none vs low confidence with startup grace", () => {
    const fsm = new HealthStateMachine();
    const nowMs = Date.parse("2026-11-27T07:58:00.000Z");

    // D-04: schedule task silent 120s with no process match -> ACTIVE + probeExempt + no wakeup
    const cronTask = makeTask({
      taskKey: "conv-1/task-cron",
      taskKind: "schedule",
      title: "Cron: */3 * * * *, Prompt: monitor",
      quietDurationMs: 120_000,
      undeliveredCount: 2,
    });
    const resCron = fsm.evaluateTask(cronTask, undefined, makeCtx({ nowMs }));
    expect(resCron.healthState).toBe("ACTIVE");
    expect(resCron.probeExempt).toBe(true);
    expect(resCron.probeConfidence).toBe("none");
    expect(resCron.wakeupNeeded).toBe(false);

    // D-06 startup grace (< 5s since startedAt): none match must NOT emit ZOMBIE_STALE
    const freshTask = makeTask({
      taskKey: "conv-1/task-fresh",
      startedAt: new Date(nowMs - 3_000).toISOString(),
      quietDurationMs: 20_000,
    });
    const resFresh = fsm.evaluateTask(freshTask, undefined, makeCtx({ nowMs }));
    expect(resFresh.healthState).toBe("SILENT_COMPUTING");
    expect(resFresh.wakeupNeeded).toBe(false);

    // D-06 past startup grace (> 5s) + quiet >= 15s + none match -> ZOMBIE_STALE
    const zombieTask = makeTask({
      taskKey: "conv-1/task-zombie",
      startedAt: new Date(nowMs - 25_000).toISOString(),
      quietDurationMs: 20_000,
    });
    const resZombie = fsm.evaluateTask(zombieTask, undefined, makeCtx({ nowMs }));
    expect(resZombie.healthState).toBe("ZOMBIE_STALE");
    expect(resZombie.rootCause).toBe("PROCESS_EXITED_STALE_STATE");
    expect(resZombie.wakeupNeeded).toBe(true);
    expect(resZombie.wakeupReason).toBe("zombie_stale_detected");

    // D-06 low confidence (e.g., tie ambiguity) silent 60s -> stays conservative SILENT_COMPUTING
    const lowConfTask = makeTask({
      taskKey: "conv-1/task-low-conf",
      startedAt: new Date(nowMs - 65_000).toISOString(),
      quietDurationMs: 60_000,
    });
    const lowMatch = makeMatch(lowConfTask, {
      confidence: "low",
      ambiguousTie: true,
      rootPid: 9001,
    });
    const resLow1 = fsm.evaluateTask(
      lowConfTask,
      lowMatch,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }),
    );
    const resLow2 = fsm.evaluateTask(
      lowConfTask,
      lowMatch,
      makeCtx({ nowMs: nowMs + 5_000, snapshotCapturedAtMs: nowMs + 5_000 }),
    );
    const resLow3 = fsm.evaluateTask(
      lowConfTask,
      lowMatch,
      makeCtx({ nowMs: nowMs + 10_000, snapshotCapturedAtMs: nowMs + 10_000 }),
    );
    expect(resLow1.healthState).toBe("SILENT_COMPUTING");
    expect(resLow2.healthState).toBe("SILENT_COMPUTING");
    expect(resLow3.healthState).toBe("SILENT_COMPUTING");
    expect(resLow3.probeConfidence).toBe("low");
    expect(resLow3.wakeupNeeded).toBe(false);
  });

  it("enforces D-10 deterministic precedence chain and D-11 orphan grandchild override despite CPU/IO activity", () => {
    const fsm = new HealthStateMachine();
    const nowMs = Date.parse("2026-11-27T07:58:00.000Z");

    // D-10: completed wins over isApprovalPending
    const completedPending = makeTask({
      taskKey: "conv-1/task-done",
      status: "completed",
      isApprovalPending: true,
      quietDurationMs: 45_000,
    });
    const resDone = fsm.evaluateTask(completedPending, undefined, makeCtx({ nowMs }));
    expect(resDone.healthState).toBe("DONE");
    expect(resDone.rootCause).toBeUndefined();

    // D-10: NEEDS_APPROVAL wins over ZOMBIE_STALE / SUSPECTED_DEADLOCK (via isApprovalPending)
    const pendingTask = makeTask({
      taskKey: "conv-1/task-approval-flag",
      status: "pending",
      isApprovalPending: true,
      quietDurationMs: 45_000,
    });
    const resApprovalFlag = fsm.evaluateTask(pendingTask, undefined, makeCtx({ nowMs }));
    expect(resApprovalFlag.healthState).toBe("NEEDS_APPROVAL");
    expect(resApprovalFlag.rootCause).toBe("APPROVAL_GATE");

    // D-10: NEEDS_APPROVAL via latest Hook event (force_ask) while no OS process exists
    const hookApprovalTask = makeTask({
      taskKey: "conv-1/task-approval-hook",
      taskStepIndex: 12,
      hookToolCallId: "tc-approval-12",
      status: "silent",
      quietDurationMs: 50_000,
    });
    const hookEvents: BridgeEvent[] = [
      {
        schemaVersion: 1,
        ts: "2026-11-27T07:57:10.000Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-1",
        stepIdx: 12,
        toolCallId: "tc-approval-12",
        decision: "force_ask",
      },
    ];
    const resHookApproval = fsm.evaluateTask(
      hookApprovalTask,
      undefined,
      makeCtx({ nowMs, hookEvents }),
    );
    expect(resHookApproval.healthState).toBe("NEEDS_APPROVAL");
    expect(resHookApproval.rootCause).toBe("APPROVAL_GATE");

    // Later allow/PostToolUse event supersedes earlier force_ask
    const hookEventsCleared: BridgeEvent[] = [
      ...hookEvents,
      {
        schemaVersion: 1,
        ts: "2026-11-27T07:57:30.000Z",
        hookEventName: "PostToolUse",
        conversationId: "conv-1",
        stepIdx: 12,
        toolCallId: "tc-approval-12",
        decision: "allow",
      },
    ];
    const resHookCleared = fsm.evaluateTask(
      hookApprovalTask,
      undefined,
      makeCtx({ nowMs, hookEvents: hookEventsCleared }),
    );
    expect(resHookCleared.healthState).toBe("ZOMBIE_STALE");

    // D-11: Orphan grandchild with non-zero CPU (+500,000n) and OtherOperationCount (+10)
    // still triggers SUSPECTED_DEADLOCK + GRANDCHILD_HANDLE_LEAK once quietDurationMs >= 30s
    const orphanTask = makeTask({
      taskKey: "conv-1/task-orphan",
      quietDurationMs: 32_000,
    });
    const orphanMatch1 = makeMatch(orphanTask, {
      confidence: "high",
      hasOrphanGrandchild: true,
      rootPid: 53236,
      orphanPids: [53236],
      counters: {
        cpuTime100ns: 1_000_000n,
        ioTransferBytes: 0n,
        otherTransferBytes: 636n,
        otherOperationCount: 168n,
      },
    });
    fsm.evaluateTask(
      orphanTask,
      orphanMatch1,
      makeCtx({ nowMs: nowMs - 2_500, snapshotCapturedAtMs: nowMs - 2_500 }),
    );

    const orphanMatch2 = makeMatch(orphanTask, {
      confidence: "high",
      hasOrphanGrandchild: true,
      rootPid: 53236,
      orphanPids: [53236],
      counters: {
        cpuTime100ns: 1_500_000n,
        ioTransferBytes: 0n,
        otherTransferBytes: 636n,
        otherOperationCount: 178n,
      },
    });
    const resOrphan = fsm.evaluateTask(
      orphanTask,
      orphanMatch2,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }),
    );
    expect(resOrphan.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(resOrphan.rootCause).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(resOrphan.wakeupNeeded).toBe(true);
    expect(resOrphan.wakeupReason).toBe("deadlock_detected");
    expect(resOrphan.processTree?.hasOrphanGrandchild).toBe(true);
    expect(resOrphan.processTree?.orphanPids).toEqual([53236]);
    expect(resOrphan.processTree?.cpuDelta100ns).toBe("500000");
    expect(resOrphan.processTree?.otherOperationDelta).toBe("10");
  });

  it("covers root cause heuristics, all 4 D-12 wakeupReasons, D-15 noop_fallback, counts/alerts, and eviction", () => {
    // Root cause heuristic classification
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: true,
        commandLine: "python train.py",
      }),
    ).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "powershell -Command Read-Host 'Token'",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "node -e 'process.stdin.resume()'",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "npm install",
        logTailHint: "Proceed with overwrite? [y/N]",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "python train.py",
      }),
    ).toBe("STDOUT_BUFFERING");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "cargo test | tee out.log",
      }),
    ).toBe("STDOUT_BUFFERING");

    // D-15 FallbackNoopProbe on non-Windows: silent 60s stays SILENT_COMPUTING, never deadlock/zombie
    const fsm = new HealthStateMachine();
    const nowMs = Date.parse("2026-11-27T07:58:00.000Z");

    const silentNoopTask = makeTask({
      taskKey: "conv-1/task-noop-silent",
      quietDurationMs: 60_000,
      undeliveredCount: 1,
    });
    silentNoopTask.health = fsm.evaluateTask(
      silentNoopTask,
      undefined,
      makeCtx({ nowMs, probeMode: "noop_fallback", probeExecuted: false }),
    );
    expect(silentNoopTask.health.healthState).toBe("SILENT_COMPUTING");
    expect(silentNoopTask.health.probeMode).toBe("noop_fallback");
    expect(silentNoopTask.health.wakeupNeeded).toBe(true);
    expect(silentNoopTask.health.wakeupReason).toBe("undelivered_messages");

    // D-12 FS-Only DONE + undeliveredCount > 0 -> undelivered_messages
    const doneUndeliveredTask = makeTask({
      taskKey: "conv-1/task-done-undelivered",
      status: "completed",
      undeliveredCount: 2,
    });
    doneUndeliveredTask.health = fsm.evaluateTask(
      doneUndeliveredTask,
      undefined,
      makeCtx({ nowMs, probeMode: "noop_fallback", probeExecuted: false }),
    );
    expect(doneUndeliveredTask.health.healthState).toBe("DONE");
    expect(doneUndeliveredTask.health.wakeupNeeded).toBe(true);
    expect(doneUndeliveredTask.health.wakeupReason).toBe("undelivered_messages");

    // D-12 LS+FS ls_running_fs_completed & ls_running_fs_failed -> ls_running_fs_terminal
    const lsLagCompleted = makeTask({
      taskKey: "conv-1/task-ls-lag-done",
      status: "completed",
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "completed",
        hasDiscrepancy: true,
        discrepancy: {
          kind: "ls_running_fs_completed",
          label: "LS Running / FS Done",
          detail: "Completed on disk while LS reports running",
          severity: "warn",
        },
      },
    });
    lsLagCompleted.health = fsm.evaluateTask(
      lsLagCompleted,
      undefined,
      makeCtx({ nowMs, probeMode: "noop_fallback", probeExecuted: false }),
    );
    expect(lsLagCompleted.health.wakeupNeeded).toBe(true);
    expect(lsLagCompleted.health.wakeupReason).toBe("ls_running_fs_terminal");

    const lsLagFailed = makeTask({
      taskKey: "conv-1/task-ls-lag-failed",
      status: "failed",
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "failed",
        hasDiscrepancy: true,
        discrepancy: {
          kind: "ls_running_fs_failed",
          label: "LS Running / FS Failed",
          detail: "Failed on disk while LS reports running",
          severity: "err",
        },
      },
    });
    lsLagFailed.health = fsm.evaluateTask(
      lsLagFailed,
      undefined,
      makeCtx({ nowMs, probeMode: "noop_fallback", probeExecuted: false }),
    );
    expect(lsLagFailed.health.healthState).toBe("FAILED");
    expect(lsLagFailed.health.wakeupNeeded).toBe(true);
    expect(lsLagFailed.health.wakeupReason).toBe("ls_running_fs_terminal");

    // Add a NEEDS_APPROVAL and a ZOMBIE_STALE task for counts and alert ordering
    const approvalTask = makeTask({
      taskKey: "conv-1/task-approval",
      status: "pending",
      isApprovalPending: true,
      quietDurationMs: 50_000,
    });
    approvalTask.health = fsm.evaluateTask(
      approvalTask,
      undefined,
      makeCtx({ nowMs, probeMode: "noop_fallback", probeExecuted: false }),
    );
    expect(approvalTask.health.healthState).toBe("NEEDS_APPROVAL");

    const zombieTask = makeTask({
      taskKey: "conv-1/task-zombie-alert",
      startedAt: new Date(nowMs - 30_000).toISOString(),
      quietDurationMs: 20_000,
    });
    zombieTask.health = fsm.evaluateTask(zombieTask, undefined, makeCtx({ nowMs }));
    expect(zombieTask.health.healthState).toBe("ZOMBIE_STALE");
    expect(zombieTask.health.wakeupReason).toBe("zombie_stale_detected");

    //summarizeHealthCounts & buildHealthUnreadAlerts
    const allTasks = [
      silentNoopTask,
      doneUndeliveredTask,
      lsLagCompleted,
      lsLagFailed,
      approvalTask,
      zombieTask,
    ];
    const summary = summarizeHealthCounts(allTasks);
    expect(isHealthStateCounts(summary.healthCounts)).toBe(true);
    for (const state of HEALTH_STATES) {
      expect(typeof summary.healthCounts[state]).toBe("number");
    }
    expect(summary.healthCounts).toEqual({
      ACTIVE: 0,
      SILENT_COMPUTING: 1,
      NEEDS_APPROVAL: 1,
      SUSPECTED_DEADLOCK: 0,
      ZOMBIE_STALE: 1,
      DONE: 2,
      FAILED: 1,
    });
    expect(summary.wakeupNeededCount).toBe(5);

    const alerts = buildHealthUnreadAlerts(allTasks);
    expect(alerts.every(isHealthUnreadAlert)).toBe(true);
    expect(alerts.map((a) => a.healthState)).toEqual([
      "ZOMBIE_STALE",
      "NEEDS_APPROVAL",
      "FAILED",
      "DONE",
      "DONE",
      "SILENT_COMPUTING",
    ]);
    expect(buildHealthUnreadAlerts(allTasks, 2)).toHaveLength(2);

    // State retention: getPreviousRootPids and evictStaleTasks
    const trackedTask = makeTask({ taskKey: "conv-2/task-tracked", quietDurationMs: 20_000 });
    fsm.evaluateTask(trackedTask, makeMatch(trackedTask, { rootPid: 8888 }), makeCtx({ nowMs }));
    const trackedComposite = getTaskCompositeId(trackedTask);
    expect(fsm.getPreviousRootPids().get(trackedComposite)).toBe(8888);

    fsm.evictStaleTasks(new Set(["conv-1/task-noop-silent::conv-1"]));
    expect(fsm.getPreviousRootPids().has(trackedComposite)).toBe(false);
  });

  it("preserves lastParentShellPid across Stage 2 orphan polls (DEF-03-01), handles cold-start orphans, and ignores low-confidence ties", () => {
    const fsm = new HealthStateMachine();
    const baseMs = Date.parse("2026-11-27T08:00:00.000Z");

    // 1. Exact DEF-03-01 3-poll progression:
    // Poll 1 (T=16s): parent shell 48892 alive -> SILENT_COMPUTING (high)
    const defTask1 = makeTask({
      taskKey: "conv-def/task-3",
      conversationId: "conv-def",
      commandLine: "powershell.exe -NoProfile -Command \"& 'launch.ps1'\"",
      startedAt: new Date(baseMs - 16_000).toISOString(),
      quietDurationMs: 16_000,
    });
    const defCompositeId = getTaskCompositeId(defTask1);
    const parentMatch = makeMatch(defTask1, {
      confidence: "high",
      hasOrphanGrandchild: false,
      rootPid: 48892,
      descendantPids: [53236],
      orphanPids: [],
    });
    const poll1 = fsm.evaluateTask(
      defTask1,
      parentMatch,
      makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs }),
    );
    expect(poll1.healthState).toBe("SILENT_COMPUTING");
    expect(poll1.probeConfidence).toBe("high");
    expect(fsm.getPreviousRootPids().get(defCompositeId)).toBe(48892);

    // Poll 2 (T=22s): parent shell 48892 exited, orphan 53236 (parentPid: 48892) alive -> SILENT_COMPUTING (medium)
    const defTask2 = makeTask({
      ...defTask1,
      quietDurationMs: 22_000,
    });
    const orphanProcSample: OsProcessSample = {
      pid: 53236,
      parentPid: 48892,
      name: "node.exe",
      commandLine: "node.exe detached-worker.js",
      creationDateIso: new Date(baseMs - 15_500).toISOString(),
      kernelModeTime100ns: 100_000n,
      userModeTime100ns: 200_000n,
      readTransferCount: 0n,
      writeTransferCount: 0n,
      otherTransferCount: 64n,
      otherOperationCount: 10n,
    };
    const orphanMatch2 = makeMatch(defTask2, {
      confidence: "medium",
      hasOrphanGrandchild: true,
      rootPid: 53236,
      descendantPids: [],
      orphanPids: [53236],
      matchedProcesses: [orphanProcSample],
      counters: {
        cpuTime100ns: 300_000n,
        ioTransferBytes: 0n,
        otherTransferBytes: 64n,
        otherOperationCount: 10n,
      },
    });
    const poll2 = fsm.evaluateTask(
      defTask2,
      orphanMatch2,
      makeCtx({ nowMs: baseMs + 6_000, snapshotCapturedAtMs: baseMs + 6_000 }),
    );
    expect(poll2.healthState).toBe("SILENT_COMPUTING");
    expect(poll2.probeConfidence).toBe("medium");
    expect(poll2.processTree?.orphanPids).toEqual([53236]);
    expect(fsm.getPreviousRootPids().get(defCompositeId)).toBe(48892);

    // Poll 3 (T=35s): orphan 53236 still alive -> SUSPECTED_DEADLOCK + GRANDCHILD_HANDLE_LEAK (never ZOMBIE_STALE)
    const defTask3 = makeTask({
      ...defTask1,
      quietDurationMs: 35_000,
    });
    const orphanMatch3 = makeMatch(defTask3, {
      confidence: "medium",
      hasOrphanGrandchild: true,
      rootPid: 53236,
      descendantPids: [],
      orphanPids: [53236],
      matchedProcesses: [orphanProcSample],
      counters: {
        cpuTime100ns: 400_000n,
        ioTransferBytes: 0n,
        otherTransferBytes: 64n,
        otherOperationCount: 12n,
      },
    });
    const poll3 = fsm.evaluateTask(
      defTask3,
      orphanMatch3,
      makeCtx({ nowMs: baseMs + 19_000, snapshotCapturedAtMs: baseMs + 19_000 }),
    );
    expect(poll3.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(poll3.rootCause).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(poll3.probeConfidence).toBe("medium");
    expect(poll3.processTree?.orphanPids).toEqual([53236]);
    expect(poll3.processTree?.cpuDelta100ns).toBe("100000");
    expect(fsm.getPreviousRootPids().get(defCompositeId)).toBe(48892);

    // 2. Cold-start Stage 2 orphan captures matchedProcesses[0].parentPid (> 4) on Poll 1 and persists to Poll 2
    const coldTask = makeTask({
      taskKey: "conv-cold/task-1",
      conversationId: "conv-cold",
      startedAt: new Date(baseMs - 20_000).toISOString(),
      quietDurationMs: 20_000,
    });
    const coldCompositeId = getTaskCompositeId(coldTask);
    const coldOrphanSample: OsProcessSample = {
      ...orphanProcSample,
      pid: 61234,
      parentPid: 49900,
    };
    const coldMatch = makeMatch(coldTask, {
      confidence: "medium",
      hasOrphanGrandchild: true,
      rootPid: 61234,
      orphanPids: [61234],
      matchedProcesses: [coldOrphanSample],
    });
    const coldPoll1 = fsm.evaluateTask(
      coldTask,
      coldMatch,
      makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs }),
    );
    expect(coldPoll1.healthState).toBe("SILENT_COMPUTING");
    expect(fsm.getPreviousRootPids().get(coldCompositeId)).toBe(49900);

    const coldPoll2 = fsm.evaluateTask(
      { ...coldTask, quietDurationMs: 35_000 },
      coldMatch,
      makeCtx({ nowMs: baseMs + 15_000, snapshotCapturedAtMs: baseMs + 15_000 }),
    );
    expect(coldPoll2.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(coldPoll2.rootCause).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(coldPoll2.processTree?.orphanPids).toEqual([61234]);
    expect(fsm.getPreviousRootPids().get(coldCompositeId)).toBe(49900);

    // 3. Low-confidence match must not populate or overwrite lastRootPid / lastParentShellPid
    const lowColdTask = makeTask({
      taskKey: "conv-low/task-1",
      conversationId: "conv-low",
      quietDurationMs: 20_000,
    });
    fsm.evaluateTask(
      lowColdTask,
      makeMatch(lowColdTask, { confidence: "low", ambiguousTie: true, rootPid: 9001 }),
      makeCtx({ nowMs: baseMs }),
    );
    expect(fsm.getPreviousRootPids().has(getTaskCompositeId(lowColdTask))).toBe(false);

    // Transient low-confidence match after a high match preserves both lastParentShellPid and lastRootPid
    const recoveredTask = makeTask({
      taskKey: "conv-rec/task-1",
      conversationId: "conv-rec",
      quietDurationMs: 35_000,
    });
    const recMatchHigh = makeMatch(recoveredTask, {
      confidence: "high",
      rootPid: 7777,
    });
    fsm.evaluateTask(
      recoveredTask,
      recMatchHigh,
      makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs }),
    );
    fsm.evaluateTask(
      recoveredTask,
      makeMatch(recoveredTask, { confidence: "low", ambiguousTie: true, rootPid: 8888 }),
      makeCtx({ nowMs: baseMs + 2_500, snapshotCapturedAtMs: baseMs + 2_500 }),
    );
    expect(fsm.getPreviousRootPids().get(getTaskCompositeId(recoveredTask))).toBe(7777);

    const recAfterLow = fsm.evaluateTask(
      recoveredTask,
      recMatchHigh,
      makeCtx({ nowMs: baseMs + 5_000, snapshotCapturedAtMs: baseMs + 5_000 }),
    );
    expect(recAfterLow.consecutiveZeroGrowth).toBe(1);
    expect(fsm.getPreviousRootPids().get(getTaskCompositeId(recoveredTask))).toBe(7777);
  });

  it("propagates parentConversationId through buildHealthUnreadAlerts and buildCompactHealthSnapshot without emitting undefined keys", () => {
    const fsm = new HealthStateMachine();
    const nowMs = Date.parse("2026-11-28T06:00:00.000Z");

    const childTask = makeTask({
      taskKey: "conv-child/task-1",
      conversationId: "conv-child",
      parentConversationId: "parent-conv-1",
      startedAt: new Date(nowMs - 30_000).toISOString(),
      quietDurationMs: 20_000,
    });
    childTask.health = fsm.evaluateTask(childTask, undefined, makeCtx({ nowMs }));

    const rootTask = makeTask({
      taskKey: "conv-root/task-1",
      conversationId: "conv-root",
      startedAt: new Date(nowMs - 30_000).toISOString(),
      quietDurationMs: 20_000,
    });
    rootTask.health = fsm.evaluateTask(rootTask, undefined, makeCtx({ nowMs }));

    const alerts = buildHealthUnreadAlerts([childTask, rootTask]);
    expect(alerts).toHaveLength(2);
    expect(alerts.every(isHealthUnreadAlert)).toBe(true);

    const childAlert = alerts.find((a) => a.conversationId === "conv-child");
    const rootAlert = alerts.find((a) => a.conversationId === "conv-root");
    expect(childAlert?.parentConversationId).toBe("parent-conv-1");
    expect(rootAlert).toBeDefined();
    expect(Object.hasOwn(rootAlert as object, "parentConversationId")).toBe(false);

    const snapshotInput: TelemetrySnapshot = {
      schemaVersion: 1,
      generatedAt: new Date(nowMs).toISOString(),
      windowHours: 24,
      maxSessions: 20,
      conversationStatus: {
        mode: "ls_and_fs",
        lastAttemptAt: new Date(nowMs).toISOString(),
      },
      summary: {
        activeSessionCount: 2,
        totalTaskCount: 2,
        runningTaskCount: 0,
        silentTaskCount: 2,
        discrepancyCount: 0,
        undeliveredCount: 0,
        ...summarizeHealthCounts([childTask, rootTask]),
        probeMode: "win32_cim",
      },
      sessions: [],
      tasks: [childTask, rootTask],
    };

    const compact = buildCompactHealthSnapshot(snapshotInput, alerts);
    const fullSnap = { ...compact, revision: 1 };
    expect(isHealthSnapshot(fullSnap)).toBe(true);

    const childDigest = fullSnap.tasks.find((t) => t.conversationId === "conv-child");
    const rootDigest = fullSnap.tasks.find((t) => t.conversationId === "conv-root");
    expect(childDigest?.parentConversationId).toBe("parent-conv-1");
    expect(rootDigest).toBeDefined();
    expect(Object.hasOwn(rootDigest as object, "parentConversationId")).toBe(false);

    const compactChildAlert = fullSnap.unreadAlerts?.find((a) => a.conversationId === "conv-child");
    const compactRootAlert = fullSnap.unreadAlerts?.find((a) => a.conversationId === "conv-root");
    expect(compactChildAlert?.parentConversationId).toBe("parent-conv-1");
    expect(compactRootAlert).toBeDefined();
    expect(Object.hasOwn(compactRootAlert as object, "parentConversationId")).toBe(false);
  });
});
