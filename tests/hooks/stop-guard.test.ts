import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateStopGuard } from "../../src/hooks/stop-guard";
import {
  isStopGuardState,
  STOP_GUARD_DEDUPE_TTL_MS,
  STOP_GUARD_MAX_ENTRIES,
  STOP_GUARD_STATE_FILENAME,
} from "../../src/shared/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("evaluateStopGuard 4-guard priority order and never-continue invariant", () => {
  it("enforces strict 1 -> 2 -> 3 -> 4 guard precedence and always emits empty stdoutObj", () => {
    const dataDir = makeTempDir("agy-vitals-stop-priority-");
    const nowMs = 1_764_300_000_000;

    // Guard 1 overrides Guard 2 (ERROR) and Guard 3 (fullyIdle: false).
    const g1 = evaluateStopGuard(
      {
        continuationActive: true,
        terminationReason: "ERROR",
        fullyIdle: false,
        conversationId: "conv-1",
        executionNum: 1,
      },
      dataDir,
      nowMs,
    );
    expect(g1.allowedToProceed).toBe(false);
    expect(g1.guardTriggered).toBe("continuation_active");
    expect(g1.stdoutObj).toEqual({});
    expect("decision" in g1.stdoutObj).toBe(false);

    // Guard 2 overrides Guard 3 (fullyIdle: false) for USER_CANCELED / ERROR / MAX_INVOCATIONS / missing.
    for (const badReason of [
      "USER_CANCELED",
      "EXECUTOR_TERMINATION_REASON_USER_CANCELED",
      "ERROR",
      "MAX_INVOCATIONS",
      undefined,
    ]) {
      const g2 = evaluateStopGuard(
        {
          continuationActive: false,
          terminationReason: badReason,
          fullyIdle: false,
          conversationId: "conv-1",
          executionNum: 1,
        },
        dataDir,
        nowMs,
      );
      expect(g2.allowedToProceed).toBe(false);
      expect(g2.guardTriggered).toBe("non_idle_termination");
      expect(g2.stdoutObj).toEqual({});
    }

    // Null payload triggers Guard 2 safely.
    const nullResult = evaluateStopGuard(null, dataDir, nowMs);
    expect(nullResult.allowedToProceed).toBe(false);
    expect(nullResult.guardTriggered).toBe("non_idle_termination");
    expect(nullResult.stdoutObj).toEqual({});

    // Guard 3 blocks when terminationReason is NO_TOOL_CALL (with prefix) but fullyIdle !== true.
    for (const idleValue of [false, undefined, "true"]) {
      const g3 = evaluateStopGuard(
        {
          continuationActive: false,
          terminationReason: "EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL",
          fullyIdle: idleValue,
          conversationId: "conv-1",
          executionNum: 1,
        },
        dataDir,
        nowMs,
      );
      expect(g3.allowedToProceed).toBe(false);
      expect(g3.guardTriggered).toBe("not_fully_idle");
      expect(g3.stdoutObj).toEqual({});
    }
  });

  it("supports snake_case payloads and persists idempotency lock with TTL expiration", () => {
    const dataDir = makeTempDir("agy-vitals-stop-dedupe-");
    const baseNow = 1_764_300_000_000;

    const payload = {
      continuation_active: false,
      termination_reason: "executor_termination_reason_no_tool_call",
      fully_idle: true,
      conversation_id: "conv-snake",
      execution_num: 0,
    };

    const first = evaluateStopGuard(payload, dataDir, baseNow);
    expect(first.allowedToProceed).toBe(true);
    expect(first.guardTriggered).toBe("none");
    expect(first.dedupeKey).toBe("conv-snake::0::NO_TOOL_CALL");
    expect(first.stdoutObj).toEqual({});

    const statePath = path.join(dataDir, STOP_GUARD_STATE_FILENAME);
    expect(fs.existsSync(statePath)).toBe(true);
    const persisted: unknown = JSON.parse(fs.readFileSync(statePath, "utf8"));
    expect(isStopGuardState(persisted)).toBe(true);

    // Immediate duplicate within TTL is blocked by Guard 4.
    const duplicate = evaluateStopGuard(payload, dataDir, baseNow + 60_000);
    expect(duplicate.allowedToProceed).toBe(false);
    expect(duplicate.guardTriggered).toBe("idempotency_dedupe");
    expect(duplicate.dedupeKey).toBe("conv-snake::0::NO_TOOL_CALL");
    expect(duplicate.stdoutObj).toEqual({});

    // Different execution_num is not blocked.
    const nextExec = evaluateStopGuard({ ...payload, execution_num: 1 }, dataDir, baseNow + 60_000);
    expect(nextExec.allowedToProceed).toBe(true);
    expect(nextExec.guardTriggered).toBe("none");
    expect(nextExec.dedupeKey).toBe("conv-snake::1::NO_TOOL_CALL");
    expect(nextExec.stdoutObj).toEqual({});

    // After TTL expires, original key is allowed again.
    const expired = evaluateStopGuard(payload, dataDir, baseNow + STOP_GUARD_DEDUPE_TTL_MS);
    expect(expired.allowedToProceed).toBe(true);
    expect(expired.guardTriggered).toBe("none");
    expect(expired.stdoutObj).toEqual({});
  });

  it("uses 'na' when executionNum is absent and caps persisted entries at STOP_GUARD_MAX_ENTRIES", () => {
    const dataDir = makeTempDir("agy-vitals-stop-cap-");
    const baseNow = 1_764_300_000_000;

    for (let i = 0; i < STOP_GUARD_MAX_ENTRIES + 15; i += 1) {
      const res = evaluateStopGuard(
        {
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          conversationId: `conv-${i}`,
        },
        dataDir,
        baseNow + i,
      );
      expect(res.allowedToProceed).toBe(true);
      expect(res.dedupeKey).toBe(`conv-${i}::na::NO_TOOL_CALL`);
      expect(res.stdoutObj).toEqual({});
    }

    const raw = JSON.parse(
      fs.readFileSync(path.join(dataDir, STOP_GUARD_STATE_FILENAME), "utf8"),
    ) as unknown;
    expect(isStopGuardState(raw)).toBe(true);
    if (isStopGuardState(raw)) {
      const keys = Object.keys(raw.entries);
      expect(keys).toHaveLength(STOP_GUARD_MAX_ENTRIES);
      expect(keys).not.toContain("conv-0::na::NO_TOOL_CALL");
      expect(keys).toContain(`conv-${STOP_GUARD_MAX_ENTRIES + 14}::na::NO_TOOL_CALL`);
    }
  });

  it("fails open on corrupt state files and unwritable pluginDataDir without ever throwing", () => {
    const sandbox = makeTempDir("agy-vitals-stop-failopen-");
    const statePath = path.join(sandbox, STOP_GUARD_STATE_FILENAME);
    fs.writeFileSync(statePath, "{corrupt-json", "utf8");

    const recovered = evaluateStopGuard(
      {
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        conversationId: "conv-recover",
        executionNum: 4,
      },
      sandbox,
      1_764_300_000_000,
    );
    expect(recovered.allowedToProceed).toBe(true);
    expect(recovered.guardTriggered).toBe("none");
    expect(recovered.stdoutObj).toEqual({});

    const blockingFile = path.join(sandbox, "occupied-file");
    fs.writeFileSync(blockingFile, "not-a-dir", "utf8");

    const unwritable = evaluateStopGuard(
      {
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        fullyIdle: true,
        conversationId: "conv-unwritable",
        executionNum: 5,
      },
      blockingFile,
      1_764_300_000_000,
    );
    expect(unwritable.allowedToProceed).toBe(true);
    expect(unwritable.guardTriggered).toBe("none");
    expect(unwritable.stdoutObj).toEqual({});
  });
});
