import { Activity, RefreshCw, Settings } from "lucide-react";
import {
  type ConversationServiceStatus,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  PLUGIN_DISPLAY_NAME,
  SURFACE_SUBTITLES,
  type SurfaceType,
} from "../../shared";
import { resolveSurfaceCapabilities } from "../bridge/capabilities";
import type { ActiveViewMode } from "../bridge/use-mcp-app";
import { useSpinningIcon } from "../hooks/use-spinning-icon";
import { FsOnlyStatusBadge } from "./FsOnlyStatusBadge";
import { VitalsLogo } from "./VitalsLogo";

export interface SurfaceHeaderProps {
  surface: SurfaceType;
  theme: HostContextSnapshot["theme"];
  activeView?: ActiveViewMode;
  diagnosticsExpanded?: boolean;
  loading?: boolean;
  onRefresh: () => void;
  onToggleSettings?: () => void;
  onToggleDiagnostics: () => void;
  capabilities?: HostCapabilitiesSnapshot;
  conversationStatus?: ConversationServiceStatus;
  retryingConversation?: boolean;
  onRetryConversation?: () => void;
  refreshLabel?: string;
}

function formatThemeLabel(theme: HostContextSnapshot["theme"]): string {
  if (theme === "dark") {
    return "Dark";
  }
  if (theme === "light") {
    return "Light";
  }
  return "Auto";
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
 * Tasks / Settings / Host Diagnostics action buttons.
 */
export function SurfaceHeader({
  surface,
  theme,
  activeView,
  diagnosticsExpanded = false,
  loading = false,
  onRefresh,
  onToggleSettings,
  onToggleDiagnostics,
  capabilities,
  conversationStatus,
  retryingConversation = false,
  onRetryConversation,
  refreshLabel,
}: SurfaceHeaderProps) {
  const subtitle = SURFACE_SUBTITLES[surface];
  const themeLabel = formatThemeLabel(theme);
  const effectiveView: ActiveViewMode =
    activeView ?? (diagnosticsExpanded ? "diagnostics" : "tasks");
  const effectiveRefreshLabel = refreshLabel ?? "Refresh Host Snapshot";
  const surfaceCaps = resolveSurfaceCapabilities(
    capabilities ?? DEFAULT_HEADER_CAPABILITIES,
    surface,
  );
  const showSettingsButton = surfaceCaps.supportsSettings && Boolean(onToggleSettings);
  const { spinning: refreshSpinning, onAnimationIteration: handleRefreshAnimationIteration } =
    useSpinningIcon(loading);

  return (
    <header className="sticky top-0 z-10 flex h-12 w-full items-center justify-between gap-2 border-b border-line-1 bg-surface-1 px-4">
      <div className="flex min-w-0 items-center gap-2">
        <VitalsLogo size={24} className="shrink-0" />
        <span className="shrink-0 whitespace-nowrap text-lg font-semibold leading-tight text-fg-1">
          {PLUGIN_DISPLAY_NAME}
        </span>
        <span className="shrink-0 whitespace-nowrap rounded border border-accent px-2 py-1 text-xs font-semibold leading-none text-accent">
          {subtitle}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {conversationStatus ? (
          <FsOnlyStatusBadge
            status={conversationStatus}
            retrying={retryingConversation}
            onRetry={onRetryConversation}
          />
        ) : null}

        {surface !== "inline" ? (
          <span className="hidden whitespace-nowrap rounded border border-line-1 bg-surface-2 px-2 py-1 text-xs font-semibold leading-none text-fg-2 min-[360px]:inline-flex">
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

        {showSettingsButton ? (
          <button
            type="button"
            onClick={onToggleSettings}
            aria-label="Open Settings"
            title="Open Settings"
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
          aria-label="Toggle Host Diagnostics"
          title="Toggle Host Diagnostics"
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
