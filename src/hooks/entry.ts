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
import { fs, isPlainRecord, path, trimNonEmpty } from "./hook-utils";
import { evaluatePreToolGovernance } from "./pre-tool-governance";
import { writeHookProbeAtomicSync } from "./probe-writer";
import { evaluateStopGuard } from "./stop-guard";

export interface HookEntryResult {
  stdout: string;
  snapshot: HookProbeSnapshot;
  written: boolean;
  eventAppended?: boolean;
}

function parseStdinPayload(stdinRaw: string): {
  hookEventName: string;
  payload: Record<string, unknown> | null;
} {
  try {
    const trimmed = stdinRaw.trim();
    const parsed: unknown = trimmed ? JSON.parse(trimmed) : null;
    if (isPlainRecord(parsed)) {
      return {
        hookEventName: trimNonEmpty(parsed.hookEventName) ?? "Unknown",
        payload: parsed,
      };
    }
  } catch {
    // Fail-open on malformed JSON stdin.
  }
  return { hookEventName: "Unknown", payload: null };
}

function computeElapsedMs(startNs: bigint): number {
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  return Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Number(elapsedMs.toFixed(3)) : 0;
}

function hashTokenPrefix(token: string): string {
  try {
    const cryptoMod = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");
    return `sha256:${cryptoMod.createHash("sha256").update(token).digest("hex").slice(0, 8)}`;
  } catch {
    return "sha256:00000000";
  }
}

function buildHookRedactedEnvRecord(
  envSource: NodeJS.ProcessEnv,
): Record<ProbedEnvKey, RedactedEnvEntry> {
  const record = {} as Record<ProbedEnvKey, RedactedEnvEntry>;
  for (const key of PROBED_ENV_KEYS) {
    const trimmed = envSource[key]?.trim() ?? "";
    let status: "present" | "missing" = "present";
    let preview = "";
    let redacted = true;

    if (!trimmed) {
      status = "missing";
      preview = "missing";
      redacted = key !== "ANTIGRAVITY_LS_ADDRESS";
    } else if (key === "ANTIGRAVITY_CSRF_TOKEN") {
      preview = hashTokenPrefix(trimmed);
    } else if (key !== "ANTIGRAVITY_LS_ADDRESS") {
      preview = redactUserPaths(trimmed);
    } else {
      const m = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)?([^/@\s]+@)(.+)$/.exec(trimmed);
      preview = redactUserPaths(m ? `${m[1] ?? ""}${m[3]}` : trimmed);
      redacted = m !== null;
    }

    record[key] = { key, status, length: trimmed.length, preview, redacted };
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
  let preMatchedRuleId: string | undefined;

  if (hookEventName === "PreToolUse") {
    stdout = '{"decision":"allow"}';
    try {
      const outcome = evaluatePreToolGovernance(payload, pluginDataDir);
      stdout = JSON.stringify(outcome.stdoutObj);
      preDecision = outcome.decision;
      preMatchedRuleId = outcome.matchedRule;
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
  if (pluginDataDir.length > 0) {
    try {
      const bridgeEvent = buildMinimalBridgeEvent(
        payload,
        hookEventName,
        preDecision,
        preMatchedRuleId,
      );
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
  return executeHookEntry(stdinRaw, env, false) as HookEntryResult;
}

if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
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
