import fs from "node:fs/promises";
import path from "node:path";
import {
  ANALYTICS_META_FILENAME,
  type AnalyticsClearResult,
  type AnalyticsMetaState,
  type AnalyticsQueryRequest,
  type AnalyticsQueryResult,
  aggregateAnalytics,
  type BridgeEvent,
  type BridgeEventDecision,
  EVENTS_LOG_FILENAME,
  type GovernanceBlockAction,
  type GovernanceBlockHistoryRecord,
  getPeakHealthSeverityRank,
  getTaskCompositeId,
  type HealthRootCause,
  type HealthState,
  type HistoryLedgerEntry,
  inferGovernanceRuleIds,
  isAnalyticsMetaState,
  isBridgeEvent,
  isHealthState,
  isHistoryLedgerEntry,
  mergePeakHealthState,
  normalizeCommandFingerprint,
  RESCUE_AUDIT_FILENAME,
  type RescueAuditEntry,
  type RescueKillTreeRequest,
  type RescueKillTreeResult,
  type RescueKillTreeStatus,
  TASK_HISTORY_FILENAME,
  TASK_HISTORY_FLUSH_DEBOUNCE_MS,
  TASK_HISTORY_MAX_BYTES,
  TASK_HISTORY_MAX_RECORDS,
  TASK_HISTORY_ROTATE_KEEP_RECORDS,
  type TaskHistoryRecord,
  type TelemetryTask,
  type TelemetryTaskStatus,
} from "../../shared/index";
import { type RenameFn, type SleepFn, writeJsonAtomic, writeTextAtomic } from "../bridge/atomic-fs";
import { safeLogStderr } from "../safe-stderr";

/**
 * Configuration options for {@link HistoryLedger}.
 */
export interface HistoryLedgerOptions {
  dataDir: string;
  maxRecords?: number;
  maxBytes?: number;
  rotateKeepRecords?: number;
  flushDebounceMs?: number;
  nowFn?: () => number;
  renameFn?: RenameFn;
  sleepFn?: SleepFn;
}

const GOVERNANCE_DECISION_ACTION: Partial<Record<BridgeEventDecision, GovernanceBlockAction>> = {
  deny: "deny",
  rewritten: "overwrite",
  ask: "warn",
  force_ask: "warn",
  warn: "warn",
};

const RESCUE_STATUS_SET: ReadonlySet<string> = new Set<RescueKillTreeStatus>([
  "killed",
  "already_exited",
  "partial",
  "blocked",
  "failed",
]);

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) {
    return undefined;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function maxDefinedTimestampMs(...values: Array<number | undefined>): number | undefined {
  let max: number | undefined;
  for (const val of values) {
    if (val !== undefined && (max === undefined || val > max)) {
      max = val;
    }
  }
  return max;
}

function maxIsoTimestamp(a: string, b?: string): string {
  if (!b) {
    return a;
  }
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== undefined && bMs !== undefined) {
    return bMs > aMs ? b : a;
  }
  return b > a ? b : a;
}

function minIsoTimestamp(a: string, b?: string): string {
  if (!b) {
    return a;
  }
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== undefined && bMs !== undefined) {
    return bMs < aMs ? b : a;
  }
  return b < a ? b : a;
}

function deriveHealthStateFromTask(task: TelemetryTask): HealthState {
  if (task.health?.healthState) {
    return task.health.healthState;
  }
  if (task.status === "completed") {
    return "DONE";
  }
  if (task.status === "failed") {
    return "FAILED";
  }
  if (task.status === "silent") {
    return "SILENT_COMPUTING";
  }
  if (task.isApprovalPending) {
    return "NEEDS_APPROVAL";
  }
  return "ACTIVE";
}

function isTerminalTaskState(status: TelemetryTaskStatus, healthState: HealthState): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    healthState === "DONE" ||
    healthState === "FAILED"
  );
}

function getEntryTimestampMs(entry: HistoryLedgerEntry): number {
  if (entry.kind === "task") {
    return (
      parseTimestampMs(entry.lastSeenAt) ??
      parseTimestampMs(entry.finishedAt) ??
      parseTimestampMs(entry.firstSeenAt) ??
      0
    );
  }
  return parseTimestampMs(entry.ts) ?? 0;
}

function buildGovernanceBlockId(event: BridgeEvent): string {
  return `gov::${event.ts}::${event.conversationId ?? ""}::${event.toolCallId ?? ""}::${event.stepIdx ?? ""}::${event.decision ?? ""}`;
}

function isRescueAuditRecord(value: unknown): value is RescueAuditEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    rec.schemaVersion === 1 &&
    rec.action === "kill_tree" &&
    typeof rec.ts === "string" &&
    rec.ts.length > 0 &&
    typeof rec.conversationId === "string" &&
    rec.conversationId.length > 0 &&
    typeof rec.taskKey === "string" &&
    rec.taskKey.length > 0 &&
    typeof rec.status === "string" &&
    RESCUE_STATUS_SET.has(rec.status) &&
    (rec.healthState === undefined || isHealthState(rec.healthState)) &&
    (rec.commandPreviewRedacted === undefined || typeof rec.commandPreviewRedacted === "string")
  );
}

