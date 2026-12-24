import { describe, expect, it } from "vitest";
import {
  ANALYTICS_TOP_LIMIT_DEFAULT,
  aggregateAnalytics,
  formatAnalyticsJson,
  formatAnalyticsMarkdown,
  type GovernanceBlockHistoryRecord,
  getPeakHealthSeverityRank,
  type HistoryLedgerEntry,
  mergePeakHealthState,
  type TaskHistoryRecord,
} from "../../src/shared/index";

const NOW_MS = Date.parse("2026-12-03T12:00:00.000Z");

function makeTaskRecord(overrides: Partial<TaskHistoryRecord> = {}): TaskHistoryRecord {
  const conversationId = overrides.conversationId ?? "conv-1";
  const taskKey = overrides.taskKey ?? "conv-1/task-1";
  return {
    schemaVersion: 1,
    kind: "task",
    id: overrides.id ?? `${conversationId}::${taskKey}`,
    conversationId,
    taskKey,
    firstSeenAt: "2026-12-03T10:00:00.000Z",
    lastSeenAt: "2026-12-03T11:00:00.000Z",
    finishedAt: "2026-12-03T11:00:00.000Z",
    finalStatus: "completed",
    finalHealthState: "DONE",
    peakHealthState: "ACTIVE",
    hadDeadlock: false,
    hadZombie: false,
    maxQuietDurationMs: 2_000,
    rescued: false,
    fingerprint: "vitest run <PATH>",
    executable: "vitest",
    sampleCommandRedacted: "vitest run tests/app.test.ts",
    ...overrides,
  };
}

function makeBlockRecord(
  overrides: Partial<GovernanceBlockHistoryRecord> = {},
): GovernanceBlockHistoryRecord {
  return {
    schemaVersion: 1,
    kind: "governance_block",
    id: overrides.id ?? "conv-1::1::tc-1::PreToolUse::2026-12-03T10:30:00.000Z",
    ts: "2026-12-03T10:30:00.000Z",
    conversationId: "conv-1",
    action: "deny",
    decision: "deny",
    matchedRuleIds: ["start_process_detached"],
    fingerprint: "Start-Process <ARG>",
    executable: "Start-Process",
    sampleCommandRedacted: "Start-Process node.exe",
    ...overrides,
  };
}

describe("getPeakHealthSeverityRank & mergePeakHealthState", () => {
  it("orders severity monotonically and retains the higher peak state", () => {
    expect(getPeakHealthSeverityRank("SUSPECTED_DEADLOCK")).toBeGreaterThan(
      getPeakHealthSeverityRank("NEEDS_APPROVAL"),
    );
    expect(getPeakHealthSeverityRank("ZOMBIE_STALE")).toBeGreaterThan(
      getPeakHealthSeverityRank("NEEDS_APPROVAL"),
    );
    expect(getPeakHealthSeverityRank("NEEDS_APPROVAL")).toBeGreaterThan(
      getPeakHealthSeverityRank("FAILED"),
    );
    expect(getPeakHealthSeverityRank("FAILED")).toBeGreaterThan(
      getPeakHealthSeverityRank("SILENT_COMPUTING"),
    );
    expect(getPeakHealthSeverityRank("SILENT_COMPUTING")).toBeGreaterThan(
      getPeakHealthSeverityRank("ACTIVE"),
    );
    expect(getPeakHealthSeverityRank("ACTIVE")).toBeGreaterThan(getPeakHealthSeverityRank("DONE"));

    expect(mergePeakHealthState("DONE", "SUSPECTED_DEADLOCK")).toBe("SUSPECTED_DEADLOCK");
    expect(mergePeakHealthState("SUSPECTED_DEADLOCK", "DONE")).toBe("SUSPECTED_DEADLOCK");
    expect(mergePeakHealthState("SILENT_COMPUTING", "ZOMBIE_STALE")).toBe("ZOMBIE_STALE");
    expect(mergePeakHealthState("ACTIVE", "SILENT_COMPUTING")).toBe("SILENT_COMPUTING");
  });
});

