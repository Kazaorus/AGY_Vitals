import type * as NodeCrypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HOOK_PROBE_FILENAME, PROBED_ENV_KEYS } from "../shared/constants";
import { redactUserPaths } from "../shared/redaction";
import type {
  BridgeEventDecision,
  HookProbeSnapshot,
  ProbedEnvKey,
  RedactedEnvEntry,
} from "../shared/types";
import { renderInvocationZeroTokenAlerts } from "./alert-renderer";
import { appendBridgeEventSync, buildMinimalBridgeEvent } from "./event-writer";
import { evaluatePreToolGovernance } from "./pre-tool-governance";
import { writeHookProbeAtomicSync } from "./probe-writer";
import { evaluateStopGuard } from "./stop-guard";

export interface HookEntryResult {
  stdout: string;
  snapshot: HookProbeSnapshot;
  written: boolean;
  eventAppended?: boolean;
}

interface ParsedHookStdin {
  hookEventName: string;
  payload: Record<string, unknown> | null;
}

function parseStdinPayload(stdinRaw: string): ParsedHookStdin {
  const trimmed = stdinRaw.trim();
  if (trimmed.length === 0) {
    return { hookEventName: "Unknown", payload: null };
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const rawName = record.hookEventName;
      const hookEventName =
        typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "Unknown";
      return { hookEventName, payload: record };
    }
  } catch {
    // Fail-open on malformed JSON stdin.
  }

  return { hookEventName: "Unknown", payload: null };
}

function computeElapsedMs(startNs: bigint): number {
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return 0;
  }
  return Number(elapsedMs.toFixed(3));
}

function makeEnvEntry(
  key: ProbedEnvKey,
  status: "present" | "missing",
  length: number,
  preview: string,
  redacted: boolean,
): RedactedEnvEntry {
  return { key, status, length, preview, redacted };
}

function hashTokenPrefix(token: string): string {
  try {
    const cryptoMod = (
      typeof require === "function"
        ? require("node:crypto")
        : process.getBuiltinModule("node:crypto")
    ) as typeof NodeCrypto | undefined;
    if (cryptoMod && typeof cryptoMod.createHash === "function") {
      const digest = cryptoMod.createHash("sha256").update(token).digest("hex").slice(0, 8);
      return `sha256:${digest}`;
    }
  } catch {
    // Fail-open if node:crypto is unavailable in a restricted runtime.
  }
  return "sha256:00000000";
}

function buildHookRedactedEnvRecord(
  envSource: NodeJS.ProcessEnv,
): Record<ProbedEnvKey, RedactedEnvEntry> {
  const record = {} as Record<ProbedEnvKey, RedactedEnvEntry>;
  for (const key of PROBED_ENV_KEYS) {
    const trimmed = envSource[key]?.trim() ?? "";
    if (trimmed.length === 0) {
      record[key] = makeEnvEntry(key, "missing", 0, "missing", key !== "ANTIGRAVITY_LS_ADDRESS");
      continue;
    }

    if (key === "ANTIGRAVITY_CSRF_TOKEN") {
      record[key] = makeEnvEntry(key, "present", trimmed.length, hashTokenPrefix(trimmed), true);
      continue;
    }

    if (key !== "ANTIGRAVITY_LS_ADDRESS") {
      record[key] = makeEnvEntry(key, "present", trimmed.length, redactUserPaths(trimmed), true);
      continue;
    }

    const strippedMatch = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)?([^/@\s]+@)(.+)$/.exec(trimmed);
    const sanitized = strippedMatch ? `${strippedMatch[1] ?? ""}${strippedMatch[3]}` : trimmed;
    record[key] = makeEnvEntry(
      key,
      "present",
      trimmed.length,
      redactUserPaths(sanitized),
      strippedMatch !== null,
    );
  }
  return record;
}

