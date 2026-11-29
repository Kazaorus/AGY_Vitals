import fs from "node:fs/promises";
import path from "node:path";
import {
  HOOK_PROBE_FILENAME,
  type HookProbeSnapshot,
  isHookProbeSnapshot,
  redactUserPaths,
  sanitizeReportForExport,
} from "../../shared/index";

/**
 * Discriminated result of reading `${PLUGIN_DATA}/hook-probe.json` fail-softly.
 */
export type HookProbeReadResult =
  | {
      status: "synced";
      probe: HookProbeSnapshot;
    }
  | {
      status: "pending";
      probe: null;
    }
  | {
      status: "corrupt";
      probe: null;
      error: string;
    };

function isNodeErrno(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

/**
 * Reads and validates `${PLUGIN_DATA}/hook-probe.json`, degrading cleanly on missing or malformed data.
 */
export async function readHookProbeSnapshot(dataDir: string): Promise<HookProbeReadResult> {
  const filePath = path.join(dataDir, HOOK_PROBE_FILENAME);

  let rawContent: string;
  try {
    rawContent = await fs.readFile(filePath, "utf8");
  } catch (error: unknown) {
    if (isNodeErrno(error) && error.code === "ENOENT") {
      return { status: "pending", probe: null };
    }
    const code = isNodeErrno(error) && error.code ? error.code : "READ_ERROR";
    return {
      status: "corrupt",
      probe: null,
      error: redactUserPaths(`Failed to read hook probe snapshot (${code})`),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return {
      status: "corrupt",
      probe: null,
      error: "Invalid JSON in hook probe snapshot",
    };
  }

  if (!isHookProbeSnapshot(parsed)) {
    return {
      status: "corrupt",
      probe: null,
      error: "Hook probe snapshot failed schema validation",
    };
  }

  return {
    status: "synced",
    probe: sanitizeReportForExport(parsed),
  };
}
