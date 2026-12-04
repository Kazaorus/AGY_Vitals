import { Eye, EyeOff, Paperclip, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import type { ContextAttachmentGranularity } from "../../shared";
import { useI18n } from "../i18n/I18nProvider";

export type AttachedContextTargetKind = "task" | "session_alerts";

export interface AttachedContextPillState {
  targetKind: AttachedContextTargetKind;
  taskId?: string;
  label: string;
  alertCount?: number;
  granularity: ContextAttachmentGranularity;
  text: string;
  bytes: number;
  fingerprint: string;
  hostConversationId?: string;
}

export interface AttachedContextPillBarProps {
  pill: AttachedContextPillState;
  isStale: boolean;
  busy?: boolean;
  onChangeGranularity: (granularity: ContextAttachmentGranularity) => void;
  onRefresh: () => void;
  onClear: () => void;
}

/**
 * Compact workspace-top status bar for the currently attached model context pill (D-05, D-09).
 * Provides one-off granularity override toggles, stale-snapshot badge, Refresh, collapsible
 * monospaced redacted preview, and Clear.
 */
export function AttachedContextPillBar({
  pill,
  isStale,
  busy = false,
  onChangeGranularity,
  onRefresh,
  onClear,
}: AttachedContextPillBarProps) {
  const { t } = useI18n();
  const [previewOpen, setPreviewOpen] = useState(false);

  const targetSummary =
    pill.targetKind === "session_alerts"
      ? t("contextPill.sessionAlertsLabel", { count: pill.alertCount ?? 0 })
      : t("contextPill.singleTaskLabel", { task: pill.label });

  return (
    <section
      aria-label={t("contextPill.barAriaLabel")}
      data-testid="attached-context-pill-bar"
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-status-info-border border-l-[3px] border-l-status-info bg-status-info-bg px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Paperclip size={16} className="shrink-0 text-status-info" aria-hidden="true" />
          <span
            role="status"
            aria-live="polite"
            className="min-w-0 truncate text-xs font-semibold text-fg-1"
            title={targetSummary}
          >
            {targetSummary}
          </span>
          {isStale ? (
            <span
              data-testid="context-pill-stale-badge"
              className="shrink-0 whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-2 py-0.5 text-xs font-semibold leading-none text-status-warn"
            >
              {t("contextPill.staleBadge")}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <fieldset
            aria-label={t("contextPill.granularityGroupLabel")}
            className="m-0 flex shrink-0 items-center gap-1 border-0 p-0"
          >
            <button
              type="button"
              disabled={busy}
              aria-pressed={pill.granularity === "compact"}
              onClick={() => {
                if (pill.granularity !== "compact") {
                  onChangeGranularity("compact");
                }
              }}
              className={`h-7 whitespace-nowrap rounded border px-2 text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
                pill.granularity === "compact"
                  ? "border-accent bg-surface-1 text-accent"
                  : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
              }`}
            >
              {t("contextPill.granularity.compact")}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-pressed={pill.granularity === "with_log_tail"}
              onClick={() => {
                if (pill.granularity !== "with_log_tail") {
                  onChangeGranularity("with_log_tail");
                }
              }}
              className={`h-7 whitespace-nowrap rounded border px-2 text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
                pill.granularity === "with_log_tail"
                  ? "border-accent bg-surface-1 text-accent"
                  : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
              }`}
            >
              {t("contextPill.granularity.withLogTail")}
            </button>
          </fieldset>

          <span
            data-testid="context-pill-bytes"
            className="shrink-0 whitespace-nowrap rounded border border-line-1 bg-surface-1 px-2 py-1 font-mono text-xs font-semibold leading-none text-fg-2"
          >
            {t("contextPill.bytes", { bytes: pill.bytes })}
          </span>

          <button
            type="button"
            disabled={busy}
            onClick={onRefresh}
            aria-label={t("contextPill.refresh")}
            title={t("contextPill.refresh")}
            data-stale={isStale ? "true" : undefined}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded border px-2 text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
              isStale
                ? "border-status-warn-border bg-status-warn-bg text-status-warn hover:bg-surface-1"
                : "border-line-1 bg-surface-1 text-fg-1 hover:bg-surface-3"
            }`}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t("contextPill.refresh")}</span>
          </button>

          <button
            type="button"
            aria-expanded={previewOpen}
            onClick={() => setPreviewOpen((prev) => !prev)}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold leading-none text-fg-1 transition-colors hover:bg-surface-3"
          >
            {previewOpen ? (
              <EyeOff size={12} aria-hidden="true" />
            ) : (
              <Eye size={12} aria-hidden="true" />
            )}
            <span>{previewOpen ? t("contextPill.hidePreview") : t("contextPill.preview")}</span>
          </button>

          <button
            type="button"
            onClick={onClear}
            aria-label={t("contextPill.clear")}
            title={t("contextPill.clear")}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold leading-none text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
          >
            <X size={12} aria-hidden="true" />
            <span>{t("contextPill.clear")}</span>
          </button>
        </div>
      </div>

      {previewOpen ? (
        <section aria-label={t("contextPill.previewAriaLabel")}>
          <pre
            data-testid="context-pill-preview"
            className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
          >
            {pill.text}
          </pre>
        </section>
      ) : null}
    </section>
  );
}
