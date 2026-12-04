import { AlertTriangle } from "lucide-react";
import {
  computeHealthFilterCounts,
  type HealthFilterKey,
  type TelemetrySnapshot,
} from "../../shared";
import { useI18n } from "../i18n/I18nProvider";

export interface TelemetrySummaryBarProps {
  snapshot: TelemetrySnapshot | null;
  loading?: boolean;
  activeFilter?: HealthFilterKey;
  onFilterChange?: (next: HealthFilterKey) => void;
  countsOverride?: Record<HealthFilterKey, number>;
}

interface FilterSlotDef {
  key: HealthFilterKey;
  dotClass?: string;
}

const FILTER_SLOTS: readonly FilterSlotDef[] = [
  { key: "all" },
  { key: "alerts" },
  { key: "ACTIVE", dotClass: "vitals-dot-active" },
  { key: "SILENT_COMPUTING", dotClass: "vitals-dot-silent" },
  { key: "NEEDS_APPROVAL", dotClass: "vitals-dot-approval" },
  { key: "SUSPECTED_DEADLOCK", dotClass: "vitals-dot-critical" },
  { key: "ZOMBIE_STALE", dotClass: "vitals-dot-critical" },
  { key: "terminal" },
] as const;

/**
 * Fixed 8-slot optical summary and single-select health filter strip (D-01, D-16).
 */
export function TelemetrySummaryBar({
  snapshot,
  loading = false,
  activeFilter = "all",
  onFilterChange,
  countsOverride,
}: TelemetrySummaryBarProps) {
  const { t } = useI18n();

  if (loading && !snapshot) {
    return (
      <section
        aria-label={t("summary.ariaLabel")}
        aria-busy="true"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-1 bg-surface-2 px-4 py-2"
      >
        <div className="h-4 w-32 animate-pulse rounded bg-surface-3" />
        <div className="h-4 w-24 animate-pulse rounded bg-surface-3" />
        <div className="h-4 w-28 animate-pulse rounded bg-surface-3" />
      </section>
    );
  }

  if (!snapshot) {
    return null;
  }

  const { summary, conversationStatus, maxSessions } = snapshot;
  const counts = countsOverride ?? computeHealthFilterCounts(snapshot.tasks);
  const sourceLabel =
    conversationStatus.mode === "ls_and_fs"
      ? t("summary.source.lsAndFs")
      : t("summary.source.fsOnly");

  const handleCapsuleClick = (key: HealthFilterKey) => {
    if (key === activeFilter && key !== "all") {
      onFilterChange?.("all");
      return;
    }
    onFilterChange?.(key);
  };

  return (
    <section
      aria-label={t("summary.ariaLabel")}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-1 bg-surface-2 px-4 py-2 text-xs font-semibold text-fg-2"
    >
      <fieldset
        aria-label={t("summary.filterFieldsetLabel")}
        className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
      >
        {FILTER_SLOTS.map((slot) => {
          const count = counts[slot.key] ?? 0;
          const isSelected = activeFilter === slot.key;
          const isZeroUnselected = count === 0 && !isSelected;

          const toneClass = isSelected
            ? "border-accent bg-surface-1 text-fg-1"
            : isZeroUnselected
              ? "opacity-45 border-line-1 bg-surface-2 text-fg-3"
              : "border-line-1 bg-surface-1 text-fg-1 hover:bg-surface-3";

          return (
            <button
              key={slot.key}
              type="button"
              data-filter-key={slot.key}
              aria-pressed={isSelected}
              onClick={() => handleCapsuleClick(slot.key)}
              className={`inline-flex items-center gap-1 whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none transition-colors ${toneClass}`}
            >
              {slot.key === "alerts" && count > 0 ? (
                <AlertTriangle size={12} className="shrink-0 text-status-warn" aria-hidden="true" />
              ) : null}

              {slot.dotClass ? (
                <span
                  className={
                    isZeroUnselected
                      ? "inline-block h-2 w-2 shrink-0 rounded-full bg-fg-3"
                      : slot.dotClass
                  }
                  aria-hidden="true"
                />
              ) : null}

              {slot.key === "terminal" ? (
                <span
                  className={
                    isZeroUnselected
                      ? "inline-block h-2 w-2 shrink-0 rounded-full bg-fg-3"
                      : "inline-block h-2 w-2 shrink-0 rounded-full"
                  }
                  style={
                    isZeroUnselected
                      ? undefined
                      : {
                          background:
                            "linear-gradient(135deg, var(--color-status-ok) 50%, var(--color-status-err) 50%)",
                        }
                  }
                  aria-hidden="true"
                />
              ) : null}

              <span>{t(`summary.slot.${slot.key}`)}</span>
              <span
                className={`font-mono ${
                  slot.key === "alerts" && count > 0 ? "text-status-err" : ""
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </fieldset>

      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span>{t("summary.sessionsLabel")}</span>
          <span className="font-mono">
            {summary.activeSessionCount} / {maxSessions}
          </span>
        </span>

        <span
          className={
            conversationStatus.mode === "ls_and_fs"
              ? "whitespace-nowrap rounded border border-status-ok-border bg-status-ok-bg px-2 py-1 leading-none text-status-ok"
              : "whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-2 py-1 leading-none text-status-warn"
          }
        >
          {t("summary.sourceLabel", { source: sourceLabel })}
        </span>
      </div>
    </section>
  );
}
