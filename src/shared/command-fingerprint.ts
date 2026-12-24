import { stripAnsiAndControl } from "./ansi";
import { redactLogForCopy } from "./redaction";
import type { BridgeEvent } from "./types";

export interface CommandFingerprintResult {
  fingerprint: string;
  executable: string;
  sampleCommandRedacted: string;
}

const MAX_SAMPLE_COMMAND_CHARS = 240;
const MAX_SEGMENTS = 3;

const ANALYTICS_URL_USERINFO_RE = /((?:https?|wss?|ftp):\/\/)[^/\s@]+@/gi;
const ANALYTICS_CLI_SECRET_FLAG_RE =
  /(--(?:[a-z0-9_-]*[-_])?(?:token|api[-_]?key|apikey|secret|password|passwd|access[-_]?key|private[-_]?key))(=|\s+)(?!--)(?:Bearer\s+)?("[^"]*"|'[^']*'|[^\s"'&;]+)/gi;
const ANALYTICS_SECRET_ASSIGN_RE =
  /(^|[\s;&|?(])([a-z0-9_]*(?:token|secret|password|passwd|api_key|apikey|access_key|private_key))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'&;]+)/gi;
const ANALYTICS_QUOTED_WIN_BACKSLASH_USER_RE =
  /(["'])([A-Za-z]:\\Users\\)([^\\/:*?"'<>|\r\n]+)(?=\1)/g;
const ANALYTICS_QUOTED_WIN_SLASH_USER_RE = /(["'])([A-Za-z]:\/Users\/)([^/:*?"'<>|\r\n]+)(?=\1)/g;
const ANALYTICS_QUOTED_MAC_USER_RE = /(["'])(\/Users\/)([^/:*?"'<>|\r\n]+)(?=\1)/g;
const ANALYTICS_QUOTED_LINUX_USER_RE = /(["'])(\/home\/)([^/:*?"'<>|\r\n]+)(?=\1)/g;
const ANALYTICS_UNQUOTED_WIN_BACKSLASH_USER_RE =
  /([A-Za-z]:\\Users\\)([^\\/:*?"'<>|\r\n\s;|&]+)(?=[\\/\s;|&]|$)/g;
const ANALYTICS_UNQUOTED_WIN_SLASH_USER_RE =
  /([A-Za-z]:\/Users\/)([^/:*?"'<>|\r\n\s;|&]+)(?=[/\s;|&]|$)/g;
const ANALYTICS_UNQUOTED_MAC_USER_RE = /(\/Users\/)([^/:*?"'<>|\r\n\s;|&]+)(?=[/\s;|&]|$)/g;
const ANALYTICS_UNQUOTED_LINUX_USER_RE = /(\/home\/)([^/:*?"'<>|\r\n\s;|&]+)(?=[/\s;|&]|$)/g;

/**
 * Extended redaction pass for analytics command previews and exports without modifying
 * `src/shared/redaction.ts` (preserving the strict `dist/hooks/entry.cjs` size budget).
 */
export function redactAnalyticsCommandText(input: string): string {
  return redactLogForCopy(input)
    .replace(ANALYTICS_URL_USERINFO_RE, "$1<REDACTED>@")
    .replace(ANALYTICS_CLI_SECRET_FLAG_RE, "$1$2<REDACTED>")
    .replace(ANALYTICS_SECRET_ASSIGN_RE, "$1$2=<REDACTED>")
    .replace(ANALYTICS_QUOTED_WIN_BACKSLASH_USER_RE, "$1$2<USER>")
    .replace(ANALYTICS_QUOTED_WIN_SLASH_USER_RE, "$1$2<USER>")
    .replace(ANALYTICS_QUOTED_MAC_USER_RE, "$1$2<USER>")
    .replace(ANALYTICS_QUOTED_LINUX_USER_RE, "$1$2<USER>")
    .replace(ANALYTICS_UNQUOTED_WIN_BACKSLASH_USER_RE, "$1<USER>")
    .replace(ANALYTICS_UNQUOTED_WIN_SLASH_USER_RE, "$1<USER>")
    .replace(ANALYTICS_UNQUOTED_MAC_USER_RE, "$1<USER>")
    .replace(ANALYTICS_UNQUOTED_LINUX_USER_RE, "$1<USER>");
}

const PS_LEADING_ENV_RE =
  /^(?:\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;]+)\s*;?\s*)+/i;
const POSIX_LEADING_ENV_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s+)+/;
const LEADING_CD_CMD_SET = new Set(["cd", "set-location", "sl", "pushd"]);

const URL_TOKEN_RE = /^(?:https?|wss?|ftp|file):\/\/\S+$/i;
const UUID_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_16_RE = /^[0-9a-f]{16,}$/i;
const MIXED_HEX_8_RE = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i;
const SHA256_PREVIEW_RE = /^sha256:[0-9a-f]{6,}$/i;
const NUMERIC_TOKEN_RE = /^\d+(?:\.\d+)?$/;
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const UNC_PATH_RE = /^\\\\[^\\]+\\/;
const REL_OR_ABS_PATH_RE = /^(?:\.\.?[\\/]|~[\\/]|\/)/;
const FILE_EXT_RE = /\.([A-Za-z0-9]{1,8})$/;
const SUBCOMMAND_WORD_RE = /^[a-z][a-z0-9:-]*$/i;
const WIN_SLASH_SWITCH_RE = /^\/(?:[A-Za-z?][A-Za-z0-9_-]{0,15}|[A-Za-z][A-Za-z0-9_-]*[:=]\S*)$/;

const POSIX_ROOT_DIR_NAMES = new Set([
  "applications",
  "bin",
  "boot",
  "dev",
  "etc",
  "home",
  "lib",
  "lib64",
  "mnt",
  "opt",
  "proc",
  "root",
  "run",
  "sbin",
  "srv",
  "sys",
  "tmp",
  "users",
  "usr",
  "var",
  "volumes",
]);

const KNOWN_PATH_EXTENSIONS = new Set([
  "py",
  "pyw",
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "cts",
  "tsx",
  "jsx",
  "json",
  "jsonl",
  "log",
  "txt",
  "md",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "psm1",
  "bat",
  "cmd",
  "vbs",
  "yml",
  "yaml",
  "toml",
  "xml",
  "csv",
  "sql",
  "rs",
  "go",
  "cs",
  "java",
  "rb",
  "php",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "html",
  "css",
  "scss",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "exe",
  "dll",
  "pdb",
  "lock",
  "env",
  "out",
  "err",
  "pid",
  "cfg",
  "ini",
  "conf",
  "gz",
  "zip",
  "tar",
  "whl",
  "jar",
]);

const COMMON_PATH_PREFIXES = [
  "src/",
  "tests/",
  "test/",
  "dist/",
  "build/",
  "scripts/",
  "app/",
  "lib/",
  "bin/",
  "tmp/",
  "var/",
  "etc/",
  "opt/",
  "home/",
  "users/",
];

const BOOLEAN_FLAGS = new Set([
  "-u",
  "-y",
  "--yes",
  "-d",
  "--detach",
  "--watch",
  "--no-input",
  "--verbose",
  "-v",
  "-q",
  "--quiet",
  "--all",
  "-a",
  "--force",
  "-f",
  "--help",
  "-h",
  "--version",
  "-wait",
  "-nonewwindow",
  "-passthru",
  "--frozen-lockfile",
  "--ci",
  "--coverage",
  "--run",
  "--rm",
  "--init",
  "--check",
  "--dry-run",
  "/c",
  "/k",
  "/t",
  "/f",
  "/s",
  "/q",
  "/y",
  "/n",
  "/b",
  "/d",
  "/v",
  "/a",
  "/w",
  "/i",
  "/r",
  "/e",
  "/x",
  "/l",
  "/?",
]);

const SINGLE_SUBCOMMAND_TOOLS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "git",
  "docker",
  "cargo",
  "go",
  "dotnet",
  "kubectl",
  "uv",
  "pip",
  "vitest",
]);

const TWO_LEVEL_SUBCOMMAND_GROUPS = new Map<string, ReadonlySet<string>>([
  [
    "docker",
    new Set([
      "compose",
      "container",
      "image",
      "volume",
      "network",
      "builder",
      "system",
      "context",
      "buildx",
    ]),
  ],
  ["kubectl", new Set(["rollout", "config", "auth", "cluster-info", "top"])],
]);

const START_PROCESS_SAFETY_FLAGS = new Map<string, string>([
  ["-wait", "-Wait"],
  ["-nonewwindow", "-NoNewWindow"],
  ["-redirectstandardoutput", "-RedirectStandardOutput"],
  ["-redirectstandarderror", "-RedirectStandardError"],
  ["-passthru", "-PassThru"],
]);

interface LexicalToken {
  text: string;
  quoted: boolean;
}

interface CommandSegment {
  raw: string;
  precedingOp?: ";" | "|" | "&&" | "||";
}

function truncateSampleCommand(cleaned: string): string {
  if (cleaned.length <= MAX_SAMPLE_COMMAND_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_SAMPLE_COMMAND_CHARS - 3)}...`;
}

function splitCommandSegments(input: string): CommandSegment[] {
  const segments: CommandSegment[] = [];
  let current = "";
  let pendingOp: CommandSegment["precedingOp"];
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = i + 1 < input.length ? input[i + 1] : "";

    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (quote === '"') {
      current += ch;
      if ((ch === "`" || ch === "\\") && next === '"') {
        current += next;
        i += 1;
        continue;
      }
      if (ch === "`" && next.length > 0) {
        current += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === ";") {
      if (current.trim().length > 0) {
        segments.push({ raw: current.trim(), precedingOp: pendingOp });
      }
      current = "";
      pendingOp = ";";
      continue;
    }

    if (ch === "|" && next === "|") {
      if (current.trim().length > 0) {
        segments.push({ raw: current.trim(), precedingOp: pendingOp });
      }
      current = "";
      pendingOp = "||";
      i += 1;
      continue;
    }

    if (ch === "|") {
      if (current.trim().length > 0) {
        segments.push({ raw: current.trim(), precedingOp: pendingOp });
      }
      current = "";
      pendingOp = "|";
      continue;
    }

    if (ch === "&" && next === "&") {
      if (current.trim().length > 0) {
        segments.push({ raw: current.trim(), precedingOp: pendingOp });
      }
      current = "";
      pendingOp = "&&";
      i += 1;
      continue;
    }

    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push({ raw: current.trim(), precedingOp: pendingOp });
  }

  return segments;
}

function tokenizeSegment(segmentText: string): LexicalToken[] {
  const tokens: LexicalToken[] = [];
  let buf = "";
  let inToken = false;
  let wasQuoted = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (inToken) {
      tokens.push({ text: buf, quoted: wasQuoted });
      buf = "";
      inToken = false;
      wasQuoted = false;
    }
  };

  for (let i = 0; i < segmentText.length; i += 1) {
    const ch = segmentText[i];
    const next = i + 1 < segmentText.length ? segmentText[i + 1] : "";

    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          buf += "'";
          i += 1;
        } else {
          quote = null;
        }
      } else {
        buf += ch;
      }
      continue;
    }

    if (quote === '"') {
      if ((ch === "`" || ch === "\\") && next === '"') {
        buf += '"';
        i += 1;
      } else if (ch === "`" && next.length > 0) {
        buf += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        buf += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      flush();
      continue;
    }

    inToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
      wasQuoted = true;
      continue;
    }

    buf += ch;
  }

  flush();
  return tokens;
}

function isPureEnvAssignmentSegment(rawSegment: string): boolean {
  const trimmed = rawSegment.trim();
  if (/^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;]+)$/i.test(trimmed)) {
    return true;
  }
  return /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+))(?:\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+))*$/.test(
    trimmed,
  );
}

