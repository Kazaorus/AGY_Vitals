import fs from "node:fs/promises";
import path from "node:path";
import {
  type FsSessionTelemetry,
  type FsTaskTelemetry,
  type PendingRunCommandSummary,
  redactLogForCopy,
  type SubagentSummary,
  TASK_SILENT_THRESHOLD_MS,
  type TaskKind,
  type TelemetryTaskStatus,
} from "../../shared/index";
import type { LogTailer } from "./log-tailer";

/**
 * Pending tool call extracted from `PLANNER_RESPONSE.tool_calls` before its `GENERIC` step lands.
 */
export interface PendingToolCommand {
  toolName: string;
  taskKind?: TaskKind;
  scheduleSubtype?: "cron" | "timer";
  commandLine?: string;
  title?: string;
  createdAt?: string;
  bypassSandbox?: boolean;
  notificationTimeoutSec?: number;
}

/**
 * Parsed background task or approval-pending step tracked by unique `<convId>/task-<N>` key.
 */
export interface ParsedTranscriptTask {
  taskKey: string;
  conversationId: string;
  taskStepIndex: number;
  taskKind?: TaskKind;
  scheduleSubtype?: "cron" | "timer";
  title: string;
  commandLine?: string;
  startedAt?: string;
  finishedAt?: string;
  lastHeartbeatAt?: string;
  exitCode?: number;
  status: TelemetryTaskStatus;
  isApprovalPending?: boolean;
  isSyntheticApproval?: boolean;
  notificationTimeoutSec?: number;
}

/**
 * Incremental parser state for a single conversation's `logs/transcript.jsonl`.
 */
export interface TranscriptSessionState {
  conversationId: string;
  tasksByKey: Map<string, ParsedTranscriptTask>;
  pendingToolCommandsByStep: Map<number, PendingToolCommand>;
  lastPendingTool?: PendingToolCommand;
  activeApprovalKeys: Set<string>;
  resolvedStepIndices: Set<number>;
  seenStepIndices: Set<number>;
  hasPendingApproval: boolean;
  lastEventTs?: string;
  firstUserTitle?: string;
  inferredWorkspaceName?: string;
  maxSeenStepIndex?: number;
  lastRollbackStepIndex?: number;
  lastRollbackAtMs?: number;
}

/**
 * Options for scanning disk telemetry of an active conversation directory.
 */
export interface ScanSessionFilesystemTelemetryOptions {
  conversationId: string;
  brainDir: string;
  brainRoot?: string;
  state: TranscriptSessionState;
  nowMs?: number;
  logTailer?: LogTailer;
  silentThresholdMs?: number;
}

interface RawTranscriptToolCall {
  name?: unknown;
  args?: unknown;
}

interface RawTranscriptLine {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  error?: unknown;
  tool_calls?: unknown;
}

const BG_TASK_ID_RE =
  /^Tool is running as a background task with task id:\s*([^\s/]+\/task-(\d+))\s*$/im;
const TASK_DESC_RE = /^Task Description:\s*(.+)$/m;
const SYSTEM_SENDER_TASK_RE = /sender=([^\s/]+\/task-(\d+))/;
const SYSTEM_TERMINAL_TASK_RE =
  /Task id "([^"/]+\/task-(\d+))" (finished with result:|was cancell?ed with result:|failed with (?:result|error):)/i;
const EXIT_CODE_RE = /Command exited with code (\d+)\./;
const SYSTEM_TIMESTAMP_RE = /timestamp=([^\s]+)/;
const TASK_LOG_FILENAME_RE = /^task-(\d+)\.log$/;
const SCHEDULE_TASK_DESC_RE = /^(Cron|Timer):\s+.+?,\s*Prompt:/i;
const SCHEDULE_TITLE_PREFIX_RE = /^(Cron|Timer):\s+/i;
const SCHEDULE_PROMPT_SUFFIX_RE = /,\s*Prompt:\s*(.+)$/i;
const MAX_SESSION_TITLE_CHARS = 48;
const SIMPLE_PROTO_ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  '"': '"',
  "'": "'",
  "?": "?",
};

function isProtoWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isProtoIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isProtoIdentContinue(ch: string): boolean {
  return isProtoIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function skipProtoWhitespaceAndComments(raw: string, startIndex: number): number {
  let i = startIndex;
  while (i < raw.length) {
    if (isProtoWhitespace(raw[i])) {
      i += 1;
      continue;
    }
    if (raw[i] === "#") {
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function decodeProtoTextString(
  raw: string,
  quoteIndex: number,
): { value: string; nextIndex: number } | null {
  const quoteChar = raw[quoteIndex];
  if (quoteChar !== '"' && quoteChar !== "'") {
    return null;
  }

  const chunks: string[] = [];
  const pendingBytes: number[] = [];
  const flushBytes = (): void => {
    if (pendingBytes.length > 0) {
      chunks.push(Buffer.from(pendingBytes).toString("utf8"));
      pendingBytes.length = 0;
    }
  };

  let i = quoteIndex + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === quoteChar) {
      flushBytes();
      return { value: chunks.join(""), nextIndex: i + 1 };
    }

    if (ch !== "\\") {
      flushBytes();
      chunks.push(ch);
      i += 1;
      continue;
    }

    i += 1;
    if (i >= raw.length) {
      return null;
    }

    const esc = raw[i];
    if (esc >= "0" && esc <= "7") {
      const octMatch = /^[0-7]{1,3}/.exec(raw.slice(i, i + 3));
      if (octMatch) {
        pendingBytes.push(Number.parseInt(octMatch[0], 8) & 0xff);
        i += octMatch[0].length;
        continue;
      }
    }

    if (esc === "x" || esc === "X") {
      const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1, i + 3));
      if (hexMatch) {
        pendingBytes.push(Number.parseInt(hexMatch[0], 16) & 0xff);
        i += 1 + hexMatch[0].length;
        continue;
      }
      flushBytes();
      chunks.push(`\\${esc}`);
      i += 1;
      continue;
    }

    if (esc === "u") {
      const hexMatch = /^[0-9a-fA-F]{4}/.exec(raw.slice(i + 1, i + 5));
      if (hexMatch) {
        flushBytes();
        chunks.push(String.fromCharCode(Number.parseInt(hexMatch[0], 16)));
        i += 5;
        continue;
      }
    }

    if (esc === "U") {
      const hexMatch = /^[0-9a-fA-F]{8}/.exec(raw.slice(i + 1, i + 9));
      if (hexMatch) {
        const cp = Number.parseInt(hexMatch[0], 16);
        if (cp <= 0x10ffff) {
          flushBytes();
          chunks.push(String.fromCodePoint(cp));
          i += 9;
          continue;
        }
      }
    }

    flushBytes();
    chunks.push(SIMPLE_PROTO_ESCAPES[esc] ?? esc);
    i += 1;
  }

  return null;
}

