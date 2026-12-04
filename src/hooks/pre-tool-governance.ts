import {
  ACTIVE_RULES_FILENAME,
  MAX_DENY_REASON_CHARS,
  PRE_TOOL_ALLOW_MARKER,
  UI_PREFS_FILENAME,
} from "../shared/constants";
import type { BridgeEventDecision } from "../shared/types";
import { fs, isPlainRecord, path, readJsonSync, readObj, readStr } from "./hook-utils";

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
  decision: Extract<BridgeEventDecision, "allow" | "deny" | "rewritten" | "bypassed" | "warn">;
  matchedRule?: string;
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

const UNSAFE_PYTHON_STRIPPED_RE =
  /[|;><&{}`]|\$\(|\$\{|(?:^|\s)(?:-u|--version|-V|--help|-h)(?:\s|$)/;
const UNSAFE_PYTHON_RAW_RE = /\$\(|\$\{|\bPYTHONUNBUFFERED\b/i;
const PYTHON_BASENAME_RE = /^(?:python(?:3(?:\.\d+)?)?|py|pytest)(?:\.exe)?$/i;

const COMMAND_KEYS = ["CommandLine", "commandLine", "command"] as const;

function extractCommandTarget(
  payload: Record<string, unknown>,
): { command: string; cmdKey: string } | null {
  const toolCall = readObj([payload], ["toolCall", "tool_call"]);
  const argsContainer =
    readObj([toolCall], ["args", "toolInput", "tool_input", "input"]) ??
    readObj([payload], ["toolInput", "tool_input", "args", "input"]);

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
    const next = command[i + 1];
    if (
      ch === "@" &&
      (next === '"' || next === "'") &&
      (command[i + 2] === "\r" || command[i + 2] === "\n")
    ) {
      hasHereString = true;
      const start = i;
      i += 2;
      while (i < len) {
        if (
          command[i] === next &&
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
    if (ch === "<" && next === "#") {
      const start = i;
      i += 2;
      while (i < len) {
        if (command[i] === "#" && command[i + 1] === ">") {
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
          if (command[i + 1] === "'") {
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
    if (";|{}".includes(ch)) {
      stripped += ch;
      if (ch === "|" && next === "|") {
        stripped += "|";
        i += 2;
      } else {
        i += 1;
      }
      flushStatement();
      continue;
    }

    if (ch === "&" && next === "&") {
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
  const parsed = readJsonSync(path.join(trimmedDir, UI_PREFS_FILENAME));
  return !(isPlainRecord(parsed) && parsed.governanceStrictPreToolUse === false);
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
  if (
    !trimmed ||
    !strippedTrimmed ||
    UNSAFE_PYTHON_STRIPPED_RE.test(strippedTrimmed) ||
    UNSAFE_PYTHON_RAW_RE.test(trimmed)
  ) {
    return null;
  }

  const firstToken = extractFirstExecutableToken(trimmed);
  if (firstToken === null) {
    return null;
  }

  const baseName = firstToken.slice(
    Math.max(firstToken.lastIndexOf("/"), firstToken.lastIndexOf("\\")) + 1,
  );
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
  return reason.length < MAX_DENY_REASON_CHARS
    ? reason
    : reason.slice(0, MAX_DENY_REASON_CHARS - 1);
}

const ALLOW_OUTCOME = (): PreToolGovernanceOutcome => ({
  stdoutObj: { decision: "allow" },
  decision: "allow",
});

const STMT_CALL_PREFIX_RE = /^(?:\$[A-Za-z_]\w*\s*=\s*)?(?:&\s*|\.\s+)?/;

type CompactExemption = { k: 0; p: string } | { k: 1; r: RegExp };

interface CompiledCompactRule {
  i: string;
  k: 0 | 1 | 2;
  p: string;
  r?: RegExp;
  m: string;
  e?: CompactExemption[];
}

function compileSafeRegex(pattern: string, flags: unknown): RegExp | null {
  if (flags !== undefined && flags !== "" && flags !== "i" && flags !== "m" && flags !== "im") {
    return null;
  }
  try {
    return new RegExp(pattern, flags ?? "");
  } catch {
    return null;
  }
}

function safeRegexTest(re: RegExp | undefined, text: string): boolean {
  if (!re) {
    return false;
  }
  try {
    return re.test(text);
  } catch {
    return false;
  }
}

function compileExemptions(raw: unknown): CompactExemption[] | undefined | null {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: CompactExemption[] = [];
  const limit = Math.min(raw.length, 8);
  for (let idx = 0; idx < limit; idx += 1) {
    const item = raw[idx];
    if (!Array.isArray(item)) {
      return null;
    }
    const [exKind, exPat, exFlags] = item as unknown[];
    if (
      (exKind !== 0 && exKind !== 1) ||
      typeof exPat !== "string" ||
      !exPat ||
      exPat.length > 128
    ) {
      return null;
    }
    if (exKind === 0) {
      out.push({ k: 0, p: exPat.toLowerCase() });
    } else {
      const compiled = compileSafeRegex(exPat, exFlags);
      if (!compiled) {
        return null;
      }
      out.push({ k: 1, r: compiled });
    }
  }
  return out;
}

function parseCompactActiveRules(raw: unknown): {
  d: CompiledCompactRule[];
  w: CompiledCompactRule[];
} {
  if (!isPlainRecord(raw) || raw.v !== 1 || !Array.isArray(raw.d) || !Array.isArray(raw.w)) {
    return { d: [], w: [] };
  }
  let remaining = 200;
  const compileBucket = (bucket: unknown[]): CompiledCompactRule[] => {
    const out: CompiledCompactRule[] = [];
    for (let idx = 0; idx < bucket.length && remaining > 0; idx += 1) {
      const item = bucket[idx];
      if (!isPlainRecord(item)) {
        continue;
      }
      const { i, k, p, f, m, e } = item;
      if (
        typeof i !== "string" ||
        !i.trim() ||
        (k !== 0 && k !== 1 && k !== 2) ||
        typeof p !== "string" ||
        !p ||
        p.length > 256 ||
        typeof m !== "string"
      ) {
        continue;
      }
      let compiledRe: RegExp | undefined;
      if (k === 2) {
        const re = compileSafeRegex(p, f);
        if (!re) {
          continue;
        }
        compiledRe = re;
      }
      const exemptions = compileExemptions(e);
      if (exemptions === null) {
        continue;
      }
      out.push({
        i: i.trim(),
        k,
        p: k === 2 ? p : p.toLowerCase(),
        r: compiledRe,
        m: m.slice(0, 240),
        e: exemptions,
      });
      remaining -= 1;
    }
    return out;
  };
  return { d: compileBucket(raw.d), w: compileBucket(raw.w) };
}

function matchesCompactRule(rule: CompiledCompactRule, segments: readonly string[]): boolean {
  const matched = segments.some((seg) => {
    if (rule.k === 0) {
      const cmd = seg.replace(STMT_CALL_PREFIX_RE, "").toLowerCase();
      return cmd === rule.p || (cmd.startsWith(rule.p) && /^\s/.test(cmd.slice(rule.p.length)));
    }
    if (rule.k === 1) {
      return seg.toLowerCase().includes(rule.p);
    }
    return safeRegexTest(rule.r, seg);
  });
  if (!matched) {
    return false;
  }
  return !rule.e?.some((ex) =>
    segments.some((seg) =>
      ex.k === 0 ? seg.toLowerCase().includes(ex.p) : safeRegexTest(ex.r, seg),
    ),
  );
}

function loadCompactActiveRules(
  pluginDataDir: string,
): { d: CompiledCompactRule[]; w: CompiledCompactRule[] } | null {
  const dir = pluginDataDir.trim();
  if (!dir) {
    return null;
  }
  const activePath = path.join(dir, ACTIVE_RULES_FILENAME);
  if (!fs.existsSync(activePath)) {
    return null;
  }
  return parseCompactActiveRules(readJsonSync(activePath, 262_144));
}

function buildDenyOutcome(
  ruleId: string,
  msg: string,
  hasAllowMarker: boolean,
  pluginDataDir: string,
): PreToolGovernanceOutcome {
  if (hasAllowMarker || !readGovernanceStrictPrefSync(pluginDataDir)) {
    return {
      stdoutObj: { decision: "allow" },
      decision: "bypassed",
      matchedRule: ruleId,
    };
  }
  const reason = clampDenyReason(`${msg} To bypass: ${PRE_TOOL_ALLOW_MARKER}`);
  return {
    stdoutObj: { decision: "deny", reason },
    decision: "deny",
    matchedRule: ruleId,
    reason,
  };
}

/**
 * Evaluates a `PreToolUse` stdin payload for tiered PowerShell governance:
 * D-01/D-02/D-03/D-04 built-in 4 denies > custom deny > python_unbuffered > custom warn > allow.
 * Strictly fail-open on unexpected errors.
 */
export function evaluatePreToolGovernance(
  payload: Record<string, unknown> | null,
  pluginDataDir = "",
): PreToolGovernanceOutcome {
  try {
    if (!isPlainRecord(payload)) {
      return ALLOW_OUTCOME();
    }

    const toolCall = readObj([payload], ["toolCall", "tool_call"]);
    const toolName =
      readStr([payload], ["toolName", "tool_name"]) ??
      readStr([toolCall], ["name", "toolName", "tool_name"]);

    if (toolName !== undefined && toolName !== "run_command") {
      return ALLOW_OUTCOME();
    }

    const target = extractCommandTarget(payload);
    if (target === null) {
      return ALLOW_OUTCOME();
    }

    const scan = scanPowerShellInternal(target.command);
    const matchedDenyRule = detectHighRiskRule(scan.statements);
    if (matchedDenyRule !== null) {
      return buildDenyOutcome(
        matchedDenyRule,
        `Blocked: ${DENY_MESSAGES[matchedDenyRule]}`,
        scan.hasAllowMarker,
        pluginDataDir,
      );
    }

    const activeRules = loadCompactActiveRules(pluginDataDir);
    const strippedSegments =
      activeRules !== null
        ? scan.statements.map((s) => s.stripped.trim()).filter((s) => s.length > 0)
        : [];
    if (activeRules !== null) {
      for (const rule of activeRules.d) {
        if (matchesCompactRule(rule, strippedSegments)) {
          return buildDenyOutcome(
            rule.i,
            `Blocked [${rule.i}]: ${rule.m}`,
            scan.hasAllowMarker,
            pluginDataDir,
          );
        }
      }
    }

    const pyOutcome = tryBuildPythonUnbufferedOverwrite(target.command, scan, target.cmdKey);
    if (pyOutcome !== null) {
      return pyOutcome;
    }

    if (activeRules !== null) {
      for (const rule of activeRules.w) {
        if (matchesCompactRule(rule, strippedSegments)) {
          return {
            stdoutObj: { decision: "allow" },
            decision: "warn",
            matchedRule: rule.i,
          };
        }
      }
    }

    return ALLOW_OUTCOME();
  } catch {
    return ALLOW_OUTCOME();
  }
}