function stripLeadingEnvAssignments(rawSegment: string): string {
  let current = rawSegment.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const psMatch = PS_LEADING_ENV_RE.exec(current);
    if (psMatch) {
      current = current.slice(psMatch[0].length).trimStart();
      changed = true;
    }
    const posixMatch = POSIX_LEADING_ENV_RE.exec(current);
    if (posixMatch && current.slice(posixMatch[0].length).trim().length > 0) {
      current = current.slice(posixMatch[0].length).trimStart();
      changed = true;
    }
  }
  return current;
}

function normalizeExecutableName(rawToken: string): string {
  const cleaned = rawToken.replace(/^&+/, "").trim();
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = lastSep >= 0 ? cleaned.slice(lastSep + 1) : cleaned;
  const withoutExt = base.replace(/\.(?:exe|cmd|bat|com)$/i, "");
  const lower = withoutExt.toLowerCase();
  if (lower === "start-process" || lower === "saps" || lower === "start") {
    return "Start-Process";
  }
  return lower;
}

function isWindowsSlashSwitch(value: string): boolean {
  if (!WIN_SLASH_SWITCH_RE.test(value)) {
    return false;
  }
  const sepIndex = value.search(/[:=]/);
  const head = sepIndex > 0 ? value.slice(1, sepIndex) : value.slice(1);
  if (head.includes("/")) {
    return false;
  }
  if (sepIndex < 0) {
    const extMatch = FILE_EXT_RE.exec(value);
    if (extMatch && KNOWN_PATH_EXTENSIONS.has(extMatch[1].toLowerCase())) {
      return false;
    }
    if (POSIX_ROOT_DIR_NAMES.has(head.toLowerCase())) {
      return false;
    }
  }
  return true;
}

