import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HistoryLedger } from "../../src/server/analytics/history-ledger";
import { HealthStateMachine } from "../../src/server/diagnostics/health-state-machine";
import { OsProbeCoordinator } from "../../src/server/diagnostics/probe-coordinator";
import type { IOsProcessProbe, IWslGuestProbe, WslGuestSnapshot } from "../../src/server/probe";
import {
  CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES,
  isCriticalOrHostProcessName,
} from "../../src/server/rescue/win32-process-killer";
import {
  DEFAULT_UI_PREFS,
  getTaskCompositeId,
  isTaskAutoEscalateEligible,
  isTaskKillEligible,
  normalizeCommandFingerprint,
  OPAQUE_BOUNDARY_DEADLOCK_MS,
  OPAQUE_BOUNDARY_MAX_TIMEOUT_MS,
  type OsProcessSnapshot,
  type ProcessMatchResult,
  type TelemetrySnapshot,
  type TelemetryTask,
  type UiPrefs,
  type WslGuestStdinKind,
} from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-matrix/task-1",
    conversationId: "conv-matrix",
    taskStepIndex: 1,
    taskKind: "shell",
    title: overrides.commandLine ?? "Background job",
    commandLine: "wsl.exe -d Ubuntu -- python3 job.py",
    startedAt: "2026-12-24T10:00:00.000Z",
    status: "silent",
    logExists: true,
    logBytes: 256,
    quietDurationMs: 60_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      fsStatus: overrides.status ?? "silent",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeWslProcessSnapshot(
  nowMs: number,
  startedAtMs: number,
  linuxCommand: string,
  extraWinArgs = "-d Ubuntu",
): OsProcessSnapshot {
  const startedAtIso = new Date(startedAtMs).toISOString();
  const fullWslCmd = `wsl.exe ${extraWinArgs} -- ${linuxCommand}`;
  return {
    capturedAt: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    fromCache: false,
    mode: "win32_cim",
    supported: true,
    processes: [
      {
        pid: 1000,
        parentPid: 4,
        name: "language_server.exe",
        commandLine: "language_server.exe --standalone --override_ide_name antigravity",
        creationDateIso: new Date(startedAtMs - 600_000).toISOString(),
        creationTimeMs: startedAtMs - 600_000,
        kernelModeTime100ns: 1000n,
        userModeTime100ns: 1000n,
        readTransferCount: 0n,
        writeTransferCount: 0n,
        otherTransferCount: 0n,
        otherOperationCount: 0n,
      },
      {
        pid: 1001,
        parentPid: 1000,
        name: "node.exe",
        commandLine: "node.exe dist/server.mjs",
        creationDateIso: new Date(startedAtMs - 590_000).toISOString(),
        creationTimeMs: startedAtMs - 590_000,
        kernelModeTime100ns: 100n,
        userModeTime100ns: 100n,
        readTransferCount: 0n,
        writeTransferCount: 0n,
        otherTransferCount: 0n,
        otherOperationCount: 0n,
      },
      {
        pid: 5001,
        parentPid: 1000,
        name: "powershell.exe",
        commandLine: `powershell.exe -Command ${fullWslCmd}`,
        creationDateIso: startedAtIso,
        creationTimeMs: startedAtMs,
        kernelModeTime100ns: 100n,
        userModeTime100ns: 100n,
        readTransferCount: 0n,
        writeTransferCount: 0n,
        otherTransferCount: 0n,
        otherOperationCount: 0n,
      },
      {
        pid: 5101,
        parentPid: 5001,
        name: "wsl.exe",
        commandLine: fullWslCmd,
        creationDateIso: startedAtIso,
        creationTimeMs: startedAtMs,
        kernelModeTime100ns: 100n,
        userModeTime100ns: 100n,
        readTransferCount: 0n,
        writeTransferCount: 0n,
        otherTransferCount: 0n,
        otherOperationCount: 0n,
      },
    ],
  };
}

function makeSnapshot(tasks: TelemetryTask[], nowMs: number): TelemetrySnapshot {
  const iso = new Date(nowMs).toISOString();
  return {
    schemaVersion: 1,
    generatedAt: iso,
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "fs_only",
      lastAttemptAt: iso,
    },
    summary: {
      activeSessionCount: 1,
      totalTaskCount: tasks.length,
      runningTaskCount: 0,
      silentTaskCount: tasks.length,
      discrepancyCount: 0,
      undeliveredCount: 0,
    },
    sessions: [
      {
        conversationId: "conv-matrix",
        title: "v2.1 Regression Matrix",
        lastActivityAt: iso,
        undeliveredCount: 0,
        tasks,
        subagents: [],
      },
    ],
    tasks,
  };
}

