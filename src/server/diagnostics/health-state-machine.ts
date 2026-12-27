import {
  type BridgeEvent,
  DEADLOCK_CONSECUTIVE_ZERO_SAMPLES,
  DEFAULT_UI_PREFS,
  getTaskCompositeId,
  HEALTH_STATES,
  type HealthRootCause,
  type HealthState,
  type HealthStateCounts,
  type HealthUnreadAlert,
  OPAQUE_BOUNDARY_DEADLOCK_MS,
  OPAQUE_BOUNDARY_MAX_TIMEOUT_MS,
  type OpaqueBoundaryKind,
  type ProbeConfidence,
  type ProbeMode,
  type ProcessMatchResult,
  type ProcessTreeCounters,
  type ProcessTreeDigest,
  STARTUP_GRACE_MS,
  type TaskHealthDiagnostics,
  type TelemetryTask,
  type WakeupReason,
  WSL_GUEST_CONSECUTIVE_ZERO_SAMPLES,
  type WslGuestDiagnostics,
  type WslGuestVerdict,
  ZOMBIE_CONSECUTIVE_UNMATCHED_SAMPLES,
  ZOMBIE_EXIT_DELIVERY_MAX_QUIET_MS,
  ZOMBIE_SESSION_ACTIVITY_GRACE_MS,
} from "../../shared/index";
import type { WslGuestTaskSample } from "../probe/types";

/**
 * Input evaluation context provided per reconciliation cycle to HealthStateMachine.
 */
export interface HealthEvaluationContext {
  nowMs: number;
  silenceThresholdMs?: number;
  deadlockConfirmMs?: number;
  startupGraceMs?: number;
  consecutiveZeroSamplesRequired?: number;
  probeMode: ProbeMode;
  probeExecuted: boolean;
  snapshotCapturedAtMs?: number;
  hookEvents?: readonly BridgeEvent[];
  logTailHintByTaskId?: ReadonlyMap<string, string>;
  transcriptUpdatedAtMsByConv?: ReadonlyMap<string, number>;
  wslGuestByTaskId?: ReadonlyMap<string, WslGuestTaskSample>;
}

/**
 * Output diagnostic payload directly attachable to TelemetryTask.health.
 */
export type HealthEvaluationResult = TaskHealthDiagnostics;

interface TaskTrackingState {
  lastCounters?: ProcessTreeCounters;
  lastRootPid?: number;
  lastParentShellPid?: number;
  lastRootCreationDateIso?: string;
  lastLogBytes: number;
  consecutiveZeroGrowth: number;
  consecutiveUnmatched: number;
  lastSampledAtMs?: number;
  firstSeenAtMs: number;
  lastGuestCounters?: { cpuTicks: bigint; ioBytes: bigint };
  consecutiveGuestZeroGrowth: number;
  lastGuestSampledAtMs?: number;
  lastGuestLeafPid?: number;
  lastGuestRootPid?: number;
  lastGuestHadActivity?: boolean;
  lastGuestVerdict?: WslGuestVerdict;
}

interface CounterDeltas {
  cpuDelta100ns: bigint;
  ioTransferDeltaBytes: bigint;
  otherTransferDeltaBytes: bigint;
  otherOperationDelta: bigint;
}

const STDIN_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bread-host\b/i,
  /\bpause\b/i,
  /\binput\s*\(/i,
  /\binquirer\b/i,
  /\bprompts\b/i,
  /stdin\.resume\s*\(/i,
  /\breadline\b/i,
  /\bnpm\s+init\b/i,
  /\byarn\s+init\b/i,
  /\bgit\s+rebase\s+-i\b/i,
  /\bssh(?:\.exe)?\s+/i,
];

const INTERACTIVE_PROMPT_PATTERNS: readonly RegExp[] = [
  /\[y\/n\]/i,
  /\(y\/n\)/i,
  /password\s*:/i,
  /\bpassphrase\b/i,
  /\bpress\s+enter\b/i,
  /\benter\s+to\s+continue\b/i,
  /are\s+you\s+sure\s+you\s+want\s+to\s+continue\s+connecting/i,
];

const SHELL_SYNTAX_ERROR_PATTERNS: readonly RegExp[] = [
  /\bcommand\s+not\s+found\b/i,
  /\bsyntax\s+error\s+near\s+unexpected\s+token\b/i,
  /\bunexpected\s+eof\s+while\s+looking\s+for\b/i,
  /\bis\s+not\s+recognized\s+as\s+an\s+internal\s+or\s+external\s+command\b/i,
];

const EXPLICIT_READ_WCHANS: ReadonlySet<string> = new Set([
  "n_tty_read",
  "tty_read",
  "pipe_read",
  "anon_pipe_read",
]);

const NON_INTERACTIVE_EXEMPTION_PATTERNS: readonly RegExp[] = [
  /<\s*(?:\/dev\/null|nul)\b/i,
  /\bssh(?:\.exe)?\b[^\n;|&]*\s-n(?:\s|$)/i,
  /\bbatchmode\s*=\s*yes\b/i,
  /--non-interactive\b/i,
  /--no-input\b/i,
  /--yes\b/i,
];

const STDIN_PROMPT_LINE_END = /\?\s*$/;
const STDIN_PROMPT_MAX_LENGTH = 80;
const STDIN_PROMPT_URL_OR_LOG_RE =
  /(?:https?:\/\/|www\.|^\s*(?:\[\d{2,4}[-/:]|(?:\[(?:info|warn|warning|error|debug|trace|log)\]|(?:info|warn|warning|error|debug|trace)\s*:)|(?:✓|×|✔|✘|PASS|FAIL|SKIP)\b))/i;
const STDIN_PROMPT_KEYWORD_RE =
  /\b(?:continue|proceed|overwrite|replace|delete|remove|confirm|accept|trust|install|retry|abort|save|skip|apply|enable|disable|allow|enter|select|choose|sure|really|want to|would you|do you|are you|should i|password|passphrase)\b|\([yn](?:es)?\/[yn](?:o)?\)|\[[yn](?:es)?\/[yn](?:o)?\]/i;

function extractLastNonEmptyLines(text: string, maxLines: number): string[] {
  const result: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && result.length < maxLines; i -= 1) {
    const trimmed = lines[i]?.trim() ?? "";
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  result.reverse();
  return result;
}

function isTrailingQuestionPrompt(line: string): boolean {
  if (!STDIN_PROMPT_LINE_END.test(line)) {
    return false;
  }
  if (line.length > STDIN_PROMPT_MAX_LENGTH) {
    return false;
  }
  if (STDIN_PROMPT_URL_OR_LOG_RE.test(line)) {
    return false;
  }
  return STDIN_PROMPT_KEYWORD_RE.test(line);
}

const PYTHON_RUNTIME_PATTERN = /\b(?:python(?:\d+(?:\.\d+)*)?|pytest)(?:\.exe)?\b/i;
const PYTHON_UNBUFFERED_FLAG = /(?:^|\s)-u(?:\s|$)/;
const PYTHON_UNBUFFERED_ENV = /\bPYTHONUNBUFFERED\s*=\s*(?:1|true|yes)\b/i;

const STDOUT_PIPE_CHAIN_PATTERN = /\|\s*(?:tee|findstr|select-string|grep)\b/i;
const STDOUT_BUFFERED_RUNNER_PATTERN = /\b(?:cargo|cmake|mvn|gradle|msbuild)\b|\bdotnet\s+build\b/i;

const MAIN_LOOP_HOOK_EVENTS: ReadonlySet<BridgeEvent["hookEventName"]> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
]);

