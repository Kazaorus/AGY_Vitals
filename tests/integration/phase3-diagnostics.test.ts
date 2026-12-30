import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { EXTENSION_ID } from "@modelcontextprotocol/ext-apps/server";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerRuntimeConfig } from "../../src/server/cli";
import { OsProbeCoordinator } from "../../src/server/diagnostics/probe-coordinator";
import { createVitalsServer } from "../../src/server/mcp/create-server";
import {
  type IOsProcessProbe,
  type IWslGuestProbe,
  Win32ProcessProbe,
  type WslGuestSnapshot,
} from "../../src/server/probe";
import { TelemetryService } from "../../src/server/telemetry/telemetry-service";
import {
  APP_RESOURCE_MIME,
  DEFAULT_UI_PREFS,
  EVENTS_LOG_FILENAME,
  HEALTH_SNAP_FILENAME,
  isHealthSnapshot,
  isHealthStateCounts,
  isTelemetrySnapshot,
  type ListeningPortInfo,
  MCP_TOOL_NAMES,
  type OsProcessSnapshot,
  type TelemetrySnapshot,
  type TelemetryTask,
  UI_PREFS_FILENAME,
  type UiPrefs,
} from "../../src/shared/index";

const PROBE_FIXTURES_DIR = path.resolve(import.meta.dirname, "..", "fixtures", "probe");

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RawCimFixtureRow {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string | null;
  ExecutablePath?: string | null;
  CreationDate?: string | null;
  CreationDateIso?: string | null;
  KernelModeTime: string;
  UserModeTime: string;
  ReadTransferCount: string;
  WriteTransferCount: string;
  OtherTransferCount: string;
  OtherOperationCount: string;
  WorkingSetSize?: number;
}

interface OrphanFixturePayload {
  snapshot1: RawCimFixtureRow[];
  snapshot2: RawCimFixtureRow[];
}

interface NetTcpFixturePayload {
  empty: unknown[];
  single: Array<{
    LocalAddress: string;
    LocalPort: number;
    OwningProcess: number;
    State: string;
  }>;
}

async function seedConversationScaffold(
  brainRoot: string,
  convId: string,
  options: {
    transcriptLines: readonly string[];
    taskLogs?: Record<number, { content: string; mtimeMs: number }>;
    undeliveredFiles?: readonly string[];
  },
): Promise<string> {
  const sysGenDir = path.join(brainRoot, convId, ".system_generated");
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

  const transcriptContent =
    options.transcriptLines.length > 0 ? `${options.transcriptLines.join("\n")}\n` : "";
  await fs.writeFile(path.join(logsDir, "transcript.jsonl"), transcriptContent, "utf8");

  if (options.taskLogs) {
    for (const [stepIndexStr, logSpec] of Object.entries(options.taskLogs)) {
      const logPath = path.join(tasksDir, `task-${stepIndexStr}.log`);
      await fs.writeFile(logPath, logSpec.content, "utf8");
      const mtime = new Date(logSpec.mtimeMs);
      await fs.utimes(logPath, mtime, mtime);
    }
  }

  if (options.undeliveredFiles) {
    await Promise.all(
      options.undeliveredFiles.map((fileId) =>
        fs.writeFile(path.join(undeliveredDir, fileId), "{}", "utf8"),
      ),
    );
  }

  return sysGenDir;
}