/**
 * Extracts and unescapes the top-level `title:"..."` string from an Antigravity `.pbtxt` annotation file.
 */
export function parseAnnotationTitle(raw: string): string | undefined {
  if (!raw) {
    return undefined;
  }

  let depth = 0;
  let i = 0;

  while (i < raw.length) {
    i = skipProtoWhitespaceAndComments(raw, i);
    if (i >= raw.length) {
      break;
    }

    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const decoded = decodeProtoTextString(raw, i);
      if (!decoded) {
        return undefined;
      }
      i = decoded.nextIndex;
      continue;
    }

    if (ch === "{" || ch === "<") {
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === "}" || ch === ">") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }

    if (isProtoIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < raw.length && isProtoIdentContinue(raw[i])) {
        i += 1;
      }
      const ident = raw.slice(start, i);

      if (depth === 0 && ident === "title") {
        let cursor = skipProtoWhitespaceAndComments(raw, i);
        if (raw[cursor] === ":") {
          cursor = skipProtoWhitespaceAndComments(raw, cursor + 1);
          if (raw[cursor] === '"' || raw[cursor] === "'") {
            const parts: string[] = [];
            while (cursor < raw.length && (raw[cursor] === '"' || raw[cursor] === "'")) {
              const decoded = decodeProtoTextString(raw, cursor);
              if (!decoded) {
                return undefined;
              }
              parts.push(decoded.value);
              cursor = skipProtoWhitespaceAndComments(raw, decoded.nextIndex);
            }
            const cleaned = redactLogForCopy(parts.join("")).trim();
            return cleaned.length > 0 ? cleaned : undefined;
          }
          i = cursor;
        }
      }
      continue;
    }

    i += 1;
  }

  return undefined;
}

const ANNOTATION_LAST_USER_VIEW_RE =
  /last_user_view_time\s*:\s*\{[^}]*seconds\s*:\s*(\d+)(?:[^}]*nanos\s*:\s*(\d+))?[^}]*\}/;

/**
 * Extracts `last_user_view_time` (in epoch milliseconds) from an Antigravity `.pbtxt` annotation file.
 */
export function parseAnnotationLastUserViewTimeMs(raw: string): number | undefined {
  if (!raw) {
    return undefined;
  }
  const match = ANNOTATION_LAST_USER_VIEW_RE.exec(raw);
  if (!match) {
    return undefined;
  }
  const seconds = Number.parseInt(match[1], 10);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  const nanos = match[2] ? Number.parseInt(match[2], 10) : 0;
  const extraMs = Number.isFinite(nanos) && nanos > 0 ? Math.floor(nanos / 1_000_000) : 0;
  return seconds * 1000 + extraMs;
}

export interface AnnotationMetadata {
  title?: string;
  lastUserViewTimeMs?: number;
}

/**
 * Reads and parses title and `last_user_view_time` from `<brainRoot>/../annotations/<conversationId>.pbtxt`.
 */
export async function readAnnotationMetadata(
  brainRoot: string,
  conversationId: string,
): Promise<AnnotationMetadata> {
  if (
    !conversationId ||
    conversationId === "." ||
    conversationId === ".." ||
    path.basename(conversationId) !== conversationId
  ) {
    return {};
  }

  const annotationPath = path.resolve(brainRoot, "..", "annotations", `${conversationId}.pbtxt`);
  try {
    const raw = await fs.readFile(annotationPath, "utf8");
    const title = parseAnnotationTitle(raw);
    const lastUserViewTimeMs = parseAnnotationLastUserViewTimeMs(raw);
    return {
      ...(title !== undefined ? { title } : {}),
      ...(lastUserViewTimeMs !== undefined ? { lastUserViewTimeMs } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Reads and parses `<brainRoot>/../annotations/<conversationId>.pbtxt` fail-openly.
 */
export async function readAnnotationTitle(
  brainRoot: string,
  conversationId: string,
): Promise<string | undefined> {
  const meta = await readAnnotationMetadata(brainRoot, conversationId);
  return meta.title;
}
const WORKSPACE_ARG_KEYS = [
  "Cwd",
  "cwd",
  "DirectoryPath",
  "SearchPath",
  "TargetFile",
  "AbsolutePath",
  "Path",
] as const;
const WORKSPACE_ROOT_MARKERS = new Set([".planning", ".agents", "src", "tests", "scripts"]);
const IGNORED_DIR_NAMES = new Set([
  ".gemini",
  "antigravity",
  "antigravity-cli",
  "antigravity-ide",
  "brain",
  "scratch",
  ".system_generated",
  ".user_uploaded",
  "users",
  "home",
  "tmp",
  "temp",
  "windows",
  "program files",
  "program files (x86)",
]);

function parseOwnedTaskKey(
  rawTaskKey: string,
  owningConversationId: string,
): { taskKey: string; stepIndex: number } | null {
  const markerIdx = rawTaskKey.indexOf("/task-");
  if (markerIdx <= 0) {
    return null;
  }
  const taskConvId = rawTaskKey.slice(0, markerIdx);
  if (taskConvId !== owningConversationId) {
    return null;
  }
  const stepStr = rawTaskKey.slice(markerIdx + "/task-".length);
  if (!/^\d+$/.test(stepStr)) {
    return null;
  }
  const stepIndex = Number.parseInt(stepStr, 10);
  if (!Number.isFinite(stepIndex)) {
    return null;
  }
  return { taskKey: rawTaskKey, stepIndex };
}

function isQuotedOrCompletedOutput(content: string): boolean {
  const trimmed = content.trimStart();
  return (
    trimmed.startsWith("Showing lines ") ||
    trimmed.startsWith("Command exited with code ") ||
    /^Created At:[^\n]*\nCompleted At:/i.test(trimmed)
  );
}

/**
 * Extracts a safe folder basename from a file:// URI or filesystem path, never returning full paths.
 */
export function extractWorkspaceBasename(rawPathOrUri: string | undefined): string | undefined {
  if (!rawPathOrUri) {
    return undefined;
  }
  let candidate = rawPathOrUri.trim();
  if (!candidate) {
    return undefined;
  }

  if (/^file:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      candidate = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(candidate)) {
        candidate = candidate.slice(1);
      }
    } catch {
      return undefined;
    }
  }

  const normalized = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || /^[A-Za-z]:$/i.test(normalized)) {
    return undefined;
  }

  const lower = normalized.toLowerCase();
  if (lower.includes("/.gemini/") || lower.endsWith("/.gemini")) {
    return undefined;
  }

  const segments = normalized.split("/").filter((s) => s.length > 0 && !/^[A-Za-z]:$/.test(s));
  if (segments.length === 0) {
    return undefined;
  }

  // Guard bare home directories (C:\Users\<USER>, /Users/<USER>, /home/<USER>) from leaking OS usernames.
  if (
    segments.length === 2 &&
    (segments[0].toLowerCase() === "users" || segments[0].toLowerCase() === "home")
  ) {
    return undefined;
  }

  // If the path points inside a repo subdir (.planning, src, tests, etc.), prefer the repo root folder.
  for (let i = 1; i < segments.length; i += 1) {
    if (WORKSPACE_ROOT_MARKERS.has(segments[i].toLowerCase())) {
      const parentSeg = segments[i - 1];
      if (!IGNORED_DIR_NAMES.has(parentSeg.toLowerCase())) {
        return parentSeg;
      }
    }
  }

  const last = segments[segments.length - 1];
  // Avoid returning a filename (e.g., foo.ts) as workspace directory name.
  if (last.includes(".") && !last.startsWith(".")) {
    if (
      segments.length === 3 &&
      (segments[0].toLowerCase() === "users" || segments[0].toLowerCase() === "home")
    ) {
      return undefined;
    }
    const parent = segments.length >= 2 ? segments[segments.length - 2] : undefined;
    if (parent && !IGNORED_DIR_NAMES.has(parent.toLowerCase())) {
      return parent;
    }
    return undefined;
  }

  if (IGNORED_DIR_NAMES.has(last.toLowerCase())) {
    return undefined;
  }
  return last;
}

/**
 * Extracts a clean, redacted, truncated session title from a transcript `USER_INPUT` content payload.
 */
export function extractSessionTitleFromUserInput(rawContent: string): string | undefined {
  if (!rawContent) {
    return undefined;
  }
  let cleaned = rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "")
    .replace(/<\/?(?:USER_REQUEST|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE)>/gi, " ")
    .replace(/<\/?[A-Z_]{2,}>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) {
    return undefined;
  }

  // Strip leading slash command token (e.g., "/gsd-new-project" or "/swarm") when followed by prompt text.
  const withoutSlash = cleaned.replace(/^\/[a-z0-9:_-]+\s+/i, "").trim();
  if (withoutSlash.length > 0) {
    cleaned = withoutSlash;
  }

  cleaned = redactLogForCopy(cleaned).trim();
  if (!cleaned) {
    return undefined;
  }

  if (cleaned.length <= MAX_SESSION_TITLE_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_SESSION_TITLE_CHARS - 1).trimEnd()}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Unwraps Antigravity's double-encoded JSON string values inside `PLANNER_RESPONSE.tool_calls[].args`.
 */
