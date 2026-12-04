import type { AnsiLogLine as AnsiLogLineModel, AnsiSpan, AnsiSpanColor } from "../../shared";
import { useI18n } from "../i18n/I18nProvider";

export interface AnsiLogLineProps {
  line: AnsiLogLineModel;
  wrapLines: boolean;
}

const ANSI_COLOR_CLASSES: Record<AnsiSpanColor, string> = {
  default: "text-fg-1",
  black: "text-fg-2",
  brightBlack: "text-fg-3",
  red: "text-status-err",
  brightRed: "text-status-err font-semibold",
  green: "text-status-ok",
  brightGreen: "text-status-ok font-semibold",
  yellow: "text-status-warn",
  brightYellow: "text-status-warn font-semibold",
  blue: "text-status-info",
  brightBlue: "text-status-info font-semibold",
  magenta: "text-ansi-magenta",
  brightMagenta: "text-ansi-magenta font-semibold",
  cyan: "text-ansi-cyan",
  brightCyan: "text-ansi-cyan font-semibold",
  white: "text-fg-1",
  brightWhite: "text-fg-1 font-semibold",
};

function getSpanClassName(span: AnsiSpan): string {
  const baseColorClass = ANSI_COLOR_CLASSES[span.color];
  const hasBrightSemibold = baseColorClass.includes("font-semibold");
  const weightClass =
    span.bold && !hasBrightSemibold ? "font-semibold" : !hasBrightSemibold ? "font-normal" : "";

  if (span.dim) {
    const dimColor =
      span.color === "default" || span.color === "white"
        ? "text-fg-2 opacity-75"
        : `${baseColorClass} opacity-75`;
    return `${dimColor}${weightClass ? ` ${weightClass}` : ""}`;
  }

  return `${baseColorClass}${weightClass ? ` ${weightClass}` : ""}`;
}

/**
 * Pure declarative ANSI SGR 16-color log line renderer with zero dangerouslySetInnerHTML
 * and semantic error/warning row highlighting (D-05).
 */
export function AnsiLogLine({ line, wrapLines }: AnsiLogLineProps) {
  const { t } = useI18n();
  const rowToneClass =
    line.severity === "error"
      ? "border-l-4 border-status-err bg-status-err-bg"
      : line.severity === "warn"
        ? "border-l-4 border-status-warn bg-status-warn-bg"
        : "border-l-4 border-transparent bg-transparent";

  const rowAriaLabel =
    line.severity === "error"
      ? t("ansi.errorLineLabel")
      : line.severity === "warn"
        ? t("ansi.warnLineLabel")
        : undefined;

  const textContainerClass = wrapLines
    ? "min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-xs leading-normal"
    : "whitespace-pre font-mono text-xs leading-normal";

  let charOffset = 0;

  const rowContent = (
    <>
      <span className="w-12 shrink-0 select-none text-right font-mono text-xs font-normal text-fg-3">
        {line.lineNumber}
      </span>

      {line.severity === "error" ? (
        <span className="shrink-0 select-none text-xs font-semibold text-status-err">ERR</span>
      ) : line.severity === "warn" ? (
        <span className="shrink-0 select-none text-xs font-semibold text-status-warn">WARN</span>
      ) : null}

      <span className={textContainerClass}>
        {line.spans.length === 0 ? (
          <span className="font-normal text-fg-1">{"\u00a0"}</span>
        ) : (
          line.spans.map((span) => {
            const spanKey = `${line.lineNumber}-${charOffset}-${span.color}`;
            charOffset += span.text.length;
            return (
              <span key={spanKey} className={getSpanClassName(span)}>
                {span.text}
              </span>
            );
          })
        )}
      </span>
    </>
  );

  if (rowAriaLabel) {
    return (
      <div
        role="note"
        aria-label={rowAriaLabel}
        data-severity={line.severity}
        className={`flex items-start gap-2 px-2 py-1 ${rowToneClass}`}
      >
        {rowContent}
      </div>
    );
  }

  return (
    <div
      data-severity={line.severity}
      className={`flex items-start gap-2 px-2 py-1 ${rowToneClass}`}
    >
      {rowContent}
    </div>
  );
}
