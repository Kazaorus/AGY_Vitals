import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CIM_PROBE_MAX_BUFFER_BYTES,
  isTaskKillEligible,
  type KillPidResult,
  PRE_KILL_CIM_TIMEOUT_MS,
  type RescueAuditEntry,
  type RescueGuardCode,
  type RescueKillTreeResult,
  type RescueKillTreeStatus,
  redactLogForCopy,
  TASKKILL_TIMEOUT_MS,
} from "../../shared/index";
import { RescueAuditLog } from "./rescue-audit-log";
import type {
  ExecFileRunner,
  IProcessKiller,
  PreKillProcessEntry,
  PreKillVerifySnapshot,
  ProcessKillContext,
  Win32ProcessKillerDeps,
} from "./types";

const execFileAsync = promisify(execFile);

const CREATION_DATE_TOLERANCE_MS = 1_000;
const MIN_SAFE_PID = 5;

/**
 * Windows core system and Antigravity host process names strictly forbidden from termination.
 * NOTE: `conhost.exe` is intentionally NOT blacklisted because Windows console child processes
 * attach a child `conhost.exe` that `taskkill /T /F` legitimately cleans up with the tree.
 */
export const CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES: ReadonlySet<string> = new Set<string>([
  "system",
  "system idle process",
  "idle",
  "registry",
  "memory compression",
  "smss.exe",
  "csrss.exe",
  "wininit.exe",
  "winlogon.exe",
  "services.exe",
  "lsass.exe",
  "svchost.exe",
  "explorer.exe",
  "dwm.exe",
  "antigravity.exe",
  "agy.exe",
  "code.exe",
  "language_server.exe",
  "language_server_windows_x64.exe",
  "vmmem",
  "vmmemwsl",
  "wslservice.exe",
]);

const HOST_PROCESS_NAME_RE = /^(?:antigravity|language_server|agy)(?:[._-].*)?\.exe$/i;

/**
 * Returns true if the process name matches a critical Windows system or Antigravity host binary.
 */
export function isCriticalOrHostProcessName(name: string | undefined): boolean {
  if (!name) {
    return false;
  }
  const normalized = name.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  return (
    CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES.has(normalized) || HOST_PROCESS_NAME_RE.test(normalized)
  );
}

/**
 * Builds the verified Windows PowerShell 5.1 single-shot lightweight CIM preflight script.
 * Returns JSON `{ targets, ancestors, descendants }` in a single `Win32_Process` query.
 * Avoids inline `if` expressions inside hashtable literals (PowerShell 5.1 syntax constraint).
 */
export function buildWin32PreKillVerifyScript(
  targetPids: readonly number[],
  selfPid: number,
): string {
  const safeTargets = targetPids
    .filter((pid) => Number.isInteger(pid) && pid > 0)
    .map((pid) => Math.trunc(pid));
  const safeSelfPid = Number.isInteger(selfPid) && selfPid > 0 ? Math.trunc(selfPid) : process.pid;

  return [
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$WarningPreference = 'SilentlyContinue'",
    `$targetPids = @(${safeTargets.join(", ")})`,
    `$selfPid = ${safeSelfPid}`,
    "$all = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate)",
    "$byPid = @{}",
    "$childrenByPid = @{}",
    "foreach ($p in $all) {",
    "  $id = [int]$p.ProcessId",
    "  $ppid = [int]$p.ParentProcessId",
    "  $byPid[$id] = $p",
    "  if (-not $childrenByPid.ContainsKey($ppid)) { $childrenByPid[$ppid] = New-Object System.Collections.ArrayList }",
    "  [void]$childrenByPid[$ppid].Add($p)",
    "}",
    "$ancestors = @()",
    "$cur = $selfPid",
    "$seen = @{}",
    "while ($cur -gt 0 -and -not $seen.ContainsKey($cur)) {",
    "  $seen[$cur] = $true",
    "  if (-not $byPid.ContainsKey($cur)) { break }",
    "  $p = $byPid[$cur]",
    "  $ancestors += [PSCustomObject]@{ ProcessId=[int]$p.ProcessId; ParentProcessId=[int]$p.ParentProcessId; Name=$p.Name }",
    "  $cur = [int]$p.ParentProcessId",
    "}",
    "$targets = @()",
    "$descendants = @()",
    "$descSeen = @{}",
    "foreach ($tp in $targetPids) {",
    "  $k = [int]$tp",
    "  if ($byPid.ContainsKey($k)) {",
    "    $p = $byPid[$k]",
    "    $iso = $null",
    "    if ($p.CreationDate) { $iso = $p.CreationDate.ToUniversalTime().ToString('o') }",
    "    $targets += [PSCustomObject]@{ ProcessId=[int]$p.ProcessId; ParentProcessId=[int]$p.ParentProcessId; Name=$p.Name; CreationDateIso=$iso }",
    "    $queue = New-Object System.Collections.Queue",
    "    $queue.Enqueue($k)",
    "    $descSeen[$k] = $true",
    "    while ($queue.Count -gt 0) {",
    "      $currId = [int]$queue.Dequeue()",
    "      if ($childrenByPid.ContainsKey($currId)) {",
    "        foreach ($ch in $childrenByPid[$currId]) {",
    "          $cid = [int]$ch.ProcessId",
    "          if (-not $descSeen.ContainsKey($cid)) {",
    "            $descSeen[$cid] = $true",
    "            $descendants += [PSCustomObject]@{ ProcessId=$cid; ParentProcessId=[int]$ch.ParentProcessId; Name=$ch.Name }",
    "            $queue.Enqueue($cid)",
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @{ targets=@($targets); ancestors=@($ancestors); descendants=@($descendants) } -Compress -Depth 4",
  ].join("\n");
}