describe("aggregateAnalytics KPIs (D-09)", () => {
  it("returns zeroed counts and null ratios when ledger is empty or only non-terminal tasks exist", () => {
    const empty = aggregateAnalytics([], {
      timeWindow: "7d",
      scope: "all",
      nowMs: NOW_MS,
    });
    expect(empty.kpi).toEqual({
      totalTasks: 0,
      terminalTasks: 0,
      doneCount: 0,
      failedCount: 0,
      successRate: null,
      deadlockOrZombieRate: null,
      deadlockOrZombieCount: 0,
      avgQuietDurationMs: null,
      governanceBlocksTotal: 0,
      denyCount: 0,
      overwriteCount: 0,
      warnCount: 0,
      rescueCount: 0,
      rescueSuccessCount: 0,
    });
    expect(empty.rootCauseDistribution).toEqual([]);
    expect(empty.topHangPatterns).toEqual([]);

    const runningOnly = aggregateAnalytics(
      [
        makeTaskRecord({
          finalStatus: "running",
          finalHealthState: "ACTIVE",
          peakHealthState: "ACTIVE",
          finishedAt: undefined,
          maxQuietDurationMs: 4_000,
        }),
      ],
      { timeWindow: "7d", scope: "all", nowMs: NOW_MS },
    );
    expect(runningOnly.kpi.totalTasks).toBe(1);
    expect(runningOnly.kpi.terminalTasks).toBe(0);
    expect(runningOnly.kpi.successRate).toBeNull();
    expect(runningOnly.kpi.deadlockOrZombieRate).toBe(0);
    expect(runningOnly.kpi.avgQuietDurationMs).toBe(4_000);
  });

  it("computes exact D-09 KPIs across mixed DONE, FAILED, deadlock, zombie, rescue, and governance records", () => {
    const entries: HistoryLedgerEntry[] = [
      makeTaskRecord({
        taskKey: "t1",
        finalStatus: "completed",
        finalHealthState: "DONE",
        peakHealthState: "DONE",
        maxQuietDurationMs: 1_000,
      }),
      makeTaskRecord({
        taskKey: "t2",
        finalStatus: "failed",
        finalHealthState: "FAILED",
        peakHealthState: "SUSPECTED_DEADLOCK",
        hadDeadlock: true,
        rootCause: "STDOUT_BUFFERING",
        maxQuietDurationMs: 35_000,
        rescued: true,
        rescueStatus: "killed",
      }),
      makeTaskRecord({
        taskKey: "t3",
        finalStatus: "completed",
        finalHealthState: "DONE",
        peakHealthState: "ZOMBIE_STALE",
        hadZombie: true,
        rootCause: "PROCESS_EXITED_STALE_STATE",
        maxQuietDurationMs: 20_000,
        rescued: true,
        rescueStatus: "failed",
      }),
      makeTaskRecord({
        taskKey: "t4",
        finalStatus: "running",
        finalHealthState: "SILENT_COMPUTING",
        peakHealthState: "SILENT_COMPUTING",
        finishedAt: undefined,
        maxQuietDurationMs: 16_000,
      }),
      makeBlockRecord({ id: "b1", action: "deny", decision: "deny" }),
      makeBlockRecord({
        id: "b2",
        action: "overwrite",
        decision: "rewritten",
        matchedRuleIds: ["python_unbuffered"],
        fingerprint: "python <PATH>",
        executable: "python",
        sampleCommandRedacted: "$env:PYTHONUNBUFFERED='1'; python a.py",
      }),
      makeBlockRecord({
        id: "b3",
        action: "warn",
        decision: "bypassed",
        matchedRuleIds: ["wscript_detached"],
        fingerprint: "wscript <PATH>",
        executable: "wscript",
        sampleCommandRedacted: "wscript run.vbs",
      }),
    ];

    const result = aggregateAnalytics(entries, {
      timeWindow: "7d",
      scope: "all",
      nowMs: NOW_MS,
    });

    expect(result.kpi.totalTasks).toBe(4);
    expect(result.kpi.doneCount).toBe(2);
    expect(result.kpi.failedCount).toBe(1);
    expect(result.kpi.terminalTasks).toBe(3);
    expect(result.kpi.successRate).toBeCloseTo(2 / 3, 6);
    expect(result.kpi.deadlockOrZombieCount).toBe(2);
    expect(result.kpi.deadlockOrZombieRate).toBeCloseTo(0.5, 6);
    expect(result.kpi.avgQuietDurationMs).toBe(18_000);
    expect(result.kpi.governanceBlocksTotal).toBe(3);
    expect(result.kpi.denyCount).toBe(1);
    expect(result.kpi.overwriteCount).toBe(1);
    expect(result.kpi.warnCount).toBe(1);
    expect(result.kpi.rescueCount).toBe(2);
    expect(result.kpi.rescueSuccessCount).toBe(1);

    expect(result.rootCauseDistribution).toEqual([
      { rootCause: "PROCESS_EXITED_STALE_STATE", count: 1, percentage: 50 },
      { rootCause: "STDOUT_BUFFERING", count: 1, percentage: 50 },
    ]);
  });
});

