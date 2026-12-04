import { Check, ChevronDown, Copy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type BaselineExportReport, sanitizeReportForExport } from "../../shared";
import { copyTextWithFallback } from "../bridge/clipboard";
import { useI18n } from "../i18n/I18nProvider";

export interface BaselineReportBarProps {
  report: BaselineExportReport;
  compact?: boolean;
}

/**
 * Redacted baseline JSON export bar with iframe sandbox clipboard fallback.
 */
export function BaselineReportBar({ report, compact = false }: BaselineReportBarProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [clipboardError, setClipboardError] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sanitizedJson = useMemo(() => {
    const sanitized = sanitizeReportForExport(report);
    return JSON.stringify(sanitized, null, 2);
  }, [report]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  async function handleCopyClick() {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }

    const result = await copyTextWithFallback(sanitizedJson);
    if (result.ok) {
      setClipboardError(false);
      setCopied(true);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } else {
      setCopied(false);
      setClipboardError(true);
      setPreviewOpen(true);
    }
  }

  return (
    <section
      aria-label={t("diagnostics.baseline.title")}
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-2" : "p-4"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-normal text-fg-1">{t("diagnostics.baseline.title")}</div>
          <div className="text-xs font-semibold text-fg-3">
            {t("diagnostics.baseline.subtitle")}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPreviewOpen((prev) => !prev)}
            aria-expanded={previewOpen}
            className="inline-flex items-center gap-1 rounded border border-line-1 bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <span>{t("diagnostics.baseline.previewButton")}</span>
            <ChevronDown
              className={`h-4 w-4 transition-transform ${previewOpen ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            onClick={() => {
              void handleCopyClick();
            }}
            className="inline-flex items-center gap-2 rounded border border-line-1 bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            {copied ? (
              <Check className="h-4 w-4 text-status-ok" aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {copied
                ? t("diagnostics.baseline.copiedButton")
                : t("diagnostics.baseline.copyButton")}
            </span>
          </button>
        </div>
      </div>

      {clipboardError ? (
        <div
          role="alert"
          className="mt-2 rounded border border-status-err-border bg-status-err-bg p-2 text-sm font-normal text-status-err"
        >
          {t("diagnostics.baseline.clipboardBlocked")}
        </div>
      ) : null}

      {previewOpen ? (
        <div className="mt-2">
          <textarea
            readOnly
            aria-label={t("diagnostics.baseline.previewButton")}
            value={sanitizedJson}
            onFocus={(event) => event.currentTarget.select()}
            rows={compact ? 5 : 8}
            className="w-full max-h-48 overflow-auto rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          />
        </div>
      ) : null}
    </section>
  );
}
