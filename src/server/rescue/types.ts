import type {
  RescueKillTreeRequest,
  RescueKillTreeResult,
  TelemetryTask,
} from "../../shared/index";

/**
 * Injectable execFile runner signature for deterministic testing without spawning real OS processes.
 */
export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    timeout: number;
    maxBuffer?: number;
    windowsHide: boolean;
  },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Live CIM process entry returned by single-shot pre-kill verification.
 */
export interface PreKillProcessEntry {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CreationDateIso?: string | null;
}

/**
 * Parsed JSON payload returned by `buildWin32PreKillVerifyScript`.
 */
export interface PreKillVerifySnapshot {
  targets: PreKillProcessEntry[];
  ancestors: PreKillProcessEntry[];
  descendants: PreKillProcessEntry[];
}

/**
 * Authoritative server-side context passed to `IProcessKiller.killTree`.
 */
export interface ProcessKillContext {
  request: RescueKillTreeRequest;
  task?: TelemetryTask;
}

/**
 * Platform-abstracted process tree terminator with 5-guard enforcement.
 */
export interface IProcessKiller {
  readonly platform: string;
  readonly supported: boolean;
  killTree(context: ProcessKillContext): Promise<RescueKillTreeResult>;
}

/**
 * Dependency injection options for `Win32ProcessKiller`.
 */
export interface Win32ProcessKillerDeps {
  dataDir: string;
  selfPid?: number;
  execFileRunner?: ExecFileRunner;
  cimTimeoutMs?: number;
  taskkillTimeoutMs?: number;
  nowFn?: () => number;
}
