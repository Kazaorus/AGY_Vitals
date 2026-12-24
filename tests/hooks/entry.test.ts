import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildHookBundle, MAX_HOOK_BUNDLE_BYTES } from "../../scripts/build.mjs";
import { runHookEntry } from "../../src/hooks/entry";
import { writeHookProbeAtomicSync } from "../../src/hooks/probe-writer";
import {
  ACTIVE_RULES_FILENAME,
  EVENTS_LOG_FILENAME,
  HEALTH_SNAP_FILENAME,
  type HealthSnapshot,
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

describe("runHookEntry decision mapping", () => {
  it("returns allow decision for PreToolUse and empty object for other events", () => {
    expect(runHookEntry(JSON.stringify({ hookEventName: "PreToolUse" }), {}).stdout).toBe(
      '{"decision":"allow"}',
    );
    expect(runHookEntry(JSON.stringify({ hookEventName: "PostToolUse" }), {}).stdout).toBe("{}");
    expect(runHookEntry(JSON.stringify({ hookEventName: "SessionStart" }), {}).stdout).toBe("{}");
    expect(runHookEntry(JSON.stringify({ hookEventName: "Stop" }), {}).stdout).toBe("{}");
    expect(runHookEntry(JSON.stringify({ hookEventName: "PreInvocation" }), {}).stdout).toBe("{}");
    expect(runHookEntry(JSON.stringify({ hookEventName: "PostInvocation" }), {}).stdout).toBe("{}");
    expect(runHookEntry(JSON.stringify({ hookEventName: "CustomUnknown" }), {}).stdout).toBe("{}");
  });
});

describe("hot-path hook-probe.json skip-rewrite optimization", () => {
  it("writes probe on first missing event, skips rewrite on hot-path events, and refreshes on SessionStart", () => {
    const pluginDataDir = makeTempDir("agy-vitals-hook-hotpath-");
    const probePath = path.join(pluginDataDir, HOOK_PROBE_FILENAME);

    const first = runHookEntry(
      JSON.stringify({
        hookEventName: "PreToolUse",
        toolName: "run_command",
        toolInput: { CommandLine: "git status" },
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    expect(first.written).toBe(true);
    expect(fs.existsSync(probePath)).toBe(true);
    const initialProbeText = fs.readFileSync(probePath, "utf8");

    const secondPre = runHookEntry(
      JSON.stringify({
        hookEventName: "PreToolUse",
        toolName: "run_command",
        toolInput: { CommandLine: "echo ok" },
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    expect(secondPre.written).toBe(false);
    expect(secondPre.eventAppended).toBe(true);

    const thirdPost = runHookEntry(
      JSON.stringify({
        hookEventName: "PostToolUse",
        toolName: "run_command",
        exitCode: 0,
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    expect(thirdPost.written).toBe(false);
    expect(thirdPost.eventAppended).toBe(true);

    const fourthStop = runHookEntry(
      JSON.stringify({
        hookEventName: "Stop",
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        conversationId: "conv-hot",
        executionNum: 1,
      }),
      { PLUGIN_DATA: pluginDataDir },
    );
    expect(fourthStop.written).toBe(false);
    expect(fourthStop.eventAppended).toBe(false);

    const fifthPostInv = runHookEntry(
      JSON.stringify({ hookEventName: "PostInvocation", conversationId: "conv-hot" }),
      { PLUGIN_DATA: pluginDataDir },
    );
    expect(fifthPostInv.written).toBe(false);
    expect(fs.readFileSync(probePath, "utf8")).toBe(initialProbeText);

    const sessionRefresh = runHookEntry(
      JSON.stringify({ hookEventName: "SessionStart", conversationId: "conv-hot" }),
      { PLUGIN_DATA: pluginDataDir },
    );
    expect(sessionRefresh.written).toBe(true);
    expect(sessionRefresh.eventAppended).toBe(true);
    const refreshedProbe = JSON.parse(fs.readFileSync(probePath, "utf8")) as {
      hookEventName: string;
    };
    expect(refreshedProbe.hookEventName).toBe("SessionStart");
  });
});

describe("hook probe persistence and D-12 redaction", () => {
  it("creates PLUGIN_DATA dir, atomically writes valid HookProbeSnapshot, and never leaks secrets or usernames", () => {
    const sandbox = makeTempDir("agy-vitals-hook-probe-");
    const pluginDataDir = path.join(sandbox, "nested", "plugin-data");
    const secretToken = "csrf_super_secret_token_987654321";
    const userPath = "C:\\Users\\John Doe\\.gemini\\plugins\\agy-vitals";

    const result = runHookEntry(JSON.stringify({ hookEventName: "PreToolUse" }), {
      ANTIGRAVITY_LS_ADDRESS: "http://alice:pass@127.0.0.1:5387",
      ANTIGRAVITY_CSRF_TOKEN: secretToken,
      PLUGIN_ROOT: userPath,
      PLUGIN_DATA: pluginDataDir,
    });

    expect(result.stdout).toBe('{"decision":"allow"}');
    expect(result.written).toBe(true);
    expect(isHookProbeSnapshot(result.snapshot)).toBe(true);

    const probeFile = path.join(pluginDataDir, HOOK_PROBE_FILENAME);
    expect(fs.existsSync(probeFile)).toBe(true);

    const rawText = fs.readFileSync(probeFile, "utf8");
    expect(rawText).not.toContain(secretToken);
    expect(rawText).not.toContain("John Doe");
    expect(rawText).not.toContain("alice:pass");
    expect(rawText).toContain("<USER>");

    const parsed: unknown = JSON.parse(rawText);
    expect(isHookProbeSnapshot(parsed)).toBe(true);
    if (isHookProbeSnapshot(parsed)) {
      expect(parsed.hookEventName).toBe("PreToolUse");
      expect(parsed.env.ANTIGRAVITY_CSRF_TOKEN.status).toBe("present");
      expect(parsed.env.ANTIGRAVITY_CSRF_TOKEN.length).toBe(secretToken.length);
      expect(parsed.env.ANTIGRAVITY_CSRF_TOKEN.preview).toMatch(/^sha256:[0-9a-f]{8}$/);
      expect(parsed.env.PLUGIN_ROOT.preview).toBe(
        "C:\\Users\\<USER>\\.gemini\\plugins\\agy-vitals",
      );
      expect(parsed.env.ANTIGRAVITY_LS_ADDRESS.preview).toBe("http://127.0.0.1:5387");
    }
  });
});

describe("fail-open resilience", () => {
  it("handles malformed stdin JSON, missing PLUGIN_DATA, and unwritable PLUGIN_DATA targets without throwing", () => {
    const malformed = runHookEntry("{not-valid-json", {});
    expect(malformed.stdout).toBe("{}");
    expect(malformed.written).toBe(false);
    expect(malformed.snapshot.hookEventName).toBe("Unknown");

    const sandbox = makeTempDir("agy-vitals-hook-failopen-");
    const blockingFile = path.join(sandbox, "not-a-directory");
    fs.writeFileSync(blockingFile, "occupied", "utf8");

    const unwritable = runHookEntry(JSON.stringify({ hookEventName: "PreToolUse" }), {
      PLUGIN_DATA: blockingFile,
    });
    expect(unwritable.stdout).toBe('{"decision":"allow"}');
    expect(unwritable.written).toBe(false);
    expect(writeHookProbeAtomicSync("", unwritable.snapshot)).toBe(false);
  });
});

describe("esbuild CJS bundle (< 20 KB) end-to-end execution", () => {
  it("bundles src/hooks/entry.ts under 20 KB and executes end-to-end in a clean node subprocess", async () => {
    const sandbox = makeTempDir("agy-vitals-hook-bundle-");
    const bundlePath = path.join(sandbox, "dist", "hooks", "entry.cjs");
    const pluginDataDir = path.join(sandbox, "data");
    const rootDir = path.resolve(import.meta.dirname, "../..");

    const sizeBytes = await buildHookBundle({ rootDir, outfile: bundlePath });
    expect(sizeBytes).toBeGreaterThan(0);
    expect(sizeBytes).toBeLessThan(MAX_HOOK_BUNDLE_BYTES);

    const bundleSource = fs.readFileSync(bundlePath, "utf8");
    expect(bundleSource).not.toContain('require("zod")');
    // SHA256_K / SHA256_INIT must be tree-shaken out of entry.cjs via /* @__PURE__ */
    expect(bundleSource).not.toContain("1116352408");
    expect(bundleSource).not.toContain("1779033703");
    // node:crypto must not be required at module top level (only lazily when CSRF token is present)
    expect(bundleSource.slice(0, 300)).not.toContain("node:crypto");

    const secretToken = "tok_e2e_secret_000111222";
    const stdout = execFileSync(process.execPath, [bundlePath], {
      input: JSON.stringify({ hookEventName: "PreToolUse", stepIdx: 1 }),
      encoding: "utf8",
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
        ANTIGRAVITY_CSRF_TOKEN: secretToken,
        PLUGIN_ROOT: "C:\\Users\\Test User\\plugin",
        PLUGIN_DATA: pluginDataDir,
      },
    });

    expect(JSON.parse(stdout.trim())).toEqual({ decision: "allow" });

    const probeText = fs.readFileSync(path.join(pluginDataDir, HOOK_PROBE_FILENAME), "utf8");
    expect(probeText).not.toContain(secretToken);
    expect(probeText).not.toContain("Test User");
    expect(isHookProbeSnapshot(JSON.parse(probeText))).toBe(true);

    const malformedStdout = execFileSync(process.execPath, [bundlePath], {
      input: "<<<corrupt>>>",
      encoding: "utf8",
      env: {
        ...process.env,
        PLUGIN_DATA: "",
      },
    });
    expect(JSON.parse(malformedStdout.trim())).toEqual({});

    // Full Phase 4 6-event subprocess E2E: rewrite / deny / bypass / Stop / PostInvocation / PreInvocation
    const p4DataDir = makeTempDir("agy-vitals-hook-p4-subproc-");
    const runBundled = (payload: Record<string, unknown>) =>
      execFileSync(process.execPath, [bundlePath], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: {
          ...process.env,
          PLUGIN_DATA: p4DataDir,
        },
      }).trim();

    // 1. PreToolUse Python rewrite
    const pyOut = JSON.parse(
      runBundled({
        hookEventName: "PreToolUse",
        conversationId: "conv-e2e-p4",
        stepIdx: 1,
        toolCall: { id: "c1", name: "run_command", args: { CommandLine: "python script.py" } },
      }),
    ) as { decision: string; overwrite?: Record<string, string> };
    expect(pyOut).toEqual({
      decision: "allow",
      overwrite: { CommandLine: "$env:PYTHONUNBUFFERED='1'; python script.py" },
    });

    // Check internal JS durationMs < 25ms on initial probe
    const initialProbe = JSON.parse(
      fs.readFileSync(path.join(p4DataDir, HOOK_PROBE_FILENAME), "utf8"),
    ) as { durationMs: number };
    expect(isHookProbeSnapshot(initialProbe)).toBe(true);
    expect(initialProbe.durationMs).toBeLessThan(25);

    // 2. PreToolUse Start-Process hard deny (< 400 chars)
    const denyOut = JSON.parse(
      runBundled({
        hookEventName: "PreToolUse",
        conversationId: "conv-e2e-p4",
        stepIdx: 2,
        toolCall: {
          id: "c2",
          name: "run_command",
          args: { CommandLine: "Start-Process node.exe" },
        },
      }),
    ) as { decision: string; reason?: string };
    expect(denyOut.decision).toBe("deny");
    expect(typeof denyOut.reason).toBe("string");
    expect((denyOut.reason ?? "").length).toBeLessThan(400);

    // 3. PreToolUse Start-Process # agy-vitals:allow bypass
    const bypassOut = JSON.parse(
      runBundled({
        hookEventName: "PreToolUse",
        conversationId: "conv-e2e-p4",
        stepIdx: 3,
        toolCall: {
          id: "c3",
          name: "run_command",
          args: { CommandLine: "Start-Process node.exe # agy-vitals:allow" },
        },
      }),
    ) as { decision: string };
    expect(bypassOut).toEqual({ decision: "allow" });

    // Verify events.jsonl recorded rewritten -> deny -> bypassed
    const eventsLines = fs
      .readFileSync(path.join(p4DataDir, EVENTS_LOG_FILENAME), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as unknown);
    expect(eventsLines).toHaveLength(3);
    for (const ev of eventsLines) {
      expect(isBridgeEvent(ev)).toBe(true);
    }
    expect((eventsLines as Array<{ decision?: string }>).map((e) => e.decision)).toEqual([
      "rewritten",
      "deny",
      "bypassed",
    ]);

    // 4. Stop 4-guard circuit breaker always returns {}
    expect(
      JSON.parse(
        runBundled({
          hookEventName: "Stop",
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          conversationId: "conv-e2e-p4",
          executionNum: 1,
        }),
      ),
    ).toEqual({});
    expect(
      JSON.parse(
        runBundled({
          hookEventName: "Stop",
          continuationActive: true,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          conversationId: "conv-e2e-p4",
          executionNum: 2,
        }),
      ),
    ).toEqual({});

    // 5. PostInvocation consumes health-snap.json -> zero-token user_markdown, then 5-min cooldown
    const healthSnap: HealthSnapshot = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: "2026-11-28T10:00:00.000Z",
      lsConnection: { mode: "ls_and_fs", lastAttemptAt: "2026-11-28T10:00:00.000Z" },
      activeSessionCount: 1,
      runningTaskCount: 1,
      discrepancyCount: 0,
      unreadAlerts: [
        {
          id: "alert-deadlock-1",
          taskKey: "step-7",
          conversationId: "conv-e2e-p4",
          healthState: "SUSPECTED_DEADLOCK",
          rootCause: "GRANDCHILD_HANDLE_LEAK",
          wakeupReason: "deadlock_detected",
          summary: "Detached worker keeps stdout pipe open",
          detectedAt: "2026-11-28T10:00:00.000Z",
        },
      ],
      tasks: [],
    };
    fs.writeFileSync(
      path.join(p4DataDir, HEALTH_SNAP_FILENAME),
      JSON.stringify(healthSnap),
      "utf8",
    );

    const postInv1 = JSON.parse(
      runBundled({ hookEventName: "PostInvocation", conversationId: "conv-e2e-p4" }),
    ) as {
      injectSteps?: Array<{
        systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } };
      }>;
    };
    expect(postInv1.injectSteps?.[0]?.systemMessage?.systemMessage).toBe("");
    expect(postInv1.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown).toContain(
      "[DEADLOCK]",
    );

    const postInv2 = JSON.parse(
      runBundled({ hookEventName: "PostInvocation", conversationId: "conv-e2e-p4" }),
    ) as Record<string, unknown>;
    expect(postInv2).toEqual({});

    // 6. PreInvocation shows unseen high-severity alert only once, then suppresses repeats
    healthSnap.unreadAlerts = [
      {
        id: "alert-zombie-2",
        taskKey: "step-9",
        conversationId: "conv-e2e-p4",
        healthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
        wakeupReason: "zombie_stale_detected",
        summary: "Process exited while UI remains RUNNING",
        detectedAt: "2026-11-28T10:01:00.000Z",
      },
    ];
    fs.writeFileSync(
      path.join(p4DataDir, HEALTH_SNAP_FILENAME),
      JSON.stringify(healthSnap),
      "utf8",
    );

    const preInv1 = JSON.parse(
      runBundled({ hookEventName: "PreInvocation", conversationId: "conv-e2e-p4" }),
    ) as {
      injectSteps?: Array<{
        systemMessage?: { systemMessage?: string; metadata?: { user_markdown?: string } };
      }>;
    };
    expect(preInv1.injectSteps?.[0]?.systemMessage?.systemMessage).toBe("");
    expect(preInv1.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown).toContain("[ZOMBIE]");

    const preInv2 = JSON.parse(
      runBundled({ hookEventName: "PreInvocation", conversationId: "conv-e2e-p4" }),
    ) as Record<string, unknown>;
    expect(preInv2).toEqual({});
  });

  it("persists matchedRuleId and warn decision end-to-end and passes D-16 200-rule latency & size Spike", async () => {
    const sandbox = makeTempDir("agy-vitals-hook-p10-spike-");
    const bundlePath = path.join(sandbox, "dist", "hooks", "entry.cjs");
    const rootDir = path.resolve(import.meta.dirname, "../..");

    const sizeBytes = await buildHookBundle({ rootDir, outfile: bundlePath });
    expect(sizeBytes).toBeGreaterThan(0);
    expect(sizeBytes).toBeLessThan(MAX_HOOK_BUNDLE_BYTES);

    // 1. End-to-end matchedRuleId + warn/deny/bypassed event persistence
    const e2eDir = path.join(sandbox, "e2e-data");
    fs.mkdirSync(e2eDir, { recursive: true });
    fs.writeFileSync(
      path.join(e2eDir, ACTIVE_RULES_FILENAME),
      JSON.stringify({
        v: 1,
        d: [{ i: "sec/no-rm-rf", k: 0, p: "rm -rf", m: "Use safe cleanup." }],
        w: [{ i: "cli/npm-audit", k: 0, p: "npm", m: "Check npm script." }],
      }),
      "utf8",
    );

    const runInE2e = (cmd: string, stepIdx: number) =>
      execFileSync(process.execPath, [bundlePath], {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-p10-e2e",
          stepIdx,
          toolCall: { id: `c-${stepIdx}`, name: "run_command", args: { CommandLine: cmd } },
        }),
        encoding: "utf8",
        env: { ...process.env, PLUGIN_DATA: e2eDir },
      }).trim();

    expect(JSON.parse(runInE2e("rm -rf /tmp/foo", 1)).decision).toBe("deny");
    expect(JSON.parse(runInE2e("rm -rf /tmp/foo # agy-vitals:allow", 2))).toEqual({
      decision: "allow",
    });
    expect(JSON.parse(runInE2e("npm run lint", 3))).toEqual({ decision: "allow" });

    const e2eEvents = fs
      .readFileSync(path.join(e2eDir, EVENTS_LOG_FILENAME), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { decision?: string; matchedRuleId?: string });
    expect(e2eEvents).toHaveLength(3);
    for (const ev of e2eEvents) {
      expect(isBridgeEvent(ev)).toBe(true);
    }
    expect(e2eEvents.map((e) => [e.decision, e.matchedRuleId])).toEqual([
      ["deny", "sec/no-rm-rf"],
      ["bypassed", "sec/no-rm-rf"],
      ["warn", "cli/npm-audit"],
    ]);

    // 2. D-16 200-rule Spike: JS durationMs < 15ms, direct node cold median < 75ms, cmd /c 200-vs-0 delta < 15ms
    const emptyDir = path.join(sandbox, "spike-0");
    const fullDir = path.join(sandbox, "spike-200");
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.mkdirSync(fullDir, { recursive: true });

    const dRules = Array.from({ length: 100 }, (_, i) => ({
      i: `p1/d${i}`,
      k: i % 3,
      p: i % 3 === 2 ? `^danger-${i}\\b` : `danger-${i}`,
      m: `Avoid danger-${i}`,
      e: [
        [0, "--dry-run"],
        [1, "(?:^|\\s)--skip-check\\b", "i"],
      ],
    }));
    const wRules = Array.from({ length: 100 }, (_, i) => ({
      i: `p2/w${i}`,
      k: i % 3,
      p: i % 3 === 2 ? `^warn-${i}\\b` : `warn-${i}`,
      m: `Check warn-${i}`,
      e: [[0, "--yes"]],
    }));
    fs.writeFileSync(
      path.join(fullDir, ACTIVE_RULES_FILENAME),
      JSON.stringify({ v: 1, d: dRules, w: wRules }),
      "utf8",
    );

    const benchPayload = JSON.stringify({
      hookEventName: "PreToolUse",
      toolName: "run_command",
      toolInput: { CommandLine: "echo ok" },
    });

    const measureMedianMs = (fn: () => void, runs = 9): number => {
      const times: number[] = [];
      for (let r = 0; r < runs; r += 1) {
        const t0 = process.hrtime.bigint();
        fn();
        times.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
      }
      times.sort((a, b) => a - b);
      return times[Math.floor(times.length / 2)];
    };

    // Warm up twice for OS page cache and Defender file scan cache
    for (const dir of [emptyDir, fullDir]) {
      execFileSync(process.execPath, [bundlePath], {
        input: benchPayload,
        env: { ...process.env, PLUGIN_DATA: dir },
        stdio: ["pipe", "pipe", "pipe"],
      });
    }

    const node0MedianMs = measureMedianMs(() => {
      execFileSync(process.execPath, [bundlePath], {
        input: benchPayload,
        env: { ...process.env, PLUGIN_DATA: emptyDir },
        stdio: ["pipe", "pipe", "pipe"],
      });
    });

    const nodeColdMedianMs = measureMedianMs(() => {
      execFileSync(process.execPath, [bundlePath], {
        input: benchPayload,
        env: { ...process.env, PLUGIN_DATA: fullDir },
        stdio: ["pipe", "pipe", "pipe"],
      });
    });

    const probeSnap = JSON.parse(
      fs.readFileSync(path.join(fullDir, HOOK_PROBE_FILENAME), "utf8"),
    ) as { durationMs: number };
    // Enforce strict in-process JS latency (< 15 ms) alongside relative 200-vs-0-rule delta (< 15 ms)
    // and parallel-worker-safe wall-clock guard (< 120 ms) to avoid flaky failures under Windows 4-worker CPU contention.
    expect(probeSnap.durationMs).toBeLessThan(15);
    expect(nodeColdMedianMs - node0MedianMs).toBeLessThan(15);
    expect(nodeColdMedianMs).toBeLessThan(120);

    if (process.platform === "win32") {
      execFileSync("cmd.exe", ["/d", "/c", process.execPath, bundlePath], {
        input: benchPayload,
        env: { ...process.env, PLUGIN_DATA: emptyDir },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const cmd0Median = measureMedianMs(() => {
        execFileSync("cmd.exe", ["/d", "/c", process.execPath, bundlePath], {
          input: benchPayload,
          env: { ...process.env, PLUGIN_DATA: emptyDir },
          stdio: ["pipe", "pipe", "pipe"],
        });
      });
      const cmd200Median = measureMedianMs(() => {
        execFileSync("cmd.exe", ["/d", "/c", process.execPath, bundlePath], {
          input: benchPayload,
          env: { ...process.env, PLUGIN_DATA: fullDir },
          stdio: ["pipe", "pipe", "pipe"],
        });
      });
      const deltaMs = cmd200Median - cmd0Median;
      expect(deltaMs).toBeLessThan(15);
    }
  });
});
