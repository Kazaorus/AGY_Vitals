import type { App } from "@modelcontextprotocol/ext-apps";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_HYGIENE_RULES,
  type ConversationServiceStatus,
  getTaskCompositeId,
  type HostContextSnapshot,
  MCP_TOOL_NAMES,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared";
import { useMcpApp } from "../../src/ui/bridge/use-mcp-app";
import { LiveLogDrawer } from "../../src/ui/components/LiveLogDrawer";
import { SurfaceHeader } from "../../src/ui/components/SurfaceHeader";
import {
  formatSessionHeaderLabel,
  TelemetryWorkspace,
} from "../../src/ui/components/TelemetryWorkspace";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
    taskKey: "conv-1:step-1",
    conversationId: "conv-1111-2222-3333",
    taskStepIndex: 1,
    title: "Vitest runner",
    commandLine: "npm run test:ui",
    startedAt: "2026-11-27T01:00:00.000Z",
    status: "running",
    logPath: "C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-1.log",
    logExists: true,
    logBytes: 49356,
    lastLogGrowthAt: "2026-11-27T01:05:00.000Z",
    quietDurationMs: 74_000,
    recentBytesPerSec: 2458,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeSnapshot(
  tasks: TelemetryTask[],
  conversationStatus: ConversationServiceStatus = {
    mode: "ls_and_fs",
    lastAttemptAt: "2026-11-27T01:05:00.000Z",
    lastSuccessAt: "2026-11-27T01:05:00.000Z",
    endpoint: "http://localhost:5387",
  },
): TelemetrySnapshot {
  const bySession = new Map<string, TelemetryTask[]>();
  for (const task of tasks) {
    const existing = bySession.get(task.conversationId) ?? [];
    existing.push(task);
    bySession.set(task.conversationId, existing);
  }

  return {
    schemaVersion: 1,
    generatedAt: "2026-11-27T01:05:05.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus,
    summary: {
      activeSessionCount: bySession.size,
      totalTaskCount: tasks.length,
      runningTaskCount: tasks.filter((t) => t.status === "running").length,
      silentTaskCount: tasks.filter((t) => t.status === "silent").length,
      discrepancyCount: tasks.filter((t) => t.dualSource.hasDiscrepancy).length,
      undeliveredCount: tasks.reduce((acc, t) => acc + t.undeliveredCount, 0),
    },
    sessions: Array.from(bySession.entries()).map(([conversationId, sessionTasks]) => ({
      conversationId,
      title: sessionTasks[0]?.sessionTitle ?? `Workspace ${conversationId.slice(0, 6)}`,
      lsRunState: sessionTasks[0]?.dualSource.lsRunState,
      lastActivityAt: "2026-11-27T01:05:00.000Z",
      undeliveredCount: sessionTasks[0]?.undeliveredCount ?? 0,
      subagents: [],
      tasks: sessionTasks,
    })),
    tasks,
  };
}

describe("SurfaceHeader FS-Only capsule and backward compatibility", () => {
  it("renders lightweight FS-Only badge in fs_only mode with accessible dialog and Retry Connection (D-08)", () => {
    const onRetryConversation = vi.fn();
    const fsOnlyStatus: ConversationServiceStatus = {
      mode: "fs_only",
      degradedReason: "timeout",
      degradedDetail: "Connect RPC timed out after 2000ms",
      lastAttemptAt: "2026-11-27T01:04:55.000Z",
      lastSuccessAt: "2026-11-27T00:50:00.000Z",
      endpoint: "http://localhost:5387",
    };

    render(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        diagnosticsExpanded={false}
        onRefresh={vi.fn()}
        onToggleDiagnostics={vi.fn()}
        conversationStatus={fsOnlyStatus}
        onRetryConversation={onRetryConversation}
        refreshLabel="Refresh Telemetry"
      />,
    );

    const badgeButton = screen.getByRole("button", { name: "FS-Only" });
    expect(badgeButton).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(badgeButton);
    const dialog = screen.getByRole("dialog", { name: "FS-Only Degradation Details" });
    expect(dialog.textContent).toContain("FS-Only Mode Active");
    expect(dialog.textContent).toContain("Local .system_generated/ telemetry is running normally.");
    expect(dialog.textContent).toContain("timed out after 2s");
    expect(dialog.textContent).toContain("2026-11-27T01:04:55.000Z");

    const retryBtn = within(dialog).getByRole("button", { name: "Retry Connection" });
    expect(retryBtn.className).toContain("bg-accent");
    fireEvent.click(retryBtn);
    expect(onRetryConversation).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("frames missing_env as healthy FS-Only Mode Active with calm secondary Retry Connection button", () => {
    const onRetryConversation = vi.fn();
    const missingEnvStatus: ConversationServiceStatus = {
      mode: "fs_only",
      degradedReason: "missing_env",
      degradedDetail:
        "Missing required environment variable(s): ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN",
      lastAttemptAt: "2026-11-27T05:00:00.000Z",
    };

    render(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        diagnosticsExpanded={false}
        onRefresh={vi.fn()}
        onToggleDiagnostics={vi.fn()}
        conversationStatus={missingEnvStatus}
        onRetryConversation={onRetryConversation}
        refreshLabel="Refresh Telemetry"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "FS-Only" }));
    const dialog = screen.getByRole("dialog", { name: "FS-Only Degradation Details" });
    expect(dialog.textContent).toContain("FS-Only Mode Active");
    expect(dialog.textContent).toContain("Local .system_generated/ telemetry is running normally.");
    expect(dialog.textContent).toContain("Optional ConversationService enrichment is inactive");
    expect(dialog.textContent).toContain("Optional LS Bridge");
    expect(dialog.textContent).toContain(
      "Not injected: ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN",
    );

    const statusLine = within(dialog).getByText(
      "Local .system_generated/ telemetry is running normally.",
    );
    expect(statusLine.parentElement?.className).toContain("text-status-ok");

    const retryBtn = within(dialog).getByRole("button", { name: "Retry Connection" });
    expect(retryBtn.className).toContain("bg-surface-2");
    expect(retryBtn.className).toContain("border-line-1");
    expect(retryBtn.className).not.toContain("bg-accent");
  });

  it("hides FS-Only badge in ls_and_fs mode, preserves Phase 1 default refresh label, and hides theme pill on inline", () => {
    const { rerender } = render(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        diagnosticsExpanded={false}
        onRefresh={vi.fn()}
        onToggleDiagnostics={vi.fn()}
        conversationStatus={{
          mode: "ls_and_fs",
          lastAttemptAt: "2026-11-27T01:05:00.000Z",
        }}
      />,
    );

    expect(screen.queryByRole("button", { name: "FS-Only" })).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh Host Snapshot" })).toBeTruthy();
    expect(screen.getByText("Dark")).toBeTruthy();

    rerender(
      <SurfaceHeader
        surface="inline"
        theme="light"
        diagnosticsExpanded={false}
        onRefresh={vi.fn()}
        onToggleDiagnostics={vi.fn()}
        refreshLabel="Refresh Telemetry"
      />,
    );

    expect(screen.getByRole("button", { name: "Refresh Telemetry" }).getAttribute("title")).toBe(
      "Refresh Telemetry",
    );
    expect(screen.queryByText("Light")).toBeNull();
  });
});

