import { Check, Copy, RefreshCw, Send, ShieldAlert } from "lucide-react";
import { collectKillTargetPids, type RescueKillTreeResult, type TelemetryTask } from "../../shared";

export interface KillConfirmBarProps {
  task: TelemetryTask;
  confirming: boolean;
  executing: boolean;
  receipt: RescueKillTreeResult | null;
  canSendMessage: boolean;
  onConfirmKill: (task: TelemetryTask, targetPids: number[]) => void;
  onKeepProcess: () => void;
  onDismissReceipt: () => void;
  onWakeup?: (task: TelemetryTask) => void;
  onRefresh?: () => void;
}

function formatTargetPidSummary(task: TelemetryTask, targetPids: number[]): string {
  const processTree = task.health?.processTree;
  if (!processTree) {
    return targetPids.join(", ");
  }
  const { rootPid, orphanPids } = processTree;
  if (rootPid !== undefined && orphanPids.length > 0) {
    return `${rootPid} (orphan ×${orphanPids.length}: ${orphanPids.join(", ")})`;
  }
  if (rootPid !== undefined) {
    return String(rootPid);
  }
  if (orphanPids.length > 0) {
    return `orphan ×${orphanPids.length}: ${orphanPids.join(", ")}`;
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
  onConfirmKill,
  onKeepProcess,
  onDismissReceipt,
  onWakeup,
  onRefresh,
}: KillConfirmBarProps) {
  if (!confirming && !receipt) {
    return null;
  }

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

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {confirming ? (
        <section
          data-testid="kill-confirm-bar"
          aria-label="Terminate Process Tree Confirmation"
          className="flex flex-col gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldAlert size={16} className="shrink-0 text-status-err" aria-hidden="true" />
              <h4 className="text-sm font-semibold text-status-err">Terminate Process Tree?</h4>
            </div>
            <span className="whitespace-nowrap rounded border border-status-err-border bg-surface-1 px-2 py-1 font-mono text-xs font-semibold leading-none text-status-err">
              Confidence: {confidence}
            </span>
          </div>

          <div className="flex flex-col gap-1 rounded border border-status-err-border bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-fg-2">Target PIDs:</span>
              <span>{formatTargetPidSummary(task, targetPids)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-fg-2">Affected Processes:</span>
              <span>{affectedCount}</span>
            </div>
            {listeningPorts.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-fg-2">Listening Ports:</span>
                <span>{listeningPorts.map((port) => `:${port.localPort}`).join(", ")}</span>
              </div>
            ) : null}
            {commandText ? (
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 font-semibold text-fg-2">Command:</span>
                <span className="min-w-0 flex-1 truncate" title={commandText}>
                  {commandText}
                </span>
              </div>
            ) : null}
          </div>

          <p className="text-xs font-semibold text-fg-2">
            Verifies CreationDate (TOCTOU) and system/ancestor blocklist before running taskkill /T
            /F. Logged to rescue-audit.jsonl.
          </p>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={executing}
              onClick={onKeepProcess}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              Keep Process
            </button>
            <button
              type="button"
              disabled={executing || targetPids.length === 0}
              onClick={() => onConfirmKill(task, targetPids)}
              className="inline-flex h-8 items-center rounded bg-status-err px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {executing ? "Terminating Process Tree…" : "Confirm Kill Tree"}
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
                {receipt.ok
                  ? `Process tree cleared (${killedCount} terminated, ${alreadyExitedCount} already exited).`
                  : receipt.summary}
              </p>

              {!receipt.ok && blockedResults.length > 0 ? (
                <ul className="flex flex-col gap-1 font-mono text-xs font-semibold">
                  {blockedResults.map((item) => (
                    <li key={`${item.pid}-${item.guardCode ?? item.status}`}>
                      Guardrail blocked PID {item.pid}: {item.guardCode ?? "GUARD_TASKKILL_FAILED"}
                      {item.detail ? ` (${item.detail})` : ""}
                    </li>
                  ))}
                </ul>
              ) : null}

              {!receipt.ok && blockedResults.length === 0 && receipt.guardCode ? (
                <p className="font-mono text-xs font-semibold">
                  Guardrail blocked: {receipt.guardCode}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {receipt.ok && onWakeup ? (
              <button
                type="button"
                onClick={() => onWakeup(task)}
                className="inline-flex h-8 items-center gap-2 rounded bg-accent px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90"
              >
                {canSendMessage ? (
                  <Send size={16} aria-hidden="true" />
                ) : (
                  <Copy size={16} aria-hidden="true" />
                )}
                <span>{canSendMessage ? "Wakeup Session" : "Copy Wakeup Prompt"}</span>
              </button>
            ) : null}

            {!receipt.ok && onRefresh ? (
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex h-8 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
              >
                <RefreshCw size={16} aria-hidden="true" />
                <span>Refresh Telemetry</span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={onDismissReceipt}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
            >
              Dismiss Receipt
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
