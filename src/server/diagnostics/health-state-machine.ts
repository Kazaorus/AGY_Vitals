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
  type ProbeConfidence,
  type ProbeMode,
  type ProcessMatchResult,
  type ProcessTreeCounters,
  type ProcessTreeDigest,
  STARTUP_GRACE_MS,
  type TaskHealthDiagnostics,
  type TelemetryTask,
  type WakeupReason,
} from "../../shared/index";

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
  lastSampledAtMs?: number;
  firstSeenAtMs: number;
}

interface CounterDeltas {
  cpuDelta100ns: bigint;
  ioTransferDeltaBytes: bigint;
  otherTransferDeltaBytes: bigint;
  otherOperationDelta: bigint;
}

const STDIN_BLOCKED_PATTERNS: readonly RegExp[] = [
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
  /\[y\/n\]/i,
  /\(y\/n\)/i,
  /\bpress\s+enter\b/i,
  /\benter\s+to\s+continue\b/i,
];

const STDIN_PROMPT_LINE_END = /\?\s*$/;

const PYTHON_RUNTIME_PATTERN = /\b(?:python(?:\d+(?:\.\d+)*)?|pytest)(?:\.exe)?\b/i;
const PYTHON_UNBUFFERED_FLAG = /(?:^|\s)-u(?:\s|$)/;
const PYTHON_UNBUFFERED_ENV = /\bPYTHONUNBUFFERED\s*=\s*(?:1|true|yes)\b/i;

const STDOUT_PIPE_CHAIN_PATTERN = /\|\s*(?:tee|findstr|select-string|grep)\b/i;
const STDOUT_BUFFERED_RUNNER_PATTERN = /\b(?:cargo|cmake|mvn|gradle|msbuild)\b|\bdotnet\s+build\b/i;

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
}): HealthRootCause {
  if (options.hasOrphanGrandchild) {
    return "GRANDCHILD_HANDLE_LEAK";
  }

  const commandLine = options.commandLine ?? "";
  const title = options.title ?? "";
  const logTailHint = options.logTailHint ?? "";
  const combined = `${commandLine}\n${title}\n${logTailHint}`;

  for (const pattern of STDIN_BLOCKED_PATTERNS) {
    if (pattern.test(combined)) {
      return "STDIN_BLOCKED";
    }
  }

  if (logTailHint.length > 0 && STDIN_PROMPT_LINE_END.test(logTailHint)) {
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

  return "STDIN_BLOCKED";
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
    let deltas: CounterDeltas | undefined;

    // D-10 Precedence 1: Terminal states (DONE / FAILED)
    if (task.status === "completed" || task.status === "failed") {
      healthState = task.status === "completed" ? "DONE" : "FAILED";
      tracker.consecutiveZeroGrowth = 0;
    }
    // D-10 Precedence 2: Approval gate (NEEDS_APPROVAL)
    else if (task.isApprovalPending === true || hasHookApproval) {
      healthState = "NEEDS_APPROVAL";
      rootCause = "APPROVAL_GATE";
      tracker.consecutiveZeroGrowth = 0;
    }
    // D-04 Precedence 3: Schedule / Cron / Timer 100% OS probe exemption
    else if (task.taskKind === "schedule") {
      healthState = "ACTIVE";
      probeExempt = true;
      probeConfidence = "none";
      tracker.consecutiveZeroGrowth = 0;
    }
    // D-10 Precedence 4: Active output or below silence threshold
    else if (
      task.quietDurationMs < silenceThresholdMs ||
      (task.status === "running" && task.recentBytesPerSec > 0)
    ) {
      healthState = "ACTIVE";
      tracker.consecutiveZeroGrowth = 0;
    }
    // D-15 Precedence 5: Transparent FallbackNoopProbe degradation on non-Windows hosts
    else if (ctx.probeMode === "noop_fallback") {
      healthState = "SILENT_COMPUTING";
      probeConfidence = "none";
      tracker.consecutiveZeroGrowth = 0;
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
      // Case B (D-06): No valid process attribution (confidence === "none" or undefined)
      else if (!match || match.confidence === "none") {
        tracker.consecutiveZeroGrowth = 0;
        tracker.lastCounters = undefined;
        tracker.lastRootCreationDateIso = undefined;
        probeConfidence = "none";

        if (!withinStartupGrace && task.quietDurationMs >= silenceThresholdMs) {
          healthState = "ZOMBIE_STALE";
          rootCause = "PROCESS_EXITED_STALE_STATE";
        } else {
          healthState = "SILENT_COMPUTING";
        }
      }
      // Case C (D-06): Low confidence attribution -> conservative SILENT_COMPUTING, never killable deadlock/zombie
      else if (match.confidence === "low") {
        healthState = "SILENT_COMPUTING";
        probeConfidence = "low";
        tracker.consecutiveZeroGrowth = 0;
      }
      // Case D (D-02 + D-03): High/medium live process tree with 4-dimension BigInt AND debounce
      else {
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

          if (
            tracker.consecutiveZeroGrowth >= consecutiveZeroSamplesRequired &&
            task.quietDurationMs >= deadlockConfirmMs
          ) {
            healthState = "SUSPECTED_DEADLOCK";
            const logTailHint =
              ctx.logTailHintByTaskId?.get(compositeId) ??
              ctx.logTailHintByTaskId?.get(task.taskKey);
            rootCause = classifyDeadlockRootCause({
              hasOrphanGrandchild: false,
              commandLine: task.commandLine,
              title: task.title,
              logTailHint,
            });
          } else {
            healthState = "SILENT_COMPUTING";
          }
        }
      }
    }

    const { wakeupNeeded, wakeupReason } = resolveWakeupSignals(task, healthState);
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
        firstSeenAtMs: nowMs,
      };
      this.taskStates.set(compositeId, tracker);
    }
    return tracker;
  }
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
): { wakeupNeeded: boolean; wakeupReason?: WakeupReason } {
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
