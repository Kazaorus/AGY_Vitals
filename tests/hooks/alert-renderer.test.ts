import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderInvocationZeroTokenAlerts } from "../../src/hooks/alert-renderer";
import {
  makeAlertStateKey,
  readAlertStateSync,
  writeAlertStateSync,
  writeJsonAtomicSync,
} from "../../src/hooks/alert-state";
import {
  ALERT_COOLDOWN_MS,
  ALERT_STATE_FILENAME,
  ALERT_STATE_MAX_ENTRIES,
  type AlertReadState,
  HEALTH_SNAP_FILENAME,
  type HealthSnapshot,
  type HealthUnreadAlert,
  isAlertReadState,
} from "../../src/shared/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeHealthSnap(dataDir: string, unreadAlerts: HealthUnreadAlert[]): void {
  const snap: HealthSnapshot = {
    schemaVersion: 1,
    revision: 1,
    generatedAt: "2026-11-28T10:00:00.000Z",
    lsConnection: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T10:00:00.000Z",
    },
    activeSessionCount: 1,
    runningTaskCount: unreadAlerts.length,
    discrepancyCount: 0,
    unreadAlerts,
    tasks: [],
  };
  fs.writeFileSync(path.join(dataDir, HEALTH_SNAP_FILENAME), JSON.stringify(snap), "utf8");
}

function makeAlert(overrides: Partial<HealthUnreadAlert> = {}): HealthUnreadAlert {
  return {
    id: "alert-1",
    taskKey: "step-10",
    conversationId: "conv-main",
    healthState: "SUSPECTED_DEADLOCK",
    rootCause: "STDOUT_BUFFERING",
    wakeupReason: "deadlock_detected",
    summary: "Python process produced zero output for 35s",
    detectedAt: "2026-11-28T10:00:00.000Z",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("renderInvocationZeroTokenAlerts zero-token schema & PostInvocation vs PreInvocation", () => {
  it("renders official zero-token injectSteps schema with empty systemMessage string", () => {
    const dataDir = makeTempDir("agy-vitals-alert-schema-");
    const nowMs = 1_764_300_000_000;
    writeHealthSnap(dataDir, [
      makeAlert({
        listeningPorts: [3000, 9229],
      }),
    ]);

    const result = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      nowMs,
    );

    expect(result.renderedCount).toBe(1);
    expect(result.focusedCount).toBe(1);
    expect(result.otherSessionCount).toBe(0);
    expect(result.stdoutObj.terminationBehavior).toBe("");

    const steps = result.stdoutObj.injectSteps as Array<{
      systemMessage: { systemMessage: string; metadata: { user_markdown: string } };
    }>;
    expect(Array.isArray(steps)).toBe(true);
    expect(steps).toHaveLength(1);
    expect(steps[0].systemMessage.systemMessage).toBe("");
    const md = steps[0].systemMessage.metadata.user_markdown;
    expect(md).toContain("**AGY Vitals**");
    expect(md).toContain("[DEADLOCK]");
    expect(md).toContain("`step-10`");
    expect(md).toContain("STDOUT_BUFFERING");
    expect(md).toContain("[ports: 3000,9229]");
  });

  it("ignores ACTIVE and plain SILENT_COMPUTING while distinguishing PreInvocation vs PostInvocation", () => {
    const dataDir = makeTempDir("agy-vitals-alert-modes-");
    const nowMs = 1_764_300_000_000;

    writeHealthSnap(dataDir, [
      makeAlert({
        id: "active-1",
        taskKey: "step-active",
        healthState: "ACTIVE",
        rootCause: undefined,
        wakeupReason: undefined,
        summary: "Building bundle",
      }),
      makeAlert({
        id: "silent-1",
        taskKey: "step-silent",
        healthState: "SILENT_COMPUTING",
        rootCause: undefined,
        wakeupReason: undefined,
        summary: "Compiling native deps",
      }),
    ]);

    expect(
      renderInvocationZeroTokenAlerts(
        { conversationId: "conv-main" },
        "PostInvocation",
        dataDir,
        nowMs,
      ).stdoutObj,
    ).toEqual({});

    // Wakeup-only DONE alert: PreInvocation skips it, PostInvocation renders it.
    writeHealthSnap(dataDir, [
      makeAlert({
        id: "wakeup-done",
        taskKey: "step-done",
        healthState: "DONE",
        rootCause: undefined,
        wakeupReason: "undelivered_messages",
        summary: "Task finished silently with 2 undelivered messages",
      }),
      makeAlert({
        id: "wakeup-ls",
        taskKey: "step-ls",
        healthState: "DONE",
        rootCause: undefined,
        wakeupReason: "ls_running_fs_terminal",
        summary: "LS stuck RUNNING after filesystem completion",
      }),
    ]);

    const preWakeup = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PreInvocation",
      dataDir,
      nowMs,
    );
    expect(preWakeup.stdoutObj).toEqual({});
    expect(preWakeup.renderedCount).toBe(0);

    const postWakeup = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      nowMs,
    );
    expect(postWakeup.renderedCount).toBe(2);
    const wakeupMd = (
      postWakeup.stdoutObj.injectSteps as Array<{
        systemMessage: { metadata: { user_markdown: string } };
      }>
    )[0].systemMessage.metadata.user_markdown;
    expect(wakeupMd).toContain("[WAKEUP]");
    expect(wakeupMd).toContain("`step-done`");
    expect(wakeupMd).toContain("`step-ls`");

    // PreInvocation shows unseen high-severity alert, then skips repeat even after cooldown.
    writeHealthSnap(dataDir, [
      makeAlert({
        id: "zombie-1",
        taskKey: "step-zombie",
        healthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
        wakeupReason: "zombie_stale_detected",
        summary: "Process exited while UI remains running",
      }),
    ]);
    const preHigh = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PreInvocation",
      dataDir,
      nowMs + 10_000,
    );
    expect(preHigh.renderedCount).toBe(1);
    const preMd = (
      preHigh.stdoutObj.injectSteps as Array<{
        systemMessage: { metadata: { user_markdown: string } };
      }>
    )[0].systemMessage.metadata.user_markdown;
    expect(preMd).toContain("[ZOMBIE]");

    const preRepeatAfterCooldown = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PreInvocation",
      dataDir,
      nowMs + 10_000 + ALERT_COOLDOWN_MS + 1_000,
    );
    expect(preRepeatAfterCooldown.stdoutObj).toEqual({});
  });
});

