import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHealthUnreadAlerts,
  classifyDeadlockRootCause,
  type HealthEvaluationContext,
  HealthStateMachine,
  hasStrongDeadlockLogEvidence,
  safeBigIntDelta,
  summarizeHealthCounts,
} from "../../src/server/diagnostics/health-state-machine";
import type { WslGuestTaskSample } from "../../src/server/probe/types";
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
  OPAQUE_BOUNDARY_DEADLOCK_MS,
  type OsProcessSample,
  type ProcessMatchResult,
  type ProcessTreeCounters,
  type TelemetrySnapshot,
  type TelemetryTask,
  type WslGuestStdinKind,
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

    // D-06/PREC-03 past startup grace (> 5s) + quiet >= deadlockConfirmMs (30s) + 2 distinct unmatched samples -> ZOMBIE_STALE
    const zombieTask = makeTask({
      taskKey: "conv-1/task-zombie",
      startedAt: new Date(nowMs - 35_000).toISOString(),
      quietDurationMs: 30_000,
    });
    const resZombie1 = fsm.evaluateTask(
      zombieTask,
      undefined,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }),
    );
    expect(resZombie1.healthState).toBe("SILENT_COMPUTING");
    const resZombie = fsm.evaluateTask(
      zombieTask,
      undefined,
      makeCtx({ nowMs: nowMs + 5_000, snapshotCapturedAtMs: nowMs + 5_000 }),
    );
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
    const resHookCleared1 = fsm.evaluateTask(
      hookApprovalTask,
      undefined,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs, hookEvents: hookEventsCleared }),
    );
    expect(resHookCleared1.healthState).toBe("SILENT_COMPUTING");
    // Advance past the 45s same-session main-loop busy grace after PostToolUse
    const resHookCleared = fsm.evaluateTask(
      hookApprovalTask,
      undefined,
      makeCtx({
        nowMs: nowMs + 50_000,
        snapshotCapturedAtMs: nowMs + 50_000,
        hookEvents: hookEventsCleared,
      }),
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
      startedAt: new Date(nowMs - 35_000).toISOString(),
      quietDurationMs: 30_000,
    });
    fsm.evaluateTask(zombieTask, undefined, makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }));
    zombieTask.health = fsm.evaluateTask(
      zombieTask,
      undefined,
      makeCtx({ nowMs: nowMs + 5_000, snapshotCapturedAtMs: nowMs + 5_000 }),
    );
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
      startedAt: new Date(nowMs - 35_000).toISOString(),
      quietDurationMs: 30_000,
    });
    fsm.evaluateTask(childTask, undefined, makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }));
    childTask.health = fsm.evaluateTask(
      childTask,
      undefined,
      makeCtx({ nowMs: nowMs + 5_000, snapshotCapturedAtMs: nowMs + 5_000 }),
    );

    const rootTask = makeTask({
      taskKey: "conv-root/task-1",
      conversationId: "conv-root",
      startedAt: new Date(nowMs - 35_000).toISOString(),
      quietDurationMs: 30_000,
    });
    fsm.evaluateTask(rootTask, undefined, makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }));
    rootTask.health = fsm.evaluateTask(
      rootTask,
      undefined,
      makeCtx({ nowMs: nowMs + 5_000, snapshotCapturedAtMs: nowMs + 5_000 }),
    );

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

