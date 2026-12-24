import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALERT_COOLDOWN_MS,
  ALERT_STATE_FILENAME,
  ALERT_STATE_MAX_ENTRIES,
  type AlertReadState,
  type AlertReadStateEntry,
  ANALYTICS_META_FILENAME,
  ANALYTICS_SCOPES,
  ANALYTICS_TIME_WINDOWS,
  ANALYTICS_TOP_LIMIT_DEFAULT,
  ANALYTICS_TOP_LIMIT_INLINE,
  type AnalyticsMetaState,
  type BridgeEvent,
  CIM_PROBE_MAX_BUFFER_BYTES,
  CIM_PROBE_TIMEOUT_MS,
  DEADLOCK_CONSECUTIVE_ZERO_SAMPLES,
  DEFAULT_UI_PREFS,
  type GovernanceBlockHistoryRecord,
  HEALTH_FILTER_KEYS,
  HEALTH_STATES,
  type HealthFilterKey,
  type HealthSnapshot,
  type HealthStateCounts,
  type HealthUnreadAlert,
  type HistoryLedgerEntry,
  INLINE_DRAWER_MAX_HEIGHT_PX,
  INLINE_DRAWER_TIGHT_MAX_HEIGHT_PX,
  INLINE_VISIBLE_TASK_LIMIT,
  isAlertReadState,
  isAlertReadStateEntry,
  isAnalyticsMetaState,
  isAnalyticsScope,
  isAnalyticsTimeWindow,
  isBridgeEvent,
  isGovernanceBlockHistoryRecord,
  isHealthFilterKey,
  isHealthRootCause,
  isHealthSnapshot,
  isHealthState,
  isHealthStateCounts,
  isHealthUnreadAlert,
  isHistoryLedgerEntry,
  isListeningPortInfo,
  isModelDiagnosticsResult,
  isOpaqueBoundaryKind,
  isProbeConfidence,
  isProbeMode,
  isProcessTreeDigest,
  isStopGuardState,
  isTaskAutoEscalateEligible,
  isTaskHealthDiagnostics,
  isTaskHistoryRecord,
  isTaskKillEligible,
  isTaskKind,
  isTelemetrySnapshot,
  isUiPrefs,
  isWakeupReason,
  isWslGuestDiagnostics,
  LINEAGE_MAX_INDENT_DEPTH,
  type ListeningPortInfo,
  LOG_TAIL_HINT_CHUNK_BYTES,
  LOG_TAIL_HINT_MAX_TASKS,
  MAX_ANALYTICS_PAYLOAD_BYTES,
  MAX_DENY_REASON_CHARS,
  MAX_RULES_AGENTS_BYTES,
  MCP_TOOL_NAMES,
  NET_PORT_PROBE_COOLDOWN_MS,
  NET_PORT_PROBE_TIMEOUT_MS,
  normalizeHealthFilterKey,
  normalizeUiPrefs,
  OPAQUE_BOUNDARY_DEADLOCK_MS,
  OPAQUE_BOUNDARY_MAX_TIMEOUT_MS,
  ORPHAN_CREATION_EARLY_TOLERANCE_MS,
  ORPHAN_CREATION_MAX_LAG_MS,
  OS_PROBE_COOLDOWN_MS,
  PID_TIME_WINDOW_MS,
  PRE_TOOL_ALLOW_MARKER,
  type ProcessTreeDigest,
  STARTUP_GRACE_MS,
  STOP_GUARD_DEDUPE_TTL_MS,
  STOP_GUARD_MAX_ENTRIES,
  STOP_GUARD_STATE_FILENAME,
  type StopGuardState,
  TASK_HISTORY_FILENAME,
  TASK_HISTORY_FLUSH_DEBOUNCE_MS,
  TASK_HISTORY_MAX_BYTES,
  TASK_HISTORY_MAX_RECORDS,
  TASK_HISTORY_ROTATE_KEEP_RECORDS,
  type TaskHealthDiagnostics,
  type TaskHistoryRecord,
  TERMINAL_VISIBLE_LIMIT,
  type TelemetrySnapshot,
  UI_PREFS_LIMITS,
  UI_PREFS_PRESETS,
  type UiPrefs,
  validateUiPrefsPatch,
  WSL_GUEST_CONSECUTIVE_ZERO_SAMPLES,
  WSL_GUEST_COOLDOWN_MS,
  WSL_GUEST_DISTRO_TTL_MS,
  WSL_GUEST_MAX_BUFFER_BYTES,
  WSL_GUEST_MAX_CMDLINE_BYTES,
  WSL_GUEST_MAX_COMM_CHARS,
  WSL_GUEST_MAX_SCAN_PIDS,
  WSL_GUEST_TIMEOUT_MS,
  type WslGuestDiagnostics,
  type WslGuestProbeStatus,
  ZOMBIE_CONSECUTIVE_UNMATCHED_SAMPLES,
  ZOMBIE_SESSION_ACTIVITY_GRACE_MS,
} from "../../src/shared/index";

function makeBaseLsConnection() {
  return {
    mode: "fs_only" as const,
    degradedReason: "missing_env" as const,
    lastAttemptAt: "2026-11-27T08:00:00Z",
  };
}

function makePhase2Task() {
  return {
    taskKey: "conv-1/task-5",
    conversationId: "conv-1",
    taskStepIndex: 5,
    title: "npm test",
    status: "silent" as const,
    logExists: true,
    logBytes: 2048,
    quietDurationMs: 22_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING" as const,
      fsStatus: "silent" as const,
      hasDiscrepancy: false,
    },
  };
}

describe("Phase 3 shared health constants and 7-literal HEALTH_STATES", () => {
  it("freezes Spike-calibrated probe cooldowns, timeouts, debounce counts, and 7 HealthState literals", () => {
    expect(HEALTH_STATES).toEqual([
      "ACTIVE",
      "SILENT_COMPUTING",
      "NEEDS_APPROVAL",
      "SUSPECTED_DEADLOCK",
      "ZOMBIE_STALE",
      "DONE",
      "FAILED",
    ]);
    expect(HEALTH_STATES).toHaveLength(7);

    expect(OS_PROBE_COOLDOWN_MS).toBe(5_000);
    expect(CIM_PROBE_TIMEOUT_MS).toBe(6_000);
    expect(CIM_PROBE_MAX_BUFFER_BYTES).toBe(16 * 1024 * 1024);
    expect(NET_PORT_PROBE_COOLDOWN_MS).toBe(20_000);
    expect(NET_PORT_PROBE_TIMEOUT_MS).toBe(12_000);
    expect(STARTUP_GRACE_MS).toBe(5_000);
    expect(DEADLOCK_CONSECUTIVE_ZERO_SAMPLES).toBe(2);
    expect(PID_TIME_WINDOW_MS).toBe(10_000);
    expect(ORPHAN_CREATION_EARLY_TOLERANCE_MS).toBe(2_000);
    expect(ORPHAN_CREATION_MAX_LAG_MS).toBe(60_000);
  });
});

