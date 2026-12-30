import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerRuntimeConfig } from "../../src/server/cli";
import { createVitalsServer } from "../../src/server/mcp/create-server";
import { TelemetryService } from "../../src/server/telemetry/telemetry-service";
import { registerLocalePack, resetLocaleRegistryForTests } from "../../src/shared/i18n/index";
import {
  type AnalyticsClearResult,
  type AnalyticsQueryResult,
  APP_RESOURCE_MIME,
  type BridgeEvent,
  DEFAULT_UI_PREFS,
  EVENTS_LOG_FILENAME,
  HEALTH_SNAP_FILENAME,
  isHealthSnapshot,
  isLogTailResponse,
  isTelemetrySnapshot,
  isUiPrefs,
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  MAX_ANALYTICS_PAYLOAD_BYTES,
  MAX_LOG_TAIL_RESPONSE_BYTES,
  MCP_TOOL_NAMES,
  RESCUE_AUDIT_FILENAME,
  type RescueAuditEntry,
  TASK_HISTORY_FILENAME,
  UI_PREFS_FILENAME,
  type UiPrefs,
} from "../../src/shared/index";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "..", "fixtures", "telemetry");
const CONV_ID = "11111111-1111-4111-8111-111111111111";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function seedFixtureConversation(
  brainRoot: string,
  options: { clearPendingApproval?: boolean; rebaseTimestampsToNow?: boolean } = {},
): Promise<{
  task3LogPath: string;
  task7LogPath: string;
}> {
  const sysGenDir = path.join(brainRoot, CONV_ID, ".system_generated");
  const logsDir = path.join(sysGenDir, "logs");
  const tasksDir = path.join(sysGenDir, "tasks");
  const subagentsDir = path.join(sysGenDir, "subagents");
  const undeliveredDir = path.join(sysGenDir, "messages", "undelivered");

  await Promise.all([
    fs.mkdir(logsDir, { recursive: true }),
    fs.mkdir(tasksDir, { recursive: true }),
    fs.mkdir(subagentsDir, { recursive: true }),
    fs.mkdir(undeliveredDir, { recursive: true }),
  ]);

  const [transcriptRaw, ansiLogRaw, subagentRaw] = await Promise.all([
    fs.readFile(path.join(FIXTURES_DIR, "transcript-sample.jsonl"), "utf8"),
    fs.readFile(path.join(FIXTURES_DIR, "task-log-ansi-sample.log"), "utf8"),
    fs.readFile(path.join(FIXTURES_DIR, "subagent-sample.json"), "utf8"),
  ]);

  const baseTranscriptContent = options.clearPendingApproval
    ? `${transcriptRaw.trimEnd()}\n{"step_index":11,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-11-27T01:07:30Z","content":"Proceed"}\n`
    : transcriptRaw;

  const transcriptContent = options.rebaseTimestampsToNow
    ? (() => {
        const anchorMs = Date.parse("2026-11-27T01:10:00Z");
        const deltaMs = Date.now() - 600_000 - anchorMs;
        return baseTranscriptContent.replace(/2026-11-27T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (iso) =>
          new Date(Date.parse(iso) + deltaMs).toISOString(),
        );
      })()
    : baseTranscriptContent;

  const subagents = JSON.parse(subagentRaw) as Array<{ conversationId: string }>;
  const task3LogPath = path.join(tasksDir, "task-3.log");
  const task7LogPath = path.join(tasksDir, "task-7.log");

  await Promise.all([
    fs.writeFile(path.join(logsDir, "transcript.jsonl"), transcriptContent, "utf8"),
    fs.writeFile(task3LogPath, ansiLogRaw, "utf8"),
    fs.writeFile(task7LogPath, "Build failed with 1 error.\n", "utf8"),
    fs.writeFile(
      path.join(subagentsDir, `${subagents[0].conversationId}.json`),
      JSON.stringify(subagents[0]),
      "utf8",
    ),
    // Undelivered message file has no .json extension in Antigravity brain storage.
    fs.writeFile(path.join(undeliveredDir, "deadbeef-0000-4000-8000-000000000001"), "{}", "utf8"),
  ]);

  return { task3LogPath, task7LogPath };
}