/**
 * Checks whether a log tail excerpt contains strong deadlock evidence (D-06).
 * Matches ONLY explicit interactive prompts or shell syntax / missing-command errors
 * within the last 1-2 non-empty lines; ordinary business log lines containing ERROR:
 * or FAILED, stale historical errors, and URL/log trailing '?' lines are ignored.
 */
export function hasStrongDeadlockLogEvidence(logTailHint: string | undefined): {
  matched: boolean;
  isInteractivePrompt: boolean;
} {
  if (!logTailHint || logTailHint.length === 0) {
    return { matched: false, isInteractivePrompt: false };
  }

  const tailLines = extractLastNonEmptyLines(logTailHint, 2);
  if (tailLines.length === 0) {
    return { matched: false, isInteractivePrompt: false };
  }
  const tailText = tailLines.join("\n");

  let isInteractivePrompt = false;
  for (const pattern of INTERACTIVE_PROMPT_PATTERNS) {
    if (pattern.test(tailText)) {
      isInteractivePrompt = true;
      break;
    }
  }

  if (!isInteractivePrompt) {
    const lastLine = tailLines[tailLines.length - 1] ?? "";
    if (isTrailingQuestionPrompt(lastLine)) {
      isInteractivePrompt = true;
    }
  }

  if (isInteractivePrompt) {
    return { matched: true, isInteractivePrompt: true };
  }

  for (const pattern of SHELL_SYNTAX_ERROR_PATTERNS) {
    if (pattern.test(tailText)) {
      return { matched: true, isInteractivePrompt: false };
    }
  }

  return { matched: false, isInteractivePrompt: false };
}

const COMMAND_SEGMENT_SPLIT_RE = /&&|\|\||[;|\r\n]+/;

function hasNonInteractiveExemption(text: string): boolean {
  for (const pattern of NON_INTERACTIVE_EXEMPTION_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function hasAllSegmentsNonInteractiveExemption(commandLine: string): boolean {
  const segments = commandLine
    .split(COMMAND_SEGMENT_SPLIT_RE)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return false;
  }
  return segments.every((segment) => hasNonInteractiveExemption(segment));
}

function matchesUnexemptStdinCommand(commandLine: string): boolean {
  const segments = commandLine.split(COMMAND_SEGMENT_SPLIT_RE);
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed.length === 0 || hasNonInteractiveExemption(trimmed)) {
      continue;
    }
    for (const pattern of STDIN_COMMAND_PATTERNS) {
      if (pattern.test(trimmed)) {
        return true;
      }
    }
  }
  return false;
}

const ALERT_SEVERITY_ORDER: Readonly<Record<HealthState, number>> = {
  SUSPECTED_DEADLOCK: 0,
  ZOMBIE_STALE: 1,
  NEEDS_APPROVAL: 2,
  FAILED: 3,
  DONE: 4,
  SILENT_COMPUTING: 5,
  ACTIVE: 6,
};

/**
 * Computes a non-negative 64-bit unsigned counter delta, resetting safely to 0n on wrap/reset.
 */
export function safeBigIntDelta(current: bigint, previous: bigint): bigint {
  return current >= previous ? current - previous : 0n;
}

/**
 * Classifies the heuristic root cause of a confirmed deadlock.
 */
export function classifyDeadlockRootCause(options: {
  hasOrphanGrandchild: boolean;
  commandLine?: string;
  title?: string;
  logTailHint?: string;
  boundaryKind?: OpaqueBoundaryKind;
  opaqueTimeoutOnly?: boolean;
}): HealthRootCause {
  if (options.hasOrphanGrandchild) {
    return "GRANDCHILD_HANDLE_LEAK";
  }

  const commandLine = options.commandLine ?? "";
  const title = options.title ?? "";
  const logTailHint = options.logTailHint ?? "";
  const commandAndTitle = `${commandLine}\n${title}`;
  const combined = `${commandAndTitle}\n${logTailHint}`;

  const strongEvidence = hasStrongDeadlockLogEvidence(logTailHint);
  if (strongEvidence.isInteractivePrompt) {
    return "STDIN_BLOCKED";
  }

  if (options.opaqueTimeoutOnly && options.boundaryKind && options.boundaryKind !== "none") {
    return "OPAQUE_PROXY_WAIT";
  }

  if (matchesUnexemptStdinCommand(commandLine)) {
    return "STDIN_BLOCKED";
  }

  if (PYTHON_RUNTIME_PATTERN.test(commandLine)) {
    const isUnbuffered =
      PYTHON_UNBUFFERED_FLAG.test(commandLine) || PYTHON_UNBUFFERED_ENV.test(combined);
    if (!isUnbuffered) {
      return "STDOUT_BUFFERING";
    }
  }

  if (
    STDOUT_PIPE_CHAIN_PATTERN.test(commandLine) ||
    STDOUT_BUFFERED_RUNNER_PATTERN.test(commandLine)
  ) {
    return "STDOUT_BUFFERING";
  }

  if (options.boundaryKind && options.boundaryKind !== "none") {
    return "OPAQUE_PROXY_WAIT";
  }

  return "UNKNOWN_SILENT";
}