function unwrapJsonString(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "string") {
      return parsed;
    }
    if (typeof parsed === "number" || typeof parsed === "boolean") {
      return String(parsed);
    }
  } catch {
    // Fall back to raw string when not double-JSON encoded.
  }
  return trimmed;
}

function extractQuestionSummary(rawQuestions: unknown): string | undefined {
  if (typeof rawQuestions !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawQuestions);
    if (Array.isArray(parsed) && parsed.length > 0 && isRecord(parsed[0])) {
      const firstQuestion = parsed[0].question;
      if (typeof firstQuestion === "string" && firstQuestion.trim().length > 0) {
        return firstQuestion.trim();
      }
    }
  } catch {
    // Ignore malformed questions JSON.
  }
  return undefined;
}

function clearSyntheticApprovals(state: TranscriptSessionState): void {
  for (const key of state.activeApprovalKeys) {
    const existing = state.tasksByKey.get(key);
    if (existing?.isSyntheticApproval) {
      state.tasksByKey.delete(key);
    } else if (existing) {
      existing.isApprovalPending = false;
    }
  }
  state.activeApprovalKeys.clear();
  state.hasPendingApproval = false;
}

function deleteDuplicatePendingCommandRefs(
  state: TranscriptSessionState,
  consumedCmd: PendingToolCommand,
): void {
  for (const [step, candidate] of state.pendingToolCommandsByStep.entries()) {
    if (candidate === consumedCmd) {
      state.pendingToolCommandsByStep.delete(step);
    }
  }
  if (state.lastPendingTool === consumedCmd) {
    state.lastPendingTool = undefined;
  }
}

function consumePendingCommand(
  state: TranscriptSessionState,
  stepIndex: number | undefined,
  taskStepIndex?: number,
  taskDescription?: string,
  cleanupAliasSlots = false,
): PendingToolCommand | undefined {
  if (stepIndex !== undefined) {
    const byExactStep = state.pendingToolCommandsByStep.get(stepIndex);
    if (byExactStep) {
      state.pendingToolCommandsByStep.delete(stepIndex);
      if (state.lastPendingTool === byExactStep) {
        state.lastPendingTool = undefined;
      }
      if (cleanupAliasSlots) {
        deleteDuplicatePendingCommandRefs(state, byExactStep);
      }
      return byExactStep;
    }
  }

  if (taskStepIndex !== undefined && taskStepIndex !== stepIndex) {
    const byTaskStep = state.pendingToolCommandsByStep.get(taskStepIndex);
    if (byTaskStep) {
      state.pendingToolCommandsByStep.delete(taskStepIndex);
      if (state.lastPendingTool === byTaskStep) {
        state.lastPendingTool = undefined;
      }
      if (cleanupAliasSlots) {
        deleteDuplicatePendingCommandRefs(state, byTaskStep);
      }
      return byTaskStep;
    }
  }

  if (taskDescription) {
    if (SCHEDULE_TASK_DESC_RE.test(taskDescription)) {
      const promptMatch = SCHEDULE_PROMPT_SUFFIX_RE.exec(taskDescription);
      const promptNeedle = promptMatch?.[1]?.slice(0, 48).trim();
      if (promptNeedle && promptNeedle.length >= 2) {
        for (const [candidateStep, candidateCmd] of state.pendingToolCommandsByStep.entries()) {
          if (
            candidateCmd.toolName === "schedule" &&
            candidateCmd.commandLine &&
            (candidateCmd.commandLine.startsWith(promptNeedle) ||
              promptNeedle.startsWith(candidateCmd.commandLine))
          ) {
            state.pendingToolCommandsByStep.delete(candidateStep);
            deleteDuplicatePendingCommandRefs(state, candidateCmd);
            return candidateCmd;
          }
        }
      }
    }

    const needle = taskDescription.slice(0, 48).trim();
    if (needle.length >= 4) {
      for (const [candidateStep, candidateCmd] of state.pendingToolCommandsByStep.entries()) {
        if (
          candidateCmd.toolName === "run_command" &&
          candidateCmd.commandLine &&
          (candidateCmd.commandLine.startsWith(needle) ||
            needle.startsWith(candidateCmd.commandLine))
        ) {
          state.pendingToolCommandsByStep.delete(candidateStep);
          if (state.lastPendingTool === candidateCmd) {
            state.lastPendingTool = undefined;
          }
          return candidateCmd;
        }
      }
    }
  }

  // Only fall back to lastPendingTool when stepIndex is unavailable; never steal a sibling step's command.
  if (stepIndex === undefined) {
    const fallback = state.lastPendingTool;
    state.lastPendingTool = undefined;
    if (fallback && cleanupAliasSlots) {
      deleteDuplicatePendingCommandRefs(state, fallback);
    }
    return fallback;
  }

  return undefined;
}

