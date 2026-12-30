import path from "node:path";
import {
  type AnalyticsClearResult,
  type AnalyticsQueryRequest,
  type AnalyticsQueryResult,
  type ConversationRecord,
  DEFAULT_UI_PREFS,
  type FsSessionTelemetry,
  type HealthSnapshot,
  type HealthSnapshotTaskDigest,
  type HealthUnreadAlert,
  type LogTailRequest,
  type LogTailResponse,
  MAX_ACTIVE_SESSIONS,
  type ModelDiagnosticsRequest,
  type RecordEscalationRequest,
  type RecordEscalationResult,
  type RescueKillTreeRequest,
  type RescueKillTreeResult,
  type ResetEscalationResult,
  redactLogForCopy,
  type SessionCatalogEntry,
  type SessionFocusSource,
  type SurfaceType,
  TELEMETRY_IDLE_PAUSE_MS,
  type TelemetrySnapshot,
  type UiPrefs,
  type UiPrefsPatch,
} from "../../shared/index";
import { HistoryLedger } from "../analytics/index";
import { StateBridge } from "../bridge/state-bridge";
import { ConversationClient } from "../conversation/conversation-client";
import {
  buildModelDiagnosticsEnvelope,
  type ModelDiagnosticsEnvelope,
} from "../diagnostics/model-diagnostics";
import { OsProbeCoordinator } from "../diagnostics/probe-coordinator";
import {
  createOsProcessProbe,
  createWslGuestProbe,
  type IOsProcessProbe,
  type IWslGuestProbe,
} from "../probe/index";
import { createProcessKiller, EscalationManager, type IProcessKiller } from "../rescue/index";
import {
  type DeleteRuleInput,
  type DeleteRuleResult,
  RulePackStore,
  type RulesListSnapshot,
  type SaveLocalRuleInput,
  type SaveLocalRuleResult,
  type SaveRulePackInput,
  type SaveRulePackResult,
  type TestRulesInput,
  type TestRulesResult,
  type ToggleRuleInput,
  type ToggleRuleResult,
} from "../rules/index";
import { safeLogStderr } from "../safe-stderr";
import { resolveDefaultBrainRoot, scanSessionCatalog } from "./brain-scanner";
import { readLogTailWindow } from "./log-tailer";
import { fuseTelemetryState } from "./state-fusion";
import { TelemetryWatcher } from "./telemetry-watcher";

const MAX_HEALTH_SNAPSHOT_BYTES = 32 * 1024;
const MAX_ON_DEMAND_CHILD_FETCHES = 6;
const SESSION_CATALOG_CACHE_TTL_MS = 10_000;

/**
 * Configuration options for `TelemetryService`.
 */
export interface TelemetryServiceOptions {
  brainRoot?: string;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  enableChokidar?: boolean;
  reconcileIntervalMs?: number;
  silentThresholdMs?: number;
  idlePauseMs?: number;
  osProbe?: IOsProcessProbe;
  wslGuestProbe?: IWslGuestProbe;
  processKiller?: IProcessKiller;
  escalationManager?: EscalationManager;
  historyLedger?: HistoryLedger;
  rulePackStore?: RulePackStore;
  platform?: NodeJS.Platform;
  selfPid?: number;
  nowFn?: () => number;
}

/**
 * Options for requesting an aggregated telemetry snapshot.
 */
export interface GetTelemetrySnapshotOptions {
  surface?: SurfaceType;
  forceProbeLs?: boolean;
  conversationId?: string;
  focusSource?: SessionFocusSource;
}

function buildFallbackUiPrefs(): UiPrefs {
  return {
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    ...DEFAULT_UI_PREFS,
  };
}

function isAlertPriorityTask(task: HealthSnapshotTaskDigest): boolean {
  return task.wakeupNeeded === true || task.healthState === "NEEDS_APPROVAL";
}

function getAlertTaskRank(task: HealthSnapshotTaskDigest): number {
  if (task.healthState === "SUSPECTED_DEADLOCK") {
    return 0;
  }
  if (task.healthState === "ZOMBIE_STALE") {
    return 1;
  }
  if (task.healthState === "NEEDS_APPROVAL") {
    return 2;
  }
  return 3;
}

/**
 * Builds a bounded `< 32 KB` compact `HealthSnapshot` payload, propagating `parentConversationId`
 * into both task digests and `unreadAlerts` for session/subagent-scoped Phase 4 alerts.
 */
