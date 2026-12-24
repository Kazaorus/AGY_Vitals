import {
  type BridgeEvent,
  type OpaqueBoundaryKind,
  ORPHAN_CREATION_EARLY_TOLERANCE_MS,
  ORPHAN_CREATION_MAX_LAG_MS,
  type OsProcessSample,
  PID_TIME_WINDOW_MS,
  type ProbeConfidence,
  type ProcessMatchDimensions,
  type ProcessMatchResult,
  type ProcessTreeCounters,
  type ProcessTreeDigest,
  redactLogForCopy,
} from "../../shared/index";

/**
 * Task metadata input consumed by the OS process attribution matcher.
 */
export interface ProcessMatchTaskInput {
  taskCompositeId: string;
  conversationId: string;
  taskStepIndex: number;
  title: string;
  commandLine?: string;
  startedAt?: string;
  workspaceName?: string;
  hookToolCallId?: string;
  previousRootPid?: number;
}

/**
 * Tuning options and contextual inputs for `matchTasksToProcesses`.
 */
export interface ProcessMatcherOptions {
  selfPid?: number;
  hookEvents?: readonly BridgeEvent[];
  timeWindowMs?: number;
  orphanEarlyToleranceMs?: number;
  orphanMaxLagMs?: number;
}

const MAX_REDACTED_COMMAND_CHARS = 240;
const MAX_HOST_ANCESTOR_HOPS = 8;
const TIE_SCORE_THRESHOLD = 5;
const TIE_TIME_DELTA_THRESHOLD_MS = 1_000;

const CRITICAL_EXCLUDED_PROCESS_NAMES = new Set<string>([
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
  "language_server.exe",
  "agy.exe",
  "code.exe",
  "vmmem",
  "vmmemwsl",
  "wslservice.exe",
]);

const WSL_BOUNDARY_PROCESS_NAMES = new Set<string>(["wsl.exe", "wslhost.exe"]);
const SSH_BOUNDARY_PROCESS_NAMES = new Set<string>(["ssh.exe", "plink.exe"]);
const CONTAINER_BOUNDARY_PROCESS_NAMES = new Set<string>([
  "docker.exe",
  "podman.exe",
  "kubectl.exe",
  "adb.exe",
]);

const LEADING_WSL_CMD_RE = /^(?:["']?[^\s"']*[/\\])?wsl(?:\.exe)?(?:["']?(?:\s|$))/i;
const LEADING_SSH_CMD_RE = /^(?:["']?[^\s"']*[/\\])?(?:ssh|plink)(?:\.exe)?(?:["']?(?:\s|$))/i;
const LEADING_CONTAINER_CMD_RE =
  /^(?:["']?[^\s"']*[/\\])?(?:docker|podman|kubectl|adb)(?:\.exe)?(?:["']?(?:\s|$))/i;

/**
 * Classifies whether a matched process tree or command line crosses an opaque
 * VM, remote SSH, or container proxy boundary without modifying probeConfidence.
 */
export function classifyOpaqueBoundary(
  matchedProcesses: readonly Pick<OsProcessSample, "name">[],
  commandLine?: string,
): OpaqueBoundaryKind {
  let hasRemoteSsh = false;
  let hasContainerProxy = false;

  for (const proc of matchedProcesses) {
    const lowerName = normalizeName(proc.name);
    if (WSL_BOUNDARY_PROCESS_NAMES.has(lowerName)) {
      return "wsl_vm";
    }
    if (SSH_BOUNDARY_PROCESS_NAMES.has(lowerName)) {
      hasRemoteSsh = true;
    } else if (CONTAINER_BOUNDARY_PROCESS_NAMES.has(lowerName)) {
      hasContainerProxy = true;
    }
  }

  if (hasRemoteSsh) {
    return "remote_ssh";
  }
  if (hasContainerProxy) {
    return "container_proxy";
  }

  if (typeof commandLine === "string" && commandLine.trim().length > 0) {
    const stripped = stripAntigravityPowerShellPreamble(commandLine).trim();
    if (LEADING_WSL_CMD_RE.test(stripped)) {
      return "wsl_vm";
    }
    if (LEADING_SSH_CMD_RE.test(stripped)) {
      return "remote_ssh";
    }
    if (LEADING_CONTAINER_CMD_RE.test(stripped)) {
      return "container_proxy";
    }
  }

  return "none";
}

const HOST_ANCHOR_PROCESS_NAMES = new Set<string>([
  "language_server.exe",
  "antigravity.exe",
  "agy.exe",
]);

const SHELL_PROCESS_NAMES = new Set<string>([
  "powershell.exe",
  "pwsh.exe",
  "cmd.exe",
  "bash.exe",
  "sh.exe",
  "zsh.exe",
  "powershell",
  "pwsh",
  "bash",
  "sh",
  "zsh",
]);

const NOISE_COMMAND_TOKENS = new Set<string>([
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "cmd",
  "cmd.exe",
  "node",
  "node.exe",
  "sh",
  "bash",
  "bash.exe",
  "zsh",
  "-command",
  "-c",
  "/c",
  "/k",
  "-noprofile",
  "-noninteractive",
  "-nologo",
  "-executionpolicy",
  "bypass",
  "-windowstyle",
  "hidden",
  "-e",
  "-m",
  "-u",
]);

const GENERIC_DIR_NAMES = new Set<string>(["users", "home", "desktop", "documents", "tmp", "temp"]);

const PS_OUTPUT_ENCODING_PREAMBLE_RE =
  /^try\s*\{[^}]*OutputEncoding[^}]*\}\s*catch\s*(?:\([^)]*\)\s*)?\{[^}]*\}\s*;?\s*/i;

const PS_WRAPPER_EXEC_RE =
  /^(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|\S*(?:powershell|pwsh)(?:\.exe)?)\s+([\s\S]+)$/i;

