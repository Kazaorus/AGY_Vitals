import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type EscalationCandidate,
  type EscalationSnapshotState,
  getTaskCompositeId,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  type LogTailResponse,
  type RescueKillTreeResult,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared";
import { AttachedContextPillBar } from "../../src/ui/components/AttachedContextPillBar";
import { LiveLogDrawer } from "../../src/ui/components/LiveLogDrawer";
import { TaskActionBar } from "../../src/ui/components/TaskActionBar";
import { TaskCapsuleRow } from "../../src/ui/components/TaskCapsuleRow";
import { TelemetryWorkspace } from "../../src/ui/components/TelemetryWorkspace";

const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  cleanup();
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SAMPLE_LOG_PATH =
  "C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-7.log";
const SAMPLE_LOG_URI =
  "file:///C:/Users/Alice%20Smith/.gemini/antigravity/brain/conv-1/tasks/task-7.log";

function makeHostContext(): HostContextSnapshot {
  return {
    theme: "dark",
    displayMode: "inline",
    platform: "win32",
    maxHeight: 800,
  };
}

const AUX_CAPABILITIES: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: true,
  updateModelContext: true,
  openLinks: true,
  toggleAuxPane: "unprobed",
};

const GLOBAL_CAPABILITIES: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: false,
  updateModelContext: false,
  openLinks: true,
  toggleAuxPane: "unavailable_global",
};

function makeDeadlockHealth(
  overrides: Partial<NonNullable<TelemetryTask["health"]>> = {},
): NonNullable<TelemetryTask["health"]> {
  return {
    healthState: "SUSPECTED_DEADLOCK",
    rootCause: "GRANDCHILD_HANDLE_LEAK",
    wakeupNeeded: true,
    wakeupReason: "deadlock_detected",
    probeMode: "win32_cim",
    probeConfidence: "high",
    processTree: {
      rootPid: 18420,
      rootName: "node.exe",
      rootCreationDateIso: "2026-11-28T10:00:01.000Z",
      rootCommandLineRedacted: "node C:\\Users\\<USER>\\app\\server.js --token=<REDACTED>",
      descendantPids: [19102],
      orphanPids: [19102, 19144],
      pidCreationDates: {
        "18420": "2026-11-28T10:00:01.000Z",
        "19102": "2026-11-28T10:00:02.000Z",
        "19144": "2026-11-28T10:00:03.000Z",
      },
      totalProcessCount: 3,
      hasOrphanGrandchild: true,
    },
    listeningPorts: [
      { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 19102, state: "Listen" },
    ],
    consecutiveZeroGrowth: 2,
    evaluatedAt: "2026-11-28T10:02:00.000Z",
    ...overrides,
  };
}

function makeDeadlockTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1/task-7",
    conversationId: "conv-1111-2222-3333",
    taskStepIndex: 7,
    title: "Stuck Dev Server",
    commandLine: "node C:\\Users\\Alice Smith\\app\\server.js --token=secret-xyz-999",
    startedAt: "2026-11-28T10:00:00.000Z",
    status: "silent",
    logPath: SAMPLE_LOG_PATH,
    logFileUri: SAMPLE_LOG_URI,
    logExists: true,
    logBytes: 4096,
    lastLogGrowthAt: "2026-11-28T10:01:00.000Z",
    quietDurationMs: 45_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: makeDeadlockHealth(),
    ...overrides,
  };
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
    generatedAt: "2026-11-28T10:02:05.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T10:02:00.000Z",
      lastSuccessAt: "2026-11-28T10:02:00.000Z",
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
      title: "Rescue Test Session",
      lsRunState: "RUN_STATE_RUNNING",
      lastActivityAt: "2026-11-28T10:02:00.000Z",
      undeliveredCount: 0,
      subagents: [],
      tasks: sessionTasks,
    })),
    tasks,
    ...overrides,
  };
}