function handlePlannerResponse(
  state: TranscriptSessionState,
  stepIndex: number | undefined,
  createdAt: string | undefined,
  toolCalls: unknown,
): void {
  if (!Array.isArray(toolCalls)) {
    return;
  }

  for (let callIdx = 0; callIdx < toolCalls.length; callIdx += 1) {
    const item = toolCalls[callIdx];
    if (!isRecord(item)) {
      continue;
    }
    const call = item as RawTranscriptToolCall;
    const toolName = typeof call.name === "string" ? call.name : "";
    if (!toolName) {
      continue;
    }

    const args = isRecord(call.args) ? call.args : {};

    if (!state.inferredWorkspaceName) {
      for (const argKey of WORKSPACE_ARG_KEYS) {
        const rawPath = unwrapJsonString(args[argKey]);
        const inferred = extractWorkspaceBasename(rawPath);
        if (inferred) {
          state.inferredWorkspaceName = inferred;
          break;
        }
      }
    }

    const targetStepIndex = stepIndex !== undefined ? stepIndex + 1 + callIdx : undefined;

    if (toolName === "run_command") {
      const commandLine = unwrapJsonString(args.CommandLine);
      const toolSummary = unwrapJsonString(args.toolSummary);
      const rawBypass = args.BypassSandbox ?? args.bypassSandbox;
      const bypassSandbox =
        rawBypass === true || unwrapJsonString(rawBypass)?.toLowerCase() === "true"
          ? true
          : undefined;
      const rawTimeout = args.NotificationTimeoutSeconds ?? args.notificationTimeoutSeconds;
      const parsedTimeout =
        typeof rawTimeout === "number"
          ? Number.isFinite(rawTimeout) && rawTimeout > 0
            ? rawTimeout
            : undefined
          : (() => {
              const str = unwrapJsonString(rawTimeout);
              if (!str) {
                return undefined;
              }
              const n = Number(str.trim());
              return Number.isFinite(n) && n > 0 ? n : undefined;
            })();
      const cmd: PendingToolCommand = {
        toolName,
        taskKind: "shell",
        commandLine,
        title: toolSummary || commandLine || "run_command",
        createdAt,
        ...(bypassSandbox ? { bypassSandbox: true } : {}),
        ...(parsedTimeout !== undefined ? { notificationTimeoutSec: parsedTimeout } : {}),
      };
      if (targetStepIndex !== undefined) {
        state.pendingToolCommandsByStep.set(targetStepIndex, cmd);
      }
      state.lastPendingTool = cmd;
      continue;
    }

    if (toolName === "schedule") {
      const cronExpr = unwrapJsonString(args.CronExpression);
      const durationSec =
        typeof args.DurationSeconds === "number" && Number.isFinite(args.DurationSeconds)
          ? String(args.DurationSeconds)
          : unwrapJsonString(args.DurationSeconds);
      const prompt = unwrapJsonString(args.Prompt);
      const scheduleSubtype: "cron" | "timer" = cronExpr ? "cron" : "timer";
      const title = cronExpr
        ? `Cron: ${cronExpr}`
        : durationSec
          ? `Timer: ${durationSec}s`
          : "Timer";
      const cmd: PendingToolCommand = {
        toolName,
        taskKind: "schedule",
        scheduleSubtype,
        commandLine: prompt,
        title,
        createdAt,
      };
      if (targetStepIndex !== undefined) {
        state.pendingToolCommandsByStep.set(targetStepIndex, cmd);
        // Spike B: schedule often emits a GENERIC DONE receipt at step N+1 before GENERIC RUNNING at step N+2.
        if (!state.pendingToolCommandsByStep.has(targetStepIndex + 1)) {
          state.pendingToolCommandsByStep.set(targetStepIndex + 1, cmd);
        }
      }
      state.lastPendingTool = cmd;
      continue;
    }

    if (toolName === "ask_question") {
      const question = extractQuestionSummary(args.questions) ?? "Waiting for user answer";
      const cmd: PendingToolCommand = {
        toolName,
        taskKind: "unknown",
        commandLine: question,
        title: question,
        createdAt,
      };
      if (targetStepIndex !== undefined) {
        state.pendingToolCommandsByStep.set(targetStepIndex, cmd);
      }
      state.lastPendingTool = cmd;
      state.hasPendingApproval = true;
    }
  }
}