const PS_FLAG_WITH_VALUE = new Set<string>([
  "-executionpolicy",
  "-ep",
  "-windowstyle",
  "-w",
  "-inputformat",
  "-if",
  "-outputformat",
  "-of",
]);

const PS_STANDALONE_FLAGS = new Set<string>([
  "-noprofile",
  "-nop",
  "-noninteractive",
  "-noni",
  "-nologo",
  "-nol",
  "-sta",
  "-mta",
]);

interface ExclusionContext {
  byPid: Map<number, OsProcessSample>;
  excludedPids: Set<number>;
  hostAnchorPids: Set<number>;
  selfHostParentPid?: number;
}

interface TreeCandidate {
  stage: 1 | 2;
  rootPid: number;
  rootProc: OsProcessSample;
  matchedProcesses: OsProcessSample[];
  descendantPids: number[];
  orphanPids: number[];
  hasOrphanGrandchild: boolean;
  orphanClusterParentPid?: number;
  strippedCommands: string[];
  normalizedCommands: string[];
  normalizedPaths: string[];
  tokenSet: Set<string>;
  counters: ProcessTreeCounters;
  ancestorHitsHost: boolean;
  ancestorHitsSelfHost: boolean;
}

interface TaskHookContext {
  commandPreviews: string[];
  cwds: string[];
}

interface ScoredPair {
  taskIndex: number;
  task: ProcessMatchTaskInput;
  candidate: TreeCandidate;
  dimensions: ProcessMatchDimensions;
  confidence: ProbeConfidence;
  score: number;
  timeDeltaMs: number;
}

function normalizeName(name: string | undefined): string {
  return typeof name === "string" ? name.trim().toLowerCase() : "";
}

function isHostProcessName(lowerName: string): boolean {
  return (
    HOST_ANCHOR_PROCESS_NAMES.has(lowerName) ||
    /^(?:antigravity|language_server|agy)(?:[._-].*)?\.exe$/.test(lowerName)
  );
}

function isShellProcessName(name: string | undefined): boolean {
  return SHELL_PROCESS_NAMES.has(normalizeName(name));
}

