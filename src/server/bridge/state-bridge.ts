import fs from "node:fs/promises";
import path from "node:path";
import {
  type BridgeEvent,
  DEFAULT_UI_PREFS,
  EVENTS_LOG_FILENAME,
  EVENTS_ROTATE_KEEP_LINES,
  EVENTS_ROTATE_MAX_BYTES,
  EVENTS_ROTATE_MAX_LINES,
  HEALTH_SNAP_FILENAME,
  type HealthSnapshot,
  isBridgeEvent,
  isHealthSnapshot,
  isUiPrefs,
  isWellFormedLocaleCode,
  normalizeUiPrefs,
  UI_PREFS_FILENAME,
  type UiPrefs,
  type UiPrefsPatch,
  type UiPrefsValidationError,
  validateUiPrefsPatch,
} from "../../shared/index";
import { type RenameFn, type SleepFn, writeJsonAtomic, writeTextAtomic } from "./atomic-fs";

export class UiPrefsValidationFailure extends Error {
  readonly code = "INVALID_UI_PREFS" as const;
  readonly errors: UiPrefsValidationError[];

  constructor(errors: UiPrefsValidationError[]) {
    super(errors.map((err) => err.message).join(" "));
    this.name = "UiPrefsValidationFailure";
    this.errors = errors;
  }
}

export interface StateBridgeOptions {
  dataDir: string;
  rotateMaxBytes?: number;
  rotateMaxLines?: number;
  rotateKeepLines?: number;
  maxInMemoryEvents?: number;
  renameFn?: RenameFn;
  sleepFn?: SleepFn;
}

export interface PollEventsResult {
  newEvents: BridgeEvent[];
  rotated: boolean;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function buildDefaultUiPrefs(): UiPrefs {
  return {
    schemaVersion: 1,
    updatedAt: new Date(0).toISOString(),
    ...DEFAULT_UI_PREFS,
  };
}

/**
 * Lock-free `${PLUGIN_DATA}` state bridge consumer and exclusive compactor.
 * - Incrementally consumes `events.jsonl` by byte offset without holding persistent file handles.
 * - Exclusively compacts `events.jsonl` when byte size >= 1 MB or line count >= 2,000, retaining 500 hot lines.
 * - Atomically reads/writes `health-snap.json` and `ui-prefs.json` with Windows NTFS rename retry.
 */
export class StateBridge {
  private readonly eventsPath: string;
  private readonly healthSnapPath: string;
  private readonly uiPrefsPath: string;
  private readonly rotateMaxBytes: number;
  private readonly rotateMaxLines: number;
  private readonly rotateKeepLines: number;
  private readonly maxInMemoryEvents: number;
  private readonly renameFn?: RenameFn;
  private readonly sleepFn?: SleepFn;

  private eventsByteOffset = 0;
  private remainderBytes: Buffer = Buffer.alloc(0);
  private totalObservedLines = 0;
  private recentEvents: BridgeEvent[] = [];
  private pendingRotationRetry = false;
  private pollingPromise: Promise<PollEventsResult> | null = null;

  private revisionCounter = 0;
  private revisionSeeded = false;
  private healthWriteChain: Promise<unknown> = Promise.resolve();
  private prefsWriteChain: Promise<unknown> = Promise.resolve();

  constructor(options: StateBridgeOptions) {
    this.eventsPath = path.join(options.dataDir, EVENTS_LOG_FILENAME);
    this.healthSnapPath = path.join(options.dataDir, HEALTH_SNAP_FILENAME);
    this.uiPrefsPath = path.join(options.dataDir, UI_PREFS_FILENAME);
    this.rotateMaxBytes = options.rotateMaxBytes ?? EVENTS_ROTATE_MAX_BYTES;
    this.rotateMaxLines = options.rotateMaxLines ?? EVENTS_ROTATE_MAX_LINES;
    this.rotateKeepLines = options.rotateKeepLines ?? EVENTS_ROTATE_KEEP_LINES;
    this.maxInMemoryEvents = options.maxInMemoryEvents ?? EVENTS_ROTATE_KEEP_LINES;
    this.renameFn = options.renameFn;
    this.sleepFn = options.sleepFn;
  }

  /**
   * Returns current byte offset into `events.jsonl` (useful for diagnostics and tests).
   */
  getEventsByteOffset(): number {
    return this.eventsByteOffset;
  }