function handleGenericStep(
  state: TranscriptSessionState,
  stepIndex: number | undefined,
  status: string | undefined,
  createdAt: string | undefined,
  content: string,
): void {
  const bgMatch = !isQuotedOrCompletedOutput(content) ? BG_TASK_ID_RE.exec(content) : null;
  if (bgMatch) {
    const owned = parseOwnedTaskKey(bgMatch[1], state.conversationId);
    if (owned && (stepIndex === undefined || owned.stepIndex === stepIndex)) {
      const taskKey = owned.taskKey;
      const taskStepIndex = owned.stepIndex;
      const descMatch = TASK_DESC_RE.exec(content);
      const taskDescription = descMatch?.[1]?.trim();
      const pendingCmd = consumePendingCommand(
        state,
        stepIndex,
        taskStepIndex,
        taskDescription,
        true,
      );

      clearSyntheticApprovals(state);

      const existing = state.tasksByKey.get(taskKey);
      const isTerminal = existing?.status === "completed" || existing?.status === "failed";
      const existingFinishedMs = existing?.finishedAt
        ? Date.parse(existing.finishedAt)
        : Number.NaN;
      const currentCreatedMs = createdAt ? Date.parse(createdAt) : Number.NaN;
      const isRestartAfterTerminal =
        isTerminal &&
        Number.isFinite(existingFinishedMs) &&
        Number.isFinite(currentCreatedMs) &&
        currentCreatedMs > existingFinishedMs;
      const scheduleDescMatch = taskDescription
        ? SCHEDULE_TASK_DESC_RE.exec(taskDescription)
        : null;
      const descScheduleSubtype = scheduleDescMatch
        ? (scheduleDescMatch[1].toLowerCase() as "cron" | "timer")
        : undefined;

      let taskKind: TaskKind;
      let scheduleSubtype: "cron" | "timer" | undefined;
      if (pendingCmd?.toolName === "schedule") {
        taskKind = "schedule";
        scheduleSubtype = pendingCmd.scheduleSubtype ?? descScheduleSubtype;
      } else if (pendingCmd?.toolName !== "run_command" && scheduleDescMatch) {
        taskKind = "schedule";
        scheduleSubtype = descScheduleSubtype;
      } else if (pendingCmd?.toolName === "run_command") {
        taskKind = "shell";
        scheduleSubtype = undefined;
      } else {
        taskKind = existing?.taskKind ?? "unknown";
        scheduleSubtype = existing?.scheduleSubtype;
      }

      state.tasksByKey.set(taskKey, {
        taskKey,
        conversationId: state.conversationId,
        taskStepIndex,
        taskKind,
        scheduleSubtype,
        title: isRestartAfterTerminal
          ? pendingCmd?.title || taskDescription || existing?.title || `task-${taskStepIndex}`
          : pendingCmd?.title || existing?.title || taskDescription || `task-${taskStepIndex}`,
        commandLine: isRestartAfterTerminal
          ? pendingCmd?.commandLine || taskDescription || existing?.commandLine
          : pendingCmd?.commandLine || existing?.commandLine || taskDescription,
        startedAt: isRestartAfterTerminal ? createdAt : (existing?.startedAt ?? createdAt),
        finishedAt: isRestartAfterTerminal ? undefined : existing?.finishedAt,
        lastHeartbeatAt: isRestartAfterTerminal ? undefined : existing?.lastHeartbeatAt,
        exitCode: isRestartAfterTerminal ? undefined : existing?.exitCode,
        status: isRestartAfterTerminal ? "running" : isTerminal ? existing.status : "running",
        isApprovalPending: false,
        isSyntheticApproval: false,
        notificationTimeoutSec: isRestartAfterTerminal
          ? pendingCmd?.notificationTimeoutSec
          : (pendingCmd?.notificationTimeoutSec ?? existing?.notificationTimeoutSec),
      });
      return;
    }
  }

  if (status === "RUNNING") {
    const pendingCmd = consumePendingCommand(state, stepIndex);
    const looksLikeApproval =
      pendingCmd?.toolName === "run_command" ||
      pendingCmd?.toolName === "ask_question" ||
      /waiting for user approval/i.test(content);

    if (looksLikeApproval) {
      const effectiveStep = stepIndex ?? 0;
      const candidateKey = `${state.conversationId}/task-${effectiveStep}`;
      const existing = state.tasksByKey.get(candidateKey);
      const taskKey =
        existing && !existing.isSyntheticApproval
          ? `${state.conversationId}/approval-${effectiveStep}`
          : candidateKey;

      state.hasPendingApproval = true;
      state.activeApprovalKeys.add(taskKey);
      state.tasksByKey.set(taskKey, {
        taskKey,
        conversationId: state.conversationId,
        taskStepIndex: effectiveStep,
        taskKind: pendingCmd?.taskKind ?? "unknown",
        title: pendingCmd?.title || "Waiting for user approval",
        commandLine: pendingCmd?.commandLine,
        startedAt: createdAt,
        status: "pending",
        isApprovalPending: true,
        isSyntheticApproval: true,
        ...(pendingCmd?.notificationTimeoutSec !== undefined
          ? { notificationTimeoutSec: pendingCmd.notificationTimeoutSec }
          : {}),
      });
    }
    return;
  }

  if (status === "DONE" || status === "ERROR") {
    // Only consume exact stepIndex slot so a schedule N+2 reservation survives its N+1 receipt.
    consumePendingCommand(state, stepIndex);
    if (stepIndex !== undefined) {
      state.resolvedStepIndices.add(stepIndex);
    }
    clearSyntheticApprovals(state);
  }
}

function handleSystemMessage(
  state: TranscriptSessionState,
  createdAt: string | undefined,
  content: string,
): void {
  const senderMatch = SYSTEM_SENDER_TASK_RE.exec(content);
  const terminalMatch = SYSTEM_TERMINAL_TASK_RE.exec(content);
  const taskMatch = terminalMatch ?? senderMatch;
  if (!taskMatch) {
    return;
  }

  const owned = parseOwnedTaskKey(taskMatch[1], state.conversationId);
  if (!owned) {
    return;
  }

  const taskKey = owned.taskKey;
  const taskStepIndex = owned.stepIndex;

  const tsMatch = SYSTEM_TIMESTAMP_RE.exec(content);
  const effectiveTs = createdAt ?? tsMatch?.[1];
  const existing = state.tasksByKey.get(taskKey);

  // Mid-flight 300s heartbeat MUST NOT mark the task as completed or failed.
  if (content.includes("Background command is still running after")) {
    const isTerminal = existing?.status === "completed" || existing?.status === "failed";
    state.tasksByKey.set(taskKey, {
      taskKey,
      conversationId: state.conversationId,
      taskStepIndex,
      taskKind: existing?.taskKind,
      scheduleSubtype: existing?.scheduleSubtype,
      title: existing?.title ?? `task-${taskStepIndex}`,
      commandLine: existing?.commandLine,
      startedAt: existing?.startedAt ?? effectiveTs,
      finishedAt: existing?.finishedAt,
      lastHeartbeatAt: effectiveTs,
      exitCode: existing?.exitCode,
      status: isTerminal ? existing.status : "running",
      isApprovalPending: false,
      isSyntheticApproval: false,
      ...(existing?.notificationTimeoutSec !== undefined
        ? { notificationTimeoutSec: existing.notificationTimeoutSec }
        : {}),
    });
    return;
  }

  const terminalPhrase = terminalMatch?.[3]?.toLowerCase();
  const isCanceledOrFailed =
    (terminalPhrase !== undefined &&
      (terminalPhrase.startsWith("was cancel") || terminalPhrase.startsWith("failed with"))) ||
    /\bwas cancell?ed with result:/i.test(content) ||
    /\bTool execution was cancell?ed\b/i.test(content);

  if (terminalMatch || content.includes("finished with result:") || isCanceledOrFailed) {
    const exitMatch = EXIT_CODE_RE.exec(content);
    const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : undefined;
    const status: TelemetryTaskStatus = isCanceledOrFailed
      ? "failed"
      : exitCode === undefined || exitCode === 0
        ? "completed"
        : "failed";

    state.tasksByKey.set(taskKey, {
      taskKey,
      conversationId: state.conversationId,
      taskStepIndex,
      taskKind: existing?.taskKind,
      scheduleSubtype: existing?.scheduleSubtype,
      title: existing?.title ?? `task-${taskStepIndex}`,
      commandLine: existing?.commandLine,
      startedAt: existing?.startedAt,
      finishedAt: effectiveTs,
      lastHeartbeatAt: existing?.lastHeartbeatAt,
      exitCode,
      status,
      isApprovalPending: false,
      isSyntheticApproval: false,
      ...(existing?.notificationTimeoutSec !== undefined
        ? { notificationTimeoutSec: existing.notificationTimeoutSec }
        : {}),
    });
    return;
  }

  // Spike B: schedule Timer SYSTEM_MESSAGE carries raw Prompt without "finished with result:".
  if (existing?.taskKind === "schedule") {
    const isTerminal = existing.status === "completed" || existing.status === "failed";
    const titleMatch = SCHEDULE_TITLE_PREFIX_RE.exec(existing.title);
    const isTimer =
      existing.scheduleSubtype === "timer" ||
      titleMatch?.[1].toLowerCase() === "timer" ||
      /^Timer$/i.test(existing.title.trim());

    if (isTimer) {
      state.tasksByKey.set(taskKey, {
        ...existing,
        status: isTerminal ? existing.status : "completed",
        finishedAt: existing.finishedAt ?? effectiveTs,
        isApprovalPending: false,
        isSyntheticApproval: false,
      });
    } else {
      state.tasksByKey.set(taskKey, {
        ...existing,
        status: isTerminal ? existing.status : "running",
        lastHeartbeatAt: effectiveTs,
        isApprovalPending: false,
        isSyntheticApproval: false,
      });
    }
  }
}