function makeGuestSnapshot(options: {
  capturedAtMs: number;
  cmdline: string;
  utimeTicks: bigint;
  ioWriteBytes?: bigint;
  wchan?: string;
  stdinKind?: WslGuestStdinKind;
  establishedTcpCount?: number;
}): WslGuestSnapshot {
  const tcpInodes = new Set<string>();
  const socketInodes: string[] = [];
  const count = options.establishedTcpCount ?? 0;
  for (let i = 0; i < count; i += 1) {
    const ino = String(9000 + i);
    tcpInodes.add(ino);
    socketInodes.push(ino);
  }
  return {
    distro: "Ubuntu",
    capturedAtMs: options.capturedAtMs,
    fromCache: false,
    probeStatus: "ok",
    establishedTcpInodes: tcpInodes,
    totalEstablishedTcpCount: count,
    processes: [
      {
        pid: 3101,
        ppid: 1,
        comm: "python3",
        state: options.utimeTicks > 100n ? "R" : "S",
        utimeTicks: options.utimeTicks,
        stimeTicks: 10n,
        ...(options.ioWriteBytes !== undefined
          ? { ioReadBytes: 0n, ioWriteBytes: options.ioWriteBytes }
          : {}),
        ...(options.wchan !== undefined ? { wchan: options.wchan } : {}),
        stdinKind: options.stdinKind ?? "pipe",
        socketInodes,
        cmdline: options.cmdline,
      },
    ],
  };
}