function isSelfServerInstance(proc: OsProcessSample): boolean {
  if (typeof proc.commandLine !== "string") {
    return false;
  }
  return proc.commandLine.replace(/\\/g, "/").toLowerCase().includes("agy-vitals/dist/server/");
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) {
    return 0;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function getProcessCreationTimeMs(proc: OsProcessSample): number {
  if (typeof proc.creationTimeMs === "number" && Number.isFinite(proc.creationTimeMs)) {
    return proc.creationTimeMs;
  }
  return parseTimestampMs(proc.creationDateIso);
}

function redactAndTruncateCommand(rawCommandLine: string | undefined): string | undefined {
  if (typeof rawCommandLine !== "string" || rawCommandLine.length === 0) {
    return undefined;
  }
  const redacted = redactLogForCopy(rawCommandLine).trim();
  if (redacted.length === 0) {
    return undefined;
  }
  if (redacted.length <= MAX_REDACTED_COMMAND_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_REDACTED_COMMAND_CHARS - 3)}...`;
}

function unquotePowerShellCommandArg(rawArg: string): {
  text: string;
  quoteStyle: '"' | "'" | null;
} {
  const trimmed = rawArg.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return {
      text: trimmed.slice(1, -1).replace(/\\"/g, '"'),
      quoteStyle: '"',
    };
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return {
      text: trimmed.slice(1, -1).replace(/''/g, "'"),
      quoteStyle: "'",
    };
  }
  return { text: trimmed, quoteStyle: null };
}

function extractPowerShellCommandPayload(rest: string): string | undefined {
  let cursor = 0;
  const len = rest.length;

  while (cursor < len) {
    while (cursor < len && /\s/.test(rest[cursor])) {
      cursor += 1;
    }
    if (cursor >= len) {
      return undefined;
    }

    const tokenStart = cursor;
    while (cursor < len && !/\s/.test(rest[cursor])) {
      cursor += 1;
    }
    const tokenLower = rest.slice(tokenStart, cursor).toLowerCase();

    if (tokenLower === "-command" || tokenLower === "-c") {
      return rest.slice(cursor).trim();
    }

    if (PS_STANDALONE_FLAGS.has(tokenLower)) {
      continue;
    }

    if (PS_FLAG_WITH_VALUE.has(tokenLower)) {
      while (cursor < len && /\s/.test(rest[cursor])) {
        cursor += 1;
      }
      if (cursor >= len) {
        return undefined;
      }
      const quote = rest[cursor];
      if (quote === '"' || quote === "'") {
        cursor += 1;
        while (cursor < len && rest[cursor] !== quote) {
          cursor += 1;
        }
        if (cursor < len) {
          cursor += 1;
        }
      } else {
        while (cursor < len && !/\s/.test(rest[cursor])) {
          cursor += 1;
        }
      }
      continue;
    }

    // Unknown positional token before -Command; treat as non-wrapper.
    return undefined;
  }

  return undefined;
}

/**
 * Strips Antigravity's injected UTF-8 PowerShell wrapper and OutputEncoding preamble
 * to reveal the underlying user command for reliable fingerprint matching.
 */
export function stripAntigravityPowerShellPreamble(commandLine: string): string {
  if (typeof commandLine !== "string") {
    return "";
  }
  const trimmed = commandLine.trim();
  if (trimmed.length === 0) {
    return "";
  }

  if (PS_OUTPUT_ENCODING_PREAMBLE_RE.test(trimmed)) {
    return trimmed.replace(PS_OUTPUT_ENCODING_PREAMBLE_RE, "").trim();
  }

  const wrapperMatch = PS_WRAPPER_EXEC_RE.exec(trimmed);
  if (!wrapperMatch) {
    return trimmed;
  }

  const rawPayload = extractPowerShellCommandPayload(wrapperMatch[1]);
  if (!rawPayload) {
    return trimmed;
  }

  const { text: unquoted } = unquotePowerShellCommandArg(rawPayload);
  if (PS_OUTPUT_ENCODING_PREAMBLE_RE.test(unquoted)) {
    return unquoted.replace(PS_OUTPUT_ENCODING_PREAMBLE_RE, "").trim();
  }

  return trimmed;
}

function buildExclusionContext(
  processes: readonly OsProcessSample[],
  selfPid: number = process.pid,
): ExclusionContext {
  const byPid = new Map<number, OsProcessSample>();
  for (const proc of processes) {
    if (Number.isInteger(proc.pid) && proc.pid > 0) {
      byPid.set(proc.pid, proc);
    }
  }

  const excludedPids = new Set<number>();
  const hostAnchorPids = new Set<number>();

  // Walk selfPid and its entire ParentProcessId ancestor chain (Spike B safety redline).
  const visited = new Set<number>();
  let currentPid: number | undefined = selfPid;
  while (
    currentPid !== undefined &&
    Number.isInteger(currentPid) &&
    currentPid > 0 &&
    !visited.has(currentPid)
  ) {
    visited.add(currentPid);
    excludedPids.add(currentPid);
    const proc = byPid.get(currentPid);
    if (!proc) {
      break;
    }
    currentPid = proc.parentPid;
  }

  // Mark critical OS/host processes, PIDs <= 4, and any agy-vitals server instances.
  for (const proc of processes) {
    const lowerName = normalizeName(proc.name);
    const isHost = isHostProcessName(lowerName);
    if (
      proc.pid <= 4 ||
      CRITICAL_EXCLUDED_PROCESS_NAMES.has(lowerName) ||
      isHost ||
      isSelfServerInstance(proc)
    ) {
      excludedPids.add(proc.pid);
    }
    if (isHost) {
      hostAnchorPids.add(proc.pid);
    }
  }

  let selfHostParentPid: number | undefined;
  const selfProc = byPid.get(selfPid);
  if (selfProc && selfProc.parentPid > 4) {
    const parentProc = byPid.get(selfProc.parentPid);
    if (parentProc && isHostProcessName(normalizeName(parentProc.name))) {
      hostAnchorPids.add(parentProc.pid);
      excludedPids.add(parentProc.pid);
      selfHostParentPid = parentProc.pid;
    }
  }

  return {
    byPid,
    excludedPids,
    hostAnchorPids,
    selfHostParentPid,
  };
}

/**
 * Builds the hard-excluded PID set containing `selfPid`, its full `ParentProcessId`
 * ancestor chain, critical Windows/host processes, and any `agy-vitals/dist/server/` instance.
 */
export function buildExcludedPidSet(
  processes: readonly OsProcessSample[],
  selfPid: number = process.pid,
): Set<number> {
  return buildExclusionContext(processes, selfPid).excludedPids;
}

function normalizeForSubstring(raw: string | undefined): string {
  if (typeof raw !== "string") {
    return "";
  }
  return stripAntigravityPowerShellPreamble(raw)
    .replace(/\\/g, "/")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function extractCommandTokens(raw: string | undefined): Set<string> {
  const tokens = new Set<string>();
  if (typeof raw !== "string") {
    return tokens;
  }
  const stripped = stripAntigravityPowerShellPreamble(raw).replace(/\\/g, "/").toLowerCase();
  if (stripped.length === 0) {
    return tokens;
  }

  const chunks = stripped.split(/[\s"'`]+/);
  for (const chunk of chunks) {
    if (!chunk) {
      continue;
    }
    const cleanChunk = chunk.replace(/^[;,|&=()]+|[;,|&=()]+$/g, "");
    if (cleanChunk.length < 2) {
      continue;
    }

    if (cleanChunk.includes("/")) {
      const segments = cleanChunk.split("/").filter(Boolean);
      const basename = segments[segments.length - 1] ?? "";
      if (NOISE_COMMAND_TOKENS.has(basename)) {
        continue;
      }
      if (basename.length >= 2) {
        tokens.add(basename);
      }
      if (cleanChunk.length >= 3) {
        tokens.add(cleanChunk);
      }
      continue;
    }

    if (NOISE_COMMAND_TOKENS.has(cleanChunk)) {
      continue;
    }

    tokens.add(cleanChunk);

    // Split compound JS/CLI expressions into identifier sub-tokens for resilient overlap matching.
    const subTokens = cleanChunk.match(/[\p{L}\p{N}_.-]{2,}/gu);
    if (subTokens) {
      for (const sub of subTokens) {
        if (!NOISE_COMMAND_TOKENS.has(sub)) {
          tokens.add(sub);
        }
      }
    }
  }

  return tokens;
}

function computeTokenOverlap(
  taskTokens: ReadonlySet<string>,
  treeTokens: ReadonlySet<string>,
): number {
  if (taskTokens.size === 0 || treeTokens.size === 0) {
    return 0;
  }
  let hits = 0;
  for (const token of taskTokens) {
    if (treeTokens.has(token)) {
      hits += 1;
    }
  }
  return hits / taskTokens.size;
}

function buildChildrenIndex(
  processes: readonly OsProcessSample[],
  excludedPids: ReadonlySet<number>,
): Map<number, OsProcessSample[]> {
  const childrenByParent = new Map<number, OsProcessSample[]>();
  for (const proc of processes) {
    if (excludedPids.has(proc.pid)) {
      continue;
    }
    const list = childrenByParent.get(proc.parentPid);
    if (list) {
      list.push(proc);
    } else {
      childrenByParent.set(proc.parentPid, [proc]);
    }
  }
  return childrenByParent;
}

