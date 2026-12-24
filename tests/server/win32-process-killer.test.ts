import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWin32PreKillVerifyScript,
  createProcessKiller,
  type ExecFileRunner,
  FallbackNoopProcessKiller,
  isCriticalOrHostProcessName,
  parseWin32PreKillVerifyOutput,
  RescueAuditLog,
  Win32ProcessKiller,
} from "../../src/server/rescue/index";
import {
  isRescueKillTreeResult,
  RESCUE_AUDIT_FILENAME,
  type RescueAuditEntry,
  type TelemetryTask,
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

function makeEligibleTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1/task-9",
    conversationId: "conv-1",
    taskStepIndex: 9,
    title: "Stuck dev server",
    commandLine: "node C:\\Users\\John Doe\\app\\server.js API_KEY=secret123",
    status: "silent",
    logExists: true,
    logBytes: 2048,
    quietDurationMs: 60_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      processTree: {
        rootPid: 4000,
        rootName: "node.exe",
        rootCreationDateIso: "2026-11-28T10:00:00.000Z",
        pidCreationDates: {
          "4000": "2026-11-28T10:00:00.000Z",
          "4002": "2026-11-28T10:00:02.000Z",
        },
        rootCommandLineRedacted: "node C:\\Users\\<USER>\\app\\server.js API_KEY=<REDACTED>",
        descendantPids: [4001],
        orphanPids: [4002],
        totalProcessCount: 3,
        hasOrphanGrandchild: true,
      },
      listeningPorts: [],
      consecutiveZeroGrowth: 3,
      evaluatedAt: "2026-11-28T10:01:00.000Z",
    },
    ...overrides,
  };
}

function makeExitError(code: number, stderr = ""): Error & { code: number; stderr: string } {
  const err = new Error(`Command exited with code ${code}`) as Error & {
    code: number;
    stderr: string;
  };
  err.code = code;
  err.stderr = stderr;
  return err;
}

