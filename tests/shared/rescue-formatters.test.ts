import { describe, expect, it } from "vitest";
import {
  AUTO_ESCALATE_COUNTDOWN_SECONDS,
  AUTO_ESCALATE_GRACE_DEADLOCK_MS,
  AUTO_ESCALATE_GRACE_TERMINAL_MS,
  buildDiagnosticReportData,
  buildWakeupPrompt,
  collectKillTargetPids,
  computeEscalationIncidentFingerprint,
  DEFAULT_UI_PREFS,
  ESCALATE_STATE_FILENAME,
  extractRedactedReportLogTail,
  formatDiagnosticReportJson,
  formatDiagnosticReportMarkdown,
  getEscalationGraceMs,
  getEscalationSeverityLevel,
  type HealthState,
  isEscalationSnapshotState,
  isModelDiagnosticsResult,
  isProcessTreeDigest,
  isRescueKillTreeResult,
  isTaskAutoEscalateEligible,
  isTaskKillEligible,
  isUiPrefs,
  MAX_MODEL_DIAGNOSTICS_BYTES,
  MCP_TOOL_NAMES,
  normalizeUiPrefs,
  type ProbeConfidence,
  REPORT_LOG_MAX_BYTES,
  REPORT_LOG_MAX_LINES,
  RESCUE_AUDIT_FILENAME,
  type TelemetrySession,
  type TelemetryTask,
  validateUiPrefsPatch,
  WAKEUP_PROMPT_MAX_CHARS,
} from "../../src/shared/index";

function makeTask(
  overrides: Partial<TelemetryTask> & {
    healthState?: HealthState;
    probeConfidence?: ProbeConfidence;
  } = {},
): TelemetryTask {
  const { healthState, probeConfidence, health, ...rest } = overrides;
  return {
    taskKey: "conv-1/task-7",
    conversationId: "conv-1",
    taskStepIndex: 7,
    title: "Run integration tests",
    commandLine: "npm test --prefix C:\\Users\\John Doe\\repo",
    status: "silent",
    logPath: "C:\\Users\\John Doe\\.gemini\\antigravity\\brain\\conv-1\\task-7.log",
    logFileUri: "file:///C:/Users/John%20Doe/.gemini/antigravity/brain/conv-1/task-7.log",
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
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: probeConfidence ?? "high",
      processTree: {
        rootPid: 1234,
        rootName: "node.exe",
        rootCreationDateIso: "2026-11-28T10:00:00.000Z",
        pidCreationDates: {
          "1234": "2026-11-28T10:00:00.000Z",
          "5678": "2026-11-28T10:00:01.000Z",
        },
        rootCommandLineRedacted: "node.exe server.js",
        descendantPids: [2345],
        orphanPids: [5678],
        totalProcessCount: 3,
        hasOrphanGrandchild: true,
      },
      listeningPorts: [
        { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 5678, state: "Listen" },
      ],
      consecutiveZeroGrowth: 3,
      evaluatedAt: "2026-11-28T10:01:00.000Z",
    },
    ...rest,
  };
}