function collectBfsDescendants(
  seedPids: readonly number[],
  childrenByParent: ReadonlyMap<number, OsProcessSample[]>,
  excludedPids: ReadonlySet<number>,
  initialVisited: ReadonlySet<number>,
): OsProcessSample[] {
  const visited = new Set<number>(initialVisited);
  const queue: number[] = [...seedPids];
  const descendants: OsProcessSample[] = [];

  while (queue.length > 0) {
    const currentPid = queue.shift();
    if (currentPid === undefined) {
      continue;
    }
    const children = childrenByParent.get(currentPid);
    if (!children) {
      continue;
    }
    for (const child of children) {
      if (excludedPids.has(child.pid) || visited.has(child.pid)) {
        continue;
      }
      visited.add(child.pid);
      descendants.push(child);
      queue.push(child.pid);
    }
  }

  return descendants;
}

function sumTreeCounters(processes: readonly OsProcessSample[]): ProcessTreeCounters {
  let cpuTime100ns = 0n;
  let ioTransferBytes = 0n;
  let otherTransferBytes = 0n;
  let otherOperationCount = 0n;

  for (const proc of processes) {
    cpuTime100ns += proc.kernelModeTime100ns + proc.userModeTime100ns;
    ioTransferBytes += proc.readTransferCount + proc.writeTransferCount;
    otherTransferBytes += proc.otherTransferCount;
    otherOperationCount += proc.otherOperationCount;
  }

  return {
    cpuTime100ns,
    ioTransferBytes,
    otherTransferBytes,
    otherOperationCount,
  };
}

function buildTreeMetadata(matchedProcesses: readonly OsProcessSample[]): {
  strippedCommands: string[];
  normalizedCommands: string[];
  normalizedPaths: string[];
  tokenSet: Set<string>;
} {
  const strippedCommands: string[] = [];
  const normalizedCommands: string[] = [];
  const normalizedPaths: string[] = [];
  const tokenSet = new Set<string>();

  for (const proc of matchedProcesses) {
    if (typeof proc.commandLine === "string" && proc.commandLine.trim().length > 0) {
      const stripped = stripAntigravityPowerShellPreamble(proc.commandLine);
      strippedCommands.push(stripped);
      const norm = normalizeForSubstring(proc.commandLine);
      if (norm.length > 0) {
        normalizedCommands.push(norm);
        normalizedPaths.push(norm);
      }
      for (const token of extractCommandTokens(proc.commandLine)) {
        tokenSet.add(token);
      }
    }
    if (typeof proc.executablePath === "string" && proc.executablePath.trim().length > 0) {
      normalizedPaths.push(proc.executablePath.replace(/\\/g, "/").toLowerCase());
    }
  }

  return { strippedCommands, normalizedCommands, normalizedPaths, tokenSet };
}

function traceHostAncestry(
  startParentPid: number,
  exclusion: ExclusionContext,
): { hitsHost: boolean; hitsSelfHost: boolean } {
  const visited = new Set<number>();
  let currentPid: number | undefined = startParentPid;
  let hops = 0;

  while (
    currentPid !== undefined &&
    currentPid > 0 &&
    hops < MAX_HOST_ANCESTOR_HOPS &&
    !visited.has(currentPid)
  ) {
    visited.add(currentPid);
    if (exclusion.hostAnchorPids.has(currentPid)) {
      return {
        hitsHost: true,
        hitsSelfHost: exclusion.selfHostParentPid === currentPid,
      };
    }
    const parentProc = exclusion.byPid.get(currentPid);
    if (!parentProc) {
      break;
    }
    currentPid = parentProc.parentPid;
    hops += 1;
  }

  return { hitsHost: false, hitsSelfHost: false };
}

function buildStage1Candidates(
  processes: readonly OsProcessSample[],
  exclusion: ExclusionContext,
  childrenByParent: ReadonlyMap<number, OsProcessSample[]>,
): TreeCandidate[] {
  const candidates: TreeCandidate[] = [];

  for (const proc of processes) {
    if (exclusion.excludedPids.has(proc.pid)) {
      continue;
    }

    const parentProc = exclusion.byPid.get(proc.parentPid);
    if (!parentProc && proc.parentPid > 4) {
      // Dangling parent PID belongs to Stage 2 orphan topology scan.
      continue;
    }

    // If a living non-excluded shell wrapper owns this process, let the shell root represent the tree.
    if (
      parentProc &&
      !exclusion.excludedPids.has(parentProc.pid) &&
      isShellProcessName(parentProc.name)
    ) {
      continue;
    }

    const descendants = collectBfsDescendants(
      [proc.pid],
      childrenByParent,
      exclusion.excludedPids,
      new Set([proc.pid]),
    );
    const matchedProcesses = [proc, ...descendants];
    const descendantPids = descendants.map((d) => d.pid);
    const { strippedCommands, normalizedCommands, normalizedPaths, tokenSet } =
      buildTreeMetadata(matchedProcesses);
    const ancestry = traceHostAncestry(proc.parentPid, exclusion);

    candidates.push({
      stage: 1,
      rootPid: proc.pid,
      rootProc: proc,
      matchedProcesses,
      descendantPids,
      orphanPids: [],
      hasOrphanGrandchild: false,
      strippedCommands,
      normalizedCommands,
      normalizedPaths,
      tokenSet,
      counters: sumTreeCounters(matchedProcesses),
      ancestorHitsHost: ancestry.hitsHost,
      ancestorHitsSelfHost: ancestry.hitsSelfHost,
    });
  }

  return candidates;
}