describe("cooldown, deterioration bypass, and cross-session isolation", () => {
  it("enforces 5-minute cooldown and penetrates immediately on state/rootCause/id change", () => {
    const dataDir = makeTempDir("agy-vitals-alert-cooldown-");
    const baseNow = 1_764_300_000_000;

    writeHealthSnap(dataDir, [
      makeAlert({
        id: "approval-1",
        taskKey: "step-approve",
        healthState: "NEEDS_APPROVAL",
        rootCause: "APPROVAL_GATE",
        wakeupReason: undefined,
        summary: "Waiting for user approval",
      }),
    ]);

    const first = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      baseNow,
    );
    expect(first.renderedCount).toBe(1);

    // Within 5 minutes -> suppressed.
    const withinCooldown = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      baseNow + 60_000,
    );
    expect(withinCooldown.stdoutObj).toEqual({});
    expect(withinCooldown.renderedCount).toBe(0);

    // State deteriorates inside cooldown -> penetrates immediately!
    writeHealthSnap(dataDir, [
      makeAlert({
        id: "approval-1",
        taskKey: "step-approve",
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupReason: "deadlock_detected",
        summary: "Detached child holds stdout pipe",
      }),
    ]);
    const escalated = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      baseNow + 90_000,
    );
    expect(escalated.renderedCount).toBe(1);

    // Re-renders after 5-minute cooldown elapses and increments showCount.
    const afterCooldown = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      baseNow + 90_000 + ALERT_COOLDOWN_MS,
    );
    expect(afterCooldown.renderedCount).toBe(1);

    const state = readAlertStateSync(dataDir);
    const key = makeAlertStateKey({ conversationId: "conv-main", id: "approval-1" });
    expect(state.entries[key]?.showCount).toBe(3);
  });

  it("focuses current session + subagents (max 4) and collapses other sessions to 1 summary line", () => {
    const dataDir = makeTempDir("agy-vitals-alert-focus-");
    const baseNow = 1_764_300_000_000;

    writeHealthSnap(dataDir, [
      makeAlert({ id: "a1", taskKey: "t1", conversationId: "conv-main" }),
      makeAlert({
        id: "a2",
        taskKey: "t2-sub",
        conversationId: "conv-child-1",
        parentConversationId: "conv-main",
        healthState: "NEEDS_APPROVAL",
        rootCause: "APPROVAL_GATE",
        wakeupReason: undefined,
      }),
      makeAlert({ id: "a3", taskKey: "t3", conversationId: "conv-main" }),
      makeAlert({ id: "a4", taskKey: "t4", conversationId: "conv-main" }),
      makeAlert({ id: "a5", taskKey: "t5-overflow", conversationId: "conv-main" }),
      makeAlert({
        id: "other-1",
        taskKey: "secret-other-task-1",
        conversationId: "conv-other-a",
        summary: "Other session secret detail 1",
      }),
      makeAlert({
        id: "other-2",
        taskKey: "secret-other-task-2",
        conversationId: "conv-other-b",
        summary: "Other session secret detail 2",
      }),
    ]);

    const res = renderInvocationZeroTokenAlerts(
      { conversation_id: "conv-main" },
      "PostInvocation",
      dataDir,
      baseNow,
    );
    expect(res.renderedCount).toBe(7);
    expect(res.focusedCount).toBe(5);
    expect(res.otherSessionCount).toBe(2);

    const md = (
      res.stdoutObj.injectSteps as Array<{
        systemMessage: { metadata: { user_markdown: string } };
      }>
    )[0].systemMessage.metadata.user_markdown;

    expect(md).toContain("`t1`");
    expect(md).toContain("`(subagent)` `t2-sub`");
    expect(md).toContain("`t4`");
    expect(md).not.toContain("`t5-overflow`");
    expect(md).toContain("+ 1 more in this session");
    expect(md).not.toContain("secret-other-task-1");
    expect(md).not.toContain("Other session secret detail");
    expect(md).toContain("+ 2 alert(s) in 2 other session(s) — open AGY Vitals Global view.");

    // When current session has no alerts, renders single-line cross-session summary with cooldown.
    const otherOnlyDir = makeTempDir("agy-vitals-alert-other-only-");
    writeHealthSnap(otherOnlyDir, [
      makeAlert({
        id: "other-only-1",
        taskKey: "foreign-task",
        conversationId: "conv-foreign",
        summary: "Foreign session deadlock",
      }),
    ]);
    const crossFirst = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-clean" },
      "PostInvocation",
      otherOnlyDir,
      baseNow,
    );
    expect(crossFirst.renderedCount).toBe(1);
    expect(crossFirst.focusedCount).toBe(0);
    expect(crossFirst.otherSessionCount).toBe(1);
    const crossMd = (
      crossFirst.stdoutObj.injectSteps as Array<{
        systemMessage: { metadata: { user_markdown: string } };
      }>
    )[0].systemMessage.metadata.user_markdown;
    expect(crossMd).toBe(
      "> **AGY Vitals**: + 1 alert(s) in 1 other session(s) — open AGY Vitals Global view.",
    );

    const crossSecond = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-clean" },
      "PostInvocation",
      otherOnlyDir,
      baseNow + 30_000,
    );
    expect(crossSecond.stdoutObj).toEqual({});
  });
});

