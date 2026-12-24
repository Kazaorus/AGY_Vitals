import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildHookBundle, MAX_HOOK_BUNDLE_BYTES } from "../../scripts/build.mjs";
import { runHookEntry } from "../../src/hooks/entry";
import { appendBridgeEventSync, buildMinimalBridgeEvent } from "../../src/hooks/event-writer";
import { StateBridge } from "../../src/server/bridge/state-bridge";
import {
  BRIDGE_EVENT_MAX_LINE_BYTES,
  EVENTS_LOG_FILENAME,
  HOOK_PROBE_FILENAME,
  isBridgeEvent,
  isHookProbeSnapshot,
} from "../../src/shared/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("buildMinimalBridgeEvent", () => {
  it("builds redacted BridgeEvents for SessionStart/PreInvocation/PreToolUse/PostToolUse and never sets deny", () => {
    expect(buildMinimalBridgeEvent({ hookEventName: "Stop" }, "Stop")).toBeNull();
    expect(buildMinimalBridgeEvent({ hookEventName: "Unknown" }, "Unknown")).toBeNull();

    const preInvEvent = buildMinimalBridgeEvent(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-inv-1",
        cwd: "C:\\Users\\Jane Doe\\repo",
      },
      "PreInvocation",
    );
    expect(preInvEvent).not.toBeNull();
    expect(isBridgeEvent(preInvEvent)).toBe(true);
    expect(preInvEvent?.hookEventName).toBe("PreInvocation");
    expect(preInvEvent?.conversationId).toBe("conv-inv-1");
    expect(preInvEvent?.cwd).toBe("C:\\Users\\<USER>\\repo");

    const secretToken = "csrf_secret_token_123456";
    const apiKey = "super_secret_api_key_999";
    const preEvent = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversation_id: "conv-abc",
        step_index: 7,
        toolCall: {
          id: "call-1",
          name: "run_command",
          args: {
            CommandLine: `curl -H "x-antigravity-csrf-token: ${secretToken}" API_KEY=${apiKey} https://alice:pw@127.0.0.1:9335 C:\\Users\\Jane Doe\\repo\\${"a".repeat(600)}`,
            Cwd: "C:\\Users\\Jane Doe\\repo",
          },
        },
      },
      "PreToolUse",
    );

    expect(preEvent).not.toBeNull();
    expect(isBridgeEvent(preEvent)).toBe(true);
    expect(preEvent?.hookEventName).toBe("PreToolUse");
    expect(preEvent?.decision).toBe("allow");
    expect(preEvent?.conversationId).toBe("conv-abc");
    expect(preEvent?.stepIdx).toBe(7);
    expect(preEvent?.toolCallId).toBe("call-1");
    expect(preEvent?.toolName).toBe("run_command");
    expect(preEvent?.cwd).toBe("C:\\Users\\<USER>\\repo");
    expect(preEvent?.commandPreview).toBeDefined();
    expect(preEvent?.commandPreview?.length).toBeLessThanOrEqual(512);
    expect(preEvent?.commandPreview).not.toContain(secretToken);
    expect(preEvent?.commandPreview).not.toContain(apiKey);
    expect(preEvent?.commandPreview).not.toContain("alice:pw");
    expect(preEvent?.commandPreview).not.toContain("Jane Doe");
    expect(preEvent?.commandPreview).toContain("<USER>");
    expect(preEvent?.commandPreview).toContain("<REDACTED>");

    const postEvent = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-abc",
        stepIdx: 7,
        toolName: "run_command",
        error: `Bearer my_jwt_token_value_12345 at /home/alice/proj ${"e".repeat(300)}`,
      },
      "PostToolUse",
    );
    expect(postEvent).not.toBeNull();
    expect(isBridgeEvent(postEvent)).toBe(true);
    expect(postEvent?.decision).toBeUndefined();
    expect(postEvent?.error?.length).toBeLessThanOrEqual(256);
    expect(postEvent?.error).not.toContain("my_jwt_token_value_12345");
    expect(postEvent?.error).not.toContain("/home/alice");
    expect(postEvent?.error).toContain("/home/<USER>");
  });

  it("records decisionOverride (deny/rewritten/bypassed) and extracts exitCode/durationMs on PostToolUse", () => {
    const denied = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-p4",
        stepIdx: 10,
        toolCallId: "call-deny",
        toolName: "run_command",
        toolInput: { CommandLine: "Start-Process node.exe" },
      },
      "PreToolUse",
      "deny",
    );
    expect(denied?.decision).toBe("deny");
    expect(isBridgeEvent(denied)).toBe(true);

    const rewritten = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-p4",
        toolCall: { id: "call-rw", name: "run_command", args: { CommandLine: "python app.py" } },
      },
      "PreToolUse",
      "rewritten",
    );
    expect(rewritten?.decision).toBe("rewritten");
    expect(isBridgeEvent(rewritten)).toBe(true);

    const bypassed = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-p4",
        toolCall: {
          id: "call-bp",
          name: "run_command",
          args: { CommandLine: "Start-Process node.exe # agy-vitals:allow" },
        },
      },
      "PreToolUse",
      "bypassed",
    );
    expect(bypassed?.decision).toBe("bypassed");
    expect(isBridgeEvent(bypassed)).toBe(true);

    const postParsedExit = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        conversation_id: "conv-p4",
        step_index: 11,
        tool_call_id: "call-post-1",
        tool_name: "run_command",
        duration_ms: 428.5,
        error: "Command failed with exit status 127 in /home/bob/proj",
      },
      "PostToolUse",
    );
    expect(postParsedExit?.exitCode).toBe(127);
    expect(postParsedExit?.durationMs).toBe(428.5);
    expect(postParsedExit?.error).toContain("/home/<USER>/proj");
    expect(isBridgeEvent(postParsedExit)).toBe(true);

    const postDirectNested = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-p4",
        toolResult: {
          exit_code: -1,
          durationMs: 1200,
        },
      },
      "PostToolUse",
    );
    expect(postDirectNested?.exitCode).toBe(-1);
    expect(postDirectNested?.durationMs).toBe(1200);
    expect(isBridgeEvent(postDirectNested)).toBe(true);

    const postInvalidMetrics = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        exitCode: 1.5,
        durationMs: -10,
      },
      "PostToolUse",
    );
    expect(postInvalidMetrics?.exitCode).toBeUndefined();
    expect(postInvalidMetrics?.durationMs).toBeUndefined();
    expect(isBridgeEvent(postInvalidMetrics)).toBe(true);
  });

  it("records warn decision and redacted/truncated matchedRuleId (<=128 chars) only on PreToolUse", () => {
    const warnEvent = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-p10",
        toolCall: { id: "c-warn", name: "run_command", args: { CommandLine: "npm test" } },
      },
      "PreToolUse",
      "warn",
      `cli-pack/C:\\Users\\Jane Doe\\${"rule-".repeat(40)}`,
    );
    expect(warnEvent?.decision).toBe("warn");
    expect(warnEvent?.matchedRuleId).toBeDefined();
    expect(warnEvent?.matchedRuleId).not.toContain("Jane Doe");
    expect(warnEvent?.matchedRuleId).toContain("<USER>");
    expect((warnEvent?.matchedRuleId ?? "").length).toBeLessThanOrEqual(128);
    expect(isBridgeEvent(warnEvent)).toBe(true);

    const postIgnoredRule = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-p10",
      },
      "PostToolUse",
      undefined,
      "cli-pack/should-ignore",
    );
    expect(postIgnoredRule?.matchedRuleId).toBeUndefined();
    expect(isBridgeEvent(postIgnoredRule)).toBe(true);
  });

  it("extracts PreToolUse bypassSandbox and waitMsBeforeAsync while rejecting invalid values and preserving backward compatibility", () => {
    const bypassBool = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-approval",
        stepIdx: 3,
        toolName: "run_command",
        toolInput: {
          CommandLine: "npm run build",
          BypassSandbox: true,
          WaitMsBeforeAsync: 5000,
        },
      },
      "PreToolUse",
    );
    expect(bypassBool?.bypassSandbox).toBe(true);
    expect(bypassBool?.waitMsBeforeAsync).toBe(5000);
    expect(isBridgeEvent(bypassBool)).toBe(true);

    const bypassStr = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-approval",
        stepIdx: 4,
        toolCall: {
          id: "call-str",
          name: "run_command",
          args: {
            CommandLine: "git status",
            bypassSandbox: "true",
            waitMsBeforeAsync: "10000",
          },
        },
      },
      "PreToolUse",
    );
    expect(bypassStr?.bypassSandbox).toBe(true);
    expect(bypassStr?.waitMsBeforeAsync).toBe(10000);
    expect(isBridgeEvent(bypassStr)).toBe(true);

    const topLevelFallback = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-approval",
        stepIdx: 5,
        toolName: "run_command",
        bypass_sandbox: "True",
        wait_ms_before_async: "500",
      },
      "PreToolUse",
    );
    expect(topLevelFallback?.bypassSandbox).toBe(true);
    expect(topLevelFallback?.waitMsBeforeAsync).toBe(500);
    expect(isBridgeEvent(topLevelFallback)).toBe(true);

    const falseAndInvalid = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-approval",
        stepIdx: 6,
        toolName: "run_command",
        toolInput: {
          CommandLine: "echo hi",
          BypassSandbox: false,
          WaitMsBeforeAsync: -100,
        },
      },
      "PreToolUse",
    );
    expect(falseAndInvalid?.bypassSandbox).toBeUndefined();
    expect(falseAndInvalid?.waitMsBeforeAsync).toBeUndefined();
    expect(isBridgeEvent(falseAndInvalid)).toBe(true);

    const nonNumericAndInfinity = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-approval",
        stepIdx: 7,
        toolName: "run_command",
        toolInput: {
          CommandLine: "echo hi",
          BypassSandbox: "false",
          WaitMsBeforeAsync: "5000ms",
        },
      },
      "PreToolUse",
    );
    expect(nonNumericAndInfinity?.bypassSandbox).toBeUndefined();
    expect(nonNumericAndInfinity?.waitMsBeforeAsync).toBeUndefined();

    const infWait = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-approval",
        stepIdx: 8,
        toolName: "run_command",
        toolInput: {
          WaitMsBeforeAsync: Number.POSITIVE_INFINITY,
        },
      },
      "PreToolUse",
    );
    expect(infWait?.waitMsBeforeAsync).toBeUndefined();

    const postIgnored = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-approval",
        stepIdx: 9,
        toolName: "run_command",
        toolInput: {
          BypassSandbox: true,
          WaitMsBeforeAsync: 5000,
        },
      },
      "PostToolUse",
    );
    expect(postIgnored?.bypassSandbox).toBeUndefined();
    expect(postIgnored?.waitMsBeforeAsync).toBeUndefined();
    expect(isBridgeEvent(postIgnored)).toBe(true);

    // isBridgeEvent backward compatibility & runtime validation
    expect(
      isBridgeEvent({
        schemaVersion: 1,
        ts: "2026-12-05T10:00:00.000Z",
        hookEventName: "PreToolUse",
        conversationId: "conv-legacy",
        stepIdx: 1,
        toolName: "run_command",
      }),
    ).toBe(true);
    expect(
      isBridgeEvent({
        schemaVersion: 1,
        ts: "2026-12-05T10:00:00.000Z",
        hookEventName: "PreToolUse",
        bypassSandbox: "yes",
      }),
    ).toBe(false);
    expect(
      isBridgeEvent({
        schemaVersion: 1,
        ts: "2026-12-05T10:00:00.000Z",
        hookEventName: "PreToolUse",
        waitMsBeforeAsync: -1,
      }),
    ).toBe(false);
    expect(
      isBridgeEvent({
        schemaVersion: 1,
        ts: "2026-12-05T10:00:00.000Z",
        hookEventName: "PreToolUse",
        waitMsBeforeAsync: "5000",
      }),
    ).toBe(false);
  });

  it("extracts PreToolUse notificationTimeoutSec for NotificationTimeoutSeconds, camelCase, and snake_case keys", () => {
    const pascal = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-timeout",
        stepIdx: 1,
        toolName: "run_command",
        toolInput: {
          CommandLine: "wsl cargo build",
          NotificationTimeoutSeconds: 900,
        },
      },
      "PreToolUse",
    );
    expect(pascal?.notificationTimeoutSec).toBe(900);
    expect(isBridgeEvent(pascal)).toBe(true);

    const camelStr = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-timeout",
        stepIdx: 2,
        toolCall: {
          id: "call-to-str",
          name: "run_command",
          args: {
            CommandLine: "ssh host build",
            notificationTimeoutSeconds: "1200",
          },
        },
      },
      "PreToolUse",
    );
    expect(camelStr?.notificationTimeoutSec).toBe(1200);
    expect(isBridgeEvent(camelStr)).toBe(true);

    const snakeTopLevel = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-timeout",
        stepIdx: 3,
        toolName: "run_command",
        notification_timeout_seconds: "600",
      },
      "PreToolUse",
    );
    expect(snakeTopLevel?.notificationTimeoutSec).toBe(600);
    expect(isBridgeEvent(snakeTopLevel)).toBe(true);

    const invalidAndMissing = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-timeout",
        stepIdx: 4,
        toolName: "run_command",
        toolInput: {
          CommandLine: "echo hi",
          NotificationTimeoutSeconds: -30,
        },
      },
      "PreToolUse",
    );
    expect(invalidAndMissing?.notificationTimeoutSec).toBeUndefined();
    expect(isBridgeEvent(invalidAndMissing)).toBe(true);

    const nonNumeric = buildMinimalBridgeEvent(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-timeout",
        stepIdx: 5,
        toolName: "run_command",
        toolInput: {
          NotificationTimeoutSeconds: "900s",
        },
      },
      "PreToolUse",
    );
    expect(nonNumeric?.notificationTimeoutSec).toBeUndefined();

    const postIgnored = buildMinimalBridgeEvent(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-timeout",
        stepIdx: 6,
        toolName: "run_command",
        toolInput: {
          NotificationTimeoutSeconds: 900,
        },
      },
      "PostToolUse",
    );
    expect(postIgnored?.notificationTimeoutSec).toBeUndefined();
    expect(isBridgeEvent(postIgnored)).toBe(true);
  });
});

