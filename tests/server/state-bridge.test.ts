import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isNtfsRetryableError,
  renameWithNtfsRetry,
  writeJsonAtomic,
  writeTextAtomic,
} from "../../src/server/bridge/atomic-fs";
import { StateBridge, UiPrefsValidationFailure } from "../../src/server/bridge/state-bridge";
import { TelemetryService } from "../../src/server/telemetry/telemetry-service";
import { TelemetryWatcher } from "../../src/server/telemetry/telemetry-watcher";
import {
  type BridgeEvent,
  DEFAULT_UI_PREFS,
  EVENTS_LOG_FILENAME,
  HEALTH_SNAP_FILENAME,
  type HealthSnapshot,
  isHealthSnapshot,
  isUiPrefs,
  UI_PREFS_FILENAME,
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

function makeSampleEvent(idx: number, conversationId = "conv-1"): BridgeEvent {
  return {
    schemaVersion: 1,
    ts: `2026-11-27T01:00:${String(idx % 60).padStart(2, "0")}Z`,
    hookEventName: idx % 2 === 0 ? "PreToolUse" : "PostToolUse",
    conversationId,
    stepIdx: idx,
    toolCallId: `tc-${idx}`,
    toolName: "run_command",
    commandPreview: `echo step-${idx}`,
    decision: idx % 2 === 0 ? "allow" : undefined,
  };
}

function makeSnapshotInput(
  overrides: Partial<Omit<HealthSnapshot, "revision">> = {},
): Omit<HealthSnapshot, "revision"> {
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-27T01:10:00.000Z",
    lsConnection: {
      mode: "fs_only",
      degradedReason: "missing_env",
      lastAttemptAt: "2026-11-27T01:10:00.000Z",
    },
    activeSessionCount: 1,
    runningTaskCount: 1,
    discrepancyCount: 0,
    tasks: [
      {
        taskKey: "conv-1/task-1",
        conversationId: "conv-1",
        status: "running",
        logBytes: 512,
        undeliveredCount: 0,
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("atomic-fs NTFS retry & temp cleanup", () => {
  it("retries transient EPERM/EBUSY/EACCES errors with exponential backoff and succeeds", async () => {
    const sandbox = await makeTempDir("agy-vitals-atomic-ok-");
    const targetPath = path.join(sandbox, "health-snap.json");
    const delays: number[] = [];
    let attempts = 0;

    await writeJsonAtomic(
      targetPath,
      { ok: true, count: 1 },
      {
        baseDelayMs: 20,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
        renameFn: async (src, dst) => {
          attempts += 1;
          if (attempts === 1) {
            throw makeErrno("EPERM");
          }
          if (attempts === 2) {
            throw makeErrno("EBUSY");
          }
          await fs.rename(src, dst);
        },
      },
    );

    expect(attempts).toBe(3);
    expect(delays).toEqual([20, 40]);
    expect(JSON.parse(await fs.readFile(targetPath, "utf8"))).toEqual({ ok: true, count: 1 });
    expect(await fs.readdir(sandbox)).toEqual(["health-snap.json"]);
  });

  it("throws immediately on non-retryable errors and cleans up temp files after retry exhaustion", async () => {
    expect(isNtfsRetryableError(makeErrno("EPERM"))).toBe(true);
    expect(isNtfsRetryableError(makeErrno("EBUSY"))).toBe(true);
    expect(isNtfsRetryableError(makeErrno("EACCES"))).toBe(true);
    expect(isNtfsRetryableError(makeErrno("ENOENT"))).toBe(false);
    expect(isNtfsRetryableError(null)).toBe(false);

    const sandbox = await makeTempDir("agy-vitals-atomic-fail-");
    const targetPath = path.join(sandbox, "target.txt");
    await fs.writeFile(targetPath, "original-content", "utf8");

    const nonRetryDelays: number[] = [];
    await expect(
      writeTextAtomic(targetPath, "bad-write", {
        sleepFn: async (ms) => {
          nonRetryDelays.push(ms);
        },
        renameFn: async () => {
          throw makeErrno("ENOENT");
        },
      }),
    ).rejects.toThrow("ENOENT");
    expect(nonRetryDelays).toEqual([]);

    const exhaustedDelays: number[] = [];
    await expect(
      renameWithNtfsRetry("a.tmp", "b.json", {
        maxRetries: 5,
        baseDelayMs: 20,
        sleepFn: async (ms) => {
          exhaustedDelays.push(ms);
        },
        renameFn: async () => {
          throw makeErrno("EACCES");
        },
      }),
    ).rejects.toThrow("EACCES");
    expect(exhaustedDelays).toEqual([20, 40, 80, 160, 320]);

    await expect(
      writeTextAtomic(targetPath, "should-not-overwrite", {
        maxRetries: 2,
        baseDelayMs: 5,
        sleepFn: async () => undefined,
        renameFn: async () => {
          throw makeErrno("EPERM");
        },
      }),
    ).rejects.toThrow("EPERM");

    expect(await fs.readFile(targetPath, "utf8")).toBe("original-content");
    expect(await fs.readdir(sandbox)).toEqual(["target.txt"]);
  });
});

describe("StateBridge health-snap.json and ui-prefs.json", () => {
  it("increments revision monotonically, validates HealthSnapshot, and falls back on corrupt ui-prefs", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-meta-");
    const bridge = new StateBridge({ dataDir });

    expect(await bridge.readHealthSnapshot()).toBeNull();

    const snap1 = await bridge.writeHealthSnapshot(makeSnapshotInput({ runningTaskCount: 1 }));
    const snap2 = await bridge.writeHealthSnapshot(makeSnapshotInput({ runningTaskCount: 2 }));
    expect(snap1.revision).toBe(1);
    expect(snap2.revision).toBe(2);

    const bridgeRestarted = new StateBridge({ dataDir });
    const snap3 = await bridgeRestarted.writeHealthSnapshot(
      makeSnapshotInput({ runningTaskCount: 0 }),
    );
    expect(snap3.revision).toBe(3);

    const diskSnap = await bridgeRestarted.readHealthSnapshot();
    expect(diskSnap).not.toBeNull();
    expect(isHealthSnapshot(diskSnap)).toBe(true);
    expect(diskSnap?.revision).toBe(3);

    await fs.writeFile(path.join(dataDir, HEALTH_SNAP_FILENAME), "{corrupt", "utf8");
    expect(await bridgeRestarted.readHealthSnapshot()).toBeNull();

    const defaultPrefs = await bridgeRestarted.readUiPrefs();
    expect(isUiPrefs(defaultPrefs)).toBe(true);
    expect(defaultPrefs.silenceThresholdMs).toBe(DEFAULT_UI_PREFS.silenceThresholdMs);
    expect(defaultPrefs.autoFollowDefault).toBe(true);

    await fs.writeFile(path.join(dataDir, UI_PREFS_FILENAME), '{"schemaVersion":99}', "utf8");
    const corruptFallback = await bridgeRestarted.readUiPrefs();
    expect(corruptFallback.silenceThresholdMs).toBe(DEFAULT_UI_PREFS.silenceThresholdMs);

    const updatedPrefs = await bridgeRestarted.writeUiPrefs({
      silenceThresholdMs: 25_000,
      wrapLinesDefault: false,
    });
    expect(updatedPrefs.silenceThresholdMs).toBe(25_000);
    expect(updatedPrefs.wrapLinesDefault).toBe(false);
    expect(updatedPrefs.deadlockConfirmMs).toBe(DEFAULT_UI_PREFS.deadlockConfirmMs);

    const persistedPrefs = await bridgeRestarted.readUiPrefs();
    expect(persistedPrefs).toEqual(updatedPrefs);
    expect(persistedPrefs.governanceStrictPreToolUse).toBe(true);
  });

  it("preserves legacy ui-prefs.json preferences without governanceStrictPreToolUse and persists false round-trip", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-legacy-prefs-");
    const legacyPrefs = {
      schemaVersion: 1,
      updatedAt: "2026-11-27T01:00:00.000Z",
      silenceThresholdMs: 42_000,
      deadlockConfirmMs: 90_000,
      autoFollowDefault: false,
      wrapLinesDefault: false,
      autoEscalateEnabled: true,
    };
    await fs.writeFile(path.join(dataDir, UI_PREFS_FILENAME), JSON.stringify(legacyPrefs), "utf8");

    const bridge = new StateBridge({ dataDir });
    const normalized = await bridge.readUiPrefs();
    expect(normalized.silenceThresholdMs).toBe(42_000);
    expect(normalized.deadlockConfirmMs).toBe(90_000);
    expect(normalized.autoFollowDefault).toBe(false);
    expect(normalized.wrapLinesDefault).toBe(false);
    expect(normalized.autoEscalateEnabled).toBe(true);
    expect(normalized.governanceStrictPreToolUse).toBe(true);
    expect(normalized.locale).toBe("auto");

    const withLocale = await bridge.writeUiPrefs({ locale: "zh-CN" });
    expect(withLocale.locale).toBe("zh-CN");

    const updated = await bridge.writeUiPrefs({ governanceStrictPreToolUse: false });
    expect(updated.governanceStrictPreToolUse).toBe(false);
    expect(updated.silenceThresholdMs).toBe(42_000);
    expect(updated.locale).toBe("zh-CN");

    const restartedBridge = new StateBridge({ dataDir });
    const reloaded = await restartedBridge.readUiPrefs();
    expect(reloaded.governanceStrictPreToolUse).toBe(false);
    expect(reloaded.silenceThresholdMs).toBe(42_000);
    expect(reloaded.defaultHealthFilter).toBe("all");
    expect(reloaded.collapseTerminalDefault).toBe(true);
    expect(reloaded.locale).toBe("zh-CN");

    const resetPrefs = await restartedBridge.writeUiPrefs({}, { resetToDefaults: true });
    expect(resetPrefs.locale).toBe("auto");
    expect((await new StateBridge({ dataDir }).readUiPrefs()).locale).toBe("auto");
  });

  it("normalizes legacy DONE/FAILED defaultHealthFilter values and fills missing Phase 5 defaults", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-norm-prefs-");
    const bridge = new StateBridge({ dataDir });

    const missingDefaults = await bridge.readUiPrefs();
    expect(missingDefaults.defaultHealthFilter).toBe("all");
    expect(missingDefaults.collapseTerminalDefault).toBe(true);
    expect(missingDefaults.governanceStrictPreToolUse).toBe(true);
    expect(missingDefaults.contextAttachGranularity).toBe("compact");

    await fs.writeFile(
      path.join(dataDir, UI_PREFS_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-11-28T01:00:00.000Z",
        silenceThresholdMs: 20_000,
        deadlockConfirmMs: 40_000,
        autoFollowDefault: true,
        wrapLinesDefault: false,
        autoEscalateEnabled: false,
        defaultHealthFilter: "DONE",
      }),
      "utf8",
    );
    const legacyNormalized = await bridge.readUiPrefs();
    expect(legacyNormalized.defaultHealthFilter).toBe("terminal");
    expect(legacyNormalized.contextAttachGranularity).toBe("compact");

    const updatedGranularity = await bridge.writeUiPrefs({
      contextAttachGranularity: "with_log_tail",
    });
    expect(updatedGranularity.contextAttachGranularity).toBe("with_log_tail");
    expect((await new StateBridge({ dataDir }).readUiPrefs()).contextAttachGranularity).toBe(
      "with_log_tail",
    );
    await expect(
      bridge.writeUiPrefs({
        contextAttachGranularity: "bogus" as unknown as "compact",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UiPrefsValidationFailure &&
        err.errors.some((e) => e.code === "INVALID_CONTEXT_GRANULARITY"),
    );

    await fs.writeFile(
      path.join(dataDir, UI_PREFS_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-11-28T01:00:00.000Z",
        silenceThresholdMs: 20_000,
        deadlockConfirmMs: 40_000,
        autoFollowDefault: true,
        wrapLinesDefault: false,
        autoEscalateEnabled: false,
        defaultHealthFilter: "FAILED",
      }),
      "utf8",
    );
    const normalizedFailed = await bridge.readUiPrefs();
    expect(normalizedFailed.defaultHealthFilter).toBe("terminal");
    expect(normalizedFailed.collapseTerminalDefault).toBe(true);
  });

  it("rejects out-of-range thresholds or deadlock < silence without corrupting disk and supports resetToDefaults", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-validate-prefs-");
    const bridge = new StateBridge({ dataDir });

    const initial = await bridge.writeUiPrefs({
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      defaultHealthFilter: "alerts",
      collapseTerminalDefault: false,
      governanceStrictPreToolUse: false,
    });
    expect(initial.defaultHealthFilter).toBe("alerts");
    expect(initial.collapseTerminalDefault).toBe(false);

    const diskBefore = await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8");

    await expect(bridge.writeUiPrefs({ silenceThresholdMs: 42_000 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UiPrefsValidationFailure &&
        err.code === "INVALID_UI_PREFS" &&
        err.errors.some((e) => e.code === "DEADLOCK_BELOW_SILENCE"),
    );
    await expect(bridge.writeUiPrefs({ silenceThresholdMs: 4_000 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UiPrefsValidationFailure &&
        err.errors.some((e) => e.code === "SILENCE_OUT_OF_RANGE"),
    );
    await expect(bridge.writeUiPrefs({ deadlockConfirmMs: 400_000 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UiPrefsValidationFailure &&
        err.errors.some((e) => e.code === "DEADLOCK_OUT_OF_RANGE"),
    );

    const diskAfterReject = await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8");
    expect(diskAfterReject).toBe(diskBefore);

    const reset = await bridge.writeUiPrefs(
      { silenceThresholdMs: 99_000 },
      { resetToDefaults: true },
    );
    expect(reset).toMatchObject(DEFAULT_UI_PREFS);
    const reloaded = await new StateBridge({ dataDir }).readUiPrefs();
    expect(reloaded).toMatchObject(DEFAULT_UI_PREFS);
  });

  it("syncs TelemetryWatcher.setSilentThresholdMs and refreshes health-snap.json on TelemetryService.updateUiPrefs()", async () => {
    const dataDir = await makeTempDir("agy-vitals-svc-prefs-data-");
    const brainRoot = await makeTempDir("agy-vitals-svc-prefs-brain-");
    const convId = "22222222-2222-4222-8222-222222222222";
    const sysGen = path.join(brainRoot, convId, ".system_generated");
    await Promise.all([
      fs.mkdir(path.join(sysGen, "logs"), { recursive: true }),
      fs.mkdir(path.join(sysGen, "tasks"), { recursive: true }),
    ]);

    const taskLogPath = path.join(sysGen, "tasks", "task-1.log");
    await fs.writeFile(taskLogPath, "running step\n", "utf8");
    const twelveSecAgo = new Date(Date.now() - 12_000);
    await fs.utimes(taskLogPath, twelveSecAgo, twelveSecAgo);

    await fs.writeFile(
      path.join(sysGen, "logs", "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(Date.now() - 15_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-1\nTask Description: long computation`,
      })}\n`,
      "utf8",
    );

    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: false,
      silentThresholdMs: 15_000,
    });
    const beforeWatcher = await watcher.reconcileNow();
    expect(beforeWatcher[0]?.tasks[0]?.status).toBe("running");
    watcher.setSilentThresholdMs(10_000);
    const afterWatcher = await watcher.reconcileNow();
    expect(afterWatcher[0]?.tasks[0]?.status).toBe("silent");
    await watcher.close();

    const service = new TelemetryService({
      brainRoot,
      dataDir,
      env: {},
      enableChokidar: false,
    });
    try {
      const initialSnap = await service.getSnapshot();
      expect(initialSnap.tasks[0]?.status).toBe("running");

      const updatedPrefs = await service.updateUiPrefs({
        silenceThresholdMs: 10_000,
        deadlockConfirmMs: 20_000,
      });
      expect(updatedPrefs.silenceThresholdMs).toBe(10_000);
      expect(updatedPrefs.deadlockConfirmMs).toBe(20_000);

      const healthSnapRaw = await fs.readFile(path.join(dataDir, HEALTH_SNAP_FILENAME), "utf8");
      const healthSnap: unknown = JSON.parse(healthSnapRaw);
      expect(isHealthSnapshot(healthSnap)).toBe(true);
      if (isHealthSnapshot(healthSnap)) {
        expect(healthSnap.tasks[0]?.status).toBe("silent");
        expect(healthSnap.revision).toBeGreaterThanOrEqual(2);
      }

      const refreshedSnap = await service.getSnapshot();
      expect(refreshedSnap.tasks[0]?.status).toBe("silent");
    } finally {
      await service.close();
    }
  }, 15_000);

  it("consumes Phase 4 BridgeEvent decisions (rewritten/bypassed), exitCode, and durationMs via pollEvents()", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-phase4-events-");
    const eventsPath = path.join(dataDir, EVENTS_LOG_FILENAME);
    const evRewritten: BridgeEvent = {
      schemaVersion: 1,
      ts: "2026-11-28T06:10:00.000Z",
      hookEventName: "PreToolUse",
      conversationId: "conv-p4",
      stepIdx: 1,
      toolCallId: "tc-p4-1",
      toolName: "run_command",
      commandPreview: "$env:PYTHONUNBUFFERED='1'; python train.py",
      decision: "rewritten",
    };
    const evBypassed: BridgeEvent = {
      schemaVersion: 1,
      ts: "2026-11-28T06:10:05.000Z",
      hookEventName: "PostToolUse",
      conversationId: "conv-p4",
      stepIdx: 2,
      toolCallId: "tc-p4-2",
      toolName: "run_command",
      commandPreview: "Start-Process app.exe # agy-vitals:allow",
      decision: "bypassed",
      exitCode: 0,
      durationMs: 38,
    };

    await fs.writeFile(
      eventsPath,
      `${JSON.stringify(evRewritten)}\n${JSON.stringify(evBypassed)}\n`,
      "utf8",
    );

    const bridge = new StateBridge({ dataDir });
    const polled = await bridge.pollEvents();
    expect(polled.newEvents).toEqual([evRewritten, evBypassed]);
    expect(bridge.getEventsForConversation("conv-p4")).toEqual([evRewritten, evBypassed]);
  });
});

describe("StateBridge events.jsonl incremental tailing & rotation", () => {
  it("handles partial trailing lines, corrupt lines, and file truncation without data loss", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-tail-");
    const eventsPath = path.join(dataDir, EVENTS_LOG_FILENAME);
    const bridge = new StateBridge({ dataDir });

    expect(await bridge.pollEvents()).toEqual({ newEvents: [], rotated: false });

    const ev1 = makeSampleEvent(1);
    const ev2 = makeSampleEvent(2);
    const ev2Json = JSON.stringify(ev2);
    const splitAt = Math.floor(ev2Json.length / 2);

    await fs.writeFile(eventsPath, `${JSON.stringify(ev1)}\n${ev2Json.slice(0, splitAt)}`, "utf8");
    const poll1 = await bridge.pollEvents();
    expect(poll1.rotated).toBe(false);
    expect(poll1.newEvents).toEqual([ev1]);

    const ev3 = makeSampleEvent(3);
    await fs.appendFile(
      eventsPath,
      `${ev2Json.slice(splitAt)}\n{broken-json\n{"schemaVersion":2}\n${JSON.stringify(ev3)}\n`,
      "utf8",
    );
    const poll2 = await bridge.pollEvents();
    expect(poll2.rotated).toBe(false);
    expect(poll2.newEvents).toEqual([ev2, ev3]);

    const ev4 = makeSampleEvent(4, "conv-2");
    await fs.writeFile(eventsPath, `${JSON.stringify(ev4)}\n`, "utf8");
    const poll3 = await bridge.pollEvents();
    expect(poll3.newEvents).toEqual([ev4]);
    expect(bridge.getEventsForConversation("conv-2")).toEqual([ev4]);
  });

  it("rotates events.jsonl at >= 2,000 lines down to 500 hot lines and handles >= 1 MB threshold", async () => {
    const lineDir = await makeTempDir("agy-vitals-bridge-rot-lines-");
    const lineEventsPath = path.join(lineDir, EVENTS_LOG_FILENAME);
    const lines = Array.from({ length: 2_000 }, (_, i) => JSON.stringify(makeSampleEvent(i)));
    await fs.writeFile(lineEventsPath, `${lines.join("\n")}\n`, "utf8");

    const lineBridge = new StateBridge({ dataDir: lineDir });
    const rotResult = await lineBridge.pollEvents();
    expect(rotResult.rotated).toBe(true);
    expect(rotResult.newEvents).toHaveLength(2_000);
    expect(lineBridge.getRecentEvents()).toHaveLength(500);

    const diskAfterLines = (await fs.readFile(lineEventsPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(diskAfterLines).toHaveLength(500);
    expect((JSON.parse(diskAfterLines[0]) as BridgeEvent).stepIdx).toBe(1_500);
    expect((JSON.parse(diskAfterLines[499]) as BridgeEvent).stepIdx).toBe(1_999);

    const statAfterLines = await fs.stat(lineEventsPath);
    expect(lineBridge.getEventsByteOffset()).toBe(statAfterLines.size);

    const noopPoll = await lineBridge.pollEvents();
    expect(noopPoll).toEqual({ newEvents: [], rotated: false });

    const byteDir = await makeTempDir("agy-vitals-bridge-rot-bytes-");
    const byteEventsPath = path.join(byteDir, EVENTS_LOG_FILENAME);
    const paddedPreview = "x".repeat(3_500);
    const largeLines = Array.from({ length: 320 }, (_, i) =>
      JSON.stringify({ ...makeSampleEvent(i), commandPreview: paddedPreview }),
    );
    await fs.writeFile(byteEventsPath, `${largeLines.join("\n")}\n`, "utf8");
    const initialStat = await fs.stat(byteEventsPath);
    expect(initialStat.size).toBeGreaterThanOrEqual(1_048_576);

    const byteBridge = new StateBridge({ dataDir: byteDir, rotateKeepLines: 50 });
    const byteRot = await byteBridge.pollEvents();
    expect(byteRot.rotated).toBe(true);
    const compactedLines = (await fs.readFile(byteEventsPath, "utf8")).trim().split("\n");
    expect(compactedLines).toHaveLength(50);
  });

  it("preserves original events.jsonl when rotation rename fails and retries on next poll", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-rot-fail-");
    const eventsPath = path.join(dataDir, EVENTS_LOG_FILENAME);
    const initialLines = Array.from({ length: 12 }, (_, i) => JSON.stringify(makeSampleEvent(i)));
    await fs.writeFile(eventsPath, `${initialLines.join("\n")}\n`, "utf8");

    let failRename = true;
    const bridge = new StateBridge({
      dataDir,
      rotateMaxLines: 10,
      rotateKeepLines: 4,
      sleepFn: async () => undefined,
      renameFn: async (src, dst) => {
        if (failRename) {
          throw makeErrno("EPERM");
        }
        await fs.rename(src, dst);
      },
    });

    const firstPoll = await bridge.pollEvents();
    expect(firstPoll.rotated).toBe(false);
    expect(firstPoll.newEvents).toHaveLength(12);
    expect((await fs.readFile(eventsPath, "utf8")).trim().split("\n")).toHaveLength(12);
    expect(await fs.readdir(dataDir)).toEqual([EVENTS_LOG_FILENAME]);

    failRename = false;
    const secondPoll = await bridge.pollEvents();
    expect(secondPoll.rotated).toBe(true);
    expect((await fs.readFile(eventsPath, "utf8")).trim().split("\n")).toHaveLength(4);
  });

  it("captures all 20 concurrent appends interleaved with pollEvents and writeHealthSnapshot", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-concurrent-");
    const eventsPath = path.join(dataDir, EVENTS_LOG_FILENAME);
    const bridge = new StateBridge({ dataDir });

    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < 20; i += 1) {
      ops.push(fs.appendFile(eventsPath, `${JSON.stringify(makeSampleEvent(i))}\n`, "utf8"));
      if (i % 4 === 0) {
        ops.push(bridge.pollEvents());
        ops.push(bridge.writeHealthSnapshot(makeSnapshotInput({ runningTaskCount: i })));
      }
    }
    await Promise.all(ops);

    await bridge.pollEvents();
    const recent = bridge.getRecentEvents();
    expect(recent).toHaveLength(20);

    const snap = await bridge.readHealthSnapshot();
    expect(snap).not.toBeNull();
    expect(isHealthSnapshot(snap)).toBe(true);
  });

  it("persists and validates Phase 6 Auto-Escalate circuit breaker fields including 0 (no cooldown / unlimited)", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-p6-prefs-");
    const bridge = new StateBridge({ dataDir });

    const defaults = await bridge.readUiPrefs();
    expect(defaults.autoEscalateTaskCooldownMs).toBe(600_000);
    expect(defaults.autoEscalateSessionCooldownMs).toBe(180_000);
    expect(defaults.autoEscalateMaxPerSession).toBe(3);

    const updated = await bridge.writeUiPrefs({
      autoEscalateEnabled: true,
      autoEscalateTaskCooldownMs: 0,
      autoEscalateSessionCooldownMs: 120_000,
      autoEscalateMaxPerSession: 0,
    });
    expect(updated.autoEscalateTaskCooldownMs).toBe(0);
    expect(updated.autoEscalateSessionCooldownMs).toBe(120_000);
    expect(updated.autoEscalateMaxPerSession).toBe(0);

    const reloaded = await new StateBridge({ dataDir }).readUiPrefs();
    expect(reloaded.autoEscalateTaskCooldownMs).toBe(0);
    expect(reloaded.autoEscalateSessionCooldownMs).toBe(120_000);
    expect(reloaded.autoEscalateMaxPerSession).toBe(0);

    await expect(bridge.writeUiPrefs({ autoEscalateMaxPerSession: 150 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UiPrefsValidationFailure &&
        err.errors.some((e) => e.code === "AUTO_ESCALATE_MAX_OUT_OF_RANGE"),
    );

    const reset = await bridge.writeUiPrefs({}, { resetToDefaults: true });
    expect(reset.autoEscalateTaskCooldownMs).toBe(600_000);
    expect(reset.autoEscalateSessionCooldownMs).toBe(180_000);
    expect(reset.autoEscalateMaxPerSession).toBe(3);
  });

  it("serializes concurrent writeUiPrefs calls via prefsWriteChain without losing locale or wrapLinesDefault", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-concurrent-prefs-");
    const bridge = new StateBridge({ dataDir });

    const [localeResult, wrapResult] = await Promise.all([
      bridge.writeUiPrefs({ locale: "zh-CN" }),
      bridge.writeUiPrefs({ wrapLinesDefault: false }),
    ]);

    expect(localeResult.locale).toBe("zh-CN");
    expect(wrapResult.wrapLinesDefault).toBe(false);

    const raw = await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8");
    const parsed: unknown = JSON.parse(raw);
    expect(isUiPrefs(parsed)).toBe(true);
    const reloaded = await new StateBridge({ dataDir }).readUiPrefs();
    expect(reloaded.locale).toBe("zh-CN");
    expect(reloaded.wrapLinesDefault).toBe(false);
  });

  it("sanitizes an unregistered well-formed persisted locale to auto without discarding other prefs", async () => {
    const dataDir = await makeTempDir("agy-vitals-bridge-unregistered-locale-");
    const persistedWithThirdPartyLocale = {
      schemaVersion: 1,
      updatedAt: "2026-12-02T08:00:00.000Z",
      silenceThresholdMs: 42_000,
      deadlockConfirmMs: 90_000,
      autoFollowDefault: false,
      wrapLinesDefault: false,
      autoEscalateEnabled: true,
      governanceStrictPreToolUse: false,
      defaultHealthFilter: "alerts",
      collapseTerminalDefault: false,
      locale: "ja",
    };

    expect(isUiPrefs(persistedWithThirdPartyLocale)).toBe(false);
    await fs.writeFile(
      path.join(dataDir, UI_PREFS_FILENAME),
      JSON.stringify(persistedWithThirdPartyLocale),
      "utf8",
    );

    const bridge = new StateBridge({ dataDir });
    const recovered = await bridge.readUiPrefs();
    expect(recovered.locale).toBe("auto");
    expect(recovered.silenceThresholdMs).toBe(42_000);
    expect(recovered.deadlockConfirmMs).toBe(90_000);
    expect(recovered.autoFollowDefault).toBe(false);
    expect(recovered.wrapLinesDefault).toBe(false);
    expect(recovered.autoEscalateEnabled).toBe(true);
    expect(recovered.governanceStrictPreToolUse).toBe(false);
    expect(recovered.defaultHealthFilter).toBe("alerts");
    expect(recovered.collapseTerminalDefault).toBe(false);

    // Patch validation remains strict against unregistered locale codes
    await expect(bridge.writeUiPrefs({ locale: "ja" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof UiPrefsValidationFailure &&
        err.errors.some((e) => e.code === "INVALID_LOCALE_PREF"),
    );
  });
});