describe("Win32ProcessKiller five-guard security engine", () => {
  it("generates valid PowerShell 5.1 single-shot CIM preflight script without inline hashtable if-expressions", () => {
    const script = buildWin32PreKillVerifyScript([4000, 4002], 9000);
    expect(script).toContain("$OutputEncoding = [System.Text.Encoding]::UTF8");
    expect(script).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");
    expect(script).toContain(
      "Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate",
    );
    expect(script).toContain("$iso = $null");
    expect(script).not.toContain("&&");
    expect(script).toContain(
      "ConvertTo-Json -InputObject @{ targets=@($targets); ancestors=@($ancestors); descendants=@($descendants) } -Compress -Depth 4",
    );

    // Single-object normalization works cleanly
    const parsed = parseWin32PreKillVerifyOutput(
      JSON.stringify({
        targets: {
          ProcessId: 4000,
          ParentProcessId: 100,
          Name: "node.exe",
          CreationDateIso: "2026-11-28T10:00:00.000Z",
        },
        ancestors: { ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" },
        descendants: { ProcessId: 4001, ParentProcessId: 4000, Name: "conhost.exe" },
      }),
    );
    expect(parsed.targets).toHaveLength(1);
    expect(parsed.ancestors).toHaveLength(1);
    expect(parsed.descendants).toHaveLength(1);
  });

  it("never blacklists conhost.exe while blocking core Windows system and Antigravity host binaries", () => {
    expect(isCriticalOrHostProcessName("conhost.exe")).toBe(false);
    expect(isCriticalOrHostProcessName("CONHOST.EXE")).toBe(false);
    expect(isCriticalOrHostProcessName("node.exe")).toBe(false);

    for (const critical of [
      "System",
      "smss.exe",
      "csrss.exe",
      "lsass.exe",
      "svchost.exe",
      "explorer.exe",
      "Antigravity.exe",
      "language_server_windows_x64.exe",
      "agy.exe",
      "code.exe",
      "vmmem",
      "vmmemWSL",
      "wslservice.exe",
    ]) {
      expect(isCriticalOrHostProcessName(critical), critical).toBe(true);
    }
  });

  it("kills multi-orphan trees with conhost.exe descendants and handles GBK garbled stderr exit code 128 idempotently", async () => {
    const dataDir = await makeTempDir("agy-vitals-killer-ok-");
    const calls: Array<{ file: string; args: readonly string[] }> = [];

    const runner: ExecFileRunner = async (file, args) => {
      calls.push({ file, args });
      if (file === "powershell.exe") {
        return {
          stdout: JSON.stringify({
            targets: [
              {
                ProcessId: 4000,
                ParentProcessId: 1200,
                Name: "node.exe",
                CreationDateIso: "2026-11-28T10:00:00.250Z",
              },
              {
                ProcessId: 4002,
                ParentProcessId: 1200,
                Name: "python.exe",
                CreationDateIso: "2026-11-28T10:00:02.000Z",
              },
            ],
            ancestors: [
              { ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" },
              { ProcessId: 8000, ParentProcessId: 7000, Name: "language_server_windows_x64.exe" },
            ],
            descendants: [
              { ProcessId: 4001, ParentProcessId: 4000, Name: "conhost.exe" },
              { ProcessId: 4003, ParentProcessId: 4002, Name: "conhost.exe" },
            ],
          }),
          stderr: "",
        };
      }
      if (file === "taskkill.exe" && args.includes("4002")) {
        // Simulate Chinese Windows GBK garbled stderr with numeric exit code 128
        throw makeExitError(128, '\uFFFD\uFFFD\uFFFD\uFFFD: û\uFFFD\uFFFD\uFFFDҵ\uFFFD "4002"\r\n');
      }
      return { stdout: "", stderr: "" };
    };

    const killer = new Win32ProcessKiller({
      dataDir,
      selfPid: 9000,
      execFileRunner: runner,
      nowFn: () => Date.parse("2026-11-28T10:02:00.000Z"),
    });

    const result = await killer.killTree({
      request: {
        taskKey: "conv-1/task-9",
        conversationId: "conv-1",
        targetPids: [4000, 4002],
      },
      task: makeEligibleTask(),
    });

    expect(isRescueKillTreeResult(result)).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.status).toBe("killed");
    expect(result.auditLogged).toBe(true);
    expect(result.pidResults).toEqual([
      {
        pid: 4000,
        name: "node.exe",
        status: "killed",
        exitCode: 0,
        detail: "Process tree terminated via taskkill /T /F",
      },
      {
        pid: 4002,
        name: "python.exe",
        status: "already_exited",
        exitCode: 128,
        detail: "Process tree already exited (taskkill exit code 128)",
      },
    ]);

    expect(calls[1]).toEqual({ file: "taskkill.exe", args: ["/PID", "4000", "/T", "/F"] });
    expect(calls[2]).toEqual({ file: "taskkill.exe", args: ["/PID", "4002", "/T", "/F"] });

    // Guard 5: Verify redacted audit log written with zero leaked usernames/secrets/garbled stderr
    const auditRaw = await fs.readFile(path.join(dataDir, RESCUE_AUDIT_FILENAME), "utf8");
    expect(auditRaw).not.toContain("John Doe");
    expect(auditRaw).not.toContain("secret123");
    expect(auditRaw).not.toContain("\uFFFD");
    const entry = JSON.parse(auditRaw.trim()) as RescueAuditEntry;
    expect(entry.status).toBe("killed");
    expect(entry.targetPids).toEqual([4000, 4002]);
  });

  it("enforces Guard 1 (ancestor, critical process, /T descendant blocklist), Guard 2 (D-01 eligibility & ownership), and Guard 3 (TOCTOU CreationDate)", async () => {
    const dataDir = await makeTempDir("agy-vitals-killer-guards-");
    let taskkillCalls = 0;

    const makeRunner =
      (cimPayload: unknown): ExecFileRunner =>
      async (file) => {
        if (file === "powershell.exe") {
          return { stdout: JSON.stringify(cimPayload), stderr: "" };
        }
        taskkillCalls += 1;
        return { stdout: "", stderr: "" };
      };

    // Guard 2: Missing task
    const killerMissing = new Win32ProcessKiller({
      dataDir,
      selfPid: 9000,
      execFileRunner: makeRunner({}),
    });
    const resMissing = await killerMissing.killTree({
      request: { taskKey: "conv-1/missing", conversationId: "conv-1", targetPids: [4000] },
      task: undefined,
    });
    expect(resMissing.ok).toBe(false);
    expect(resMissing.guardCode).toBe("GUARD_TASK_NOT_FOUND");

    // Guard 2: Ineligible state (NEEDS_APPROVAL) & low confidence
    const baseTask = makeEligibleTask();
    const baseHealth = baseTask.health;
    if (!baseHealth) {
      throw new Error("Expected baseHealth to be defined");
    }
    const resApproval = await killerMissing.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask({
        health: {
          ...baseHealth,
          healthState: "NEEDS_APPROVAL",
        },
      }),
    });
    expect(resApproval.guardCode).toBe("GUARD_INELIGIBLE_STATE");

    const resLowConf = await killerMissing.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask({
        health: {
          ...baseHealth,
          probeConfidence: "low",
        },
      }),
    });
    expect(resLowConf.guardCode).toBe("GUARD_LOW_CONFIDENCE");

    // Guard 2: Forged PID not owned by task
    const resForged = await killerMissing.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [99999] },
      task: makeEligibleTask(),
    });
    expect(resForged.guardCode).toBe("GUARD_INVALID_PID");

    // Guard 1: Self PID / Ancestor PID
    const killerAncestor = new Win32ProcessKiller({
      dataDir,
      selfPid: 9000,
      execFileRunner: makeRunner({
        targets: [
          {
            ProcessId: 4000,
            ParentProcessId: 100,
            Name: "node.exe",
            CreationDateIso: "2026-11-28T10:00:00.000Z",
          },
        ],
        ancestors: [
          { ProcessId: 9000, ParentProcessId: 4000, Name: "node.exe" },
          { ProcessId: 4000, ParentProcessId: 100, Name: "node.exe" },
        ],
        descendants: [],
      }),
    });
    const resAnc = await killerAncestor.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask(),
    });
    expect(resAnc.guardCode).toBe("GUARD_SYSTEM_OR_ANCESTOR_PID");

    // Guard 1: `/T` descendant hits protected host process (Antigravity.exe)
    const killerDesc = new Win32ProcessKiller({
      dataDir,
      selfPid: 9000,
      execFileRunner: makeRunner({
        targets: [
          {
            ProcessId: 4000,
            ParentProcessId: 100,
            Name: "node.exe",
            CreationDateIso: "2026-11-28T10:00:00.000Z",
          },
        ],
        ancestors: [{ ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" }],
        descendants: [{ ProcessId: 4050, ParentProcessId: 4000, Name: "Antigravity.exe" }],
      }),
    });
    const resDesc = await killerDesc.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask(),
    });
    expect(resDesc.guardCode).toBe("GUARD_DESCENDANT_BLOCKLISTED");

    // Guard 1: Direct target and /T descendant blocklist for WSL2 VM/service processes (D-01)
    for (const wslName of ["vmmem", "vmmemWSL", "wslservice.exe"]) {
      const killerWslDirect = new Win32ProcessKiller({
        dataDir,
        selfPid: 9000,
        execFileRunner: makeRunner({
          targets: [
            {
              ProcessId: 4000,
              ParentProcessId: 100,
              Name: wslName,
              CreationDateIso: "2026-11-28T10:00:00.000Z",
            },
          ],
          ancestors: [{ ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" }],
          descendants: [],
        }),
      });
      const resWslDirect = await killerWslDirect.killTree({
        request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
        task: makeEligibleTask(),
      });
      expect(resWslDirect.ok, `direct ${wslName}`).toBe(false);
      expect(resWslDirect.guardCode, `direct ${wslName}`).toBe("GUARD_SYSTEM_OR_ANCESTOR_PID");

      const killerWslDesc = new Win32ProcessKiller({
        dataDir,
        selfPid: 9000,
        execFileRunner: makeRunner({
          targets: [
            {
              ProcessId: 4000,
              ParentProcessId: 100,
              Name: "wsl.exe",
              CreationDateIso: "2026-11-28T10:00:00.000Z",
            },
          ],
          ancestors: [{ ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" }],
          descendants: [{ ProcessId: 4060, ParentProcessId: 4000, Name: wslName }],
        }),
      });
      const resWslDesc = await killerWslDesc.killTree({
        request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
        task: makeEligibleTask(),
      });
      expect(resWslDesc.ok, `descendant ${wslName}`).toBe(false);
      expect(resWslDesc.guardCode, `descendant ${wslName}`).toBe("GUARD_DESCENDANT_BLOCKLISTED");
    }

    // Guard 3: CreationDate TOCTOU mismatch (PID recycled 2 minutes later)
    const killerToctou = new Win32ProcessKiller({
      dataDir,
      selfPid: 9000,
      execFileRunner: makeRunner({
        targets: [
          {
            ProcessId: 4000,
            ParentProcessId: 100,
            Name: "node.exe",
            CreationDateIso: "2026-11-28T10:02:00.000Z",
          },
        ],
        ancestors: [{ ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" }],
        descendants: [],
      }),
    });
    const resToctou = await killerToctou.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask(),
    });
    expect(resToctou.guardCode).toBe("GUARD_CREATION_DATE_MISMATCH");

    // Guard 3: Missing CreationDate baseline in snapshot -> fail-closed
    const taskNoDate = makeEligibleTask();
    if (taskNoDate.health?.processTree) {
      delete taskNoDate.health.processTree.rootCreationDateIso;
      delete taskNoDate.health.processTree.pidCreationDates;
    }
    const resNoDate = await killerToctou.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: taskNoDate,
    });
    expect(resNoDate.guardCode).toBe("GUARD_CREATION_DATE_MISSING");

    // Guard 3: CIM verification failure -> fail-closed
    const killerCimFail = new Win32ProcessKiller({
      dataDir,
      selfPid: 9000,
      execFileRunner: async () => {
        throw new Error("CIM timeout");
      },
    });
    const resCimFail = await killerCimFail.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask(),
    });
    expect(resCimFail.guardCode).toBe("GUARD_CIM_VERIFY_FAILED");

    expect(taskkillCalls).toBe(0);
  });

  it("handles taskkill non-128 numeric failure without leaking raw localized stderr", async () => {
    const dataDir = await makeTempDir("agy-vitals-killer-fail-");
    const runner: ExecFileRunner = async (file) => {
      if (file === "powershell.exe") {
        return {
          stdout: JSON.stringify({
            targets: [
              {
                ProcessId: 4000,
                ParentProcessId: 100,
                Name: "node.exe",
                CreationDateIso: "2026-11-28T10:00:00.000Z",
              },
            ],
            ancestors: [{ ProcessId: 9000, ParentProcessId: 8000, Name: "node.exe" }],
            descendants: [],
          }),
          stderr: "",
        };
      }
      throw makeExitError(1, "\uFFFDܾ\uFFFD\uFFFD\uFFFD");
    };

    const killer = new Win32ProcessKiller({ dataDir, selfPid: 9000, execFileRunner: runner });
    const res = await killer.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask(),
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("failed");
    expect(res.guardCode).toBe("GUARD_TASKKILL_FAILED");
    expect(res.pidResults[0]?.exitCode).toBe(1);
    expect(JSON.stringify(res)).not.toContain("\uFFFD");
  });

  it("uses FallbackNoopProcessKiller on non-Windows and rotates RescueAuditLog cleanly", async () => {
    const dataDir = await makeTempDir("agy-vitals-killer-noop-");
    const killer = createProcessKiller({ dataDir, platform: "linux" });
    expect(killer).toBeInstanceOf(FallbackNoopProcessKiller);
    expect(killer.supported).toBe(false);

    const res = await killer.killTree({
      request: { taskKey: "conv-1/task-9", conversationId: "conv-1", targetPids: [4000] },
      task: makeEligibleTask(),
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("blocked");
    expect(res.guardCode).toBe("GUARD_UNSUPPORTED_PLATFORM");
    expect(res.auditLogged).toBe(true);

    const rotDir = await makeTempDir("agy-vitals-audit-rot-");
    const auditLog = new RescueAuditLog({
      dataDir: rotDir,
      rotateMaxLines: 6,
      rotateKeepLines: 2,
    });
    for (let i = 0; i < 8; i += 1) {
      await auditLog.append({
        schemaVersion: 1,
        ts: `2026-11-28T10:00:0${i}Z`,
        action: "kill_tree",
        conversationId: "conv-1",
        taskKey: `conv-1/task-${i}`,
        platform: "win32",
        targetPids: [4000 + i],
        status: "killed",
        pidResults: [{ pid: 4000 + i, status: "killed", exitCode: 0 }],
        commandPreviewRedacted: "C:\\Users\\Alice\\run.ps1 API_KEY=tok_secret",
      });
    }
    const content = await fs.readFile(auditLog.getFilePath(), "utf8");
    const lines = content.trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(content).not.toContain("Alice");
    expect(content).not.toContain("tok_secret");
  });
});
