import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseServerCliArgs } from "../../src/server/cli";
import { readHookProbeSnapshot } from "../../src/server/diagnostics/hook-probe-reader";
import { buildHostDiagnosticsReport } from "../../src/server/diagnostics/host-diagnostics";
import {
  captureHostContextProbeKeys,
  extractMetaConversationId,
} from "../../src/server/mcp/register-tools";
import {
  buildRedactedEnvRecord,
  HOOK_PROBE_FILENAME,
  type HookProbeSnapshot,
  hashSecretPreview,
  isHostDiagnosticsReport,
  MCP_SERVER_FULL_NAME,
  PLUGIN_VERSION,
} from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("parseServerCliArgs", () => {
  it("parses equals-delimited and space-delimited flags", () => {
    const equalsConfig = parseServerCliArgs(
      ["--data-dir=C:\\tmp\\data", "--plugin-root=C:\\tmp\\root"],
      {},
    );
    expect(equalsConfig.dataDir).toBe("C:\\tmp\\data");
    expect(equalsConfig.pluginRoot).toBe("C:\\tmp\\root");
    expect(equalsConfig.appHtmlOverride).toBeUndefined();

    const spacedConfig = parseServerCliArgs(
      ["--data-dir", "/var/tmp/data", "--plugin-root", "/var/tmp/root"],
      { AGY_VITALS_APP_HTML: "/tmp/custom.html" },
    );
    expect(spacedConfig.dataDir).toBe("/var/tmp/data");
    expect(spacedConfig.pluginRoot).toBe("/var/tmp/root");
    expect(spacedConfig.appHtmlOverride).toBe("/tmp/custom.html");
  });

  it("falls back to PLUGIN_DATA, PLUGIN_ROOT, and controlled defaults", () => {
    const envFallback = parseServerCliArgs([], {
      PLUGIN_DATA: "C:\\Users\\alice\\data",
      PLUGIN_ROOT: "C:\\Users\\alice\\plugin",
    });
    expect(envFallback.dataDir).toBe("C:\\Users\\alice\\data");
    expect(envFallback.pluginRoot).toBe("C:\\Users\\alice\\plugin");

    const defaultFallback = parseServerCliArgs(["--data-dir=", "--plugin-root", "  "], {});
    expect(defaultFallback.dataDir).toBe(path.join(os.tmpdir(), "agy-vitals-data"));
    expect(defaultFallback.pluginRoot).toBe(process.cwd());
  });
});

describe("readHookProbeSnapshot", () => {
  it("returns pending when hook-probe.json does not exist", async () => {
    const dataDir = await makeTempDir("agy-vitals-pending-");
    const result = await readHookProbeSnapshot(dataDir);
    expect(result).toEqual({ status: "pending", probe: null });
  });

  it("returns synced and sanitizes paths when hook-probe.json is valid", async () => {
    const dataDir = await makeTempDir("agy-vitals-synced-");
    const probe: HookProbeSnapshot = {
      schemaVersion: 1,
      capturedAt: "2026-11-26T16:00:00.000Z",
      hookEventName: "PreToolUse",
      platform: "win32",
      nodeVersion: "v24.22.1",
      durationMs: 4.5,
      env: buildRedactedEnvRecord({
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: "csrf_secret_token_alpha",
        PLUGIN_ROOT: "C:\\Users\\SensitiveUser\\.gemini\\plugins\\agy-vitals",
        PLUGIN_DATA: "C:\\Users\\SensitiveUser\\.gemini\\data\\agy-vitals",
      }),
    };
    await fs.writeFile(path.join(dataDir, HOOK_PROBE_FILENAME), JSON.stringify(probe), "utf8");

    const result = await readHookProbeSnapshot(dataDir);
    expect(result.status).toBe("synced");
    if (result.status === "synced") {
      expect(result.probe.hookEventName).toBe("PreToolUse");
      expect(result.probe.env.PLUGIN_ROOT.preview).toBe(
        "C:\\Users\\<USER>\\.gemini\\plugins\\agy-vitals",
      );
      expect(result.probe.env.ANTIGRAVITY_CSRF_TOKEN.preview).toBe(
        hashSecretPreview("csrf_secret_token_alpha"),
      );
    }
  });

  it("returns corrupt without throwing on truncated JSON or schema violations", async () => {
    const dataDir = await makeTempDir("agy-vitals-corrupt-");
    const probeFile = path.join(dataDir, HOOK_PROBE_FILENAME);

    await fs.writeFile(probeFile, '{"schemaVersion": 1, "broken": ', "utf8");
    const truncated = await readHookProbeSnapshot(dataDir);
    expect(truncated.status).toBe("corrupt");
    expect(truncated.probe).toBeNull();
    if (truncated.status === "corrupt") {
      expect(truncated.error).toContain("Invalid JSON");
      expect(truncated.error).not.toContain('"broken"');
    }

    await fs.writeFile(probeFile, JSON.stringify({ schemaVersion: 2, partial: true }), "utf8");
    const invalidSchema = await readHookProbeSnapshot(dataDir);
    expect(invalidSchema.status).toBe("corrupt");
    expect(invalidSchema.probe).toBeNull();
  });
});

