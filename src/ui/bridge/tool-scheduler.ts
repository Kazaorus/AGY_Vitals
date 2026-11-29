import {
  type LaneStatusSnapshot,
  MAX_IN_FLIGHT_TOOLS,
  type PingLaneRequest,
  type PingLaneResult,
  SCHEDULER_DEFAULTS,
  type SchedulerLaneId,
  type SchedulerMetricsSnapshot,
} from "../../shared";

const LANE_IDS: readonly SchedulerLaneId[] = ["A", "B", "C", "D"];

export interface ScheduleTaskOptions<T> {
  preferredLane?: SchedulerLaneId;
  toolName: string;
  dedupKey?: string;
  task: (lane: SchedulerLaneId) => Promise<T>;
}

export interface ToolSchedulerOptions {
  initialHidden?: boolean;
  bindDocumentVisibility?: boolean;
}

interface QueuedTask<T> {
  preferredLane?: SchedulerLaneId;
  toolName: string;
  task: (lane: SchedulerLaneId) => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

type SchedulerListener = (snapshot: SchedulerMetricsSnapshot) => void;

/**
 * 4-lane tool call scheduler strictly enforcing Antigravity's <= 4 in-flight cap,
 * single-flight deduplication, FIFO queuing, and visibility-aware poll throttling.
 */
export class ToolScheduler {
  readonly maxConcurrency = MAX_IN_FLIGHT_TOOLS;

  private readonly lanes = new Map<SchedulerLaneId, LaneStatusSnapshot>();
  private readonly busyLanes = new Set<SchedulerLaneId>();
  private readonly inFlightByDedupKey = new Map<string, Promise<unknown>>();
  private readonly queue: QueuedTask<unknown>[] = [];
  private readonly listeners = new Set<SchedulerListener>();

  private inFlightCount = 0;
  private peakInFlightCount = 0;
  private totalDispatched = 0;
  private totalCompleted = 0;
  private totalDeduped = 0;
  private totalFailed = 0;
  private documentHidden: boolean;
  private visibilityHandler: (() => void) | null = null;

  constructor(options: ToolSchedulerOptions = {}) {
    for (const laneId of LANE_IDS) {
      this.lanes.set(laneId, {
        laneId,
        state: "idle",
        completedCount: 0,
      });
    }

    const doc = typeof document !== "undefined" ? document : undefined;
    this.documentHidden = options.initialHidden ?? Boolean(doc?.hidden);

    if (doc && options.bindDocumentVisibility !== false) {
      this.visibilityHandler = () => {
        this.setDocumentHidden(Boolean(doc.hidden));
      };
      doc.addEventListener("visibilitychange", this.visibilityHandler);
    }
  }

  /**
   * Detaches DOM visibilitychange listeners when the scheduler is no longer needed.
   */
  dispose(): void {
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    this.listeners.clear();
  }

  /**
   * Updates hidden state and switches polling cadence between 2500ms (active) and 10000ms (hidden).
   */
  setDocumentHidden(hidden: boolean): void {
    if (this.documentHidden === hidden) {
      return;
    }
    this.documentHidden = hidden;
    this.emit();
  }

  /**
   * Returns an immutable snapshot of scheduler metrics and all 4 lane states.
   */
  getMetrics(): SchedulerMetricsSnapshot {
    const laneSnapshots = LANE_IDS.map((laneId) => {
      const lane = this.lanes.get(laneId);
      return lane
        ? { ...lane }
        : {
            laneId,
            state: "idle" as const,
            completedCount: 0,
          };
    });

    return {
      maxConcurrency: 4,
      inFlightCount: this.inFlightCount,
      peakInFlightCount: this.peakInFlightCount,
      queuedCount: this.queue.length,
      totalDispatched: this.totalDispatched,
      totalCompleted: this.totalCompleted,
      totalDeduped: this.totalDeduped,
      totalFailed: this.totalFailed,
      documentHidden: this.documentHidden,
      pollIntervalMs: this.documentHidden
        ? SCHEDULER_DEFAULTS.HIDDEN_POLL_MS
        : SCHEDULER_DEFAULTS.ACTIVE_POLL_MS,
      lanes: laneSnapshots,
    };
  }

