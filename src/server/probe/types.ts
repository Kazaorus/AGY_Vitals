import type { ListeningPortInfo, OsProcessSnapshot, ProbeMode } from "../../shared/index";

/**
 * Execution options passed to child_process.execFile (strictly non-shell array invocation).
 */
export interface ExecFileOptions {
  encoding: "utf8";
  maxBuffer: number;
  timeout: number;
  windowsHide: boolean;
}

/**
 * Injectable async execFile signature for OS process and port probes.
 */
export type ExecFileAsyncFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Options for querying OS process snapshots.
 */
export interface ProcessProbeOptions {
  forceRefresh?: boolean;
}

/**
 * Options for querying listening TCP ports of candidate PIDs.
 */
export interface PortProbeOptions {
  forceRefresh?: boolean;
}

/**
 * Pluggable cross-platform OS process and listening-port probe contract.
 */
export interface IOsProcessProbe {
  readonly mode: ProbeMode;
  readonly supported: boolean;
  listProcesses(options?: ProcessProbeOptions): Promise<OsProcessSnapshot>;
  listListeningPorts(
    pids: readonly number[],
    options?: PortProbeOptions,
  ): Promise<ListeningPortInfo[]>;
}

/**
 * Configuration options for Win32ProcessProbe (supports deterministic test injection).
 */
export interface Win32ProcessProbeOptions {
  execFileFn?: ExecFileAsyncFn;
  nowFn?: () => number;
  cooldownMs?: number;
  cimTimeoutMs?: number;
  maxBufferBytes?: number;
  portCooldownMs?: number;
  portTimeoutMs?: number;
  powershellPath?: string;
}

/**
 * Configuration options for the platform-aware createOsProcessProbe factory.
 */
export type CreateOsProcessProbeOptions = Win32ProcessProbeOptions & {
  platform?: NodeJS.Platform;
};
