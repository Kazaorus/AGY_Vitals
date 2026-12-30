import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildAllArtifacts,
  MAX_HOOK_BUNDLE_BYTES,
  MAX_HTML_BYTES,
  MAX_RULES_AGENTS_BYTES,
  REQUIRED_STAGING_FILES,
  stripInlineScriptAndStyleBodies,
  validateRulesAgents,
  validateSkillMarkdown,
  validateStagingDir,
} from "../../scripts/build.mjs";
import { deployPlugin, uninstallPlugin } from "../../scripts/deploy.mjs";
import type { RulesListSnapshot, SaveRulePackResult } from "../../src/server/rules/index";
import {
  ACTIVE_RULES_FILENAME,
  type AnalyticsQueryResult,
  APP_RESOURCE_MIME,
  APP_RESOURCE_URI,
  deriveDraftRuleFromHangPattern,
  EVENTS_LOG_FILENAME,
  HEALTH_SNAP_FILENAME,
  type HealthSnapshot,
  HOOK_PROBE_FILENAME,
  type HostDiagnosticsReport,
  isBridgeEvent,
  isEntrypointToolResult,
  isHealthSnapshot,
  isHookProbeSnapshot,
  isLogTailResponse,
  isTelemetrySnapshot,
  MAX_LOG_TAIL_RESPONSE_BYTES,
  MCP_TOOL_NAMES,
  RESCUE_AUDIT_FILENAME,
  validateCustomHygieneRule,
} from "../../src/shared/index";

const SENTINEL_CSRF_TOKEN = "csrf_e2e_sentinel_secret_value_do_not_leak_98765";
const SENTINEL_OWNER = "E2ESentinelOwner";
const FIXTURES_DIR = path.resolve(import.meta.dirname, "..", "fixtures", "telemetry");
const SAMPLE_CONV_ID = "11111111-1111-4111-8111-111111111111";

const ROOT_DIR = path.resolve(import.meta.dirname, "..", "..");

let tempBuildRootDir = "";
let tempDistDir = "";
let stagingDir = "";
let tempDataDir = "";
let tempBrainRoot = "";
let tempDeployParentDir = "";

function assertNoNodeModulesTree(dirPath: string): void {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    expect(entry.name).not.toBe("node_modules");
    if (entry.isDirectory()) {
      assertNoNodeModulesTree(path.join(dirPath, entry.name));
    }
  }
}

beforeAll(async () => {
  tempBuildRootDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-build-"));
  tempDistDir = path.join(tempBuildRootDir, "dist");
  stagingDir = path.join(tempBuildRootDir, "dist-plugin");
  await buildAllArtifacts({
    rootDir: ROOT_DIR,
    distDir: tempDistDir,
    stagingDir,
    quiet: true,
    logLevel: "silent",
  });
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-data-"));
  tempBrainRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-brain-"));
  tempDeployParentDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-deploy-"));
}, 45_000);

