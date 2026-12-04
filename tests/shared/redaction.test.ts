import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_SESSION_WINDOW_MS,
  APP_RESOURCE_URI,
  BRIDGE_EVENT_MAX_LINE_BYTES,
  buildRedactedEnvRecord,
  CONVERSATION_RETRY_COOLDOWN_MS,
  CONVERSATION_RPC_TIMEOUT_MS,
  DEFAULT_UI_PREFS,
  EVENTS_LOG_FILENAME,
  EVENTS_ROTATE_KEEP_LINES,
  EVENTS_ROTATE_MAX_BYTES,
  EVENTS_ROTATE_MAX_LINES,
  HEALTH_SNAP_FILENAME,
  hashSecretPreview,
  isBridgeEvent,
  isEntrypointToolResult,
  isHealthSnapshot,
  isHookProbeSnapshot,
  isLogTailResponse,
  isTelemetrySnapshot,
  isUiPrefs,
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  LOG_TAIL_MAX_CHUNK_BYTES,
  MAX_ACTIVE_SESSIONS,
  MAX_IN_FLIGHT_TOOLS,
  MAX_LOG_TAIL_RESPONSE_BYTES,
  MCP_SERVER_FULL_NAME,
  MCP_SERVER_KEY,
  MCP_TOOL_NAMES,
  PROBED_ENV_KEYS,
  redactEnvEntry,
  redactLogForCopy,
  redactSensitiveSecrets,
  redactUserPaths,
  SCHEDULER_DEFAULTS,
  STAT_RECONCILE_INTERVAL_MS,
  SURFACE_SUBTITLES,
  sanitizeReportForExport,
  TASK_SILENT_THRESHOLD_MS,
  THEME_SWATCH_TOKENS,
  UI_LOCALE_PREF_VALUES,
  UI_PREFS_FILENAME,
} from "../../src/shared/index";

describe("shared constants contract", () => {
  it("locks MCP server key, resource URI, surface subtitles, and 8 theme tokens", () => {
    expect(MCP_SERVER_KEY).toBe("core");
    expect(MCP_SERVER_FULL_NAME).toBe("agy-vitals_core");
    expect(APP_RESOURCE_URI).toBe("ui://agy-vitals/app.html");
    expect(MAX_IN_FLIGHT_TOOLS).toBe(4);
    expect(SURFACE_SUBTITLES).toEqual({
      aux_pane: "Session",
      global: "Global",
      inline: "Snapshot",
    });
    expect(THEME_SWATCH_TOKENS).toHaveLength(8);
  });

  it("locks Phase 2 MCP tools, state bridge thresholds, log budgets, and scheduler cadence", () => {
    expect(MCP_TOOL_NAMES.LIST_TASKS).toBe("vitals_list_tasks");
    expect(MCP_TOOL_NAMES.READ_LOG_TAIL).toBe("vitals_read_log_tail");
    expect(MCP_TOOL_NAMES.RETRY_CONVERSATION).toBe("vitals_retry_conversation");

    expect(EVENTS_LOG_FILENAME).toBe("events.jsonl");
    expect(HEALTH_SNAP_FILENAME).toBe("health-snap.json");
    expect(UI_PREFS_FILENAME).toBe("ui-prefs.json");
    expect(EVENTS_ROTATE_MAX_BYTES).toBe(1_048_576);
    expect(EVENTS_ROTATE_MAX_LINES).toBe(2_000);
    expect(EVENTS_ROTATE_KEEP_LINES).toBe(500);
    expect(BRIDGE_EVENT_MAX_LINE_BYTES).toBe(4_096);

    expect(ACTIVE_SESSION_WINDOW_MS).toBe(86_400_000);
    expect(MAX_ACTIVE_SESSIONS).toBe(20);
    expect(STAT_RECONCILE_INTERVAL_MS).toBe(2_500);
    expect(TASK_SILENT_THRESHOLD_MS).toBe(15_000);

    expect(LOG_TAIL_DEFAULT_CHUNK_BYTES).toBe(32_768);
    expect(LOG_TAIL_MAX_CHUNK_BYTES).toBe(49_152);
    expect(MAX_LOG_TAIL_RESPONSE_BYTES).toBe(65_536);
    expect(CONVERSATION_RPC_TIMEOUT_MS).toBe(2_000);
    expect(CONVERSATION_RETRY_COOLDOWN_MS).toBe(10_000);

    expect(SCHEDULER_DEFAULTS.LOG_FOLLOW_ACTIVE_MS).toBe(1_500);
    expect(SCHEDULER_DEFAULTS.LOG_FOLLOW_TERMINAL_MS).toBe(5_000);
    expect(UI_LOCALE_PREF_VALUES).toEqual(["auto", "en", "zh-CN"]);
    expect(DEFAULT_UI_PREFS).toEqual({
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      autoFollowDefault: true,
      wrapLinesDefault: true,
      autoEscalateEnabled: false,
      autoEscalateTaskCooldownMs: 600_000,
      autoEscalateSessionCooldownMs: 180_000,
      autoEscalateMaxPerSession: 3,
      governanceStrictPreToolUse: true,
      defaultHealthFilter: "all",
      collapseTerminalDefault: true,
      locale: "auto",
      contextAttachGranularity: "compact",
    });
  });
});

