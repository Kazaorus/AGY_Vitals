import { Activity, BarChart3, RefreshCw, Settings, Shield } from "lucide-react";
import {
  type ConversationServiceStatus,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  PLUGIN_DISPLAY_NAME,
  type SurfaceType,
} from "../../shared";
import { resolveSurfaceCapabilities } from "../bridge/capabilities";
import type { ActiveViewMode } from "../bridge/use-mcp-app";
import { useSpinningIcon } from "../hooks/use-spinning-icon";
import { useI18n } from "../i18n/I18nProvider";
import { FsOnlyStatusBadge } from "./FsOnlyStatusBadge";
import { VitalsLogo } from "./VitalsLogo";

export interface SurfaceHeaderProps {
  surface: SurfaceType;
  theme: HostContextSnapshot["theme"];
  activeView?: ActiveViewMode;
  diagnosticsExpanded?: boolean;
  loading?: boolean;
  onRefresh: () => void;
  onToggleInsights?: () => void;
  onToggleRules?: () => void;
  onToggleSettings?: () => void;
  onToggleDiagnostics: () => void;
  capabilities?: HostCapabilitiesSnapshot;
  conversationStatus?: ConversationServiceStatus;
  retryingConversation?: boolean;
  onRetryConversation?: () => void;
  refreshLabel?: string;
}

const DEFAULT_HEADER_CAPABILITIES: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: false,
  updateModelContext: false,
  openLinks: false,
  toggleAuxPane: "unprobed",
};

/**
 * 48px sticky compact header displaying brand lockup, active surface capsule,
 * optional FS-Only degradation badge, live host theme badge, and mutually exclusive
 * Tasks / Insights / Settings / Host Diagnostics action buttons.
 */
export function SurfaceHeader({
  surface,
  theme,
  activeView,
  diagnosticsExpanded = false,
  loading = false,
  onRefresh,
  onToggleInsights,
  onToggleRules,
  onToggleSettings,
  onToggleDiagnostics,
  capabilities,
  conversationStatus,
  retryingConversation = false,
  onRetryConversation,
  refreshLabel,
}: SurfaceHeaderProps) {
  const { t } = useI18n();
  const subtitle = t(`surface.${surface}`);
  const themeLabel =
    theme === "dark"
      ? t("header.theme.dark")
      : theme === "light"
        ? t("header.theme.light")
        : t("header.theme.auto");
  const effectiveView: ActiveViewMode =
    activeView ?? (diagnosticsExpanded ? "diagnostics" : "tasks");
  const effectiveRefreshLabel = refreshLabel ?? t("header.refreshDiagnostics");
  const toggleInsightsLabel = t("header.toggleInsights");
  const toggleRulesLabel = t("header.toggleRules");
  const openSettingsLabel = t("header.openSettings");
  const toggleDiagnosticsLabel = t("header.toggleDiagnostics");
  const surfaceCaps = resolveSurfaceCapabilities(
    capabilities ?? DEFAULT_HEADER_CAPABILITIES,
    surface,
  );
  const showRulesButton = surface !== "inline" && Boolean(onToggleRules);
  const showSettingsButton = surfaceCaps.supportsSettings && Boolean(onToggleSettings);
  const { spinning: refreshSpinning, onAnimationIteration: handleRefreshAnimationIteration } =
    useSpinningIcon(loading);

  return (
    <header className="sticky top-0 z-10 flex h-12 w-full min-w-0 items-center justify-between gap-2 border-b border-line-1 bg-surface-1 px-3">
      <div
        className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden"
        title={`${PLUGIN_DISPLAY_NAME} · ${subtitle}`}
      >
        <VitalsLogo size={24} className="shrink-0" />
        <span className="hidden shrink-0 whitespace-nowrap text-lg font-semibold leading-tight text-fg-1 min-[400px]:inline">
          {PLUGIN_DISPLAY_NAME}
        </span>
        <span className="hidden shrink-0 whitespace-nowrap rounded border border-accent px-2 py-1 text-xs font-semibold leading-none text-accent min-[500px]:inline-flex">
          {subtitle}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {conversationStatus ? (
          <FsOnlyStatusBadge
            status={conversationStatus}
            retrying={retryingConversation}
            onRetry={onRetryConversation}
          />
        ) : null}

        {surface !== "inline" ? (
          <span className="hidden shrink-0 whitespace-nowrap rounded border border-line-1 bg-surface-2 px-2 py-1 text-xs font-semibold leading-none text-fg-2 min-[660px]:inline-flex">
            {themeLabel}
          </span>
        ) : null}

        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshSpinning}
          aria-label={effectiveRefreshLabel}
          title={effectiveRefreshLabel}
          className="flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-2 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1 disabled:opacity-50"
        >
          <RefreshCw
            size={16}
            className={refreshSpinning ? "vitals-spin" : undefined}
            onAnimationIteration={handleRefreshAnimationIteration}
            aria-hidden="true"
          />
        </button>

        {onToggleInsights ? (
          <button
            type="button"
            onClick={onToggleInsights}
            aria-label={toggleInsightsLabel}
            title={toggleInsightsLabel}
            aria-pressed={effectiveView === "insights"}
            className={
              effectiveView === "insights"
                ? "flex h-8 w-8 items-center justify-center rounded border border-accent bg-surface-2 text-accent transition-colors hover:bg-surface-3"
                : "flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-2 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            }
          >
            <BarChart3 size={16} aria-hidden="true" />
          </button>
        ) : null}

        {showRulesButton ? (
          <button
            type="button"
            onClick={onToggleRules}
            aria-label={toggleRulesLabel}
            title={toggleRulesLabel}
            aria-pressed={effectiveView === "rules"}
            className={
              effectiveView === "rules"
                ? "flex h-8 w-8 items-center justify-center rounded border border-accent bg-surface-2 text-accent transition-colors hover:bg-surface-3"
                : "flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-2 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            }
          >
            <Shield size={16} aria-hidden="true" />
          </button>
        ) : null}

        {showSettingsButton ? (
          <button
            type="button"
            onClick={onToggleSettings}
            aria-label={openSettingsLabel}
            title={openSettingsLabel}
            aria-pressed={effectiveView === "settings"}
            className={
              effectiveView === "settings"
                ? "flex h-8 w-8 items-center justify-center rounded border border-accent bg-surface-2 text-accent transition-colors hover:bg-surface-3"
                : "flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-2 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            }
          >
            <Settings size={16} aria-hidden="true" />
          </button>
        ) : null}

        <button
          type="button"
          onClick={onToggleDiagnostics}
          aria-label={toggleDiagnosticsLabel}
          title={toggleDiagnosticsLabel}
          aria-pressed={effectiveView === "diagnostics"}
          className={
            effectiveView === "diagnostics"
              ? "flex h-8 w-8 items-center justify-center rounded border border-accent bg-surface-2 text-accent transition-colors hover:bg-surface-3"
              : "flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-2 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
          }
        >
          <Activity size={16} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
