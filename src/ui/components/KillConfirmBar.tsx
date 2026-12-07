import { Check, Copy, RefreshCw, Send, ShieldAlert } from "lucide-react";
import {
  collectKillTargetPids,
  type RescueGuardCode,
  type RescueKillTreeResult,
  type TelemetryTask,
} from "../../shared";
import type { I18nKey, I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";
import type { WakeupActionFeedback } from "./TaskActionBar";

export interface KillConfirmBarProps {
  task: TelemetryTask;
  confirming: boolean;
  executing: boolean;
  receipt: RescueKillTreeResult | null;
  canSendMessage: boolean;
  wakeupFeedback?: WakeupActionFeedback;
  wakeupBusy?: boolean;
  wakeupCooldownSeconds?: number;
  wakeupPreviouslySent?: boolean;
  onConfirmKill: (task: TelemetryTask, targetPids: number[]) => void;
  onKeepProcess: () => void;
  onDismissReceipt: () => void;
  onWakeup?: (task: TelemetryTask) => void;
  onRefresh?: () => void;
}

const GUARD_DESCRIPTION_KEYS: Record<RescueGuardCode, I18nKey> = {
  GUARD_INVALID_PID: "kill.guard.GUARD_INVALID_PID",
  GUARD_SYSTEM_OR_ANCESTOR_PID: "kill.guard.GUARD_SYSTEM_OR_ANCESTOR_PID",
  GUARD_DESCENDANT_BLOCKLISTED: "kill.guard.GUARD_DESCENDANT_BLOCKLISTED",
  GUARD_LOW_CONFIDENCE: "kill.guard.GUARD_LOW_CONFIDENCE",
  GUARD_INELIGIBLE_STATE: "kill.guard.GUARD_INELIGIBLE_STATE",
  GUARD_TASK_NOT_FOUND: "kill.guard.GUARD_TASK_NOT_FOUND",
  GUARD_CREATION_DATE_MISSING: "kill.guard.GUARD_CREATION_DATE_MISSING",
  GUARD_CREATION_DATE_MISMATCH: "kill.guard.GUARD_CREATION_DATE_MISMATCH",
  GUARD_CIM_VERIFY_FAILED: "kill.guard.GUARD_CIM_VERIFY_FAILED",
  GUARD_UNSUPPORTED_PLATFORM: "kill.guard.GUARD_UNSUPPORTED_PLATFORM",
  GUARD_TASKKILL_FAILED: "kill.guard.GUARD_TASKKILL_FAILED",
};

function resolveGuardDescription(
  guardCode: RescueGuardCode | undefined,
  t: I18nTranslator,
): string | null {
  if (!guardCode || !Object.hasOwn(GUARD_DESCRIPTION_KEYS, guardCode)) {
    return null;
  }
  return t(GUARD_DESCRIPTION_KEYS[guardCode]);
}

function resolveReceiptSummary(
  receipt: RescueKillTreeResult,
  killedCount: number,
  alreadyExitedCount: number,
  blockedCount: number,
  t: I18nTranslator,
): string {
  if (receipt.ok) {
    return t("kill.receipt.cleared", { killedCount, alreadyExitedCount });
  }
  if (receipt.status === "partial") {
    return t("kill.receipt.partial", { killedCount, alreadyExitedCount, blockedCount });
  }
  if (receipt.status === "blocked" && receipt.guardCode) {
    return t("kill.receipt.blockedSummary", { guardCode: receipt.guardCode });
  }
  if (receipt.status === "failed" && receipt.guardCode) {
    return t("kill.receipt.failedSummary", { guardCode: receipt.guardCode });
  }
  return receipt.summary;
}

function formatTargetPidSummary(
  task: TelemetryTask,
  targetPids: number[],
  t: I18nTranslator,
): string {
  const processTree = task.health?.processTree;
  if (!processTree) {
    return targetPids.join(", ");
  }
  const { rootPid, orphanPids } = processTree;
  if (rootPid !== undefined && orphanPids.length > 0) {
    return t("kill.confirm.orphanSingle", {
      rootPid,
      count: orphanPids.length,
      pids: orphanPids.join(", "),
    });
  }
  if (rootPid !== undefined) {
    return String(rootPid);
  }
  if (orphanPids.length > 0) {
    return t("kill.confirm.orphanOnly", {
      count: orphanPids.length,
      pids: orphanPids.join(", "),
    });
  }
  return targetPids.join(", ");
}

/**
 * In-place high-risk process tree termination confirmation bar and post-kill receipt (D-01..D-04).
 * Mounted in TaskCapsuleRow.footerSlot as a non-nested sibling of the primary row trigger button.
 */
export function KillConfirmBar({
  task,
  confirming,
  executing,
  receipt,
  canSendMessage,
  wakeupFeedback = null,
  wakeupBusy = false,
  wakeupCooldownSeconds = 0,
  wakeupPreviouslySent = false,
  onConfirmKill,
  onKeepProcess,
  onDismissReceipt,
  onWakeup,
  onRefresh,
}: KillConfirmBarProps) {
  const { t } = useI18n();
  if (!confirming && !receipt) {
    return null;
  }

  const isCooldownActive = canSendMessage && wakeupCooldownSeconds > 0;
  const isResendReady = canSendMessage && !isCooldownActive && wakeupPreviouslySent;
  const wakeupState = !canSendMessage
    ? "copy"
    : isCooldownActive
      ? "cooldown"
      : isResendReady
        ? "resend"
        : "ready";
  const wakeupLabel = !canSendMessage
    ? wakeupFeedback === "copied"
      ? t("action.copiedWakeupPrompt")
      : t("action.copyWakeupPrompt")
    : isCooldownActive
      ? t("action.wakeupCooldownLabel", { seconds: wakeupCooldownSeconds })
      : isResendReady
        ? t("action.resendWakeup")
        : t("action.wakeupSession");
  const wakeupTitle = !canSendMessage
    ? wakeupFeedback === "copied"
      ? t("action.copiedWakeupPrompt")
      : t("action.copyWakeupPrompt")
    : isCooldownActive
      ? t("action.wakeupCooldownTitle", { seconds: wakeupCooldownSeconds })
      : isResendReady
        ? t("action.resendWakeupTitle")
        : wakeupFeedback === "sent"
          ? t("action.wakeupSent")
          : t("action.wakeupSession");

  const processTree = task.health?.processTree;
  const targetPids = collectKillTargetPids(processTree);
  const confidence = (task.health?.probeConfidence ?? "none").toUpperCase();
  const listeningPorts = task.health?.listeningPorts ?? [];
  const commandText = processTree?.rootCommandLineRedacted ?? task.commandLine;
  const affectedCount = processTree?.totalProcessCount ?? targetPids.length;

  const killedCount = receipt
    ? receipt.pidResults.filter((item) => item.status === "killed").length
    : 0;
  const alreadyExitedCount = receipt
    ? receipt.pidResults.filter((item) => item.status === "already_exited").length
    : 0;
  const blockedResults = receipt
    ? receipt.pidResults.filter((item) => item.status === "blocked" || item.status === "failed")
    : [];
  const topGuardDescription = receipt ? resolveGuardDescription(receipt.guardCode, t) : null;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {confirming ? (
        <section
          data-testid="kill-confirm-bar"
          aria-label={t("kill.confirm.ariaLabel")}
          className="flex flex-col gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldAlert size={16} className="shrink-0 text-status-err" aria-hidden="true" />
              <h4 className="text-sm font-semibold text-status-err">{t("kill.confirm.title")}</h4>
            </div>
            <span className="whitespace-nowrap rounded border border-status-err-border bg-surface-1 px-2 py-1 font-mono text-xs font-semibold leading-none text-status-err">
              {t("kill.confirm.confidence", { confidence })}
            </span>
          </div>

          <div className="flex flex-col gap-1 rounded border border-status-err-border bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-fg-2">{t("kill.confirm.targetPids")}</span>
              <span>{formatTargetPidSummary(task, targetPids, t)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-fg-2">{t("kill.confirm.affectedProcesses")}</span>
              <span>{affectedCount}</span>
            </div>
            {listeningPorts.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-fg-2">{t("kill.confirm.listeningPorts")}</span>
                <span>{listeningPorts.map((port) => `:${port.localPort}`).join(", ")}</span>
              </div>
            ) : null}
            {commandText ? (
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-semibold text-fg-2">
                  {t("kill.confirm.command")}
                </span>
                <span className="min-w-0 flex-1 truncate" title={commandText}>
                  {commandText}
                </span>
              </div>
            ) : null}
          </div>

          <p className="text-xs font-semibold text-fg-2">{t("kill.confirm.safetyNotice")}</p>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={executing}
              onClick={onKeepProcess}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              {t("kill.confirm.keepProcess")}
            </button>
            <button
              type="button"
              disabled={executing || targetPids.length === 0}
              onClick={() => onConfirmKill(task, targetPids)}
              className="inline-flex h-8 items-center rounded bg-status-err px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {executing ? t("kill.confirm.terminating") : t("kill.confirm.confirmKill")}
            </button>
          </div>
        </section>
      ) : null}

      {receipt ? (
        <div
          data-testid="kill-receipt-bar"
          role="status"
          aria-live="polite"
          className={`flex flex-col gap-2 rounded-lg border p-4 ${
            receipt.ok
              ? "border-status-ok-border bg-status-ok-bg text-status-ok"
              : "border-status-err-border bg-status-err-bg text-status-err"
          }`}
        >
          <div className="flex items-start gap-2">
            {receipt.ok ? (
              <Check size={16} className="mt-1 shrink-0 text-status-ok" aria-hidden="true" />
            ) : (
              <ShieldAlert size={16} className="mt-1 shrink-0 text-status-err" aria-hidden="true" />
            )}
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="text-sm font-semibold">
                {resolveReceiptSummary(
                  receipt,
                  killedCount,
                  alreadyExitedCount,
                  blockedResults.length,
                  t,
                )}
              </p>

              {!receipt.ok && blockedResults.length > 0 ? (
                <ul className="flex flex-col gap-1 font-mono text-xs font-semibold">
                  {blockedResults.map((item) => {
                    const code = item.guardCode ?? "GUARD_TASKKILL_FAILED";
                    const guardDesc = resolveGuardDescription(code, t);
                    return (
                      <li key={`${item.pid}-${item.guardCode ?? item.status}`}>
                        {t("kill.receipt.blockedPid", { pid: item.pid, guardCode: code })}
                        {item.detail ? ` (${item.detail})` : ""}
                        {guardDesc ? ` — ${guardDesc}` : ""}
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {!receipt.ok && blockedResults.length === 0 && receipt.guardCode ? (
                <p className="font-mono text-xs font-semibold">
                  {t("kill.receipt.guardrailBlocked", { guardCode: receipt.guardCode })}
                  {topGuardDescription ? ` — ${topGuardDescription}` : ""}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {receipt.ok && onWakeup ? (
              <button
                type="button"
                onClick={() => onWakeup(task)}
                disabled={wakeupBusy || isCooldownActive}
                data-wakeup-state={wakeupState}
                title={wakeupTitle}
                className={`inline-flex h-8 items-center gap-2 rounded px-4 text-sm font-normal transition-opacity ${
                  wakeupFeedback !== null || isCooldownActive
                    ? "border border-status-ok-border bg-surface-1 text-status-ok disabled:cursor-not-allowed disabled:opacity-75"
                    : "bg-accent text-fg-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                }`}
              >
                {wakeupFeedback !== null || isCooldownActive ? (
                  <Check size={16} aria-hidden="true" />
                ) : canSendMessage ? (
                  <Send size={16} aria-hidden="true" />
                ) : (
                  <Copy size={16} aria-hidden="true" />
                )}
                <span>{wakeupLabel}</span>
              </button>
            ) : null}

            {!receipt.ok && onRefresh ? (
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex h-8 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
              >
                <RefreshCw size={16} aria-hidden="true" />
                <span>{t("workspace.refreshTelemetry")}</span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={onDismissReceipt}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
            >
              {t("kill.receipt.dismiss")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