function mergePeakRootCause(
  existingState: HealthState,
  existingCause: HealthRootCause | undefined,
  incomingState: HealthState,
  incomingCause: HealthRootCause | undefined,
): HealthRootCause | undefined {
  const existingRank = getPeakHealthSeverityRank(existingState);
  const incomingRank = getPeakHealthSeverityRank(incomingState);
  if (incomingRank > existingRank) {
    return incomingCause ?? existingCause;
  }
  if (incomingRank === existingRank && incomingCause !== undefined) {
    return incomingCause;
  }
  return existingCause ?? incomingCause;
}

function mergeTaskRecords(
  existing: TaskHistoryRecord,
  incoming: TaskHistoryRecord,
): TaskHistoryRecord {
  const peakHealthState = mergePeakHealthState(existing.peakHealthState, incoming.peakHealthState);
  const preferIncomingFingerprint =
    incoming.fingerprint.length > 0 &&
    incoming.fingerprint !== "<EMPTY>" &&
    (existing.fingerprint === "<EMPTY>" || existing.fingerprint.length === 0);

  return {
    ...existing,
    ...incoming,
    parentConversationId: incoming.parentConversationId ?? existing.parentConversationId,
    firstSeenAt: minIsoTimestamp(existing.firstSeenAt, incoming.firstSeenAt),
    lastSeenAt: maxIsoTimestamp(existing.lastSeenAt, incoming.lastSeenAt),
    finishedAt: incoming.finishedAt ?? existing.finishedAt,
    peakHealthState,
    hadDeadlock:
      existing.hadDeadlock || incoming.hadDeadlock || peakHealthState === "SUSPECTED_DEADLOCK",
    hadZombie: existing.hadZombie || incoming.hadZombie || peakHealthState === "ZOMBIE_STALE",
    rootCause: mergePeakRootCause(
      existing.peakHealthState,
      existing.rootCause,
      incoming.peakHealthState,
      incoming.rootCause,
    ),
    maxQuietDurationMs: Math.max(existing.maxQuietDurationMs, incoming.maxQuietDurationMs),
    rescued: existing.rescued || incoming.rescued,
    rescueStatus: incoming.rescueStatus ?? existing.rescueStatus,
    rescuedAt: incoming.rescuedAt ?? existing.rescuedAt,
    fingerprint: preferIncomingFingerprint ? incoming.fingerprint : existing.fingerprint,
    executable: preferIncomingFingerprint ? incoming.executable : existing.executable,
    sampleCommandRedacted: preferIncomingFingerprint
      ? incoming.sampleCommandRedacted
      : existing.sampleCommandRedacted,
  };
}

/**
 * Bounded, atomic, serialized `${PLUGIN_DATA}/task-history.jsonl` + `analytics-meta.json` ledger.
 * - Upserts tasks by composite `conversationId::taskKey` so 2.5s polling never double-counts.
 * - Deduplicates `PreToolUse` governance interventions with deterministic built-in rule attribution.
 * - Debounces routine updates at 5s (`timer.unref?.()`), flushes immediately on terminal/rescue/clear.
 * - Rotates at 2,000 records / 2 MiB keeping newest 1,500 via Windows NTFS-retried `writeTextAtomic`.
 * - Enforces `clearedAt` watermark anti-resurrection and strictly treats `rescue-audit.jsonl` as read-only.
 */
export class HistoryLedger {
  private readonly historyPath: string;
  private readonly metaPath: string;
  private readonly eventsPath: string;
  private readonly rescueAuditPath: string;
  private readonly maxRecords: number;
  private readonly maxBytes: number;
  private readonly rotateKeepRecords: number;
  private readonly flushDebounceMs: number;
  private readonly nowFn: () => number;
  private readonly renameFn?: RenameFn;
  private readonly sleepFn?: SleepFn;

  private entries: Map<string, HistoryLedgerEntry> = new Map();
  private clearedAtMs = 0;
  private clearedAtIso: string | undefined;
  private dirty = false;
  private loaded = false;
  private closed = false;
  private loadPromise: Promise<void> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private ingestChain: Promise<unknown> = Promise.resolve();
  private writeChain: Promise<unknown> = Promise.resolve();
  private closePromise: Promise<void> | null = null;

