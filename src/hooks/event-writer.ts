import { BRIDGE_EVENT_MAX_LINE_BYTES, EVENTS_LOG_FILENAME } from "../shared/constants";
import { redactLogForCopy } from "../shared/redaction";
import type { BridgeEvent, BridgeEventDecision } from "../shared/types";
import { fs, path, readBool, readNum, readObj, readStr, trimNonEmpty } from "./hook-utils";

const MAX_COMMAND_PREVIEW_CHARS = 512;
const MAX_ERROR_PREVIEW_CHARS = 256;
const MAX_RAW_SLICE_BEFORE_REDACT = 2_048;
const MAX_LINE_JSON_BYTES = BRIDGE_EVENT_MAX_LINE_BYTES - 2;
const EXIT_CODE_IN_ERROR_RE = /exit\s+(?:status|code)\s*[:=]?\s*(-?\d+)/i;

type ObservedHookEventName = BridgeEvent["hookEventName"];

function isObservedHookEventName(value: string): value is ObservedHookEventName {
  return (
    value === "SessionStart" ||
    value === "PreInvocation" ||
    value === "PreToolUse" ||
    value === "PostToolUse"
  );
}

function sanitizeAndTruncate(raw: string, maxChars: number): string {
  const bounded =
    raw.length > MAX_RAW_SLICE_BEFORE_REDACT ? raw.slice(0, MAX_RAW_SLICE_BEFORE_REDACT) : raw;
  const redacted = redactLogForCopy(bounded);
  return redacted.length > maxChars ? redacted.slice(0, maxChars) : redacted;
}

/**
 * Builds a minimal, redacted read-only `BridgeEvent` for `SessionStart`, `PreToolUse`, or `PostToolUse`.
 * Returns `null` for all other hook events. `PreToolUse` defaults to `decision: "allow"` unless overridden.
 */
export function buildMinimalBridgeEvent(
  parsedStdin: Record<string, unknown> | null,
  hookEventName: string,
  decisionOverride?: BridgeEventDecision,
  matchedRuleId?: string,
): BridgeEvent | null {
  if (!isObservedHookEventName(hookEventName)) {
    return null;
  }

  const toolCall = readObj([parsedStdin], ["toolCall", "tool_call"]);
  const toolInput = readObj([parsedStdin, toolCall], ["toolInput", "tool_input", "args", "input"]);
  const toolResult = readObj([parsedStdin], ["toolResult", "tool_result"]);
  const errObj = readObj([parsedStdin], ["error"]) ?? toolResult;

  const conversationId = readStr([parsedStdin], ["conversationId", "conversation_id"]);
  const stepIdx = readNum([parsedStdin], ["stepIdx", "step_index", "stepIndex"]);
  const toolCallId =
    readStr([parsedStdin], ["toolCallId", "tool_call_id"]) ??
    readStr([toolCall], ["id", "toolCallId", "tool_call_id"]);
  const toolName =
    readStr([parsedStdin], ["toolName", "tool_name"]) ??
    readStr([toolCall], ["name", "toolName", "tool_name"]);
  const rawCommand =
    readStr([toolInput], ["CommandLine", "commandLine", "command", "cmd"]) ??
    readStr([parsedStdin], ["commandPreview", "CommandLine", "commandLine", "command"]);
  const rawCwd = readStr([parsedStdin, toolInput], ["cwd", "Cwd"]);
  const rawError =
    readStr([parsedStdin], ["error", "errorMessage"]) ?? readStr([errObj], ["message", "error"]);

  let exitCode = readNum([parsedStdin, toolResult], ["exitCode", "exit_code"], true);
  if (exitCode === undefined && rawError !== undefined) {
    const match = EXIT_CODE_IN_ERROR_RE.exec(rawError);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed)) {
        exitCode = parsed;
      }
    }
  }

  const durationMs = readNum([parsedStdin, toolResult], ["durationMs", "duration_ms"]);

  const event: BridgeEvent = {
    schemaVersion: 1,
    ts: new Date().toISOString(),
    hookEventName,
  };

  if (stepIdx !== undefined) {
    event.stepIdx = stepIdx;
  }
  if (hookEventName === "PreToolUse") {
    event.decision = decisionOverride ?? "allow";
    const bypassSandbox = readBool(
      [toolInput, parsedStdin],
      ["BypassSandbox", "bypassSandbox", "bypass_sandbox"],
    );
    if (bypassSandbox === true) {
      event.bypassSandbox = true;
    }
    const waitMsBeforeAsync = readNum(
      [toolInput, parsedStdin],
      ["WaitMsBeforeAsync", "waitMsBeforeAsync", "wait_ms_before_async"],
      false,
      true,
    );
    if (waitMsBeforeAsync !== undefined) {
      event.waitMsBeforeAsync = waitMsBeforeAsync;
    }
    const notificationTimeoutSec = readNum(
      [toolInput, parsedStdin],
      ["NotificationTimeoutSeconds", "notificationTimeoutSeconds", "notification_timeout_seconds"],
      false,
      true,
    );
    if (notificationTimeoutSec !== undefined) {
      event.notificationTimeoutSec = notificationTimeoutSec;
    }
  }
  if (exitCode !== undefined) {
    event.exitCode = exitCode;
  }
  if (durationMs !== undefined) {
    event.durationMs = durationMs;
  }

  const strFields: Array<[keyof BridgeEvent, string | undefined, number]> = [
    ["conversationId", conversationId, 128],
    ["toolCallId", toolCallId, 128],
    ["toolName", toolName, 128],
    [
      "matchedRuleId",
      hookEventName === "PreToolUse" ? trimNonEmpty(matchedRuleId) : undefined,
      128,
    ],
    ["commandPreview", rawCommand, MAX_COMMAND_PREVIEW_CHARS],
    ["cwd", rawCwd, 256],
    ["error", rawError, MAX_ERROR_PREVIEW_CHARS],
  ];
  for (const [key, val, limit] of strFields) {
    if (val !== undefined) {
      (event as unknown as Record<string, unknown>)[key] = sanitizeAndTruncate(val, limit);
    }
  }

  return event;
}

