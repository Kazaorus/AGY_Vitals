import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ACTIVE_SESSION_WINDOW_MS, MAX_ACTIVE_SESSIONS } from "../../shared/index";

/**
 * Candidate conversation directory selected by the hybrid 24h + LS running window.
 */
export interface ActiveBrainSessionCandidate {
  conversationId: string;
  brainDir: string;
  latestMtimeMs: number;
  isLsRunning: boolean;
}

/**
 * Options for discovering active conversation directories under Antigravity brain root.
 */
export interface ScanActiveBrainSessionsOptions {
  brainRoot: string;
  lsRunningIds?: ReadonlySet<string>;
  nowMs?: number;
  windowMs?: number;
  maxSessions?: number;
}

/**
 * Resolves the local Antigravity brain root directory, honoring `AGY_VITALS_BRAIN_ROOT` override.
 */
export function resolveDefaultBrainRoot(env?: NodeJS.ProcessEnv): string {
  const source = env ?? process.env;
  const override = source.AGY_VITALS_BRAIN_ROOT?.trim();
  if (override) {
    return path.resolve(override);
  }
  const homeDir = source.USERPROFILE?.trim() || source.HOME?.trim() || os.homedir();
  return path.join(homeDir, ".gemini", "antigravity", "brain");
}

/**
 * Returns the strictly whitelisted `.system_generated` subpaths for a single conversation directory.
 * Never includes the session root, `.system_generated` root, or `steps/`.
 */
export function getWhitelistedWatchPaths(brainDir: string): string[] {
  const sysGenDir = path.join(brainDir, ".system_generated");
  return [
    path.join(sysGenDir, "logs", "transcript.jsonl"),
    path.join(sysGenDir, "tasks"),
    path.join(sysGenDir, "subagents"),
    path.join(sysGenDir, "messages", "undelivered"),
  ];
}

async function statMaxMtimeMs(paths: readonly string[]): Promise<number> {
  const stats = await Promise.all(
    paths.map(async (targetPath) => {
      try {
        const info = await fs.stat(targetPath);
        return info.mtimeMs;
      } catch {
        return 0;
      }
    }),
  );

  let maxMtime = 0;
  for (const mtime of stats) {
    if (mtime > maxMtime) {
      maxMtime = mtime;
    }
  }
  return maxMtime;
}

/**
 * Discovers active conversations using the D-01 hybrid window (LS running OR modified within 24h),
 * capped at `maxSessions` (default 20). Strictly avoids scanning or statting `.system_generated/steps/`.
 */
export async function scanActiveBrainSessions(
  options: ScanActiveBrainSessionsOptions,
): Promise<ActiveBrainSessionCandidate[]> {
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = options.windowMs ?? ACTIVE_SESSION_WINDOW_MS;
  const maxSessions = Math.max(0, options.maxSessions ?? MAX_ACTIVE_SESSIONS);
  const lsRunningIds = options.lsRunningIds ?? new Set<string>();

  if (maxSessions === 0) {
    return [];
  }

  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(options.brainRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));

  const candidates = await Promise.all(
    dirs.map(async (entry): Promise<ActiveBrainSessionCandidate | null> => {
      const conversationId = entry.name;
      const brainDir = path.join(options.brainRoot, conversationId);
      const isLsRunning = lsRunningIds.has(conversationId);
      const whitelistedPaths = getWhitelistedWatchPaths(brainDir);
      const latestMtimeMs = await statMaxMtimeMs(whitelistedPaths);

      const withinWindow = latestMtimeMs > 0 && nowMs - latestMtimeMs <= windowMs;
      if (!isLsRunning && !withinWindow) {
        return null;
      }

      return {
        conversationId,
        brainDir,
        latestMtimeMs,
        isLsRunning,
      };
    }),
  );

  const active = candidates.filter((item): item is ActiveBrainSessionCandidate => item !== null);

  active.sort((a, b) => {
    if (a.isLsRunning !== b.isLsRunning) {
      return a.isLsRunning ? -1 : 1;
    }
    if (b.latestMtimeMs !== a.latestMtimeMs) {
      return b.latestMtimeMs - a.latestMtimeMs;
    }
    return a.conversationId.localeCompare(b.conversationId);
  });

  return active.slice(0, maxSessions);
}
