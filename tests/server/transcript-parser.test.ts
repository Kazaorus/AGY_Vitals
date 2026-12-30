import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getWhitelistedWatchPaths,
  resolveDefaultBrainRoot,
  scanActiveBrainSessions,
} from "../../src/server/telemetry/brain-scanner";
import { LogTailer } from "../../src/server/telemetry/log-tailer";
import {
  createTranscriptSessionState,
  extractSessionTitleFromUserInput,
  extractWorkspaceBasename,
  parseAnnotationTitle,
  parseTranscriptLines,
  readAnnotationTitle,
  scanSessionFilesystemTelemetry,
} from "../../src/server/telemetry/transcript-parser";

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/telemetry");
const CONV_ID = "11111111-1111-4111-8111-111111111111";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("TranscriptParser and BrainScanner", () => {
  it("parses real transcript-sample.jsonl lifecycle: GENERIC RUNNING -> 300s heartbeat -> SYSTEM_MESSAGE exit code", async () => {
    const raw = await fs.readFile(path.join(FIXTURES_DIR, "transcript-sample.jsonl"), "utf8");
    const lines = raw.trim().split(/\r?\n/);

    const state = createTranscriptSessionState(CONV_ID);

    // Lines 1..4: task-3 starts (GENERIC RUNNING) and emits 300s heartbeat
    parseTranscriptLines(state, lines.slice(0, 4));
    const midFlightTask3 = state.tasksByKey.get(`${CONV_ID}/task-3`);
    expect(midFlightTask3).toBeDefined();
    expect(midFlightTask3?.status).toBe("running");
    expect(midFlightTask3?.commandLine).toBe("npm test");
    expect(midFlightTask3?.title).toBe("Run unit test suite");
    expect(midFlightTask3?.lastHeartbeatAt).toBe("2026-11-27T01:05:03Z");
    expect(midFlightTask3?.finishedAt).toBeUndefined();

    // Line 5: SYSTEM_MESSAGE completion with exit code 0
    parseTranscriptLines(state, lines.slice(4, 5));
    const completedTask3 = state.tasksByKey.get(`${CONV_ID}/task-3`);
    expect(completedTask3?.status).toBe("completed");
    expect(completedTask3?.exitCode).toBe(0);
    expect(completedTask3?.finishedAt).toBe("2026-11-27T01:05:30Z");

    // Lines 6..8: task-7 fails with truncated SYSTEM_MESSAGE containing Command exited with code 1.
    parseTranscriptLines(state, lines.slice(5, 8));
    const failedTask7 = state.tasksByKey.get(`${CONV_ID}/task-7`);
    expect(failedTask7).toBeDefined();
    expect(failedTask7?.status).toBe("failed");
    expect(failedTask7?.exitCode).toBe(1);
    expect(failedTask7?.commandLine).toBe("npm run build");
    expect(failedTask7?.title).toBe("Build production bundle");
  });

  it("prevents non-monotonic step_index collisions from overwriting existing tasks", async () => {
    const raw = await fs.readFile(path.join(FIXTURES_DIR, "transcript-sample.jsonl"), "utf8");
    const lines = raw.trim().split(/\r?\n/);

    const state = createTranscriptSessionState(CONV_ID);
    // Lines 9 and 10 repeat step_index 7 and step_index 8
    parseTranscriptLines(state, lines);

    const task7 = state.tasksByKey.get(`${CONV_ID}/task-7`);
    expect(task7).toBeDefined();
    expect(task7?.status).toBe("failed");
    expect(task7?.exitCode).toBe(1);
    expect(task7?.commandLine).toBe("npm run build");
    expect(task7?.title).toBe("Build production bundle");
  });

  it("unwraps double-encoded JSON args and detects ask_question and non-background RUNNING approval pauses", async () => {
    const raw = await fs.readFile(path.join(FIXTURES_DIR, "transcript-sample.jsonl"), "utf8");
    const lines = raw.trim().split(/\r?\n/);

    // Check mid-flight ask_question at line 9 (before line 10 ERROR arrives)
    const midQuestionState = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(midQuestionState, lines.slice(0, 9));
    expect(midQuestionState.hasPendingApproval).toBe(true);

    // Line 10 clears the failed ask_question, then lines 11-12 trigger a run_command approval pause
    parseTranscriptLines(midQuestionState, ["{malformed json line", ...lines.slice(9, 12)]);
    expect(midQuestionState.hasPendingApproval).toBe(true);

    const pendingTask = midQuestionState.tasksByKey.get(`${CONV_ID}/task-10`);
    expect(pendingTask).toBeDefined();
    expect(pendingTask?.status).toBe("pending");
    expect(pendingTask?.isApprovalPending).toBe(true);
    expect(pendingTask?.title).toBe("Clean and deploy plugin");
    expect(pendingTask?.commandLine).toBe("rm -rf dist-plugin && npm run deploy");
  });

  it("scans subagents/*.json, extensionless messages/undelivered/<uuid>, and task logs into FsSessionTelemetry", async () => {
    const brainRoot = await makeTempDir("agy-brain-fs-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const sysGen = path.join(brainDir, ".system_generated");

    await fs.mkdir(path.join(sysGen, "tasks"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "subagents"), { recursive: true });
    await fs.mkdir(path.join(sysGen, "messages", "undelivered", "nested-dir"), { recursive: true });

    const subagentFixture = await fs.readFile(
      path.join(FIXTURES_DIR, "subagent-sample.json"),
      "utf8",
    );
    const subagentsJson = JSON.parse(subagentFixture) as Array<{ conversationId: string }>;
    for (const item of subagentsJson) {
      await fs.writeFile(
        path.join(sysGen, "subagents", `${item.conversationId}.json`),
        JSON.stringify(item),
        "utf8",
      );
    }

    // Two extensionless undelivered files + one .json file that must be ignored
    await fs.writeFile(path.join(sysGen, "messages", "undelivered", "uuid-1"), "msg-1", "utf8");
    await fs.writeFile(path.join(sysGen, "messages", "undelivered", "uuid-2"), "msg-2", "utf8");
    await fs.writeFile(path.join(sysGen, "messages", "undelivered", "ignore.json"), "{}", "utf8");

    await fs.writeFile(path.join(sysGen, "tasks", "task-3.log"), "42 passed\n", "utf8");
    await fs.writeFile(path.join(sysGen, "tasks", "task-99.log"), "still working...\n", "utf8");

    const state = createTranscriptSessionState(CONV_ID);
    const transcriptRaw = await fs.readFile(
      path.join(FIXTURES_DIR, "transcript-sample.jsonl"),
      "utf8",
    );
    parseTranscriptLines(state, transcriptRaw.trim().split(/\r?\n/));

    const logTailer = new LogTailer();
    const statNow = Date.now() + 25_000;
    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      state,
      nowMs: statNow,
      logTailer,
      silentThresholdMs: 15_000,
    });

    expect(telemetry.undeliveredCount).toBe(2);
    expect(telemetry.subagents).toHaveLength(2);
    expect(telemetry.subagents[0]?.role).toBe("Swarm Worker (monitor)");
    expect(telemetry.subagents[1]?.state).toBe("SUBAGENT_STATE_KILLED");
    expect(telemetry.hasPendingApproval).toBe(true);

    const task3 = telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-3`);
    expect(task3?.status).toBe("completed");
    expect(task3?.logExists).toBe(true);
    expect(task3?.logBytes).toBeGreaterThan(0);

    // Stale future disk-only task-99 (stepIndex > maxSeenStepIndex and quietDurationMs >= silentThresholdMs)
    // is suppressed as a likely forked/copied orphan instead of synthesized as silent/ZOMBIE_STALE.
    const task99 = telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-99`);
    expect(task99).toBeUndefined();

    // Missing undelivered directory returns 0 cleanly
    await fs.rm(path.join(sysGen, "messages", "undelivered"), { recursive: true, force: true });
    const telemetryNoUndelivered = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      state,
      nowMs: statNow,
    });
    expect(telemetryNoUndelivered.undeliveredCount).toBe(0);
  });

  it("applies D-01 hybrid 24h + LS running window capped at 20 and skips 2000+ steps/ files", async () => {
    const brainRoot = await makeTempDir("agy-brain-window-");
    const nowMs = Date.now();
    const oldTimeSec = (nowMs - 48 * 60 * 60 * 1000) / 1000;

    // 22 recent conversations within 24h
    for (let i = 0; i < 22; i += 1) {
      const convId = `recent-${String(i).padStart(2, "0")}`;
      const logsDir = path.join(brainRoot, convId, ".system_generated", "logs");
      await fs.mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, "transcript.jsonl");
      await fs.writeFile(transcriptPath, "{}\n", "utf8");
      const mtimeSec = (nowMs - i * 1_000) / 1000;
      await fs.utimes(transcriptPath, mtimeSec, mtimeSec);
    }

    // Populate 2,100 files in steps/ inside recent-00 to confirm zero scan overhead
    const stepsDir = path.join(brainRoot, "recent-00", ".system_generated", "steps");
    await fs.mkdir(stepsDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 2100 }, (_, idx) =>
        fs.writeFile(path.join(stepsDir, `step-${idx}.txt`), "step", "utf8"),
      ),
    );

    // 2 old conversations (> 48h): one is LS-running, one is stale
    for (const oldId of ["old-ls-running", "old-stale"]) {
      const logsDir = path.join(brainRoot, oldId, ".system_generated", "logs");
      await fs.mkdir(logsDir, { recursive: true });
      const transcriptPath = path.join(logsDir, "transcript.jsonl");
      await fs.writeFile(transcriptPath, "{}\n", "utf8");
      await fs.utimes(transcriptPath, oldTimeSec, oldTimeSec);
    }

    const lsRunningIds = new Set<string>(["old-ls-running"]);
    const candidates = await scanActiveBrainSessions({
      brainRoot,
      lsRunningIds,
      nowMs,
    });

    expect(candidates).toHaveLength(20);
    expect(candidates[0]?.conversationId).toBe("old-ls-running");
    expect(candidates[0]?.isLsRunning).toBe(true);
    expect(candidates.some((c) => c.conversationId === "old-stale")).toBe(false);

    for (const candidate of candidates) {
      const watchPaths = getWhitelistedWatchPaths(candidate.brainDir);
      expect(watchPaths).toHaveLength(4);
      expect(watchPaths.some((p) => p.includes("steps"))).toBe(false);
    }

    expect(resolveDefaultBrainRoot({ AGY_VITALS_BRAIN_ROOT: brainRoot })).toBe(
      path.resolve(brainRoot),
    );
    expect(resolveDefaultBrainRoot({ USERPROFILE: "C:\\Users\\demo" })).toContain(
      path.join(".gemini", "antigravity", "brain"),
    );

    // Host-aware plugin_data derivation across Antigravity App, CLI, and IDE
    const envWithFallbackHome = { USERPROFILE: "C:\\Users\\demo" };
    for (const hostDir of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
      const hostDataDir = path.join(os.tmpdir(), ".gemini", hostDir, "plugin_data", "agy-vitals");
      expect(resolveDefaultBrainRoot(envWithFallbackHome, hostDataDir)).toBe(
        path.join(os.tmpdir(), ".gemini", hostDir, "brain"),
      );
    }

    // Explicit env override still wins over dataDir derivation
    expect(
      resolveDefaultBrainRoot(
        { AGY_VITALS_BRAIN_ROOT: brainRoot },
        path.join(os.tmpdir(), ".gemini", "antigravity-cli", "plugin_data", "agy-vitals"),
      ),
    ).toBe(path.resolve(brainRoot));

    // Arbitrary temp directory (not under plugin_data/) safely falls back to default brain root
    const arbitraryTempDir = path.join(os.tmpdir(), "agy-arbitrary-temp-data");
    expect(resolveDefaultBrainRoot(envWithFallbackHome, arbitraryTempDir)).toBe(
      path.join("C:\\Users\\demo", ".gemini", "antigravity", "brain"),
    );
  }, 30_000);

  it("attributes parallel run_command calls in a single PLANNER_RESPONSE to their exact task-<step> without cross-talk", () => {
    const ownConvId = "fc8b25da-d358-4177-bb36-7c4b31afe521";
    const state = createTranscriptSessionState(ownConvId);

    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 746,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-27T06:12:58Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"node stream-test.js"',
              WaitMsBeforeAsync: "500",
              toolSummary: '"Run Step 3 ANSI log streaming test"',
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: '"Get-ChildItem plugin_data"',
              WaitMsBeforeAsync: "500",
              toolSummary: '"Check PLUGIN_DATA state bridge files"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 747,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T06:13:16Z",
        content: `Created At: 2026-11-27T14:13:16+08:00\nTool is running as a background task with task id: ${ownConvId}/task-747\nTask Description: node stream-test.js`,
      }),
      JSON.stringify({
        step_index: 748,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-27T06:13:17Z",
        content: "Created At: 2026-11-27T14:13:17+08:00\nCommand exited with code 0.",
      }),
    ]);

    const task747 = state.tasksByKey.get(`${ownConvId}/task-747`);
    expect(task747).toBeDefined();
    expect(task747?.taskStepIndex).toBe(747);
    expect(task747?.title).toBe("Run Step 3 ANSI log streaming test");
    expect(task747?.commandLine).toBe("node stream-test.js");
    expect(task747?.status).toBe("running");
    expect(state.tasksByKey.size).toBe(1);
  });

  it("rejects foreign-UUID task IDs and quoted fixture lines inside read_file/run_command/SYSTEM_MESSAGE", () => {
    const ownConvId = "eb706b61-f6d0-47a8-932b-b1590f2ced80";
    const foreignId1 = "11111111-1111-4111-8111-111111111111";
    const foreignId2 = "608d9d2e-1d55-49c6-a650-b67d33596d15";
    const state = createTranscriptSessionState(ownConvId);

    parseTranscriptLines(state, [
      // read_file quoting transcript-sample.jsonl
      JSON.stringify({
        step_index: 21,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-27T01:25:45Z",
        content: `Created At: 2026-11-27T09:25:45+08:00\nCompleted At: 2026-11-27T09:25:46+08:00\nShowing lines 1-12 of 12\n3: {"step_index":3,"content":"Tool is running as a background task with task id: ${foreignId1}/task-3"}`,
      }),
      // run_command stdout dumping another session's transcript
      JSON.stringify({
        step_index: 57,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-27T01:02:32Z",
        content: `Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: ${foreignId2}/task-28`,
      }),
      // SYSTEM_MESSAGE mentioning foreign task ID
      JSON.stringify({
        step_index: 58,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-27T01:03:00Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T01:03:00Z sender=${foreignId2}/task-28 content=Background command is still running after 300s\n</SYSTEM_MESSAGE>`,
      }),
      // Quoted own-UUID text inside a DONE read_file at a different step
      JSON.stringify({
        step_index: 59,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-27T01:04:00Z",
        content: `Showing lines 1-5 of 5\nTool is running as a background task with task id: ${ownConvId}/task-12`,
      }),
    ]);

    expect(state.tasksByKey.size).toBe(0);
  });

  it("extracts workspace basename and clean redacted sessionTitle from USER_INPUT and tool args", async () => {
    const brainRoot = await makeTempDir("agy-meta-");
    const convId = "aaaaaaaa-1111-4111-8111-111111111111";
    const sysGen = path.join(brainRoot, convId, ".system_generated");
    await fs.mkdir(path.join(sysGen, "logs"), { recursive: true });

    const state = createTranscriptSessionState(convId);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-27T01:00:00Z",
        content:
          "<USER_REQUEST>\n/gsd-new-project\nFix C:\\Users\\Alice Smith\\agy-vitals background task bugs\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: '"F:\\\\neiproj\\\\agy-vitals\\\\src\\\\shared\\\\types.ts"',
            },
          },
        ],
      }),
    ]);

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: convId,
      brainDir: path.join(brainRoot, convId),
      state,
    });

    expect(telemetry.workspaceName).toBe("agy-vitals");
    expect(telemetry.sessionTitle).toContain("Fix C:\\Users\\<USER>\\agy-vitals");
    expect(telemetry.sessionTitle).not.toContain("Alice Smith");
    expect(telemetry.sessionTitle).not.toContain("<USER_REQUEST>");
    expect(telemetry.sessionTitle?.length).toBeLessThanOrEqual(48);

    expect(extractWorkspaceBasename("file:///f%3A/neiproj/agy-vitals")).toBe("agy-vitals");
    expect(
      extractWorkspaceBasename("C:\\Users\\Alice\\.gemini\\antigravity\\brain\\conv-1"),
    ).toBeUndefined();
    expect(extractWorkspaceBasename("C:\\Users\\Alice\\antigravity-cli")).toBeUndefined();
    expect(extractWorkspaceBasename("C:\\Users\\Alice\\antigravity-ide")).toBeUndefined();
    expect(
      extractSessionTitleFromUserInput("<USER_REQUEST>  /swarm   Verify phase 2  </USER_REQUEST>"),
    ).toBe("Verify phase 2");
  });

  it("parses protobuf text-format annotation titles across ASCII, UTF-8 Chinese, escapes, nested fields, and redaction", () => {
    expect(
      parseAnnotationTitle(
        'title:"AGY Vitals Project Initialization"  last_user_view_time:{seconds:1795762363  nanos:166000000}  permission_preset:AGENT_PERMISSION_PRESET_TURBO',
      ),
    ).toBe("AGY Vitals Project Initialization");

    expect(
      parseAnnotationTitle(
        'title:"Antigravity 插件测试" last_user_view_time:{seconds:1794922880 nanos:895000000}',
      ),
    ).toBe("Antigravity 插件测试");

    // Octal-escaped UTF-8 Chinese (\346\217\222\344\273\266 = 插件, \346\265\213\350\257\225 = 测试) + escaped quotes & standard escapes
    expect(
      parseAnnotationTitle(
        'title : "\\346\\217\\222\\344\\273\\266 \\"AGY\\" \\346\\265\\213\\350\\257\\225 \\\\ \\x41\\u4e2d\\n\\t\\r"',
      ),
    ).toBe('插件 "AGY" 测试 \\ A中');

    expect(
      parseAnnotationTitle('title:"Line1\\n\\t\\\\Path\\\\ \\xE4\\xB8\\xAD\\u6587\\r\\nEnd"'),
    ).toBe("Line1\n\t\\Path\\ 中文\r\nEnd");

    // Subagent .pbtxt without title field
    expect(
      parseAnnotationTitle("last_user_view_time:{seconds:1795761611  nanos:326000000}"),
    ).toBeUndefined();

    // Nested title inside {...} must not match, while top-level title after nested block matches
    expect(parseAnnotationTitle('nested:{title:"Inner Only"} other:1')).toBeUndefined();
    expect(
      parseAnnotationTitle(
        'metadata:{title:"Inner Only" text:"title:\\"fake\\""} subtitle:"Ignored" title:"Real Top Title"',
      ),
    ).toBe("Real Top Title");

    // Empty / whitespace-only and path/secret redaction
    expect(parseAnnotationTitle('title:"   \\n\\t  "')).toBeUndefined();
    expect(
      parseAnnotationTitle('title:"Fix C:\\\\Users\\\\Alice Smith\\\\repo Bearer secret123456"'),
    ).toBe("Fix C:\\Users\\<USER>\\repo Bearer <REDACTED>");
  });

  it("reads sibling annotations/<id>.pbtxt fail-openly and prefers it over USER_INPUT in FS telemetry", async () => {
    const antigravityDir = await makeTempDir("agy-root-");
    const brainRoot = path.join(antigravityDir, "brain");
    const annotationsDir = path.join(antigravityDir, "annotations");
    const convId = "fc8b25da-d358-4177-bb36-7c4b31afe521";
    const brainDir = path.join(brainRoot, convId);

    await fs.mkdir(path.join(brainDir, ".system_generated", "logs"), { recursive: true });
    await fs.mkdir(annotationsDir, { recursive: true });
    await fs.writeFile(
      path.join(annotationsDir, `${convId}.pbtxt`),
      'title:"AGY Vitals Project Initialization"  last_user_view_time:{seconds:1795762363  nanos:166000000}',
      "utf8",
    );

    const state = createTranscriptSessionState(convId);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-27T01:00:00Z",
        content: "<USER_REQUEST>Long raw prompt text that should not be the title</USER_REQUEST>",
      }),
    ]);

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: convId,
      brainDir,
      brainRoot,
      state,
    });
    expect(telemetry.annotationTitle).toBe("AGY Vitals Project Initialization");
    expect(telemetry.sessionTitle).toBe("AGY Vitals Project Initialization");

    // Missing .pbtxt fails open and falls back to USER_INPUT
    const missingId = "99999999-1111-4111-8111-111111111111";
    expect(await readAnnotationTitle(brainRoot, missingId)).toBeUndefined();
    expect(await readAnnotationTitle(brainRoot, "../escape")).toBeUndefined();

    const fallbackTelemetry = await scanSessionFilesystemTelemetry({
      conversationId: missingId,
      brainDir: path.join(brainRoot, missingId),
      brainRoot,
      state: Object.assign(createTranscriptSessionState(missingId), {
        firstUserTitle: "Fallback User Input Title",
      }),
    });
    expect(fallbackTelemetry.annotationTitle).toBeUndefined();
    expect(fallbackTelemetry.sessionTitle).toBe("Fallback User Input Title");
  });

  it("classifies run_command as taskKind shell and disk-only or ask_question as unknown", async () => {
    const brainRoot = await makeTempDir("agy-kind-shell-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const sysGen = path.join(brainDir, ".system_generated");
    await fs.mkdir(path.join(sysGen, "tasks"), { recursive: true });
    await fs.writeFile(path.join(sysGen, "tasks", "task-3.log"), "ok\n", "utf8");
    await fs.writeFile(path.join(sysGen, "tasks", "task-88.log"), "orphan disk log\n", "utf8");

    const raw = await fs.readFile(path.join(FIXTURES_DIR, "transcript-sample.jsonl"), "utf8");
    const lines = raw.trim().split(/\r?\n/);

    const askState = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(askState, [
      ...lines.slice(0, 9),
      JSON.stringify({
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T01:06:21Z",
        content: "Created At: 2026-11-27T09:06:21+08:00\nWaiting for user answer.",
      }),
    ]);
    const askTask = askState.tasksByKey.get(`${CONV_ID}/task-8`);
    expect(askTask?.isApprovalPending).toBe(true);
    expect(askTask?.taskKind).toBe("unknown");

    const fullState = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(fullState, lines);
    expect(fullState.tasksByKey.get(`${CONV_ID}/task-3`)?.taskKind).toBe("shell");
    expect(fullState.tasksByKey.get(`${CONV_ID}/task-7`)?.taskKind).toBe("shell");
    expect(fullState.tasksByKey.get(`${CONV_ID}/task-10`)?.taskKind).toBe("shell");

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      state: fullState,
    });
    expect(telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-3`)?.taskKind).toBe("shell");
    expect(telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-88`)?.taskKind).toBe(
      "unknown",
    );
  });

  it("deterministically classifies schedule Cron and Timer tasks with N+1 receipt offset and regex fallback", async () => {
    const state = createTranscriptSessionState(CONV_ID);

    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 100,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-27T08:00:00Z",
        tool_calls: [
          {
            name: "schedule",
            args: {
              CronExpression: '"*/3 * * * *"',
              Prompt: '"[monitor] tick: check the swarm for a stall"',
            },
          },
        ],
      }),
      // Spike B: intermediate GENERIC DONE receipt at step N+1 before background GENERIC RUNNING at step N+2
      JSON.stringify({
        step_index: 101,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-27T08:00:01Z",
        content: "Created schedule task",
      }),
      JSON.stringify({
        step_index: 102,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T08:00:01Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-102\nTask Description: Cron: */3 * * * *, Prompt: [monitor] tick: check the swarm for a stall`,
      }),
      // Timer started with PLANNER_RESPONSE directly at N+1
      JSON.stringify({
        step_index: 110,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-27T08:01:00Z",
        tool_calls: [
          {
            name: "schedule",
            args: {
              DurationSeconds: 25,
              Prompt: '"Check task-220.log for ready line or error."',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 111,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T08:01:01Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-111\nTask Description: Timer: 25s, Prompt: Check task-220.log for ready line or error.`,
      }),
      // Truncated log fallback without preceding PLANNER_RESPONSE
      JSON.stringify({
        step_index: 120,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T08:02:00Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-120\nTask Description: Cron: */5 * * * *, Prompt: poll background status`,
      }),
      JSON.stringify({
        step_index: 125,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T08:02:10Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-125\nTask Description: Timer: 10s, Prompt: wait for build`,
      }),
    ]);

    const cron102 = state.tasksByKey.get(`${CONV_ID}/task-102`);
    expect(cron102?.taskKind).toBe("schedule");
    expect(cron102?.scheduleSubtype).toBe("cron");
    expect(cron102?.title).toBe("Cron: */3 * * * *");
    expect(cron102?.status).toBe("running");

    const timer111 = state.tasksByKey.get(`${CONV_ID}/task-111`);
    expect(timer111?.taskKind).toBe("schedule");
    expect(timer111?.scheduleSubtype).toBe("timer");
    expect(timer111?.title).toBe("Timer: 25s");
    expect(timer111?.status).toBe("running");

    expect(state.tasksByKey.get(`${CONV_ID}/task-120`)?.taskKind).toBe("schedule");
    expect(state.tasksByKey.get(`${CONV_ID}/task-120`)?.scheduleSubtype).toBe("cron");
    expect(state.tasksByKey.get(`${CONV_ID}/task-125`)?.taskKind).toBe("schedule");
    expect(state.tasksByKey.get(`${CONV_ID}/task-125`)?.scheduleSubtype).toBe("timer");
  });

  it("completes Timer tasks on SYSTEM_MESSAGE without finished-with-result while keeping Cron tasks running", () => {
    const state = createTranscriptSessionState(CONV_ID);

    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 200,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T08:00:00Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-200\nTask Description: Timer: 25s, Prompt: Check task-220.log for ready line or error.`,
      }),
      JSON.stringify({
        step_index: 201,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-27T08:00:05Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-201\nTask Description: Cron: */3 * * * *, Prompt: [monitor] tick: check the swarm`,
      }),
      // Timer fires: SYSTEM_MESSAGE carries raw prompt directly, no "finished with result:"
      JSON.stringify({
        step_index: 202,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-27T08:00:25Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T08:00:25Z sender=${CONV_ID}/task-200 content=Check task-220.log for ready line or error.\n</SYSTEM_MESSAGE>`,
      }),
      // Cron ticks: SYSTEM_MESSAGE carries raw prompt directly -> remains running with updated heartbeat
      JSON.stringify({
        step_index: 203,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-27T08:03:05Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-27T08:03:05Z sender=${CONV_ID}/task-201 content=[monitor] tick: check the swarm\n</SYSTEM_MESSAGE>`,
      }),
    ]);

    const timer = state.tasksByKey.get(`${CONV_ID}/task-200`);
    expect(timer?.taskKind).toBe("schedule");
    expect(timer?.status).toBe("completed");
    expect(timer?.finishedAt).toBe("2026-11-27T08:00:25Z");

    const cron = state.tasksByKey.get(`${CONV_ID}/task-201`);
    expect(cron?.taskKind).toBe("schedule");
    expect(cron?.status).toBe("running");
    expect(cron?.lastHeartbeatAt).toBe("2026-11-27T08:03:05Z");
    expect(cron?.finishedAt).toBeUndefined();
  });

  it("rejects bare user home directories and files directly inside home directories in extractWorkspaceBasename", () => {
    expect(extractWorkspaceBasename("C:\\Users\\Alice")).toBeUndefined();
    expect(extractWorkspaceBasename("C:/Users/Alice/")).toBeUndefined();
    expect(extractWorkspaceBasename("file:///C%3A/Users/Alice")).toBeUndefined();
    expect(extractWorkspaceBasename("/Users/Alice")).toBeUndefined();
    expect(extractWorkspaceBasename("/home/alice")).toBeUndefined();
    expect(extractWorkspaceBasename("C:\\Users\\Alice\\notes.txt")).toBeUndefined();

    expect(extractWorkspaceBasename("C:\\Users\\Alice\\agy-vitals")).toBe("agy-vitals");
    expect(extractWorkspaceBasename("C:\\Users\\Alice\\agy-vitals\\src\\index.ts")).toBe(
      "agy-vitals",
    );
    expect(extractWorkspaceBasename("file:///f%3A/neiproj/agy-vitals")).toBe("agy-vitals");
  });

  it("marks tasks terminated by manage_task(kill) ('was canceled with result:') as failed terminal instead of stuck running", () => {
    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 1982,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-29T04:03:29Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-1982\nTask Description: Controlled Auto-Escalate UAT task`,
      }),
      JSON.stringify({
        step_index: 1997,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-29T04:06:51Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-29T04:05:58Z sender=${CONV_ID}/task-1982 priority=MESSAGE_PRIORITY_LOW content=Task id "${CONV_ID}/task-1982" was canceled with result:\nTool execution was canceled\nLog: file:///C:/Users/Alice/.gemini/antigravity/brain/${CONV_ID}/.system_generated/tasks/task-1982.log\n</SYSTEM_MESSAGE>`,
      }),
    ]);

    const canceledTask = state.tasksByKey.get(`${CONV_ID}/task-1982`);
    expect(canceledTask?.status).toBe("failed");
    expect(canceledTask?.finishedAt).toBe("2026-11-29T04:06:51Z");
    expect(canceledTask?.isApprovalPending).toBe(false);
  });

  it("attributes messages/undelivered/<id> strictly by sender so subagent replies never flag unrelated old tasks as Wakeup Needed", async () => {
    const brainRoot = await makeTempDir("agy-undelivered-sender-");
    const convDir = path.join(brainRoot, CONV_ID);
    const sysGen = path.join(convDir, ".system_generated");
    const messagesDir = path.join(sysGen, "messages");
    const undeliveredDir = path.join(messagesDir, "undelivered");
    await fs.mkdir(undeliveredDir, { recursive: true });

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-29T13:57:00Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-3\nTask Description: Old failed task`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-29T13:57:04Z",
        content: `[Message] sender=${CONV_ID}/task-3 content=Task id "${CONV_ID}/task-3" finished with result:\nCommand exited with code 1.`,
      }),
      JSON.stringify({
        step_index: 27,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-29T14:12:00Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-27\nTask Description: Recent done task`,
      }),
      JSON.stringify({
        step_index: 28,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-29T14:12:27Z",
        content: `[Message] sender=${CONV_ID}/task-27 content=Task id "${CONV_ID}/task-27" finished with result:\nCommand exited with code 0.`,
      }),
    ]);

    // Case 1: Subagent reply sits in messages/undelivered/<id> with sibling <id>.json having subagent UUID sender
    const subagentMsgId = "1498009e-38c9-4515-a47a-b37a3ecc9ec3";
    await fs.writeFile(path.join(undeliveredDir, subagentMsgId), "", "utf8");
    await fs.writeFile(
      path.join(messagesDir, `${subagentMsgId}.json`),
      JSON.stringify({
        id: subagentMsgId,
        recipient: CONV_ID,
        sender: "4f6f2d0a-70d5-44ce-8e22-9ef5fcb0df2a",
        content: "Subagent finished approval command",
      }),
      "utf8",
    );

    const snap1 = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir: convDir,
      brainRoot,
      state,
    });
    expect(snap1.undeliveredCount).toBe(1);
    expect(snap1.tasks.find((t) => t.taskStepIndex === 3)?.undeliveredCount).toBe(0);
    expect(snap1.tasks.find((t) => t.taskStepIndex === 27)?.undeliveredCount).toBe(0);

    // Case 2: Task-27 itself has an undelivered completion message -> only task-27 gets undeliveredCount=1
    const task27MsgId = "d4a43651-5dd2-4a22-a11e-a5a0e5734ef0";
    await fs.writeFile(path.join(undeliveredDir, task27MsgId), "", "utf8");
    await fs.writeFile(
      path.join(messagesDir, `${task27MsgId}.json`),
      JSON.stringify({
        id: task27MsgId,
        recipient: CONV_ID,
        sender: `${CONV_ID}/task-27`,
        content: `Task id "${CONV_ID}/task-27" finished with result:\nCommand exited with code 0.`,
      }),
      "utf8",
    );

    const snap2 = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir: convDir,
      brainRoot,
      state,
    });
    expect(snap2.undeliveredCount).toBe(2);
    expect(snap2.tasks.find((t) => t.taskStepIndex === 3)?.undeliveredCount).toBe(0);
    expect(snap2.tasks.find((t) => t.taskStepIndex === 27)?.undeliveredCount).toBe(1);
  });

  it("resets reused task-<N> steps after USER_INPUT conversation rewind and resend", () => {
    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-30T10:00:00Z",
        content: "<USER_REQUEST>Initial prompt</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-30T10:00:01Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"npm run broken"',
              toolSummary: '"Initial broken run"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-30T10:00:02Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-3\nTask Description: npm run broken`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-30T10:00:10Z",
        content: `[Message] sender=${CONV_ID}/task-3 content=Task id "${CONV_ID}/task-3" finished with result:\nCommand exited with code 1.`,
      }),
    ]);

    const initialTask3 = state.tasksByKey.get(`${CONV_ID}/task-3`);
    expect(initialTask3?.status).toBe("failed");
    expect(initialTask3?.exitCode).toBe(1);

    // User rewinds to step_index: 0 and resends; Antigravity reuses step_index 3 for task-3
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-30T10:05:00Z",
        content: "<USER_REQUEST>Edited prompt after rewind</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-30T10:05:01Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"npm run fixed"',
              toolSummary: '"Rewound clean run"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-30T10:05:02Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-3\nTask Description: npm run fixed`,
      }),
    ]);

    const restartedTask3 = state.tasksByKey.get(`${CONV_ID}/task-3`);
    expect(restartedTask3).toBeDefined();
    expect(restartedTask3?.status).toBe("running");
    expect(restartedTask3?.startedAt).toBe("2026-11-30T10:05:02Z");
    expect(restartedTask3?.finishedAt).toBeUndefined();
    expect(restartedTask3?.exitCode).toBeUndefined();
    expect(restartedTask3?.title).toBe("Rewound clean run");
    expect(restartedTask3?.commandLine).toBe("npm run fixed");
  });

  it("does not resurrect stale pre-rewind task-<N>.log files as ghost disk-only tasks", async () => {
    const brainRoot = await makeTempDir("agy-rewind-stale-log-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const tasksDir = path.join(brainDir, ".system_generated", "tasks");
    await fs.mkdir(tasksDir, { recursive: true });

    const staleLogPath = path.join(tasksDir, "task-3.log");
    await fs.writeFile(staleLogPath, "stale pre-rewind output\n", "utf8");
    const preRewindMs = Date.parse("2026-11-30T10:00:10Z");
    await fs.utimes(staleLogPath, preRewindMs / 1000, preRewindMs / 1000);

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-30T10:00:00Z",
        content: "<USER_REQUEST>Initial prompt</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-30T10:00:02Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-3\nTask Description: old task`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-30T10:00:10Z",
        content: `[Message] sender=${CONV_ID}/task-3 content=Task id "${CONV_ID}/task-3" finished with result:\nCommand exited with code 0.`,
      }),
      // Rewind to step 0 without re-running task-3
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-30T10:05:00Z",
        content: "<USER_REQUEST>Rewound prompt without task-3</USER_REQUEST>",
      }),
    ]);

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
      nowMs: Date.parse("2026-11-30T10:06:00Z"),
    });
    expect(telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-3`)).toBeUndefined();
    expect(telemetry.tasks).toHaveLength(0);
  });

  it("resets an existing terminal task when a strictly later GENERIC RUNNING event reuses its task id without USER_INPUT", () => {
    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-30T10:00:02Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-3\nTask Description: first run`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-30T10:00:10Z",
        content: `[Message] sender=${CONV_ID}/task-3 content=Task id "${CONV_ID}/task-3" finished with result:\nCommand exited with code 1.`,
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-30T10:02:00Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-3\nTask Description: restarted run`,
      }),
    ]);

    const restarted = state.tasksByKey.get(`${CONV_ID}/task-3`);
    expect(restarted?.status).toBe("running");
    expect(restarted?.startedAt).toBe("2026-11-30T10:02:00Z");
    expect(restarted?.finishedAt).toBeUndefined();
    expect(restarted?.exitCode).toBeUndefined();
    expect(restarted?.title).toBe("restarted run");
    expect(restarted?.commandLine).toBe("restarted run");
  });

  it("excludes sender=user queued messages from undeliveredCount so sending a wakeup never increments undelivered", async () => {
    const brainRoot = await makeTempDir("agy-undelivered-user-");
    const convDir = path.join(brainRoot, CONV_ID);
    const sysGen = path.join(convDir, ".system_generated");
    const messagesDir = path.join(sysGen, "messages");
    const undeliveredDir = path.join(messagesDir, "undelivered");
    await fs.mkdir(undeliveredDir, { recursive: true });

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-11-30T10:00:00Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-4\nTask Description: Active build`,
      }),
    ]);

    const userMsgId = "11111111-2222-4333-8444-555555555555";
    await fs.writeFile(path.join(undeliveredDir, userMsgId), "", "utf8");
    await fs.writeFile(
      path.join(messagesDir, `${userMsgId}.json`),
      JSON.stringify({
        sender: "user",
        stepPayload: "[AGY Vitals] Wakeup queued while busy",
      }),
      "utf8",
    );

    // When ONLY sender="user" undelivered files exist, session & task undeliveredCount stay 0.
    const onlyUserTelemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir: convDir,
      brainRoot,
      state,
    });
    expect(onlyUserTelemetry.undeliveredCount).toBe(0);
    expect(onlyUserTelemetry.tasks.find((t) => t.taskStepIndex === 4)?.undeliveredCount).toBe(0);

    // Adding a real task completion undelivered message counts only that message (1, not 2).
    const task4MsgId = "66666666-7777-4888-9999-aaaaaaaaaaaa";
    await fs.writeFile(path.join(undeliveredDir, task4MsgId), "", "utf8");
    await fs.writeFile(
      path.join(messagesDir, `${task4MsgId}.json`),
      JSON.stringify({
        id: task4MsgId,
        recipient: CONV_ID,
        sender: `${CONV_ID}/task-4`,
        content: `Task id "${CONV_ID}/task-4" finished with result:\nCommand exited with code 0.`,
      }),
      "utf8",
    );

    const mixedTelemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir: convDir,
      brainRoot,
      state,
    });
    expect(mixedTelemetry.undeliveredCount).toBe(1);
    expect(mixedTelemetry.tasks.find((t) => t.taskStepIndex === 4)?.undeliveredCount).toBe(1);
  });

  it("tracks BypassSandbox pending run_command entries, non-background resolvedStepIndices, and clears resolved steps on USER_INPUT rewind", async () => {
    const brainRoot = await makeTempDir("agy-transcript-resolved-");
    const brainDir = path.join(brainRoot, CONV_ID);
    await fs.mkdir(path.join(brainDir, ".system_generated"), { recursive: true });

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T10:00:00Z",
        content: "<USER_REQUEST>Run build and check</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T10:00:01Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"npm run build"',
              toolSummary: '"Build bundle"',
              BypassSandbox: '"true"',
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: '"git status"',
              toolSummary: '"Check git status"',
              BypassSandbox: false,
            },
          },
        ],
      }),
      // Step 3 finishes as a synchronous non-background GENERIC DONE step
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-05T10:00:05Z",
        content: "Command exited with code 0.",
      }),
    ]);

    const midTelemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
    });
    expect(midTelemetry.resolvedStepIndices).toEqual([3]);
    expect(midTelemetry.pendingRunCommands).toEqual([
      {
        stepIndex: 4,
        title: "Check git status",
        commandLine: "git status",
      },
    ]);

    // Step 4 still unconsumed? Let's verify pendingRunCommands preserves BypassSandbox when unconsumed
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-05T10:00:10Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"curl https://example.com"',
              toolSummary: '"Fetch external API"',
              BypassSandbox: true,
            },
          },
        ],
      }),
    ]);

    const pendingTelemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
    });
    expect(pendingTelemetry.pendingRunCommands).toEqual([
      {
        stepIndex: 4,
        title: "Check git status",
        commandLine: "git status",
      },
      {
        stepIndex: 6,
        title: "Fetch external API",
        commandLine: "curl https://example.com",
        bypassSandbox: true,
      },
    ]);

    // USER_INPUT rewind to step 3 clears resolvedStepIndices >= 3 and pendingRunCommands >= 3
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 3,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-05T10:01:00Z",
        content: "<USER_REQUEST>Rewind to step 3</USER_REQUEST>",
      }),
    ]);
    const afterRewind = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
    });
    expect(afterRewind.resolvedStepIndices).toBeUndefined();
    expect(afterRewind.pendingRunCommands).toBeUndefined();
  });

  it("extracts NotificationTimeoutSeconds (number and JSON string) while omitting non-positive or invalid values (D-03, PREC-04)", async () => {
    const brainRoot = await makeTempDir("agy-brain-timeout-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const sysGen = path.join(brainDir, ".system_generated");
    await fs.mkdir(path.join(sysGen, "tasks"), { recursive: true });

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      // Valid number (300)
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T10:00:00Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"npm run build"',
              toolSummary: '"Build app"',
              NotificationTimeoutSeconds: 300,
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:01Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-2`,
      }),
      // Valid double-encoded JSON string ("120")
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T10:00:05Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"pytest -q"',
              toolSummary: '"Run pytest"',
              NotificationTimeoutSeconds: '"120"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:06Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-4`,
      }),
      // Invalid zero / negative / NaN values
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T10:00:10Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"echo 0"',
              toolSummary: '"Zero timeout"',
              NotificationTimeoutSeconds: 0,
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:11Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-6`,
      }),
      JSON.stringify({
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T10:00:12Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"echo neg"',
              toolSummary: '"Negative timeout"',
              NotificationTimeoutSeconds: -15,
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:13Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-8`,
      }),
      JSON.stringify({
        step_index: 9,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T10:00:14Z",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"echo nan"',
              toolSummary: '"NaN timeout"',
              NotificationTimeoutSeconds: '"not-a-number"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 10,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:15Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-10`,
      }),
    ]);

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
    });

    expect(
      telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-2`)?.notificationTimeoutSec,
    ).toBe(300);
    expect(
      telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-4`)?.notificationTimeoutSec,
    ).toBe(120);
    expect(
      telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-6`)?.notificationTimeoutSec,
    ).toBeUndefined();
    expect(
      telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-8`)?.notificationTimeoutSec,
    ).toBeUndefined();
    expect(
      telemetry.tasks.find((t) => t.taskKey === `${CONV_ID}/task-10`)?.notificationTimeoutSec,
    ).toBeUndefined();

    // Terminal transition preserves notificationTimeoutSec
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 11,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-23T10:01:00Z",
        content: `Task id "${CONV_ID}/task-2" finished with result: Command exited with code 0.`,
      }),
    ]);
    const afterDone = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
    });
    expect(
      afterDone.tasks.find((t) => t.taskKey === `${CONV_ID}/task-2`)?.notificationTimeoutSec,
    ).toBe(300);
  });

  it("freezes quietDurationMs for completed and failed tasks regardless of advancing nowMs (T6, Bug A)", async () => {
    const brainRoot = await makeTempDir("agy-brain-freeze-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const tasksDir = path.join(brainDir, ".system_generated", "tasks");
    await fs.mkdir(tasksDir, { recursive: true });

    const log2 = path.join(tasksDir, "task-2.log");
    await fs.writeFile(log2, "done\n", "utf8");
    const growthMs = Date.parse("2026-12-23T10:00:10.000Z");
    await fs.utimes(log2, growthMs / 1000, growthMs / 1000);

    const log4 = path.join(tasksDir, "task-4.log");
    await fs.writeFile(log4, "err\n", "utf8");
    await fs.utimes(log4, growthMs / 1000, growthMs / 1000);

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:00.000Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-2`,
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-23T10:00:25.000Z",
        content: `Task id "${CONV_ID}/task-2" finished with result: Command exited with code 0.`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T10:00:00.000Z",
        content: `Tool is running as a background task with task id: ${CONV_ID}/task-4`,
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-23T10:00:40.000Z",
        content: `Task id "${CONV_ID}/task-4" finished with result: Command exited with code 1.`,
      }),
    ]);

    const tEarly = Date.parse("2026-12-23T10:01:00.000Z");
    const tLate = Date.parse("2026-12-24T10:00:00.000Z"); // +24h later

    const snapEarly = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
      nowMs: tEarly,
    });
    const snapLate = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
      nowMs: tLate,
    });

    // completed task: 10:00:25 - 10:00:10 = 15,000 ms (frozen)
    expect(snapEarly.tasks.find((t) => t.taskKey === `${CONV_ID}/task-2`)?.quietDurationMs).toBe(
      15_000,
    );
    expect(snapLate.tasks.find((t) => t.taskKey === `${CONV_ID}/task-2`)?.quietDurationMs).toBe(
      15_000,
    );

    // failed task: 10:00:40 - 10:00:10 = 30,000 ms (frozen)
    expect(snapEarly.tasks.find((t) => t.taskKey === `${CONV_ID}/task-4`)?.quietDurationMs).toBe(
      30_000,
    );
    expect(snapLate.tasks.find((t) => t.taskKey === `${CONV_ID}/task-4`)?.quietDurationMs).toBe(
      30_000,
    );
  });

  it("filters orphan task-<N>.log files whose step slot is occupied or already passed in transcript", async () => {
    const brainRoot = await makeTempDir("agy-fork-occupied-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const tasksDir = path.join(brainDir, ".system_generated", "tasks");
    await fs.mkdir(tasksDir, { recursive: true });

    const nowMs = Date.parse("2026-12-27T01:05:00.000Z");
    for (const step of [283, 349, 376, 399]) {
      const logPath = path.join(tasksDir, `task-${step}.log`);
      await fs.writeFile(logPath, `copied orphan log ${step}\n`, "utf8");
      await fs.utimes(logPath, nowMs / 1000, nowMs / 1000);
    }

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 282,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-27T01:00:00.000Z",
        content: "<USER_REQUEST>Fork point</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 284,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-27T01:00:05.000Z",
        content: "Resuming after fork.",
      }),
      JSON.stringify({
        step_index: 349,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-27T01:01:00.000Z",
        content: "Regular system message occupying step 349.",
      }),
      JSON.stringify({
        step_index: 376,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-27T01:02:00.000Z",
        content: "Regular planner step occupying step 376.",
      }),
      JSON.stringify({
        step_index: 399,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-27T01:03:00.000Z",
        content: "Completed non-background step occupying step 399.",
      }),
      JSON.stringify({
        step_index: 455,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-27T01:04:00.000Z",
        content: "Current head.",
      }),
    ]);

    expect(state.seenStepIndices.has(282)).toBe(true);
    expect(state.seenStepIndices.has(349)).toBe(true);
    expect(state.seenStepIndices.has(376)).toBe(true);
    expect(state.seenStepIndices.has(399)).toBe(true);
    expect(state.seenStepIndices.has(283)).toBe(false);

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
      nowMs,
      silentThresholdMs: 30_000,
    });
    expect(telemetry.tasks).toHaveLength(0);
  });

  it("filters future copied orphan logs that are silent or predate lastEventTs while keeping fresh transient logs", async () => {
    const brainRoot = await makeTempDir("agy-fork-future-");
    const brainDir = path.join(brainRoot, CONV_ID);
    const tasksDir = path.join(brainDir, ".system_generated", "tasks");
    await fs.mkdir(tasksDir, { recursive: true });

    const lastEventMs = Date.parse("2026-12-27T01:00:10.000Z");
    const nowMs = Date.parse("2026-12-27T01:00:12.000Z");

    // Stale relative to silentThresholdMs (quiet = 40s >= 30s)
    const staleLog = path.join(tasksDir, "task-349.log");
    await fs.writeFile(staleLog, "old copied log\n", "utf8");
    const staleMs = nowMs - 40_000;
    await fs.utimes(staleLog, staleMs / 1000, staleMs / 1000);

    // Predates lastEventTs by > 5s (even though quiet = 8s < 30s)
    const predatingLog = path.join(tasksDir, "task-350.log");
    await fs.writeFile(predatingLog, "copied before fork\n", "utf8");
    const predatingMs = lastEventMs - 6_000;
    await fs.utimes(predatingLog, predatingMs / 1000, predatingMs / 1000);

    // Fresh transient log (quiet = 1s < 30s and mtime >= lastEventMs - 5s)
    const freshLog = path.join(tasksDir, "task-351.log");
    await fs.writeFile(freshLog, "fresh output\n", "utf8");
    const freshMs = nowMs - 1_000;
    await fs.utimes(freshLog, freshMs / 1000, freshMs / 1000);

    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 282,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(lastEventMs).toISOString(),
        content: "<USER_REQUEST>Fork head</USER_REQUEST>",
      }),
    ]);

    const telemetry = await scanSessionFilesystemTelemetry({
      conversationId: CONV_ID,
      brainDir,
      brainRoot,
      state,
      nowMs,
      silentThresholdMs: 30_000,
    });
    expect(telemetry.tasks.map((t) => t.taskKey)).toEqual([`${CONV_ID}/task-351`]);
    expect(telemetry.tasks[0]?.taskKind).toBe("unknown");
  });

  it("prunes seenStepIndices >= rollback stepIndex on USER_INPUT rollback and keeps the new USER_INPUT step", () => {
    const state = createTranscriptSessionState(CONV_ID);
    parseTranscriptLines(state, [
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-27T01:00:00.000Z",
        content: "<USER_REQUEST>First</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-27T01:00:05.000Z",
        content: "Step 5",
      }),
      JSON.stringify({
        step_index: 10,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-27T01:00:10.000Z",
        content: "Step 10",
      }),
      JSON.stringify({
        step_index: 12,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-27T01:00:12.000Z",
        content: "Step 12",
      }),
      // Rollback to step 5
      JSON.stringify({
        step_index: 5,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-27T01:01:00.000Z",
        content: "<USER_REQUEST>Rewound to 5</USER_REQUEST>",
      }),
    ]);

    expect(Array.from(state.seenStepIndices).sort((a, b) => a - b)).toEqual([1, 5]);
  });
});