describe("Phase 6 shared constants and UiPrefs backward compatibility", () => {
  it("locks Phase 6 MCP tool names, audit/escalation filenames, and budgets", () => {
    expect(MCP_TOOL_NAMES.RESCUE_KILL_TREE).toBe("vitals_rescue_kill_tree");
    expect(MCP_TOOL_NAMES.GET_DIAGNOSTICS).toBe("vitals_get_diagnostics");
    expect(MCP_TOOL_NAMES.RECORD_ESCALATION).toBe("vitals_record_escalation");
    expect(MCP_TOOL_NAMES.RESET_ESCALATION).toBe("vitals_reset_escalation");
    expect(RESCUE_AUDIT_FILENAME).toBe("rescue-audit.jsonl");
    expect(ESCALATE_STATE_FILENAME).toBe("escalate-state.json");
    expect(MAX_MODEL_DIAGNOSTICS_BYTES).toBe(51_200);
    expect(REPORT_LOG_MAX_LINES).toBe(40);
    expect(REPORT_LOG_MAX_BYTES).toBe(8_192);
    expect(WAKEUP_PROMPT_MAX_CHARS).toBe(600);
    expect(AUTO_ESCALATE_GRACE_DEADLOCK_MS).toBe(30_000);
    expect(AUTO_ESCALATE_GRACE_TERMINAL_MS).toBe(20_000);
    expect(AUTO_ESCALATE_COUNTDOWN_SECONDS).toBe(5);
  });

  it("keeps legacy ui-prefs.json without 3 escalation fields valid and normalizes defaults", () => {
    const legacy = {
      schemaVersion: 1 as const,
      updatedAt: "2026-11-27T00:00:00Z",
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      autoFollowDefault: true,
      wrapLinesDefault: true,
      autoEscalateEnabled: false,
    };

    expect(isUiPrefs(legacy)).toBe(true);
    const normalized = normalizeUiPrefs(legacy, "2026-11-28T00:00:00Z");
    expect(normalized.autoEscalateTaskCooldownMs).toBe(600_000);
    expect(normalized.autoEscalateSessionCooldownMs).toBe(180_000);
    expect(normalized.autoEscalateMaxPerSession).toBe(3);
  });

  it("allows 0 (no cooldown / unlimited) and rejects out-of-range values in validateUiPrefsPatch", () => {
    const current = normalizeUiPrefs({ ...DEFAULT_UI_PREFS }, "2026-11-28T00:00:00Z");
    const zeroOk = validateUiPrefsPatch(current, {
      autoEscalateEnabled: true,
      autoEscalateTaskCooldownMs: 0,
      autoEscalateSessionCooldownMs: 0,
      autoEscalateMaxPerSession: 0,
    });
    expect(zeroOk.ok).toBe(true);
    if (zeroOk.ok) {
      expect(zeroOk.value.autoEscalateTaskCooldownMs).toBe(0);
      expect(zeroOk.value.autoEscalateSessionCooldownMs).toBe(0);
      expect(zeroOk.value.autoEscalateMaxPerSession).toBe(0);
    }

    const bad = validateUiPrefsPatch(current, {
      autoEscalateTaskCooldownMs: -1,
      autoEscalateSessionCooldownMs: 99_999_999,
      autoEscalateMaxPerSession: 101,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.map((e) => e.code)).toEqual([
        "AUTO_ESCALATE_COOLDOWN_OUT_OF_RANGE",
        "AUTO_ESCALATE_COOLDOWN_OUT_OF_RANGE",
        "AUTO_ESCALATE_MAX_OUT_OF_RANGE",
      ]);
    }
  });
});

