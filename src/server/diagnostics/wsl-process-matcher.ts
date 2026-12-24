import {
  WSL_GUEST_MAX_COMM_CHARS,
  type WslGuestDiagnostics,
  type WslGuestStdinKind,
} from "../../shared/index";
import type { WslGuestProcessRecord, WslGuestSnapshot, WslGuestTaskSample } from "../probe/types";
import { isValidWslDistroName } from "../probe/wsl-guest-probe";
import { stripAntigravityPowerShellPreamble } from "./process-matcher";

const SHELL_COMMS = new Set(["sh", "bash", "dash", "zsh", "ash", "fish", "ksh", "csh", "tcsh"]);
const NETWORK_FALLBACK_COMMS = new Set(["ssh", "curl", "wget", "nc", "ncat", "socat"]);
const EXPLICIT_READ_WCHANS = new Set(["pipe_read", "anon_pipe_read", "n_tty_read", "tty_read"]);
const BLOCKING_WAIT_WCHANS = new Set([
  "pipe_read",
  "anon_pipe_read",
  "n_tty_read",
  "tty_read",
  "do_poll",
]);
const NOISE_TOKENS = new Set([
  "bash",
  "sh",
  "dash",
  "zsh",
  "env",
  "exec",
  "cd",
  "-c",
  "-lc",
  "-ic",
  "-e",
  "--",
  "wsl",
  "wsl.exe",
  "&&",
  "||",
  ";",
]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface TokenizedCommand {
  tokens: string[];
}

function tokenizeQuoteAware(input: string): TokenizedCommand {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let inToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && input[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }

  return { tokens };
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function unwrapShellAndNoise(rawCommand: string): string {
  let cmd = stripOuterQuotes(rawCommand);

  // Strip outer bash -lc "..." or sh -c "..." wrapper.
  const shellWrap =
    /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|dash|zsh)\s+-(?:l|i|e|x)*c\s+([\s\S]+)$/i.exec(cmd);
  if (shellWrap?.[1]) {
    cmd = stripOuterQuotes(shellWrap[1]);
  }

  // Strip leading `cd ... &&` clauses.
  let prev = "";
  while (cmd !== prev) {
    prev = cmd;
    cmd = cmd.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s&;]+)\s*&&\s*/i, "").trim();
  }

  // Strip leading KEY=VAL environment assignments.
  const parts = tokenizeQuoteAware(cmd).tokens;
  let idx = 0;
  while (idx < parts.length && ENV_ASSIGN_RE.test(parts[idx] ?? "")) {
    idx++;
  }
  if (idx > 0 && idx < parts.length) {
    cmd = parts.slice(idx).join(" ");
  }

  return cmd.trim();
}

function isWslExecutableToken(token: string): boolean {
  const normalized = token.replace(/\\/g, "/").toLowerCase();
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base === "wsl" || base === "wsl.exe";
}

function isValueOptionFlag(flag: string): boolean {
  return (
    flag === "-d" ||
    flag === "--distribution" ||
    flag === "-u" ||
    flag === "--user" ||
    flag === "--cd" ||
    flag === "--shell-type"
  );
}

/**
 * Extracts explicit WSL distro name (strictly validated) and normalized Linux command
 * from a Windows `wsl.exe` command line, reusing `stripAntigravityPowerShellPreamble()`.
 */
