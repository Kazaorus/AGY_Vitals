import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  Copy,
  ExternalLink,
  FileJson,
  FileText,
  Maximize2,
  Minimize2,
  RefreshCw,
  WrapText,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  getTaskCompositeId,
  INLINE_DRAWER_MAX_HEIGHT_PX,
  parseAnsiLogText,
  redactLogForCopy,
  type SurfaceType,
  type TaskHealthDiagnostics,
  type TelemetryTask,
} from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { copyTextWithFallback } from "../bridge/clipboard";
import { useI18n } from "../i18n/I18nProvider";
import { AnsiLogLine } from "./AnsiLogLine";
import {
  formatBytes,
  getEffectiveTaskStatusPresentation,
  getSubagentTaskBadgePrefix,
} from "./TaskCapsuleRow";

export type ClipboardFallbackKind = "log" | "json" | "markdown" | "wakeup" | "context";

export interface DrawerClipboardFallback {
  kind?: ClipboardFallbackKind;
  label: string;
  text: string;
}

export interface LiveLogDrawerProps {
  task: TelemetryTask;
  surface: SurfaceType;
  layoutMode: "inline" | "bottom" | "side";
  inlineMaxHeightPx?: number;
  content: string;
  startOffset: number;
  endOffset: number;
  totalBytes: number;
  hasEarlier: boolean;
  truncated: boolean;
  loadingInitial: boolean;
  loadingEarlier: boolean;
  errorCode: string | null;
  autoFollow: boolean;
  wrapLines?: boolean;
  pendingNewBytes?: number;
  onAutoFollowChange: (next: boolean) => void;
  onLoadEarlier: () => void;
  onRefresh: () => void;
  onClose: () => void;
  onCopyJsonReport?: () => Promise<void> | void;
  copiedJsonFeedback?: boolean;
  canOpenRawLog?: boolean;
  onOpenRawLog?: () => void;
  clipboardFallback?: DrawerClipboardFallback | null;
  onDismissClipboardFallback?: () => void;
}

const AUTO_FOLLOW_PAUSE_THRESHOLD_PX = 24;
const COPY_FEEDBACK_DURATION_MS = 2_000;

function formatByteRangeHint(
  startOffset: number,
  endOffset: number,
  totalBytes: number,
  hasEarlier: boolean,
  t: I18nTranslator,
): string {
  if (totalBytes === 0 && endOffset === 0) {
    return t("drawer.byteRange.empty");
  }
  if (!hasEarlier) {
    return t("drawer.byteRange.fromStart", {
      start: formatBytes(startOffset),
      end: formatBytes(endOffset),
    });
  }
  return t("drawer.byteRange.bounded", {
    start: formatBytes(startOffset),
    end: formatBytes(endOffset),
    total: formatBytes(totalBytes),
    earlier: formatBytes(startOffset),
  });
}

function getDrawerContainerClass(
  layoutMode: LiveLogDrawerProps["layoutMode"],
  expandedFullHeight: boolean,
): string {
  const base =
    "relative flex min-w-0 flex-col overflow-hidden rounded-lg border border-line-1 bg-surface-1";
  if (layoutMode === "inline") {
    return base;
  }
  if (layoutMode === "side") {
    return `${base} h-[calc(100vh-48px)]`;
  }
  return expandedFullHeight ? `${base} max-h-[75vh]` : `${base} max-h-[360px]`;
}