describe("D-01 kill eligibility and D-14 auto-escalate whitelist", () => {
  it("deduplicates rootPid and orphanPids while filtering PIDs < 5", () => {
    expect(
      collectKillTargetPids({
        rootPid: 1234,
        descendantPids: [9999],
        orphanPids: [0, 4, 1234, 5678, 5678, 9012],
        totalProcessCount: 4,
        hasOrphanGrandchild: true,
      }),
    ).toEqual([1234, 5678, 9012]);
  });

  it("enforces D-01 strictly across healthState, probeConfidence, and killable PIDs", () => {
    expect(
      isTaskKillEligible(makeTask({ healthState: "SUSPECTED_DEADLOCK", probeConfidence: "high" })),
    ).toEqual({
      eligible: true,
      targetPids: [1234, 5678],
    });
    expect(
      isTaskKillEligible(makeTask({ healthState: "ZOMBIE_STALE", probeConfidence: "medium" }))
        .eligible,
    ).toBe(true);

    for (const state of [
      "ACTIVE",
      "SILENT_COMPUTING",
      "NEEDS_APPROVAL",
      "DONE",
      "FAILED",
    ] as const) {
      const res = isTaskKillEligible(makeTask({ healthState: state, probeConfidence: "high" }));
      expect(res.eligible).toBe(false);
      expect(res.reason).toBe("GUARD_INELIGIBLE_STATE");
    }

    for (const conf of ["low", "none"] as const) {
      const res = isTaskKillEligible(
        makeTask({ healthState: "SUSPECTED_DEADLOCK", probeConfidence: conf }),
      );
      expect(res.eligible).toBe(false);
      expect(res.reason).toBe("GUARD_LOW_CONFIDENCE");
    }

    const noPidTask = makeTask({
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        wakeupNeeded: true,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-28T10:00:00Z",
      },
    });
    expect(isTaskKillEligible(noPidTask)).toEqual({
      eligible: false,
      targetPids: [],
      reason: "GUARD_INVALID_PID",
    });
  });

  it("enforces D-14 Auto-Escalate whitelist and strictly excludes NEEDS_APPROVAL", () => {
    expect(
      isTaskAutoEscalateEligible(
        makeTask({ healthState: "SUSPECTED_DEADLOCK", probeConfidence: "high" }),
      ),
    ).toBe(true);
    expect(
      isTaskAutoEscalateEligible(
        makeTask({ healthState: "SUSPECTED_DEADLOCK", probeConfidence: "medium" }),
      ),
    ).toBe(true);
    expect(
      isTaskAutoEscalateEligible(
        makeTask({ healthState: "SUSPECTED_DEADLOCK", probeConfidence: "low" }),
      ),
    ).toBe(false);
    expect(
      isTaskAutoEscalateEligible(
        makeTask({ healthState: "SUSPECTED_DEADLOCK", probeConfidence: "none" }),
      ),
    ).toBe(false);
    expect(
      isTaskAutoEscalateEligible(
        makeTask({ healthState: "ZOMBIE_STALE", probeConfidence: "none" }),
      ),
    ).toBe(true);

    expect(
      isTaskAutoEscalateEligible(
        makeTask({
          health: {
            healthState: "DONE",
            wakeupNeeded: true,
            wakeupReason: "ls_running_fs_terminal",
            probeMode: "win32_cim",
            probeConfidence: "none",
            listeningPorts: [],
            consecutiveZeroGrowth: 0,
            evaluatedAt: "2026-11-28T10:00:00Z",
          },
        }),
      ),
    ).toBe(true);

    expect(
      isTaskAutoEscalateEligible(
        makeTask({
          health: {
            healthState: "DONE",
            wakeupNeeded: false,
            probeMode: "win32_cim",
            probeConfidence: "none",
            listeningPorts: [],
            consecutiveZeroGrowth: 0,
            evaluatedAt: "2026-11-28T10:00:00Z",
          },
        }),
      ),
    ).toBe(false);

    expect(isTaskAutoEscalateEligible(makeTask({ healthState: "NEEDS_APPROVAL" }))).toBe(false);
    expect(
      isTaskAutoEscalateEligible(
        makeTask({ healthState: "SUSPECTED_DEADLOCK", isApprovalPending: true }),
      ),
    ).toBe(false);
    expect(isTaskAutoEscalateEligible(makeTask({ healthState: "ACTIVE" }))).toBe(false);
    expect(isTaskAutoEscalateEligible(makeTask({ healthState: "SILENT_COMPUTING" }))).toBe(false);
  });

  it("computes deterministic incident fingerprints, severity levels, and grace periods", () => {
    const deadlock = makeTask({ healthState: "SUSPECTED_DEADLOCK" });
    const zombie = makeTask({ healthState: "ZOMBIE_STALE" });
    const doneWakeup = makeTask({
      health: {
        healthState: "DONE",
        wakeupNeeded: true,
        wakeupReason: "undelivered_messages",
        probeMode: "win32_cim",
        probeConfidence: "none",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-28T10:00:00Z",
      },
    });

    expect(getEscalationSeverityLevel(deadlock)).toBe(3);
    expect(getEscalationSeverityLevel(zombie)).toBe(2);
    expect(getEscalationSeverityLevel(doneWakeup)).toBe(1);
    expect(getEscalationGraceMs(deadlock)).toBe(30_000);
    expect(getEscalationGraceMs(zombie)).toBe(30_000);
    expect(getEscalationGraceMs(doneWakeup)).toBe(20_000);

    const fp1 = computeEscalationIncidentFingerprint(deadlock);
    const fp2 = computeEscalationIncidentFingerprint(
      makeTask({ healthState: "SUSPECTED_DEADLOCK" }),
    );
    const fpChanged = computeEscalationIncidentFingerprint(
      makeTask({ healthState: "SUSPECTED_DEADLOCK", logBytes: 8192 }),
    );
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpChanged);
  });
});