  /**
   * Incrementally reads newly appended complete lines from `events.jsonl` and rotates when thresholds are met.
   * Serialized by an internal single-flight promise so concurrent callers never race rotation.
   */
  async pollEvents(): Promise<PollEventsResult> {
    if (this.pollingPromise !== null) {
      return this.pollingPromise;
    }

    this.pollingPromise = this.pollEventsInternal().finally(() => {
      this.pollingPromise = null;
    });
    return this.pollingPromise;
  }

  private async pollEventsInternal(): Promise<PollEventsResult> {
    let fileSize = 0;
    let chunk = Buffer.alloc(0);
    let readNewBytes = false;

    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(this.eventsPath, "r");
      const stat = await handle.stat();
      fileSize = stat.size;

      if (fileSize < this.eventsByteOffset) {
        this.eventsByteOffset = 0;
        this.remainderBytes = Buffer.alloc(0);
        this.totalObservedLines = 0;
        this.pendingRotationRetry = false;
      }

      if (fileSize > this.eventsByteOffset) {
        const bytesToRead = fileSize - this.eventsByteOffset;
        const buf = Buffer.allocUnsafe(bytesToRead);
        let filled = 0;
        while (filled < bytesToRead) {
          const { bytesRead } = await handle.read(
            buf,
            filled,
            bytesToRead - filled,
            this.eventsByteOffset + filled,
          );
          if (bytesRead === 0) {
            break;
          }
          filled += bytesRead;
        }
        this.eventsByteOffset += filled;
        chunk = filled === bytesToRead ? buf : buf.subarray(0, filled);
        readNewBytes = filled > 0;
      }
    } catch (error: unknown) {
      if (isEnoent(error)) {
        return { newEvents: [], rotated: false };
      }
      throw error;
    } finally {
      if (handle !== null) {
        await handle.close();
      }
    }