function isPathLikeToken(value: string): boolean {
  if (isWindowsSlashSwitch(value)) {
    return false;
  }

  if (
    WIN_DRIVE_PATH_RE.test(value) ||
    UNC_PATH_RE.test(value) ||
    REL_OR_ABS_PATH_RE.test(value) ||
    value.includes("\\") ||
    value.includes("<USER>")
  ) {
    return true;
  }

  const extMatch = FILE_EXT_RE.exec(value);
  if (extMatch && KNOWN_PATH_EXTENSIONS.has(extMatch[1].toLowerCase())) {
    return true;
  }

  if (value.includes("/")) {
    const lower = value.toLowerCase();
    if (COMMON_PATH_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return true;
    }
    if (value.split("/").length >= 3) {
      return true;
    }
  }

  return false;
}

function isIdToken(value: string): boolean {
  return (
    UUID_TOKEN_RE.test(value) ||
    LONG_HEX_16_RE.test(value) ||
    MIXED_HEX_8_RE.test(value) ||
    SHA256_PREVIEW_RE.test(value)
  );
}

function classifyDynamicToken(token: LexicalToken, treatUnquotedWordAsStr: boolean): string {
  const value = token.text.trim();
  if (value.length === 0) {
    return "<STR>";
  }
  if (URL_TOKEN_RE.test(value)) {
    return "<URL>";
  }
  if (isIdToken(value)) {
    return "<ID>";
  }
  if (NUMERIC_TOKEN_RE.test(value)) {
    return "<NUM>";
  }
  if (isPathLikeToken(value)) {
    return "<PATH>";
  }
  if (token.quoted || treatUnquotedWordAsStr) {
    return "<STR>";
  }
  return "<ARG>";
}