function serializeWithinBudget(event: BridgeEvent): string {
  let line = JSON.stringify(event);
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_JSON_BYTES) {
    return line;
  }

  const trimmed: BridgeEvent = { ...event };
  for (const key of ["commandPreview", "error", "cwd"] as const) {
    const val = trimmed[key];
    if (val !== undefined) {
      trimmed[key] = val.slice(0, 128);
    }
  }
  line = JSON.stringify(trimmed);
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_JSON_BYTES) {
    return line;
  }

  const minimal: BridgeEvent = {
    schemaVersion: 1,
    ts: event.ts,
    hookEventName: event.hookEventName,
  };
  if (event.decision !== undefined) {
    minimal.decision = event.decision;
  }
  if (event.matchedRuleId !== undefined) {
    minimal.matchedRuleId = event.matchedRuleId.slice(0, 128);
  }
  if (event.exitCode !== undefined) {
    minimal.exitCode = event.exitCode;
  }

  const compact: BridgeEvent = { ...minimal };
  if (event.stepIdx !== undefined) {
    compact.stepIdx = event.stepIdx;
  }
  if (event.durationMs !== undefined) {
    compact.durationMs = event.durationMs;
  }
  for (const key of ["conversationId", "toolCallId", "toolName"] as const) {
    const val = event[key];
    if (val !== undefined) {
      compact[key] = val.slice(0, 64);
    }
  }
  line = JSON.stringify(compact);
  return Buffer.byteLength(line, "utf8") <= MAX_LINE_JSON_BYTES ? line : JSON.stringify(minimal);
}

/**
 * Synchronously appends a single redacted JSONL line (< 4 KiB) to `${dataDir}/events.jsonl`.
 * Strictly fail-open: never throws and returns false if `dataDir` is empty or unwritable.
 */
export function appendBridgeEventSync(dataDir: string, event: BridgeEvent): boolean {
  const trimmedDir = dataDir.trim();
  if (trimmedDir.length === 0) {
    return false;
  }

  try {
    const line = serializeWithinBudget(event);
    fs.mkdirSync(trimmedDir, { recursive: true });
    fs.appendFileSync(path.join(trimmedDir, EVENTS_LOG_FILENAME), `${line}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}
