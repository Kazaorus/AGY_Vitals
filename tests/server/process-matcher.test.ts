import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildExcludedPidSet,
  buildProcessTreeDigest,
  classifyOpaqueBoundary,
  matchTasksToProcesses,
  type ProcessMatchTaskInput,
  stripAntigravityPowerShellPreamble,
} from "../../src/server/diagnostics/process-matcher";
import {
  type BridgeEvent,
  isProcessTreeDigest,
  type OsProcessSample,
} from "../../src/shared/index";

const PROBE_FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/probe");

interface RawCimFixtureRow {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string | null;
  ExecutablePath: string | null;
  CreationDate?: string | null;
  CreationDateIso?: string | null;
  KernelModeTime: string;
  UserModeTime: string;
  ReadTransferCount: string;
  WriteTransferCount: string;
  OtherTransferCount: string;
  OtherOperationCount: string;
  WorkingSetSize?: number | null;
}

interface OrphanFixturePayload {
  metadata: {
    exitedParentShell: {
      ProcessId: number;
      ParentProcessId: number;
      launchedAt: string;
      exitedAt: string;
    };
  };
  snapshot1: RawCimFixtureRow[];
  snapshot2: RawCimFixtureRow[];
}

function parseFixtureCreationMs(row: RawCimFixtureRow): number | undefined {
  if (row.CreationDateIso) {
    const ms = Date.parse(row.CreationDateIso);
    if (Number.isFinite(ms)) {
      return ms;
    }
  }
  if (row.CreationDate) {
    const match = /\/Date\((\d+)\)\//.exec(row.CreationDate);
    if (match) {
      return Number(match[1]);
    }
  }
  return undefined;
}

function toOsProcessSamples(rows: readonly RawCimFixtureRow[]): OsProcessSample[] {
  return rows.map((row) => ({
    pid: row.ProcessId,
    parentPid: row.ParentProcessId,
    name: row.Name,
    ...(row.CommandLine !== null ? { commandLine: row.CommandLine } : {}),
    ...(row.ExecutablePath !== null ? { executablePath: row.ExecutablePath } : {}),
    ...(row.CreationDateIso ? { creationDateIso: row.CreationDateIso } : {}),
    ...(parseFixtureCreationMs(row) !== undefined
      ? { creationTimeMs: parseFixtureCreationMs(row) }
      : {}),
    kernelModeTime100ns: BigInt(row.KernelModeTime),
    userModeTime100ns: BigInt(row.UserModeTime),
    readTransferCount: BigInt(row.ReadTransferCount),
    writeTransferCount: BigInt(row.WriteTransferCount),
    otherTransferCount: BigInt(row.OtherTransferCount),
    otherOperationCount: BigInt(row.OtherOperationCount),
    ...(typeof row.WorkingSetSize === "number" ? { workingSetSizeBytes: row.WorkingSetSize } : {}),
  }));
}

function loadCimProcessesFixture(): OsProcessSample[] {
  const raw = fs.readFileSync(path.join(PROBE_FIXTURES_DIR, "win32-cim-processes.json"), "utf8");
  return toOsProcessSamples(JSON.parse(raw) as RawCimFixtureRow[]);
}

function loadOrphanFixture(): {
  metadata: OrphanFixturePayload["metadata"];
  snapshot1: OsProcessSample[];
  snapshot2: OsProcessSample[];
} {
  const raw = fs.readFileSync(
    path.join(PROBE_FIXTURES_DIR, "win32-orphan-grandchild.json"),
    "utf8",
  );
  const parsed = JSON.parse(raw) as OrphanFixturePayload;
  return {
    metadata: parsed.metadata,
    snapshot1: toOsProcessSamples(parsed.snapshot1),
    snapshot2: toOsProcessSamples(parsed.snapshot2),
  };
}

