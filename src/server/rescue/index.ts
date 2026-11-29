import { EscalationManager } from "./escalation-manager";
import { FallbackNoopProcessKiller } from "./fallback-noop-killer";
import { RescueAuditLog } from "./rescue-audit-log";
import type { ExecFileRunner, IProcessKiller } from "./types";
import {
  buildWin32PreKillVerifyScript,
  CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES,
  isCriticalOrHostProcessName,
  parseWin32PreKillVerifyOutput,
  Win32ProcessKiller,
} from "./win32-process-killer";

export interface CreateProcessKillerOptions {
  dataDir: string;
  platform?: NodeJS.Platform;
  selfPid?: number;
  execFileRunner?: ExecFileRunner;
  nowFn?: () => number;
}

/**
 * Creates the platform-appropriate `IProcessKiller` implementation:
 * `Win32ProcessKiller` on Windows, `FallbackNoopProcessKiller` on non-Windows platforms.
 */
export function createProcessKiller(options: CreateProcessKillerOptions): IProcessKiller {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return new Win32ProcessKiller({
      dataDir: options.dataDir,
      selfPid: options.selfPid,
      execFileRunner: options.execFileRunner,
      nowFn: options.nowFn,
    });
  }
  return new FallbackNoopProcessKiller({
    dataDir: options.dataDir,
    platform,
    nowFn: options.nowFn,
  });
}

export type {
  ExecFileRunner,
  IProcessKiller,
  PreKillProcessEntry,
  PreKillVerifySnapshot,
  ProcessKillContext,
  Win32ProcessKillerDeps,
} from "./types";
export {
  buildWin32PreKillVerifyScript,
  CRITICAL_SYSTEM_AND_HOST_PROCESS_NAMES,
  EscalationManager,
  FallbackNoopProcessKiller,
  isCriticalOrHostProcessName,
  parseWin32PreKillVerifyOutput,
  RescueAuditLog,
  Win32ProcessKiller,
};