async function createConnectedTelemetryServer(options?: {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  enableChokidar?: boolean;
}) {
  const pluginRoot = await makeTempDir("agy-vitals-telem-root-");
  const dataDir = await makeTempDir("agy-vitals-telem-data-");
  const brainRoot = await makeTempDir("agy-vitals-telem-brain-");
  await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
  await fs.writeFile(
    path.join(pluginRoot, "dist", "ui", "app.html"),
    "<!doctype html><html><body>Telemetry Test</body></html>",
    "utf8",
  );

  const config: ServerRuntimeConfig = {
    dataDir,
    pluginRoot,
    brainRoot,
    env: options?.env ?? {},
  };

  const telemetryService = new TelemetryService({
    brainRoot,
    dataDir,
    env: config.env,
    fetchFn: options?.fetchFn,
    enableChokidar: options?.enableChokidar ?? false,
  });

  const server = createVitalsServer(config, {
    telemetryService,
    autoStartTelemetry: false,
  });
  const client = new Client(
    { name: "telemetry-e2e-client", version: "1.0.0" },
    { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  return { client, server, telemetryService, dataDir, brainRoot };
}

afterEach(async () => {
  resetLocaleRegistryForTests();
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Phase 2 Telemetry MCP tools end-to-end", () => {
  it("fuses Hook events.jsonl, ConversationService, and .system_generated telemetry into vitals_list_tasks and health-snap.json", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          conversations: [
            {
              id: CONV_ID,
              annotations: { title: "Phase 2 E2E Session" },
              state: {
                runState: "RUN_STATE_RUNNING",
                updateTime: "2026-11-27T01:08:00.000Z",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { client, dataDir, brainRoot } = await createConnectedTelemetryServer({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf_e2e_token_12345",
      },
      fetchFn: mockFetch,
    });

    await seedFixtureConversation(brainRoot, { clearPendingApproval: true });

    const hookEvent: BridgeEvent = {
      schemaVersion: 1,
      ts: "2026-11-27T01:00:02.500Z",
      hookEventName: "PreToolUse",
      conversationId: CONV_ID,
      stepIdx: 3,
      toolCallId: "call-e2e-task-3",
      toolName: "run_command",
      commandPreview: "npm test",
      decision: "allow",
    };
    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${JSON.stringify(hookEvent)}\n`,
      "utf8",
    );

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });

    expect(result.isError).not.toBe(true);
    expect(isTelemetrySnapshot(result.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(result.structuredContent)) {
      return;
    }

    const snapshot = result.structuredContent;
    expect(snapshot.conversationStatus.mode).toBe("ls_and_fs");
    expect(snapshot.summary.activeSessionCount).toBe(1);
    expect(snapshot.summary.undeliveredCount).toBe(1);
    expect(snapshot.summary.discrepancyCount).toBeGreaterThan(0);

    const task3 = snapshot.tasks.find((task) => task.taskKey === `${CONV_ID}/task-3`);
    expect(task3).toBeDefined();
    expect(task3?.status).toBe("completed");
    expect(task3?.hookToolCallId).toBe("call-e2e-task-3");
    expect(task3?.dualSource.hasDiscrepancy).toBe(true);
    expect(task3?.dualSource.discrepancy?.label).toBe("LS: RUNNING / FS: Completed");

    const task7 = snapshot.tasks.find((task) => task.taskKey === `${CONV_ID}/task-7`);
    expect(task7?.status).toBe("failed");
    expect(task7?.dualSource.discrepancy?.label).toBe("LS: RUNNING / FS: Failed");

    const healthSnapRaw = await fs.readFile(path.join(dataDir, HEALTH_SNAP_FILENAME), "utf8");
    const healthSnap: unknown = JSON.parse(healthSnapRaw);
    expect(isHealthSnapshot(healthSnap)).toBe(true);
    if (isHealthSnapshot(healthSnap)) {
      expect(healthSnap.revision).toBe(1);
      expect(healthSnap.activeSessionCount).toBe(1);
      expect(healthSnap.discrepancyCount).toBeGreaterThan(0);
    }
  });

  it("enforces < 64 KB budget, earlier/follow pagination, truncation reset, and brainRoot path guard on vitals_read_log_tail", async () => {
    const { client, brainRoot } = await createConnectedTelemetryServer();
    const { task3LogPath } = await seedFixtureConversation(brainRoot);

    const lines: string[] = [];
    for (let i = 0; i < 1200; i += 1) {
      lines.push(
        `[line-${String(i).padStart(4, "0")}] 0123456789abcdef0123456789abcdef0123456789abcdef`,
      );
    }
    const bigLog = `${lines.join("\n")}\n`;
    await fs.writeFile(task3LogPath, bigLog, "utf8");
    const initialSize = Buffer.byteLength(bigLog, "utf8");
    expect(initialSize).toBeGreaterThan(64 * 1024);

    // 1. Initial tail load (32 KB default)
    const tailRes = await client.callTool({
      name: MCP_TOOL_NAMES.READ_LOG_TAIL,
      arguments: {
        logPath: task3LogPath,
        mode: "tail",
        chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
      },
    });
    expect(tailRes.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(tailRes), "utf8")).toBeLessThan(
      MAX_LOG_TAIL_RESPONSE_BYTES,
    );
    expect(isLogTailResponse(tailRes.structuredContent)).toBe(true);
    if (!isLogTailResponse(tailRes.structuredContent)) {
      return;
    }

    const tailPayload = tailRes.structuredContent;
    expect(tailPayload.ok).toBe(true);
    expect(tailPayload.hasEarlier).toBe(true);
    expect(tailPayload.endOffset).toBe(initialSize);
    expect(tailPayload.content).toContain("line-1199");

    // 2. Load earlier 32 KB chunk
    const earlierRes = await client.callTool({
      name: MCP_TOOL_NAMES.READ_LOG_TAIL,
      arguments: {
        logPath: task3LogPath,
        mode: "earlier",
        cursorOffset: tailPayload.startOffset,
        chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
      },
    });
    expect(Buffer.byteLength(JSON.stringify(earlierRes), "utf8")).toBeLessThan(
      MAX_LOG_TAIL_RESPONSE_BYTES,
    );
    expect(isLogTailResponse(earlierRes.structuredContent)).toBe(true);
    if (!isLogTailResponse(earlierRes.structuredContent)) {
      return;
    }
    expect(earlierRes.structuredContent.ok).toBe(true);
    expect(earlierRes.structuredContent.endOffset).toBe(tailPayload.startOffset);

    // 3. Follow appended output
    await fs.appendFile(task3LogPath, "[line-1200] newly streamed line\n", "utf8");
    const followRes = await client.callTool({
      name: MCP_TOOL_NAMES.READ_LOG_TAIL,
      arguments: {
        logPath: task3LogPath,
        mode: "follow",
        cursorOffset: tailPayload.endOffset,
      },
    });
    expect(isLogTailResponse(followRes.structuredContent)).toBe(true);
    if (isLogTailResponse(followRes.structuredContent)) {
      expect(followRes.structuredContent.ok).toBe(true);
      expect(followRes.structuredContent.truncated).toBe(false);
      expect(followRes.structuredContent.content).toContain("[line-1200] newly streamed line");
    }

    // 4. Truncation reset when log file shrinks below cursorOffset
    await fs.writeFile(task3LogPath, "rotated log line 0\n", "utf8");
    const rotatedRes = await client.callTool({
      name: MCP_TOOL_NAMES.READ_LOG_TAIL,
      arguments: {
        logPath: task3LogPath,
        mode: "follow",
        cursorOffset: tailPayload.endOffset,
      },
    });
    expect(isLogTailResponse(rotatedRes.structuredContent)).toBe(true);
    if (isLogTailResponse(rotatedRes.structuredContent)) {
      expect(rotatedRes.structuredContent.ok).toBe(true);
      expect(rotatedRes.structuredContent.truncated).toBe(true);
      expect(rotatedRes.structuredContent.startOffset).toBe(0);
      expect(rotatedRes.structuredContent.content).toBe("rotated log line 0\n");
    }

    // 5. Reject out-of-bounds path traversal
    const outsidePath = path.join(os.tmpdir(), "outside-brain-root.log");
    const escapeRes = await client.callTool({
      name: MCP_TOOL_NAMES.READ_LOG_TAIL,
      arguments: {
        logPath: outsidePath,
        mode: "tail",
      },
    });
    expect(isLogTailResponse(escapeRes.structuredContent)).toBe(true);
    if (isLogTailResponse(escapeRes.structuredContent)) {
      expect(escapeRes.structuredContent.ok).toBe(false);
      expect(escapeRes.structuredContent.errorCode).toBe("PATH_OUTSIDE_BRAIN_ROOT");
    }
  });

  it("gracefully degrades to fs_only when LS is unreachable and recovers on vitals_retry_conversation", async () => {
    let lsHealthy = false;
    const mockFetch = vi.fn(async () => {
      if (!lsHealthy) {
        throw new Error("connect ECONNREFUSED 127.0.0.1:5387");
      }
      return new Response(
        JSON.stringify({
          conversations: [
            {
              id: CONV_ID,
              annotations: { title: "Recovered LS Session" },
              state: { runState: "RUN_STATE_RUNNING" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { client, brainRoot } = await createConnectedTelemetryServer({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf_retry_token",
      },
      fetchFn: mockFetch,
    });
    await seedFixtureConversation(brainRoot, { clearPendingApproval: true });

    const degradedRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: {},
    });
    expect(degradedRes.isError).not.toBe(true);
    expect(isTelemetrySnapshot(degradedRes.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(degradedRes.structuredContent)) {
      return;
    }
    expect(degradedRes.structuredContent.conversationStatus.mode).toBe("fs_only");
    expect(degradedRes.structuredContent.conversationStatus.degradedReason).toBe("unreachable");
    expect(degradedRes.structuredContent.tasks.length).toBeGreaterThan(0);

    // Flip LS healthy and manually retry via vitals_retry_conversation (bypasses cooldown).
    lsHealthy = true;
    const retryRes = await client.callTool({
      name: MCP_TOOL_NAMES.RETRY_CONVERSATION,
      arguments: { surface: "aux_pane" },
    });
    expect(retryRes.isError).not.toBe(true);
    expect(isTelemetrySnapshot(retryRes.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(retryRes.structuredContent)) {
      return;
    }
    expect(retryRes.structuredContent.conversationStatus.mode).toBe("ls_and_fs");
    expect(retryRes.structuredContent.summary.discrepancyCount).toBeGreaterThan(0);
  });

  it("closes TelemetryWatcher chokidar handles and reconcile intervals cleanly on server.close()", async () => {
    const pluginRoot = await makeTempDir("agy-vitals-close-root-");
    const dataDir = await makeTempDir("agy-vitals-close-data-");
    const brainRoot = await makeTempDir("agy-vitals-close-brain-");
    await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
    await fs.writeFile(path.join(pluginRoot, "dist", "ui", "app.html"), "<html></html>", "utf8");
    await seedFixtureConversation(brainRoot, { clearPendingApproval: true });

    const service = new TelemetryService({
      brainRoot,
      dataDir,
      env: {},
      enableChokidar: true,
      reconcileIntervalMs: 5_000,
    });
    const closeSpy = vi.spyOn(service, "close");

    const server = createVitalsServer(
      {
        dataDir,
        pluginRoot,
        brainRoot,
        env: {},
      },
      { telemetryService: service, autoStartTelemetry: true },
    );

    const client = new Client(
      { name: "close-test-client", version: "1.0.0" },
      { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const listRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: {},
    });
    expect(listRes.isError).not.toBe(true);

    await client.close();
    await server.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Idempotent second dispose/close should not throw.
    await expect(service.dispose()).resolves.toBeUndefined();
  });
});

describe("Phase 5 UI preferences MCP tools & hasPendingApproval E2E", () => {
  it("persists vitals_update_prefs across server restarts and resets with resetToDefaults", async () => {
    const pluginRoot = await makeTempDir("agy-vitals-p5-prefs-root-");
    const dataDir = await makeTempDir("agy-vitals-p5-prefs-data-");
    const brainRoot = await makeTempDir("agy-vitals-p5-prefs-brain-");
    await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
    await fs.writeFile(path.join(pluginRoot, "dist", "ui", "app.html"), "<html></html>", "utf8");

    const openSession = async () => {
      const config: ServerRuntimeConfig = { dataDir, pluginRoot, brainRoot, env: {} };
      const telemetryService = new TelemetryService({
        brainRoot,
        dataDir,
        env: {},
        enableChokidar: false,
      });
      const server = createVitalsServer(config, {
        telemetryService,
        autoStartTelemetry: false,
      });
      const client = new Client(
        { name: "p5-prefs-client", version: "1.0.0" },
        { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      return {
        client,
        close: async () => {
          await client.close();
          await server.close();
        },
      };
    };

    const s1 = await openSession();
    try {
      const initialRes = await s1.client.callTool({
        name: MCP_TOOL_NAMES.GET_PREFS,
        arguments: {},
      });
      expect(initialRes.isError).not.toBe(true);
      expect(isUiPrefs(initialRes.structuredContent)).toBe(true);
      expect(initialRes.structuredContent).toMatchObject(DEFAULT_UI_PREFS);

      const updateRes = await s1.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: {
          silenceThresholdMs: 10_000,
          deadlockConfirmMs: 25_000,
          defaultHealthFilter: "alerts",
          collapseTerminalDefault: false,
          governanceStrictPreToolUse: false,
          autoEscalateEnabled: true,
        },
      });
      expect(updateRes.isError).not.toBe(true);
      expect(isUiPrefs(updateRes.structuredContent)).toBe(true);
      const updated = updateRes.structuredContent as UiPrefs;
      expect(updated.silenceThresholdMs).toBe(10_000);
      expect(updated.deadlockConfirmMs).toBe(25_000);
      expect(updated.defaultHealthFilter).toBe("alerts");
      expect(updated.collapseTerminalDefault).toBe(false);
      expect(updated.governanceStrictPreToolUse).toBe(false);
      expect(updated.autoEscalateEnabled).toBe(true);
    } finally {
      await s1.close();
    }

    const s2 = await openSession();
    try {
      const reloadedRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.GET_PREFS,
        arguments: {},
      });
      expect(reloadedRes.isError).not.toBe(true);
      expect(reloadedRes.structuredContent).toMatchObject({
        silenceThresholdMs: 10_000,
        deadlockConfirmMs: 25_000,
        defaultHealthFilter: "alerts",
        collapseTerminalDefault: false,
        governanceStrictPreToolUse: false,
        autoEscalateEnabled: true,
      });

      const legacyFilterRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { defaultHealthFilter: "DONE" },
      });
      expect(legacyFilterRes.isError).not.toBe(true);
      expect((legacyFilterRes.structuredContent as UiPrefs).defaultHealthFilter).toBe("terminal");

      const resetRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { resetToDefaults: true },
      });
      expect(resetRes.isError).not.toBe(true);
      expect(resetRes.structuredContent).toMatchObject(DEFAULT_UI_PREFS);
    } finally {
      await s2.close();
    }
  });

  it("rejects invalid vitals_update_prefs patches without corrupting disk, refreshes thresholds immediately, and forwards hasPendingApproval", async () => {
    const { client, dataDir, brainRoot } = await createConnectedTelemetryServer();
    await seedFixtureConversation(brainRoot, { clearPendingApproval: false });

    const sysGenDir = path.join(brainRoot, CONV_ID, ".system_generated");
    const task12LogPath = path.join(sysGenDir, "tasks", "task-12.log");
    await fs.writeFile(task12LogPath, "still running quietly\n", "utf8");
    const twelveSecAgo = new Date(Date.now() - 12_000);
    await fs.utimes(task12LogPath, twelveSecAgo, twelveSecAgo);
    await fs.appendFile(
      path.join(sysGenDir, "logs", "transcript.jsonl"),
      `${JSON.stringify({
        step_index: 12,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(Date.now() - 14_000).toISOString(),
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-12\nTask Description: silent test task`,
      })}\n`,
      "utf8",
    );

    const approvalConvId = "33333333-3333-4333-8333-333333333333";
    const approvalLogsDir = path.join(brainRoot, approvalConvId, ".system_generated", "logs");
    await fs.mkdir(approvalLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(approvalLogsDir, "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(Date.now() - 5_000).toISOString(),
          content: "Deploy carefully",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date(Date.now() - 2_000).toISOString(),
          tool_calls: [
            {
              name: "ask_question",
              args: {
                questions: JSON.stringify([
                  {
                    question: "Proceed with release?",
                    options: ["Yes", "No"],
                    is_multi_select: false,
                  },
                ]),
              },
            },
          ],
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const baselineUpdate = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: {
        silenceThresholdMs: 15_000,
        deadlockConfirmMs: 30_000,
      },
    });
    expect(baselineUpdate.isError).not.toBe(true);
    const prefsDiskBefore = await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8");

    const deadlockBelowRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: {
        silenceThresholdMs: 60_000,
        deadlockConfirmMs: 30_000,
      },
    });
    expect(deadlockBelowRes.isError).toBe(true);
    expect(JSON.stringify(deadlockBelowRes.content)).toContain(
      "Deadlock confirmation must be greater than or equal to silence threshold.",
    );

    const outOfRangeRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: { silenceThresholdMs: 2_000 },
    });
    expect(outOfRangeRes.isError).toBe(true);
    expect(JSON.stringify(outOfRangeRes.content)).toContain(
      "Silence threshold must be between 5 and 120 seconds.",
    );

    const prefsDiskAfter = await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8");
    expect(prefsDiskAfter).toBe(prefsDiskBefore);

    const listBefore = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "global" },
    });
    expect(isTelemetrySnapshot(listBefore.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(listBefore.structuredContent)) {
      return;
    }
    const approvalSession = listBefore.structuredContent.sessions.find(
      (s) => s.conversationId === approvalConvId,
    );
    expect(approvalSession?.tasks).toHaveLength(0);
    expect(approvalSession?.hasPendingApproval).toBe(true);
    const task12Before = listBefore.structuredContent.tasks.find(
      (t) => t.taskKey === `${CONV_ID}/task-12`,
    );
    expect(task12Before?.status).toBe("running");

    const lowerThresholdRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: { silenceThresholdMs: 10_000 },
    });
    expect(lowerThresholdRes.isError).not.toBe(true);

    const listAfter = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(isTelemetrySnapshot(listAfter.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(listAfter.structuredContent)) {
      return;
    }
    const task12After = listAfter.structuredContent.tasks.find(
      (t) => t.taskKey === `${CONV_ID}/task-12`,
    );
    expect(task12After?.status).toBe("silent");
  }, 15_000);
});

