import {
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  ShieldAlert,
  ShieldPlus,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  ANALYTICS_SCOPES,
  ANALYTICS_TIME_WINDOWS,
  ANALYTICS_TOP_LIMIT_DEFAULT,
  ANALYTICS_TOP_LIMIT_INLINE,
  type AnalyticsClearResult,
  type AnalyticsQueryResult,
  type AnalyticsScope,
  type AnalyticsTimeWindow,
  formatAnalyticsJson,
  formatAnalyticsMarkdown,
  type HangPatternProfileEntry,
  type HealthRootCause,
  RESCUE_AUDIT_FILENAME,
  type SurfaceType,
} from "../../shared";
import type { I18nKey } from "../../shared/i18n";
import { copyTextWithFallback } from "../bridge/clipboard";
import type { AnalyticsErrorOperation } from "../bridge/use-mcp-app";
import { useSpinningIcon } from "../hooks/use-spinning-icon";
import { useI18n } from "../i18n/I18nProvider";
import { formatQuietDuration, formatRootCausePhrase } from "./TaskCapsuleRow";

export interface InsightsViewProps {
  surface: SurfaceType;
  analytics: AnalyticsQueryResult | null;
  timeWindow: AnalyticsTimeWindow;
  scope: AnalyticsScope;
  loading: boolean;
  refreshing?: boolean;
  clearing?: boolean;
  errorCode: string | null;
  errorOperation?: AnalyticsErrorOperation | null;
  onTimeWindowChange: (next: AnalyticsTimeWindow) => void;
  onScopeChange: (next: AnalyticsScope) => void;
  onRefresh: () => void;
  onClearAnalytics: () => Promise<AnalyticsClearResult | null>;
  onDraftRule?: (pattern: HangPatternProfileEntry) => void;
}

const TIME_WINDOW_KEYS: Record<AnalyticsTimeWindow, I18nKey> = {
  "7d": "insights.window.7d",
  "30d": "insights.window.30d",
  all: "insights.window.all",
};

const SCOPE_KEYS: Record<AnalyticsScope, I18nKey> = {
  current: "insights.scope.current",
  all: "insights.scope.all",
};

function resolveRootCauseBarClass(rootCause: HealthRootCause): string {
  if (rootCause === "GRANDCHILD_HANDLE_LEAK" || rootCause === "PROCESS_EXITED_STALE_STATE") {
    return "bg-status-err";
  }
  if (rootCause === "APPROVAL_GATE" || rootCause === "STDIN_BLOCKED") {
    return "bg-status-warn";
  }
  return "bg-status-info";
}

function formatPercentage(ratio: number | null, fallbackText: string): string {
  if (ratio === null || !Number.isFinite(ratio)) {
    return fallbackText;
  }
  return `${(ratio * 100).toFixed(1)}%`;
}

/**
 * Multi-surface optical Reliability Insights & Hang Pattern Profiling view (D-02, D-03, D-08..D-12).
 * Uses pure CSS/Tailwind host-variable styling with zero external chart libraries or browser storage.
 */