describe("hashSecretPreview", () => {
  it("produces deterministic sha256:<8hex> matching Node crypto without leaking token substrings", () => {
    const token = "super-secret-csrf-token-12345";
    const preview = hashSecretPreview(token);
    const expected = `sha256:${createHash("sha256").update(token, "utf8").digest("hex").slice(0, 8)}`;

    expect(preview).toMatch(/^sha256:[0-9a-f]{8}$/);
    expect(preview).toBe(expected);
    expect(hashSecretPreview(token)).toBe(preview);
    expect(hashSecretPreview("different-token-99999")).not.toBe(preview);

    for (let i = 0; i <= token.length - 4; i += 1) {
      const sub = token.slice(i, i + 4);
      expect(preview).not.toContain(sub);
    }
  });

  it("matches Node SHA-256 on empty and multi-byte UTF-8 inputs", () => {
    for (const sample of ["", "abc", "token-with-unicode-测试-🔐-end"]) {
      const expected = `sha256:${createHash("sha256").update(sample, "utf8").digest("hex").slice(0, 8)}`;
      expect(hashSecretPreview(sample)).toBe(expected);
    }
  });
});

describe("redactEnvEntry", () => {
  it("redacts ANTIGRAVITY_CSRF_TOKEN with length and sha256 preview", () => {
    const token = "tok_live_987654321";
    const entry = redactEnvEntry("ANTIGRAVITY_CSRF_TOKEN", token);

    expect(entry).toEqual({
      key: "ANTIGRAVITY_CSRF_TOKEN",
      status: "present",
      length: 18,
      preview: hashSecretPreview(token),
      redacted: true,
    });
    expect(entry.preview).toMatch(/^sha256:[0-9a-f]{8}$/);
    expect(entry.preview).not.toContain("tok_");
    expect(entry.preview).not.toContain("9876");
  });

  it("returns missing metadata when value is undefined or whitespace", () => {
    expect(redactEnvEntry("ANTIGRAVITY_CSRF_TOKEN", undefined)).toEqual({
      key: "ANTIGRAVITY_CSRF_TOKEN",
      status: "missing",
      length: 0,
      preview: "missing",
      redacted: true,
    });
    expect(redactEnvEntry("ANTIGRAVITY_LS_ADDRESS", "   ")).toEqual({
      key: "ANTIGRAVITY_LS_ADDRESS",
      status: "missing",
      length: 0,
      preview: "missing",
      redacted: false,
    });
  });
});