export function buildCompactHealthSnapshot(
  snapshot: TelemetrySnapshot,
  unreadAlerts: readonly HealthUnreadAlert[],
): Omit<HealthSnapshot, "revision"> {
  const baseTasks: HealthSnapshotTaskDigest[] = snapshot.tasks.map((task) => {
    const health = task.health;
    const rootPid = health?.processTree?.rootPid;
    const orphanPids = health?.processTree?.orphanPids;
    return {
      taskKey: task.taskKey,
      conversationId: task.conversationId,
      ...(task.parentConversationId !== undefined
        ? { parentConversationId: task.parentConversationId }
        : {}),
      status: task.status,
      ...(task.lastLogGrowthAt !== undefined ? { lastLogGrowthAt: task.lastLogGrowthAt } : {}),
      logBytes: task.logBytes,
      undeliveredCount: task.undeliveredCount,
      ...(task.dualSource.discrepancy !== undefined
        ? { discrepancyLabel: task.dualSource.discrepancy.label }
        : {}),
      ...(health !== undefined
        ? {
            healthState: health.healthState,
            ...(health.rootCause !== undefined ? { rootCause: health.rootCause } : {}),
            wakeupNeeded: health.wakeupNeeded,
            ...(health.wakeupReason !== undefined ? { wakeupReason: health.wakeupReason } : {}),
            probeConfidence: health.probeConfidence,
            ...(health.listeningPorts.length > 0 ? { listeningPorts: health.listeningPorts } : {}),
            ...(rootPid !== undefined ? { rootPid } : {}),
            ...(orphanPids !== undefined && orphanPids.length > 0 ? { orphanPids } : {}),
          }
        : {}),
    };
  });

  const payload: Omit<HealthSnapshot, "revision"> = {
    schemaVersion: 1,
    generatedAt: snapshot.generatedAt,
    lsConnection: snapshot.conversationStatus,
    activeSessionCount: snapshot.summary.activeSessionCount,
    runningTaskCount: snapshot.summary.runningTaskCount,
    discrepancyCount: snapshot.summary.discrepancyCount,
    ...(snapshot.summary.probeMode !== undefined ? { probeMode: snapshot.summary.probeMode } : {}),
    ...(snapshot.summary.healthCounts !== undefined
      ? { healthCounts: snapshot.summary.healthCounts }
      : {}),
    ...(snapshot.summary.wakeupNeededCount !== undefined
      ? { wakeupNeededCount: snapshot.summary.wakeupNeededCount }
      : {}),
    unreadAlerts: unreadAlerts.map((alert) => ({
      ...alert,
      summary: redactLogForCopy(alert.summary),
    })),
    tasks: baseTasks,
  };

  const fitsBudget = (candidate: Omit<HealthSnapshot, "revision">): boolean =>
    Buffer.byteLength(JSON.stringify({ ...candidate, revision: 999_999 }), "utf8") <
    MAX_HEALTH_SNAPSHOT_BYTES;

  if (fitsBudget(payload)) {
    return payload;
  }

  // First trim non-alert tasks while preserving deadlock/zombie/approval priority tasks.
  let alertTasks = payload.tasks.filter(isAlertPriorityTask);
  let normalTasks = payload.tasks.filter((task) => !isAlertPriorityTask(task));
  while (!fitsBudget(payload) && normalTasks.length > 0) {
    const nextLen = Math.floor(normalTasks.length * 0.6);
    normalTasks = normalTasks.slice(0, nextLen);
    payload.tasks = [...alertTasks, ...normalTasks];
  }

  // Second trim trailing unreadAlerts (lowest severity first, since alerts are severity-sorted).
  while (!fitsBudget(payload) && payload.unreadAlerts && payload.unreadAlerts.length > 0) {
    const nextLen = Math.floor(payload.unreadAlerts.length * 0.7);
    payload.unreadAlerts = payload.unreadAlerts.slice(0, nextLen);
  }

  // Last resort: trim remaining priority tasks keeping deadlock/zombie digests first.
  if (!fitsBudget(payload) && payload.tasks.length > 0) {
    alertTasks = [...payload.tasks].sort((a, b) => getAlertTaskRank(a) - getAlertTaskRank(b));
    payload.tasks = alertTasks;
    while (!fitsBudget(payload) && payload.tasks.length > 0) {
      const nextLen = Math.floor(payload.tasks.length * 0.7);
      payload.tasks = payload.tasks.slice(0, nextLen);
    }
  }

  return payload;
}

