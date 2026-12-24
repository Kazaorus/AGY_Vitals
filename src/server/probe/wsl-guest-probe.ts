import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  WSL_GUEST_COOLDOWN_MS,
  WSL_GUEST_DISTRO_TTL_MS,
  WSL_GUEST_MAX_BUFFER_BYTES,
  WSL_GUEST_MAX_CMDLINE_BYTES,
  WSL_GUEST_MAX_COMM_CHARS,
  WSL_GUEST_MAX_SCAN_PIDS,
  WSL_GUEST_TIMEOUT_MS,
  type WslGuestStdinKind,
} from "../../shared/index";
import { safeLogStderr } from "../safe-stderr";
import type {
  IWslGuestProbe,
  WslExecFileAsyncFn,
  WslExecFileOptions,
  WslGuestProbeOptions,
  WslGuestProcessRecord,
  WslGuestSnapshot,
} from "./types";

const WSL_DISTRO_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const DECIMAL_UINT_RE = /^\d+$/;
const SOCKET_INODE_RE = /socket:\[(\d+)\]/;
const WSL_GUEST_MAX_WCHAN_CHARS = 64;

const execFilePromisified = promisify(execFile);

const defaultWslExecFileAsync: WslExecFileAsyncFn = (file, args, options) =>
  execFilePromisified(file, [...args], options);

/**
 * Static, zero-interpolation, read-only POSIX /bin/sh script executed inside an already-running
 * WSL2 distro via `wsl.exe -d <distro> --exec /bin/sh -c <script>`.
 * Uses only /proc and basic POSIX utilities (no ss, lsof, python3, or awk required).
 */
export const WSL_GUEST_PROC_SCRIPT = [
  "SELF=$$",
  "echo '===AGY_TCP==='",
  "HAS_TCP=0",
  "if [ -r /proc/net/tcp ]; then",
  "  cat /proc/net/tcp 2>/dev/null",
  "  grep -q ' 01 ' /proc/net/tcp 2>/dev/null && HAS_TCP=1",
  "fi",
  "if [ -r /proc/net/tcp6 ]; then",
  "  cat /proc/net/tcp6 2>/dev/null",
  "  [ \"$HAS_TCP\" -eq 0 ] && grep -q ' 01 ' /proc/net/tcp6 2>/dev/null && HAS_TCP=1",
  "fi",
  "echo '===AGY_PROC==='",
  "COUNT=0",
  "for d in /proc/[0-9]*; do",
  '  [ -d "$d" ] || continue',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
  '  p="${d#/proc/}"',
  '  [ "$p" = "$SELF" ] && continue',
  `  cmd=$(head -c ${WSL_GUEST_MAX_CMDLINE_BYTES} "$d/cmdline" 2>/dev/null | tr '\\000\\r\\n' '   ')`,
  '  [ -n "$cmd" ] || continue',
  `  COUNT=$((COUNT + 1)); [ "$COUNT" -le ${WSL_GUEST_MAX_SCAN_PIDS} ] || break`,
  "  stat=$(tr '\\r\\n' '  ' < \"$d/stat\" 2>/dev/null) || continue",
  '  echo "P $p"',
  '  echo "S $stat"',
  '  if [ -r "$d/io" ]; then',
  '    rb=""; wb=""',
  '    while IFS=" " read -r k v _; do',
  '      case "$k" in',
  '        read_bytes:) rb="$v" ;;',
  '        write_bytes:) wb="$v" ;;',
  "      esac",
  '    done < "$d/io" 2>/dev/null',
  '    [ -n "$rb" ] && [ -n "$wb" ] && echo "I $rb $wb"',
  "  fi",
  "  wc=$(tr '\\r\\n' '  ' < \"$d/wchan\" 2>/dev/null || echo \"\")",
  '  [ -n "$wc" ] && echo "W $wc"',
  "  f0=$(readlink \"$d/fd/0\" 2>/dev/null | tr '\\r\\n' '  ')",
  '  [ -n "$f0" ] && echo "F0 $f0"',
  '  if [ "$HAS_TCP" -eq 1 ]; then',
  "    sk=$(readlink \"$d\"/fd/* 2>/dev/null | grep '^socket:\\[[0-9][0-9]*\\]$' | head -n 64 | tr '\\n' ',')",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
  '    sk="${sk%,}"',
  '    [ -n "$sk" ] && echo "SK $sk"',
  "  fi",
  '  echo "C $cmd"',
  "done",
  "echo '===AGY_END==='",
].join("\n");

/**
 * Strictly validates a WSL distro name against a safe allowlist.
 * Rejects leading hyphens, spaces, quotes, control characters, and path separators.
 */
