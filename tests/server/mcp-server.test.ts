import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerRuntimeConfig } from "../../src/server/cli";
import { parseServerCliArgs } from "../../src/server/cli";
import { createVitalsServer } from "../../src/server/mcp/create-server";
import {
  APP_RESOURCE_MIME,
  APP_RESOURCE_URI,
  buildRedactedEnvRecord,
  HOOK_PROBE_FILENAME,
  type HookProbeSnapshot,
  isEntrypointToolResult,
  isModelDiagnosticsResult,
  isRecordEscalationResult,
  isRescueKillTreeResult,
  isResetEscalationResult,
  isTelemetrySnapshot,
  MAX_MODEL_DIAGNOSTICS_BYTES,
  MCP_TOOL_NAMES,
  PLUGIN_DISPLAY_NAME,
} from "../../src/shared/index";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createConnectedFixture(options?: {
  env?: NodeJS.ProcessEnv;
  html?: string;
  appHtmlOverride?: string;
}): Promise<{
  client: Client;
  config: ServerRuntimeConfig;
  appHtmlPath: string;
}> {
  const rootDir = await makeTempDir("agy-vitals-mcp-root-");
  const dataDir = await makeTempDir("agy-vitals-mcp-data-");
  const brainRoot = await makeTempDir("agy-vitals-mcp-brain-");
  const uiDir = path.join(rootDir, "dist", "ui");
  await fs.mkdir(uiDir, { recursive: true });
  const appHtmlPath = path.join(uiDir, "app.html");
  await fs.writeFile(
    appHtmlPath,
    options?.html ?? "<!doctype html><html><body>AGY Vitals App</body></html>",
    "utf8",
  );

  const config: ServerRuntimeConfig = {
    dataDir,
    pluginRoot: rootDir,
    brainRoot,
    ...(options?.appHtmlOverride ? { appHtmlOverride: options.appHtmlOverride } : {}),
    env: options?.env ?? {},
  };

  const server = createVitalsServer(config, { enableChokidar: false });
  const client = new Client({ name: "agy-vitals-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  return { client, config, appHtmlPath };
}

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("AGY Vitals MCP server end-to-end", () => {
  it("lists and reads ui://agy-vitals/app.html with MCP App MIME type, capabilities, and hot override", async () => {
    const overrideDir = await makeTempDir("agy-vitals-override-");
    const overridePath = path.join(overrideDir, "hot.html");
    await fs.writeFile(
      overridePath,
      "<!doctype html><html><body>Override v1</body></html>",
      "utf8",
    );

    const { client } = await createConnectedFixture({ appHtmlOverride: overridePath });

    const serverCaps = client.getServerCapabilities();
    expect(serverCaps?.resources).toBeDefined();
    expect(serverCaps?.tools).toBeDefined();

    const resources = await client.listResources();
    const uiResource = resources.resources.find((r) => r.uri === APP_RESOURCE_URI);
    expect(uiResource).toBeDefined();
    expect(uiResource?.mimeType).toBe(APP_RESOURCE_MIME);

    const readV1 = await client.readResource({ uri: APP_RESOURCE_URI });
    expect(readV1.contents).toHaveLength(1);
    const content = readV1.contents[0];
    expect(content.uri).toBe(APP_RESOURCE_URI);
    expect(content.mimeType).toBe(APP_RESOURCE_MIME);
    expect("text" in content ? content.text : "").toContain("Override v1");
    expect(
      (content._meta as { ui?: { prefersBorder?: boolean } } | undefined)?.ui?.prefersBorder,
    ).toBe(false);

    await fs.writeFile(
      overridePath,
      "<!doctype html><html><body>Override v2</body></html>",
      "utf8",
    );
    const readV2 = await client.readResource({ uri: APP_RESOURCE_URI }, { cacheMode: "refresh" });
    expect("text" in readV2.contents[0] ? readV2.contents[0].text : "").toContain("Override v2");
  });

  it("registers all 14 tools (4 model-visible + 10 app-only) with strict visibility and entrypoint isolation", async () => {
    const { client } = await createConnectedFixture();
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(14);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const openSession = byName.get(MCP_TOOL_NAMES.OPEN_SESSION);
    expect(openSession?._meta).toMatchObject({
      ui: { resourceUri: APP_RESOURCE_URI, visibility: ["model", "app"] },
      "ui/resourceUri": APP_RESOURCE_URI,
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: PLUGIN_DISPLAY_NAME }],
      },
    });

    const openGlobal = byName.get(MCP_TOOL_NAMES.OPEN_GLOBAL);
    expect(openGlobal?._meta).toMatchObject({
      ui: { resourceUri: APP_RESOURCE_URI, visibility: ["model", "app"] },
      "ui/resourceUri": APP_RESOURCE_URI,
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "global", title: PLUGIN_DISPLAY_NAME }],
      },
    });

    const showSnapshot = byName.get(MCP_TOOL_NAMES.SHOW_SNAPSHOT);
    expect(showSnapshot?._meta).toMatchObject({
      ui: { resourceUri: APP_RESOURCE_URI, visibility: ["model", "app"] },
      "ui/resourceUri": APP_RESOURCE_URI,
    });

    const modelDiagnostics = byName.get(MCP_TOOL_NAMES.GET_DIAGNOSTICS);
    expect(modelDiagnostics?._meta).toMatchObject({
      ui: { resourceUri: APP_RESOURCE_URI, visibility: ["model", "app"] },
      "ui/resourceUri": APP_RESOURCE_URI,
    });
    expect(
      (modelDiagnostics?._meta as Record<string, unknown> | undefined)?.[
        "com.google.antigravity/ui"
      ],
    ).toBeUndefined();

    const appOnlyNames = [
      MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
      MCP_TOOL_NAMES.PING_LANE,
      MCP_TOOL_NAMES.LIST_TASKS,
      MCP_TOOL_NAMES.READ_LOG_TAIL,
      MCP_TOOL_NAMES.RETRY_CONVERSATION,
      MCP_TOOL_NAMES.GET_PREFS,
      MCP_TOOL_NAMES.UPDATE_PREFS,
      MCP_TOOL_NAMES.RESCUE_KILL_TREE,
      MCP_TOOL_NAMES.RECORD_ESCALATION,
      MCP_TOOL_NAMES.RESET_ESCALATION,
    ] as const;

    for (const toolName of appOnlyNames) {
      const tool = byName.get(toolName);
      expect(tool?._meta, toolName).toMatchObject({
        ui: { visibility: ["app"] },
      });
    }
  });

  it("handles Phase 6 tools end-to-end (vitals_get_diagnostics, vitals_rescue_kill_tree, escalation record/reset, and UiPrefs breaker fields)", async () => {
    const { client } = await createConnectedFixture();

    const diagResult = await client.callTool({
      name: MCP_TOOL_NAMES.GET_DIAGNOSTICS,
      arguments: { scope: "global" },
    });
    expect(diagResult.isError).not.toBe(true);
    expect(isModelDiagnosticsResult(diagResult.structuredContent)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(diagResult), "utf8")).toBeLessThan(
      MAX_MODEL_DIAGNOSTICS_BYTES,
    );

    const killBlocked = await client.callTool({
      name: MCP_TOOL_NAMES.RESCUE_KILL_TREE,
      arguments: {
        taskKey: "conv-unknown/task-1",
        conversationId: "conv-unknown",
        targetPids: [12345],
      },
    });
    expect(killBlocked.isError).not.toBe(true);
    expect(isRescueKillTreeResult(killBlocked.structuredContent)).toBe(true);
    expect((killBlocked.structuredContent as { ok: boolean; status: string }).ok).toBe(false);
    expect((killBlocked.structuredContent as { ok: boolean; status: string }).status).toBe(
      "blocked",
    );

    const recEsc = await client.callTool({
      name: MCP_TOOL_NAMES.RECORD_ESCALATION,
      arguments: {
        taskKey: "conv-1/task-2",
        conversationId: "conv-1",
        rootSessionId: "conv-1",
        incidentFingerprint: "SUSPECTED_DEADLOCK:STDIN_BLOCKED:deadlock_detected:100::512",
        severityLevel: 3,
        outcome: "sent",
      },
    });
    expect(recEsc.isError).not.toBe(true);
    expect(isRecordEscalationResult(recEsc.structuredContent)).toBe(true);

    const resetEsc = await client.callTool({
      name: MCP_TOOL_NAMES.RESET_ESCALATION,
      arguments: { conversationId: "conv-1" },
    });
    expect(resetEsc.isError).not.toBe(true);
    expect(isResetEscalationResult(resetEsc.structuredContent)).toBe(true);

    const prefsRes = await client.callTool({
      name: MCP_TOOL_NAMES.UPDATE_PREFS,
      arguments: {
        autoEscalateEnabled: true,
        autoEscalateTaskCooldownMs: 0,
        autoEscalateSessionCooldownMs: 60_000,
        autoEscalateMaxPerSession: 0,
      },
    });
    expect(prefsRes.isError).not.toBe(true);
    expect(prefsRes.structuredContent).toMatchObject({
      autoEscalateEnabled: true,
      autoEscalateTaskCooldownMs: 0,
      autoEscalateSessionCooldownMs: 60_000,
      autoEscalateMaxPerSession: 0,
    });
  });

  it("parses --brain-root CLI argument with AGY_VITALS_BRAIN_ROOT fallback", () => {
    const cliConfig = parseServerCliArgs(
      ["--data-dir=/tmp/data", "--plugin-root=/tmp/plugin", "--brain-root=/tmp/brain"],
      { AGY_VITALS_BRAIN_ROOT: "/tmp/env-brain" },
    );
    expect(cliConfig.brainRoot).toBe("/tmp/brain");

    const envConfig = parseServerCliArgs(["--data-dir", "/tmp/data"], {
      AGY_VITALS_BRAIN_ROOT: "/tmp/env-brain",
    });
    expect(envConfig.brainRoot).toBe("/tmp/env-brain");

    const defaultConfig = parseServerCliArgs([], {});
    expect(defaultConfig.brainRoot).toBeUndefined();
  });

  it("accepts empty {} arguments for all 3 entrypoint tools and keeps payloads under 64 KiB", async () => {
    const secretToken = "csrf_secret_entrypoint_test_12345";
    const { client } = await createConnectedFixture({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        PLUGIN_ROOT: "C:\\Users\\SecretOwner\\.gemini\\plugins\\agy-vitals",
        PLUGIN_DATA: "C:\\Users\\SecretOwner\\.gemini\\data\\agy-vitals",
      },
    });

    const cases = [
      { name: MCP_TOOL_NAMES.OPEN_SESSION, surface: "aux_pane", subtitle: "Session" },
      { name: MCP_TOOL_NAMES.OPEN_GLOBAL, surface: "global", subtitle: "Global" },
      { name: MCP_TOOL_NAMES.SHOW_SNAPSHOT, surface: "inline", subtitle: "Snapshot" },
    ] as const;

    for (const testCase of cases) {
      for (const callParams of [{ name: testCase.name, arguments: {} }, { name: testCase.name }]) {
        const result = await client.callTool(callParams);
        expect(result.isError).not.toBe(true);
        expect(result.content).toHaveLength(1);
        expect(result.content[0]).toMatchObject({ type: "text" });
        expect(isEntrypointToolResult(result.structuredContent)).toBe(true);

        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured.surface).toBe(testCase.surface);
        expect(structured.surfaceSubtitle).toBe(testCase.subtitle);

        const serialized = JSON.stringify(result);
        expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(64 * 1024);
        expect(serialized).not.toContain(secretToken);
        expect(serialized).not.toContain("SecretOwner");
      }
    }
  });

  it("aggregates synced hook-probe.json via app-only vitals_get_host_diagnostics without leaking CSRF token", async () => {
    const secretToken = "csrf_super_secret_token_987654321";
    const { client, config } = await createConnectedFixture({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        PLUGIN_ROOT: "C:\\Users\\LocalTester\\.gemini\\plugins\\agy-vitals",
        PLUGIN_DATA: "C:\\Users\\LocalTester\\.gemini\\data\\agy-vitals",
      },
    });

    const probe: HookProbeSnapshot = {
      schemaVersion: 1,
      capturedAt: "2026-11-26T16:20:00.000Z",
      hookEventName: "PreToolUse",
      platform: "win32",
      nodeVersion: "v24.22.1",
      durationMs: 3.4,
      env: buildRedactedEnvRecord({
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        PLUGIN_ROOT: "C:\\Users\\LocalTester\\.gemini\\plugins\\agy-vitals",
        PLUGIN_DATA: "C:\\Users\\LocalTester\\.gemini\\data\\agy-vitals",
      }),
    };
    await fs.writeFile(
      path.join(config.dataDir, HOOK_PROBE_FILENAME),
      JSON.stringify(probe),
      "utf8",
    );

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
      arguments: { surface: "global" },
    });

    expect(result.isError).not.toBe(true);
    expect(result.content).toHaveLength(1);
    const structured = result.structuredContent as {
      hookProbeStatus: string;
      surface: string;
      hookProbe: HookProbeSnapshot | null;
    };
    expect(structured.hookProbeStatus).toBe("synced");
    expect(structured.surface).toBe("global");
    expect(structured.hookProbe?.hookEventName).toBe("PreToolUse");

    const rawText = JSON.stringify(result);
    expect(rawText).not.toContain(secretToken);
    expect(rawText).not.toContain("LocalTester");
  });

  it("echoes sequence and lane metadata via app-only vitals_ping_lane", async () => {
    const { client } = await createConnectedFixture();

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.PING_LANE,
      arguments: { seq: 1, laneId: "A", delayMs: 5 },
    });

    expect(result.isError).not.toBe(true);
    expect(result.content).toHaveLength(1);
    const structured = result.structuredContent as {
      seq: number;
      laneId: string;
      echoedAt: string;
      delayMs: number;
    };
    expect(structured.seq).toBe(1);
    expect(structured.laneId).toBe("A");
    expect(structured.delayMs).toBe(5);
    expect(Date.parse(structured.echoedAt)).not.toBeNaN();
  });

  it("contains zero stdout logging calls across all src/server/ source files", async () => {
    const serverSrcDir = path.resolve(process.cwd(), "src", "server");
    const files = await collectTsFiles(serverSrcDir);
    expect(files.length).toBeGreaterThanOrEqual(7);

    const forbiddenStdoutPattern =
      /\bconsole\.(log|info|debug|warn)\s*\(|process\.stdout\.write\s*\(/;
    for (const filePath of files) {
      const source = await fs.readFile(filePath, "utf8");
      expect(source, `Forbidden stdout call in ${filePath}`).not.toMatch(forbiddenStdoutPattern);
    }
  });

  it("resolves focusSource defensively on vitals_list_tasks when extra.mcpReq._meta carries antigravity.google/conversation_id", async () => {
    const { client, config } = await createConnectedFixture();
    const convA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const convB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    for (const convId of [convA, convB]) {
      const logsDir = path.join(config.brainRoot ?? "", convId, ".system_generated", "logs");
      await fs.mkdir(logsDir, { recursive: true });
      await fs.writeFile(
        path.join(logsDir, "transcript.jsonl"),
        `${JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date().toISOString(),
          content: `Start ${convId}`,
        })}\n`,
        "utf8",
      );
    }

    const noArgResult = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
      _meta: { "antigravity.google/conversation_id": convA },
    });
    expect(noArgResult.isError).not.toBe(true);
    expect(isTelemetrySnapshot(noArgResult.structuredContent)).toBe(true);
    if (isTelemetrySnapshot(noArgResult.structuredContent)) {
      expect(noArgResult.structuredContent.focusSource).toBe("host");
      expect(noArgResult.structuredContent.focusedConversationId).toBe(convA);
    }

    const sameArgResult = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane", conversationId: convA },
      _meta: { "antigravity.google/conversation_id": convA },
    });
    expect(sameArgResult.isError).not.toBe(true);
    expect(isTelemetrySnapshot(sameArgResult.structuredContent)).toBe(true);
    if (isTelemetrySnapshot(sameArgResult.structuredContent)) {
      expect(sameArgResult.structuredContent.focusSource).toBe("host");
      expect(sameArgResult.structuredContent.focusedConversationId).toBe(convA);
    }

    const overrideAttemptResult = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane", conversationId: convB, focusMode: "host" },
      _meta: { "antigravity.google/conversation_id": convA },
    });
    expect(overrideAttemptResult.isError).not.toBe(true);
    expect(isTelemetrySnapshot(overrideAttemptResult.structuredContent)).toBe(true);
    if (isTelemetrySnapshot(overrideAttemptResult.structuredContent)) {
      expect(overrideAttemptResult.structuredContent.focusSource).toBe("pinned");
      expect(overrideAttemptResult.structuredContent.focusedConversationId).toBe(convB);
    }
  });
});