export function extractWslLaunchArgs(win32CommandLine: string): {
  explicitDistro?: string;
  distroInvalid: boolean;
  linuxCommand: string;
} {
  const stripped = stripAntigravityPowerShellPreamble(win32CommandLine);
  const { tokens } = tokenizeQuoteAware(stripped);

  const wslIdx = tokens.findIndex((t) => isWslExecutableToken(t));
  if (wslIdx < 0) {
    return {
      distroInvalid: false,
      linuxCommand: unwrapShellAndNoise(stripped),
    };
  }

  let explicitDistro: string | undefined;
  let distroInvalid = false;
  let cmdStartIdx = tokens.length;

  let i = wslIdx + 1;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";

    if (token === "--" || token === "-e" || token === "--exec") {
      cmdStartIdx = i + 1;
      break;
    }

    if (token === "-d" || token === "--distribution") {
      const candidate = tokens[i + 1];
      if (candidate !== undefined && isValidWslDistroName(candidate)) {
        explicitDistro = candidate;
      } else {
        explicitDistro = undefined;
        distroInvalid = true;
      }
      i += 2;
      continue;
    }

    if (token.startsWith("--distribution=")) {
      const candidate = token.slice("--distribution=".length);
      if (isValidWslDistroName(candidate)) {
        explicitDistro = candidate;
      } else {
        explicitDistro = undefined;
        distroInvalid = true;
      }
      i++;
      continue;
    }

    if (isValueOptionFlag(token)) {
      i += 2;
      continue;
    }

    if (token.startsWith("-")) {
      i++;
      continue;
    }

    cmdStartIdx = i;
    break;
  }

  const rawLinuxCmd = tokens.slice(cmdStartIdx).join(" ");
  return {
    ...(explicitDistro !== undefined ? { explicitDistro } : {}),
    distroInvalid,
    linuxCommand: unwrapShellAndNoise(rawLinuxCmd),
  };
}

function normalizeForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function extractDistinctiveTokens(value: string): string[] {
  const normalized = normalizeForMatch(value);
  if (normalized.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of normalized.split(/[\s;|&()]+/)) {
    const tok = stripOuterQuotes(raw);
    if (tok.length < 2 || NOISE_TOKENS.has(tok) || ENV_ASSIGN_RE.test(tok)) {
      continue;
    }
    if (!seen.has(tok)) {
      seen.add(tok);
      result.push(tok);
    }
  }
  return result;
}

function sanitizeCommBasename(rawComm: string): string {
  const normalized = rawComm.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).trim();
  const safe = base.length > 0 ? base : "unknown";
  return safe.length > WSL_GUEST_MAX_COMM_CHARS ? safe.slice(0, WSL_GUEST_MAX_COMM_CHARS) : safe;
}

function buildChildrenMap(
  processes: readonly WslGuestProcessRecord[],
): Map<number, WslGuestProcessRecord[]> {
  const children = new Map<number, WslGuestProcessRecord[]>();
  for (const proc of processes) {
    let list = children.get(proc.ppid);
    if (!list) {
      list = [];
      children.set(proc.ppid, list);
    }
    list.push(proc);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.pid - b.pid);
  }
  return children;
}

function collectSubtreeWithDepth(
  root: WslGuestProcessRecord,
  childrenByPpid: Map<number, WslGuestProcessRecord[]>,
): Array<{ proc: WslGuestProcessRecord; depth: number }> {
  const visited = new Set<number>();
  const result: Array<{ proc: WslGuestProcessRecord; depth: number }> = [];
  const queue: Array<{ proc: WslGuestProcessRecord; depth: number }> = [{ proc: root, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current.proc.pid)) {
      continue;
    }
    visited.add(current.proc.pid);
    result.push(current);

    const children = childrenByPpid.get(current.proc.pid);
    if (children) {
      for (const child of children) {
        if (!visited.has(child.pid)) {
          queue.push({ proc: child, depth: current.depth + 1 });
        }
      }
    }
  }

  return result;
}

function isShellProcess(proc: WslGuestProcessRecord): boolean {
  return SHELL_COMMS.has(sanitizeCommBasename(proc.comm).toLowerCase());
}