describe("redactUserPaths", () => {
  it("replaces Windows, file URI, macOS, and Linux usernames including spaces with <USER>", () => {
    expect(redactUserPaths("C:\\Users\\alice\\.gemini\\config")).toBe(
      "C:\\Users\\<USER>\\.gemini\\config",
    );
    expect(redactUserPaths("C:\\Users\\John Doe\\.gemini\\plugins")).toBe(
      "C:\\Users\\<USER>\\.gemini\\plugins",
    );
    expect(redactUserPaths("file:///C:/Users/John Doe/.gemini/app.html")).toBe(
      "file:///C:/Users/<USER>/.gemini/app.html",
    );
    expect(redactUserPaths("/Users/John Doe/.gemini/antigravity")).toBe(
      "/Users/<USER>/.gemini/antigravity",
    );
    expect(redactUserPaths("/home/alice/.gemini/antigravity")).toBe(
      "/home/<USER>/.gemini/antigravity",
    );
    expect(redactUserPaths("C:\\Users\\John Doe")).toBe("C:\\Users\\<USER>");
    expect(redactUserPaths("C:\\Users\\alice\\.gemini;C:\\Users\\John Doe\\data")).toBe(
      "C:\\Users\\<USER>\\.gemini;C:\\Users\\<USER>\\data",
    );
  });
});

describe("redactSensitiveSecrets and redactLogForCopy", () => {
  it("strips Bearer tokens, CSRF/Authorization headers, URL userinfo, and secret env assignments", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
      "Token check: Bearer super_secret_token_xyz",
      "x-antigravity-csrf-token: csrf-uuid-1234-5678",
      "x-codeium-csrf-token=legacy-csrf-9999",
      "https://deploy_user:s3cr3tPass@registry.example.com/pkg",
      "API_KEY=secret123 MY_SECRET=\"quoted-secret-val\" DB_PASSWORD='single_quoted_pw'",
    ].join("\n");

    const redacted = redactSensitiveSecrets(raw);

    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(redacted).not.toContain("super_secret_token_xyz");
    expect(redacted).not.toContain("csrf-uuid-1234-5678");
    expect(redacted).not.toContain("legacy-csrf-9999");
    expect(redacted).not.toContain("deploy_user:s3cr3tPass");
    expect(redacted).not.toContain("secret123");
    expect(redacted).not.toContain("quoted-secret-val");
    expect(redacted).not.toContain("single_quoted_pw");

    expect(redacted).toContain("Authorization: Bearer <REDACTED>");
    expect(redacted).toContain("Token check: Bearer <REDACTED>");
    expect(redacted).toContain("x-antigravity-csrf-token: <REDACTED>");
    expect(redacted).toContain("x-codeium-csrf-token: <REDACTED>");
    expect(redacted).toContain("https://<REDACTED>@registry.example.com/pkg");
    expect(redacted).toContain("API_KEY=<REDACTED>");
    expect(redacted).toContain("MY_SECRET=<REDACTED>");
    expect(redacted).toContain("DB_PASSWORD=<REDACTED>");
  });

  it("redacts both username paths (including spaces) and credentials in redactLogForCopy", () => {
    const log = [
      "Running in C:\\Users\\John Doe\\repo\\agy-vitals",
      "POST http://admin:hunter2@localhost:9335/product.v1.ConversationService/ListConversations",
      "x-antigravity-csrf-token: abcdef-123456",
      "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.ghijkl",
      "API_KEY=secret123",
    ].join("\n");

    const safe = redactLogForCopy(log);
    expect(safe).toContain("C:\\Users\\<USER>\\repo\\agy-vitals");
    expect(safe).toContain("http://<REDACTED>@localhost:9335/");
    expect(safe).toContain("x-antigravity-csrf-token: <REDACTED>");
    expect(safe).toContain("Bearer <REDACTED>");
    expect(safe).toContain("API_KEY=<REDACTED>");
    expect(safe).not.toContain("John Doe");
    expect(safe).not.toContain("hunter2");
    expect(safe).not.toContain("abcdef-123456");
    expect(safe).not.toContain("secret123");
  });
});

