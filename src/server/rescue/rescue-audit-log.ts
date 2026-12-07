import fs from "node:fs/promises";
import path from "node:path";
import {
  RESCUE_AUDIT_FILENAME,
  RESCUE_AUDIT_ROTATE_KEEP_LINES,
  RESCUE_AUDIT_ROTATE_MAX_BYTES,
  RESCUE_AUDIT_ROTATE_MAX_LINES,
  type RescueAuditEntry,
  redactLogForCopy,
} from "../../shared/index";
import { type RenameFn, type SleepFn, writeTextAtomic } from "../bridge/atomic-fs";
import { safeLogStderr } from "../safe-stderr";

export interface RescueAuditLogOptions {
  dataDir: string;
  rotateMaxBytes?: number;
  rotateMaxLines?: number;
  rotateKeepLines?: number;
  renameFn?: RenameFn;
  sleepFn?: SleepFn;
}

function redactAuditEntry(entry: RescueAuditEntry): RescueAuditEntry {
  return {
    ...entry,
    taskKey: redactLogForCopy(entry.taskKey),
    ...(entry.commandPreviewRedacted !== undefined
      ? { commandPreviewRedacted: redactLogForCopy(entry.commandPreviewRedacted) }
      : {}),
    pidResults: entry.pidResults.map((item) => ({
      ...item,
      ...(item.detail !== undefined ? { detail: redactLogForCopy(item.detail) } : {}),
    })),
  };
}

/**
 * Serialized, redacted JSONL audit writer for `${PLUGIN_DATA}/rescue-audit.jsonl`
 * with bounded size/line rotation via `writeTextAtomic`.
 */
export class RescueAuditLog {
  private readonly filePath: string;
  private readonly rotateMaxBytes: number;
  private readonly rotateMaxLines: number;
  private readonly rotateKeepLines: number;
  private readonly renameFn?: RenameFn;
  private readonly sleepFn?: SleepFn;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: RescueAuditLogOptions) {
    this.filePath = path.join(options.dataDir, RESCUE_AUDIT_FILENAME);
    this.rotateMaxBytes = options.rotateMaxBytes ?? RESCUE_AUDIT_ROTATE_MAX_BYTES;
    this.rotateMaxLines = options.rotateMaxLines ?? RESCUE_AUDIT_ROTATE_MAX_LINES;
    this.rotateKeepLines = options.rotateKeepLines ?? RESCUE_AUDIT_ROTATE_KEEP_LINES;
    this.renameFn = options.renameFn;
    this.sleepFn = options.sleepFn;
  }

  getFilePath(): string {
    return this.filePath;
  }

  /**
   * Appends a single redacted audit record and rotates the JSONL file atomically
   * when byte size or line count exceeds configured limits.
   */
  append(entry: RescueAuditEntry): Promise<boolean> {
    const task = this.writeChain.then(async () => {
      try {
        const sanitized = redactAuditEntry(entry);
        const line = `${JSON.stringify(sanitized)}\n`;
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        await fs.appendFile(this.filePath, line, "utf8");
        await this.rotateIfNeeded();
        return true;
      } catch (error: unknown) {
        safeLogStderr("RescueAuditLog write warning", String(error));
        return false;
      }
    });

    this.writeChain = task.catch(() => undefined);
    return task;
  }

  private async rotateIfNeeded(): Promise<void> {
    const stat = await fs.stat(this.filePath);
    let raw: string | undefined;
    let lines: string[] | undefined;

    let shouldRotate = stat.size >= this.rotateMaxBytes;
    if (!shouldRotate) {
      raw = await fs.readFile(this.filePath, "utf8");
      lines = raw.split("\n").filter((line) => line.trim().length > 0);
      shouldRotate = lines.length >= this.rotateMaxLines;
    }

    if (!shouldRotate) {
      return;
    }

    if (raw === undefined) {
      raw = await fs.readFile(this.filePath, "utf8");
    }
    if (lines === undefined) {
      lines = raw.split("\n").filter((line) => line.trim().length > 0);
    }

    const kept = this.rotateKeepLines > 0 ? lines.slice(-this.rotateKeepLines) : [];
    const compacted = kept.length > 0 ? `${kept.join("\n")}\n` : "";
    await writeTextAtomic(this.filePath, compacted, {
      renameFn: this.renameFn,
      sleepFn: this.sleepFn,
    });
  }
}