/**
 * Aggregates all 7 HealthState counts and total wakeupNeededCount across evaluated tasks.
 */
export function summarizeHealthCounts(tasks: readonly TelemetryTask[]): {
  healthCounts: HealthStateCounts;
  wakeupNeededCount: number;
} {
  const healthCounts = HEALTH_STATES.reduce<Record<HealthState, number>>(
    (acc, state) => {
      acc[state] = 0;
      return acc;
    },
    {} as Record<HealthState, number>,
  );

  let wakeupNeededCount = 0;

  for (const task of tasks) {
    const health = task.health;
    if (!health) {
      continue;
    }
    healthCounts[health.healthState] += 1;
    if (health.wakeupNeeded) {
      wakeupNeededCount += 1;
    }
  }

  return { healthCounts, wakeupNeededCount };
}

/**
 * Builds deduplicated, severity-sorted unread alerts for Phase 4 Hooks within snapshot size budgets.
 */
export function buildHealthUnreadAlerts(
  tasks: readonly TelemetryTask[],
  maxAlerts = 12,
): HealthUnreadAlert[] {
  if (maxAlerts <= 0) {
    return [];
  }

  const candidates: Array<{ alert: HealthUnreadAlert; severity: number }> = [];
  const seenIds = new Set<string>();

  for (const task of tasks) {
    const health = task.health;
    if (!health) {
      continue;
    }
    if (!health.wakeupNeeded && health.healthState !== "NEEDS_APPROVAL") {
      continue;
    }

    const discriminator = health.rootCause ?? health.wakeupReason ?? "alert";
    const id = `${task.taskKey}:${health.healthState}:${discriminator}`;
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const uniquePorts = Array.from(new Set(health.listeningPorts.map((port) => port.localPort)));
    const summary =
      health.summary ?? buildDefaultSummary(task, health.healthState, health.rootCause);

    candidates.push({
      severity: ALERT_SEVERITY_ORDER[health.healthState],
      alert: {
        id,
        taskKey: task.taskKey,
        conversationId: task.conversationId,
        ...(task.parentConversationId !== undefined
          ? { parentConversationId: task.parentConversationId }
          : {}),
        healthState: health.healthState,
        ...(health.rootCause !== undefined ? { rootCause: health.rootCause } : {}),
        ...(health.wakeupReason !== undefined ? { wakeupReason: health.wakeupReason } : {}),
        ...(uniquePorts.length > 0 ? { listeningPorts: uniquePorts } : {}),
        summary,
        detectedAt: health.evaluatedAt,
      },
    });
  }

  candidates.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity - b.severity;
    }
    const timeDiff = Date.parse(b.alert.detectedAt) - Date.parse(a.alert.detectedAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    return a.alert.id.localeCompare(b.alert.id);
  });

  return candidates.slice(0, maxAlerts).map((item) => item.alert);
}

/**
 * Returns true if the latest matching hook event for the task indicates a pending approval gate.
 */
export function hasLatestHookApprovalPending(
  task: TelemetryTask,
  hookEvents: readonly BridgeEvent[] | undefined,
): boolean {
  if (!hookEvents || hookEvents.length === 0) {
    return false;
  }

  let latestEvent: BridgeEvent | undefined;
  let latestTsMs = Number.NEGATIVE_INFINITY;

  for (const event of hookEvents) {
    if (event.conversationId !== task.conversationId) {
      continue;
    }
    const matchesStep = event.stepIdx !== undefined && event.stepIdx === task.taskStepIndex;
    const matchesToolCall =
      task.hookToolCallId !== undefined &&
      event.toolCallId !== undefined &&
      event.toolCallId === task.hookToolCallId;

    if (!matchesStep && !matchesToolCall) {
      continue;
    }

    const parsedTs = Date.parse(event.ts);
    const eventTsMs = Number.isFinite(parsedTs) ? parsedTs : latestTsMs;
    if (latestEvent === undefined || eventTsMs >= latestTsMs) {
      latestEvent = event;
      latestTsMs = eventTsMs;
    }
  }

  return latestEvent?.decision === "ask" || latestEvent?.decision === "force_ask";
}

/**
 * Stateful 6-state health diagnostics state machine with D-02 AND debounce,
 * D-03 4-dimension BigInt counter deltas, D-04 schedule exemption, D-06 confidence
 * grading, D-10 deterministic precedence, D-11 orphan deadlock override,
 * D-12 multi-signal wakeup semantics, and D-15 FallbackNoopProbe degradation.
 */
export class HealthStateMachine {
  private readonly taskStates = new Map<string, TaskTrackingState>();

  /**
   * Returns last confirmed parent shell PIDs per composite task ID to support Stage 2 orphan tracking.
   */
  getPreviousRootPids(): ReadonlyMap<string, number> {
    const result = new Map<string, number>();
    for (const [taskCompositeId, state] of this.taskStates.entries()) {
      if (state.lastParentShellPid !== undefined) {
        result.set(taskCompositeId, state.lastParentShellPid);
      }
    }
    return result;
  }

  /**
   * Returns last confirmed WSL2 guest leaf PID and raw counters per composite task ID
   * to assist server-memory subtree leaf selection.
   */
  getPreviousGuestStates(): ReadonlyMap<
    string,
    { leafPid?: number; counters?: { cpuTicks: bigint; ioBytes: bigint } }
  > {
    const result = new Map<
      string,
      { leafPid?: number; counters?: { cpuTicks: bigint; ioBytes: bigint } }
    >();
    for (const [taskCompositeId, state] of this.taskStates.entries()) {
      if (state.lastGuestLeafPid !== undefined || state.lastGuestCounters !== undefined) {
        result.set(taskCompositeId, {
          ...(state.lastGuestLeafPid !== undefined ? { leafPid: state.lastGuestLeafPid } : {}),
          ...(state.lastGuestCounters !== undefined ? { counters: state.lastGuestCounters } : {}),
        });
      }
    }
    return result;
  }