export function isValidWslDistroName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > 128) {
    return false;
  }
  return WSL_DISTRO_NAME_RE.test(name);
}

/**
 * Decodes stdout from wsl.exe handling UTF-16LE (with or without BOM) and UTF-8 (WSL_UTF8=1).
 * Strips leading BOM and NUL characters.
 */
export function decodeWslOutput(raw: Buffer | string): string {
  if (typeof raw === "string") {
    return raw.replace(/^\uFEFF/, "").replaceAll("\u0000", "");
  }
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    return "";
  }

  let decoded: string;
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    decoded = raw.subarray(2).toString("utf16le");
  } else if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    decoded = raw.subarray(3).toString("utf8");
  } else {
    let nulCount = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0x00) {
        nulCount++;
      }
    }
    if (nulCount * 5 > raw.length) {
      decoded = raw.toString("utf16le");
    } else {
      decoded = raw.toString("utf8");
    }
  }

  return decoded.replace(/^\uFEFF/, "").replaceAll("\u0000", "");
}

function parseBigIntCounter(raw: string | undefined): bigint | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!DECIMAL_UINT_RE.test(trimmed)) {
    return undefined;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return undefined;
  }
}

function mapFd0ToStdinKind(target: string | undefined): WslGuestStdinKind {
  if (!target || target.trim().length === 0) {
    return "unknown";
  }
  const trimmed = target.trim();
  if (trimmed === "/dev/null") {
    return "dev_null";
  }
  if (trimmed.startsWith("pipe:[")) {
    return "pipe";
  }
  if (trimmed.startsWith("/dev/pts/") || trimmed.startsWith("/dev/tty")) {
    return "tty";
  }
  if (trimmed.startsWith("socket:[")) {
    return "socket";
  }
  return "other";
}

function parseProcStatLine(line: string): {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  utimeTicks: bigint;
  stimeTicks: bigint;
} | null {
  const openIdx = line.indexOf("(");
  const closeIdx = line.lastIndexOf(")");
  if (openIdx <= 0 || closeIdx <= openIdx) {
    return null;
  }

  const pidStr = line.slice(0, openIdx).trim();
  const pid = Number.parseInt(pidStr, 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }

  const rawComm = line.slice(openIdx + 1, closeIdx);
  const comm =
    rawComm.length > WSL_GUEST_MAX_COMM_CHARS
      ? rawComm.slice(0, WSL_GUEST_MAX_COMM_CHARS)
      : rawComm;

  const restTokens = line
    .slice(closeIdx + 1)
    .trim()
    .split(/\s+/);
  // After ')': index 0=state(field 3), 1=ppid(field 4), ..., 11=utime(field 14), 12=stime(field 15)
  if (restTokens.length < 13) {
    return null;
  }

  const state = restTokens[0] ?? "";
  const ppid = Number.parseInt(restTokens[1] ?? "0", 10);
  const utimeTicks = parseBigIntCounter(restTokens[11]) ?? 0n;
  const stimeTicks = parseBigIntCounter(restTokens[12]) ?? 0n;

  return {
    pid,
    comm,
    state,
    ppid: Number.isInteger(ppid) && ppid >= 0 ? ppid : 0,
    utimeTicks,
    stimeTicks,
  };
}

function parseProcNetTcpLine(line: string, outInodes: Set<string>): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("sl")) {
    return false;
  }
  const cols = trimmed.split(/\s+/);
  if (cols.length < 10) {
    return false;
  }
  // Field 3 (index 3) is socket state: "01" === TCP_ESTABLISHED (retain 127.0.0.1 loopback).
  if (cols[3] !== "01") {
    return false;
  }
  const inode = cols[9];
  if (inode && DECIMAL_UINT_RE.test(inode) && inode !== "0") {
    outInodes.add(inode);
    return true;
  }
  return false;
}

/**
 * Parses raw stdout from `WSL_GUEST_PROC_SCRIPT` into a structured `WslGuestSnapshot`.
 * Fails open with `probeStatus: "error"` if the end marker `===AGY_END===` is missing.
 */
