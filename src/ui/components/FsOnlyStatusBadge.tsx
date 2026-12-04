import { Check, RefreshCw, WifiOff, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ConversationServiceStatus } from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface FsOnlyStatusBadgeProps {
  status: ConversationServiceStatus;
  retrying?: boolean;
  onRetry?: () => void;
}

function getReasonDescription(status: ConversationServiceStatus, t: I18nTranslator): string {
  if (status.degradedReason) {
    return t(`fsOnly.reason.${status.degradedReason}`);
  }
  return t("fsOnly.reason.default");
}

function formatBridgeDetail(detail: string, isMissingEnv: boolean, t: I18nTranslator): string {
  const missingPrefix = "Missing required environment variable(s):";
  if (isMissingEnv && detail.startsWith(missingPrefix)) {
    const vars = detail.slice(missingPrefix.length).trim();
    return vars ? t("fsOnly.notInjectedVars", { vars }) : t("fsOnly.notInjected");
  }
  return detail;
}

/**
 * Compact header optical badge shown only in FS-Only degradation mode (D-08).
 * Expands an accessible popover with degradation reason, probe timestamps, and Retry Connection.
 */
export function FsOnlyStatusBadge({ status, retrying = false, onRetry }: FsOnlyStatusBadgeProps) {
  const { t, effectiveLocale } = useI18n();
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

  const reasonDescription = getReasonDescription(status, t);
  const isMissingEnv = status.degradedReason === "missing_env";
  const badgeLabel = t("fsOnly.badge");
  const badgeAriaLabel =
    effectiveLocale === "en" || badgeLabel.includes("FS-Only")
      ? badgeLabel
      : `${badgeLabel} (FS-Only)`;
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
        aria-label={badgeAriaLabel}
        title={t("fsOnly.badgeTitle", { reason: reasonDescription })}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded border border-status-warn-border bg-status-warn-bg px-0 text-xs font-semibold leading-none text-status-warn transition-colors hover:bg-surface-3 min-[580px]:h-auto min-[580px]:w-auto min-[580px]:px-2 min-[580px]:py-1"
      >
        <WifiOff size={12} className="shrink-0" aria-hidden="true" />
        <span className="hidden min-[580px]:inline">{badgeLabel}</span>
      </button>

      {open ? (
        <div
          id={dialogId}
          role="dialog"
          aria-label={t("fsOnly.dialogLabel")}
          className="absolute right-0 top-full z-20 mt-2 w-[320px] max-w-[calc(100vw-32px)] rounded-lg border border-line-1 bg-surface-2 p-4 text-left shadow-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <WifiOff size={16} className="shrink-0 text-status-warn" aria-hidden="true" />
              <span className="truncate text-sm font-semibold text-fg-1">
                {t("fsOnly.dialogTitle")}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              aria-label={t("fsOnly.closeDetails")}
              title={t("fsOnly.closeDetails")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded border border-line-1 bg-surface-1 text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg-1"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>

          <div className="mt-2 flex items-center gap-2 rounded border border-status-ok-border bg-status-ok-bg px-2 py-2 text-xs font-normal text-status-ok">
            <Check size={16} className="shrink-0" aria-hidden="true" />
            <span>{t("fsOnly.localTelemetryOk")}</span>
          </div>

          <p className="mt-2 text-sm font-normal text-fg-2">{reasonDescription}</p>

          {status.degradedDetail ? (
            <div className="mt-2 rounded border border-line-1 bg-surface-1 px-2 py-2">
              <div className="text-xs font-semibold text-fg-2">
                {isMissingEnv ? t("fsOnly.optionalBridge") : t("fsOnly.bridgeDetail")}
              </div>
              <p className="mt-1 break-words font-mono text-xs font-normal text-fg-2">
                {formatBridgeDetail(status.degradedDetail, isMissingEnv, t)}
              </p>
            </div>
          ) : null}

          <dl className="mt-4 flex flex-col gap-1 text-xs">
            <div className="flex items-center justify-between gap-2">
              <dt className="font-semibold text-fg-2">{t("fsOnly.lastProbe")}</dt>
              <dd
                className="min-w-0 truncate font-mono font-normal text-fg-1"
                title={status.lastAttemptAt}
              >
                {status.lastAttemptAt}
              </dd>
            </div>
            {status.lastSuccessAt ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="font-semibold text-fg-2">{t("fsOnly.lastSync")}</dt>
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
                <dt className="font-semibold text-fg-2">{t("fsOnly.endpoint")}</dt>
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
              <span>{retrying ? t("fsOnly.retrying") : t("fsOnly.retry")}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