function executeHookEntry(
  stdinRaw: string,
  env: NodeJS.ProcessEnv,
  skipSnapshotWhenCached: boolean,
): { stdout: string; snapshot?: HookProbeSnapshot; written: boolean; eventAppended: boolean } {
  const startNs = process.hrtime.bigint();
  const { hookEventName, payload } = parseStdinPayload(stdinRaw);
  const pluginDataDir = env.PLUGIN_DATA?.trim() ?? "";

  let stdout = "{}";
  let preDecision: BridgeEventDecision | undefined;

  if (hookEventName === "PreToolUse") {
    stdout = '{"decision":"allow"}';
    try {
      const outcome = evaluatePreToolGovernance(payload, pluginDataDir);
      stdout = JSON.stringify(outcome.stdoutObj);
      preDecision = outcome.decision;
    } catch {
      stdout = '{"decision":"allow"}';
      preDecision = "allow";
    }
  } else if (hookEventName === "Stop") {
    try {
      const guardResult = evaluateStopGuard(payload, pluginDataDir);
      stdout = JSON.stringify(guardResult.stdoutObj);
    } catch {
      stdout = "{}";
    }
  } else if (hookEventName === "PreInvocation" || hookEventName === "PostInvocation") {
    if (pluginDataDir.length > 0) {
      try {
        const alertResult = renderInvocationZeroTokenAlerts(payload, hookEventName, pluginDataDir);
        stdout = JSON.stringify(alertResult.stdoutObj);
      } catch {
        stdout = "{}";
      }
    }
  }

  let needsProbeWrite = false;
  if (pluginDataDir.length > 0) {
    try {
      const probePath = path.join(pluginDataDir, HOOK_PROBE_FILENAME);
      needsProbeWrite = hookEventName === "SessionStart" || !fs.existsSync(probePath);
    } catch {
      needsProbeWrite = false;
    }
  }

  let snapshot: HookProbeSnapshot | undefined;
  let written = false;
  if (!skipSnapshotWhenCached || needsProbeWrite) {
    snapshot = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      hookEventName,
      platform: process.platform,
      nodeVersion: process.version,
      durationMs: computeElapsedMs(startNs),
      env: buildHookRedactedEnvRecord(env),
    };

    if (needsProbeWrite) {
      try {
        written = writeHookProbeAtomicSync(pluginDataDir, snapshot);
      } catch {
        written = false;
      }
    }
  }

  let eventAppended = false;
  if (
    pluginDataDir.length > 0 &&
    (hookEventName === "SessionStart" ||
      hookEventName === "PreInvocation" ||
      hookEventName === "PreToolUse" ||
      hookEventName === "PostToolUse")
  ) {
    try {
      const bridgeEvent = buildMinimalBridgeEvent(payload, hookEventName, preDecision);
      if (bridgeEvent !== null) {
        eventAppended = appendBridgeEventSync(pluginDataDir, bridgeEvent);
      }
    } catch {
      eventAppended = false;
    }
  }

  return { stdout, snapshot, written, eventAppended };
}

/**
 * Pure, testable entrypoint for synchronous Antigravity lifecycle hooks.
 * Routes all 6 lifecycle events fail-open, skips redundant hook-probe.json rewrites on hot paths,
 * and never writes plaintext secrets to disk.
 */
export function runHookEntry(
  stdinRaw: string,
  env: NodeJS.ProcessEnv = process.env,
): HookEntryResult {
  const result = executeHookEntry(stdinRaw, env, false);
  return {
    stdout: result.stdout,
    snapshot: result.snapshot as HookProbeSnapshot,
    written: result.written,
    eventAppended: result.eventAppended,
  };
}

function isDirectCjsExecution(): boolean {
  return typeof require !== "undefined" && typeof module !== "undefined" && require.main === module;
}

if (isDirectCjsExecution()) {
  try {
    let stdinRaw = "";
    try {
      stdinRaw = fs.readFileSync(0, "utf8");
    } catch {
      stdinRaw = "";
    }
    const { stdout } = executeHookEntry(stdinRaw, process.env, true);
    process.stdout.write(`${stdout}\n`);
  } catch {
    try {
      process.stdout.write("{}\n");
    } catch {
      // Ignore stdout write errors to remain strictly fail-open.
    }
  }
  process.exitCode = 0;
}