describe("redaction, pruning (200 cap & 24h expiry), atomic write & fail-open", () => {
  it("redacts tokens and OS usernames from rendered user_markdown and truncates long summaries", () => {
    const dataDir = makeTempDir("agy-vitals-alert-redact-");
    const nowMs = 1_764_300_000_000;
    const secretToken = "super_secret_csrf_token_999";

    writeHealthSnap(dataDir, [
      makeAlert({
        id: "leak-check",
        taskKey: "step-leak",
        conversationId: "conv-main",
        summary: `C:\\Users\\Alice Smith\\proj failed with x-antigravity-csrf-token: ${secretToken} and Bearer jwt_secret_token_abcdef ${"x".repeat(200)}`,
      }),
    ]);

    const res = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      nowMs,
    );
    const md = (
      res.stdoutObj.injectSteps as Array<{
        systemMessage: { metadata: { user_markdown: string } };
      }>
    )[0].systemMessage.metadata.user_markdown;

    expect(md).not.toContain("Alice Smith");
    expect(md).not.toContain(secretToken);
    expect(md).not.toContain("jwt_secret_token_abcdef");
    expect(md).toContain("<USER>");
    expect(md).toContain("<REDACTED>");
    expect(md).toContain("...");
  });

  it("prunes >24h expired entries and evicts oldest entries past ALERT_STATE_MAX_ENTRIES", () => {
    const dataDir = makeTempDir("agy-vitals-alert-prune-");
    const nowMs = 1_764_300_000_000;
    const entries: AlertReadState["entries"] = {
      "conv-stale::old": {
        lastShownAtMs: nowMs - 90_000_000,
        healthState: "SUSPECTED_DEADLOCK",
        showCount: 1,
      },
    };

    for (let i = 0; i < ALERT_STATE_MAX_ENTRIES + 12; i += 1) {
      entries[`conv-${i}::a-${i}`] = {
        lastShownAtMs: nowMs - 10_000 + i,
        healthState: "SUSPECTED_DEADLOCK",
        showCount: 1,
      };
    }

    const ok = writeAlertStateSync(
      dataDir,
      {
        schemaVersion: 1,
        updatedAt: new Date(nowMs).toISOString(),
        entries,
      },
      nowMs,
    );
    expect(ok).toBe(true);

    const parsed = JSON.parse(
      fs.readFileSync(path.join(dataDir, ALERT_STATE_FILENAME), "utf8"),
    ) as unknown;
    expect(isAlertReadState(parsed)).toBe(true);
    if (isAlertReadState(parsed)) {
      const keys = Object.keys(parsed.entries);
      expect(keys).toHaveLength(ALERT_STATE_MAX_ENTRIES);
      expect(keys).not.toContain("conv-stale::old");
      expect(keys).not.toContain("conv-0::a-0");
      expect(keys).toContain(
        `conv-${ALERT_STATE_MAX_ENTRIES + 11}::a-${ALERT_STATE_MAX_ENTRIES + 11}`,
      );
    }
  });

  it("handles missing/corrupt files and invalid paths gracefully (fail-open)", () => {
    const sandbox = makeTempDir("agy-vitals-alert-failopen-");
    expect(
      renderInvocationZeroTokenAlerts({ conversationId: "conv-1" }, "PostInvocation", sandbox)
        .stdoutObj,
    ).toEqual({});

    fs.writeFileSync(path.join(sandbox, HEALTH_SNAP_FILENAME), "{broken", "utf8");
    fs.writeFileSync(path.join(sandbox, ALERT_STATE_FILENAME), "{broken", "utf8");
    expect(
      renderInvocationZeroTokenAlerts({ conversationId: "conv-1" }, "PostInvocation", sandbox)
        .stdoutObj,
    ).toEqual({});

    expect(writeJsonAtomicSync("", { hello: "world" })).toBe(false);

    const nestedTarget = path.join(sandbox, "nested", "sample.json");
    expect(writeJsonAtomicSync(nestedTarget, { ok: true })).toBe(true);
    expect(JSON.parse(fs.readFileSync(nestedTarget, "utf8"))).toEqual({ ok: true });
    expect(fs.readdirSync(path.join(sandbox, "nested"))).toEqual(["sample.json"]);

    const blockingFile = path.join(sandbox, "occupied");
    fs.writeFileSync(blockingFile, "occupied", "utf8");
    expect(writeJsonAtomicSync(path.join(blockingFile, "child.json"), { ok: false })).toBe(false);
  });

  it("ignores non-array listeningPorts in health-snap.json without dropping alerts", () => {
    const dataDir = makeTempDir("agy-vitals-alert-bad-ports-");
    const nowMs = 1_764_300_000_000;
    const corruptSnap = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: "2026-11-28T10:00:00.000Z",
      lsConnection: { mode: "ls_and_fs", lastAttemptAt: "2026-11-28T10:00:00.000Z" },
      activeSessionCount: 1,
      runningTaskCount: 1,
      discrepancyCount: 0,
      unreadAlerts: [
        {
          ...makeAlert({
            id: "bad-ports",
            taskKey: "step-bad-ports",
            conversationId: "conv-main",
            summary: "Corrupt ports field",
          }),
          listeningPorts: "not-an-array",
        },
        makeAlert({
          id: "valid-sibling",
          taskKey: "step-valid",
          conversationId: "conv-main",
          listeningPorts: [3000],
          summary: "Valid sibling alert",
        }),
      ],
      tasks: [],
    };
    fs.writeFileSync(path.join(dataDir, HEALTH_SNAP_FILENAME), JSON.stringify(corruptSnap), "utf8");

    const res = renderInvocationZeroTokenAlerts(
      { conversationId: "conv-main" },
      "PostInvocation",
      dataDir,
      nowMs,
    );
    expect(res.renderedCount).toBe(2);
    const md = (
      res.stdoutObj.injectSteps as Array<{
        systemMessage: { metadata: { user_markdown: string } };
      }>
    )[0].systemMessage.metadata.user_markdown;
    expect(md).toContain("`step-bad-ports`");
    expect(md).toContain("`step-valid`");
    expect(md).toContain("[ports: 3000]");
  });
});
