import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  LOG_TAIL_MAX_CHUNK_BYTES,
  type LogTailRequest,
  type LogTailResponse,
  MAX_LOG_TAIL_RESPONSE_BYTES,
} from "../../shared/index";

interface LogCursor {
  offset: number;
  lastSize: number;
  lastGrowthAtMs: number;
  lastStatAtMs: number;
  recentBytesPerSec: number;
  remainderBytes: Buffer;
  decoder: StringDecoder;
}

/**
 * Result from an incremental JSONL line read.
 */
export interface IncrementalJsonlReadResult {
  lines: string[];
  truncated: boolean;
  totalBytes: number;
  mtimeMs?: number;
}

/**
 * Result from an incremental free-text log read.
 */
export interface IncrementalTextReadResult {
  text: string;
  offset: number;
  totalBytes: number;
  truncated: boolean;
}

/**
 * Result from lightweight `fs.stat` reconciliation on an active task log.
 */
export interface StatLogFileResult {
  exists: boolean;
  size: number;
  truncated: boolean;
  lastGrowthAtMs: number;
  quietDurationMs: number;
  recentBytesPerSec: number;
}

function isErrno(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

function normalizeCursorKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Verifies that `targetPath` resolves inside `rootDir` (case-insensitive on Windows).
 * Rejects null bytes, `..` traversal, and cross-drive paths.
 */
export function isPathWithinRoot(targetPath: string, rootDir: string): boolean {
  if (!targetPath || !rootDir || targetPath.includes("\0") || rootDir.includes("\0")) {
    return false;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);

  const rootCmp = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const targetCmp = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;

  const rel = path.relative(rootCmp, targetCmp);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Skips up to 3 leading UTF-8 continuation bytes (`0x80..0xBF`) so arbitrary chunk offsets
 * align cleanly to a valid UTF-8 codepoint boundary.
 */
export function alignUtf8StartOffset(buf: Buffer): number {
  let skip = 0;
  const limit = Math.min(3, buf.length);
  while (skip < limit && (buf[skip] & 0xc0) === 0x80) {
    skip += 1;
  }
  return skip;
}

/**
 * Returns the number of trailing bytes (0..3) at the end of `buf` that belong to an incomplete
 * multi-byte UTF-8 codepoint so follow-mode bursts do not split a character at chunk boundaries.
 */
export function alignUtf8EndTrim(buf: Buffer): number {
  const len = buf.length;
  if (len === 0) {
    return 0;
  }

  let idx = len - 1;
  let contCount = 0;
  while (idx > 0 && contCount < 3 && (buf[idx] & 0xc0) === 0x80) {
    idx -= 1;
    contCount += 1;
  }

  const lead = buf[idx];
  if ((lead & 0x80) === 0) {
    return 0;
  }

  let expectedBytes = 0;
  if ((lead & 0xe0) === 0xc0) {
    expectedBytes = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedBytes = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedBytes = 4;
  } else {
    return 0;
  }

  const actualBytes = len - idx;
  return actualBytes < expectedBytes ? actualBytes : 0;
}

async function readExactRange(
  handle: import("node:fs/promises").FileHandle,
  startOffset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      startOffset + totalRead,
    );
    if (bytesRead === 0) {
      break;
    }
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
}

/**
 * Stateful byte-offset log reader using `open -> fstat -> read -> close` (zero persistent handles),
 * truncation reset, and `StringDecoder('utf8')` multi-byte character safety.
 */
export class LogTailer {
  private readonly cursors = new Map<string, LogCursor>();

  private getOrCreateCursor(key: string, initialSize = 0, initialGrowthAtMs = 0): LogCursor {
    let cursor = this.cursors.get(key);
    if (!cursor) {
      cursor = {
        offset: 0,
        lastSize: initialSize,
        lastGrowthAtMs: initialGrowthAtMs,
        lastStatAtMs: Date.now(),
        recentBytesPerSec: 0,
        remainderBytes: Buffer.alloc(0),
        decoder: new StringDecoder("utf8"),
      };
      this.cursors.set(key, cursor);
    }
    return cursor;
  }

  /**
   * Incrementally reads newly appended complete lines from a JSONL file (e.g. `transcript.jsonl`),
   * buffering incomplete trailing line bytes until the next `\n`.
   */
  async readJsonlIncremental(filePath: string): Promise<IncrementalJsonlReadResult> {
    const key = normalizeCursorKey(filePath);
    let handle: import("node:fs/promises").FileHandle | undefined;
    try {
      handle = await fs.open(filePath, "r");
      const stat = await handle.stat();
      const totalBytes = stat.size;
      const cursor = this.getOrCreateCursor(key, totalBytes, stat.mtimeMs);

      let truncated = false;
      if (totalBytes < cursor.offset) {
        cursor.offset = 0;
        cursor.remainderBytes = Buffer.alloc(0);
        cursor.decoder = new StringDecoder("utf8");
        truncated = true;
      }

      if (totalBytes === cursor.offset) {
        cursor.lastSize = totalBytes;
        return { lines: [], truncated, totalBytes, mtimeMs: stat.mtimeMs };
      }

      const delta = await readExactRange(handle, cursor.offset, totalBytes - cursor.offset);
      cursor.offset += delta.length;
      cursor.lastSize = totalBytes;
      cursor.lastGrowthAtMs = Math.max(stat.mtimeMs, Date.now());

      const combined =
        cursor.remainderBytes.length > 0 ? Buffer.concat([cursor.remainderBytes, delta]) : delta;
      const lastNewlineIdx = combined.lastIndexOf(0x0a);
      if (lastNewlineIdx === -1) {
        cursor.remainderBytes = combined;
        return { lines: [], truncated, totalBytes, mtimeMs: stat.mtimeMs };
      }

      const completeBytes = combined.subarray(0, lastNewlineIdx);
      cursor.remainderBytes = Buffer.from(combined.subarray(lastNewlineIdx + 1));

      const rawText = completeBytes.toString("utf8");
      const lines = rawText.split(/\r?\n/).filter((line) => line.length > 0);
      return { lines, truncated, totalBytes, mtimeMs: stat.mtimeMs };
    } catch (error: unknown) {
      if (isErrno(error) && error.code === "ENOENT") {
        return { lines: [], truncated: false, totalBytes: 0 };
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /**
   * Incrementally reads free-form UTF-8 text using `StringDecoder('utf8')`, preserving incomplete
   * multi-byte sequences across read boundaries with zero replacement characters.
   */
  async readTextIncremental(
    filePath: string,
    maxChunkBytes = 256 * 1024,
  ): Promise<IncrementalTextReadResult> {
    const key = normalizeCursorKey(filePath);
    let handle: import("node:fs/promises").FileHandle | undefined;
    try {
      handle = await fs.open(filePath, "r");
      const stat = await handle.stat();
      const totalBytes = stat.size;
      const cursor = this.getOrCreateCursor(key, totalBytes, stat.mtimeMs);

      let truncated = false;
      if (totalBytes < cursor.offset) {
        cursor.offset = 0;
        cursor.remainderBytes = Buffer.alloc(0);
        cursor.decoder = new StringDecoder("utf8");
        truncated = true;
      }

      const available = totalBytes - cursor.offset;
      if (available <= 0) {
        cursor.lastSize = totalBytes;
        return { text: "", offset: cursor.offset, totalBytes, truncated };
      }

      const readLen = Math.min(Math.max(1, maxChunkBytes), available);
      const chunk = await readExactRange(handle, cursor.offset, readLen);
      cursor.offset += chunk.length;
      cursor.lastSize = totalBytes;
      cursor.lastGrowthAtMs = Math.max(stat.mtimeMs, Date.now());

      const text = cursor.decoder.write(chunk);
      return { text, offset: cursor.offset, totalBytes, truncated };
    } catch (error: unknown) {
      if (isErrno(error) && error.code === "ENOENT") {
        return { text: "", offset: 0, totalBytes: 0, truncated: false };
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /**
   * Lightweight `fs.stat` reconciliation returning byte size, quiet duration, and recent byte rate.
   */
  async statLogFile(filePath: string, nowMs = Date.now()): Promise<StatLogFileResult> {
    const key = normalizeCursorKey(filePath);
    let stat: import("node:fs").Stats;
    try {
      stat = await fs.stat(filePath);
    } catch (error: unknown) {
      if (isErrno(error) && error.code === "ENOENT") {
        return {
          exists: false,
          size: 0,
          truncated: false,
          lastGrowthAtMs: 0,
          quietDurationMs: 0,
          recentBytesPerSec: 0,
        };
      }
      throw error;
    }

    const existing = this.cursors.get(key);
    if (!existing) {
      this.cursors.set(key, {
        offset: 0,
        lastSize: stat.size,
        lastGrowthAtMs: stat.mtimeMs,
        lastStatAtMs: nowMs,
        recentBytesPerSec: 0,
        remainderBytes: Buffer.alloc(0),
        decoder: new StringDecoder("utf8"),
      });
      return {
        exists: true,
        size: stat.size,
        truncated: false,
        lastGrowthAtMs: stat.mtimeMs,
        quietDurationMs: Math.max(0, nowMs - stat.mtimeMs),
        recentBytesPerSec: 0,
      };
    }

    const truncated = stat.size < existing.lastSize;
    const deltaBytes = truncated ? stat.size : stat.size - existing.lastSize;
    const elapsedMs = Math.max(250, nowMs - existing.lastStatAtMs);

    if (deltaBytes > 0 || truncated) {
      existing.recentBytesPerSec = Math.round((deltaBytes / elapsedMs) * 1000);
      existing.lastGrowthAtMs = Math.max(stat.mtimeMs, nowMs);
    } else {
      if (stat.mtimeMs > existing.lastGrowthAtMs) {
        existing.lastGrowthAtMs = stat.mtimeMs;
      }
      if (nowMs - existing.lastStatAtMs >= 1000) {
        existing.recentBytesPerSec = 0;
      }
    }

    existing.lastSize = stat.size;
    existing.lastStatAtMs = nowMs;

    return {
      exists: true,
      size: stat.size,
      truncated,
      lastGrowthAtMs: existing.lastGrowthAtMs,
      quietDurationMs: Math.max(0, nowMs - existing.lastGrowthAtMs),
      recentBytesPerSec: existing.recentBytesPerSec,
    };
  }

  /**
   * Evicts cursor entries not belonging to the active session window to prevent unbounded growth.
   */
  evictExcept(activePaths: ReadonlySet<string>): void {
    const normalizedActive = new Set<string>();
    for (const p of activePaths) {
      normalizedActive.add(normalizeCursorKey(p));
    }
    for (const key of this.cursors.keys()) {
      if (!normalizedActive.has(key)) {
        this.cursors.delete(key);
      }
    }
  }
}

function buildErrorLogTailResponse(
  logPath: string,
  errorCode: string,
  errorMessage: string,
): LogTailResponse {
  return {
    ok: false,
    logPath,
    content: "",
    startOffset: 0,
    endOffset: 0,
    totalBytes: 0,
    prevOffset: 0,
    hasEarlier: false,
    truncated: false,
    chunkBytes: 0,
    errorCode,
    errorMessage,
  };
}

function enforceResponseByteBudget(
  response: LogTailResponse,
  rawSlice: Buffer,
  mode: LogTailRequest["mode"],
): LogTailResponse {
  if (Buffer.byteLength(JSON.stringify(response), "utf8") < MAX_LOG_TAIL_RESPONSE_BYTES) {
    return response;
  }

  // Binary-trim the slice if JSON escaping expanded raw bytes near the 64 KB ceiling.
  let keepBytes = Math.min(rawSlice.length, Math.floor(rawSlice.length * 0.6));
  while (keepBytes > 0) {
    let trimmedBuf: Buffer;
    let nextStart = response.startOffset;
    let nextEnd = response.endOffset;

    if (mode === "follow") {
      const headView = rawSlice.subarray(0, keepBytes);
      const trimEnd = alignUtf8EndTrim(headView);
      trimmedBuf = headView.subarray(0, headView.length - trimEnd);
      nextEnd = nextStart + trimmedBuf.length;
    } else {
      const cut = rawSlice.length - keepBytes;
      const tailView = rawSlice.subarray(cut);
      const skip = alignUtf8StartOffset(tailView);
      trimmedBuf = tailView.subarray(skip);
      nextStart = response.endOffset - trimmedBuf.length;
    }

    const candidate: LogTailResponse = {
      ...response,
      content: trimmedBuf.toString("utf8"),
      startOffset: nextStart,
      endOffset: nextEnd,
      prevOffset: nextStart,
      hasEarlier: nextStart > 0,
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") < MAX_LOG_TAIL_RESPONSE_BYTES) {
      return candidate;
    }
    keepBytes = Math.floor(keepBytes * 0.7);
  }

  return {
    ...response,
    content: "",
    endOffset: response.startOffset,
  };
}

/**
 * Reads a bounded `< 64 KB` log window (`tail`, `earlier`, or `follow`) within `brainRoot`,
 * aligning UTF-8 codepoint boundaries and immediately closing the file handle.
 */
export async function readLogTailWindow(options: {
  brainRoot: string;
  request: LogTailRequest;
}): Promise<LogTailResponse> {
  const { brainRoot, request } = options;

  if (!isPathWithinRoot(request.logPath, brainRoot)) {
    return buildErrorLogTailResponse(
      request.logPath,
      "PATH_OUTSIDE_BRAIN_ROOT",
      "Requested log path is outside the allowed brain root directory",
    );
  }

  const resolvedTarget = path.resolve(request.logPath);
  const resolvedRoot = path.resolve(brainRoot);

  // Also enforce realpath containment when paths exist on disk to prevent symlink escapes.
  try {
    const [realRoot, realTarget] = await Promise.all([
      fs.realpath(resolvedRoot),
      fs.realpath(resolvedTarget),
    ]);
    if (!isPathWithinRoot(realTarget, realRoot)) {
      return buildErrorLogTailResponse(
        request.logPath,
        "PATH_OUTSIDE_BRAIN_ROOT",
        "Resolved log path escapes the allowed brain root directory",
      );
    }
  } catch (error: unknown) {
    if (isErrno(error) && error.code === "ENOENT") {
      return buildErrorLogTailResponse(
        request.logPath,
        "FILE_NOT_FOUND",
        "Requested log file does not exist",
      );
    }
    return buildErrorLogTailResponse(
      request.logPath,
      "READ_ERROR",
      "Unable to resolve target log path",
    );
  }

  const requestedChunk = request.chunkBytes ?? LOG_TAIL_DEFAULT_CHUNK_BYTES;
  const chunkBytes = Math.min(Math.max(Math.floor(requestedChunk), 1024), LOG_TAIL_MAX_CHUNK_BYTES);

  let handle: import("node:fs/promises").FileHandle | undefined;
  try {
    handle = await fs.open(resolvedTarget, "r");
    const stat = await handle.stat();
    const totalBytes = stat.size;

    let startOffset = 0;
    let endOffset = totalBytes;
    let truncated = false;

    if (request.mode === "tail") {
      endOffset = totalBytes;
      startOffset = Math.max(0, totalBytes - chunkBytes);
    } else if (request.mode === "earlier") {
      const cursor = Math.max(
        0,
        Math.min(totalBytes, Math.floor(request.cursorOffset ?? totalBytes)),
      );
      endOffset = cursor;
      startOffset = Math.max(0, cursor - chunkBytes);
    } else {
      const cursor = Math.max(0, Math.floor(request.cursorOffset ?? 0));
      if (cursor > totalBytes) {
        truncated = true;
        endOffset = totalBytes;
        startOffset = Math.max(0, totalBytes - chunkBytes);
      } else {
        startOffset = cursor;
        endOffset = Math.min(totalBytes, cursor + chunkBytes);
      }
    }

    const rawBuf = await readExactRange(handle, startOffset, endOffset - startOffset);
    let alignedBuf = rawBuf;
    if (startOffset > 0 && rawBuf.length > 0) {
      const skip = alignUtf8StartOffset(rawBuf);
      if (skip > 0) {
        startOffset += skip;
        alignedBuf = rawBuf.subarray(skip);
      }
    }

    if (request.mode === "follow" && endOffset < totalBytes && alignedBuf.length > 0) {
      const trimEnd = alignUtf8EndTrim(alignedBuf);
      if (trimEnd > 0) {
        endOffset -= trimEnd;
        alignedBuf = alignedBuf.subarray(0, alignedBuf.length - trimEnd);
      }
    }

    const response: LogTailResponse = {
      ok: true,
      logPath: request.logPath,
      content: alignedBuf.toString("utf8"),
      startOffset,
      endOffset,
      totalBytes,
      prevOffset: startOffset,
      hasEarlier: startOffset > 0,
      truncated,
      chunkBytes,
    };

    return enforceResponseByteBudget(response, alignedBuf, request.mode);
  } catch (error: unknown) {
    const code = isErrno(error) && error.code === "ENOENT" ? "FILE_NOT_FOUND" : "READ_ERROR";
    return buildErrorLogTailResponse(
      request.logPath,
      code,
      code === "FILE_NOT_FOUND" ? "Requested log file does not exist" : "Failed to read log file",
    );
  } finally {
    await handle?.close();
  }
}
