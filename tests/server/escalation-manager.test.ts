import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EscalationManager } from "../../src/server/rescue/index";
import {
  DEFAULT_UI_PREFS,
  ESCALATE_STATE_FILENAME,
  type HealthState,
  normalizeUiPrefs,
  type ProbeConfidence,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
  type UiPrefs,
} from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makePrefs(overrides: Partial<UiPrefs> = {}): UiPrefs {
  return normalizeUiPrefs({
    ...DEFAULT_UI_PREFS,
    autoEscalateEnabled: true,
    ...overrides,
  });
}

function makeTask(
  overrides: Partial<TelemetryTask> & {
    healthState?: HealthState;
    probeConfidence?: ProbeConfidence;
    wakeupNeeded?: boolean;
  } = {},
): TelemetryTask {
  const { healthState, probeConfidence, wakeupNeeded, health, ...rest } = overrides;
  return {
    taskKey: "conv-root/task-1",
    conversationId: "conv-root",
    taskStepIndex: 1,
    title: "Long running command",
    status: "silent",
    logExists: true,
    logBytes: 1024,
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
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: wakeupNeeded ?? true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: probeConfidence ?? "high",
      processTree: {
        rootPid: 1234,
        descendantPids: [],
        orphanPids: [5678],
        totalProcessCount: 2,
        hasOrphanGrandchild: true,
      },
      listeningPorts: [],
      consecutiveZeroGrowth: 3,
      evaluatedAt: "2026-11-28T10:00:00.000Z",
    },
    ...rest,
  };
}

function makeSnapshot(tasks: TelemetryTask[], sessions?: TelemetrySession[]): TelemetrySnapshot {
  const resolvedSessions: TelemetrySession[] = sessions ?? [
    {
      conversationId: "conv-root",
      title: "Root Session",
      lastActivityAt: "2026-11-28T10:00:00.000Z",
      undeliveredCount: 0,
      subagents: [],
      tasks,
    },
  ];
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-28T10:00:00.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T10:00:00.000Z",
    },
    summary: {
      activeSessionCount: resolvedSessions.length,
      totalTaskCount: tasks.length,
      runningTaskCount: 0,
      silentTaskCount: tasks.length,
      discrepancyCount: 0,
      undeliveredCount: 0,
    },
    sessions: resolvedSessions,
    tasks,
  };
}