function normalizeFlagToken(rawFlag: string): { normalized: string; expectsValue: boolean } {
  const eqIndex = rawFlag.indexOf("=");
  const colonIndex = rawFlag.startsWith("/") ? rawFlag.indexOf(":") : -1;
  const sepIndex =
    eqIndex > 0 && colonIndex > 0
      ? Math.min(eqIndex, colonIndex)
      : eqIndex > 0
        ? eqIndex
        : colonIndex;
  if (sepIndex > 0) {
    const key = rawFlag.slice(0, sepIndex);
    const sep = rawFlag[sepIndex];
    const val = rawFlag.slice(sepIndex + 1);
    const normalizedVal = classifyDynamicToken({ text: val, quoted: false }, true);
    return { normalized: `${key}${sep}${normalizedVal}`, expectsValue: false };
  }

  if (rawFlag === "--") {
    return { normalized: "--", expectsValue: false };
  }

  const lower = rawFlag.toLowerCase();
  return {
    normalized: rawFlag,
    expectsValue: !BOOLEAN_FLAGS.has(lower),
  };
}

function normalizeStartProcessTokens(restTokens: readonly LexicalToken[]): string {
  const safetyFlags: string[] = [];
  let hasTargetOrOtherArgs = false;

  for (const token of restTokens) {
    if (!token.quoted && token.text.startsWith("-") && token.text.length > 1) {
      const lowerFlag = token.text.split("=")[0]?.toLowerCase() ?? "";
      const canonical = START_PROCESS_SAFETY_FLAGS.get(lowerFlag);
      if (canonical) {
        if (!safetyFlags.includes(canonical)) {
          safetyFlags.push(canonical);
        }
        continue;
      }
    }
    hasTargetOrOtherArgs = true;
  }

  const parts = ["Start-Process", ...safetyFlags];
  if (hasTargetOrOtherArgs) {
    parts.push("<ARG>");
  }
  return parts.join(" ");
}

