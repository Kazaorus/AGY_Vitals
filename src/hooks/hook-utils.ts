const fs = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const path = process.getBuiltinModule("node:path") as typeof import("node:path");

export { fs, path };

let retrySleepArray: Int32Array | null = null;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonNegNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function trimNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function readObj(
  objs: readonly (Record<string, unknown> | null)[],
  keys: readonly string[],
): Record<string, unknown> | null {
  for (const obj of objs) {
    if (!obj) {
      continue;
    }
    for (const key of keys) {
      const value = obj[key];
      if (isPlainRecord(value)) {
        return value;
      }
    }
  }
  return null;
}

export function readStr(
  objs: readonly (Record<string, unknown> | null)[],
  keys: readonly string[],
): string | undefined {
  for (const obj of objs) {
    if (!obj) {
      continue;
    }
    for (const key of keys) {
      const trimmed = trimNonEmpty(obj[key]);
      if (trimmed !== undefined) {
        return trimmed;
      }
    }
  }
  return undefined;
}

export function readBool(
  objs: readonly (Record<string, unknown> | null)[],
  keys: readonly string[],
): boolean | undefined {
  for (const obj of objs) {
    if (!obj) {
      continue;
    }
    for (const key of keys) {
      const val = obj[key];
      if (typeof val === "boolean") {
        return val;
      }
      if (typeof val === "string") {
        const lower = val.trim().toLowerCase();
        if (lower === "true") {
          return true;
        }
        if (lower === "false") {
          return false;
        }
      }
    }
  }
  return undefined;
}

export function readNum(
  objs: readonly (Record<string, unknown> | null)[],
  keys: readonly string[],
  integerOnly?: boolean,
  allowNumericString?: boolean,
): number | undefined {
  for (const obj of objs) {
    if (!obj) {
      continue;
    }
    for (const key of keys) {
      const val = obj[key];
      const parsed =
        typeof val === "number"
          ? val
          : allowNumericString && typeof val === "string" && val.trim().length > 0
            ? Number(val.trim())
            : Number.NaN;
      if (Number.isFinite(parsed) && (integerOnly ? Number.isInteger(parsed) : parsed >= 0)) {
        return parsed;
      }
    }
  }
  return undefined;
}

export function readNestedRecord(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): Record<string, unknown> | null {
  return readObj([obj], keys);
}

export function readNonEmptyString(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  return readStr([obj], keys);
}

/**
 * Safely reads and parses a JSON file synchronously with optional max-byte guard.
 * Short-circuits on missing files via `fs.existsSync` and fails open to `null`.
 */
export function readJsonSync(filePath: string, maxBytes?: number): unknown {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    if (maxBytes !== undefined && fs.statSync(filePath).size > maxBytes) {
      return null;
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  } catch {
    return null;
  }
}

export function readVersionedStateDoc(
  pluginDataDir: string,
  filename: string,
  validateEntries: (entries: Record<string, unknown>) => boolean,
): { schemaVersion: 1; updatedAt: string; entries: Record<string, unknown> } {
  const dir = pluginDataDir.trim();
  const parsed = dir ? readJsonSync(path.join(dir, filename)) : null;
  if (
    !isPlainRecord(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.updatedAt !== "string" ||
    parsed.updatedAt.length === 0 ||
    !isPlainRecord(parsed.entries) ||
    !validateEntries(parsed.entries)
  ) {
    return {
      schemaVersion: 1,
      updatedAt: new Date(0).toISOString(),
      entries: {},
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    entries: parsed.entries,
  };
}

/**
 * Prunes entries to `maxEntries` and atomically writes a v1 state document to `${pluginDataDir}/${filename}`.
 */
export function writeVersionedStateDoc<T>(
  pluginDataDir: string,
  filename: string,
  entries: Record<string, T>,
  maxEntries: number,
  getTs: (entry: T) => number,
  isAlive: (entry: T) => boolean,
  nowMs = Date.now(),
): boolean {
  const trimmedDir = pluginDataDir.trim();
  if (trimmedDir.length === 0) {
    return false;
  }
  return writeJsonAtomicSync(path.join(trimmedDir, filename), {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    entries: pruneBoundedEntries(entries, maxEntries, getTs, isAlive),
  });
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

  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(payload), "utf8");

    for (let attempt = 0; attempt <= 3; attempt += 1) {
      try {
        fs.renameSync(tempPath, targetPath);
        return true;
      } catch (error) {
        const code =
          typeof error === "object" && error !== null
            ? (error as { code?: unknown }).code
            : undefined;
        if (attempt < 3 && typeof code === "string" && /^(EPERM|EBUSY|EACCES)$/.test(code)) {
          retrySleepArray ??= new Int32Array(new SharedArrayBuffer(4));
          Atomics.wait(retrySleepArray, 0, 0, 10);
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
