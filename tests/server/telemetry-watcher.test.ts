import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TelemetryWatcher } from "../../src/server/telemetry/telemetry-watcher";

const tempDirs: string[] = [];
const activeWatchers: TelemetryWatcher[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(activeWatchers.splice(0, activeWatchers.length).map((w) => w.close()));
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("TelemetryWatcher", () => {
  it("watches only whitelisted subpaths and ignores 2,000+ fake steps/ files", async () => {
    const brainRoot = await makeTempDir("agy-watcher-iso-");
    const convId = "conv-active-1";
    const sysGen = path.join(brainRoot, convId, ".system_generated");

    await fs.mkdir(path.join(sysGen, "logs"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "tasks"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "subagents"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "messages", "undelivered"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "steps"), { recursive: true });

    await fs.writeFile(path.join(sysGen, "logs", "transcript.jsonl"), "", "utf8");
    await Promise.all(
      Array.from({ length: 2050 }, (_, i) =>
        fs.writeFile(path.join(sysGen, "steps", `step-${i}.json`), "{}", "utf8"),
      ),
    );

    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: true,
      reconcileIntervalMs: 60_000,
    });
    activeWatchers.push(watcher);

    await watcher.start();

    const watchedPaths = watcher.getWatchedPaths();
    expect(watchedPaths).toHaveLength(4);
    expect(watchedPaths.some((p) => p.includes(`${path.sep}steps`))).toBe(false);
    expect(watchedPaths.some((p) => p.endsWith(path.join("logs", "transcript.jsonl")))).toBe(true);
    expect(watchedPaths.some((p) => p.endsWith("tasks"))).toBe(true);
    expect(watchedPaths.some((p) => p.endsWith("subagents"))).toBe(true);
    expect(watchedPaths.some((p) => p.endsWith(path.join("messages", "undelivered")))).toBe(true);
  });

  it("reconciles incremental transcript lines and task log byte growth cleanly", async () => {
    const brainRoot = await makeTempDir("agy-watcher-reconcile-");
    const convId = "conv-active-2";
    const sysGen = path.join(brainRoot, convId, ".system_generated");

    await fs.mkdir(path.join(sysGen, "logs"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "tasks"), { recursive: true });

    const transcriptPath = path.join(sysGen, "logs", "transcript.jsonl");
    const taskLogPath = path.join(sysGen, "tasks", "task-11.log");

    await fs.writeFile(transcriptPath, "", "utf8");
    await fs.writeFile(taskLogPath, "starting...\n", "utf8");

    const onChange = vi.fn();
    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: true,
      reconcileIntervalMs: 60_000,
      onChange,
    });
    activeWatchers.push(watcher);

    await watcher.start();

    // Append background task start in transcript.jsonl + bytes in task-11.log
    const plannerLine = JSON.stringify({
      step_index: 10,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-27T01:10:00Z",
      tool_calls: [
        {
          name: "run_command",
          args: { CommandLine: '"npm run test:watch"', toolSummary: '"Watch tests"' },
        },
      ],
    });
    const genericLine = JSON.stringify({
      step_index: 11,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-11-27T01:10:01Z",
      content: `Tool is running as a background task with task id: ${convId}/task-11\nTask Description: npm run test:watch`,
    });

    await fs.appendFile(transcriptPath, `${plannerLine}\n${genericLine}\n`, "utf8");
    await fs.appendFile(taskLogPath, "running 10 tests...\n", "utf8");

    const snapshots1 = await watcher.reconcileNow();
    expect(snapshots1).toHaveLength(1);
    const task11 = snapshots1[0]?.tasks.find((t) => t.taskKey === `${convId}/task-11`);
    expect(task11).toBeDefined();
    expect(task11?.status).toBe("running");
    expect(task11?.title).toBe("Watch tests");
    expect(task11?.logBytes).toBeGreaterThan(12);
    expect(onChange).toHaveBeenCalled();

    // Append completion SYSTEM_MESSAGE
    const doneLine = JSON.stringify({
      step_index: 12,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-11-27T01:10:15Z",
      content: `[Message] timestamp=2026-11-27T01:10:15Z sender=${convId}/task-11 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-11" finished with result:\nCommand exited with code 0.`,
    });
    await fs.appendFile(transcriptPath, `${doneLine}\n`, "utf8");

    const snapshots2 = await watcher.reconcileNow();
    const completedTask11 = snapshots2[0]?.tasks.find((t) => t.taskKey === `${convId}/task-11`);
    expect(completedTask11?.status).toBe("completed");
    expect(completedTask11?.exitCode).toBe(0);
  });

  it("runs periodic fs.stat reconciliation, refreshes LS sessions, and closes cleanly", async () => {
    const brainRoot = await makeTempDir("agy-watcher-timer-");
    const conv1 = "conv-timer-1";
    const conv2 = "conv-timer-2";
    await fs.mkdir(path.join(brainRoot, conv1, ".system_generated", "tasks"), { recursive: true });
    const conv2TasksDir = path.join(brainRoot, conv2, ".system_generated", "tasks");
    await fs.mkdir(conv2TasksDir, { recursive: true });
    const staleSec = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    await fs.utimes(conv2TasksDir, staleSec, staleSec);

    const taskLogPath = path.join(brainRoot, conv1, ".system_generated", "tasks", "task-1.log");
    await fs.writeFile(taskLogPath, "line 1\n", "utf8");

    const onChange = vi.fn();
    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: false,
      reconcileIntervalMs: 60,
      onChange,
    });
    activeWatchers.push(watcher);

    await watcher.start();
    expect(watcher.getWatchedPaths()).toHaveLength(4);
    const initialCalls = onChange.mock.calls.length;

    await fs.appendFile(taskLogPath, "line 2 with extra bytes\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 180));

    expect(onChange.mock.calls.length).toBeGreaterThan(initialCalls);
    const snap = watcher.getSessionSnapshots().find((s) => s.conversationId === conv1);
    expect(snap?.tasks[0]?.logBytes).toBeGreaterThan(10);

    await watcher.refreshActiveSessions(new Set([conv2]));
    expect(watcher.getWatchedPaths()).toHaveLength(8);

    await watcher.close();
    expect(watcher.getWatchedPaths()).toEqual([]);
  });

  it("refreshes annotation title from sibling annotations/<id>.pbtxt during reconciliation", async () => {
    const antigravityDir = await makeTempDir("agy-watcher-pbtxt-");
    const brainRoot = path.join(antigravityDir, "brain");
    const annotationsDir = path.join(antigravityDir, "annotations");
    const convId = "conv-pbtxt-1";
    const logsDir = path.join(brainRoot, convId, ".system_generated", "logs");

    await fs.mkdir(logsDir, { recursive: true });
    await fs.mkdir(annotationsDir, { recursive: true });
    await fs.writeFile(
      path.join(logsDir, "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-27T01:00:00Z",
        content: "<USER_REQUEST>Initial prompt fallback</USER_REQUEST>",
      })}\n`,
      "utf8",
    );

    const onChange = vi.fn();
    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: false,
      reconcileIntervalMs: 60_000,
      onChange,
    });
    activeWatchers.push(watcher);

    await watcher.start();
    expect(watcher.getSessionSnapshots()[0]?.sessionTitle).toBe("Initial prompt fallback");
    const callsAfterStart = onChange.mock.calls.length;

    await fs.writeFile(
      path.join(annotationsDir, `${convId}.pbtxt`),
      'title:"Official Sidebar Title"  last_user_view_time:{seconds:1795762363}',
      "utf8",
    );

    const snapshots = await watcher.reconcileNow();
    expect(snapshots[0]?.annotationTitle).toBe("Official Sidebar Title");
    expect(snapshots[0]?.sessionTitle).toBe("Official Sidebar Title");
    expect(onChange.mock.calls.length).toBeGreaterThan(callsAfterStart);
  });

  it("records transcriptUpdatedAtMs strictly from transcript.jsonl mtime and ignores task log writes (D-09)", async () => {
    const brainRoot = await makeTempDir("agy-watcher-mtime-");
    const convId = "conv-mtime-1";
    const sysGen = path.join(brainRoot, convId, ".system_generated");
    const transcriptPath = path.join(sysGen, "logs", "transcript.jsonl");
    const taskLogPath = path.join(sysGen, "tasks", "task-7.log");

    await fs.mkdir(path.join(sysGen, "logs"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "tasks"), { recursive: true });
    await fs.writeFile(transcriptPath, "", "utf8");
    await fs.writeFile(taskLogPath, "initial\n", "utf8");

    const tTranscript = new Date("2026-12-01T10:00:00.000Z");
    const tTaskNewer = new Date("2026-12-01T12:00:00.000Z");
    await fs.utimes(transcriptPath, tTranscript, tTranscript);
    await fs.utimes(taskLogPath, tTaskNewer, tTaskNewer);

    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: false,
      reconcileIntervalMs: 60_000,
    });
    activeWatchers.push(watcher);

    await watcher.start();
    const snap1 = watcher.getSessionSnapshots()[0];
    expect(snap1?.transcriptUpdatedAtMs).toBe(tTranscript.getTime());

    // Write newer bytes to task log only — transcriptUpdatedAtMs must remain pinned to transcript.jsonl
    await fs.appendFile(taskLogPath, "more output\n", "utf8");
    const tTaskNewest = new Date("2026-12-01T14:00:00.000Z");
    await fs.utimes(taskLogPath, tTaskNewest, tTaskNewest);

    const snap2 = (await watcher.reconcileNow())[0];
    expect(snap2?.transcriptUpdatedAtMs).toBe(tTranscript.getTime());

    // Advance transcript.jsonl mtime — transcriptUpdatedAtMs must update to match
    const tTranscriptNew = new Date("2026-12-01T15:00:00.000Z");
    await fs.utimes(transcriptPath, tTranscriptNew, tTranscriptNew);

    const snap3 = (await watcher.reconcileNow())[0];
    expect(snap3?.transcriptUpdatedAtMs).toBe(tTranscriptNew.getTime());
  });
});