function selectRepresentativeLeaf(
  subtree: readonly { proc: WslGuestProcessRecord; depth: number }[],
  childrenByPpid: Map<number, WslGuestProcessRecord[]>,
  hasSubtreeGrowth: boolean,
): WslGuestProcessRecord {
  const byPidAsc = (a: { proc: WslGuestProcessRecord }, b: { proc: WslGuestProcessRecord }) =>
    a.proc.pid - b.proc.pid;

  // Priority 1: Active CPU/I/O growth when previous counters are available.
  if (hasSubtreeGrowth) {
    const runningNonShell = subtree
      .filter((e) => !isShellProcess(e.proc) && e.proc.state === "R")
      .sort(byPidAsc);
    if (runningNonShell[0]) {
      return runningNonShell[0].proc;
    }
    const highestCpu = [...subtree].sort((a, b) => {
      const aShell = isShellProcess(a.proc) ? 1 : 0;
      const bShell = isShellProcess(b.proc) ? 1 : 0;
      if (aShell !== bShell) {
        return aShell - bShell;
      }
      const aTicks = a.proc.utimeTicks + a.proc.stimeTicks;
      const bTicks = b.proc.utimeTicks + b.proc.stimeTicks;
      if (aTicks !== bTicks) {
        return bTicks > aTicks ? 1 : -1;
      }
      if (a.depth !== b.depth) {
        return b.depth - a.depth;
      }
      return a.proc.pid - b.proc.pid;
    });
    if (highestCpu[0]) {
      return highestCpu[0].proc;
    }
  }

  // Priority 2: Explicit stdin/pipe read wait (excluding /dev/null).
  const explicitReadWait = subtree
    .filter(
      (e) =>
        e.proc.wchan !== undefined &&
        EXPLICIT_READ_WCHANS.has(e.proc.wchan) &&
        e.proc.stdinKind !== "dev_null",
    )
    .sort((a, b) => {
      if (a.depth !== b.depth) {
        return b.depth - a.depth;
      }
      return a.proc.pid - b.proc.pid;
    });
  if (explicitReadWait[0]) {
    return explicitReadWait[0].proc;
  }

  // Priority 3: do_poll wait (excluding /dev/null).
  const pollWait = subtree
    .filter((e) => e.proc.wchan === "do_poll" && e.proc.stdinKind !== "dev_null")
    .sort((a, b) => {
      if (a.depth !== b.depth) {
        return b.depth - a.depth;
      }
      return a.proc.pid - b.proc.pid;
    });
  if (pollWait[0]) {
    return pollWait[0].proc;
  }

  // Priority 4: Deepest non-shell leaf node (tie-break by PID ascending).
  const nonShellLeaves = subtree
    .filter((e) => {
      if (isShellProcess(e.proc)) {
        return false;
      }
      const children = childrenByPpid.get(e.proc.pid) ?? [];
      return children.length === 0;
    })
    .sort((a, b) => {
      if (a.depth !== b.depth) {
        return b.depth - a.depth;
      }
      return a.proc.pid - b.proc.pid;
    });
  if (nonShellLeaves[0]) {
    return nonShellLeaves[0].proc;
  }

  // Fallback: deepest node regardless of shell status, tie-break by PID ascending.
  const deepest = [...subtree].sort((a, b) => {
    if (a.depth !== b.depth) {
      return b.depth - a.depth;
    }
    return a.proc.pid - b.proc.pid;
  });
  return deepest[0]?.proc ?? subtree[0].proc;
}

function classifyRootStateBucket(leaf: WslGuestProcessRecord): "waiting" | "active_or_detached" {
  if (
    leaf.wchan !== undefined &&
    BLOCKING_WAIT_WCHANS.has(leaf.wchan) &&
    leaf.stdinKind !== "dev_null"
  ) {
    return "waiting";
  }
  if (leaf.state === "R" || leaf.stdinKind === "dev_null") {
    return "active_or_detached";
  }
  return "active_or_detached";
}

function isDescendantOf(
  candidate: WslGuestProcessRecord,
  possibleAncestor: WslGuestProcessRecord,
  byPid: Map<number, WslGuestProcessRecord>,
): boolean {
  const visited = new Set<number>();
  let currentPpid = candidate.ppid;
  while (currentPpid > 0 && !visited.has(currentPpid)) {
    if (currentPpid === possibleAncestor.pid) {
      return true;
    }
    visited.add(currentPpid);
    const parent = byPid.get(currentPpid);
    if (!parent) {
      break;
    }
    currentPpid = parent.ppid;
  }
  return false;
}

