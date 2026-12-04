import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type ConversationRunState,
  getTaskCompositeId,
  type HealthFilterKey,
  type LineageNode,
  partitionTerminalTasks,
  type TelemetryTask,
} from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";
import { SubagentNodeRow } from "./SubagentNodeRow";

export interface LineageTreeProps {
  roots: readonly LineageNode[];
  activeHealthFilter: HealthFilterKey;
  collapseTerminalDefault: boolean;
  renderTaskRow: (task: TelemetryTask) => ReactNode;
  showRootHeader?: boolean;
}

/**
 * Formats a session label as `<workspaceName> · <sessionTitle> · <shortId>`, omitting missing segments cleanly.
 */
export function formatSessionHeaderLabel(session: {
  workspaceName?: string;
  title?: string;
  conversationId: string;
}): string {
  const shortId = session.conversationId.slice(0, 8);
  const parts = [session.workspaceName?.trim(), session.title?.trim(), shortId].filter(
    (part): part is string => Boolean(part && part.length > 0),
  );
  return parts.join(" · ");
}

function getDepthIndentClass(depth: number): string {
  if (depth <= 0) {
    return "pl-0";
  }
  if (depth === 1 || depth === 2) {
    return "pl-4";
  }
  if (depth === 3) {
    return "pl-2";
  }
  return "pl-0";
}

function formatRunStateLabel(
  runState: ConversationRunState,
  t: I18nTranslator,
): { text: string; toneClass: string } {
  if (runState === "RUN_STATE_RUNNING") {
    return {
      text: t("lineage.runState.running"),
      toneClass: "border-status-ok-border bg-status-ok-bg text-status-ok",
    };
  }
  if (runState === "RUN_STATE_CANCELLING") {
    return {
      text: t("lineage.runState.cancelling"),
      toneClass: "border-status-warn-border bg-status-warn-bg text-status-warn",
    };
  }
  if (runState === "RUN_STATE_IDLE") {
    return {
      text: t("lineage.runState.idle"),
      toneClass: "border-line-1 bg-surface-3 text-fg-2",
    };
  }
  return {
    text: t("lineage.runState.unknown"),
    toneClass: "border-line-1 bg-surface-3 text-fg-3",
  };
}

function collectForceExpandedFlags(
  nodes: readonly LineageNode[],
  out: Record<string, boolean>,
): void {
  for (const node of nodes) {
    out[node.conversationId] = node.forceExpanded;
    if (node.children.length > 0) {
      collectForceExpandedFlags(node.children, out);
    }
    if (node.pastEmptySubagents.length > 0) {
      collectForceExpandedFlags(node.pastEmptySubagents, out);
    }
  }
}

function noop(): void {}

/**
 * Recursive multi-level subagent lineage tree renderer with capped visual indentation (<= 40px),
 * NEEDS_APPROVAL upward badge propagation & forced ancestor expansion, terminal 3-row folding,
 * and past empty subagent collapsing.
 */
