import { AlertTriangle, RefreshCw } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import {
  type BaselineExportReport,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  type HostDiagnosticsReport,
  INLINE_MAX_HEIGHT_PX,
  type SchedulerMetricsSnapshot,
  type SurfaceType,
  type ThemeSwatchReading,
} from "../../shared";
import type { I18nKey } from "../../shared/i18n";
import type { UpdateModelContextResult } from "../bridge/use-mcp-app";
import { useSpinningIcon } from "../hooks/use-spinning-icon";
import { useI18n } from "../i18n/I18nProvider";
import { BaselineReportBar } from "./BaselineReportBar";
import { CapabilitiesMatrixCard } from "./CapabilitiesMatrixCard";
import { ContextPillSelfTestCard } from "./ContextPillSelfTestCard";
import { EnvInheritanceCard } from "./EnvInheritanceCard";
import { SchedulerStressCard } from "./SchedulerStressCard";
import { readLiveThemeTokenSwatches, ThemeTokenSwatchesCard } from "./ThemeTokenSwatchesCard";

type InlineTabId = "env_caps" | "theme_tokens" | "four_lane";

const INLINE_TABS: readonly { id: InlineTabId; labelKey: I18nKey }[] = [
  { id: "env_caps", labelKey: "diagnostics.tab.envCaps" },
  { id: "theme_tokens", labelKey: "diagnostics.tab.themeTokens" },
  { id: "four_lane", labelKey: "diagnostics.tab.fourLane" },
] as const;

export interface HostDiagnosticsViewProps {
  surface: SurfaceType;
  diagnostics: HostDiagnosticsReport | null;
  capabilities: HostCapabilitiesSnapshot;
  hostContext: HostContextSnapshot;
  schedulerMetrics: SchedulerMetricsSnapshot;
  themeRevision: number;
  loading: boolean;
  refreshing?: boolean;
  stressRunning: boolean;
  errorCode: string | null;
  onRefresh: () => void;
  onRunStressTest: () => void;
  onResetMetrics: () => void;
  buildExportReport: (themeSwatches?: ThemeSwatchReading[]) => BaselineExportReport;
  onUpdateModelContext?: (text: string) => Promise<UpdateModelContextResult>;
  onClearModelContext?: () => Promise<UpdateModelContextResult>;
}

/**
 * Adaptive multi-surface Host Diagnostics container covering D-08 interactive checks.
 */