describe("Phase 2 backward compatibility of TelemetrySnapshot and HealthSnapshot", () => {
  it("accepts schemaVersion 1 Phase 2 payloads without any Phase 3 optional fields", () => {
    const legacyTask = makePhase2Task();
    const legacyTelemetry: TelemetrySnapshot = {
      schemaVersion: 1,
      generatedAt: "2026-11-27T08:00:00Z",
      windowHours: 24,
      maxSessions: 20,
      conversationStatus: makeBaseLsConnection(),
      summary: {
        activeSessionCount: 1,
        totalTaskCount: 1,
        runningTaskCount: 0,
        silentTaskCount: 1,
        discrepancyCount: 0,
        undeliveredCount: 0,
      },
      sessions: [
        {
          conversationId: "conv-1",
          lsRunState: "RUN_STATE_RUNNING",
          lastActivityAt: "2026-11-27T08:00:00Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [legacyTask],
        },
      ],
      tasks: [legacyTask],
    };

    const legacyHealthSnap: HealthSnapshot = {
      schemaVersion: 1,
      revision: 3,
      generatedAt: "2026-11-27T08:00:00Z",
      lsConnection: makeBaseLsConnection(),
      activeSessionCount: 1,
      runningTaskCount: 1,
      discrepancyCount: 0,
      tasks: [
        {
          taskKey: "conv-1/task-5",
          conversationId: "conv-1",
          status: "silent",
          logBytes: 2048,
          undeliveredCount: 0,
        },
      ],
    };

    expect(isTelemetrySnapshot(legacyTelemetry)).toBe(true);
    expect(isHealthSnapshot(legacyHealthSnap)).toBe(true);
  });
});

describe("Phase 3 health diagnostics runtime type guards", () => {
  it("validates complete Phase 3 TelemetrySnapshot, HealthSnapshot, and all sub-DTO guards", () => {
    const ports: ListeningPortInfo[] = [
      {
        localAddress: "127.0.0.1",
        localPort: 3765,
        owningProcess: 53236,
        state: "Listen",
      },
    ];
    const processTree: ProcessTreeDigest = {
      rootPid: 53236,
      rootName: "node.exe",
      rootCreationDateIso: "2026-11-27T07:57:30.0820000Z",
      rootCommandLineRedacted: "node C:\\Users\\<USER>\\app\\server.js",
      descendantPids: [],
      orphanPids: [53236],
      totalProcessCount: 1,
      hasOrphanGrandchild: true,
      cpuDelta100ns: "18446744073709551610",
      ioTransferDeltaBytes: "0",
      otherTransferDeltaBytes: "0",
      otherOperationDelta: "0",
    };
    const health: TaskHealthDiagnostics = {
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      probeExempt: false,
      processTree,
      listeningPorts: ports,
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-11-27T08:01:00Z",
      summary: "Orphan grandchild PID 53236 holding pipe/port 3765",
    };
    const healthCounts: HealthStateCounts = {
      ACTIVE: 0,
      SILENT_COMPUTING: 0,
      NEEDS_APPROVAL: 0,
      SUSPECTED_DEADLOCK: 1,
      ZOMBIE_STALE: 0,
      DONE: 0,
      FAILED: 0,
    };
    const alert: HealthUnreadAlert = {
      id: "conv-1/task-5:SUSPECTED_DEADLOCK:GRANDCHILD_HANDLE_LEAK",
      taskKey: "conv-1/task-5",
      conversationId: "conv-1",
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupReason: "deadlock_detected",
      listeningPorts: [3765],
      summary: "Orphan grandchild PID 53236 holding pipe/port 3765",
      detectedAt: "2026-11-27T08:01:00Z",
    };

    const task = {
      ...makePhase2Task(),
      taskKind: "shell" as const,
      health,
    };
    const telemetry: TelemetrySnapshot = {
      schemaVersion: 1,
      generatedAt: "2026-11-27T08:01:00Z",
      windowHours: 24,
      maxSessions: 20,
      conversationStatus: makeBaseLsConnection(),
      summary: {
        activeSessionCount: 1,
        totalTaskCount: 1,
        runningTaskCount: 0,
        silentTaskCount: 1,
        discrepancyCount: 0,
        undeliveredCount: 0,
        healthCounts,
        wakeupNeededCount: 1,
        probeMode: "win32_cim",
      },
      sessions: [
        {
          conversationId: "conv-1",
          lsRunState: "RUN_STATE_RUNNING",
          lastActivityAt: "2026-11-27T08:01:00Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [task],
        },
      ],
      tasks: [task],
    };

    const healthSnap: HealthSnapshot = {
      schemaVersion: 1,
      revision: 4,
      generatedAt: "2026-11-27T08:01:00Z",
      lsConnection: makeBaseLsConnection(),
      activeSessionCount: 1,
      runningTaskCount: 1,
      discrepancyCount: 0,
      probeMode: "win32_cim",
      healthCounts,
      wakeupNeededCount: 1,
      unreadAlerts: [alert],
      tasks: [
        {
          taskKey: "conv-1/task-5",
          conversationId: "conv-1",
          status: "silent",
          logBytes: 2048,
          undeliveredCount: 0,
          healthState: "SUSPECTED_DEADLOCK",
          rootCause: "GRANDCHILD_HANDLE_LEAK",
          wakeupNeeded: true,
          wakeupReason: "deadlock_detected",
          probeConfidence: "high",
          listeningPorts: ports,
          rootPid: 53236,
          orphanPids: [53236],
        },
      ],
    };

    expect(isTaskKind("shell")).toBe(true);
    expect(isTaskKind("schedule")).toBe(true);
    expect(isTaskKind("unknown")).toBe(true);
    expect(isHealthState("SILENT_COMPUTING")).toBe(true);
    expect(isHealthRootCause("STDOUT_BUFFERING")).toBe(true);
    expect(isWakeupReason("ls_running_fs_terminal")).toBe(true);
    expect(isProbeConfidence("medium")).toBe(true);
    expect(isProbeMode("noop_fallback")).toBe(true);
    expect(isListeningPortInfo(ports[0])).toBe(true);
    expect(isProcessTreeDigest(processTree)).toBe(true);
    expect(isTaskHealthDiagnostics(health)).toBe(true);
    expect(isHealthStateCounts(healthCounts)).toBe(true);
    expect(isHealthUnreadAlert(alert)).toBe(true);
    expect(isTelemetrySnapshot(telemetry)).toBe(true);
    expect(isHealthSnapshot(healthSnap)).toBe(true);
  });

  it("strictly rejects invalid health states, negative/out-of-range ports, NaN counts, and invalid literals", () => {
    expect(isTaskKind("cron")).toBe(false);
    expect(isHealthState("RUNNING")).toBe(false);
    expect(isHealthState("DONE_OR_FAILED")).toBe(false);
    expect(isHealthRootCause("UNKNOWN_CAUSE")).toBe(false);
    expect(isWakeupReason("timeout")).toBe(false);
    expect(isProbeConfidence("certain")).toBe(false);
    expect(isProbeMode("wmic")).toBe(false);

    expect(
      isListeningPortInfo({
        localAddress: "127.0.0.1",
        localPort: -1,
        owningProcess: 1234,
        state: "Listen",
      }),
    ).toBe(false);
    expect(
      isListeningPortInfo({
        localAddress: "127.0.0.1",
        localPort: 70_000,
        owningProcess: 1234,
        state: "Listen",
      }),
    ).toBe(false);
    expect(
      isListeningPortInfo({
        localAddress: "127.0.0.1",
        localPort: 8080,
        owningProcess: 0,
        state: "Listen",
      }),
    ).toBe(false);

    expect(
      isProcessTreeDigest({
        rootPid: -5,
        descendantPids: [],
        orphanPids: [],
        totalProcessCount: 0,
        hasOrphanGrandchild: false,
      }),
    ).toBe(false);
    expect(
      isProcessTreeDigest({
        descendantPids: [],
        orphanPids: [],
        totalProcessCount: 1,
        hasOrphanGrandchild: false,
        cpuDelta100ns: "-10",
      }),
    ).toBe(false);

    expect(
      isTaskHealthDiagnostics({
        healthState: "SUSPECTED_DEADLOCK",
        wakeupNeeded: true,
        probeMode: "win32_cim",
        probeConfidence: "invalid_conf",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-27T08:01:00Z",
      }),
    ).toBe(false);
    expect(
      isTaskHealthDiagnostics({
        healthState: "SILENT_COMPUTING",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: Number.NaN,
        evaluatedAt: "2026-11-27T08:01:00Z",
      }),
    ).toBe(false);

    expect(
      isHealthStateCounts({
        ACTIVE: 1,
        SILENT_COMPUTING: 0,
        NEEDS_APPROVAL: 0,
        SUSPECTED_DEADLOCK: 0,
        ZOMBIE_STALE: 0,
        DONE: 0,
        FAILED: Number.NaN,
      }),
    ).toBe(false);
    expect(
      isHealthStateCounts({
        ACTIVE: 1,
        SILENT_COMPUTING: 0,
      }),
    ).toBe(false);

    expect(
      isHealthUnreadAlert({
        id: "alert-1",
        taskKey: "conv-1/task-5",
        conversationId: "conv-1",
        healthState: "ZOMBIE_STALE",
        listeningPorts: [0],
        summary: "stale",
        detectedAt: "2026-11-27T08:01:00Z",
      }),
    ).toBe(false);

    expect(
      isHealthSnapshot({
        schemaVersion: 1,
        revision: 1,
        generatedAt: "2026-11-27T08:01:00Z",
        lsConnection: makeBaseLsConnection(),
        activeSessionCount: 1,
        runningTaskCount: 1,
        discrepancyCount: 0,
        wakeupNeededCount: -1,
        tasks: [],
      }),
    ).toBe(false);
  });
});

