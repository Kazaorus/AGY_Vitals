import { describe, expect, it } from "vitest";
import {
  buildSelfTestContextPayload,
  buildSessionAlertsContextAttachment,
  buildTaskContextAttachment,
  CONTEXT_ATTACH_COMPACT_MAX_BYTES,
  CONTEXT_ATTACH_FULL_MAX_BYTES,
  CONTEXT_ATTACH_GRANULARITIES,
  CONTEXT_ATTACH_LOG_TAIL_CONCURRENCY,
  CONTEXT_ATTACH_SESSION_ALERT_LOG_BYTES,
  CONTEXT_ATTACH_SESSION_ALERT_LOG_LINES,
  CONTEXT_ATTACH_SESSION_MAX_ALERTS,
  CONTEXT_ATTACH_SINGLE_LOG_MAX_BYTES,
  CONTEXT_ATTACH_SINGLE_LOG_MAX_LINES,
  computeSessionAlertsContextFingerprint,
  computeTaskContextFingerprint,
  type HealthState,
  selectAndSortSessionAlertTasks,
  type TelemetrySession,
  type TelemetryTask,
  trimUtf8PrefixToBytes,
  trimUtf8TailToBytes,
} from "../../src/shared/index";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

function utf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function hasLoneSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeTask(
  overrides: Partial<TelemetryTask> & {
    healthState?: HealthState;
  } = {},
): TelemetryTask {
  const { healthState, health, ...rest } = overrides;
  const resolvedState = healthState ?? "SUSPECTED_DEADLOCK";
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
    logBytes: 4_096,
    quietDurationMs: 45_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health:
      health === undefined
        ? {
            healthState: resolvedState,
            rootCause: "GRANDCHILD_HANDLE_LEAK",
            wakeupNeeded: true,
            wakeupReason: "deadlock_detected",
            probeMode: "win32_cim",
            probeConfidence: "high",
            processTree: {
              rootPid: 1234,
              rootName: "node.exe",
              descendantPids: [2345],
              orphanPids: [5678],
              totalProcessCount: 3,
              hasOrphanGrandchild: true,
            },
            listeningPorts: [
              { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 5678, state: "Listen" },
            ],
            consecutiveZeroGrowth: 3,
            evaluatedAt: "2026-12-02T10:01:00.000Z",
          }
        : health,
    ...rest,
  };
}

describe("Phase 8 context attachment constants", () => {
  it("freezes Phase 8 payload budget and concurrency constants", () => {
    expect(CONTEXT_ATTACH_GRANULARITIES).toEqual(["compact", "with_log_tail"]);
    expect(CONTEXT_ATTACH_COMPACT_MAX_BYTES).toBe(2_048);
    expect(CONTEXT_ATTACH_FULL_MAX_BYTES).toBe(6_144);
    expect(CONTEXT_ATTACH_SINGLE_LOG_MAX_LINES).toBe(20);
    expect(CONTEXT_ATTACH_SINGLE_LOG_MAX_BYTES).toBe(3_584);
    expect(CONTEXT_ATTACH_SESSION_MAX_ALERTS).toBe(8);
    expect(CONTEXT_ATTACH_SESSION_ALERT_LOG_LINES).toBe(6);
    expect(CONTEXT_ATTACH_SESSION_ALERT_LOG_BYTES).toBe(512);
    expect(CONTEXT_ATTACH_LOG_TAIL_CONCURRENCY).toBe(2);
  });
});