function normalizeProcessEntryArray(raw: unknown): PreKillProcessEntry[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const entries: PreKillProcessEntry[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const pid = Number(record.ProcessId);
    const parentPid = Number(record.ParentProcessId);
    const name = typeof record.Name === "string" ? record.Name : "";
    if (!Number.isInteger(pid) || pid < 0) {
      continue;
    }
    entries.push({
      ProcessId: pid,
      ParentProcessId: Number.isInteger(parentPid) && parentPid >= 0 ? parentPid : 0,
      Name: name,
      ...(record.CreationDateIso === null || typeof record.CreationDateIso === "string"
        ? { CreationDateIso: record.CreationDateIso as string | null }
        : {}),
    });
  }
  return entries;
}

/**
 * Parses JSON output from `buildWin32PreKillVerifyScript`, normalizing single-object
 * PowerShell 5.1 edge cases into arrays.
 */
export function parseWin32PreKillVerifyOutput(stdout: string): PreKillVerifySnapshot {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    throw new Error("Empty pre-kill CIM output");
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid pre-kill CIM JSON payload");
  }
  const record = parsed as Record<string, unknown>;
  return {
    targets: normalizeProcessEntryArray(record.targets),
    ancestors: normalizeProcessEntryArray(record.ancestors),
    descendants: normalizeProcessEntryArray(record.descendants),
  };
}

function creationDatesMatch(expectedIso: string, actualIso: string): boolean {
  if (expectedIso === actualIso) {
    return true;
  }
  const expectedMs = Date.parse(expectedIso);
  const actualMs = Date.parse(actualIso);
  if (!Number.isFinite(expectedMs) || !Number.isFinite(actualMs)) {
    return false;
  }
  return Math.abs(expectedMs - actualMs) <= CREATION_DATE_TOLERANCE_MS;
}

function extractNumericExitCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { code?: unknown; status?: unknown };
  if (typeof record.code === "number" && Number.isInteger(record.code)) {
    return record.code;
  }
  if (typeof record.status === "number" && Number.isInteger(record.status)) {
    return record.status;
  }
  return undefined;
}

function collectDescendantsForPid(
  rootPid: number,
  descendants: readonly PreKillProcessEntry[],
): PreKillProcessEntry[] {
  const byParent = new Map<number, PreKillProcessEntry[]>();
  for (const entry of descendants) {
    const bucket = byParent.get(entry.ParentProcessId);
    if (bucket) {
      bucket.push(entry);
    } else {
      byParent.set(entry.ParentProcessId, [entry]);
    }
  }

  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  const collected: PreKillProcessEntry[] = [];

  while (queue.length > 0) {
    const curr = queue.shift() as number;
    const children = byParent.get(curr);
    if (!children) {
      continue;
    }
    for (const child of children) {
      if (!visited.has(child.ProcessId)) {
        visited.add(child.ProcessId);
        collected.push(child);
        queue.push(child.ProcessId);
      }
    }
  }

  return collected;
}

function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    timeout: number;
    maxBuffer?: number;
    windowsHide: boolean;
  },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], options);
}

/**
 * Windows 11 five-guard process tree terminator (`RESC-01`, D-01..D-04):
 * 1. Self, ancestor chain, critical system & host process blocklist (including `/T` descendants, allowing `conhost.exe`)
 * 2. Authoritative snapshot D-01 eligibility & high/medium PID attribution verification
 * 3. Live single-shot CIM `CreationDate` TOCTOU verification per root & orphan PID
 * 4. `execFile("taskkill.exe", ["/PID", pid, "/T", "/F"])` branching strictly on numeric exit code (`0` / `128`)
 * 5. Redacted append + rotation to `${PLUGIN_DATA}/rescue-audit.jsonl`
 */