function makePrefs(nowMs: number, deadlockConfirmMs = 30_000): UiPrefs {
  return {
    schemaVersion: 1,
    ...DEFAULT_UI_PREFS,
    deadlockConfirmMs,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function makeMatch(
  task: TelemetryTask,
  overrides: Partial<ProcessMatchResult> = {},
): ProcessMatchResult {
  return {
    taskCompositeId: getTaskCompositeId(task),
    confidence: "high",
    score: 95,
    ambiguousTie: false,
    rootPid: 5001,
    rootName: "powershell.exe",
    rootCreationDateIso: task.startedAt,
    descendantPids: [5101],
    orphanPids: [],
    hasOrphanGrandchild: false,
    matchedProcesses: [],
    counters: {
      cpuTime100ns: 100n,
      ioTransferBytes: 200n,
      otherTransferBytes: 0n,
      otherOperationCount: 0n,
    },
    dimensions: {
      ancestorOrOrphanChain: true,
      commandFingerprint: true,
      timeWindow: true,
      hookBoost: false,
    },
    ...overrides,
  };
}

describe("v2.1 centralized regression matrix (T1-T7)", () => {
  it("T1: keeps active WSL2 compute (growing CPU/IO) in SILENT_COMPUTING beyond 10m without Auto-Escalate", async () => {
    const baseMs = Date.parse("2026-12-24T10:00:00.000Z");
    const startedAtMs = baseMs - (OPAQUE_BOUNDARY_DEADLOCK_MS + 120_000);
    const linuxCmd = "python3 train.py";
    const task = makeTask({
      commandLine: `wsl.exe -d Ubuntu -- ${linuxCmd}`,
      startedAt: new Date(startedAtMs).toISOString(),
      quietDurationMs: OPAQUE_BOUNDARY_DEADLOCK_MS + 120_000,
    });

    let currentMs = baseMs;
    let guestTicks = 100n;
    const osProbe: IOsProcessProbe = {
      mode: "win32_cim",
      supported: true,
      listProcesses: vi.fn(async () => makeWslProcessSnapshot(currentMs, startedAtMs, linuxCmd)),
      listListeningPorts: vi.fn(async () => []),
    };
    const wslGuestProbe: IWslGuestProbe = {
      supported: true,
      sampleDistro: vi.fn(async () =>
        makeGuestSnapshot({
          capturedAtMs: currentMs,
          cmdline: linuxCmd,
          utimeTicks: guestTicks,
          stdinKind: "dev_null",
        }),
      ),
    };
    const coordinator = new OsProbeCoordinator({
      osProbe,
      wslGuestProbe,
      selfPid: 1001,
      nowFn: () => currentMs,
    });

    let lastTask = task;
    for (let i = 0; i < 3; i += 1) {
      currentMs = baseMs + i * 15_000;
      guestTicks += BigInt(i * 500);
      const out = await coordinator.diagnoseSnapshot({
        snapshot: makeSnapshot([task], currentMs),
        hookEvents: [],
        uiPrefs: makePrefs(currentMs),
        nowMs: currentMs,
      });
      lastTask = out.snapshot.tasks[0] ?? task;
    }

    expect(lastTask.health?.healthState).toBe("SILENT_COMPUTING");
    expect(lastTask.health?.wslGuest?.verdict).toBe("active_compute");
    expect(isTaskAutoEscalateEligible(lastTask)).toBe(false);
  });

  it("T2: applies no reverse penalty to non-interactive exemptions or python -u", () => {
    const fsm = new HealthStateMachine();
    const baseMs = Date.parse("2026-12-24T10:10:00.000Z");
    const task = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- python3 -u batch.py --non-interactive </dev/null",
      quietDurationMs: 120_000,
    });
    const match = makeMatch(task, { boundaryKind: "wsl_vm" });
    const key = getTaskCompositeId(task);

    let last = fsm.evaluateTask(task, match, {
      nowMs: baseMs,
      snapshotCapturedAtMs: baseMs,
      probeMode: "win32_cim",
      probeExecuted: true,
      wslGuestByTaskId: new Map([
        [
          key,
          {
            sampledAtMs: baseMs,
            cpuTicks: 100n,
            ioBytes: 0n,
            diagnostics: {
              probeStatus: "ok",
              verdict: "inconclusive",
              distro: "Ubuntu",
              leafPid: 3201,
              leafComm: "python3",
              wchan: "do_poll",
              stdinKind: "dev_null",
              establishedTcpCount: 0,
              sampledAt: new Date(baseMs).toISOString(),
              consecutiveZeroGrowth: 0,
            },
          },
        ],
      ]),
    });
    for (let i = 1; i <= 2; i += 1) {
      const ts = baseMs + i * 15_000;
      last = fsm.evaluateTask(task, match, {
        nowMs: ts,
        snapshotCapturedAtMs: ts,
        probeMode: "win32_cim",
        probeExecuted: true,
        wslGuestByTaskId: new Map([
          [
            key,
            {
              sampledAtMs: ts,
              cpuTicks: 100n,
              ioBytes: 0n,
              diagnostics: {
                probeStatus: "ok",
                verdict: "inconclusive",
                distro: "Ubuntu",
                leafPid: 3201,
                leafComm: "python3",
                wchan: "do_poll",
                stdinKind: "dev_null",
                establishedTcpCount: 0,
                sampledAt: new Date(ts).toISOString(),
                consecutiveZeroGrowth: 0,
              },
            },
          ],
        ]),
      });
    }

    expect(last.healthState).toBe("SILENT_COMPUTING");
    expect(last.rootCause).toBeUndefined();
    expect(last.wslGuest?.verdict).toBe("non_interactive_wait");
  });

  it("T3: pierces 10m grace on confirmed WSL2 n_tty_read deadlock, allows Auto-Escalate, and excludes hypervisor/WSL host binaries from Kill Tree", async () => {
    const baseMs = Date.parse("2026-12-24T10:20:00.000Z");
    const startedAtMs = baseMs - 60_000;
    const linuxCmd = "python3 prompt_wait.py";
    const task = makeTask({
      commandLine: `wsl.exe -d Ubuntu -- ${linuxCmd}`,
      startedAt: new Date(startedAtMs).toISOString(),
      quietDurationMs: 45_000,
    });

    let currentMs = baseMs;
    const osProbe: IOsProcessProbe = {
      mode: "win32_cim",
      supported: true,
      listProcesses: vi.fn(async () => makeWslProcessSnapshot(currentMs, startedAtMs, linuxCmd)),
      listListeningPorts: vi.fn(async () => []),
    };
    const wslGuestProbe: IWslGuestProbe = {
      supported: true,
      sampleDistro: vi.fn(async () =>
        makeGuestSnapshot({
          capturedAtMs: currentMs,
          cmdline: linuxCmd,
          utimeTicks: 100n,
          wchan: "n_tty_read",
          stdinKind: "tty",
          establishedTcpCount: 0,
        }),
      ),
    };
    const coordinator = new OsProbeCoordinator({
      osProbe,
      wslGuestProbe,
      selfPid: 1001,
      nowFn: () => currentMs,
    });

    let lastTask = task;
    for (let i = 0; i < 3; i += 1) {
      currentMs = baseMs + i * 15_000;
      const out = await coordinator.diagnoseSnapshot({
        snapshot: makeSnapshot([task], currentMs),
        hookEvents: [],
        uiPrefs: makePrefs(currentMs, 30_000),
        nowMs: currentMs,
      });
      lastTask = out.snapshot.tasks[0] ?? task;
    }

    expect(lastTask.health?.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(lastTask.health?.rootCause).toBe("STDIN_BLOCKED");
    expect(lastTask.health?.opaqueTimeoutOnly).toBe(false);
    expect(isTaskAutoEscalateEligible(lastTask)).toBe(true);

    const killEligibility = isTaskKillEligible(lastTask);
    expect(killEligibility.eligible).toBe(true);
    expect(killEligibility.targetPids).toEqual([5001]);

    // Guard 1 hard blacklist invariants for hypervisor/WSL host binaries
    expect(CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES.has("vmmem")).toBe(true);
    expect(CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES.has("vmmemwsl")).toBe(true);
    expect(CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES.has("wslservice.exe")).toBe(true);
    expect(isCriticalOrHostProcessName("vmmem")).toBe(true);
    expect(isCriticalOrHostProcessName("vmmemwsl")).toBe(true);
    expect(isCriticalOrHostProcessName("wslservice.exe")).toBe(true);
  });

  it("T4: continues catching true positive interactive prompts and shell syntax errors in log tails", () => {
    const cases: Array<{ hint: string; expectedRootCause: string }> = [
      { hint: "Proceed with overwrite? [y/n]", expectedRootCause: "STDIN_BLOCKED" },
      { hint: "Password:", expectedRootCause: "STDIN_BLOCKED" },
      { hint: "bash: foo: command not found", expectedRootCause: "OPAQUE_PROXY_WAIT" },
    ];

    for (const tc of cases) {
      const fsm = new HealthStateMachine();
      const baseMs = Date.parse("2026-12-24T10:30:00.000Z");
      const task = makeTask({
        commandLine: "wsl.exe -d Ubuntu -- bash -lc run.sh",
        quietDurationMs: 45_000,
      });
      const match = makeMatch(task, { boundaryKind: "wsl_vm" });
      const hints = new Map([[getTaskCompositeId(task), tc.hint]]);

      let last = fsm.evaluateTask(task, match, {
        nowMs: baseMs,
        snapshotCapturedAtMs: baseMs,
        probeMode: "win32_cim",
        probeExecuted: true,
        logTailHintByTaskId: hints,
      });
      for (let i = 1; i <= 2; i += 1) {
        const ts = baseMs + i * 5_000;
        last = fsm.evaluateTask(task, match, {
          nowMs: ts,
          snapshotCapturedAtMs: ts,
          probeMode: "win32_cim",
          probeExecuted: true,
          logTailHintByTaskId: hints,
        });
      }

      expect(last.healthState).toBe("SUSPECTED_DEADLOCK");
      expect(last.opaqueTimeoutOnly).toBe(false);
      expect(last.rootCause).toBe(tc.expectedRootCause);
    }
  });

  it("T5: debounces ZOMBIE_STALE across 2 unmatched samples and defers while session main loop is busy", () => {
    const baseMs = Date.parse("2026-12-24T10:40:00.000Z");
    const taskBusy = makeTask({
      startedAt: new Date(baseMs - 120_000).toISOString(),
      quietDurationMs: 60_000,
      dualSource: {
        fsStatus: "silent",
        lsRunState: "RUN_STATE_RUNNING",
        hasDiscrepancy: false,
      },
    });
    const fsmBusy = new HealthStateMachine();
    const busyCtx = {
      probeMode: "win32_cim" as const,
      probeExecuted: true,
      transcriptUpdatedAtMsByConv: new Map([[taskBusy.conversationId, baseMs - 10_000]]),
    };

    const b1 = fsmBusy.evaluateTask(taskBusy, undefined, {
      ...busyCtx,
      nowMs: baseMs,
      snapshotCapturedAtMs: baseMs,
    });
    const b2 = fsmBusy.evaluateTask(taskBusy, undefined, {
      ...busyCtx,
      nowMs: baseMs + 5_000,
      snapshotCapturedAtMs: baseMs + 5_000,
    });
    expect(b1.healthState).toBe("SILENT_COMPUTING");
    expect(b2.healthState).toBe("SILENT_COMPUTING");
    expect(b2.exitDeliveryPending).toBe(true);
    expect(b2.wakeupNeeded).toBe(false);

    // Idle main loop converges to ZOMBIE_STALE on 2nd unmatched sample
    const taskIdle = makeTask({
      startedAt: new Date(baseMs - 120_000).toISOString(),
      quietDurationMs: 60_000,
      dualSource: {
        fsStatus: "silent",
        lsRunState: "RUN_STATE_IDLE",
        hasDiscrepancy: false,
      },
    });
    const fsmIdle = new HealthStateMachine();
    const i1 = fsmIdle.evaluateTask(taskIdle, undefined, {
      nowMs: baseMs,
      snapshotCapturedAtMs: baseMs,
      probeMode: "win32_cim",
      probeExecuted: true,
    });
    const i2 = fsmIdle.evaluateTask(taskIdle, undefined, {
      nowMs: baseMs + 5_000,
      snapshotCapturedAtMs: baseMs + 5_000,
      probeMode: "win32_cim",
      probeExecuted: true,
    });
    expect(i1.healthState).toBe("SILENT_COMPUTING");
    expect(i2.healthState).toBe("ZOMBIE_STALE");
    expect(i2.rootCause).toBe("PROCESS_EXITED_STALE_STATE");
  });

  it("T6: dynamically raises opaque-boundary timeout via notificationTimeoutSec (capped at 30m) without delaying native Windows deadlocks", () => {
    const baseMs = Date.parse("2026-12-24T10:50:00.000Z");
    const opaqueFsm = new HealthStateMachine();
    const opaqueTask15m = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- long_job.sh",
      notificationTimeoutSec: 1_200, // 20 minutes
      quietDurationMs: 900_000, // 15 minutes
    });
    const opaqueMatch = makeMatch(opaqueTask15m, { boundaryKind: "wsl_vm" });
    for (let i = 0; i < 3; i += 1) {
      const ts = baseMs + i * 5_000;
      const res = opaqueFsm.evaluateTask(opaqueTask15m, opaqueMatch, {
        nowMs: ts,
        snapshotCapturedAtMs: ts,
        probeMode: "win32_cim",
        probeExecuted: true,
      });
      expect(res.healthState).toBe("SILENT_COMPUTING");
    }

    // Reaches 20m -> gentle OPAQUE_PROXY_WAIT
    const opaqueTask20m = { ...opaqueTask15m, quietDurationMs: 1_200_000 };
    const at20m = opaqueFsm.evaluateTask(opaqueTask20m, opaqueMatch, {
      nowMs: baseMs + 15_000,
      snapshotCapturedAtMs: baseMs + 15_000,
      probeMode: "win32_cim",
      probeExecuted: true,
    });
    expect(at20m.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(at20m.opaqueTimeoutOnly).toBe(true);

    // Cap check: 3600s caps at 30m (OPAQUE_BOUNDARY_MAX_TIMEOUT_MS)
    const capFsm = new HealthStateMachine();
    const capTask = makeTask({
      commandLine: "wsl.exe -d Ubuntu -- huge_job.sh",
      notificationTimeoutSec: 3_600,
      quietDurationMs: OPAQUE_BOUNDARY_MAX_TIMEOUT_MS,
    });
    const capMatch = makeMatch(capTask, { boundaryKind: "wsl_vm" });
    let capRes = capFsm.evaluateTask(capTask, capMatch, {
      nowMs: baseMs,
      snapshotCapturedAtMs: baseMs,
      probeMode: "win32_cim",
      probeExecuted: true,
    });
    for (let i = 1; i <= 2; i += 1) {
      const ts = baseMs + i * 5_000;
      capRes = capFsm.evaluateTask(capTask, capMatch, {
        nowMs: ts,
        snapshotCapturedAtMs: ts,
        probeMode: "win32_cim",
        probeExecuted: true,
      });
    }
    expect(capRes.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(capRes.opaqueTimeoutOnly).toBe(true);

    // Native Windows task (boundaryKind: "none") is NOT delayed
    const winFsm = new HealthStateMachine();
    const winTask = makeTask({
      taskKey: "conv-matrix/task-win",
      commandLine: "node.exe stdin_wait.js",
      notificationTimeoutSec: 1_200,
      quietDurationMs: 45_000,
    });
    const winMatch = makeMatch(winTask, { boundaryKind: "none", rootName: "node.exe" });
    let winRes = winFsm.evaluateTask(winTask, winMatch, {
      nowMs: baseMs,
      snapshotCapturedAtMs: baseMs,
      probeMode: "win32_cim",
      probeExecuted: true,
    });
    for (let i = 1; i <= 2; i += 1) {
      const ts = baseMs + i * 5_000;
      winRes = winFsm.evaluateTask(winTask, winMatch, {
        nowMs: ts,
        snapshotCapturedAtMs: ts,
        probeMode: "win32_cim",
        probeExecuted: true,
      });
    }
    expect(winRes.healthState).toBe("SUSPECTED_DEADLOCK");
  });

  it("T7: freezes terminal quietDurationMs (Bug A), protects rootCause via peakHealthState (Bug C), and folds heredoc/here-string fingerprints (Bug D)", async () => {
    const dataDir = await makeTempDir("agy-vitals-v21-ledger-");
    let nowMs = Date.parse("2026-12-24T11:00:00.000Z");
    const ledger = new HistoryLedger({
      dataDir,
      nowFn: () => nowMs,
      flushDebounceMs: 60_000,
    });

    const baseTask = makeTask({
      taskKey: "conv-matrix/task-t7",
      commandLine: "node.exe worker.js",
      startedAt: new Date(nowMs - 120_000).toISOString(),
      status: "silent",
      quietDurationMs: 90_000,
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDIN_BLOCKED",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: new Date(nowMs).toISOString(),
      },
    });
    await ledger.ingestSnapshotTasks([baseTask], nowMs);

    // Terminal transition freezes quietDurationMs/maxQuietDurationMs at completion (Bug A)
    // and protects rootCause via peakHealthState (Bug C).
    nowMs += 30_000;
    await ledger.ingestSnapshotTasks(
      [
        {
          ...baseTask,
          status: "completed",
          quietDurationMs: 90_000,
          health: {
            healthState: "DONE",
            rootCause: "UNKNOWN_SILENT",
            wakeupNeeded: false,
            probeMode: "win32_cim",
            probeConfidence: "high",
            listeningPorts: [],
            consecutiveZeroGrowth: 0,
            evaluatedAt: new Date(nowMs).toISOString(),
          },
        },
      ],
      nowMs,
    );

    // Subsequent post-terminal observation with inflated quietDurationMs must stay frozen
    nowMs += 120_000;
    await ledger.ingestSnapshotTasks(
      [
        {
          ...baseTask,
          status: "completed",
          quietDurationMs: 300_000,
          health: {
            healthState: "DONE",
            rootCause: "UNKNOWN_SILENT",
            wakeupNeeded: false,
            probeMode: "win32_cim",
            probeConfidence: "high",
            listeningPorts: [],
            consecutiveZeroGrowth: 0,
            evaluatedAt: new Date(nowMs).toISOString(),
          },
        },
      ],
      nowMs,
    );
    await ledger.flush();

    const raw = await fs.readFile(path.join(dataDir, "task-history.jsonl"), "utf8");
    const record = JSON.parse(raw.trim()) as {
      quietDurationMs?: number;
      maxQuietDurationMs?: number;
      peakHealthState?: string;
      rootCause?: string;
    };
    expect(record.peakHealthState).toBe("SUSPECTED_DEADLOCK");
    expect(record.rootCause).toBe("STDIN_BLOCKED");
    expect(record.maxQuietDurationMs).toBe(90_000);

    // Bug D: PowerShell here-string and POSIX heredoc bodies fold to stable fingerprints
    const ps1 = normalizeCommandFingerprint("node -e @'\nconsole.log('alpha');\n'@");
    const ps2 = normalizeCommandFingerprint("node -e @'\nconsole.log('beta-12345');\n'@");
    expect(ps1.fingerprint).toBe(ps2.fingerprint);

    const sh1 = normalizeCommandFingerprint("python3 <<'EOF'\nprint('one')\nEOF");
    const sh2 = normalizeCommandFingerprint("python3 <<'EOF'\nprint('two-different')\nEOF");
    expect(sh1.fingerprint).toBe(sh2.fingerprint);
  });
});
