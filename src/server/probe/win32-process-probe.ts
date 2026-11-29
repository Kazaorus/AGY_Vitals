import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CIM_PROBE_MAX_BUFFER_BYTES,
  CIM_PROBE_TIMEOUT_MS,
  type ListeningPortInfo,
  NET_PORT_PROBE_COOLDOWN_MS,
  NET_PORT_PROBE_TIMEOUT_MS,
  OS_PROBE_COOLDOWN_MS,
  type OsProcessSample,
  type OsProcessSnapshot,
} from "../../shared/index";
import type {
  ExecFileAsyncFn,
  ExecFileOptions,
  IOsProcessProbe,
  PortProbeOptions,
  ProcessProbeOptions,
  Win32ProcessProbeOptions,
} from "./types";

const MAX_WIN32_PID = 0x7fffffff;
const LEGACY_DATE_RE = /^\/Date\((-?\d+)\)\/$/;
const DECIMAL_UINT_RE = /^\d+$/;

const execFilePromisified = promisify(execFile);

const defaultExecFileAsync: ExecFileAsyncFn = (file, args, options) =>
  execFilePromisified(file, [...args], options);

/**
 * Calibrated Windows PowerShell 5.1 batch Win32_Process CIM query script.
 * Forces UTF-8 stdout, serializes uint64 counters as strings, exports UTC ISO-8601
 * CreationDateIso, and guards against 0/1-element pipeline collapse with -InputObject @($items).
 */
export const WIN32_CIM_PROCESS_SCRIPT = [
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$WarningPreference = 'SilentlyContinue'",
  "$items = @(",
  "  Get-CimInstance -ClassName Win32_Process | Select-Object `",
  "    ProcessId,",
  "    ParentProcessId,",
  "    Name,",
  "    CommandLine,",
  "    ExecutablePath,",
  "    @{N='CreationDateIso';E={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{$null}}},",
  "    @{N='KernelModeTime';E={[string]$_.KernelModeTime}},",
  "    @{N='UserModeTime';E={[string]$_.UserModeTime}},",
  "    @{N='ReadTransferCount';E={[string]$_.ReadTransferCount}},",
  "    @{N='WriteTransferCount';E={[string]$_.WriteTransferCount}},",
  "    @{N='OtherTransferCount';E={[string]$_.OtherTransferCount}},",
  "    @{N='OtherOperationCount';E={[string]$_.OtherOperationCount}},",
  "    WorkingSetSize",
  ")",
  "if ($items.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($items) -Compress -Depth 3 }",
].join("\n");

/**
 * Filters, deduplicates, and sorts candidate PIDs as strictly positive 32-bit signed integers.
 */
