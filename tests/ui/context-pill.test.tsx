import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_ATTACH_COMPACT_MAX_BYTES,
  CONTEXT_ATTACH_FULL_MAX_BYTES,
  getTaskCompositeId,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  type LogTailResponse,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared";
import type { UpdateModelContextResult } from "../../src/ui/bridge/use-mcp-app";
import { TelemetryWorkspace } from "../../src/ui/components/TelemetryWorkspace";

const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  cleanup();
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  vi.restoreAllMocks();
});

const AUX_CAPS: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: true,
  updateModelContext: true,
  openLinks: true,
  toggleAuxPane: "unprobed",
};

const UNSUPPORTED_CTX_CAPS: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: true,
  updateModelContext: false,
  openLinks: true,
  toggleAuxPane: "unprobed",
};

const GLOBAL_CAPS: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: false,
  updateModelContext: false,
  openLinks: true,
  toggleAuxPane: "unavailable_global",
};

function makeHostContext(overrides: Partial<HostContextSnapshot> = {}): HostContextSnapshot {
  return {
    theme: "dark",
    displayMode: "inline",
    platform: "win32",
    maxHeight: 800,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1/task-1",
    conversationId: "conv-host-111",
    taskStepIndex: 1,
    title: "Dev Server",
    commandLine: "API_TOKEN=super-secret-token-123 node C:\\Users\\Alice Smith\\app\\server.js",
    startedAt: "2026-12-02T10:00:00.000Z",
    status: "silent",
    logPath: "C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-1.log",
    logFileUri: "file:///C:/Users/Alice%20Smith/.gemini/antigravity/brain/conv-1/tasks/task-1.log",
    logExists: true,
    logBytes: 4096,
    lastLogGrowthAt: "2026-12-02T10:01:00.000Z",
    quietDurationMs: 45_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      processTree: {
        rootPid: 18420,
        rootName: "node.exe",
        descendantPids: [19102],
        orphanPids: [19102],
        totalProcessCount: 2,
        hasOrphanGrandchild: true,
      },
      listeningPorts: [
        { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 19102, state: "Listen" },
      ],
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-12-02T10:02:00.000Z",
    },
    ...overrides,
  };
}

function makeActiveTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return makeTask({
    taskKey: "conv-1/task-active",
    taskStepIndex: 2,
    title: "Active Build",
    commandLine: "npm run build",
    status: "running",
    quietDurationMs: 2_000,
    recentBytesPerSec: 512,
    health: {
      healthState: "ACTIVE",
      wakeupNeeded: false,
      probeMode: "win32_cim",
      probeConfidence: "high",
      listeningPorts: [],
      consecutiveZeroGrowth: 0,
      evaluatedAt: "2026-12-02T10:02:00.000Z",
    },
    ...overrides,
  });
}

function makeSnapshot(
  tasks: TelemetryTask[],
  overrides: Partial<TelemetrySnapshot> = {},
): TelemetrySnapshot {
  const bySession = new Map<string, TelemetryTask[]>();
  for (const task of tasks) {
    const list = bySession.get(task.conversationId) ?? [];
    list.push(task);
    bySession.set(task.conversationId, list);
  }

  return {
    schemaVersion: 1,
    generatedAt: "2026-12-02T10:02:05.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-12-02T10:02:00.000Z",
      lastSuccessAt: "2026-12-02T10:02:00.000Z",
      endpoint: "http://localhost:5387",
    },
    summary: {
      activeSessionCount: bySession.size,
      totalTaskCount: tasks.length,
      runningTaskCount: tasks.filter((t) => t.status === "running").length,
      silentTaskCount: tasks.filter((t) => t.status === "silent").length,
      discrepancyCount: tasks.filter((t) => t.dualSource.hasDiscrepancy).length,
      undeliveredCount: 0,
    },
    sessions: Array.from(bySession.entries()).map(([conversationId, sessionTasks]) => ({
      conversationId,
      title: sessionTasks[0]?.sessionTitle ?? `Session ${conversationId}`,
      lsRunState: "RUN_STATE_RUNNING",
      lastActivityAt: "2026-12-02T10:02:00.000Z",
      undeliveredCount: 0,
      subagents: [],
      tasks: sessionTasks,
    })),
    tasks,
    ...overrides,
  };
}

