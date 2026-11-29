import fs from "node:fs";
import path from "node:path";
import {
  MAX_DENY_REASON_CHARS,
  PRE_TOOL_ALLOW_MARKER,
  UI_PREFS_FILENAME,
} from "../shared/constants";
import type { BridgeEventDecision } from "../shared/types";
import { isPlainRecord, readNestedRecord, readNonEmptyString } from "./hook-utils";

export interface PowerShellLexicalScan {
  stripped: string;
  comments: string[];
  hasAllowMarker: boolean;
  isMultiLine: boolean;
  hasHereString: boolean;
}

export interface PreToolGovernanceOutcome {
  stdoutObj: {
    decision: "allow" | "deny";
    reason?: string;
    overwrite?: Record<string, string>;
  };
  decision: Extract<BridgeEventDecision, "allow" | "deny" | "rewritten" | "bypassed">;
  matchedRule?:
    | "start_process_detached"
    | "cmd_c_start"
    | "dotnet_detached_start"
    | "wscript_detached"
    | "python_unbuffered";
  reason?: string;
  overwrittenKey?: string;
}

type DenyRuleId =
  | "start_process_detached"
  | "cmd_c_start"
  | "dotnet_detached_start"
  | "wscript_detached";

interface ScannedStatement {
  stripped: string;
  code: string;
}

interface InternalScanResult extends PowerShellLexicalScan {
  statements: ScannedStatement[];
}

const DENY_MESSAGES: Record<DenyRuleId, string> = {
  start_process_detached:
    'Start-Process/saps/start without -Wait or output redirection leaks pipe handles. Fix: Start-Process -Wait -FilePath "<exe>" (or redirect stdout+stderr).',
  cmd_c_start:
    "cmd /c start spawns a detached process that leaks pipe handles. Fix: run the exe directly or use Start-Process -Wait.",
  dotnet_detached_start:
    'Process::Start() without .WaitForExit() leaks pipe handles. Fix: [Diagnostics.Process]::Start("<exe>").WaitForExit().',
  wscript_detached:
    'wscript.exe spawns a detached GUI host. Fix: use cscript.exe //NoLogo "<script.vbs>".',
};