afterAll(() => {
  if (tempBuildRootDir) {
    fs.rmSync(tempBuildRootDir, { recursive: true, force: true });
  }
  if (tempDataDir) {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
  if (tempBrainRoot) {
    fs.rmSync(tempBrainRoot, { recursive: true, force: true });
  }
  if (tempDeployParentDir) {
    fs.rmSync(tempDeployParentDir, { recursive: true, force: true });
  }
});

describe("AGY Vitals end-to-end build, hook, stdio MCP server, and deploy pipeline", () => {
  it("stages zero-node_modules dist-plugin/ with valid size and CSP constraints across all 3 artifacts", () => {
    const validation = validateStagingDir(stagingDir);
    expect(validation.valid).toBe(true);
    expect(validation.files).toEqual(REQUIRED_STAGING_FILES);
    assertNoNodeModulesTree(stagingDir);

    for (const relPath of REQUIRED_STAGING_FILES) {
      expect(fs.existsSync(path.join(stagingDir, relPath))).toBe(true);
    }

    expect(validation.sizes.hookBytes).toBeGreaterThan(0);
    expect(validation.sizes.hookBytes).toBeLessThan(MAX_HOOK_BUNDLE_BYTES);
    expect(validation.sizes.htmlBytes).toBeGreaterThan(0);
    expect(validation.sizes.htmlBytes).toBeLessThan(MAX_HTML_BYTES);
    expect(validation.sizes.rulesAgentsBytes).toBeGreaterThan(0);
    expect(validation.sizes.rulesAgentsBytes).toBeLessThan(MAX_RULES_AGENTS_BYTES);

    const rulesContent = fs.readFileSync(path.join(stagingDir, "rules/AGENTS.md"), "utf8");
    expect(() =>
      validateRulesAgents(rulesContent, validation.sizes.rulesAgentsBytes),
    ).not.toThrow();
    const skillContent = fs.readFileSync(
      path.join(stagingDir, "skills/vitals-triage/SKILL.md"),
      "utf8",
    );
    expect(() => validateSkillMarkdown(skillContent, "vitals-triage")).not.toThrow();

    const htmlContent = fs.readFileSync(path.join(stagingDir, "dist/ui/app.html"), "utf8");
    const htmlTagsOnly = stripInlineScriptAndStyleBodies(htmlContent);
    expect(htmlTagsOnly).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
    expect(htmlTagsOnly).not.toMatch(/<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?/i);
  });

  it("executes built dist/hooks/entry.cjs via OS shell to write redacted hook-probe.json", () => {
    const hooksManifest = JSON.parse(
      fs.readFileSync(path.join(stagingDir, "hooks.json"), "utf8"),
    ) as {
      "agy-vitals-probe": {
        PreToolUse: Array<{ hooks: Array<{ command: string }> }>;
      };
    };
    const hookCommand = hooksManifest["agy-vitals-probe"].PreToolUse[0].hooks[0].command;
    expect(hookCommand).toBe("node dist/hooks/entry.cjs");

    const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const shellArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", hookCommand] : ["-c", hookCommand];

    const startedAt = performance.now();
    const proc = spawnSync(shellBin, shellArgs, {
      cwd: stagingDir,
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        toolName: "run_command",
        conversationId: SAMPLE_CONV_ID,
        stepIdx: 3,
        toolCallId: "call-e2e-hook-3",
        toolInput: { CommandLine: "npm test" },
      }),
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: SENTINEL_CSRF_TOKEN,
        PLUGIN_ROOT: `C:\\Users\\${SENTINEL_OWNER}\\.gemini\\config\\plugins\\agy-vitals`,
        PLUGIN_DATA: tempDataDir,
      },
    });
    const elapsedMs = performance.now() - startedAt;

    expect(proc.status).toBe(0);
    expect(proc.stdout.trim()).toBe('{"decision":"allow"}');
    expect(elapsedMs).toBeLessThan(5000);

    const probePath = path.join(tempDataDir, HOOK_PROBE_FILENAME);
    expect(fs.existsSync(probePath)).toBe(true);
    const probeRaw = fs.readFileSync(probePath, "utf8");
    expect(probeRaw).not.toContain(SENTINEL_CSRF_TOKEN);
    expect(probeRaw).not.toContain(SENTINEL_OWNER);

    const probeParsed: unknown = JSON.parse(probeRaw);
    expect(isHookProbeSnapshot(probeParsed)).toBe(true);
    if (isHookProbeSnapshot(probeParsed)) {
      expect(probeParsed.hookEventName).toBe("PreToolUse");
      expect(probeParsed.env.ANTIGRAVITY_CSRF_TOKEN.status).toBe("present");
      expect(probeParsed.env.ANTIGRAVITY_CSRF_TOKEN.redacted).toBe(true);
      expect(probeParsed.env.PLUGIN_ROOT.preview).toContain("<USER>");
    }

    const eventsPath = path.join(tempDataDir, EVENTS_LOG_FILENAME);
    expect(fs.existsSync(eventsPath)).toBe(true);
    const eventsRaw = fs.readFileSync(eventsPath, "utf8");
    expect(eventsRaw).not.toContain(SENTINEL_CSRF_TOKEN);
    expect(eventsRaw).not.toContain(SENTINEL_OWNER);
    const eventLines = eventsRaw.trim().split(/\r?\n/);
    expect(eventLines.length).toBeGreaterThanOrEqual(1);
    const parsedEvent: unknown = JSON.parse(eventLines[0]);
    expect(isBridgeEvent(parsedEvent)).toBe(true);
    if (isBridgeEvent(parsedEvent)) {
      expect(parsedEvent.conversationId).toBe(SAMPLE_CONV_ID);
      expect(parsedEvent.toolCallId).toBe("call-e2e-hook-3");
      expect(parsedEvent.stepIdx).toBe(3);
    }
  });

  it("runs built dist/server/index.mjs over real StdioClientTransport with {} entrypoints and dual-side aggregation", async () => {
    const sysGenDir = path.join(tempBrainRoot, SAMPLE_CONV_ID, ".system_generated");
    fs.mkdirSync(path.join(sysGenDir, "logs"), { recursive: true });
    fs.mkdirSync(path.join(sysGenDir, "tasks"), { recursive: true });
    fs.mkdirSync(path.join(sysGenDir, "subagents"), { recursive: true });
    fs.mkdirSync(path.join(sysGenDir, "messages", "undelivered"), { recursive: true });

    const transcriptRaw = fs.readFileSync(
      path.join(FIXTURES_DIR, "transcript-sample.jsonl"),
      "utf8",
    );
    const ansiLogRaw = fs.readFileSync(path.join(FIXTURES_DIR, "task-log-ansi-sample.log"), "utf8");
    const subagents = JSON.parse(
      fs.readFileSync(path.join(FIXTURES_DIR, "subagent-sample.json"), "utf8"),
    ) as Array<{ conversationId: string }>;

    const task3LogPath = path.join(sysGenDir, "tasks", "task-3.log");
    fs.writeFileSync(path.join(sysGenDir, "logs", "transcript.jsonl"), transcriptRaw, "utf8");
    fs.writeFileSync(task3LogPath, ansiLogRaw, "utf8");
    fs.writeFileSync(
      path.join(sysGenDir, "subagents", `${subagents[0].conversationId}.json`),
      JSON.stringify(subagents[0]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(sysGenDir, "messages", "undelivered", "e2e-undelivered-msg"),
      "{}",
      "utf8",
    );

    const serverEntry = path.join(stagingDir, "dist/server/index.mjs");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        serverEntry,
        `--data-dir=${tempDataDir}`,
        `--plugin-root=${stagingDir}`,
        `--brain-root=${tempBrainRoot}`,
      ],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        // Use an unreachable local port so ConversationClient degrades cleanly to fs_only.
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1",
        ANTIGRAVITY_CSRF_TOKEN: SENTINEL_CSRF_TOKEN,
        PLUGIN_ROOT: `C:\\Users\\${SENTINEL_OWNER}\\.gemini\\config\\plugins\\agy-vitals`,
        PLUGIN_DATA: tempDataDir,
      },
    });

    const client = new Client(
      { name: "agy-vitals-e2e-client", version: "1.0.0" },
      { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
    );
    await client.connect(transport);

    try {
      const resourceResult = await client.readResource({ uri: APP_RESOURCE_URI });
      expect(resourceResult.contents).toHaveLength(1);
      const htmlResource = resourceResult.contents[0];
      expect(htmlResource.mimeType).toBe(APP_RESOURCE_MIME);
      const expectedHtml = fs.readFileSync(path.join(stagingDir, "dist/ui/app.html"), "utf8");
      expect("text" in htmlResource ? htmlResource.text : "").toBe(expectedHtml);

      const entrypointCases = [
        { tool: MCP_TOOL_NAMES.OPEN_SESSION, expectedSurface: "aux_pane" },
        { tool: MCP_TOOL_NAMES.OPEN_GLOBAL, expectedSurface: "global" },
        { tool: MCP_TOOL_NAMES.SHOW_SNAPSHOT, expectedSurface: "inline" },
      ] as const;

      for (const testCase of entrypointCases) {
        const res = await client.callTool({ name: testCase.tool, arguments: {} });
        expect(res.isError).not.toBe(true);
        expect(isEntrypointToolResult(res.structuredContent)).toBe(true);
        if (isEntrypointToolResult(res.structuredContent)) {
          expect(res.structuredContent.surface).toBe(testCase.expectedSurface);
          expect(res.structuredContent.diagnostics.hookProbeStatus).toBe("synced");
        }
        const raw = JSON.stringify(res);
        expect(raw).not.toContain(SENTINEL_CSRF_TOKEN);
        expect(raw).not.toContain(SENTINEL_OWNER);
      }

      const diagRes = await client.callTool({
        name: MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
        arguments: { surface: "global" },
      });
      expect(diagRes.isError).not.toBe(true);
      const diagReport = diagRes.structuredContent as HostDiagnosticsReport;
      expect(diagReport.hookProbeStatus).toBe("synced");
      expect(diagReport.hookProbe?.hookEventName).toBe("PreToolUse");
      expect(diagReport.server.env.ANTIGRAVITY_CSRF_TOKEN.status).toBe("present");
      expect(JSON.stringify(diagRes)).not.toContain(SENTINEL_CSRF_TOKEN);

      const pingCalls = [1, 2, 3, 4].map((seq) =>
        client.callTool({
          name: MCP_TOOL_NAMES.PING_LANE,
          arguments: { seq, laneId: ["A", "B", "C", "D"][seq - 1], delayMs: 5 },
        }),
      );
      const pingResults = await Promise.all(pingCalls);
      expect(pingResults).toHaveLength(4);
      pingResults.forEach((res, idx) => {
        expect(res.isError).not.toBe(true);
        const payload = res.structuredContent as { seq: number; laneId: string };
        expect(payload.seq).toBe(idx + 1);
        expect(payload.laneId).toBe(["A", "B", "C", "D"][idx]);
      });

      // Phase 2 E2E over zero-node_modules bundled server (chokidar@6 inline):
      const listRes = await client.callTool({
        name: MCP_TOOL_NAMES.LIST_TASKS,
        arguments: { surface: "aux_pane" },
      });
      expect(listRes.isError).not.toBe(true);
      expect(isTelemetrySnapshot(listRes.structuredContent)).toBe(true);
      if (isTelemetrySnapshot(listRes.structuredContent)) {
        expect(listRes.structuredContent.summary.activeSessionCount).toBe(1);
        expect(listRes.structuredContent.summary.undeliveredCount).toBe(1);
        const task3 = listRes.structuredContent.tasks.find(
          (task) => task.taskKey === `${SAMPLE_CONV_ID}/task-3`,
        );
        expect(task3?.hookToolCallId).toBe("call-e2e-hook-3");
      }

      const healthSnapPath = path.join(tempDataDir, HEALTH_SNAP_FILENAME);
      expect(fs.existsSync(healthSnapPath)).toBe(true);
      const healthSnap: unknown = JSON.parse(fs.readFileSync(healthSnapPath, "utf8"));
      expect(isHealthSnapshot(healthSnap)).toBe(true);

      const tailRes = await client.callTool({
        name: MCP_TOOL_NAMES.READ_LOG_TAIL,
        arguments: {
          logPath: path.join(
            tempBrainRoot,
            SAMPLE_CONV_ID,
            ".system_generated",
            "tasks",
            "task-3.log",
          ),
          mode: "tail",
        },
      });
      expect(tailRes.isError).not.toBe(true);
      expect(Buffer.byteLength(JSON.stringify(tailRes), "utf8")).toBeLessThan(
        MAX_LOG_TAIL_RESPONSE_BYTES,
      );
      expect(isLogTailResponse(tailRes.structuredContent)).toBe(true);
      if (isLogTailResponse(tailRes.structuredContent)) {
        expect(tailRes.structuredContent.ok).toBe(true);
        expect(tailRes.structuredContent.content).toContain(
          "Starting build pipeline for agy-vitals",
        );
      }

      const outsideRes = await client.callTool({
        name: MCP_TOOL_NAMES.READ_LOG_TAIL,
        arguments: {
          logPath: path.join(os.tmpdir(), "outside-e2e.log"),
          mode: "tail",
        },
      });
      expect(isLogTailResponse(outsideRes.structuredContent)).toBe(true);
      if (isLogTailResponse(outsideRes.structuredContent)) {
        expect(outsideRes.structuredContent.ok).toBe(false);
        expect(outsideRes.structuredContent.errorCode).toBe("PATH_OUTSIDE_BRAIN_ROOT");
      }

      const retryRes = await client.callTool({
        name: MCP_TOOL_NAMES.RETRY_CONVERSATION,
        arguments: { surface: "aux_pane" },
      });
      expect(retryRes.isError).not.toBe(true);
      expect(isTelemetrySnapshot(retryRes.structuredContent)).toBe(true);
      if (isTelemetrySnapshot(retryRes.structuredContent)) {
        expect(retryRes.structuredContent.conversationStatus.mode).toBe("fs_only");
        expect(retryRes.structuredContent.conversationStatus.degradedReason).toBe("unreachable");
      }
    } finally {
      await client.close();
    }
  }, 20_000);

  it("performs isolated Clean Mirror Copy deploy and idempotent uninstall from dist-plugin/", () => {
    const deployTargetDir = path.join(tempDeployParentDir, "agy-vitals");
    fs.mkdirSync(path.join(deployTargetDir, "stale-dir"), { recursive: true });
    fs.writeFileSync(path.join(deployTargetDir, "stale.txt"), "remove-me", "utf8");

    const deployed = deployPlugin({
      sourceDir: stagingDir,
      targetDir: deployTargetDir,
    });
    expect(deployed.deployed).toBe(true);
    expect(fs.existsSync(path.join(deployTargetDir, "stale.txt"))).toBe(false);
    expect(fs.existsSync(path.join(deployTargetDir, "stale-dir"))).toBe(false);
    assertNoNodeModulesTree(deployTargetDir);

    for (const relPath of REQUIRED_STAGING_FILES) {
      expect(fs.existsSync(path.join(deployTargetDir, relPath))).toBe(true);
    }
    const deployedRules = fs.readFileSync(path.join(deployTargetDir, "rules/AGENTS.md"), "utf8");
    expect(Buffer.byteLength(deployedRules, "utf8")).toBeLessThan(MAX_RULES_AGENTS_BYTES);
    expect(() => validateRulesAgents(deployedRules)).not.toThrow();
    const deployedSkill = fs.readFileSync(
      path.join(deployTargetDir, "skills/vitals-triage/SKILL.md"),
      "utf8",
    );
    expect(() => validateSkillMarkdown(deployedSkill, "vitals-triage")).not.toThrow();

    const uninstalled = uninstallPlugin({ targetDir: deployTargetDir });
    expect(uninstalled).toEqual({
      removed: true,
      targetDir: path.resolve(deployTargetDir),
    });
    expect(fs.existsSync(deployTargetDir)).toBe(false);
  });

  it("enforces Phase 4 PreToolUse governance and PostInvocation zero-token alerts via real OS shell", () => {
    const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const hookCommand = "node dist/hooks/entry.cjs";
    const shellArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", hookCommand] : ["-c", hookCommand];
    const phase4DataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-p4-"));

    try {
      const invokeShellHook = (payload: Record<string, unknown>) =>
        spawnSync(shellBin, shellArgs, {
          cwd: stagingDir,
          input: JSON.stringify(payload),
          encoding: "utf8",
          timeout: 5000,
          env: {
            ...process.env,
            PLUGIN_DATA: phase4DataDir,
          },
        });

      // 1. Deny detached Start-Process without -Wait
      const denyProc = invokeShellHook({
        hookEventName: "PreToolUse",
        conversationId: SAMPLE_CONV_ID,
        stepIdx: 10,
        toolCall: {
          id: "call-p4-deny",
          name: "run_command",
          args: { CommandLine: "Start-Process node.exe" },
        },
      });
      expect(denyProc.status).toBe(0);
      const denyOut = JSON.parse(denyProc.stdout.trim()) as { decision: string; reason?: string };
      expect(denyOut.decision).toBe("deny");
      expect((denyOut.reason ?? "").length).toBeLessThan(400);

      // 2. Bypass detached Start-Process with # agy-vitals:allow
      const bypassProc = invokeShellHook({
        hookEventName: "PreToolUse",
        conversationId: SAMPLE_CONV_ID,
        stepIdx: 11,
        toolCall: {
          id: "call-p4-bypass",
          name: "run_command",
          args: { CommandLine: "Start-Process node.exe # agy-vitals:allow" },
        },
      });
      expect(bypassProc.status).toBe(0);
      expect(JSON.parse(bypassProc.stdout.trim())).toEqual({ decision: "allow" });

      // 3. Rewrite single-line Python command
      const rewriteProc = invokeShellHook({
        hookEventName: "PreToolUse",
        conversationId: SAMPLE_CONV_ID,
        stepIdx: 12,
        toolCall: {
          id: "call-p4-py",
          name: "run_command",
          args: { CommandLine: "python worker.py" },
        },
      });
      expect(rewriteProc.status).toBe(0);
      expect(JSON.parse(rewriteProc.stdout.trim())).toEqual({
        decision: "allow",
        overwrite: { CommandLine: "$env:PYTHONUNBUFFERED='1'; python worker.py" },
      });

      const loggedDecisions = fs
        .readFileSync(path.join(phase4DataDir, EVENTS_LOG_FILENAME), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => (JSON.parse(line) as { decision?: string }).decision);
      expect(loggedDecisions).toEqual(["deny", "bypassed", "rewritten"]);

      // 4. PostInvocation consumes health-snap.json -> zero-token user_markdown, then 5-min cooldown
      const snap: HealthSnapshot = {
        schemaVersion: 1,
        revision: 2,
        generatedAt: "2026-11-28T11:00:00.000Z",
        lsConnection: { mode: "fs_only", lastAttemptAt: "2026-11-28T11:00:00.000Z" },
        activeSessionCount: 1,
        runningTaskCount: 1,
        discrepancyCount: 0,
        unreadAlerts: [
          {
            id: "e2e-alert-1",
            taskKey: "step-8",
            conversationId: SAMPLE_CONV_ID,
            healthState: "SUSPECTED_DEADLOCK",
            rootCause: "STDOUT_BUFFERING",
            wakeupReason: "deadlock_detected",
            summary: "Buffered Python stdout stalled for 35s",
            detectedAt: "2026-11-28T11:00:00.000Z",
          },
        ],
        tasks: [],
      };
      fs.writeFileSync(
        path.join(phase4DataDir, HEALTH_SNAP_FILENAME),
        JSON.stringify(snap),
        "utf8",
      );

      const postInvProc = invokeShellHook({
        hookEventName: "PostInvocation",
        conversationId: SAMPLE_CONV_ID,
      });
      expect(postInvProc.status).toBe(0);
      const postInvOut = JSON.parse(postInvProc.stdout.trim()) as {
        injectSteps?: Array<{
          systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } };
        }>;
      };
      expect(postInvOut.injectSteps?.[0]?.systemMessage?.systemMessage).toBe("");
      expect(postInvOut.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown).toContain(
        "[DEADLOCK]",
      );

      const postInvCooldown = invokeShellHook({
        hookEventName: "PostInvocation",
        conversationId: SAMPLE_CONV_ID,
      });
      expect(postInvCooldown.status).toBe(0);
      expect(JSON.parse(postInvCooldown.stdout.trim())).toEqual({});

      // 5. Stop returns {}
      const stopProc = invokeShellHook({
        hookEventName: "Stop",
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        conversationId: SAMPLE_CONV_ID,
        executionNum: 1,
      });
      expect(stopProc.status).toBe(0);
      expect(JSON.parse(stopProc.stdout.trim())).toEqual({});
    } finally {
      fs.rmSync(phase4DataDir, { recursive: true, force: true });
    }
  });

  it("completes Phase 10 custom rule pack E2E loop from MCP save through hook enforcement to analytics attribution and rule drafting", async () => {
    const p10DataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-p10-data-"));
    const p10BrainRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vitals-e2e-p10-brain-"));
    const auditPath = path.join(p10DataDir, RESCUE_AUDIT_FILENAME);
    const sentinelAuditContent = `${JSON.stringify({
      schemaVersion: 1,
      action: "kill_tree",
      ts: "2026-12-01T00:00:00.000Z",
      conversationId: SAMPLE_CONV_ID,
      taskKey: "sentinel-task",
      status: "killed",
    })}\n`;
    fs.writeFileSync(auditPath, sentinelAuditContent, "utf8");

    const shellBin = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const hookCommand = "node dist/hooks/entry.cjs";
    const shellArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", hookCommand] : ["-c", hookCommand];
    const serverEntry = path.join(stagingDir, "dist/server/index.mjs");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        serverEntry,
        `--data-dir=${p10DataDir}`,
        `--plugin-root=${stagingDir}`,
        `--brain-root=${p10BrainRoot}`,
      ],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1",
        PLUGIN_DATA: p10DataDir,
      },
    });

    const client = new Client(
      { name: "agy-vitals-p10-e2e-client", version: "1.0.0" },
      { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
    );
    await client.connect(transport);

    try {
      // 1. Save custom rule pack via app-only MCP tool and verify active-rules.json compilation.
      const saveRes = await client.callTool({
        name: MCP_TOOL_NAMES.SAVE_RULE_PACK,
        arguments: {
          pack: {
            schemaVersion: 1,
            id: "e2e-custom-pack",
            name: "E2E Custom Pack",
            version: "1.0.0",
            enabled: true,
            rules: [
              {
                id: "block-rm-rf",
                enabled: true,
                matcher: "regex",
                pattern: "rm\\s+-rf\\s+/",
                flags: "i",
                severity: "deny",
                message: "Avoid destructive recursive root-path deletion.",
              },
              {
                id: "warn-pip-install",
                enabled: true,
                matcher: "commandPrefix",
                pattern: "pip install",
                severity: "warn",
                message: "Consider passing --no-input to pip install.",
              },
            ],
          },
        },
      });
      expect(saveRes.isError).not.toBe(true);
      const savePayload = saveRes.structuredContent as SaveRulePackResult;
      expect(savePayload.ok).toBe(true);
      if (savePayload.ok) {
        expect(savePayload.activeRuleCount).toBe(2);
      }

      const activeRulesPath = path.join(p10DataDir, ACTIVE_RULES_FILENAME);
      expect(fs.existsSync(activeRulesPath)).toBe(true);
      const activeRules = JSON.parse(fs.readFileSync(activeRulesPath, "utf8")) as {
        d: Array<{ i: string }>;
        w: Array<{ i: string }>;
      };
      expect(activeRules.d.map((r) => r.i)).toEqual(["e2e-custom-pack/block-rm-rf"]);
      expect(activeRules.w.map((r) => r.i)).toEqual(["e2e-custom-pack/warn-pip-install"]);

      const listRulesRes = await client.callTool({
        name: MCP_TOOL_NAMES.LIST_RULES,
        arguments: {},
      });
      expect(listRulesRes.isError).not.toBe(true);
      const listRulesPayload = listRulesRes.structuredContent as RulesListSnapshot;
      expect(listRulesPayload.builtinRules).toHaveLength(5);
      expect(listRulesPayload.packs.map((pack) => pack.id)).toContain("e2e-custom-pack");

      // 2. Execute real built dist/hooks/entry.cjs for custom deny, warn, and # agy-vitals:allow bypass.
      const invokePreTool = (toolCallId: string, stepIdx: number, commandLine: string) =>
        spawnSync(shellBin, shellArgs, {
          cwd: stagingDir,
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            conversationId: SAMPLE_CONV_ID,
            stepIdx,
            toolCall: {
              id: toolCallId,
              name: "run_command",
              args: { CommandLine: commandLine },
            },
          }),
          encoding: "utf8",
          timeout: 5000,
          env: {
            ...process.env,
            PLUGIN_DATA: p10DataDir,
          },
        });

      const customDenyProc = invokePreTool("call-p10-deny", 20, "rm -rf /tmp/e2e-unsafe");
      expect(customDenyProc.status).toBe(0);
      const customDenyOut = JSON.parse(customDenyProc.stdout.trim()) as {
        decision: string;
        reason?: string;
      };
      expect(customDenyOut.decision).toBe("deny");
      expect(customDenyOut.reason).toContain("e2e-custom-pack/block-rm-rf");
      expect(customDenyOut.reason).toContain("# agy-vitals:allow");

      const customWarnProc = invokePreTool("call-p10-warn", 21, "pip install requests");
      expect(customWarnProc.status).toBe(0);
      expect(JSON.parse(customWarnProc.stdout.trim())).toEqual({ decision: "allow" });

      const customBypassProc = invokePreTool(
        "call-p10-bypass",
        22,
        "rm -rf /tmp/e2e-unsafe # agy-vitals:allow",
      );
      expect(customBypassProc.status).toBe(0);
      expect(JSON.parse(customBypassProc.stdout.trim())).toEqual({ decision: "allow" });

      const eventsLines = fs
        .readFileSync(path.join(p10DataDir, EVENTS_LOG_FILENAME), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { decision?: string; matchedRuleId?: string });
      expect(eventsLines).toHaveLength(3);
      expect(eventsLines.map((ev) => [ev.decision, ev.matchedRuleId])).toEqual([
        ["deny", "e2e-custom-pack/block-rm-rf"],
        ["warn", "e2e-custom-pack/warn-pip-install"],
        ["bypassed", "e2e-custom-pack/block-rm-rf"],
      ]);

      // 3. Poll bridge events via LIST_TASKS, query GET_ANALYTICS, and verify tiered attribution.
      const listTasksRes = await client.callTool({
        name: MCP_TOOL_NAMES.LIST_TASKS,
        arguments: { surface: "aux_pane", conversationId: SAMPLE_CONV_ID },
      });
      expect(listTasksRes.isError).not.toBe(true);

      const analyticsRes = await client.callTool({
        name: MCP_TOOL_NAMES.GET_ANALYTICS,
        arguments: { timeWindow: "7d", scope: "all" },
      });
      expect(analyticsRes.isError).not.toBe(true);
      const analytics = analyticsRes.structuredContent as AnalyticsQueryResult;
      expect(analytics.kpi.denyCount).toBe(1);
      expect(analytics.kpi.warnCount).toBe(1);
      expect(analytics.kpi.overwriteCount).toBe(0);
      expect(analytics.kpi.governanceBlocksTotal).toBe(2);

      const rmPattern = analytics.topHangPatterns.find((pattern) =>
        pattern.matchedRuleIds.includes("e2e-custom-pack/block-rm-rf"),
      );
      expect(rmPattern).toBeDefined();
      expect(rmPattern?.blockCount).toBe(1);
      expect(rmPattern?.warnCount).toBe(0);

      const pipPattern = analytics.topHangPatterns.find((pattern) =>
        pattern.matchedRuleIds.includes("e2e-custom-pack/warn-pip-install"),
      );
      expect(pipPattern).toBeDefined();
      expect(pipPattern?.blockCount).toBe(1);
      expect(pipPattern?.warnCount).toBe(1);
      expect(pipPattern?.warnRuleIds).toEqual(["e2e-custom-pack/warn-pip-install"]);

      // rescue-audit.jsonl must remain strictly untouched.
      expect(fs.readFileSync(auditPath, "utf8")).toBe(sentinelAuditContent);

      // 4. Derive a safe warn draft rule from the attributed hang pattern.
      expect(pipPattern).toBeDefined();
      if (pipPattern) {
        const draftRule = deriveDraftRuleFromHangPattern(pipPattern);
        expect(draftRule.severity).toBe("warn");
        expect(draftRule.enabled).toBe(true);
        expect(draftRule.pattern).toBe("pip install");
        expect(validateCustomHygieneRule(draftRule).ok).toBe(true);
      }
    } finally {
      await client.close();
      fs.rmSync(p10DataDir, { recursive: true, force: true });
      fs.rmSync(p10BrainRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
