import fs from "node:fs";
import path from "node:path";
import { BRIDGE_EVENT_MAX_LINE_BYTES, EVENTS_LOG_FILENAME } from "../shared/constants";
import { redactLogForCopy } from "../shared/redaction";
import type { BridgeEvent, BridgeEventDecision } from "../shared/types";
import { readNestedRecord, readNonEmptyString } from "./hook-utils";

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

function readNumberField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
  integerOnly: boolean,
): number | undefined {
  if (obj === null) {
    return undefined;
  }
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      if (integerOnly ? Number.isInteger(val) : val >= 0) {
        return val;
      }
    }
  }
  return undefined;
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
): BridgeEvent | null {
  if (!isObservedHookEventName(hookEventName)) {
    return null;
  }

  const toolCall = readNestedRecord(parsedStdin, ["toolCall", "tool_call"]);
  const toolInput =
    readNestedRecord(parsedStdin, ["toolInput", "tool_input", "args", "input"]) ??
    readNestedRecord(toolCall, ["toolInput", "tool_input", "args", "input"]);
  const toolResult = readNestedRecord(parsedStdin, ["toolResult", "tool_result"]);
  const errObj = readNestedRecord(parsedStdin, ["error"]) ?? toolResult;

  const conversationId = readNonEmptyString(parsedStdin, ["conversationId", "conversation_id"]);
  const stepIdx = readNumberField(parsedStdin, ["stepIdx", "step_index", "stepIndex"], false);
  const toolCallId =
    readNonEmptyString(parsedStdin, ["toolCallId", "tool_call_id"]) ??
    readNonEmptyString(toolCall, ["id", "toolCallId", "tool_call_id"]);
  const toolName =
    readNonEmptyString(parsedStdin, ["toolName", "tool_name"]) ??
    readNonEmptyString(toolCall, ["name", "toolName", "tool_name"]);
  const rawCommand =
    readNonEmptyString(toolInput, ["CommandLine", "commandLine", "command", "cmd"]) ??
    readNonEmptyString(parsedStdin, ["commandPreview", "CommandLine", "commandLine", "command"]);
  const rawCwd =
    readNonEmptyString(parsedStdin, ["cwd", "Cwd"]) ??
    readNonEmptyString(toolInput, ["Cwd", "cwd"]);
  const rawError =
    readNonEmptyString(parsedStdin, ["error", "errorMessage"]) ??
    readNonEmptyString(errObj, ["message", "error"]);

  let exitCode =
    readNumberField(parsedStdin, ["exitCode", "exit_code"], true) ??
    readNumberField(toolResult, ["exitCode", "exit_code"], true);
  if (exitCode === undefined && rawError !== undefined) {
    const match = EXIT_CODE_IN_ERROR_RE.exec(rawError);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isInteger(parsed)) {
        exitCode = parsed;
      }
    }
  }

  const durationMs =
    readNumberField(parsedStdin, ["durationMs", "duration_ms"], false) ??
    readNumberField(toolResult, ["durationMs", "duration_ms"], false);

  const event: BridgeEvent = {
    schemaVersion: 1,
    ts: new Date().toISOString(),
    hookEventName,
  };

  if (conversationId !== undefined) {
    event.conversationId = sanitizeAndTruncate(conversationId, 128);
  }
  if (stepIdx !== undefined) {
    event.stepIdx = stepIdx;
  }
  if (toolCallId !== undefined) {
    event.toolCallId = sanitizeAndTruncate(toolCallId, 128);
  }
  if (toolName !== undefined) {
    event.toolName = sanitizeAndTruncate(toolName, 128);
  }
  if (rawCommand !== undefined) {
    event.commandPreview = sanitizeAndTruncate(rawCommand, MAX_COMMAND_PREVIEW_CHARS);
  }
  if (rawCwd !== undefined) {
    event.cwd = sanitizeAndTruncate(rawCwd, 256);
  }
  if (hookEventName === "PreToolUse") {
    event.decision = decisionOverride ?? "allow";
  }
  if (exitCode !== undefined) {
    event.exitCode = exitCode;
  }
  if (durationMs !== undefined) {
    event.durationMs = durationMs;
  }
  if (rawError !== undefined) {
    event.error = sanitizeAndTruncate(rawError, MAX_ERROR_PREVIEW_CHARS);
  }

  return event;
}

function serializeWithinBudget(event: BridgeEvent): string {
  const fullLine = JSON.stringify(event);
  if (Buffer.byteLength(fullLine, "utf8") <= MAX_LINE_JSON_BYTES) {
    return fullLine;
  }

  const trimmed: BridgeEvent = { ...event };
  for (const key of ["commandPreview", "error", "cwd"] as const) {
    const val = trimmed[key];
    if (val !== undefined) {
      trimmed[key] = val.slice(0, 128);
    }
  }
  const trimmedLine = JSON.stringify(trimmed);
  if (Buffer.byteLength(trimmedLine, "utf8") <= MAX_LINE_JSON_BYTES) {
    return trimmedLine;
  }

  const compact: BridgeEvent = {
    schemaVersion: 1,
    ts: event.ts,
    hookEventName: event.hookEventName,
    ...(event.stepIdx !== undefined ? { stepIdx: event.stepIdx } : {}),
    ...(event.decision !== undefined ? { decision: event.decision } : {}),
    ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
  };
  for (const key of ["conversationId", "toolCallId", "toolName"] as const) {
    const val = event[key];
    if (val !== undefined) {
      compact[key] = val.slice(0, 64);
    }
  }
  const compactLine = JSON.stringify(compact);
  if (Buffer.byteLength(compactLine, "utf8") <= MAX_LINE_JSON_BYTES) {
    return compactLine;
  }

  return JSON.stringify({
    schemaVersion: 1,
    ts: event.ts,
    hookEventName: event.hookEventName,
    ...(event.decision !== undefined ? { decision: event.decision } : {}),
    ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
  } satisfies BridgeEvent);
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