function buildStage2OrphanClusters(
  processes: readonly OsProcessSample[],
  exclusion: ExclusionContext,
  childrenByParent: ReadonlyMap<number, OsProcessSample[]>,
): TreeCandidate[] {
  const clustersByParent = new Map<number, OsProcessSample[]>();

  for (const proc of processes) {
    if (exclusion.excludedPids.has(proc.pid)) {
      continue;
    }
    if (proc.parentPid <= 4 || exclusion.byPid.has(proc.parentPid)) {
      continue;
    }
    const group = clustersByParent.get(proc.parentPid);
    if (group) {
      group.push(proc);
    } else {
      clustersByParent.set(proc.parentPid, [proc]);
    }
  }

  const candidates: TreeCandidate[] = [];
  for (const [danglingParentPid, orphans] of clustersByParent.entries()) {
    const sortedOrphans = [...orphans].sort((a, b) => a.pid - b.pid);
    const rootProc = sortedOrphans[0];
    if (!rootProc) {
      continue;
    }

    const orphanPids = sortedOrphans.map((o) => o.pid);
    const descendants = collectBfsDescendants(
      orphanPids,
      childrenByParent,
      exclusion.excludedPids,
      new Set(orphanPids),
    );
    const matchedProcesses = [...sortedOrphans, ...descendants];
    const descendantPids = descendants.map((d) => d.pid);
    const { strippedCommands, normalizedCommands, normalizedPaths, tokenSet } =
      buildTreeMetadata(matchedProcesses);

    candidates.push({
      stage: 2,
      rootPid: rootProc.pid,
      rootProc,
      matchedProcesses,
      descendantPids,
      orphanPids,
      hasOrphanGrandchild: true,
      orphanClusterParentPid: danglingParentPid,
      strippedCommands,
      normalizedCommands,
      normalizedPaths,
      tokenSet,
      counters: sumTreeCounters(matchedProcesses),
      ancestorHitsHost: false,
      ancestorHitsSelfHost: false,
    });
  }

  return candidates;
}

function buildHookContextByTask(
  tasks: readonly ProcessMatchTaskInput[],
  hookEvents: readonly BridgeEvent[],
  timeWindowMs: number,
): Map<string, TaskHookContext> {
  const map = new Map<string, TaskHookContext>();
  if (hookEvents.length === 0) {
    return map;
  }

  const toolEvents = hookEvents.filter(
    (e) => e.hookEventName === "PreToolUse" || e.hookEventName === "PostToolUse",
  );

  for (const task of tasks) {
    const matched: BridgeEvent[] = [];
    const taskStartedAtMs = parseTimestampMs(task.startedAt);

    for (const event of toolEvents) {
      if (task.hookToolCallId && event.toolCallId === task.hookToolCallId) {
        matched.push(event);
        continue;
      }
      if (
        event.conversationId &&
        event.conversationId === task.conversationId &&
        event.stepIdx !== undefined &&
        event.stepIdx === task.taskStepIndex
      ) {
        matched.push(event);
        continue;
      }
      if (
        (!event.conversationId || event.conversationId === task.conversationId) &&
        (!event.toolName || event.toolName === "run_command") &&
        taskStartedAtMs > 0
      ) {
        const eventMs = parseTimestampMs(event.ts);
        if (eventMs > 0 && Math.abs(eventMs - taskStartedAtMs) <= timeWindowMs) {
          matched.push(event);
        }
      }
    }

    if (matched.length > 0) {
      const commandPreviews: string[] = [];
      const cwds: string[] = [];
      for (const ev of matched) {
        if (ev.commandPreview && ev.commandPreview.trim().length > 0) {
          commandPreviews.push(ev.commandPreview.trim());
        }
        if (ev.cwd && ev.cwd.trim().length > 0) {
          cwds.push(ev.cwd.trim());
        }
      }
      map.set(task.taskCompositeId, { commandPreviews, cwds });
    }
  }

  return map;
}

function matchCwdOrWorkspaceInTree(
  candidate: TreeCandidate,
  cwds: readonly string[],
  workspaceName: string | undefined,
): { cwdHit: boolean; workspaceHit: boolean } {
  let cwdHit = false;
  for (const cwd of cwds) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (normCwd.length < 3) {
      continue;
    }
    const segments = normCwd.split("/").filter(Boolean);
    const base = segments[segments.length - 1] ?? "";
    for (const cmd of candidate.normalizedPaths) {
      if (cmd.includes(normCwd)) {
        cwdHit = true;
        break;
      }
      if (base.length >= 3 && !GENERIC_DIR_NAMES.has(base) && cmd.includes(base)) {
        cwdHit = true;
        break;
      }
    }
    if (cwdHit) {
      break;
    }
  }

  let workspaceHit = false;
  if (workspaceName && workspaceName.trim().length >= 2) {
    const wsLower = workspaceName.trim().toLowerCase();
    if (!GENERIC_DIR_NAMES.has(wsLower)) {
      workspaceHit = candidate.normalizedPaths.some((cmd) => cmd.includes(wsLower));
    }
  }

  return { cwdHit, workspaceHit };
}