describe("Phase 7 locale preferences & dynamic locale allowlist E2E", () => {
  it("persists locale across restarts, resets to auto, rejects unregistered locales, and allows dynamically registered locales", async () => {
    const pluginRoot = await makeTempDir("agy-vitals-p7-prefs-root-");
    const dataDir = await makeTempDir("agy-vitals-p7-prefs-data-");
    const brainRoot = await makeTempDir("agy-vitals-p7-prefs-brain-");
    await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
    await fs.writeFile(path.join(pluginRoot, "dist", "ui", "app.html"), "<html></html>", "utf8");

    const openSession = async () => {
      const config: ServerRuntimeConfig = { dataDir, pluginRoot, brainRoot, env: {} };
      const telemetryService = new TelemetryService({
        brainRoot,
        dataDir,
        env: {},
        enableChokidar: false,
      });
      const server = createVitalsServer(config, {
        telemetryService,
        autoStartTelemetry: false,
      });
      const client = new Client(
        { name: "p7-prefs-client", version: "1.0.0" },
        { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      return {
        client,
        close: async () => {
          await client.close();
          await server.close();
        },
      };
    };

    const s1 = await openSession();
    try {
      const initialRes = await s1.client.callTool({
        name: MCP_TOOL_NAMES.GET_PREFS,
        arguments: {},
      });
      expect(initialRes.isError).not.toBe(true);
      expect((initialRes.structuredContent as UiPrefs).locale).toBe("auto");

      const updateRes = await s1.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { locale: "zh-CN" },
      });
      expect(updateRes.isError).not.toBe(true);
      expect((updateRes.structuredContent as UiPrefs).locale).toBe("zh-CN");
      expect(JSON.stringify(updateRes.content)).toContain("locale=zh-CN");
    } finally {
      await s1.close();
    }

    const s2 = await openSession();
    try {
      const reloadedRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.GET_PREFS,
        arguments: {},
      });
      expect(reloadedRes.isError).not.toBe(true);
      expect((reloadedRes.structuredContent as UiPrefs).locale).toBe("zh-CN");

      const prefsDiskBefore = await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8");

      const invalidRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { locale: "bogus-xx" },
      });
      expect(invalidRes.isError).toBe(true);
      expect(await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8")).toBe(
        prefsDiskBefore,
      );

      registerLocalePack("ja", { "surface.aux_pane": "セッション" }, { nativeLabel: "日本語" });

      const jaRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { locale: "ja" },
      });
      expect(jaRes.isError).not.toBe(true);
      expect((jaRes.structuredContent as UiPrefs).locale).toBe("ja");
      const diskAfterJa = JSON.parse(
        await fs.readFile(path.join(dataDir, UI_PREFS_FILENAME), "utf8"),
      ) as UiPrefs;
      expect(diskAfterJa.locale).toBe("ja");

      const resetRes = await s2.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { resetToDefaults: true },
      });
      expect(resetRes.isError).not.toBe(true);
      expect((resetRes.structuredContent as UiPrefs).locale).toBe("auto");

      resetLocaleRegistryForTests();
      const rejectedAfterReset = await s2.client.callTool({
        name: MCP_TOOL_NAMES.UPDATE_PREFS,
        arguments: { locale: "ja" },
      });
      expect(rejectedAfterReset.isError).toBe(true);
    } finally {
      await s2.close();
    }
  });

  it("attaches persisted uiPrefs (including locale) to subsequent vitals_list_tasks telemetry snapshots", async () => {
    const { client, brainRoot } = await createConnectedTelemetryServer();
    await seedFixtureConversation(brainRoot, { clearPendingApproval: true });

    const updateRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: { locale: "zh-CN" },
    });
    expect(updateRes.isError).not.toBe(true);

    const listRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "inline" },
    });
    expect(listRes.isError).not.toBe(true);
    expect(isTelemetrySnapshot(listRes.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(listRes.structuredContent)) {
      return;
    }
    expect(listRes.structuredContent.uiPrefs?.locale).toBe("zh-CN");
  });

  it("persists contextAttachGranularity via vitals_update_prefs, exposes it in snapshot/prefs, and resets to compact", async () => {
    const { client, brainRoot } = await createConnectedTelemetryServer();
    await seedFixtureConversation(brainRoot, { clearPendingApproval: true });

    const initialRes = await client.callTool({
      name: MCP_TOOL_NAMES.GET_PREFS,
      arguments: {},
    });
    expect(initialRes.isError).not.toBe(true);
    expect((initialRes.structuredContent as UiPrefs).contextAttachGranularity).toBe("compact");

    const updateRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: { contextAttachGranularity: "with_log_tail" },
    });
    expect(updateRes.isError).not.toBe(true);
    expect((updateRes.structuredContent as UiPrefs).contextAttachGranularity).toBe("with_log_tail");
    expect(JSON.stringify(updateRes.content)).toContain("contextGranularity=with_log_tail");

    const getAfter = await client.callTool({
      name: MCP_TOOL_NAMES.GET_PREFS,
      arguments: {},
    });
    expect((getAfter.structuredContent as UiPrefs).contextAttachGranularity).toBe("with_log_tail");

    const listAfter = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(isTelemetrySnapshot(listAfter.structuredContent)).toBe(true);
    if (isTelemetrySnapshot(listAfter.structuredContent)) {
      expect(listAfter.structuredContent.uiPrefs?.contextAttachGranularity).toBe("with_log_tail");
    }

    const resetRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: { resetToDefaults: true },
    });
    expect(resetRes.isError).not.toBe(true);
    expect((resetRes.structuredContent as UiPrefs).contextAttachGranularity).toBe("compact");
  });
});