describe("EscalationManager persistent Auto-Escalate arbiter", () => {
  it("enforces D-14 whitelist (strictly rejecting NEEDS_APPROVAL) and 30s/20s D-15 grace periods", async () => {
    const dataDir = await makeTempDir("agy-vitals-esc-grace-");
    let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
    const mgr = new EscalationManager({ dataDir, nowFn: () => nowMs });
    const prefs = makePrefs();

    const approvalTask = makeTask({
      taskKey: "conv-root/task-approval",
      healthState: "NEEDS_APPROVAL",
      wakeupNeeded: true,
    });
    const deadlockTask = makeTask({
      taskKey: "conv-root/task-deadlock",
      healthState: "SUSPECTED_DEADLOCK",
      probeConfidence: "high",
    });
    const doneWakeupTask = makeTask({
      taskKey: "conv-root/task-done",
      healthState: "DONE",
      probeConfidence: "none",
      wakeupNeeded: true,
    });

    const snap = makeSnapshot([approvalTask, deadlockTask, doneWakeupTask]);

    // T=0: first sighting starts grace timers -> 0 ready
    const t0 = await mgr.evaluateSnapshot(snap, prefs, nowMs);
    expect(t0.readyCandidates).toHaveLength(0);

    // T+20s: DONE wakeup (20s grace) becomes ready; deadlock (30s grace) still waiting; NEEDS_APPROVAL never eligible
    nowMs += 20_000;
    const t20 = await mgr.evaluateSnapshot(snap, prefs, nowMs);
    expect(t20.readyCandidates.map((c) => c.taskKey)).toEqual(["conv-root/task-done"]);

    // T+30s: deadlock becomes ready and sorts above terminal wakeup (severity 3 > 1)
    nowMs += 10_000;
    const t30 = await mgr.evaluateSnapshot(snap, prefs, nowMs);
    expect(t30.readyCandidates.map((c) => c.taskKey)).toEqual([
      "conv-root/task-deadlock",
      "conv-root/task-done",
    ]);
    expect(t30.readyCandidates.some((c) => c.taskKey === "conv-root/task-approval")).toBe(false);

    // Disabled toggle returns 0 ready candidates immediately
    const disabledState = await mgr.evaluateSnapshot(
      snap,
      makePrefs({ autoEscalateEnabled: false }),
      nowMs,
    );
    expect(disabledState.enabled).toBe(false);
    expect(disabledState.readyCandidates).toHaveLength(0);
  });

  it("prevents 2.5s poll loop re-firing via incidentFingerprint when cooldown/cap are set to 0, while allowing new incidents immediately", async () => {
    const dataDir = await makeTempDir("agy-vitals-esc-zero-");
    let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
    const mgr = new EscalationManager({ dataDir, nowFn: () => nowMs });
    const zeroPrefs = makePrefs({
      autoEscalateTaskCooldownMs: 0,
      autoEscalateSessionCooldownMs: 0,
      autoEscalateMaxPerSession: 0,
    });

    const task = makeTask({ logBytes: 1024 });
    await mgr.evaluateSnapshot(makeSnapshot([task]), zeroPrefs, nowMs);
    nowMs += 31_000;
    const ready1 = await mgr.evaluateSnapshot(makeSnapshot([task]), zeroPrefs, nowMs);
    expect(ready1.readyCandidates).toHaveLength(1);

    const candidate = ready1.readyCandidates[0];
    const recorded = await mgr.recordEscalation(
      {
        taskKey: candidate.taskKey,
        conversationId: candidate.conversationId,
        rootSessionId: candidate.rootSessionId,
        incidentFingerprint: candidate.incidentFingerprint,
        severityLevel: candidate.severityLevel,
        outcome: "sent",
      },
      zeroPrefs,
      nowMs,
    );
    expect(recorded.sessionSummary.escalationCount).toBe(1);
    expect(recorded.sessionSummary.circuitBreakerTripped).toBe(false);

    // Next 2.5s poll with identical snapshot -> deduped by incidentFingerprint!
    nowMs += 2_500;
    const samePoll = await mgr.evaluateSnapshot(makeSnapshot([task]), zeroPrefs, nowMs);
    expect(samePoll.readyCandidates).toHaveLength(0);

    // New incident fingerprint (log grew then stalled again) -> immediately allowed with 0 cooldown!
    const changedTask = makeTask({ logBytes: 4096 });
    const changedPoll = await mgr.evaluateSnapshot(makeSnapshot([changedTask]), zeroPrefs, nowMs);
    expect(changedPoll.readyCandidates).toHaveLength(1);
  });

  it("aggregates subagents under root session cap, supports cancel suppression without burning cap, allows severity escalation to break task cooldown, and persists across reload/reset", async () => {
    const dataDir = await makeTempDir("agy-vitals-esc-persist-");
    let nowMs = Date.parse("2026-11-28T10:00:00.000Z");
    const prefs = makePrefs({
      autoEscalateTaskCooldownMs: 600_000,
      autoEscalateSessionCooldownMs: 0,
      autoEscalateMaxPerSession: 2,
    });

    const rootSession: TelemetrySession = {
      conversationId: "root-1",
      title: "Main",
      lastActivityAt: "2026-11-28T10:00:00.000Z",
      undeliveredCount: 0,
      subagents: [
        {
          conversationId: "sub-1",
          typeName: "worker",
          role: "Worker",
          state: "SUBAGENT_STATE_ALIVE",
          workspaceUris: [],
        },
      ],
      tasks: [],
    };
    const subSession: TelemetrySession = {
      conversationId: "sub-1",
      parentConversationId: "root-1",
      rootConversationId: "root-1",
      title: "Worker",
      lastActivityAt: "2026-11-28T10:00:00.000Z",
      undeliveredCount: 0,
      subagents: [],
      tasks: [],
    };

    const subTask = makeTask({
      taskKey: "sub-1/task-2",
      conversationId: "sub-1",
      parentConversationId: "root-1",
      healthState: "ZOMBIE_STALE",
      probeConfidence: "none",
    });

    const mgr1 = new EscalationManager({ dataDir, nowFn: () => nowMs });
    await mgr1.evaluateSnapshot(makeSnapshot([subTask], [rootSession, subSession]), prefs, nowMs);
    nowMs += 31_000;
    const ready = await mgr1.evaluateSnapshot(
      makeSnapshot([subTask], [rootSession, subSession]),
      prefs,
      nowMs,
    );
    expect(ready.readyCandidates).toHaveLength(1);
    expect(ready.readyCandidates[0].rootSessionId).toBe("root-1");

    // Cancel suppresses same fingerprint without burning cap (count stays 0)
    const cancelRes = await mgr1.recordEscalation(
      {
        taskKey: subTask.taskKey,
        conversationId: subTask.conversationId,
        rootSessionId: "root-1",
        incidentFingerprint: ready.readyCandidates[0].incidentFingerprint,
        severityLevel: 2,
        outcome: "cancelled",
      },
      prefs,
      nowMs,
    );
    expect(cancelRes.sessionSummary.escalationCount).toBe(0);

    const afterCancel = await mgr1.evaluateSnapshot(
      makeSnapshot([subTask], [rootSession, subSession]),
      prefs,
      nowMs + 5_000,
    );
    expect(afterCancel.readyCandidates).toHaveLength(0);

    // Send 1st escalation on a root task (severity 2 -> ZOMBIE_STALE)
    const rootTaskZombie = makeTask({
      taskKey: "root-1/task-9",
      conversationId: "root-1",
      healthState: "ZOMBIE_STALE",
      probeConfidence: "none",
    });
    await mgr1.evaluateSnapshot(
      makeSnapshot([rootTaskZombie], [rootSession, subSession]),
      prefs,
      nowMs,
    );
    nowMs += 31_000;
    const readyZombie = await mgr1.evaluateSnapshot(
      makeSnapshot([rootTaskZombie], [rootSession, subSession]),
      prefs,
      nowMs,
    );
    await mgr1.recordEscalation(
      {
        taskKey: rootTaskZombie.taskKey,
        conversationId: "root-1",
        rootSessionId: "root-1",
        incidentFingerprint: readyZombie.readyCandidates[0].incidentFingerprint,
        severityLevel: 2,
        outcome: "sent",
      },
      prefs,
      nowMs,
    );

    // Same task worsens from ZOMBIE_STALE (2) -> SUSPECTED_DEADLOCK (3) during 10m task cooldown -> allowed!
    const rootTaskDeadlock = makeTask({
      taskKey: "root-1/task-9",
      conversationId: "root-1",
      healthState: "SUSPECTED_DEADLOCK",
      probeConfidence: "high",
    });
    nowMs += 5_000;
    const worsened = await mgr1.evaluateSnapshot(
      makeSnapshot([rootTaskDeadlock], [rootSession, subSession]),
      prefs,
      nowMs,
    );
    expect(worsened.readyCandidates).toHaveLength(1);
    expect(worsened.readyCandidates[0].severityLevel).toBe(3);

    // Record 2nd sent escalation -> hits maxPerSession = 2 -> circuitBreakerTripped === true
    const hitCap = await mgr1.recordEscalation(
      {
        taskKey: rootTaskDeadlock.taskKey,
        conversationId: "root-1",
        rootSessionId: "root-1",
        incidentFingerprint: worsened.readyCandidates[0].incidentFingerprint,
        severityLevel: 3,
        outcome: "sent",
      },
      prefs,
      nowMs,
    );
    expect(hitCap.sessionSummary.escalationCount).toBe(2);
    expect(hitCap.sessionSummary.circuitBreakerTripped).toBe(true);

    // Reload from disk in a fresh EscalationManager instance
    const rawDisk = await fs.readFile(path.join(dataDir, ESCALATE_STATE_FILENAME), "utf8");
    expect(JSON.parse(rawDisk).schemaVersion).toBe(1);

    const mgr2 = new EscalationManager({ dataDir, nowFn: () => nowMs });
    const reloaded = await mgr2.evaluateSnapshot(
      makeSnapshot([rootTaskDeadlock], [rootSession, subSession]),
      prefs,
      nowMs,
    );
    expect(reloaded.sessions["root-1"]?.circuitBreakerTripped).toBe(true);
    expect(reloaded.readyCandidates).toHaveLength(0);

    // Reset circuit breaker clears count & suppression
    const resetRes = await mgr2.resetEscalation("root-1", nowMs);
    expect(resetRes.ok).toBe(true);
    expect(resetRes.clearedSessions).toEqual(["root-1"]);

    const afterReset = await mgr2.evaluateSnapshot(
      makeSnapshot([subTask], [rootSession, subSession]),
      prefs,
      nowMs,
    );
    expect(afterReset.sessions["root-1"]?.escalationCount).toBe(0);
    expect(afterReset.sessions["root-1"]?.circuitBreakerTripped).toBe(false);
  });

  it("blocks Auto-Escalate for pure opaque-boundary timeouts while allowing strong log-tail deadlocks", async () => {
    const dataDir = await makeTempDir("agy-vitals-esc-opaque-");
    let nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const prefs = makePrefs({ autoEscalateEnabled: true });
    const mgr = new EscalationManager({ dataDir, nowFn: () => nowMs });

    const opaqueTimeoutTask = makeTask({
      taskKey: "conv-root/task-opaque-timeout",
      healthState: "SUSPECTED_DEADLOCK",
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
        evaluatedAt: new Date(nowMs).toISOString(),
      },
    });
    const strongPiercedTask = makeTask({
      taskKey: "conv-root/task-2118",
      healthState: "SUSPECTED_DEADLOCK",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "OPAQUE_PROXY_WAIT",
        boundaryKind: "wsl_vm",
        opaqueTimeoutOnly: false,
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: new Date(nowMs).toISOString(),
      },
    });

    await mgr.evaluateSnapshot(makeSnapshot([opaqueTimeoutTask, strongPiercedTask]), prefs, nowMs);
    nowMs += 31_000;
    const ready = await mgr.evaluateSnapshot(
      makeSnapshot([opaqueTimeoutTask, strongPiercedTask]),
      prefs,
      nowMs,
    );
    expect(ready.readyCandidates.map((c) => c.taskKey)).toEqual(["conv-root/task-2118"]);
  });
});