function evaluateFingerprint(
  task: ProcessMatchTaskInput,
  candidate: TreeCandidate,
  hookCtx: TaskHookContext | undefined,
): {
  commandFingerprint: boolean;
  similarity: number;
  hookBoost: boolean;
  workspaceHit: boolean;
} {
  const normTaskCmd = normalizeForSubstring(task.commandLine);
  const taskTokens = extractCommandTokens(task.commandLine);

  let bestSimilarity = 0;
  let strongMatch = false;

  if (normTaskCmd.length >= 4) {
    if (candidate.normalizedCommands.some((cmd) => cmd.includes(normTaskCmd))) {
      bestSimilarity = 1;
      strongMatch = true;
    }
  }

  if (!strongMatch && taskTokens.size > 0) {
    const overlap = computeTokenOverlap(taskTokens, candidate.tokenSet);
    if (overlap > bestSimilarity) {
      bestSimilarity = overlap;
    }
    if (overlap >= 0.5) {
      strongMatch = true;
    }
  }

  let hookPreviewMatched = false;
  if (hookCtx) {
    for (const preview of hookCtx.commandPreviews) {
      const normPreview = normalizeForSubstring(preview);
      if (
        normPreview.length >= 4 &&
        candidate.normalizedCommands.some((cmd) => cmd.includes(normPreview))
      ) {
        bestSimilarity = Math.max(bestSimilarity, 1);
        hookPreviewMatched = true;
        break;
      }
      const previewTokens = extractCommandTokens(preview);
      const previewOverlap = computeTokenOverlap(previewTokens, candidate.tokenSet);
      if (previewOverlap >= 0.5) {
        bestSimilarity = Math.max(bestSimilarity, previewOverlap);
        hookPreviewMatched = true;
        break;
      }
    }
  }

  const { cwdHit, workspaceHit } = matchCwdOrWorkspaceInTree(
    candidate,
    hookCtx?.cwds ?? [],
    task.workspaceName,
  );
  const hookBoost = hookPreviewMatched || cwdHit;

  const commandFingerprint =
    strongMatch ||
    hookPreviewMatched ||
    (cwdHit && bestSimilarity >= 0.25) ||
    (workspaceHit && bestSimilarity >= 0.35);

  return {
    commandFingerprint,
    similarity: bestSimilarity,
    hookBoost,
    workspaceHit,
  };
}

function scoreTaskCandidatePair(
  taskIndex: number,
  task: ProcessMatchTaskInput,
  candidate: TreeCandidate,
  hookCtx: TaskHookContext | undefined,
  timeWindowMs: number,
  orphanEarlyToleranceMs: number,
  orphanMaxLagMs: number,
  stage2ClusterCount: number,
): ScoredPair | null {
  const taskStartedAtMs = parseTimestampMs(task.startedAt);
  const fp = evaluateFingerprint(task, candidate, hookCtx);

  if (candidate.stage === 1) {
    const rootTimeMs = getProcessCreationTimeMs(candidate.rootProc);
    const timeDeltaMs =
      taskStartedAtMs > 0 && rootTimeMs > 0
        ? Math.abs(rootTimeMs - taskStartedAtMs)
        : Number.MAX_SAFE_INTEGER;
    const timeWindow = timeDeltaMs <= timeWindowMs;
    const ancestorOrOrphanChain = candidate.ancestorHitsHost;

    // Require at least one task-specific signal so an unrelated living shell never matches by ancestry alone.
    if (!fp.commandFingerprint && !timeWindow && !fp.hookBoost) {
      return null;
    }

    const dimCount =
      (ancestorOrOrphanChain ? 1 : 0) + (fp.commandFingerprint ? 1 : 0) + (timeWindow ? 1 : 0);
    if (dimCount === 0) {
      return null;
    }

    const confidence: ProbeConfidence = dimCount >= 3 ? "high" : dimCount === 2 ? "medium" : "low";

    let score = 0;
    if (ancestorOrOrphanChain) {
      score += 30 + (candidate.ancestorHitsSelfHost ? 10 : 0);
    }
    if (fp.commandFingerprint) {
      score += 35 + Math.round(fp.similarity * 20);
    } else if (fp.similarity > 0) {
      score += Math.round(fp.similarity * 15);
    }
    if (timeWindow) {
      const closenessBonus = Math.max(0, 10 - Math.floor(timeDeltaMs / 1_000));
      score += 25 + closenessBonus;
    }
    if (fp.hookBoost) {
      score += 10;
    }
    if (fp.workspaceHit) {
      score += 4;
    }
    // Slight preference for Stage 1 living parent shell over unlinked Stage 2 cold-start orphans.
    score += 5;

    return {
      taskIndex,
      task,
      candidate,
      dimensions: {
        ancestorOrOrphanChain,
        commandFingerprint: fp.commandFingerprint,
        timeWindow,
        hookBoost: fp.hookBoost,
      },
      confidence,
      score,
      timeDeltaMs,
    };
  }

  // Stage 2: Dangling-parent orphan topology evaluation.
  const isDirectPreviousRootMatch =
    task.previousRootPid !== undefined && candidate.orphanClusterParentPid === task.previousRootPid;

  let bestOrphanTimeDeltaMs = Number.MAX_SAFE_INTEGER;
  let inOrphanLagWindow = false;
  if (taskStartedAtMs > 0) {
    for (const orphan of candidate.matchedProcesses) {
      const orphanTimeMs = getProcessCreationTimeMs(orphan);
      if (orphanTimeMs <= 0) {
        continue;
      }
      const delta = Math.abs(orphanTimeMs - taskStartedAtMs);
      if (delta < bestOrphanTimeDeltaMs) {
        bestOrphanTimeDeltaMs = delta;
      }
      if (
        orphanTimeMs >= taskStartedAtMs - orphanEarlyToleranceMs &&
        orphanTimeMs <= taskStartedAtMs + orphanMaxLagMs
      ) {
        inOrphanLagWindow = true;
      }
    }
  }

  const hasTaskCommandText =
    normalizeForSubstring(task.commandLine).length >= 4 ||
    (hookCtx?.commandPreviews.length ?? 0) > 0;
  const hasRelevance = fp.commandFingerprint || fp.hookBoost || fp.workspaceHit;
  const uniqueColdStartMatch = !hasTaskCommandText && stage2ClusterCount === 1 && inOrphanLagWindow;

  if (
    !isDirectPreviousRootMatch &&
    !(inOrphanLagWindow && (hasRelevance || uniqueColdStartMatch))
  ) {
    return null;
  }

  const ancestorOrOrphanChain = true;
  const timeWindow = isDirectPreviousRootMatch || inOrphanLagWindow;
  const dimCount =
    (ancestorOrOrphanChain ? 1 : 0) + (fp.commandFingerprint ? 1 : 0) + (timeWindow ? 1 : 0);

  const confidence: ProbeConfidence = dimCount >= 3 ? "high" : dimCount === 2 ? "medium" : "low";

  let score = 30 + (isDirectPreviousRootMatch ? 20 : 0);
  if (fp.commandFingerprint) {
    score += 35 + Math.round(fp.similarity * 20);
  }
  if (timeWindow) {
    const closenessBonus =
      bestOrphanTimeDeltaMs <= timeWindowMs
        ? Math.max(0, 10 - Math.floor(bestOrphanTimeDeltaMs / 1_000))
        : 0;
    score += 25 + closenessBonus;
  }
  if (fp.hookBoost) {
    score += 10;
  }
  if (fp.workspaceHit) {
    score += 4;
  }

  return {
    taskIndex,
    task,
    candidate,
    dimensions: {
      ancestorOrOrphanChain,
      commandFingerprint: fp.commandFingerprint,
      timeWindow,
      hookBoost: fp.hookBoost,
    },
    confidence,
    score,
    timeDeltaMs: bestOrphanTimeDeltaMs,
  };
}

