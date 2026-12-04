import { Eraser, Paperclip, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  buildSelfTestContextPayload,
  CONTEXT_ATTACH_COMPACT_MAX_BYTES,
  CONTEXT_ATTACH_FULL_MAX_BYTES,
  type HostCapabilitiesSnapshot,
  type SurfaceType,
} from "../../shared";
import type { I18nKey } from "../../shared/i18n";
import type { UpdateModelContextResult } from "../bridge/use-mcp-app";
import { useI18n } from "../i18n/I18nProvider";

export interface ContextPillSelfTestCardProps {
  surface: SurfaceType;
  capabilities: HostCapabilitiesSnapshot;
  compact?: boolean;
  onUpdateModelContext?: (text: string) => Promise<UpdateModelContextResult>;
  onClearModelContext?: () => Promise<UpdateModelContextResult>;
}

type SelfTestActionKind = "attach_2kb" | "replace_6kb" | "clear";

interface SelfTestReceipt {
  action: SelfTestActionKind;
  ok: boolean;
  bytes: number;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
}

function getActionLabelKey(action: SelfTestActionKind): I18nKey {
  if (action === "attach_2kb") {
    return "diagnostics.pillTest.actionAttach2kb";
  }
  if (action === "replace_6kb") {
    return "diagnostics.pillTest.actionReplace6kb";
  }
  return "diagnostics.pillTest.actionClear";
}

/**
 * Permanent Host Diagnostics card for manually verifying SEP-1865 app.updateModelContext()
 * payload ceiling, replacement, and clear behavior on live Antigravity 2.0 surfaces (D-12, D-13).
 */
