import { Activity, Play, RotateCcw } from "lucide-react";
import type { LaneStatusSnapshot, SchedulerMetricsSnapshot } from "../../shared";

export interface SchedulerStressCardProps {
  metrics: SchedulerMetricsSnapshot;
  running: boolean;
  onRunStressTest: () => void;
  onResetMetrics: () => void;
  compact?: boolean;
}

function getConcurrencyBannerLabel(inFlightCount: number): string {
  if (inFlightCount === 0) {
    return "0/4 Idle";
  }
  if (inFlightCount >= 4) {
    return "4/4 Ceiling Reached";
  }
  return `${inFlightCount}/4 Active`;
}

function getQueueCountLabel(queuedCount: number): string {
  return queuedCount === 1 ? "1 call queued" : `${queuedCount} calls queued`;
}

function getLaneBarClass(lane: LaneStatusSnapshot): string {
  if (lane.state === "in_flight") {
    return "w-full bg-accent";
  }
  if (lane.state === "error") {
    return "w-full bg-status-err";
  }
  if (lane.completedCount > 0) {
    return "w-full bg-status-ok";
  }
  return "w-0 bg-surface-3";
}

function getLaneStateText(lane: LaneStatusSnapshot): string {
  if (lane.state === "in_flight") {
    return lane.activeToolName ? `in_flight (${lane.activeToolName})` : "in_flight";
  }
  if (lane.state === "error") {
    return lane.lastError ? `error: ${lane.lastError}` : "error";
  }
  if (lane.state === "queued") {
    return "queued";
  }
  return lane.completedCount > 0 ? `idle (${lane.completedCount} done)` : "idle";
}

/**
 * Interactive 4-lane ToolScheduler stress test card enforcing <= 4 concurrent callServerTool() cap.
 */
export function SchedulerStressCard({
  metrics,
  running,
  onRunStressTest,
  onResetMetrics,
  compact = false,
}: SchedulerStressCardProps) {
  const primaryCtaLabel = running
    ? "Running 4-Lane Stress Test…"
    : metrics.totalDispatched > 0
      ? "Re-run 4-Lane Stress Test"
      : "Run 4-Lane Stress Test";

  const peakWithinCeiling = metrics.peakInFlightCount <= metrics.maxConcurrency;

  return (
    <section
      aria-label="4-Lane ToolScheduler Stress Test"
      aria-busy={running}
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-4" : "p-4"}`}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <h2 className="text-lg font-semibold text-fg-1">4-Lane ToolScheduler Stress Test</h2>
        </div>
        <span
          className={`rounded border px-2 py-1 text-xs font-semibold ${
            peakWithinCeiling
              ? "border-status-ok-border bg-status-ok-bg text-status-ok"
              : "border-status-err-border bg-status-err-bg text-status-err"
          }`}
        >
          {peakWithinCeiling ? "PASS (<= 4)" : "FAIL (> 4)"}
        </span>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={running}
          onClick={onRunStressTest}
          className="inline-flex items-center gap-2 rounded border border-accent bg-accent px-4 py-2 text-sm font-normal text-fg-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <Play className="h-4 w-4" aria-hidden="true" />
          <span>{primaryCtaLabel}</span>
        </button>
        <button
          type="button"
          disabled={running}
          onClick={onResetMetrics}
          className="inline-flex items-center gap-2 rounded border border-line-1 bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <RotateCcw className="h-4 w-4" aria-hidden="true" />
          <span>Reset Stress Metrics</span>
        </button>
      </div>

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded border border-line-1 bg-surface-1 px-2 py-2">
        <span className="text-xs font-semibold text-fg-1">
          {getConcurrencyBannerLabel(metrics.inFlightCount)}
        </span>
        <span className="text-xs font-semibold text-fg-2">
          {getQueueCountLabel(metrics.queuedCount)}
        </span>
        <span
          className={`rounded border px-2 py-1 text-xs font-semibold ${
            metrics.documentHidden
              ? "border-status-warn-border bg-status-warn-bg text-status-warn"
              : "border-line-1 bg-surface-2 text-fg-2"
          }`}
        >
          {metrics.documentHidden
            ? `Hidden (${metrics.pollIntervalMs}ms)`
            : `Visible (${metrics.pollIntervalMs}ms)`}
        </span>
      </div>

      <div className="flex flex-col gap-2">
        {metrics.lanes.map((lane) => (
          <div key={lane.laneId} className="rounded border border-line-1 bg-surface-1 p-2">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-fg-1">Lane {lane.laneId}</span>
              <span className="truncate font-mono text-xs font-normal text-fg-2">
                {getLaneStateText(lane)}
                {lane.lastDurationMs !== undefined ? ` · ${lane.lastDurationMs}ms` : ""}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded bg-surface-3">
              <div className={`h-full transition-all ${getLaneBarClass(lane)}`} />
            </div>
          </div>
        ))}
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">Dispatched</div>
          <div className="font-mono text-sm font-normal text-fg-1">{metrics.totalDispatched}</div>
        </div>
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">Peak In-Flight</div>
          <div className="font-mono text-sm font-normal text-fg-1">
            {metrics.peakInFlightCount}/{metrics.maxConcurrency}
          </div>
        </div>
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">Deduped</div>
          <div className="font-mono text-sm font-normal text-fg-1">{metrics.totalDeduped}</div>
        </div>
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">Completed</div>
          <div className="font-mono text-sm font-normal text-fg-1">{metrics.totalCompleted}</div>
        </div>
      </div>
    </section>
  );
}
