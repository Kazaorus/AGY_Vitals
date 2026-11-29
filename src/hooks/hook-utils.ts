import fs from "node:fs";
import path from "node:path";

const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_RENAME_RETRIES = 3;
const RETRY_DELAY_MS = 10;
let retrySleepArray: Int32Array | null = null;

function sleepSync(delayMs: number): void {
  if (retrySleepArray === null) {
    retrySleepArray = new Int32Array(new SharedArrayBuffer(4));
  }
  Atomics.wait(retrySleepArray, 0, 0, delayMs);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readNestedRecord(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (obj === null) {
    return null;
  }
  for (const key of keys) {
    const value = obj[key];
    if (isPlainRecord(value)) {
      return value;
    }
  }
  return null;
}

export function readNonEmptyString(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (obj === null) {
    return undefined;
  }
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function isRetryableRenameError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && RETRYABLE_RENAME_ERRORS.has(code);
}

export function readVersionedStateDoc(
  filePath: string,
  validateEntries: (entries: Record<string, unknown>) => boolean,
): { schemaVersion: 1; updatedAt: string; entries: Record<string, unknown> } | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      !isPlainRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.updatedAt !== "string" ||
      parsed.updatedAt.length === 0 ||
      !isPlainRecord(parsed.entries) ||
      !validateEntries(parsed.entries)
    ) {
      return null;
    }
    return {
      schemaVersion: 1,
      updatedAt: parsed.updatedAt,
      entries: parsed.entries,
    };
  } catch {
    return null;
  }
}

export function pruneBoundedEntries<T>(
  entries: Record<string, T>,
  maxEntries: number,
  getTs: (entry: T) => number,
  isAlive: (entry: T) => boolean,
): Record<string, T> {
  const active = Object.entries(entries).filter(([, entry]) => isAlive(entry));
  if (active.length > maxEntries) {
    active.sort(([, a], [, b]) => getTs(a) - getTs(b));
  }
  const bounded = active.length > maxEntries ? active.slice(active.length - maxEntries) : active;
  const out: Record<string, T> = {};
  for (const [k, v] of bounded) {
    out[k] = v;
  }
  return out;
}

export function writeJsonAtomicSync(filePath: string, payload: unknown): boolean {
  const targetPath = filePath.trim();
  if (targetPath.length === 0) {
    return false;
  }

  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath, path.extname(targetPath)) || "state";
  const nonce = Math.random().toString(16).slice(2, 8);
  const tempPath = path.join(dir, `${base}.${process.pid}.${Date.now()}.${nonce}.tmp`);

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(payload), "utf8");

    for (let attempt = 0; attempt <= MAX_RENAME_RETRIES; attempt += 1) {
      try {
        fs.renameSync(tempPath, targetPath);
        return true;
      } catch (error) {
        if (attempt < MAX_RENAME_RETRIES && isRetryableRenameError(error)) {
          sleepSync(RETRY_DELAY_MS);
          continue;
        }
        throw error;
      }
    }
    return false;
  } catch {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors to remain strictly fail-open.
    }
    return false;
  }
}