describe("buildWakeupPrompt and diagnostic report formatters", () => {
  const session: TelemetrySession = {
    conversationId: "conv-1",
    title: "Fix deploy C:\\Users\\John Doe\\app",
    lastActivityAt: "2026-11-28T10:01:00Z",
    undeliveredCount: 1,
    subagents: [],
    tasks: [],
  };

  it("produces redacted compact English wakeup prompts <= 600 chars with scenario guidance", () => {
    const deadlockPrompt = buildWakeupPrompt(makeTask(), session);
    expect(deadlockPrompt.length).toBeLessThanOrEqual(WAKEUP_PROMPT_MAX_CHARS);
    expect(deadlockPrompt).toContain("SUSPECTED_DEADLOCK");
    expect(deadlockPrompt).toContain("GRANDCHILD_HANDLE_LEAK");
    expect(deadlockPrompt).toContain("ports=3000");
    expect(deadlockPrompt).toContain("vitals_get_diagnostics");
    expect(deadlockPrompt).not.toContain("John Doe");

    const doneTask = makeTask({
      title: "Build finished Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig",
      status: "completed",
      health: {
        healthState: "DONE",
        wakeupNeeded: true,
        wakeupReason: "ls_running_fs_terminal",
        probeMode: "win32_cim",
        probeConfidence: "none",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-28T10:01:00Z",
      },
    });
    const donePrompt = buildWakeupPrompt(doneTask, session);
    expect(donePrompt.length).toBeLessThanOrEqual(WAKEUP_PROMPT_MAX_CHARS);
    expect(donePrompt).toContain("finished silently");
    expect(donePrompt).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(donePrompt).not.toContain("John Doe");
  });

  it("extracts <= 40 lines and <= 8 KB ANSI-stripped redacted log tail or 'No log output yet'", () => {
    expect(extractRedactedReportLogTail(undefined)).toBe("No log output yet");
    expect(extractRedactedReportLogTail("   \n\r\n  ")).toBe("No log output yet");

    const rawLines = Array.from({ length: 60 }, (_, idx) => {
      return `\x1b[31mLine ${idx + 1}: C:\\Users\\John Doe\\work API_KEY=supersecret_${idx}\x1b[0m`;
    }).join("\n");

    const tail = extractRedactedReportLogTail(rawLines);
    const lines = tail.split("\n");
    expect(lines).toHaveLength(40);
    expect(lines[0]).toContain("Line 21:");
    expect(lines[39]).toContain("Line 60:");
    expect(tail).not.toContain("\x1b[");
    expect(tail).not.toContain("John Doe");
    expect(tail).not.toContain("supersecret_59");
    expect(tail).toContain("C:\\Users\\<USER>\\work");
    expect(tail).toContain("API_KEY=<REDACTED>");

    // Hard 8 KB byte cap test
    const hugeLines = Array.from({ length: 40 }, (_, idx) => `L${idx}:${"x".repeat(400)}`).join(
      "\n",
    );
    const byteCapped = extractRedactedReportLogTail(hugeLines);
    expect(new TextEncoder().encode(byteCapped).byteLength).toBeLessThanOrEqual(
      REPORT_LOG_MAX_BYTES,
    );
    expect(byteCapped).toContain("L39:");
  });

  it("formats redacted Markdown and JSON reports without leaking logPath, logFileUri, or secrets", () => {
    const task = makeTask();
    const rawLog =
      "\x1b[32mStarting\x1b[0m\nRunning C:\\Users\\John Doe\\x with Authorization: Bearer topsecret123456";

    const data = buildDiagnosticReportData(task, session, rawLog, {
      generatedAt: "2026-11-28T10:02:00Z",
    });
    expect(data.logTail).not.toContain("John Doe");
    expect(data.logTail).not.toContain("topsecret123456");
    expect(data.commandRedacted).toContain("C:\\Users\\<USER>\\repo");

    const md = formatDiagnosticReportMarkdown(task, session, rawLog, {
      generatedAt: "2026-11-28T10:02:00Z",
    });
    expect(md).toContain("## AGY Vitals Diagnostic Report");
    expect(md).toContain("SUSPECTED_DEADLOCK");
    expect(md).toContain("GRANDCHILD_HANDLE_LEAK");
    expect(md).toContain("127.0.0.1:3000");
    expect(md).not.toContain("John Doe");
    expect(md).not.toContain("file:///");
    expect(md).not.toContain("topsecret123456");

    const jsonStr = formatDiagnosticReportJson(task, session, undefined, {
      generatedAt: "2026-11-28T10:02:00Z",
    });
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    expect(parsed.logTail).toBe("No log output yet");
    expect(parsed.logPath).toBeUndefined();
    expect(parsed.logFileUri).toBeUndefined();
    expect(jsonStr).not.toContain("John Doe");
  });
});

