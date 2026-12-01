import { Check, ClipboardList, Copy, ExternalLink, OctagonX, Send } from "lucide-react";
import { isTaskKillEligible, type SurfaceType, type TelemetryTask } from "../../shared";
import type { SurfaceCapabilities } from "../bridge/capabilities";

export type WakeupActionFeedback = "sent" | "copied" | null;

export interface TaskActionBarProps {
  task: TelemetryTask;
  surface: SurfaceType;
  surfaceCaps: SurfaceCapabilities;
  canDirectWakeup?: boolean;
  confirmingKill: boolean;
  copiedMarkdown?: boolean;
  copyingMarkdown?: boolean;
  wakeupFeedback?: WakeupActionFeedback;
  wakeupBusy?: boolean;
  wakeupCooldownSeconds?: number;
  wakeupPreviouslySent?: boolean;
  onOpenRawLog?: (task: TelemetryTask) => void;
  onWakeup?: (task: TelemetryTask) => void;
  onToggleKillConfirm?: (task: TelemetryTask) => void;
  onCopyMarkdownReport: (task: TelemetryTask) => void;
}

/**
 * Compact surface- and state-gated icon action bar mounted inside TaskCapsuleRow.actionSlot (D-05).
 * Maintains non-nested sibling button semantics and 32x32px hit targets with Verb+Noun labels.
 */
export function TaskActionBar({
  task,
  surface,
  surfaceCaps,
  canDirectWakeup,
  confirmingKill,
  copiedMarkdown = false,
  copyingMarkdown = false,
  wakeupFeedback = null,
  wakeupBusy = false,
  wakeupCooldownSeconds = 0,
  wakeupPreviouslySent = false,
  onOpenRawLog,
  onWakeup,
  onToggleKillConfirm,
  onCopyMarkdownReport,
}: TaskActionBarProps) {
  const showOpenRawLog = surface === "aux_pane" && task.logExists && Boolean(task.logPath);
  const showWakeup = surface !== "inline" && task.health?.wakeupNeeded === true;
  const killEligibility = isTaskKillEligible(task);
  const showKillTree = surface !== "inline" && killEligibility.eligible;

  const effectiveDirectWakeup = canDirectWakeup ?? surfaceCaps.canSendMessage;
  const isCooldownActive = effectiveDirectWakeup && wakeupCooldownSeconds > 0;
  const isResendReady = effectiveDirectWakeup && !isCooldownActive && wakeupPreviouslySent;
  const wakeupState = !effectiveDirectWakeup
    ? "copy"
    : isCooldownActive
      ? "cooldown"
      : isResendReady
        ? "resend"
        : "ready";

  const wakeupLabel = !effectiveDirectWakeup
    ? "Copy Wakeup Prompt"
    : isCooldownActive
      ? `Wakeup Sent (retry in ${wakeupCooldownSeconds}s)`
      : isResendReady
        ? "Resend Wakeup"
        : "Wakeup Session";
  const wakeupTitle = !effectiveDirectWakeup
    ? wakeupFeedback === "copied"
      ? "Copied Wakeup Prompt"
      : wakeupLabel
    : isCooldownActive
      ? `Wakeup Sent (retry in ${wakeupCooldownSeconds}s) — check chat queue if paused`
      : isResendReady
        ? "Resend Wakeup (previous wakeup already sent; check chat queue if paused)"
        : wakeupFeedback === "sent"
          ? "Wakeup Sent"
          : wakeupLabel;

  return (
    <div data-testid="task-action-bar" className="flex shrink-0 items-center gap-1">
      {showOpenRawLog && onOpenRawLog ? (
        <button
          type="button"
          onClick={() => onOpenRawLog(task)}
          aria-label="Open Raw Log"
          title="Open Raw Log"
          className="flex h-8 w-8 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
        >
          <ExternalLink size={16} aria-hidden="true" />
        </button>
      ) : null}

      {showWakeup && onWakeup ? (
        <button
          type="button"
          onClick={() => onWakeup(task)}
          disabled={wakeupBusy || isCooldownActive}
          data-wakeup-state={wakeupState}
          aria-label={wakeupLabel}
          title={wakeupTitle}
          className={`flex h-8 w-8 items-center justify-center rounded border transition-colors disabled:opacity-50 ${
            wakeupFeedback !== null || isCooldownActive
              ? "border-status-ok-border bg-status-ok-bg text-status-ok"
              : "border-status-warn-border bg-status-warn-bg text-status-warn hover:bg-surface-1"
          }`}
        >
          {wakeupFeedback !== null || isCooldownActive ? (
            <Check size={16} aria-hidden="true" />
          ) : effectiveDirectWakeup ? (
            <Send size={16} aria-hidden="true" />
          ) : (
            <Copy size={16} aria-hidden="true" />
          )}
        </button>
      ) : null}

      {showKillTree && onToggleKillConfirm ? (
        <button
          type="button"
          onClick={() => onToggleKillConfirm(task)}
          aria-label="Terminate Process Tree"
          title="Terminate Process Tree"
          aria-expanded={confirmingKill}
          className={`flex h-8 w-8 items-center justify-center rounded border transition-colors ${
            confirmingKill
              ? "border-status-err bg-status-err text-fg-inverse"
              : "border-status-err-border bg-surface-1 text-status-err hover:bg-status-err-bg"
          }`}
        >
          <OctagonX size={16} aria-hidden="true" />
        </button>
      ) : null}

      <button
        type="button"
        onClick={() => onCopyMarkdownReport(task)}
        disabled={copyingMarkdown}
        aria-label="Copy Markdown Report"
        title={copiedMarkdown ? "Copied Markdown" : "Copy Markdown Report"}
        className={`flex h-8 w-8 items-center justify-center rounded border transition-colors disabled:opacity-50 ${
          copiedMarkdown
            ? "border-status-ok-border bg-status-ok-bg text-status-ok"
            : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
        }`}
      >
        {copiedMarkdown ? (
          <Check size={16} aria-hidden="true" />
        ) : (
          <ClipboardList size={16} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