describe("aggregateAnalytics high-signal ranking, defensive fallback, and filtering (D-08)", () => {
  it("excludes ordinary FAILED and recovered SILENT_COMPUTING while ranking high-signal hits deterministically", () => {
    const entries: HistoryLedgerEntry[] = [
      // Ordinary failed test: must NOT enter topHangPatterns
      makeTaskRecord({
        taskKey: "ordinary-fail",
        finalStatus: "failed",
        finalHealthState: "FAILED",
        peakHealthState: "FAILED",
        hadDeadlock: false,
        hadZombie: false,
        rescued: false,
        fingerprint: "npm run <SCRIPT>",
        executable: "npm",
      }),
      // Normal silent computing that recovered: must NOT enter topHangPatterns
      makeTaskRecord({
        taskKey: "normal-silent",
        finalStatus: "completed",
        finalHealthState: "DONE",
        peakHealthState: "SILENT_COMPUTING",
        hadDeadlock: false,
        hadZombie: false,
        rescued: false,
        fingerprint: "cargo build",
        executable: "cargo",
      }),
      // High-signal group A: 2 hits, latest 11:30
      makeTaskRecord({
        taskKey: "hs-a-1",
        lastSeenAt: "2026-12-03T11:00:00.000Z",
        hadDeadlock: true,
        peakHealthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDOUT_BUFFERING",
        fingerprint: "python <PATH>",
        executable: "python",
        sampleCommandRedacted: "python a.py",
      }),
      makeBlockRecord({
        id: "hs-a-2",
        ts: "2026-12-03T11:30:00.000Z",
        action: "overwrite",
        decision: "rewritten",
        matchedRuleIds: [],
        fingerprint: "",
        executable: "",
        sampleCommandRedacted: "$env:PYTHONUNBUFFERED='1'; python b.py",
      }),
      // High-signal group B: 2 hits, latest 11:45 (same totalHits as A, newer lastSeenAt -> ranks first)
      makeTaskRecord({
        taskKey: "hs-b-1",
        lastSeenAt: "2026-12-03T11:45:00.000Z",
        hadZombie: true,
        peakHealthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
        rescued: true,
        rescueStatus: "killed",
        fingerprint: "node <PATH>",
        executable: "node",
        sampleCommandRedacted: "node server.js",
      }),
      makeTaskRecord({
        taskKey: "hs-b-2",
        lastSeenAt: "2026-12-03T10:00:00.000Z",
        hadZombie: true,
        peakHealthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
        fingerprint: "node <PATH>",
        executable: "node",
        sampleCommandRedacted: "node worker.js",
      }),
      // High-signal group C: 1 hit (missing fingerprint/executable fallback)
      makeBlockRecord({
        id: "hs-c-1",
        ts: "2026-12-03T11:50:00.000Z",
        action: "deny",
        decision: "deny",
        matchedRuleIds: [],
        fingerprint: "",
        executable: "",
        sampleCommandRedacted: "Start-Process powershell.exe",
      }),
    ];

    const result = aggregateAnalytics(entries, {
      timeWindow: "7d",
      scope: "all",
      nowMs: NOW_MS,
      topLimit: ANALYTICS_TOP_LIMIT_DEFAULT,
    });

    expect(result.topHangPatterns.map((p) => p.fingerprint)).toEqual([
      "node <PATH>",
      "python <PATH>",
      "Start-Process <ARG>",
    ]);

    expect(result.topHangPatterns[0]).toMatchObject({
      fingerprint: "node <PATH>",
      executable: "node",
      dominantRootCause: "PROCESS_EXITED_STALE_STATE",
      matchedRuleIds: [],
      totalHits: 2,
      deadlockCount: 0,
      zombieCount: 2,
      blockCount: 0,
      rescueCount: 1,
      lastSeenAt: "2026-12-03T11:45:00.000Z",
    });

    expect(result.topHangPatterns[1]).toMatchObject({
      fingerprint: "python <PATH>",
      executable: "python",
      dominantRootCause: "STDOUT_BUFFERING",
      matchedRuleIds: ["python_unbuffered"],
      totalHits: 2,
      deadlockCount: 1,
      zombieCount: 0,
      blockCount: 1,
      rescueCount: 0,
      lastSeenAt: "2026-12-03T11:30:00.000Z",
    });

    expect(result.topHangPatterns[2]).toMatchObject({
      fingerprint: "Start-Process <ARG>",
      executable: "Start-Process",
      matchedRuleIds: ["start_process_detached"],
      totalHits: 1,
      blockCount: 1,
    });
  });

  it("enforces timeWindow boundaries, scope filtering (including subagents), clearedAt exclusion, and topLimit", () => {
    const sevenDaysMs = 7 * 86_400_000;
    const exactBoundaryIso = new Date(NOW_MS - sevenDaysMs).toISOString();
    const justOutside7dIso = new Date(NOW_MS - sevenDaysMs - 1).toISOString();
    const clearedAtIso = "2026-12-03T08:00:00.000Z";

    const entries: HistoryLedgerEntry[] = [
      // At exact 7d boundary -> included in 7d when clearedAt not blocking
      makeTaskRecord({
        taskKey: "boundary-in",
        conversationId: "conv-main",
        lastSeenAt: exactBoundaryIso,
        hadDeadlock: true,
        peakHealthState: "SUSPECTED_DEADLOCK",
      }),
      // 1ms before 7d boundary -> excluded from 7d, included in 30d
      makeTaskRecord({
        taskKey: "outside-7d",
        conversationId: "conv-main",
        lastSeenAt: justOutside7dIso,
      }),
      // Child subagent of conv-main inside 7d
      makeTaskRecord({
        taskKey: "child-in",
        conversationId: "conv-subagent",
        parentConversationId: "conv-main",
        lastSeenAt: "2026-12-03T11:00:00.000Z",
        hadZombie: true,
        peakHealthState: "ZOMBIE_STALE",
      }),
      // Different session
      makeTaskRecord({
        taskKey: "other-session",
        conversationId: "conv-other",
        lastSeenAt: "2026-12-03T11:30:00.000Z",
      }),
    ];

    const res7dCurrent = aggregateAnalytics(entries, {
      timeWindow: "7d",
      scope: "current",
      conversationId: "conv-main",
      conversationIds: ["conv-main", "conv-subagent"],
      nowMs: NOW_MS,
      topLimit: 1,
    });
    expect(res7dCurrent.kpi.totalTasks).toBe(2);
    expect(res7dCurrent.topHangPatterns).toHaveLength(1);

    const res30dAll = aggregateAnalytics(entries, {
      timeWindow: "30d",
      scope: "all",
      nowMs: NOW_MS,
    });
    expect(res30dAll.kpi.totalTasks).toBe(4);

    // clearedAt excludes activity <= clearedAtMs and retains > clearedAtMs
    const resCleared = aggregateAnalytics(
      [
        makeTaskRecord({ taskKey: "at-clear", lastSeenAt: clearedAtIso }),
        makeTaskRecord({
          taskKey: "after-clear",
          lastSeenAt: "2026-12-03T08:00:00.001Z",
        }),
      ],
      {
        timeWindow: "all",
        scope: "all",
        clearedAt: clearedAtIso,
        nowMs: NOW_MS,
      },
    );
    expect(resCleared.kpi.totalTasks).toBe(1);
  });
});