describe("Phase 11 false-positive convergence (PREC-01..04)", () => {
  it("T1: holds opaque WSL2/SSH zero-growth tasks in SILENT_COMPUTING until 600s and marks opaqueTimeoutOnly on timeout escalation", () => {
    const fsm = new HealthStateMachine();
    const baseMs = Date.parse("2026-12-23T12:00:00.000Z");
    const wslTask = makeTask({
      taskKey: "conv-wsl/task-4056",
      commandLine: "wsl.exe -d Ubuntu -- bash -c 'sleep 120 && echo done'",
      quietDurationMs: 45_000,
    });
    const wslMatch = makeMatch(wslTask, {
      rootPid: 4056,
      boundaryKind: "wsl_vm",
      counters: {
        cpuTime100ns: 100n,
        ioTransferBytes: 200n,
        otherTransferBytes: 0n,
        otherOperationCount: 0n,
      },
    });

    // Baseline + 2 zero-growth samples at 45s -> stays SILENT_COMPUTING
    fsm.evaluateTask(wslTask, wslMatch, makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs }));
    fsm.evaluateTask(
      wslTask,
      wslMatch,
      makeCtx({ nowMs: baseMs + 5_000, snapshotCapturedAtMs: baseMs + 5_000 }),
    );
    const held = fsm.evaluateTask(
      wslTask,
      wslMatch,
      makeCtx({ nowMs: baseMs + 10_000, snapshotCapturedAtMs: baseMs + 10_000 }),
    );
    expect(held.healthState).toBe("SILENT_COMPUTING");
    expect(held.boundaryKind).toBe("wsl_vm");
    expect(held.opaqueTimeoutOnly).toBeUndefined();

    // At 600s pure opaque timeout -> SUSPECTED_DEADLOCK with opaqueTimeoutOnly: true & OPAQUE_PROXY_WAIT
    const timedOutTask = { ...wslTask, quietDurationMs: 600_000 };
    const escalated = fsm.evaluateTask(
      timedOutTask,
      wslMatch,
      makeCtx({ nowMs: baseMs + 600_000, snapshotCapturedAtMs: baseMs + 600_000 }),
    );
    expect(escalated.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(escalated.rootCause).toBe("OPAQUE_PROXY_WAIT");
    expect(escalated.opaqueTimeoutOnly).toBe(true);
    expect(escalated.boundaryKind).toBe("wsl_vm");
  });

  it("T2: clamps dynamic notificationTimeoutSec between 600s and 1800s for opaque boundary tasks", () => {
    const baseMs = Date.parse("2026-12-23T12:00:00.000Z");

    const runScenario = (timeoutSec: number, quietMs: number) => {
      const fsm = new HealthStateMachine();
      const task = makeTask({
        taskKey: `conv-t2/task-${timeoutSec}-${quietMs}`,
        commandLine: "ssh -n user@host 'long-job'",
        notificationTimeoutSec: timeoutSec,
        quietDurationMs: quietMs,
      });
      const match = makeMatch(task, {
        rootPid: 4158,
        boundaryKind: "remote_ssh",
        counters: {
          cpuTime100ns: 10n,
          ioTransferBytes: 20n,
          otherTransferBytes: 0n,
          otherOperationCount: 0n,
        },
      });
      fsm.evaluateTask(task, match, makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs }));
      fsm.evaluateTask(
        task,
        match,
        makeCtx({ nowMs: baseMs + 5_000, snapshotCapturedAtMs: baseMs + 5_000 }),
      );
      return fsm.evaluateTask(
        task,
        match,
        makeCtx({ nowMs: baseMs + 10_000, snapshotCapturedAtMs: baseMs + 10_000 }),
      );
    };

    // 300s clamps up to 600s
    expect(runScenario(300, 599_000).healthState).toBe("SILENT_COMPUTING");
    expect(runScenario(300, 600_000).healthState).toBe("SUSPECTED_DEADLOCK");
    // 900s stays 900s
    expect(runScenario(900, 899_000).healthState).toBe("SILENT_COMPUTING");
    expect(runScenario(900, 900_000).healthState).toBe("SUSPECTED_DEADLOCK");
    // 3600s clamps down to 1800s
    expect(runScenario(3600, 1_799_000).healthState).toBe("SILENT_COMPUTING");
    expect(runScenario(3600, 1_800_000).healthState).toBe("SUSPECTED_DEADLOCK");
  });

  it("T3: pierces opaque boundary guard on task-2118 'command not found' with opaqueTimeoutOnly: false, while ignoring ordinary ERROR:/FAILED lines", () => {
    const baseMs = Date.parse("2026-12-23T12:00:00.000Z");

    const runWithLog = (logTailHint: string) => {
      const fsm = new HealthStateMachine();
      const task = makeTask({
        taskKey: "conv-2118/task-2118",
        commandLine: "wsl.exe -d Ubuntu -- bash -c 'foocmd'",
        quietDurationMs: 35_000,
      });
      const match = makeMatch(task, {
        rootPid: 2118,
        boundaryKind: "wsl_vm",
        counters: {
          cpuTime100ns: 10n,
          ioTransferBytes: 0n,
          otherTransferBytes: 0n,
          otherOperationCount: 0n,
        },
      });
      const hints = new Map([[getTaskCompositeId(task), logTailHint]]);
      fsm.evaluateTask(
        task,
        match,
        makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs, logTailHintByTaskId: hints }),
      );
      fsm.evaluateTask(
        task,
        match,
        makeCtx({
          nowMs: baseMs + 5_000,
          snapshotCapturedAtMs: baseMs + 5_000,
          logTailHintByTaskId: hints,
        }),
      );
      return fsm.evaluateTask(
        task,
        match,
        makeCtx({
          nowMs: baseMs + 10_000,
          snapshotCapturedAtMs: baseMs + 10_000,
          logTailHintByTaskId: hints,
        }),
      );
    };

    const pierced = runWithLog("bash: line 1: foocmd: command not found\n");
    expect(pierced.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(pierced.opaqueTimeoutOnly).toBe(false);
    expect(pierced.rootCause).toBe("OPAQUE_PROXY_WAIT");

    const benign = runWithLog("ERROR: transient retry 1/3\nFAILED step will retry\n");
    expect(benign.healthState).toBe("SILENT_COMPUTING");
    expect(hasStrongDeadlockLogEvidence("ERROR: foo\nFAILED bar").matched).toBe(false);
    expect(hasStrongDeadlockLogEvidence("Continue? [y/n]")).toEqual({
      matched: true,
      isInteractivePrompt: true,
    });
    expect(
      hasStrongDeadlockLogEvidence("Are you sure you want to continue connecting (yes/no)?"),
    ).toEqual({
      matched: true,
      isInteractivePrompt: true,
    });
  });

  it("refactors classifyDeadlockRootCause() with non-interactive exemptions, Python -u fix, and OPAQUE_PROXY_WAIT/UNKNOWN_SILENT fallback", () => {
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "python -u worker.py",
      }),
    ).toBe("UNKNOWN_SILENT");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "PYTHONUNBUFFERED=1 python worker.py",
        boundaryKind: "wsl_vm",
      }),
    ).toBe("OPAQUE_PROXY_WAIT");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "ssh -o BatchMode=yes user@host 'sleep 10'",
        boundaryKind: "remote_ssh",
      }),
    ).toBe("OPAQUE_PROXY_WAIT");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "ssh -n user@host 'sleep 10'",
        boundaryKind: "remote_ssh",
      }),
    ).toBe("OPAQUE_PROXY_WAIT");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "ssh user@host 'sleep 10'",
        boundaryKind: "remote_ssh",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "ssh -o BatchMode=yes user@host 'sleep 10'",
        logTailHint: "Enter passphrase for key:",
        boundaryKind: "remote_ssh",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "npm init --yes",
      }),
    ).toBe("UNKNOWN_SILENT");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "cmd /c script.bat < NUL",
      }),
    ).toBe("UNKNOWN_SILENT");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "bash script.sh </dev/null",
        boundaryKind: "container_proxy",
      }),
    ).toBe("OPAQUE_PROXY_WAIT");
  });

  it("never counts duplicate polls with identical snapshotCapturedAtMs as two ZOMBIE_STALE samples", () => {
    const fsm = new HealthStateMachine();
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const task = makeTask({
      taskKey: "conv-dup/task-1",
      startedAt: new Date(nowMs - 40_000).toISOString(),
      quietDurationMs: 35_000,
    });

    const r1 = fsm.evaluateTask(task, undefined, makeCtx({ nowMs, snapshotCapturedAtMs: nowMs }));
    const r2 = fsm.evaluateTask(
      task,
      undefined,
      makeCtx({ nowMs: nowMs + 2_500, snapshotCapturedAtMs: nowMs }),
    );
    expect(r1.healthState).toBe("SILENT_COMPUTING");
    expect(r2.healthState).toBe("SILENT_COMPUTING");

    // A genuinely new snapshot sample advances consecutiveUnmatched to 2 -> ZOMBIE_STALE
    const r3 = fsm.evaluateTask(
      task,
      undefined,
      makeCtx({ nowMs: nowMs + 6_000, snapshotCapturedAtMs: nowMs + 6_000 }),
    );
    expect(r3.healthState).toBe("ZOMBIE_STALE");
  });

  it("T4/T5: suppresses ZOMBIE_STALE with exitDeliveryPending when same-session main loop is busy, and triggers when LS is idle", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const startedAt = new Date(nowMs - 60_000).toISOString();

    // T4: RUN_STATE_RUNNING + transcript updated 10s ago -> SILENT_COMPUTING + exitDeliveryPending
    const fsmBusyTranscript = new HealthStateMachine();
    const busyTask = makeTask({
      taskKey: "conv-t4/task-1147",
      conversationId: "conv-t4",
      startedAt,
      quietDurationMs: 40_000,
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "silent",
        hasDiscrepancy: false,
      },
    });
    const transcriptMap = new Map([["conv-t4", nowMs - 10_000]]);
    fsmBusyTranscript.evaluateTask(
      busyTask,
      undefined,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs, transcriptUpdatedAtMsByConv: transcriptMap }),
    );
    const busyRes = fsmBusyTranscript.evaluateTask(
      busyTask,
      undefined,
      makeCtx({
        nowMs: nowMs + 5_000,
        snapshotCapturedAtMs: nowMs + 5_000,
        transcriptUpdatedAtMsByConv: transcriptMap,
      }),
    );
    expect(busyRes.healthState).toBe("SILENT_COMPUTING");
    expect(busyRes.exitDeliveryPending).toBe(true);
    expect(busyRes.wakeupNeeded).toBe(false);

    // T4 via post-startedAt Hook event (PreToolUse)
    const fsmBusyHook = new HealthStateMachine();
    const hookEvents: BridgeEvent[] = [
      {
        schemaVersion: 1,
        ts: new Date(nowMs - 5_000).toISOString(),
        hookEventName: "PreToolUse",
        conversationId: "conv-t4",
        decision: "allow",
      },
    ];
    fsmBusyHook.evaluateTask(
      busyTask,
      undefined,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs, hookEvents }),
    );
    const busyHookRes = fsmBusyHook.evaluateTask(
      busyTask,
      undefined,
      makeCtx({ nowMs: nowMs + 5_000, snapshotCapturedAtMs: nowMs + 5_000, hookEvents }),
    );
    expect(busyHookRes.healthState).toBe("SILENT_COMPUTING");
    expect(busyHookRes.exitDeliveryPending).toBe(true);
    expect(busyHookRes.wakeupNeeded).toBe(false);

    // T5: RUN_STATE_IDLE -> ZOMBIE_STALE even with recent transcript mtime
    const fsmIdle = new HealthStateMachine();
    const idleTask = makeTask({
      taskKey: "conv-t5/task-4606",
      conversationId: "conv-t4",
      startedAt,
      quietDurationMs: 40_000,
      dualSource: {
        lsRunState: "RUN_STATE_IDLE",
        fsStatus: "silent",
        hasDiscrepancy: false,
      },
    });
    fsmIdle.evaluateTask(
      idleTask,
      undefined,
      makeCtx({ nowMs, snapshotCapturedAtMs: nowMs, transcriptUpdatedAtMsByConv: transcriptMap }),
    );
    const idleRes = fsmIdle.evaluateTask(
      idleTask,
      undefined,
      makeCtx({
        nowMs: nowMs + 5_000,
        snapshotCapturedAtMs: nowMs + 5_000,
        transcriptUpdatedAtMsByConv: transcriptMap,
      }),
    );
    expect(idleRes.healthState).toBe("ZOMBIE_STALE");
    expect(idleRes.wakeupNeeded).toBe(true);
    expect(idleRes.wakeupReason).toBe("zombie_stale_detected");
  });

  it("WR-01: does not treat transcriptUpdatedAtMs equal to taskStartedAtMs as main-loop busy activity", () => {
    const startMs = Date.parse("2026-12-23T12:00:00.000Z");
    const fsm = new HealthStateMachine();
    const task = makeTask({
      taskKey: "conv-wr01/task-1",
      conversationId: "conv-wr01",
      startedAt: new Date(startMs).toISOString(),
      quietDurationMs: 32_000,
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "silent",
        hasDiscrepancy: false,
      },
    });
    const transcriptMap = new Map([["conv-wr01", startMs]]);

    const first = fsm.evaluateTask(
      task,
      undefined,
      makeCtx({
        nowMs: startMs + 32_000,
        snapshotCapturedAtMs: startMs + 32_000,
        deadlockConfirmMs: 30_000,
        transcriptUpdatedAtMsByConv: transcriptMap,
      }),
    );
    expect(first.healthState).toBe("SILENT_COMPUTING");

    const second = fsm.evaluateTask(
      { ...task, quietDurationMs: 37_000 },
      undefined,
      makeCtx({
        nowMs: startMs + 37_000,
        snapshotCapturedAtMs: startMs + 37_000,
        deadlockConfirmMs: 30_000,
        transcriptUpdatedAtMsByConv: transcriptMap,
      }),
    );
    expect(second.healthState).toBe("ZOMBIE_STALE");
    expect(second.exitDeliveryPending).toBeUndefined();
    expect(second.wakeupNeeded).toBe(true);
    expect(second.wakeupReason).toBe("zombie_stale_detected");
  });

  it("WR-02: classifies pure opaque SSH timeout as OPAQUE_PROXY_WAIT rather than STDIN_BLOCKED", () => {
    const fsm = new HealthStateMachine();
    const baseMs = Date.parse("2026-12-23T12:00:00.000Z");
    const sshTask = makeTask({
      taskKey: "conv-wr02/task-ssh-timeout",
      commandLine: 'ssh user@host "sleep 900"',
      quietDurationMs: 600_000,
    });
    const sshMatch = makeMatch(sshTask, {
      rootPid: 4202,
      boundaryKind: "remote_ssh",
      counters: {
        cpuTime100ns: 100n,
        ioTransferBytes: 200n,
        otherTransferBytes: 0n,
        otherOperationCount: 0n,
      },
    });

    fsm.evaluateTask(sshTask, sshMatch, makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs }));
    fsm.evaluateTask(
      sshTask,
      sshMatch,
      makeCtx({ nowMs: baseMs + 5_000, snapshotCapturedAtMs: baseMs + 5_000 }),
    );
    const escalated = fsm.evaluateTask(
      sshTask,
      sshMatch,
      makeCtx({ nowMs: baseMs + 10_000, snapshotCapturedAtMs: baseMs + 10_000 }),
    );
    expect(escalated.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(escalated.opaqueTimeoutOnly).toBe(true);
    expect(escalated.boundaryKind).toBe("remote_ssh");
    expect(escalated.rootCause).toBe("OPAQUE_PROXY_WAIT");
  });

  it("WR-03: scopes non-interactive exemptions per command segment and ignores title exemptions", () => {
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: 'npm install --yes; Read-Host "Press Enter"',
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "ssh -n host cmd && git rebase -i HEAD~3",
        boundaryKind: "remote_ssh",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "Read-Host 'Token'",
        title: "Non-interactive --yes setup",
      }),
    ).toBe("STDIN_BLOCKED");
    expect(
      classifyDeadlockRootCause({
        hasOrphanGrandchild: false,
        commandLine: "ssh -n host cmd && echo done",
        boundaryKind: "remote_ssh",
      }),
    ).toBe("OPAQUE_PROXY_WAIT");
  });

  it("WR-06: restricts opaque-piercing log evidence to the last 2 non-empty lines and strict question prompts", () => {
    const baseMs = Date.parse("2026-12-23T12:00:00.000Z");
    const fsm = new HealthStateMachine();
    const task = makeTask({
      taskKey: "conv-wr06/task-stale-err",
      commandLine: "wsl.exe -d Ubuntu -- bash -c 'npm run build'",
      quietDurationMs: 45_000,
    });
    const match = makeMatch(task, {
      rootPid: 4206,
      boundaryKind: "wsl_vm",
      counters: {
        cpuTime100ns: 10n,
        ioTransferBytes: 0n,
        otherTransferBytes: 0n,
        otherOperationCount: 0n,
      },
    });
    const staleLog = [
      "bash: optional-tool: command not found",
      "Compiling module A...",
      "Compiling module B...",
      "Linking target...",
    ].join("\n");
    const hints = new Map([[getTaskCompositeId(task), staleLog]]);

    fsm.evaluateTask(
      task,
      match,
      makeCtx({ nowMs: baseMs, snapshotCapturedAtMs: baseMs, logTailHintByTaskId: hints }),
    );
    fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 5_000,
        snapshotCapturedAtMs: baseMs + 5_000,
        logTailHintByTaskId: hints,
      }),
    );
    const held = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 10_000,
        snapshotCapturedAtMs: baseMs + 10_000,
        logTailHintByTaskId: hints,
      }),
    );
    expect(held.healthState).toBe("SILENT_COMPUTING");

    // Non-prompt trailing '?' lines must not match as interactive prompts.
    expect(hasStrongDeadlockLogEvidence("GET https://example.com/api/items?").matched).toBe(false);
    expect(hasStrongDeadlockLogEvidence("WARN: is the optional cache reachable?").matched).toBe(
      false,
    );
    expect(hasStrongDeadlockLogEvidence("test_parses_optional_flag?").matched).toBe(false);
    expect(
      hasStrongDeadlockLogEvidence(
        "Could not determine whether the remote artifact cache remained reachable during step 42?",
      ).matched,
    ).toBe(false);

    // Genuine short interactive prompts still match.
    expect(hasStrongDeadlockLogEvidence("Overwrite existing file?")).toEqual({
      matched: true,
      isInteractivePrompt: true,
    });
    expect(hasStrongDeadlockLogEvidence("Continue?")).toEqual({
      matched: true,
      isInteractivePrompt: true,
    });
  });
});