/**
 * Coordinates the backend telemetry subsystems (`StateBridge`, `TelemetryWatcher`,
 * `ConversationClient`, `fuseTelemetryState`, `OsProbeCoordinator`, and `readLogTailWindow`),
 * persists compact `health-snap.json`, and deterministically releases watchers and timers on shutdown.
 */
export class TelemetryService {
  private readonly brainRoot: string;
  private readonly stateBridge: StateBridge;
  private readonly conversationClient: ConversationClient;
  private readonly telemetryWatcher: TelemetryWatcher;
  private readonly probeCoordinator: OsProbeCoordinator;
  private readonly processKiller: IProcessKiller;
  private readonly escalationManager: EscalationManager;
  private readonly historyLedger: HistoryLedger;
  private readonly rulePackStore: RulePackStore;
  private readonly explicitSilentThresholdMs?: number;
  private readonly idlePauseMs: number;
  private readonly nowFn?: () => number;

  private latestSnapshot: TelemetrySnapshot | null = null;
  private cachedSessionCatalog: SessionCatalogEntry[] = [];
  private cachedSessionCatalogAtMs = 0;
  private startPromise: Promise<void> | null = null;
  private pausePromise: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private lastActivityMs = 0;
  private activeOperationCount = 0;
  private closePromise: Promise<void> | null = null;
  private bridgePollChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: TelemetryServiceOptions) {
    const env = options.env ?? process.env;
    this.brainRoot = options.brainRoot
      ? path.resolve(options.brainRoot)
      : resolveDefaultBrainRoot(env, options.dataDir);
    this.explicitSilentThresholdMs = options.silentThresholdMs;
    this.idlePauseMs = options.idlePauseMs ?? TELEMETRY_IDLE_PAUSE_MS;
    this.nowFn = options.nowFn;

    this.stateBridge = new StateBridge({ dataDir: options.dataDir });
    this.conversationClient = new ConversationClient({
      env,
      fetchFn: options.fetchFn,
    });
    this.telemetryWatcher = new TelemetryWatcher({
      brainRoot: this.brainRoot,
      enableChokidar: options.enableChokidar ?? true,
      reconcileIntervalMs: options.reconcileIntervalMs,
      silentThresholdMs: options.silentThresholdMs,
    });

    const osProbe =
      options.osProbe ??
      createOsProcessProbe({
        platform: options.platform,
        nowFn: options.nowFn,
      });
    const wslGuestProbe =
      options.wslGuestProbe ??
      createWslGuestProbe({
        platform: options.platform,
        nowFn: options.nowFn,
      });
    this.probeCoordinator = new OsProbeCoordinator({
      osProbe,
      wslGuestProbe,
      selfPid: options.selfPid,
      nowFn: options.nowFn,
    });
    this.processKiller =
      options.processKiller ??
      createProcessKiller({
        dataDir: options.dataDir,
        platform: options.platform,
        selfPid: options.selfPid,
        nowFn: options.nowFn,
      });
    this.escalationManager =
      options.escalationManager ??
      new EscalationManager({
        dataDir: options.dataDir,
        nowFn: options.nowFn,
      });
    this.historyLedger =
      options.historyLedger ??
      new HistoryLedger({
        dataDir: options.dataDir,
        nowFn: options.nowFn,
      });
    this.rulePackStore =
      options.rulePackStore ??
      new RulePackStore({
        dataDir: options.dataDir,
        nowFn: options.nowFn,
      });
  }

  /**
   * Returns the resolved local brain root directory used for telemetry scanning and log bounds.
   */
  getBrainRoot(): string {
    return this.brainRoot;
  }

  /**
   * Returns whether background telemetry watching is currently active or starting.
   */
  isTelemetryActive(): boolean {
    return !this.closed && this.telemetryWatcher.isActive();
  }

  private currentNowMs(): number {
    return this.nowFn ? this.nowFn() : Date.now();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdlePause(): void {
    this.clearIdleTimer();
    if (
      this.closed ||
      !Number.isFinite(this.idlePauseMs) ||
      this.idlePauseMs <= 0 ||
      (this.startPromise === null && !this.telemetryWatcher.isActive())
    ) {
      return;
    }

    const elapsedMs = Math.max(0, this.currentNowMs() - this.lastActivityMs);
    const remainingMs = Math.max(1, this.idlePauseMs - elapsedMs);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.closed) {
        return;
      }
      if (this.activeOperationCount > 0) {
        this.scheduleIdlePause();
        return;
      }
      const nowElapsedMs = Math.max(0, this.currentNowMs() - this.lastActivityMs);
      if (nowElapsedMs < this.idlePauseMs) {
        this.scheduleIdlePause();
        return;
      }
      void this.pauseForIdle();
    }, remainingMs);
    this.idleTimer.unref();
  }

  private recordActivity(): void {
    this.lastActivityMs = this.currentNowMs();
    this.scheduleIdlePause();
  }

  private touchActivityIfActive(): void {
    if (this.telemetryWatcher.isActive() || this.startPromise !== null) {
      this.recordActivity();
    }
  }

  private async pauseForIdle(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.pausePromise) {
      return this.pausePromise;
    }
    this.clearIdleTimer();

    const run = (async () => {
      const pendingStart = this.startPromise;
      this.startPromise = null;
      if (pendingStart) {
        try {
          await pendingStart;
        } catch {
          // Ignore startup failure when transitioning to idle pause.
        }
      }
      if (this.closed) {
        return;
      }
      if (
        this.activeOperationCount > 0 ||
        (Number.isFinite(this.idlePauseMs) &&
          this.idlePauseMs > 0 &&
          this.currentNowMs() - this.lastActivityMs < this.idlePauseMs)
      ) {
        if (this.telemetryWatcher.isActive() || this.startPromise !== null) {
          this.scheduleIdlePause();
        }
        return;
      }
      this.clearIdleTimer();
      await this.telemetryWatcher.pause();
    })().finally(() => {
      if (this.pausePromise === run) {
        this.pausePromise = null;
      }
    });

    this.pausePromise = run;
    return run;
  }

  /**
   * Starts the underlying narrow-scope Chokidar watcher and periodic `fs.stat` reconciliation loop.
   */
  async start(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.recordActivity();
    if (this.startPromise) {
      return this.startPromise;
    }
    if (!this.pausePromise && this.telemetryWatcher.isActive()) {
      return;
    }

    const run = (async () => {
      if (this.pausePromise) {
        await this.pausePromise.catch(() => undefined);
      }
      if (this.closed) {
        return;
      }
      await this.telemetryWatcher.start();
      if (!this.closed && this.telemetryWatcher.isActive() && this.pausePromise === null) {
        this.scheduleIdlePause();
      }
    })()
      .catch((error: unknown) => {
        if (this.startPromise === run) {
          this.startPromise = null;
        }
        throw error;
      })
      .finally(() => {
        if (this.startPromise === run) {
          this.startPromise = null;
        }
      });

    this.startPromise = run;
    return run;
  }

  private async ensureStarted(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    if (!this.telemetryWatcher.isActive() || this.pausePromise !== null) {
      await this.start();
    }
  }

  private async enrichChildConversations(
    baseRecords: ConversationRecord[],
    fsSessions: readonly FsSessionTelemetry[],
    targetConversationId?: string,
  ): Promise<ConversationRecord[]> {
    if (this.conversationClient.getStatus().mode !== "ls_and_fs") {
      return baseRecords;
    }

    const knownIds = new Set(baseRecords.map((record) => record.id));
    const merged = [...baseRecords];
    const parentIdsToQuery: string[] = [];

    for (const session of fsSessions) {
      if (parentIdsToQuery.length >= MAX_ON_DEMAND_CHILD_FETCHES) {
        break;
      }
      const hasMissingSubagent = session.subagents.some(
        (subagent) => subagent.conversationId && !knownIds.has(subagent.conversationId),
      );
      if (hasMissingSubagent) {
        parentIdsToQuery.push(session.conversationId);
      }
    }

    if (parentIdsToQuery.length > 0) {
      const childLists = await Promise.all(
        parentIdsToQuery.map((parentId) =>
          this.conversationClient
            .listConversations({ parentConversationId: parentId, pageSize: MAX_ACTIVE_SESSIONS })
            .catch(() => []),
        ),
      );
      for (const records of childLists) {
        for (const record of records) {
          if (!knownIds.has(record.id)) {
            knownIds.add(record.id);
            merged.push(record);
          }
        }
      }
    }

    if (targetConversationId && !knownIds.has(targetConversationId)) {
      const targetRecord = await this.conversationClient
        .getConversation(targetConversationId)
        .catch(() => null);
      if (targetRecord) {
        knownIds.add(targetRecord.id);
        merged.push(targetRecord);
      }
    }

    return merged;
  }

  /**
   * Serializes `StateBridge.pollEvents()` calls across `getSnapshot()` and `getAnalytics()` so
   * concurrent callers never race `eventsByteOffset`, partial-line remainder bytes, or log rotation.
   */
  private pollAndIngestBridgeEvents(awaitIngest: boolean): Promise<void> {
    const run = this.bridgePollChain.then(async () => {
      if (this.closed) {
        return;
      }
      try {
        const pollResult = await this.stateBridge.pollEvents();
        if (pollResult.newEvents.length > 0) {
          const ingestPromise = this.historyLedger
            .ingestBridgeEvents(pollResult.newEvents)
            .catch((error: unknown) => {
              safeLogStderr("HistoryLedger bridge ingest warning", String(error));
            });
          if (awaitIngest) {
            await ingestPromise;
          }
        }
      } catch (error: unknown) {
        safeLogStderr("StateBridge poll warning", String(error));
      }
    });
    this.bridgePollChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Consumes Hook bridge events, probes ConversationService, reconciles local FS telemetry,
   * fuses dual-source state, and atomically persists `< 32 KB` `health-snap.json`.
   */
  async getSnapshot(options: GetTelemetrySnapshotOptions = {}): Promise<TelemetrySnapshot> {
    this.activeOperationCount += 1;
    try {
      if (!this.closed) {
        this.recordActivity();
        await this.ensureStarted();
      }

      await this.pollAndIngestBridgeEvents(false);

      let uiPrefs: UiPrefs;
      try {
        uiPrefs = await this.stateBridge.readUiPrefs();
      } catch {
        uiPrefs = buildFallbackUiPrefs();
      }
      const effectiveUiPrefs: UiPrefs =
        this.explicitSilentThresholdMs !== undefined
          ? { ...uiPrefs, silenceThresholdMs: this.explicitSilentThresholdMs }
          : uiPrefs;

      const snapshotCapturedAtMs = this.nowFn ? this.nowFn() : Date.now();
      const lsConversations = await this.conversationClient.listConversations({
        pageSize: MAX_ACTIVE_SESSIONS,
        forceProbe: options.forceProbeLs,
      });

      const lsRunningIds = new Set<string>(
        lsConversations
          .filter((record) => record.runState === "RUN_STATE_RUNNING")
          .map((record) => record.id),
      );

      const pinnedIds =
        options.conversationId && options.conversationId.trim().length > 0
          ? new Set<string>([options.conversationId.trim()])
          : undefined;

      const fsSessions = await this.telemetryWatcher.reconcileNow(
        lsRunningIds,
        this.explicitSilentThresholdMs === undefined
          ? effectiveUiPrefs.silenceThresholdMs
          : undefined,
        pinnedIds,
      );
      const enrichedLs = await this.enrichChildConversations(
        lsConversations,
        fsSessions,
        options.conversationId,
      );

      const activeSessionIds = new Set<string>(fsSessions.map((s) => s.conversationId));
      const knownSubagentIds = new Set<string>();
      for (const session of fsSessions) {
        for (const sub of session.subagents) {
          knownSubagentIds.add(sub.conversationId);
        }
      }
      for (const record of enrichedLs) {
        if (record.parentConversationId) {
          knownSubagentIds.add(record.id);
        }
      }

      const nowMs = this.nowFn ? this.nowFn() : Date.now();
      const shouldRefreshCatalog =
        options.forceProbeLs === true ||
        this.cachedSessionCatalog.length === 0 ||
        nowMs - this.cachedSessionCatalogAtMs >= SESSION_CATALOG_CACHE_TTL_MS ||
        (options.conversationId !== undefined &&
          !this.cachedSessionCatalog.some((e) => e.conversationId === options.conversationId));
      if (shouldRefreshCatalog) {
        try {
          this.cachedSessionCatalog = await scanSessionCatalog({
            brainRoot: this.brainRoot,
            activeSessionIds,
            excludeSubagentIds: knownSubagentIds,
          });
          this.cachedSessionCatalogAtMs = nowMs;
        } catch {
          // Keep previous catalog cache fail-open.
        }
      }

      const conversationStatus = this.conversationClient.getStatus();
      const recentEvents = this.stateBridge.getRecentEvents();
      const fused = fuseTelemetryState({
        fsSessions,
        lsConversations: enrichedLs,
        conversationStatus,
        hookEvents: recentEvents,
        focusedConversationId: options.conversationId,
        focusSource: options.focusSource,
        sessionCatalog: this.cachedSessionCatalog,
        brainRoot: this.brainRoot,
        ...(this.nowFn ? { generatedAt: new Date(this.nowFn()).toISOString() } : {}),
      });

      const transcriptUpdatedAtMsByConv = new Map<string, number>();
      for (const session of fsSessions) {
        if (
          typeof session.transcriptUpdatedAtMs === "number" &&
          Number.isFinite(session.transcriptUpdatedAtMs) &&
          session.transcriptUpdatedAtMs > 0
        ) {
          transcriptUpdatedAtMsByConv.set(session.conversationId, session.transcriptUpdatedAtMs);
        }
      }

      const diagnosed = await this.probeCoordinator.diagnoseSnapshot({
        snapshot: fused,
        hookEvents: recentEvents,
        uiPrefs: effectiveUiPrefs,
        transcriptUpdatedAtMsByConv,
        brainRoot: this.brainRoot,
      });

      try {
        diagnosed.snapshot.escalation = await this.escalationManager.evaluateSnapshot(
          diagnosed.snapshot,
          effectiveUiPrefs,
        );
      } catch (error: unknown) {
        safeLogStderr("Escalation evaluation warning", String(error));
      }

      diagnosed.snapshot.uiPrefs = uiPrefs;
      this.latestSnapshot = diagnosed.snapshot;
      void this.historyLedger
        .ingestSnapshotTasks(diagnosed.snapshot.tasks, snapshotCapturedAtMs)
        .catch((error: unknown) => {
          safeLogStderr("HistoryLedger task ingest warning", String(error));
        });

      try {
        const compactHealth = buildCompactHealthSnapshot(
          diagnosed.snapshot,
          diagnosed.unreadAlerts,
        );
        await this.stateBridge.writeHealthSnapshot(compactHealth);
      } catch (error: unknown) {
        safeLogStderr("Health snapshot write warning", String(error));
      }

      return diagnosed.snapshot;
    } finally {
      this.activeOperationCount = Math.max(0, this.activeOperationCount - 1);
      if (!this.closed) {
        this.recordActivity();
      }
    }
  }

  /**
   * Reads normalized UI and diagnostics preferences from `${PLUGIN_DATA}/ui-prefs.json`.
   */
  getUiPrefs(): Promise<UiPrefs> {
    this.touchActivityIfActive();
    return this.stateBridge.readUiPrefs();
  }

  /**
   * Validates and persists a partial UI preferences patch (or resets to defaults),
   * immediately syncing `TelemetryWatcher.silentThresholdMs` and refreshing `health-snap.json`.
   */
  async updateUiPrefs(
    patch: UiPrefsPatch,
    options?: { resetToDefaults?: boolean },
  ): Promise<UiPrefs> {
    this.touchActivityIfActive();
    const updated = await this.stateBridge.writeUiPrefs(patch, options);
    if (this.explicitSilentThresholdMs === undefined) {
      this.telemetryWatcher.setSilentThresholdMs(updated.silenceThresholdMs);
    }
    if (!this.closed) {
      await this.getSnapshot().catch(() => undefined);
    }
    return updated;
  }

  /**
   * Reads a bounded `< 64 KB` log tail window strictly contained inside `brainRoot`.
   */
  readLogTail(request: LogTailRequest): Promise<LogTailResponse> {
    this.touchActivityIfActive();
    return readLogTailWindow({
      brainRoot: this.brainRoot,
      request,
    });
  }

  /**
   * Executes the 5-guard process tree termination flow against authoritative server snapshot state.
   */
  async killProcessTree(request: RescueKillTreeRequest): Promise<RescueKillTreeResult> {
    this.touchActivityIfActive();
    let snapshot = this.latestSnapshot;
    if (!snapshot) {
      snapshot = await this.getSnapshot({ conversationId: request.conversationId });
    }
    const task = snapshot.tasks.find(
      (candidate) =>
        candidate.conversationId === request.conversationId &&
        candidate.taskKey === request.taskKey,
    );
    const result = await this.processKiller.killTree({
      request,
      task,
    });
    try {
      await this.historyLedger.recordRescueOutcome(request, task, result);
    } catch (error: unknown) {
      safeLogStderr("HistoryLedger rescue outcome warning", String(error));
    }
    return result;
  }

  /**
   * Queries aggregated cross-session or current-session reliability analytics from HistoryLedger.
   * Resolves subagent lineage for `scope === "current"` without scanning historical `steps/`.
   */
  async getAnalytics(
    request: AnalyticsQueryRequest = {},
    metaConversationId?: string,
  ): Promise<AnalyticsQueryResult> {
    this.touchActivityIfActive();
    // Poll incremental PreToolUse bridge events so manual refresh in InsightsView reflects
    // newly emitted hook events even while background `vitals_list_tasks` polling is paused.
    if (!this.closed) {
      await this.pollAndIngestBridgeEvents(true);
    }

    const timeWindow = request.timeWindow ?? "7d";
    const scope = request.scope ?? "current";
    const explicitIds = (request.conversationIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    const requestedId = request.conversationId?.trim() || undefined;
    const boundId = requestedId ?? (metaConversationId?.trim() || undefined);

    if (scope === "current") {
      if (explicitIds.length > 0) {
        return this.historyLedger.query({
          timeWindow,
          scope: "current",
          conversationId: boundId ?? explicitIds[0],
          conversationIds: explicitIds,
          topLimit: request.topLimit,
        });
      }

      if (!boundId) {
        return this.historyLedger.query({
          timeWindow,
          scope: "current",
          conversationId: undefined,
          conversationIds: [],
          topLimit: request.topLimit,
        });
      }

      const resolvedIds = new Set<string>([boundId]);
      const sessions = this.latestSnapshot?.sessions;
      if (sessions && sessions.length > 0) {
        let changed = true;
        while (changed) {
          changed = false;
          for (const session of sessions) {
            const belongs =
              resolvedIds.has(session.conversationId) ||
              session.rootConversationId === boundId ||
              (session.parentConversationId !== undefined &&
                resolvedIds.has(session.parentConversationId));
            if (!belongs) {
              continue;
            }
            if (!resolvedIds.has(session.conversationId)) {
              resolvedIds.add(session.conversationId);
              changed = true;
            }
            for (const subagent of session.subagents) {
              if (subagent.conversationId && !resolvedIds.has(subagent.conversationId)) {
                resolvedIds.add(subagent.conversationId);
                changed = true;
              }
            }
          }
        }
      }

      return this.historyLedger.query({
        timeWindow,
        scope: "current",
        conversationId: boundId,
        conversationIds: [...resolvedIds],
        topLimit: request.topLimit,
      });
    }

    return this.historyLedger.query({
      timeWindow,
      scope: "all",
      topLimit: request.topLimit,
    });
  }

  /**
   * Clears `task-history.jsonl` and persists the `clearedAt` watermark while keeping
   * `${PLUGIN_DATA}/rescue-audit.jsonl` untouched.
   */
  clearAnalytics(): Promise<AnalyticsClearResult> {
    this.touchActivityIfActive();
    return this.historyLedger.clear();
  }

  private async readGovernanceStrictMode(): Promise<boolean> {
    let uiPrefs: UiPrefs;
    try {
      uiPrefs = await this.stateBridge.readUiPrefs();
    } catch {
      uiPrefs = buildFallbackUiPrefs();
    }
    return uiPrefs.governanceStrictPreToolUse ?? true;
  }

  /**
   * Lists built-in read-only rules, persisted custom rule packs, conflicts, and strict governance state.
   */
  async listRules(): Promise<RulesListSnapshot> {
    this.touchActivityIfActive();
    const strictMode = await this.readGovernanceStrictMode();
    return this.rulePackStore.listRulesSnapshot(strictMode);
  }

  /**
   * Validates and atomically persists a declarative rule pack, returning overwrite preview when needed.
   */
  saveRulePack(input: SaveRulePackInput): Promise<SaveRulePackResult> {
    this.touchActivityIfActive();
    return this.rulePackStore.saveRulePack(input);
  }

  /**
   * Inserts or updates a single rule inside the personal `local-custom` rule pack.
   */
  saveLocalRule(input: SaveLocalRuleInput): Promise<SaveLocalRuleResult> {
    this.touchActivityIfActive();
    return this.rulePackStore.saveLocalRule(input);
  }

  /**
   * Enables or disables a custom rule pack or single rule and recompiles `active-rules.json`.
   */
  toggleRule(input: ToggleRuleInput): Promise<ToggleRuleResult> {
    this.touchActivityIfActive();
    return this.rulePackStore.toggleRule(input);
  }

  /**
   * Deletes a custom rule pack or single rule and recompiles `active-rules.json`.
   */
  deleteRule(input: DeleteRuleInput): Promise<DeleteRuleResult> {
    this.touchActivityIfActive();
    return this.rulePackStore.deleteRule(input);
  }

  /**
   * Runs a zero-side-effect Dry-Run evaluation of a sample command against persisted packs and optional draft rule.
   */
  async testRules(input: TestRulesInput): Promise<TestRulesResult> {
    this.touchActivityIfActive();
    const strictMode = input.strictMode ?? (await this.readGovernanceStrictMode());
    return this.rulePackStore.testRules({
      ...input,
      strictMode,
    });
  }

  /**
   * Persists a frontend Auto-Escalate outcome (`"sent"` or `"cancelled"`) to `escalate-state.json`.
   */
  async recordEscalation(request: RecordEscalationRequest): Promise<RecordEscalationResult> {
    this.touchActivityIfActive();
    let uiPrefs: UiPrefs;
    try {
      uiPrefs = await this.stateBridge.readUiPrefs();
    } catch {
      uiPrefs = buildFallbackUiPrefs();
    }
    return this.escalationManager.recordEscalation(request, uiPrefs);
  }

  /**
   * Resets persisted Auto-Escalate circuit breaker state for one session or all sessions.
   */
  resetEscalation(conversationId?: string): Promise<ResetEscalationResult> {
    this.touchActivityIfActive();
    return this.escalationManager.resetEscalation(conversationId);
  }

  /**
   * Builds a strictly read-only, redacted, `< 50 KB` model diagnostics envelope.
   */
  async getModelDiagnostics(
    request?: ModelDiagnosticsRequest,
    metaConversationId?: string,
    options?: { hostUiSupported?: boolean },
  ): Promise<ModelDiagnosticsEnvelope> {
    this.touchActivityIfActive();
    const targetConversationId = request?.conversationId?.trim() || metaConversationId?.trim();
    const snapshot = await this.getSnapshot({
      surface: "inline",
      conversationId: targetConversationId,
    });
    return buildModelDiagnosticsEnvelope({
      snapshot,
      request,
      metaConversationId,
      brainRoot: this.brainRoot,
      hostUiSupported: options?.hostUiSupported,
    });
  }

  /**
   * Bypasses retry cooldown to probe ConversationService connectivity and returns a fresh snapshot.
   */
  async retryConversation(options: GetTelemetrySnapshotOptions = {}): Promise<TelemetrySnapshot> {
    this.activeOperationCount += 1;
    try {
      if (!this.closed) {
        this.recordActivity();
        await this.ensureStarted();
      }
      await this.conversationClient.retryConnection();
      return await this.getSnapshot(options);
    } finally {
      this.activeOperationCount = Math.max(0, this.activeOperationCount - 1);
      if (!this.closed) {
        this.recordActivity();
      }
    }
  }

  /**
   * Idempotently closes Chokidar watchers and reconciliation timers without leaking handles.
   */
  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closed = true;
    this.clearIdleTimer();
    this.closePromise = (async () => {
      if (this.pausePromise) {
        try {
          await this.pausePromise;
        } catch {
          // Ignore pause failures while tearing down.
        }
      }
      if (this.startPromise) {
        try {
          await this.startPromise;
        } catch {
          // Ignore startup failures while tearing down.
        }
      }
      await this.telemetryWatcher.close();
      await this.bridgePollChain;
      await this.historyLedger.close();
      await this.rulePackStore.close();
    })();

    return this.closePromise;
  }

  /**
   * Alias for `close()` to support standard disposable lifecycle callers.
   */
  dispose(): Promise<void> {
    return this.close();
  }
}