const ALLOW_COMMENT_RE =
  /^(?:#\s*agy-vitals:allow(?:\s|$)|<#\s*agy-vitals:allow(?:\s[\s\S]*?)?#>)/i;
const CMD_PREFIX = String.raw`^(?:(?:\$\(|\()\s*)?(?:&\s*|\.\s+)?(?:\$[A-Za-z_]\w*\s*=\s*)?`;
const START_PROCESS_CMD_RE = new RegExp(`${CMD_PREFIX}(?:start-process|saps|start)(?=\\s|$)`, "i");
const CMD_C_PREFIX_RE = new RegExp(`${CMD_PREFIX}cmd(?:\\.exe)?\\s+\\/[ck](?:\\s|$)`, "i");
const CMD_C_START_RE = new RegExp(
  `${CMD_PREFIX}cmd(?:\\.exe)?\\s+\\/[ck]\\s+(?:["']\\s*)?(?:&\\s*)?start(?:\\.exe)?(?:\\s|$|["'])`,
  "i",
);
const DOTNET_START_RE = /\[(?:system\.)?diagnostics\.process\]::start\s*\(/i;
const WAIT_FOR_EXIT_RE = /\.waitforexit\s*\(/i;
const WSCRIPT_CMD_RE = new RegExp(`${CMD_PREFIX}wscript(?:\\.exe)?(?:\\s|$)`, "i");

const FLAG_WAIT_RE = /(?:^|\s)-wait(?:\s|$|:\s*(?:\$true|1)\b)/i;
const FLAG_REDIRECT_OUT_RE = /(?:^|\s)-redirectstandardoutput(?:\s|$|:)/i;
const FLAG_REDIRECT_ERR_RE = /(?:^|\s)-redirectstandarderror(?:\s|$|:)/i;

const UNSAFE_PYTHON_STRIPPED_RE = /[|;><&{}`]|\$\(|\$\{/;
const UNSAFE_PYTHON_RAW_RE = /\$\(|\$\{/;
const PYTHON_ALREADY_UNBUFFERED_RE = /\bPYTHONUNBUFFERED\b/i;
const PYTHON_U_FLAG_RE = /(?:^|\s)-u(?:\s|$)/;
const PYTHON_QUERY_FLAG_RE = /(?:^|\s)(?:--version|-V|--help|-h)(?:\s|$)/;
const PYTHON_BASENAME_RE = /^(?:python(?:3(?:\.\d+)?)?|py|pytest)(?:\.exe)?$/i;

const COMMAND_KEYS = ["CommandLine", "commandLine", "command"] as const;

function extractCommandTarget(
  payload: Record<string, unknown>,
): { command: string; cmdKey: string } | null {
  const toolCall = readNestedRecord(payload, ["toolCall", "tool_call"]);
  const argsContainer =
    readNestedRecord(toolCall, ["args", "toolInput", "tool_input", "input"]) ??
    readNestedRecord(payload, ["toolInput", "tool_input", "args", "input"]);

  for (const container of [argsContainer, payload]) {
    if (container === null) {
      continue;
    }
    for (const key of COMMAND_KEYS) {
      const val = container[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return { command: val, cmdKey: key };
      }
    }
  }
  return null;
}

function scanPowerShellInternal(command: string): InternalScanResult {
  const len = command.length;
  const comments: string[] = [];
  const statements: ScannedStatement[] = [];
  let stripped = "";
  let stmtStripped = "";
  let stmtCode = "";
  const isMultiLine = command.includes("\n") || command.includes("\r");
  let hasHereString = false;

  const flushStatement = (): void => {
    if (stmtStripped.trim().length > 0 || stmtCode.trim().length > 0) {
      statements.push({ stripped: stmtStripped, code: stmtCode });
    }
    stmtStripped = "";
    stmtCode = "";
  };

  const pushCode = (strippedChunk: string, codeChunk: string): void => {
    stripped += strippedChunk;
    stmtStripped += strippedChunk;
    stmtCode += codeChunk;
  };

  let i = 0;
  while (i < len) {
    const ch = command[i];

    if (ch === "\r" || ch === "\n") {
      stripped += ch;
      flushStatement();
      i += 1;
      continue;
    }

    // Backtick escape outside quotes prevents fake comment/quote starts.
    if (ch === "`" && i + 1 < len) {
      const pair = ch + command[i + 1];
      pushCode(pair, pair);
      i += 2;
      continue;
    }

    // Here-string: @"<newline>...<newline>"@ or @'<newline>...<newline>'@
    if (
      ch === "@" &&
      i + 2 < len &&
      (command[i + 1] === '"' || command[i + 1] === "'") &&
      (command[i + 2] === "\r" || command[i + 2] === "\n")
    ) {
      const quoteChar = command[i + 1];
      hasHereString = true;
      const start = i;
      i += 2;
      while (i < len) {
        if (
          command[i] === quoteChar &&
          i + 1 < len &&
          command[i + 1] === "@" &&
          (command[i - 1] === "\n" || command[i - 1] === "\r")
        ) {
          i += 2;
          break;
        }
        i += 1;
      }
      pushCode(" ", command.slice(start, i));
      continue;
    }

    // Block comment: <# ... #>
    if (ch === "<" && i + 1 < len && command[i + 1] === "#") {
      const start = i;
      i += 2;
      while (i < len) {
        if (command[i] === "#" && i + 1 < len && command[i + 1] === ">") {
          i += 2;
          break;
        }
        i += 1;
      }
      comments.push(command.slice(start, i).trim());
      pushCode(" ", " ");
      continue;
    }

    // Single-quoted string: '...' with '' escape
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (command[i] === "'") {
          if (i + 1 < len && command[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushCode("''", command.slice(start, i));
      continue;
    }

    // Double-quoted string: "..." with PowerShell backtick escape
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        const cur = command[i];
        if (cur === "`" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      pushCode('""', command.slice(start, i));
      continue;
    }

    // Line comment: # ... (only valid at token start in PowerShell)
    if (ch === "#" && (i === 0 || /[\s;()|&{}]/.test(command[i - 1]))) {
      const start = i;
      while (i < len && command[i] !== "\r" && command[i] !== "\n") {
        i += 1;
      }
      comments.push(command.slice(start, i).trim());
      continue;
    }

    // Statement separators in unquoted code
    if (ch === ";" || ch === "|" || ch === "{" || ch === "}") {
      stripped += ch;
      if (ch === "|" && i + 1 < len && command[i + 1] === "|") {
        stripped += "|";
        i += 2;
      } else {
        i += 1;
      }
      flushStatement();
      continue;
    }

    if (ch === "&" && i + 1 < len && command[i + 1] === "&") {
      stripped += "&&";
      flushStatement();
      i += 2;
      continue;
    }

    pushCode(ch, ch);
    i += 1;
  }

  flushStatement();

  return {
    stripped,
    comments,
    hasAllowMarker: comments.some((comment) => ALLOW_COMMENT_RE.test(comment)),
    isMultiLine,
    hasHereString,
    statements,
  };
}

/**
 * Single-pass PowerShell 5.1 lexical scanner that strips quoted strings and here-strings
 * into neutral placeholders while collecting real unquoted comments.
 */
export function scanPowerShellCommand(command: string): PowerShellLexicalScan {
  const { stripped, comments, hasAllowMarker, isMultiLine, hasHereString } =
    scanPowerShellInternal(command);
  return { stripped, comments, hasAllowMarker, isMultiLine, hasHereString };
}

/**
 * Lazily reads `${pluginDataDir}/ui-prefs.json` and checks `governanceStrictPreToolUse`.
 * Fail-safe: returns `true` whenever the file is missing, unreadable, corrupt, or field is omitted.
 */
export function readGovernanceStrictPrefSync(pluginDataDir: string): boolean {
  const trimmedDir = pluginDataDir.trim();
  if (trimmedDir.length === 0) {
    return true;
  }

  try {
    const raw = fs.readFileSync(path.join(trimmedDir, UI_PREFS_FILENAME), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isPlainRecord(parsed) && parsed.governanceStrictPreToolUse === false) {
      return false;
    }
  } catch {
    // Fail-safe: keep strict governance active when prefs cannot be read.
  }

  return true;
}

function detectHighRiskRule(statements: readonly ScannedStatement[]): DenyRuleId | null {
  for (const stmt of statements) {
    const seg = stmt.stripped.trim();
    if (seg.length === 0) {
      continue;
    }

    // Rule A: Start-Process / saps / start without -Wait and without both output redirections
    if (START_PROCESS_CMD_RE.test(seg)) {
      const hasWait = FLAG_WAIT_RE.test(seg);
      const hasDualRedirect = FLAG_REDIRECT_OUT_RE.test(seg) && FLAG_REDIRECT_ERR_RE.test(seg);
      if (!hasWait && !hasDualRedirect) {
        return "start_process_detached";
      }
    }

    // Rule B: cmd /c start (or cmd.exe /c "start ...") nested shell escape
    if (CMD_C_PREFIX_RE.test(seg) && CMD_C_START_RE.test(stmt.code.trim())) {
      return "cmd_c_start";
    }

    // Rule C1: [System.Diagnostics.Process]::Start(...) without .WaitForExit(...)
    if (DOTNET_START_RE.test(seg) && !WAIT_FOR_EXIT_RE.test(seg)) {
      return "dotnet_detached_start";
    }

    // Rule C2: detached GUI script host wscript / wscript.exe
    if (WSCRIPT_CMD_RE.test(seg)) {
      return "wscript_detached";
    }
  }

  return null;
}

function extractFirstExecutableToken(trimmed: string): string | null {
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    const endQuote = trimmed.indexOf(first, 1);
    if (endQuote <= 1) {
      return null;
    }
    return trimmed.slice(1, endQuote);
  }
  const match = /^(\S+)/.exec(trimmed);
  return match ? match[1] : null;
}

function getExecutableBaseName(token: string): string {
  const lastSep = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return lastSep >= 0 ? token.slice(lastSep + 1) : token;
}

function tryBuildPythonUnbufferedOverwrite(
  rawCommand: string,
  scan: PowerShellLexicalScan,
  cmdKey: string,
): PreToolGovernanceOutcome | null {
  if (scan.isMultiLine || scan.hasHereString || scan.comments.length > 0) {
    return null;
  }

  const trimmed = rawCommand.trim();
  const strippedTrimmed = scan.stripped.trim();
  if (trimmed.length === 0 || strippedTrimmed.length === 0) {
    return null;
  }

  if (
    UNSAFE_PYTHON_STRIPPED_RE.test(strippedTrimmed) ||
    UNSAFE_PYTHON_RAW_RE.test(trimmed) ||
    PYTHON_ALREADY_UNBUFFERED_RE.test(trimmed) ||
    PYTHON_U_FLAG_RE.test(strippedTrimmed) ||
    PYTHON_QUERY_FLAG_RE.test(strippedTrimmed)
  ) {
    return null;
  }

  const firstToken = extractFirstExecutableToken(trimmed);
  if (firstToken === null) {
    return null;
  }

  const baseName = getExecutableBaseName(firstToken);
  if (!PYTHON_BASENAME_RE.test(baseName)) {
    return null;
  }

  return {
    stdoutObj: {
      decision: "allow",
      overwrite: {
        [cmdKey]: `$env:PYTHONUNBUFFERED='1'; ${trimmed}`,
      },
    },
    decision: "rewritten",
    matchedRule: "python_unbuffered",
    overwrittenKey: cmdKey,
  };
}

function clampDenyReason(reason: string): string {
  if (reason.length < MAX_DENY_REASON_CHARS) {
    return reason;
  }
  return reason.slice(0, MAX_DENY_REASON_CHARS - 1);
}

/**
 * Evaluates a `PreToolUse` stdin payload for tiered PowerShell governance:
 * D-02 high-confidence handle-leak hard deny, D-03 dual-channel bypass, and D-01 Python unbuffered rewrite.
 * Strictly fail-open on unexpected errors.
 */
export function evaluatePreToolGovernance(
  payload: Record<string, unknown> | null,
  pluginDataDir = "",
): PreToolGovernanceOutcome {
  try {
    if (!isPlainRecord(payload)) {
      return { stdoutObj: { decision: "allow" }, decision: "allow" };
    }

    const toolCall = readNestedRecord(payload, ["toolCall", "tool_call"]);
    const toolName =
      readNonEmptyString(payload, ["toolName", "tool_name"]) ??
      readNonEmptyString(toolCall, ["name", "toolName", "tool_name"]);

    if (toolName !== undefined && toolName !== "run_command") {
      return { stdoutObj: { decision: "allow" }, decision: "allow" };
    }

    const target = extractCommandTarget(payload);
    if (target === null) {
      return { stdoutObj: { decision: "allow" }, decision: "allow" };
    }

    const scan = scanPowerShellInternal(target.command);
    const matchedDenyRule = detectHighRiskRule(scan.statements);

    if (matchedDenyRule !== null) {
      if (scan.hasAllowMarker || !readGovernanceStrictPrefSync(pluginDataDir)) {
        return {
          stdoutObj: { decision: "allow" },
          decision: "bypassed",
          matchedRule: matchedDenyRule,
        };
      }

      const reason = clampDenyReason(
        `Blocked: ${DENY_MESSAGES[matchedDenyRule]} To bypass: ${PRE_TOOL_ALLOW_MARKER}`,
      );
      return {
        stdoutObj: { decision: "deny", reason },
        decision: "deny",
        matchedRule: matchedDenyRule,
        reason,
      };
    }

    const pythonRewrite = tryBuildPythonUnbufferedOverwrite(target.command, scan, target.cmdKey);
    if (pythonRewrite !== null) {
      return pythonRewrite;
    }

    return { stdoutObj: { decision: "allow" }, decision: "allow" };
  } catch {
    return { stdoutObj: { decision: "allow" }, decision: "allow" };
  }
}