export function InsightsView({
  surface,
  analytics,
  timeWindow,
  scope,
  loading,
  refreshing = false,
  clearing = false,
  errorCode,
  errorOperation = null,
  onTimeWindowChange,
  onScopeChange,
  onRefresh,
  onClearAnalytics,
  onDraftRule,
}: InsightsViewProps) {
  const { t } = useI18n();
  const effectiveScope: AnalyticsScope = surface === "global" ? "all" : scope;
  const topLimit = surface === "inline" ? ANALYTICS_TOP_LIMIT_INLINE : ANALYTICS_TOP_LIMIT_DEFAULT;
  const canClear = surface !== "inline";

  const [expandedFingerprints, setExpandedFingerprints] = useState<Set<string>>(() => new Set());
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearReceipt, setClearReceipt] = useState<AnalyticsClearResult | null>(null);
  const [copiedFormat, setCopiedFormat] = useState<"markdown" | "json" | null>(null);
  const [clipboardFallbackText, setClipboardFallbackText] = useState<string | null>(null);
  const [localErrorOperation, setLocalErrorOperation] = useState<AnalyticsErrorOperation | null>(
    null,
  );
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { spinning: refreshSpinning, onAnimationIteration: handleRefreshAnimationIteration } =
    useSpinningIcon(refreshing);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!canClear && clearConfirmOpen) {
      setClearConfirmOpen(false);
    }
  }, [canClear, clearConfirmOpen]);

  function togglePattern(fingerprint: string) {
    setExpandedFingerprints((prev) => {
      const next = new Set(prev);
      if (next.has(fingerprint)) {
        next.delete(fingerprint);
      } else {
        next.add(fingerprint);
      }
      return next;
    });
  }

  async function handleCopyExport(format: "markdown" | "json") {
    if (!analytics) {
      return;
    }
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    const payload =
      format === "markdown" ? formatAnalyticsMarkdown(analytics) : formatAnalyticsJson(analytics);
    const result = await copyTextWithFallback(payload);
    if (result.ok) {
      setClipboardFallbackText(null);
      setCopiedFormat(format);
      copyTimerRef.current = setTimeout(() => {
        setCopiedFormat(null);
        copyTimerRef.current = null;
      }, 2000);
    } else {
      setCopiedFormat(null);
      setClipboardFallbackText(result.fallbackText ?? payload);
    }
  }

  async function handleConfirmClear() {
    if (!canClear || clearing) {
      return;
    }
    setLocalErrorOperation("clear");
    const result = await onClearAnalytics();
    if (result?.ok) {
      setLocalErrorOperation(null);
      setClearConfirmOpen(false);
      setExpandedFingerprints(new Set());
      setClearReceipt(result);
    }
  }

  function handleFetchRefresh() {
    setLocalErrorOperation("fetch");
    onRefresh();
  }

  function handleTimeWindowSelect(next: AnalyticsTimeWindow) {
    setLocalErrorOperation("fetch");
    onTimeWindowChange(next);
  }

  function handleScopeSelect(next: AnalyticsScope) {
    setLocalErrorOperation("fetch");
    onScopeChange(next);
  }

  const effectiveErrorOperation: AnalyticsErrorOperation =
    errorOperation ?? localErrorOperation ?? "fetch";

  const kpi = analytics?.kpi ?? null;
  const visiblePatterns = analytics ? analytics.topHangPatterns.slice(0, topLimit) : [];
  const rootCauseItems = analytics?.rootCauseDistribution ?? [];
  const showEmptyCurrentGuidance =
    analytics !== null && effectiveScope === "current" && analytics.totalLedgerEntries === 0;
  const isGlobal = surface === "global";

  return (
    <section
      aria-label={t("insights.title")}
      data-surface={surface}
      data-scope={effectiveScope}
      className="flex w-full min-w-0 flex-col gap-4"
    >
      {/* Top header & controls card */}
      <div className="flex flex-col gap-3 rounded-lg border border-line-1 bg-surface-2 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <BarChart3 size={16} className="shrink-0 text-accent" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-fg-1">{t("insights.title")}</h2>
              <p className="text-xs font-normal text-fg-2">{t("insights.subtitle")}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!analytics || loading}
              onClick={() => {
                void handleCopyExport("markdown");
              }}
              className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              {copiedFormat === "markdown" ? (
                <Check size={14} className="text-status-ok" aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              <span>
                {copiedFormat === "markdown"
                  ? t("insights.actions.copied")
                  : t("insights.actions.copyMarkdown")}
              </span>
            </button>

            <button
              type="button"
              disabled={!analytics || loading}
              onClick={() => {
                void handleCopyExport("json");
              }}
              className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              {copiedFormat === "json" ? (
                <Check size={14} className="text-status-ok" aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              <span>
                {copiedFormat === "json"
                  ? t("insights.actions.copied")
                  : t("insights.actions.copyJson")}
              </span>
            </button>

            {canClear ? (
              <button
                type="button"
                disabled={clearing || loading}
                onClick={() => {
                  setClearReceipt(null);
                  setClearConfirmOpen((prev) => !prev);
                }}
                aria-expanded={clearConfirmOpen}
                className="inline-flex h-8 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-3 text-xs font-normal text-status-err transition-colors hover:bg-status-err-bg disabled:opacity-50"
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>{t("insights.actions.clearHistory")}</span>
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <fieldset
            aria-label={t("insights.timeWindowLabel")}
            className="m-0 inline-flex items-center gap-1 rounded border border-line-1 bg-surface-1 p-1"
          >
            {ANALYTICS_TIME_WINDOWS.map((windowOpt) => {
              const selected = timeWindow === windowOpt;
              return (
                <button
                  key={windowOpt}
                  type="button"
                  aria-pressed={selected}
                  disabled={loading && analytics === null}
                  onClick={() => handleTimeWindowSelect(windowOpt)}
                  className={`rounded px-2 py-1 text-xs font-semibold transition-colors ${
                    selected
                      ? "border border-accent bg-surface-2 text-accent"
                      : "border border-transparent text-fg-2 hover:bg-surface-3 hover:text-fg-1"
                  }`}
                >
                  {t(TIME_WINDOW_KEYS[windowOpt])}
                </button>
              );
            })}
          </fieldset>

          {surface !== "global" ? (
            <fieldset
              aria-label={t("insights.scopeLabel")}
              className="m-0 inline-flex items-center gap-1 rounded border border-line-1 bg-surface-1 p-1"
            >
              {ANALYTICS_SCOPES.map((scopeOpt) => {
                const selected = effectiveScope === scopeOpt;
                return (
                  <button
                    key={scopeOpt}
                    type="button"
                    aria-pressed={selected}
                    disabled={loading && analytics === null}
                    onClick={() => handleScopeSelect(scopeOpt)}
                    className={`rounded px-2 py-1 text-xs font-semibold transition-colors ${
                      selected
                        ? "border border-accent bg-surface-2 text-accent"
                        : "border border-transparent text-fg-2 hover:bg-surface-3 hover:text-fg-1"
                    }`}
                  >
                    {t(SCOPE_KEYS[scopeOpt])}
                  </button>
                );
              })}
            </fieldset>
          ) : null}
        </div>
      </div>

      {/* In-place red destructive clear confirmation bar (never rendered on inline) */}
      {canClear && clearConfirmOpen ? (
        <section
          data-testid="insights-clear-confirm-bar"
          aria-label={t("insights.clearConfirm.ariaLabel")}
          className="flex flex-col gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4"
        >
          <div className="flex items-center gap-2">
            <ShieldAlert size={16} className="shrink-0 text-status-err" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-status-err">
              {t("insights.clearConfirm.title")}
            </h3>
          </div>
          <p className="text-xs font-normal text-fg-1">
            {t("insights.clearConfirm.body", { auditFile: RESCUE_AUDIT_FILENAME })}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={clearing}
              onClick={() => setClearConfirmOpen(false)}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              {t("insights.clearConfirm.cancel")}
            </button>
            <button
              type="button"
              disabled={clearing}
              onClick={() => {
                void handleConfirmClear();
              }}
              className="inline-flex h-8 items-center rounded bg-status-err px-4 text-xs font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {clearing ? t("insights.clearConfirm.clearing") : t("insights.clearConfirm.confirm")}
            </button>
          </div>
        </section>
      ) : null}

      {/* Clear success receipt */}
      {clearReceipt ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="insights-clear-receipt"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-ok-border bg-status-ok-bg p-3 text-xs font-normal text-status-ok"
        >
          <div className="flex items-center gap-2">
            <Check size={14} className="shrink-0" aria-hidden="true" />
            <span>
              {t("insights.clearReceipt.success", {
                tasks: clearReceipt.clearedTaskRecords,
                blocks: clearReceipt.clearedGovernanceRecords,
              })}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setClearReceipt(null)}
            className="rounded border border-status-ok-border bg-surface-1 px-2 py-1 text-xs font-normal text-fg-1 hover:bg-surface-3"
          >
            {t("insights.clearReceipt.dismiss")}
          </button>
        </div>
      ) : null}

      {/* Clipboard sandbox fallback textarea */}
      {clipboardFallbackText !== null ? (
        <div
          role="alert"
          data-testid="insights-clipboard-fallback"
          className="flex flex-col gap-2 rounded-lg border border-status-warn-border bg-status-warn-bg p-3 text-xs font-normal text-fg-1"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-status-warn">{t("insights.clipboardFallback.message")}</span>
            <button
              type="button"
              onClick={() => setClipboardFallbackText(null)}
              className="shrink-0 rounded border border-line-1 bg-surface-1 px-2 py-1 text-xs font-normal text-fg-1 hover:bg-surface-3"
            >
              {t("insights.clipboardFallback.dismiss")}
            </button>
          </div>
          <textarea
            readOnly
            aria-label={t("insights.clipboardFallback.label")}
            value={clipboardFallbackText}
            onFocus={(event) => event.currentTarget.select()}
            rows={5}
            className="w-full max-h-40 overflow-auto rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
          />
        </div>
      ) : null}

      {/* Error alert banner */}
      {errorCode ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4 text-xs font-normal text-status-err"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle size={16} className="shrink-0 text-status-err" aria-hidden="true" />
            <span className="min-w-0">
              {t(
                effectiveErrorOperation === "clear"
                  ? "insights.error.clearFailed"
                  : "insights.error.fetchFailed",
                { errorCode },
              )}
            </span>
          </div>
          <button
            type="button"
            disabled={refreshSpinning}
            onClick={handleFetchRefresh}
            className="inline-flex h-8 shrink-0 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-3 text-xs font-normal text-fg-1 hover:bg-surface-3 disabled:opacity-50"
          >
            <RefreshCw
              size={14}
              className={refreshSpinning ? "vitals-spin" : undefined}
              onAnimationIteration={handleRefreshAnimationIteration}
              aria-hidden="true"
            />
            <span>{t("insights.actions.refresh")}</span>
          </button>
        </div>
      ) : null}

      {/* Initial loading skeleton */}
      {loading && analytics === null ? (
        <div
          aria-busy="true"
          data-testid="insights-loading-skeleton"
          className="flex items-center justify-center rounded-lg border border-line-1 bg-surface-2 p-6 text-xs font-normal text-fg-2"
        >
          {t("insights.loading")}
        </div>
      ) : null}

      {/* Current-session empty-state guidance with one-click switch to All Sessions */}
      {showEmptyCurrentGuidance ? (
        <div
          data-testid="insights-empty-current"
          className="flex flex-col items-start gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
        >
          <h3 className="text-sm font-semibold text-fg-1">{t("insights.emptyCurrent.title")}</h3>
          <p className="text-xs font-normal text-fg-2">{t("insights.emptyCurrent.body")}</p>
          <button
            type="button"
            onClick={() => handleScopeSelect("all")}
            className="inline-flex h-8 items-center rounded border border-accent bg-surface-1 px-3 text-xs font-semibold text-accent transition-colors hover:bg-surface-3"
          >
            {t("insights.emptyCurrent.switchToAll")}
          </button>
        </div>
      ) : null}

      {/* 4 Optical KPI Capsules */}
      {kpi ? (
        <section
          aria-label={t("insights.kpi.ariaLabel")}
          data-testid="insights-kpi-grid"
          className={
            isGlobal
              ? "grid grid-cols-1 gap-4 md:grid-cols-2"
              : surface === "inline"
                ? "grid grid-cols-2 gap-2"
                : "grid grid-cols-1 gap-2"
          }
        >
          <div className="flex flex-col gap-1 rounded-lg border border-line-1 bg-surface-2 p-3">
            <span className="text-xs font-normal text-fg-2">{t("insights.kpi.successRate")}</span>
            <span className="font-mono text-lg font-semibold text-status-ok">
              {formatPercentage(kpi.successRate, t("insights.kpi.noData"))}
            </span>
            <span className="font-mono text-xs font-normal text-fg-3">
              {t("insights.kpi.successRateSub", {
                done: kpi.doneCount,
                terminal: kpi.terminalTasks,
              })}
            </span>
          </div>

          <div className="flex flex-col gap-1 rounded-lg border border-line-1 bg-surface-2 p-3">
            <span className="text-xs font-normal text-fg-2">{t("insights.kpi.deadlockRate")}</span>
            <span
              className={`font-mono text-lg font-semibold ${
                kpi.deadlockOrZombieCount > 0 ? "text-status-err" : "text-fg-1"
              }`}
            >
              {formatPercentage(kpi.deadlockOrZombieRate, t("insights.kpi.noData"))}
            </span>
            <span className="font-mono text-xs font-normal text-fg-3">
              {t("insights.kpi.deadlockRateSub", {
                affected: kpi.deadlockOrZombieCount,
                total: kpi.totalTasks,
              })}
            </span>
          </div>

          <div className="flex flex-col gap-1 rounded-lg border border-line-1 bg-surface-2 p-3">
            <span className="text-xs font-normal text-fg-2">{t("insights.kpi.avgQuiet")}</span>
            <span className="font-mono text-lg font-semibold text-status-info">
              {kpi.avgQuietDurationMs !== null
                ? formatQuietDuration(kpi.avgQuietDurationMs, t)
                : t("insights.kpi.noData")}
            </span>
            <span className="font-mono text-xs font-normal text-fg-3">
              {t("insights.kpi.avgQuietSub", { total: kpi.totalTasks })}
            </span>
          </div>

          <div className="flex flex-col gap-1 rounded-lg border border-line-1 bg-surface-2 p-3">
            <span className="text-xs font-normal text-fg-2">
              {t("insights.kpi.governanceBlocks")}
            </span>
            <span
              className={`font-mono text-lg font-semibold ${
                kpi.denyCount + kpi.overwriteCount > 0 ? "text-status-warn" : "text-fg-1"
              }`}
            >
              {kpi.denyCount + kpi.overwriteCount}
            </span>
            <span className="font-mono text-xs font-normal text-fg-3">
              {t("insights.kpi.governanceBlocksSub", {
                deny: kpi.denyCount,
                overwrite: kpi.overwriteCount,
                warn: kpi.warnCount,
                rescued: kpi.rescueSuccessCount,
              })}
            </span>
          </div>
        </section>
      ) : null}

      {/* Root Cause Distribution & Top Hang Patterns (2-col on global, single-col on aux_pane & inline) */}
      {analytics ? (
        <div
          data-testid="insights-detail-layout"
          className={isGlobal ? "grid grid-cols-1 gap-4 md:grid-cols-2" : "flex flex-col gap-3"}
        >
          {/* Root Cause Distribution */}
          <section
            aria-label={t("insights.rootCauses.title")}
            className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-1 bg-surface-2 p-4"
          >
            <h3 className="text-sm font-semibold text-fg-1">{t("insights.rootCauses.title")}</h3>
            {rootCauseItems.length === 0 ? (
              <p className="text-xs font-normal text-fg-3">{t("insights.rootCauses.empty")}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {rootCauseItems.map((item) => {
                  const label =
                    formatRootCausePhrase(item.rootCause, item.rootCause, t) ?? item.rootCause;
                  const barTone = resolveRootCauseBarClass(item.rootCause);
                  const widthPercent = Math.max(4, Math.min(100, item.percentage));
                  return (
                    <li key={item.rootCause} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-2 text-xs font-normal">
                        <span className="min-w-0 truncate text-fg-1" title={label}>
                          {label}
                        </span>
                        <span className="shrink-0 font-mono text-fg-2">
                          {t("insights.rootCauses.countPercent", {
                            count: item.count,
                            percent: item.percentage.toFixed(1),
                          })}
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-surface-3">
                        <div
                          className={`h-full rounded-full ${barTone}`}
                          style={{ width: `${widthPercent}%` }}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Top Hang & Governance Patterns */}
          <section
            aria-label={t("insights.patterns.title")}
            className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-1 bg-surface-2 p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-fg-1">{t("insights.patterns.title")}</h3>
              <span className="shrink-0 rounded border border-line-1 bg-surface-1 px-2 py-0.5 font-mono text-xs font-semibold text-fg-2">
                {t("insights.patterns.topBadge", { limit: topLimit })}
              </span>
            </div>

            {visiblePatterns.length === 0 ? (
              <p className="text-xs font-normal text-fg-3">{t("insights.patterns.empty")}</p>
            ) : (
              <div className="flex flex-col gap-2">
                {visiblePatterns.map((pattern) => {
                  const expanded = expandedFingerprints.has(pattern.fingerprint);
                  const warnCount = pattern.warnCount ?? 0;
                  const warnRuleSet = new Set(pattern.warnRuleIds ?? []);
                  const matchedSet = new Set(pattern.matchedRuleIds);
                  const displayRuleIds = [
                    ...pattern.matchedRuleIds,
                    ...(pattern.warnRuleIds ?? []).filter((id) => !matchedSet.has(id)),
                  ];
                  const dominantCausePhrase = pattern.dominantRootCause
                    ? (formatRootCausePhrase(
                        pattern.dominantRootCause,
                        pattern.dominantRootCause,
                        t,
                      ) ?? pattern.dominantRootCause)
                    : null;

                  return (
                    <div
                      key={pattern.fingerprint}
                      data-testid="insights-pattern-row"
                      className="flex w-full min-w-0 flex-col gap-2 rounded-lg border border-line-1 bg-surface-1 px-3 py-2"
                    >
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => togglePattern(pattern.fingerprint)}
                        className="flex w-full min-w-0 flex-col gap-1 text-left"
                      >
                        <div className="flex w-full min-w-0 items-center justify-between gap-2">
                          <span
                            className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-fg-1"
                            title={pattern.fingerprint}
                          >
                            {pattern.fingerprint}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {warnCount > 0 ? (
                              <span
                                data-testid="insights-pattern-warn-badge"
                                className="rounded border border-status-info-border bg-status-info-bg px-2 py-0.5 font-mono text-xs font-semibold text-status-info"
                              >
                                {t("insights.patterns.warnBadge", { count: warnCount })}
                              </span>
                            ) : null}
                            <span className="rounded border border-line-1 bg-surface-2 px-2 py-0.5 font-mono text-xs font-semibold text-fg-1">
                              {t("insights.patterns.hits", { count: pattern.totalHits })}
                            </span>
                            {expanded ? (
                              <ChevronDown size={14} className="text-fg-2" aria-hidden="true" />
                            ) : (
                              <ChevronRight size={14} className="text-fg-2" aria-hidden="true" />
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 font-mono text-xs font-normal text-fg-2">
                          <span>
                            {t("insights.patterns.metric.deadlocks")}: {pattern.deadlockCount}
                          </span>
                          <span>·</span>
                          <span>
                            {t("insights.patterns.metric.zombies")}: {pattern.zombieCount}
                          </span>
                          <span>·</span>
                          <span>
                            {t("insights.patterns.metric.blocks")}: {pattern.blockCount}
                          </span>
                          <span>·</span>
                          <span>
                            {t("insights.patterns.metric.rescues")}: {pattern.rescueCount}
                          </span>
                        </div>
                      </button>

                      {expanded ? (
                        <div
                          data-testid="insights-pattern-details"
                          className="flex flex-col gap-2 border-t border-line-1 pt-2 text-xs font-normal text-fg-2"
                        >
                          <div className="flex flex-col gap-1">
                            <span className="font-semibold text-fg-2">
                              {t("insights.patterns.detail.sampleCommand")}
                            </span>
                            <code className="break-all rounded border border-line-1 bg-surface-2 p-2 font-mono text-xs font-normal text-fg-1">
                              {pattern.sampleCommandRedacted ||
                                t("insights.patterns.detail.noSample")}
                            </code>
                          </div>

                          {dominantCausePhrase ? (
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-semibold text-fg-2">
                                {t("insights.patterns.detail.dominantRootCause")}:
                              </span>
                              <span className="text-fg-1">{dominantCausePhrase}</span>
                            </div>
                          ) : null}

                          {displayRuleIds.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="font-semibold text-fg-2">
                                {t("insights.patterns.detail.matchedRules")}:
                              </span>
                              {displayRuleIds.map((ruleId) => {
                                const isWarnRule = warnRuleSet.has(ruleId);
                                return (
                                  <span
                                    key={ruleId}
                                    data-rule-severity={isWarnRule ? "warn" : "block"}
                                    title={
                                      isWarnRule
                                        ? t("insights.patterns.detail.warnRuleBadge")
                                        : undefined
                                    }
                                    className={
                                      isWarnRule
                                        ? "rounded border border-status-info-border bg-status-info-bg px-2 py-0.5 font-mono text-xs font-normal text-status-info"
                                        : "rounded border border-status-warn-border bg-status-warn-bg px-2 py-0.5 font-mono text-xs font-normal text-status-warn"
                                    }
                                  >
                                    {ruleId}
                                  </span>
                                );
                              })}
                            </div>
                          ) : null}

                          {surface !== "inline" && onDraftRule ? (
                            <div className="flex justify-end pt-1">
                              <button
                                type="button"
                                onClick={() => onDraftRule(pattern)}
                                className="inline-flex h-8 items-center gap-2 rounded border border-accent bg-surface-2 px-3 text-xs font-semibold text-accent transition-colors hover:bg-surface-3"
                              >
                                <ShieldPlus size={14} aria-hidden="true" />
                                <span>{t("insights.patterns.actions.draftRule")}</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      ) : null}
    </section>
  );
}