  constructor(options: HistoryLedgerOptions) {
    this.historyPath = path.join(options.dataDir, TASK_HISTORY_FILENAME);
    this.metaPath = path.join(options.dataDir, ANALYTICS_META_FILENAME);
    this.eventsPath = path.join(options.dataDir, EVENTS_LOG_FILENAME);
    this.rescueAuditPath = path.join(options.dataDir, RESCUE_AUDIT_FILENAME);
    this.maxRecords = Math.max(1, options.maxRecords ?? TASK_HISTORY_MAX_RECORDS);
    this.maxBytes = Math.max(256, options.maxBytes ?? TASK_HISTORY_MAX_BYTES);
    this.rotateKeepRecords = Math.max(
      1,
      Math.min(this.maxRecords, options.rotateKeepRecords ?? TASK_HISTORY_ROTATE_KEEP_RECORDS),
    );
    this.flushDebounceMs = Math.max(0, options.flushDebounceMs ?? TASK_HISTORY_FLUSH_DEBOUNCE_MS);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.renameFn = options.renameFn;
    this.sleepFn = options.sleepFn;
  }

  private enqueueIngest<T>(work: () => Promise<T>): Promise<T> {
    const task = this.ingestChain.then(work);
    this.ingestChain = task.catch(() => undefined);
    return task;
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(work);
    this.writeChain = task.catch(() => undefined);
    return task;
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleDebouncedFlush(): void {
    if (this.closed || this.flushTimer !== null) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!this.dirty || this.closed) {
        return;
      }
      void this.flush().catch((error: unknown) => {
        safeLogStderr("HistoryLedger debounced flush warning", String(error));
      });
    }, this.flushDebounceMs);
    this.flushTimer.unref?.();
  }

  /**
   * Lazily loads `analytics-meta.json`, `task-history.jsonl`, and performs read-only backfill
   * from `${PLUGIN_DATA}/events.jsonl` and `rescue-audit.jsonl` (strictly filtered by `clearedAt`).
   */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    if (this.loadPromise !== null) {
      return this.loadPromise;
    }
    this.loadPromise = this.loadInternal().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async loadInternal(): Promise<void> {
    if (this.loaded) {
      return;
    }

    // 1. Load analytics-meta.json (clearedAt watermark)
    try {
      const metaRaw = await fs.readFile(this.metaPath, "utf8");
      const parsed: unknown = JSON.parse(metaRaw);
      if (isAnalyticsMetaState(parsed) && parsed.clearedAt) {
        const ms = parseTimestampMs(parsed.clearedAt);
        if (ms !== undefined) {
          this.clearedAtMs = ms;
          this.clearedAtIso = parsed.clearedAt;
        }
      }
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        safeLogStderr("HistoryLedger meta load warning", String(error));
      }
    }

    // 2. Load task-history.jsonl (skipping malformed lines and <= clearedAt entries)
    try {
      const historyRaw = await fs.readFile(this.historyPath, "utf8");
      for (const rawLine of historyRaw.split("\n")) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (!isHistoryLedgerEntry(parsed)) {
            continue;
          }
          const tsMs = getEntryTimestampMs(parsed);
          if (this.clearedAtMs > 0 && tsMs <= this.clearedAtMs) {
            continue;
          }
          if (parsed.kind === "task") {
            const existing = this.entries.get(parsed.id);
            if (existing && existing.kind === "task") {
              this.entries.set(parsed.id, mergeTaskRecords(existing, parsed));
            } else {
              this.entries.set(parsed.id, parsed);
            }
          } else {
            if (!this.entries.has(parsed.id)) {
              this.entries.set(parsed.id, parsed);
            }
          }
        } catch {
          // Skip malformed JSONL lines without discarding valid history.
        }
      }
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        safeLogStderr("HistoryLedger history load warning", String(error));
      }
    }

    // 3. Read-only backfill from ${PLUGIN_DATA}/events.jsonl
    let backfilled = false;
    try {
      const eventsRaw = await fs.readFile(this.eventsPath, "utf8");
      const bridgeEvents: BridgeEvent[] = [];
      for (const rawLine of eventsRaw.split("\n")) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isBridgeEvent(parsed)) {
            bridgeEvents.push(parsed);
          }
        } catch {
          // Skip malformed lines.
        }
      }
      if (this.applyBridgeEvents(bridgeEvents)) {
        backfilled = true;
      }
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        safeLogStderr("HistoryLedger events backfill warning", String(error));
      }
    }

    // 4. Strictly read-only backfill from ${PLUGIN_DATA}/rescue-audit.jsonl (NEVER write/truncate/delete)
    try {
      const auditRaw = await fs.readFile(this.rescueAuditPath, "utf8");
      for (const rawLine of auditRaw.split("\n")) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isRescueAuditRecord(parsed) && this.applyRescueAuditEntry(parsed)) {
            backfilled = true;
          }
        } catch {
          // Skip malformed lines.
        }
      }
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        safeLogStderr("HistoryLedger audit backfill warning", String(error));
      }
    }

    this.loaded = true;
    if (backfilled) {
      this.dirty = true;
      if (!this.closed) {
        this.scheduleDebouncedFlush();
      }
    }
  }

  private applyBridgeEvents(events: readonly BridgeEvent[]): boolean {
    let added = false;
    for (const event of events) {
      if (event.hookEventName !== "PreToolUse" || !event.decision) {
        continue;
      }
      const action = GOVERNANCE_DECISION_ACTION[event.decision];
      if (!action) {
        continue;
      }
      const tsMs = parseTimestampMs(event.ts);
      if (this.clearedAtMs > 0 && (tsMs === undefined || tsMs <= this.clearedAtMs)) {
        continue;
      }

      const id = buildGovernanceBlockId(event);
      if (this.entries.has(id)) {
        continue;
      }

      const fp = normalizeCommandFingerprint(event.commandPreview);
      const explicitRuleIds =
        event.matchedRuleIds ?? (event.matchedRuleId ? [event.matchedRuleId] : undefined);
      const matchedRuleIds = inferGovernanceRuleIds(
        event.commandPreview,
        event.decision,
        explicitRuleIds,
      );
      const conversationId =
        event.conversationId && event.conversationId.trim().length > 0
          ? event.conversationId.trim()
          : "unknown";

      const record: GovernanceBlockHistoryRecord = {
        schemaVersion: 1,
        kind: "governance_block",
        id,
        ts: event.ts,
        conversationId,
        action,
        decision: event.decision,
        matchedRuleIds,
        fingerprint: fp.fingerprint,
        executable: fp.executable,
        sampleCommandRedacted: fp.sampleCommandRedacted,
      };
      this.entries.set(id, record);
      added = true;
    }
    return added;
  }

  private applyRescueAuditEntry(audit: RescueAuditEntry): boolean {
    const tsMs = parseTimestampMs(audit.ts);
    if (this.clearedAtMs > 0 && (tsMs === undefined || tsMs <= this.clearedAtMs)) {
      return false;
    }

    const id = getTaskCompositeId({
      conversationId: audit.conversationId,
      taskKey: audit.taskKey,
    });
    const existingRaw = this.entries.get(id);
    const existing = existingRaw?.kind === "task" ? existingRaw : undefined;
    const fp = audit.commandPreviewRedacted
      ? normalizeCommandFingerprint(audit.commandPreviewRedacted)
      : undefined;

    if (existing) {
      const nextPeak = audit.healthState
        ? mergePeakHealthState(existing.peakHealthState, audit.healthState)
        : existing.peakHealthState;
      const nextHadDeadlock =
        existing.hadDeadlock ||
        audit.healthState === "SUSPECTED_DEADLOCK" ||
        nextPeak === "SUSPECTED_DEADLOCK";
      const nextHadZombie =
        existing.hadZombie || audit.healthState === "ZOMBIE_STALE" || nextPeak === "ZOMBIE_STALE";
      const nextRescuedAt = maxIsoTimestamp(audit.ts, existing.rescuedAt);
      const needsFingerprint =
        fp !== undefined &&
        (existing.fingerprint === "<EMPTY>" || existing.fingerprint.length === 0);

      if (
        existing.rescued &&
        existing.rescueStatus === audit.status &&
        existing.rescuedAt === nextRescuedAt &&
        existing.peakHealthState === nextPeak &&
        existing.hadDeadlock === nextHadDeadlock &&
        existing.hadZombie === nextHadZombie &&
        !needsFingerprint
      ) {
        return false;
      }

      this.entries.set(id, {
        ...existing,
        lastSeenAt: maxIsoTimestamp(existing.lastSeenAt, audit.ts),
        peakHealthState: nextPeak,
        hadDeadlock: nextHadDeadlock,
        hadZombie: nextHadZombie,
        rescued: true,
        rescueStatus: audit.status,
        rescuedAt: nextRescuedAt,
        fingerprint: needsFingerprint && fp ? fp.fingerprint : existing.fingerprint,
        executable: needsFingerprint && fp ? fp.executable : existing.executable,
        sampleCommandRedacted:
          needsFingerprint && fp ? fp.sampleCommandRedacted : existing.sampleCommandRedacted,
      });
      return true;
    }

    const terminalKill = audit.status === "killed" || audit.status === "already_exited";
    const finalStatus: TelemetryTaskStatus = terminalKill ? "failed" : "running";
    const finalHealthState: HealthState = terminalKill ? "FAILED" : (audit.healthState ?? "ACTIVE");
    const peakHealthState: HealthState = audit.healthState ?? finalHealthState;

    const record: TaskHistoryRecord = {
      schemaVersion: 1,
      kind: "task",
      id,
      conversationId: audit.conversationId,
      taskKey: audit.taskKey,
      firstSeenAt: audit.ts,
      lastSeenAt: audit.ts,
      ...(terminalKill ? { finishedAt: audit.ts } : {}),
      finalStatus,
      finalHealthState,
      peakHealthState,
      hadDeadlock: peakHealthState === "SUSPECTED_DEADLOCK",
      hadZombie: peakHealthState === "ZOMBIE_STALE",
      maxQuietDurationMs: 0,
      rescued: true,
      rescueStatus: audit.status,
      rescuedAt: audit.ts,
      fingerprint: fp?.fingerprint ?? "<EMPTY>",
      executable: fp?.executable ?? "",
      sampleCommandRedacted: fp?.sampleCommandRedacted ?? "",
    };
    this.entries.set(id, record);
    return true;
  }

  private buildUpsertedTask(
    task: TelemetryTask,
    existing: TaskHistoryRecord | undefined,
    nowIso: string,
  ): {
    record: TaskHistoryRecord;
    enteredTerminal: boolean;
    keyFieldsChanged: boolean;
  } {
    const finalHealthState = deriveHealthStateFromTask(task);
    const isTerminal = isTerminalTaskState(task.status, finalHealthState);
    const wasTerminal = existing
      ? isTerminalTaskState(existing.finalStatus, existing.finalHealthState)
      : false;
    const enteredTerminal = isTerminal && !wasTerminal;

    if (wasTerminal && !isTerminal && existing) {
      const existingFinishedMs = parseTimestampMs(existing.finishedAt);
      const incomingStartedMs = parseTimestampMs(task.startedAt);
      const isConfirmedRestart =
        existingFinishedMs !== undefined
          ? incomingStartedMs !== undefined && incomingStartedMs > existingFinishedMs
          : incomingStartedMs !== undefined || task.taskKind !== "unknown";
      if (!isConfirmedRestart) {
        return { record: existing, enteredTerminal: false, keyFieldsChanged: false };
      }
    }

    const taskQuietMs = Number.isFinite(task.quietDurationMs)
      ? Math.max(0, Math.round(task.quietDurationMs))
      : 0;
    const maxQuietDurationMs =
      wasTerminal && isTerminal && existing
        ? existing.maxQuietDurationMs
        : existing
          ? Math.max(existing.maxQuietDurationMs, taskQuietMs)
          : taskQuietMs;

    const peakHealthState = existing
      ? mergePeakHealthState(existing.peakHealthState, finalHealthState)
      : finalHealthState;
    const hadDeadlock =
      (existing?.hadDeadlock ?? false) ||
      finalHealthState === "SUSPECTED_DEADLOCK" ||
      peakHealthState === "SUSPECTED_DEADLOCK";
    const hadZombie =
      (existing?.hadZombie ?? false) ||
      finalHealthState === "ZOMBIE_STALE" ||
      peakHealthState === "ZOMBIE_STALE";

    const rootCause: HealthRootCause | undefined = existing
      ? mergePeakRootCause(
          existing.peakHealthState,
          existing.rootCause,
          finalHealthState,
          task.health?.rootCause,
        )
      : task.health?.rootCause;
    const parentConversationId = task.parentConversationId ?? existing?.parentConversationId;

    const explicitCmd = task.health?.processTree?.rootCommandLineRedacted ?? task.commandLine;
    const rawCmdForFingerprint = explicitCmd ?? task.title;
    let fingerprint = existing?.fingerprint ?? "<EMPTY>";
    let executable = existing?.executable ?? "";
    let sampleCommandRedacted = existing?.sampleCommandRedacted ?? "";

    const titleSampleRedacted = normalizeCommandFingerprint(task.title).sampleCommandRedacted;
    const existingWasTitleOrEmpty =
      !existing ||
      existing.fingerprint === "<EMPTY>" ||
      existing.fingerprint.length === 0 ||
      (titleSampleRedacted.length > 0 && existing.sampleCommandRedacted === titleSampleRedacted);

    if (
      !existing ||
      existing.fingerprint === "<EMPTY>" ||
      existing.fingerprint.length === 0 ||
      (explicitCmd !== undefined && explicitCmd.trim().length > 0 && existingWasTitleOrEmpty)
    ) {
      const normalized = normalizeCommandFingerprint(rawCmdForFingerprint);
      if (
        !existing ||
        existing.fingerprint === "<EMPTY>" ||
        existing.fingerprint.length === 0 ||
        (normalized.fingerprint !== "<EMPTY>" && explicitCmd !== undefined)
      ) {
        fingerprint = normalized.fingerprint;
        executable = normalized.executable;
        sampleCommandRedacted = normalized.sampleCommandRedacted;
      }
    }

    const firstSeenAt = existing
      ? minIsoTimestamp(existing.firstSeenAt, task.startedAt)
      : (task.startedAt ?? task.lastLogGrowthAt ?? task.finishedAt ?? nowIso);

    let finishedAt = existing?.finishedAt;
    if (isTerminal) {
      finishedAt =
        task.finishedAt ?? existing?.finishedAt ?? (enteredTerminal ? nowIso : undefined);
    }

    let lastSeenAt: string;
    if (isTerminal) {
      if (existing && wasTerminal) {
        lastSeenAt = maxIsoTimestamp(existing.lastSeenAt, task.finishedAt ?? task.lastLogGrowthAt);
      } else if (existing) {
        lastSeenAt = maxIsoTimestamp(existing.lastSeenAt, task.finishedAt ?? nowIso);
      } else {
        lastSeenAt = task.finishedAt ?? task.lastLogGrowthAt ?? task.startedAt ?? nowIso;
      }
    } else {
      lastSeenAt = existing
        ? maxIsoTimestamp(existing.lastSeenAt, nowIso)
        : maxIsoTimestamp(nowIso, task.lastLogGrowthAt);
    }

    const record: TaskHistoryRecord = {
      schemaVersion: 1,
      kind: "task",
      id: getTaskCompositeId(task),
      conversationId: task.conversationId,
      taskKey: task.taskKey,
      ...(parentConversationId !== undefined ? { parentConversationId } : {}),
      firstSeenAt,
      lastSeenAt,
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      finalStatus: task.status,
      finalHealthState,
      peakHealthState,
      hadDeadlock,
      hadZombie,
      ...(rootCause !== undefined ? { rootCause } : {}),
      maxQuietDurationMs,
      rescued: existing?.rescued ?? false,
      ...(existing?.rescueStatus !== undefined ? { rescueStatus: existing.rescueStatus } : {}),
      ...(existing?.rescuedAt !== undefined ? { rescuedAt: existing.rescuedAt } : {}),
      fingerprint,
      executable,
      sampleCommandRedacted,
    };

    const keyFieldsChanged =
      !existing ||
      existing.parentConversationId !== record.parentConversationId ||
      existing.finishedAt !== record.finishedAt ||
      existing.finalStatus !== record.finalStatus ||
      existing.finalHealthState !== record.finalHealthState ||
      existing.peakHealthState !== record.peakHealthState ||
      existing.hadDeadlock !== record.hadDeadlock ||
      existing.hadZombie !== record.hadZombie ||
      existing.rootCause !== record.rootCause ||
      existing.maxQuietDurationMs !== record.maxQuietDurationMs ||
      existing.fingerprint !== record.fingerprint ||
      existing.executable !== record.executable ||
      existing.sampleCommandRedacted !== record.sampleCommandRedacted;

    return { record, enteredTerminal, keyFieldsChanged };
  }

  /**
   * Upserts current telemetry snapshot tasks by `conversationId::taskKey`.
   * Pre-clear snapshots (`effectiveNowMs <= clearedAt`) and terminal tasks with activity
   * `<= clearedAt` (or missing timestamps after clear) are ignored to prevent post-clear
   * resurrection. Debounces routine changes at 5s and flushes immediately when any task
   * enters a terminal state (`DONE` / `FAILED`).
   */
  async ingestSnapshotTasks(tasks: readonly TelemetryTask[], nowMs?: number): Promise<void> {
    if (this.closed) {
      return;
    }

    let immediateFlushPromise: Promise<void> | undefined;
    await this.enqueueIngest(async () => {
      await this.ensureLoaded();
      if (tasks.length === 0) {
        return;
      }

      const effectiveNowMs = nowMs ?? this.nowFn();
      if (this.clearedAtMs > 0 && effectiveNowMs <= this.clearedAtMs) {
        return;
      }
      const nowIso = new Date(effectiveNowMs).toISOString();
      let shouldFlushImmediately = false;
      let anyKeyFieldChanged = false;

      for (const task of tasks) {
        if (!task.conversationId || !task.taskKey) {
          continue;
        }
        if (task.status === "pending" && task.isApprovalPending === true) {
          continue;
        }
        const finalHealthState = deriveHealthStateFromTask(task);
        const isTerminal = isTerminalTaskState(task.status, finalHealthState);

        if (isTerminal && this.clearedAtMs > 0) {
          const activityMs = maxDefinedTimestampMs(
            parseTimestampMs(task.finishedAt),
            parseTimestampMs(task.lastLogGrowthAt),
            parseTimestampMs(task.startedAt),
          );
          if (activityMs === undefined || activityMs <= this.clearedAtMs) {
            continue;
          }
        }

        const id = getTaskCompositeId(task);
        const existingRaw = this.entries.get(id);
        const existing = existingRaw?.kind === "task" ? existingRaw : undefined;
        const { record, enteredTerminal, keyFieldsChanged } = this.buildUpsertedTask(
          task,
          existing,
          nowIso,
        );

        this.entries.set(id, record);
        if (enteredTerminal) {
          shouldFlushImmediately = true;
        }
        if (keyFieldsChanged) {
          anyKeyFieldChanged = true;
        }
      }

      if (shouldFlushImmediately) {
        this.dirty = true;
        immediateFlushPromise = this.flushEntriesOnly();
      } else if (anyKeyFieldChanged) {
        this.dirty = true;
        if (!this.closed) {
          this.scheduleDebouncedFlush();
        }
      }
    });

    if (immediateFlushPromise) {
      await immediateFlushPromise;
    }
  }

  /**
   * Consumes newly polled `BridgeEvent` items, recording deduplicated `PreToolUse`
   * governance interventions (`deny`, `rewritten`, `ask`, `force_ask`) with rule attribution.
   */
  async ingestBridgeEvents(events: readonly BridgeEvent[]): Promise<void> {
    if (this.closed || events.length === 0) {
      return;
    }

    await this.enqueueIngest(async () => {
      await this.ensureLoaded();
      if (this.applyBridgeEvents(events)) {
        this.dirty = true;
        if (!this.closed) {
          this.scheduleDebouncedFlush();
        }
      }
    });
  }

  /**
   * Records a `Kill Tree` rescue execution outcome on the matching task record and flushes
   * immediately when rescue succeeded or mutated persisted state.
   */
  async recordRescueOutcome(
    request: RescueKillTreeRequest,
    task: TelemetryTask | undefined,
    result: RescueKillTreeResult,
  ): Promise<void> {
    if (this.closed) {
      return;
    }

    let immediateFlushPromise: Promise<void> | undefined;
    await this.enqueueIngest(async () => {
      await this.ensureLoaded();

      const id = getTaskCompositeId({
        conversationId: request.conversationId,
        taskKey: request.taskKey,
      });
      const existingRaw = this.entries.get(id);
      const existing = existingRaw?.kind === "task" ? existingRaw : undefined;

      if (!existing && !task && !result.ok) {
        return;
      }

      const tsIso = result.executedAt || new Date(this.nowFn()).toISOString();
      const tsMs = parseTimestampMs(tsIso);
      if (this.clearedAtMs > 0 && (tsMs === undefined || tsMs <= this.clearedAtMs)) {
        return;
      }
      let baseRecord: TaskHistoryRecord;
      if (task) {
        baseRecord = this.buildUpsertedTask(task, existing, tsIso).record;
      } else if (existing) {
        baseRecord = existing;
      } else {
        const fallbackHealthState: HealthState = result.ok ? "FAILED" : "ACTIVE";
        baseRecord = {
          schemaVersion: 1,
          kind: "task",
          id,
          conversationId: request.conversationId,
          taskKey: request.taskKey,
          firstSeenAt: tsIso,
          lastSeenAt: tsIso,
          finalStatus: result.ok ? "failed" : "running",
          finalHealthState: fallbackHealthState,
          peakHealthState: fallbackHealthState,
          hadDeadlock: false,
          hadZombie: false,
          maxQuietDurationMs: 0,
          rescued: false,
          fingerprint: "<EMPTY>",
          executable: "",
          sampleCommandRedacted: "",
        };
      }

      const updated: TaskHistoryRecord = {
        ...baseRecord,
        lastSeenAt: maxIsoTimestamp(baseRecord.lastSeenAt, tsIso),
        rescued: true,
        rescueStatus: result.status,
        rescuedAt: tsIso,
      };

      const changed =
        !existing?.rescued ||
        existing.rescueStatus !== updated.rescueStatus ||
        existing.rescuedAt !== updated.rescuedAt;

      this.entries.set(id, updated);
      if (changed || result.ok) {
        this.dirty = true;
        immediateFlushPromise = this.flushEntriesOnly();
      }
    });

    if (immediateFlushPromise) {
      await immediateFlushPromise;
    }
  }

  private flushEntriesOnly(): Promise<void> {
    this.clearFlushTimer();
    return this.enqueueWrite(async () => {
      if (!this.dirty) {
        return;
      }
      await this.writeEntriesAtomic();
      this.dirty = false;
    });
  }

  private async writeEntriesAtomic(): Promise<void> {
    const sorted = [...this.entries.values()].sort((a, b) => {
      const timeDiff = getEntryTimestampMs(a) - getEntryTimestampMs(b);
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let kept = sorted;
    if (kept.length > this.maxRecords) {
      kept = kept.slice(-this.rotateKeepRecords);
    }

    let serializedLines = kept.map((entry) => JSON.stringify(entry));
    let totalBytes = 0;
    const lineBytes = new Array<number>(serializedLines.length);
    for (let i = 0; i < serializedLines.length; i += 1) {
      const bytes = Buffer.byteLength(serializedLines[i], "utf8") + 1;
      lineBytes[i] = bytes;
      totalBytes += bytes;
    }

    if (totalBytes > this.maxBytes) {
      const startBound =
        kept.length > this.rotateKeepRecords ? kept.length - this.rotateKeepRecords : 0;
      let keptStart = serializedLines.length;
      let accumulatedBytes = 0;
      for (let i = serializedLines.length - 1; i >= startBound; i -= 1) {
        const nextBytes = accumulatedBytes + lineBytes[i];
        if (nextBytes > this.maxBytes) {
          break;
        }
        accumulatedBytes = nextBytes;
        keptStart = i;
      }
      kept = kept.slice(keptStart);
      serializedLines = serializedLines.slice(keptStart);
    }

    const content = serializedLines.length > 0 ? `${serializedLines.join("\n")}\n` : "";

    if (kept.length !== this.entries.size) {
      const nextMap = new Map<string, HistoryLedgerEntry>();
      for (const entry of kept) {
        nextMap.set(entry.id, entry);
      }
      this.entries = nextMap;
    }

    await writeTextAtomic(this.historyPath, content, {
      renameFn: this.renameFn,
      sleepFn: this.sleepFn,
    });
  }

  /**
   * Cancels any pending debounce timer, waits for queued ingests, and atomically flushes
   * pending dirty changes through `writeChain`.
   */
  async flush(): Promise<void> {
    this.clearFlushTimer();
    await this.ingestChain;
    await this.flushEntriesOnly();
  }

  /**
   * Aggregates persisted task and governance history for the requested window and scope.
   * For `scope === "current"`, expands subagent lineage from `parentConversationId` in memory.
   */
  async query(request: AnalyticsQueryRequest = {}): Promise<AnalyticsQueryResult> {
    await this.ingestChain;
    await this.ensureLoaded();

    const scope = request.scope ?? "all";
    const timeWindow = request.timeWindow ?? "7d";
    const allowedIds = new Set<string>();

    if (scope === "current") {
      if (request.conversationId && request.conversationId.trim().length > 0) {
        allowedIds.add(request.conversationId.trim());
      }
      if (request.conversationIds) {
        for (const id of request.conversationIds) {
          if (typeof id === "string" && id.trim().length > 0) {
            allowedIds.add(id.trim());
          }
        }
      }

      if (allowedIds.size > 0) {
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const entry of this.entries.values()) {
            if (
              entry.kind === "task" &&
              entry.parentConversationId &&
              allowedIds.has(entry.parentConversationId) &&
              !allowedIds.has(entry.conversationId)
            ) {
              allowedIds.add(entry.conversationId);
              expanded = true;
            }
          }
        }
      }
    }

    return aggregateAnalytics([...this.entries.values()], {
      timeWindow,
      scope,
      conversationId: request.conversationId?.trim() || undefined,
      conversationIds: scope === "current" ? [...allowedIds] : undefined,
      clearedAt: this.clearedAtIso,
      nowMs: this.nowFn(),
      topLimit: request.topLimit,
    });
  }

  /**
   * Atomically clears `task-history.jsonl` and persists an updated `clearedAt` watermark in
   * `analytics-meta.json` while leaving `${PLUGIN_DATA}/rescue-audit.jsonl` untouched.
   */
  async clear(): Promise<AnalyticsClearResult> {
    this.clearFlushTimer();
    let result: AnalyticsClearResult | undefined;
    let writePromise: Promise<void> | undefined;

    await this.enqueueIngest(async () => {
      await this.ensureLoaded();
      this.clearFlushTimer();

      let clearedTaskRecords = 0;
      let clearedGovernanceRecords = 0;
      for (const entry of this.entries.values()) {
        if (entry.kind === "task") {
          clearedTaskRecords += 1;
        } else {
          clearedGovernanceRecords += 1;
        }
      }

      const nextClearedMs = Math.max(this.clearedAtMs, this.nowFn());
      const clearedAt = new Date(nextClearedMs).toISOString();
      this.clearedAtMs = nextClearedMs;
      this.clearedAtIso = clearedAt;
      this.entries.clear();
      this.dirty = false;

      const meta: AnalyticsMetaState = {
        schemaVersion: 1,
        clearedAt,
        updatedAt: clearedAt,
      };

      writePromise = this.enqueueWrite(async () => {
        await writeTextAtomic(this.historyPath, "", {
          renameFn: this.renameFn,
          sleepFn: this.sleepFn,
        });
        await writeJsonAtomic(this.metaPath, meta, {
          renameFn: this.renameFn,
          sleepFn: this.sleepFn,
        });
      });

      result = {
        ok: true,
        clearedAt,
        clearedTaskRecords,
        clearedGovernanceRecords,
        auditLogPreserved: true,
      };
    });

    if (writePromise) {
      await writePromise;
    }

    return (
      result ?? {
        ok: true,
        clearedAt: new Date(this.nowFn()).toISOString(),
        clearedTaskRecords: 0,
        clearedGovernanceRecords: 0,
        auditLogPreserved: true,
      }
    );
  }

  /**
   * Idempotently cancels pending debounce timers, flushes dirty state, and awaits `writeChain`.
   */
  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closed = true;
    this.clearFlushTimer();

    this.closePromise = (async () => {
      try {
        await this.ingestChain;
      } catch {
        // Ignore prior ingest failure during shutdown.
      }
      await this.flushEntriesOnly();
      await this.writeChain;
    })();

    return this.closePromise;
  }
}