function normalizeSegmentTokens(tokens: readonly LexicalToken[]): {
  executable: string;
  normalized: string;
} {
  let startIdx = 0;
  while (
    startIdx < tokens.length &&
    !tokens[startIdx].quoted &&
    (tokens[startIdx].text === "&" || tokens[startIdx].text === ".")
  ) {
    startIdx += 1;
  }

  const activeTokens = tokens.slice(startIdx);
  if (activeTokens.length === 0) {
    return { executable: "", normalized: "" };
  }

  const executable = normalizeExecutableName(activeTokens[0].text);
  if (executable.length === 0) {
    return { executable: "", normalized: "" };
  }

  const rest = activeTokens.slice(1);
  if (executable === "Start-Process") {
    return { executable, normalized: normalizeStartProcessTokens(rest) };
  }

  const parts: string[] = [executable];
  const supportsSubcommand = SINGLE_SUBCOMMAND_TOOLS.has(executable);
  const twoLevelSet = TWO_LEVEL_SUBCOMMAND_GROUPS.get(executable);

  let subcommandDepth = 0;
  let firstSubcommand = "";
  let expectScriptPlaceholder = false;
  let expectFlagValue = false;

  for (const token of rest) {
    if (
      !token.quoted &&
      !expectFlagValue &&
      ((token.text.startsWith("-") && token.text.length > 1) || isWindowsSlashSwitch(token.text))
    ) {
      const { normalized, expectsValue } = normalizeFlagToken(token.text);
      parts.push(normalized);
      expectFlagValue = expectsValue;
      continue;
    }

    if (expectFlagValue) {
      parts.push(classifyDynamicToken(token, true));
      expectFlagValue = false;
      continue;
    }

    if (expectScriptPlaceholder) {
      parts.push("<SCRIPT>");
      expectScriptPlaceholder = false;
      continue;
    }

    if (
      supportsSubcommand &&
      subcommandDepth === 0 &&
      !token.quoted &&
      SUBCOMMAND_WORD_RE.test(token.text) &&
      !isPathLikeToken(token.text) &&
      !isIdToken(token.text) &&
      !NUMERIC_TOKEN_RE.test(token.text)
    ) {
      const subLower = token.text.toLowerCase();
      parts.push(subLower);
      subcommandDepth = 1;
      firstSubcommand = subLower;
      if (
        (executable === "npm" || executable === "pnpm" || executable === "yarn") &&
        (subLower === "run" || subLower === "run-script")
      ) {
        expectScriptPlaceholder = true;
      }
      continue;
    }

    if (
      subcommandDepth === 1 &&
      twoLevelSet?.has(firstSubcommand) &&
      !token.quoted &&
      SUBCOMMAND_WORD_RE.test(token.text) &&
      !isPathLikeToken(token.text) &&
      !isIdToken(token.text) &&
      !NUMERIC_TOKEN_RE.test(token.text)
    ) {
      parts.push(token.text.toLowerCase());
      subcommandDepth = 2;
      continue;
    }

    parts.push(classifyDynamicToken(token, false));
  }

  return { executable, normalized: parts.join(" ") };
}

const POSIX_HEREDOC_AT_RE =
  /^<<(-?)[ \t]*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\2|\\?([A-Za-z_][A-Za-z0-9_]*))/;
const PS_HERESTRING_OPENER_RE = /(^|[\s=(,;{|&])@(['"])$/;

function isUnquotedAt(line: string, targetIndex: number): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < targetIndex; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
    } else if (inDouble) {
      if (ch === "\\" && i + 1 < targetIndex) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    }
  }
  return !inSingle && !inDouble;
}

function replaceUnquotedHeredocs(
  line: string,
  pendingHeredocs: Array<{ tag: string; allowTabs: boolean }>,
): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      out += ch;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < line.length) {
        out += line.slice(i, i + 2);
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      out += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "<" && line[i + 1] === "<" && line[i - 1] !== "<" && line[i + 2] !== "<") {
      const match = POSIX_HEREDOC_AT_RE.exec(line.slice(i));
      if (match) {
        const tag = match[3] ?? match[4];
        if (tag) {
          pendingHeredocs.push({ tag, allowTabs: match[1] === "-" });
        }
        out += "<HEREDOC>";
        i += match[0].length - 1;
        continue;
      }
    }
    out += ch;
  }

  return out;
}

/**
 * Folds PowerShell here-strings (`@'...'@`, `@"..."@`) and POSIX heredocs (`<<EOF`, `<<-EOF`),
 * including empty bodies and truncated unclosed blocks, into `<HEREDOC>` before newline flattening.
 * Uses a single linear line-scan pass to prevent catastrophic regex backtracking.
 */
