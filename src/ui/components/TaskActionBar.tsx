import { Check, ClipboardList, Copy, ExternalLink, OctagonX, Paperclip, Send } from "lucide-react";
import { isTaskKillEligible, type SurfaceType, type TelemetryTask } from "../../shared";
import type { SurfaceCapabilities } from "../bridge/capabilities";
import { useI18n } from "../i18n/I18nProvider";

export type WakeupActionFeedback = "sent" | "copied" | null;
export type AttachActionFeedback = "attached" | "copied" | null;

export interface TaskActionBarProps {
  task: TelemetryTask;
  surface: SurfaceType;
  surfaceCaps: SurfaceCapabilities;
  canDirectWakeup?: boolean;
  canDirectAttachContext?: boolean;
  attachedContext?: boolean;
  attachBusy?: boolean;
  attachFeedback?: AttachActionFeedback;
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
  onAttachContext?: (task: TelemetryTask) => void;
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
  canDirectAttachContext,
  attachedContext = false,
  attachBusy = false,
  attachFeedback = null,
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
  onAttachContext,
  onCopyMarkdownReport,
}: TaskActionBarProps) {
  const { t } = useI18n();
  const showOpenRawLog = surface === "aux_pane" && task.logExists && Boolean(task.logPath);
  const showWakeup = surface !== "inline" && task.health?.wakeupNeeded === true;
  const killEligibility = isTaskKillEligible(task);
  const showKillTree = surface !== "inline" && killEligibility.eligible;
  const showAttachContext = surface !== "global" && Boolean(onAttachContext);

  const effectiveDirectAttach = canDirectAttachContext ?? surfaceCaps.canUpdateModelContext;
  const attachLabel = !effectiveDirectAttach
    ? t("action.copyContext")
    : attachedContext
      ? t("action.reattachContext")
      : t("action.attachContext");
  const attachTitle =
    !effectiveDirectAttach && attachFeedback === "copied" ? t("action.copiedContext") : attachLabel;
  const attachState = attachedContext ? "attached" : effectiveDirectAttach ? "ready" : "copy";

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
    ? t("action.copyWakeupPrompt")
    : isCooldownActive
      ? t("action.wakeupCooldownLabel", { seconds: wakeupCooldownSeconds })
      : isResendReady
        ? t("action.resendWakeup")
        : t("action.wakeupSession");
  const wakeupTitle = !effectiveDirectWakeup
    ? wakeupFeedback === "copied"
      ? t("action.copiedWakeupPrompt")
      : wakeupLabel
    : isCooldownActive
      ? t("action.wakeupCooldownTitle", { seconds: wakeupCooldownSeconds })
      : isResendReady
        ? t("action.resendWakeupTitle")
        : wakeupFeedback === "sent"
          ? t("action.wakeupSent")
          : wakeupLabel;

  return (
    <div data-testid="task-action-bar" className="flex shrink-0 items-center gap-1">
      {showOpenRawLog && onOpenRawLog ? (
        <button
          type="button"
          onClick={() => onOpenRawLog(task)}
          aria-label={t("action.openRawLog")}
          title={t("action.openRawLog")}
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
          aria-label={t("action.terminateProcessTree")}
          title={t("action.terminateProcessTree")}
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

      {showAttachContext && onAttachContext ? (
        <button
          type="button"
          onClick={() => onAttachContext(task)}
          disabled={attachBusy}
          data-attach-state={attachState}
          data-attached-context={attachedContext ? "true" : undefined}
          aria-label={attachLabel}
          title={attachTitle}
          className={`flex h-8 w-8 items-center justify-center rounded border transition-colors disabled:opacity-50 ${
            attachedContext
              ? "border-status-info-border bg-status-info-bg text-status-info"
              : attachFeedback !== null
                ? "border-status-ok-border bg-status-ok-bg text-status-ok"
                : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3 hover:text-fg-1"
          }`}
        >
          {attachFeedback !== null ? (
            <Check size={16} aria-hidden="true" />
          ) : effectiveDirectAttach ? (
            <Paperclip size={16} aria-hidden="true" />
          ) : (
            <Copy size={16} aria-hidden="true" />
          )}
        </button>
      ) : null}

      <button
        type="button"
        onClick={() => onCopyMarkdownReport(task)}
        disabled={copyingMarkdown}
        aria-label={t("action.copyMarkdownReport")}
        title={copiedMarkdown ? t("action.copiedMarkdown") : t("action.copyMarkdownReport")}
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