describe("formatAnalyticsMarkdown & formatAnalyticsJson (D-11)", () => {
  it("produces stable redacted English Markdown and JSON reports with zero unredacted secrets or user paths", () => {
    const entries: HistoryLedgerEntry[] = [
      makeTaskRecord({
        taskKey: "leak-task",
        hadDeadlock: true,
        peakHealthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        maxQuietDurationMs: 42_000,
        rescued: true,
        rescueStatus: "killed",
        fingerprint: "python <PATH>",
        executable: "python",
        sampleCommandRedacted:
          "python C:\\Users\\alice smith\\proj\\app.py --token Bearer super_secret_token_999",
      }),
      makeBlockRecord({
        matchedRuleIds: ["start_process_detached"],
        sampleCommandRedacted: "Start-Process https://bob:pass123@example.com/hook",
      }),
    ];

    const result = aggregateAnalytics(entries, {
      timeWindow: "7d",
      scope: "current",
      conversationId: "conv-1",
      conversationIds: ["conv-1"],
      nowMs: NOW_MS,
    });

    const md = formatAnalyticsMarkdown(result);
    const jsonText = formatAnalyticsJson(result);

    for (const output of [md, jsonText]) {
      expect(output).not.toContain("alice smith");
      expect(output).not.toContain("super_secret_token_999");
      expect(output).not.toContain("bob:pass123");
      expect(output).toContain("<USER>");
      expect(output).toContain("<REDACTED>");
    }

    expect(md).toContain("## AGY Vitals Reliability Analytics");
    expect(md).toContain("Success Rate");
    expect(md).toContain("Deadlock / Zombie Rate");
    expect(md).toContain("GRANDCHILD_HANDLE_LEAK");
    expect(md).toContain("python <PATH>");

    const parsed = JSON.parse(jsonText) as typeof result;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.kpi.totalTasks).toBe(1);
    expect(parsed.topHangPatterns.length).toBe(2);
  });

  it("redacts PAT URLs, wss/ftp userinfo, CLI secret flags, and quoted user root paths in Markdown and JSON exports (WR-03)", () => {
    const entries: HistoryLedgerEntry[] = [
      makeTaskRecord({
        taskKey: "wr03-task",
        hadDeadlock: true,
        peakHealthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDIN_BLOCKED",
        fingerprint: "curl <URL>",
        executable: "curl",
        sampleCommandRedacted:
          'cd "C:\\Users\\Alice Smith" && curl --token=tok_abc --api-key sk_live_xyz https://ghp_pat999@github.com/org/repo wss://alice:pw@ws.example.com/stream',
      }),
      makeBlockRecord({
        id: "wr03-block",
        matchedRuleIds: ["start_process_detached"],
        fingerprint: "python <PATH>",
        executable: "python",
        sampleCommandRedacted: 'python "/Users/Bob Jones" --secret=my_secret_val api_key=raw_val',
      }),
    ];

    const result = aggregateAnalytics(entries, {
      timeWindow: "7d",
      scope: "all",
      nowMs: NOW_MS,
    });

    const md = formatAnalyticsMarkdown(result);
    const jsonText = formatAnalyticsJson(result);

    for (const output of [md, jsonText]) {
      expect(output).not.toContain("Alice Smith");
      expect(output).not.toContain("Bob Jones");
      expect(output).not.toContain("tok_abc");
      expect(output).not.toContain("sk_live_xyz");
      expect(output).not.toContain("ghp_pat999");
      expect(output).not.toContain("alice:pw");
      expect(output).not.toContain("my_secret_val");
      expect(output).not.toContain("raw_val");
      expect(output).toContain("<USER>");
      expect(output).toContain("<REDACTED>");
    }
  });

  it("separates custom warnRuleIds and warnCount from denyCount without inflating deny totals (D-15)", () => {
    const entries: HistoryLedgerEntry[] = [
      makeBlockRecord({
        id: "block-pip-warn-1",
        action: "warn",
        decision: "warn",
        matchedRuleIds: ["cli-pack/pip-prompt"],
        fingerprint: "pip install <STR>",
        executable: "pip",
        sampleCommandRedacted: "pip install requests",
      }),
      makeBlockRecord({
        id: "block-pip-warn-2",
        action: "warn",
        decision: "warn",
        matchedRuleIds: ["cli-pack/pip-prompt"],
        fingerprint: "pip install <STR>",
        executable: "pip",
        sampleCommandRedacted: "pip install flask",
      }),
      makeBlockRecord({
        id: "block-pip-deny-1",
        action: "deny",
        decision: "deny",
        matchedRuleIds: ["cli-pack/pip-unsafe-url"],
        fingerprint: "pip install <STR>",
        executable: "pip",
        sampleCommandRedacted: "pip install http://insecure.local/pkg.whl",
      }),
    ];

    const result = aggregateAnalytics(entries, {
      timeWindow: "7d",
      scope: "all",
      nowMs: NOW_MS,
    });

    expect(result.kpi.governanceBlocksTotal).toBe(3);
    expect(result.kpi.denyCount).toBe(1);
    expect(result.kpi.warnCount).toBe(2);
    expect(result.topHangPatterns).toHaveLength(1);
    expect(result.topHangPatterns[0]).toMatchObject({
      fingerprint: "pip install <STR>",
      matchedRuleIds: ["cli-pack/pip-prompt", "cli-pack/pip-unsafe-url"],
      blockCount: 3,
      warnCount: 2,
      warnRuleIds: ["cli-pack/pip-prompt"],
    });
  });

  it("read-only clamps inflated legacy terminal maxQuietDurationMs and re-normalizes dirty executable (Bug A/D, LDGR-03)", () => {
    const inflatedQuietMs = 142 * 3_600_000;
    const legacyTask = makeTaskRecord({
      taskKey: "legacy-142h",
      firstSeenAt: "2026-12-03T10:00:00.000Z",
      finishedAt: "2026-12-03T10:02:00.000Z",
      lastSeenAt: "2026-12-03T10:02:00.000Z",
      finalStatus: "completed",
      finalHealthState: "DONE",
      peakHealthState: "SUSPECTED_DEADLOCK",
      hadDeadlock: true,
      maxQuietDurationMs: inflatedQuietMs,
      executable: "python; <truncated",
      fingerprint: "python; <truncated",
      sampleCommandRedacted: "python - <<'PY'\nprint('x')\nPY\necho ok",
    });

    const result = aggregateAnalytics([legacyTask], {
      timeWindow: "7d",
      scope: "all",
      nowMs: NOW_MS,
    });

    // Lifetime is 2 minutes (120_000 ms), so avgQuietDurationMs is clamped read-only.
    expect(result.kpi.avgQuietDurationMs).toBe(120_000);
    // Input record itself must remain unmutated (read-only guarantee).
    expect(legacyTask.maxQuietDurationMs).toBe(inflatedQuietMs);
    expect(legacyTask.executable).toBe("python; <truncated");

    // Dirty executable is re-normalized read-only into a clean single token.
    expect(result.topHangPatterns).toHaveLength(1);
    expect(result.topHangPatterns[0].executable).toBe("python");
    expect(result.topHangPatterns[0].executable).not.toMatch(/[;\s]/);
    expect(result.topHangPatterns[0].executable).not.toContain("<truncated");
  });
});