function foldHereStringsAndHeredocs(input: string): string {
  if (!input.includes("@'") && !input.includes('@"') && !input.includes("<<")) {
    return input;
  }

  const lines = input.split(/\r?\n/);
  const output: string[] = [];
  let psCloseToken: "'@" | '"@' | null = null;
  const pendingHeredocs: Array<{ tag: string; allowTabs: boolean }> = [];

  for (const line of lines) {
    if (psCloseToken !== null) {
      if (line.startsWith(psCloseToken)) {
        const trailing = line.slice(psCloseToken.length);
        psCloseToken = null;
        if (trailing.trim().length > 0) {
          output.push(trailing);
        }
      }
      continue;
    }

    if (pendingHeredocs.length > 0) {
      const current = pendingHeredocs[0];
      const closed = current.allowTabs
        ? line.replace(/^\t+/, "") === current.tag
        : line === current.tag;
      if (closed) {
        pendingHeredocs.shift();
      }
      continue;
    }

    let processed = line;

    const psMatch = PS_HERESTRING_OPENER_RE.exec(processed);
    if (psMatch) {
      const atIndex = psMatch.index + psMatch[1].length;
      if (isUnquotedAt(processed, atIndex)) {
        psCloseToken = psMatch[2] === "'" ? "'@" : '"@';
        processed = `${processed.slice(0, atIndex)}<HEREDOC>`;
      }
    }

    if (processed.includes("<<")) {
      processed = replaceUnquotedHeredocs(processed, pendingHeredocs);
    }

    output.push(processed);
  }

  return output.join("\n");
}

function sanitizeExecutableToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (!/[;\s]/.test(trimmed) && !trimmed.toLowerCase().includes("<truncated")) {
    return trimmed;
  }
  const cleanTokens = trimmed
    .split(/[;\s]+/)
    .filter((token) => token.length > 0 && !token.toLowerCase().includes("<truncated"));
  return cleanTokens[0] ?? "<SCRIPT>";
}

/**
 * Normalizes a raw shell command into a redacted, structurally stable Command Fingerprint (D-07).
 * Strips ANSI control sequences, redacts user paths/tokens/URL userinfo, strips leading env vars,
 * preserves executables/subcommands/key flags, and collapses dynamic arguments.
 */
export function normalizeCommandFingerprint(
  rawCommand: string | undefined,
): CommandFingerprintResult {
  if (!rawCommand) {
    return { fingerprint: "<EMPTY>", executable: "", sampleCommandRedacted: "" };
  }

  const stripped = redactAnalyticsCommandText(stripAnsiAndControl(rawCommand)).trim();

  if (stripped.length === 0) {
    return { fingerprint: "<EMPTY>", executable: "", sampleCommandRedacted: "" };
  }

  const folded = foldHereStringsAndHeredocs(stripped);
  const cleaned = folded
    .replace(/;\s*\r?\n+/g, "; ")
    .replace(/\r?\n+/g, "; ")
    .replace(/[ \t\f\v]+/g, " ")
    .trim();

  if (cleaned.length === 0) {
    return { fingerprint: "<EMPTY>", executable: "", sampleCommandRedacted: "" };
  }

  const sampleCommandRedacted = truncateSampleCommand(cleaned);
  const rawSegments = splitCommandSegments(cleaned);

  const nonEnvSegments: CommandSegment[] = [];
  for (const seg of rawSegments) {
    if (isPureEnvAssignmentSegment(seg.raw)) {
      continue;
    }
    const stripped = stripLeadingEnvAssignments(seg.raw);
    if (stripped.length > 0) {
      nonEnvSegments.push({
        raw: stripped,
        precedingOp: nonEnvSegments.length === 0 ? undefined : seg.precedingOp,
      });
    }
  }

  const parsedSegments: Array<{
    executable: string;
    normalized: string;
    precedingOp?: ";" | "|" | "&&" | "||";
  }> = [];

  for (const seg of nonEnvSegments) {
    const tokens = tokenizeSegment(seg.raw);
    const { executable, normalized } = normalizeSegmentTokens(tokens);
    if (normalized.length > 0) {
      parsedSegments.push({
        executable,
        normalized,
        precedingOp: seg.precedingOp,
      });
    }
  }

  let startSegmentIdx = 0;
  while (
    startSegmentIdx < parsedSegments.length - 1 &&
    LEADING_CD_CMD_SET.has(parsedSegments[startSegmentIdx].executable)
  ) {
    startSegmentIdx += 1;
  }

  const keptSegments = parsedSegments.slice(startSegmentIdx, startSegmentIdx + MAX_SEGMENTS);
  if (keptSegments.length === 0) {
    return {
      fingerprint: "<EMPTY>",
      executable: "",
      sampleCommandRedacted,
    };
  }

  const executable = sanitizeExecutableToken(keptSegments[0].executable);
  let fingerprint = keptSegments[0].normalized;
  for (let i = 1; i < keptSegments.length; i += 1) {
    const op = keptSegments[i].precedingOp ?? ";";
    fingerprint += ` ${op} ${keptSegments[i].normalized}`;
  }

  return {
    fingerprint,
    executable,
    sampleCommandRedacted,
  };
}