  /**
   * Evicts per-task tracking history for tasks no longer present in the active session window.
   */
  evictStaleTasks(activeTaskIds: ReadonlySet<string>): void {
    for (const taskCompositeId of this.taskStates.keys()) {
      if (!activeTaskIds.has(taskCompositeId)) {
        this.taskStates.delete(taskCompositeId);
      }
    }
  }

  /**
   * Evaluates a single task against its OS process match and telemetry context.
   */
  evaluateTask(
    task: TelemetryTask,
    match: ProcessMatchResult | undefined,
    ctx: HealthEvaluationContext,
  ): TaskHealthDiagnostics {
    const compositeId = getTaskCompositeId(task);
    const tracker = this.getOrCreateTracker(compositeId, task.logBytes, ctx.nowMs);

    const prevRootPid = tracker.lastRootPid;
    const prevRootCreationDateIso = tracker.lastRootCreationDateIso;

    const logGrew = task.logBytes > tracker.lastLogBytes;
    if (logGrew) {
      tracker.consecutiveZeroGrowth = 0;
    }
    tracker.lastLogBytes = task.logBytes;

    if (match && (match.confidence === "high" || match.confidence === "medium")) {
      if (match.rootPid !== undefined) {
        tracker.lastRootPid = match.rootPid;
      }
      if (!match.hasOrphanGrandchild && match.rootPid !== undefined) {
        tracker.lastParentShellPid = match.rootPid;
      } else if (match.hasOrphanGrandchild && tracker.lastParentShellPid === undefined) {
        const danglingParentPid = match.matchedProcesses[0]?.parentPid;
        if (
          danglingParentPid !== undefined &&
          Number.isInteger(danglingParentPid) &&
          danglingParentPid > 4
        ) {
          tracker.lastParentShellPid = danglingParentPid;
        }
      }
    }

    const silenceThresholdMs = ctx.silenceThresholdMs ?? DEFAULT_UI_PREFS.silenceThresholdMs;
    const deadlockConfirmMs = ctx.deadlockConfirmMs ?? DEFAULT_UI_PREFS.deadlockConfirmMs;
    const startupGraceMs = ctx.startupGraceMs ?? STARTUP_GRACE_MS;
    const consecutiveZeroSamplesRequired =
      ctx.consecutiveZeroSamplesRequired ?? DEADLOCK_CONSECUTIVE_ZERO_SAMPLES;
    const evaluatedAt = new Date(ctx.nowMs).toISOString();

    const hasHookApproval = hasLatestHookApprovalPending(task, ctx.hookEvents);

    let healthState: HealthState;
    let rootCause: HealthRootCause | undefined;
    let probeConfidence: ProbeConfidence = match?.confidence ?? "none";
    let probeExempt: boolean | undefined;
    let boundaryKind: OpaqueBoundaryKind | undefined;
    let exitDeliveryPending: boolean | undefined;
    let opaqueTimeoutOnly: boolean | undefined;
    let wslGuest: WslGuestDiagnostics | undefined;
    let deltas: CounterDeltas | undefined;

    // D-10 Precedence 1: Terminal states (DONE / FAILED)
    if (task.status === "completed" || task.status === "failed") {
      healthState = task.status === "completed" ? "DONE" : "FAILED";
      tracker.consecutiveZeroGrowth = 0;
      tracker.consecutiveUnmatched = 0;
      tracker.consecutiveGuestZeroGrowth = 0;
      tracker.lastGuestCounters = undefined;
      tracker.lastGuestSampledAtMs = undefined;
      tracker.lastGuestLeafPid = undefined;
      tracker.lastGuestRootPid = undefined;
      tracker.lastGuestHadActivity = undefined;
      tracker.lastGuestVerdict = undefined;
    }
    // D-10 Precedence 2: Approval gate (NEEDS_APPROVAL)
    else if (task.isApprovalPending === true || hasHookApproval) {
      healthState = "NEEDS_APPROVAL";
      rootCause = "APPROVAL_GATE";
      tracker.consecutiveZeroGrowth = 0;
      tracker.consecutiveUnmatched = 0;
    }
    // D-04 Precedence 3: Schedule / Cron / Timer 100% OS probe exemption
    else if (task.taskKind === "schedule") {
      healthState = "ACTIVE";
      probeExempt = true;
      probeConfidence = "none";
      tracker.consecutiveZeroGrowth = 0;
      tracker.consecutiveUnmatched = 0;
    }
    // D-10 Precedence 4: Active output or below silence threshold
    else if (
      task.quietDurationMs < silenceThresholdMs ||
      (task.status === "running" && task.recentBytesPerSec > 0)
    ) {
      healthState = "ACTIVE";
      tracker.consecutiveZeroGrowth = 0;
      tracker.consecutiveUnmatched = 0;
      tracker.consecutiveGuestZeroGrowth = 0;
      tracker.lastGuestHadActivity = undefined;
      tracker.lastGuestCounters = undefined;
      tracker.lastGuestLeafPid = undefined;
      tracker.lastGuestRootPid = undefined;
    }
    // D-15 Precedence 5: Transparent FallbackNoopProbe degradation on non-Windows hosts
    else if (ctx.probeMode === "noop_fallback") {
      healthState = "SILENT_COMPUTING";
      probeConfidence = "none";
      tracker.consecutiveZeroGrowth = 0;
      tracker.consecutiveUnmatched = 0;
    }
    // Windows OS probe convergence (win32_cim)
    else if (!ctx.probeExecuted) {
      // Fail-open on transient probe error: do not emit false zombie/deadlock verdicts.
      healthState = "SILENT_COMPUTING";
    } else {
      const elapsedSinceStartMs = computeElapsedSinceStartMs(task.startedAt, ctx.nowMs, tracker);
      const withinStartupGrace = elapsedSinceStartMs < startupGraceMs;
      const isNewSample =
        ctx.snapshotCapturedAtMs === undefined ||
        tracker.lastSampledAtMs === undefined ||
        ctx.snapshotCapturedAtMs > tracker.lastSampledAtMs;

      // Case A (D-11): Exited parent shell with surviving orphan grandchild
      if (
        match?.hasOrphanGrandchild &&
        (match.confidence === "high" || match.confidence === "medium")
      ) {
        tracker.consecutiveUnmatched = 0;
        if (match.boundaryKind !== undefined) {
          boundaryKind = match.boundaryKind;
        }
        const sameRootSignature =
          tracker.lastCounters !== undefined &&
          prevRootPid === match.rootPid &&
          (prevRootCreationDateIso ?? "") === (match.rootCreationDateIso ?? "");

        if (
          sameRootSignature &&
          tracker.lastCounters !== undefined &&
          match.counters !== undefined
        ) {
          deltas = computeCounterDeltas(match.counters, tracker.lastCounters);
        }
        if (isNewSample && match.counters !== undefined) {
          tracker.lastCounters = match.counters;
          tracker.lastRootCreationDateIso = match.rootCreationDateIso;
          tracker.lastSampledAtMs = ctx.snapshotCapturedAtMs ?? ctx.nowMs;
        }

        if (task.quietDurationMs >= deadlockConfirmMs) {
          healthState = "SUSPECTED_DEADLOCK";
          rootCause = "GRANDCHILD_HANDLE_LEAK";
        } else {
          healthState = "SILENT_COMPUTING";
        }
      }
      // Case B (D-06, D-09, D-10): No valid process attribution (confidence === "none" or undefined)
      else if (!match || match.confidence === "none") {
        tracker.consecutiveZeroGrowth = 0;
        tracker.lastCounters = undefined;
        tracker.lastRootCreationDateIso = undefined;
        probeConfidence = "none";

        if (isNewSample) {
          tracker.consecutiveUnmatched += 1;
          tracker.lastSampledAtMs = ctx.snapshotCapturedAtMs ?? ctx.nowMs;
        }

        if (
          !withinStartupGrace &&
          tracker.consecutiveUnmatched >= ZOMBIE_CONSECUTIVE_UNMATCHED_SAMPLES &&
          task.quietDurationMs >= deadlockConfirmMs
        ) {
          if (isSameSessionMainLoopBusy(task, ctx, tracker)) {
            healthState = "SILENT_COMPUTING";
            exitDeliveryPending = true;
          } else {
            healthState = "ZOMBIE_STALE";
            rootCause = "PROCESS_EXITED_STALE_STATE";
          }
        } else {
          healthState = "SILENT_COMPUTING";
        }
      }
      // Case C (D-06): Low confidence attribution -> conservative SILENT_COMPUTING, never killable deadlock/zombie
      else if (match.confidence === "low") {
        healthState = "SILENT_COMPUTING";
        probeConfidence = "low";
        tracker.consecutiveZeroGrowth = 0;
        tracker.consecutiveUnmatched = 0;
        if (match.boundaryKind !== undefined) {
          boundaryKind = match.boundaryKind;
        }
      }
      // Case D (D-01, D-02, D-03, D-06, Phase 12 D-04/D-05/D-06): High/medium live process tree
      else {
        tracker.consecutiveUnmatched = 0;
        boundaryKind = match.boundaryKind ?? "none";
        const isOpaque = boundaryKind !== "none";
        const effectiveOpaqueDeadlockMs = computeEffectiveOpaqueDeadlockMs(
          task.notificationTimeoutSec,
        );
        const sameRootSignature =
          tracker.lastCounters !== undefined &&
          prevRootPid === match.rootPid &&
          (prevRootCreationDateIso ?? "") === (match.rootCreationDateIso ?? "");

        if (
          !sameRootSignature ||
          tracker.lastCounters === undefined ||
          match.counters === undefined
        ) {
          // Establish baseline on first sighting of this process tree signature.
          tracker.lastCounters = match.counters;
          tracker.lastRootCreationDateIso = match.rootCreationDateIso;
          tracker.consecutiveZeroGrowth = 0;
          tracker.lastSampledAtMs = ctx.snapshotCapturedAtMs ?? ctx.nowMs;
          healthState = "SILENT_COMPUTING";
        } else {
          deltas = computeCounterDeltas(match.counters, tracker.lastCounters);
          const hasActivity =
            deltas.cpuDelta100ns > 0n ||
            deltas.ioTransferDeltaBytes > 0n ||
            deltas.otherTransferDeltaBytes > 0n ||
            deltas.otherOperationDelta > 0n;

          if (isNewSample) {
            tracker.lastSampledAtMs = ctx.snapshotCapturedAtMs ?? ctx.nowMs;
            tracker.lastCounters = match.counters;
            if (hasActivity || logGrew) {
              tracker.consecutiveZeroGrowth = 0;
            } else {
              tracker.consecutiveZeroGrowth += 1;
            }
          }

          const logTailHint =
            ctx.logTailHintByTaskId?.get(compositeId) ?? ctx.logTailHintByTaskId?.get(task.taskKey);
          const strongEvidence = hasStrongDeadlockLogEvidence(logTailHint);
          const hasZeroSamples = tracker.consecutiveZeroGrowth >= consecutiveZeroSamplesRequired;
          const canPierceOpaque = isOpaque && strongEvidence.matched;
          const meetsThreshold =
            !isOpaque || canPierceOpaque
              ? task.quietDurationMs >= deadlockConfirmMs
              : task.quietDurationMs >= effectiveOpaqueDeadlockMs;

          if (hasZeroSamples && meetsThreshold) {
            healthState = "SUSPECTED_DEADLOCK";
            if (isOpaque) {
              opaqueTimeoutOnly = !strongEvidence.matched;
            }
            rootCause = classifyDeadlockRootCause({
              hasOrphanGrandchild: false,
              commandLine: task.commandLine,
              title: task.title,
              logTailHint,
              boundaryKind,
              opaqueTimeoutOnly,
            });
          } else {
            healthState = "SILENT_COMPUTING";
          }
        }

        const guest =
          boundaryKind === "wsl_vm"
            ? (ctx.wslGuestByTaskId?.get(compositeId) ?? ctx.wslGuestByTaskId?.get(task.taskKey))
            : undefined;

        if (guest !== undefined) {
          if (guest.diagnostics.probeStatus !== "ok") {
            wslGuest = {
              ...guest.diagnostics,
              verdict: "inconclusive",
            };
          } else {
            const logTailHint =
              ctx.logTailHintByTaskId?.get(compositeId) ??
              ctx.logTailHintByTaskId?.get(task.taskKey);
            const strongEvidence = hasStrongDeadlockLogEvidence(logTailHint);
            const isNewGuestSample =
              tracker.lastGuestSampledAtMs === undefined ||
              guest.sampledAtMs > tracker.lastGuestSampledAtMs;

            if (isNewGuestSample) {
              const guestRootPidChanged =
                guest.rootPid !== undefined || tracker.lastGuestRootPid !== undefined
                  ? guest.rootPid !== tracker.lastGuestRootPid
                  : guest.diagnostics.leafPid !== undefined &&
                    tracker.lastGuestLeafPid !== undefined &&
                    guest.diagnostics.leafPid !== tracker.lastGuestLeafPid;
              const guestLeafPidChanged =
                guest.diagnostics.leafPid !== undefined &&
                tracker.lastGuestLeafPid !== undefined &&
                guest.diagnostics.leafPid !== tracker.lastGuestLeafPid;

              if (guestRootPidChanged) {
                tracker.lastGuestCounters = undefined;
                tracker.consecutiveGuestZeroGrowth = 0;
                tracker.lastGuestHadActivity = undefined;
                tracker.lastGuestVerdict = undefined;
              } else if (guestLeafPidChanged) {
                tracker.consecutiveGuestZeroGrowth = 0;
              }

              const hasPrevGuestCounters = tracker.lastGuestCounters !== undefined;
              const nextCpuTicks = guest.cpuTicks ?? 0n;
              const nextIoBytes = guest.ioBytes ?? 0n;
              const cpuDelta =
                hasPrevGuestCounters && tracker.lastGuestCounters !== undefined
                  ? safeBigIntDelta(nextCpuTicks, tracker.lastGuestCounters.cpuTicks)
                  : 0n;
              const ioDelta =
                hasPrevGuestCounters && tracker.lastGuestCounters !== undefined
                  ? safeBigIntDelta(nextIoBytes, tracker.lastGuestCounters.ioBytes)
                  : 0n;
              const hadActivity = Boolean(cpuDelta > 0n || ioDelta > 0n || logGrew);

              tracker.lastGuestSampledAtMs = guest.sampledAtMs;
              tracker.lastGuestLeafPid = guest.diagnostics.leafPid;
              tracker.lastGuestRootPid = guest.rootPid;
              tracker.lastGuestCounters = { cpuTicks: nextCpuTicks, ioBytes: nextIoBytes };
              tracker.lastGuestHadActivity = hadActivity;

              if (hadActivity) {
                tracker.consecutiveGuestZeroGrowth = 0;
              } else if (hasPrevGuestCounters && !guestLeafPidChanged) {
                tracker.consecutiveGuestZeroGrowth += 1;
              }
            }

            const wchan = guest.diagnostics.wchan;
            const stdinKind = guest.diagnostics.stdinKind;
            const tcpCount = guest.diagnostics.establishedTcpCount ?? 0;
            const hasGuestZeroSamples =
              tracker.consecutiveGuestZeroGrowth >= WSL_GUEST_CONSECUTIVE_ZERO_SAMPLES;

            let verdict: WslGuestVerdict = "inconclusive";
            rootCause = undefined;
            opaqueTimeoutOnly = undefined;

            const hasExplicitReadWait =
              wchan !== undefined && EXPLICIT_READ_WCHANS.has(wchan) && stdinKind !== "dev_null";
            const isNonInteractive =
              stdinKind === "dev_null" ||
              (!hasExplicitReadWait &&
                hasAllSegmentsNonInteractiveExemption(task.commandLine ?? ""));

            // D-04 / D-06 Priority 1: Active Linux compute bypasses opaque timeout guard.
            if (tracker.lastGuestHadActivity === true) {
              verdict = "active_compute";
              healthState = "SILENT_COMPUTING";
            }
            // D-04 / D-06 Priority 2: Non-interactive stdin (/dev/null or all-segment CLI exemption) without strong log tail.
            else if (isNonInteractive && !strongEvidence.matched) {
              verdict = "non_interactive_wait";
              if (task.quietDurationMs >= effectiveOpaqueDeadlockMs) {
                healthState = "SUSPECTED_DEADLOCK";
                opaqueTimeoutOnly = true;
                rootCause = classifyDeadlockRootCause({
                  hasOrphanGrandchild: false,
                  commandLine: task.commandLine,
                  title: task.title,
                  logTailHint,
                  boundaryKind,
                  opaqueTimeoutOnly,
                });
              } else {
                healthState = "SILENT_COMPUTING";
              }
            }
            // D-04 Priority 3: Explicit stdin/tty/pipe read overrides active TCP.
            else if (
              wchan !== undefined &&
              EXPLICIT_READ_WCHANS.has(wchan) &&
              stdinKind !== "dev_null"
            ) {
              if (hasGuestZeroSamples && task.quietDurationMs >= deadlockConfirmMs) {
                verdict = "stdin_blocked";
                healthState = "SUSPECTED_DEADLOCK";
                rootCause = "STDIN_BLOCKED";
                opaqueTimeoutOnly = false;
              } else {
                verdict = "inconclusive";
                healthState = "SILENT_COMPUTING";
              }
            }
            // D-04 Priority 4: Active ESTABLISHED TCP remote wait (do_poll / hrtimer_nanosleep / ep_poll / etc.)
            // when not in explicit stdin read wait and without strong log-tail evidence.
            else if (tcpCount > 0 && !strongEvidence.matched) {
              verdict = "remote_wait";
              if (task.quietDurationMs >= effectiveOpaqueDeadlockMs) {
                healthState = "SUSPECTED_DEADLOCK";
                opaqueTimeoutOnly = true;
                rootCause = classifyDeadlockRootCause({
                  hasOrphanGrandchild: false,
                  commandLine: task.commandLine,
                  title: task.title,
                  logTailHint,
                  boundaryKind,
                  opaqueTimeoutOnly,
                });
              } else {
                healthState = "SILENT_COMPUTING";
              }
            } else if (
              wchan === "do_poll" &&
              tcpCount === 0 &&
              (stdinKind === "pipe" || stdinKind === "tty")
            ) {
              if (hasGuestZeroSamples && task.quietDurationMs >= deadlockConfirmMs) {
                verdict = "stdin_blocked";
                healthState = "SUSPECTED_DEADLOCK";
                rootCause = "STDIN_BLOCKED";
                opaqueTimeoutOnly = false;
              } else {
                verdict = "inconclusive";
                healthState = "SILENT_COMPUTING";
              }
            }
            // Fallthrough (incl. strongEvidence.matched on dev_null / non-interactive / do_poll+TCP):
            // Preserve Case D strong log-tail evidence piercing semantics.
            else {
              verdict = "inconclusive";
              const canPierceOpaque = isOpaque && strongEvidence.matched;
              const meetsThreshold =
                !isOpaque || canPierceOpaque
                  ? task.quietDurationMs >= deadlockConfirmMs
                  : task.quietDurationMs >= effectiveOpaqueDeadlockMs;
              const hasZeroSamples =
                tracker.consecutiveZeroGrowth >= consecutiveZeroSamplesRequired ||
                hasGuestZeroSamples;

              if (hasZeroSamples && meetsThreshold) {
                healthState = "SUSPECTED_DEADLOCK";
                if (isOpaque) {
                  opaqueTimeoutOnly = !strongEvidence.matched;
                }
                rootCause = classifyDeadlockRootCause({
                  hasOrphanGrandchild: false,
                  commandLine: task.commandLine,
                  title: task.title,
                  logTailHint,
                  boundaryKind,
                  opaqueTimeoutOnly,
                });
              } else {
                healthState = "SILENT_COMPUTING";
              }
            }

            tracker.lastGuestVerdict = verdict;
            wslGuest = {
              ...guest.diagnostics,
              verdict,
              consecutiveZeroGrowth: tracker.consecutiveGuestZeroGrowth,
            };
          }
        }
      }
    }

    const { wakeupNeeded, wakeupReason } = resolveWakeupSignals(
      task,
      healthState,
      exitDeliveryPending,
    );
    const processTree = buildProcessTreeDigest(task, match, ctx.probeMode, deltas);
    const summary = buildDefaultSummary(task, healthState, rootCause, wakeupReason);

    return {
      healthState,
      ...(rootCause !== undefined ? { rootCause } : {}),
      wakeupNeeded,
      ...(wakeupReason !== undefined ? { wakeupReason } : {}),
      probeMode: ctx.probeMode,
      probeConfidence,
      ...(probeExempt !== undefined ? { probeExempt } : {}),
      ...(boundaryKind !== undefined ? { boundaryKind } : {}),
      ...(exitDeliveryPending !== undefined ? { exitDeliveryPending } : {}),
      ...(opaqueTimeoutOnly !== undefined ? { opaqueTimeoutOnly } : {}),
      ...(wslGuest !== undefined ? { wslGuest } : {}),
      ...(processTree !== undefined ? { processTree } : {}),
      listeningPorts: [],
      consecutiveZeroGrowth: tracker.consecutiveZeroGrowth,
      evaluatedAt,
      summary,
    };
  }