describe("appendBridgeEventSync 4 KiB budget & fail-open", () => {
  it("writes a single line strictly under 4,096 bytes and preserves decision/exitCode under compaction", () => {
    const sandbox = makeTempDir("agy-vitals-ev-writer-");
    const dataDir = path.join(sandbox, "plugin-data");

    const hugeEvent = {
      schemaVersion: 1 as const,
      ts: "2026-11-27T01:20:00.000Z",
      hookEventName: "PostToolUse" as const,
      conversationId: "c".repeat(1_500),
      toolCallId: "t".repeat(1_500),
      toolName: "run_command",
      commandPreview: "x".repeat(3_500),
      cwd: "y".repeat(1_500),
      error: "z".repeat(1_500),
    };

    expect(appendBridgeEventSync(dataDir, hugeEvent)).toBe(true);
    const content = fs.readFileSync(path.join(dataDir, EVENTS_LOG_FILENAME), "utf8");
    const lines = content.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(`${lines[0]}\n`, "utf8")).toBeLessThan(BRIDGE_EVENT_MAX_LINE_BYTES);
    expect(isBridgeEvent(JSON.parse(lines[0]))).toBe(true);

    expect(appendBridgeEventSync("", hugeEvent)).toBe(false);

    const blockingFile = path.join(sandbox, "occupied-file");
    fs.writeFileSync(blockingFile, "locked", "utf8");
    expect(appendBridgeEventSync(blockingFile, hugeEvent)).toBe(false);

    const hugeWithDecisionAndExit = {
      ...hugeEvent,
      hookEventName: "PreToolUse" as const,
      decision: "warn" as const,
      matchedRuleId: "cli-pack/warn-rule-01",
      exitCode: 2,
    };
    const compactedDir = makeTempDir("agy-vitals-ev-compact-");
    expect(appendBridgeEventSync(compactedDir, hugeWithDecisionAndExit)).toBe(true);
    const compactedLine = fs
      .readFileSync(path.join(compactedDir, EVENTS_LOG_FILENAME), "utf8")
      .trim();
    expect(Buffer.byteLength(`${compactedLine}\n`, "utf8")).toBeLessThan(
      BRIDGE_EVENT_MAX_LINE_BYTES,
    );
    const compactedParsed = JSON.parse(compactedLine) as {
      decision?: string;
      matchedRuleId?: string;
      exitCode?: number;
    };
    expect(compactedParsed.decision).toBe("warn");
    expect(compactedParsed.matchedRuleId).toBe("cli-pack/warn-rule-01");
    expect(compactedParsed.exitCode).toBe(2);
    expect(isBridgeEvent(compactedParsed)).toBe(true);
  });
});