export function parseWslProcSnapshot(
  rawOutput: string,
  distro: string,
  capturedAtMs: number,
): WslGuestSnapshot {
  const lines = rawOutput.split(/\r?\n/);
  const hasEndMarker = lines.some((l) => l.trim() === "===AGY_END===");
  if (!hasEndMarker) {
    return {
      distro,
      capturedAtMs,
      fromCache: false,
      probeStatus: "error",
      processes: [],
      establishedTcpInodes: new Set<string>(),
      totalEstablishedTcpCount: 0,
      error: "Truncated WSL guest /proc snapshot (missing ===AGY_END=== marker)",
    };
  }

  let section: "none" | "tcp" | "proc" = "none";
  const establishedTcpInodes = new Set<string>();
  let totalEstablishedTcpCount = 0;

  interface MutableProcBuilder {
    pid: number;
    statLine?: string;
    ioReadBytes?: bigint;
    ioWriteBytes?: bigint;
    wchan?: string;
    stdinKind: WslGuestStdinKind;
    socketInodes: string[];
    cmdline: string;
  }

  const processes: WslGuestProcessRecord[] = [];
  const seenPids = new Set<number>();
  let current: MutableProcBuilder | null = null;

  const flushCurrent = (): void => {
    if (!current?.statLine) {
      current = null;
      return;
    }
    const parsedStat = parseProcStatLine(current.statLine);
    if (parsedStat && parsedStat.pid === current.pid) {
      processes.push({
        pid: parsedStat.pid,
        ppid: parsedStat.ppid,
        comm: parsedStat.comm,
        state: parsedStat.state,
        utimeTicks: parsedStat.utimeTicks,
        stimeTicks: parsedStat.stimeTicks,
        ioReadBytes: current.ioReadBytes,
        ioWriteBytes: current.ioWriteBytes,
        wchan: current.wchan,
        stdinKind: current.stdinKind,
        socketInodes: current.socketInodes,
        cmdline: current.cmdline,
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "===AGY_TCP===") {
      flushCurrent();
      section = "tcp";
      continue;
    }
    if (trimmed === "===AGY_PROC===") {
      flushCurrent();
      section = "proc";
      continue;
    }
    if (trimmed === "===AGY_END===") {
      flushCurrent();
      break;
    }

    if (section === "tcp") {
      if (parseProcNetTcpLine(trimmed, establishedTcpInodes)) {
        totalEstablishedTcpCount++;
      }
      continue;
    }

    if (section !== "proc") {
      continue;
    }

    if (rawLine.startsWith("P ")) {
      flushCurrent();
      const pid = Number.parseInt(rawLine.slice(2).trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && !seenPids.has(pid)) {
        seenPids.add(pid);
        current = {
          pid,
          stdinKind: "unknown",
          socketInodes: [],
          cmdline: "",
        };
      }
    } else if (!current) {
    } else if (rawLine.startsWith("S ")) {
      if (current.statLine === undefined) {
        current.statLine = rawLine.slice(2);
      }
    } else if (rawLine.startsWith("I ")) {
      if (current.ioReadBytes === undefined && current.ioWriteBytes === undefined) {
        const parts = rawLine.slice(2).trim().split(/\s+/);
        const rb = parseBigIntCounter(parts[0]);
        const wb = parseBigIntCounter(parts[1]);
        if (rb !== undefined && wb !== undefined) {
          current.ioReadBytes = rb;
          current.ioWriteBytes = wb;
        }
      }
    } else if (rawLine.startsWith("W ")) {
      if (current.wchan === undefined) {
        const wc = rawLine.slice(2).trim();
        current.wchan =
          wc.length > 0 && wc !== "0" ? wc.slice(0, WSL_GUEST_MAX_WCHAN_CHARS) : undefined;
      }
    } else if (rawLine.startsWith("F0 ")) {
      if (current.stdinKind === "unknown") {
        current.stdinKind = mapFd0ToStdinKind(rawLine.slice(3));
      }
    } else if (rawLine.startsWith("SK ")) {
      if (current.socketInodes.length === 0) {
        const rawList = rawLine.slice(3).trim();
        if (rawList.length > 0) {
          for (const token of rawList.split(",")) {
            const clean = token.trim();
            const m = SOCKET_INODE_RE.exec(clean);
            const ino = m ? m[1] : clean;
            if (ino && DECIMAL_UINT_RE.test(ino)) {
              current.socketInodes.push(ino);
            }
          }
        }
      }
    } else if (rawLine.startsWith("C ")) {
      if (current.cmdline.length === 0) {
        current.cmdline = rawLine.slice(2).trim();
      }
    }
  }

  flushCurrent();

  return {
    distro,
    capturedAtMs,
    fromCache: false,
    probeStatus: "ok",
    processes,
    establishedTcpInodes,
    totalEstablishedTcpCount,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { killed?: unknown; code?: unknown; signal?: unknown };
  if (err.killed === true) {
    return true;
  }
  if (err.code === "ETIMEDOUT") {
    return true;
  }
  return false;
}

function parseDefaultDistroFromVerbose(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("*")) {
      continue;
    }
    const afterStar = trimmed.slice(1).trim();
    const firstToken = afterStar.split(/\s+/)[0];
    if (firstToken && isValidWslDistroName(firstToken)) {
      return firstToken;
    }
  }
  return undefined;
}

function makeUnavailableSnapshot(
  distro: string,
  capturedAtMs: number,
  error?: string,
): WslGuestSnapshot {
  return {
    distro,
    capturedAtMs,
    fromCache: false,
    probeStatus: "unavailable",
    processes: [],
    establishedTcpInodes: new Set<string>(),
    totalEstablishedTcpCount: 0,
    ...(error ? { error } : {}),
  };
}

/**
 * On-demand, read-only WSL2 guest-side /proc probe for Windows hosts.
 * Guarantees stopped distros are NEVER cold-started via a strict allowlist and
 * 15s-TTL `wsl.exe --list --running --quiet` pre-flight check.
 */
export class WslGuestProbe implements IWslGuestProbe {
  readonly supported = true;

  private readonly execFileFn: WslExecFileAsyncFn;
  private readonly nowFn: () => number;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly distroTtlMs: number;
  private readonly maxBufferBytes: number;
  private readonly wslPath: string;

  private runningDistrosCache: { capturedAtMs: number; distros: string[] } | null = null;
  private runningDistrosInFlight: Promise<string[]> | null = null;

  private defaultDistroCache: { capturedAtMs: number; distro: string | undefined } | null = null;
  private defaultDistroInFlight: Promise<string | undefined> | null = null;

  private readonly lastSnapshotByDistro = new Map<string, WslGuestSnapshot>();
  private readonly inFlightByDistro = new Map<string, Promise<WslGuestSnapshot>>();

  constructor(options: WslGuestProbeOptions = {}) {
    this.execFileFn = options.execFileFn ?? defaultWslExecFileAsync;
    this.nowFn = options.nowFn ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? WSL_GUEST_COOLDOWN_MS;
    this.timeoutMs = options.timeoutMs ?? WSL_GUEST_TIMEOUT_MS;
    this.distroTtlMs = options.distroTtlMs ?? WSL_GUEST_DISTRO_TTL_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? WSL_GUEST_MAX_BUFFER_BYTES;
    this.wslPath = options.wslPath ?? "wsl.exe";
  }

  private buildExecOptions(): WslExecFileOptions {
    return {
      encoding: "buffer",
      maxBuffer: this.maxBufferBytes,
      timeout: this.timeoutMs,
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: "1" },
    };
  }

  private async listRunningDistros(forceRefresh = false): Promise<string[]> {
    const nowMs = this.nowFn();
    if (
      !forceRefresh &&
      this.runningDistrosCache !== null &&
      nowMs - this.runningDistrosCache.capturedAtMs < this.distroTtlMs
    ) {
      return this.runningDistrosCache.distros;
    }

    if (this.runningDistrosInFlight !== null) {
      return this.runningDistrosInFlight;
    }

    const promise = (async () => {
      try {
        const { stdout } = await this.execFileFn(
          this.wslPath,
          ["--list", "--running", "--quiet"],
          this.buildExecOptions(),
        );
        const decoded = decodeWslOutput(stdout);
        const distros: string[] = [];
        for (const line of decoded.split(/\r?\n/)) {
          const name = line.trim();
          if (name.length > 0 && isValidWslDistroName(name)) {
            distros.push(name);
          }
        }
        const capturedAtMs = this.nowFn();
        this.runningDistrosCache = { capturedAtMs, distros };
        return distros;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        safeLogStderr("WslGuestProbe listRunningDistros failed", message);
        const capturedAtMs = this.nowFn();
        this.runningDistrosCache = { capturedAtMs, distros: [] };
        return [];
      } finally {
        this.runningDistrosInFlight = null;
      }
    })();

    this.runningDistrosInFlight = promise;
    return promise;
  }

  private async getDefaultDistroName(forceRefresh = false): Promise<string | undefined> {
    const nowMs = this.nowFn();
    if (
      !forceRefresh &&
      this.defaultDistroCache !== null &&
      nowMs - this.defaultDistroCache.capturedAtMs < this.distroTtlMs
    ) {
      return this.defaultDistroCache.distro;
    }

    if (this.defaultDistroInFlight !== null) {
      return this.defaultDistroInFlight;
    }

    const promise = (async () => {
      try {
        const { stdout } = await this.execFileFn(
          this.wslPath,
          ["--list", "--verbose"],
          this.buildExecOptions(),
        );
        const decoded = decodeWslOutput(stdout);
        const distro = parseDefaultDistroFromVerbose(decoded);
        const capturedAtMs = this.nowFn();
        this.defaultDistroCache = { capturedAtMs, distro };
        return distro;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        safeLogStderr("WslGuestProbe getDefaultDistroName failed", message);
        const capturedAtMs = this.nowFn();
        this.defaultDistroCache = { capturedAtMs, distro: undefined };
        return undefined;
      } finally {
        this.defaultDistroInFlight = null;
      }
    })();

    this.defaultDistroInFlight = promise;
    return promise;
  }

  async sampleDistro(
    requestedDistro?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<WslGuestSnapshot> {
    const forceRefresh = options?.forceRefresh === true;

    // 1. Validate explicit distro name BEFORE any wsl.exe invocation (never fall back).
    if (requestedDistro !== undefined) {
      if (!isValidWslDistroName(requestedDistro)) {
        return makeUnavailableSnapshot("", this.nowFn(), "Invalid WSL distro name");
      }
    }

    // 2. Confirm target distro is already running (physical guard against cold-starting).
    const runningDistros = await this.listRunningDistros(forceRefresh);
    if (runningDistros.length === 0) {
      return makeUnavailableSnapshot(
        requestedDistro ?? "",
        this.nowFn(),
        "No running WSL2 distros",
      );
    }

    let targetDistro: string | undefined;
    if (requestedDistro !== undefined) {
      const lowerReq = requestedDistro.toLowerCase();
      targetDistro = runningDistros.find((d) => d.toLowerCase() === lowerReq);
      if (!targetDistro) {
        return makeUnavailableSnapshot(
          requestedDistro,
          this.nowFn(),
          "Requested WSL2 distro is not running",
        );
      }
    } else if (runningDistros.length === 1) {
      targetDistro = runningDistros[0];
    } else {
      const defaultDistro = await this.getDefaultDistroName(forceRefresh);
      if (defaultDistro) {
        const lowerDef = defaultDistro.toLowerCase();
        targetDistro = runningDistros.find((d) => d.toLowerCase() === lowerDef);
      }
      if (!targetDistro) {
        return makeUnavailableSnapshot(
          "",
          this.nowFn(),
          "Multiple running WSL2 distros without a running default",
        );
      }
    }

    // 3. Per-distro cooldown cache & in-flight dedupe keyed by normalized lowercase name.
    const cacheKey = targetDistro.toLowerCase();
    const nowMs = this.nowFn();
    const cached = this.lastSnapshotByDistro.get(cacheKey);
    if (!forceRefresh && cached !== undefined && nowMs - cached.capturedAtMs < this.cooldownMs) {
      return {
        ...cached,
        fromCache: true,
      };
    }

    const existingInFlight = this.inFlightByDistro.get(cacheKey);
    if (existingInFlight !== undefined) {
      return existingInFlight;
    }

    const promise = this.executeGuestProcScan(targetDistro, cacheKey);
    this.inFlightByDistro.set(cacheKey, promise);
    return promise;
  }

  private async executeGuestProcScan(distro: string, cacheKey: string): Promise<WslGuestSnapshot> {
    try {
      const { stdout } = await this.execFileFn(
        this.wslPath,
        ["-d", distro, "--exec", "/bin/sh", "-c", WSL_GUEST_PROC_SCRIPT],
        this.buildExecOptions(),
      );
      const decoded = decodeWslOutput(stdout);
      const capturedAtMs = this.nowFn();
      const snapshot = parseWslProcSnapshot(decoded, distro, capturedAtMs);
      this.lastSnapshotByDistro.set(cacheKey, snapshot);
      return snapshot;
    } catch (error) {
      const failedAtMs = this.nowFn();
      const message = error instanceof Error ? error.message : String(error);
      const probeStatus = isTimeoutError(error) ? "timeout" : "error";
      safeLogStderr(`WslGuestProbe sampleDistro(${distro}) ${probeStatus}`, message);
      return {
        distro,
        capturedAtMs: failedAtMs,
        fromCache: false,
        probeStatus,
        processes: [],
        establishedTcpInodes: new Set<string>(),
        totalEstablishedTcpCount: 0,
        error: message,
      };
    } finally {
      this.inFlightByDistro.delete(cacheKey);
    }
  }
}

/**
 * Lightweight no-op WSL2 guest probe used on non-Windows platforms.
 */
export class NoopWslGuestProbe implements IWslGuestProbe {
  readonly supported = false;
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = Date.now) {
    this.nowFn = nowFn;
  }

  async sampleDistro(requestedDistro?: string): Promise<WslGuestSnapshot> {
    return makeUnavailableSnapshot(requestedDistro ?? "", this.nowFn());
  }
}
