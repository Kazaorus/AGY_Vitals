import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerRuntimeConfig } from "../../src/server/cli";
import { createVitalsServer } from "../../src/server/mcp/create-server";
import { FallbackNoopProbe } from "../../src/server/probe";
import { TelemetryService } from "../../src/server/telemetry/telemetry-service";
import { TelemetryWatcher } from "../../src/server/telemetry/telemetry-watcher";
import { APP_RESOURCE_MIME, isTelemetrySnapshot, MCP_TOOL_NAMES } from "../../src/shared/index";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function seedConversationTask(
  brainRoot: string,
  conversationId: string,
  taskNumber: number,
  logContent: string,
): Promise<void> {
  const sysGenDir = path.join(brainRoot, conversationId, ".system_generated");
  const logsDir = path.join(sysGenDir, "logs");
  const tasksDir = path.join(sysGenDir, "tasks");
  await Promise.all([
    fs.mkdir(logsDir, { recursive: true }),
    fs.mkdir(tasksDir, { recursive: true }),
  ]);

  const nowIso = new Date().toISOString();
  const taskId = `${conversationId}/task-${taskNumber}`;
  const taskLogPath = path.join(tasksDir, `task-${taskNumber}.log`);
  const transcript = [
    JSON.stringify({
      step_index: 1,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: nowIso,
      content: `Run task-${taskNumber}`,
    }),
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: nowIso,
      tool_calls: [
        {
          name: "run_command",
          args: {
            CommandLine: `"node task-${taskNumber}.js"`,
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      created_at: nowIso,
      content: `Tool is running as a background task with task id: ${taskId}\nTask Description: node task-${taskNumber}.js\nTask Logs: ${taskLogPath}`,
    }),
  ].join("\n");

  await Promise.all([
    fs.writeFile(path.join(logsDir, "transcript.jsonl"), `${transcript}\n`, "utf8"),
    fs.writeFile(taskLogPath, logContent, "utf8"),
  ]);
}

async function createServerFixture(options?: {
  autoStartTelemetry?: boolean;
  idlePauseMs?: number;
  reconcileIntervalMs?: number;
}): Promise<{
  client: Client;
  service: TelemetryService;
  brainRoot: string;
}> {
  const pluginRoot = await makeTempDir("agy-vitals-idle-root-");
  const dataDir = await makeTempDir("agy-vitals-idle-data-");
  const brainRoot = await makeTempDir("agy-vitals-idle-brain-");
  await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
  await fs.writeFile(
    path.join(pluginRoot, "dist", "ui", "app.html"),
    "<!doctype html><html><body>Idle Test</body></html>",
    "utf8",
  );

  const config: ServerRuntimeConfig = {
    pluginRoot,
    dataDir,
    brainRoot,
    env: {},
  };

  const service = new TelemetryService({
    brainRoot,
    dataDir,
    env: {},
    enableChokidar: false,
    osProbe: new FallbackNoopProbe(),
    reconcileIntervalMs: options?.reconcileIntervalMs ?? 30,
    idlePauseMs: options?.idlePauseMs ?? 80,
  });

  const server = createVitalsServer(config, {
    telemetryService: service,
    enableChokidar: false,
    ...(options?.autoStartTelemetry !== undefined
      ? { autoStartTelemetry: options.autoStartTelemetry }
      : {}),
  });
  const client = new Client(
    { name: "idle-lifecycle-test-client", version: "1.0.0" },
    { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  return { client, service, brainRoot };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("lazy telemetry startup & idle auto-pause lifecycle (BUG-2)", () => {
  it("keeps telemetry inactive on cold createVitalsServer() startup by default and honors explicit autoStartTelemetry: true", async () => {
    const startSpy = vi.spyOn(TelemetryWatcher.prototype, "start");
    const reconcileSpy = vi.spyOn(TelemetryWatcher.prototype, "reconcileNow");

    const lazyFixture = await createServerFixture();
    await sleep(120);
    expect(lazyFixture.service.isTelemetryActive()).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
    expect(reconcileSpy).not.toHaveBeenCalled();

    const eagerFixture = await createServerFixture({ autoStartTelemetry: true });
    await sleep(40);
    expect(eagerFixture.service.isTelemetryActive()).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("TelemetryWatcher supports pause() -> start() resume and prevents timer/watcher leak if paused mid-start", async () => {
    const brainRoot = await makeTempDir("agy-vitals-watcher-pause-");
    const watcher = new TelemetryWatcher({
      brainRoot,
      enableChokidar: false,
      reconcileIntervalMs: 25,
    });
    cleanups.push(() => watcher.close());

    let releaseFirstRefresh!: () => void;
    const firstRefreshGate = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });
    const originalRefresh = watcher.refreshActiveSessions.bind(watcher);
    const refreshSpy = vi
      .spyOn(watcher, "refreshActiveSessions")
      .mockImplementationOnce(async (lsIds) => {
        await firstRefreshGate;
        return originalRefresh(lsIds);
      });

    const startPromise = watcher.start();
    const pausePromise = watcher.pause();
    releaseFirstRefresh();
    await Promise.all([startPromise, pausePromise]);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(watcher.isActive()).toBe(false);
    expect((watcher as unknown as { reconcileTimer: unknown }).reconcileTimer).toBeNull();
    expect((watcher as unknown as { watcher: unknown }).watcher).toBeNull();

    const reconcileSpy = vi.spyOn(watcher, "reconcileNow");
    await sleep(80);
    expect(reconcileSpy).not.toHaveBeenCalled();

    await watcher.start();
    expect(watcher.isActive()).toBe(true);
    expect((watcher as unknown as { reconcileTimer: unknown }).reconcileTimer).not.toBeNull();
    await sleep(75);
    expect(reconcileSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    await watcher.pause();
    const countAtPause = reconcileSpy.mock.calls.length;
    await sleep(80);
    expect(reconcileSpy.mock.calls.length).toBe(countAtPause);
    expect(watcher.isActive()).toBe(false);
  });

  it("lazy-starts on vitals_list_tasks, auto-pauses after idlePauseMs with zero background scans, and seamlessly resumes with fresh disk telemetry", async () => {
    const reconcileSpy = vi.spyOn(TelemetryWatcher.prototype, "reconcileNow");
    const { client, service, brainRoot } = await createServerFixture({
      idlePauseMs: 90,
      reconcileIntervalMs: 30,
    });

    expect(service.isTelemetryActive()).toBe(false);

    const firstRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(firstRes.isError).not.toBe(true);
    expect(service.isTelemetryActive()).toBe(true);

    // Wait beyond idlePauseMs so TelemetryService pauses TelemetryWatcher automatically.
    await sleep(180);
    expect(service.isTelemetryActive()).toBe(false);
    const callsAfterPause = reconcileSpy.mock.calls.length;

    // Confirm zero background fs.stat reconciliation runs while idle-paused.
    await sleep(120);
    expect(reconcileSpy.mock.calls.length).toBe(callsAfterPause);

    // Write a brand-new conversation + task log while paused, then invoke vitals_list_tasks again.
    const convId = "99999999-9999-4999-8999-999999999999";
    await seedConversationTask(brainRoot, convId, 99, "Building task-99 output...\n");

    const resumedRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane", conversationId: convId },
    });
    expect(resumedRes.isError).not.toBe(true);
    expect(service.isTelemetryActive()).toBe(true);
    expect(isTelemetrySnapshot(resumedRes.structuredContent)).toBe(true);
    if (isTelemetrySnapshot(resumedRes.structuredContent)) {
      const hasTask99 = resumedRes.structuredContent.tasks.some(
        (task) => task.conversationId === convId && task.taskKey === `${convId}/task-99`,
      );
      expect(hasTask99).toBe(true);
    }
  });

  it("deduplicates concurrent getSnapshot() lazy-start/resume calls into a single TelemetryWatcher.start()", async () => {
    const startSpy = vi.spyOn(TelemetryWatcher.prototype, "start");
    const { service } = await createServerFixture({
      idlePauseMs: 80,
      reconcileIntervalMs: 40,
    });

    const batch1 = await Promise.all([
      service.getSnapshot(),
      service.getSnapshot(),
      service.getSnapshot(),
    ]);
    expect(batch1).toHaveLength(3);
    expect(startSpy).toHaveBeenCalledTimes(1);

    await sleep(160);
    expect(service.isTelemetryActive()).toBe(false);

    const batch2 = await Promise.all([
      service.getSnapshot(),
      service.getSnapshot(),
      service.getSnapshot(),
    ]);
    expect(batch2).toHaveLength(3);
    expect(startSpy).toHaveBeenCalledTimes(2);
  });

  it("closes idempotently from cold, active, and idle-paused states without leaking timers", async () => {
    for (const mode of ["cold", "active", "paused"] as const) {
      const dataDir = await makeTempDir(`agy-vitals-close-${mode}-data-`);
      const brainRoot = await makeTempDir(`agy-vitals-close-${mode}-brain-`);
      const service = new TelemetryService({
        dataDir,
        brainRoot,
        enableChokidar: false,
        osProbe: new FallbackNoopProbe(),
        idlePauseMs: 70,
        reconcileIntervalMs: 25,
      });

      if (mode === "active") {
        await service.getSnapshot();
        expect(service.isTelemetryActive()).toBe(true);
      } else if (mode === "paused") {
        await service.getSnapshot();
        await sleep(150);
        expect(service.isTelemetryActive()).toBe(false);
      } else {
        expect(service.isTelemetryActive()).toBe(false);
      }

      await expect(service.close()).resolves.toBeUndefined();
      await expect(service.close()).resolves.toBeUndefined();
      expect(service.isTelemetryActive()).toBe(false);
    }
  });
});