describe("Phase 6 Rescue Actions (TaskActionBar, KillConfirmBar, Open Raw Log, Wakeup & Redacted Reports)", () => {
  it("enforces D-01 kill eligibility, 3-surface button gating, and zero nested <button> elements", () => {
    const eligibleDeadlock = makeDeadlockTask({ taskKey: "t:deadlock", taskStepIndex: 1 });
    const lowConfidenceDeadlock = makeDeadlockTask({
      taskKey: "t:low-conf",
      taskStepIndex: 2,
      health: makeDeadlockHealth({ probeConfidence: "low" }),
    });
    const activeTask = makeDeadlockTask({
      taskKey: "t:active",
      taskStepIndex: 3,
      status: "running",
      health: makeDeadlockHealth({
        healthState: "ACTIVE",
        wakeupNeeded: false,
      }),
    });
    const approvalTask = makeDeadlockTask({
      taskKey: "t:approval",
      taskStepIndex: 4,
      isApprovalPending: true,
      health: makeDeadlockHealth({
        healthState: "NEEDS_APPROVAL",
        rootCause: "APPROVAL_GATE",
        wakeupNeeded: false,
      }),
    });
    const silentComputingTask = makeDeadlockTask({
      taskKey: "t:computing",
      taskStepIndex: 5,
      health: makeDeadlockHealth({
        healthState: "SILENT_COMPUTING",
        wakeupNeeded: false,
      }),
    });

    const snapshot = makeSnapshot(
      [eligibleDeadlock, lowConfidenceDeadlock, activeTask, approvalTask, silentComputingTask],
      {
        focusSource: "host",
        focusedConversationId: eligibleDeadlock.conversationId,
        focusedSessionIds: [eligibleDeadlock.conversationId],
      },
    );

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
        capabilities={AUX_CAPABILITIES}
      />,
    );

    // Zero nested <button> anywhere in DOM.
    expect(container.querySelector("button button")).toBeNull();

    // Only the high-confidence SUSPECTED_DEADLOCK task shows Terminate Process Tree.
    expect(screen.getAllByRole("button", { name: "Terminate Process Tree" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Open Raw Log" })).toHaveLength(5);
    expect(screen.getAllByRole("button", { name: "Wakeup Session" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Copy Markdown Report" })).toHaveLength(5);

    // Global surface hides Open Raw Log, degrades Wakeup -> Copy Wakeup Prompt, retains Terminate Process Tree & Copy Markdown.
    rerender(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={GLOBAL_CAPABILITIES}
      />,
    );
    expect(container.querySelector("button button")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Raw Log" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Wakeup Session" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Copy Wakeup Prompt" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Terminate Process Tree" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Copy Markdown Report" })).toHaveLength(5);

    // Inline surface retains ONLY Copy Markdown Report (compact, zero destructive or wakeup buttons).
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
        capabilities={AUX_CAPABILITIES}
      />,
    );
    expect(container.querySelector("button button")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Raw Log" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Wakeup Session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Terminate Process Tree" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Copy Markdown Report" })).toHaveLength(5);
  });

  it("expands inline KillConfirmBar (one card at a time), handles Keep Process, Confirm Kill Tree, cleared/128 receipt, and guardrail-blocked receipt", async () => {
    const taskA = makeDeadlockTask({ taskKey: "kill:A", taskStepIndex: 1, title: "Deadlock A" });
    const taskB = makeDeadlockTask({ taskKey: "kill:B", taskStepIndex: 2, title: "Deadlock B" });

    const clearedResult: RescueKillTreeResult = {
      ok: true,
      status: "killed",
      taskKey: "kill:A",
      conversationId: taskA.conversationId,
      platform: "win32",
      summary: "Terminated process tree.",
      pidResults: [
        { pid: 18420, name: "node.exe", status: "killed", exitCode: 0 },
        { pid: 19102, name: "node.exe", status: "already_exited", exitCode: 128 },
      ],
      auditLogged: true,
      executedAt: "2026-11-28T10:03:00.000Z",
    };

    const blockedResult: RescueKillTreeResult = {
      ok: false,
      status: "blocked",
      taskKey: "kill:B",
      conversationId: taskB.conversationId,
      platform: "win32",
      guardCode: "GUARD_CREATION_DATE_MISMATCH",
      summary: "Guardrail blocked process tree termination.",
      pidResults: [
        {
          pid: 18420,
          name: "node.exe",
          status: "blocked",
          guardCode: "GUARD_CREATION_DATE_MISMATCH",
          detail: "PID reused after snapshot",
        },
      ],
      auditLogged: true,
      executedAt: "2026-11-28T10:03:05.000Z",
    };

    const onKillProcessTree = vi
      .fn()
      .mockResolvedValueOnce(clearedResult)
      .mockResolvedValueOnce(blockedResult);
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });
    const onRefresh = vi.fn();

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
        onRefresh={onRefresh}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    const itemA = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskA)}"]`,
    ) as HTMLElement;
    const itemB = container.querySelector(
      `[data-task-item="${getTaskCompositeId(taskB)}"]`,
    ) as HTMLElement;
    const killBtnA = within(itemA).getByRole("button", { name: "Terminate Process Tree" });
    const killBtnB = within(itemB).getByRole("button", { name: "Terminate Process Tree" });

    // Open confirm bar for task A, verify details & Keep Process closes it.
    fireEvent.click(killBtnA);
    expect(container.querySelector("button button")).toBeNull();
    const confirmBarA = screen.getByTestId("kill-confirm-bar");
    expect(confirmBarA.textContent).toContain("Terminate Process Tree?");
    expect(confirmBarA.textContent).toContain("Confidence: HIGH");
    expect(confirmBarA.textContent).toContain("18420 (orphan ×2: 19102, 19144)");
    expect(confirmBarA.textContent).toContain(":3000");

    fireEvent.click(within(confirmBarA).getByRole("button", { name: "Keep Process" }));
    expect(screen.queryByTestId("kill-confirm-bar")).toBeNull();

    // Open confirm bar on task A, then click task B -> only 1 confirm bar open at a time.
    fireEvent.click(killBtnA);
    fireEvent.click(killBtnB);
    expect(screen.getAllByTestId("kill-confirm-bar")).toHaveLength(1);

    // Switch back to task A and confirm kill -> cleared receipt with Wakeup Session CTA.
    fireEvent.click(killBtnA);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm Kill Tree" }));
    });

    expect(onKillProcessTree).toHaveBeenCalledWith({
      taskKey: "kill:A",
      conversationId: taskA.conversationId,
      targetPids: [18420, 19102, 19144],
    });
    const receiptA = screen.getByTestId("kill-receipt-bar");
    expect(receiptA.textContent).toContain(
      "Process tree cleared (1 terminated, 1 already exited).",
    );

    // Trigger Wakeup Session from cleared receipt.
    await act(async () => {
      fireEvent.click(within(receiptA).getByRole("button", { name: "Wakeup Session" }));
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    fireEvent.click(within(receiptA).getByRole("button", { name: "Dismiss Receipt" }));
    expect(screen.queryByTestId("kill-receipt-bar")).toBeNull();

    // Trigger blocked kill on task B -> guardrail receipt with Refresh Telemetry.
    fireEvent.click(killBtnB);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm Kill Tree" }));
    });
    const receiptB = screen.getByTestId("kill-receipt-bar");
    expect(receiptB.textContent).toContain(
      "Guardrail blocked PID 18420: GUARD_CREATION_DATE_MISMATCH (PID reused after snapshot)",
    );
    fireEvent.click(within(receiptB).getByRole("button", { name: "Refresh Telemetry" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("calls openRawLogInAuxPane with file:/// URI and falls back to LiveLogDrawer with notice on rejection", async () => {
    const task = makeDeadlockTask();
    const onSelectTask = vi.fn();
    const onOpenRawLogInAuxPane = vi.fn().mockResolvedValueOnce({
      opened: false,
      fallbackToDrawer: true,
      reason: "METHOD_NOT_FOUND",
    });

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={onSelectTask}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onOpenRawLogInAuxPane={onOpenRawLogInAuxPane}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Raw Log" }));
    });

    expect(onOpenRawLogInAuxPane).toHaveBeenCalledWith(SAMPLE_LOG_URI);
    expect(onSelectTask).toHaveBeenCalledWith(task);
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Side pane file view unavailable — opened embedded log drawer instead.",
    );
  });

  it("copies redacted Markdown and JSON reports (reusing drawer buffer or fetching via Lane B) and shows clipboard fallback on sandbox block", async () => {
    const task = makeDeadlockTask();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const onReadLogTail = vi.fn(
      async (): Promise<LogTailResponse> => ({
        ok: true,
        logPath: SAMPLE_LOG_PATH,
        content:
          "\x1b[31mError in C:\\Users\\Alice Smith\\app.ts\x1b[0m\nAuthorization: Bearer top-secret-999\n",
        startOffset: 0,
        endOffset: 96,
        totalBytes: 96,
        prevOffset: 0,
        hasEarlier: false,
        truncated: false,
        chunkBytes: 12_288,
      }),
    );

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onReadLogTail={onReadLogTail}
      />,
    );

    // Drawer closed -> fetches tail on-demand via Lane B and copies redacted Markdown.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Markdown Report" }));
    });

    expect(onReadLogTail).toHaveBeenCalledTimes(1);
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    const mdText = writeTextMock.mock.calls[0][0] as string;
    expect(mdText).toContain("## AGY Vitals Diagnostic Report");
    expect(mdText).toContain("C:\\Users\\<USER>\\app.ts");
    expect(mdText).not.toContain("Alice Smith");
    expect(mdText).not.toContain("top-secret-999");

    // Drawer open -> Copy JSON Report reuses in-memory buffer (0 additional RPCs).
    onReadLogTail.mockClear();
    writeTextMock.mockClear();

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task])}
        loading={false}
        errorCode={null}
        selectedTaskId={getTaskCompositeId(task)}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onReadLogTail={onReadLogTail}
        drawerContentTaskId={getTaskCompositeId(task)}
        drawerContentText={"In-memory C:\\Users\\Alice Smith\\secret.log\n"}
        renderDrawer={(selected, opts) => (
          <LiveLogDrawer
            task={selected}
            surface="aux_pane"
            layoutMode={opts.mode}
            content={"In-memory C:\\Users\\Alice Smith\\secret.log\n"}
            startOffset={0}
            endOffset={42}
            totalBytes={42}
            hasEarlier={false}
            truncated={false}
            loadingInitial={false}
            loadingEarlier={false}
            errorCode={null}
            autoFollow={true}
            onAutoFollowChange={vi.fn()}
            onLoadEarlier={vi.fn()}
            onRefresh={vi.fn()}
            onClose={opts.onClose}
            onCopyJsonReport={opts.onCopyJsonReport}
            copiedJsonFeedback={opts.copiedJsonFeedback}
            canOpenRawLog={opts.canOpenRawLog}
            onOpenRawLog={opts.onOpenRawLog}
            clipboardFallback={opts.clipboardFallback}
            onDismissClipboardFallback={opts.onDismissClipboardFallback}
          />
        )}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy JSON Report" }));
    });

    expect(onReadLogTail).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    const parsedJson = JSON.parse(writeTextMock.mock.calls[0][0] as string) as {
      healthState: string;
      logTail: string;
    };
    expect(parsedJson.healthState).toBe("SUSPECTED_DEADLOCK");
    expect(parsedJson.logTail).toContain("C:\\Users\\<USER>\\secret.log");
    expect(parsedJson.logTail).not.toContain("Alice Smith");

    // Clipboard blocked while drawer is open -> Copy Markdown, Copy JSON, and Copy Redacted Log
    // all render inside the task's LiveLogDrawer (never at the top of the workspace) with Dismiss Notice.
    const execCommandMock = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, "execCommand", {
      value: execCommandMock,
      configurable: true,
    });
    writeTextMock.mockRejectedValue(new Error("NotAllowedError"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Markdown Report" }));
    });
    await waitFor(() => {
      expect(screen.getByTestId("drawer-clipboard-fallback")).toBeTruthy();
    });
    expect(screen.queryByTestId("workspace-clipboard-fallback")).toBeNull();
    expect(screen.queryByTestId("task-clipboard-fallback")).toBeNull();
    const mdFallbackArea = screen.getByLabelText(
      "Redacted Markdown report fallback preview",
    ) as HTMLTextAreaElement;
    expect(mdFallbackArea.readOnly).toBe(true);
    expect(mdFallbackArea.value).not.toContain("Alice Smith");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy JSON Report" }));
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Redacted JSON report fallback preview")).toBeTruthy();
    });
    expect(screen.getAllByTestId("drawer-clipboard-fallback")).toHaveLength(1);
    expect(screen.queryByTestId("workspace-clipboard-fallback")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Redacted Log" }));
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Redacted log fallback preview")).toBeTruthy();
    });
    expect(screen.getAllByTestId("drawer-clipboard-fallback")).toHaveLength(1);
    expect(screen.queryByTestId("workspace-clipboard-fallback")).toBeNull();

    fireEvent.click(
      within(screen.getByTestId("drawer-clipboard-fallback")).getByRole("button", {
        name: "Dismiss Notice",
      }),
    );
    expect(screen.queryByTestId("drawer-clipboard-fallback")).toBeNull();

    // Drawer closed -> Copy Markdown Report renders fallback inside the task's footerSlot, not workspace top.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onReadLogTail={onReadLogTail}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Markdown Report" }));
    });
    await waitFor(() => {
      expect(screen.getByTestId("task-clipboard-fallback")).toBeTruthy();
    });
    expect(screen.queryByTestId("workspace-clipboard-fallback")).toBeNull();
    const footerSlot = screen.getByTestId("task-footer-slot");
    expect(
      within(footerSlot).getByLabelText("Redacted Markdown report fallback preview"),
    ).toBeTruthy();
    fireEvent.click(within(footerSlot).getByRole("button", { name: "Dismiss Notice" }));
    expect(screen.queryByTestId("task-clipboard-fallback")).toBeNull();
  });

  it("handles Wakeup Session on aux_pane (with copy fallback on error) and Copy Wakeup Prompt on global", async () => {
    vi.useFakeTimers();
    const task = makeDeadlockTask();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const onSendWakeupMessage = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, errorCode: "HOST_REJECTED_MESSAGE" });

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Wakeup Session" }));
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);
    const sentPrompt = onSendWakeupMessage.mock.calls[0][0] as string;
    expect(sentPrompt.length).toBeLessThanOrEqual(600);
    expect(sentPrompt).not.toContain("Alice Smith");
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain("Wakeup Sent");

    // Advance past 15s cooldown so explicit Resend Wakeup becomes active.
    act(() => {
      vi.advanceTimersByTime(15_000);
    });

    // Second click rejects -> copies prompt and notifies user.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resend Wakeup" }));
    });
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Unable to send wakeup (HOST_REJECTED_MESSAGE) — copied wakeup prompt instead.",
    );

    // Global surface directly copies wakeup prompt without calling sendMessage.
    writeTextMock.mockClear();
    onSendWakeupMessage.mockClear();
    rerender(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={GLOBAL_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Wakeup Prompt" }));
    });
    expect(onSendWakeupMessage).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Copied Wakeup Prompt",
    );
  });

  it("P0 cross-session guardrail: degrades Wakeup to Copy Wakeup Prompt with 0 sendMessage calls when focusSource is hook/pinned or task is foreign", async () => {
    const task = makeDeadlockTask({ conversationId: "conv-target-222" });
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "hook",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    expect(screen.queryByRole("button", { name: "Wakeup Session" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Wakeup Prompt" }));
    });
    expect(onSendWakeupMessage).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("workspace-status-notice").textContent).toContain(
      "Copied Wakeup Prompt",
    );

    // Also verify focusSource="pinned" and host-bound viewing a foreign task both stay copy-safe.
    writeTextMock.mockClear();
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "pinned",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );
    expect(screen.queryByRole("button", { name: "Wakeup Session" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Wakeup Prompt" }));
    });
    expect(onSendWakeupMessage).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);

    // Host bound to conv-host-111 while viewing foreign task in All Sessions -> still copy-safe.
    writeTextMock.mockClear();
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: "conv-host-111",
          focusedSessionIds: ["conv-host-111"],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^All Sessions/ }));
    expect(screen.queryByRole("button", { name: "Wakeup Session" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Wakeup Prompt" }));
    });
    expect(onSendWakeupMessage).not.toHaveBeenCalled();
    expect(writeTextMock).toHaveBeenCalledTimes(1);
  });

  it("enforces 15s anti-spam cooldown after direct Wakeup Session, ignores rapid clicks, and unlocks as Resend Wakeup", async () => {
    vi.useFakeTimers();
    const task = makeDeadlockTask();
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    const readyBtn = screen.getByRole("button", { name: "Wakeup Session" }) as HTMLButtonElement;
    expect(readyBtn.getAttribute("data-wakeup-state")).toBe("ready");
    expect(readyBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(readyBtn);
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    const cooldownBtn = screen.getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    expect(cooldownBtn.disabled).toBe(true);
    expect(cooldownBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    // Rapid click during cooldown must be ignored.
    await act(async () => {
      fireEvent.click(cooldownBtn);
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    // Advance 5s -> countdown ticks down to 10s.
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    const tickingBtn = screen.getByRole("button", {
      name: /Wakeup Sent \(retry in 10s\)/,
    }) as HTMLButtonElement;
    expect(tickingBtn.disabled).toBe(true);
    expect(tickingBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    // Advance remaining 10s -> unlocks with explicit Resend Wakeup state.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    const resendBtn = screen.getByRole("button", { name: "Resend Wakeup" }) as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(false);
    expect(resendBtn.getAttribute("data-wakeup-state")).toBe("resend");

    // Explicit resend sends a second wakeup and re-enters cooldown.
    await act(async () => {
      fireEvent.click(resendBtn);
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(2);
    expect(
      (screen.getByRole("button", { name: /Wakeup Sent \(retry in 15s\)/ }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // When task recovers (wakeupNeeded=false) and later hits a fresh incident, button resets to Wakeup Session.
    const recoveredTask = makeDeadlockTask({
      status: "running",
      health: makeDeadlockHealth({ healthState: "ACTIVE", wakeupNeeded: false }),
    });
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([recoveredTask], {
          focusSource: "host",
          focusedConversationId: recoveredTask.conversationId,
          focusedSessionIds: [recoveredTask.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );
    expect(screen.queryByRole("button", { name: /Wakeup|Resend/ })).toBeNull();

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );
    const freshBtn = screen.getByRole("button", { name: "Wakeup Session" }) as HTMLButtonElement;
    expect(freshBtn.getAttribute("data-wakeup-state")).toBe("ready");
    expect(freshBtn.disabled).toBe(false);
  });

  it("syncs Auto-Escalate send into the matching task's 15s manual wakeup cooldown and transitions to Resend Wakeup", async () => {
    vi.useFakeTimers();
    const task = makeDeadlockTask();
    const compositeId = getTaskCompositeId(task);
    const candidate: EscalationCandidate = {
      taskId: compositeId,
      taskKey: task.taskKey,
      conversationId: task.conversationId,
      rootSessionId: task.conversationId,
      title: task.title,
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupReason: "deadlock_detected",
      probeConfidence: "high",
      severityLevel: 3,
      incidentFingerprint:
        "SUSPECTED_DEADLOCK:GRANDCHILD_HANDLE_LEAK:deadlock_detected:18420::4096",
      firstEligibleAt: "2026-11-28T10:00:00.000Z",
      graceMs: 30_000,
      quietDurationMs: 45_000,
      listeningPorts: [3000],
      suggestedPrompt: "[AGY Vitals] Auto-escalate wakeup prompt",
    };
    const escalation: EscalationSnapshotState = {
      enabled: true,
      countdownSeconds: 5,
      taskCooldownMs: 600_000,
      sessionCooldownMs: 180_000,
      maxPerSession: 3,
      readyCandidates: [candidate],
      sessions: {
        [task.conversationId]: {
          rootSessionId: task.conversationId,
          escalationCount: 0,
          maxPerSession: 3,
          circuitBreakerTripped: false,
        },
      },
    };
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });
    const onRecordEscalation = vi.fn().mockResolvedValue({ ok: true });

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
          escalation,
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
        onRecordEscalation={onRecordEscalation}
      />,
    );

    expect(screen.getByRole("button", { name: "Wakeup Session" })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send Escalation Now" }));
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);
    expect(onRecordEscalation).toHaveBeenCalledTimes(1);

    const cooldownBtn = screen.getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    expect(cooldownBtn.disabled).toBe(true);
    expect(cooldownBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    const resendBtn = screen.getByRole("button", { name: "Resend Wakeup" }) as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(false);
    expect(resendBtn.getAttribute("data-wakeup-state")).toBe("resend");
  });

  it("keeps copy-only Copy Wakeup Prompt always clickable without cooldown lock", async () => {
    vi.useFakeTimers();
    const task = makeDeadlockTask();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });

    render(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={GLOBAL_CAPABILITIES}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    const copyBtn = screen.getByRole("button", { name: "Copy Wakeup Prompt" }) as HTMLButtonElement;
    expect(copyBtn.getAttribute("data-wakeup-state")).toBe("copy");
    expect(copyBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(copyBtn);
    });
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(onSendWakeupMessage).not.toHaveBeenCalled();

    // Remains immediately clickable (no cooldown lock).
    const copyBtnAfter = screen.getByRole("button", {
      name: "Copy Wakeup Prompt",
    }) as HTMLButtonElement;
    expect(copyBtnAfter.getAttribute("data-wakeup-state")).toBe("copy");
    expect(copyBtnAfter.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(copyBtnAfter);
    });
    expect(writeTextMock).toHaveBeenCalledTimes(2);
  });

  it("enforces 15s cooldown and Resend Wakeup in KillConfirmBar receipt even after task transitions to Failed across snapshot refreshes, and cleans up on Dismiss Receipt", async () => {
    vi.useFakeTimers();
    const initialTask = makeDeadlockTask();
    const clearedResult: RescueKillTreeResult = {
      ok: true,
      status: "killed",
      taskKey: initialTask.taskKey,
      conversationId: initialTask.conversationId,
      platform: "win32",
      summary: "Terminated process tree.",
      pidResults: [{ pid: 18420, name: "node.exe", status: "killed", exitCode: 0 }],
      auditLogged: true,
      executedAt: "2026-11-28T10:03:00.000Z",
    };

    const onKillProcessTree = vi.fn().mockResolvedValue(clearedResult);
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });

    const makeHostSnapshot = (task: TelemetryTask) =>
      makeSnapshot([task], {
        focusSource: "host",
        focusedConversationId: task.conversationId,
        focusedSessionIds: [task.conversationId],
      });

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeHostSnapshot(initialTask)}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Terminate Process Tree" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm Kill Tree" }));
    });

    const receiptBar = screen.getByTestId("kill-receipt-bar");
    expect(within(receiptBar).getByRole("button", { name: "Wakeup Session" })).toBeTruthy();

    // Task transitions to terminal Failed (wakeupNeeded: false) on the next 2.5s snapshot poll.
    const failedTask = makeDeadlockTask({
      status: "failed",
      health: makeDeadlockHealth({
        healthState: "FAILED",
        wakeupNeeded: false,
        wakeupReason: undefined,
        processTree: undefined,
        listeningPorts: [],
      }),
    });

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeHostSnapshot(failedTask)}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    // Click Wakeup Session inside green receipt -> receipt stays open, button enters 15s cooldown.
    const receiptWakeupBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: "Wakeup Session",
    }) as HTMLButtonElement;
    expect(receiptWakeupBtn.getAttribute("data-wakeup-state")).toBe("ready");

    await act(async () => {
      fireEvent.click(receiptWakeupBtn);
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    const cooldownBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    expect(cooldownBtn.disabled).toBe(true);
    expect(cooldownBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    // Push multiple Failed snapshot refreshes at 2.5s and 5s -> cooldown must NOT be wiped.
    act(() => {
      vi.advanceTimersByTime(2_500);
    });
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeHostSnapshot(
          makeDeadlockTask({
            status: "failed",
            health: makeDeadlockHealth({
              healthState: "FAILED",
              wakeupNeeded: false,
              wakeupReason: undefined,
              processTree: undefined,
              listeningPorts: [],
              evaluatedAt: "2026-11-28T10:03:02.500Z",
            }),
          }),
        )}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    const midCooldownBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: /Wakeup Sent \(retry in 13s\)/,
    }) as HTMLButtonElement;
    expect(midCooldownBtn.disabled).toBe(true);
    expect(midCooldownBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    await act(async () => {
      fireEvent.click(midCooldownBtn);
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(2_500);
    });
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeHostSnapshot(
          makeDeadlockTask({
            status: "failed",
            health: makeDeadlockHealth({
              healthState: "FAILED",
              wakeupNeeded: false,
              wakeupReason: undefined,
              processTree: undefined,
              listeningPorts: [],
              evaluatedAt: "2026-11-28T10:03:05.000Z",
            }),
          }),
        )}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    const tenSecBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: /Wakeup Sent \(retry in 10s\)/,
    }) as HTMLButtonElement;
    expect(tenSecBtn.disabled).toBe(true);
    expect(tenSecBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    // Advance remaining 10s -> receipt button unlocks as Resend Wakeup.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    const resendBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: "Resend Wakeup",
    }) as HTMLButtonElement;
    expect(resendBtn.disabled).toBe(false);
    expect(resendBtn.getAttribute("data-wakeup-state")).toBe("resend");

    // Clicking Resend Wakeup sends a second wakeup and re-enters 15s cooldown.
    await act(async () => {
      fireEvent.click(resendBtn);
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(2);
    const secondCooldownBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    expect(secondCooldownBtn.disabled).toBe(true);
    expect(secondCooldownBtn.getAttribute("data-wakeup-state")).toBe("cooldown");

    // Dismiss Receipt closes receipt and cleans up wakeupSentAtByTaskId for Failed task.
    fireEvent.click(
      within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
        name: "Dismiss Receipt",
      }),
    );
    expect(screen.queryByTestId("kill-receipt-bar")).toBeNull();

    // Re-entering a fresh incident (wakeupNeeded: true) renders ready Wakeup Session instead of Resend Wakeup or cooldown.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeHostSnapshot(initialTask)}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );
    const freshActionBtn = within(screen.getByTestId("task-action-bar")).getByRole("button", {
      name: "Wakeup Session",
    }) as HTMLButtonElement;
    expect(freshActionBtn.getAttribute("data-wakeup-state")).toBe("ready");
    expect(freshActionBtn.disabled).toBe(false);
  });

  it("blocks duplicate in-flight wakeup requests on rapid double-clicks inside KillConfirmBar", async () => {
    const task = makeDeadlockTask();
    const clearedResult: RescueKillTreeResult = {
      ok: true,
      status: "killed",
      taskKey: task.taskKey,
      conversationId: task.conversationId,
      platform: "win32",
      summary: "Terminated process tree.",
      pidResults: [{ pid: 18420, name: "node.exe", status: "killed", exitCode: 0 }],
      auditLogged: true,
      executedAt: "2026-11-28T10:03:00.000Z",
    };

    let resolveWakeup!: (value: { ok: boolean }) => void;
    const pendingWakeup = new Promise<{ ok: boolean }>((resolve) => {
      resolveWakeup = resolve;
    });
    const onKillProcessTree = vi.fn().mockResolvedValue(clearedResult);
    const onSendWakeupMessage = vi.fn().mockImplementation(() => pendingWakeup);

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Terminate Process Tree" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm Kill Tree" }));
    });

    const receiptBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: "Wakeup Session",
    }) as HTMLButtonElement;

    await act(async () => {
      fireEvent.click(receiptBtn);
      fireEvent.click(receiptBtn);
    });

    expect(receiptBtn.disabled).toBe(true);
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWakeup({ ok: true });
      await pendingWakeup;
    });

    const cooldownBtn = within(screen.getByTestId("kill-receipt-bar")).getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    expect(cooldownBtn.disabled).toBe(true);
    expect(cooldownBtn.getAttribute("data-wakeup-state")).toBe("cooldown");
  });

  it("synchronizes 15s cooldown and Resend Wakeup between KillConfirmBar receipt and inline TaskActionBar when wakeupNeeded remains true", async () => {
    vi.useFakeTimers();
    const task = makeDeadlockTask();
    const clearedResult: RescueKillTreeResult = {
      ok: true,
      status: "killed",
      taskKey: task.taskKey,
      conversationId: task.conversationId,
      platform: "win32",
      summary: "Terminated process tree.",
      pidResults: [{ pid: 18420, name: "node.exe", status: "killed", exitCode: 0 }],
      auditLogged: true,
      executedAt: "2026-11-28T10:03:00.000Z",
    };

    const onKillProcessTree = vi.fn().mockResolvedValue(clearedResult);
    const onSendWakeupMessage = vi.fn().mockResolvedValue({ ok: true });

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([task], {
          focusSource: "host",
          focusedConversationId: task.conversationId,
          focusedSessionIds: [task.conversationId],
        })}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={AUX_CAPABILITIES}
        onKillProcessTree={onKillProcessTree}
        onSendWakeupMessage={onSendWakeupMessage}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Terminate Process Tree" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm Kill Tree" }));
    });

    const receiptBar = screen.getByTestId("kill-receipt-bar");
    const actionBar = screen.getByTestId("task-action-bar");

    await act(async () => {
      fireEvent.click(within(receiptBar).getByRole("button", { name: "Wakeup Session" }));
    });
    expect(onSendWakeupMessage).toHaveBeenCalledTimes(1);

    const receiptCooldown = within(receiptBar).getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    const actionCooldown = within(actionBar).getByRole("button", {
      name: /Wakeup Sent \(retry in 15s\)/,
    }) as HTMLButtonElement;
    expect(receiptCooldown.disabled).toBe(true);
    expect(receiptCooldown.getAttribute("data-wakeup-state")).toBe("cooldown");
    expect(actionCooldown.disabled).toBe(true);
    expect(actionCooldown.getAttribute("data-wakeup-state")).toBe("cooldown");

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    const receiptResend = within(receiptBar).getByRole("button", {
      name: "Resend Wakeup",
    }) as HTMLButtonElement;
    const actionResend = within(actionBar).getByRole("button", {
      name: "Resend Wakeup",
    }) as HTMLButtonElement;
    expect(receiptResend.disabled).toBe(false);
    expect(receiptResend.getAttribute("data-wakeup-state")).toBe("resend");
    expect(actionResend.disabled).toBe(false);
    expect(actionResend.getAttribute("data-wakeup-state")).toBe("resend");
  });

  it("renders AttachedContextPillBar single-line controls, stale badge, collapsible monospaced preview, and callbacks", () => {
    const onChangeGranularity = vi.fn();
    const onRefresh = vi.fn();
    const onClear = vi.fn();

    const { rerender } = render(
      <AttachedContextPillBar
        pill={{
          targetKind: "task",
          taskId: "conv-1::task-7",
          label: "Stuck Dev Server",
          granularity: "compact",
          text: "[AGY Vitals Diagnostic Context] task=conv-1/task-7\nstate=SUSPECTED_DEADLOCK",
          bytes: 82,
          fingerprint: "fp-1",
          hostConversationId: "conv-1",
        }}
        isStale={false}
        onChangeGranularity={onChangeGranularity}
        onRefresh={onRefresh}
        onClear={onClear}
      />,
    );

    const bar = screen.getByTestId("attached-context-pill-bar");
    expect(bar.getAttribute("role")).toBeNull();
    expect(bar.getAttribute("aria-live")).toBeNull();
    const statusSummary = within(bar).getByRole("status");
    expect(statusSummary.getAttribute("aria-live")).toBe("polite");
    expect(statusSummary.textContent).toContain("Attached: Stuck Dev Server");
    expect(screen.getByTestId("context-pill-bytes").textContent).toBe("82 B");
    expect(screen.queryByTestId("context-pill-stale-badge")).toBeNull();
    expect(screen.queryByTestId("context-pill-preview")).toBeNull();

    const compactBtn = screen.getByRole("button", { name: "Compact" });
    const withTailBtn = screen.getByRole("button", { name: "With Log Tail" });
    expect(compactBtn.getAttribute("aria-pressed")).toBe("true");
    expect(withTailBtn.getAttribute("aria-pressed")).toBe("false");

    // Clicking already active granularity does not re-fire; clicking inactive switches.
    fireEvent.click(compactBtn);
    expect(onChangeGranularity).not.toHaveBeenCalled();
    fireEvent.click(withTailBtn);
    expect(onChangeGranularity).toHaveBeenCalledWith("with_log_tail");

    // Toggle collapsible preview.
    const previewBtn = screen.getByRole("button", { name: "Preview" });
    expect(previewBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(previewBtn);
    const previewPre = screen.getByTestId("context-pill-preview");
    expect(previewPre.tagName).toBe("PRE");
    expect(previewPre.textContent).toContain("[AGY Vitals Diagnostic Context]");
    expect(screen.getByRole("button", { name: "Hide Preview" }).getAttribute("aria-expanded")).toBe(
      "true",
    );

    // Stale snapshot highlights Refresh and displays stale badge.
    rerender(
      <AttachedContextPillBar
        pill={{
          targetKind: "session_alerts",
          label: "Session Alerts (3)",
          alertCount: 3,
          granularity: "with_log_tail",
          text: "[AGY Vitals Session Alerts Context] alerts=3",
          bytes: 512,
          fingerprint: "fp-2",
        }}
        isStale={true}
        onChangeGranularity={onChangeGranularity}
        onRefresh={onRefresh}
        onClear={onClear}
      />,
    );

    expect(bar.textContent).toContain("Attached: Session Alerts (3)");
    expect(screen.getByTestId("context-pill-stale-badge").textContent).toBe("Snapshot Updated");
    const refreshBtn = screen.getByRole("button", { name: "Refresh" });
    expect(refreshBtn.getAttribute("data-stale")).toBe("true");
    expect(refreshBtn.className).toContain("border-status-warn-border");

    fireEvent.click(refreshBtn);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("exposes TaskActionBar Attach Context for all task states on aux_pane/inline (2 buttons on inline), hides on global, and renders TaskCapsuleRow highlight", () => {
    const onAttachContext = vi.fn();
    const onCopyMarkdownReport = vi.fn();
    const activeTask = makeDeadlockTask({
      taskKey: "conv-1/active",
      status: "running",
      health: makeDeadlockHealth({ healthState: "ACTIVE", wakeupNeeded: false }),
    });
    const doneTask = makeDeadlockTask({
      taskKey: "conv-1/done",
      status: "completed",
      health: makeDeadlockHealth({ healthState: "DONE", wakeupNeeded: false }),
    });

    const auxCaps = {
      canCallServerTools: true,
      canSendMessage: true,
      canUpdateModelContext: true,
      canToggleAuxPane: true,
      canOpenLinks: true,
      isGlobalSurface: false,
      supportsSettings: true,
    };

    const { rerender, container } = render(
      <TaskActionBar
        task={activeTask}
        surface="inline"
        surfaceCaps={auxCaps}
        canDirectAttachContext={true}
        attachedContext={false}
        confirmingKill={false}
        onAttachContext={onAttachContext}
        onCopyMarkdownReport={onCopyMarkdownReport}
      />,
    );

    const inlineBar = screen.getByTestId("task-action-bar");
    expect(within(inlineBar).getAllByRole("button")).toHaveLength(2);
    const attachBtn = within(inlineBar).getByRole("button", { name: "Attach Context" });
    expect(attachBtn.className).toContain("h-8 w-8");
    fireEvent.click(attachBtn);
    expect(onAttachContext).toHaveBeenCalledWith(activeTask);

    // Completed task on aux_pane with attachedContext=true and direct attach shows Refresh Attached Context active styling.
    rerender(
      <TaskActionBar
        task={doneTask}
        surface="aux_pane"
        surfaceCaps={auxCaps}
        canDirectAttachContext={true}
        attachedContext={true}
        confirmingKill={false}
        onAttachContext={onAttachContext}
        onCopyMarkdownReport={onCopyMarkdownReport}
      />,
    );
    const reattachBtn = screen.getByRole("button", { name: "Refresh Attached Context" });
    expect(reattachBtn.getAttribute("data-attached-context")).toBe("true");
    expect(reattachBtn.className).toContain("border-status-info-border");
    expect(reattachBtn.className).toContain("bg-status-info-bg");

    // Non-host-bound / unsupported capability switches to Copy Diagnostic Context icon button.
    rerender(
      <TaskActionBar
        task={doneTask}
        surface="inline"
        surfaceCaps={auxCaps}
        canDirectAttachContext={false}
        attachedContext={false}
        confirmingKill={false}
        onAttachContext={onAttachContext}
        onCopyMarkdownReport={onCopyMarkdownReport}
      />,
    );
    expect(within(screen.getByTestId("task-action-bar")).getAllByRole("button")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Copy Diagnostic Context" })).toBeTruthy();

    // Global surface hides Attach Context entirely.
    rerender(
      <TaskActionBar
        task={activeTask}
        surface="global"
        surfaceCaps={{ ...auxCaps, isGlobalSurface: true, canUpdateModelContext: false }}
        canDirectAttachContext={false}
        confirmingKill={false}
        onAttachContext={onAttachContext}
        onCopyMarkdownReport={onCopyMarkdownReport}
      />,
    );
    expect(
      screen.queryByRole("button", { name: /Attach Context|Copy Diagnostic Context/ }),
    ).toBeNull();

    // TaskCapsuleRow attachedContext active highlight (unselected vs selected).
    rerender(
      <TaskCapsuleRow
        task={activeTask}
        selected={false}
        attachedContext={true}
        onSelect={vi.fn()}
      />,
    );
    const rowEl = container.querySelector("[data-attached-context='true']") as HTMLElement;
    expect(rowEl).toBeTruthy();
    expect(rowEl.className).toContain("border-status-info-border");
    expect(rowEl.className).toContain("bg-status-info-bg");
  });
});