describe("buildHostDiagnosticsReport", () => {
  it("merges redacted server env and hook probe without leaking plaintext tokens or user paths", async () => {
    const dataDir = await makeTempDir("agy-vitals-diag-");
    const fakeUserDir = path.join(dataDir, "Users", "RealDeveloperName", "data");
    const secretToken = "tok_live_never_leak_99887766";

    const probe: HookProbeSnapshot = {
      schemaVersion: 1,
      capturedAt: "2026-11-26T16:10:00.000Z",
      hookEventName: "PostToolUse",
      platform: "win32",
      nodeVersion: "v24.22.1",
      durationMs: 2.1,
      env: buildRedactedEnvRecord({
        ANTIGRAVITY_LS_ADDRESS: "http://localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        PLUGIN_ROOT: "C:\\Users\\RealDeveloperName\\.gemini\\plugins\\agy-vitals",
        PLUGIN_DATA: "C:\\Users\\RealDeveloperName\\.gemini\\data",
      }),
    };
    await fs.writeFile(path.join(dataDir, HOOK_PROBE_FILENAME), JSON.stringify(probe), "utf8");

    const report = await buildHostDiagnosticsReport({
      surface: "aux_pane",
      dataDir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: "http://user:pass@127.0.0.1:5387",
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        PLUGIN_ROOT: "C:\\Users\\RealDeveloperName\\.gemini\\plugins\\agy-vitals",
        PLUGIN_DATA: "C:\\Users\\RealDeveloperName\\.gemini\\data",
      },
      now: () => new Date("2026-11-26T16:15:00.000Z"),
    });

    expect(report.generatedAt).toBe("2026-11-26T16:15:00.000Z");
    expect(report.surface).toBe("aux_pane");
    expect(report.hookProbeStatus).toBe("synced");
    expect(report.server.serverName).toBe(MCP_SERVER_FULL_NAME);
    expect(report.server.pluginVersion).toBe(PLUGIN_VERSION);
    expect(report.server.env.ANTIGRAVITY_CSRF_TOKEN.status).toBe("present");
    expect(report.server.env.ANTIGRAVITY_CSRF_TOKEN.length).toBe(secretToken.length);
    expect(report.server.env.ANTIGRAVITY_CSRF_TOKEN.preview).toBe(hashSecretPreview(secretToken));
    expect(report.server.env.ANTIGRAVITY_LS_ADDRESS.preview).toBe("http://127.0.0.1:5387");
    expect(fakeUserDir).toContain("RealDeveloperName");

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain("never_leak");
    expect(serialized).not.toContain("RealDeveloperName");
    expect(serialized).not.toContain("user:pass");
    expect(serialized).toContain("<USER>");
  });

  it("attaches redacted hostContextProbe when provided and validates via isHostDiagnosticsReport", async () => {
    const dataDir = await makeTempDir("agy-vitals-probe-diag-");
    const secretVal = "super_secret_token_should_never_appear";
    const extra = {
      _meta: {
        zetaSecret: secretVal,
        "com.google.antigravity/session": {
          activeTab: secretVal,
          workspaceToken: "another_secret_value",
        },
        alphaFlag: true,
      },
      requestInfo: {
        headers: {
          "X-Antigravity-Conversation-Id": "conv-header-42",
          authorization: `Bearer ${secretVal}`,
        },
      },
      sessionId: "sess-value-hidden",
    };

    const resolvedId = extractMetaConversationId(extra);
    expect(resolvedId).toBe("conv-header-42");

    const hostContextProbe = captureHostContextProbeKeys(extra, "vitals_open_session", resolvedId);
    expect(hostContextProbe.lastToolName).toBe("vitals_open_session");
    expect(hostContextProbe.resolvedConversationIdPresent).toBe(true);
    expect(hostContextProbe.extraKeys).toEqual(["_meta", "requestInfo", "sessionId"]);
    expect(hostContextProbe.metaKeys).toEqual([
      "alphaFlag",
      "com.google.antigravity/session",
      "zetaSecret",
    ]);
    expect(hostContextProbe.nestedAntigravityKeys).toEqual([
      "com.google.antigravity/session.activeTab",
      "com.google.antigravity/session.workspaceToken",
    ]);

    const probeSerialized = JSON.stringify(hostContextProbe);
    expect(probeSerialized).not.toContain(secretVal);
    expect(probeSerialized).not.toContain("another_secret_value");
    expect(probeSerialized).not.toContain("conv-header-42");
    expect(probeSerialized).not.toContain("sess-value-hidden");

    const report = await buildHostDiagnosticsReport({
      surface: "aux_pane",
      dataDir,
      env: {},
      hostContextProbe,
      now: () => new Date("2026-11-30T12:00:00.000Z"),
    });

    expect(report.hostContextProbe).toEqual(hostContextProbe);
    expect(isHostDiagnosticsReport(report)).toBe(true);
    expect(
      isHostDiagnosticsReport({
        ...report,
        hostContextProbe: {
          ...hostContextProbe,
          extraKeys: [123],
        },
      }),
    ).toBe(false);
  });

  it("caps captured probe keys at 32 sorted entries and handles header fallback variations", () => {
    const oversizedMeta: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      oversizedMeta[`key_${String(i).padStart(2, "0")}`] = `secret_val_${i}`;
    }

    const probe = captureHostContextProbeKeys(
      { _meta: oversizedMeta },
      "vitals_list_tasks",
      undefined,
    );
    expect(probe.metaKeys).toHaveLength(32);
    expect(probe.metaKeys[0]).toBe("key_00");
    expect(probe.metaKeys[31]).toBe("key_31");
    expect(probe.resolvedConversationIdPresent).toBe(false);
    expect(JSON.stringify(probe)).not.toContain("secret_val_");

    expect(
      extractMetaConversationId({
        requestInfo: {
          headers: {
            "X-CONVERSATION-ID": ["  conv-array-99  "],
          },
        },
      }),
    ).toBe("conv-array-99");
  });

  it("extracts SDK v2 extra.mcpReq._meta, envelope, http.req Headers, and sessionId without leaking values", () => {
    const secretVal = "v2_secret_token_never_leak";
    const sdkV2Extra = {
      sessionId: "sess-v2-secret-id",
      mcpReq: {
        id: "req-1",
        method: "tools/call",
        _meta: {
          progressToken: "pt-hidden",
          "com.google.antigravity/session": {
            conversationId: "conv-v2-meta-1",
            secretNonce: secretVal,
          },
        },
        envelope: {
          jsonrpc: "2.0",
          _meta: {
            envelopeKey: "hidden-envelope-val",
            "com.google.antigravity/trace": {
              traceId: "trace-secret",
            },
          },
        },
      },
      http: {
        req: {
          headers: new Headers({
            "x-antigravity-conversation-id": "conv-http-should-lose-to-meta",
            authorization: `Bearer ${secretVal}`,
          }),
        },
      },
    };

    const resolvedFromV2Meta = extractMetaConversationId(sdkV2Extra);
    expect(resolvedFromV2Meta).toBe("conv-v2-meta-1");

    const probe = captureHostContextProbeKeys(
      sdkV2Extra,
      "vitals_open_session",
      resolvedFromV2Meta,
    );
    expect(probe.extraKeys).toEqual(["http", "mcpReq", "sessionId"]);
    expect(probe.mcpReqKeys).toEqual(["_meta", "envelope", "id", "method"]);
    expect(probe.envelopeKeys).toEqual(["_meta", "jsonrpc"]);
    expect(probe.metaKeys).toEqual([
      "com.google.antigravity/session",
      "com.google.antigravity/trace",
      "envelopeKey",
      "progressToken",
    ]);
    expect(probe.nestedAntigravityKeys).toEqual([
      "com.google.antigravity/session.conversationId",
      "com.google.antigravity/session.secretNonce",
      "com.google.antigravity/trace.traceId",
    ]);
    expect(probe.sessionIdPresent).toBe(true);
    expect(probe.resolvedConversationIdPresent).toBe(true);
    expect(
      isHostDiagnosticsReport({
        schemaVersion: 1,
        generatedAt: "2026-11-30T12:00:00.000Z",
        surface: "aux_pane",
        server: {
          capturedAt: "2026-11-30T12:00:00.000Z",
          platform: "win32",
          nodeVersion: "v24.22.1",
          serverName: MCP_SERVER_FULL_NAME,
          pluginVersion: PLUGIN_VERSION,
          pluginDataDir: "C:\\tmp\\data",
          env: buildRedactedEnvRecord({}),
        },
        hookProbe: null,
        hookProbeStatus: "pending",
        hostContextProbe: probe,
      }),
    ).toBe(true);

    const serialized = JSON.stringify(probe);
    expect(serialized).not.toContain(secretVal);
    expect(serialized).not.toContain("sess-v2-secret-id");
    expect(serialized).not.toContain("conv-v2-meta-1");
    expect(serialized).not.toContain("hidden-envelope-val");
    expect(serialized).not.toContain("trace-secret");

    // Envelope fallback when mcpReq._meta has no conversationId
    expect(
      extractMetaConversationId({
        mcpReq: {
          _meta: { progressToken: "pt-1" },
          envelope: {
            _meta: {
              "com.google.antigravity/conversationId": "  conv-envelope-2  ",
            },
          },
        },
      }),
    ).toBe("conv-envelope-2");

    // Direct field on mcpReq.envelope
    expect(
      extractMetaConversationId({
        mcpReq: {
          envelope: {
            conversation_id: "conv-envelope-direct-3",
          },
        },
      }),
    ).toBe("conv-envelope-direct-3");

    // Web Fetch Headers via extra.http.req.headers fallback
    expect(
      extractMetaConversationId({
        http: {
          req: {
            headers: new Headers({
              "x-conversation-id": "  conv-web-headers-4  ",
            }),
          },
        },
      }),
    ).toBe("conv-web-headers-4");

    // Rejects invalid optional SDK v2 probe fields in isHostDiagnosticsReport
    expect(
      isHostDiagnosticsReport({
        schemaVersion: 1,
        generatedAt: "2026-11-30T12:00:00.000Z",
        surface: "aux_pane",
        server: {
          capturedAt: "2026-11-30T12:00:00.000Z",
          platform: "win32",
          nodeVersion: "v24.22.1",
          serverName: MCP_SERVER_FULL_NAME,
          pluginVersion: PLUGIN_VERSION,
          pluginDataDir: "C:\\tmp\\data",
          env: buildRedactedEnvRecord({}),
        },
        hookProbe: null,
        hookProbeStatus: "pending",
        hostContextProbe: {
          ...probe,
          sessionIdPresent: "yes",
        },
      }),
    ).toBe(false);
  });

  it("extracts antigravity.google/conversation_id, antigravity.google/conversationId, and nested antigravity.google/* without leaking values", () => {
    const convSnake = "conv-antigravity-google-snake-1";
    const extraSnake = {
      mcpReq: {
        _meta: {
          "antigravity.google/conversation_id": convSnake,
        },
      },
    };
    const resolvedSnake = extractMetaConversationId(extraSnake);
    expect(resolvedSnake).toBe(convSnake);

    const probeSnake = captureHostContextProbeKeys(extraSnake, "vitals_list_tasks", resolvedSnake);
    expect(probeSnake.resolvedConversationIdPresent).toBe(true);
    expect(probeSnake.metaKeys).toEqual(["antigravity.google/conversation_id"]);
    expect(JSON.stringify(probeSnake)).not.toContain(convSnake);

    const convCamel = "conv-antigravity-google-camel-2";
    expect(
      extractMetaConversationId({
        mcpReq: {
          _meta: {
            "antigravity.google/conversationId": convCamel,
          },
        },
      }),
    ).toBe(convCamel);

    const convNested = "conv-antigravity-google-nested-3";
    const extraNested = {
      mcpReq: {
        _meta: {
          "antigravity.google/session": {
            conversation_id: convNested,
            secretNonce: "hidden-nested-secret",
          },
        },
      },
    };
    const resolvedNested = extractMetaConversationId(extraNested);
    expect(resolvedNested).toBe(convNested);

    const probeNested = captureHostContextProbeKeys(
      extraNested,
      "vitals_open_session",
      resolvedNested,
    );
    expect(probeNested.resolvedConversationIdPresent).toBe(true);
    expect(probeNested.nestedAntigravityKeys).toEqual([
      "antigravity.google/session.conversation_id",
      "antigravity.google/session.secretNonce",
    ]);
    expect(JSON.stringify(probeNested)).not.toContain(convNested);
    expect(JSON.stringify(probeNested)).not.toContain("hidden-nested-secret");
  });
});
