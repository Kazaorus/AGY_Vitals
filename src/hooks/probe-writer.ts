import path from "node:path";
import { HOOK_PROBE_FILENAME } from "../shared/constants";
import type { HookProbeSnapshot } from "../shared/types";
import { writeJsonAtomicSync } from "./hook-utils";

/**
 * Atomically writes the redacted hook probe snapshot to `${dataDir}/hook-probe.json`.
 * Retries transient Windows NTFS lock errors (`EPERM`/`EBUSY`/`EACCES`) and fails open.
 */
export function writeHookProbeAtomicSync(dataDir: string, snapshot: HookProbeSnapshot): boolean {
  const trimmedDir = dataDir.trim();
  if (trimmedDir.length === 0) {
    return false;
  }
  return writeJsonAtomicSync(path.join(trimmedDir, HOOK_PROBE_FILENAME), snapshot);
}