function getTreePidSet(candidate: TreeCandidate): Set<number> {
  const pids = new Set<number>([candidate.rootPid]);
  for (const proc of candidate.matchedProcesses) {
    pids.add(proc.pid);
  }
  return pids;
}

function treesOverlap(a: TreeCandidate, b: TreeCandidate): boolean {
  const setA = getTreePidSet(a);
  for (const pid of getTreePidSet(b)) {
    if (setA.has(pid)) {
      return true;
    }
  }
  return false;
}

function isNearTie(a: ScoredPair, b: ScoredPair): boolean {
  if (Math.abs(a.score - b.score) > TIE_SCORE_THRESHOLD) {
    return false;
  }
  if (a.timeDeltaMs === Number.MAX_SAFE_INTEGER && b.timeDeltaMs === Number.MAX_SAFE_INTEGER) {
    return true;
  }
  if (a.timeDeltaMs === Number.MAX_SAFE_INTEGER || b.timeDeltaMs === Number.MAX_SAFE_INTEGER) {
    return false;
  }
  return Math.abs(a.timeDeltaMs - b.timeDeltaMs) <= TIE_TIME_DELTA_THRESHOLD_MS;
}

function hasAnyClaimedPid(candidate: TreeCandidate, claimedPids: ReadonlySet<number>): boolean {
  if (claimedPids.has(candidate.rootPid)) {
    return true;
  }
  for (const proc of candidate.matchedProcesses) {
    if (claimedPids.has(proc.pid)) {
      return true;
    }
  }
  return false;
}

function buildUnmatchedResult(taskCompositeId: string, commandLine?: string): ProcessMatchResult {
  return {
    taskCompositeId,
    confidence: "none",
    boundaryKind: classifyOpaqueBoundary([], commandLine),
    score: 0,
    ambiguousTie: false,
    descendantPids: [],
    orphanPids: [],
    hasOrphanGrandchild: false,
    matchedProcesses: [],
    dimensions: {
      ancestorOrOrphanChain: false,
      commandFingerprint: false,
      timeWindow: false,
      hookBoost: false,
    },
  };
}

/**
 * Matches a batch of silent background tasks against an OS process snapshot using
 * 3D confidence grading (D-05), two-stage orphan grandchild topology (D-07),
 * self-ancestor exclusion (Spike B), and global 1:1 exclusive greedy assignment (D-08).
 */
