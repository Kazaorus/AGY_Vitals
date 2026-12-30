import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ACTIVE_SESSION_WINDOW_MS,
  MAX_ACTIVE_SESSIONS,
  type SessionCatalogEntry,
} from "../../shared/index";
import { parseAnnotationTitle } from "./transcript-parser";

const DEFAULT_SESSION_CATALOG_LIMIT = 50;

/**
 * Candidate conversation directory selected by the hybrid 24h + LS running + pinned window.
 */
export interface ActiveBrainSessionCandidate {
  conversationId: string;
  brainDir: string;
  latestMtimeMs: number;
  isLsRunning: boolean;
  isPinned?: boolean;
}

/**
 * Options for discovering active conversation directories under Antigravity brain root.
 */
export interface ScanActiveBrainSessionsOptions {
  brainRoot: string;
  lsRunningIds?: ReadonlySet<string>;
  pinnedIds?: ReadonlySet<string>;
  nowMs?: number;
  windowMs?: number;
  maxSessions?: number;
}

/**
 * Options for building a lightweight recent-session catalog for on-demand Session pane switching.
 */
export interface ScanSessionCatalogOptions {
  brainRoot: string;
  activeSessionIds?: ReadonlySet<string>;
  excludeSubagentIds?: ReadonlySet<string>;
  maxEntries?: number;
}

/**
 * Resolves the local Antigravity brain root directory, honoring `AGY_VITALS_BRAIN_ROOT` override
 * and deriving `<app_data_dir>/brain` when `dataDir` resides under a host `plugin_data/` directory.
 */
export function resolveDefaultBrainRoot(env?: NodeJS.ProcessEnv, dataDir?: string): string {
  const source = env ?? process.env;
  const override = source.AGY_VITALS_BRAIN_ROOT?.trim();
  if (override) {
    return path.resolve(override);
  }
  const trimmedDataDir = dataDir?.trim();
  if (trimmedDataDir) {
    const resolvedDataDir = path.resolve(trimmedDataDir);
    if (path.basename(path.dirname(resolvedDataDir)).toLowerCase() === "plugin_data") {
      return path.resolve(resolvedDataDir, "..", "..", "brain");
    }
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
  const pinnedIds = options.pinnedIds ?? new Set<string>();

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
      const isPinned = pinnedIds.has(conversationId);
      const whitelistedPaths = getWhitelistedWatchPaths(brainDir);
      const latestMtimeMs = await statMaxMtimeMs(whitelistedPaths);

      const withinWindow = latestMtimeMs > 0 && nowMs - latestMtimeMs <= windowMs;
      if (!isLsRunning && !isPinned && !withinWindow) {
        return null;
      }

      return {
        conversationId,
        brainDir,
        latestMtimeMs,
        isLsRunning,
        ...(isPinned ? { isPinned: true } : {}),
      };
    }),
  );

  const active = candidates.filter((item): item is ActiveBrainSessionCandidate => item !== null);

  active.sort((a, b) => {
    const aPinned = a.isPinned === true;
    const bPinned = b.isPinned === true;
    if (aPinned !== bPinned) {
      return aPinned ? -1 : 1;
    }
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

/**
 * Builds a lightweight catalog of recent root conversations (including sessions older than 24h)
 * using only whitelisted stats and small `.pbtxt` annotation titles so users can load older
 * conversations on demand without watching or parsing every historical transcript.
 */
export async function scanSessionCatalog(
  options: ScanSessionCatalogOptions,
): Promise<SessionCatalogEntry[]> {
  const maxEntries = Math.max(0, options.maxEntries ?? DEFAULT_SESSION_CATALOG_LIMIT);
  if (maxEntries === 0) {
    return [];
  }

  const activeSessionIds = options.activeSessionIds ?? new Set<string>();
  const excludeSubagentIds = options.excludeSubagentIds ?? new Set<string>();

  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(options.brainRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs = entries.filter(
    (entry) =>
      entry.isDirectory() && !entry.name.startsWith(".") && !excludeSubagentIds.has(entry.name),
  );
  const annotationsDir = path.join(path.dirname(path.resolve(options.brainRoot)), "annotations");

  const scanned = await Promise.all(
    dirs.map(async (entry) => {
      const conversationId = entry.name;
      const inActiveWindow = activeSessionIds.has(conversationId);
      const annotationPath = path.join(annotationsDir, `${conversationId}.pbtxt`);

      let annotationRaw: string | undefined;
      let annotationMtimeMs = 0;
      try {
        const [raw, info] = await Promise.all([
          fs.readFile(annotationPath, "utf8"),
          fs.stat(annotationPath),
        ]);
        annotationRaw = raw;
        annotationMtimeMs = info.mtimeMs;
      } catch {
        // Subagents generally have no annotation file; keep only active root sessions if absent.
      }

      if (annotationRaw === undefined && !inActiveWindow) {
        return null;
      }

      const brainDir = path.join(options.brainRoot, conversationId);
      const whitelistedMtimeMs = await statMaxMtimeMs(getWhitelistedWatchPaths(brainDir));
      const latestMtimeMs = Math.max(whitelistedMtimeMs, annotationMtimeMs);
      if (latestMtimeMs <= 0 && !inActiveWindow) {
        return null;
      }

      const title = annotationRaw ? parseAnnotationTitle(annotationRaw) : undefined;
      return {
        latestMtimeMs,
        entry: {
          conversationId,
          ...(title !== undefined ? { title } : {}),
          lastActivityAt: new Date(latestMtimeMs || Date.now()).toISOString(),
          inActiveWindow,
        } satisfies SessionCatalogEntry,
      };
    }),
  );

  const valid = scanned.filter((item): item is NonNullable<typeof item> => item !== null);
  valid.sort((a, b) => {
    if (b.latestMtimeMs !== a.latestMtimeMs) {
      return b.latestMtimeMs - a.latestMtimeMs;
    }
    return a.entry.conversationId.localeCompare(b.entry.conversationId);
  });

  return valid.slice(0, maxEntries).map((item) => item.entry);
}