function formatDrawerHealthSummary(health: TaskHealthDiagnostics, t: I18nTranslator): string {
  const parts: string[] = [t("drawer.healthPrefix", { healthState: health.healthState })];
  if (health.rootCause) {
    parts.push(health.rootCause);
  }
  const tree = health.processTree;
  if (tree?.rootPid !== undefined) {
    if (tree.orphanPids.length > 0) {
      parts.push(
        tree.orphanPids.length > 1
          ? t("drawer.healthOrphanMultiple", {
              pid: tree.rootPid,
              count: tree.orphanPids.length,
            })
          : t("drawer.healthOrphanSingle", { pid: tree.rootPid }),
      );
    } else if (tree.descendantPids.length > 0) {
      parts.push(
        t("drawer.healthDescendants", {
          pid: tree.rootPid,
          count: tree.descendantPids.length,
        }),
      );
    } else {
      parts.push(`PID ${tree.rootPid}`);
    }
  } else if (tree && tree.orphanPids.length > 0) {
    parts.push(t("drawer.healthOrphansList", { pids: tree.orphanPids.join(", ") }));
  }

  if (health.listeningPorts.length > 0) {
    const ports = health.listeningPorts
      .slice(0, 4)
      .map((port) => `:${port.localPort}`)
      .join(", ");
    parts.push(t("drawer.healthPorts", { ports }));
  }

  const wslGuest = health.wslGuest;
  if (wslGuest) {
    if (wslGuest.probeStatus === "ok") {
      if (wslGuest.distro) {
        parts.push(t("drawer.healthWslDistro", { distro: wslGuest.distro }));
      }
      if (wslGuest.leafComm && wslGuest.leafPid !== undefined) {
        parts.push(t("drawer.healthWslLeaf", { comm: wslGuest.leafComm, pid: wslGuest.leafPid }));
      }
      if (wslGuest.wchan) {
        parts.push(t("drawer.healthWslWchan", { wchan: wslGuest.wchan }));
      }
      if (wslGuest.stdinKind) {
        parts.push(t("drawer.healthWslStdin", { stdinKind: wslGuest.stdinKind }));
      }
      if (wslGuest.establishedTcpCount !== undefined) {
        parts.push(t("drawer.healthWslTcp", { tcpCount: wslGuest.establishedTcpCount }));
      }
    } else {
      parts.push(t("drawer.healthWslFallback", { status: wslGuest.probeStatus }));
    }
  }

  if (health.probeMode === "noop_fallback") {
    parts.push(t("drawer.healthFallback"));
  }

  return parts.join(" · ");
}

/**
 * Surface-adaptive embedded ANSI log tail drawer with explicit 32 KB pagination,
 * Auto-Follow pause/resume, line-wrap toggle, and <USER>-redacted clipboard copy (D-04..D-07).
 */
