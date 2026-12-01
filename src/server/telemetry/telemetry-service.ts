import path from "node:path";
import {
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
  type TelemetrySnapshot,
  type UiPrefs,
  type UiPrefsPatch,
} from "../../shared/index";
import { StateBridge } from "../bridge/state-bridge";
import { ConversationClient } from "../conversation/conversation-client";
import {
  buildModelDiagnosticsEnvelope,
  type ModelDiagnosticsEnvelope,
} from "../diagnostics/model-diagnostics";
import { OsProbeCoordinator } from "../diagnostics/probe-coordinator";
import { createOsProcessProbe, type IOsProcessProbe } from "../probe/index";
import { createProcessKiller, EscalationManager, type IProcessKiller } from "../rescue/index";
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
  osProbe?: IOsProcessProbe;
  processKiller?: IProcessKiller;
  escalationManager?: EscalationManager;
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
  private readonly explicitSilentThresholdMs?: number;
  private readonly nowFn?: () => number;

  private latestSnapshot: TelemetrySnapshot | null = null;
  private cachedSessionCatalog: SessionCatalogEntry[] = [];
  private cachedSessionCatalogAtMs = 0;
  private startPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private closed = false;

  constructor(options: TelemetryServiceOptions) {
    const env = options.env ?? process.env;
    this.brainRoot = options.brainRoot
      ? path.resolve(options.brainRoot)
      : resolveDefaultBrainRoot(env);
    this.explicitSilentThresholdMs = options.silentThresholdMs;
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
    this.probeCoordinator = new OsProbeCoordinator({
      osProbe,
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
  }

  /**
   * Returns the resolved local brain root directory used for telemetry scanning and log bounds.
   */
  getBrainRoot(): string {
    return this.brainRoot;
  }

  /**
   * Starts the underlying narrow-scope Chokidar watcher and periodic `fs.stat` reconciliation loop.
   */
  async start(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.telemetryWatcher.start().catch((error: unknown) => {
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  private async ensureStarted(): Promise<void> {
    if (!this.closed && !this.startPromise) {
      await this.start();
    } else if (this.startPromise) {
      await this.startPromise;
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
   * Consumes Hook bridge events, probes ConversationService, reconciles local FS telemetry,
   * fuses dual-source state, and atomically persists `< 32 KB` `health-snap.json`.
   */
  async getSnapshot(options: GetTelemetrySnapshotOptions = {}): Promise<TelemetrySnapshot> {
    if (!this.closed) {
      await this.ensureStarted();
    }

    try {
      await this.stateBridge.pollEvents();
    } catch (error: unknown) {
      process.stderr.write(`[agy-vitals] StateBridge poll warning: ${String(error)}\n`);
    }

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

    const diagnosed = await this.probeCoordinator.diagnoseSnapshot({
      snapshot: fused,
      hookEvents: recentEvents,
      uiPrefs: effectiveUiPrefs,
    });

    try {
      diagnosed.snapshot.escalation = await this.escalationManager.evaluateSnapshot(
        diagnosed.snapshot,
        effectiveUiPrefs,
      );
    } catch (error: unknown) {
      process.stderr.write(`[agy-vitals] Escalation evaluation warning: ${String(error)}\n`);
    }

    this.latestSnapshot = diagnosed.snapshot;

    try {
      const compactHealth = buildCompactHealthSnapshot(diagnosed.snapshot, diagnosed.unreadAlerts);
      await this.stateBridge.writeHealthSnapshot(compactHealth);
    } catch (error: unknown) {
      process.stderr.write(`[agy-vitals] Health snapshot write warning: ${String(error)}\n`);
    }

    return diagnosed.snapshot;
  }

  /**
   * Reads normalized UI and diagnostics preferences from `${PLUGIN_DATA}/ui-prefs.json`.
   */
  getUiPrefs(): Promise<UiPrefs> {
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
    return readLogTailWindow({
      brainRoot: this.brainRoot,
      request,
    });
  }

  /**
   * Executes the 5-guard process tree termination flow against authoritative server snapshot state.
   */
  async killProcessTree(request: RescueKillTreeRequest): Promise<RescueKillTreeResult> {
    let snapshot = this.latestSnapshot;
    if (!snapshot) {
      snapshot = await this.getSnapshot({ conversationId: request.conversationId });
    }
    const task = snapshot.tasks.find(
      (candidate) =>
        candidate.conversationId === request.conversationId &&
        candidate.taskKey === request.taskKey,
    );
    return this.processKiller.killTree({
      request,
      task,
    });
  }

  /**
   * Persists a frontend Auto-Escalate outcome (`"sent"` or `"cancelled"`) to `escalate-state.json`.
   */
  async recordEscalation(request: RecordEscalationRequest): Promise<RecordEscalationResult> {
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
    return this.escalationManager.resetEscalation(conversationId);
  }

  /**
   * Builds a strictly read-only, redacted, `< 50 KB` model diagnostics envelope.
   */
  async getModelDiagnostics(
    request?: ModelDiagnosticsRequest,
    metaConversationId?: string,
  ): Promise<ModelDiagnosticsEnvelope> {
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
    });
  }

  /**
   * Bypasses retry cooldown to probe ConversationService connectivity and returns a fresh snapshot.
   */
  async retryConversation(options: GetTelemetrySnapshotOptions = {}): Promise<TelemetrySnapshot> {
    if (!this.closed) {
      await this.ensureStarted();
    }
    await this.conversationClient.retryConnection();
    return this.getSnapshot(options);
  }

  /**
   * Idempotently closes Chokidar watchers and reconciliation timers without leaking handles.
   */
  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closed = true;
    this.closePromise = (async () => {
      if (this.startPromise) {
        try {
          await this.startPromise;
        } catch {
          // Ignore startup failures while tearing down.
        }
      }
      await this.telemetryWatcher.close();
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
