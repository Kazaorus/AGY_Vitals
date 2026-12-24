import { ChevronDown, ChevronRight, Terminal } from "lucide-react";
import type { ReactNode, Ref } from "react";
import {
  getEffectiveHealthState,
  getTaskCompositeId,
  type HealthRootCause,
  type HealthState,
  type TelemetryTask,
  type TelemetryTaskStatus,
} from "../../shared";
import type { I18nKey, I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";
import { DiscrepancyBadge } from "./DiscrepancyBadge";

export interface TaskCapsuleRowProps {
  task: TelemetryTask;
  selected: boolean;
  attachedContext?: boolean;
  onSelect: (task: TelemetryTask) => void;
  triggerRef?: Ref<HTMLButtonElement>;
  actionSlot?: ReactNode;
  footerSlot?: ReactNode;
}

export interface StatusPresentation {
  label: string;
  dotClass: string;
  badgeClass: string;
}

const MAX_INLINE_PORTS = 3;

const STATUS_PRESENTATIONS: Record<TelemetryTaskStatus, StatusPresentation> = {
  running: {
    label: "Running",
    dotClass: "vitals-dot-active",
    badgeClass: "border-status-ok-border bg-status-ok-bg text-status-ok",
  },
  silent: {
    label: "Silent",
    dotClass: "vitals-dot-silent",
    badgeClass: "border-status-info-border bg-status-info-bg text-status-info",
  },
  completed: {
    label: "Completed",
    dotClass: "vitals-dot-done",
    badgeClass: "border-status-ok-border bg-status-ok-bg text-status-ok",
  },
  failed: {
    label: "Failed",
    dotClass: "vitals-dot-failed",
    badgeClass: "border-status-err-border bg-status-err-bg text-status-err",
  },
  pending: {
    label: "Pending",
    dotClass: "inline-block h-2 w-2 rounded-full bg-fg-3",
    badgeClass: "border-line-1 bg-surface-3 text-fg-2",
  },
};

const HEALTH_PRESENTATIONS: Record<HealthState, StatusPresentation> = {
  ACTIVE: {
    label: "Active",
    dotClass: "vitals-dot-active",
    badgeClass: "border-status-ok-border bg-status-ok-bg text-status-ok",
  },
  SILENT_COMPUTING: {
    label: "Silent",
    dotClass: "vitals-dot-silent",
    badgeClass: "border-status-info-border bg-status-info-bg text-status-info",
  },
  NEEDS_APPROVAL: {
    label: "Approval",
    dotClass: "vitals-dot-approval",
    badgeClass: "border-status-warn-border bg-status-warn-bg text-status-warn",
  },
  SUSPECTED_DEADLOCK: {
    label: "Deadlock",
    dotClass: "vitals-dot-critical",
    badgeClass: "border-status-err-border bg-status-err-bg text-status-err",
  },
  ZOMBIE_STALE: {
    label: "Zombie",
    dotClass: "vitals-dot-critical",
    badgeClass: "border-status-err-border bg-status-err-bg text-status-err",
  },
  DONE: {
    label: "Done",
    dotClass: "vitals-dot-done",
    badgeClass: "border-status-ok-border bg-status-ok-bg text-status-ok",
  },
  FAILED: {
    label: "Failed",
    dotClass: "vitals-dot-failed",
    badgeClass: "border-status-err-border bg-status-err-bg text-status-err",
  },
};

const ROOT_CAUSE_PHRASES: Record<HealthRootCause, string> = {
  GRANDCHILD_HANDLE_LEAK: "Detached grandchild holding stdout/stderr pipe open",
  STDOUT_BUFFERING: "Process alive with buffered stdout (no disk flush)",
  STDIN_BLOCKED: "Process waiting for interactive stdin input",
  OPAQUE_PROXY_WAIT: "Waiting inside opaque cross-boundary proxy (WSL2 / SSH / container)",
  UNKNOWN_SILENT: "Process alive with no OS counter growth and no clear blocker signature",
  APPROVAL_GATE: "Waiting for user permission approval in Antigravity",
  PROCESS_EXITED_STALE_STATE: "OS process exited while session remained RUNNING",
};

const STATUS_LABEL_KEYS: Record<TelemetryTaskStatus, I18nKey> = {
  running: "task.status.running",
  silent: "task.status.silent",
  completed: "task.status.completed",
  failed: "task.status.failed",
  pending: "task.status.pending",
};

const HEALTH_LABEL_KEYS: Record<HealthState, I18nKey> = {
  ACTIVE: "health.ACTIVE",
  SILENT_COMPUTING: "health.SILENT_COMPUTING",
  NEEDS_APPROVAL: "health.NEEDS_APPROVAL",
  SUSPECTED_DEADLOCK: "health.SUSPECTED_DEADLOCK",
  ZOMBIE_STALE: "health.ZOMBIE_STALE",
  DONE: "health.DONE",
  FAILED: "health.FAILED",
};

const ROOT_CAUSE_KEYS: Record<HealthRootCause, I18nKey> = {
  GRANDCHILD_HANDLE_LEAK: "rootCause.GRANDCHILD_HANDLE_LEAK",
  STDOUT_BUFFERING: "rootCause.STDOUT_BUFFERING",
  STDIN_BLOCKED: "rootCause.STDIN_BLOCKED",
  OPAQUE_PROXY_WAIT: "rootCause.OPAQUE_PROXY_WAIT",
  UNKNOWN_SILENT: "rootCause.UNKNOWN_SILENT",
  APPROVAL_GATE: "rootCause.APPROVAL_GATE",
  PROCESS_EXITED_STALE_STATE: "rootCause.PROCESS_EXITED_STALE_STATE",
};

export function getTaskStatusPresentation(status: TelemetryTaskStatus): StatusPresentation {
  return STATUS_PRESENTATIONS[status];
}

/**
 * Resolves the primary 6-state optical presentation for both TaskCapsuleRow and LiveLogDrawer.
 * Falls back smoothly to STATUS_PRESENTATIONS[task.status] when task.health is absent.
 */
export function getEffectiveTaskStatusPresentation(
  task: TelemetryTask,
  t?: I18nTranslator,
): StatusPresentation {
  const healthState = task.health?.healthState;
  if (healthState) {
    const base = HEALTH_PRESENTATIONS[healthState];
    return t ? { ...base, label: t(HEALTH_LABEL_KEYS[healthState]) } : base;
  }
  const base = STATUS_PRESENTATIONS[task.status];
  return t ? { ...base, label: t(STATUS_LABEL_KEYS[task.status]) } : base;
}

/**
 * Maps a HealthRootCause literal to its human-readable diagnostic phrase per 05-UI-SPEC.md.
 */
export function formatRootCausePhrase(
  rootCause: HealthRootCause | undefined,
  fallbackSummary?: string,
  t?: I18nTranslator,
): string | null {
  if (rootCause) {
    return t ? t(ROOT_CAUSE_KEYS[rootCause]) : ROOT_CAUSE_PHRASES[rootCause];
  }
  const trimmed = fallbackSummary?.trim();
  return trimmed ? trimmed : null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatQuietDuration(durationMs: number, t?: I18nTranslator): string {
  if (!Number.isFinite(durationMs) || durationMs < 1000) {
    return t ? t("duration.seconds", { seconds: 0 }) : "0s";
  }
  const totalSeconds = Math.floor(durationMs / 1000);
  if (totalSeconds < 60) {
    return t ? t("duration.seconds", { seconds: totalSeconds }) : `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    const seconds = totalSeconds % 60;
    return t ? t("duration.minutesSeconds", { minutes, seconds }) : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return t
    ? t("duration.hoursMinutes", { hours, minutes: remMinutes })
    : `${hours}h ${remMinutes}m`;
}

export function formatByteRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "0 B/s";
  }
  if (bytesPerSec < 1024) {
    return `+${Math.round(bytesPerSec)} B/s`;
  }
  if (bytesPerSec < 1024 * 1024) {
    return `+${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  }
  return `+${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function getSubagentTaskBadgePrefix(
  task: Pick<TelemetryTask, "conversationId" | "parentConversationId">,
): string | null {
  if (task.parentConversationId !== undefined && task.conversationId.length > 0) {
    return task.conversationId.slice(0, 4);
  }
  return null;
}

function buildTaskSummary(task: TelemetryTask, t: I18nTranslator): string {
  const command = task.commandLine?.trim();
  const title = task.title.trim();
  if (command && title && command !== title) {
    return `${title} — ${command}`;
  }
  return command || title || t("task.fallbackTitle", { stepIndex: task.taskStepIndex });
}

function resolveSubrowStripeClass(
  healthState: HealthState,
  wakeupNeeded: boolean,
  discrepancySeverity?: "warn" | "err",
): string {
  if (
    healthState === "SUSPECTED_DEADLOCK" ||
    healthState === "ZOMBIE_STALE" ||
    discrepancySeverity === "err"
  ) {
    return "border-l-status-err";
  }
  if (healthState === "NEEDS_APPROVAL" || wakeupNeeded || discrepancySeverity === "warn") {
    return "border-l-status-warn";
  }
  return "border-l-status-info";
}

/**
 * Two-tier progressive optical capsule row with non-nested interactive DOM (D-02, D-03, D-05).
 */
export function TaskCapsuleRow({
  task,
  selected,
  attachedContext = false,
  onSelect,
  triggerRef,
  actionSlot,
  footerSlot,
}: TaskCapsuleRowProps) {
  const { t } = useI18n();
  const presentation = getEffectiveTaskStatusPresentation(task, t);
  const effectiveHealthState = getEffectiveHealthState(task);
  const badgeLabel = presentation.label;
  const summaryText = buildTaskSummary(task, t);
  const discrepancy = task.dualSource.hasDiscrepancy ? task.dualSource.discrepancy : undefined;
  const listeningPorts = task.health?.listeningPorts ?? [];
  const wakeupNeeded = task.health?.wakeupNeeded === true;
  const opaqueBoundaryKind =
    task.health?.boundaryKind && task.health.boundaryKind !== "none"
      ? task.health.boundaryKind
      : null;
  const exitDeliveryPending = task.health?.exitDeliveryPending === true;
  const showSilentBoundaryHint =
    effectiveHealthState === "SILENT_COMPUTING" && opaqueBoundaryKind !== null;
  const showConfirmedWslStdinBlockedHint =
    effectiveHealthState === "SUSPECTED_DEADLOCK" &&
    opaqueBoundaryKind === "wsl_vm" &&
    task.health?.wslGuest?.probeStatus === "ok" &&
    task.health.wslGuest.verdict === "stdin_blocked";
  const showBoundaryHint = showSilentBoundaryHint || showConfirmedWslStdinBlockedHint;
  const showSilentExitPendingHint =
    effectiveHealthState === "SILENT_COMPUTING" && exitDeliveryPending;
  const taskId = getTaskCompositeId(task);
  const subagentPrefix = getSubagentTaskBadgePrefix(task);

  const isCriticalOrApproval =
    effectiveHealthState === "SUSPECTED_DEADLOCK" ||
    effectiveHealthState === "ZOMBIE_STALE" ||
    effectiveHealthState === "NEEDS_APPROVAL";

  const showDiagnosticSubrow =
    isCriticalOrApproval ||
    listeningPorts.length > 0 ||
    Boolean(discrepancy) ||
    wakeupNeeded ||
    showBoundaryHint ||
    showSilentExitPendingHint;

  const rootCausePhrase = formatRootCausePhrase(task.health?.rootCause, task.health?.summary, t);
  const visiblePorts = listeningPorts.slice(0, MAX_INLINE_PORTS);
  const extraPortCount = Math.max(0, listeningPorts.length - MAX_INLINE_PORTS);
  const stripeClass = resolveSubrowStripeClass(
    effectiveHealthState,
    wakeupNeeded,
    discrepancy?.severity,
  );
  const isCriticalWakeup =
    effectiveHealthState === "SUSPECTED_DEADLOCK" || effectiveHealthState === "ZOMBIE_STALE";

  const outerToneClass = selected
    ? "border-accent border-l-4 bg-surface-1"
    : attachedContext
      ? "border-status-info-border ring-1 ring-[var(--color-optical-info-ring)] bg-status-info-bg"
      : effectiveHealthState === "NEEDS_APPROVAL"
        ? "border-status-warn bg-[var(--color-optical-approval-tint)] hover:bg-surface-3"
        : "border-line-1 bg-surface-2 hover:bg-surface-3";

  return (
    <div
      data-task-id={taskId}
      data-log-exists={String(task.logExists)}
      data-health-state={effectiveHealthState}
      data-attached-context={attachedContext ? "true" : undefined}
      className={`flex w-full min-w-0 flex-col gap-2 rounded-lg border px-4 py-2 transition-colors ${outerToneClass}`}
    >
      <div className="flex w-full min-w-0 items-center gap-2">
        <button
          ref={triggerRef}
          type="button"
          data-task-key={task.taskKey}
          aria-expanded={selected}
          onClick={() => onSelect(task)}
          className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2 text-left"
        >
          <div className="flex min-w-0 flex-1 basis-[200px] items-center gap-2">
            <span className={`shrink-0 ${presentation.dotClass}`} aria-hidden="true" />
            <span
              title={task.health?.healthState ?? badgeLabel}
              className={`shrink-0 whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none ${presentation.badgeClass}`}
            >
              {badgeLabel}
            </span>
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
            <span
              className="min-w-0 flex-1 truncate text-sm font-normal text-fg-1"
              title={summaryText}
            >
              {summaryText}
            </span>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <div className="flex items-center gap-2 whitespace-nowrap font-mono text-xs font-semibold text-fg-2">
              <span>
                {t("task.quiet", { duration: formatQuietDuration(task.quietDurationMs, t) })}
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(task.logBytes)}</span>
              <span aria-hidden="true">·</span>
              <span>{formatByteRate(task.recentBytesPerSec)}</span>
            </div>

            <span
              className={`inline-flex shrink-0 items-center gap-1 ${
                task.logExists ? "text-fg-2" : "text-fg-3 opacity-50"
              }`}
            >
              {!task.logExists ? (
                <span className="whitespace-nowrap text-xs font-semibold text-fg-3">
                  {t("task.noLogYet")}
                </span>
              ) : null}
              <Terminal size={16} aria-hidden="true" />
              {selected ? (
                <ChevronDown size={16} aria-hidden="true" />
              ) : (
                <ChevronRight size={16} aria-hidden="true" />
              )}
            </span>
          </div>
        </button>

        {actionSlot ? (
          <div data-testid="task-action-slot" className="flex shrink-0 items-center gap-2">
            {actionSlot}
          </div>
        ) : null}
      </div>

      {showDiagnosticSubrow ? (
        <div
          data-testid="task-diagnostic-subrow"
          className={`flex w-full min-w-0 flex-wrap items-center gap-2 rounded border-l-[3px] bg-surface-1 px-4 py-2 ${stripeClass}`}
        >
          {rootCausePhrase ? (
            <span
              data-testid="task-root-cause"
              title={task.health?.rootCause ?? rootCausePhrase}
              className="min-w-0 text-sm font-normal text-fg-1"
            >
              {rootCausePhrase}
            </span>
          ) : null}

          {visiblePorts.map((port) => (
            <span
              key={`${port.owningProcess}:${port.localAddress}:${port.localPort}`}
              title={t("task.portTooltip", {
                address: port.localAddress,
                port: port.localPort,
                pid: port.owningProcess,
              })}
              className="whitespace-nowrap rounded border border-status-info-border bg-status-info-bg px-2 py-1 font-mono text-xs font-semibold leading-none text-status-info"
            >
              :{port.localPort}
            </span>
          ))}

          {extraPortCount > 0 ? (
            <span className="whitespace-nowrap rounded border border-line-1 bg-surface-2 px-2 py-1 font-mono text-xs font-semibold leading-none text-fg-2">
              {t("task.extraPorts", { count: extraPortCount })}
            </span>
          ) : null}

          {showBoundaryHint && opaqueBoundaryKind ? (
            <span
              data-testid="task-boundary-hint"
              className="min-w-0 rounded border border-status-info-border bg-status-info-bg px-2 py-1 text-xs font-semibold leading-none text-status-info"
            >
              {opaqueBoundaryKind === "wsl_vm" &&
              task.health?.wslGuest?.probeStatus === "ok" &&
              task.health.wslGuest.verdict !== "inconclusive"
                ? t(`boundary.wsl_${task.health.wslGuest.verdict}`)
                : t(`boundary.${opaqueBoundaryKind}`)}
            </span>
          ) : null}

          {showSilentExitPendingHint ? (
            <span
              data-testid="task-exit-pending-hint"
              className="min-w-0 rounded border border-status-info-border bg-status-info-bg px-2 py-1 text-xs font-semibold leading-none text-status-info"
            >
              {t("health.exitDeliveryPending")}
            </span>
          ) : null}

          {wakeupNeeded ? (
            <span
              title={task.health?.wakeupReason ?? t("task.wakeupNeeded")}
              className={`whitespace-nowrap rounded border px-2 py-1 text-xs font-semibold leading-none ${
                isCriticalWakeup
                  ? "border-status-err-border bg-status-err-bg text-status-err"
                  : "border-status-warn-border bg-status-warn-bg text-status-warn"
              }`}
            >
              {t("task.wakeupNeeded")}
            </span>
          ) : null}

          {discrepancy ? <DiscrepancyBadge discrepancy={discrepancy} /> : null}
        </div>
      ) : null}

      {footerSlot ? (
        <div data-testid="task-footer-slot" className="w-full min-w-0">
          {footerSlot}
        </div>
      ) : null}
    </div>
  );
}