export function matchTasksToProcesses(
  tasks: readonly ProcessMatchTaskInput[],
  processes: readonly OsProcessSample[],
  options: ProcessMatcherOptions = {},
): Map<string, ProcessMatchResult> {
  const results = new Map<string, ProcessMatchResult>();
  if (tasks.length === 0) {
    return results;
  }

  const selfPid = options.selfPid ?? process.pid;
  const timeWindowMs = options.timeWindowMs ?? PID_TIME_WINDOW_MS;
  const orphanEarlyToleranceMs =
    options.orphanEarlyToleranceMs ?? ORPHAN_CREATION_EARLY_TOLERANCE_MS;
  const orphanMaxLagMs = options.orphanMaxLagMs ?? ORPHAN_CREATION_MAX_LAG_MS;

  const exclusion = buildExclusionContext(processes, selfPid);
  const childrenByParent = buildChildrenIndex(processes, exclusion.excludedPids);
  const stage1Candidates = buildStage1Candidates(processes, exclusion, childrenByParent);
  const stage2Candidates = buildStage2OrphanClusters(processes, exclusion, childrenByParent);
  const allCandidates = [...stage1Candidates, ...stage2Candidates];

  const hookContextByTask = buildHookContextByTask(tasks, options.hookEvents ?? [], timeWindowMs);

  const pairsByTaskIndex = new Map<number, ScoredPair[]>();
  const allPairs: ScoredPair[] = [];

  for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
    const task = tasks[taskIndex];
    const hookCtx = hookContextByTask.get(task.taskCompositeId);
    const taskPairs: ScoredPair[] = [];

    for (const candidate of allCandidates) {
      const scored = scoreTaskCandidatePair(
        taskIndex,
        task,
        candidate,
        hookCtx,
        timeWindowMs,
        orphanEarlyToleranceMs,
        orphanMaxLagMs,
        stage2Candidates.length,
      );
      if (scored) {
        taskPairs.push(scored);
        allPairs.push(scored);
      }
    }

    pairsByTaskIndex.set(taskIndex, taskPairs);
  }

  // Global D-08 sort: score DESC -> timeDeltaMs ASC -> rootPid ASC -> taskIndex ASC.
  allPairs.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.timeDeltaMs !== b.timeDeltaMs) {
      return a.timeDeltaMs - b.timeDeltaMs;
    }
    if (a.candidate.rootPid !== b.candidate.rootPid) {
      return a.candidate.rootPid - b.candidate.rootPid;
    }
    return a.taskIndex - b.taskIndex;
  });

  const claimedPids = new Set<number>();
  const assignedByTaskIndex = new Map<number, { pair: ScoredPair; ambiguousTie: boolean }>();
  const winnerByRootPid = new Map<number, { pair: ScoredPair; ambiguousTie: boolean }>();

  for (const pair of allPairs) {
    if (assignedByTaskIndex.has(pair.taskIndex)) {
      continue;
    }
    if (hasAnyClaimedPid(pair.candidate, claimedPids)) {
      continue;
    }

    // Check D-08 ambiguity against disjoint near-tie alternatives for the same task.
    const peers = pairsByTaskIndex.get(pair.taskIndex) ?? [];
    let ambiguousTie = false;
    for (const alt of peers) {
      if (alt === pair || treesOverlap(pair.candidate, alt.candidate)) {
        continue;
      }
      if (!isNearTie(pair, alt)) {
        continue;
      }
      if (!hasAnyClaimedPid(alt.candidate, claimedPids)) {
        ambiguousTie = true;
        break;
      }
      const priorWinner = winnerByRootPid.get(alt.candidate.rootPid);
      if (priorWinner && (priorWinner.ambiguousTie || isNearTie(priorWinner.pair, pair))) {
        ambiguousTie = true;
        break;
      }
    }

    const assignment = { pair, ambiguousTie };
    assignedByTaskIndex.set(pair.taskIndex, assignment);
    winnerByRootPid.set(pair.candidate.rootPid, assignment);

    claimedPids.add(pair.candidate.rootPid);
    for (const proc of pair.candidate.matchedProcesses) {
      claimedPids.add(proc.pid);
    }
  }

  for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
    const task = tasks[taskIndex];
    const assigned = assignedByTaskIndex.get(taskIndex);
    if (!assigned) {
      results.set(
        task.taskCompositeId,
        buildUnmatchedResult(task.taskCompositeId, task.commandLine),
      );
      continue;
    }

    const { pair, ambiguousTie } = assigned;
    const finalConfidence: ProbeConfidence = ambiguousTie ? "low" : pair.confidence;
    const boundaryKind = classifyOpaqueBoundary(pair.candidate.matchedProcesses, task.commandLine);

    results.set(task.taskCompositeId, {
      taskCompositeId: task.taskCompositeId,
      confidence: finalConfidence,
      boundaryKind,
      score: pair.score,
      ambiguousTie,
      rootPid: pair.candidate.rootPid,
      rootName: pair.candidate.rootProc.name,
      rootCreationDateIso: pair.candidate.rootProc.creationDateIso,
      rootCommandLineRedacted: redactAndTruncateCommand(pair.candidate.rootProc.commandLine),
      descendantPids: pair.candidate.descendantPids,
      orphanPids: pair.candidate.orphanPids,
      hasOrphanGrandchild: pair.candidate.hasOrphanGrandchild,
      matchedProcesses: pair.candidate.matchedProcesses,
      counters: pair.candidate.counters,
      dimensions: pair.dimensions,
    });
  }

  return results;
}

function toNonNegativeDecimalString(value: bigint | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return (value >= 0n ? value : 0n).toString();
}

/**
 * Builds a JSON-safe, redacted `ProcessTreeDigest` from a `ProcessMatchResult`
 * and optional `BigInt` counter deltas (T-03-07 mitigation).
 */
export function buildProcessTreeDigest(
  match: ProcessMatchResult,
  deltas?: Partial<ProcessTreeCounters>,
): ProcessTreeDigest {
  const uniquePids = new Set<number>();
  if (typeof match.rootPid === "number" && match.rootPid > 0) {
    uniquePids.add(match.rootPid);
  }
  for (const pid of match.descendantPids) {
    if (pid > 0) {
      uniquePids.add(pid);
    }
  }
  for (const pid of match.orphanPids) {
    if (pid > 0) {
      uniquePids.add(pid);
    }
  }
  for (const proc of match.matchedProcesses) {
    if (proc.pid > 0) {
      uniquePids.add(proc.pid);
    }
  }

  const rootCommandLineRedacted = redactAndTruncateCommand(match.rootCommandLineRedacted);
  const cpuDelta100ns = toNonNegativeDecimalString(deltas?.cpuTime100ns);
  const ioTransferDeltaBytes = toNonNegativeDecimalString(deltas?.ioTransferBytes);
  const otherTransferDeltaBytes = toNonNegativeDecimalString(deltas?.otherTransferBytes);
  const otherOperationDelta = toNonNegativeDecimalString(deltas?.otherOperationCount);

  return {
    ...(match.rootPid !== undefined ? { rootPid: match.rootPid } : {}),
    ...(match.rootName !== undefined ? { rootName: match.rootName } : {}),
    ...(match.rootCreationDateIso !== undefined
      ? { rootCreationDateIso: match.rootCreationDateIso }
      : {}),
    ...(rootCommandLineRedacted !== undefined ? { rootCommandLineRedacted } : {}),
    descendantPids: [...match.descendantPids],
    orphanPids: [...match.orphanPids],
    totalProcessCount: uniquePids.size,
    hasOrphanGrandchild: match.hasOrphanGrandchild,
    ...(cpuDelta100ns !== undefined ? { cpuDelta100ns } : {}),
    ...(ioTransferDeltaBytes !== undefined ? { ioTransferDeltaBytes } : {}),
    ...(otherTransferDeltaBytes !== undefined ? { otherTransferDeltaBytes } : {}),
    ...(otherOperationDelta !== undefined ? { otherOperationDelta } : {}),
  };
}
