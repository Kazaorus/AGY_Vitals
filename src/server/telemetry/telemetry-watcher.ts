import path from "node:path";
import { watch as chokidarWatch, type FSWatcher } from "chokidar";
import {
  ACTIVE_SESSION_WINDOW_MS,
  type FsSessionTelemetry,
  MAX_ACTIVE_SESSIONS,
  STAT_RECONCILE_INTERVAL_MS,
  TASK_SILENT_THRESHOLD_MS,
} from "../../shared/index";
import {
  type ActiveBrainSessionCandidate,
  getWhitelistedWatchPaths,
  scanActiveBrainSessions,
} from "./brain-scanner";
import { LogTailer } from "./log-tailer";
import {
  createTranscriptSessionState,
  parseTranscriptLines,
  scanSessionFilesystemTelemetry,
  type TranscriptSessionState,
} from "./transcript-parser";

/**
 * Configuration options for `TelemetryWatcher`.
 */
export interface TelemetryWatcherOptions {
  brainRoot: string;
  reconcileIntervalMs?: number;
  enableChokidar?: boolean;
  silentThresholdMs?: number;
  maxSessions?: number;
  windowMs?: number;
  onChange?: () => void;
}

const PINNED_SESSION_TTL_MS = 5 * 60 * 1000;
const MAX_RETAINED_PINNED_SESSIONS = 5;

interface TrackedSession {
  candidate: ActiveBrainSessionCandidate;
  state: TranscriptSessionState;
  snapshot: FsSessionTelemetry;
}

/**
 * Narrow-scope `chokidar@6` telemetry watcher paired with a `2.5s` `fs.stat` reconciliation loop.
 * Watches ONLY whitelisted subpaths (`logs/transcript.jsonl`, `tasks`, `subagents`, `messages/undelivered`)
 * for up to 20 active conversations and never scans or watches `.system_generated/steps/`.
 */
export class TelemetryWatcher {
  private readonly brainRoot: string;
  private readonly reconcileIntervalMs: number;
  private readonly enableChokidar: boolean;
  private silentThresholdMs: number;
  private readonly maxSessions: number;
  private readonly windowMs: number;
  private readonly onChange?: () => void;

  private readonly logTailer = new LogTailer();
  private readonly sessionsById = new Map<string, TrackedSession>();
  private readonly watchedPaths = new Set<string>();

  private watcher: FSWatcher | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastLsRunningIds: ReadonlySet<string> = new Set<string>();
  private readonly pinnedExpiryById = new Map<string, number>();
  private reconcileInFlight: Promise<FsSessionTelemetry[]> | null = null;
  private closed = false;
  private started = false;
  private paused = false;
  private startPromise: Promise<void> | null = null;
  private pausePromise: Promise<void> | null = null;

  constructor(options: TelemetryWatcherOptions) {
    this.brainRoot = path.resolve(options.brainRoot);
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? STAT_RECONCILE_INTERVAL_MS;
    this.enableChokidar = options.enableChokidar ?? true;
    this.silentThresholdMs = options.silentThresholdMs ?? TASK_SILENT_THRESHOLD_MS;
    this.maxSessions = options.maxSessions ?? MAX_ACTIVE_SESSIONS;
    this.windowMs = options.windowMs ?? ACTIVE_SESSION_WINDOW_MS;
    this.onChange = options.onChange;
  }

  /**
   * Returns whether background watching/reconciliation is currently active or starting.
   */
  isActive(): boolean {
    return !this.closed && !this.paused && (this.started || this.startPromise !== null);
  }

  private async stopActiveResources(): Promise<void> {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const pendingStart = this.startPromise;
    if (this.startPromise === pendingStart) {
      this.startPromise = null;
    }
    if (pendingStart) {
      try {
        await pendingStart;
      } catch {
        // Ignore startup errors during pause or shutdown.
      }
    }

    if (this.reconcileInFlight) {
      try {
        await this.reconcileInFlight;
      } catch {
        // Ignore in-flight reconcile errors during pause or shutdown.
      }
    }

    if (this.watcher) {
      const w = this.watcher;
      this.watcher = null;
      await w.close();
    }
    this.watchedPaths.clear();
  }