/**
 * Creates an empty incremental parser state container for a conversation.
 */
export function createTranscriptSessionState(conversationId: string): TranscriptSessionState {
  return {
    conversationId,
    tasksByKey: new Map<string, ParsedTranscriptTask>(),
    pendingToolCommandsByStep: new Map<number, PendingToolCommand>(),
    activeApprovalKeys: new Set<string>(),
    resolvedStepIndices: new Set<number>(),
    seenStepIndices: new Set<number>(),
    hasPendingApproval: false,
  };
}

/**
 * Incrementally parses new JSONL lines from `logs/transcript.jsonl` into `state`.
 * Keys tasks by `<convId>/task-<stepIndex>` so non-monotonic `step_index` values never overwrite history.
 */
export function parseTranscriptLines(
  state: TranscriptSessionState,
  lines: readonly string[],
): void {
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!isRecord(parsed)) {
      continue;
    }

    const record = parsed as RawTranscriptLine;
    const stepIndex =
      typeof record.step_index === "number" && Number.isFinite(record.step_index)
        ? record.step_index
        : undefined;
    const type = typeof record.type === "string" ? record.type : "";
    const status = typeof record.status === "string" ? record.status : undefined;
    const createdAt = typeof record.created_at === "string" ? record.created_at : undefined;
    const content = typeof record.content === "string" ? record.content : "";

    if (createdAt && (!state.lastEventTs || createdAt > state.lastEventTs)) {
      state.lastEventTs = createdAt;
    }

    if (type === "USER_INPUT") {
      if (!state.firstUserTitle) {
        const extractedTitle = extractSessionTitleFromUserInput(content);
        if (extractedTitle) {
          state.firstUserTitle = extractedTitle;
        }
      }
      if (
        stepIndex !== undefined &&
        state.maxSeenStepIndex !== undefined &&
        stepIndex <= state.maxSeenStepIndex
      ) {
        for (const [taskKey, task] of state.tasksByKey.entries()) {
          if (task.taskStepIndex >= stepIndex) {
            state.tasksByKey.delete(taskKey);
            state.activeApprovalKeys.delete(taskKey);
          }
        }
        for (const [pendingStep, pendingCmd] of state.pendingToolCommandsByStep.entries()) {
          if (pendingStep >= stepIndex) {
            state.pendingToolCommandsByStep.delete(pendingStep);
            if (state.lastPendingTool === pendingCmd) {
              state.lastPendingTool = undefined;
            }
          }
        }
        for (const resolvedStep of state.resolvedStepIndices) {
          if (resolvedStep >= stepIndex) {
            state.resolvedStepIndices.delete(resolvedStep);
          }
        }
        for (const seenStep of state.seenStepIndices) {
          if (seenStep >= stepIndex) {
            state.seenStepIndices.delete(seenStep);
          }
        }
        state.seenStepIndices.add(stepIndex);
        state.hasPendingApproval = state.activeApprovalKeys.size > 0;
        state.maxSeenStepIndex = stepIndex;
        state.lastRollbackStepIndex = stepIndex;
        const parsedCreatedMs = createdAt ? Date.parse(createdAt) : Number.NaN;
        state.lastRollbackAtMs = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : undefined;
      } else if (stepIndex !== undefined) {
        state.maxSeenStepIndex =
          state.maxSeenStepIndex === undefined
            ? stepIndex
            : Math.max(state.maxSeenStepIndex, stepIndex);
        state.seenStepIndices.add(stepIndex);
      }
      clearSyntheticApprovals(state);
      continue;
    }

    if (stepIndex !== undefined) {
      state.maxSeenStepIndex =
        state.maxSeenStepIndex === undefined
          ? stepIndex
          : Math.max(state.maxSeenStepIndex, stepIndex);
      state.seenStepIndices.add(stepIndex);
    }

    if (type === "PLANNER_RESPONSE") {
      handlePlannerResponse(state, stepIndex, createdAt, record.tool_calls);
      continue;
    }

    if (type === "GENERIC") {
      handleGenericStep(state, stepIndex, status, createdAt, content);
      continue;
    }

    if (type === "SYSTEM_MESSAGE") {
      handleSystemMessage(state, createdAt, content);
    }
  }
}