export function HostDiagnosticsView({
  surface,
  diagnostics,
  capabilities,
  hostContext,
  schedulerMetrics,
  themeRevision,
  loading,
  refreshing = false,
  stressRunning,
  errorCode,
  onRefresh,
  onRunStressTest,
  onResetMetrics,
  buildExportReport,
  onUpdateModelContext,
  onClearModelContext,
}: HostDiagnosticsViewProps) {
  const { t } = useI18n();
  const [activeInlineTab, setActiveInlineTab] = useState<InlineTabId>("env_caps");
  const [liveSwatches, setLiveSwatches] = useState<ThemeSwatchReading[]>(() =>
    readLiveThemeTokenSwatches(),
  );
  const { spinning: refreshSpinning, onAnimationIteration: handleRefreshAnimationIteration } =
    useSpinningIcon(refreshing);

  const handleReadingsChange = useCallback((readings: ThemeSwatchReading[]) => {
    setLiveSwatches(readings);
  }, []);

  const exportReport = useMemo(() => {
    const base = buildExportReport(liveSwatches);
    if (base.themeSwatches.length > 0) {
      return base;
    }
    return {
      ...base,
      themeSwatches: liveSwatches,
    };
  }, [buildExportReport, liveSwatches]);

  const inlineHeightLimit = Math.min(
    hostContext.maxHeight ?? INLINE_MAX_HEIGHT_PX,
    INLINE_MAX_HEIGHT_PX,
  );
  const tightInline = surface === "inline" && inlineHeightLimit < INLINE_MAX_HEIGHT_PX;

  const errorBanner = errorCode ? (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4 text-sm font-normal text-status-err"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertTriangle className="mt-1 h-4 w-4 shrink-0 text-status-err" aria-hidden="true" />
        <span className="min-w-0">{t("diagnostics.bridgeError", { errorCode })}</span>
      </div>
      <button
        type="button"
        onClick={onRefresh}
        disabled={refreshSpinning}
        className="inline-flex shrink-0 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
      >
        <RefreshCw
          className={`h-4 w-4 ${refreshSpinning ? "vitals-spin" : ""}`}
          onAnimationIteration={handleRefreshAnimationIteration}
          aria-hidden="true"
        />
        <span>{t("diagnostics.refreshSnapshot")}</span>
      </button>
    </div>
  ) : null;

  if (surface === "global") {
    return (
      <div className="mx-auto flex w-full max-w-[960px] flex-col gap-6">
        {errorBanner}
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-6">
            <EnvInheritanceCard diagnostics={diagnostics} loading={loading} onRefresh={onRefresh} />
            <CapabilitiesMatrixCard
              surface={surface}
              capabilities={capabilities}
              hostContext={hostContext}
              hostContextProbe={diagnostics?.hostContextProbe}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            <ThemeTokenSwatchesCard
              theme={hostContext.theme}
              themeRevision={themeRevision}
              onReadingsChange={handleReadingsChange}
            />
            <SchedulerStressCard
              metrics={schedulerMetrics}
              running={stressRunning}
              onRunStressTest={onRunStressTest}
              onResetMetrics={onResetMetrics}
            />
            <ContextPillSelfTestCard
              surface={surface}
              capabilities={capabilities}
              onUpdateModelContext={onUpdateModelContext}
              onClearModelContext={onClearModelContext}
            />
          </div>
        </div>
        <BaselineReportBar report={exportReport} />
      </div>
    );
  }

  if (surface === "inline") {
    return (
      <div
        className={`flex w-full flex-col ${tightInline ? "gap-2" : "gap-4"}`}
        style={{ maxHeight: `${inlineHeightLimit}px` }}
      >
        {errorBanner}

        <div
          role="tablist"
          aria-label={t("diagnostics.tabsAriaLabel")}
          className="grid grid-cols-3 gap-1 rounded-lg border border-line-1 bg-surface-2 p-1"
        >
          {INLINE_TABS.map((tab) => {
            const selected = activeInlineTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`inline-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`inline-tabpanel-${tab.id}`}
                onClick={() => setActiveInlineTab(tab.id)}
                className={`rounded px-2 py-2 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
                  selected
                    ? "border border-accent bg-surface-1 text-accent"
                    : "border border-transparent bg-transparent text-fg-2 hover:bg-surface-3"
                }`}
              >
                {t(tab.labelKey)}
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          id={`inline-tabpanel-${activeInlineTab}`}
          aria-labelledby={`inline-tab-${activeInlineTab}`}
          className="min-w-0"
        >
          {activeInlineTab === "env_caps" ? (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              <EnvInheritanceCard
                diagnostics={diagnostics}
                loading={loading}
                onRefresh={onRefresh}
                compact
              />
              <CapabilitiesMatrixCard
                surface={surface}
                capabilities={capabilities}
                hostContext={hostContext}
                hostContextProbe={diagnostics?.hostContextProbe}
                compact
              />
            </div>
          ) : null}

          {activeInlineTab === "theme_tokens" ? (
            <ThemeTokenSwatchesCard
              theme={hostContext.theme}
              themeRevision={themeRevision}
              onReadingsChange={handleReadingsChange}
              compact
            />
          ) : null}

          {activeInlineTab === "four_lane" ? (
            <div className="flex flex-col gap-2">
              <SchedulerStressCard
                metrics={schedulerMetrics}
                running={stressRunning}
                onRunStressTest={onRunStressTest}
                onResetMetrics={onResetMetrics}
                compact
              />
              <ContextPillSelfTestCard
                surface={surface}
                capabilities={capabilities}
                compact
                onUpdateModelContext={onUpdateModelContext}
                onClearModelContext={onClearModelContext}
              />
            </div>
          ) : null}
        </div>

        <BaselineReportBar report={exportReport} compact />
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-4">
      {errorBanner}
      <EnvInheritanceCard diagnostics={diagnostics} loading={loading} onRefresh={onRefresh} />
      <CapabilitiesMatrixCard
        surface={surface}
        capabilities={capabilities}
        hostContext={hostContext}
        hostContextProbe={diagnostics?.hostContextProbe}
      />
      <ThemeTokenSwatchesCard
        theme={hostContext.theme}
        themeRevision={themeRevision}
        onReadingsChange={handleReadingsChange}
      />
      <SchedulerStressCard
        metrics={schedulerMetrics}
        running={stressRunning}
        onRunStressTest={onRunStressTest}
        onResetMetrics={onResetMetrics}
      />
      <ContextPillSelfTestCard
        surface={surface}
        capabilities={capabilities}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />
      <div className="sticky bottom-0 z-10 bg-surface-1 pt-2">
        <BaselineReportBar report={exportReport} />
      </div>
    </div>
  );
}