describe("UTF-8 surrogate-safe byte trimming", () => {
  it("trims prefixes and suffixes around exact byte boundaries without lone surrogates", () => {
    const emojiBlock = "诊断🚀上下文🧪".repeat(400);

    for (const limit of [2_047, 2_048, 2_049, 6_143, 6_144, 6_145]) {
      const prefix = trimUtf8PrefixToBytes(emojiBlock, limit);
      const tail = trimUtf8TailToBytes(emojiBlock, limit);

      expect(utf8Bytes(prefix)).toBeLessThanOrEqual(limit);
      expect(utf8Bytes(tail)).toBeLessThanOrEqual(limit);
      expect(prefix).not.toContain("\uFFFD");
      expect(tail).not.toContain("\uFFFD");
      expect(hasLoneSurrogates(prefix)).toBe(false);
      expect(hasLoneSurrogates(tail)).toBe(false);
      expect(UTF8_DECODER.decode(UTF8_ENCODER.encode(prefix))).toBe(prefix);
      expect(UTF8_DECODER.decode(UTF8_ENCODER.encode(tail))).toBe(tail);
    }

    expect(trimUtf8PrefixToBytes("😀", 3)).toBe("");
    expect(trimUtf8PrefixToBytes("😀", 4)).toBe("😀");
    expect(trimUtf8TailToBytes("😀", 3)).toBe("");
    expect(trimUtf8TailToBytes("😀", 4)).toBe("😀");
    expect(trimUtf8PrefixToBytes("", 100)).toBe("");
    expect(trimUtf8TailToBytes("abc", 0)).toBe("");
  });
});

describe("buildTaskContextAttachment", () => {
  const session: TelemetrySession = {
    conversationId: "conv-1",
    title: "Deploy C:\\Users\\John Doe\\project",
    lastActivityAt: "2026-12-02T10:01:00.000Z",
    undeliveredCount: 1,
    subagents: [],
    tasks: [],
  };

  it("builds bounded <= 2048 B compact output for complete and sparse tasks", () => {
    const fullResult = buildTaskContextAttachment({
      task: makeTask(),
      session,
      granularity: "compact",
    });

    expect(fullResult.granularity).toBe("compact");
    expect(fullResult.includedTaskCount).toBe(1);
    expect(fullResult.omittedTaskCount).toBe(0);
    expect(fullResult.bytes).toBe(utf8Bytes(fullResult.text));
    expect(fullResult.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_COMPACT_MAX_BYTES);
    expect(fullResult.text).toContain("[AGY Vitals Diagnostic Context]");
    expect(fullResult.text).toContain("SUSPECTED_DEADLOCK");
    expect(fullResult.text).toContain("GRANDCHILD_HANDLE_LEAK");
    expect(fullResult.text).toContain("3000");
    expect(fullResult.text).not.toContain("John Doe");
    expect(fullResult.text).not.toContain("file:///");

    const sparseTask: TelemetryTask = {
      taskKey: "conv-2/task-1",
      conversationId: "conv-2",
      taskStepIndex: 1,
      title: "Simple check",
      status: "running",
      logExists: false,
      logBytes: 0,
      quietDurationMs: 0,
      recentBytesPerSec: 0,
      undeliveredCount: 0,
      dualSource: {
        fsStatus: "running",
        hasDiscrepancy: false,
      },
      health: undefined,
    };

    const sparseResult = buildTaskContextAttachment({
      task: sparseTask,
      granularity: "compact",
    });

    expect(sparseResult.bytes).toBe(utf8Bytes(sparseResult.text));
    expect(sparseResult.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_COMPACT_MAX_BYTES);
    expect(sparseResult.text).toContain("state=ACTIVE");
    expect(sparseResult.text).not.toContain("undefined");
  });

  it("strips ANSI/OSC controls, redacts paths & tokens, excludes logPath/logFileUri, and caps <= 6144 B in with_log_tail", () => {
    const dirtyLines = Array.from({ length: 40 }, (_, idx) => {
      return `\x1b[31m\x1b]0;WinTitle\x07Line ${idx + 1}: C:\\Users\\John Doe\\app Authorization: Bearer super_secret_token_${idx} ANTIGRAVITY_CSRF_TOKEN=csrf_${idx} ${"x".repeat(160)}\x1b[0m`;
    }).join("\n");

    const result = buildTaskContextAttachment({
      task: makeTask({
        commandLine:
          "curl -H 'x-antigravity-csrf-token: secret_csrf_999' C:\\Users\\John Doe\\run.ps1",
      }),
      session,
      granularity: "with_log_tail",
      rawLogText: dirtyLines,
    });

    expect(result.bytes).toBe(utf8Bytes(result.text));
    expect(result.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_FULL_MAX_BYTES);
    expect(result.text).not.toContain("\x1b");
    expect(result.text).not.toContain("\x07");
    expect(result.text).not.toContain("John Doe");
    expect(result.text).not.toContain("super_secret_token_39");
    expect(result.text).not.toContain("secret_csrf_999");
    expect(result.text).not.toContain("csrf_39");
    expect(result.text).not.toContain("task-7.log");
    expect(result.text).not.toContain("file:///");
    expect(result.text).toContain("C:\\Users\\<USER>");
    expect(result.text).toContain("Bearer <REDACTED>");

    const emptyLogResult = buildTaskContextAttachment({
      task: makeTask({ logExists: false, logBytes: 0 }),
      session,
      granularity: "with_log_tail",
      rawLogText: undefined,
    });
    expect(emptyLogResult.text).toContain("No log output yet");
    expect(emptyLogResult.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_FULL_MAX_BYTES);
  });

  it("never emits lone surrogates when trimming oversized multibyte payloads", () => {
    const hugeEmojiLine = `标题🚀${"测试🧪".repeat(2000)}`;
    const fullResult = buildTaskContextAttachment({
      task: makeTask({ title: hugeEmojiLine, commandLine: hugeEmojiLine }),
      granularity: "with_log_tail",
      rawLogText: hugeEmojiLine,
    });

    expect(fullResult.truncated).toBe(true);
    expect(fullResult.bytes).toBe(utf8Bytes(fullResult.text));
    expect(fullResult.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_FULL_MAX_BYTES);
    expect(fullResult.text).not.toContain("\uFFFD");
    expect(hasLoneSurrogates(fullResult.text)).toBe(false);
    expect(UTF8_DECODER.decode(UTF8_ENCODER.encode(fullResult.text))).toBe(fullResult.text);

    const tightCompact = buildTaskContextAttachment({
      task: makeTask({ title: hugeEmojiLine, commandLine: hugeEmojiLine }),
      granularity: "compact",
      maxBytes: 256,
    });
    expect(tightCompact.truncated).toBe(true);
    expect(tightCompact.bytes).toBe(utf8Bytes(tightCompact.text));
    expect(tightCompact.bytes).toBeLessThanOrEqual(256);
    expect(tightCompact.text).not.toContain("\uFFFD");
    expect(hasLoneSurrogates(tightCompact.text)).toBe(false);
    expect(UTF8_DECODER.decode(UTF8_ENCODER.encode(tightCompact.text))).toBe(tightCompact.text);
  });
});