export function ContextPillSelfTestCard({
  surface,
  capabilities,
  compact = false,
  onUpdateModelContext,
  onClearModelContext,
}: ContextPillSelfTestCardProps) {
  const { t } = useI18n();
  const [busyAction, setBusyAction] = useState<SelfTestActionKind | null>(null);
  const [receipt, setReceipt] = useState<SelfTestReceipt | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isGlobal = surface === "global";
  const hasCallbacks = Boolean(onUpdateModelContext && onClearModelContext);
  const canRun = !isGlobal && capabilities.updateModelContext && hasCallbacks;
  const busy = busyAction !== null;

  const runProbe = useCallback(
    async (action: SelfTestActionKind) => {
      if (!canRun || busy || !onUpdateModelContext || !onClearModelContext) {
        return;
      }

      setBusyAction(action);
      const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      let payloadBytes = 0;

      try {
        let result: UpdateModelContextResult;
        if (action === "clear") {
          result = await onClearModelContext();
        } else {
          const targetBytes =
            action === "attach_2kb"
              ? CONTEXT_ATTACH_COMPACT_MAX_BYTES
              : CONTEXT_ATTACH_FULL_MAX_BYTES;
          const built = buildSelfTestContextPayload(targetBytes);
          payloadBytes = built.bytes;
          result = await onUpdateModelContext(built.text);
        }

        if (!mountedRef.current) {
          return;
        }

        setReceipt({
          action,
          ok: result.ok,
          bytes: result.bytes,
          durationMs: result.durationMs,
          errorCode: result.errorCode,
          errorMessage: result.errorMessage,
        });
      } catch (error) {
        if (!mountedRef.current) {
          return;
        }
        const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const message =
          error instanceof Error
            ? error.message.trim().slice(0, 160)
            : typeof error === "string"
              ? error.trim().slice(0, 160)
              : undefined;
        setReceipt({
          action,
          ok: false,
          bytes: payloadBytes,
          durationMs: Math.max(0, Math.round(endedAt - startedAt)),
          errorCode: "BRIDGE_ERROR",
          errorMessage: message || undefined,
        });
      } finally {
        if (mountedRef.current) {
          setBusyAction(null);
        }
      }
    },
    [busy, canRun, onClearModelContext, onUpdateModelContext],
  );

  let statusLabel: string;
  let statusClass: string;
  if (!canRun) {
    statusLabel = t("diagnostics.pillTest.statusUnsupported");
    statusClass = "border-status-warn-border bg-status-warn-bg text-status-warn";
  } else if (receipt === null) {
    statusLabel = t("diagnostics.pillTest.statusReady");
    statusClass = "border-line-1 bg-surface-1 text-fg-2";
  } else if (receipt.ok) {
    statusLabel = t("diagnostics.pillTest.statusPass");
    statusClass = "border-status-ok-border bg-status-ok-bg text-status-ok";
  } else {
    statusLabel = t("diagnostics.pillTest.statusFail");
    statusClass = "border-status-err-border bg-status-err-bg text-status-err";
  }

  return (
    <section
      aria-label={t("diagnostics.pillTest.title")}
      aria-busy={busy}
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-3" : "p-4"}`}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Paperclip className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <h2 className="text-lg font-semibold text-fg-1">{t("diagnostics.pillTest.title")}</h2>
        </div>
        <span className={`rounded border px-2 py-1 text-xs font-semibold ${statusClass}`}>
          {statusLabel}
        </span>
      </div>

      <p className="mb-3 text-xs font-normal text-fg-2">{t("diagnostics.pillTest.description")}</p>

      {!canRun ? (
        <div
          role="status"
          className="mb-3 rounded border border-status-warn-border bg-status-warn-bg px-3 py-2 text-xs font-normal text-status-warn"
        >
          {isGlobal
            ? t("diagnostics.pillTest.globalDisabledNote")
            : t("diagnostics.pillTest.unsupportedNote")}
        </div>
      ) : null}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!canRun || busy}
          onClick={() => {
            void runProbe("attach_2kb");
          }}
          className="inline-flex items-center gap-2 rounded border border-accent bg-accent px-3 py-2 text-xs font-normal text-fg-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {busyAction === "attach_2kb"
              ? t("diagnostics.pillTest.running")
              : t("diagnostics.pillTest.attach2kb")}
          </span>
        </button>

        <button
          type="button"
          disabled={!canRun || busy}
          onClick={() => {
            void runProbe("replace_6kb");
          }}
          className="inline-flex items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 py-2 text-xs font-normal text-fg-1 hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {busyAction === "replace_6kb"
              ? t("diagnostics.pillTest.running")
              : t("diagnostics.pillTest.replace6kb")}
          </span>
        </button>

        <button
          type="button"
          disabled={!canRun || busy}
          onClick={() => {
            void runProbe("clear");
          }}
          className="inline-flex items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 py-2 text-xs font-normal text-fg-1 hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {busyAction === "clear"
              ? t("diagnostics.pillTest.running")
              : t("diagnostics.pillTest.clear")}
          </span>
        </button>
      </div>

      {receipt ? (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded border border-line-1 bg-surface-1 p-2">
              <div className="text-xs font-semibold text-fg-3">
                {t("diagnostics.pillTest.receiptAction")}
              </div>
              <div className="truncate font-mono text-xs font-normal text-fg-1">
                {t(getActionLabelKey(receipt.action))}
              </div>
            </div>
            <div className="rounded border border-line-1 bg-surface-1 p-2">
              <div className="text-xs font-semibold text-fg-3">
                {t("diagnostics.pillTest.receiptBytes")}
              </div>
              <div className="font-mono text-xs font-normal text-fg-1">{receipt.bytes} B</div>
            </div>
            <div className="rounded border border-line-1 bg-surface-1 p-2">
              <div className="text-xs font-semibold text-fg-3">
                {t("diagnostics.pillTest.receiptDuration")}
              </div>
              <div className="font-mono text-xs font-normal text-fg-1">{receipt.durationMs}ms</div>
            </div>
          </div>

          {!receipt.ok ? (
            <div
              role="alert"
              className="rounded border border-status-err-border bg-status-err-bg px-3 py-2 font-mono text-xs font-normal text-status-err break-words"
            >
              {receipt.errorCode ?? "HOST_REJECTED"}
              {receipt.errorMessage ? `: ${receipt.errorMessage}` : ""}
            </div>
          ) : null}
        </div>
      ) : canRun ? (
        <div className="rounded border border-line-1 bg-surface-1 px-3 py-2 text-xs font-normal text-fg-3">
          {t("diagnostics.pillTest.receiptIdle")}
        </div>
      ) : null}
    </section>
  );
}
