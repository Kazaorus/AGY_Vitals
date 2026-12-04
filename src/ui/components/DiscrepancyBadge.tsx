import { AlertTriangle } from "lucide-react";
import type { DualSourceDiscrepancy, DualSourceDiscrepancyKind } from "../../shared";
import type { I18nKey } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface DiscrepancyBadgeProps {
  discrepancy: DualSourceDiscrepancy;
}

const DISCREPANCY_KEYS: Record<DualSourceDiscrepancyKind, { label: I18nKey; detail: I18nKey }> = {
  ls_running_fs_completed: {
    label: "discrepancy.ls_running_fs_completed.label",
    detail: "discrepancy.ls_running_fs_completed.detail",
  },
  ls_running_fs_failed: {
    label: "discrepancy.ls_running_fs_failed.label",
    detail: "discrepancy.ls_running_fs_failed.detail",
  },
  ls_running_fs_idle_undelivered: {
    label: "discrepancy.ls_running_fs_idle_undelivered.label",
    detail: "discrepancy.ls_running_fs_idle_undelivered.detail",
  },
  ls_idle_fs_running: {
    label: "discrepancy.ls_idle_fs_running.label",
    detail: "discrepancy.ls_idle_fs_running.detail",
  },
};

/**
 * High-contrast badge surfacing ConversationService vs filesystem telemetry mismatches (D-09).
 */
export function DiscrepancyBadge({ discrepancy }: DiscrepancyBadgeProps) {
  const { t } = useI18n();
  const keys = Object.hasOwn(DISCREPANCY_KEYS, discrepancy.kind)
    ? DISCREPANCY_KEYS[discrepancy.kind]
    : undefined;
  const label = keys ? t(keys.label) : discrepancy.label;
  const detail = keys ? t(keys.detail) : discrepancy.detail;

  const toneClasses =
    discrepancy.severity === "err"
      ? "border-status-err-border bg-status-err-bg text-status-err"
      : "border-status-warn-border bg-status-warn-bg text-status-warn";

  return (
    <span
      title={detail}
      className={`inline-flex max-w-full items-center gap-1 rounded border px-2 py-1 text-xs font-semibold leading-none ${toneClasses}`}
    >
      <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{label}</span>
    </span>
  );
}