export function LiveLogDrawer({
  task,
  surface: _surface,
  layoutMode,
  inlineMaxHeightPx = INLINE_DRAWER_MAX_HEIGHT_PX,
  content,
  startOffset,
  endOffset,
  totalBytes,
  hasEarlier,
  truncated,
  loadingInitial,
  loadingEarlier,
  errorCode,
  autoFollow,
  wrapLines = true,
  pendingNewBytes = 0,
  onAutoFollowChange,
  onLoadEarlier,
  onRefresh,
  onClose,
  onCopyJsonReport,
  copiedJsonFeedback = false,
  canOpenRawLog = false,
  onOpenRawLog,
  clipboardFallback: externalClipboardFallback = null,
  onDismissClipboardFallback,
}: LiveLogDrawerProps) {
  const { t } = useI18n();
  const [effectiveWrapLines, setEffectiveWrapLines] = useState(wrapLines);
  const [expandedFullHeight, setExpandedFullHeight] = useState(false);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [localFallback, setLocalFallback] = useState<DrawerClipboardFallback | null>(null);

  const viewportRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const taskId = getTaskCompositeId(task);
  const prevSyncKeyRef = useRef<{ taskId: string; wrapLines: boolean }>({ taskId, wrapLines });

  useEffect(() => {
    if (
      prevSyncKeyRef.current.taskId !== taskId ||
      prevSyncKeyRef.current.wrapLines !== wrapLines
    ) {
      const taskChanged = prevSyncKeyRef.current.taskId !== taskId;
      prevSyncKeyRef.current = { taskId, wrapLines };
      setEffectiveWrapLines(wrapLines);
      if (taskChanged) {
        setLocalFallback(null);
      }
    }
  }, [taskId, wrapLines]);

  useEffect(() => {
    if (externalClipboardFallback) {
      setLocalFallback(null);
    }
  }, [externalClipboardFallback]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  const parsedLines = useMemo(() => parseAnsiLogText(content), [content]);
  const lineCount = parsedLines.length;

  useEffect(() => {
    if (!autoFollow || lineCount < 0) {
      return;
    }
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [autoFollow, lineCount]);
  const statusPresentation = getEffectiveTaskStatusPresentation(task, t);
  const subagentPrefix = getSubagentTaskBadgePrefix(task);
  const byteRangeHint = formatByteRangeHint(startOffset, endOffset, totalBytes, hasEarlier, t);
  const healthSummaryText = task.health ? formatDrawerHealthSummary(task.health, t) : null;
  const opaqueBoundaryKind =
    task.health?.boundaryKind && task.health.boundaryKind !== "none"
      ? task.health.boundaryKind
      : null;
  const exitDeliveryPending = task.health?.exitDeliveryPending === true;

  const handleViewportScroll = () => {
    const el = viewportRef.current;
    if (!el) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (autoFollow && distanceFromBottom > AUTO_FOLLOW_PAUSE_THRESHOLD_PX) {
      onAutoFollowChange(false);
    }
  };

  const handleResumeAutoFollow = () => {
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    onAutoFollowChange(true);
  };

  const activeFallback = localFallback ?? externalClipboardFallback;

  const handleDismissFallback = () => {
    setLocalFallback(null);
    onDismissClipboardFallback?.();
  };

  const handleCopyRedacted = async () => {
    const redacted = redactLogForCopy(content);
    setLocalFallback(null);
    onDismissClipboardFallback?.();

    const result = await copyTextWithFallback(redacted);
    if (result.ok) {
      setCopiedFeedback(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedFeedback(false);
      }, COPY_FEEDBACK_DURATION_MS);
    } else {
      setCopiedFeedback(false);
      setLocalFallback({
        kind: "log",
        label: t("drawer.clipboardFallback.logLabel"),
        text: result.fallbackText ?? redacted,
      });
    }
  };

  const loadEarlierLabel = loadingEarlier
    ? t("drawer.loadingEarlier")
    : hasEarlier
      ? t("drawer.loadEarlier")
      : t("drawer.startOfLog");

  const containerClass = getDrawerContainerClass(layoutMode, expandedFullHeight);
  const isMissingUncreatedLog = !task.logExists && errorCode === "FILE_NOT_FOUND";
  const hasFatalReadError = Boolean(errorCode) && !isMissingUncreatedLog;
  const isNoLogYetEmpty =
    !hasFatalReadError &&
    !loadingInitial &&
    (isMissingUncreatedLog || (!task.logExists && totalBytes === 0 && content.length === 0));

  const autoFollowLabel = t("drawer.toggleAutoFollow");
  const lineWrapLabel = t("drawer.toggleLineWrap");
  const copyRedactedLabel = t("drawer.copyRedactedLog");
  const copiedRedactedLabel = t("drawer.copiedRedactedLog");
  const copyJsonReportLabel = t("drawer.copyJsonReport");
  const copiedJsonLabel = t("drawer.copiedJson");
  const openRawLogLabel = t("drawer.openRawLog");
  const heightToggleLabel = expandedFullHeight
    ? t("drawer.restoreDrawerHeight")
    : t("drawer.expandFullHeight");
  const closeDrawerLabel = t("drawer.closeDrawer");
  const drawerAriaLabel = t("drawer.ariaLabel");
  const isLogFallback =
    activeFallback !== null &&
    (activeFallback.kind === "log" ||
      (activeFallback.kind === undefined &&
        activeFallback.label === "Redacted log fallback preview"));

  const drawerBody = (
    <>
      {/* Layer 1: Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-1 bg-surface-2 px-4 py-2">
        <div className="flex min-w-[min(100%,260px)] flex-1 basis-[280px] flex-col gap-1 overflow-hidden">
          <div className="flex min-w-0 items-center gap-2 overflow-hidden">
            <span
              title={task.taskKey}
              className="inline-flex shrink-0 items-center whitespace-nowrap rounded border border-line-1 bg-surface-1 px-2 py-1 font-mono text-xs font-semibold leading-none text-fg-2"
            >
              {subagentPrefix ? (
                <>
                  <span className="text-fg-3" aria-hidden="true">
                    {subagentPrefix}/
                  </span>
                  <span className="shrink-0">task-{task.taskStepIndex}</span>
                </>
              ) : (
                `task-${task.taskStepIndex}`
              )}
            </span>
            <h3 className="min-w-0 truncate text-lg font-semibold text-fg-1" title={task.title}>
              {task.title}
            </h3>
            <span
              title={task.health?.healthState ?? statusPresentation.label}
              className={`shrink-0 whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none ${statusPresentation.badgeClass}`}
            >
              {statusPresentation.label}
            </span>
          </div>
          {task.logPath ? (
            <span
              className="min-w-0 truncate font-mono text-xs font-normal text-fg-3"
              title={task.logPath}
            >
              {task.logPath}
            </span>
          ) : null}
          {healthSummaryText ? (
            <span
              data-testid="drawer-health-summary"
              className="min-w-0 truncate font-mono text-xs font-normal text-fg-2"
              title={healthSummaryText}
            >
              {healthSummaryText}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onAutoFollowChange(!autoFollow)}
            aria-label={autoFollowLabel}
            title={autoFollowLabel}
            aria-pressed={autoFollow}
            className={`inline-flex h-8 items-center gap-1 rounded border px-2 text-xs font-semibold transition-colors ${
              autoFollow
                ? "border-accent bg-surface-1 text-accent"
                : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
            }`}
          >
            <span
              className={
                autoFollow
                  ? "vitals-pulse-dot bg-status-ok"
                  : "inline-block h-2 w-2 rounded-full bg-fg-3"
              }
              aria-hidden="true"
            />
            <span>{autoFollow ? t("drawer.following") : t("drawer.paused")}</span>
          </button>

          <button
            type="button"
            onClick={() => setEffectiveWrapLines((prev) => !prev)}
            aria-label={lineWrapLabel}
            title={lineWrapLabel}
            aria-pressed={effectiveWrapLines}
            className={`flex h-8 w-8 items-center justify-center rounded border transition-colors ${
              effectiveWrapLines
                ? "border-accent bg-surface-1 text-accent"
                : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
            }`}
          >
            <WrapText size={16} aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => {
              void handleCopyRedacted();
            }}
            aria-label={copyRedactedLabel}
            title={copiedFeedback ? copiedRedactedLabel : copyRedactedLabel}
            className="inline-flex h-8 items-center gap-1 rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold text-fg-1 transition-colors hover:bg-surface-3"
          >
            {copiedFeedback ? (
              <Check size={16} className="text-status-ok" aria-hidden="true" />
            ) : (
              <Copy size={16} aria-hidden="true" />
            )}
            <span>{copiedFeedback ? copiedRedactedLabel : copyRedactedLabel}</span>
          </button>

          {onCopyJsonReport ? (
            <button
              type="button"
              onClick={() => {
                setLocalFallback(null);
                void onCopyJsonReport();
              }}
              aria-label={copyJsonReportLabel}
              title={copiedJsonFeedback ? copiedJsonLabel : copyJsonReportLabel}
              className={`inline-flex h-8 items-center gap-1 rounded border px-2 text-xs font-semibold transition-colors ${
                copiedJsonFeedback
                  ? "border-status-ok-border bg-status-ok-bg text-status-ok"
                  : "border-line-1 bg-surface-1 text-fg-1 hover:bg-surface-3"
              }`}
            >
              {copiedJsonFeedback ? (
                <Check size={16} className="text-status-ok" aria-hidden="true" />
              ) : (
                <FileJson size={16} aria-hidden="true" />
              )}
              <span>{copiedJsonFeedback ? copiedJsonLabel : t("drawer.copyJson")}</span>
            </button>
          ) : null}

          {canOpenRawLog && task.logFileUri && onOpenRawLog ? (
            <button
              type="button"
              onClick={onOpenRawLog}
              aria-label={openRawLogLabel}
              title={openRawLogLabel}
              className="flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            >
              <ExternalLink size={16} aria-hidden="true" />
            </button>
          ) : null}

          {layoutMode !== "inline" ? (
            <button
              type="button"
              onClick={() => setExpandedFullHeight((prev) => !prev)}
              aria-label={heightToggleLabel}
              title={heightToggleLabel}
              className="flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            >
              {expandedFullHeight ? (
                <Minimize2 size={16} aria-hidden="true" />
              ) : (
                <Maximize2 size={16} aria-hidden="true" />
              )}
            </button>
          ) : null}

          <button
            type="button"
            onClick={onClose}
            aria-label={closeDrawerLabel}
            title={closeDrawerLabel}
            className="flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Layer 2: Pagination & Byte-Range Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-1 bg-surface-2 px-4 py-2">
        <button
          type="button"
          onClick={onLoadEarlier}
          disabled={loadingEarlier || !hasEarlier || loadingInitial}
          className="inline-flex items-center gap-2 rounded border border-accent bg-accent px-4 py-2 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:border-line-1 disabled:bg-surface-3 disabled:text-fg-3 disabled:opacity-50"
        >
          <span>{loadEarlierLabel}</span>
        </button>

        <span className="font-mono text-xs font-semibold text-fg-2">{byteRangeHint}</span>
      </div>

      {truncated ? (
        <div
          role="status"
          className="border-b border-status-info-border bg-status-info-bg px-4 py-1 text-xs font-semibold text-status-info"
        >
          {t("drawer.truncatedNotice")}
        </div>
      ) : null}

      {opaqueBoundaryKind ? (
        <div
          role="status"
          data-testid="drawer-boundary-hint"
          className="border-b border-status-info-border bg-status-info-bg px-4 py-1 text-xs font-semibold text-status-info"
        >
          {t(`boundary.${opaqueBoundaryKind}`)}
        </div>
      ) : null}

      {exitDeliveryPending ? (
        <div
          role="status"
          data-testid="drawer-exit-pending-hint"
          className="border-b border-status-info-border bg-status-info-bg px-4 py-1 text-xs font-semibold text-status-info"
        >
          {t("health.exitDeliveryPending")}
        </div>
      ) : null}

      {/* Layer 3: Clipboard Fallback Preview */}
      {activeFallback !== null ? (
        <div
          data-testid="drawer-clipboard-fallback"
          className="flex flex-col gap-2 border-b border-status-err-border bg-status-err-bg px-4 py-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 flex-1 text-sm font-normal text-status-err">
              {isLogFallback
                ? t("drawer.clipboardFallback.logMessage")
                : t("drawer.clipboardFallback.genericMessage")}
            </p>
            <button
              type="button"
              onClick={handleDismissFallback}
              className="inline-flex h-8 shrink-0 items-center rounded border border-line-1 bg-surface-1 px-2 text-xs font-semibold text-fg-1 transition-colors hover:bg-surface-3"
            >
              {t("workspace.notice.dismiss")}
            </button>
          </div>
          <textarea
            readOnly
            aria-label={activeFallback.label}
            value={activeFallback.text}
            onFocus={(event) => event.currentTarget.select()}
            rows={4}
            className="w-full rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
          />
        </div>
      ) : null}

      {/* Layer 4: ANSI Log Viewport */}
      <div className="relative flex min-h-0 flex-1 flex-col bg-surface-1">
        <div
          ref={viewportRef}
          onScroll={handleViewportScroll}
          data-testid="live-log-viewport"
          className={`min-h-0 flex-1 overflow-y-auto py-2 font-mono text-xs leading-normal ${
            effectiveWrapLines ? "overflow-x-hidden" : "overflow-x-auto"
          }`}
        >
          {hasFatalReadError ? (
            <div
              role="alert"
              className="m-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4 text-sm font-normal text-status-err"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle
                  className="mt-1 h-4 w-4 shrink-0 text-status-err"
                  aria-hidden="true"
                />
                <span className="min-w-0">
                  {t("drawer.readError", { errorCode: errorCode ?? "READ_ERROR" })}
                </span>
              </div>
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex shrink-0 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
              >
                <RefreshCw size={16} aria-hidden="true" />
                <span>{t("workspace.refreshTelemetry")}</span>
              </button>
            </div>
          ) : loadingInitial ? (
            <section
              aria-label={t("drawer.loadingLabel")}
              aria-busy="true"
              className="flex flex-col gap-2 p-4"
            >
              <div className="h-4 w-3/4 animate-pulse rounded bg-surface-3" />
              <div className="h-4 w-1/2 animate-pulse rounded bg-surface-3" />
              <div className="h-4 w-5/6 animate-pulse rounded bg-surface-3" />
            </section>
          ) : isNoLogYetEmpty ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
              <FileText size={24} className="text-fg-3" aria-hidden="true" />
              <h4 className="text-lg font-semibold text-fg-1">{t("drawer.noLogYet.title")}</h4>
              <p className="max-w-[480px] text-sm font-normal text-fg-2">
                {t("drawer.noLogYet.body")}
              </p>
            </div>
          ) : totalBytes === 0 && content.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
              <FileText size={24} className="text-fg-3" aria-hidden="true" />
              <h4 className="text-lg font-semibold text-fg-1">{t("drawer.emptyLog.title")}</h4>
              <p className="max-w-[480px] text-sm font-normal text-fg-2">
                {t("drawer.emptyLog.body")}
              </p>
            </div>
          ) : (
            <div className="flex flex-col">
              {parsedLines.map((line) => (
                <AnsiLogLine key={line.lineNumber} line={line} wrapLines={effectiveWrapLines} />
              ))}
            </div>
          )}
        </div>

        {!autoFollow ? (
          <button
            type="button"
            onClick={handleResumeAutoFollow}
            className="absolute bottom-4 right-4 z-10 inline-flex items-center gap-2 rounded-full bg-accent px-4 py-2 text-sm font-normal text-fg-inverse shadow-sm transition-opacity hover:opacity-90"
          >
            <ArrowDownToLine size={16} aria-hidden="true" />
            <span>
              {pendingNewBytes > 0
                ? t("drawer.resumeAutoFollowWithBytes", { bytes: formatBytes(pendingNewBytes) })
                : t("drawer.resumeAutoFollow")}
            </span>
          </button>
        ) : null}
      </div>
    </>
  );

  if (layoutMode === "inline") {
    return (
      <section
        aria-label={drawerAriaLabel}
        data-layout-mode={layoutMode}
        data-expanded={String(expandedFullHeight)}
        style={{ maxHeight: `${inlineMaxHeightPx}px` }}
        className={containerClass}
      >
        {drawerBody}
      </section>
    );
  }

  return (
    <aside
      aria-label={drawerAriaLabel}
      data-layout-mode={layoutMode}
      data-expanded={String(expandedFullHeight)}
      className={containerClass}
    >
      {drawerBody}
    </aside>
  );
}
