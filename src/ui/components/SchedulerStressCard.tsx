import { Activity, Play, RotateCcw } from "lucide-react";
import type { LaneStatusSnapshot, SchedulerMetricsSnapshot } from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface SchedulerStressCardProps {
  metrics: SchedulerMetricsSnapshot;
  running: boolean;
  onRunStressTest: () => void;
  onResetMetrics: () => void;
  compact?: boolean;
}

function getConcurrencyBannerLabel(inFlightCount: number, t: I18nTranslator): string {
  if (inFlightCount === 0) {
    return t("diagnostics.stress.concurrencyIdle");
  }
  if (inFlightCount >= 4) {
    return t("diagnostics.stress.concurrencyCeiling");
  }
  return t("diagnostics.stress.concurrencyActive", { count: inFlightCount });
}

function getQueueCountLabel(queuedCount: number, t: I18nTranslator): string {
  return queuedCount === 1
    ? t("diagnostics.stress.queuedOne")
    : t("diagnostics.stress.queuedMany", { count: queuedCount });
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

function getLaneStateText(lane: LaneStatusSnapshot, t: I18nTranslator): string {
  if (lane.state === "in_flight") {
    return lane.activeToolName
      ? t("diagnostics.stress.laneInFlightWithTool", { toolName: lane.activeToolName })
      : t("diagnostics.stress.laneInFlight");
  }
  if (lane.state === "error") {
    return lane.lastError
      ? t("diagnostics.stress.laneErrorWithDetail", { error: lane.lastError })
      : t("diagnostics.stress.laneError");
  }
  if (lane.state === "queued") {
    return t("diagnostics.stress.laneQueued");
  }
  return lane.completedCount > 0
    ? t("diagnostics.stress.laneIdleDone", { count: lane.completedCount })
    : t("diagnostics.stress.laneIdle");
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
  const { t } = useI18n();
  const primaryCtaLabel = running
    ? t("diagnostics.stress.runningCta")
    : metrics.totalDispatched > 0
      ? t("diagnostics.stress.rerunCta")
      : t("diagnostics.stress.runCta");

  const peakWithinCeiling = metrics.peakInFlightCount <= metrics.maxConcurrency;

  return (
    <section
      aria-label={t("diagnostics.stress.title")}
      aria-busy={running}
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-4" : "p-4"}`}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Activity className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <h2 className="text-lg font-semibold text-fg-1">{t("diagnostics.stress.title")}</h2>
        </div>
        <span
          className={`rounded border px-2 py-1 text-xs font-semibold ${
            peakWithinCeiling
              ? "border-status-ok-border bg-status-ok-bg text-status-ok"
              : "border-status-err-border bg-status-err-bg text-status-err"
          }`}
        >
          {peakWithinCeiling ? t("diagnostics.stress.pass") : t("diagnostics.stress.fail")}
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
          <span>{t("diagnostics.stress.resetMetrics")}</span>
        </button>
      </div>

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded border border-line-1 bg-surface-1 px-2 py-2">
        <span className="text-xs font-semibold text-fg-1">
          {getConcurrencyBannerLabel(metrics.inFlightCount, t)}
        </span>
        <span className="text-xs font-semibold text-fg-2">
          {getQueueCountLabel(metrics.queuedCount, t)}
        </span>
        <span
          className={`rounded border px-2 py-1 text-xs font-semibold ${
            metrics.documentHidden
              ? "border-status-warn-border bg-status-warn-bg text-status-warn"
              : "border-line-1 bg-surface-2 text-fg-2"
          }`}
        >
          {metrics.documentHidden
            ? t("diagnostics.stress.hiddenInterval", { ms: metrics.pollIntervalMs })
            : t("diagnostics.stress.visibleInterval", { ms: metrics.pollIntervalMs })}
        </span>
      </div>

      <div className="flex flex-col gap-2">
        {metrics.lanes.map((lane) => (
          <div key={lane.laneId} className="rounded border border-line-1 bg-surface-1 p-2">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-fg-1">
                {t("diagnostics.stress.laneLabel", { laneId: lane.laneId })}
              </span>
              <span className="truncate font-mono text-xs font-normal text-fg-2">
                {getLaneStateText(lane, t)}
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
          <div className="text-xs font-semibold text-fg-3">
            {t("diagnostics.stress.metric.dispatched")}
          </div>
          <div className="font-mono text-sm font-normal text-fg-1">{metrics.totalDispatched}</div>
        </div>
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">
            {t("diagnostics.stress.metric.peakInFlight")}
          </div>
          <div className="font-mono text-sm font-normal text-fg-1">
            {metrics.peakInFlightCount}/{metrics.maxConcurrency}
          </div>
        </div>
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">
            {t("diagnostics.stress.metric.deduped")}
          </div>
          <div className="font-mono text-sm font-normal text-fg-1">{metrics.totalDeduped}</div>
        </div>
        <div className="rounded border border-line-1 bg-surface-1 p-2">
          <div className="text-xs font-semibold text-fg-3">
            {t("diagnostics.stress.metric.completed")}
          </div>
          <div className="font-mono text-sm font-normal text-fg-1">{metrics.totalCompleted}</div>
        </div>
      </div>
    </section>
  );
}
