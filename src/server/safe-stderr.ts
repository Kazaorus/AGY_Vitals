/**
 * Broken-pipe-safe stderr logging helpers for the AGY Vitals stdio MCP server.
 * Prevents recursive `EPIPE -> uncaughtException -> logStderr` CPU spin loops
 * when the host closes stdio pipes during shutdown.
 */

export interface WritableLike {
  write: (chunk: string) => boolean;
  destroyed?: boolean;
  writable?: boolean;
  writableEnded?: boolean;
  writableFinished?: boolean;
}

const BROKEN_PIPE_CODES = new Set(["EPIPE", "ERR_STREAM_DESTROYED", "EOF", "ECONNRESET"]);

let stderrBroken = false;

/**
 * Returns true if `error` (or any object in its `.cause` chain) represents a closed/broken stdio pipe.
 */
export function isBrokenPipeError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current !== null && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string" && BROKEN_PIPE_CODES.has(record.code)) {
      return true;
    }
    current = record.cause;
  }

  return false;
}

/**
 * Marks stderr as permanently broken for the remainder of the process lifetime.
 */
export function markStderrBroken(): void {
  stderrBroken = true;
}

/**
 * Returns whether stderr has already been marked broken.
 */
export function isStderrBroken(): boolean {
  return stderrBroken;
}

/**
 * Resets the module-level broken-pipe guard (intended exclusively for unit tests).
 */
export function resetStderrGuardForTests(): void {
  stderrBroken = false;
}

/**
 * Writes `text` to `stream` (default `process.stderr`) only if the stream is writable
 * and has not been marked broken. Synchronous broken-pipe throws are swallowed cleanly.
 */
export function safeWriteStderr(text: string, stream: WritableLike = process.stderr): boolean {
  if (stderrBroken) {
    return false;
  }
  if (
    !stream ||
    typeof stream.write !== "function" ||
    stream.destroyed === true ||
    stream.writable === false ||
    stream.writableEnded === true ||
    stream.writableFinished === true
  ) {
    return false;
  }

  try {
    stream.write(text);
    return true;
  } catch (error: unknown) {
    if (isBrokenPipeError(error)) {
      stderrBroken = true;
    }
    return false;
  }
}

/**
 * Formats and safely logs an `[agy-vitals]` diagnostic line to `stream` (default `process.stderr`).
 */
export function safeLogStderr(
  message: string,
  error?: unknown,
  stream: WritableLike = process.stderr,
): boolean {
  const detail =
    error instanceof Error
      ? `${error.message}${error.stack ? `\n${error.stack}` : ""}`
      : error !== undefined
        ? String(error)
        : "";
  const line =
    detail.length > 0 ? `[agy-vitals] ${message}: ${detail}\n` : `[agy-vitals] ${message}\n`;
  return safeWriteStderr(line, stream);
}