describe("Phase 9 Analytics & HistoryLedger E2E (FS-Only Mode)", () => {
  it("ingests tasks, subagents, and PreToolUse blocks in FS-Only Mode without steps/ scanning and returns bounded analytics", async () => {
    const { client, dataDir, brainRoot } = await createConnectedTelemetryServer();
    await seedFixtureConversation(brainRoot, {
      clearPendingApproval: true,
      rebaseTimestampsToNow: true,
    });

    // Seed the child subagent conversation declared in seedFixtureConversation's subagents/ directory.
    const subagentConvId = "22222222-2222-4222-8222-222222222222";
    const subagentSysGen = path.join(brainRoot, subagentConvId, ".system_generated");
    await Promise.all([
      fs.mkdir(path.join(subagentSysGen, "logs"), { recursive: true }),
      fs.mkdir(path.join(subagentSysGen, "tasks"), { recursive: true }),
    ]);
    await fs.writeFile(
      path.join(subagentSysGen, "tasks", "task-1.log"),
      "Subagent hung output\n",
      "utf8",
    );
    const nowIso = new Date().toISOString();
    await fs.writeFile(
      path.join(subagentSysGen, "logs", "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: nowIso,
          tool_calls: [
            {
              name: "run_command",
              args: { CommandLine: '"python C:\\\\Users\\\\Tester\\\\subagent.py"' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: nowIso,
          content: `Tool is running as a background task with task id: ${subagentConvId}/task-1\nTask Description: Run subagent script`,
        }),
        JSON.stringify({
          step_index: 3,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: nowIso,
          content: `Task id "${subagentConvId}/task-1" finished with result:\nCommand exited with code 1.`,
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Other unrelated session task to verify scope="current" isolation vs scope="all"
    const otherConvId = "55555555-5555-4555-8555-555555555555";
    const otherSysGen = path.join(brainRoot, otherConvId, ".system_generated");
    await Promise.all([
      fs.mkdir(path.join(otherSysGen, "logs"), { recursive: true }),
      fs.mkdir(path.join(otherSysGen, "tasks"), { recursive: true }),
    ]);
    await fs.writeFile(path.join(otherSysGen, "tasks", "task-2.log"), "ok\n", "utf8");
    await fs.writeFile(
      path.join(otherSysGen, "logs", "transcript.jsonl"),
      `${[
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: nowIso,
          tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "RUNNING",
          created_at: nowIso,
          content: `Tool is running as a background task with task id: ${otherConvId}/task-2\nTask Description: npm test`,
        }),
        JSON.stringify({
          step_index: 3,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: nowIso,
          content: `Task id "${otherConvId}/task-2" finished with result:\nCommand exited with code 0.`,
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const govEventMain: BridgeEvent = {
      schemaVersion: 1,
      ts: new Date().toISOString(),
      hookEventName: "PreToolUse",
      conversationId: CONV_ID,
      stepIdx: 4,
      toolCallId: "tc-p9-main",
      toolName: "run_command",
      commandPreview: "Start-Process node.exe",
      decision: "deny",
    };
    const govEventSub: BridgeEvent = {
      schemaVersion: 1,
      ts: new Date().toISOString(),
      hookEventName: "PreToolUse",
      conversationId: subagentConvId,
      stepIdx: 2,
      toolCallId: "tc-p9-sub",
      toolName: "run_command",
      commandPreview: "$env:PYTHONUNBUFFERED='1'; python C:\\Users\\Tester\\subagent.py",
      decision: "rewritten",
    };
    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${JSON.stringify(govEventMain)}\n${JSON.stringify(govEventSub)}\n`,
      "utf8",
    );

    // Trigger normal FS-Only telemetry snapshot (no steps/ directory exists anywhere).
    const listRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
      _meta: { "antigravity.google/conversation_id": CONV_ID },
    });
    expect(listRes.isError).not.toBe(true);
    expect(isTelemetrySnapshot(listRes.structuredContent)).toBe(true);
    if (isTelemetrySnapshot(listRes.structuredContent)) {
      expect(listRes.structuredContent.conversationStatus.mode).toBe("fs_only");
    }

    // Current scope with host conversation ID includes main + subagent tasks and governance blocks, excluding otherConvId.
    const currentAnalyticsRes = await client.callTool({
      name: MCP_TOOL_NAMES.GET_ANALYTICS,
      arguments: { timeWindow: "7d", scope: "current" },
      _meta: { "antigravity.google/conversation_id": CONV_ID },
    });
    expect(currentAnalyticsRes.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(currentAnalyticsRes), "utf8")).toBeLessThan(
      MAX_ANALYTICS_PAYLOAD_BYTES,
    );
    const currentAnalytics = currentAnalyticsRes.structuredContent as AnalyticsQueryResult;
    expect(currentAnalytics.scope).toBe("current");
    expect(currentAnalytics.resolvedConversationId).toBe(CONV_ID);
    // Transient pending approval-gate tasks are excluded from HistoryLedger persistence.
    expect(currentAnalytics.kpi.totalTasks).toBe(3);
    expect(currentAnalytics.kpi.doneCount).toBe(1);
    expect(currentAnalytics.kpi.failedCount).toBe(2);
    expect(currentAnalytics.kpi.governanceBlocksTotal).toBe(2);
    expect(currentAnalytics.kpi.denyCount).toBe(1);
    expect(currentAnalytics.kpi.overwriteCount).toBe(1);
    expect(currentAnalytics.topHangPatterns.length).toBeGreaterThanOrEqual(2);

    // Scope="all" across 30d/all includes otherConvId as well.
    const allAnalyticsRes = await client.callTool({
      name: MCP_TOOL_NAMES.GET_ANALYTICS,
      arguments: { timeWindow: "all", scope: "all" },
    });
    expect(allAnalyticsRes.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(allAnalyticsRes), "utf8")).toBeLessThan(
      MAX_ANALYTICS_PAYLOAD_BYTES,
    );
    const allAnalytics = allAnalyticsRes.structuredContent as AnalyticsQueryResult;
    expect(allAnalytics.scope).toBe("all");
    expect(allAnalytics.kpi.totalTasks).toBe(4);
    expect(allAnalytics.kpi.doneCount).toBe(2);
    expect(allAnalytics.kpi.failedCount).toBe(2);

    // Unbound scope="current" returns empty analytics safely.
    const unboundRes = await client.callTool({
      name: MCP_TOOL_NAMES.GET_ANALYTICS,
      arguments: { timeWindow: "7d", scope: "current" },
    });
    const unbound = unboundRes.structuredContent as AnalyticsQueryResult;
    expect(unbound.resolvedConversationId).toBeUndefined();
    expect(unbound.kpi.totalTasks).toBe(0);
  });

  it("clears analytics via vitals_clear_analytics without resurrecting terminal tasks or touching rescue-audit.jsonl", async () => {
    const { client, dataDir, brainRoot } = await createConnectedTelemetryServer();
    await seedFixtureConversation(brainRoot, { clearPendingApproval: true });

    const preClearTs = new Date(Date.now() - 60_000).toISOString();
    const auditEntry: RescueAuditEntry = {
      schemaVersion: 1,
      ts: preClearTs,
      action: "kill_tree",
      conversationId: CONV_ID,
      taskKey: `${CONV_ID}/task-3`,
      platform: "win32",
      healthState: "SUSPECTED_DEADLOCK",
      probeConfidence: "high",
      targetPids: [8888],
      status: "killed",
      pidResults: [{ pid: 8888, status: "killed", exitCode: 0 }],
      commandPreviewRedacted: "python C:\\Users\\<USER>\\hang.py",
    };
    const auditPath = path.join(dataDir, RESCUE_AUDIT_FILENAME);
    const auditRaw = `${JSON.stringify(auditEntry)}\n`;
    await fs.writeFile(auditPath, auditRaw, "utf8");
    const auditStatBefore = await fs.stat(auditPath);

    const preClearEvent: BridgeEvent = {
      schemaVersion: 1,
      ts: preClearTs,
      hookEventName: "PreToolUse",
      conversationId: CONV_ID,
      stepIdx: 5,
      toolCallId: "tc-pre-clear",
      toolName: "run_command",
      commandPreview: "cmd /c start daemon.exe",
      decision: "ask",
    };
    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${JSON.stringify(preClearEvent)}\n`,
      "utf8",
    );

    await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "global" },
    });

    const beforeClear = (
      await client.callTool({
        name: MCP_TOOL_NAMES.GET_ANALYTICS,
        arguments: { timeWindow: "all", scope: "all" },
      })
    ).structuredContent as AnalyticsQueryResult;
    expect(beforeClear.kpi.totalTasks).toBeGreaterThanOrEqual(2);
    expect(beforeClear.kpi.governanceBlocksTotal).toBe(1);
    expect(beforeClear.kpi.rescueCount).toBe(1);

    const clearRes = await client.callTool({
      name: MCP_TOOL_NAMES.CLEAR_ANALYTICS,
      arguments: {},
    });
    expect(clearRes.isError).not.toBe(true);
    const cleared = clearRes.structuredContent as AnalyticsClearResult;
    expect(cleared.ok).toBe(true);
    expect(cleared.auditLogPreserved).toBe(true);
    expect(cleared.clearedTaskRecords).toBeGreaterThanOrEqual(2);
    expect(cleared.clearedGovernanceRecords).toBe(1);

    expect(await fs.readFile(path.join(dataDir, TASK_HISTORY_FILENAME), "utf8")).toBe("");

    // Re-poll telemetry snapshot and query analytics: old terminal tasks and old events MUST NOT resurrect.
    await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "global" },
    });

    const afterClear = (
      await client.callTool({
        name: MCP_TOOL_NAMES.GET_ANALYTICS,
        arguments: { timeWindow: "all", scope: "all" },
      })
    ).structuredContent as AnalyticsQueryResult;
    expect(afterClear.clearedAt).toBe(cleared.clearedAt);
    expect(afterClear.totalLedgerEntries).toBe(0);
    expect(afterClear.kpi.totalTasks).toBe(0);
    expect(afterClear.kpi.governanceBlocksTotal).toBe(0);

    // rescue-audit.jsonl MUST remain 100% untouched in content, size, and mtime.
    const auditContentAfter = await fs.readFile(auditPath, "utf8");
    const auditStatAfter = await fs.stat(auditPath);
    expect(auditContentAfter).toBe(auditRaw);
    expect(auditStatAfter.size).toBe(auditStatBefore.size);
    expect(auditStatAfter.mtimeMs).toBe(auditStatBefore.mtimeMs);
  });

  it("polls incremental events.jsonl hook records on vitals_get_analytics while task polling is paused", async () => {
    const { client, dataDir, brainRoot } = await createConnectedTelemetryServer();
    await seedFixtureConversation(brainRoot, {
      clearPendingApproval: true,
      rebaseTimestampsToNow: true,
    });

    // Warm up HistoryLedger once via initial telemetry snapshot.
    const initialList = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
      _meta: { "antigravity.google/conversation_id": CONV_ID },
    });
    expect(initialList.isError).not.toBe(true);

    const baseline = (
      await client.callTool({
        name: MCP_TOOL_NAMES.GET_ANALYTICS,
        arguments: { timeWindow: "all", scope: "all" },
      })
    ).structuredContent as AnalyticsQueryResult;
    expect(baseline.kpi.denyCount).toBe(0);
    expect(baseline.kpi.warnCount).toBe(0);

    // Append new PreToolUse events while lingering on InsightsView (no vitals_list_tasks call).
    const laterTs = new Date().toISOString();
    const denyEvent: BridgeEvent = {
      schemaVersion: 1,
      ts: laterTs,
      hookEventName: "PreToolUse",
      conversationId: CONV_ID,
      stepIdx: 21,
      toolCallId: "tc-inc-deny",
      toolName: "run_command",
      commandPreview: "Start-Process worker.exe",
      decision: "deny",
      matchedRuleId: "builtin/detached_start_process",
    };
    const warnEvent: BridgeEvent = {
      schemaVersion: 1,
      ts: laterTs,
      hookEventName: "PreToolUse",
      conversationId: CONV_ID,
      stepIdx: 22,
      toolCallId: "tc-inc-warn",
      toolName: "run_command",
      commandPreview: "git push --force origin feature",
      decision: "warn",
      matchedRuleId: "team-pack/no-force-push",
    };
    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${JSON.stringify(denyEvent)}\n${JSON.stringify(warnEvent)}\n`,
      "utf8",
    );

    const refreshed = (
      await client.callTool({
        name: MCP_TOOL_NAMES.GET_ANALYTICS,
        arguments: { timeWindow: "all", scope: "all" },
      })
    ).structuredContent as AnalyticsQueryResult;
    expect(refreshed.kpi.denyCount).toBe(1);
    expect(refreshed.kpi.warnCount).toBe(1);
    expect(
      refreshed.topHangPatterns.some(
        (entry) => entry.warnRuleIds?.includes("team-pack/no-force-push") ?? false,
      ),
    ).toBe(true);

    // Clearing analytics still respects clearedAt watermark on subsequent getAnalytics() polls.
    await client.callTool({ name: MCP_TOOL_NAMES.CLEAR_ANALYTICS, arguments: {} });
    const afterClear = (
      await client.callTool({
        name: MCP_TOOL_NAMES.GET_ANALYTICS,
        arguments: { timeWindow: "all", scope: "all" },
      })
    ).structuredContent as AnalyticsQueryResult;
    expect(afterClear.totalLedgerEntries).toBe(0);
    expect(afterClear.kpi.denyCount).toBe(0);
    expect(afterClear.kpi.warnCount).toBe(0);
  });
});