/**
 * Matches a Windows wsl.exe task to its Linux process subtree purely in server memory.
 * Returns a strictly redacted `WslGuestDiagnostics` payload with raw `cmdline` excluded.
 */
export function matchWslGuestSubtree(params: {
  snapshot: WslGuestSnapshot;
  win32CommandLine?: string;
  previousLeafPid?: number;
  previousCounters?: { cpuTicks: bigint; ioBytes: bigint };
}): WslGuestTaskSample {
  const { snapshot, win32CommandLine, previousCounters } = params;
  const sampledAt = new Date(snapshot.capturedAtMs).toISOString();

  if (snapshot.probeStatus !== "ok") {
    const diagnostics: WslGuestDiagnostics = {
      probeStatus: snapshot.probeStatus,
      verdict: "inconclusive",
      ...(snapshot.distro.length > 0 ? { distro: snapshot.distro } : {}),
      sampledAt,
      consecutiveZeroGrowth: 0,
    };
    return { diagnostics, sampledAtMs: snapshot.capturedAtMs };
  }

  const eligible = snapshot.processes.filter((p) => p.pid > 1 && p.state !== "Z");
  if (eligible.length === 0) {
    return {
      diagnostics: {
        probeStatus: "no_match",
        verdict: "inconclusive",
        ...(snapshot.distro.length > 0 ? { distro: snapshot.distro } : {}),
        sampledAt,
        consecutiveZeroGrowth: 0,
      },
      sampledAtMs: snapshot.capturedAtMs,
    };
  }

  const { linuxCommand } = extractWslLaunchArgs(win32CommandLine ?? "");
  const normTarget = normalizeForMatch(linuxCommand);
  const targetTokens = extractDistinctiveTokens(linuxCommand);

  if (normTarget.length === 0 && targetTokens.length === 0) {
    return {
      diagnostics: {
        probeStatus: "no_match",
        verdict: "inconclusive",
        ...(snapshot.distro.length > 0 ? { distro: snapshot.distro } : {}),
        sampledAt,
        consecutiveZeroGrowth: 0,
      },
      sampledAtMs: snapshot.capturedAtMs,
    };
  }

  const scored: Array<{ proc: WslGuestProcessRecord; score: number }> = [];
  for (const proc of eligible) {
    const normCmd = normalizeForMatch(proc.cmdline);
    const procComm = sanitizeCommBasename(proc.comm).toLowerCase();
    let score = 0;

    if (normTarget.length >= 8 && normCmd.includes(normTarget)) {
      score += 100 + Math.min(normTarget.length, 64);
    } else if (normCmd.length >= 8 && normTarget.includes(normCmd)) {
      score += 80;
    }

    if (targetTokens.length > 0) {
      const procTokens = new Set([
        ...extractDistinctiveTokens(proc.cmdline),
        ...(procComm.length > 0 ? [procComm] : []),
      ]);
      let overlap = 0;
      for (const tok of targetTokens) {
        if (procTokens.has(tok) || (tok.length >= 4 && normCmd.includes(tok))) {
          overlap++;
        }
      }
      if (overlap > 0) {
        score += overlap * 10;
        if (overlap === targetTokens.length) {
          score += 20;
        }
      }
    }

    if (score > 0) {
      scored.push({ proc, score });
    }
  }

  if (scored.length === 0) {
    return {
      diagnostics: {
        probeStatus: "no_match",
        verdict: "inconclusive",
        ...(snapshot.distro.length > 0 ? { distro: snapshot.distro } : {}),
        sampledAt,
        consecutiveZeroGrowth: 0,
      },
      sampledAtMs: snapshot.capturedAtMs,
    };
  }

  const maxScore = Math.max(...scored.map((s) => s.score));
  const topCandidates = scored
    .filter((s) => s.score === maxScore)
    .map((s) => s.proc)
    .sort((a, b) => a.pid - b.pid);

  const byPid = new Map<number, WslGuestProcessRecord>();
  for (const p of eligible) {
    byPid.set(p.pid, p);
  }

  // Filter out candidates that are descendants of another top candidate (keep mutually non-descendant roots).
  const candidateRoots = topCandidates.filter(
    (cand) =>
      !topCandidates.some((other) => other.pid !== cand.pid && isDescendantOf(cand, other, byPid)),
  );

  const childrenByPpid = buildChildrenMap(eligible);

  // Ambiguity guard: >= 2 mutually non-descendant roots with disagreeing leaf wait/active states.
  if (candidateRoots.length >= 2) {
    const buckets = new Set<string>();
    for (const root of candidateRoots) {
      const sub = collectSubtreeWithDepth(root, childrenByPpid);
      const leaf = selectRepresentativeLeaf(sub, childrenByPpid, false);
      buckets.add(classifyRootStateBucket(leaf));
    }
    if (buckets.size > 1) {
      return {
        diagnostics: {
          probeStatus: "ambiguous",
          verdict: "inconclusive",
          ...(snapshot.distro.length > 0 ? { distro: snapshot.distro } : {}),
          sampledAt,
          consecutiveZeroGrowth: 0,
        },
        sampledAtMs: snapshot.capturedAtMs,
      };
    }
  }

  const matchedRoot = candidateRoots[0] ?? topCandidates[0];
  const subtree = collectSubtreeWithDepth(matchedRoot, childrenByPpid);

  let cpuTicks = 0n;
  let ioBytes = 0n;
  let hasIoCounters = false;
  let totalSocketInodes = 0;
  const matchedTcpInodes = new Set<string>();

  for (const { proc } of subtree) {
    cpuTicks += proc.utimeTicks + proc.stimeTicks;
    if (proc.ioReadBytes !== undefined || proc.ioWriteBytes !== undefined) {
      hasIoCounters = true;
      ioBytes += (proc.ioReadBytes ?? 0n) + (proc.ioWriteBytes ?? 0n);
    }
    totalSocketInodes += proc.socketInodes.length;
    for (const ino of proc.socketInodes) {
      if (snapshot.establishedTcpInodes.has(ino)) {
        matchedTcpInodes.add(ino);
      }
    }
  }

  const hasSubtreeGrowth =
    previousCounters !== undefined &&
    (cpuTicks > previousCounters.cpuTicks || ioBytes > previousCounters.ioBytes);

  const leaf = selectRepresentativeLeaf(subtree, childrenByPpid, hasSubtreeGrowth);

  let establishedTcpCount = matchedTcpInodes.size;
  if (
    totalSocketInodes === 0 &&
    leaf.stdinKind === "unknown" &&
    snapshot.totalEstablishedTcpCount > 0
  ) {
    const leafCommLower = sanitizeCommBasename(leaf.comm).toLowerCase();
    const isNetworkHint =
      NETWORK_FALLBACK_COMMS.has(leafCommLower) ||
      subtree.some((e) =>
        NETWORK_FALLBACK_COMMS.has(sanitizeCommBasename(e.proc.comm).toLowerCase()),
      );
    if (isNetworkHint) {
      establishedTcpCount = snapshot.totalEstablishedTcpCount;
    }
  }

  const stdinKind: WslGuestStdinKind = leaf.stdinKind;
  const diagnostics: WslGuestDiagnostics = {
    probeStatus: "ok",
    verdict: "inconclusive",
    ...(snapshot.distro.length > 0 ? { distro: snapshot.distro } : {}),
    leafPid: leaf.pid,
    leafComm: sanitizeCommBasename(leaf.comm),
    ...(leaf.wchan !== undefined ? { wchan: leaf.wchan } : {}),
    stdinKind,
    establishedTcpCount,
    sampledAt,
    consecutiveZeroGrowth: 0,
  };

  return {
    diagnostics,
    sampledAtMs: snapshot.capturedAtMs,
    rootPid: matchedRoot.pid,
    cpuTicks,
    ioBytes,
    hasIoCounters,
  };
}