  private getOrCreateTracker(
    compositeId: string,
    logBytes: number,
    nowMs: number,
  ): TaskTrackingState {
    let tracker = this.taskStates.get(compositeId);
    if (!tracker) {
      tracker = {
        lastLogBytes: logBytes,
        consecutiveZeroGrowth: 0,
        consecutiveUnmatched: 0,
        consecutiveGuestZeroGrowth: 0,
        firstSeenAtMs: nowMs,
      };
      this.taskStates.set(compositeId, tracker);
    }
    return tracker;
  }
}

function computeEffectiveOpaqueDeadlockMs(notificationTimeoutSec: number | undefined): number {
  if (
    notificationTimeoutSec === undefined ||
    !Number.isFinite(notificationTimeoutSec) ||
    notificationTimeoutSec <= 0
  ) {
    return OPAQUE_BOUNDARY_DEADLOCK_MS;
  }
  const fromTaskMs = Math.round(notificationTimeoutSec * 1_000);
  return Math.max(
    OPAQUE_BOUNDARY_DEADLOCK_MS,
    Math.min(fromTaskMs, OPAQUE_BOUNDARY_MAX_TIMEOUT_MS),
  );
}

function isSameSessionMainLoopBusy(
  task: TelemetryTask,
  ctx: HealthEvaluationContext,
  tracker: TaskTrackingState,
): boolean {
  if (task.quietDurationMs >= ZOMBIE_EXIT_DELIVERY_MAX_QUIET_MS) {
    return false;
  }
  if (task.dualSource.lsRunState === "RUN_STATE_IDLE") {
    return false;
  }

  const parsedStart = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
  const taskStartedAtMs = Number.isFinite(parsedStart) ? parsedStart : tracker.firstSeenAtMs;

  let latestActivityMs = Number.NEGATIVE_INFINITY;
  const transcriptMs = ctx.transcriptUpdatedAtMsByConv?.get(task.conversationId);
  if (
    transcriptMs !== undefined &&
    Number.isFinite(transcriptMs) &&
    transcriptMs > taskStartedAtMs
  ) {
    latestActivityMs = Math.max(latestActivityMs, transcriptMs);
  }

  if (ctx.hookEvents && ctx.hookEvents.length > 0) {
    for (const event of ctx.hookEvents) {
      if (event.conversationId !== task.conversationId) {
        continue;
      }
      if (!MAIN_LOOP_HOOK_EVENTS.has(event.hookEventName)) {
        continue;
      }
      const eventTsMs = Date.parse(event.ts);
      if (Number.isFinite(eventTsMs) && eventTsMs > taskStartedAtMs) {
        latestActivityMs = Math.max(latestActivityMs, eventTsMs);
      }
    }
  }

  return (
    Number.isFinite(latestActivityMs) &&
    ctx.nowMs - latestActivityMs < ZOMBIE_SESSION_ACTIVITY_GRACE_MS
  );
}