export class Win32ProcessKiller implements IProcessKiller {
  readonly platform = "win32";
  readonly supported = true;

  private readonly selfPid: number;
  private readonly execFileRunner: ExecFileRunner;
  private readonly cimTimeoutMs: number;
  private readonly taskkillTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly auditLog: RescueAuditLog;

  constructor(deps: Win32ProcessKillerDeps) {
    this.selfPid = deps.selfPid ?? process.pid;
    this.execFileRunner = deps.execFileRunner ?? defaultExecFileRunner;
    this.cimTimeoutMs = deps.cimTimeoutMs ?? PRE_KILL_CIM_TIMEOUT_MS;
    this.taskkillTimeoutMs = deps.taskkillTimeoutMs ?? TASKKILL_TIMEOUT_MS;
    this.nowFn = deps.nowFn ?? Date.now;
    this.auditLog = new RescueAuditLog({ dataDir: deps.dataDir });
  }

  async killTree(context: ProcessKillContext): Promise<RescueKillTreeResult> {
    const executedAt = new Date(this.nowFn()).toISOString();
    const { request, task } = context;

    const finalize = async (params: {
      ok: boolean;
      status: RescueKillTreeStatus;
      guardCode?: RescueGuardCode;
      summary: string;
      pidResults: KillPidResult[];
      targetPids: number[];
    }): Promise<RescueKillTreeResult> => {
      const commandPreview =
        task?.health?.processTree?.rootCommandLineRedacted ?? task?.commandLine;
      const auditEntry: RescueAuditEntry = {
        schemaVersion: 1,
        ts: executedAt,
        action: "kill_tree",
        conversationId: request.conversationId,
        taskKey: request.taskKey,
        platform: this.platform,
        ...(task?.health?.healthState ? { healthState: task.health.healthState } : {}),
        ...(task?.health?.probeConfidence ? { probeConfidence: task.health.probeConfidence } : {}),
        targetPids: params.targetPids,
        status: params.status,
        ...(params.guardCode ? { guardCode: params.guardCode } : {}),
        pidResults: params.pidResults,
        ...(commandPreview ? { commandPreviewRedacted: redactLogForCopy(commandPreview) } : {}),
      };

      const auditLogged = await this.auditLog.append(auditEntry);
      return {
        ok: params.ok,
        status: params.status,
        taskKey: request.taskKey,
        conversationId: request.conversationId,
        platform: this.platform,
        ...(params.guardCode ? { guardCode: params.guardCode } : {}),
        summary: params.summary,
        pidResults: params.pidResults,
        auditLogged,
        executedAt,
      };
    };

    // Guard 2a: Authoritative server task must exist
    if (!task) {
      return finalize({
        ok: false,
        status: "blocked",
        guardCode: "GUARD_TASK_NOT_FOUND",
        summary: "Blocked: target task is not present in authoritative server telemetry snapshot.",
        pidResults: request.targetPids.map((pid) => ({
          pid,
          status: "blocked",
          guardCode: "GUARD_TASK_NOT_FOUND",
          detail: "Task not found in server snapshot",
        })),
        targetPids: [...request.targetPids],
      });
    }

    // Guard 2b: Authoritative D-01 eligibility (healthState + high/medium confidence + killable PIDs)
    const eligibility = isTaskKillEligible(task);
    if (!eligibility.eligible) {
      const code = eligibility.reason ?? "GUARD_INELIGIBLE_STATE";
      return finalize({
        ok: false,
        status: "blocked",
        guardCode: code,
        summary: `Blocked by D-01 eligibility guard (${code}).`,
        pidResults: request.targetPids.map((pid) => ({
          pid,
          status: "blocked",
          guardCode: code,
          detail: `Task is not eligible for kill (${code})`,
        })),
        targetPids: [...request.targetPids],
      });
    }

    // Deduplicate and validate requested PIDs against Guard 1 (<=4 / self) and Guard 2 (authoritative ownership)
    const uniquePids: number[] = [];
    const seenRequested = new Set<number>();
    for (const rawPid of request.targetPids) {
      if (typeof rawPid === "number" && Number.isInteger(rawPid) && !seenRequested.has(rawPid)) {
        seenRequested.add(rawPid);
        uniquePids.push(rawPid);
      }
    }

    if (uniquePids.length === 0) {
      return finalize({
        ok: false,
        status: "blocked",
        guardCode: "GUARD_INVALID_PID",
        summary: "Blocked: no valid target PIDs provided.",
        pidResults: [],
        targetPids: [],
      });
    }

    const authoritativePids = new Set<number>(eligibility.targetPids);
    const preflightBlockedResults: KillPidResult[] = [];
    let firstPreflightCode: RescueGuardCode | undefined;

    for (const pid of uniquePids) {
      if (pid < MIN_SAFE_PID || pid === this.selfPid) {
        const code: RescueGuardCode = "GUARD_SYSTEM_OR_ANCESTOR_PID";
        firstPreflightCode ??= code;
        preflightBlockedResults.push({
          pid,
          status: "blocked",
          guardCode: code,
          detail:
            pid === this.selfPid
              ? "Refused to terminate AGY Vitals MCP server process"
              : "Refused to terminate reserved system PID (< 5)",
        });
      } else if (!authoritativePids.has(pid)) {
        const code: RescueGuardCode = "GUARD_INVALID_PID";
        firstPreflightCode ??= code;
        preflightBlockedResults.push({
          pid,
          status: "blocked",
          guardCode: code,
          detail: "PID does not belong to authoritative task process tree",
        });
      }
    }

    if (firstPreflightCode !== undefined) {
      return finalize({
        ok: false,
        status: "blocked",
        guardCode: firstPreflightCode,
        summary: `Blocked before execution (${firstPreflightCode}).`,
        pidResults: preflightBlockedResults,
        targetPids: uniquePids,
      });
    }

    // Guard 1 & 3: Single-shot lightweight CIM preflight verification
    let verifySnapshot: PreKillVerifySnapshot;
    try {
      const script = buildWin32PreKillVerifyScript(uniquePids, this.selfPid);
      const { stdout } = await this.execFileRunner(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        {
          encoding: "utf8",
          timeout: this.cimTimeoutMs,
          maxBuffer: CIM_PROBE_MAX_BUFFER_BYTES,
          windowsHide: true,
        },
      );
      verifySnapshot = parseWin32PreKillVerifyOutput(stdout);
    } catch {
      return finalize({
        ok: false,
        status: "blocked",
        guardCode: "GUARD_CIM_VERIFY_FAILED",
        summary: "Blocked: live pre-kill CIM verification failed (fail-closed).",
        pidResults: uniquePids.map((pid) => ({
          pid,
          status: "blocked",
          guardCode: "GUARD_CIM_VERIFY_FAILED",
          detail: "Live CIM pre-kill verification unavailable",
        })),
        targetPids: uniquePids,
      });
    }

    const ancestorPids = new Set<number>([this.selfPid]);
    for (const anc of verifySnapshot.ancestors) {
      ancestorPids.add(anc.ProcessId);
    }

    const liveTargetByPid = new Map<number, PreKillProcessEntry>();
    for (const target of verifySnapshot.targets) {
      liveTargetByPid.set(target.ProcessId, target);
    }

    const processTree = task.health?.processTree;
    const pidResults: KillPidResult[] = [];

    for (const pid of uniquePids) {
      const liveTarget = liveTargetByPid.get(pid);

      // Guard 1: Ancestor chain check (even if target was missing, self/ancestor already rejected above)
      if (ancestorPids.has(pid)) {
        pidResults.push({
          pid,
          ...(liveTarget?.Name ? { name: liveTarget.Name } : {}),
          status: "blocked",
          guardCode: "GUARD_SYSTEM_OR_ANCESTOR_PID",
          detail: "Refused to terminate MCP server ancestor process",
        });
        continue;
      }

      // If process is already absent from live OS table -> idempotent already_exited
      if (!liveTarget) {
        pidResults.push({
          pid,
          status: "already_exited",
          exitCode: 128,
          detail: "Process already exited before termination",
        });
        continue;
      }

      // Guard 1: Critical system or host process name check
      if (isCriticalOrHostProcessName(liveTarget.Name)) {
        pidResults.push({
          pid,
          name: liveTarget.Name,
          status: "blocked",
          guardCode: "GUARD_SYSTEM_OR_ANCESTOR_PID",
          detail: `Refused to terminate critical system/host process (${liveTarget.Name})`,
        });
        continue;
      }

      // Guard 1: Inspect `/T` descendants to ensure tree kill cannot hit self, ancestors, or critical processes
      const subtreeDescendants = collectDescendantsForPid(pid, verifySnapshot.descendants);
      const blockedDescendant = subtreeDescendants.find(
        (desc) =>
          desc.ProcessId < MIN_SAFE_PID ||
          ancestorPids.has(desc.ProcessId) ||
          isCriticalOrHostProcessName(desc.Name),
      );
      if (blockedDescendant) {
        pidResults.push({
          pid,
          name: liveTarget.Name,
          status: "blocked",
          guardCode: "GUARD_DESCENDANT_BLOCKLISTED",
          detail: `Refused /T tree kill: descendant PID ${blockedDescendant.ProcessId} (${blockedDescendant.Name || "unknown"}) is protected`,
        });
        continue;
      }

      // Guard 3: Per-PID CreationDate TOCTOU check
      const expectedIso =
        processTree?.pidCreationDates?.[String(pid)] ??
        (pid === processTree?.rootPid ? processTree?.rootCreationDateIso : undefined);
      if (!expectedIso) {
        pidResults.push({
          pid,
          name: liveTarget.Name,
          status: "blocked",
          guardCode: "GUARD_CREATION_DATE_MISSING",
          detail: "Snapshot missing CreationDate baseline for TOCTOU verification",
        });
        continue;
      }

      const liveIso = liveTarget.CreationDateIso ?? undefined;
      if (!liveIso || !creationDatesMatch(expectedIso, liveIso)) {
        pidResults.push({
          pid,
          name: liveTarget.Name,
          status: "blocked",
          guardCode: "GUARD_CREATION_DATE_MISMATCH",
          detail: "Live CreationDate does not match task snapshot (PID likely reused)",
        });
        continue;
      }

      // Guard 4: Execute `taskkill.exe /PID <pid> /T /F` branching strictly on numeric exit code
      try {
        await this.execFileRunner("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          encoding: "utf8",
          timeout: this.taskkillTimeoutMs,
          windowsHide: true,
        });
        pidResults.push({
          pid,
          name: liveTarget.Name,
          status: "killed",
          exitCode: 0,
          detail: "Process tree terminated via taskkill /T /F",
        });
      } catch (error: unknown) {
        const numericCode = extractNumericExitCode(error);
        if (numericCode === 128) {
          pidResults.push({
            pid,
            name: liveTarget.Name,
            status: "already_exited",
            exitCode: 128,
            detail: "Process tree already exited (taskkill exit code 128)",
          });
        } else {
          pidResults.push({
            pid,
            name: liveTarget.Name,
            status: "failed",
            ...(numericCode !== undefined ? { exitCode: numericCode } : {}),
            guardCode: "GUARD_TASKKILL_FAILED",
            detail:
              numericCode !== undefined
                ? `taskkill.exe failed with exit code ${numericCode}`
                : "taskkill.exe failed to terminate process tree",
          });
        }
      }
    }

