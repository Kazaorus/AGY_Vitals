import { Activity, AlertTriangle, Filter, RefreshCw, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildLineageForest,
  buildWakeupPrompt,
  collectForestTasks,
  computeHealthFilterCounts,
  type EscalationCandidate,
  type EscalationSnapshotState,
  filterLineageForest,
  formatDiagnosticReportJson,
  formatDiagnosticReportMarkdown,
  getTaskCompositeId,
  type HealthFilterKey,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  INLINE_DRAWER_MAX_HEIGHT_PX,
  INLINE_DRAWER_TIGHT_MAX_HEIGHT_PX,
  INLINE_MAX_HEIGHT_PX,
  INLINE_VISIBLE_TASK_LIMIT,
  isTaskKillEligible,
  type LineageNode,
  type LogTailRequest,
  type LogTailResponse,
  type RecordEscalationRequest,
  type RecordEscalationResult,
  type RescueKillTreeRequest,
  type RescueKillTreeResult,
  type ResetEscalationResult,
  type SurfaceType,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../shared";
import {
  canDirectWakeupTask,
  resolveSurfaceCapabilities,
  type SurfaceCapabilities,
} from "../bridge/capabilities";
import { copyTextWithFallback } from "../bridge/clipboard";
import type { OpenRawLogResult, SendWakeupResult } from "../bridge/use-mcp-app";
import { useSpinningIcon } from "../hooks/use-spinning-icon";
import { AutoEscalateBanner } from "./AutoEscalateBanner";
import { GlobalFilterBar, type GlobalSessionOption } from "./GlobalFilterBar";
import { KillConfirmBar } from "./KillConfirmBar";
import { formatSessionHeaderLabel, LineageTree } from "./LineageTree";
import { TaskActionBar, type WakeupActionFeedback } from "./TaskActionBar";
import { TaskCapsuleRow } from "./TaskCapsuleRow";
import { TelemetrySummaryBar } from "./TelemetrySummaryBar";

export { formatSessionHeaderLabel } from "./LineageTree";

export interface TelemetryDrawerRenderOptions {
  mode: "inline" | "bottom" | "side";
  inlineMaxHeightPx: number;
  onClose: () => void;
  onCopyJsonReport: () => Promise<void>;
  copiedJsonFeedback: boolean;
  canOpenRawLog: boolean;
  onOpenRawLog: () => void;
  clipboardFallback: { label: string; text: string } | null;
  onDismissClipboardFallback: () => void;
}

export interface TelemetryWorkspaceProps {
  surface: SurfaceType;
  hostContext: HostContextSnapshot;
  snapshot: TelemetrySnapshot | null;
  loading: boolean;
  refreshing?: boolean;
  errorCode: string | null;
  selectedTaskId: string | null;
  onSelectTask: (task: TelemetryTask | null) => void;
  onRefresh: () => void;
  capabilities?: HostCapabilitiesSnapshot;
  activeHealthFilter?: HealthFilterKey;
  onHealthFilterChange?: (next: HealthFilterKey) => void;
  collapseTerminalDefault?: boolean;
  renderTaskActions?: (task: TelemetryTask, surfaceCaps: SurfaceCapabilities) => ReactNode;
  drawerSlot?: ReactNode;
  renderDrawer?: (task: TelemetryTask, options: TelemetryDrawerRenderOptions) => ReactNode;
  onKillProcessTree?: (request: RescueKillTreeRequest) => Promise<RescueKillTreeResult>;
  onOpenRawLogInAuxPane?: (uri: string) => Promise<OpenRawLogResult>;
  onSendWakeupMessage?: (promptText: string) => Promise<SendWakeupResult>;
  onRecordEscalation?: (request: RecordEscalationRequest) => Promise<RecordEscalationResult | null>;
  onResetEscalation?: (conversationId?: string) => Promise<ResetEscalationResult | null>;
  onReadLogTail?: (request: LogTailRequest, taskKey: string) => Promise<LogTailResponse>;
  pinnedSessionId?: string;
  onPinSessionChange?: (sessionId: string) => void;
  drawerContentTaskId?: string | null;
  drawerContentText?: string;
}

const WIDE_GLOBAL_BREAKPOINT_PX = 800;
const REPORT_TAIL_FETCH_CHUNK_BYTES = 12_288;
const FEEDBACK_RESET_MS = 2_000;
const NOTICE_AUTO_DISMISS_MS = 5_000;
const MANUAL_WAKEUP_COOLDOWN_MS = 15_000;

interface WorkspaceNotice {
  text: string;
  tone: "ok" | "info" | "warn";
}

interface ClipboardFallbackState {
  label: string;
  text: string;
  taskId?: string;
}

const DEFAULT_SAFE_CAPABILITIES: HostCapabilitiesSnapshot = {
  serverTools: false,
  message: false,
  updateModelContext: false,
  openLinks: false,
  toggleAuxPane: "unavailable_global",
};

function readIsWideGlobalViewport(): boolean {
  if (typeof window === "undefined") {
    return true;
  }
  if (typeof window.innerWidth === "number" && window.innerWidth > 0) {
    return window.innerWidth >= WIDE_GLOBAL_BREAKPOINT_PX;
  }
  return true;
}

function forestHasRenderableContent(
  roots: readonly LineageNode[],
  totalTaskCount: number,
  totalPendingApprovalCount: number,
): boolean {
  if (totalTaskCount > 0 || totalPendingApprovalCount > 0) {
    return true;
  }
  return roots.some((root) => root.children.length > 0 || root.pastEmptySubagents.length > 0);
}

type SessionPillTone = "err" | "warn" | "ok" | "muted";

function resolveSessionPillTone(
  root: LineageNode,
  rootTasks: readonly TelemetryTask[],
): SessionPillTone {
  if (
    rootTasks.some(
      (task) =>
        task.health?.healthState === "SUSPECTED_DEADLOCK" ||
        task.health?.healthState === "ZOMBIE_STALE" ||
        task.status === "failed",
    )
  ) {
    return "err";
  }
  if (
    root.subtreePendingApprovalCount > 0 ||
    root.undeliveredCount > 0 ||
    rootTasks.some(
      (task) =>
        task.health?.healthState === "NEEDS_APPROVAL" ||
        task.health?.healthState === "SILENT_COMPUTING" ||
        task.status === "silent",
    )
  ) {
    return "warn";
  }
  if (
    rootTasks.some((task) => task.status === "running" || task.health?.healthState === "ACTIVE")
  ) {
    return "ok";
  }
  return "muted";
}

function sessionPillDotClass(tone: SessionPillTone): string {
  if (tone === "err") return "bg-status-err";
  if (tone === "warn") return "bg-status-warn";
  if (tone === "ok") return "bg-status-ok";
  return "bg-fg-3";
}

function formatSessionPillLabel(root: LineageNode): string {
  if (root.workspaceName && root.workspaceName.trim().length > 0) {
    return root.workspaceName.trim();
  }
  const title =
    root.session?.title ?? (root.title !== root.conversationId ? root.title : undefined);
  if (title && title.trim().length > 0) {
    return title.trim();
  }
  return root.conversationId.slice(0, 8);
}

/**
 * Multi-surface telemetry workspace integrating the 8-slot optical summary bar,
 * global 3D filter toolbar, recursive subagent lineage tree, terminal smart folding,
 * inline Top-5 severity cap, and centralized capability gating.
 */
export function TelemetryWorkspace({
  surface,
  hostContext,
  snapshot,
  loading,
  refreshing = false,
  errorCode,
  selectedTaskId,
  onSelectTask,
  onRefresh,
  capabilities,
  activeHealthFilter: activeHealthFilterProp,
  onHealthFilterChange,
  collapseTerminalDefault = true,
  renderTaskActions,
  drawerSlot,
  renderDrawer,
  onKillProcessTree,
  onOpenRawLogInAuxPane,
  onSendWakeupMessage,
  onRecordEscalation,
  onResetEscalation,
  onReadLogTail,
  pinnedSessionId: pinnedSessionIdProp,
  onPinSessionChange,
  drawerContentTaskId = null,
  drawerContentText = "",
}: TelemetryWorkspaceProps) {
  const [showAllInline, setShowAllInline] = useState(false);
  const [scopeMode, setScopeMode] = useState<"focused" | "all">("focused");
  const [localPinnedSessionId, setLocalPinnedSessionId] = useState<string>("");
  const pinnedSessionId = pinnedSessionIdProp ?? localPinnedSessionId;
  const handlePinSessionChange = useCallback(
    (nextId: string) => {
      if (onPinSessionChange) {
        onPinSessionChange(nextId);
      } else {
        setLocalPinnedSessionId(nextId);
      }
    },
    [onPinSessionChange],
  );
  const [localHealthFilter, setLocalHealthFilter] = useState<HealthFilterKey>("all");
  const [globalSessionId, setGlobalSessionId] = useState<string>("all");
  const [globalKeyword, setGlobalKeyword] = useState<string>("");
  const [isWideGlobalViewport, setIsWideGlobalViewport] =
    useState<boolean>(readIsWideGlobalViewport);

  // Phase 6 rescue, wakeup, report export, and escalation states
  const [confirmingKillTaskId, setConfirmingKillTaskId] = useState<string | null>(null);
  const [executingKillTaskId, setExecutingKillTaskId] = useState<string | null>(null);
  const [killReceipts, setKillReceipts] = useState<Record<string, RescueKillTreeResult>>({});
  const [copiedMarkdownTaskId, setCopiedMarkdownTaskId] = useState<string | null>(null);
  const [copyingMarkdownTaskId, setCopyingMarkdownTaskId] = useState<string | null>(null);
  const [copiedJsonTaskId, setCopiedJsonTaskId] = useState<string | null>(null);
  const [wakeupFeedback, setWakeupFeedback] = useState<{
    taskId: string;
    kind: WakeupActionFeedback;
  } | null>(null);
  const [wakeupBusyTaskId, setWakeupBusyTaskId] = useState<string | null>(null);
  const [wakeupSentAtByTaskId, setWakeupSentAtByTaskId] = useState<Record<string, number>>({});
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());
  const [escalationBusy, setEscalationBusy] = useState(false);
  const [failedEscalationKeys, setFailedEscalationKeys] = useState<string[]>([]);
  const [workspaceNotice, setWorkspaceNotice] = useState<WorkspaceNotice | null>(null);
  const [clipboardFallback, setClipboardFallback] = useState<ClipboardFallbackState | null>(null);

  const triggerRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const markdownCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jsonCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeupFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { spinning: refreshSpinning, onAnimationIteration: handleRefreshAnimationIteration } =
    useSpinningIcon(refreshing);

  useEffect(() => {
    return () => {
      if (markdownCopyTimerRef.current !== null) clearTimeout(markdownCopyTimerRef.current);
      if (jsonCopyTimerRef.current !== null) clearTimeout(jsonCopyTimerRef.current);
      if (wakeupFeedbackTimerRef.current !== null) clearTimeout(wakeupFeedbackTimerRef.current);
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const showNotice = useCallback((text: string, tone: WorkspaceNotice["tone"] = "info") => {
    setWorkspaceNotice({ text, tone });
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = setTimeout(() => {
      setWorkspaceNotice(null);
      noticeTimerRef.current = null;
    }, NOTICE_AUTO_DISMISS_MS);
  }, []);

  const activeHealthFilter = activeHealthFilterProp ?? localHealthFilter;
  const handleHealthFilterChange = useCallback(
    (next: HealthFilterKey) => {
      if (onHealthFilterChange) {
        onHealthFilterChange(next);
      } else {
        setLocalHealthFilter(next);
      }
    },
    [onHealthFilterChange],
  );

  const surfaceCaps = useMemo(
    () => resolveSurfaceCapabilities(capabilities ?? DEFAULT_SAFE_CAPABILITIES, surface),
    [capabilities, surface],
  );

  useEffect(() => {
    if (surface !== "global" || typeof window === "undefined") {
      return;
    }
    const handleResize = () => {
      setIsWideGlobalViewport(readIsWideGlobalViewport());
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [surface]);

  const fullForest = useMemo(() => (snapshot ? buildLineageForest(snapshot) : null), [snapshot]);

  const allTasksSorted = useMemo(
    () => (fullForest ? collectForestTasks(fullForest.roots) : []),
    [fullForest],
  );

  const hasActiveWakeupCooldown = useMemo(
    () =>
      Object.values(wakeupSentAtByTaskId).some(
        (sentAt) => sentAt + MANUAL_WAKEUP_COOLDOWN_MS > cooldownNowMs,
      ),
    [wakeupSentAtByTaskId, cooldownNowMs],
  );

  useEffect(() => {
    if (!hasActiveWakeupCooldown) {
      return;
    }
    const intervalId = setInterval(() => {
      setCooldownNowMs(Date.now());
    }, 1_000);
    return () => {
      clearInterval(intervalId);
    };
  }, [hasActiveWakeupCooldown]);

  useEffect(() => {
    if (!snapshot) {
      return;
    }
    const wakeupNeededIds = new Set<string>();
    for (const task of allTasksSorted) {
      if (task.health?.wakeupNeeded === true) {
        wakeupNeededIds.add(getTaskCompositeId(task));
      }
    }
    setWakeupSentAtByTaskId((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [taskId, sentAt] of Object.entries(prev)) {
        if (wakeupNeededIds.has(taskId)) {
          next[taskId] = sentAt;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [snapshot, allTasksSorted]);

  const activePinnedRoot = useMemo(() => {
    if (!pinnedSessionId || !fullForest) {
      return null;
    }
    return fullForest.roots.find((root) => root.conversationId === pinnedSessionId) ?? null;
  }, [pinnedSessionId, fullForest]);

  const hostBoundSessionIds = useMemo<ReadonlySet<string> | null>(() => {
    if (snapshot?.focusSource !== "host") {
      return null;
    }
    if (snapshot.focusedSessionIds && snapshot.focusedSessionIds.length > 0) {
      return new Set(snapshot.focusedSessionIds);
    }
    if (snapshot.focusedConversationId) {
      return new Set([snapshot.focusedConversationId]);
    }
    return null;
  }, [snapshot]);

  const focusedSessionSet = useMemo(() => {
    if (!snapshot) {
      return null;
    }
    if (surface === "aux_pane" && pinnedSessionId) {
      if (activePinnedRoot) {
        const ids = new Set<string>([activePinnedRoot.conversationId]);
        const collectBranchIds = (nodes: typeof activePinnedRoot.children) => {
          for (const node of nodes) {
            ids.add(node.conversationId);
            collectBranchIds(node.children);
          }
        };
        collectBranchIds(activePinnedRoot.children);
        return ids;
      }
      return new Set<string>([pinnedSessionId]);
    }
    if (snapshot.focusedSessionIds && snapshot.focusedSessionIds.length > 0) {
      return new Set(snapshot.focusedSessionIds);
    }
    if (snapshot.focusedConversationId) {
      return new Set([snapshot.focusedConversationId]);
    }
    return null;
  }, [snapshot, surface, pinnedSessionId, activePinnedRoot]);

  const isScopedSurface =
    (surface === "aux_pane" || surface === "inline") && focusedSessionSet !== null;

  const scopedForest = useMemo(() => {
    if (!fullForest) {
      return null;
    }
    if (!isScopedSurface || scopeMode !== "focused" || !focusedSessionSet) {
      return fullForest;
    }
    return filterLineageForest(fullForest, {
      scopedSessionIds: focusedSessionSet,
      healthFilter: "all",
    });
  }, [fullForest, isScopedSurface, scopeMode, focusedSessionSet]);

  const scopedTasks = useMemo(
    () => (scopedForest ? collectForestTasks(scopedForest.roots) : []),
    [scopedForest],
  );

  const filteredForest = useMemo(() => {
    if (!fullForest) {
      return null;
    }
    return filterLineageForest(fullForest, {
      scopedSessionIds:
        isScopedSurface && scopeMode === "focused" && focusedSessionSet
          ? focusedSessionSet
          : undefined,
      sessionId: surface === "global" ? globalSessionId : undefined,
      keyword: surface === "global" ? globalKeyword : undefined,
      healthFilter: activeHealthFilter,
    });
  }, [
    fullForest,
    isScopedSurface,
    scopeMode,
    focusedSessionSet,
    surface,
    globalSessionId,
    globalKeyword,
    activeHealthFilter,
  ]);

  const filteredTasks = useMemo(
    () => (filteredForest ? collectForestTasks(filteredForest.roots) : []),
    [filteredForest],
  );

  const summaryCountsOverride = useMemo(() => {
    if (!isScopedSurface || scopeMode !== "focused") {
      return undefined;
    }
    return computeHealthFilterCounts(scopedTasks);
  }, [isScopedSurface, scopeMode, scopedTasks]);

  const globalSessionOptions = useMemo<GlobalSessionOption[]>(() => {
    if (!fullForest) {
      return [];
    }
    return fullForest.roots.map((root) => ({
      conversationId: root.conversationId,
      label: formatSessionHeaderLabel({
        workspaceName: root.workspaceName,
        title: root.session
          ? root.session.title
          : root.title === root.conversationId
            ? undefined
            : root.title,
        conversationId: root.conversationId,
      }),
    }));
  }, [fullForest]);

  const olderSessionOptions = useMemo<GlobalSessionOption[]>(() => {
    if (!snapshot?.sessionCatalog || snapshot.sessionCatalog.length === 0) {
      return [];
    }
    const activeIds = new Set(globalSessionOptions.map((opt) => opt.conversationId));
    return snapshot.sessionCatalog
      .filter((entry) => !activeIds.has(entry.conversationId))
      .map((entry) => ({
        conversationId: entry.conversationId,
        label: formatSessionHeaderLabel({
          workspaceName: entry.workspaceName,
          title: entry.title,
          conversationId: entry.conversationId,
        }),
      }));
  }, [snapshot?.sessionCatalog, globalSessionOptions]);

  const focusedSessionMeta = useMemo(() => {
    const targetConvId =
      surface === "aux_pane" && pinnedSessionId ? pinnedSessionId : snapshot?.focusedConversationId;
    if (!targetConvId || !snapshot) {
      return null;
    }
    const found = snapshot.sessions.find((session) => session.conversationId === targetConvId);
    if (found) {
      return found;
    }
    const fromCatalog = snapshot.sessionCatalog?.find(
      (entry) => entry.conversationId === targetConvId,
    );
    if (fromCatalog) {
      return {
        conversationId: fromCatalog.conversationId,
        workspaceName: fromCatalog.workspaceName,
        title: fromCatalog.title,
      };
    }
    return {
      conversationId: targetConvId,
    };
  }, [snapshot, surface, pinnedSessionId]);

  const selectedTask = useMemo(
    () => filteredTasks.find((task) => getTaskCompositeId(task) === selectedTaskId) ?? null,
    [filteredTasks, selectedTaskId],
  );

  const inlineMaxHeightPx =
    (hostContext.maxHeight ?? INLINE_MAX_HEIGHT_PX) < 640
      ? INLINE_DRAWER_TIGHT_MAX_HEIGHT_PX
      : INLINE_DRAWER_MAX_HEIGHT_PX;
  const shouldRenderDrawerInPlace =
    surface === "inline" ||
    surface === "aux_pane" ||
    (surface === "global" && !isWideGlobalViewport);
  const drawerMode: "inline" | "bottom" | "side" =
    surface === "inline"
      ? "inline"
      : surface === "global" && isWideGlobalViewport
        ? "side"
        : "bottom";

  const handleCloseDrawer = useCallback(() => {
    const closingId = selectedTaskId;
    onSelectTask(null);
    if (closingId) {
      queueMicrotask(() => {
        triggerRefs.current.get(closingId)?.focus();
      });
    }
  }, [onSelectTask, selectedTaskId]);

  const handleToggleTask = useCallback(
    (task: TelemetryTask) => {
      const compositeId = getTaskCompositeId(task);
      if (selectedTaskId === compositeId) {
        onSelectTask(null);
      } else {
        onSelectTask(task);
      }
    },
    [onSelectTask, selectedTaskId],
  );

  const handleResetAllFilters = useCallback(() => {
    handleHealthFilterChange("all");
    setGlobalSessionId("all");
    setGlobalKeyword("");
  }, [handleHealthFilterChange]);

  // Auto-clear stale kill confirmation when the target task disappears or becomes ineligible.
  useEffect(() => {
    if (!confirmingKillTaskId) {
      return;
    }
    const target = allTasksSorted.find((t) => getTaskCompositeId(t) === confirmingKillTaskId);
    if (!target || !isTaskKillEligible(target).eligible) {
      setConfirmingKillTaskId(null);
    }
  }, [confirmingKillTaskId, allTasksSorted]);

  const findSessionForTask = useCallback(
    (task: TelemetryTask) =>
      snapshot?.sessions.find((session) => session.conversationId === task.conversationId),
    [snapshot],
  );

  const handleOpenRawLog = useCallback(
    async (task: TelemetryTask) => {
      if (surfaceCaps.canToggleAuxPane && task.logFileUri && onOpenRawLogInAuxPane) {
        const res = await onOpenRawLogInAuxPane(task.logFileUri);
        if (res.fallbackToDrawer) {
          onSelectTask(task);
          showNotice(
            "Side pane file view unavailable — opened embedded log drawer instead.",
            "info",
          );
        }
        return;
      }
      onSelectTask(task);
    },
    [surfaceCaps.canToggleAuxPane, onOpenRawLogInAuxPane, onSelectTask, showNotice],
  );

  const handleCopyReport = useCallback(
    async (task: TelemetryTask, format: "markdown" | "json") => {
      const compositeId = getTaskCompositeId(task);
      const session = findSessionForTask(task);
      if (format === "markdown") {
        setCopyingMarkdownTaskId(compositeId);
      }

      try {
        let rawLogText: string | undefined;
        if (drawerContentTaskId === compositeId && drawerContentText.length > 0) {
          rawLogText = drawerContentText;
        } else if (task.logExists && task.logPath && onReadLogTail) {
          try {
            const tailRes = await onReadLogTail(
              {
                logPath: task.logPath,
                mode: "tail",
                chunkBytes: REPORT_TAIL_FETCH_CHUNK_BYTES,
              },
              compositeId,
            );
            if (tailRes.ok) {
              rawLogText = tailRes.content;
            }
          } catch {
            // Fall back to metadata-only report if tail read fails.
          }
        }

        const formatted =
          format === "json"
            ? formatDiagnosticReportJson(task, session, rawLogText)
            : formatDiagnosticReportMarkdown(task, session, rawLogText);

        const copyResult = await copyTextWithFallback(formatted);
        if (copyResult.ok) {
          setClipboardFallback(null);
          if (format === "json") {
            setCopiedJsonTaskId(compositeId);
            if (jsonCopyTimerRef.current !== null) clearTimeout(jsonCopyTimerRef.current);
            jsonCopyTimerRef.current = setTimeout(() => {
              setCopiedJsonTaskId(null);
              jsonCopyTimerRef.current = null;
            }, FEEDBACK_RESET_MS);
            showNotice("Copied JSON", "ok");
          } else {
            setCopiedMarkdownTaskId(compositeId);
            if (markdownCopyTimerRef.current !== null) clearTimeout(markdownCopyTimerRef.current);
            markdownCopyTimerRef.current = setTimeout(() => {
              setCopiedMarkdownTaskId(null);
              markdownCopyTimerRef.current = null;
            }, FEEDBACK_RESET_MS);
            showNotice("Copied Markdown", "ok");
          }
        } else {
          setClipboardFallback({
            taskId: compositeId,
            label:
              format === "json"
                ? "Redacted JSON report fallback preview"
                : "Redacted Markdown report fallback preview",
            text: copyResult.fallbackText ?? formatted,
          });
        }
      } finally {
        if (format === "markdown") {
          setCopyingMarkdownTaskId((prev) => (prev === compositeId ? null : prev));
        }
      }
    },
    [findSessionForTask, drawerContentTaskId, drawerContentText, onReadLogTail, showNotice],
  );

  const setTransientWakeupFeedback = useCallback((taskId: string, kind: WakeupActionFeedback) => {
    setWakeupFeedback({ taskId, kind });
    if (wakeupFeedbackTimerRef.current !== null) {
      clearTimeout(wakeupFeedbackTimerRef.current);
    }
    wakeupFeedbackTimerRef.current = setTimeout(() => {
      setWakeupFeedback(null);
      wakeupFeedbackTimerRef.current = null;
    }, FEEDBACK_RESET_MS);
  }, []);

  const handleWakeupTask = useCallback(
    async (task: TelemetryTask) => {
      const compositeId = getTaskCompositeId(task);
      const session = findSessionForTask(task);
      const prompt = buildWakeupPrompt(task, session);
      const allowDirectWakeup = canDirectWakeupTask({
        surfaceCaps,
        focusSource: snapshot?.focusSource,
        hostBoundSessionIds,
        taskConversationId: task.conversationId,
      });

      if (allowDirectWakeup && onSendWakeupMessage) {
        const lastSentAt = wakeupSentAtByTaskId[compositeId];
        if (lastSentAt !== undefined && lastSentAt + MANUAL_WAKEUP_COOLDOWN_MS > Date.now()) {
          return;
        }
        setWakeupBusyTaskId(compositeId);
        try {
          const res = await onSendWakeupMessage(prompt);
          if (res.ok) {
            const now = Date.now();
            setCooldownNowMs(now);
            setWakeupSentAtByTaskId((prev) => ({ ...prev, [compositeId]: now }));
            setTransientWakeupFeedback(compositeId, "sent");
            showNotice("Wakeup Sent", "ok");
            return;
          }
          const copyRes = await copyTextWithFallback(prompt);
          if (copyRes.ok) {
            setClipboardFallback(null);
          } else {
            setClipboardFallback({
              taskId: compositeId,
              label: "Wakeup prompt fallback preview",
              text: copyRes.fallbackText ?? prompt,
            });
          }
          setTransientWakeupFeedback(compositeId, "copied");
          showNotice(
            `Unable to send wakeup (${res.errorCode ?? "HOST_REJECTED"}) — copied wakeup prompt instead.`,
            "warn",
          );
          return;
        } finally {
          setWakeupBusyTaskId((prev) => (prev === compositeId ? null : prev));
        }
      }

      const copyRes = await copyTextWithFallback(prompt);
      if (copyRes.ok) {
        setClipboardFallback(null);
        setTransientWakeupFeedback(compositeId, "copied");
        showNotice("Copied Wakeup Prompt", "ok");
      } else {
        setClipboardFallback({
          taskId: compositeId,
          label: "Wakeup prompt fallback preview",
          text: copyRes.fallbackText ?? prompt,
        });
      }
    },
    [
      findSessionForTask,
      surfaceCaps,
      snapshot?.focusSource,
      hostBoundSessionIds,
      wakeupSentAtByTaskId,
      onSendWakeupMessage,
      setTransientWakeupFeedback,
      showNotice,
    ],
  );

  const handleToggleKillConfirm = useCallback((task: TelemetryTask) => {
    const compositeId = getTaskCompositeId(task);
    setConfirmingKillTaskId((prev) => (prev === compositeId ? null : compositeId));
  }, []);

  const handleConfirmKill = useCallback(
    async (task: TelemetryTask, targetPids: number[]) => {
      if (!onKillProcessTree || executingKillTaskId !== null) {
        return;
      }
      const compositeId = getTaskCompositeId(task);
      setExecutingKillTaskId(compositeId);
      try {
        const result = await onKillProcessTree({
          taskKey: task.taskKey,
          conversationId: task.conversationId,
          targetPids,
        });
        setConfirmingKillTaskId(null);
        setKillReceipts((prev) => ({
          ...prev,
          [compositeId]: result,
        }));
      } finally {
        setExecutingKillTaskId(null);
      }
    },
    [onKillProcessTree, executingKillTaskId],
  );

  const handleDismissKillReceipt = useCallback((taskId: string) => {
    setKillReceipts((prev) => {
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
  }, []);

  const canDirectEscalateCandidate = useCallback(
    (candidate: EscalationCandidate | undefined): boolean => {
      if (!candidate) {
        return false;
      }
      return (
        canDirectWakeupTask({
          surfaceCaps,
          focusSource: snapshot?.focusSource,
          hostBoundSessionIds,
          taskConversationId: candidate.conversationId,
        }) ||
        canDirectWakeupTask({
          surfaceCaps,
          focusSource: snapshot?.focusSource,
          hostBoundSessionIds,
          taskConversationId: candidate.rootSessionId,
        })
      );
    },
    [surfaceCaps, snapshot?.focusSource, hostBoundSessionIds],
  );

  const handleCopyEscalationPrompt = useCallback(
    async (candidate: EscalationCandidate) => {
      const copyRes = await copyTextWithFallback(candidate.suggestedPrompt);
      if (copyRes.ok) {
        setClipboardFallback(null);
        showNotice("Copied Wakeup Prompt", "ok");
      } else {
        setClipboardFallback({
          label: "Wakeup prompt fallback preview",
          text: copyRes.fallbackText ?? candidate.suggestedPrompt,
        });
      }
    },
    [showNotice],
  );

  const handleSendEscalation = useCallback(
    async (candidate: EscalationCandidate) => {
      const candidateKey = `${candidate.taskId}::${candidate.incidentFingerprint}`;
      if (!canDirectEscalateCandidate(candidate) || !onSendWakeupMessage) {
        await handleCopyEscalationPrompt(candidate);
        return;
      }
      setEscalationBusy(true);
      try {
        const sendRes = await onSendWakeupMessage(candidate.suggestedPrompt);
        if (sendRes.ok) {
          const matchingTask = allTasksSorted.find(
            (task) =>
              getTaskCompositeId(task) === candidate.taskId ||
              (task.conversationId === candidate.conversationId &&
                task.taskKey === candidate.taskKey),
          );
          const resolvedTaskId = matchingTask ? getTaskCompositeId(matchingTask) : candidate.taskId;
          const now = Date.now();
          setCooldownNowMs(now);
          setWakeupSentAtByTaskId((prev) => ({ ...prev, [resolvedTaskId]: now }));
          if (onRecordEscalation) {
            await onRecordEscalation({
              taskKey: candidate.taskKey,
              conversationId: candidate.conversationId,
              rootSessionId: candidate.rootSessionId,
              incidentFingerprint: candidate.incidentFingerprint,
              severityLevel: candidate.severityLevel,
              outcome: "sent",
            });
          }
          showNotice("Wakeup Sent", "ok");
          return;
        }

        setFailedEscalationKeys((prev) =>
          prev.includes(candidateKey) ? prev : [...prev, candidateKey],
        );
        const copyRes = await copyTextWithFallback(candidate.suggestedPrompt);
        if (!copyRes.ok) {
          setClipboardFallback({
            label: "Wakeup prompt fallback preview",
            text: copyRes.fallbackText ?? candidate.suggestedPrompt,
          });
        }
        showNotice(
          `Unable to send wakeup (${sendRes.errorCode ?? "HOST_REJECTED"}) — copied wakeup prompt instead.`,
          "warn",
        );
      } finally {
        setEscalationBusy(false);
      }
    },
    [
      allTasksSorted,
      canDirectEscalateCandidate,
      handleCopyEscalationPrompt,
      onSendWakeupMessage,
      onRecordEscalation,
      showNotice,
    ],
  );

  const handleCancelEscalation = useCallback(
    async (candidate: EscalationCandidate) => {
      if (!onRecordEscalation) {
        return;
      }
      setEscalationBusy(true);
      try {
        await onRecordEscalation({
          taskKey: candidate.taskKey,
          conversationId: candidate.conversationId,
          rootSessionId: candidate.rootSessionId,
          incidentFingerprint: candidate.incidentFingerprint,
          severityLevel: candidate.severityLevel,
          outcome: "cancelled",
        });
      } finally {
        setEscalationBusy(false);
      }
    },
    [onRecordEscalation],
  );

  const handleResetCircuitBreaker = useCallback(
    async (conversationId?: string) => {
      if (!onResetEscalation) {
        return;
      }
      setEscalationBusy(true);
      try {
        await onResetEscalation(conversationId);
        setFailedEscalationKeys([]);
      } finally {
        setEscalationBusy(false);
      }
    },
    [onResetEscalation],
  );

  const effectiveEscalation = useMemo<EscalationSnapshotState | undefined>(() => {
    const raw = snapshot?.escalation;
    if (!raw || failedEscalationKeys.length === 0) {
      return raw;
    }
    const failedSet = new Set(failedEscalationKeys);
    return {
      ...raw,
      readyCandidates: raw.readyCandidates.filter(
        (candidate) => !failedSet.has(`${candidate.taskId}::${candidate.incidentFingerprint}`),
      ),
    };
  }, [snapshot?.escalation, failedEscalationKeys]);

  const activeRootSessionId = useMemo(() => {
    const targetConvId =
      surface === "aux_pane" && pinnedSessionId ? pinnedSessionId : snapshot?.focusedConversationId;
    if (!targetConvId || !snapshot) {
      return undefined;
    }
    const focused = snapshot.sessions.find((session) => session.conversationId === targetConvId);
    return focused?.rootConversationId ?? targetConvId;
  }, [snapshot, surface, pinnedSessionId]);

  const handleDismissClipboardFallback = useCallback(() => {
    setClipboardFallback(null);
  }, []);

  const renderDrawerNode = (task: TelemetryTask): ReactNode => {
    const compositeId = getTaskCompositeId(task);
    if (renderDrawer) {
      const taskFallback =
        clipboardFallback?.taskId === compositeId
          ? { label: clipboardFallback.label, text: clipboardFallback.text }
          : null;
      return renderDrawer(task, {
        mode: drawerMode,
        inlineMaxHeightPx,
        onClose: handleCloseDrawer,
        onCopyJsonReport: () => handleCopyReport(task, "json"),
        copiedJsonFeedback: copiedJsonTaskId === compositeId,
        canOpenRawLog: surfaceCaps.canToggleAuxPane,
        onOpenRawLog: () => {
          void handleOpenRawLog(task);
        },
        clipboardFallback: taskFallback,
        onDismissClipboardFallback: handleDismissClipboardFallback,
      });
    }
    return drawerSlot ?? null;
  };

  const renderTaskClipboardFallback = (fallback: ClipboardFallbackState): ReactNode => (
    <div
      data-testid="task-clipboard-fallback"
      className="flex flex-col gap-2 rounded-lg border border-status-err-border bg-status-err-bg px-4 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-sm font-normal text-status-err">
          Clipboard write blocked by iframe sandbox. Select the redacted text below and press Ctrl+C
          to copy manually.
        </p>
        <button
          type="button"
          onClick={handleDismissClipboardFallback}
          className="inline-flex h-8 shrink-0 items-center rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold text-fg-1 transition-colors hover:bg-surface-3"
        >
          Dismiss Notice
        </button>
      </div>
      <textarea
        readOnly
        aria-label={fallback.label}
        value={fallback.text}
        onFocus={(event) => event.currentTarget.select()}
        rows={4}
        className="w-full rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
      />
    </div>
  );

  const renderTaskRow = (task: TelemetryTask) => {
    const compositeId = getTaskCompositeId(task);
    const isSelected = selectedTask !== null && getTaskCompositeId(selectedTask) === compositeId;
    const isConfirmingKill = confirmingKillTaskId === compositeId;
    const receipt = killReceipts[compositeId] ?? null;
    const canDirectWakeup = canDirectWakeupTask({
      surfaceCaps,
      focusSource: snapshot?.focusSource,
      hostBoundSessionIds,
      taskConversationId: task.conversationId,
    });
    const wakeupSentAt = wakeupSentAtByTaskId[compositeId];
    const wakeupCooldownRemainingMs =
      wakeupSentAt !== undefined
        ? Math.max(0, wakeupSentAt + MANUAL_WAKEUP_COOLDOWN_MS - cooldownNowMs)
        : 0;
    const wakeupCooldownSeconds =
      wakeupCooldownRemainingMs > 0 ? Math.ceil(wakeupCooldownRemainingMs / 1_000) : 0;
    const wakeupPreviouslySent = wakeupSentAt !== undefined;

    const actionSlotContent = renderTaskActions ? (
      renderTaskActions(task, surfaceCaps)
    ) : (
      <TaskActionBar
        task={task}
        surface={surface}
        surfaceCaps={surfaceCaps}
        canDirectWakeup={canDirectWakeup}
        confirmingKill={isConfirmingKill}
        copiedMarkdown={copiedMarkdownTaskId === compositeId}
        copyingMarkdown={copyingMarkdownTaskId === compositeId}
        wakeupFeedback={wakeupFeedback?.taskId === compositeId ? wakeupFeedback.kind : null}
        wakeupBusy={wakeupBusyTaskId === compositeId}
        wakeupCooldownSeconds={wakeupCooldownSeconds}
        wakeupPreviouslySent={wakeupPreviouslySent}
        onOpenRawLog={(target) => {
          void handleOpenRawLog(target);
        }}
        onWakeup={(target) => {
          void handleWakeupTask(target);
        }}
        onToggleKillConfirm={handleToggleKillConfirm}
        onCopyMarkdownReport={(target) => {
          void handleCopyReport(target, "markdown");
        }}
      />
    );

    const showKillFooter = surface !== "inline" && (isConfirmingKill || receipt !== null);
    const drawerHandlesTaskFallback = isSelected && Boolean(renderDrawer);
    const taskFallbackForFooter =
      clipboardFallback?.taskId === compositeId && !drawerHandlesTaskFallback
        ? clipboardFallback
        : null;

    const footerSlotContent =
      showKillFooter || taskFallbackForFooter !== null ? (
        <div className="flex flex-col gap-2">
          {showKillFooter ? (
            <KillConfirmBar
              task={task}
              confirming={isConfirmingKill}
              executing={executingKillTaskId === compositeId}
              receipt={receipt}
              canSendMessage={canDirectWakeup}
              onConfirmKill={(target, pids) => {
                void handleConfirmKill(target, pids);
              }}
              onKeepProcess={() => setConfirmingKillTaskId(null)}
              onDismissReceipt={() => handleDismissKillReceipt(compositeId)}
              onWakeup={(target) => {
                void handleWakeupTask(target);
              }}
              onRefresh={onRefresh}
            />
          ) : null}
          {taskFallbackForFooter ? renderTaskClipboardFallback(taskFallbackForFooter) : null}
        </div>
      ) : undefined;

    return (
      <div key={compositeId} data-task-item={compositeId} className="flex min-w-0 flex-col gap-2">
        <TaskCapsuleRow
          task={task}
          selected={isSelected}
          onSelect={handleToggleTask}
          triggerRef={(node) => {
            if (node) {
              triggerRefs.current.set(compositeId, node);
            } else {
              triggerRefs.current.delete(compositeId);
            }
          }}
          actionSlot={actionSlotContent}
          footerSlot={footerSlotContent}
        />
        {shouldRenderDrawerInPlace && isSelected ? renderDrawerNode(task) : null}
      </div>
    );
  };

  const renderWorkspaceFeedback = () => (
    <>
      {workspaceNotice ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="workspace-status-notice"
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2 text-xs font-semibold ${
            workspaceNotice.tone === "ok"
              ? "border-status-ok-border bg-status-ok-bg text-status-ok"
              : workspaceNotice.tone === "warn"
                ? "border-status-warn-border bg-status-warn-bg text-status-warn"
                : "border-status-info-border bg-status-info-bg text-status-info"
          }`}
        >
          <span className="min-w-0 flex-1">{workspaceNotice.text}</span>
          <button
            type="button"
            onClick={() => setWorkspaceNotice(null)}
            aria-label="Dismiss Notice"
            title="Dismiss Notice"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {clipboardFallback !== null && !clipboardFallback.taskId ? (
        <div
          data-testid="workspace-clipboard-fallback"
          className="flex flex-col gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 flex-1 text-sm font-normal text-status-err">
              Clipboard write blocked by iframe sandbox. Select the redacted text below and press
              Ctrl+C to copy manually.
            </p>
            <button
              type="button"
              onClick={handleDismissClipboardFallback}
              className="inline-flex h-8 shrink-0 items-center rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold text-fg-1 transition-colors hover:bg-surface-3"
            >
              Dismiss Notice
            </button>
          </div>
          <textarea
            readOnly
            aria-label={clipboardFallback.label}
            value={clipboardFallback.text}
            onFocus={(event) => event.currentTarget.select()}
            rows={4}
            className="w-full rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
          />
        </div>
      ) : null}
    </>
  );

  const canDirectEscalate = useMemo(() => {
    if (surface === "inline" || effectiveEscalation?.enabled !== true) {
      return false;
    }
    return canDirectEscalateCandidate(effectiveEscalation.readyCandidates[0]);
  }, [surface, effectiveEscalation, canDirectEscalateCandidate]);

  const renderAutoEscalateBanner = () =>
    surface !== "inline" ? (
      <AutoEscalateBanner
        surface={surface}
        escalation={effectiveEscalation}
        canSendMessage={canDirectEscalate}
        activeRootSessionId={activeRootSessionId}
        onSendEscalation={handleSendEscalation}
        onCancelEscalation={handleCancelEscalation}
        onCopyWakeupPrompt={handleCopyEscalationPrompt}
        onResetCircuitBreaker={handleResetCircuitBreaker}
        busy={escalationBusy}
      />
    ) : null;

  const renderScopeBar = () => {
    if (!isScopedSurface && !(surface === "aux_pane" && olderSessionOptions.length > 0)) {
      return null;
    }
    const autoFocusedMeta = snapshot?.focusedConversationId
      ? (snapshot.sessions.find((s) => s.conversationId === snapshot.focusedConversationId) ?? {
          conversationId: snapshot.focusedConversationId,
        })
      : null;
    const autoFocusedLabel = autoFocusedMeta
      ? formatSessionHeaderLabel(autoFocusedMeta)
      : "Current Session";
    const focusedLabel = focusedSessionMeta
      ? formatSessionHeaderLabel(focusedSessionMeta)
      : "Current Session";
    const totalSelectableSessions = globalSessionOptions.length + olderSessionOptions.length;
    const isHostBound = snapshot?.focusSource === "host";
    const isPinned = !isHostBound && Boolean(pinnedSessionId);
    const showSessionPicker =
      surface === "aux_pane" &&
      scopeMode === "focused" &&
      !isHostBound &&
      totalSelectableSessions >= 2;
    const showQuickPills =
      surface === "aux_pane" &&
      scopeMode === "focused" &&
      !isHostBound &&
      fullForest !== null &&
      fullForest.roots.length >= 2;
    const quickPillRoots = showQuickPills && fullForest ? fullForest.roots.slice(0, 6) : [];
    const hasSelectedOlder =
      Boolean(pinnedSessionId) &&
      olderSessionOptions.some((opt) => opt.conversationId === pinnedSessionId);
    const activeSelectableOptions = globalSessionOptions.filter(
      (opt) => pinnedSessionId !== "" || opt.conversationId !== snapshot?.focusedConversationId,
    );
    const autoOptionLabel = pinnedSessionId ? "Auto (Latest Active)" : autoFocusedLabel;

    return (
      <div className="flex flex-col gap-2 px-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {showSessionPicker ? (
            <select
              aria-label="Switch focused session"
              value={
                pinnedSessionId &&
                (activePinnedRoot ||
                  hasSelectedOlder ||
                  globalSessionOptions.some((opt) => opt.conversationId === pinnedSessionId))
                  ? pinnedSessionId
                  : ""
              }
              onChange={(event) => handlePinSessionChange(event.target.value)}
              className="h-8 min-w-0 flex-1 truncate rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold text-fg-1"
            >
              <option value="">{autoOptionLabel}</option>
              {olderSessionOptions.length > 0 ? (
                <>
                  {activeSelectableOptions.length > 0 ? (
                    <optgroup label="Active Sessions (24h)">
                      {activeSelectableOptions.map((opt) => (
                        <option key={opt.conversationId} value={opt.conversationId}>
                          {opt.label}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  <optgroup label="Older Sessions">
                    {olderSessionOptions.map((opt) => (
                      <option key={opt.conversationId} value={opt.conversationId}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                </>
              ) : (
                activeSelectableOptions.map((opt) => (
                  <option key={opt.conversationId} value={opt.conversationId}>
                    {opt.label}
                  </option>
                ))
              )}
            </select>
          ) : (
            <span
              className="min-w-0 flex-1 truncate text-xs font-semibold text-fg-2"
              title={scopeMode === "focused" ? focusedLabel : "All Active Sessions"}
            >
              {scopeMode === "focused" ? focusedLabel : "All Active Sessions"}
            </span>
          )}

          {surface === "aux_pane" ? (
            <div className="flex shrink-0 items-center gap-1">
              <span
                data-testid="focus-source-badge"
                className={`whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none ${
                  isHostBound
                    ? "border-status-ok-border bg-status-ok-bg text-status-ok"
                    : isPinned
                      ? "border-accent bg-surface-1 text-accent"
                      : "border-line-1 bg-surface-2 text-fg-2"
                }`}
              >
                {isHostBound ? "Host Bound" : isPinned ? "Pinned" : "Follow Latest"}
              </span>
              {isPinned ? (
                <button
                  type="button"
                  onClick={() => handlePinSessionChange("")}
                  className="whitespace-nowrap rounded border border-line-1 bg-surface-1 px-2 py-1 text-xs font-semibold leading-none text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
                >
                  Follow Latest
                </button>
              ) : null}
            </div>
          ) : null}

          <fieldset
            aria-label="Task Scope"
            className="m-0 flex shrink-0 items-center gap-1 border-0 p-0"
          >
            <button
              type="button"
              onClick={() => setScopeMode("focused")}
              aria-pressed={scopeMode === "focused"}
              className={`whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none transition-colors ${
                scopeMode === "focused"
                  ? "border-accent bg-surface-1 text-accent"
                  : "border-line-1 bg-surface-2 text-fg-2 hover:bg-surface-3"
              }`}
            >
              Current Session ({scopedTasks.length})
            </button>
            <button
              type="button"
              onClick={() => setScopeMode("all")}
              aria-pressed={scopeMode === "all"}
              className={`whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none transition-colors ${
                scopeMode === "all"
                  ? "border-accent bg-surface-1 text-accent"
                  : "border-line-1 bg-surface-2 text-fg-2 hover:bg-surface-3"
              }`}
            >
              All Sessions ({allTasksSorted.length})
            </button>
          </fieldset>
        </div>

        {quickPillRoots.length >= 2 ? (
          <fieldset
            data-testid="session-quick-pills"
            className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
            aria-label="Quick Session Switcher"
          >
            {quickPillRoots.map((root) => {
              const rootTasks = collectForestTasks([root]);
              const tone = resolveSessionPillTone(root, rootTasks);
              const isSelected = pinnedSessionId === root.conversationId;
              const pillLabel = formatSessionPillLabel(root);
              const fullLabel = formatSessionHeaderLabel({
                workspaceName: root.workspaceName,
                title: root.session
                  ? root.session.title
                  : root.title === root.conversationId
                    ? undefined
                    : root.title,
                conversationId: root.conversationId,
              });

              return (
                <button
                  key={root.conversationId}
                  type="button"
                  aria-pressed={isSelected}
                  title={fullLabel}
                  onClick={() => handlePinSessionChange(isSelected ? "" : root.conversationId)}
                  className={`inline-flex min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold leading-none transition-colors ${
                    isSelected
                      ? "border-accent bg-surface-1 text-accent"
                      : "border-line-1 bg-surface-2 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
                  }`}
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${sessionPillDotClass(tone)}`}
                    aria-hidden="true"
                  />
                  <span className="max-w-[140px] truncate">{pillLabel}</span>
                  <span className="font-mono text-fg-3">({rootTasks.length})</span>
                </button>
              );
            })}
          </fieldset>
        ) : null}
      </div>
    );
  };

  const renderErrorBanner = () =>
    errorCode ? (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4 text-sm font-normal text-status-err"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <AlertTriangle className="mt-1 h-4 w-4 shrink-0 text-status-err" aria-hidden="true" />
          <span className="min-w-0">
            Telemetry fetch failed ({errorCode}). Verify &quot;agy-vitals_core&quot; is running in
            Antigravity MCP Servers, then click &quot;Refresh Telemetry&quot; to retry.
          </span>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshSpinning}
          className="inline-flex shrink-0 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
        >
          <RefreshCw
            size={16}
            className={refreshSpinning ? "vitals-spin" : undefined}
            onAnimationIteration={handleRefreshAnimationIteration}
            aria-hidden="true"
          />
          <span>Refresh Telemetry</span>
        </button>
      </div>
    ) : null;

  const renderFocusedEmptyState = () => (
    <section
      aria-label="Active Background Tasks"
      className="flex min-w-0 flex-col items-center justify-center gap-4 rounded-lg border border-line-1 bg-surface-2 px-4 py-8 text-center"
    >
      <Activity size={24} className="text-fg-3" aria-hidden="true" />
      <div className="flex max-w-[480px] flex-col gap-2">
        <h2 className="text-lg font-semibold text-fg-1">No Current Session Tasks</h2>
        <p className="text-sm font-normal text-fg-2">
          This session has no background commands or subagent tasks yet, while{" "}
          {allTasksSorted.length} task(s) are active in other sessions.
        </p>
      </div>
      <button
        type="button"
        onClick={() => setScopeMode("all")}
        className="inline-flex items-center gap-2 rounded bg-accent px-4 py-2 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90"
      >
        <span>Show All Sessions ({allTasksSorted.length})</span>
      </button>
    </section>
  );

  const renderNoMatchingState = (totalScopeTaskCount: number) => (
    <section
      aria-label="Active Background Tasks"
      className="flex min-w-0 flex-col items-center justify-center gap-4 rounded-lg border border-line-1 bg-surface-2 px-4 py-8 text-center"
    >
      <Filter size={24} className="text-fg-3" aria-hidden="true" />
      <div className="flex max-w-[480px] flex-col gap-2">
        <h2 className="text-lg font-semibold text-fg-1">No Matching Tasks</h2>
        <p className="text-sm font-normal text-fg-2">
          No tasks match the active health filter, session selection, or search query. Click
          &quot;Reset Filters&quot; to view all {totalScopeTaskCount} tasks.
        </p>
      </div>
      <button
        type="button"
        onClick={handleResetAllFilters}
        className="inline-flex items-center gap-2 rounded bg-accent px-4 py-2 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90"
      >
        <span>Reset Filters</span>
      </button>
    </section>
  );

  if (loading && snapshot === null) {
    return (
      <div className="flex w-full min-w-0 flex-col gap-4">
        {renderErrorBanner()}
        <TelemetrySummaryBar snapshot={null} loading={true} />
        <section
          aria-label="Active Background Tasks"
          aria-busy="true"
          className="flex min-w-0 flex-col gap-2"
        >
          {["skeleton-1", "skeleton-2", "skeleton-3"].map((id) => (
            <div
              key={id}
              className="flex flex-col gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="h-4 w-48 animate-pulse rounded bg-surface-3" />
                <div className="h-4 w-24 animate-pulse rounded bg-surface-3" />
              </div>
            </div>
          ))}
        </section>
      </div>
    );
  }

  if (
    snapshot === null ||
    fullForest === null ||
    scopedForest === null ||
    filteredForest === null
  ) {
    return <div className="flex w-full min-w-0 flex-col gap-4">{renderErrorBanner()}</div>;
  }

  const fullHasContent = forestHasRenderableContent(
    fullForest.roots,
    allTasksSorted.length,
    fullForest.totalPendingApprovalCount,
  );

  if (!fullHasContent) {
    return (
      <div className="flex w-full min-w-0 flex-col gap-4">
        {renderErrorBanner()}
        <TelemetrySummaryBar
          snapshot={snapshot}
          loading={loading}
          activeFilter={activeHealthFilter}
          onFilterChange={handleHealthFilterChange}
        />
        {surface === "aux_pane" && olderSessionOptions.length > 0 ? renderScopeBar() : null}
        <section
          aria-label="Active Background Tasks"
          className="flex min-w-0 flex-col items-center justify-center gap-4 rounded-lg border border-line-1 bg-surface-2 px-4 py-12 text-center"
        >
          <Activity size={24} className="text-fg-3" aria-hidden="true" />
          <div className="flex max-w-[480px] flex-col gap-2">
            <h2 className="text-lg font-semibold text-fg-1">No Active Background Tasks</h2>
            <p className="text-sm font-normal text-fg-2">
              No background commands or subagent tasks detected within the active 24-hour window
              (max 20 sessions). Start a background task in Antigravity or click &quot;Refresh
              Telemetry&quot; to rescan .system_generated/.
            </p>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshSpinning}
            className="inline-flex items-center gap-2 rounded bg-accent px-4 py-2 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            <RefreshCw
              size={16}
              className={refreshSpinning ? "vitals-spin" : undefined}
              onAnimationIteration={handleRefreshAnimationIteration}
              aria-hidden="true"
            />
            <span>Refresh Telemetry</span>
          </button>
        </section>
      </div>
    );
  }

  if (surface === "global") {
    const hasActiveGlobalFilters =
      activeHealthFilter !== "all" || globalSessionId !== "all" || globalKeyword.trim().length > 0;

    return (
      <div className="flex w-full min-w-0 flex-col gap-4">
        {renderErrorBanner()}
        <TelemetrySummaryBar
          snapshot={snapshot}
          loading={loading}
          activeFilter={activeHealthFilter}
          onFilterChange={handleHealthFilterChange}
        />
        {renderAutoEscalateBanner()}
        {renderWorkspaceFeedback()}
        <GlobalFilterBar
          sessions={globalSessionOptions}
          selectedSessionId={globalSessionId}
          keyword={globalKeyword}
          hasActiveFilters={hasActiveGlobalFilters}
          matchedTaskCount={filteredTasks.length}
          totalTaskCount={allTasksSorted.length}
          onSessionChange={setGlobalSessionId}
          onKeywordChange={setGlobalKeyword}
          onResetFilters={handleResetAllFilters}
        />

        <div className="flex min-w-0 flex-col gap-4 min-[800px]:flex-row min-[800px]:items-start">
          {filteredForest.roots.length === 0 ? (
            <div className="min-w-0 flex-1">{renderNoMatchingState(allTasksSorted.length)}</div>
          ) : (
            <section
              aria-label="Active Background Tasks"
              className="flex min-w-0 flex-1 flex-col gap-6"
            >
              <LineageTree
                roots={filteredForest.roots}
                activeHealthFilter={activeHealthFilter}
                collapseTerminalDefault={collapseTerminalDefault}
                showRootHeader={true}
                renderTaskRow={renderTaskRow}
              />
            </section>
          )}

          {selectedTask && isWideGlobalViewport ? (
            <div className="w-full shrink-0 min-[800px]:w-[480px] min-[800px]:max-w-[55vw]">
              {renderDrawerNode(selectedTask)}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const scopeHasContent = forestHasRenderableContent(
    scopedForest.roots,
    scopedTasks.length,
    scopedForest.totalPendingApprovalCount,
  );
  const scopeTaskCount =
    isScopedSurface && scopeMode === "focused" ? scopedTasks.length : allTasksSorted.length;

  if (surface === "inline") {
    const hasHiddenTasks = filteredTasks.length > INLINE_VISIBLE_TASK_LIMIT;
    const visibleTasks = showAllInline
      ? filteredTasks
      : filteredTasks.slice(0, INLINE_VISIBLE_TASK_LIMIT);
    const hiddenCount = filteredTasks.length - INLINE_VISIBLE_TASK_LIMIT;

    return (
      <div className="flex w-full min-w-0 flex-col gap-2">
        {renderErrorBanner()}
        <TelemetrySummaryBar
          snapshot={snapshot}
          loading={loading}
          activeFilter={activeHealthFilter}
          onFilterChange={handleHealthFilterChange}
          countsOverride={summaryCountsOverride}
        />
        {renderWorkspaceFeedback()}
        {renderScopeBar()}
        {isScopedSurface && scopeMode === "focused" && !scopeHasContent ? (
          renderFocusedEmptyState()
        ) : filteredTasks.length === 0 ? (
          (activeHealthFilter === "all" ||
            activeHealthFilter === "alerts" ||
            activeHealthFilter === "NEEDS_APPROVAL") &&
          filteredForest.roots.length > 0 ? (
            <section aria-label="Active Background Tasks" className="flex min-w-0 flex-col gap-2">
              <LineageTree
                roots={filteredForest.roots}
                activeHealthFilter={activeHealthFilter}
                collapseTerminalDefault={collapseTerminalDefault}
                showRootHeader={filteredForest.roots.some(
                  (root) => root.subtreePendingApprovalCount > 0 || root.undeliveredCount > 0,
                )}
                renderTaskRow={renderTaskRow}
              />
            </section>
          ) : (
            renderNoMatchingState(scopeTaskCount)
          )
        ) : (
          <>
            <section aria-label="Active Background Tasks" className="flex min-w-0 flex-col gap-2">
              {visibleTasks.map(renderTaskRow)}
            </section>
            {hasHiddenTasks ? (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => setShowAllInline((prev) => !prev)}
                  className="rounded border border-line-1 bg-surface-2 px-4 py-2 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
                >
                  {showAllInline ? "Show Fewer Tasks" : `Show ${hiddenCount} More Tasks`}
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    );
  }

  const showAuxRootHeader =
    scopeMode === "all" ||
    !isScopedSurface ||
    filteredForest.roots.length > 1 ||
    filteredForest.roots.some(
      (root) =>
        root.kind !== "root" || root.subtreePendingApprovalCount > 0 || root.undeliveredCount > 0,
    );

  return (
    <div className="flex w-full min-w-0 flex-col gap-4">
      {renderErrorBanner()}
      <TelemetrySummaryBar
        snapshot={snapshot}
        loading={loading}
        activeFilter={activeHealthFilter}
        onFilterChange={handleHealthFilterChange}
        countsOverride={summaryCountsOverride}
      />
      {renderAutoEscalateBanner()}
      {renderWorkspaceFeedback()}
      {renderScopeBar()}
      {isScopedSurface && scopeMode === "focused" && !scopeHasContent ? (
        renderFocusedEmptyState()
      ) : filteredForest.roots.length === 0 ? (
        renderNoMatchingState(scopeTaskCount)
      ) : (
        <section aria-label="Active Background Tasks" className="flex min-w-0 flex-col gap-2">
          <LineageTree
            roots={filteredForest.roots}
            activeHealthFilter={activeHealthFilter}
            collapseTerminalDefault={collapseTerminalDefault}
            showRootHeader={showAuxRootHeader}
            renderTaskRow={renderTaskRow}
          />
        </section>
      )}
    </div>
  );
}