describe("selectAndSortSessionAlertTasks and buildSessionAlertsContextAttachment", () => {
  it("returns empty selection on zero alerts and ranks 8 vs 9 alerts deterministically", () => {
    expect(selectAndSortSessionAlertTasks([])).toEqual([]);

    const healthyActive = makeTask({
      taskKey: "conv-1/active",
      status: "running",
      health: {
        healthState: "ACTIVE",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-12-02T10:01:00.000Z",
      },
    });
    expect(selectAndSortSessionAlertTasks([healthyActive])).toEqual([]);

    const emptyResult = buildSessionAlertsContextAttachment({
      tasks: [healthyActive],
      granularity: "compact",
    });
    expect(emptyResult.includedTaskCount).toBe(0);
    expect(emptyResult.omittedTaskCount).toBe(0);
    expect(emptyResult.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_COMPACT_MAX_BYTES);

    const nineAlerts: TelemetryTask[] = [
      makeTask({
        taskKey: "t-wakeup",
        quietDurationMs: 120_000,
        health: {
          healthState: "DONE",
          wakeupNeeded: true,
          wakeupReason: "ls_running_fs_terminal",
          probeMode: "win32_cim",
          probeConfidence: "none",
          listeningPorts: [],
          consecutiveZeroGrowth: 0,
          evaluatedAt: "2026-12-02T10:01:00.000Z",
        },
      }),
      makeTask({ taskKey: "t-silent-b", healthState: "SILENT_COMPUTING", quietDurationMs: 25_000 }),
      makeTask({ taskKey: "t-silent-a", healthState: "SILENT_COMPUTING", quietDurationMs: 25_000 }),
      makeTask({ taskKey: "t-failed", healthState: "FAILED", quietDurationMs: 10_000 }),
      makeTask({ taskKey: "t-approval", healthState: "NEEDS_APPROVAL", quietDurationMs: 5_000 }),
      makeTask({ taskKey: "t-zombie", healthState: "ZOMBIE_STALE", quietDurationMs: 40_000 }),
      makeTask({
        taskKey: "t-deadlock-low",
        healthState: "SUSPECTED_DEADLOCK",
        quietDurationMs: 30_000,
      }),
      makeTask({
        taskKey: "t-deadlock-high",
        healthState: "SUSPECTED_DEADLOCK",
        quietDurationMs: 90_000,
      }),
      makeTask({
        taskKey: "t-silent-high",
        healthState: "SILENT_COMPUTING",
        quietDurationMs: 60_000,
      }),
    ];

    const sorted = selectAndSortSessionAlertTasks(nineAlerts);
    expect(sorted.map((t) => t.taskKey)).toEqual([
      "t-deadlock-high",
      "t-deadlock-low",
      "t-zombie",
      "t-approval",
      "t-failed",
      "t-silent-high",
      "t-silent-a",
      "t-silent-b",
      "t-wakeup",
    ]);

    const eightSummary = buildSessionAlertsContextAttachment({
      tasks: nineAlerts.slice(0, 8),
      granularity: "compact",
    });
    expect(eightSummary.includedTaskCount).toBe(8);
    expect(eightSummary.omittedTaskCount).toBe(0);
    expect(eightSummary.text).not.toContain("omitted");
    expect(eightSummary.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_COMPACT_MAX_BYTES);

    const logMap = new Map<string, string>();
    for (const task of nineAlerts) {
      logMap.set(
        `${task.conversationId}::${task.taskKey}`,
        Array.from(
          { length: 12 },
          (_, idx) => `${task.taskKey} line ${idx + 1} C:\\Users\\John Doe\\x`,
        ).join("\n"),
      );
    }

    const nineFull = buildSessionAlertsContextAttachment({
      tasks: nineAlerts,
      granularity: "with_log_tail",
      logTextByTaskId: logMap,
    });
    expect(nineFull.includedTaskCount).toBe(8);
    expect(nineFull.omittedTaskCount).toBe(1);
    expect(nineFull.text).toContain("... omitted 1 lower-severity alert(s)");
    expect(nineFull.text).not.toContain("t-wakeup");
    expect(nineFull.text).not.toContain("John Doe");
    expect(nineFull.text).not.toContain("line 6 ");
    expect(nineFull.text).toContain("line 12");
    expect(nineFull.bytes).toBe(utf8Bytes(nineFull.text));
    expect(nineFull.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_FULL_MAX_BYTES);
  });

  it("renders all-sessions header and compact conv=<8-char-id> attribution across multiple conversations (WR-04)", () => {
    const focusedSession: TelemetrySession = {
      conversationId: "conv-alpha-1111",
      title: "Focused Alpha Session",
      lastActivityAt: "2026-12-02T10:01:00.000Z",
      undeliveredCount: 0,
      subagents: [],
      tasks: [],
    };
    const alphaAlert = makeTask({
      taskKey: "alpha/t-1",
      conversationId: "conv-alpha-1111",
      healthState: "SUSPECTED_DEADLOCK",
      commandLine: "API_TOKEN=secret-alpha C:\\Users\\John Doe\\alpha.ps1",
    });
    const betaAlert = makeTask({
      taskKey: "beta/t-2",
      conversationId: "conv-beta-2222",
      healthState: "ZOMBIE_STALE",
      commandLine: "API_TOKEN=secret-beta C:\\Users\\John Doe\\beta.ps1",
    });

    const compactMulti = buildSessionAlertsContextAttachment({
      session: focusedSession,
      tasks: [alphaAlert, betaAlert],
      granularity: "compact",
    });
    expect(compactMulti.text).toContain(
      "[AGY Vitals Session Alerts Context] session=all-sessions (2 sessions) | alerts=2",
    );
    expect(compactMulti.text).not.toContain("Focused Alpha Session");
    expect(compactMulti.text).toContain("- alpha/t-1 | conv=conv-alp | state=SUSPECTED_DEADLOCK");
    expect(compactMulti.text).toContain("- beta/t-2 | conv=conv-bet | state=ZOMBIE_STALE");
    expect(compactMulti.text).not.toContain("John Doe");
    expect(compactMulti.text).not.toContain("secret-alpha");
    expect(compactMulti.bytes).toBe(utf8Bytes(compactMulti.text));
    expect(compactMulti.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_COMPACT_MAX_BYTES);

    const singleConvAllScope = buildSessionAlertsContextAttachment({
      session: undefined,
      scope: "all",
      tasks: [alphaAlert],
      granularity: "with_log_tail",
      logTextByTaskId: {
        "conv-alpha-1111::alpha/t-1": "line 1 C:\\Users\\John Doe\\log.txt\n",
      },
    });
    expect(singleConvAllScope.text).toContain(
      "[AGY Vitals Session Alerts Context] session=all-sessions (1 sessions) | alerts=1",
    );
    expect(singleConvAllScope.text).not.toContain("John Doe");
    expect(singleConvAllScope.bytes).toBe(utf8Bytes(singleConvAllScope.text));
    expect(singleConvAllScope.bytes).toBeLessThanOrEqual(CONTEXT_ATTACH_FULL_MAX_BYTES);
  });
});