    const killedCount = pidResults.filter((r) => r.status === "killed").length;
    const alreadyExitedCount = pidResults.filter((r) => r.status === "already_exited").length;
    const blockedCount = pidResults.filter((r) => r.status === "blocked").length;
    const failedCount = pidResults.filter((r) => r.status === "failed").length;
    const firstGuardCode = pidResults.find((r) => r.guardCode !== undefined)?.guardCode;

    if (blockedCount === 0 && failedCount === 0) {
      const status: RescueKillTreeStatus = killedCount > 0 ? "killed" : "already_exited";
      const summary =
        status === "killed"
          ? `Terminated ${killedCount} process tree(s)${alreadyExitedCount > 0 ? ` (${alreadyExitedCount} already exited)` : ""}.`
          : `All ${alreadyExitedCount} target process(es) had already exited (idempotent).`;
      return finalize({
        ok: true,
        status,
        summary,
        pidResults,
        targetPids: uniquePids,
      });
    }

    if (killedCount + alreadyExitedCount > 0) {
      return finalize({
        ok: false,
        status: "partial",
        ...(firstGuardCode ? { guardCode: firstGuardCode } : {}),
        summary: `Partial rescue: ${killedCount} killed, ${alreadyExitedCount} already exited, ${blockedCount} blocked, ${failedCount} failed.`,
        pidResults,
        targetPids: uniquePids,
      });
    }

    if (blockedCount > 0 && failedCount === 0) {
      return finalize({
        ok: false,
        status: "blocked",
        ...(firstGuardCode ? { guardCode: firstGuardCode } : {}),
        summary: `Rescue blocked by safety guard (${firstGuardCode ?? "GUARD_SYSTEM_OR_ANCESTOR_PID"}).`,
        pidResults,
        targetPids: uniquePids,
      });
    }

    return finalize({
      ok: false,
      status: "failed",
      guardCode: firstGuardCode ?? "GUARD_TASKKILL_FAILED",
      summary: `Rescue failed for ${failedCount} process tree(s).`,
      pidResults,
      targetPids: uniquePids,
    });
  }
}
