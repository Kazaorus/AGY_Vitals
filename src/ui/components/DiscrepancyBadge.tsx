import { AlertTriangle } from "lucide-react";
import type { DualSourceDiscrepancy } from "../../shared";

export interface DiscrepancyBadgeProps {
  discrepancy: DualSourceDiscrepancy;
}

/**
 * High-contrast badge surfacing ConversationService vs filesystem telemetry mismatches (D-09).
 */
export function DiscrepancyBadge({ discrepancy }: DiscrepancyBadgeProps) {
  const toneClasses =
    discrepancy.severity === "err"
      ? "border-status-err-border bg-status-err-bg text-status-err"
      : "border-status-warn-border bg-status-warn-bg text-status-warn";

  return (
    <span
      title={discrepancy.detail}
      className={`inline-flex max-w-full items-center gap-1 rounded border px-2 py-1 text-xs font-semibold leading-none ${toneClasses}`}
    >
      <AlertTriangle size={12} className="shrink-0" aria-hidden="true" />
      <span className="truncate">{discrepancy.label}</span>
    </span>
  );
}