describe("TelemetryWorkspace states, discrepancy sorting, and multi-surface layout", () => {
  it("renders empty state, loading skeleton, and error banner matching Copywriting Contract", () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={null}
        loading={true}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Telemetry Summary" }).getAttribute("aria-busy"),
    ).toBe("true");
    expect(
      screen.getByRole("region", { name: "Active Background Tasks" }).getAttribute("aria-busy"),
    ).toBe("true");

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByText("No Active Background Tasks")).toBeTruthy();
    expect(
      screen.getByText(
        /No background commands or subagent tasks detected within the active 24-hour/,
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh Telemetry" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={null}
        loading={false}
        errorCode="E_BRIDGE_TIMEOUT"
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Telemetry fetch failed (E_BRIDGE_TIMEOUT).");
    fireEvent.click(within(alert).getByRole("button", { name: "Refresh Telemetry" }));
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("pins discrepancy tasks first, displays monospace metrics triplet, and dims tasks without log files", () => {
    const normalRunningTask = makeTask({
      taskKey: "conv-1:running",
      title: "Active Dev Server",
      commandLine: "npm run dev",
      status: "running",
      lastLogGrowthAt: "2026-11-27T01:05:00.000Z",
      quietDurationMs: 2_000,
      logBytes: 12_288,
      recentBytesPerSec: 1_024,
    });

    const discrepancyCompletedTask = makeTask({
      taskKey: "conv-1:discrepancy",
      title: "Build Bundle",
      commandLine: "npm run build",
      status: "completed",
      lastLogGrowthAt: "2026-11-27T01:02:00.000Z",
      quietDurationMs: 74_000,
      logBytes: 49_356,
      recentBytesPerSec: 0,
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "completed",
        hasDiscrepancy: true,
        discrepancy: {
          kind: "ls_running_fs_completed",
          label: "LS: RUNNING / FS: Completed",
          detail: "Process exited cleanly on disk while ConversationService still reports RUNNING.",
          severity: "warn",
        },
      },
    });

    const noLogPendingTask = makeTask({
      taskKey: "conv-1:nolog",
      title: "Queued Subagent",
      commandLine: undefined,
      status: "pending",
      lastLogGrowthAt: undefined,
      logExists: false,
      logBytes: 0,
      quietDurationMs: 0,
      recentBytesPerSec: 0,
    });

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([normalRunningTask, discrepancyCompletedTask, noLogPendingTask])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const taskButtons = screen
      .getAllByRole("button")
      .filter((btn) => btn.hasAttribute("data-task-key"));
    expect(taskButtons.map((btn) => btn.getAttribute("data-task-key"))).toEqual([
      "conv-1:discrepancy",
      "conv-1:running",
      "conv-1:nolog",
    ]);

    expect(screen.getByText("LS: RUNNING / FS: Completed")).toBeTruthy();
    expect(screen.getByText("Quiet 1m 14s")).toBeTruthy();
    expect(screen.getByText("48.2 KB")).toBeTruthy();
    expect(screen.getByText("+1.0 KB/s")).toBeTruthy();
    expect(screen.getByRole("button", { name: /All\s*3/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Alerts\s*1/ })).toBeTruthy();
    expect(screen.getByText("No log yet")).toBeTruthy();
    expect(taskButtons[1].querySelector(".vitals-dot-active")).not.toBeNull();
  });

  it("groups by session on global surface without conversation-bound wake controls", () => {
    const t1 = makeTask({
      taskKey: "s1:t1",
      conversationId: "aaaa1111-bbbb-2222",
      sessionTitle: "Auth Refactor",
      dualSource: { lsRunState: "RUN_STATE_RUNNING", fsStatus: "running", hasDiscrepancy: false },
    });
    const t2 = makeTask({
      taskKey: "s2:t2",
      conversationId: "cccc3333-dddd-4444",
      sessionTitle: "Build Fix",
      status: "failed",
      dualSource: {
        lsRunState: "RUN_STATE_IDLE",
        fsStatus: "failed",
        hasDiscrepancy: false,
      },
    });

    const { container } = render(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext({ displayMode: "fullscreen" })}
        snapshot={makeSnapshot([t1, t2])}
        loading={false}
        errorCode={null}
        selectedTaskId={getTaskCompositeId(t1)}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        renderDrawer={(task, opts) => (
          <div data-testid="mock-drawer" data-mode={opts.mode}>
            Drawer for {task.taskKey}
          </div>
        )}
      />,
    );

    const tasksRegion = screen.getByRole("region", { name: "Active Background Tasks" });
    expect(within(tasksRegion).getByText("Auth Refactor · aaaa1111")).toBeTruthy();
    expect(within(tasksRegion).getByText("Build Fix · cccc3333")).toBeTruthy();
    expect(within(tasksRegion).getByText("LS: Running")).toBeTruthy();
    expect(within(tasksRegion).getByText("LS: Idle")).toBeTruthy();
    expect(screen.getByTestId("mock-drawer").getAttribute("data-mode")).toBe("side");
    expect(container.textContent).not.toMatch(/send message|wake session/i);
  });

  it("caps inline surface at 5 tasks with Show N More Tasks and Backstop long-text on 320px width", () => {
    const longCommand =
      "npx vitest run --reporter=verbose --config=vitest.config.ts --very-long-unbroken-argument-segment-for-narrow-320px-viewport-testing";
    const sevenTasks = Array.from({ length: 7 }, (_, i) =>
      makeTask({
        taskKey: `inline:task-${i + 1}`,
        title: `Task ${i + 1}`,
        commandLine: i === 0 ? longCommand : `echo step-${i + 1}`,
      }),
    );

    const onSelectTask = vi.fn();
    const { rerender } = render(
      <div style={{ width: "320px" }}>
        <TelemetryWorkspace
          surface="inline"
          hostContext={makeHostContext({ maxHeight: 600 })}
          snapshot={makeSnapshot(sevenTasks)}
          loading={false}
          errorCode={null}
          selectedTaskId={null}
          onSelectTask={onSelectTask}
          onRefresh={vi.fn()}
          renderDrawer={(task, opts) => (
            <div data-testid="inline-drawer" data-max-height={opts.inlineMaxHeightPx}>
              {task.taskKey}
            </div>
          )}
        />
      </div>,
    );

    const visibleButtonsBefore = screen
      .getAllByRole("button")
      .filter((btn) => btn.hasAttribute("data-task-key"));
    expect(visibleButtonsBefore).toHaveLength(5);

    const longSummary = screen.getByTitle(`Task 1 — ${longCommand}`);
    expect(longSummary.className).toContain("truncate");
    expect(longSummary.className).toContain("min-w-0");

    fireEvent.click(screen.getByRole("button", { name: "Show 2 More Tasks" }));
    const visibleButtonsAfter = screen
      .getAllByRole("button")
      .filter((btn) => btn.hasAttribute("data-task-key"));
    expect(visibleButtonsAfter).toHaveLength(7);

    fireEvent.click(visibleButtonsAfter[0]);
    expect(onSelectTask).toHaveBeenCalledWith(sevenTasks[0]);

    rerender(
      <div style={{ width: "320px" }}>
        <TelemetryWorkspace
          surface="inline"
          hostContext={makeHostContext({ maxHeight: 600 })}
          snapshot={makeSnapshot(sevenTasks)}
          loading={false}
          errorCode={null}
          selectedTaskId={getTaskCompositeId(sevenTasks[0])}
          onSelectTask={onSelectTask}
          onRefresh={vi.fn()}
          renderDrawer={(task, opts) => (
            <div data-testid="inline-drawer" data-max-height={opts.inlineMaxHeightPx}>
              {task.taskKey}
            </div>
          )}
        />
      </div>,
    );

    const inlineDrawer = screen.getByTestId("inline-drawer");
    expect(inlineDrawer.getAttribute("data-max-height")).toBe("240");
    expect(visibleButtonsAfter[0].getAttribute("aria-expanded")).toBe("true");
  });

  it("expands LiveLogDrawer in-place directly beneath the clicked TaskCapsuleRow on aux_pane and toggles closed on second click", () => {
    const tasks = [
      makeTask({
        taskKey: "aux:task-1",
        title: "First Background Task",
        lastLogGrowthAt: "2026-11-27T01:05:00.000Z",
      }),
      makeTask({
        taskKey: "aux:task-2",
        title: "Second Background Task",
        lastLogGrowthAt: "2026-11-27T01:04:00.000Z",
      }),
      makeTask({
        taskKey: "aux:task-3",
        title: "Third Background Task",
        lastLogGrowthAt: "2026-11-27T01:03:00.000Z",
      }),
    ];

    const onSelectTask = vi.fn();
    const renderAux = (selectedTaskId: string | null) => (
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot(tasks)}
        loading={false}
        errorCode={null}
        selectedTaskId={selectedTaskId}
        onSelectTask={onSelectTask}
        onRefresh={vi.fn()}
        renderDrawer={(task, opts) => (
          <aside
            aria-label="Live Log Drawer"
            data-testid="aux-drawer"
            data-mode={opts.mode}
            data-task-key={task.taskKey}
          >
            Drawer for {task.taskKey}
          </aside>
        )}
      />
    );

    const { container, rerender } = render(renderAux(null));

    const firstRowBtn = screen.getByRole("button", { name: /First Background Task/ });
    fireEvent.click(firstRowBtn);
    expect(onSelectTask).toHaveBeenCalledWith(tasks[0]);

    rerender(renderAux(getTaskCompositeId(tasks[0])));

    const drawersAfterFirstSelect = screen.getAllByTestId("aux-drawer");
    expect(drawersAfterFirstSelect).toHaveLength(1);
    expect(drawersAfterFirstSelect[0].getAttribute("data-mode")).toBe("bottom");

    const firstTaskItem = container.querySelector(
      `[data-task-item="${getTaskCompositeId(tasks[0])}"]`,
    ) as HTMLElement;
    const secondTaskItem = container.querySelector(
      `[data-task-item="${getTaskCompositeId(tasks[1])}"]`,
    ) as HTMLElement;
    const tasksSection = screen.getByRole("region", { name: "Active Background Tasks" });

    // Drawer is mounted directly inside the clicked task item right after its row button,
    // NOT after all task rows at the bottom of the workspace.
    expect(within(firstTaskItem).getByTestId("aux-drawer")).toBeTruthy();
    expect(firstTaskItem.children[1]).toBe(drawersAfterFirstSelect[0]);
    expect(within(secondTaskItem).queryByTestId("aux-drawer")).toBeNull();
    expect(tasksSection.nextElementSibling).toBeNull();

    // Clicking another row moves the in-place drawer directly beneath that row.
    fireEvent.click(screen.getByRole("button", { name: /Second Background Task/ }));
    expect(onSelectTask).toHaveBeenLastCalledWith(tasks[1]);
    rerender(renderAux(getTaskCompositeId(tasks[1])));

    expect(within(firstTaskItem).queryByTestId("aux-drawer")).toBeNull();
    expect(within(secondTaskItem).getByTestId("aux-drawer")).toBeTruthy();
    expect(secondTaskItem.children[1]).toBe(screen.getByTestId("aux-drawer"));

    // Clicking the currently selected row again toggles it closed.
    fireEvent.click(screen.getByRole("button", { name: /Second Background Task/ }));
    expect(onSelectTask).toHaveBeenLastCalledWith(null);
    rerender(renderAux(null));
    expect(screen.queryByTestId("aux-drawer")).toBeNull();
  });

  it("switches global surface from right-side split drawer to in-place under-row expansion below 800px without duplicate drawers", () => {
    const originalInnerWidth = window.innerWidth;
    const task1 = makeTask({
      taskKey: "g:1",
      conversationId: "aaaa1111-bbbb-2222",
      sessionTitle: "Auth Refactor",
    });
    const task2 = makeTask({
      taskKey: "g:2",
      conversationId: "aaaa1111-bbbb-2222",
      sessionTitle: "Auth Refactor",
    });

    try {
      Object.defineProperty(window, "innerWidth", {
        value: 640,
        writable: true,
        configurable: true,
      });

      const { container } = render(
        <TelemetryWorkspace
          surface="global"
          hostContext={makeHostContext({ displayMode: "fullscreen" })}
          snapshot={makeSnapshot([task1, task2])}
          loading={false}
          errorCode={null}
          selectedTaskId={getTaskCompositeId(task1)}
          onSelectTask={vi.fn()}
          onRefresh={vi.fn()}
          renderDrawer={(task, opts) => (
            <aside aria-label="Live Log Drawer" data-testid="global-drawer" data-mode={opts.mode}>
              Drawer for {task.taskKey}
            </aside>
          )}
        />,
      );

      const drawers = screen.getAllByTestId("global-drawer");
      expect(drawers).toHaveLength(1);
      expect(drawers[0].getAttribute("data-mode")).toBe("bottom");
      const firstItem = container.querySelector(
        `[data-task-item="${getTaskCompositeId(task1)}"]`,
      ) as HTMLElement;
      expect(within(firstItem).getByTestId("global-drawer")).toBeTruthy();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: originalInnerWidth,
        writable: true,
        configurable: true,
      });
    }
  });

  it("expands ONLY the clicked row when two sessions have identical taskKey and title, and displays task-<N> badge", () => {
    const dupTask1 = makeTask({
      taskKey: "11111111-1111-4111-8111-111111111111/task-3",
      conversationId: "eb706b61-f6d0-47a8-932b-b1590f2ced80",
      taskStepIndex: 3,
      title: "Run unit test suite",
      commandLine: "npm test",
    });
    const dupTask2 = makeTask({
      taskKey: "11111111-1111-4111-8111-111111111111/task-3",
      conversationId: "e053f7d6-de17-4295-ad87-06f274c646f4",
      taskStepIndex: 3,
      title: "Run unit test suite",
      commandLine: "npm test",
    });

    const { container } = render(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext({ displayMode: "fullscreen" })}
        snapshot={makeSnapshot([dupTask1, dupTask2])}
        loading={false}
        errorCode={null}
        selectedTaskId={getTaskCompositeId(dupTask1)}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        renderDrawer={(task) => (
          <aside aria-label="Live Log Drawer" data-testid="dup-drawer">
            Drawer for {task.conversationId}
          </aside>
        )}
      />,
    );

    const drawers = screen.getAllByTestId("dup-drawer");
    expect(drawers).toHaveLength(1);
    expect(drawers[0].textContent).toContain("eb706b61-f6d0-47a8-932b-b1590f2ced80");

    const item1 = container.querySelector(
      `[data-task-item="${getTaskCompositeId(dupTask1)}"]`,
    ) as HTMLElement;
    const item2 = container.querySelector(
      `[data-task-item="${getTaskCompositeId(dupTask2)}"]`,
    ) as HTMLElement;
    expect(item1.querySelector("[data-task-key]")?.getAttribute("aria-expanded")).toBe("true");
    expect(item2.querySelector("[data-task-key]")?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByText("task-3")).toHaveLength(2);
  });

  it("scopes aux_pane to focusedConversationId + subagents by default with Current/All toggle and formats dir · title · id", () => {
    const focusedRootTask = makeTask({
      taskKey: "fc8b25da/task-747",
      conversationId: "fc8b25da-d358-4177-bb36-7c4b31afe521",
      taskStepIndex: 747,
      title: "Run Step 3 ANSI log streaming test",
      sessionTitle: "AGY Vitals Phase 2",
    });
    const focusedChildTask = makeTask({
      taskKey: "bd55210d/task-12",
      conversationId: "bd55210d-f7f8-4dab-8138-be5b7d0b3190",
      taskStepIndex: 12,
      title: "Run unit checks",
      sessionTitle: "Swarm Worker (bugfix)",
    });
    const foreignTask = makeTask({
      taskKey: "other/task-99",
      conversationId: "99999999-aaaa-4111-8111-111111111111",
      taskStepIndex: 99,
      title: "Unrelated Workspace Build",
      sessionTitle: undefined,
    });

    const snapshot: TelemetrySnapshot = {
      ...makeSnapshot([focusedRootTask, focusedChildTask, foreignTask]),
      focusedConversationId: "fc8b25da-d358-4177-bb36-7c4b31afe521",
      focusedSessionIds: [
        "fc8b25da-d358-4177-bb36-7c4b31afe521",
        "bd55210d-f7f8-4dab-8138-be5b7d0b3190",
      ],
      sessions: [
        {
          conversationId: "fc8b25da-d358-4177-bb36-7c4b31afe521",
          workspaceName: "agy-vitals",
          title: "AGY Vitals Phase 2",
          lastActivityAt: "2026-11-27T01:05:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [focusedRootTask],
        },
        {
          conversationId: "bd55210d-f7f8-4dab-8138-be5b7d0b3190",
          workspaceName: "agy-vitals",
          title: "Swarm Worker (bugfix)",
          parentConversationId: "fc8b25da-d358-4177-bb36-7c4b31afe521",
          lastActivityAt: "2026-11-27T01:05:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [focusedChildTask],
        },
        {
          conversationId: "99999999-aaaa-4111-8111-111111111111",
          title: undefined,
          lastActivityAt: "2026-11-27T01:05:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [foreignTask],
        },
      ],
    };

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    // Focused header formatted as dir · title · shortId
    expect(screen.getByText("agy-vitals · AGY Vitals Phase 2 · fc8b25da")).toBeTruthy();
    expect(screen.getByText("task-747")).toBeTruthy();
    expect(screen.getByText("task-12")).toBeTruthy();
    expect(screen.queryByText("task-99")).toBeNull();

    // Switch to All Sessions (3)
    fireEvent.click(screen.getByRole("button", { name: "All Sessions (3)" }));
    expect(screen.getByText("task-99")).toBeTruthy();

    // Global renders dir · title · shortId for root sessions, nests child subagents, and omits missing segments cleanly.
    rerender(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext({ displayMode: "fullscreen" })}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    const tasksRegion = screen.getByRole("region", { name: "Active Background Tasks" });
    expect(
      within(tasksRegion).getByText("agy-vitals · AGY Vitals Phase 2 · fc8b25da"),
    ).toBeTruthy();
    expect(within(tasksRegion).getByText("Swarm Worker (bugfix)")).toBeTruthy();
    expect(within(tasksRegion).getByText("task-12")).toBeTruthy();
    expect(within(tasksRegion).getByText("99999999")).toBeTruthy();

    expect(
      formatSessionHeaderLabel({
        workspaceName: "agy-vitals",
        title: "Phase 2",
        conversationId: "fc8b25da-d358",
      }),
    ).toBe("agy-vitals · Phase 2 · fc8b25da");
    expect(
      formatSessionHeaderLabel({
        workspaceName: "agy-vitals",
        title: undefined,
        conversationId: "fc8b25da-d358",
      }),
    ).toBe("agy-vitals · fc8b25da");
    expect(
      formatSessionHeaderLabel({
        workspaceName: undefined,
        title: "Phase 2",
        conversationId: "fc8b25da-d358",
      }),
    ).toBe("Phase 2 · fc8b25da");
    expect(
      formatSessionHeaderLabel({
        workspaceName: undefined,
        title: undefined,
        conversationId: "fc8b25da-d358",
      }),
    ).toBe("fc8b25da");
  });

  it("renders D-16 read-only health badge on TaskCapsuleRow and header summary on LiveLogDrawer without altering Phase 2 layout", () => {
    const deadlockTask = makeTask({
      taskKey: "p3:deadlock",
      title: "Orphan Grandchild Server",
      commandLine: "node server.js",
      status: "silent",
      quietDurationMs: 42_000,
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        processTree: {
          rootPid: 53236,
          descendantPids: [],
          orphanPids: [53236],
          totalProcessCount: 1,
          hasOrphanGrandchild: true,
        },
        listeningPorts: [
          {
            localAddress: "127.0.0.1",
            localPort: 3765,
            owningProcess: 53236,
            state: "Listen",
          },
        ],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-27T08:00:00.000Z",
      },
    });

    const healthyTask = makeTask({
      taskKey: "p3:active",
      title: "Healthy Watcher",
      commandLine: "npm run dev",
      status: "running",
      quietDurationMs: 1_000,
    });

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={makeSnapshot([deadlockTask, healthyTask])}
        loading={false}
        errorCode={null}
        selectedTaskId={getTaskCompositeId(deadlockTask)}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        renderDrawer={(task, opts) => (
          <LiveLogDrawer
            task={task}
            surface="aux_pane"
            layoutMode={opts.mode}
            content="listening on :3765\n"
            startOffset={0}
            endOffset={20}
            totalBytes={20}
            hasEarlier={false}
            truncated={false}
            loadingInitial={false}
            loadingEarlier={false}
            errorCode={null}
            autoFollow={true}
            onAutoFollowChange={vi.fn()}
            onLoadEarlier={vi.fn()}
            onRefresh={vi.fn()}
            onClose={vi.fn()}
          />
        )}
      />,
    );

    const subrow = screen.getByTestId("task-diagnostic-subrow");
    const rootCause = within(subrow).getByTestId("task-root-cause");
    expect(rootCause.textContent).toBe("Detached grandchild holding stdout/stderr pipe open");
    expect(rootCause.getAttribute("title")).toBe("GRANDCHILD_HANDLE_LEAK");
    expect(within(subrow).getByText(":3765")).toBeTruthy();
    expect(within(subrow).getByText("Wakeup Needed")).toBeTruthy();

    // Primary badge on both row and drawer shows Deadlock instead of duplicate Silent.
    const tasksRegion = screen.getByRole("region", { name: "Active Background Tasks" });
    const deadlockBadges = within(tasksRegion).getAllByText("Deadlock");
    expect(deadlockBadges).toHaveLength(2);
    expect(deadlockBadges[0].className).toContain("text-status-err");
    expect(deadlockBadges[1].className).toContain("text-status-err");

    // Healthy task without task.health renders zero extra diagnostic sub-rows.
    expect(screen.getAllByTestId("task-diagnostic-subrow")).toHaveLength(1);

    const drawerSummary = screen.getByTestId("drawer-health-summary");
    expect(drawerSummary.textContent).toBe(
      "Health: SUSPECTED_DEADLOCK · GRANDCHILD_HANDLE_LEAK · PID 53236 (orphan) · Ports: :3765",
    );
  });

  it("renders 6-state Zombie primary badge and moves ZOMBIE_STALE diagnostic tag to non-overlapping sub-row in 320px pane", () => {
    const zombieTask = makeTask({
      taskKey: "p3:zombie-67",
      taskStepIndex: 67,
      title: "Build Vite bundle",
      commandLine: "npm run build",
      status: "silent",
      quietDurationMs: 185_000,
      health: {
        healthState: "ZOMBIE_STALE",
        rootCause: "PROCESS_EXITED_STALE_STATE",
        wakeupNeeded: true,
        wakeupReason: "zombie_stale_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 3,
        evaluatedAt: "2026-11-27T09:00:00.000Z",
      },
    });

    const completedTask = makeTask({
      taskKey: "p3:done-49",
      taskStepIndex: 49,
      title: "Typecheck project",
      commandLine: "npm run typecheck",
      status: "completed",
      quietDurationMs: 12_000,
      health: {
        healthState: "DONE",
        wakeupNeeded: false,
        probeMode: "noop_fallback",
        probeConfidence: "none",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-27T09:00:00.000Z",
      },
    });

    const exemptCronTask = makeTask({
      taskKey: "p3:cron-50",
      taskStepIndex: 50,
      title: "Periodic watcher",
      commandLine: "schedule --every 5m",
      status: "silent",
      quietDurationMs: 45_000,
      health: {
        healthState: "ACTIVE",
        wakeupNeeded: false,
        probeMode: "noop_fallback",
        probeConfidence: "none",
        probeExempt: true,
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-27T09:00:00.000Z",
      },
    });

    const approvalTask = makeTask({
      taskKey: "p3:approval-51",
      taskStepIndex: 51,
      title: "Deploy release",
      commandLine: "npm publish",
      status: "silent",
      health: {
        healthState: "NEEDS_APPROVAL",
        rootCause: "APPROVAL_GATE",
        wakeupNeeded: false,
        probeMode: "noop_fallback",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-27T09:00:00.000Z",
      },
    });

    const computingTask = makeTask({
      taskKey: "p3:compute-52",
      taskStepIndex: 52,
      title: "Index repository",
      commandLine: "node index.mjs",
      status: "silent",
      health: {
        healthState: "SILENT_COMPUTING",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 1,
        evaluatedAt: "2026-11-27T09:00:00.000Z",
      },
    });

    const { container } = render(
      <div style={{ width: "320px" }}>
        <TelemetryWorkspace
          surface="aux_pane"
          hostContext={makeHostContext()}
          snapshot={makeSnapshot([
            zombieTask,
            completedTask,
            exemptCronTask,
            approvalTask,
            computingTask,
          ])}
          loading={false}
          errorCode={null}
          selectedTaskId={getTaskCompositeId(zombieTask)}
          onSelectTask={vi.fn()}
          onRefresh={vi.fn()}
          renderDrawer={(task, opts) => (
            <LiveLogDrawer
              task={task}
              surface="aux_pane"
              layoutMode={opts.mode}
              content=""
              startOffset={0}
              endOffset={0}
              totalBytes={0}
              hasEarlier={false}
              truncated={false}
              loadingInitial={false}
              loadingEarlier={false}
              errorCode={null}
              autoFollow={true}
              onAutoFollowChange={vi.fn()}
              onLoadEarlier={vi.fn()}
              onRefresh={vi.fn()}
              onClose={vi.fn()}
            />
          )}
        />
      </div>,
    );

    const zombieCard = container.querySelector(
      `[data-task-id="${getTaskCompositeId(zombieTask)}"]`,
    ) as HTMLElement;
    const zombieBtn = container.querySelector('[data-task-key="p3:zombie-67"]') as HTMLElement;
    expect(zombieCard.className).toContain("flex-col");
    // Primary row displays "Zombie" (no duplicate "Silent"), keeps task-67 and title intact.
    expect(within(zombieBtn).getByText("Zombie").getAttribute("title")).toBe("ZOMBIE_STALE");
    expect(within(zombieBtn).getByText("Zombie").className).toContain("text-status-err");
    expect(within(zombieBtn).queryByText("Silent")).toBeNull();
    expect(within(zombieBtn).getByText("task-67").className).toContain("shrink-0");
    expect(within(zombieBtn).getByTitle("Build Vite bundle — npm run build").className).toContain(
      "truncate",
    );

    // Primary row uses basis-[200px] overflow-hidden on left group so narrow panes wrap metrics instead of overlapping.
    const leftGroup = zombieBtn.firstElementChild as HTMLElement;
    expect(leftGroup.className).toContain("basis-[200px]");
    expect(leftGroup.className).toContain("overflow-hidden");

    // Health diagnostic subrow renders outside the primary <button> with human-readable root cause & Wakeup Needed.
    const subrow = within(zombieCard).getByTestId("task-diagnostic-subrow");
    expect(subrow.className).toContain("border-l-status-err");
    const rootCause = within(subrow).getByTestId("task-root-cause");
    expect(rootCause.textContent).toBe("OS process exited while session remained RUNNING");
    expect(rootCause.getAttribute("title")).toBe("PROCESS_EXITED_STALE_STATE");
    expect(within(subrow).getByText("Wakeup Needed")).toBeTruthy();

    // Normal Done & Active tasks keep their 6-state optical labels and render ZERO diagnostic sub-row.
    const completedCard = container.querySelector(
      `[data-task-id="${getTaskCompositeId(completedTask)}"]`,
    ) as HTMLElement;
    expect(within(completedCard).getByText("Done")).toBeTruthy();
    expect(within(completedCard).queryByTestId("task-diagnostic-subrow")).toBeNull();

    const cronCard = container.querySelector(
      `[data-task-id="${getTaskCompositeId(exemptCronTask)}"]`,
    ) as HTMLElement;
    expect(within(cronCard).getByText("Active")).toBeTruthy();
    expect(within(cronCard).queryByTestId("task-diagnostic-subrow")).toBeNull();

    // NEEDS_APPROVAL and SILENT_COMPUTING show 6-state warn/info labels.
    const approvalCard = container.querySelector(
      `[data-task-id="${getTaskCompositeId(approvalTask)}"]`,
    ) as HTMLElement;
    expect(within(approvalCard).getByText("Approval").className).toContain("text-status-warn");
    const computeCard = container.querySelector(
      `[data-task-id="${getTaskCompositeId(computingTask)}"]`,
    ) as HTMLElement;
    expect(within(computeCard).getByText("Silent").className).toContain("text-status-info");

    // LiveLogDrawer header badge matches the row ("Zombie").
    const drawer = screen.getByRole("complementary", { name: "Live Log Drawer" });
    expect(within(drawer).getByText("Zombie").className).toContain("text-status-err");
    expect(within(drawer).getByText("Zombie").getAttribute("title")).toBe("ZOMBIE_STALE");
  });

  it("renders SurfaceHeader four-mode switching and shows Toggle Insights across aux_pane, global, and inline while omitting Settings on inline", () => {
    const onToggleInsights = vi.fn();
    const onToggleSettings = vi.fn();
    const onToggleDiagnostics = vi.fn();

    const { rerender } = render(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        activeView="settings"
        onRefresh={vi.fn()}
        onToggleInsights={onToggleInsights}
        onToggleSettings={onToggleSettings}
        onToggleDiagnostics={onToggleDiagnostics}
        refreshLabel="Reload Preferences"
      />,
    );

    const insightsBtn = screen.getByRole("button", { name: "Toggle Insights" });
    const settingsBtn = screen.getByRole("button", { name: "Open Settings" });
    const diagBtn = screen.getByRole("button", { name: "Toggle Host Diagnostics" });
    expect(insightsBtn.getAttribute("aria-pressed")).toBe("false");
    expect(settingsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(diagBtn.getAttribute("aria-pressed")).toBe("false");
    expect(insightsBtn.className).toContain("h-8");
    expect(insightsBtn.className).toContain("w-8");

    fireEvent.click(insightsBtn);
    expect(onToggleInsights).toHaveBeenCalledTimes(1);
    fireEvent.click(settingsBtn);
    expect(onToggleSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(diagBtn);
    expect(onToggleDiagnostics).toHaveBeenCalledTimes(1);

    rerender(
      <SurfaceHeader
        surface="global"
        theme="dark"
        activeView="insights"
        onRefresh={vi.fn()}
        onToggleInsights={onToggleInsights}
        onToggleSettings={onToggleSettings}
        onToggleDiagnostics={onToggleDiagnostics}
        refreshLabel="Refresh Insights"
      />,
    );
    expect(
      screen.getByRole("button", { name: "Toggle Insights" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.getByRole("button", { name: "Open Settings" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    rerender(
      <SurfaceHeader
        surface="inline"
        theme="light"
        activeView="insights"
        onRefresh={vi.fn()}
        onToggleInsights={onToggleInsights}
        onToggleSettings={onToggleSettings}
        onToggleDiagnostics={onToggleDiagnostics}
        refreshLabel="Refresh Insights"
      />,
    );
    expect(
      screen.getByRole("button", { name: "Toggle Insights" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
    expect(screen.getByRole("button", { name: "Toggle Host Diagnostics" })).toBeTruthy();
  });

  it("renders SurfaceHeader 5-view Shield button on aux_pane and global while hiding it on inline", () => {
    const onToggleRules = vi.fn();

    const { rerender } = render(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        activeView="rules"
        onRefresh={vi.fn()}
        onToggleInsights={vi.fn()}
        onToggleRules={onToggleRules}
        onToggleSettings={vi.fn()}
        onToggleDiagnostics={vi.fn()}
      />,
    );

    const rulesBtnAux = screen.getByRole("button", { name: "Toggle Rules" });
    expect(rulesBtnAux.getAttribute("aria-pressed")).toBe("true");
    expect(rulesBtnAux.className).toContain("h-8");
    expect(rulesBtnAux.className).toContain("w-8");
    fireEvent.click(rulesBtnAux);
    expect(onToggleRules).toHaveBeenCalledTimes(1);

    rerender(
      <SurfaceHeader
        surface="global"
        theme="dark"
        activeView="insights"
        onRefresh={vi.fn()}
        onToggleInsights={vi.fn()}
        onToggleRules={onToggleRules}
        onToggleSettings={vi.fn()}
        onToggleDiagnostics={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Toggle Rules" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    rerender(
      <SurfaceHeader
        surface="inline"
        theme="light"
        activeView="insights"
        onRefresh={vi.fn()}
        onToggleInsights={vi.fn()}
        onToggleRules={onToggleRules}
        onToggleSettings={vi.fn()}
        onToggleDiagnostics={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Toggle Rules" })).toBeNull();
  });

  it("dispatches rules RPCs via ToolScheduler Lanes C/D, serializes mutations, and pauses 2.5s LIST_TASKS polling on rules view", async () => {
    vi.useFakeTimers();

    const listRulesPayload = {
      builtinRules: [],
      packs: [
        {
          schemaVersion: 1 as const,
          id: "local-custom",
          name: "Local Custom",
          version: "1.0.0",
          enabled: true,
          rules: [],
        },
      ],
      activeRuleCount: 0,
      totalCustomRuleCount: 0,
      conflicts: [],
      governanceStrictPreToolUse: true,
      limits: {
        maxPacks: 20,
        maxTotalRules: 200,
        maxRulesPerPack: 50,
        maxPatternChars: 256,
        maxExemptions: 8,
        maxExemptionPatternChars: 128,
        maxMessageChars: 240,
      },
    };

    const callOrder: string[] = [];
    let releaseFirstMutation: (() => void) | undefined;

    const callServerToolMock = vi.fn(
      async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
        callOrder.push(name);
        if (name === MCP_TOOL_NAMES.LIST_TASKS) {
          return {
            content: [],
            structuredContent: makeSnapshot([]),
          };
        }
        if (name === MCP_TOOL_NAMES.GET_PREFS) {
          return {
            content: [],
            structuredContent: {
              schemaVersion: 1,
              updatedAt: "2026-12-03T00:00:00.000Z",
              silenceThresholdMs: 15_000,
              deadlockConfirmMs: 30_000,
              autoFollowDefault: true,
              wrapLinesDefault: true,
              autoEscalateEnabled: false,
              governanceStrictPreToolUse: true,
              defaultHealthFilter: "all",
              collapseTerminalDefault: true,
              locale: "auto",
            },
          };
        }
        if (name === MCP_TOOL_NAMES.LIST_RULES) {
          return { content: [], structuredContent: listRulesPayload };
        }
        if (name === MCP_TOOL_NAMES.TEST_RULES) {
          return {
            content: [],
            structuredContent: {
              ok: true,
              decision: "warn",
              matchedRuleId: "local-custom/warn-demo",
              reason: "Warn demo",
              hasAllowMarker: false,
              strictMode: true,
              winningMatch: null,
              shadowedMatches: [],
              exemptedMatches: [],
              hintMatches: [],
            },
          };
        }
        if (name === MCP_TOOL_NAMES.SAVE_RULE_PACK) {
          if (args?.confirmOverwrite !== true) {
            await new Promise<void>((resolve) => {
              releaseFirstMutation = resolve;
            });
            return {
              content: [],
              structuredContent: {
                ok: false,
                requiresOverwriteConfirm: true,
                overwritePreview: {
                  packId: "demo-pack",
                  existingVersion: "1.0.0",
                  incomingVersion: "1.1.0",
                  existingRuleCount: 1,
                  incomingRuleCount: 2,
                },
              },
            };
          }
          return {
            content: [],
            structuredContent: {
              ok: true,
              pack: listRulesPayload.packs[0],
              activeRuleCount: 1,
              conflicts: [],
            },
          };
        }
        if (name === MCP_TOOL_NAMES.TOGGLE_RULE) {
          return {
            content: [],
            structuredContent: {
              ok: true,
              pack: listRulesPayload.packs[0],
              activeRuleCount: 1,
              conflicts: [],
            },
          };
        }
        return { content: [], structuredContent: {} };
      },
    );

    const mockApp = {
      ontoolinput: undefined,
      ontoolresult: undefined,
      ontoolcancelled: undefined,
      onhostcontextchanged: undefined,
      onerror: undefined,
      connect: vi.fn(async () => {}),
      getHostCapabilities: vi.fn(() => ({
        serverTools: { listChanged: false },
      })),
      getHostContext: vi.fn(() => ({
        theme: "dark",
        displayMode: "inline",
        platform: "win32",
      })),
      callServerTool: callServerToolMock,
    } as unknown as App;

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => mockApp,
        initialSurface: "aux_pane",
        enablePolling: true,
        activeView: "rules",
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    // Entering rules view auto-loads rulesData via Lane D and pauses 2.5s LIST_TASKS polling.
    expect(result.current.rulesData).toEqual(listRulesPayload);
    const listTasksCallsAfterMount = callOrder.filter(
      (n) => n === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(callOrder.filter((n) => n === MCP_TOOL_NAMES.LIST_TASKS).length).toBe(
      listTasksCallsAfterMount,
    );

    // Dry-Run runs on Lane D.
    await act(async () => {
      await result.current.testRules({ command: "echo hi" });
    });
    expect(
      (result.current.schedulerMetrics.lanes.find((l) => l.laneId === "D")?.completedCount ?? 0) >=
        2,
    ).toBe(true);
    expect(result.current.dryRunResult?.ok).toBe(true);
    if (result.current.dryRunResult?.ok) {
      expect(result.current.dryRunResult.decision).toBe("warn");
    }

    // Concurrent mutations serialize strictly on Lane C via rulesMutationChainRef.
    let pSave!: Promise<unknown>;
    let pToggle!: Promise<unknown>;
    act(() => {
      pSave = result.current.saveRulePack({ packJson: '{"id":"demo-pack"}' });
      pToggle = result.current.toggleRule({ packId: "local-custom", enabled: false });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(callOrder.filter((n) => n === MCP_TOOL_NAMES.SAVE_RULE_PACK)).toHaveLength(1);
    expect(callOrder.filter((n) => n === MCP_TOOL_NAMES.TOGGLE_RULE)).toHaveLength(0);

    releaseFirstMutation?.();
    const [saveRes] = await act(async () => Promise.all([pSave, pToggle]));
    expect(saveRes).toMatchObject({ ok: false, requiresOverwriteConfirm: true });
    expect(callOrder.filter((n) => n === MCP_TOOL_NAMES.TOGGLE_RULE)).toHaveLength(1);
    expect(
      (result.current.schedulerMetrics.lanes.find((l) => l.laneId === "C")?.completedCount ?? 0) >=
        2,
    ).toBe(true);
  });

  it("integrates 6-state capsule filtering, multi-level lineage tree, approval propagation, and terminal folding in aux_pane", () => {
    const rootDeadlock = makeTask({
      taskKey: "root:deadlock",
      conversationId: "root-conv-1111",
      taskStepIndex: 1,
      title: "Root Build",
      status: "silent",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDOUT_BUFFERING",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-28T00:00:00.000Z",
      },
    });
    const doneTasks = Array.from({ length: 4 }, (_, i) =>
      makeTask({
        taskKey: `root:done-${i + 1}`,
        conversationId: "root-conv-1111",
        taskStepIndex: i + 10,
        title: `Completed Step ${i + 1}`,
        status: "completed",
        finishedAt: `2026-11-28T00:0${4 - i}:00.000Z`,
        health: {
          healthState: "DONE",
          wakeupNeeded: false,
          probeMode: "noop_fallback",
          probeConfidence: "none",
          listeningPorts: [],
          consecutiveZeroGrowth: 0,
          evaluatedAt: "2026-11-28T00:00:00.000Z",
        },
      }),
    );
    const grandchildApprovalTask = makeTask({
      taskKey: "gc:approval",
      conversationId: "grandchild-conv-3333",
      parentConversationId: "child-conv-2222",
      taskStepIndex: 99,
      title: "Publish Package",
      status: "pending",
      isApprovalPending: true,
      health: {
        healthState: "NEEDS_APPROVAL",
        rootCause: "APPROVAL_GATE",
        wakeupNeeded: false,
        probeMode: "noop_fallback",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-28T00:00:00.000Z",
      },
    });

    const snapshot: TelemetrySnapshot = {
      ...makeSnapshot([rootDeadlock, ...doneTasks, grandchildApprovalTask]),
      focusedConversationId: "root-conv-1111",
      focusedSessionIds: ["root-conv-1111", "child-conv-2222", "grandchild-conv-3333"],
      sessions: [
        {
          conversationId: "root-conv-1111",
          workspaceName: "agy-vitals",
          title: "Main Session",
          lsRunState: "RUN_STATE_RUNNING",
          lastActivityAt: "2026-11-28T00:05:00.000Z",
          undeliveredCount: 0,
          subagents: [
            {
              conversationId: "child-conv-2222",
              typeName: "builder",
              role: "Build Subagent",
              state: "SUBAGENT_STATE_KILLED",
              workspaceUris: [],
            },
            {
              conversationId: "past-empty-4444",
              typeName: "research",
              role: "Past Empty Subagent",
              state: "SUBAGENT_STATE_KILLED",
              workspaceUris: [],
            },
          ],
          tasks: [rootDeadlock, ...doneTasks],
        },
        {
          conversationId: "child-conv-2222",
          parentConversationId: "root-conv-1111",
          rootConversationId: "root-conv-1111",
          title: "Build Subagent",
          lastActivityAt: "2026-11-28T00:05:00.000Z",
          undeliveredCount: 0,
          subagents: [
            {
              conversationId: "grandchild-conv-3333",
              typeName: "deployer",
              role: "Deploy Grandchild",
              state: "SUBAGENT_STATE_KILLED",
              workspaceUris: [],
            },
          ],
          tasks: [],
        },
        {
          conversationId: "grandchild-conv-3333",
          parentConversationId: "child-conv-2222",
          rootConversationId: "root-conv-1111",
          title: "Deploy Grandchild",
          lastActivityAt: "2026-11-28T00:05:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [grandchildApprovalTask],
        },
      ],
    };

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        collapseTerminalDefault={true}
      />,
    );

    // NEEDS_APPROVAL forces ancestor subagent nodes open and propagates Approval Needed (1).
    expect(screen.getAllByText("Approval Needed (1)").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Publish Package — npm run test:ui")).toBeTruthy();

    // Terminal tasks > 3 collapse to Completed (+1) and past empty subagent collapses to +1 past subagents.
    expect(screen.getByRole("button", { name: "Completed (+1)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "+1 past subagents" })).toBeTruthy();

    // Phase 6 mounts non-nested TaskActionBar slots for each visible task row.
    expect(screen.getAllByTestId("task-action-slot").length).toBeGreaterThan(0);

    // Click Approval capsule -> isolates approval branch and hides unrelated deadlock/completed tasks.
    fireEvent.click(screen.getByRole("button", { name: /Approval\s*1/ }));
    expect(screen.getByText("Publish Package — npm run test:ui")).toBeTruthy();
    expect(screen.queryByText("Root Build — npm run test:ui")).toBeNull();
  });

  it("integrates global severity-first ordering, 3D filtering, No Matching Tasks reset, and capability gating", () => {
    const activeTask = makeTask({
      taskKey: "s-active:1",
      conversationId: "1111aaaa-active",
      sessionTitle: "Active Watcher",
      title: "Watch Files",
      commandLine: "vite --watch",
      status: "running",
    });
    const deadlockTask = makeTask({
      taskKey: "s-deadlock:1",
      conversationId: "2222bbbb-deadlock",
      sessionTitle: "Blocked Build",
      title: "Compile Rust",
      commandLine: "cargo build",
      status: "silent",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "STDIN_BLOCKED",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-28T00:00:00.000Z",
      },
    });

    const observedCaps: Array<{ canSendMessage: boolean; canToggleAuxPane: boolean }> = [];

    const { container } = render(
      <TelemetryWorkspace
        surface="global"
        hostContext={makeHostContext({ displayMode: "fullscreen" })}
        snapshot={makeSnapshot([activeTask, deadlockTask])}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={{
          serverTools: true,
          message: true,
          updateModelContext: true,
          openLinks: true,
          toggleAuxPane: "available",
        }}
        renderTaskActions={(_task, caps) => {
          observedCaps.push({
            canSendMessage: caps.canSendMessage,
            canToggleAuxPane: caps.canToggleAuxPane,
          });
          return null;
        }}
      />,
    );

    // Deadlock session is pinned before Active session.
    const rootNodes = Array.from(container.querySelectorAll("[data-lineage-root]")).map((el) =>
      el.getAttribute("data-lineage-root"),
    );
    expect(rootNodes).toEqual(["2222bbbb-deadlock", "1111aaaa-active"]);

    // Global capabilities gate strictly disables conversation-bound actions even if raw host flags are true.
    expect(observedCaps.length).toBeGreaterThan(0);
    for (const cap of observedCaps) {
      expect(cap.canSendMessage).toBe(false);
      expect(cap.canToggleAuxPane).toBe(false);
    }

    // 3D filtering: session selector + keyword search -> No Matching Tasks -> Reset Filters.
    fireEvent.change(screen.getByLabelText("Filter by Session"), {
      target: { value: "2222bbbb-deadlock" },
    });
    expect(screen.queryByText(/Watch Files/)).toBeNull();
    expect(screen.getByText(/Compile Rust/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter tasks by keyword"), {
      target: { value: "nonexistent-needle" },
    });
    expect(screen.getByText("No Matching Tasks")).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole("region", { name: "Active Background Tasks" })).getByRole("button", {
        name: "Reset Filters",
      }),
    );
    expect(screen.getByText(/Watch Files/)).toBeTruthy();
    expect(screen.getByText(/Compile Rust/)).toBeTruthy();
  });

  it("NOTE-05-01: renders inline session-level approval notice under all, alerts, and NEEDS_APPROVAL filters when 0 tasks exist", () => {
    const approvalOnlySnapshot: TelemetrySnapshot = {
      ...makeSnapshot([]),
      focusedConversationId: "conv-approval-only",
      focusedSessionIds: ["conv-approval-only"],
      sessions: [
        {
          conversationId: "conv-approval-only",
          workspaceName: "agy-vitals",
          title: "Pending Approval Session",
          lsRunState: "RUN_STATE_RUNNING",
          hasPendingApproval: true,
          lastActivityAt: "2026-11-28T10:00:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [],
        },
      ],
    };

    const { rerender } = render(
      <TelemetryWorkspace
        surface="inline"
        hostContext={makeHostContext()}
        snapshot={approvalOnlySnapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        activeHealthFilter="alerts"
      />,
    );

    expect(screen.queryByText("No Matching Tasks")).toBeNull();
    expect(screen.getByText("Approval Needed (1)")).toBeTruthy();

    rerender(
      <TelemetryWorkspace
        surface="inline"
        hostContext={makeHostContext()}
        snapshot={approvalOnlySnapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        activeHealthFilter="NEEDS_APPROVAL"
      />,
    );

    expect(screen.queryByText("No Matching Tasks")).toBeNull();
    expect(screen.getByText("Approval Needed (1)")).toBeTruthy();
  });

  it("exposes Active and Older Sessions in aux_pane picker and calls onPinSessionChange on selection", () => {
    const activeTask = makeTask({
      taskKey: "conv-active/task-1",
      conversationId: "conv-active",
      title: "Active Build",
      status: "running",
    });
    const onPinSessionChange = vi.fn();
    const snapshot: TelemetrySnapshot = {
      ...makeSnapshot([activeTask]),
      focusedConversationId: "conv-active",
      focusedSessionIds: ["conv-active"],
      focusSource: "hook",
      sessionCatalog: [
        {
          conversationId: "conv-active",
          title: "Active Workspace",
          workspaceName: "agy-vitals",
          lastActivityAt: "2026-11-30T00:30:00.000Z",
          inActiveWindow: true,
        },
        {
          conversationId: "conv-old-7d",
          title: "Older Plugin Install",
          lastActivityAt: "2026-11-22T10:00:00.000Z",
          inActiveWindow: false,
        },
      ],
    };

    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        pinnedSessionId=""
        onPinSessionChange={onPinSessionChange}
      />,
    );

    const picker = screen.getByLabelText("Switch focused session") as HTMLSelectElement;
    expect(picker.value).toBe("");
    expect(within(picker).getByText(/Older Plugin Install/)).toBeTruthy();

    fireEvent.change(picker, { target: { value: "conv-old-7d" } });
    expect(onPinSessionChange).toHaveBeenCalledWith("conv-old-7d");

    // When focusSource is host-bound, manual session switcher is hidden.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={{ ...snapshot, focusSource: "host" }}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        pinnedSessionId=""
        onPinSessionChange={onPinSessionChange}
      />,
    );
    expect(screen.queryByLabelText("Switch focused session")).toBeNull();
    expect(screen.getByTestId("focus-source-badge").textContent).toBe("Host Bound");
  });

  it("renders Quick Session Pills and focus badge in aux_pane, pins/unpins via pills or Follow Latest button, and hides pills on host binding", () => {
    const taskAlpha = makeTask({
      taskKey: "conv-alpha/task-1",
      conversationId: "conv-alpha",
      title: "Alpha Running Build",
      status: "running",
    });
    const taskBeta = makeTask({
      taskKey: "conv-beta/task-2",
      conversationId: "conv-beta",
      title: "Beta Stuck Server",
      status: "silent",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-30T00:00:00.000Z",
      },
    });
    const taskGamma = makeTask({
      taskKey: "conv-gamma/task-3",
      conversationId: "conv-gamma",
      title: "Gamma Done",
      status: "completed",
    });

    const baseSnapshot: TelemetrySnapshot = {
      ...makeSnapshot([taskAlpha, taskBeta, taskGamma]),
      focusedConversationId: "conv-alpha",
      focusedSessionIds: ["conv-alpha"],
      focusSource: "hook",
      sessions: [
        {
          conversationId: "conv-alpha",
          workspaceName: "alpha-repo",
          title: "Alpha Session",
          lastActivityAt: "2026-11-30T00:10:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [taskAlpha],
        },
        {
          conversationId: "conv-beta",
          workspaceName: "beta-repo",
          title: "Beta Session",
          lastActivityAt: "2026-11-30T00:09:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [taskBeta],
        },
        {
          conversationId: "conv-gamma",
          workspaceName: "gamma-repo",
          title: "Gamma Session",
          lastActivityAt: "2026-11-30T00:08:00.000Z",
          undeliveredCount: 0,
          subagents: [],
          tasks: [taskGamma],
        },
      ],
    };

    const onPinSessionChange = vi.fn();

    const { container, rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={baseSnapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        pinnedSessionId=""
        onPinSessionChange={onPinSessionChange}
      />,
    );

    expect(container.querySelector("button button")).toBeNull();
    expect(screen.getByTestId("focus-source-badge").textContent).toBe("Follow Latest");

    const pillsStrip = screen.getByTestId("session-quick-pills");
    const pillButtons = within(pillsStrip).getAllByRole("button");
    expect(pillButtons).toHaveLength(3);
    // Alerting session (beta-repo) floats first due to severity-first ordering.
    expect(pillButtons[0].textContent).toContain("beta-repo");
    expect(pillButtons[0].textContent).toContain("(1)");
    expect(pillButtons[0].getAttribute("aria-pressed")).toBe("false");

    // Clicking an unselected pill pins that session.
    fireEvent.click(pillButtons[0]);
    expect(onPinSessionChange).toHaveBeenCalledWith("conv-beta");

    // Re-render with pinnedSessionId="conv-beta": badge flips to Pinned, Follow Latest button appears, pill is pressed.
    onPinSessionChange.mockClear();
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={baseSnapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        pinnedSessionId="conv-beta"
        onPinSessionChange={onPinSessionChange}
      />,
    );

    expect(screen.getByTestId("focus-source-badge").textContent).toBe("Pinned");
    const pinnedPill = within(screen.getByTestId("session-quick-pills")).getAllByRole("button")[0];
    expect(pinnedPill.getAttribute("aria-pressed")).toBe("true");

    // Clicking the already-pinned pill unpins back to "".
    fireEvent.click(pinnedPill);
    expect(onPinSessionChange).toHaveBeenCalledWith("");

    // Clicking the explicit Follow Latest button also unpins back to "".
    onPinSessionChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Follow Latest" }));
    expect(onPinSessionChange).toHaveBeenCalledWith("");

    // When focusSource === "host", pills strip hides and badge reads Host Bound.
    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={{ ...baseSnapshot, focusSource: "host" }}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        pinnedSessionId=""
        onPinSessionChange={onPinSessionChange}
      />,
    );
    expect(screen.getByTestId("focus-source-badge").textContent).toBe("Host Bound");
    expect(screen.queryByTestId("session-quick-pills")).toBeNull();
  });

  it("exposes Scope Bar session alerts button on aux_pane only when scoped Alerts > 0 (including subagents)", async () => {
    const parentHealthy = makeTask({
      taskKey: "conv-parent:t1",
      conversationId: "conv-parent",
      status: "running",
      health: {
        healthState: "ACTIVE",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-27T01:05:00.000Z",
      },
    });
    const subagentAlert = makeTask({
      taskKey: "conv-child:t2",
      conversationId: "conv-child",
      status: "silent",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-27T01:05:00.000Z",
      },
    });

    const baseSnap = makeSnapshot([parentHealthy, subagentAlert]);
    const snapshot = {
      ...baseSnap,
      sessions: baseSnap.sessions.map((session) =>
        session.conversationId === "conv-child"
          ? {
              ...session,
              parentConversationId: "conv-parent",
              rootConversationId: "conv-parent",
            }
          : session,
      ),
      focusSource: "host" as const,
      focusedConversationId: "conv-parent",
      focusedSessionIds: ["conv-parent", "conv-child"],
    };
    const onUpdateModelContext = vi.fn(async (text: string) => ({
      ok: true,
      bytes: new TextEncoder().encode(text).byteLength,
      durationMs: 2,
    }));

    render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={snapshot}
        loading={false}
        errorCode={null}
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
        capabilities={{
          serverTools: true,
          message: true,
          updateModelContext: true,
          openLinks: true,
          toggleAuxPane: "unprobed",
        }}
        onUpdateModelContext={onUpdateModelContext}
      />,
    );

    const btn = screen.getByTestId("attach-session-alerts-button");
    expect(btn.textContent).toContain("Attach Alerts (1)");
  });

  it("isolates refreshRules across mutation epochs, avoids 64-char testRules dedup truncation, syncs governanceStrictPreToolUse, and tracks rulesErrorOperation (WR-01, WR-05, IN-01)", async () => {
    vi.useFakeTimers();

    const makeSnapshot = () => ({
      schemaVersion: 1 as const,
      generatedAt: "2026-12-04T00:00:00.000Z",
      windowHours: 24,
      maxSessions: 8,
      conversationStatus: { mode: "fs_only" as const },
      summary: {
        activeSessionCount: 0,
        totalTaskCount: 0,
        runningTaskCount: 0,
        silentTaskCount: 0,
        discrepancyCount: 0,
        undeliveredCount: 0,
      },
      sessions: [],
      tasks: [],
    });

    let rulesVersion = 1;
    let releaseSlowPreMutationList: (() => void) | undefined;
    let listCallCount = 0;
    const testCalls: Array<{ command: string; draftRule?: unknown }> = [];
    let failNextManualList = false;

    const callServerToolMock = vi.fn(
      async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
        if (name === MCP_TOOL_NAMES.LIST_TASKS) {
          return { content: [], structuredContent: makeSnapshot() };
        }
        if (name === MCP_TOOL_NAMES.GET_PREFS) {
          return {
            content: [],
            structuredContent: {
              schemaVersion: 1,
              updatedAt: "2026-12-04T00:00:00.000Z",
              silenceThresholdMs: 15_000,
              deadlockConfirmMs: 30_000,
              autoFollowDefault: true,
              wrapLinesDefault: true,
              autoEscalateEnabled: false,
              governanceStrictPreToolUse: true,
              defaultHealthFilter: "all",
              collapseTerminalDefault: true,
              locale: "auto",
            },
          };
        }
        if (name === MCP_TOOL_NAMES.UPDATE_PREFS) {
          return {
            content: [],
            structuredContent: {
              schemaVersion: 1,
              updatedAt: "2026-12-04T00:01:00.000Z",
              silenceThresholdMs: 15_000,
              deadlockConfirmMs: 30_000,
              autoFollowDefault: true,
              wrapLinesDefault: true,
              autoEscalateEnabled: false,
              governanceStrictPreToolUse: Boolean(args?.governanceStrictPreToolUse),
              defaultHealthFilter: "all",
              collapseTerminalDefault: true,
              locale: "auto",
            },
          };
        }
        if (name === MCP_TOOL_NAMES.LIST_RULES) {
          listCallCount += 1;
          if (failNextManualList) {
            failNextManualList = false;
            return {
              isError: true,
              content: [{ type: "text", text: "MANUAL_REFRESH_ERR" }],
            };
          }
          if (listCallCount === 2) {
            await new Promise<void>((resolve) => {
              releaseSlowPreMutationList = resolve;
            });
            return {
              content: [],
              structuredContent: {
                builtinRules: BUILTIN_HYGIENE_RULES,
                packs: [],
                activeRuleCount: 999,
                totalCustomRuleCount: 999,
                conflicts: [],
                governanceStrictPreToolUse: true,
                limits: {
                  maxPacks: 20,
                  maxTotalRules: 200,
                  maxRulesPerPack: 50,
                  maxPatternChars: 256,
                  maxExemptions: 8,
                  maxExemptionPatternChars: 128,
                  maxMessageChars: 240,
                },
              },
            };
          }
          return {
            content: [],
            structuredContent: {
              builtinRules: BUILTIN_HYGIENE_RULES,
              packs: [],
              activeRuleCount: rulesVersion,
              totalCustomRuleCount: rulesVersion,
              conflicts: [],
              governanceStrictPreToolUse: true,
              limits: {
                maxPacks: 20,
                maxTotalRules: 200,
                maxRulesPerPack: 50,
                maxPatternChars: 256,
                maxExemptions: 8,
                maxExemptionPatternChars: 128,
                maxMessageChars: 240,
              },
            },
          };
        }
        if (name === MCP_TOOL_NAMES.TOGGLE_RULE) {
          rulesVersion = 2;
          return {
            content: [],
            structuredContent: {
              ok: true,
              pack: {
                schemaVersion: 1,
                id: "local-custom",
                name: "Local",
                version: "1.0.0",
                enabled: false,
                rules: [],
              },
              activeRuleCount: 2,
              conflicts: [],
            },
          };
        }
        if (name === MCP_TOOL_NAMES.TEST_RULES) {
          testCalls.push({
            command: String(args?.command ?? ""),
            draftRule: args?.draftRule,
          });
          return {
            content: [],
            structuredContent: {
              ok: true,
              decision: "allow",
              hasAllowMarker: false,
              strictMode: true,
              winningMatch: null,
              shadowedMatches: [],
              exemptedMatches: [],
              hintMatches: [],
            },
          };
        }
        return { content: [], structuredContent: {} };
      },
    );

    const mockApp = {
      ontoolinput: undefined,
      ontoolresult: undefined,
      ontoolcancelled: undefined,
      onhostcontextchanged: undefined,
      onerror: undefined,
      connect: vi.fn(async () => {}),
      getHostCapabilities: vi.fn(() => ({ serverTools: { listChanged: false } })),
      getHostContext: vi.fn(() => ({ theme: "dark", displayMode: "inline", platform: "win32" })),
      callServerTool: callServerToolMock,
    } as unknown as App;

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => mockApp,
        initialSurface: "aux_pane",
        enablePolling: false,
        activeView: "rules",
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.rulesData?.activeRuleCount).toBe(1);

    // WR-01 part 1: Start slow pre-mutation refresh, then run toggleRule -> post-mutation refresh uses new epoch and ignores stale 999 response.
    let pSlowRefresh!: Promise<unknown>;
    let pToggle!: Promise<unknown>;
    act(() => {
      pSlowRefresh = result.current.refreshRules({ manual: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => {
      pToggle = result.current.toggleRule({ packId: "local-custom", enabled: false });
    });
    await act(async () => {
      await pToggle;
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.rulesData?.activeRuleCount).toBe(2);

    releaseSlowPreMutationList?.();
    await act(async () => {
      await pSlowRefresh;
    });
    expect(result.current.rulesData?.activeRuleCount).toBe(2);

    // WR-01 part 2: Commands sharing identical first 64 chars must NOT be collapsed into a single deduped testRules call.
    const prefix64 = "echo ".padEnd(70, "a");
    await act(async () => {
      await Promise.all([
        result.current.testRules({ command: `${prefix64}-first` }),
        result.current.testRules({ command: `${prefix64}-second` }),
      ]);
    });
    expect(testCalls).toHaveLength(2);
    expect(testCalls.map((c) => c.command)).toEqual([`${prefix64}-first`, `${prefix64}-second`]);

    // WR-05: Saving governanceStrictPreToolUse=false in Settings syncs rulesData.governanceStrictPreToolUse in-place.
    await act(async () => {
      await result.current.updatePrefs({ governanceStrictPreToolUse: false });
    });
    expect(result.current.rulesData?.governanceStrictPreToolUse).toBe(false);

    // IN-01: Manual refresh failure sets rulesErrorOperation="fetch".
    failNextManualList = true;
    await act(async () => {
      await result.current.refreshRules({ manual: true });
    });
    expect(result.current.rulesErrorCode).toBe("MANUAL_REFRESH_ERR");
    expect(result.current.rulesErrorOperation).toBe("fetch");
  });
});

describe("Telemetry error surfacing and payload budget banner", () => {
  it("renders dedicated payloadTooLarge guidance for TELEMETRY_PAYLOAD_TOO_LARGE and updated Plugins Manager guidance for fetchFailed", () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={null}
        loading={false}
        errorCode="TELEMETRY_PAYLOAD_TOO_LARGE"
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    const payloadAlert = screen.getByRole("alert");
    expect(payloadAlert.textContent).toContain(
      "Telemetry snapshot exceeded payload budget (TELEMETRY_PAYLOAD_TOO_LARGE).",
    );
    expect(payloadAlert.textContent).not.toContain("Antigravity Plugins Manager");

    rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={makeHostContext()}
        snapshot={null}
        loading={false}
        errorCode="TELEMETRY_TOOL_ERROR"
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    const fetchAlert = screen.getByRole("alert");
    expect(fetchAlert.textContent).toContain("Telemetry fetch failed (TELEMETRY_TOOL_ERROR).");
    expect(fetchAlert.textContent).toContain("Antigravity Plugins Manager");
    expect(fetchAlert.textContent).toContain("agy-vitals_core");
  });

  it("extracts TELEMETRY_PAYLOAD_TOO_LARGE, sanitized path errors, and fallbacks from tool isError results in useMcpApp", async () => {
    vi.useFakeTimers();

    let nextListResult: { isError?: boolean; content: Array<{ type: string; text: string }> } = {
      isError: true,
      content: [
        {
          type: "text",
          text: "Tool vitals_list_tasks payload (828102 bytes) exceeds 524288 byte budget",
        },
      ],
    };
    let nextRetryResult: { isError?: boolean; content: Array<{ type: string; text: string }> } = {
      isError: true,
      content: [
        {
          type: "text",
          text: "Tool vitals_retry_conversation payload (600123 bytes) exceeds 524288 byte budget",
        },
      ],
    };
    let nextLogTailResult: { isError?: boolean; content: Array<{ type: string; text: string }> } = {
      isError: true,
      content: [
        {
          type: "text",
          text: "ENOENT reading /Users/alice/brain/task.log during tail read",
        },
      ],
    };

    const callServerToolMock = vi.fn(async ({ name }: { name: string }) => {
      if (name === MCP_TOOL_NAMES.LIST_TASKS) {
        return nextListResult;
      }
      if (name === MCP_TOOL_NAMES.RETRY_CONVERSATION) {
        return nextRetryResult;
      }
      if (name === MCP_TOOL_NAMES.READ_LOG_TAIL) {
        return nextLogTailResult;
      }
      return { content: [], structuredContent: {} };
    });

    const mockApp = {
      ontoolinput: undefined,
      ontoolresult: undefined,
      ontoolcancelled: undefined,
      onhostcontextchanged: undefined,
      onerror: undefined,
      connect: vi.fn(async () => {}),
      getHostCapabilities: vi.fn(() => ({ serverTools: { listChanged: false } })),
      getHostContext: vi.fn(() => ({ theme: "dark", displayMode: "inline", platform: "win32" })),
      callServerTool: callServerToolMock,
    } as unknown as App;

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => mockApp,
        initialSurface: "aux_pane",
        enablePolling: false,
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.telemetryErrorCode).toBe("TELEMETRY_PAYLOAD_TOO_LARGE");

    // Non-budget error with Windows absolute path gets redacted to <PATH> and <= 120 chars.
    nextListResult = {
      isError: true,
      content: [
        {
          type: "text",
          text: "Failed reading C:\\Users\\Alice\\brain\\conv-1\\transcript.jsonl during scan",
        },
      ],
    };
    await act(async () => {
      await result.current.refreshTelemetry({ manual: true });
    });
    expect(result.current.telemetryErrorCode).toBe("Failed reading <PATH> during scan");

    // Empty error content falls back to TELEMETRY_TOOL_ERROR.
    nextListResult = { isError: true, content: [] };
    await act(async () => {
      await result.current.refreshTelemetry({ manual: true });
    });
    expect(result.current.telemetryErrorCode).toBe("TELEMETRY_TOOL_ERROR");

    // retryConversation maps budget error to TELEMETRY_PAYLOAD_TOO_LARGE and empty content to RETRY_CONVERSATION_ERROR.
    await act(async () => {
      await result.current.retryConversation();
    });
    expect(result.current.telemetryErrorCode).toBe("TELEMETRY_PAYLOAD_TOO_LARGE");

    nextRetryResult = { isError: true, content: [] };
    await act(async () => {
      await result.current.retryConversation();
    });
    expect(result.current.telemetryErrorCode).toBe("RETRY_CONVERSATION_ERROR");

    // readLogTail propagates sanitized server error text and falls back to LOG_TAIL_TOOL_ERROR when empty.
    await expect(
      result.current.readLogTail(
        { logPath: "/Users/alice/brain/task.log", mode: "tail" },
        "conv-1/task-1",
      ),
    ).rejects.toThrow("ENOENT reading <PATH> during tail read");

    nextLogTailResult = { isError: true, content: [] };
    await expect(
      result.current.readLogTail(
        { logPath: "/Users/alice/brain/task.log", mode: "tail" },
        "conv-1/task-1",
      ),
    ).rejects.toThrow("LOG_TAIL_TOOL_ERROR");
  });
});
