import { Bot, ChevronDown, ChevronRight } from "lucide-react";
import type { LineageNode } from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface SubagentNodeRowProps {
  node: LineageNode;
  expanded: boolean;
  onToggle: () => void;
  collapsible?: boolean;
}

function getNodeStatusDotClass(node: LineageNode): string {
  if (node.hasPendingApprovalInSubtree || node.directPendingApprovalCount > 0) {
    return "vitals-dot-approval";
  }
  if (node.subagent?.state === "SUBAGENT_STATE_ALIVE" || node.lsRunState === "RUN_STATE_RUNNING") {
    return "vitals-dot-active";
  }
  return "inline-block h-2 w-2 shrink-0 rounded-full bg-fg-3";
}

function formatSummaryLabel(node: LineageNode, t: I18nTranslator): string {
  if (node.isAliveEmptySubagent) {
    return t("subagent.activeNoShell");
  }
  if (node.subtreeTotalTaskCount === 0) {
    return t("subagent.pastSubagent");
  }
  return t("subagent.summaryCounts", {
    active: node.subtreeActiveTaskCount,
    done: node.subtreeTerminalTaskCount,
  });
}

/**
 * Compact single-line subagent lineage node header displaying collapse state,
 * optical life dot, depth >= 3 badge, role, typeName, and propagated approval count.
 */
export function SubagentNodeRow({
  node,
  expanded,
  onToggle,
  collapsible = true,
}: SubagentNodeRowProps) {
  const { t } = useI18n();
  const roleLabel = node.subagent?.role?.trim() || node.title || node.conversationId;
  const typeName = node.subagent?.typeName?.trim();
  const dotClass = getNodeStatusDotClass(node);
  const summaryLabel = formatSummaryLabel(node, t);

  const containerTone = node.hasPendingApprovalInSubtree
    ? "border-status-warn bg-[var(--color-optical-approval-tint,var(--color-status-warn-bg))]"
    : "border-line-1 bg-surface-2";

  const content = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        {collapsible ? (
          expanded ? (
            <ChevronDown size={16} className="shrink-0 text-fg-2" aria-hidden="true" />
          ) : (
            <ChevronRight size={16} className="shrink-0 text-fg-2" aria-hidden="true" />
          )
        ) : null}

        <span className={`shrink-0 ${dotClass}`} aria-hidden="true" />

        {node.depth >= 3 ? (
          <span className="shrink-0 whitespace-nowrap rounded border border-line-1 bg-surface-1 px-2 py-1 font-mono text-xs font-semibold leading-none text-fg-3">
            L{node.depth}
          </span>
        ) : null}

        <Bot size={16} className="shrink-0 text-fg-2" aria-hidden="true" />

        <span className="min-w-0 truncate text-sm font-semibold text-fg-1" title={roleLabel}>
          {roleLabel}
        </span>

        {typeName ? (
          <span className="shrink-0 whitespace-nowrap rounded border border-line-1 bg-surface-1 px-2 py-1 font-mono text-xs font-semibold leading-none text-fg-2">
            {typeName}
          </span>
        ) : null}
      </div>

      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
        {node.subtreePendingApprovalCount > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-2 py-1 text-xs font-semibold leading-none text-status-warn">
            <span className="vitals-dot-approval" aria-hidden="true" />
            <span>{t("lineage.approvalNeeded", { count: node.subtreePendingApprovalCount })}</span>
          </span>
        ) : null}

        <span
          className={`whitespace-nowrap text-xs font-semibold ${
            node.isAliveEmptySubagent
              ? "text-fg-2"
              : node.subtreeTotalTaskCount === 0
                ? "text-fg-3"
                : "font-mono text-fg-2"
          }`}
        >
          {summaryLabel}
        </span>
      </div>
    </>
  );

  if (!collapsible) {
    return (
      <div
        data-subagent-id={node.conversationId}
        data-depth={node.depth}
        className={`flex min-h-8 w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-2 ${containerTone}`}
      >
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      data-subagent-id={node.conversationId}
      data-depth={node.depth}
      className={`flex min-h-8 w-full min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-2 text-left transition-colors hover:bg-surface-3 ${containerTone}`}
    >
      {content}
    </button>
  );
}
