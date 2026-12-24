import type {
  ListeningPortInfo,
  OsProcessSnapshot,
  ProbeMode,
  WslGuestDiagnostics,
  WslGuestProbeStatus,
  WslGuestStdinKind,
} from "../../shared/index";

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
 * Execution options passed to child_process.execFile for WSL2 guest probes.
 * Uses Buffer encoding to safely decode both WSL_UTF8=1 UTF-8 and UTF-16LE stdout.
 */
export interface WslExecFileOptions {
  encoding: "buffer";
  maxBuffer: number;
  timeout: number;
  windowsHide: boolean;
  env?: NodeJS.ProcessEnv;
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
 * Injectable async execFile signature for WSL2 guest probes.
 */
export type WslExecFileAsyncFn = (
  file: string,
  args: readonly string[],
  options: WslExecFileOptions,
) => Promise<{ stdout: Buffer | string; stderr: Buffer | string }>;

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

/**
 * Server-memory-only Linux process record parsed from a WSL2 guest /proc snapshot.
 * `cmdline` MUST NEVER leave the server process boundary.
 */
export interface WslGuestProcessRecord {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly state: string;
  readonly utimeTicks: bigint;
  readonly stimeTicks: bigint;
  readonly ioReadBytes?: bigint;
  readonly ioWriteBytes?: bigint;
  readonly wchan?: string;
  readonly stdinKind: WslGuestStdinKind;
  readonly socketInodes: readonly string[];
  readonly cmdline: string;
}

/**
 * Parsed snapshot from a single WSL2 guest distro /proc scan.
 */
export interface WslGuestSnapshot {
  readonly distro: string;
  readonly capturedAtMs: number;
  readonly fromCache: boolean;
  readonly probeStatus: WslGuestProbeStatus;
  readonly processes: readonly WslGuestProcessRecord[];
  readonly establishedTcpInodes: ReadonlySet<string>;
  readonly totalEstablishedTcpCount: number;
  readonly error?: string;
}

/**
 * Result of matching a Windows wsl.exe task to a WSL2 guest Linux subtree.
 * `diagnostics` is strictly redacted for wire/UI/model transport; raw counters stay server-side.
 */
export interface WslGuestTaskSample {
  readonly diagnostics: WslGuestDiagnostics;
  readonly sampledAtMs: number;
  readonly rootPid?: number;
  readonly cpuTicks?: bigint;
  readonly ioBytes?: bigint;
  readonly hasIoCounters?: boolean;
}

/**
 * Pluggable contract for on-demand, read-only WSL2 guest-side /proc probes.
 */
export interface IWslGuestProbe {
  readonly supported: boolean;
  sampleDistro(
    requestedDistro?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<WslGuestSnapshot>;
}

/**
 * Configuration options for WslGuestProbe (supports deterministic test injection).
 */
export interface WslGuestProbeOptions {
  execFileFn?: WslExecFileAsyncFn;
  nowFn?: () => number;
  cooldownMs?: number;
  timeoutMs?: number;
  distroTtlMs?: number;
  maxBufferBytes?: number;
  wslPath?: string;
}

/**
 * Configuration options for the platform-aware createWslGuestProbe factory.
 */
export type CreateWslGuestProbeOptions = WslGuestProbeOptions & {
  platform?: NodeJS.Platform;
};