describe("src/shared isomorphic purity and JSON BigInt-safe DTO serialization", () => {
  it("has zero node:* imports and zero third-party runtime dependencies across all src/shared/ files", async () => {
    const sharedDir = path.resolve(process.cwd(), "src/shared");
    const entries = await fs.readdir(sharedDir, { withFileTypes: true });
    const tsFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".ts"));
    expect(tsFiles.length).toBeGreaterThanOrEqual(4);

    const importRe = /^\s*import\s+(?:type\s+)?(?:[^"']+from\s+)?["']([^"']+)["']/gm;
    for (const file of tsFiles) {
      const content = await fs.readFile(path.join(sharedDir, file.name), "utf8");
      const specifiers = [...content.matchAll(importRe)].map((m) => m[1]);
      for (const spec of specifiers) {
        expect(spec.startsWith("node:")).toBe(false);
        expect(spec.startsWith("./") || spec.startsWith("../")).toBe(true);
      }
    }
  });

  it("serializes and round-trips Phase 3 JSON DTOs with stringified uint64 counters cleanly", () => {
    const digest: ProcessTreeDigest = {
      rootPid: 43384,
      rootName: "powershell.exe",
      descendantPids: [53568],
      orphanPids: [],
      totalProcessCount: 2,
      hasOrphanGrandchild: false,
      cpuDelta100ns: "18446744073709551615",
      ioTransferDeltaBytes: "4096",
      otherTransferDeltaBytes: "512",
      otherOperationDelta: "45",
    };
    const serialized = JSON.stringify(digest);
    const parsed: unknown = JSON.parse(serialized);
    expect(isProcessTreeDigest(parsed)).toBe(true);
  });
});