    const newEvents: BridgeEvent[] = [];
    if (chunk.length > 0) {
      const combined =
        this.remainderBytes.length > 0 ? Buffer.concat([this.remainderBytes, chunk]) : chunk;
      const lastNewlineIdx = combined.lastIndexOf(0x0a);

      if (lastNewlineIdx === -1) {
        this.remainderBytes = Buffer.from(combined);
      } else {
        const completeSlice = combined.subarray(0, lastNewlineIdx);
        this.remainderBytes = Buffer.from(combined.subarray(lastNewlineIdx + 1));

        const lines = completeSlice.toString("utf8").split("\n");
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) {
            continue;
          }
          this.totalObservedLines += 1;
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isBridgeEvent(parsed)) {
              newEvents.push(parsed);
              this.pushRecentEvent(parsed);
            }
          } catch {
            // Skip malformed JSONL line without blocking subsequent valid events.
          }
        }
      }
    }

    const thresholdExceeded =
      (readNewBytes &&
        (fileSize >= this.rotateMaxBytes || this.totalObservedLines >= this.rotateMaxLines)) ||
      this.pendingRotationRetry;

    let rotated = false;
    if (thresholdExceeded) {
      rotated = await this.rotateEventsFile();
    }

    return { newEvents, rotated };
  }

  private pushRecentEvent(event: BridgeEvent): void {
    if (this.maxInMemoryEvents <= 0) {
      return;
    }
    this.recentEvents.push(event);
    if (this.recentEvents.length > this.maxInMemoryEvents) {
      this.recentEvents.splice(0, this.recentEvents.length - this.maxInMemoryEvents);
    }
  }

  private async rotateEventsFile(): Promise<boolean> {
    try {
      const rawContent = await fs.readFile(this.eventsPath, "utf8");
      const validRawLines: string[] = [];
      for (const rawLine of rawContent.split("\n")) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isBridgeEvent(parsed)) {
            validRawLines.push(trimmed);
          }
        } catch {
          // Drop malformed lines during compaction.
        }
      }

      const keptLines = this.rotateKeepLines > 0 ? validRawLines.slice(-this.rotateKeepLines) : [];
      const compacted = keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";

      await writeTextAtomic(this.eventsPath, compacted, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });

      this.eventsByteOffset = Buffer.byteLength(compacted, "utf8");
      this.totalObservedLines = keptLines.length;
      this.remainderBytes = Buffer.alloc(0);
      this.pendingRotationRetry = false;
      return true;
    } catch {
      // Preserve existing file on disk and retry on the next poll cycle.
      this.pendingRotationRetry = true;
      return false;
    }
  }

  /**
   * Returns up to `limit` most recent in-memory bridge events in chronological order.
   */
  getRecentEvents(limit?: number): BridgeEvent[] {
    if (limit === undefined) {
      return [...this.recentEvents];
    }
    if (limit <= 0) {
      return [];
    }
    return this.recentEvents.slice(-limit);
  }

  /**
   * Returns in-memory bridge events matching a specific `conversationId`.
   */
  getEventsForConversation(conversationId: string): BridgeEvent[] {
    return this.recentEvents.filter((event) => event.conversationId === conversationId);
  }

  /**
   * Atomically persists `health-snap.json` with a monotonically increasing `revision`.
   */
  writeHealthSnapshot(
    snapshot: Omit<HealthSnapshot, "revision"> & { revision?: number },
  ): Promise<HealthSnapshot> {
    const task = this.healthWriteChain.then(async () => {
      if (!this.revisionSeeded) {
        const existing = await this.readHealthSnapshot();
        if (existing !== null) {
          this.revisionCounter = Math.max(this.revisionCounter, existing.revision);
        }
        this.revisionSeeded = true;
      }

      let nextRevision: number;
      if (
        snapshot.revision !== undefined &&
        Number.isFinite(snapshot.revision) &&
        snapshot.revision >= 0
      ) {
        nextRevision = snapshot.revision;
        this.revisionCounter = Math.max(this.revisionCounter, nextRevision);
      } else {
        this.revisionCounter += 1;
        nextRevision = this.revisionCounter;
      }

      const fullSnapshot: HealthSnapshot = {
        ...snapshot,
        revision: nextRevision,
      };

      await writeJsonAtomic(this.healthSnapPath, fullSnapshot, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });
      return fullSnapshot;
    });

    this.healthWriteChain = task.catch(() => undefined);
    return task;
  }

  /**
   * Reads and validates `health-snap.json`, returning `null` if missing or corrupt.
   */
  async readHealthSnapshot(): Promise<HealthSnapshot | null> {
    try {
      const raw = await fs.readFile(this.healthSnapPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return isHealthSnapshot(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Reads and normalizes `ui-prefs.json`, falling back to `DEFAULT_UI_PREFS` if missing or corrupt.
   * Normalizes legacy Phase 1-4 files and legacy `"DONE"`/`"FAILED"` filter values to `"terminal"`.
   */
  async readUiPrefs(): Promise<UiPrefs> {
    try {
      const raw = await fs.readFile(this.uiPrefsPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (isUiPrefs(parsed)) {
        return normalizeUiPrefs(parsed);
      }
      // Gracefully sanitize an unregistered well-formed persisted locale (e.g., from a
      // previously loaded 3rd-party pack) back to "auto" without discarding other settings.
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        "locale" in parsed &&
        isWellFormedLocaleCode((parsed as { locale?: unknown }).locale)
      ) {
        const sanitized: Record<string, unknown> = {
          ...(parsed as Record<string, unknown>),
          locale: "auto",
        };
        if (isUiPrefs(sanitized)) {
          return normalizeUiPrefs(sanitized);
        }
      }
      return buildDefaultUiPrefs();
    } catch {
      return buildDefaultUiPrefs();
    }
  }

  /**
   * Merges `patch` into existing UI preferences (or resets to factory defaults) after strict
   * range/invariant validation, and atomically persists `ui-prefs.json`.
   */
  writeUiPrefs(patch: UiPrefsPatch, options?: { resetToDefaults?: boolean }): Promise<UiPrefs> {
    const task = this.prefsWriteChain.then(async () => {
      let nextPrefs: UiPrefs;
      if (options?.resetToDefaults === true) {
        nextPrefs = {
          schemaVersion: 1,
          updatedAt: new Date().toISOString(),
          ...DEFAULT_UI_PREFS,
        };
      } else {
        const current = await this.readUiPrefs();
        const result = validateUiPrefsPatch(
          current,
          patch as Record<string, unknown>,
          new Date().toISOString(),
        );
        if (!result.ok) {
          throw new UiPrefsValidationFailure(result.errors);
        }
        nextPrefs = result.value;
      }

      await writeJsonAtomic(this.uiPrefsPath, nextPrefs, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });
      return nextPrefs;
    });

    this.prefsWriteChain = task.catch(() => undefined);
    return task;
  }
}