  /**
   * Subscribes to live metric updates and returns an unsubscribe callback.
   */
  subscribe(listener: SchedulerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Resets cumulative counters and clears non-busy lane error states.
   */
  resetMetrics(): void {
    this.peakInFlightCount = this.inFlightCount;
    this.totalDispatched = this.inFlightCount;
    this.totalCompleted = 0;
    this.totalDeduped = 0;
    this.totalFailed = 0;
    for (const laneId of LANE_IDS) {
      const existing = this.lanes.get(laneId);
      if (!existing) {
        continue;
      }
      if (this.busyLanes.has(laneId)) {
        existing.completedCount = 0;
        existing.lastDurationMs = undefined;
        existing.lastError = undefined;
      } else {
        this.lanes.set(laneId, {
          laneId,
          state: "idle",
          completedCount: 0,
        });
      }
    }
    this.emit();
  }

  /**
   * Schedules an async server tool call across the 4 bounded lanes with optional single-flight dedup.
   */
  schedule<T>(options: ScheduleTaskOptions<T>): Promise<T> {
    const { dedupKey } = options;
    if (dedupKey) {
      const existing = this.inFlightByDedupKey.get(dedupKey);
      if (existing) {
        this.totalDeduped += 1;
        this.emit();
        return existing as Promise<T>;
      }
    }

    this.totalDispatched += 1;

    const promise = new Promise<T>((resolve, reject) => {
      const freeLane = this.pickFreeLane(options.preferredLane);
      if (freeLane) {
        this.executeOnLane(freeLane, options.toolName, options.task, resolve, reject);
      } else {
        this.queue.push({
          preferredLane: options.preferredLane,
          toolName: options.toolName,
          task: options.task as (lane: SchedulerLaneId) => Promise<unknown>,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        this.emit();
      }
    });

    if (dedupKey) {
      const tracked = promise.finally(() => {
        if (this.inFlightByDedupKey.get(dedupKey) === tracked) {
          this.inFlightByDedupKey.delete(dedupKey);
        }
      });
      this.inFlightByDedupKey.set(dedupKey, tracked);
      return tracked;
    }

    return promise;
  }

  /**
   * Runs an 8-task concurrent stress test + 1 duplicate deduped call to verify <= 4 in-flight cap.
   */
  async runStressTest(
    invokePing: (req: PingLaneRequest) => Promise<PingLaneResult>,
  ): Promise<SchedulerMetricsSnapshot> {
    const requests: Promise<PingLaneResult>[] = [];
    for (let seq = 1; seq <= 8; seq += 1) {
      requests.push(
        this.schedule({
          toolName: "vitals_ping_lane",
          dedupKey: `stress-ping-${seq}`,
          task: (lane) => invokePing({ seq, laneId: lane, delayMs: 25 }),
        }),
      );
    }

    // Deliberate duplicate request while seq=1 is in flight to exercise single-flight deduplication.
    requests.push(
      this.schedule({
        toolName: "vitals_ping_lane",
        dedupKey: "stress-ping-1",
        task: (lane) => invokePing({ seq: 1, laneId: lane, delayMs: 25 }),
      }),
    );

    await Promise.all(requests);
    return this.getMetrics();
  }

  private pickFreeLane(preferredLane?: SchedulerLaneId): SchedulerLaneId | undefined {
    if (this.inFlightCount >= this.maxConcurrency) {
      return undefined;
    }
    if (preferredLane && !this.busyLanes.has(preferredLane)) {
      return preferredLane;
    }
    return LANE_IDS.find((laneId) => !this.busyLanes.has(laneId));
  }

  private executeOnLane<T>(
    laneId: SchedulerLaneId,
    toolName: string,
    task: (lane: SchedulerLaneId) => Promise<T>,
    resolve: (value: T) => void,
    reject: (reason: unknown) => void,
  ): void {
    this.busyLanes.add(laneId);
    this.inFlightCount += 1;
    if (this.inFlightCount > this.peakInFlightCount) {
      this.peakInFlightCount = this.inFlightCount;
    }

    const prev = this.lanes.get(laneId) ?? {
      laneId,
      state: "idle" as const,
      completedCount: 0,
    };

    const startedAtMs = performance.now();
    this.lanes.set(laneId, {
      ...prev,
      state: "in_flight",
      activeToolName: toolName,
      startedAt: new Date().toISOString(),
      lastError: undefined,
    });
    this.emit();

    Promise.resolve()
      .then(() => task(laneId))
      .then(
        (result) => {
          const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
          const current = this.lanes.get(laneId) ?? prev;
          this.totalCompleted += 1;
          this.lanes.set(laneId, {
            laneId,
            state: "idle",
            completedCount: current.completedCount + 1,
            lastDurationMs: durationMs,
          });
          this.releaseLaneAndDrain(laneId);
          resolve(result);
        },
        (error: unknown) => {
          const durationMs = Math.max(0, Math.round(performance.now() - startedAtMs));
          const current = this.lanes.get(laneId) ?? prev;
          const message = error instanceof Error ? error.message : String(error);
          this.totalFailed += 1;
          this.lanes.set(laneId, {
            laneId,
            state: "error",
            completedCount: current.completedCount,
            lastDurationMs: durationMs,
            lastError: message,
          });
          this.releaseLaneAndDrain(laneId);
          reject(error);
        },
      );
  }

  private releaseLaneAndDrain(laneId: SchedulerLaneId): void {
    this.busyLanes.delete(laneId);
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);

    const next = this.queue.shift();
    if (next) {
      const targetLane = this.pickFreeLane(next.preferredLane) ?? laneId;
      this.executeOnLane(targetLane, next.toolName, next.task, next.resolve, next.reject);
      return;
    }

    this.emit();
  }

  private emit(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const snapshot = this.getMetrics();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