function computeElapsedSinceStartMs(
  startedAt: string | undefined,
  nowMs: number,
  tracker: TaskTrackingState,
): number {
  if (startedAt) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed)) {
      return Math.max(0, nowMs - parsed);
    }
  }
  return Math.max(0, nowMs - tracker.firstSeenAtMs);
}

function computeCounterDeltas(
  current: ProcessTreeCounters,
  previous: ProcessTreeCounters,
): CounterDeltas {
  return {
    cpuDelta100ns: safeBigIntDelta(current.cpuTime100ns, previous.cpuTime100ns),
    ioTransferDeltaBytes: safeBigIntDelta(current.ioTransferBytes, previous.ioTransferBytes),
    otherTransferDeltaBytes: safeBigIntDelta(
      current.otherTransferBytes,
      previous.otherTransferBytes,
    ),
    otherOperationDelta: safeBigIntDelta(current.otherOperationCount, previous.otherOperationCount),
  };
}

function resolveWakeupSignals(
  task: TelemetryTask,
  healthState: HealthState,
  exitDeliveryPending?: boolean,
): { wakeupNeeded: boolean; wakeupReason?: WakeupReason } {
  if (exitDeliveryPending === true) {
    return { wakeupNeeded: false };
  }
  if (healthState === "SUSPECTED_DEADLOCK") {
    return { wakeupNeeded: true, wakeupReason: "deadlock_detected" };
  }
  if (healthState === "ZOMBIE_STALE") {
    return { wakeupNeeded: true, wakeupReason: "zombie_stale_detected" };
  }

  const discrepancyKind = task.dualSource.discrepancy?.kind;
  if (discrepancyKind === "ls_running_fs_completed" || discrepancyKind === "ls_running_fs_failed") {
    return { wakeupNeeded: true, wakeupReason: "ls_running_fs_terminal" };
  }

  if (
    (healthState === "DONE" || healthState === "FAILED" || healthState === "SILENT_COMPUTING") &&
    task.undeliveredCount > 0 &&
    task.taskKind !== "schedule"
  ) {
    return { wakeupNeeded: true, wakeupReason: "undelivered_messages" };
  }

  return { wakeupNeeded: false };
}

