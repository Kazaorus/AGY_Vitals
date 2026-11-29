import fs from "node:fs/promises";
import path from "node:path";

const NTFS_RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 20;

export type RenameFn = (oldPath: string, newPath: string) => Promise<void>;
export type SleepFn = (ms: number) => Promise<void>;

export interface NtfsRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  renameFn?: RenameFn;
  sleepFn?: SleepFn;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Returns true when an error has a Windows NTFS transient lock errno code (`EPERM`, `EBUSY`, `EACCES`).
 */
export function isNtfsRetryableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && NTFS_RETRYABLE_CODES.has(code);
}

/**
 * Atomically renames `tempPath` to `targetPath` with exponential backoff on transient Windows NTFS lock errors.
 */
export async function renameWithNtfsRetry(
  tempPath: string,
  targetPath: string,
  options: NtfsRetryOptions = {},
): Promise<void> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const renameFn = options.renameFn ?? ((src, dst) => fs.rename(src, dst));
  const sleepFn = options.sleepFn ?? defaultSleep;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await renameFn(tempPath, targetPath);
      return;
    } catch (error: unknown) {
      if (attempt < maxRetries && isNtfsRetryableError(error)) {
        const delayMs = baseDelayMs * 2 ** attempt;
        await sleepFn(delayMs);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Writes UTF-8 text via a same-directory temporary file and NTFS-retried atomic rename.
 * Cleans up the temporary file on any failure before rethrowing.
 */
export async function writeTextAtomic(
  targetPath: string,
  content: string,
  options: NtfsRetryOptions = {},
): Promise<void> {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const nonce = Math.random().toString(16).slice(2, 10);
  const tempPath = path.join(dir, `${base}.${process.pid}.${Date.now()}.${nonce}.tmp`);

  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.writeFile(tempPath, content, "utf8");
    await renameWithNtfsRetry(tempPath, targetPath, options);
  } catch (error: unknown) {
    try {
      await fs.rm(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup; preserve original failure.
    }
    throw error;
  }
}

/**
 * Serializes data as JSON and writes it atomically to `targetPath`.
 */
export async function writeJsonAtomic(
  targetPath: string,
  data: unknown,
  options: NtfsRetryOptions = {},
): Promise<void> {
  await writeTextAtomic(targetPath, JSON.stringify(data), options);
}