async function readSubagentSummaries(subagentsDir: string): Promise<SubagentSummary[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(subagentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: SubagentSummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(subagentsDir, entry.name);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.conversationId !== "string" || !parsed.conversationId) {
      continue;
    }
    const descriptor = isRecord(parsed.subagentDescriptor) ? parsed.subagentDescriptor : {};
    const workspaceUris = Array.isArray(parsed.workspaceUris)
      ? parsed.workspaceUris.filter((uri): uri is string => typeof uri === "string")
      : [];

    summaries.push({
      conversationId: parsed.conversationId,
      typeName: typeof descriptor.typeName === "string" ? descriptor.typeName : "subagent",
      role: typeof descriptor.role === "string" ? descriptor.role : "",
      state: typeof parsed.state === "string" ? parsed.state : "SUBAGENT_STATE_ALIVE",
      spawnStepIndex:
        typeof parsed.spawnStepIndex === "number" && Number.isFinite(parsed.spawnStepIndex)
          ? parsed.spawnStepIndex
          : undefined,
      workspaceUris,
    });
  }

  return summaries;
}

interface UndeliveredMessagesSummary {
  totalCount: number;
  byTaskKey: Map<string, number>;
  unattributedCount: number;
}

const UNDELIVERED_TASK_CONTENT_RE = /Task id "([^"/]+\/task-(\d+))"/;

async function readUndeliveredMessageMetadata(
  messagesDir: string,
  undeliveredDir: string,
  msgId: string,
): Promise<Record<string, unknown> | null> {
  const candidates = [path.join(messagesDir, `${msgId}.json`), path.join(undeliveredDir, msgId)];
  for (const candidatePath of candidates) {
    let raw: string;
    try {
      raw = await fs.readFile(candidatePath, "utf8");
    } catch {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Ignore invalid JSON and try next fallback.
    }
  }
  return null;
}

async function readUndeliveredMessages(
  messagesDir: string,
  conversationId: string,
): Promise<UndeliveredMessagesSummary> {
  const undeliveredDir = path.join(messagesDir, "undelivered");
  const byTaskKey = new Map<string, number>();

  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(undeliveredDir, { withFileTypes: true });
  } catch {
    return { totalCount: 0, byTaskKey, unattributedCount: 0 };
  }

  let totalCount = 0;
  let unattributedCount = 0;

  for (const entry of entries) {
    if (!entry.isFile() || entry.name.endsWith(".json")) {
      continue;
    }

    const meta = await readUndeliveredMessageMetadata(messagesDir, undeliveredDir, entry.name);
    const sender = typeof meta?.sender === "string" ? meta.sender.trim() : "";
    if (sender.toLowerCase() === "user") {
      // User-queued messages (e.g. wakeup prompts sent while the agent is busy) live in
      // messages/undelivered/<uuid> with sender="user" until dequeued; exclude them from
      // session and task undelivered counts to prevent observer-effect inflation.
      continue;
    }

    totalCount += 1;

    const content = typeof meta?.content === "string" ? meta.content : "";

    let attributedTaskKey: string | undefined;
    if (sender) {
      attributedTaskKey = parseOwnedTaskKey(sender, conversationId)?.taskKey;
    }
    if (!attributedTaskKey && content) {
      const contentMatch = UNDELIVERED_TASK_CONTENT_RE.exec(content);
      if (contentMatch) {
        attributedTaskKey = parseOwnedTaskKey(contentMatch[1], conversationId)?.taskKey;
      }
    }

    if (attributedTaskKey) {
      byTaskKey.set(attributedTaskKey, (byTaskKey.get(attributedTaskKey) ?? 0) + 1);
    } else if (sender.length > 0) {
      // Explicitly attributed to a non-task sender (e.g. subagent conversation reply or system notice).
      // Keep it in session totalCount without falsely flagging unrelated background shell tasks.
    } else {
      unattributedCount += 1;
    }
  }

  return { totalCount, byTaskKey, unattributedCount };
}

async function readTaskLogFilenames(tasksDir: string): Promise<Map<number, string>> {
  const byStep = new Map<number, string>();
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(tasksDir, { withFileTypes: true });
  } catch {
    return byStep;
  }

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = TASK_LOG_FILENAME_RE.exec(entry.name);
    if (!match) {
      continue;
    }
    const step = Number.parseInt(match[1], 10);
    if (Number.isFinite(step)) {
      byStep.set(step, path.join(tasksDir, entry.name));
    }
  }
  return byStep;
}

function maxIsoTimestamp(candidates: Array<string | undefined>, fallbackMs: number): string {
  let bestMs = 0;
  let bestIso: string | undefined;
  for (const iso of candidates) {
    if (!iso) {
      continue;
    }
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  }
  return bestIso ?? new Date(fallbackMs).toISOString();
}

/**
 * Aggregates parsed transcript state with live filesystem telemetry from `.system_generated/tasks/`,
 * `subagents/*.json`, and extensionless `messages/undelivered/<uuid>` files.
 * Never reads or enumerates `.system_generated/steps/`.
 */