function makeSample(
  overrides: Partial<OsProcessSample> & { pid: number; parentPid: number },
): OsProcessSample {
  return {
    name: "node.exe",
    kernelModeTime100ns: 100n,
    userModeTime100ns: 200n,
    readTransferCount: 0n,
    writeTransferCount: 0n,
    otherTransferCount: 0n,
    otherOperationCount: 0n,
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<ProcessMatchTaskInput> & { taskCompositeId: string },
): ProcessMatchTaskInput {
  return {
    conversationId: "conv-1",
    taskStepIndex: 1,
    title: "Background task",
    ...overrides,
  };
}

describe("ProcessMatcher", () => {
  it("Test 1: hard-excludes selfPid, full ancestor chain, critical OS/host processes, and agy-vitals server instances (Spike B)", () => {
    const processes = loadCimProcessesFixture();
    const selfPid = 45740;

    const excluded = buildExcludedPidSet(processes, selfPid);
    expect(excluded.has(45740)).toBe(true);
    expect(excluded.has(37156)).toBe(true);
    expect(excluded.has(26272)).toBe(true);
    expect(excluded.has(8172)).toBe(true);
    expect(excluded.has(4)).toBe(true);

    // Deliberately try to match tasks pointing at self server and language_server.exe.
    const tasks: ProcessMatchTaskInput[] = [
      makeTask({
        taskCompositeId: "conv-1::task-self",
        title: "Self server trap",
        commandLine: "node C:/Users/dev/.gemini/config/plugins/agy-vitals/dist/server/index.mjs",
        startedAt: "2026-11-27T03:26:50.000Z",
      }),
      makeTask({
        taskCompositeId: "conv-1::task-ls",
        title: "Language server trap",
        commandLine: "language_server.exe --standalone --override_ide_name antigravity",
        startedAt: "2026-11-27T03:26:45.000Z",
      }),
      makeTask({
        taskCompositeId: "conv-1::task-system",
        title: "System PID 4 trap",
        commandLine: "System",
        startedAt: "2026-11-25T09:46:40.000Z",
      }),
    ];

    const matches = matchTasksToProcesses(tasks, processes, { selfPid });
    for (const task of tasks) {
      const result = matches.get(task.taskCompositeId);
      expect(result).toBeDefined();
      expect(result?.confidence).toBe("none");
      expect(result?.rootPid).toBeUndefined();
      expect(result?.descendantPids).toEqual([]);
      expect(result?.orphanPids).toEqual([]);
    }

    // Also verify cycle protection if a corrupted snapshot has a parent loop.
    const cyclicProcesses: OsProcessSample[] = [
      makeSample({ pid: 100, parentPid: 101, name: "worker.exe" }),
      makeSample({ pid: 101, parentPid: 100, name: "wrapper.exe" }),
    ];
    const cyclicExcluded = buildExcludedPidSet(cyclicProcesses, 100);
    expect(cyclicExcluded.has(100)).toBe(true);
    expect(cyclicExcluded.has(101)).toBe(true);
  });

  it("Test 2: matches Stage 1 surviving shell tree with preamble stripping, BFS BigInt counters, and null CommandLine safety", () => {
    const processes = loadCimProcessesFixture();

    const wrappedCmd =
      'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command "try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = $OutputEncoding } catch {}; npm test"';
    expect(stripAntigravityPowerShellPreamble(wrappedCmd)).toBe("npm test");
    expect(
      stripAntigravityPowerShellPreamble(
        'powershell.exe -NoProfile -Command "try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; node -e \\"console.log(1)\\""',
      ),
    ).toBe('node -e "console.log(1)"');
    expect(stripAntigravityPowerShellPreamble("node app.js")).toBe("node app.js");

    const tasks: ProcessMatchTaskInput[] = [
      makeTask({
        taskCompositeId: "conv-1::task-npm-test",
        title: "Run npm test",
        commandLine: "npm test",
        startedAt: "2026-11-27T07:56:41.000Z",
      }),
    ];

    const matches = matchTasksToProcesses(tasks, processes, { selfPid: 45740 });
    const match = matches.get("conv-1::task-npm-test");

    expect(match).toBeDefined();
    expect(match?.confidence).toBe("high");
    expect(match?.ambiguousTie).toBe(false);
    expect(match?.rootPid).toBe(43384);
    expect(match?.descendantPids).toEqual([53568]);
    expect(match?.hasOrphanGrandchild).toBe(false);
    expect(match?.dimensions).toEqual({
      ancestorOrOrphanChain: true,
      commandFingerprint: true,
      timeWindow: true,
      hookBoost: false,
    });

    // Root (43384: 625000 + 937500) + Child (53568: 312500 + 312500) = 2187500
    expect(match?.counters?.cpuTime100ns).toBe(625000n + 937500n + 312500n + 312500n);
    expect(match?.counters?.ioTransferBytes).toBe(124000n + 4096n + 31671n);
    expect(match?.counters?.otherTransferBytes).toBe(1200n + 636n);
    expect(match?.counters?.otherOperationCount).toBe(410n + 168n);
  });

  it("Test 3: grades 2/3 -> medium, 1/3 -> low, 0 -> none, and applies Hook BridgeEvent boost", () => {
    const baseTime = Date.parse("2026-11-27T08:00:00.000Z");
    const processes: OsProcessSample[] = [
      makeSample({
        pid: 1000,
        parentPid: 4,
        name: "nonhost-runner.exe",
        commandLine: "runner.exe",
        creationTimeMs: baseTime - 3_600_000,
      }),
      makeSample({
        pid: 2001,
        parentPid: 1000,
        name: "python.exe",
        commandLine: "python C:\\Users\\dev\\repo-alpha\\train.py --epochs 10",
        creationTimeMs: baseTime + 1_500,
        creationDateIso: new Date(baseTime + 1_500).toISOString(),
      }),
      makeSample({
        pid: 2002,
        parentPid: 1000,
        name: "node.exe",
        commandLine: "node unrelated-worker.js",
        creationTimeMs: baseTime + 2_000,
        creationDateIso: new Date(baseTime + 2_000).toISOString(),
      }),
      makeSample({
        pid: 37156,
        parentPid: 4,
        name: "language_server.exe",
        creationTimeMs: baseTime - 3_600_000,
      }),
      makeSample({
        pid: 2003,
        parentPid: 37156,
        name: "powershell.exe",
        commandLine: 'powershell.exe -Command "node C:\\work\\beta-app\\build.mjs"',
        creationTimeMs: baseTime + 3_000,
        creationDateIso: new Date(baseTime + 3_000).toISOString(),
      }),
    ];

    // Subcase A: 2/3 dimensions (commandFingerprint + timeWindow, non-host parent 1000) -> medium
    const mediumMatches = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-1::task-medium",
          commandLine: "python train.py --epochs 10",
          startedAt: new Date(baseTime).toISOString(),
        }),
      ],
      processes,
    );
    const medium = mediumMatches.get("conv-1::task-medium");
    expect(medium?.confidence).toBe("medium");
    expect(medium?.rootPid).toBe(2001);
    expect(medium?.dimensions.ancestorOrOrphanChain).toBe(false);
    expect(medium?.dimensions.commandFingerprint).toBe(true);
    expect(medium?.dimensions.timeWindow).toBe(true);

    // Subcase B: 1/3 dimensions (only timeWindow, different command, non-host parent) -> low
    const lowMatches = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-1::task-low",
          commandLine: "cargo build --release",
          startedAt: new Date(baseTime + 2_000).toISOString(),
        }),
      ],
      [processes[0], processes[2]],
    );
    const low = lowMatches.get("conv-1::task-low");
    expect(low?.confidence).toBe("low");
    expect(low?.dimensions.timeWindow).toBe(true);
    expect(low?.dimensions.commandFingerprint).toBe(false);
    expect(low?.dimensions.ancestorOrOrphanChain).toBe(false);

    // Subcase C: 0/3 dimensions (outside timeWindow, different command, non-host parent) -> none
    const noneMatches = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-1::task-none",
          commandLine: "cargo build --release",
          startedAt: new Date(baseTime + 120_000).toISOString(),
        }),
      ],
      [processes[0], processes[2]],
    );
    expect(noneMatches.get("conv-1::task-none")?.confidence).toBe("none");

    // Subcase D: Hook BridgeEvent boost (folded task commandLine rescued by hook commandPreview + cwd)
    const hookEvents: BridgeEvent[] = [
      {
        schemaVersion: 1,
        ts: new Date(baseTime + 2_900).toISOString(),
        hookEventName: "PreToolUse",
        conversationId: "conv-beta",
        stepIdx: 7,
        toolCallId: "tc-beta-7",
        toolName: "run_command",
        commandPreview: "node build.mjs",
        cwd: "C:\\work\\beta-app",
        decision: "allow",
      },
    ];

    const withoutHook = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-beta::task-7",
          conversationId: "conv-beta",
          taskStepIndex: 7,
          title: "Run beta build",
          startedAt: new Date(baseTime + 2_900).toISOString(),
        }),
      ],
      processes,
    ).get("conv-beta::task-7");

    const withHook = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-beta::task-7",
          conversationId: "conv-beta",
          taskStepIndex: 7,
          title: "Run beta build",
          hookToolCallId: "tc-beta-7",
          startedAt: new Date(baseTime + 2_900).toISOString(),
        }),
      ],
      processes,
      { hookEvents },
    ).get("conv-beta::task-7");

    expect(withoutHook?.confidence).toBe("medium");
    expect(withoutHook?.dimensions.hookBoost).toBe(false);

    expect(withHook?.confidence).toBe("high");
    expect(withHook?.rootPid).toBe(2003);
    expect(withHook?.dimensions.hookBoost).toBe(true);
    expect(withHook?.dimensions.commandFingerprint).toBe(true);
    expect((withHook?.score ?? 0) > (withoutHook?.score ?? 0)).toBe(true);
  });

  it("Test 4: detects Stage 2 dangling-parent orphan grandchild (cold-start & previousRootPid) and redacts ProcessTreeDigest", () => {
    const { metadata, snapshot1, snapshot2 } = loadOrphanFixture();

    // 4a: Cold-start discovery on win32-orphan-grandchild.json (parent 48892 exited)
    const coldMatches = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-orphan::task-1",
          title: "Spike C orphan test",
          commandLine: 'node -e "setTimeout(()=>{},25000)" __SPIKE_C_ORPHAN__',
          startedAt: metadata.exitedParentShell.launchedAt,
        }),
      ],
      snapshot1,
    );
    const coldMatch = coldMatches.get("conv-orphan::task-1");
    expect(coldMatch).toBeDefined();
    expect(coldMatch?.confidence).toBe("high");
    expect(coldMatch?.hasOrphanGrandchild).toBe(true);
    expect(coldMatch?.rootPid).toBe(53236);
    expect(coldMatch?.orphanPids).toEqual([53236]);
    expect(coldMatch?.descendantPids).toEqual([]);
    expect(coldMatch?.dimensions.ancestorOrOrphanChain).toBe(true);

    // 4b: previousRootPid direct hit even when task commandLine is folded/omitted + child BFS aggregation
    const orphanWithChild: OsProcessSample[] = [
      ...snapshot2,
      makeSample({
        pid: 60001,
        parentPid: 53236,
        name: "child-worker.exe",
        commandLine: "worker.exe --token Bearer secret123456",
        kernelModeTime100ns: 500n,
        userModeTime100ns: 1000n,
        readTransferCount: 256n,
        writeTransferCount: 128n,
        otherTransferCount: 64n,
        otherOperationCount: 5n,
      }),
    ];

    const directMatches = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-orphan::task-2",
          title: "Folded command task",
          previousRootPid: 48892,
          startedAt: metadata.exitedParentShell.launchedAt,
        }),
      ],
      orphanWithChild,
    );
    const directMatch = directMatches.get("conv-orphan::task-2");
    expect(directMatch?.hasOrphanGrandchild).toBe(true);
    expect(directMatch?.rootPid).toBe(53236);
    expect(directMatch?.orphanPids).toEqual([53236]);
    expect(directMatch?.descendantPids).toEqual([60001]);
    expect(directMatch?.confidence).toBe("medium");
    expect(directMatch?.counters?.cpuTime100ns).toBe(312500n + 468750n + 500n + 1000n);
    expect(directMatch?.counters?.otherOperationCount).toBe(168n + 5n);

    // 4c: buildProcessTreeDigest redacts Windows usernames and Bearer secrets (T-03-07)
    if (!coldMatch) {
      throw new Error("Expected coldMatch to be defined");
    }
    const sensitiveMatch = {
      ...coldMatch,
      rootCommandLineRedacted:
        'C:\\Users\\alice_dev\\nodejs\\node.exe --auth "Bearer secret123456" --secret MY_API_KEY=topsecret99',
    };
    const digest = buildProcessTreeDigest(sensitiveMatch, {
      cpuTime100ns: 123456n,
      ioTransferBytes: 4096n,
      otherTransferBytes: 512n,
      otherOperationCount: 45n,
    });
    expect(digest.rootCommandLineRedacted).toContain("\\Users\\<USER>\\");
    expect(digest.rootCommandLineRedacted).not.toContain("alice_dev");
    expect(digest.rootCommandLineRedacted).toContain("Bearer <REDACTED>");
    expect(digest.rootCommandLineRedacted).not.toContain("secret123456");
    expect(digest.rootCommandLineRedacted).toContain("MY_API_KEY=<REDACTED>");
    expect(digest.cpuDelta100ns).toBe("123456");
    expect(digest.otherOperationDelta).toBe("45");
    expect(isProcessTreeDigest(digest)).toBe(true);
  });

  it("Test 5: enforces global 1:1 exclusive assignment for staggered commands and downgrades simultaneous ties to low (D-08)", () => {
    const t0 = Date.parse("2026-11-27T09:00:00.000Z");
    const hostLs: OsProcessSample = makeSample({
      pid: 37156,
      parentPid: 4,
      name: "language_server.exe",
      creationTimeMs: t0 - 60_000,
    });

    // 5a: Two staggered identical `npm test` tasks (6s apart) -> cleanly attributed 1:1 with high confidence
    const staggeredProcesses: OsProcessSample[] = [
      hostLs,
      makeSample({
        pid: 61001,
        parentPid: 37156,
        name: "powershell.exe",
        commandLine:
          'powershell.exe -Command "try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; npm test"',
        creationTimeMs: t0,
        creationDateIso: new Date(t0).toISOString(),
      }),
      makeSample({
        pid: 61002,
        parentPid: 37156,
        name: "powershell.exe",
        commandLine:
          'powershell.exe -Command "try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; npm test"',
        creationTimeMs: t0 + 6_000,
        creationDateIso: new Date(t0 + 6_000).toISOString(),
      }),
    ];

    const staggeredTasks: ProcessMatchTaskInput[] = [
      makeTask({
        taskCompositeId: "conv-1::task-early",
        commandLine: "npm test",
        startedAt: new Date(t0 + 100).toISOString(),
      }),
      makeTask({
        taskCompositeId: "conv-1::task-late",
        commandLine: "npm test",
        startedAt: new Date(t0 + 6_100).toISOString(),
      }),
    ];

    const staggeredMatches = matchTasksToProcesses(staggeredTasks, staggeredProcesses);
    const early = staggeredMatches.get("conv-1::task-early");
    const late = staggeredMatches.get("conv-1::task-late");

    expect(early?.rootPid).toBe(61001);
    expect(late?.rootPid).toBe(61002);
    expect(early?.confidence).toBe("high");
    expect(late?.confidence).toBe("high");
    expect(early?.ambiguousTie).toBe(false);
    expect(late?.ambiguousTie).toBe(false);

    // 5b: Two simultaneous identical `npm test` tasks (0ms apart) -> exclusive PIDs, both downgraded to low
    const simultaneousProcesses: OsProcessSample[] = [
      hostLs,
      makeSample({
        pid: 62001,
        parentPid: 37156,
        name: "powershell.exe",
        commandLine: 'powershell.exe -Command "try { $OutputEncoding = 1 } catch {}; npm test"',
        creationTimeMs: t0,
        creationDateIso: new Date(t0).toISOString(),
      }),
      makeSample({
        pid: 62002,
        parentPid: 37156,
        name: "powershell.exe",
        commandLine: 'powershell.exe -Command "try { $OutputEncoding = 1 } catch {}; npm test"',
        creationTimeMs: t0,
        creationDateIso: new Date(t0).toISOString(),
      }),
    ];

    const simultaneousTasks: ProcessMatchTaskInput[] = [
      makeTask({
        taskCompositeId: "conv-1::task-sim-a",
        commandLine: "npm test",
        startedAt: new Date(t0).toISOString(),
      }),
      makeTask({
        taskCompositeId: "conv-1::task-sim-b",
        commandLine: "npm test",
        startedAt: new Date(t0).toISOString(),
      }),
    ];

    const simMatches = matchTasksToProcesses(simultaneousTasks, simultaneousProcesses);
    const simA = simMatches.get("conv-1::task-sim-a");
    const simB = simMatches.get("conv-1::task-sim-b");

    expect(simA?.rootPid).toBeDefined();
    expect(simB?.rootPid).toBeDefined();
    expect(simA?.rootPid).not.toBe(simB?.rootPid);
    expect(new Set([simA?.rootPid, simB?.rootPid])).toEqual(new Set([62001, 62002]));
    expect(simA?.ambiguousTie).toBe(true);
    expect(simB?.ambiguousTie).toBe(true);
    expect(simA?.confidence).toBe("low");
    expect(simB?.confidence).toBe("low");
  });

  it("Test 6: classifies opaque proxy boundaries without lowering confidence and excludes WSL2 host processes (PREC-01, D-01)", () => {
    expect(classifyOpaqueBoundary([{ name: "wsl.exe" }])).toBe("wsl_vm");
    expect(classifyOpaqueBoundary([{ name: "WSLHost.exe" }])).toBe("wsl_vm");
    expect(classifyOpaqueBoundary([{ name: "ssh.exe" }])).toBe("remote_ssh");
    expect(classifyOpaqueBoundary([{ name: "plink.exe" }])).toBe("remote_ssh");
    expect(classifyOpaqueBoundary([{ name: "docker.exe" }])).toBe("container_proxy");
    expect(classifyOpaqueBoundary([{ name: "podman.exe" }])).toBe("container_proxy");
    expect(classifyOpaqueBoundary([{ name: "kubectl.exe" }])).toBe("container_proxy");
    expect(classifyOpaqueBoundary([{ name: "adb.exe" }])).toBe("container_proxy");
    expect(classifyOpaqueBoundary([{ name: "node.exe" }], "node app.js")).toBe("none");

    // Fallback to leading command tokens when process list is empty
    expect(classifyOpaqueBoundary([], "wsl -d Ubuntu -- bash -lc 'npm test'")).toBe("wsl_vm");
    expect(classifyOpaqueBoundary([], "ssh user@host 'ls -la'")).toBe("remote_ssh");
    expect(classifyOpaqueBoundary([], "plink -ssh user@host uptime")).toBe("remote_ssh");
    expect(classifyOpaqueBoundary([], "docker exec -it app sh")).toBe("container_proxy");

    // Precedence: wsl_vm > remote_ssh > container_proxy
    expect(classifyOpaqueBoundary([{ name: "docker.exe" }, { name: "wsl.exe" }])).toBe("wsl_vm");
    expect(classifyOpaqueBoundary([{ name: "docker.exe" }, { name: "ssh.exe" }])).toBe(
      "remote_ssh",
    );

    const t0 = Date.parse("2026-11-27T10:00:00.000Z");
    const processes: OsProcessSample[] = [
      makeSample({
        pid: 37156,
        parentPid: 4,
        name: "language_server.exe",
        creationTimeMs: t0 - 60_000,
      }),
      makeSample({
        pid: 70001,
        parentPid: 4,
        name: "vmmem",
        commandLine: "vmmem",
        creationTimeMs: t0,
      }),
      makeSample({
        pid: 70002,
        parentPid: 4,
        name: "vmmemWSL",
        commandLine: "vmmemWSL",
        creationTimeMs: t0,
      }),
      makeSample({
        pid: 70003,
        parentPid: 4,
        name: "wslservice.exe",
        commandLine: "wslservice.exe",
        creationTimeMs: t0,
      }),
      makeSample({
        pid: 71001,
        parentPid: 37156,
        name: "wsl.exe",
        commandLine: "wsl.exe -d Ubuntu -- pytest tests/",
        creationTimeMs: t0,
        creationDateIso: new Date(t0).toISOString(),
      }),
    ];

    const excluded = buildExcludedPidSet(processes, 45740);
    expect(excluded.has(70001)).toBe(true);
    expect(excluded.has(70002)).toBe(true);
    expect(excluded.has(70003)).toBe(true);

    const matches = matchTasksToProcesses(
      [
        makeTask({
          taskCompositeId: "conv-wsl::task-1",
          commandLine: "wsl.exe -d Ubuntu -- pytest tests/",
          startedAt: new Date(t0).toISOString(),
        }),
        makeTask({
          taskCompositeId: "conv-wsl::task-vmmem",
          commandLine: "vmmemWSL",
          startedAt: new Date(t0).toISOString(),
        }),
      ],
      processes,
    );

    const wslMatch = matches.get("conv-wsl::task-1");
    expect(wslMatch?.rootPid).toBe(71001);
    expect(wslMatch?.boundaryKind).toBe("wsl_vm");
    // probeConfidence remains decoupled from boundaryKind
    expect(wslMatch?.confidence).toBe("high");

    const vmmemMatch = matches.get("conv-wsl::task-vmmem");
    expect(vmmemMatch?.confidence).toBe("none");
    expect(vmmemMatch?.rootPid).toBeUndefined();
  });
});