function buildProcessTreeDigest(
  task: TelemetryTask,
  match: ProcessMatchResult | undefined,
  probeMode: ProbeMode,
  deltas: CounterDeltas | undefined,
): ProcessTreeDigest | undefined {
  if (task.taskKind === "schedule" || probeMode === "noop_fallback" || !match) {
    return undefined;
  }

  const hasAnyPid =
    match.rootPid !== undefined || match.descendantPids.length > 0 || match.orphanPids.length > 0;
  if (!hasAnyPid || match.confidence === "none") {
    return undefined;
  }

  const uniquePidCount = new Set<number>([
    ...(match.rootPid !== undefined ? [match.rootPid] : []),
    ...match.descendantPids,
    ...match.orphanPids,
  ]).size;

  const totalProcessCount =
    match.matchedProcesses.length > 0 ? match.matchedProcesses.length : uniquePidCount;

  const pidCreationDates: Record<string, string> = {};
  const creationDateByPid = new Map<number, string>();
  for (const proc of match.matchedProcesses) {
    if (proc.creationDateIso) {
      creationDateByPid.set(proc.pid, proc.creationDateIso);
    }
  }
  if (match.rootPid !== undefined) {
    const rootIso = match.rootCreationDateIso ?? creationDateByPid.get(match.rootPid);
    if (rootIso) {
      pidCreationDates[String(match.rootPid)] = rootIso;
    }
  }
  for (const orphanPid of match.orphanPids) {
    const orphanIso = creationDateByPid.get(orphanPid);
    if (orphanIso) {
      pidCreationDates[String(orphanPid)] = orphanIso;
    }
  }
  const hasPidCreationDates = Object.keys(pidCreationDates).length > 0;

  return {
    ...(match.rootPid !== undefined ? { rootPid: match.rootPid } : {}),
    ...(match.rootName !== undefined ? { rootName: match.rootName } : {}),
    ...(match.rootCreationDateIso !== undefined
      ? { rootCreationDateIso: match.rootCreationDateIso }
      : {}),
    ...(hasPidCreationDates ? { pidCreationDates } : {}),
    ...(match.rootCommandLineRedacted !== undefined
      ? { rootCommandLineRedacted: match.rootCommandLineRedacted }
      : {}),
    descendantPids: [...match.descendantPids],
    orphanPids: [...match.orphanPids],
    totalProcessCount,
    hasOrphanGrandchild: match.hasOrphanGrandchild,
    ...(deltas !== undefined
      ? {
          cpuDelta100ns: deltas.cpuDelta100ns.toString(),
          ioTransferDeltaBytes: deltas.ioTransferDeltaBytes.toString(),
          otherTransferDeltaBytes: deltas.otherTransferDeltaBytes.toString(),
          otherOperationDelta: deltas.otherOperationDelta.toString(),
        }
      : {}),
  };
}

function buildDefaultSummary(
  task: TelemetryTask,
  healthState: HealthState,
  rootCause?: HealthRootCause,
  wakeupReason?: WakeupReason,
): string {
  const label = task.title || task.commandLine || task.taskKey;
  if (rootCause) {
    return `${label}: ${healthState} (${rootCause})`;
  }
  if (wakeupReason) {
    return `${label}: ${healthState} (${wakeupReason})`;
  }
  return `${label}: ${healthState}`;
}