export async function scanSessionFilesystemTelemetry(
  options: ScanSessionFilesystemTelemetryOptions,
): Promise<FsSessionTelemetry> {
  const nowMs = options.nowMs ?? Date.now();
  const silentThresholdMs = options.silentThresholdMs ?? TASK_SILENT_THRESHOLD_MS;
  const sysGenDir = path.join(options.brainDir, ".system_generated");
  const tasksDir = path.join(sysGenDir, "tasks");
  const subagentsDir = path.join(sysGenDir, "subagents");
  const messagesDir = path.join(sysGenDir, "messages");

  const resolvedBrainRoot = options.brainRoot
    ? path.resolve(options.brainRoot)
    : path.dirname(path.resolve(options.brainDir));

  const [diskTaskLogs, subagents, undelivered, annotationMeta] = await Promise.all([
    readTaskLogFilenames(tasksDir),
    readSubagentSummaries(subagentsDir),
    readUndeliveredMessages(messagesDir, options.conversationId),
    readAnnotationMetadata(resolvedBrainRoot, options.conversationId),
  ]);
  const undeliveredCount = undelivered.totalCount;
  const annotationTitle = annotationMeta.title;
  const lastUserViewTimeMs = annotationMeta.lastUserViewTimeMs;

  const tasksByKey = new Map<string, ParsedTranscriptTask>(options.state.tasksByKey);
  const seenSteps = new Set<number>();
  for (const task of tasksByKey.values()) {
    if (!task.isSyntheticApproval) {
      seenSteps.add(task.taskStepIndex);
    }
  }

  for (const [stepIndex, logPath] of diskTaskLogs) {
    if (!seenSteps.has(stepIndex)) {
      const taskKey = `${options.conversationId}/task-${stepIndex}`;
      if (!tasksByKey.has(taskKey)) {
        if (
          options.state.lastRollbackStepIndex !== undefined &&
          stepIndex >= options.state.lastRollbackStepIndex &&
          options.state.lastRollbackAtMs !== undefined
        ) {
          try {
            const info = await fs.stat(logPath);
            if (info.mtimeMs < options.state.lastRollbackAtMs) {
              continue;
            }
          } catch {
            continue;
          }
        }
        if (options.state.seenStepIndices.has(stepIndex)) {
          continue;
        }
        if (
          options.state.maxSeenStepIndex !== undefined &&
          stepIndex <= options.state.maxSeenStepIndex &&
          options.state.seenStepIndices.size > 0
        ) {
          continue;
        }
        if (
          options.state.maxSeenStepIndex !== undefined &&
          stepIndex > options.state.maxSeenStepIndex
        ) {
          try {
            const info = await fs.stat(logPath);
            const quietMs = Math.max(0, nowMs - info.mtimeMs);
            const lastEventMs = options.state.lastEventTs
              ? Date.parse(options.state.lastEventTs)
              : Number.NaN;
            if (
              quietMs >= silentThresholdMs ||
              (Number.isFinite(lastEventMs) && lastEventMs - info.mtimeMs > 5_000)
            ) {
              continue;
            }
          } catch {
            continue;
          }
        }
        tasksByKey.set(taskKey, {
          taskKey,
          conversationId: options.conversationId,
          taskStepIndex: stepIndex,
          taskKind: "unknown",
          title: `task-${stepIndex}`,
          status: "running",
        });
      }
    }
  }

  const tasks: FsTaskTelemetry[] = [];
  const timestamps: Array<string | undefined> = [options.state.lastEventTs];

  for (const parsedTask of tasksByKey.values()) {
    const candidateLogPath = parsedTask.isSyntheticApproval
      ? undefined
      : (diskTaskLogs.get(parsedTask.taskStepIndex) ??
        path.join(tasksDir, `task-${parsedTask.taskStepIndex}.log`));

    let logExists = false;
    let logBytes = 0;
    let lastGrowthAtMs = 0;
    let quietDurationMs = 0;
    let recentBytesPerSec = 0;

    if (candidateLogPath) {
      if (options.logTailer) {
        const statResult = await options.logTailer.statLogFile(candidateLogPath, nowMs);
        logExists = statResult.exists;
        logBytes = statResult.size;
        lastGrowthAtMs = statResult.lastGrowthAtMs;
        quietDurationMs = statResult.quietDurationMs;
        recentBytesPerSec = statResult.recentBytesPerSec;
      } else {
        try {
          const info = await fs.stat(candidateLogPath);
          logExists = true;
          logBytes = info.size;
          lastGrowthAtMs = info.mtimeMs;
          quietDurationMs = Math.max(0, nowMs - info.mtimeMs);
        } catch {
          logExists = false;
        }
      }
    }

    const lastLogGrowthAt = lastGrowthAtMs > 0 ? new Date(lastGrowthAtMs).toISOString() : undefined;
    let status = parsedTask.status;
    if (status === "completed" || status === "failed") {
      // Freeze quietDurationMs at completion so terminal tasks never drift upward with nowMs (D-11, Bug A).
      const finishedMs = parsedTask.finishedAt ? Date.parse(parsedTask.finishedAt) : Number.NaN;
      quietDurationMs =
        Number.isFinite(finishedMs) && lastGrowthAtMs > 0
          ? Math.max(0, finishedMs - lastGrowthAtMs)
          : 0;
    } else if (status === "running" && logExists && quietDurationMs >= silentThresholdMs) {
      status = "silent";
    }

    timestamps.push(parsedTask.startedAt, parsedTask.finishedAt, lastLogGrowthAt);

    tasks.push({
      taskKey: parsedTask.taskKey,
      conversationId: parsedTask.conversationId,
      taskStepIndex: parsedTask.taskStepIndex,
      taskKind: parsedTask.taskKind ?? "unknown",
      title: parsedTask.title,
      commandLine: parsedTask.commandLine,
      startedAt: parsedTask.startedAt,
      finishedAt: parsedTask.finishedAt,
      exitCode: parsedTask.exitCode,
      status,
      logPath: candidateLogPath,
      logExists,
      logBytes,
      lastLogGrowthAt,
      quietDurationMs,
      recentBytesPerSec,
      isApprovalPending: parsedTask.isApprovalPending,
      ...(parsedTask.notificationTimeoutSec !== undefined
        ? { notificationTimeoutSec: parsedTask.notificationTimeoutSec }
        : {}),
      undeliveredCount:
        (undelivered.byTaskKey.get(parsedTask.taskKey) ?? 0) + undelivered.unattributedCount,
    });
  }

  let workspaceName: string | undefined;
  for (const subagent of subagents) {
    for (const uri of subagent.workspaceUris) {
      const candidate = extractWorkspaceBasename(uri);
      if (candidate) {
        workspaceName = candidate;
        break;
      }
    }
    if (workspaceName) {
      break;
    }
  }
  workspaceName ??= options.state.inferredWorkspaceName;

  const resolvedSessionTitle = annotationTitle ?? options.state.firstUserTitle;
  const resolvedStepIndices =
    options.state.resolvedStepIndices.size > 0
      ? Array.from(options.state.resolvedStepIndices).sort((a, b) => a - b)
      : undefined;
  const pendingRunCommands: PendingRunCommandSummary[] = [];
  for (const [stepIdx, pendingCmd] of options.state.pendingToolCommandsByStep.entries()) {
    if (pendingCmd.toolName === "run_command") {
      pendingRunCommands.push({
        stepIndex: stepIdx,
        ...(pendingCmd.title !== undefined ? { title: pendingCmd.title } : {}),
        ...(pendingCmd.commandLine !== undefined ? { commandLine: pendingCmd.commandLine } : {}),
        ...(pendingCmd.bypassSandbox ? { bypassSandbox: true } : {}),
      });
    }
  }
  pendingRunCommands.sort((a, b) => a.stepIndex - b.stepIndex);

  return {
    conversationId: options.conversationId,
    brainDir: options.brainDir,
    ...(workspaceName !== undefined ? { workspaceName } : {}),
    ...(annotationTitle !== undefined ? { annotationTitle } : {}),
    ...(resolvedSessionTitle !== undefined ? { sessionTitle: resolvedSessionTitle } : {}),
    ...(lastUserViewTimeMs !== undefined ? { lastUserViewTimeMs } : {}),
    lastActivityAt: maxIsoTimestamp(timestamps, nowMs),
    undeliveredCount,
    tasks,
    subagents,
    hasPendingApproval: options.state.hasPendingApproval,
    ...(resolvedStepIndices !== undefined ? { resolvedStepIndices } : {}),
    ...(pendingRunCommands.length > 0 ? { pendingRunCommands } : {}),
  };
}
