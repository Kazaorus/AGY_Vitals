import { Check, RefreshCw, WifiOff, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ConversationDegradedReason, ConversationServiceStatus } from "../../shared";

export interface FsOnlyStatusBadgeProps {
  status: ConversationServiceStatus;
  retrying?: boolean;
  onRetry?: () => void;
}

const DEGRADED_REASON_COPY: Record<ConversationDegradedReason, string> = {
  missing_env:
    "Optional ConversationService enrichment is inactive because Antigravity does not inject ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN into plugin MCP server subprocesses by default.",
  timeout: "ConversationService RPC timed out after 2s; using local filesystem telemetry.",
  auth_error: "ConversationService rejected the CSRF token or session credentials.",
  unreachable: "Unable to connect to local Antigravity ConversationService endpoint.",
  invalid_response: "ConversationService returned an unexpected response payload.",
};

function getReasonDescription(status: ConversationServiceStatus): string {
  if (status.degradedReason) {
    return DEGRADED_REASON_COPY[status.degradedReason];
  }
  return "Optional ConversationService enrichment is unavailable; local filesystem telemetry remains active.";
}

function formatBridgeDetail(detail: string, isMissingEnv: boolean): string {
  const missingPrefix = "Missing required environment variable(s):";
  if (isMissingEnv && detail.startsWith(missingPrefix)) {
    const vars = detail.slice(missingPrefix.length).trim();
    return vars ? `Not injected: ${vars}` : "Not injected";
  }
  return detail;
}

/**
 * Compact header optical badge shown only in FS-Only degradation mode (D-08).
 * Expands an accessible popover with degradation reason, probe timestamps, and Retry Connection.
 */
export function FsOnlyStatusBadge({ status, retrying = false, onRetry }: FsOnlyStatusBadgeProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && containerRef.current && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open]);

  if (status.mode !== "fs_only") {
    return null;
  }

  const reasonDescription = getReasonDescription(status);
  const isMissingEnv = status.degradedReason === "missing_env";
  const retryButtonClassName = isMissingEnv
    ? "inline-flex items-center gap-2 rounded border border-line-1 bg-surface-2 px-4 py-2 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
    : "inline-flex items-center gap-2 rounded bg-accent px-4 py-2 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50";

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? dialogId : undefined}
        title={`FS-Only Mode Active: ${reasonDescription}`}
        className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-2 py-1 text-xs font-semibold leading-none text-status-warn transition-colors hover:bg-surface-3"
      >
        <WifiOff size={12} className="shrink-0" aria-hidden="true" />
        <span>FS-Only</span>
      </button>

      {open ? (
        <div
          id={dialogId}
          role="dialog"
          aria-label="FS-Only Degradation Details"
          className="absolute right-0 top-full z-20 mt-2 w-[320px] max-w-[calc(100vw-32px)] rounded-lg border border-line-1 bg-surface-2 p-4 text-left shadow-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <WifiOff size={16} className="shrink-0 text-status-warn" aria-hidden="true" />
              <span className="truncate text-sm font-semibold text-fg-1">FS-Only Mode Active</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              aria-label="Close Degradation Details"
              title="Close Degradation Details"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="mt-2 flex items-center gap-2 rounded border border-status-ok-border bg-status-ok-bg px-2 py-2 text-xs font-normal text-status-ok">
            <Check size={16} className="shrink-0" aria-hidden="true" />
            <span>Local .system_generated/ telemetry is running normally.</span>
          </div>

          <p className="mt-2 text-sm font-normal text-fg-2">{reasonDescription}</p>

          {status.degradedDetail ? (
            <div className="mt-2 rounded border border-line-1 bg-surface-1 px-2 py-2">
              <div className="text-xs font-semibold text-fg-2">
                {isMissingEnv ? "Optional LS Bridge" : "Bridge Detail"}
              </div>
              <p className="mt-1 break-words font-mono text-xs font-normal text-fg-2">
                {formatBridgeDetail(status.degradedDetail, isMissingEnv)}
              </p>
            </div>
          ) : null}

          <dl className="mt-4 flex flex-col gap-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <dt className="font-semibold text-fg-2">Last Probe</dt>
              <dd
                className="min-w-0 truncate font-mono font-normal text-fg-1"
                title={status.lastAttemptAt}
              >
                {status.lastAttemptAt}
              </dd>
            </div>
            {status.lastSuccessAt ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="font-semibold text-fg-2">Last Sync</dt>
                <dd
                  className="min-w-0 truncate font-mono font-normal text-fg-1"
                  title={status.lastSuccessAt}
                >
                  {status.lastSuccessAt}
                </dd>
              </div>
            ) : null}
            {status.endpoint ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="font-semibold text-fg-2">Endpoint</dt>
                <dd
                  className="min-w-0 truncate font-mono font-normal text-fg-1"
                  title={status.endpoint}
                >
                  {status.endpoint}
                </dd>
              </div>
            ) : null}
          </dl>

          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={onRetry}
              disabled={retrying || !onRetry}
              className={retryButtonClassName}
            >
              <RefreshCw
                size={16}
                className={retrying ? "animate-spin" : undefined}
                aria-hidden="true"
              />
              <span>{retrying ? "Retrying Connection…" : "Retry Connection"}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