function sanitizeWin32Pids(pids: readonly number[]): number[] {
  const unique = new Set<number>();
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0 && pid <= MAX_WIN32_PID) {
      unique.add(pid);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

/**
 * Builds the PowerShell 5.1 Get-NetTCPConnection -State Listen probe script for validated PIDs.
 * Throws if no valid positive integer PID remains after sanitization.
 */
export function buildWin32NetTcpListenScript(pids: readonly number[]): string {
  const cleanPids = sanitizeWin32Pids(pids);
  if (cleanPids.length === 0) {
    throw new Error(
      "buildWin32NetTcpListenScript requires at least one valid positive integer PID",
    );
  }
  return [
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$WarningPreference = 'SilentlyContinue'",
    `$pids = @(${cleanPids.join(", ")})`,
    "$items = @(",
    "  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |",
    "    Where-Object { $pids -contains $_.OwningProcess } |",
    "    Select-Object LocalAddress, LocalPort, OwningProcess, @{N='State';E={[string]$_.State}}",
    ")",
    "if ($items.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($items) -Compress -Depth 3 }",
  ].join("\n");
}

/**
 * Losslessly parses a string/number/bigint uint64 counter into a non-negative ES bigint.
 */
export function parseUint64BigInt(raw: unknown): bigint {
  if (typeof raw === "bigint") {
    return raw >= 0n ? raw : 0n;
  }
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : 0n;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (DECIMAL_UINT_RE.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return 0n;
}

/**
 * Parses Win32_Process creation timestamp from UTC ISO-8601 (preferred) or legacy /Date(<ms>)/.
 */
export function parseWin32CreationDateMs(
  iso: unknown,
  legacyDate?: unknown,
): { creationDateIso?: string; creationTimeMs?: number } {
  if (typeof iso === "string") {
    const trimmedIso = iso.trim();
    if (trimmedIso.length > 0) {
      const parsedMs = Date.parse(trimmedIso);
      if (Number.isFinite(parsedMs)) {
        return {
          creationDateIso: trimmedIso,
          creationTimeMs: parsedMs,
        };
      }
    }
  }

  if (typeof legacyDate === "string") {
    const match = LEGACY_DATE_RE.exec(legacyDate.trim());
    if (match) {
      const parsedMs = Number(match[1]);
      if (Number.isFinite(parsedMs)) {
        return {
          creationDateIso: new Date(parsedMs).toISOString(),
          creationTimeMs: parsedMs,
        };
      }
    }
  }

  return {};
}

function normalizeJsonRows(rawStdout: string): unknown[] {
  const cleaned = rawStdout.replace(/^\uFEFF/, "").trim();
  if (cleaned.length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }

  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (typeof parsed === "object" && parsed !== null) {
    return [parsed];
  }
  return [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses PowerShell 5.1 Win32_Process CIM JSON output into normalized OsProcessSample records.
 * Handles UTF-8 BOM, empty output, 1-element object collapse, null CommandLine, and uint64 BigInt.
 */
export function parseWin32CimProcessesJson(rawStdout: string): OsProcessSample[] {
  const rows = normalizeJsonRows(rawStdout);
  const samples: OsProcessSample[] = [];

  for (const row of rows) {
    if (!isPlainObject(row)) {
      continue;
    }

    const pid = row.ProcessId;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 0) {
      continue;
    }

    const parentPid =
      typeof row.ParentProcessId === "number" &&
      Number.isInteger(row.ParentProcessId) &&
      row.ParentProcessId >= 0
        ? row.ParentProcessId
        : 0;

    const name = typeof row.Name === "string" ? row.Name : "";
    const commandLine = typeof row.CommandLine === "string" ? row.CommandLine : undefined;
    const executablePath = typeof row.ExecutablePath === "string" ? row.ExecutablePath : undefined;
    const { creationDateIso, creationTimeMs } = parseWin32CreationDateMs(
      row.CreationDateIso,
      row.CreationDate,
    );
    const workingSetSizeBytes =
      typeof row.WorkingSetSize === "number" &&
      Number.isFinite(row.WorkingSetSize) &&
      row.WorkingSetSize >= 0
        ? row.WorkingSetSize
        : undefined;

    samples.push({
      pid,
      parentPid,
      name,
      ...(commandLine !== undefined ? { commandLine } : {}),
      ...(executablePath !== undefined ? { executablePath } : {}),
      ...(creationDateIso !== undefined ? { creationDateIso } : {}),
      ...(creationTimeMs !== undefined ? { creationTimeMs } : {}),
      kernelModeTime100ns: parseUint64BigInt(row.KernelModeTime),
      userModeTime100ns: parseUint64BigInt(row.UserModeTime),
      readTransferCount: parseUint64BigInt(row.ReadTransferCount),
      writeTransferCount: parseUint64BigInt(row.WriteTransferCount),
      otherTransferCount: parseUint64BigInt(row.OtherTransferCount),
      otherOperationCount: parseUint64BigInt(row.OtherOperationCount),
      ...(workingSetSizeBytes !== undefined ? { workingSetSizeBytes } : {}),
    });
  }

  return samples;
}

/**
 * Parses PowerShell 5.1 Get-NetTCPConnection -State Listen JSON output into sorted unique ports.
 */
export function parseWin32NetTcpJson(rawStdout: string): ListeningPortInfo[] {
  const rows = normalizeJsonRows(rawStdout);
  const seen = new Set<string>();
  const ports: ListeningPortInfo[] = [];

  for (const row of rows) {
    if (!isPlainObject(row)) {
      continue;
    }

    const localAddress = typeof row.LocalAddress === "string" ? row.LocalAddress.trim() : "";
    const localPort = row.LocalPort;
    const owningProcess = row.OwningProcess;
    const state =
      typeof row.State === "string" && row.State.trim().length > 0 ? row.State.trim() : "Listen";

    if (
      localAddress.length === 0 ||
      typeof localPort !== "number" ||
      !Number.isInteger(localPort) ||
      localPort < 1 ||
      localPort > 65535 ||
      typeof owningProcess !== "number" ||
      !Number.isInteger(owningProcess) ||
      owningProcess <= 0
    ) {
      continue;
    }

    const dedupeKey = `${owningProcess}:${localPort}:${localAddress}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    ports.push({
      localAddress,
      localPort,
      owningProcess,
      state,
    });
  }

  return ports.sort(
    (a, b) =>
      a.owningProcess - b.owningProcess ||
      a.localPort - b.localPort ||
      a.localAddress.localeCompare(b.localAddress),
  );
}

interface PortCacheEntry {
  pidSet: ReadonlySet<number>;
  capturedAtMs: number;
  ports: ListeningPortInfo[];
}

interface PortInFlightEntry {
  pidSet: ReadonlySet<number>;
  promise: Promise<ListeningPortInfo[]>;
}

/**
 * Windows 11 24H2-compatible OS process and listening-port probe powered by PowerShell 5.1 CIM.
 * Enforces single-flight cooldown locks (5s CIM / 20s NetTCP), execFile array args, and Fail-Open.
 */
export class Win32ProcessProbe implements IOsProcessProbe {
  readonly mode = "win32_cim" as const;
  readonly supported = true;

  private readonly execFileFn: ExecFileAsyncFn;
  private readonly nowFn: () => number;
  private readonly cooldownMs: number;
  private readonly cimTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly portCooldownMs: number;
  private readonly portTimeoutMs: number;
  private readonly powershellPath: string;

  private lastCimSnapshot: OsProcessSnapshot | null = null;
  private cimInFlight: Promise<OsProcessSnapshot> | null = null;
  private lastPortCache: PortCacheEntry | null = null;
  private portInFlight: PortInFlightEntry | null = null;

  constructor(options: Win32ProcessProbeOptions = {}) {
    this.execFileFn = options.execFileFn ?? defaultExecFileAsync;
    this.nowFn = options.nowFn ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? OS_PROBE_COOLDOWN_MS;
    this.cimTimeoutMs = options.cimTimeoutMs ?? CIM_PROBE_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? CIM_PROBE_MAX_BUFFER_BYTES;
    this.portCooldownMs = options.portCooldownMs ?? NET_PORT_PROBE_COOLDOWN_MS;
    this.portTimeoutMs = options.portTimeoutMs ?? NET_PORT_PROBE_TIMEOUT_MS;
    this.powershellPath = options.powershellPath ?? "powershell.exe";
  }

  async listProcesses(options?: ProcessProbeOptions): Promise<OsProcessSnapshot> {
    const nowMs = this.nowFn();
    if (
      !options?.forceRefresh &&
      this.lastCimSnapshot !== null &&
      nowMs - this.lastCimSnapshot.capturedAtMs < this.cooldownMs
    ) {
      return {
        ...this.lastCimSnapshot,
        fromCache: true,
      };
    }

    if (this.cimInFlight !== null) {
      return this.cimInFlight;
    }

    const promise = this.executeCimQuery();
    this.cimInFlight = promise;
    return promise;
  }

  private async executeCimQuery(): Promise<OsProcessSnapshot> {
    try {
      const execOptions: ExecFileOptions = {
        encoding: "utf8",
        maxBuffer: this.maxBufferBytes,
        timeout: this.cimTimeoutMs,
        windowsHide: true,
      };
      const { stdout } = await this.execFileFn(
        this.powershellPath,
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          WIN32_CIM_PROCESS_SCRIPT,
        ],
        execOptions,
      );
      const capturedAtMs = this.nowFn();
      const snapshot: OsProcessSnapshot = {
        mode: this.mode,
        supported: this.supported,
        capturedAt: new Date(capturedAtMs).toISOString(),
        capturedAtMs,
        fromCache: false,
        processes: parseWin32CimProcessesJson(stdout),
      };
      this.lastCimSnapshot = snapshot;
      return snapshot;
    } catch (error) {
      const failedAtMs = this.nowFn();
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[agy-vitals] Win32ProcessProbe CIM query failed: ${message}\n`);
      return {
        mode: this.mode,
        supported: this.supported,
        capturedAt: new Date(failedAtMs).toISOString(),
        capturedAtMs: failedAtMs,
        fromCache: false,
        processes: [],
        error: message,
      };
    } finally {
      this.cimInFlight = null;
    }
  }

  async listListeningPorts(
    pids: readonly number[],
    options?: PortProbeOptions,
  ): Promise<ListeningPortInfo[]> {
    const cleanPids = sanitizeWin32Pids(pids);
    if (cleanPids.length === 0) {
      return [];
    }

    const cleanPidSet = new Set<number>(cleanPids);
    const cached = this.readFreshPortCache(cleanPids, cleanPidSet, options?.forceRefresh);
    if (cached !== null) {
      return cached;
    }

    while (this.portInFlight !== null) {
      const inFlight = this.portInFlight;
      const inFlightPorts = await inFlight.promise;
      if (cleanPids.every((pid) => inFlight.pidSet.has(pid))) {
        return inFlightPorts.filter((port) => cleanPidSet.has(port.owningProcess));
      }
      const postWaitCache = this.readFreshPortCache(cleanPids, cleanPidSet, options?.forceRefresh);
      if (postWaitCache !== null) {
        return postWaitCache;
      }
    }

    const promise = this.executePortQuery(cleanPids, cleanPidSet);
    this.portInFlight = { pidSet: cleanPidSet, promise };
    return promise;
  }

  private readFreshPortCache(
    cleanPids: readonly number[],
    cleanPidSet: ReadonlySet<number>,
    forceRefresh?: boolean,
  ): ListeningPortInfo[] | null {
    if (forceRefresh || this.lastPortCache === null) {
      return null;
    }
    const nowMs = this.nowFn();
    if (nowMs - this.lastPortCache.capturedAtMs >= this.portCooldownMs) {
      return null;
    }
    const cacheCoversAll = cleanPids.every((pid) => this.lastPortCache?.pidSet.has(pid));
    if (!cacheCoversAll) {
      return null;
    }
    return this.lastPortCache.ports.filter((port) => cleanPidSet.has(port.owningProcess));
  }

  private async executePortQuery(
    cleanPids: readonly number[],
    cleanPidSet: ReadonlySet<number>,
  ): Promise<ListeningPortInfo[]> {
    try {
      const script = buildWin32NetTcpListenScript(cleanPids);
      const execOptions: ExecFileOptions = {
        encoding: "utf8",
        maxBuffer: this.maxBufferBytes,
        timeout: this.portTimeoutMs,
        windowsHide: true,
      };
      const { stdout } = await this.execFileFn(
        this.powershellPath,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        execOptions,
      );
      const ports = parseWin32NetTcpJson(stdout);
      this.lastPortCache = {
        pidSet: cleanPidSet,
        capturedAtMs: this.nowFn(),
        ports,
      };
      return ports;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[agy-vitals] Win32ProcessProbe NetTCP query failed: ${message}\n`);
      // Record empty cooldown entry so failing/timed-out probes do not re-trigger on every 2.5s poll.
      this.lastPortCache = {
        pidSet: cleanPidSet,
        capturedAtMs: this.nowFn(),
        ports: [],
      };
      return [];
    } finally {
      this.portInFlight = null;
    }
  }
}