const RULE_START_PROCESS_RE = /^(?:&\s*|\.\s+)?(?:start-process|saps|start)(?:\s|$)/i;
const RULE_CMD_C_START_RE =
  /^(?:&\s*|\.\s+)?cmd(?:\.exe)?\s+\/[ck]\s+(?:["']\s*)?(?:&\s*)?start(?:\.exe)?(?:\s|$|["'])/i;
const RULE_DOTNET_START_RE = /\[(?:system\.)?diagnostics\.process\]::start\s*\(/i;
const RULE_DOTNET_WAIT_RE = /\.waitforexit\s*\(/i;
const RULE_WSCRIPT_RE = /^(?:&\s*|\.\s+)?wscript(?:\.exe)?(?:\s|$)/i;
const RULE_FLAG_WAIT_RE = /(?:^|\s)-wait(?:\s|$|:\s*(?:\$true|1)\b)/i;
const RULE_FLAG_REDIRECT_OUT_RE = /(?:^|\s)-redirectstandardoutput(?:\s|$|:)/i;
const RULE_FLAG_REDIRECT_ERR_RE = /(?:^|\s)-redirectstandarderror(?:\s|$|:)/i;
const RULE_PYTHON_CMD_RE = /\b(?:python(?:3(?:\.\d+)?)?|py|pytest)(?:\.exe)?\b|PYTHONUNBUFFERED/i;

function dedupeNonEmptyStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Deterministically infers built-in PreToolUse governance rule IDs from a BridgeEvent decision
 * and redacted command preview, preferring explicit `explicitRuleIds` when present.
 */
export function inferGovernanceRuleIds(
  commandPreview: string | undefined,
  decision: BridgeEvent["decision"],
  explicitRuleIds?: readonly string[],
): string[] {
  if (explicitRuleIds && explicitRuleIds.length > 0) {
    const explicit = dedupeNonEmptyStrings(explicitRuleIds);
    if (explicit.length > 0) {
      return explicit;
    }
  }

  if (decision === "allow") {
    return [];
  }

  const cleaned = commandPreview ? stripAnsiAndControl(commandPreview).trim() : "";
  if (cleaned.length === 0) {
    return decision === "rewritten" ? ["python_unbuffered"] : [];
  }

  const matched: string[] = [];
  const segments = splitCommandSegments(cleaned.replace(/[\r\n]+/g, "; "));

  for (const seg of segments) {
    const stripped = stripLeadingEnvAssignments(seg.raw);
    if (stripped.length === 0) {
      continue;
    }

    if (RULE_CMD_C_START_RE.test(stripped)) {
      matched.push("cmd_c_start");
      continue;
    }

    if (RULE_START_PROCESS_RE.test(stripped)) {
      const hasWait = RULE_FLAG_WAIT_RE.test(stripped);
      const hasDualRedirect =
        RULE_FLAG_REDIRECT_OUT_RE.test(stripped) && RULE_FLAG_REDIRECT_ERR_RE.test(stripped);
      if (!hasWait && !hasDualRedirect) {
        matched.push("start_process_detached");
      }
    }

    if (RULE_DOTNET_START_RE.test(stripped) && !RULE_DOTNET_WAIT_RE.test(stripped)) {
      matched.push("dotnet_detached_start");
    }

    if (RULE_WSCRIPT_RE.test(stripped)) {
      matched.push("wscript_detached");
    }
  }

  if (decision === "rewritten" && (matched.length === 0 || RULE_PYTHON_CMD_RE.test(cleaned))) {
    matched.push("python_unbuffered");
  }

  return dedupeNonEmptyStrings(matched);
}