function okModelContextResult(text = ""): UpdateModelContextResult {
  return {
    ok: true,
    bytes: new TextEncoder().encode(text).byteLength,
    durationMs: 4,
  };
}

describe("Phase 8 Diagnostic Context Pill Attachment (UIX-01..03)", () => {
  it("attaches single task on aux_pane & inline (2 action buttons on inline), refreshes on repeat click, and replaces directly on different target", async () => {
    const taskA = makeTask({ taskKey: "conv-1/task-a", taskStepIndex: 1, title: "Task Alpha" });
    const taskB = makeActiveTask({
      taskKey: "conv-1/task-b",
      taskStepIndex: 2,
      title: "Task Beta",
    });
    const snapshot = makeSnapshot([taskA, taskB], {
      focusSource: "host",
      focusedConversationId: taskA.conversationId,
      focusedSessionIds: [taskA.conversationId],
    });

    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));
    const onClearModelContext = vi.fn(async () => okModelContextResult());

    const { container, rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    const rowA = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskA)}"]`,
    ) as HTMLElement;
    const rowB = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskB)}"]`,
    ) as HTMLElement;

    // Task A attaches directly and highlights row + action button.
    await act(async () => {
      fireEvent.click(within(rowA).getByRole("button", { name: "Attach Context" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);
    const attachedPayloadA = onUpdateModelContext.mock.calls[0][0] as string;
    expect(attachedPayloadA).toContain("task=conv-1/task-a");
    expect(attachedPayloadA).not.toContain("Alice Smith");
    expect(attachedPayloadA).not.toContain("super-secret-token-123");
    expect(new TextEncoder().encode(attachedPayloadA).byteLength).toBeLessThanOrEqual(
      CONTEXT_ATTACH_COMPACT_MAX_BYTES,
    );

    const pillBar = screen.getByTestId("attached-context-pill-bar");
    expect(pillBar.textContent).toContain("Attached: Task Alpha");
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Context pill attached to next message.",
    );
    expect(rowA.querySelector("[data-attached-context='true']")).toBeTruthy();

    // Clicking Task A again refreshes with latest snapshot (never clears).
    const updatedTaskA = makeTask({
      taskKey: "conv-1/task-a",
      taskStepIndex: 1,
      title: "Task Alpha",
      health: {
        ...(taskA.health ?? {
          healthState: "ZOMBIE_STALE",
          wakeupNeeded: true,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 2,
          evaluatedAt: "2026-12-02T10:02:00.000Z",
        }),
        healthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
      },
    });
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([updatedTaskA, taskB], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    await act(async () => {
      fireEvent.click(within(rowA).getByRole("button", { name: "Refresh Attached Context" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(2);
    expect(onClearModelContext).not.toHaveBeenCalled();
    expect(onUpdateModelContext.mock.calls[1][0]).toContain("state=ZOMBIE_STALE");
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Context pill refreshed from latest snapshot.",
    );

    // Clicking Task B directly replaces the pill without a confirmation modal.
    await act(async () => {
      fireEvent.click(within(rowB).getByRole("button", { name: "Attach Context" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(3);
    expect(onUpdateModelContext.mock.calls[2][0]).toContain("task=conv-1/task-b");
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Task Beta",
    );
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Context pill replaced with new target.",
    );
    expect(rowA.querySelector("[data-attached-context='true']")).toBeNull();
    expect(rowB.querySelector("[data-attached-context='true']")).toBeTruthy();

    // Verify inline surface enforces strictly 2 icon buttons per TaskActionBar and renders AttachedContextPillBar.
    rerender(
      <TelemetryWorkspace
        surface="inline"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );
    const inlineActionBars = screen.getAllByTestId("task-action-bar");
    expect(inlineActionBars).toHaveLength(2);
    for (const bar of inlineActionBars) {
      expect(within(bar).getAllByRole("button")).toHaveLength(2);
    }
    expect(screen.getByTestId("attached-context-pill-bar")).toBeTruthy();
    expect(container.querySelector("button button")).toBeNull();
  });

  it("conditionally renders Scope Bar session alerts pill only when Alerts >= 1, attaches session alerts, and clears cleanly", async () => {
    const activeOnly = makeActiveTask({ taskKey: "conv-1/active-only", taskStepIndex: 1 });
    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));
    const onClearModelContext = vi.fn(async () => okModelContextResult());

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([activeOnly], {
          focusSource: "host",
          focusedConversationId: activeOnly.conversationId,
          focusedSessionIds: [activeOnly.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    // Alerts === 0 -> session alerts button is hidden.
    expect(screen.queryByTestId("attach-session-alerts-button")).toBeNull();

    // Alerts === 1 -> button appears on Scope Bar right side.
    const alertTask = makeTask({ taskKey: "conv-1/alert-1", taskStepIndex: 2 });
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([activeOnly, alertTask], {
          focusSource: "host",
          focusedConversationId: activeOnly.conversationId,
          focusedSessionIds: [activeOnly.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    const alertsBtn = screen.getByTestId("attach-session-alerts-button");
    expect(alertsBtn.textContent).toContain("Attach Alerts (1)");

    await act(async () => {
      fireEvent.click(alertsBtn);
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);
    expect(onUpdateModelContext.mock.calls[0][0]).toContain("[AGY Vitals Session Alerts Context]");
    expect(
      screen.getByTestId("attach-session-alerts-button").getAttribute("data-attached-context"),
    ).toBe("true");
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Session Alerts (1)",
    );

    // Clicking Clear invokes onClearModelContext and removes pill bar + active highlight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    });
    expect(onClearModelContext).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();
    expect(
      screen.getByTestId("attach-session-alerts-button").getAttribute("data-attached-context"),
    ).toBeNull();
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Context pill cleared.",
    );
  });

  it("hides context attachment on global and degrades to redacted copy + ClipboardFallback on pinned, foreign session, or unsupported surface", async () => {
    const hostTask = makeTask({
      taskKey: "host/t1",
      conversationId: "conv-host-111",
      taskStepIndex: 1,
    });
    const foreignTask = makeTask({
      taskKey: "foreign/t2",
      conversationId: "conv-foreign-222",
      taskStepIndex: 2,
    });

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));

    // 1. Global surface completely hides attach buttons and pill bar.
    const { container, rerender } = render(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext({ displayMode: "fullscreen" })}
        snapshot={makeSnapshot([hostTask, foreignTask])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={GLOBAL_CAPS}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /Attach Context|Copy Diagnostic Context/ }),
    ).toBeNull();
    expect(screen.queryByTestId("attach-session-alerts-button")).toBeNull();
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();

    // 2. Pinned session on aux_pane -> 0 calls to updateModelContext, copies with pinned reason.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([hostTask, foreignTask], {
          focusSource: "pinned",
          focusedConversationId: "conv-foreign-222",
          focusedSessionIds: ["conv-foreign-222"],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        pinnedSessionId="conv-foreign-222"
        onUpdateModelContext={onUpdateModelContext}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Diagnostic Context" }));
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "session is pinned",
    );

    // 3. Host-bound viewing foreign task in All Sessions -> 0 calls to updateModelContext, foreign session reason.
    writeTextMock.mockClear();
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([hostTask, foreignTask], {
          focusSource: "host",
          focusedConversationId: "conv-host-111",
          focusedSessionIds: ["conv-host-111"],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^All Sessions/ }));
    const foreignRow = container.querySelector(
      `[data-task-item="${getTaskCompositeId(foreignTask)}"]`,
    ) as HTMLElement;
    await act(async () => {
      fireEvent.click(within(foreignRow).getByRole("button", { name: "Copy Diagnostic Context" }));
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "task belongs to another session",
    );

    // 4. Unsupported updateModelContext + clipboard blocked -> renders ClipboardFallback kind="context".
    writeTextMock.mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    rerender(
      <TelemetryWorkspace
        surface="inline"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([hostTask], {
          focusSource: "host",
          focusedConversationId: "conv-host-111",
          focusedSessionIds: ["conv-host-111"],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={UNSUPPORTED_CTX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Diagnostic Context" }));
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "surface lacks updateModelContext",
    );
    await waitFor(() => {
      expect(screen.getByTestId("task-clipboard-fallback")).toBeTruthy();
    });
    const fallbackBox = screen.getByLabelText(
      "Redacted diagnostic context fallback preview",
    ) as HTMLTextAreaElement;
    expect(fallbackBox.readOnly).toBe(true);
    expect(fallbackBox.value).not.toContain("Alice Smith");
  });

  it("handles one-off pill granularity toggle, debounced stale detection, host rejection preservation, and local-only reset on host session switch", async () => {
    const taskA = makeTask({
      taskKey: "conv-1/task-a",
      taskStepIndex: 1,
      title: "Task Alpha",
      quietDurationMs: 45_000,
    });
    const taskB = makeActiveTask({
      taskKey: "conv-1/task-b",
      taskStepIndex: 2,
      title: "Task Beta",
    });

    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const onReadLogTail = vi.fn(
      async (): Promise<LogTailResponse> => ({
        ok: true,
        logPath: taskA.logPath ?? "",
        content: "2026-12-02 ERROR at C:\\Users\\Alice Smith\\server.ts:42\n",
        startOffset: 0,
        endOffset: 64,
        totalBytes: 64,
        prevOffset: 0,
        hasEarlier: false,
        truncated: false,
        chunkBytes: 12_288,
      }),
    );

    const onUpdateModelContext = vi
      .fn()
      .mockResolvedValueOnce(okModelContextResult("compact"))
      .mockResolvedValueOnce(okModelContextResult("full"))
      .mockResolvedValueOnce({
        ok: false,
        bytes: 100,
        durationMs: 3,
        errorCode: "E_TOO_LARGE",
      } satisfies UpdateModelContextResult)
      .mockResolvedValueOnce(okModelContextResult("refreshed"));

    const onClearModelContext = vi.fn().mockResolvedValueOnce({
      ok: false,
      bytes: 0,
      durationMs: 2,
      errorCode: "E_CLEAR_DENIED",
    } satisfies UpdateModelContextResult);

    const { container, rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, taskB], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="compact"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    const rowA = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskA)}"]`,
    ) as HTMLElement;
    const rowB = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskB)}"]`,
    ) as HTMLElement;

    // Attach Task A in compact mode.
    await act(async () => {
      fireEvent.click(within(rowA).getByRole("button", { name: "Attach Context" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);

    // One-off granularity toggle to With Log Tail fetches log tail and re-attaches without touching Settings.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "With Log Tail" }));
    });
    expect(onReadLogTail).toHaveBeenCalledTimes(1);
    expect(onUpdateModelContext).toHaveBeenCalledTimes(2);
    const fullPayload = onUpdateModelContext.mock.calls[1][0] as string;
    expect(fullPayload).toContain("Log tail (redacted):");
    expect(fullPayload).toContain("C:\\Users\\<USER>\\server.ts:42");
    expect(new TextEncoder().encode(fullPayload).byteLength).toBeLessThanOrEqual(
      CONTEXT_ATTACH_FULL_MAX_BYTES,
    );
    expect(screen.getByRole("button", { name: "With Log Tail" }).getAttribute("aria-pressed")).toBe(
      "true",
    );

    // Background 1s quietDurationMs tick + recentBytesPerSec tick must NOT call updateModelContext or show stale badge.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot(
          [
            {
              ...taskA,
              quietDurationMs: 46_000,
              recentBytesPerSec: 128,
              logBytes: 4500, // still inside 4096..8191 bucket
            },
            taskB,
          ],
          {
            generatedAt: "2026-12-02T10:02:06.000Z",
            focusSource: "host",
            focusedConversationId: taskA.conversationId,
            focusedSessionIds: [taskA.conversationId],
          },
        )}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="compact"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );
    expect(onUpdateModelContext).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("context-pill-stale-badge")).toBeNull();

    // Real health/port transition shows Snapshot Updated badge and highlights Refresh, still 0 silent calls.
    const changedTaskA = makeTask({
      ...taskA,
      health: {
        ...(taskA.health ?? {
          healthState: "SUSPECTED_DEADLOCK",
          wakeupNeeded: true,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 2,
          evaluatedAt: "2026-12-02T10:02:00.000Z",
        }),
        listeningPorts: [
          { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 19102, state: "Listen" },
          { localAddress: "127.0.0.1", localPort: 3001, owningProcess: 19102, state: "Listen" },
        ],
      },
    });
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([changedTaskA, taskB], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="compact"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );
    expect(onUpdateModelContext).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("context-pill-stale-badge").textContent).toBe("Snapshot Updated");
    expect(screen.getByRole("button", { name: "Refresh" }).getAttribute("data-stale")).toBe("true");

    // Host rejects replacement of Task B with E_TOO_LARGE -> preserves Task A pill state, copies Task B text, shows errorCode.
    await act(async () => {
      fireEvent.click(within(rowB).getByRole("button", { name: "Attach Context" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Task Alpha",
    );
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(writeTextMock.mock.calls[0][0]).toContain("task=conv-1/task-b");
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain("E_TOO_LARGE");

    // Clicking Refresh succeeds and clears stale badge.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(4);
    expect(screen.queryByTestId("context-pill-stale-badge")).toBeNull();

    // Clear rejection preserves pill bar and surfaces errorCode so user can retry.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    });
    expect(onClearModelContext).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("attached-context-pill-bar")).toBeTruthy();
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain("E_CLEAR_DENIED");

    // Host switches focusedConversationId -> resets local pill state with 0 cross-session Clear calls!
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([changedTaskA, taskB], {
          focusSource: "host",
          focusedConversationId: "conv-host-other-999",
          focusedSessionIds: ["conv-host-other-999"],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="compact"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();
    expect(onClearModelContext).toHaveBeenCalledTimes(1);
  });

  it("caps Lane B log tail concurrency at <= 2 (reusing drawer cache) and drops stale rapid-click responses via attachRequestSeqRef", async () => {
    const alertTasks: TelemetryTask[] = Array.from({ length: 8 }, (_, idx) =>
      makeTask({
        taskKey: `conv-1/alert-${idx + 1}`,
        taskStepIndex: idx + 1,
        title: `Alert Task ${idx + 1}`,
        logPath: `C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-${idx + 1}.log`,
      }),
    );
    const cachedTask = alertTasks[0];
    const secondTask = alertTasks[1];
    if (!cachedTask || !secondTask) {
      throw new Error("Expected at least 2 alert tasks");
    }
    const cachedCompositeId = getTaskCompositeId(cachedTask);

    let inFlight = 0;
    let peakInFlight = 0;
    const pendingResolvers: Array<() => void> = [];

    const onReadLogTail = vi.fn(
      (req: { logPath: string }, taskKey: string) =>
        new Promise<LogTailResponse>((resolve) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          pendingResolvers.push(() => {
            inFlight -= 1;
            resolve({
              ok: true,
              logPath: req.logPath,
              content: `log output for ${taskKey}\n`,
              startOffset: 0,
              endOffset: 32,
              totalBytes: 32,
              prevOffset: 0,
              hasEarlier: false,
              truncated: false,
              chunkBytes: 12_288,
            });
          });
        }),
    );

    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));

    const { container } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot(alertTasks, {
          focusSource: "host",
          focusedConversationId: cachedTask.conversationId,
          focusedSessionIds: [cachedTask.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={cachedCompositeId}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="with_log_tail"
        drawerContentTaskId={cachedCompositeId}
        drawerContentText={"Cached drawer log line for alert-1\n"}
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );

    // 1. Bounded concurrency <= 2 across 8 alerts (1 cached -> 7 fetches, max 2 concurrent).
    fireEvent.click(screen.getByTestId("attach-session-alerts-button"));
    await waitFor(() => {
      expect(onReadLogTail).toHaveBeenCalledTimes(2);
    });
    expect(peakInFlight).toBe(2);

    while (pendingResolvers.length > 0 || !onUpdateModelContext.mock.calls.length) {
      const nextBatch = pendingResolvers.splice(0, pendingResolvers.length);
      if (nextBatch.length === 0) {
        await act(async () => {
          await Promise.resolve();
        });
        continue;
      }
      await act(async () => {
        for (const fn of nextBatch) fn();
      });
    }

    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(onReadLogTail).toHaveBeenCalledTimes(7);
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);
    expect(onUpdateModelContext.mock.calls[0][0]).toContain("Cached drawer log line for alert-1");

    // 2. Rapid click race: click Alert 2 (slow fetch), immediately switch to Alert 1 (drawer cached -> instant).
    onReadLogTail.mockClear();
    onUpdateModelContext.mockClear();
    const row2 = container.querySelector(
      `[data-task-item="${getTaskCompositeId(secondTask)}"]`,
    ) as HTMLElement;
    const row1 = container.querySelector(`[data-task-item="${cachedCompositeId}"]`) as HTMLElement;

    // Start Alert 2 fetch (pending in onReadLogTail).
    fireEvent.click(within(row2).getByRole("button", { name: "Attach Context" }));
    await waitFor(() => {
      expect(onReadLogTail).toHaveBeenCalledTimes(1);
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();

    // Immediately click Alert 1 (cached in drawer -> resolves synchronously/microtask before Alert 2).
    await act(async () => {
      fireEvent.click(within(row1).getByRole("button", { name: "Attach Context" }));
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);
    expect(onUpdateModelContext.mock.calls[0][0]).toContain("task=conv-1/alert-1");
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Alert Task 1",
    );

    // Now resolve Alert 2's stale pending log fetch -> must be discarded by attachRequestSeqRef!
    await act(async () => {
      for (const fn of pendingResolvers.splice(0, pendingResolvers.length)) {
        fn();
      }
    });
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Alert Task 1",
    );
  });

  it("aborts in-flight initial with_log_tail attach when focusedConversationId or focusSource switches mid-flight (CR-01)", async () => {
    const taskA = makeTask({ taskKey: "conv-1/task-a", taskStepIndex: 1, title: "Task Alpha" });
    const taskOther = makeTask({
      taskKey: "conv-2/task-b",
      conversationId: "conv-host-222",
      taskStepIndex: 1,
      title: "Task Beta",
    });

    const pendingLogResolvers: Array<(res: LogTailResponse) => void> = [];
    const onReadLogTail = vi.fn(
      () =>
        new Promise<LogTailResponse>((resolve) => {
          pendingLogResolvers.push(resolve);
        }),
    );
    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));

    // Scenario 1: attachedContext === null, start with_log_tail, then host switches focusedConversationId mid-flight.
    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, taskOther], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="with_log_tail"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Attach Context" }));
    await waitFor(() => {
      expect(onReadLogTail).toHaveBeenCalledTimes(1);
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, taskOther], {
          focusSource: "host",
          focusedConversationId: taskOther.conversationId,
          focusedSessionIds: [taskOther.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        defaultContextGranularity="with_log_tail"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );

    await act(async () => {
      const resolveLog = pendingLogResolvers.shift();
      resolveLog?.({
        ok: true,
        logPath: taskA.logPath ?? "",
        content: "late log tail line\n",
        startOffset: 0,
        endOffset: 20,
        totalBytes: 20,
        prevOffset: 0,
        hasEarlier: false,
        truncated: false,
        chunkBytes: 12_288,
      });
      await Promise.resolve();
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();

    // Scenario 2: attachedContext === null, start with_log_tail, then focusSource switches to "pinned" mid-flight.
    fireEvent.click(screen.getByRole("button", { name: "Attach Context" }));
    await waitFor(() => {
      expect(onReadLogTail).toHaveBeenCalledTimes(2);
    });

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, taskOther], {
          focusSource: "pinned",
          focusedConversationId: taskOther.conversationId,
          focusedSessionIds: [taskOther.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        pinnedSessionId={taskOther.conversationId}
        defaultContextGranularity="with_log_tail"
        onReadLogTail={onReadLogTail}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );

    await act(async () => {
      const resolveLog = pendingLogResolvers.shift();
      resolveLog?.({
        ok: true,
        logPath: taskOther.logPath ?? "",
        content: "late pinned log tail\n",
        startOffset: 0,
        endOffset: 20,
        totalBytes: 20,
        prevOffset: 0,
        hasEarlier: false,
        truncated: false,
        chunkBytes: 12_288,
      });
      await Promise.resolve();
    });
    expect(onUpdateModelContext).not.toHaveBeenCalled();
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();
  });

  it("shows localized warning notice on Refresh or granularity switch when attached task disappeared or alerts dropped to zero (WR-01)", async () => {
    const taskA = makeTask({ taskKey: "conv-1/task-a", taskStepIndex: 1, title: "Task Alpha" });
    const activeB = makeActiveTask({
      taskKey: "conv-1/task-b",
      taskStepIndex: 2,
      title: "Task Beta",
    });
    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));
    const onClearModelContext = vi.fn(async () => okModelContextResult());

    // 1. Single task disappears -> Refresh & granularity switch surface contextTargetMissing notice.
    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, activeB], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    const attachButtons = screen.getAllByRole("button", { name: "Attach Context" });
    await act(async () => {
      fireEvent.click(attachButtons[0] as HTMLElement);
    });
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Task Alpha",
    );

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([activeB], {
          focusSource: "host",
          focusedConversationId: activeB.conversationId,
          focusedSessionIds: [activeB.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    expect(screen.getByTestId("context-pill-stale-badge").textContent).toBe("Snapshot Updated");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Attached task is no longer in telemetry snapshot. Click Clear to remove the context pill.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Notice" }));

    fireEvent.click(screen.getByRole("button", { name: "With Log Tail" }));
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Attached task is no longer in telemetry snapshot. Click Clear to remove the context pill.",
    );
    expect(onUpdateModelContext).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    });
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();

    // 2. Session alerts drop to zero -> Refresh & granularity switch surface contextTargetAlertsEmpty notice.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, activeB], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("attach-session-alerts-button"));
    });
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Session Alerts (1)",
    );

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([activeB], {
          focusSource: "host",
          focusedConversationId: activeB.conversationId,
          focusedSessionIds: [activeB.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "No active alert tasks remain in current scope. Click Clear to remove the context pill.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Notice" }));

    fireEvent.click(screen.getByRole("button", { name: "With Log Tail" }));
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "No active alert tasks remain in current scope. Click Clear to remove the context pill.",
    );
    expect(onUpdateModelContext).toHaveBeenCalledTimes(2);
  });

  it("ignores stale delayed Clear resolution after a subsequent Attach completes (WR-03)", async () => {
    const taskA = makeTask({ taskKey: "conv-1/task-a", taskStepIndex: 1, title: "Task Alpha" });
    const taskB = makeActiveTask({
      taskKey: "conv-1/task-b",
      taskStepIndex: 2,
      title: "Task Beta",
    });

    let resolveClear: ((res: UpdateModelContextResult) => void) | undefined;
    const onClearModelContext = vi.fn(
      () =>
        new Promise<UpdateModelContextResult>((resolve) => {
          resolveClear = resolve;
        }),
    );
    const onUpdateModelContext = vi.fn(async (text: string) => okModelContextResult(text));

    const { container } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([taskA, taskB], {
          focusSource: "host",
          focusedConversationId: taskA.conversationId,
          focusedSessionIds: [taskA.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPS}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    const rowA = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskA)}"]`,
    ) as HTMLElement;
    const rowB = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskB)}"]`,
    ) as HTMLElement;

    await act(async () => {
      fireEvent.click(within(rowA).getByRole("button", { name: "Attach Context" }));
    });
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Task Alpha",
    );

    // Start Clear (pending), then immediately Attach Task B before Clear resolves.
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClearModelContext).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(within(rowB).getByRole("button", { name: "Attach Context" }));
    });
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Task Beta",
    );
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Context pill replaced with new target.",
    );

    // Delayed Clear resolves -> must be ignored by requestSeq guard!
    await act(async () => {
      resolveClear?.(okModelContextResult());
      await Promise.resolve();
    });
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Task Beta",
    );
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Context pill replaced with new target.",
    );
  });
});