describe("WSL2 guest-side arbitration (Phase 12 D-04/D-05/D-06)", () => {
  function makeWslMatch(overrides: Partial<ProcessMatchResult> = {}): ProcessMatchResult {
    return {
      taskCompositeId: "conv-1::conv-1/task-1",
      confidence: "high",
      score: 10,
      ambiguousTie: false,
      boundaryKind: "wsl_vm",
      dimensions: {
        ancestorOrOrphanChain: true,
        commandFingerprint: true,
        timeWindow: true,
        hookBoost: false,
      },
      rootPid: 5000,
      rootName: "wsl.exe",
      rootCreationDateIso: "2026-11-27T07:57:00.000Z",
      descendantPids: [],
      orphanPids: [],
      hasOrphanGrandchild: false,
      matchedProcesses: [],
      counters: {
        cpuTime100ns: 100n,
        ioTransferBytes: 200n,
        otherTransferBytes: 0n,
        otherOperationCount: 0n,
      },
      ...overrides,
    };
  }

  function makeGuestSample(options: {
    sampledAtMs: number;
    probeStatus?: WslGuestTaskSample["diagnostics"]["probeStatus"];
    leafPid?: number;
    leafComm?: string;
    wchan?: string;
    stdinKind?: WslGuestStdinKind;
    establishedTcpCount?: number;
    cpuTicks?: bigint;
    ioBytes?: bigint;
  }): WslGuestTaskSample {
    return {
      sampledAtMs: options.sampledAtMs,
      cpuTicks: options.cpuTicks ?? 100n,
      ioBytes: options.ioBytes ?? 200n,
      hasIoCounters: true,
      diagnostics: {
        probeStatus: options.probeStatus ?? "ok",
        verdict: "inconclusive",
        distro: "Ubuntu",
        leafPid: options.leafPid ?? 4201,
        leafComm: options.leafComm ?? "python3",
        ...(options.wchan !== undefined ? { wchan: options.wchan } : {}),
        stdinKind: options.stdinKind ?? "pipe",
        establishedTcpCount: options.establishedTcpCount ?? 0,
        sampledAt: new Date(options.sampledAtMs).toISOString(),
        consecutiveZeroGrowth: 0,
      },
    };
  }

  function makeCtx(overrides: Partial<HealthEvaluationContext> = {}): HealthEvaluationContext {
    return {
      nowMs: 1_700_000_000_000,
      probeMode: "win32_cim",
      probeExecuted: true,
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      ...overrides,
    };
  }

  it("does not double-increment consecutiveGuestZeroGrowth on cooldown cache hits and preserves active compute", () => {
    const fsm = new HealthStateMachine();
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- python3 worker.py",
      quietDurationMs: 45_000,
    });
    const key = getTaskCompositeId(task);
    const match = makeWslMatch();
    const baseMs = 1_700_000_100_000;

    // Sample 1: baseline
    const s1 = makeGuestSample({ sampledAtMs: baseMs, wchan: "n_tty_read", cpuTicks: 100n });
    const r1 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([[key, s1]]),
      }),
    );
    expect(r1.wslGuest?.consecutiveZeroGrowth).toBe(0);
    expect(r1.healthState).toBe("SILENT_COMPUTING");

    // Sample 2: first new zero-growth sample -> consecutiveGuestZeroGrowth = 1
    const s2 = makeGuestSample({
      sampledAtMs: baseMs + 15_000,
      wchan: "n_tty_read",
      cpuTicks: 100n,
    });
    const r2 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 15_000,
        snapshotCapturedAtMs: baseMs + 15_000,
        wslGuestByTaskId: new Map([[key, s2]]),
      }),
    );
    expect(r2.wslGuest?.consecutiveZeroGrowth).toBe(1);
    expect(r2.healthState).toBe("SILENT_COMPUTING");

    // Repeated cache hit (same sampledAtMs) MUST NOT increment consecutiveGuestZeroGrowth
    const r2Cache = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 17_500,
        snapshotCapturedAtMs: baseMs + 17_500,
        wslGuestByTaskId: new Map([[key, s2]]),
      }),
    );
    expect(r2Cache.wslGuest?.consecutiveZeroGrowth).toBe(1);
    expect(r2Cache.healthState).toBe("SILENT_COMPUTING");

    // Sample 3: new active sample (CPU delta > 0n) resets count and sets active_compute
    const s3 = makeGuestSample({
      sampledAtMs: baseMs + 30_000,
      wchan: "n_tty_read",
      cpuTicks: 150n,
    });
    const r3 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 30_000,
        snapshotCapturedAtMs: baseMs + 30_000,
        wslGuestByTaskId: new Map([[key, s3]]),
      }),
    );
    expect(r3.wslGuest?.consecutiveZeroGrowth).toBe(0);
    expect(r3.wslGuest?.verdict).toBe("active_compute");

    // Cooldown cache hit on active sample MUST preserve active_compute
    const r3Cache = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 32_500,
        snapshotCapturedAtMs: baseMs + 32_500,
        wslGuestByTaskId: new Map([[key, s3]]),
      }),
    );
    expect(r3Cache.wslGuest?.verdict).toBe("active_compute");
    expect(r3Cache.healthState).toBe("SILENT_COMPUTING");
  });

  it("resets guest counters, zero-growth count, and verdict when leafPid changes", () => {
    const fsm = new HealthStateMachine();
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- bash -lc 'step1 && step2'",
      quietDurationMs: 45_000,
    });
    const key = getTaskCompositeId(task);
    const match = makeWslMatch();
    const baseMs = 1_700_000_200_000;

    fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([
          [key, makeGuestSample({ sampledAtMs: baseMs, leafPid: 1001, wchan: "pipe_read" })],
        ]),
      }),
    );
    const r1 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 15_000,
        snapshotCapturedAtMs: baseMs + 15_000,
        wslGuestByTaskId: new Map([
          [
            key,
            makeGuestSample({ sampledAtMs: baseMs + 15_000, leafPid: 1001, wchan: "pipe_read" }),
          ],
        ]),
      }),
    );
    expect(r1.wslGuest?.consecutiveZeroGrowth).toBe(1);

    // Leaf PID changes -> resets counters and establishes new baseline
    const r2 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 30_000,
        snapshotCapturedAtMs: baseMs + 30_000,
        wslGuestByTaskId: new Map([
          [
            key,
            makeGuestSample({
              sampledAtMs: baseMs + 30_000,
              leafPid: 2002,
              wchan: "pipe_read",
              cpuTicks: 50n,
            }),
          ],
        ]),
      }),
    );
    expect(r2.wslGuest?.consecutiveZeroGrowth).toBe(0);
    expect(r2.healthState).toBe("SILENT_COMPUTING");
  });

  it("holds dev_null and non-interactive exemptions as non_interactive_wait until opaque timeout", () => {
    const fsm = new HealthStateMachine();
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- python3 batch.py --non-interactive",
      quietDurationMs: 120_000,
    });
    const key = getTaskCompositeId(task);
    const match = makeWslMatch();
    const baseMs = 1_700_000_300_000;

    const r1 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([
          [key, makeGuestSample({ sampledAtMs: baseMs, stdinKind: "dev_null", wchan: "do_poll" })],
        ]),
      }),
    );
    expect(r1.healthState).toBe("SILENT_COMPUTING");
    expect(r1.wslGuest?.verdict).toBe("non_interactive_wait");

    // Reaches opaque deadlock timeout (10m) -> gentle OPAQUE_PROXY_WAIT with opaqueTimeoutOnly = true
    const timedOutTask = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- python3 batch.py --non-interactive",
      quietDurationMs: OPAQUE_BOUNDARY_DEADLOCK_MS,
    });
    const r2 = fsm.evaluateTask(
      timedOutTask,
      match,
      makeCtx({
        nowMs: baseMs + OPAQUE_BOUNDARY_DEADLOCK_MS,
        snapshotCapturedAtMs: baseMs + OPAQUE_BOUNDARY_DEADLOCK_MS,
        wslGuestByTaskId: new Map([
          [
            key,
            makeGuestSample({
              sampledAtMs: baseMs + 15_000,
              stdinKind: "dev_null",
              wchan: "do_poll",
            }),
          ],
        ]),
      }),
    );
    expect(r2.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(r2.rootCause).toBe("OPAQUE_PROXY_WAIT");
    expect(r2.opaqueTimeoutOnly).toBe(true);
    expect(r2.wslGuest?.verdict).toBe("non_interactive_wait");
  });

  it("keeps active_compute in SILENT_COMPUTING even beyond 10m opaque timeout and during cooldown hits", () => {
    const fsm = new HealthStateMachine();
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- make -j8",
      quietDurationMs: OPAQUE_BOUNDARY_DEADLOCK_MS + 120_000,
    });
    const key = getTaskCompositeId(task);
    const match = makeWslMatch();
    const baseMs = 1_700_000_400_000;

    fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([
          [key, makeGuestSample({ sampledAtMs: baseMs, cpuTicks: 100n, ioBytes: 1_000n })],
        ]),
      }),
    );

    // Growing I/O -> active_compute, bypasses 10m timeout
    const s2 = makeGuestSample({
      sampledAtMs: baseMs + 15_000,
      cpuTicks: 100n,
      ioBytes: 5_000n,
    });
    const r2 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 15_000,
        snapshotCapturedAtMs: baseMs + 15_000,
        wslGuestByTaskId: new Map([[key, s2]]),
      }),
    );
    expect(r2.healthState).toBe("SILENT_COMPUTING");
    expect(r2.wslGuest?.verdict).toBe("active_compute");

    // Cooldown cache hit still bypasses 10m timeout
    const r2Cache = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 20_000,
        snapshotCapturedAtMs: baseMs + 20_000,
        wslGuestByTaskId: new Map([[key, s2]]),
      }),
    );
    expect(r2Cache.healthState).toBe("SILENT_COMPUTING");
    expect(r2Cache.wslGuest?.verdict).toBe("active_compute");
  });

  it("escalates explicit n_tty_read/tty_read/pipe_read with non-dev_null stdin to STDIN_BLOCKED overriding active TCP", () => {
    const fsm = new HealthStateMachine();
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- ssh user@host",
      quietDurationMs: 45_000,
    });
    const key = getTaskCompositeId(task);
    const match = makeWslMatch();
    const baseMs = 1_700_000_500_000;

    for (let i = 0; i < 3; i += 1) {
      const ts = baseMs + i * 15_000;
      const res = fsm.evaluateTask(
        task,
        match,
        makeCtx({
          nowMs: ts,
          snapshotCapturedAtMs: ts,
          wslGuestByTaskId: new Map([
            [
              key,
              makeGuestSample({
                sampledAtMs: ts,
                wchan: "n_tty_read",
                stdinKind: "tty",
                establishedTcpCount: 2,
                cpuTicks: 100n,
                ioBytes: 200n,
              }),
            ],
          ]),
        }),
      );
      if (i < 2) {
        expect(res.healthState).toBe("SILENT_COMPUTING");
      } else {
        expect(res.healthState).toBe("SUSPECTED_DEADLOCK");
        expect(res.rootCause).toBe("STDIN_BLOCKED");
        expect(res.opaqueTimeoutOnly).toBe(false);
        expect(res.wslGuest?.verdict).toBe("stdin_blocked");
      }
    }
  });

  it("handles do_poll with TCP (remote_wait), strong log tail pierce, and do_poll without TCP (STDIN_BLOCKED)", () => {
    // 1. do_poll + TCP without strong log evidence -> remote_wait, then opaqueTimeoutOnly = true
    const fsmTcp = new HealthStateMachine();
    const tcpTask = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- curl https://example.com",
      quietDurationMs: 60_000,
    });
    const key = getTaskCompositeId(tcpTask);
    const match = makeWslMatch();
    const baseMs = 1_700_000_600_000;

    const rWait = fsmTcp.evaluateTask(
      tcpTask,
      match,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([
          [
            key,
            makeGuestSample({
              sampledAtMs: baseMs,
              wchan: "do_poll",
              establishedTcpCount: 1,
            }),
          ],
        ]),
      }),
    );
    expect(rWait.healthState).toBe("SILENT_COMPUTING");
    expect(rWait.wslGuest?.verdict).toBe("remote_wait");

    // Strong log evidence pierces do_poll + TCP fallthrough
    const rPierce1 = fsmTcp.evaluateTask(
      tcpTask,
      match,
      makeCtx({
        nowMs: baseMs + 15_000,
        snapshotCapturedAtMs: baseMs + 15_000,
        logTailHintByTaskId: new Map([[key, "Continue? [y/n]"]]),
        wslGuestByTaskId: new Map([
          [
            key,
            makeGuestSample({
              sampledAtMs: baseMs + 15_000,
              wchan: "do_poll",
              establishedTcpCount: 1,
            }),
          ],
        ]),
      }),
    );
    expect(rPierce1.healthState).toBe("SILENT_COMPUTING");

    const rPierce2 = fsmTcp.evaluateTask(
      tcpTask,
      match,
      makeCtx({
        nowMs: baseMs + 30_000,
        snapshotCapturedAtMs: baseMs + 30_000,
        logTailHintByTaskId: new Map([[key, "Continue? [y/n]"]]),
        wslGuestByTaskId: new Map([
          [
            key,
            makeGuestSample({
              sampledAtMs: baseMs + 30_000,
              wchan: "do_poll",
              establishedTcpCount: 1,
            }),
          ],
        ]),
      }),
    );
    expect(rPierce2.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(rPierce2.opaqueTimeoutOnly).toBe(false);

    // 2. do_poll + no TCP + non-dev_null -> STDIN_BLOCKED after 2 zero-growth samples
    const fsmNoTcp = new HealthStateMachine();
    const noTcpTask = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- node repl.js",
      quietDurationMs: 45_000,
    });
    for (let i = 0; i < 3; i += 1) {
      const ts = baseMs + i * 15_000;
      const res = fsmNoTcp.evaluateTask(
        noTcpTask,
        match,
        makeCtx({
          nowMs: ts,
          snapshotCapturedAtMs: ts,
          wslGuestByTaskId: new Map([
            [
              key,
              makeGuestSample({
                sampledAtMs: ts,
                wchan: "do_poll",
                stdinKind: "pipe",
                establishedTcpCount: 0,
              }),
            ],
          ]),
        }),
      );
      if (i < 2) {
        expect(res.healthState).toBe("SILENT_COMPUTING");
      } else {
        expect(res.healthState).toBe("SUSPECTED_DEADLOCK");
        expect(res.rootCause).toBe("STDIN_BLOCKED");
        expect(res.opaqueTimeoutOnly).toBe(false);
        expect(res.wslGuest?.verdict).toBe("stdin_blocked");
      }
    }
  });

  it("falls back to Phase 11 Case D guard on timeout/unavailable/no_match/ambiguous guest probes", () => {
    const statuses: WslGuestTaskSample["diagnostics"]["probeStatus"][] = [
      "no_match",
      "ambiguous",
      "timeout",
      "error",
      "unavailable",
    ];
    for (const status of statuses) {
      const fsm = new HealthStateMachine();
      const task = makeTask({
        commandLine: "wsl.exe -d Ubuntu -- python3 job.py",
        quietDurationMs: 60_000,
      });
      const key = getTaskCompositeId(task);
      const match = makeWslMatch();
      const baseMs = 1_700_000_700_000;

      let last = fsm.evaluateTask(
        task,
        match,
        makeCtx({
          nowMs: baseMs,
          snapshotCapturedAtMs: baseMs,
          wslGuestByTaskId: new Map([
            [key, makeGuestSample({ sampledAtMs: baseMs, probeStatus: status })],
          ]),
        }),
      );
      for (let i = 1; i <= 2; i += 1) {
        const ts = baseMs + i * 5_000;
        last = fsm.evaluateTask(
          task,
          match,
          makeCtx({
            nowMs: ts,
            snapshotCapturedAtMs: ts,
            wslGuestByTaskId: new Map([
              [key, makeGuestSample({ sampledAtMs: ts, probeStatus: status })],
            ]),
          }),
        );
      }
      expect(last.healthState).toBe("SILENT_COMPUTING");
      expect(last.wslGuest?.probeStatus).toBe(status);
      expect(last.wslGuest?.verdict).toBe("inconclusive");
    }
  });

  it("WR-01: does not let leading non-interactive segments mask a later blocked stdin read", () => {
    const baseMs = 1_700_000_800_000;
    const cases: Array<{ cmd: string; wchan: string; stdinKind: "pipe" | "tty" }> = [
      {
        cmd: 'wsl.exe -d Ubuntu -- bash -c "apt-get update --yes && cat"',
        wchan: "pipe_read",
        stdinKind: "pipe",
      },
      {
        cmd: 'wsl.exe -d Ubuntu -- bash -c "echo ok </dev/null && python3 prompt.py"',
        wchan: "n_tty_read",
        stdinKind: "tty",
      },
      {
        cmd: 'wsl.exe -d Ubuntu -- bash -c "apt-get update --yes && cat"',
        wchan: "do_poll",
        stdinKind: "pipe",
      },
    ];

    for (const tc of cases) {
      const fsm = new HealthStateMachine();
      const task = makeTask({ commandLine: tc.cmd, quietDurationMs: 45_000 });
      const key = getTaskCompositeId(task);
      const match = makeWslMatch();
      let last = fsm.evaluateTask(
        task,
        match,
        makeCtx({
          nowMs: baseMs,
          snapshotCapturedAtMs: baseMs,
          wslGuestByTaskId: new Map([
            [
              key,
              makeGuestSample({
                sampledAtMs: baseMs,
                wchan: tc.wchan,
                stdinKind: tc.stdinKind,
                establishedTcpCount: 0,
              }),
            ],
          ]),
        }),
      );
      for (let i = 1; i <= 2; i += 1) {
        const ts = baseMs + i * 15_000;
        last = fsm.evaluateTask(
          task,
          match,
          makeCtx({
            nowMs: ts,
            snapshotCapturedAtMs: ts,
            wslGuestByTaskId: new Map([
              [
                key,
                makeGuestSample({
                  sampledAtMs: ts,
                  wchan: tc.wchan,
                  stdinKind: tc.stdinKind,
                  establishedTcpCount: 0,
                }),
              ],
            ]),
          }),
        );
      }
      expect(last.healthState).toBe("SUSPECTED_DEADLOCK");
      expect(last.rootCause).toBe("STDIN_BLOCKED");
      expect(last.opaqueTimeoutOnly).toBe(false);
      expect(last.wslGuest?.verdict).toBe("stdin_blocked");
    }

    // Single-segment non-interactive command with no explicit read-wait remains exempt.
    const exemptFsm = new HealthStateMachine();
    const exemptTask = makeTask({
      commandLine: 'wsl.exe -d Ubuntu -- ssh -n -o BatchMode=yes user@host "long-job"',
      quietDurationMs: 45_000,
    });
    const exemptKey = getTaskCompositeId(exemptTask);
    const exemptRes = exemptFsm.evaluateTask(
      exemptTask,
      makeWslMatch(),
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([
          [
            exemptKey,
            makeGuestSample({
              sampledAtMs: baseMs,
              wchan: "do_poll",
              stdinKind: "pipe",
              establishedTcpCount: 0,
            }),
          ],
        ]),
      }),
    );
    expect(exemptRes.healthState).toBe("SILENT_COMPUTING");
    expect(exemptRes.wslGuest?.verdict).toBe("non_interactive_wait");
  });

  it("WR-02: resets guest state on ACTIVE, ignores leafPid changes on cache hits, and preserves subtree counters across same-root leaf changes", () => {
    const fsm = new HealthStateMachine();
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- make -j4",
      quietDurationMs: 45_000,
    });
    const key = getTaskCompositeId(task);
    const match = makeWslMatch();
    const baseMs = 1_700_000_900_000;

    // Baseline + 1 zero-growth sample with rootPid=100, leafPid=101
    const s1 = {
      ...makeGuestSample({
        sampledAtMs: baseMs,
        leafPid: 101,
        wchan: "pipe_read",
        stdinKind: "pipe",
        cpuTicks: 100n,
      }),
      rootPid: 100,
    };
    const s2 = {
      ...makeGuestSample({
        sampledAtMs: baseMs + 15_000,
        leafPid: 101,
        wchan: "pipe_read",
        stdinKind: "pipe",
        cpuTicks: 100n,
      }),
      rootPid: 100,
    };
    fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([[key, s1]]),
      }),
    );
    const r2 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 15_000,
        snapshotCapturedAtMs: baseMs + 15_000,
        wslGuestByTaskId: new Map([[key, s2]]),
      }),
    );
    expect(r2.wslGuest?.consecutiveZeroGrowth).toBe(1);

    // Cooldown cache hit (same sampledAtMs) with a different leafPid MUST NOT reset count
    const s2CacheDiffLeaf = {
      ...makeGuestSample({
        sampledAtMs: baseMs + 15_000,
        leafPid: 999,
        wchan: "pipe_read",
        stdinKind: "pipe",
        cpuTicks: 100n,
      }),
      rootPid: 100,
    };
    const r2Cache = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 17_000,
        snapshotCapturedAtMs: baseMs + 17_000,
        wslGuestByTaskId: new Map([[key, s2CacheDiffLeaf]]),
      }),
    );
    expect(r2Cache.wslGuest?.consecutiveZeroGrowth).toBe(1);

    // Benign leafPid transition (101 -> 102) inside same rootPid (100) keeps counters continuous
    // so growing CPU reports active_compute instead of resetting to inconclusive
    const s3SameRootGrowth = {
      ...makeGuestSample({
        sampledAtMs: baseMs + 30_000,
        leafPid: 102,
        wchan: "pipe_read",
        stdinKind: "pipe",
        cpuTicks: 250n,
      }),
      rootPid: 100,
    };
    const r3 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 30_000,
        snapshotCapturedAtMs: baseMs + 30_000,
        wslGuestByTaskId: new Map([[key, s3SameRootGrowth]]),
      }),
    );
    expect(r3.wslGuest?.verdict).toBe("active_compute");
    expect(r3.wslGuest?.consecutiveZeroGrowth).toBe(0);

    // Flat same-root leaf transition resets zero-growth count to 0 (does not increment to 1)
    const s4FlatSameRoot = {
      ...makeGuestSample({
        sampledAtMs: baseMs + 45_000,
        leafPid: 103,
        wchan: "pipe_read",
        stdinKind: "pipe",
        cpuTicks: 250n,
      }),
      rootPid: 100,
    };
    const r4 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 45_000,
        snapshotCapturedAtMs: baseMs + 45_000,
        wslGuestByTaskId: new Map([[key, s4FlatSameRoot]]),
      }),
    );
    expect(r4.wslGuest?.consecutiveZeroGrowth).toBe(0);
    expect(r4.healthState).toBe("SILENT_COMPUTING");

    // Accumulate 1 zero-growth sample, then go ACTIVE -> silence must re-accumulate 2 fresh samples
    const s5Zero = {
      ...makeGuestSample({
        sampledAtMs: baseMs + 60_000,
        leafPid: 103,
        wchan: "pipe_read",
        stdinKind: "pipe",
        cpuTicks: 250n,
      }),
      rootPid: 100,
    };
    const r5 = fsm.evaluateTask(
      task,
      match,
      makeCtx({
        nowMs: baseMs + 60_000,
        snapshotCapturedAtMs: baseMs + 60_000,
        wslGuestByTaskId: new Map([[key, s5Zero]]),
      }),
    );
    expect(r5.wslGuest?.consecutiveZeroGrowth).toBe(1);

    const activeTask = makeTask({
      ...task,
      status: "running",
      quietDurationMs: 0,
      recentBytesPerSec: 128,
      logBytes: task.logBytes + 100,
    });
    const rActive = fsm.evaluateTask(
      activeTask,
      match,
      makeCtx({ nowMs: baseMs + 65_000, snapshotCapturedAtMs: baseMs + 65_000 }),
    );
    expect(rActive.healthState).toBe("ACTIVE");

    // Re-enter silence with same rootPid/leafPid: 1st new sample establishes baseline (0),
    // 2nd new zero-growth sample -> 1 (SILENT_COMPUTING), 3rd -> 2 (SUSPECTED_DEADLOCK).
    for (let i = 1; i <= 3; i += 1) {
      const ts = baseMs + 60_000 + i * 15_000;
      const res = fsm.evaluateTask(
        { ...task, logBytes: activeTask.logBytes },
        match,
        makeCtx({
          nowMs: ts,
          snapshotCapturedAtMs: ts,
          wslGuestByTaskId: new Map([
            [
              key,
              {
                ...makeGuestSample({
                  sampledAtMs: ts,
                  leafPid: 103,
                  wchan: "pipe_read",
                  stdinKind: "pipe",
                  cpuTicks: 250n,
                }),
                rootPid: 100,
              },
            ],
          ]),
        }),
      );
      if (i === 1) {
        expect(res.wslGuest?.consecutiveZeroGrowth).toBe(0);
        expect(res.healthState).toBe("SILENT_COMPUTING");
      } else if (i === 2) {
        expect(res.wslGuest?.consecutiveZeroGrowth).toBe(1);
        expect(res.healthState).toBe("SILENT_COMPUTING");
      } else {
        expect(res.wslGuest?.consecutiveZeroGrowth).toBe(2);
        expect(res.healthState).toBe("SUSPECTED_DEADLOCK");
      }
    }
  });

  it("WR-03: keeps do_poll with tcpCount=0 conservative unless stdinKind is pipe or tty", () => {
    const baseMs = 1_700_001_000_000;
    const conservativeKinds: Array<"unknown" | "socket" | "other"> = ["unknown", "socket", "other"];

    for (const stdinKind of conservativeKinds) {
      const fsm = new HealthStateMachine();
      const task = makeTask({
        commandLine: "wsl.exe -d Ubuntu -- node daemon_wait.js",
        quietDurationMs: 45_000,
      });
      const key = getTaskCompositeId(task);
      const match = makeWslMatch();

      let last = fsm.evaluateTask(
        task,
        match,
        makeCtx({
          nowMs: baseMs,
          snapshotCapturedAtMs: baseMs,
          wslGuestByTaskId: new Map([
            [
              key,
              makeGuestSample({
                sampledAtMs: baseMs,
                wchan: "do_poll",
                stdinKind,
                establishedTcpCount: 0,
              }),
            ],
          ]),
        }),
      );
      for (let i = 1; i <= 2; i += 1) {
        const ts = baseMs + i * 15_000;
        last = fsm.evaluateTask(
          task,
          match,
          makeCtx({
            nowMs: ts,
            snapshotCapturedAtMs: ts,
            wslGuestByTaskId: new Map([
              [
                key,
                makeGuestSample({
                  sampledAtMs: ts,
                  wchan: "do_poll",
                  stdinKind,
                  establishedTcpCount: 0,
                }),
              ],
            ]),
          }),
        );
      }

      expect(last.healthState).toBe("SILENT_COMPUTING");
      expect(last.wslGuest?.verdict).toBe("inconclusive");
      expect(last.opaqueTimeoutOnly).toBeUndefined();

      // Reaching opaque timeout escalates gently with opaqueTimeoutOnly: true
      const timedOut = fsm.evaluateTask(
        { ...task, quietDurationMs: OPAQUE_BOUNDARY_DEADLOCK_MS },
        match,
        makeCtx({
          nowMs: baseMs + OPAQUE_BOUNDARY_DEADLOCK_MS,
          snapshotCapturedAtMs: baseMs + OPAQUE_BOUNDARY_DEADLOCK_MS,
          wslGuestByTaskId: new Map([
            [
              key,
              makeGuestSample({
                sampledAtMs: baseMs + 45_000,
                wchan: "do_poll",
                stdinKind,
                establishedTcpCount: 0,
              }),
            ],
          ]),
        }),
      );
      expect(timedOut.healthState).toBe("SUSPECTED_DEADLOCK");
      expect(timedOut.opaqueTimeoutOnly).toBe(true);
      expect(timedOut.rootCause).toBe("OPAQUE_PROXY_WAIT");
    }
  });

  it("recognizes Linux 6.18+ anon_pipe_read wchan as explicit stdin deadlock and classifies hrtimer_nanosleep + TCP as remote_wait", () => {
    const baseMs = 1_700_002_000_000;

    // 1. Linux 6.18+ anon_pipe_read -> SUSPECTED_DEADLOCK (STDIN_BLOCKED) after 2 zero-growth samples
    const fsmPipe = new HealthStateMachine();
    const pipeTask = makeTask({
      commandLine: "wsl.exe -d Ubuntu --exec /bin/sh -c 'exec cat'",
      quietDurationMs: 45_000,
    });
    const pipeKey = getTaskCompositeId(pipeTask);
    const pipeMatch = makeWslMatch();

    for (let i = 0; i < 3; i += 1) {
      const ts = baseMs + i * 15_000;
      const res = fsmPipe.evaluateTask(
        pipeTask,
        pipeMatch,
        makeCtx({
          nowMs: ts,
          snapshotCapturedAtMs: ts,
          wslGuestByTaskId: new Map([
            [
              pipeKey,
              makeGuestSample({
                sampledAtMs: ts,
                leafPid: 3484,
                leafComm: "cat",
                wchan: "anon_pipe_read",
                stdinKind: "pipe",
                establishedTcpCount: 0,
                cpuTicks: 10n,
                ioBytes: 0n,
              }),
            ],
          ]),
        }),
      );
      if (i < 2) {
        expect(res.healthState).toBe("SILENT_COMPUTING");
      } else {
        expect(res.healthState).toBe("SUSPECTED_DEADLOCK");
        expect(res.rootCause).toBe("STDIN_BLOCKED");
        expect(res.opaqueTimeoutOnly).toBe(false);
        expect(res.wslGuest?.verdict).toBe("stdin_blocked");
      }
    }

    // 2. hrtimer_nanosleep while holding ESTABLISHED TCP -> remote_wait SILENT_COMPUTING
    const fsmTcp = new HealthStateMachine();
    const tcpTask = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- python3 boardctl.py",
      quietDurationMs: 60_000,
    });
    const tcpKey = getTaskCompositeId(tcpTask);
    const tcpMatch = makeWslMatch();
    const rTcp = fsmTcp.evaluateTask(
      tcpTask,
      tcpMatch,
      makeCtx({
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        wslGuestByTaskId: new Map([
          [
            tcpKey,
            makeGuestSample({
              sampledAtMs: baseMs,
              leafPid: 2385,
              leafComm: "python3",
              wchan: "hrtimer_nanosleep",
              stdinKind: "pipe",
              establishedTcpCount: 2,
            }),
          ],
        ]),
      }),
    );
    expect(rTcp.healthState).toBe("SILENT_COMPUTING");
    expect(rTcp.wslGuest?.verdict).toBe("remote_wait");
  });

  it("caps isSameSessionMainLoopBusy observer effect at ZOMBIE_EXIT_DELIVERY_MAX_QUIET_MS (90s)", () => {
    const fsm = new HealthStateMachine();
    const baseMs = Date.parse("2026-12-27T01:00:00.000Z");
    const task = makeTask({
      taskKey: "conv-observer/task-long-zombie",
      conversationId: "conv-observer",
      commandLine: "npm run stuck",
      startedAt: new Date(baseMs - 120_000).toISOString(),
      quietDurationMs: 90_000,
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "silent",
        hasDiscrepancy: false,
      },
    });
    const unmatched: ProcessMatchResult = {
      taskCompositeId: getTaskCompositeId(task),
      confidence: "none",
      score: 0,
      ambiguousTie: false,
      descendantPids: [],
      orphanPids: [],
      hasOrphanGrandchild: false,
      matchedProcesses: [],
      dimensions: {
        ancestorOrOrphanChain: false,
        commandFingerprint: false,
        timeWindow: false,
        hookBoost: false,
      },
    };
    const ctx = (offsetMs: number) =>
      makeCtx({
        nowMs: baseMs + offsetMs,
        snapshotCapturedAtMs: baseMs + offsetMs,
        // Recent transcript activity & PreToolUse triggered by vitals_get_diagnostics / wakeup
        transcriptUpdatedAtMsByConv: new Map([["conv-observer", baseMs + offsetMs]]),
        hookEvents: [
          {
            schemaVersion: 1,
            ts: new Date(baseMs + offsetMs).toISOString(),
            hookEventName: "PreToolUse",
            conversationId: "conv-observer",
            decision: "allow",
          },
        ],
      });

    // Two consecutive unmatched samples with quietDurationMs >= 90_000 must still become ZOMBIE_STALE
    const first = fsm.evaluateTask(task, unmatched, ctx(0));
    expect(first.healthState).toBe("SILENT_COMPUTING");
    expect(first.exitDeliveryPending).toBeUndefined();

    const second = fsm.evaluateTask({ ...task, quietDurationMs: 95_000 }, unmatched, ctx(5_000));
    expect(second.healthState).toBe("ZOMBIE_STALE");
    expect(second.exitDeliveryPending).toBeUndefined();
    expect(second.wakeupNeeded).toBe(true);
  });
});