  /**
   * Performs initial active session discovery, attaches `chokidar@6` to whitelisted paths,
   * and starts the periodic `fs.stat` reconciliation timer.
   */
  async start(lsRunningIds?: ReadonlySet<string>): Promise<void> {
    if (this.closed) {
      return;
    }
    if (lsRunningIds) {
      this.lastLsRunningIds = new Set(lsRunningIds);
    }

    this.paused = false;
    this.started = true;

    if (this.startPromise) {
      return this.startPromise;
    }
    if (!this.pausePromise && this.reconcileTimer !== null) {
      return;
    }

    const run = (async () => {
      if (this.pausePromise) {
        await this.pausePromise.catch(() => undefined);
      }
      if (this.closed || this.paused || !this.started) {
        return;
      }

      await this.refreshActiveSessions(lsRunningIds);
      if (this.closed || this.paused || !this.started) {
        return;
      }

      if (this.enableChokidar) {
        const initialPaths = Array.from(this.watchedPaths);
        this.watcher = chokidarWatch(initialPaths, {
          ignoreInitial: true,
          depth: 1,
          awaitWriteFinish: false,
          ignorePermissionErrors: true,
        });

        // Absorb transient Windows EPERM/ENOENT errors when host rotates or deletes directories.
        this.watcher.on("error", () => {});
        this.watcher.on("all", () => {
          this.scheduleDebouncedReconcile();
        });
      }

      this.reconcileTimer = setInterval(() => {
        if (!this.closed && !this.paused) {
          void this.reconcileNow();
        }
      }, this.reconcileIntervalMs);
      this.reconcileTimer.unref();
    })()
      .catch((error: unknown) => {
        if (this.startPromise === run) {
          this.started = false;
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

  /**
   * Pauses background `chokidar@6` subscriptions and `fs.stat` polling while preserving
   * incremental log tail cursors and session state for rapid resume on the next `start()`.
   */
  async pause(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.paused = true;
    this.started = false;
    if (this.pausePromise) {
      return this.pausePromise;
    }

    const run = this.stopActiveResources().finally(() => {
      if (this.pausePromise === run) {
        this.pausePromise = null;
      }
    });
    this.pausePromise = run;
    return run;
  }

  private scheduleDebouncedReconcile(): void {
    if (this.closed || this.paused || this.debounceTimer) {
      return;
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.closed && !this.paused) {
        void this.reconcileNow();
      }
    }, 80);
    this.debounceTimer.unref();
  }

  /**
   * Updates the silent threshold used during periodic filesystem reconciliation.
   */
  setSilentThresholdMs(thresholdMs: number): void {
    if (Number.isFinite(thresholdMs) && thresholdMs >= 0) {
      this.silentThresholdMs = thresholdMs;
    }
  }

  /**
   * Re-scans the active session window, updates whitelisted `chokidar` subscriptions,
   * incrementally reads new `transcript.jsonl` lines, and reconciles active task logs via `fs.stat`.
   */
  async refreshActiveSessions(lsRunningIds?: ReadonlySet<string>): Promise<FsSessionTelemetry[]> {
    if (lsRunningIds) {
      this.lastLsRunningIds = new Set(lsRunningIds);
    }
    return this.reconcileNow(this.lastLsRunningIds);
  }

  /**
   * Executes one deterministic reconciliation cycle and returns the latest session snapshots.
   */
  async reconcileNow(
    lsRunningIds?: ReadonlySet<string>,
    silentThresholdMsOverride?: number,
    pinnedIds?: ReadonlySet<string>,
  ): Promise<FsSessionTelemetry[]> {
    if (
      silentThresholdMsOverride !== undefined &&
      Number.isFinite(silentThresholdMsOverride) &&
      silentThresholdMsOverride >= 0
    ) {
      this.silentThresholdMs = silentThresholdMsOverride;
    }
    if (this.closed) {
      return this.getSessionSnapshots();
    }
    if (lsRunningIds) {
      this.lastLsRunningIds = new Set(lsRunningIds);
    }
    let hasMissingPinned = false;
    const nowMs = Date.now();
    for (const [id, expiresAt] of this.pinnedExpiryById.entries()) {
      if (expiresAt <= nowMs) {
        this.pinnedExpiryById.delete(id);
      }
    }
    if (pinnedIds !== undefined && pinnedIds.size > 0) {
      for (const rawId of pinnedIds) {
        const id = rawId.trim();
        if (!id) {
          continue;
        }
        this.pinnedExpiryById.set(id, nowMs + PINNED_SESSION_TTL_MS);
        if (!this.sessionsById.has(id)) {
          hasMissingPinned = true;
        }
      }
      if (this.pinnedExpiryById.size > MAX_RETAINED_PINNED_SESSIONS) {
        const sortedByExpiry = [...this.pinnedExpiryById.entries()].sort((a, b) => b[1] - a[1]);
        this.pinnedExpiryById.clear();
        for (const [id, exp] of sortedByExpiry.slice(0, MAX_RETAINED_PINNED_SESSIONS)) {
          this.pinnedExpiryById.set(id, exp);
        }
      }
    }
    if (this.reconcileInFlight) {
      await this.reconcileInFlight.catch(() => []);
      if (
        this.closed ||
        (!lsRunningIds && silentThresholdMsOverride === undefined && !hasMissingPinned)
      ) {
        return this.getSessionSnapshots();
      }
      if (this.reconcileInFlight) {
        return this.reconcileInFlight;
      }
    }

    const activePinnedIds = new Set<string>(this.pinnedExpiryById.keys());
    const run = this.performReconcile(this.lastLsRunningIds, activePinnedIds).finally(() => {
      if (this.reconcileInFlight === run) {
        this.reconcileInFlight = null;
      }
    });
    this.reconcileInFlight = run;
    return run;
  }

  private async performReconcile(
    lsRunningIds: ReadonlySet<string>,
    pinnedIds: ReadonlySet<string>,
  ): Promise<FsSessionTelemetry[]> {
    const candidates = await scanActiveBrainSessions({
      brainRoot: this.brainRoot,
      lsRunningIds,
      pinnedIds,
      windowMs: this.windowMs,
      maxSessions: this.maxSessions,
    });

    if (this.closed) {
      return this.getSessionSnapshots();
    }

    const activeIds = new Set<string>();
    const nextWatchedPaths = new Set<string>();
    const activeCursorPaths = new Set<string>();

    for (const candidate of candidates) {
      activeIds.add(candidate.conversationId);
      for (const watchPath of getWhitelistedWatchPaths(candidate.brainDir)) {
        nextWatchedPaths.add(watchPath);
      }
      activeCursorPaths.add(
        path.join(candidate.brainDir, ".system_generated", "logs", "transcript.jsonl"),
      );
    }

    for (const existingId of this.sessionsById.keys()) {
      if (!activeIds.has(existingId)) {
        this.sessionsById.delete(existingId);
      }
    }

    this.syncWatcherPaths(nextWatchedPaths);

    let changed = false;
    for (const candidate of candidates) {
      if (this.closed) {
        break;
      }
      let tracked = this.sessionsById.get(candidate.conversationId);
      if (!tracked) {
        const state = createTranscriptSessionState(candidate.conversationId);
        tracked = {
          candidate,
          state,
          snapshot: {
            conversationId: candidate.conversationId,
            brainDir: candidate.brainDir,
            lastActivityAt: new Date(candidate.latestMtimeMs || Date.now()).toISOString(),
            undeliveredCount: 0,
            tasks: [],
            subagents: [],
            hasPendingApproval: false,
          },
        };
        this.sessionsById.set(candidate.conversationId, tracked);
        changed = true;
      } else {
        tracked.candidate = candidate;
      }

      const transcriptPath = path.join(
        candidate.brainDir,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const { lines, truncated, mtimeMs } =
        await this.logTailer.readJsonlIncremental(transcriptPath);
      if (truncated) {
        tracked.state = createTranscriptSessionState(candidate.conversationId);
        changed = true;
      }
      if (lines.length > 0) {
        parseTranscriptLines(tracked.state, lines);
        changed = true;
      }

      const nextSnapshot = await scanSessionFilesystemTelemetry({
        conversationId: candidate.conversationId,
        brainDir: candidate.brainDir,
        brainRoot: this.brainRoot,
        state: tracked.state,
        logTailer: this.logTailer,
        silentThresholdMs: this.silentThresholdMs,
      });

      const transcriptUpdatedAtMs =
        typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 0
          ? mtimeMs
          : tracked.snapshot.transcriptUpdatedAtMs;
      if (transcriptUpdatedAtMs !== undefined) {
        nextSnapshot.transcriptUpdatedAtMs = transcriptUpdatedAtMs;
      }

      for (const task of nextSnapshot.tasks) {
        if (task.logPath) {
          activeCursorPaths.add(task.logPath);
        }
      }

      if (hasSnapshotChanged(tracked.snapshot, nextSnapshot)) {
        changed = true;
      }
      tracked.snapshot = nextSnapshot;
    }

    this.logTailer.evictExcept(activeCursorPaths);

    if (changed && !this.closed) {
      this.onChange?.();
    }

    return this.getSessionSnapshots();
  }

  private syncWatcherPaths(nextWatchedPaths: ReadonlySet<string>): void {
    const toAdd: string[] = [];
    const toRemove: string[] = [];

    for (const nextPath of nextWatchedPaths) {
      if (!this.watchedPaths.has(nextPath)) {
        this.watchedPaths.add(nextPath);
        toAdd.push(nextPath);
      }
    }

    for (const prevPath of this.watchedPaths) {
      if (!nextWatchedPaths.has(prevPath)) {
        this.watchedPaths.delete(prevPath);
        toRemove.push(prevPath);
      }
    }

    if (this.watcher) {
      if (toRemove.length > 0) {
        this.watcher.unwatch(toRemove);
      }
      if (toAdd.length > 0) {
        this.watcher.add(toAdd);
      }
    }
  }

  /**
   * Returns current immutable-order snapshots of all tracked active conversations.
   */
  getSessionSnapshots(): FsSessionTelemetry[] {
    const list = Array.from(this.sessionsById.values(), (entry) => entry.snapshot);
    list.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    return list;
  }

  /**
   * Returns the exact list of whitelisted paths currently subscribed to `chokidar@6`.
   */
  getWatchedPaths(): string[] {
    return Array.from(this.watchedPaths);
  }

  /**
   * Releases all timers and closes the underlying `chokidar@6` watcher cleanly.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.paused = false;
    this.started = false;
    if (this.pausePromise) {
      try {
        await this.pausePromise;
      } catch {
        // Ignore pause errors during shutdown.
      }
    }
    await this.stopActiveResources();
  }
}

function hasSnapshotChanged(prev: FsSessionTelemetry, next: FsSessionTelemetry): boolean {
  const prevResolved = prev.resolvedStepIndices ?? [];
  const nextResolved = next.resolvedStepIndices ?? [];
  const prevPending = prev.pendingRunCommands ?? [];
  const nextPending = next.pendingRunCommands ?? [];

  if (
    prev.undeliveredCount !== next.undeliveredCount ||
    prev.hasPendingApproval !== next.hasPendingApproval ||
    prev.annotationTitle !== next.annotationTitle ||
    prev.sessionTitle !== next.sessionTitle ||
    prev.lastUserViewTimeMs !== next.lastUserViewTimeMs ||
    prev.workspaceName !== next.workspaceName ||
    prev.tasks.length !== next.tasks.length ||
    prev.subagents.length !== next.subagents.length ||
    prevResolved.length !== nextResolved.length ||
    prevPending.length !== nextPending.length
  ) {
    return true;
  }

  for (let i = 0; i < nextResolved.length; i += 1) {
    if (prevResolved[i] !== nextResolved[i]) {
      return true;
    }
  }

  for (let i = 0; i < nextPending.length; i += 1) {
    const a = prevPending[i];
    const b = nextPending[i];
    if (
      a.stepIndex !== b.stepIndex ||
      a.title !== b.title ||
      a.commandLine !== b.commandLine ||
      a.bypassSandbox !== b.bypassSandbox
    ) {
      return true;
    }
  }

  for (let i = 0; i < next.tasks.length; i += 1) {
    const a = prev.tasks[i];
    const b = next.tasks[i];
    if (
      a.taskKey !== b.taskKey ||
      a.status !== b.status ||
      a.logBytes !== b.logBytes ||
      a.exitCode !== b.exitCode ||
      a.isApprovalPending !== b.isApprovalPending ||
      a.undeliveredCount !== b.undeliveredCount
    ) {
      return true;
    }
  }

  return false;
}