describe("Debounced context fingerprints and Wave 1 self-test payload", () => {
  it("ignores quietDurationMs/recentBytesPerSec/evaluatedAt and uses 4096-byte floor buckets", () => {
    const base = makeTask({ logBytes: 100, quietDurationMs: 10_000, recentBytesPerSec: 12 });
    const baseHealth = base.health;
    if (!baseHealth?.processTree) {
      throw new Error("Expected base task to include health and processTree");
    }
    const baseProcessTree = baseHealth.processTree;
    const fpBase = computeTaskContextFingerprint(base);

    const sameBucket = makeTask({
      logBytes: 4_000,
      quietDurationMs: 11_000,
      recentBytesPerSec: 0,
      health: {
        ...baseHealth,
        evaluatedAt: "2026-12-02T10:05:00.000Z",
      },
    });
    expect(computeTaskContextFingerprint(sameBucket)).toBe(fpBase);

    const nextBucket = makeTask({ logBytes: 4_096 });
    expect(computeTaskContextFingerprint(nextBucket)).not.toBe(fpBase);

    const stateChanged = makeTask({ healthState: "ZOMBIE_STALE", logBytes: 100 });
    expect(computeTaskContextFingerprint(stateChanged)).not.toBe(fpBase);

    const pidChanged = makeTask({
      logBytes: 100,
      health: {
        ...baseHealth,
        processTree: {
          ...baseProcessTree,
          rootPid: 9999,
        },
      },
    });
    expect(computeTaskContextFingerprint(pidChanged)).not.toBe(fpBase);

    const portChanged = makeTask({
      logBytes: 100,
      health: {
        ...baseHealth,
        listeningPorts: [
          { localAddress: "127.0.0.1", localPort: 4000, owningProcess: 5678, state: "Listen" },
        ],
      },
    });
    expect(computeTaskContextFingerprint(portChanged)).not.toBe(fpBase);

    const sessionFp1 = computeSessionAlertsContextFingerprint([base]);
    const sessionFp2 = computeSessionAlertsContextFingerprint([sameBucket]);
    const sessionFp3 = computeSessionAlertsContextFingerprint([nextBucket]);
    expect(sessionFp1).toBe(sessionFp2);
    expect(sessionFp1).not.toBe(sessionFp3);
  });

  it("builds bounded readable self-test payloads near 2048 B and 6144 B", () => {
    const compactPayload = buildSelfTestContextPayload(2_048);
    expect(compactPayload.granularity).toBe("compact");
    expect(compactPayload.bytes).toBe(utf8Bytes(compactPayload.text));
    expect(compactPayload.bytes).toBeLessThanOrEqual(2_048);
    expect(compactPayload.bytes).toBeGreaterThanOrEqual(1_500);
    expect(compactPayload.text).toContain("C:\\Users\\<USER>");
    expect(compactPayload.text).not.toContain("Bearer topsecret");

    const fullPayload = buildSelfTestContextPayload(6_144);
    expect(fullPayload.granularity).toBe("with_log_tail");
    expect(fullPayload.bytes).toBe(utf8Bytes(fullPayload.text));
    expect(fullPayload.bytes).toBeLessThanOrEqual(6_144);
    expect(fullPayload.bytes).toBeGreaterThanOrEqual(5_000);
    expect(fullPayload.text).toContain("C:\\Users\\<USER>");
  });
});