export function LineageTree({
  roots,
  activeHealthFilter,
  collapseTerminalDefault,
  renderTaskRow,
  showRootHeader = true,
}: LineageTreeProps) {
  const { t } = useI18n();
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [terminalExpandedByNode, setTerminalExpandedByNode] = useState<Record<string, boolean>>({});
  const [pastSubagentsExpandedByNode, setPastSubagentsExpandedByNode] = useState<
    Record<string, boolean>
  >({});

  const prevForceExpandedRef = useRef<Record<string, boolean>>({});

  useEffect(() => {
    const nextFlags: Record<string, boolean> = {};
    collectForceExpandedFlags(roots, nextFlags);

    const newlyForcedIds: string[] = [];
    for (const [id, forced] of Object.entries(nextFlags)) {
      if (forced && prevForceExpandedRef.current[id] === false) {
        newlyForcedIds.push(id);
      }
    }
    prevForceExpandedRef.current = nextFlags;

    if (newlyForcedIds.length > 0) {
      setExpandedOverrides((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of newlyForcedIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [roots]);

  const toggleNodeExpanded = (node: LineageNode) => {
    setExpandedOverrides((prev) => {
      const current = prev[node.conversationId] ?? node.defaultExpanded;
      return {
        ...prev,
        [node.conversationId]: !current,
      };
    });
  };

  const toggleTerminalExpanded = (conversationId: string) => {
    setTerminalExpandedByNode((prev) => ({
      ...prev,
      [conversationId]: !prev[conversationId],
    }));
  };

  const togglePastSubagentsExpanded = (conversationId: string) => {
    setPastSubagentsExpandedByNode((prev) => ({
      ...prev,
      [conversationId]: !prev[conversationId],
    }));
  };

  const renderNodeTasksAndChildren = (node: LineageNode) => {
    const previewPartition = partitionTerminalTasks(node.tasks, {
      collapseTerminal: collapseTerminalDefault,
      activeFilter: activeHealthFilter,
    });
    const collapsedCount = previewPartition.collapsedTasks.length;
    const isTerminalExpanded = Boolean(terminalExpandedByNode[node.conversationId]);
    const tasksToRender = isTerminalExpanded ? node.tasks : previewPartition.visibleTasks;

    const isPastExpanded = Boolean(pastSubagentsExpandedByNode[node.conversationId]);

    return (
      <>
        {tasksToRender.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2">
            {tasksToRender.map((task) => (
              <div key={getTaskCompositeId(task)} className="min-w-0">
                {renderTaskRow(task)}
              </div>
            ))}
          </div>
        ) : null}

        {collapsedCount > 0 ? (
          <div className="flex items-center">
            <button
              type="button"
              aria-expanded={isTerminalExpanded}
              onClick={() => toggleTerminalExpanded(node.conversationId)}
              className="inline-flex min-h-8 items-center rounded border border-line-1 bg-surface-2 px-4 py-1 text-xs font-semibold text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            >
              {isTerminalExpanded
                ? t("lineage.hideCompleted", { count: collapsedCount })
                : t("lineage.showCompleted", { count: collapsedCount })}
            </button>
          </div>
        ) : null}

        {node.children.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2">
            {node.children.map((child) => renderSubagentBranch(child))}
          </div>
        ) : null}

        {node.pastEmptySubagents.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2">
            {collapseTerminalDefault ? (
              <div className="flex items-center">
                <button
                  type="button"
                  aria-expanded={isPastExpanded}
                  onClick={() => togglePastSubagentsExpanded(node.conversationId)}
                  className="inline-flex min-h-8 items-center rounded border border-line-1 bg-surface-2 px-4 py-1 text-xs font-semibold text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
                >
                  {isPastExpanded
                    ? t("lineage.hidePastSubagents")
                    : t("lineage.showPastSubagents", { count: node.pastEmptySubagents.length })}
                </button>
              </div>
            ) : null}

            {!collapseTerminalDefault || isPastExpanded ? (
              <div className="flex min-w-0 flex-col gap-2">
                {node.pastEmptySubagents.map((past) => {
                  const pastIndentClass = getDepthIndentClass(past.depth);
                  const pastGuideClass = past.hasPendingApprovalInSubtree
                    ? "border-l-2 border-status-warn"
                    : "border-l border-line-1";
                  return (
                    <div
                      key={past.conversationId}
                      data-lineage-node={past.conversationId}
                      data-depth={past.depth}
                      className={`flex min-w-0 flex-col gap-2 ${pastGuideClass} ${pastIndentClass}`}
                    >
                      <SubagentNodeRow
                        node={past}
                        expanded={false}
                        onToggle={noop}
                        collapsible={false}
                      />
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </>
    );
  };

  const renderSubagentBranch = (node: LineageNode): ReactNode => {
    const indentClass = getDepthIndentClass(node.depth);
    const guideLineClass = node.hasPendingApprovalInSubtree
      ? "border-l-2 border-status-warn"
      : "border-l border-line-1";
    const isCollapsible = !node.isAliveEmptySubagent;
    const isExpanded = isCollapsible
      ? (expandedOverrides[node.conversationId] ?? node.defaultExpanded)
      : false;

    return (
      <div
        key={node.conversationId}
        data-lineage-node={node.conversationId}
        data-depth={node.depth}
        className={`flex min-w-0 flex-col gap-2 ${guideLineClass} ${indentClass}`}
      >
        <SubagentNodeRow
          node={node}
          expanded={isExpanded}
          onToggle={() => toggleNodeExpanded(node)}
          collapsible={isCollapsible}
        />

        {isExpanded ? renderNodeTasksAndChildren(node) : null}
      </div>
    );
  };

  const renderRootNode = (root: LineageNode): ReactNode => {
    if (root.kind === "subagent") {
      return renderSubagentBranch(root);
    }

    const headerLabel = formatSessionHeaderLabel({
      workspaceName: root.workspaceName,
      title: root.session
        ? root.session.title
        : root.title === root.conversationId
          ? undefined
          : root.title,
      conversationId: root.conversationId,
    });
    const runStateBadge = root.lsRunState ? formatRunStateLabel(root.lsRunState, t) : null;

    return (
      <div
        key={root.conversationId}
        data-lineage-root={root.conversationId}
        className="flex min-w-0 flex-col gap-2"
      >
        {showRootHeader ? (
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate text-xs font-semibold text-fg-2" title={headerLabel}>
                {headerLabel}
              </span>
              {runStateBadge ? (
                <span
                  className={`shrink-0 whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none ${runStateBadge.toneClass}`}
                >
                  {runStateBadge.text}
                </span>
              ) : null}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {root.subtreePendingApprovalCount > 0 ? (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-2 py-1 text-xs font-semibold leading-none text-status-warn">
                  <span className="vitals-dot-approval" aria-hidden="true" />
                  <span>
                    {t("lineage.approvalNeeded", { count: root.subtreePendingApprovalCount })}
                  </span>
                </span>
              ) : null}

              {root.undeliveredCount > 0 ? (
                <span className="whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-2 py-1 text-xs font-semibold leading-none text-status-warn">
                  {t("lineage.undelivered", { count: root.undeliveredCount })}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {renderNodeTasksAndChildren(root)}
      </div>
    );
  };

  return <div className="flex min-w-0 flex-col gap-6">{roots.map(renderRootNode)}</div>;
}