describe("Phase 4 governance constants, backward-compatible extensions, and state guards", () => {
  it("freezes Phase 4 governance filenames, cooldown windows, capacity caps, and DEFAULT_UI_PREFS", () => {
    expect(ALERT_STATE_FILENAME).toBe("alert-state.json");
    expect(STOP_GUARD_STATE_FILENAME).toBe("stop-guard-state.json");
    expect(ALERT_COOLDOWN_MS).toBe(300_000);
    expect(ALERT_STATE_MAX_ENTRIES).toBe(200);
    expect(STOP_GUARD_DEDUPE_TTL_MS).toBe(300_000);
    expect(STOP_GUARD_MAX_ENTRIES).toBe(100);
    expect(MAX_RULES_AGENTS_BYTES).toBe(3_072);
    expect(MAX_DENY_REASON_CHARS).toBe(400);
    expect(PRE_TOOL_ALLOW_MARKER).toBe("# agy-vitals:allow");
    expect(DEFAULT_UI_PREFS.governanceStrictPreToolUse).toBe(true);
  });

  it("validates Phase 4 BridgeEvent extensions while preserving 100% Phase 2 JSONL compatibility", () => {
    const legacyEvent: BridgeEvent = {
      schemaVersion: 1,
      ts: "2026-11-27T01:00:00Z",
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      stepIdx: 2,
      toolCallId: "tc-2",
      toolName: "run_command",
      commandPreview: "echo hi",
      decision: "allow",
    };
    expect(isBridgeEvent(legacyEvent)).toBe(true);

    expect(
      isBridgeEvent({
        ...legacyEvent,
        decision: "rewritten",
        exitCode: 0,
        durationMs: 12.5,
      }),
    ).toBe(true);
    expect(
      isBridgeEvent({
        ...legacyEvent,
        hookEventName: "PostToolUse",
        decision: "bypassed",
        exitCode: -1,
        durationMs: 0,
      }),
    ).toBe(true);
    expect(
      isBridgeEvent({
        ...legacyEvent,
        hookEventName: "PostToolUse",
        exitCode: 137,
        durationMs: 420,
      }),
    ).toBe(true);

    expect(isBridgeEvent({ ...legacyEvent, decision: "continue" })).toBe(false);
    expect(isBridgeEvent({ ...legacyEvent, exitCode: 1.5 })).toBe(false);
    expect(isBridgeEvent({ ...legacyEvent, exitCode: Number.NaN })).toBe(false);
    expect(isBridgeEvent({ ...legacyEvent, durationMs: -1 })).toBe(false);
    expect(isBridgeEvent({ ...legacyEvent, durationMs: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it("validates UiPrefs, HealthUnreadAlert, and HealthSnapshotTaskDigest optional Phase 4 fields", () => {
    const legacyPrefs = {
      schemaVersion: 1,
      updatedAt: "2026-11-27T08:00:00Z",
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      autoFollowDefault: true,
      wrapLinesDefault: true,
      autoEscalateEnabled: false,
    };
    expect(isUiPrefs(legacyPrefs)).toBe(true);

    const strictTruePrefs: UiPrefs = {
      ...legacyPrefs,
      schemaVersion: 1,
      governanceStrictPreToolUse: true,
    };
    const strictFalsePrefs: UiPrefs = {
      ...legacyPrefs,
      schemaVersion: 1,
      governanceStrictPreToolUse: false,
    };
    expect(isUiPrefs(strictTruePrefs)).toBe(true);
    expect(isUiPrefs(strictFalsePrefs)).toBe(true);
    expect(isUiPrefs({ ...legacyPrefs, governanceStrictPreToolUse: "yes" })).toBe(false);

    const alertWithParent: HealthUnreadAlert = {
      id: "conv-child/task-1:SUSPECTED_DEADLOCK:STDIN_BLOCKED",
      taskKey: "conv-child/task-1",
      conversationId: "conv-child",
      parentConversationId: "conv-parent",
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "STDIN_BLOCKED",
      wakeupReason: "deadlock_detected",
      summary: "Child task blocked on stdin",
      detectedAt: "2026-11-28T06:00:00Z",
    };
    expect(isHealthUnreadAlert(alertWithParent)).toBe(true);
    expect(isHealthUnreadAlert({ ...alertWithParent, parentConversationId: undefined })).toBe(true);
    expect(isHealthUnreadAlert({ ...alertWithParent, parentConversationId: 123 })).toBe(false);

    const snapWithParent: HealthSnapshot = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: "2026-11-28T06:00:00Z",
      lsConnection: makeBaseLsConnection(),
      activeSessionCount: 1,
      runningTaskCount: 0,
      discrepancyCount: 0,
      unreadAlerts: [alertWithParent],
      tasks: [
        {
          taskKey: "conv-child/task-1",
          conversationId: "conv-child",
          parentConversationId: "conv-parent",
          status: "silent",
          logBytes: 1024,
          undeliveredCount: 0,
          healthState: "SUSPECTED_DEADLOCK",
        },
      ],
    };
    expect(isHealthSnapshot(snapWithParent)).toBe(true);
    expect(
      isHealthSnapshot({
        ...snapWithParent,
        tasks: [{ ...snapWithParent.tasks[0], parentConversationId: 99 }],
      }),
    ).toBe(false);
  });

  it("validates AlertReadStateEntry, AlertReadState, and StopGuardState runtime type guards", () => {
    const entry: AlertReadStateEntry = {
      lastShownAtMs: 1_764_300_000_000,
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupReason: "deadlock_detected",
      showCount: 1,
    };
    expect(isAlertReadStateEntry(entry)).toBe(true);
    expect(isAlertReadStateEntry({ ...entry, showCount: -1 })).toBe(false);
    expect(isAlertReadStateEntry({ ...entry, showCount: 1.5 })).toBe(false);
    expect(isAlertReadStateEntry({ ...entry, lastShownAtMs: -1 })).toBe(false);
    expect(isAlertReadStateEntry({ ...entry, healthState: "BOGUS" })).toBe(false);

    const alertState: AlertReadState = {
      schemaVersion: 1,
      updatedAt: "2026-11-28T06:00:00Z",
      entries: {
        "conv-1::conv-1/task-1:SUSPECTED_DEADLOCK:GRANDCHILD_HANDLE_LEAK": entry,
      },
    };
    expect(isAlertReadState(alertState)).toBe(true);
    expect(isAlertReadState({ ...alertState, schemaVersion: 2 })).toBe(false);
    expect(isAlertReadState({ ...alertState, entries: [] })).toBe(false);
    expect(
      isAlertReadState({ ...alertState, entries: { bad: { ...entry, showCount: "1" } } }),
    ).toBe(false);

    const stopGuardState: StopGuardState = {
      schemaVersion: 1,
      updatedAt: "2026-11-28T06:00:00Z",
      entries: {
        "conv-1::5::NO_TOOL_CALL": {
          recordedAtMs: 1_764_300_000_000,
          executionNum: 5,
          terminationReason: "NO_TOOL_CALL",
        },
      },
    };
    expect(isStopGuardState(stopGuardState)).toBe(true);
    expect(isStopGuardState({ ...stopGuardState, schemaVersion: 2 })).toBe(false);
    expect(
      isStopGuardState({
        ...stopGuardState,
        entries: {
          bad: {
            recordedAtMs: -5,
            terminationReason: "NO_TOOL_CALL",
          },
        },
      }),
    ).toBe(false);
    expect(
      isStopGuardState({
        ...stopGuardState,
        entries: {
          bad: {
            recordedAtMs: 1000,
            terminationReason: "",
          },
        },
      }),
    ).toBe(false);
  });
});

describe("Phase 5 shared UI-prefs contracts, normalization, validation, and session approval", () => {
  it("freezes Phase 5 filter keys, preference bounds, presets, layout limits, and MCP tool names", () => {
    expect(HEALTH_FILTER_KEYS).toEqual([
      "all",
      "alerts",
      "ACTIVE",
      "SILENT_COMPUTING",
      "NEEDS_APPROVAL",
      "SUSPECTED_DEADLOCK",
      "ZOMBIE_STALE",
      "terminal",
    ]);
    expect(HEALTH_FILTER_KEYS).toHaveLength(8);

    expect(UI_PREFS_LIMITS).toEqual({
      SILENCE_MIN_MS: 5_000,
      SILENCE_MAX_MS: 120_000,
      DEADLOCK_MIN_MS: 10_000,
      DEADLOCK_MAX_MS: 300_000,
      AUTO_ESCALATE_COOLDOWN_MIN_MS: 0,
      AUTO_ESCALATE_COOLDOWN_MAX_MS: 86_400_000,
      AUTO_ESCALATE_MAX_PER_SESSION_MIN: 0,
      AUTO_ESCALATE_MAX_PER_SESSION_MAX: 100,
    });
    expect(UI_PREFS_PRESETS).toEqual({
      SILENCE_SECONDS: [10, 15, 30, 60],
      DEADLOCK_SECONDS: [15, 30, 60, 120],
    });
    expect(TERMINAL_VISIBLE_LIMIT).toBe(3);
    expect(INLINE_VISIBLE_TASK_LIMIT).toBe(5);
    expect(INLINE_DRAWER_MAX_HEIGHT_PX).toBe(260);
    expect(INLINE_DRAWER_TIGHT_MAX_HEIGHT_PX).toBe(240);
    expect(LINEAGE_MAX_INDENT_DEPTH).toBe(3);

    expect(DEFAULT_UI_PREFS.defaultHealthFilter).toBe("all");
    expect(DEFAULT_UI_PREFS.collapseTerminalDefault).toBe(true);
    expect(MCP_TOOL_NAMES.GET_PREFS).toBe("vitals_get_prefs");
    expect(MCP_TOOL_NAMES.UPDATE_PREFS).toBe("vitals_update_prefs");
  });

  it("normalizes HealthFilterKey and legacy Phase 1-4 UiPrefs backward-compatibly", () => {
    for (const key of HEALTH_FILTER_KEYS) {
      expect(isHealthFilterKey(key)).toBe(true);
      expect(normalizeHealthFilterKey(key)).toBe(key);
    }
    expect(normalizeHealthFilterKey("DONE")).toBe("terminal");
    expect(normalizeHealthFilterKey("FAILED")).toBe("terminal");
    expect(normalizeHealthFilterKey("UNKNOWN_KEY")).toBe("all");
    expect(normalizeHealthFilterKey(123)).toBe("all");
    expect(isHealthFilterKey("DONE")).toBe(false);

    const legacyPrefs = {
      schemaVersion: 1 as const,
      updatedAt: "2026-11-27T08:00:00Z",
      silenceThresholdMs: 20_000,
      deadlockConfirmMs: 45_000,
      autoFollowDefault: false,
      wrapLinesDefault: false,
      autoEscalateEnabled: true,
    };
    expect(isUiPrefs(legacyPrefs)).toBe(true);
    const normalizedLegacy = normalizeUiPrefs(legacyPrefs);
    expect(normalizedLegacy).toEqual({
      ...legacyPrefs,
      autoEscalateTaskCooldownMs: 600_000,
      autoEscalateSessionCooldownMs: 180_000,
      autoEscalateMaxPerSession: 3,
      governanceStrictPreToolUse: true,
      defaultHealthFilter: "all",
      collapseTerminalDefault: true,
      locale: "auto",
      contextAttachGranularity: "compact",
    });

    expect(
      normalizeUiPrefs({
        ...legacyPrefs,
        contextAttachGranularity: "with_log_tail",
      }).contextAttachGranularity,
    ).toBe("with_log_tail");
    expect(
      normalizeUiPrefs({
        ...legacyPrefs,
        contextAttachGranularity: "invalid_mode" as unknown as UiPrefs["contextAttachGranularity"],
      }).contextAttachGranularity,
    ).toBe("compact");

    expect(
      normalizeUiPrefs({
        ...legacyPrefs,
        locale: "zh_CN",
      }).locale,
    ).toBe("zh-CN");
    expect(
      normalizeUiPrefs({
        ...legacyPrefs,
        locale: "bogus!",
      }).locale,
    ).toBe("auto");

    const diskDonePrefs = {
      ...legacyPrefs,
      defaultHealthFilter: "DONE",
      collapseTerminalDefault: false,
    };
    expect(isUiPrefs(diskDonePrefs)).toBe(true);
    expect(normalizeUiPrefs(diskDonePrefs).defaultHealthFilter).toBe("terminal");
    expect(normalizeUiPrefs(diskDonePrefs).collapseTerminalDefault).toBe(false);

    const diskFailedPrefs = {
      ...legacyPrefs,
      defaultHealthFilter: "FAILED",
    };
    expect(isUiPrefs(diskFailedPrefs)).toBe(true);
    expect(normalizeUiPrefs(diskFailedPrefs).defaultHealthFilter).toBe("terminal");

    // Out-of-bounds or inverted thresholds on disk are clamped safely without discarding other prefs
    const tamperedDisk = normalizeUiPrefs({
      ...legacyPrefs,
      silenceThresholdMs: 90_000,
      deadlockConfirmMs: 25_000,
      autoFollowDefault: false,
    });
    expect(tamperedDisk.silenceThresholdMs).toBe(90_000);
    expect(tamperedDisk.deadlockConfirmMs).toBe(90_000);
    expect(tamperedDisk.autoFollowDefault).toBe(false);

    expect(isUiPrefs({ ...legacyPrefs, defaultHealthFilter: "BOGUS" })).toBe(false);
    expect(isUiPrefs({ ...legacyPrefs, collapseTerminalDefault: "yes" })).toBe(false);
    expect(isUiPrefs({ ...legacyPrefs, locale: "zh-CN" })).toBe(true);
    expect(isUiPrefs({ ...legacyPrefs, locale: "zh_CN" })).toBe(true);
    expect(isUiPrefs({ ...legacyPrefs, locale: "xx" })).toBe(false);
    expect(isUiPrefs({ ...legacyPrefs, locale: 123 })).toBe(false);
    expect(isUiPrefs({ ...legacyPrefs, contextAttachGranularity: "compact" })).toBe(true);
    expect(isUiPrefs({ ...legacyPrefs, contextAttachGranularity: "with_log_tail" })).toBe(true);
    expect(isUiPrefs({ ...legacyPrefs, contextAttachGranularity: "full" })).toBe(false);
    expect(isUiPrefs({ ...legacyPrefs, contextAttachGranularity: 42 })).toBe(false);
  });

  it("enforces validateUiPrefsPatch integer bounds, cross-field invariants, and exact error copy", () => {
    const basePrefs: UiPrefs = {
      schemaVersion: 1,
      updatedAt: "2026-11-28T09:00:00Z",
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      autoFollowDefault: true,
      wrapLinesDefault: true,
      autoEscalateEnabled: false,
      governanceStrictPreToolUse: true,
      defaultHealthFilter: "all",
      collapseTerminalDefault: true,
    };

    const lowSilence = validateUiPrefsPatch(basePrefs, { silenceThresholdMs: 4_999 });
    expect(lowSilence.ok).toBe(false);
    if (!lowSilence.ok) {
      expect(lowSilence.errors).toEqual([
        {
          field: "silenceThresholdMs",
          code: "SILENCE_OUT_OF_RANGE",
          message: "Silence threshold must be between 5 and 120 seconds.",
        },
      ]);
    }

    const highSilence = validateUiPrefsPatch(basePrefs, { silenceThresholdMs: 120_001 });
    expect(highSilence.ok).toBe(false);
    if (!highSilence.ok) {
      expect(highSilence.errors[0]?.code).toBe("SILENCE_OUT_OF_RANGE");
    }

    const lowDeadlock = validateUiPrefsPatch(basePrefs, { deadlockConfirmMs: 9_999 });
    expect(lowDeadlock.ok).toBe(false);
    if (!lowDeadlock.ok) {
      expect(lowDeadlock.errors).toEqual([
        {
          field: "deadlockConfirmMs",
          code: "DEADLOCK_OUT_OF_RANGE",
          message: "Deadlock confirmation must be between 10 and 300 seconds.",
        },
      ]);
    }

    const highDeadlock = validateUiPrefsPatch(basePrefs, { deadlockConfirmMs: 300_001 });
    expect(highDeadlock.ok).toBe(false);
    if (!highDeadlock.ok) {
      expect(highDeadlock.errors[0]?.code).toBe("DEADLOCK_OUT_OF_RANGE");
    }

    const belowSilence = validateUiPrefsPatch(basePrefs, {
      silenceThresholdMs: 60_000,
      deadlockConfirmMs: 30_000,
    });
    expect(belowSilence.ok).toBe(false);
    if (!belowSilence.ok) {
      expect(belowSilence.errors).toEqual([
        {
          field: "deadlockConfirmMs",
          code: "DEADLOCK_BELOW_SILENCE",
          message: "Deadlock confirmation must be greater than or equal to silence threshold.",
        },
      ]);
    }

    // Rejects NaN, floats, invalid health filter, non-boolean fields, and invalid locales
    expect(validateUiPrefsPatch(basePrefs, { silenceThresholdMs: Number.NaN }).ok).toBe(false);
    expect(validateUiPrefsPatch(basePrefs, { deadlockConfirmMs: 15_000.5 }).ok).toBe(false);
    expect(validateUiPrefsPatch(basePrefs, { defaultHealthFilter: "BOGUS" }).ok).toBe(false);
    expect(validateUiPrefsPatch(basePrefs, { collapseTerminalDefault: "true" }).ok).toBe(false);

    for (const badLocale of [123, "", "invalid-locale!", "xx"]) {
      const badLocaleRes = validateUiPrefsPatch(basePrefs, { locale: badLocale });
      expect(badLocaleRes.ok).toBe(false);
      if (!badLocaleRes.ok) {
        expect(badLocaleRes.errors[0]).toEqual({
          field: "locale",
          code: "INVALID_LOCALE_PREF",
          message: "Locale preference must be 'auto' or a supported locale.",
        });
      }
    }

    for (const goodLocale of ["auto", "en", "zh-CN", "zh_CN"]) {
      const goodLocaleRes = validateUiPrefsPatch(basePrefs, { locale: goodLocale });
      expect(goodLocaleRes.ok).toBe(true);
      if (goodLocaleRes.ok) {
        expect(goodLocaleRes.value.locale).toBe(goodLocale === "zh_CN" ? "zh-CN" : goodLocale);
      }
    }

    // Valid patch merges cleanly and normalizes DONE/FAILED to terminal
    const valid = validateUiPrefsPatch(
      basePrefs,
      {
        silenceThresholdMs: 30_000,
        deadlockConfirmMs: 30_000,
        defaultHealthFilter: "DONE" as unknown as HealthFilterKey,
        collapseTerminalDefault: false,
        autoEscalateEnabled: true,
      },
      "2026-11-28T09:10:00Z",
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.errors).toEqual([]);
      expect(valid.value).toEqual({
        schemaVersion: 1,
        updatedAt: "2026-11-28T09:10:00Z",
        silenceThresholdMs: 30_000,
        deadlockConfirmMs: 30_000,
        autoFollowDefault: true,
        wrapLinesDefault: true,
        autoEscalateEnabled: true,
        autoEscalateTaskCooldownMs: 600_000,
        autoEscalateSessionCooldownMs: 180_000,
        autoEscalateMaxPerSession: 3,
        governanceStrictPreToolUse: true,
        defaultHealthFilter: "terminal",
        collapseTerminalDefault: false,
        locale: "auto",
        contextAttachGranularity: "compact",
      });
    }

    for (const badGranularity of ["full", "", 123]) {
      const badRes = validateUiPrefsPatch(basePrefs, { contextAttachGranularity: badGranularity });
      expect(badRes.ok).toBe(false);
      if (!badRes.ok) {
        expect(badRes.errors[0]).toEqual({
          field: "contextAttachGranularity",
          code: "INVALID_CONTEXT_GRANULARITY",
          message: "Context attachment granularity must be 'compact' or 'with_log_tail'.",
        });
      }
    }

    for (const goodGranularity of ["compact", "with_log_tail"] as const) {
      const goodRes = validateUiPrefsPatch(basePrefs, {
        contextAttachGranularity: goodGranularity,
      });
      expect(goodRes.ok).toBe(true);
      if (goodRes.ok) {
        expect(goodRes.value.contextAttachGranularity).toBe(goodGranularity);
      }
    }
  });

  it("validates optional TelemetrySession.hasPendingApproval while rejecting non-boolean values", () => {
    const baseSnapshot: TelemetrySnapshot = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T09:00:00Z",
      windowHours: 24,
      maxSessions: 20,
      conversationStatus: makeBaseLsConnection(),
      summary: {
        activeSessionCount: 1,
        totalTaskCount: 0,
        runningTaskCount: 0,
        silentTaskCount: 0,
        discrepancyCount: 0,
        undeliveredCount: 0,
      },
      sessions: [
        {
          conversationId: "conv-approval",
          lastActivityAt: "2026-11-28T09:00:00Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [],
          hasPendingApproval: true,
        },
      ],
      tasks: [],
    };
    expect(isTelemetrySnapshot(baseSnapshot)).toBe(true);
    expect(
      isTelemetrySnapshot({
        ...baseSnapshot,
        sessions: [{ ...baseSnapshot.sessions[0], hasPendingApproval: undefined }],
      }),
    ).toBe(true);
    expect(
      isTelemetrySnapshot({
        ...baseSnapshot,
        sessions: [{ ...baseSnapshot.sessions[0], hasPendingApproval: "yes" }],
      }),
    ).toBe(false);
  });
});

describe("Phase 9 shared analytics constants, BridgeEvent extension, and history ledger guards", () => {
  it("freezes Phase 9 filenames, rotation limits, payload budgets, and MCP tool names", () => {
    expect(TASK_HISTORY_FILENAME).toBe("task-history.jsonl");
    expect(ANALYTICS_META_FILENAME).toBe("analytics-meta.json");
    expect(TASK_HISTORY_MAX_RECORDS).toBe(2_000);
    expect(TASK_HISTORY_MAX_BYTES).toBe(2 * 1024 * 1024);
    expect(TASK_HISTORY_ROTATE_KEEP_RECORDS).toBe(1_500);
    expect(TASK_HISTORY_FLUSH_DEBOUNCE_MS).toBe(5_000);
    expect(MAX_ANALYTICS_PAYLOAD_BYTES).toBe(256 * 1024);
    expect(ANALYTICS_TOP_LIMIT_DEFAULT).toBe(10);
    expect(ANALYTICS_TOP_LIMIT_INLINE).toBe(5);
    expect(ANALYTICS_TIME_WINDOWS).toEqual(["7d", "30d", "all"]);
    expect(ANALYTICS_SCOPES).toEqual(["current", "all"]);
    expect(MCP_TOOL_NAMES.GET_ANALYTICS).toBe("vitals_get_analytics");
    expect(MCP_TOOL_NAMES.CLEAR_ANALYTICS).toBe("vitals_clear_analytics");
  });

  it("validates AnalyticsTimeWindow, AnalyticsScope, AnalyticsMetaState, and BridgeEvent.matchedRuleIds", () => {
    expect(isAnalyticsTimeWindow("7d")).toBe(true);
    expect(isAnalyticsTimeWindow("30d")).toBe(true);
    expect(isAnalyticsTimeWindow("all")).toBe(true);
    expect(isAnalyticsTimeWindow("90d")).toBe(false);

    expect(isAnalyticsScope("current")).toBe(true);
    expect(isAnalyticsScope("all")).toBe(true);
    expect(isAnalyticsScope("global")).toBe(false);

    const meta: AnalyticsMetaState = {
      schemaVersion: 1,
      clearedAt: "2026-12-03T00:00:00.000Z",
      updatedAt: "2026-12-03T00:00:00.000Z",
    };
    expect(isAnalyticsMetaState(meta)).toBe(true);
    expect(isAnalyticsMetaState({ schemaVersion: 1 })).toBe(true);
    expect(isAnalyticsMetaState({ schemaVersion: 2 })).toBe(false);
    expect(isAnalyticsMetaState({ schemaVersion: 1, clearedAt: 123 })).toBe(false);

    const eventWithRules: BridgeEvent = {
      schemaVersion: 1,
      ts: "2026-12-03T01:00:00.000Z",
      hookEventName: "PreToolUse",
      decision: "deny",
      matchedRuleIds: ["start_process_detached"],
    };
    expect(isBridgeEvent(eventWithRules)).toBe(true);
    expect(isBridgeEvent({ ...eventWithRules, matchedRuleIds: [123] })).toBe(false);
  });

  it("validates TaskHistoryRecord, GovernanceBlockHistoryRecord, and HistoryLedgerEntry guards", () => {
    const taskRecord: TaskHistoryRecord = {
      schemaVersion: 1,
      kind: "task",
      id: "conv-1::conv-1/task-1",
      conversationId: "conv-1",
      taskKey: "conv-1/task-1",
      firstSeenAt: "2026-12-03T01:00:00.000Z",
      lastSeenAt: "2026-12-03T01:01:00.000Z",
      finishedAt: "2026-12-03T01:01:00.000Z",
      finalStatus: "completed",
      finalHealthState: "DONE",
      peakHealthState: "SUSPECTED_DEADLOCK",
      hadDeadlock: true,
      hadZombie: false,
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      maxQuietDurationMs: 42_000,
      rescued: true,
      rescueStatus: "killed",
      rescuedAt: "2026-12-03T01:00:50.000Z",
      fingerprint: "python <PATH>",
      executable: "python",
      sampleCommandRedacted: "python C:\\Users\\<USER>\\app.py",
    };
    const blockRecord: GovernanceBlockHistoryRecord = {
      schemaVersion: 1,
      kind: "governance_block",
      id: "conv-1::5::tc-1::PreToolUse::2026-12-03T01:00:00.000Z",
      ts: "2026-12-03T01:00:00.000Z",
      conversationId: "conv-1",
      action: "deny",
      decision: "deny",
      matchedRuleIds: ["start_process_detached"],
      fingerprint: "Start-Process <ARG>",
      executable: "Start-Process",
      sampleCommandRedacted: "Start-Process node.exe",
    };

    const entries: HistoryLedgerEntry[] = [taskRecord, blockRecord];
    expect(isTaskHistoryRecord(entries[0])).toBe(true);
    expect(isGovernanceBlockHistoryRecord(entries[1])).toBe(true);
    expect(isHistoryLedgerEntry(entries[0])).toBe(true);
    expect(isHistoryLedgerEntry(entries[1])).toBe(true);

    expect(isTaskHistoryRecord({ ...taskRecord, maxQuietDurationMs: -1 })).toBe(false);
    expect(isTaskHistoryRecord({ ...taskRecord, peakHealthState: "BOGUS" })).toBe(false);
    expect(isGovernanceBlockHistoryRecord({ ...blockRecord, action: "allow" })).toBe(false);
    expect(isHistoryLedgerEntry({ schemaVersion: 1, kind: "unknown" })).toBe(false);
  });
});

describe("Phase 11 shared constants, opaque boundary contracts, and Auto-Escalate guard", () => {
  it("freezes Phase 11 single-literal constants", () => {
    expect(OPAQUE_BOUNDARY_DEADLOCK_MS).toBe(600_000);
    expect(OPAQUE_BOUNDARY_MAX_TIMEOUT_MS).toBe(1_800_000);
    expect(ZOMBIE_CONSECUTIVE_UNMATCHED_SAMPLES).toBe(2);
    expect(ZOMBIE_SESSION_ACTIVITY_GRACE_MS).toBe(45_000);
    expect(LOG_TAIL_HINT_MAX_TASKS).toBe(8);
    expect(LOG_TAIL_HINT_CHUNK_BYTES).toBe(2_048);
  });

  it("validates OpaqueBoundaryKind and extended HealthRootCause literals", () => {
    expect(isOpaqueBoundaryKind("none")).toBe(true);
    expect(isOpaqueBoundaryKind("wsl_vm")).toBe(true);
    expect(isOpaqueBoundaryKind("remote_ssh")).toBe(true);
    expect(isOpaqueBoundaryKind("container_proxy")).toBe(true);
    expect(isOpaqueBoundaryKind("hyperv")).toBe(false);
    expect(isOpaqueBoundaryKind(null)).toBe(false);

    expect(isHealthRootCause("OPAQUE_PROXY_WAIT")).toBe(true);
    expect(isHealthRootCause("UNKNOWN_SILENT")).toBe(true);
    expect(isHealthRootCause("BOGUS_ROOT_CAUSE")).toBe(false);
  });

  it("validates optional Phase 11 fields on TaskHealthDiagnostics and BridgeEvent", () => {
    const baseHealth: TaskHealthDiagnostics = {
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "OPAQUE_PROXY_WAIT",
      wakeupNeeded: false,
      probeMode: "win32_cim",
      probeConfidence: "high",
      boundaryKind: "wsl_vm",
      exitDeliveryPending: false,
      opaqueTimeoutOnly: true,
      listeningPorts: [],
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-12-23T16:00:00Z",
    };
    expect(isTaskHealthDiagnostics(baseHealth)).toBe(true);
    expect(
      isTaskHealthDiagnostics({
        ...baseHealth,
        boundaryKind: "invalid",
      }),
    ).toBe(false);
    expect(
      isTaskHealthDiagnostics({
        ...baseHealth,
        exitDeliveryPending: "true",
      }),
    ).toBe(false);
    expect(
      isTaskHealthDiagnostics({
        ...baseHealth,
        opaqueTimeoutOnly: 1,
      }),
    ).toBe(false);

    const eventWithTimeout: BridgeEvent = {
      schemaVersion: 1,
      ts: "2026-12-23T16:00:00Z",
      hookEventName: "PreToolUse",
      toolName: "run_command",
      notificationTimeoutSec: 900,
    };
    expect(isBridgeEvent(eventWithTimeout)).toBe(true);
    expect(isBridgeEvent({ ...eventWithTimeout, notificationTimeoutSec: 0 })).toBe(true);
    expect(isBridgeEvent({ ...eventWithTimeout, notificationTimeoutSec: -5 })).toBe(false);
    expect(isBridgeEvent({ ...eventWithTimeout, notificationTimeoutSec: Number.NaN })).toBe(false);
    expect(isBridgeEvent({ ...eventWithTimeout, notificationTimeoutSec: "900" })).toBe(false);
  });

  it("blocks Auto-Escalate on pure opaque-boundary timeout while keeping Kill Tree eligible", () => {
    const opaqueTimeoutTask = {
      ...makePhase2Task(),
      health: {
        healthState: "SUSPECTED_DEADLOCK" as const,
        rootCause: "OPAQUE_PROXY_WAIT" as const,
        wakeupNeeded: false,
        probeMode: "win32_cim" as const,
        probeConfidence: "high" as const,
        boundaryKind: "wsl_vm" as const,
        opaqueTimeoutOnly: true,
        processTree: {
          rootPid: 4242,
          rootName: "wsl.exe",
          descendantPids: [],
          orphanPids: [],
          totalProcessCount: 1,
          hasOrphanGrandchild: false,
        },
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-12-23T16:00:00Z",
      },
    };
    expect(isTaskAutoEscalateEligible(opaqueTimeoutTask)).toBe(false);
    expect(isTaskKillEligible(opaqueTimeoutTask).eligible).toBe(true);

    const strongEvidenceTask = {
      ...opaqueTimeoutTask,
      health: {
        ...opaqueTimeoutTask.health,
        opaqueTimeoutOnly: false,
        wakeupNeeded: true,
      },
    };
    expect(isTaskAutoEscalateEligible(strongEvidenceTask)).toBe(true);
    expect(isTaskKillEligible(strongEvidenceTask).eligible).toBe(true);

    const nativeDeadlockTask = {
      ...opaqueTimeoutTask,
      health: {
        ...opaqueTimeoutTask.health,
        boundaryKind: "none" as const,
        opaqueTimeoutOnly: undefined,
        rootCause: "STDIN_BLOCKED" as const,
      },
    };
    expect(isTaskAutoEscalateEligible(nativeDeadlockTask)).toBe(true);
  });
});

describe("Phase 12 WSL2 guest probe shared constants and redacted DTO guards", () => {
  it("freezes Phase 12 single-literal WSL_GUEST_* constants", () => {
    expect(WSL_GUEST_COOLDOWN_MS).toBe(15_000);
    expect(WSL_GUEST_TIMEOUT_MS).toBe(4_000);
    expect(WSL_GUEST_DISTRO_TTL_MS).toBe(15_000);
    expect(WSL_GUEST_MAX_BUFFER_BYTES).toBe(2_097_152);
    expect(WSL_GUEST_MAX_SCAN_PIDS).toBe(512);
    expect(WSL_GUEST_MAX_CMDLINE_BYTES).toBe(512);
    expect(WSL_GUEST_CONSECUTIVE_ZERO_SAMPLES).toBe(2);
    expect(WSL_GUEST_MAX_COMM_CHARS).toBe(64);
  });

  it("accepts valid redacted WslGuestDiagnostics across all probe statuses", () => {
    const statuses: WslGuestProbeStatus[] = [
      "ok",
      "no_match",
      "ambiguous",
      "unavailable",
      "timeout",
      "error",
    ];
    for (const probeStatus of statuses) {
      const sample: WslGuestDiagnostics = {
        probeStatus,
        verdict: probeStatus === "ok" ? "active_compute" : "inconclusive",
        distro: "Ubuntu-24.04",
        leafPid: 4210,
        leafComm: "python3",
        wchan: "do_poll",
        stdinKind: "dev_null",
        establishedTcpCount: 1,
        sampledAt: "2026-12-24T10:00:00.000Z",
        consecutiveZeroGrowth: 0,
      };
      expect(isWslGuestDiagnostics(sample)).toBe(true);
      expect("cmdline" in sample).toBe(false);
    }

    expect(
      isWslGuestDiagnostics({
        probeStatus: "unavailable",
        verdict: "inconclusive",
        sampledAt: "2026-12-24T10:00:00+08:00",
        consecutiveZeroGrowth: 0,
      }),
    ).toBe(true);
  });

  it("rejects invalid enums, paths in leafComm, non-positive leafPid, negative counts, and invalid sampledAt", () => {
    const valid: WslGuestDiagnostics = {
      probeStatus: "ok",
      verdict: "stdin_blocked",
      distro: "Ubuntu-22.04",
      leafPid: 1234,
      leafComm: "cat",
      wchan: "pipe_read",
      stdinKind: "pipe",
      establishedTcpCount: 0,
      sampledAt: "2026-12-24T10:00:00Z",
      consecutiveZeroGrowth: 2,
    };

    expect(isWslGuestDiagnostics({ ...valid, probeStatus: "skipped" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, verdict: "deadlocked" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, stdinKind: "file" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, distro: "-bad-leading-dash" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, distro: "Ubuntu 24.04" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, leafPid: 0 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, leafPid: -10 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, leafPid: 1.5 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, leafComm: "/usr/bin/python3" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, leafComm: "bin\\python3" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, leafComm: "a".repeat(65) })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, wchan: "w".repeat(65) })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, establishedTcpCount: -1 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, establishedTcpCount: 1.2 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, consecutiveZeroGrowth: -1 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, consecutiveZeroGrowth: 2.5 })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, sampledAt: "" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, sampledAt: "not-a-date" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, sampledAt: "2026-12-24" })).toBe(false);
    expect(isWslGuestDiagnostics({ ...valid, sampledAt: "2026-13-45T99:99:99Z" })).toBe(false);
  });

  it("validates optional wslGuest on TaskHealthDiagnostics and wslGuestSummary on ModelDiagnosticsTaskSummary", () => {
    const validGuest: WslGuestDiagnostics = {
      probeStatus: "ok",
      verdict: "remote_wait",
      distro: "Ubuntu-24.04",
      leafPid: 7788,
      leafComm: "ssh",
      wchan: "do_poll",
      stdinKind: "dev_null",
      establishedTcpCount: 2,
      sampledAt: "2026-12-24T10:00:00.000Z",
      consecutiveZeroGrowth: 1,
    };

    const healthWithGuest: TaskHealthDiagnostics = {
      healthState: "SILENT_COMPUTING",
      wakeupNeeded: false,
      probeMode: "win32_cim",
      probeConfidence: "high",
      boundaryKind: "wsl_vm",
      wslGuest: validGuest,
      listeningPorts: [],
      consecutiveZeroGrowth: 0,
      evaluatedAt: "2026-12-24T10:00:00.000Z",
    };

    expect(isTaskHealthDiagnostics(healthWithGuest)).toBe(true);
    expect(
      isTaskHealthDiagnostics({
        ...healthWithGuest,
        wslGuest: { ...validGuest, leafComm: "/bin/ssh" },
      }),
    ).toBe(false);

    const baseDiagnostics = {
      schemaVersion: 1 as const,
      generatedAt: "2026-12-24T10:00:00.000Z",
      scope: "session" as const,
      resolvedConversationId: "conv-1",
      fallbackToGlobal: false,
      probeMode: "win32_cim" as const,
      conversationServiceMode: "ls_and_fs" as const,
      truncated: false,
      healthCounts: {
        ACTIVE: 0,
        SILENT_COMPUTING: 1,
        NEEDS_APPROVAL: 0,
        SUSPECTED_DEADLOCK: 0,
        ZOMBIE_STALE: 0,
        DONE: 0,
        FAILED: 0,
      },
      wakeupNeededCount: 0,
      alertTaskCount: 0,
      totalTaskCount: 1,
      lineage: [],
      tasks: [
        {
          taskKey: "conv-1/task-1",
          conversationId: "conv-1",
          title: "Remote WSL2 task",
          status: "silent" as const,
          healthState: "SILENT_COMPUTING" as const,
          wakeupNeeded: false,
          probeConfidence: "high" as const,
          quietDurationMs: 45_000,
          logBytes: 1024,
          logExists: true,
          wslGuestSummary: validGuest,
          listeningPorts: [],
          suggestedNextActions: [],
        },
      ],
      suggestedNextActions: [],
    };

    expect(isModelDiagnosticsResult(baseDiagnostics)).toBe(true);
    expect(
      isModelDiagnosticsResult({
        ...baseDiagnostics,
        tasks: [
          {
            ...baseDiagnostics.tasks[0],
            wslGuestSummary: { ...validGuest, sampledAt: "not-a-date" },
          },
        ],
      }),
    ).toBe(false);
  });
});