describe("buildRedactedEnvRecord", () => {
  it("outputs all 4 PROBED_ENV_KEYS and strips userinfo credentials from ANTIGRAVITY_LS_ADDRESS", () => {
    const record = buildRedactedEnvRecord({
      ANTIGRAVITY_LS_ADDRESS: "http://user:pass@localhost:5387",
      ANTIGRAVITY_CSRF_TOKEN: "secret_token_abcdef",
      PLUGIN_ROOT: "C:\\Users\\John Doe\\.gemini\\plugins\\agy-vitals",
      PLUGIN_DATA: undefined,
    });

    expect(Object.keys(record)).toEqual([...PROBED_ENV_KEYS]);
    expect(record.ANTIGRAVITY_LS_ADDRESS).toEqual({
      key: "ANTIGRAVITY_LS_ADDRESS",
      status: "present",
      length: "http://user:pass@localhost:5387".length,
      preview: "http://localhost:5387",
      redacted: true,
    });
    expect(record.PLUGIN_ROOT.preview).toBe("C:\\Users\\<USER>\\.gemini\\plugins\\agy-vitals");
    expect(record.PLUGIN_DATA.status).toBe("missing");
    expect(record.ANTIGRAVITY_CSRF_TOKEN.preview).toMatch(/^sha256:[0-9a-f]{8}$/);

    const bare = buildRedactedEnvRecord({
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:5387",
    });
    expect(bare.ANTIGRAVITY_LS_ADDRESS).toEqual({
      key: "ANTIGRAVITY_LS_ADDRESS",
      status: "present",
      length: 14,
      preview: "127.0.0.1:5387",
      redacted: false,
    });
  });
});

describe("sanitizeReportForExport", () => {
  it("recursively redacts paths in nested objects and arrays without mutating the source", () => {
    const source = {
      pluginDataDir: "C:\\Users\\John Doe\\.gemini\\data",
      nested: {
        paths: ["/Users/Jane Smith/dev", "/home/bob/work"],
        count: 4,
      },
    };
    const snapshot = structuredClone(source);
    const sanitized = sanitizeReportForExport(source);

    expect(source).toEqual(snapshot);
    expect(sanitized).toEqual({
      pluginDataDir: "C:\\Users\\<USER>\\.gemini\\data",
      nested: {
        paths: ["/Users/<USER>/dev", "/home/<USER>/work"],
        count: 4,
      },
    });
  });
});

