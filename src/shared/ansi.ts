import type { AnsiLogLine, AnsiSpan, AnsiSpanColor, LogLineSeverity } from "./types";

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI OSC sequence detection requires ESC and BEL bytes
const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|\x9c)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI CSI sequence detection requires ESC byte
const CSI_SEQUENCE_RE = /\x1b\[([0-?]*[ -/]*[@-~])/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI SGR sequence parser requires ESC byte
const SGR_SEQUENCE_RE = /\x1b\[([0-9;]*)m/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI charset/2-byte ESC cleanup requires ESC byte
const CHARSET_ESC_RE = /\x1b[()#%*+\-/][@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI 2-byte ESC cleanup requires ESC byte
const TWO_BYTE_ESC_RE = /\x1b(?!\[)[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Lone ESC cleanup requires ESC byte
const LONE_NON_SGR_ESC_RE = /\x1b(?!\[[0-9;]*m)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: C0 and DEL control character stripping
const CONTROL_CHARS_EXCEPT_TAB_CR_LF_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Stripping all ESC bytes in plain-text mode
const ANY_ESC_RE = /\x1b/g;

const STDERR_PREFIX_RE = /^\s*(?:\[stderr\]|stderr:)/i;
const ERROR_LINE_RE = /\b(ERROR|FATAL|CRITICAL|PANIC|UnhandledPromiseRejection)\b/i;
const EXCEPTION_LINE_RE = /\b\w*Exception\b/;
const WARN_LINE_RE = /\b(WARN|WARNING|DEPRECATED)\b/i;

const STANDARD_COLORS: readonly AnsiSpanColor[] = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
];

const BRIGHT_COLORS: readonly AnsiSpanColor[] = [
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];

interface AnsiStyleState {
  color: AnsiSpanColor;
  bold: boolean;
  dim: boolean;
}

function stripNonSgrSequences(input: string): string {
  return input
    .replace(OSC_SEQUENCE_RE, "")
    .replace(CSI_SEQUENCE_RE, (fullMatch, body: string) => (body.endsWith("m") ? fullMatch : ""))
    .replace(CHARSET_ESC_RE, "")
    .replace(TWO_BYTE_ESC_RE, "")
    .replace(LONE_NON_SGR_ESC_RE, "")
    .replace(CONTROL_CHARS_EXCEPT_TAB_CR_LF_RE, "");
}

function collapseCarriageReturns(line: string): string {
  if (!line.includes("\r")) {
    return line;
  }
  const segments = line.split("\r");
  let targetIndex = segments.length - 1;
  while (targetIndex > 0 && segments[targetIndex].length === 0) {
    targetIndex -= 1;
  }
  const targetSegment = segments[targetIndex] ?? "";
  if (targetIndex === 0) {
    return targetSegment;
  }

  let preservedSgr = "";
  for (let i = 0; i < targetIndex; i += 1) {
    const matches = segments[i].match(SGR_SEQUENCE_RE);
    if (matches) {
      preservedSgr += matches.join("");
    }
  }
  return `${preservedSgr}${targetSegment}`;
}

function applySgrParams(state: AnsiStyleState, rawParams: string): void {
  const parts = rawParams.length === 0 ? ["0"] : rawParams.split(";");
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i].length === 0 ? 0 : Number.parseInt(parts[i], 10);
    if (Number.isNaN(code)) {
      continue;
    }

    if (code === 0) {
      state.color = "default";
      state.bold = false;
      state.dim = false;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 39) {
      state.color = "default";
    } else if (code >= 30 && code <= 37) {
      state.color = STANDARD_COLORS[code - 30];
    } else if (code >= 90 && code <= 97) {
      state.color = BRIGHT_COLORS[code - 90];
    } else if (code === 38 || code === 48) {
      // Skip 256-color (5;n) or 24-bit RGB (2;r;g;b) sub-parameters safely.
      const mode = Number.parseInt(parts[i + 1] ?? "", 10);
      if (mode === 5) {
        i += 2;
      } else if (mode === 2) {
        i += 4;
      }
    }
    // 40-47, 49, 100-107 background codes are intentionally ignored to preserve dual-theme contrast.
  }
}

function appendSpan(spans: AnsiSpan[], text: string, state: AnsiStyleState): void {
  if (text.length === 0) {
    return;
  }
  const prev = spans[spans.length - 1];
  if (prev && prev.color === state.color && prev.bold === state.bold && prev.dim === state.dim) {
    prev.text += text;
    return;
  }
  spans.push({
    text,
    color: state.color,
    bold: state.bold,
    dim: state.dim,
  });
}

/**
 * Strips all ANSI escape sequences (including SGR, CSI, OSC) and control characters,
 * returning plain readable text.
 */
export function stripAnsiAndControl(input: string): string {
  return input
    .replace(OSC_SEQUENCE_RE, "")
    .replace(CSI_SEQUENCE_RE, "")
    .replace(CHARSET_ESC_RE, "")
    .replace(TWO_BYTE_ESC_RE, "")
    .replace(ANY_ESC_RE, "")
    .replace(CONTROL_CHARS_EXCEPT_TAB_CR_LF_RE, "");
}

/**
 * Classifies a cleaned log line into semantic severity (`error`, `warn`, `normal`)
 * and detects explicit `stderr` markers.
 */
export function classifyLogLineSeverity(
  plainText: string,
  explicitStderr?: boolean,
): { severity: LogLineSeverity; isStderr: boolean } {
  const isStderr = explicitStderr === true || STDERR_PREFIX_RE.test(plainText);
  if (isStderr || ERROR_LINE_RE.test(plainText) || EXCEPTION_LINE_RE.test(plainText)) {
    return { severity: "error", isStderr };
  }
  if (WARN_LINE_RE.test(plainText)) {
    return { severity: "warn", isStderr: false };
  }
  return { severity: "normal", isStderr: false };
}

/**
 * Parses a single raw log line into structured ANSI SGR spans, plain text, and semantic severity.
 * Pure function with zero DOM or Node dependencies.
 */
export function parseAnsiLine(rawLine: string, lineNumber = 1): AnsiLogLine {
  const sanitized = collapseCarriageReturns(stripNonSgrSequences(rawLine));
  const state: AnsiStyleState = {
    color: "default",
    bold: false,
    dim: false,
  };
  const spans: AnsiSpan[] = [];

  SGR_SEQUENCE_RE.lastIndex = 0;
  let lastIndex = 0;
  let match = SGR_SEQUENCE_RE.exec(sanitized);

  while (match !== null) {
    if (match.index > lastIndex) {
      appendSpan(spans, sanitized.slice(lastIndex, match.index), state);
    }
    applySgrParams(state, match[1] ?? "");
    lastIndex = SGR_SEQUENCE_RE.lastIndex;
    match = SGR_SEQUENCE_RE.exec(sanitized);
  }

  if (lastIndex < sanitized.length) {
    appendSpan(spans, sanitized.slice(lastIndex), state);
  }

  const plainText = spans.map((span) => span.text).join("");
  const { severity, isStderr } = classifyLogLineSeverity(plainText);

  return {
    lineNumber,
    rawText: rawLine,
    plainText,
    severity,
    isStderr,
    spans,
  };
}

/**
 * Parses multi-line raw ANSI log output into structured `AnsiLogLine[]` records.
 */
export function parseAnsiLogText(rawText: string, startLineNumber = 1): AnsiLogLine[] {
  if (rawText.length === 0) {
    return [];
  }
  const lines = rawText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((line, index) => parseAnsiLine(line, startLineNumber + index));
}