describe("runHookEntry bridge integration & StateBridge interoperability", () => {
  it("preserves hook-probe.json and allow output while appending events consumable by StateBridge", async () => {
    const pluginDataDir = makeTempDir("agy-vitals-hook-bridge-");

    const r1 = runHookEntry(
      JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-live",
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    const r2 = runHookEntry(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-live",
        stepIdx: 12,
        toolName: "run_command",
        toolInput: { CommandLine: "npm test", Cwd: "C:\\Users\\Bob Smith\\proj" },
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    const r3 = runHookEntry(
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: "conv-live",
        stepIdx: 12,
        toolName: "run_command",
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    const r4 = runHookEntry(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-live",
      }),
      { PLUGIN_DATA: pluginDataDir },
    );

    expect(r1.stdout).toBe("{}");
    expect(r1.eventAppended).toBe(true);
    expect(r2.stdout).toBe('{"decision":"allow"}');
    expect(r2.eventAppended).toBe(true);
    expect(r3.stdout).toBe("{}");
    expect(r3.eventAppended).toBe(true);
    expect(r4.stdout).toBe("{}");
    expect(r4.eventAppended).toBe(false);

    const probeText = fs.readFileSync(path.join(pluginDataDir, HOOK_PROBE_FILENAME), "utf8");
    expect(isHookProbeSnapshot(JSON.parse(probeText))).toBe(true);

    const bridge = new StateBridge({ dataDir: pluginDataDir });
    const polled = await bridge.pollEvents();
    expect(polled.rotated).toBe(false);
    expect(polled.newEvents).toHaveLength(3);
    expect(polled.newEvents.map((e) => e.hookEventName)).toEqual([
      "SessionStart",
      "PreToolUse",
      "PostToolUse",
    ]);
    expect(polled.newEvents[1]?.cwd).toBe("C:\\Users\\<USER>\\proj");
    expect(polled.newEvents[1]?.decision).toBe("allow");

    // Verify Phase 4 governance decisions & PostToolUse exitCode flow through StateBridge.
    const g1 = runHookEntry(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-live",
        stepIdx: 13,
        toolCall: { id: "c-py", name: "run_command", args: { CommandLine: "python train.py" } },
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    const g2 = runHookEntry(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-live",
        stepIdx: 14,
        toolCall: {
          id: "c-deny",
          name: "run_command",
          args: { CommandLine: "Start-Process worker.exe" },
        },
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    const g3 = runHookEntry(
      JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-live",
        stepIdx: 15,
        toolCall: {
          id: "c-bp",
          name: "run_command",
          args: { CommandLine: "Start-Process worker.exe # agy-vitals:allow" },
        },
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    const g4 = runHookEntry(
      JSON.stringify({
        hookEventName: "PostToolUse",
        conversationId: "conv-live",
        stepIdx: 15,
        toolCallId: "c-bp",
        toolName: "run_command",
        durationMs: 95,
        error: "exit status 130",
      }),
      { PLUGIN_DATA: pluginDataDir },
    );

    expect(JSON.parse(g1.stdout)).toEqual({
      decision: "allow",
      overwrite: { CommandLine: "$env:PYTHONUNBUFFERED='1'; python train.py" },
    });
    expect(JSON.parse(g2.stdout).decision).toBe("deny");
    expect(JSON.parse(g3.stdout)).toEqual({ decision: "allow" });
    expect(g4.stdout).toBe("{}");

    const polledPhase4 = await bridge.pollEvents();
    expect(polledPhase4.newEvents).toHaveLength(4);
    expect(polledPhase4.newEvents.map((e) => e.decision)).toEqual([
      "rewritten",
      "deny",
      "bypassed",
      undefined,
    ]);
    expect(polledPhase4.newEvents[3]?.exitCode).toBe(130);
    expect(polledPhase4.newEvents[3]?.durationMs).toBe(95);
  });
});

describe("hook bundle (< 20 KB) & zero heavy dependencies", () => {
  it("bundles entry.ts under 20 KB without zod/chokidar and executes cleanly in subprocess", async () => {
    const sandbox = makeTempDir("agy-vitals-hook-bundle-p2-");
    const bundlePath = path.join(sandbox, "dist", "hooks", "entry.cjs");
    const pluginDataDir = path.join(sandbox, "data");
    const rootDir = path.resolve(import.meta.dirname, "../..");

    const sizeBytes = await buildHookBundle({ rootDir, outfile: bundlePath });
    expect(sizeBytes).toBeGreaterThan(0);
    expect(sizeBytes).toBeLessThan(MAX_HOOK_BUNDLE_BYTES);

    const bundleSource = fs.readFileSync(bundlePath, "utf8");
    expect(bundleSource).not.toContain('require("zod")');
    expect(bundleSource).not.toContain("chokidar");

    const stdout = execFileSync(process.execPath, [bundlePath], {
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        conversationId: "conv-subproc",
        stepIdx: 4,
        toolName: "run_command",
        toolInput: { CommandLine: "echo ok" },
      }),
      encoding: "utf8",
      env: {
        ...process.env,
        PLUGIN_DATA: pluginDataDir,
      },
    });
    expect(JSON.parse(stdout.trim())).toEqual({ decision: "allow" });

    const probeRaw = fs.readFileSync(path.join(pluginDataDir, HOOK_PROBE_FILENAME), "utf8");
    const probe = JSON.parse(probeRaw);
    expect(isHookProbeSnapshot(probe)).toBe(true);
    expect(probe.durationMs).toBeLessThan(75);

    const eventsRaw = fs.readFileSync(path.join(pluginDataDir, EVENTS_LOG_FILENAME), "utf8");
    const parsedEvents = eventsRaw
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(parsedEvents).toHaveLength(1);
    expect(isBridgeEvent(parsedEvents[0])).toBe(true);
  });
});