describe("runtime type guards", () => {
  const validEnv = buildRedactedEnvRecord({
    ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
    ANTIGRAVITY_CSRF_TOKEN: "tok_test_12345",
    PLUGIN_ROOT: "C:\\Users\\alice\\plugin",
    PLUGIN_DATA: "C:\\Users\\alice\\data",
  });

  const validProbe = {
    schemaVersion: 1 as const,
    capturedAt: "2026-11-26T16:00:00Z",
    hookEventName: "PreToolUse",
    platform: "win32",
    nodeVersion: "v24.22.1",
    durationMs: 3.2,
    env: validEnv,
  };

  it("validates HookProbeSnapshot and rejects malformed payloads", () => {
    expect(isHookProbeSnapshot(validProbe)).toBe(true);
    expect(isHookProbeSnapshot(null)).toBe(false);
    expect(isHookProbeSnapshot({ ...validProbe, schemaVersion: 2 })).toBe(false);
    expect(isHookProbeSnapshot({ ...validProbe, durationMs: -1 })).toBe(false);
    expect(
      isHookProbeSnapshot({
        ...validProbe,
        env: { ...validEnv, PLUGIN_DATA: undefined },
      }),
    ).toBe(false);
  });

  it("validates EntrypointToolResult and rejects mismatched surface subtitles", () => {
    const validResult = {
      surface: "aux_pane" as const,
      surfaceSubtitle: "Session" as const,
      diagnostics: {
        schemaVersion: 1 as const,
        generatedAt: "2026-11-26T16:00:00Z",
        surface: "aux_pane" as const,
        server: {
          capturedAt: "2026-11-26T16:00:00Z",
          platform: "win32",
          nodeVersion: "v24.22.1",
          serverName: "agy-vitals_core",
          pluginVersion: "2.0.0",
          pluginDataDir: "C:\\Users\\<USER>\\data",
          env: validEnv,
        },
        hookProbe: validProbe,
        hookProbeStatus: "synced" as const,
      },
    };

    expect(isEntrypointToolResult(validResult)).toBe(true);
    expect(
      isEntrypointToolResult({
        ...validResult,
        surfaceSubtitle: "Global",
      }),
    ).toBe(false);
    expect(
      isEntrypointToolResult({
        ...validResult,
        diagnostics: { ...validResult.diagnostics, hookProbe: { bad: true } },
      }),
    ).toBe(false);
  });

  it("validates Phase 2 TelemetrySnapshot, LogTailResponse, BridgeEvent, HealthSnapshot, and UiPrefs guards", () => {
    const lsConnection = {
      mode: "fs_only" as const,
      degradedReason: "missing_env" as const,
      lastAttemptAt: "2026-11-27T01:00:00Z",
    };

    const task = {
      taskKey: "conv-1/task-11",
      conversationId: "conv-1",
      taskStepIndex: 11,
      title: "npm test",
      status: "running" as const,
      logExists: true,
      logBytes: 1024,
      quietDurationMs: 500,
      recentBytesPerSec: 128,
      undeliveredCount: 0,
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING" as const,
        fsStatus: "running" as const,
        hasDiscrepancy: false,
      },
    };

    const telemetry = {
      schemaVersion: 1 as const,
      generatedAt: "2026-11-27T01:00:00Z",
      windowHours: 24,
      maxSessions: 20,
      conversationStatus: lsConnection,
      summary: {
        activeSessionCount: 1,
        totalTaskCount: 1,
        runningTaskCount: 1,
        silentTaskCount: 0,
        discrepancyCount: 0,
        undeliveredCount: 0,
      },
      sessions: [
        {
          conversationId: "conv-1",
          lsRunState: "RUN_STATE_RUNNING" as const,
          lastActivityAt: "2026-11-27T01:00:00Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [task],
        },
      ],
      tasks: [task],
    };

    expect(isTelemetrySnapshot(telemetry)).toBe(true);
    expect(isTelemetrySnapshot({ ...telemetry, schemaVersion: 2 })).toBe(false);
    expect(isTelemetrySnapshot({ ...telemetry, tasks: [{ bad: true }] })).toBe(false);

    const logTail = {
      ok: true,
      logPath: "C:\\Users\\alice\\task-11.log",
      content: "hello",
      startOffset: 0,
      endOffset: 5,
      totalBytes: 5,
      prevOffset: 0,
      hasEarlier: false,
      truncated: false,
      chunkBytes: 32_768,
    };
    expect(isLogTailResponse(logTail)).toBe(true);
    expect(isLogTailResponse({ ...logTail, startOffset: -1 })).toBe(false);

    const bridgeEvent = {
      schemaVersion: 1 as const,
      ts: "2026-11-27T01:00:00Z",
      hookEventName: "PreToolUse" as const,
      toolName: "run_command",
      decision: "allow" as const,
    };
    expect(isBridgeEvent(bridgeEvent)).toBe(true);
    expect(isBridgeEvent({ ...bridgeEvent, hookEventName: "Stop" })).toBe(false);

    const healthSnap = {
      schemaVersion: 1 as const,
      revision: 1,
      generatedAt: "2026-11-27T01:00:00Z",
      lsConnection,
      activeSessionCount: 1,
      runningTaskCount: 1,
      discrepancyCount: 0,
      tasks: [
        {
          taskKey: "conv-1/task-11",
          conversationId: "conv-1",
          status: "running" as const,
          logBytes: 1024,
          undeliveredCount: 0,
        },
      ],
    };
    expect(isHealthSnapshot(healthSnap)).toBe(true);
    expect(isHealthSnapshot({ ...healthSnap, revision: -1 })).toBe(false);

    const prefs = {
      schemaVersion: 1 as const,
      updatedAt: "2026-11-27T01:00:00Z",
      ...DEFAULT_UI_PREFS,
    };
    expect(isUiPrefs(prefs)).toBe(true);
    expect(isUiPrefs({ ...prefs, autoFollowDefault: "yes" })).toBe(false);
  });
});
