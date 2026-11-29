import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseServerCliArgs } from "../../src/server/cli";
import { readHookProbeSnapshot } from "../../src/server/diagnostics/hook-probe-reader";
import { buildHostDiagnosticsReport } from "../../src/server/diagnostics/host-diagnostics";
import {
  buildRedactedEnvRecord,
  HOOK_PROBE_FILENAME,
  type HookProbeSnapshot,
  hashSecretPreview,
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
});