async function createConnectedPhase3Server(options: {
  brainRoot: string;
  dataDir: string;
  osProbe?: IOsProcessProbe;
  platform?: NodeJS.Platform;
  selfPid?: number;
  nowFn?: () => number;
}) {
  const pluginRoot = await makeTempDir("agy-p3-plugin-");
  await fs.mkdir(path.join(pluginRoot, "dist", "ui"), { recursive: true });
  await fs.writeFile(
    path.join(pluginRoot, "dist", "ui", "app.html"),
    "<!doctype html><html><body>Phase 3 Test</body></html>",
    "utf8",
  );

  const config: ServerRuntimeConfig = {
    dataDir: options.dataDir,
    pluginRoot,
    brainRoot: options.brainRoot,
    env: {},
  };

  const telemetryService = new TelemetryService({
    brainRoot: options.brainRoot,
    dataDir: options.dataDir,
    env: {},
    enableChokidar: false,
    osProbe: options.osProbe,
    platform: options.platform,
    selfPid: options.selfPid,
    nowFn: options.nowFn,
  });

  const server = createVitalsServer(config, {
    telemetryService,
    autoStartTelemetry: false,
  });
  const client = new Client(
    { name: "phase3-integration-client", version: "1.0.0" },
    { capabilities: { extensions: { [EXTENSION_ID]: { mimeTypes: [APP_RESOURCE_MIME] } } } },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  return { client, server, telemetryService };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) {
      await cleanup();
    }
  }
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("Phase 3 end-to-end diagnostics integration", () => {
  it("enforces D-01 zero OS polling on active/exempt tasks, D-04 schedule exemption, and Timer completion", async () => {
    const brainRoot = await makeTempDir("agy-p3-t1-brain-");
    const dataDir = await makeTempDir("agy-p3-t1-data-");
    const convId = "11111111-1111-4111-8111-111111111111";
    const nowMs = Date.now();

    const transcriptLines = [
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 8_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"npm run watch"', toolSummary: '"Active shell watch"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 8_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: Active shell watch`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 65_000).toISOString(),
        tool_calls: [
          {
            name: "schedule",
            args: { CronExpression: '"*/3 * * * *"', Prompt: '"Poll swarm status"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 65_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-5\nTask Description: Cron: */3 * * * *, Prompt: Poll swarm status`,
      }),
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 60_000).toISOString(),
        tool_calls: [
          {
            name: "schedule",
            args: { DurationSeconds: 10, Prompt: '"Wake after 10s"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 7,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 60_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-7\nTask Description: Timer: 10s, Prompt: Wake after 10s`,
      }),
    ];

    const sysGenDir = await seedConversationScaffold(brainRoot, convId, {
      transcriptLines,
      taskLogs: {
        3: { content: "watching files...\n", mtimeMs: nowMs - 1_000 },
        5: { content: "", mtimeMs: nowMs - 60_000 },
        7: { content: "", mtimeMs: nowMs - 60_000 },
      },
    });

    const listProcesses = vi.fn(async (): Promise<OsProcessSnapshot> => {
      throw new Error("listProcesses should never be called when all tasks are active or exempt");
    });
    const listListeningPorts = vi.fn(async (): Promise<ListeningPortInfo[]> => []);

    const mockProbe: IOsProcessProbe = {
      mode: "win32_cim",
      supported: true,
      listProcesses,
      listListeningPorts,
    };

    const { client } = await createConnectedPhase3Server({
      brainRoot,
      dataDir,
      osProbe: mockProbe,
      nowFn: () => nowMs,
    });

    const firstRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(firstRes.isError).not.toBe(true);
    expect(isTelemetrySnapshot(firstRes.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(firstRes.structuredContent)) {
      return;
    }

    expect(listProcesses).toHaveBeenCalledTimes(0);
    expect(listListeningPorts).toHaveBeenCalledTimes(0);

    const shellTask = firstRes.structuredContent.tasks.find(
      (t) => t.taskKey === `${convId}/task-3`,
    );
    expect(shellTask?.health?.healthState).toBe("ACTIVE");

    const cronTask = firstRes.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    expect(cronTask?.taskKind).toBe("schedule");
    expect(cronTask?.health?.healthState).toBe("ACTIVE");
    expect(cronTask?.health?.probeExempt).toBe(true);

    // Append Timer SYSTEM_MESSAGE without "finished with result:" -> must converge to DONE.
    const timerDoneLine = JSON.stringify({
      step_index: 8,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      created_at: new Date(nowMs - 500).toISOString(),
      content: `[Message] timestamp=${new Date(nowMs - 500).toISOString()} sender=${convId}/task-7 Wake after 10s`,
    });
    await fs.appendFile(path.join(sysGenDir, "logs", "transcript.jsonl"), `${timerDoneLine}\n`);

    const secondRes = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(secondRes.isError).not.toBe(true);
    expect(isTelemetrySnapshot(secondRes.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(secondRes.structuredContent)) {
      return;
    }

    expect(listProcesses).toHaveBeenCalledTimes(0);
    expect(listListeningPorts).toHaveBeenCalledTimes(0);

    const timerTask = secondRes.structuredContent.tasks.find(
      (t) => t.taskKey === `${convId}/task-7`,
    );
    expect(timerTask?.status).toBe("completed");
    expect(timerTask?.health?.healthState).toBe("DONE");
  });

  it("applies custom ui-prefs.json, distinguishes SILENT_COMPUTING vs GRANDCHILD_HANDLE_LEAK + tier-2 NetTCP port, and persists redacted <32KB health-snap.json", async () => {
    const brainRoot = await makeTempDir("agy-p3-t2-brain-");
    const dataDir = await makeTempDir("agy-p3-t2-data-");
    const convId = "22222222-2222-4222-8222-222222222222";
    const baseNowMs = Date.now();
    let virtualNowMs = baseNowMs;

    const [orphanFixtureRaw, netTcpFixtureRaw] = await Promise.all([
      fs.readFile(path.join(PROBE_FIXTURES_DIR, "win32-orphan-grandchild.json"), "utf8"),
      fs.readFile(path.join(PROBE_FIXTURES_DIR, "win32-net-tcp-listen.json"), "utf8"),
    ]);
    const orphanFixture = JSON.parse(orphanFixtureRaw) as OrphanFixturePayload;
    const netTcpFixture = JSON.parse(netTcpFixtureRaw) as NetTcpFixturePayload;

    const remapProcesses = (rows: RawCimFixtureRow[], anchorMs: number): RawCimFixtureRow[] =>
      rows.map((row) => ({
        ...row,
        CommandLine:
          row.ProcessId === 53236 && row.CommandLine
            ? `${row.CommandLine} C:\\Users\\AliceSecretUser\\repo Authorization=Bearer super_secret_token_999`
            : row.CommandLine,
        CreationDate: undefined,
        CreationDateIso:
          row.ProcessId === 37156
            ? new Date(anchorMs - 1_000_000).toISOString()
            : new Date(anchorMs - 20_000).toISOString(),
      }));

    const customPrefs: UiPrefs = {
      schemaVersion: 1,
      updatedAt: new Date(baseNowMs).toISOString(),
      silenceThresholdMs: 5_000,
      deadlockConfirmMs: 10_000,
      autoFollowDefault: true,
      wrapLinesDefault: true,
      autoEscalateEnabled: false,
    };
    await fs.writeFile(path.join(dataDir, UI_PREFS_FILENAME), JSON.stringify(customPrefs), "utf8");

    const transcriptLinesPhase1 = [
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseNowMs - 20_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"node -e \\"const end=Date.now()+25000;\\" __SPIKE_C_COMPUTE__"',
              toolSummary: '"CPU compute job"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(baseNowMs - 20_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: CPU compute job`,
      }),
    ];

    const sysGenDir = await seedConversationScaffold(brainRoot, convId, {
      transcriptLines: transcriptLinesPhase1,
      taskLogs: {
        // Compute task silent for 7s (between 5s silenceThresholdMs and 10s deadlockConfirmMs).
        3: { content: "computing...\n", mtimeMs: baseNowMs - 7_000 },
      },
    });

    let cimCallCount = 0;
    let portCallCount = 0;
    const execFileMock = vi.fn(async (_file: string, args: readonly string[]) => {
      const script = args[args.length - 1] ?? "";
      if (script.includes("Get-NetTCPConnection")) {
        portCallCount += 1;
        const orphanPortRows = netTcpFixture.single.map((row) => ({
          ...row,
          OwningProcess: 53236,
        }));
        return { stdout: JSON.stringify(orphanPortRows), stderr: "" };
      }
      cimCallCount += 1;
      const sourceRows = cimCallCount === 1 ? orphanFixture.snapshot1 : orphanFixture.snapshot2;
      return { stdout: JSON.stringify(remapProcesses(sourceRows, baseNowMs)), stderr: "" };
    });

    const probe = new Win32ProcessProbe({
      execFileFn: execFileMock,
      nowFn: () => virtualNowMs,
      cooldownMs: 5_000,
      portCooldownMs: 20_000,
    });

    const { client } = await createConnectedPhase3Server({
      brainRoot,
      dataDir,
      osProbe: probe,
      selfPid: 999_991,
      nowFn: () => virtualNowMs,
    });

    // Phase A: Compute task is silent 7s -> SILENT_COMPUTING, zero port probes (D-13).
    const res1 = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(res1.isError).not.toBe(true);
    expect(isTelemetrySnapshot(res1.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res1.structuredContent)) {
      return;
    }

    expect(cimCallCount).toBe(1);
    expect(portCallCount).toBe(0);

    const computeTask1 = res1.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    expect(computeTask1?.status).toBe("silent");
    expect(computeTask1?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(computeTask1?.health?.listeningPorts).toEqual([]);

    // Phase B: Introduce orphan grandchild task silent >= 15s (>= 10s deadlockConfirmMs) and advance past CIM cooldown.
    const orphanTranscriptLines = [
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseNowMs - 20_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine:
                '"node -e \\"setTimeout(()=>{},25000)\\" __SPIKE_C_ORPHAN__ C:\\Users\\AliceSecretUser\\repo"',
              toolSummary: '"Orphan grandchild job"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(baseNowMs - 20_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-5\nTask Description: Orphan grandchild job`,
      }),
    ];
    await fs.appendFile(
      path.join(sysGenDir, "logs", "transcript.jsonl"),
      `${orphanTranscriptLines.join("\n")}\n`,
      "utf8",
    );
    const orphanLogPath = path.join(sysGenDir, "tasks", "task-5.log");
    await fs.writeFile(orphanLogPath, "starting child...\n", "utf8");
    const orphanMtime = new Date(Date.now() - 15_000);
    await fs.utimes(orphanLogPath, orphanMtime, orphanMtime);
    virtualNowMs = baseNowMs + 6_000;

    const res2 = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(res2.isError).not.toBe(true);
    expect(isTelemetrySnapshot(res2.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res2.structuredContent)) {
      return;
    }

    expect(cimCallCount).toBe(2);
    expect(portCallCount).toBe(1);

    const snapshot2 = res2.structuredContent;
    expect(snapshot2.summary.probeMode).toBe("win32_cim");
    expect(isHealthStateCounts(snapshot2.summary.healthCounts)).toBe(true);
    expect(snapshot2.summary.healthCounts?.SUSPECTED_DEADLOCK).toBe(1);
    expect(snapshot2.summary.wakeupNeededCount).toBe(1);

    const orphanTask2 = snapshot2.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    expect(orphanTask2?.health?.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(orphanTask2?.health?.rootCause).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(orphanTask2?.health?.wakeupNeeded).toBe(true);
    expect(orphanTask2?.health?.wakeupReason).toBe("deadlock_detected");
    expect(orphanTask2?.health?.processTree?.orphanPids).toEqual([53236]);
    expect(orphanTask2?.health?.listeningPorts).toEqual([
      {
        localAddress: "127.0.0.1",
        localPort: 3765,
        owningProcess: 53236,
        state: "Listen",
      },
    ]);

    const textContent = (res2.content[0] as { text?: string })?.text ?? "";
    expect(textContent).toContain("deadlock=1");
    expect(textContent).toContain("zombie=0");
    expect(textContent).toContain("wakeup=1");

    const healthSnapRaw = await fs.readFile(path.join(dataDir, HEALTH_SNAP_FILENAME), "utf8");
    expect(Buffer.byteLength(healthSnapRaw, "utf8")).toBeLessThan(32 * 1024);
    expect(healthSnapRaw).not.toContain("AliceSecretUser");
    expect(healthSnapRaw).not.toContain("super_secret_token_999");

    const healthSnap: unknown = JSON.parse(healthSnapRaw);
    expect(isHealthSnapshot(healthSnap)).toBe(true);
    if (isHealthSnapshot(healthSnap)) {
      expect(healthSnap.schemaVersion).toBe(1);
      expect(healthSnap.probeMode).toBe("win32_cim");
      expect(healthSnap.healthCounts?.SUSPECTED_DEADLOCK).toBe(1);
      expect(healthSnap.unreadAlerts?.length).toBeGreaterThanOrEqual(1);
      expect(healthSnap.unreadAlerts?.[0]?.healthState).toBe("SUSPECTED_DEADLOCK");
      expect(healthSnap.unreadAlerts?.[0]?.rootCause).toBe("GRANDCHILD_HANDLE_LEAK");
      expect(healthSnap.unreadAlerts?.[0]?.listeningPorts).toEqual([3765]);
    }
  });

  it("handles D-06 ZOMBIE_STALE vs low-confidence ambiguity, D-02 STDIN_BLOCKED double-condition debounce, and clean TelemetryService.close()", async () => {
    const brainRoot = await makeTempDir("agy-p3-t3-brain-");
    const dataDir = await makeTempDir("agy-p3-t3-data-");
    const convId = "33333333-3333-4333-8333-333333333333";
    const baseNowMs = Date.now();
    let virtualNowMs = baseNowMs;

    const orphanFixture = JSON.parse(
      await fs.readFile(path.join(PROBE_FIXTURES_DIR, "win32-orphan-grandchild.json"), "utf8"),
    ) as OrphanFixturePayload;

    const transcriptLines = [
      // Task 3: exited process started 90s ago (outside +/-10s window of active procs) -> ZOMBIE_STALE
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseNowMs - 90_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"node exited-missing-script.js __GONE_ZOMBIE__"',
              toolSummary: '"Exited stale script"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(baseNowMs - 90_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: Exited stale script`,
      }),
      // Task 5: stdin-blocked process (PID 54524) -> STDIN_BLOCKED after baseline + 2 zero-growth samples
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseNowMs - 40_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"node -e \\"process.stdin.resume()\\" __SPIKE_C_STDIN__"',
              toolSummary: '"Stdin blocked task"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(baseNowMs - 40_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-5\nTask Description: Stdin blocked task`,
      }),
      // Task 7: ambiguous concurrent npm test tie -> low confidence -> conservative SILENT_COMPUTING
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseNowMs - 65_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"npm test --workspace=dup-tie"',
              toolSummary: '"Ambiguous duplicate test"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 7,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(baseNowMs - 65_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-7\nTask Description: Ambiguous duplicate test`,
      }),
    ];

    await seedConversationScaffold(brainRoot, convId, {
      transcriptLines,
      taskLogs: {
        3: { content: "started\n", mtimeMs: baseNowMs - 35_000 },
        5: { content: "waiting stdin...\n", mtimeMs: baseNowMs - 35_000 },
        7: { content: "running dup-tie...\n", mtimeMs: baseNowMs - 35_000 },
      },
    });
    // Backdate transcript.jsonl mtime past ZOMBIE_SESSION_ACTIVITY_GRACE_MS (45s)
    // to match the simulated 40s-90s old transcript entries.
    const transcriptPath = path.join(
      brainRoot,
      convId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const staleDate = new Date(baseNowMs - 60_000);
    await fs.utimes(transcriptPath, staleDate, staleDate);

    const stdinSample = orphanFixture.snapshot1.find((p) => p.ProcessId === 54524);
    const lsHost = orphanFixture.snapshot1.find((p) => p.ProcessId === 37156);
    if (!stdinSample || !lsHost) {
      throw new Error("Missing expected fixture processes");
    }

    const baseProcesses: RawCimFixtureRow[] = [
      { ...lsHost, CreationDateIso: new Date(baseNowMs - 1_000_000).toISOString() },
      {
        ...stdinSample,
        ParentProcessId: 37156,
        CreationDate: undefined,
        CreationDateIso: new Date(baseNowMs - 40_000).toISOString(),
      },
      // Two near-identical candidates for task-7 to trigger D-08 ambiguousTie -> low confidence.
      {
        ProcessId: 61001,
        ParentProcessId: 37156,
        Name: "node.exe",
        CommandLine: "npm test --workspace=dup-tie",
        CreationDateIso: new Date(baseNowMs - 65_000).toISOString(),
        KernelModeTime: "100",
        UserModeTime: "100",
        ReadTransferCount: "0",
        WriteTransferCount: "0",
        OtherTransferCount: "0",
        OtherOperationCount: "0",
      },
      {
        ProcessId: 61002,
        ParentProcessId: 37156,
        Name: "node.exe",
        CommandLine: "npm test --workspace=dup-tie",
        CreationDateIso: new Date(baseNowMs - 65_100).toISOString(),
        KernelModeTime: "100",
        UserModeTime: "100",
        ReadTransferCount: "0",
        WriteTransferCount: "0",
        OtherTransferCount: "0",
        OtherOperationCount: "0",
      },
    ];

    const execFileMock = vi.fn(async (_file: string, args: readonly string[]) => {
      const script = args[args.length - 1] ?? "";
      if (script.includes("Get-NetTCPConnection")) {
        return { stdout: "[]", stderr: "" };
      }
      return { stdout: JSON.stringify(baseProcesses), stderr: "" };
    });

    const probe = new Win32ProcessProbe({
      execFileFn: execFileMock,
      nowFn: () => virtualNowMs,
      cooldownMs: 5_000,
    });

    const service = new TelemetryService({
      brainRoot,
      dataDir,
      env: {},
      enableChokidar: false,
      osProbe: probe,
      selfPid: 999_992,
      nowFn: () => virtualNowMs,
    });

    // Sample 1 (baseline)
    const snap1 = await service.getSnapshot();
    const zombie1 = snap1.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    const stdin1 = snap1.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    const low1 = snap1.tasks.find((t) => t.taskKey === `${convId}/task-7`);

    expect(zombie1?.health?.healthState).toBe("SILENT_COMPUTING");

    expect(stdin1?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(stdin1?.health?.consecutiveZeroGrowth).toBe(0);
    expect(low1?.health?.probeConfidence).toBe("low");
    expect(low1?.health?.healthState).toBe("SILENT_COMPUTING");

    // Sample 2 (2nd distinct unmatched sample -> ZOMBIE_STALE; 1st zero-growth sample for stdin)
    virtualNowMs = baseNowMs + 6_000;
    const snap2 = await service.getSnapshot();
    const zombie2 = snap2.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    const stdin2 = snap2.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    expect(zombie2?.health?.healthState).toBe("ZOMBIE_STALE");
    expect(zombie2?.health?.rootCause).toBe("PROCESS_EXITED_STALE_STATE");
    expect(zombie2?.health?.wakeupNeeded).toBe(true);
    expect(zombie2?.health?.wakeupReason).toBe("zombie_stale_detected");
    expect(stdin2?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(stdin2?.health?.consecutiveZeroGrowth).toBe(1);

    // Sample 3 (2nd consecutive zero-growth sample + quietDurationMs >= 30s -> SUSPECTED_DEADLOCK)
    virtualNowMs = baseNowMs + 12_000;
    const snap3 = await service.getSnapshot();
    const stdin3 = snap3.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    const low3 = snap3.tasks.find((t) => t.taskKey === `${convId}/task-7`);
    expect(stdin3?.health?.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(stdin3?.health?.rootCause).toBe("STDIN_BLOCKED");
    expect(stdin3?.health?.consecutiveZeroGrowth).toBe(2);
    expect(stdin3?.health?.wakeupNeeded).toBe(true);
    expect(stdin3?.health?.wakeupReason).toBe("deadlock_detected");

    // Low-confidence task remains conservative SILENT_COMPUTING across all 3 cycles (D-06).
    expect(low3?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(low3?.health?.probeConfidence).toBe("low");
    expect(low3?.health?.wakeupNeeded).toBe(false);

    await expect(service.close()).resolves.toBeUndefined();
    await expect(service.dispose()).resolves.toBeUndefined();
  });

  it("gracefully degrades via FallbackNoopProbe on non-Windows hosts without false deadlocks or zombies (D-15)", async () => {
    const brainRoot = await makeTempDir("agy-p3-t4-brain-");
    const dataDir = await makeTempDir("agy-p3-t4-data-");
    const convId = "44444444-4444-4444-8444-444444444444";
    const nowMs = Date.now();

    const transcriptLines = [
      // Task 3: silent 60s shell task
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 65_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"sleep 60"', toolSummary: '"Long running sleep"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 65_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: Long running sleep`,
      }),
      // Task 5: completed task
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 50_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"echo done"', toolSummary: '"Completed task"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 50_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-5\nTask Description: Completed task`,
      }),
      JSON.stringify({
        step_index: 6,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: new Date(nowMs - 40_000).toISOString(),
        content: `Task id "${convId}/task-5" finished with result:\nCommand exited with code 0.`,
      }),
      // Task 7: failed task
      JSON.stringify({
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 30_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"exit 1"', toolSummary: '"Failed task"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 8,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 30_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-8\nTask Description: Failed task`,
      }),
      JSON.stringify({
        step_index: 9,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: new Date(nowMs - 20_000).toISOString(),
        content: `Task id "${convId}/task-8" finished with result:\nCommand exited with code 1.`,
      }),
      // Step 10/11: pending user approval
      JSON.stringify({
        step_index: 10,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 10_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"rm -rf build"', toolSummary: '"Needs approval"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 11,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 10_000).toISOString(),
        content: "Waiting for user approval",
      }),
    ];

    await seedConversationScaffold(brainRoot, convId, {
      transcriptLines,
      taskLogs: {
        3: { content: "sleeping...\n", mtimeMs: nowMs - 60_000 },
        5: { content: "done\n", mtimeMs: nowMs - 40_000 },
        8: { content: "boom\n", mtimeMs: nowMs - 20_000 },
      },
      undeliveredFiles: ["deadbeef-0000-4000-8000-000000000099"],
    });

    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${JSON.stringify({
        schemaVersion: 1,
        ts: new Date(nowMs - 10_000).toISOString(),
        hookEventName: "PreToolUse",
        conversationId: convId,
        stepIdx: 11,
        decision: "ask",
      })}\n`,
      "utf8",
    );

    const { client } = await createConnectedPhase3Server({
      brainRoot,
      dataDir,
      platform: "linux",
      nowFn: () => nowMs,
    });

    const res = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(res.isError).not.toBe(true);
    expect(isTelemetrySnapshot(res.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res.structuredContent)) {
      return;
    }

    const snapshot = res.structuredContent;
    expect(snapshot.conversationStatus.mode).toBe("fs_only");
    expect(snapshot.summary.probeMode).toBe("noop_fallback");
    expect(snapshot.summary.healthCounts?.SUSPECTED_DEADLOCK).toBe(0);
    expect(snapshot.summary.healthCounts?.ZOMBIE_STALE).toBe(0);

    const silentTask = snapshot.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    expect(silentTask?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(silentTask?.health?.probeMode).toBe("noop_fallback");
    expect(silentTask?.health?.wakeupNeeded).toBe(true);
    expect(silentTask?.health?.wakeupReason).toBe("undelivered_messages");

    const doneTask = snapshot.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    expect(doneTask?.health?.healthState).toBe("DONE");
    expect(doneTask?.health?.wakeupNeeded).toBe(true);
    expect(doneTask?.health?.wakeupReason).toBe("undelivered_messages");

    const failedTask = snapshot.tasks.find((t) => t.taskKey === `${convId}/task-8`);
    expect(failedTask?.health?.healthState).toBe("FAILED");
    expect(failedTask?.health?.wakeupNeeded).toBe(true);
    expect(failedTask?.health?.wakeupReason).toBe("undelivered_messages");

    const approvalTask = snapshot.tasks.find((t) => t.taskKey === `${convId}/task-11`);
    expect(approvalTask?.health?.healthState).toBe("NEEDS_APPROVAL");
    expect(approvalTask?.health?.rootCause).toBe("APPROVAL_GATE");

    const healthSnapRaw = await fs.readFile(path.join(dataDir, HEALTH_SNAP_FILENAME), "utf8");
    expect(Buffer.byteLength(healthSnapRaw, "utf8")).toBeLessThan(32 * 1024);
    const healthSnap: unknown = JSON.parse(healthSnapRaw);
    expect(isHealthSnapshot(healthSnap)).toBe(true);
    if (isHealthSnapshot(healthSnap)) {
      expect(healthSnap.probeMode).toBe("noop_fallback");
      expect(healthSnap.healthCounts?.SUSPECTED_DEADLOCK).toBe(0);
      expect(healthSnap.healthCounts?.ZOMBIE_STALE).toBe(0);
      expect(healthSnap.healthCounts?.NEEDS_APPROVAL).toBe(1);
      expect(healthSnap.unreadAlerts?.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("preserves parent shell PID across 3-poll Stage 2 orphan progression and converges to SUSPECTED_DEADLOCK + NetTCP port (DEF-03-01)", async () => {
    const brainRoot = await makeTempDir("agy-p3-def0301-brain-");
    const dataDir = await makeTempDir("agy-p3-def0301-data-");
    const convId = "55555555-5555-4555-8555-555555555555";
    const baseNowMs = Date.now();
    let virtualNowMs = baseNowMs;
    vi.spyOn(Date, "now").mockImplementation(() => virtualNowMs);

    const transcriptLines = [
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseNowMs - 16_500).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"powershell.exe -NoProfile -Command \\"& \'launch.ps1\'\\""',
              toolSummary: '"Launch detached worker"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(baseNowMs - 16_500).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: Launch detached worker`,
      }),
    ];

    await seedConversationScaffold(brainRoot, convId, {
      transcriptLines,
      taskLogs: {
        3: { content: "booting worker...\n", mtimeMs: baseNowMs - 16_000 },
      },
    });

    const lsHostProc: RawCimFixtureRow = {
      ProcessId: 37156,
      ParentProcessId: 26272,
      Name: "language_server.exe",
      CommandLine: "C:\\Program Files\\antigravity\\language_server.exe --standalone",
      CreationDateIso: new Date(baseNowMs - 1_000_000).toISOString(),
      KernelModeTime: "1000",
      UserModeTime: "1000",
      ReadTransferCount: "0",
      WriteTransferCount: "0",
      OtherTransferCount: "0",
      OtherOperationCount: "0",
    };

    const parentShellProc: RawCimFixtureRow = {
      ProcessId: 48892,
      ParentProcessId: 37156,
      Name: "powershell.exe",
      CommandLine: "powershell.exe -NoProfile -Command \"& 'launch.ps1'\"",
      CreationDateIso: new Date(baseNowMs - 16_400).toISOString(),
      KernelModeTime: "500000",
      UserModeTime: "500000",
      ReadTransferCount: "1024",
      WriteTransferCount: "0",
      OtherTransferCount: "64",
      OtherOperationCount: "12",
    };

    // Orphan grandchild has NO command token overlap with launch.ps1, relying strictly on previousRootPid === 48892.
    const buildOrphanGrandchild = (cpu100ns: string): RawCimFixtureRow => ({
      ProcessId: 53236,
      ParentProcessId: 48892,
      Name: "node.exe",
      CommandLine: "node.exe detached-worker.js",
      CreationDateIso: new Date(baseNowMs - 15_900).toISOString(),
      KernelModeTime: cpu100ns,
      UserModeTime: "468750",
      ReadTransferCount: "0",
      WriteTransferCount: "0",
      OtherTransferCount: "636",
      OtherOperationCount: "168",
    });

    let cimCallCount = 0;
    let portCallCount = 0;
    const execFileMock = vi.fn(async (_file: string, args: readonly string[]) => {
      const script = args[args.length - 1] ?? "";
      if (script.includes("Get-NetTCPConnection")) {
        portCallCount += 1;
        return {
          stdout: JSON.stringify([
            {
              LocalAddress: "127.0.0.1",
              LocalPort: 3765,
              OwningProcess: 53236,
              State: "Listen",
            },
          ]),
          stderr: "",
        };
      }
      cimCallCount += 1;
      if (cimCallCount === 1) {
        return {
          stdout: JSON.stringify([lsHostProc, parentShellProc, buildOrphanGrandchild("312500")]),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify([lsHostProc, buildOrphanGrandchild("412500")]),
        stderr: "",
      };
    });

    const probe = new Win32ProcessProbe({
      execFileFn: execFileMock,
      nowFn: () => virtualNowMs,
      cooldownMs: 5_000,
      portCooldownMs: 20_000,
    });

    const { client } = await createConnectedPhase3Server({
      brainRoot,
      dataDir,
      osProbe: probe,
      selfPid: 999_993,
      nowFn: () => virtualNowMs,
    });

    // Poll 1 (T=16s): parent shell 48892 alive -> SILENT_COMPUTING (high)
    const res1 = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(isTelemetrySnapshot(res1.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res1.structuredContent)) {
      return;
    }
    const t1 = res1.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    expect(t1?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(t1?.health?.probeConfidence).toBe("high");
    expect(t1?.health?.processTree?.rootPid).toBe(48892);
    expect(t1?.health?.processTree?.descendantPids).toEqual([53236]);
    expect(portCallCount).toBe(0);

    // Poll 2 (T=22s): parent shell exited, orphan 53236 alive -> SILENT_COMPUTING (medium), parent link 48892 preserved
    virtualNowMs = baseNowMs + 6_000;
    const res2 = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(isTelemetrySnapshot(res2.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res2.structuredContent)) {
      return;
    }
    const t2 = res2.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    expect(t2?.health?.healthState).toBe("SILENT_COMPUTING");
    expect(t2?.health?.probeConfidence).toBe("medium");
    expect(t2?.health?.processTree?.hasOrphanGrandchild).toBe(true);
    expect(t2?.health?.processTree?.orphanPids).toEqual([53236]);
    expect(portCallCount).toBe(0);

    // Poll 3 (T=35s >= deadlockConfirmMs): orphan 53236 still alive -> SUSPECTED_DEADLOCK + GRANDCHILD_HANDLE_LEAK + :3765
    virtualNowMs = baseNowMs + 19_000;
    const res3 = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(isTelemetrySnapshot(res3.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res3.structuredContent)) {
      return;
    }
    const t3 = res3.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    expect(t3?.health?.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(t3?.health?.rootCause).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(t3?.health?.probeConfidence).toBe("medium");
    expect(t3?.health?.processTree?.hasOrphanGrandchild).toBe(true);
    expect(t3?.health?.processTree?.orphanPids).toEqual([53236]);
    expect(t3?.health?.listeningPorts).toEqual([
      {
        localAddress: "127.0.0.1",
        localPort: 3765,
        owningProcess: 53236,
        state: "Listen",
      },
    ]);
    expect(portCallCount).toBe(1);
    expect(cimCallCount).toBe(3);
  });

  it("skips CIM OS probing when a silent task is already pending approval via Hook-only ask/force_ask events", async () => {
    const brainRoot = await makeTempDir("agy-p3-hook-ask-brain-");
    const dataDir = await makeTempDir("agy-p3-hook-ask-data-");
    const convId = "66666666-6666-4666-8666-666666666666";
    const nowMs = Date.now();

    const transcriptLines = [
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 45_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"deploy --prod"', toolSummary: '"Deploy prod"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 45_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-3\nTask Description: Deploy prod`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(nowMs - 40_000).toISOString(),
        tool_calls: [
          {
            name: "run_command",
            args: { CommandLine: '"drop-staging-db"', toolSummary: '"Drop staging DB"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        source: "SYSTEM",
        type: "GENERIC",
        status: "RUNNING",
        created_at: new Date(nowMs - 40_000).toISOString(),
        content: `Tool is running as a background task with task id: ${convId}/task-5\nTask Description: Drop staging DB`,
      }),
    ];

    await seedConversationScaffold(brainRoot, convId, {
      transcriptLines,
      taskLogs: {
        3: { content: "preparing...\n", mtimeMs: nowMs - 45_000 },
        5: { content: "waiting...\n", mtimeMs: nowMs - 40_000 },
      },
    });

    await fs.writeFile(
      path.join(dataDir, EVENTS_LOG_FILENAME),
      `${[
        JSON.stringify({
          schemaVersion: 1,
          ts: new Date(nowMs - 45_000).toISOString(),
          hookEventName: "PreToolUse",
          conversationId: convId,
          stepIdx: 3,
          decision: "ask",
        }),
        JSON.stringify({
          schemaVersion: 1,
          ts: new Date(nowMs - 40_000).toISOString(),
          hookEventName: "PreToolUse",
          conversationId: convId,
          stepIdx: 5,
          decision: "force_ask",
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const listProcesses = vi.fn(async (): Promise<OsProcessSnapshot> => {
      throw new Error("listProcesses should be skipped for Hook-only ask/force_ask tasks");
    });
    const listListeningPorts = vi.fn(async (): Promise<ListeningPortInfo[]> => []);

    const { client } = await createConnectedPhase3Server({
      brainRoot,
      dataDir,
      osProbe: {
        mode: "win32_cim",
        supported: true,
        listProcesses,
        listListeningPorts,
      },
      nowFn: () => nowMs,
    });

    const res = await client.callTool({
      name: MCP_TOOL_NAMES.LIST_TASKS,
      arguments: { surface: "aux_pane" },
    });
    expect(res.isError).not.toBe(true);
    expect(isTelemetrySnapshot(res.structuredContent)).toBe(true);
    if (!isTelemetrySnapshot(res.structuredContent)) {
      return;
    }

    expect(listProcesses).toHaveBeenCalledTimes(0);
    expect(listListeningPorts).toHaveBeenCalledTimes(0);

    const taskAsk = res.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-3`);
    const taskForceAsk = res.structuredContent.tasks.find((t) => t.taskKey === `${convId}/task-5`);
    expect(taskAsk?.health?.healthState).toBe("NEEDS_APPROVAL");
    expect(taskAsk?.health?.rootCause).toBe("APPROVAL_GATE");
    expect(taskForceAsk?.health?.healthState).toBe("NEEDS_APPROVAL");
    expect(taskForceAsk?.health?.rootCause).toBe("APPROVAL_GATE");
  });
});

describe("OsProbeCoordinator WSL2 guest probe dispatch (Phase 12)", () => {
  function makeWslTask(
    taskKey: string,
    stepIndex: number,
    commandLine: string,
    quietDurationMs: number,
    startedAtIso: string,
  ): TelemetryTask {
    return {
      taskKey,
      conversationId: "conv-wsl",
      taskStepIndex: stepIndex,
      taskKind: "shell",
      title: commandLine,
      commandLine,
      startedAt: startedAtIso,
      status: "silent",
      logExists: true,
      logBytes: 128,
      quietDurationMs,
      recentBytesPerSec: 0,
      undeliveredCount: 0,
      dualSource: {
        fsStatus: "silent",
        hasDiscrepancy: false,
      },
    };
  }

  function makeMinimalSnapshot(tasks: TelemetryTask[], generatedAtIso: string): TelemetrySnapshot {
    return {
      schemaVersion: 1,
      generatedAt: generatedAtIso,
      windowHours: 24,
      maxSessions: 20,
      conversationStatus: {
        mode: "fs_only",
        lastAttemptAt: generatedAtIso,
      },
      summary: {
        activeSessionCount: 1,
        totalTaskCount: tasks.length,
        runningTaskCount: 0,
        silentTaskCount: tasks.length,
        discrepancyCount: 0,
        undeliveredCount: 0,
      },
      sessions: [
        {
          conversationId: "conv-wsl",
          title: "WSL session",
          lastActivityAt: generatedAtIso,
          undeliveredCount: 0,
          tasks,
          subagents: [],
        },
      ],
      tasks,
    };
  }

  it("skips wslGuestProbe at deadlockConfirmMs - 1 and shares a single sampleDistro call per distro at deadlockConfirmMs", async () => {
    const nowMs = Date.parse("2026-12-24T10:00:00.000Z");
    const startedAtIso1 = new Date(nowMs - 60_000).toISOString();
    const startedAtIso2 = new Date(nowMs - 45_000).toISOString();
    const deadlockConfirmMs = 30_000;

    const procSnapshot: OsProcessSnapshot = {
      capturedAt: new Date(nowMs).toISOString(),
      capturedAtMs: nowMs,
      fromCache: false,
      mode: "win32_cim",
      supported: true,
      processes: [
        {
          pid: 1000,
          parentPid: 4,
          name: "language_server.exe",
          commandLine: "language_server.exe --standalone --override_ide_name antigravity",
          creationDateIso: new Date(nowMs - 600_000).toISOString(),
          creationTimeMs: nowMs - 600_000,
          kernelModeTime100ns: 1000n,
          userModeTime100ns: 1000n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 1001,
          parentPid: 1000,
          name: "node.exe",
          commandLine: "node.exe dist/server.mjs",
          creationDateIso: new Date(nowMs - 590_000).toISOString(),
          creationTimeMs: nowMs - 590_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 5001,
          parentPid: 1000,
          name: "powershell.exe",
          commandLine: "powershell.exe -Command wsl.exe -d Ubuntu -- python3 alpha.py",
          creationDateIso: startedAtIso1,
          creationTimeMs: nowMs - 60_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 5101,
          parentPid: 5001,
          name: "wsl.exe",
          commandLine: "wsl.exe -d Ubuntu -- python3 alpha.py",
          creationDateIso: startedAtIso1,
          creationTimeMs: nowMs - 60_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 5002,
          parentPid: 1000,
          name: "powershell.exe",
          commandLine: "powershell.exe -Command wsl.exe -d ubuntu -- python3 beta.py",
          creationDateIso: startedAtIso2,
          creationTimeMs: nowMs - 45_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 5102,
          parentPid: 5002,
          name: "wsl.exe",
          commandLine: "wsl.exe -d ubuntu -- python3 beta.py",
          creationDateIso: startedAtIso2,
          creationTimeMs: nowMs - 45_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
      ],
    };

    const guestSnapshot: WslGuestSnapshot = {
      distro: "Ubuntu",
      capturedAtMs: nowMs,
      fromCache: false,
      probeStatus: "ok",
      establishedTcpInodes: new Set<string>(),
      totalEstablishedTcpCount: 0,
      processes: [
        {
          pid: 201,
          ppid: 1,
          comm: "python3",
          state: "S",
          utimeTicks: 50n,
          stimeTicks: 10n,
          wchan: "n_tty_read",
          stdinKind: "tty",
          socketInodes: [],
          cmdline: "python3 alpha.py",
        },
        {
          pid: 202,
          ppid: 1,
          comm: "python3",
          state: "S",
          utimeTicks: 50n,
          stimeTicks: 10n,
          wchan: "pipe_read",
          stdinKind: "pipe",
          socketInodes: [],
          cmdline: "python3 beta.py",
        },
      ],
    };

    const sampleDistro = vi.fn(async () => guestSnapshot);
    const wslGuestProbe: IWslGuestProbe = {
      supported: true,
      sampleDistro,
    };
    const osProbe: IOsProcessProbe = {
      mode: "win32_cim",
      supported: true,
      listProcesses: vi.fn(async () => procSnapshot),
      listListeningPorts: vi.fn(async () => []),
    };

    const coordinator = new OsProbeCoordinator({
      osProbe,
      wslGuestProbe,
      selfPid: 1001,
      nowFn: () => nowMs,
    });

    const prefs: UiPrefs = {
      schemaVersion: 1,
      ...DEFAULT_UI_PREFS,
      deadlockConfirmMs,
      updatedAt: new Date(nowMs).toISOString(),
    };

    // Boundary 1: deadlockConfirmMs - 1 -> MUST skip wslGuestProbe
    const belowBoundary = makeMinimalSnapshot(
      [
        makeWslTask(
          "conv-wsl/task-1",
          1,
          "wsl.exe -d Ubuntu -- python3 alpha.py",
          deadlockConfirmMs - 1,
          startedAtIso1,
        ),
        makeWslTask(
          "conv-wsl/task-2",
          2,
          "wsl.exe -d ubuntu -- python3 beta.py",
          deadlockConfirmMs - 1,
          startedAtIso2,
        ),
      ],
      new Date(nowMs).toISOString(),
    );
    await coordinator.diagnoseSnapshot({
      snapshot: belowBoundary,
      hookEvents: [],
      uiPrefs: prefs,
      nowMs,
    });
    expect(sampleDistro).toHaveBeenCalledTimes(0);

    // Boundary 2: exactly deadlockConfirmMs with case-insensitive same distro -> single-flight 1 call
    const atBoundary = makeMinimalSnapshot(
      [
        makeWslTask(
          "conv-wsl/task-1",
          1,
          "wsl.exe -d Ubuntu -- python3 alpha.py",
          deadlockConfirmMs,
          startedAtIso1,
        ),
        makeWslTask(
          "conv-wsl/task-2",
          2,
          "wsl.exe -d ubuntu -- python3 beta.py",
          deadlockConfirmMs,
          startedAtIso2,
        ),
      ],
      new Date(nowMs).toISOString(),
    );
    const out = await coordinator.diagnoseSnapshot({
      snapshot: atBoundary,
      hookEvents: [],
      uiPrefs: prefs,
      nowMs,
    });
    expect(out.snapshot.tasks[0]?.health).toMatchObject({
      wslGuest: { probeStatus: "ok", leafPid: 201 },
    });
    expect(sampleDistro).toHaveBeenCalledTimes(1);
    expect(sampleDistro).toHaveBeenCalledWith("Ubuntu");
    expect(out.snapshot.tasks[1]?.health).toMatchObject({
      wslGuest: { probeStatus: "ok", leafPid: 202 },
    });
  });

  it("WR-04: falls back to task.commandLine instead of wslhost.exe internal args or empty wsl.exe commandLine", async () => {
    const nowMs = Date.parse("2026-12-24T10:15:00.000Z");
    const startedAtIso = new Date(nowMs - 60_000).toISOString();

    const procSnapshot: OsProcessSnapshot = {
      capturedAt: new Date(nowMs).toISOString(),
      capturedAtMs: nowMs,
      fromCache: false,
      mode: "win32_cim",
      supported: true,
      processes: [
        {
          pid: 1000,
          parentPid: 4,
          name: "language_server.exe",
          commandLine: "language_server.exe --standalone --override_ide_name antigravity",
          creationDateIso: new Date(nowMs - 600_000).toISOString(),
          creationTimeMs: nowMs - 600_000,
          kernelModeTime100ns: 1000n,
          userModeTime100ns: 1000n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 1001,
          parentPid: 1000,
          name: "node.exe",
          commandLine: "node.exe dist/server.mjs",
          creationDateIso: new Date(nowMs - 590_000).toISOString(),
          creationTimeMs: nowMs - 590_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 6001,
          parentPid: 1000,
          name: "powershell.exe",
          commandLine: "powershell.exe -Command wsl.exe -d Ubuntu -- python3 host_fallback.py",
          creationDateIso: startedAtIso,
          creationTimeMs: nowMs - 60_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 6101,
          parentPid: 6001,
          name: "wsl.exe",
          commandLine: "   ",
          creationDateIso: startedAtIso,
          creationTimeMs: nowMs - 60_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
        {
          pid: 6102,
          parentPid: 6001,
          name: "wslhost.exe",
          commandLine: "wslhost.exe --vm-id {abc} --distro-id {def}",
          creationDateIso: startedAtIso,
          creationTimeMs: nowMs - 60_000,
          kernelModeTime100ns: 100n,
          userModeTime100ns: 100n,
          readTransferCount: 0n,
          writeTransferCount: 0n,
          otherTransferCount: 0n,
          otherOperationCount: 0n,
        },
      ],
    };

    const guestSnapshot: WslGuestSnapshot = {
      distro: "Ubuntu",
      capturedAtMs: nowMs,
      fromCache: false,
      probeStatus: "ok",
      establishedTcpInodes: new Set<string>(),
      totalEstablishedTcpCount: 0,
      processes: [
        {
          pid: 301,
          ppid: 1,
          comm: "python3",
          state: "S",
          utimeTicks: 20n,
          stimeTicks: 5n,
          wchan: "n_tty_read",
          stdinKind: "tty",
          socketInodes: [],
          cmdline: "python3 host_fallback.py",
        },
      ],
    };

    const sampleDistro = vi.fn(async () => guestSnapshot);
    const coordinator = new OsProbeCoordinator({
      osProbe: {
        mode: "win32_cim",
        supported: true,
        listProcesses: vi.fn(async () => procSnapshot),
        listListeningPorts: vi.fn(async () => []),
      },
      wslGuestProbe: { supported: true, sampleDistro },
      selfPid: 1001,
      nowFn: () => nowMs,
    });

    const out = await coordinator.diagnoseSnapshot({
      snapshot: makeMinimalSnapshot(
        [
          makeWslTask(
            "conv-wsl/task-fallback",
            1,
            "wsl.exe -d Ubuntu -- python3 host_fallback.py",
            45_000,
            startedAtIso,
          ),
        ],
        new Date(nowMs).toISOString(),
      ),
      hookEvents: [],
      uiPrefs: {
        schemaVersion: 1,
        ...DEFAULT_UI_PREFS,
        deadlockConfirmMs: 30_000,
        updatedAt: new Date(nowMs).toISOString(),
      },
      nowMs,
    });

    expect(sampleDistro).toHaveBeenCalledTimes(1);
    expect(sampleDistro).toHaveBeenCalledWith("Ubuntu");
    expect(out.snapshot.tasks[0]?.health?.wslGuest).toMatchObject({
      probeStatus: "ok",
      leafPid: 301,
      leafComm: "python3",
    });
  });
});
