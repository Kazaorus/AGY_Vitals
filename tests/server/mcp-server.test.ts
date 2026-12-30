import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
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
  MAX_RULES_PAYLOAD_BYTES,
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
  clientCapabilities?: ConstructorParameters<typeof Client>[1];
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
  const client = new Client(
    { name: "agy-vitals-test-client", version: "1.0.0" },
    options?.clientCapabilities ?? {
      capabilities: {
        extensions: {
          [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] },
        },
      },
    },
  );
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

  it("registers all 22 tools (4 model-visible + 18 app-only) with strict visibility and entrypoint isolation", async () => {
    const { client } = await createConnectedFixture();
    const { tools } = await client.listTools();

    expect(tools).toHaveLength(22);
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
      MCP_TOOL_NAMES.GET_ANALYTICS,
      MCP_TOOL_NAMES.CLEAR_ANALYTICS,
      MCP_TOOL_NAMES.LIST_RULES,
      MCP_TOOL_NAMES.SAVE_RULE_PACK,
      MCP_TOOL_NAMES.SAVE_LOCAL_RULE,
      MCP_TOOL_NAMES.TOGGLE_RULE,
      MCP_TOOL_NAMES.DELETE_RULE,
      MCP_TOOL_NAMES.TEST_RULES,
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

  it("manages rule packs end-to-end via 6 app-only Phase 10 MCP tools and enforces Zod v4 bounds", async () => {
    const { client, config } = await createConnectedFixture();

    const samplePackV1 = {
      schemaVersion: 1 as const,
      id: "cli-safety",
      name: "CLI Safety Pack",
      version: "1.0.0",
      enabled: true,
      rules: [
        {
          id: "pip-prompt",
          enabled: true,
          matcher: "commandPrefix" as const,
          pattern: "pip install",
          severity: "warn" as const,
          message: "Use --no-input with pip install.",
        },
        {
          id: "npm-hint",
          enabled: true,
          matcher: "commandPrefix" as const,
          pattern: "npm init",
          severity: "hint" as const,
          message: "Use npm init -y.",
        },
      ],
    };

    const saveV1 = await client.callTool({
      name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
      arguments: { packJson: JSON.stringify(samplePackV1) },
    });
    expect(saveV1.isError).not.toBe(true);
    expect(saveV1.structuredContent).toMatchObject({
      ok: true,
      activeRuleCount: 1,
    });

    // Duplicate packId without confirmOverwrite returns preview and preserves v1 on disk.
    const samplePackV2 = {
      ...samplePackV1,
      version: "2.0.0",
      rules: [
        ...samplePackV1.rules,
        {
          id: "block-rm",
          enabled: true,
          matcher: "substring" as const,
          pattern: "rm -rf /",
          severity: "deny" as const,
          message: "Refuse root deletion.",
        },
      ],
    };
    const previewRes = await client.callTool({
      name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
      arguments: { pack: samplePackV2 },
    });
    expect(previewRes.isError).not.toBe(true);
    expect(previewRes.structuredContent).toMatchObject({
      ok: false,
      requiresOverwriteConfirm: true,
      overwritePreview: {
        packId: "cli-safety",
        existingVersion: "1.0.0",
        incomingVersion: "2.0.0",
        existingRuleCount: 2,
        incomingRuleCount: 3,
      },
    });

    const saveV2 = await client.callTool({
      name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
      arguments: { pack: samplePackV2, confirmOverwrite: true },
    });
    expect(saveV2.isError).not.toBe(true);
    expect(saveV2.structuredContent).toMatchObject({
      ok: true,
      activeRuleCount: 2,
    });

    // ReDoS regex must be rejected with structured validation issue.
    const redosRes = await client.callTool({
      name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
      arguments: {
        pack: {
          ...samplePackV1,
          id: "redos-pack",
          rules: [
            {
              id: "catastrophic",
              enabled: true,
              matcher: "regex",
              pattern: "(a+)+",
              severity: "deny",
              message: "Bad regex.",
            },
          ],
        },
      },
    });
    expect(redosRes.isError).not.toBe(true);
    expect(redosRes.structuredContent).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ errorCode: "REGEX_NESTED_QUANTIFIER" })],
    });

    // Save a local rule via vitals_save_local_rule.
    const saveLocal = await client.callTool({
      name: MCP_TOOL_NAMES.SAVE_LOCAL_RULE,
      arguments: {
        rule: {
          id: "warn-yarn-init",
          enabled: true,
          matcher: "commandPrefix",
          pattern: "yarn init",
          severity: "warn",
          message: "Pass -y to yarn init.",
        },
      },
    });
    expect(saveLocal.isError).not.toBe(true);
    expect(saveLocal.structuredContent).toMatchObject({
      ok: true,
      activeRuleCount: 3,
    });

    // List rules snapshot.
    const listRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_RULES,
      arguments: {},
    });
    expect(listRes.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(listRes), "utf8")).toBeLessThan(
      MAX_RULES_PAYLOAD_BYTES,
    );
    expect(listRes.structuredContent).toMatchObject({
      activeRuleCount: 3,
      totalCustomRuleCount: 4,
      governanceStrictPreToolUse: true,
    });
    const listStructured = listRes.structuredContent as {
      builtinRules: unknown[];
      packs: Array<{ id: string }>;
    };
    expect(listStructured.builtinRules).toHaveLength(5);
    expect(listStructured.packs.map((p) => p.id)).toEqual(["cli-safety", "local-custom"]);

    // Toggle rule off and confirm active-rules.json updates.
    const toggleRes = await client.callTool({
      name: MCP_TOOL_NAMES.TOGGLE_RULE,
      arguments: { packId: "cli-safety", ruleId: "block-rm", enabled: false },
    });
    expect(toggleRes.isError).not.toBe(true);
    expect(toggleRes.structuredContent).toMatchObject({
      ok: true,
      activeRuleCount: 2,
    });
    const activeJson = JSON.parse(
      await fs.readFile(path.join(config.dataDir, "active-rules.json"), "utf8"),
    ) as { d: unknown[]; w: unknown[] };
    expect(activeJson.d).toHaveLength(0);
    expect(activeJson.w).toHaveLength(2);

    // Dry-run testRules with hint + unsaved draftRule.
    const testRes = await client.callTool({
      name: MCP_TOOL_NAMES.TEST_RULES,
      arguments: {
        command: "npm init",
        draftRule: {
          id: "draft-npm-warn",
          enabled: true,
          matcher: "commandPrefix",
          pattern: "npm init",
          severity: "warn",
          message: "Draft warn on npm init.",
        },
      },
    });
    expect(testRes.isError).not.toBe(true);
    expect(testRes.structuredContent).toMatchObject({
      ok: true,
      decision: "warn",
      matchedRuleId: "local-custom/draft-npm-warn",
      hintMatches: [expect.objectContaining({ fullId: "cli-safety/npm-hint" })],
    });

    // Delete single rule and entire pack.
    const delRule = await client.callTool({
      name: MCP_TOOL_NAMES.DELETE_RULE,
      arguments: { packId: "cli-safety", ruleId: "pip-prompt" },
    });
    expect(delRule.isError).not.toBe(true);
    expect(delRule.structuredContent).toMatchObject({
      ok: true,
      deletedPack: false,
      activeRuleCount: 1,
    });

    const delPack = await client.callTool({
      name: MCP_TOOL_NAMES.DELETE_RULE,
      arguments: { packId: "cli-safety" },
    });
    expect(delPack.isError).not.toBe(true);
    expect(delPack.structuredContent).toMatchObject({
      ok: true,
      deletedPack: true,
      activeRuleCount: 1,
    });

    // Zod v4 boundary rejections (oversized command, oversized packJson, invalid packId).
    const longCmdRes = await client.callTool({
      name: MCP_TOOL_NAMES.TEST_RULES,
      arguments: { command: "x".repeat(4_097) },
    });
    expect(longCmdRes.isError).toBe(true);

    const longJsonRes = await client.callTool({
      name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
      arguments: { packJson: " ".repeat(131_073) },
    });
    expect(longJsonRes.isError).toBe(true);

    const badTraversalIdRes = await client.callTool({
      name: MCP_TOOL_NAMES.TOGGLE_RULE,
      arguments: { packId: "../evil", enabled: false },
    });
    expect(badTraversalIdRes.isError).toBe(true);

    const reservedWinIdRes = await client.callTool({
      name: MCP_TOOL_NAMES.DELETE_RULE,
      arguments: { packId: "con" },
    });
    expect(reservedWinIdRes.isError).not.toBe(true);
    expect(reservedWinIdRes.structuredContent).toMatchObject({
      ok: false,
      errorCode: "INVALID_SLUG",
    });
  });

  it("keeps LIST_RULES, TOGGLE_RULE, and DELETE_RULE under MAX_RULES_PAYLOAD_BYTES across 200 chained commandPrefix rules (CR-02)", async () => {
    const { client } = await createConnectedFixture();

    // 4 valid packs x 50 chained commandPrefix rules = 200 total rules (19,900 O(N^2) prefix_shadow pairs).
    for (let pIdx = 0; pIdx < 4; pIdx += 1) {
      const pack = {
        schemaVersion: 1,
        id: `chain-pack-${pIdx}`,
        name: `Chained Pack ${pIdx}`,
        version: "1.0.0",
        enabled: true,
        rules: Array.from({ length: 50 }, (_, rIdx) => {
          const depth = pIdx * 50 + rIdx + 1;
          const pattern = Array.from({ length: depth }, (__, t) => `k${t}`).join(" ");
          return {
            id: `chain-rule-${rIdx}`,
            enabled: true,
            matcher: "commandPrefix",
            pattern: pattern.slice(0, 256),
            severity: rIdx % 2 === 0 ? "deny" : "warn",
            message: `Chained rule ${depth} guard message.`,
          };
        }),
      };
      const saveRes = await client.callTool({
        name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
        arguments: { pack },
      });
      expect(saveRes.isError).not.toBe(true);
      expect(saveRes.structuredContent).toMatchObject({ ok: true });
      expect(Buffer.byteLength(JSON.stringify(saveRes), "utf8")).toBeLessThan(
        MAX_RULES_PAYLOAD_BYTES,
      );
    }

    const listRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_RULES,
      arguments: {},
    });
    expect(listRes.isError).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(listRes), "utf8")).toBeLessThan(
      MAX_RULES_PAYLOAD_BYTES,
    );
    expect(listRes.structuredContent).toMatchObject({
      totalCustomRuleCount: 200,
      conflictsTruncated: true,
    });
    const listSc = listRes.structuredContent as {
      conflicts: unknown[];
      totalConflictCount: number;
    };
    expect(listSc.conflicts.length).toBeLessThanOrEqual(100);
    expect(listSc.totalConflictCount).toBeGreaterThan(100);

    const toggleRes = await client.callTool({
      name: MCP_TOOL_NAMES.TOGGLE_RULE,
      arguments: { packId: "chain-pack-3", ruleId: "chain-rule-0", enabled: false },
    });
    expect(toggleRes.isError).not.toBe(true);
    expect(toggleRes.structuredContent).toMatchObject({ ok: true });
    expect(Buffer.byteLength(JSON.stringify(toggleRes), "utf8")).toBeLessThan(
      MAX_RULES_PAYLOAD_BYTES,
    );

    const deleteRes = await client.callTool({
      name: MCP_TOOL_NAMES.DELETE_RULE,
      arguments: { packId: "chain-pack-3" },
    });
    expect(deleteRes.isError).not.toBe(true);
    expect(deleteRes.structuredContent).toMatchObject({
      ok: true,
      deletedPackId: "chain-pack-3",
      deletedPack: true,
    });
    expect(Buffer.byteLength(JSON.stringify(deleteRes), "utf8")).toBeLessThan(
      MAX_RULES_PAYLOAD_BYTES,
    );
  });

  it("exposes ONLY vitals_get_diagnostics to non-UI MCP clients and blocks direct calls to UI/app-only tools", async () => {
    const { client } = await createConnectedFixture({
      clientCapabilities: { capabilities: {} },
    });

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe(MCP_TOOL_NAMES.GET_DIAGNOSTICS);

    for (const blockedTool of [MCP_TOOL_NAMES.RESCUE_KILL_TREE, MCP_TOOL_NAMES.OPEN_SESSION]) {
      let rejected = false;
      try {
        const res = await client.callTool({
          name: blockedTool,
          arguments:
            blockedTool === MCP_TOOL_NAMES.RESCUE_KILL_TREE
              ? { taskKey: "conv-1/task-1", conversationId: "conv-1", targetPids: [12345] }
              : {},
        });
        if (res.isError === true) {
          rejected = true;
        }
      } catch {
        rejected = true;
      }
      expect(rejected, `Expected ${blockedTool} to be blocked on non-UI client`).toBe(true);
    }

    const diagRes = await client.callTool({
      name: MCP_TOOL_NAMES.GET_DIAGNOSTICS,
      arguments: { scope: "global" },
    });
    expect(diagRes.isError).not.toBe(true);
    expect(isModelDiagnosticsResult(diagRes.structuredContent)).toBe(true);
    const text = (diagRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    expect(text.split("\n")[0]).toMatch(/^AGY Vitals Diagnostics \(global/);
    expect(text).not.toContain("AGY Vitals panel");
    expect(text).not.toContain("Kill Tree");
  });

  it("treats clients advertising com.google.antigravity/ui as UI-capable hosts with all 22 tools", async () => {
    const { client } = await createConnectedFixture({
      clientCapabilities: {
        capabilities: {
          extensions: {
            "com.google.antigravity/ui": {},
          },
        },
      },
    });

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(22);
  });
});