describe("Phase 6 runtime type guards", () => {
  it("validates ProcessTreeDigest.pidCreationDates, RescueKillTreeResult, EscalationSnapshotState, and ModelDiagnosticsResult", () => {
    expect(
      isProcessTreeDigest({
        rootPid: 100,
        pidCreationDates: { "100": "2026-11-28T00:00:00Z" },
        descendantPids: [],
        orphanPids: [],
        totalProcessCount: 1,
        hasOrphanGrandchild: false,
      }),
    ).toBe(true);
    expect(
      isProcessTreeDigest({
        rootPid: 100,
        pidCreationDates: { "100": 12345 },
        descendantPids: [],
        orphanPids: [],
        totalProcessCount: 1,
        hasOrphanGrandchild: false,
      }),
    ).toBe(false);

    expect(
      isRescueKillTreeResult({
        ok: true,
        status: "killed",
        taskKey: "conv-1/task-1",
        conversationId: "conv-1",
        platform: "win32",
        summary: "Terminated 1 process tree",
        pidResults: [{ pid: 1234, status: "killed", exitCode: 0 }],
        auditLogged: true,
        executedAt: "2026-11-28T10:00:00Z",
      }),
    ).toBe(true);

    expect(
      isEscalationSnapshotState({
        enabled: true,
        countdownSeconds: 5,
        taskCooldownMs: 600_000,
        sessionCooldownMs: 180_000,
        maxPerSession: 3,
        readyCandidates: [],
        sessions: {},
      }),
    ).toBe(true);

    expect(
      isModelDiagnosticsResult({
        schemaVersion: 1,
        generatedAt: "2026-11-28T10:00:00Z",
        scope: "session",
        resolvedConversationId: "conv-1",
        fallbackToGlobal: false,
        probeMode: "win32_cim",
        conversationServiceMode: "ls_and_fs",
        truncated: false,
        healthCounts: {
          ACTIVE: 0,
          SILENT_COMPUTING: 0,
          NEEDS_APPROVAL: 0,
          SUSPECTED_DEADLOCK: 1,
          ZOMBIE_STALE: 0,
          DONE: 0,
          FAILED: 0,
        },
        wakeupNeededCount: 1,
        alertTaskCount: 1,
        totalTaskCount: 1,
        lineage: [],
        tasks: [],
        suggestedNextActions: [],
      }),
    ).toBe(true);
  });
});
