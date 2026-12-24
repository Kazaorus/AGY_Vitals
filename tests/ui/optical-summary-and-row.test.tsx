import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  HealthFilterKey,
  HealthRootCause,
  HealthState,
  TelemetrySnapshot,
  TelemetryTask,
} from "../../src/shared";
import { TaskCapsuleRow } from "../../src/ui/components/TaskCapsuleRow";
import { TelemetrySummaryBar } from "../../src/ui/components/TelemetrySummaryBar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1:step-1",
    conversationId: "conv-1111-2222-3333",
    taskStepIndex: 1,
    title: "Vitest runner",
    commandLine: "npm run test:ui",
    startedAt: "2026-11-28T01:00:00.000Z",
    status: "running",
    logPath: "C:\\Users\\Alice\\.gemini\\antigravity\\brain\\conv-1\\tasks\\task-1.log",
    logExists: true,
    logBytes: 49_356,
    lastLogGrowthAt: "2026-11-28T01:05:00.000Z",
    quietDurationMs: 18_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeSnapshot(tasks: TelemetryTask[]): TelemetrySnapshot {
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-28T01:05:05.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T01:05:00.000Z",
      lastSuccessAt: "2026-11-28T01:05:00.000Z",
      endpoint: "http://localhost:5387",
    },
    summary: {
      activeSessionCount: 2,
      totalTaskCount: tasks.length,
      runningTaskCount: tasks.filter((t) => t.status === "running").length,
      silentTaskCount: tasks.filter((t) => t.status === "silent").length,
      discrepancyCount: tasks.filter((t) => t.dualSource.hasDiscrepancy).length,
      undeliveredCount: 0,
    },
    sessions: [],
    tasks,
  };
}

describe("TelemetrySummaryBar 8-slot optical filter strip (D-01)", () => {
  it("renders 8 fixed capsules in exact order, dims zero counts without removal, and resets to All on second click", () => {
    const activeTask = makeTask({
      taskKey: "t:active",
      health: {
        healthState: "ACTIVE",
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 0,
        evaluatedAt: "2026-11-28T01:05:00.000Z",
      },
    });
    const deadlockTask = makeTask({
      taskKey: "t:deadlock",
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
        evaluatedAt: "2026-11-28T01:05:00.000Z",
      },
    });

    const onFilterChange = vi.fn();
    const { rerender } = render(
      <TelemetrySummaryBar
        snapshot={makeSnapshot([activeTask, deadlockTask])}
        activeFilter="all"
        onFilterChange={onFilterChange}
      />,
    );

    const group = screen.getByRole("group", { name: "Filter Tasks by Health State" });
    const buttons = within(group).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("data-filter-key"))).toEqual([
      "all",
      "alerts",
      "ACTIVE",
      "SILENT_COMPUTING",
      "NEEDS_APPROVAL",
      "SUSPECTED_DEADLOCK",
      "ZOMBIE_STALE",
      "terminal",
    ] satisfies HealthFilterKey[]);

    expect(buttons[0].textContent).toContain("All");
    expect(buttons[0].textContent).toContain("2");
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
    expect(buttons[1].textContent).toContain("Alerts");
    expect(buttons[1].textContent).toContain("1");
    expect(buttons[7].textContent).toContain("Done·Failed");
    expect(buttons[7].textContent).toContain("0");

    // Zero-count unselected capsule remains in DOM with opacity-45 and dimmed fg-3 dot.
    const silentBtn = buttons[3];
    expect(silentBtn.className).toContain("opacity-45");
    expect(silentBtn.querySelector(".bg-fg-3")).not.toBeNull();
    expect(silentBtn.querySelector(".vitals-dot-silent")).toBeNull();

    // Metadata strip preserves Sessions and Source.
    expect(screen.getByText("2 / 20")).toBeTruthy();
    expect(screen.getByText("Source: LS + FS")).toBeTruthy();

    // Clicking Deadlock triggers SUSPECTED_DEADLOCK.
    fireEvent.click(buttons[5]);
    expect(onFilterChange).toHaveBeenCalledWith("SUSPECTED_DEADLOCK");

    // Clicking already-selected Deadlock resets back to all.
    rerender(
      <TelemetrySummaryBar
        snapshot={makeSnapshot([activeTask, deadlockTask])}
        activeFilter="SUSPECTED_DEADLOCK"
        onFilterChange={onFilterChange}
      />,
    );
    fireEvent.click(
      within(screen.getByRole("group", { name: "Filter Tasks by Health State" })).getAllByRole(
        "button",
      )[5],
    );
    expect(onFilterChange).toHaveBeenLastCalledWith("all");
  });

  it("renders loading skeleton with aria-busy=true and FS-Only source badge", () => {
    const { rerender } = render(<TelemetrySummaryBar snapshot={null} loading={true} />);
    expect(
      screen.getByRole("region", { name: "Telemetry Summary" }).getAttribute("aria-busy"),
    ).toBe("true");

    const fsOnlySnap = makeSnapshot([]);
    fsOnlySnap.conversationStatus = {
      mode: "fs_only",
      degradedReason: "missing_env",
      lastAttemptAt: "2026-11-28T01:05:00.000Z",
    };
    rerender(<TelemetrySummaryBar snapshot={fsOnlySnap} loading={false} />);
    expect(screen.getByText("Source: FS-Only")).toBeTruthy();
  });
});

describe("TaskCapsuleRow graded optical dots, non-nested DOM, and Tier 2 subrow (D-02, D-03, D-05, D-12)", () => {
  it("maps all 7 HealthStates to graded optical dots and falls back cleanly when task.health is absent", () => {
    const cases: Array<{
      state: HealthState;
      expectedLabel: string;
      expectedDot: string;
      expectedBadgeTone: string;
    }> = [
      {
        state: "ACTIVE",
        expectedLabel: "Active",
        expectedDot: "vitals-dot-active",
        expectedBadgeTone: "text-status-ok",
      },
      {
        state: "SILENT_COMPUTING",
        expectedLabel: "Silent",
        expectedDot: "vitals-dot-silent",
        expectedBadgeTone: "text-status-info",
      },
      {
        state: "NEEDS_APPROVAL",
        expectedLabel: "Approval",
        expectedDot: "vitals-dot-approval",
        expectedBadgeTone: "text-status-warn",
      },
      {
        state: "SUSPECTED_DEADLOCK",
        expectedLabel: "Deadlock",
        expectedDot: "vitals-dot-critical",
        expectedBadgeTone: "text-status-err",
      },
      {
        state: "ZOMBIE_STALE",
        expectedLabel: "Zombie",
        expectedDot: "vitals-dot-critical",
        expectedBadgeTone: "text-status-err",
      },
      {
        state: "DONE",
        expectedLabel: "Done",
        expectedDot: "vitals-dot-done",
        expectedBadgeTone: "text-status-ok",
      },
      {
        state: "FAILED",
        expectedLabel: "Failed",
        expectedDot: "vitals-dot-failed",
        expectedBadgeTone: "text-status-err",
      },
    ];

    for (const c of cases) {
      const task = makeTask({
        taskKey: `k:${c.state}`,
        health: {
          healthState: c.state,
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 0,
          evaluatedAt: "2026-11-28T01:05:00.000Z",
        },
      });
      const { container, unmount } = render(
        <TaskCapsuleRow task={task} selected={false} onSelect={vi.fn()} />,
      );

      const badge = screen.getByText(c.expectedLabel);
      expect(badge.className).toContain(c.expectedBadgeTone);
      expect(container.querySelector(`.${c.expectedDot}`)).not.toBeNull();

      const outer = container.firstElementChild as HTMLElement;
      if (c.state === "NEEDS_APPROVAL") {
        expect(outer.className).toContain("border-status-warn");
      }
      if (c.state === "ACTIVE" || c.state === "SILENT_COMPUTING" || c.state === "DONE") {
        expect(screen.queryByTestId("task-diagnostic-subrow")).toBeNull();
      }
      unmount();
    }

    // Absent task.health falls back smoothly to Phase 2 raw status presentation.
    const rawRunning = makeTask({ taskKey: "raw:running", status: "running", health: undefined });
    render(<TaskCapsuleRow task={rawRunning} selected={false} onSelect={vi.fn()} />);
    expect(screen.getByText("Running")).toBeTruthy();
  });

  it("renders non-nested outer div + primary button + sibling actionSlot with zero placeholder buttons", () => {
    const onSelect = vi.fn();
    const onAction = vi.fn();
    const task = makeTask();

    const { container, rerender } = render(
      <TaskCapsuleRow task={task} selected={false} onSelect={onSelect} />,
    );

    const outer = container.querySelector("[data-task-id]") as HTMLElement;
    expect(outer.tagName).toBe("DIV");
    expect(screen.queryByTestId("task-action-slot")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);

    rerender(
      <TaskCapsuleRow
        task={task}
        selected={true}
        onSelect={onSelect}
        actionSlot={
          <button type="button" onClick={onAction}>
            Inspect
          </button>
        }
      />,
    );

    const primaryBtn = container.querySelector("button[data-task-key]") as HTMLButtonElement;
    const actionBtn = screen.getByRole("button", { name: "Inspect" });
    expect(primaryBtn.getAttribute("aria-expanded")).toBe("true");
    expect(primaryBtn.contains(actionBtn)).toBe(false);

    fireEvent.click(actionBtn);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("renders human-readable root causes, max 3 :port pills + +N ports, Wakeup Needed, and DiscrepancyBadge in Tier 2 subrow", () => {
    const phraseCases: Array<[HealthRootCause, string]> = [
      ["GRANDCHILD_HANDLE_LEAK", "Detached grandchild holding stdout/stderr pipe open"],
      ["STDOUT_BUFFERING", "Process alive with buffered stdout (no disk flush)"],
      ["STDIN_BLOCKED", "Process waiting for interactive stdin input"],
      ["APPROVAL_GATE", "Waiting for user permission approval in Antigravity"],
      ["PROCESS_EXITED_STALE_STATE", "OS process exited while session remained RUNNING"],
    ];

    for (const [cause, phrase] of phraseCases) {
      const task = makeTask({
        taskKey: `cause:${cause}`,
        health: {
          healthState: cause === "APPROVAL_GATE" ? "NEEDS_APPROVAL" : "SUSPECTED_DEADLOCK",
          rootCause: cause,
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: 2,
          evaluatedAt: "2026-11-28T01:05:00.000Z",
        },
      });
      const { unmount } = render(
        <TaskCapsuleRow task={task} selected={false} onSelect={vi.fn()} />,
      );
      const causeNode = screen.getByTestId("task-root-cause");
      expect(causeNode.textContent).toBe(phrase);
      expect(causeNode.getAttribute("title")).toBe(cause);
      unmount();
    }

    const richTask = makeTask({
      taskKey: "rich:ports",
      dualSource: {
        lsRunState: "RUN_STATE_RUNNING",
        fsStatus: "silent",
        hasDiscrepancy: true,
        discrepancy: {
          kind: "ls_running_fs_completed",
          label: "LS: RUNNING / FS: Completed",
          detail: "Mismatch",
          severity: "warn",
        },
      },
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [
          { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 101, state: "Listen" },
          { localAddress: "127.0.0.1", localPort: 5173, owningProcess: 101, state: "Listen" },
          { localAddress: "127.0.0.1", localPort: 8080, owningProcess: 101, state: "Listen" },
          { localAddress: "127.0.0.1", localPort: 9229, owningProcess: 101, state: "Listen" },
        ],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-28T01:05:00.000Z",
      },
    });

    render(<TaskCapsuleRow task={richTask} selected={false} onSelect={vi.fn()} />);

    const subrow = screen.getByTestId("task-diagnostic-subrow");
    expect(subrow.className).toContain("border-l-[3px]");
    expect(subrow.className).toContain("border-l-status-err");
    expect(within(subrow).getByText(":3000")).toBeTruthy();
    expect(within(subrow).getByText(":5173")).toBeTruthy();
    expect(within(subrow).getByText(":8080")).toBeTruthy();
    expect(within(subrow).queryByText(":9229")).toBeNull();
    expect(within(subrow).getByText("+1 ports")).toBeTruthy();
    expect(within(subrow).getByText("Wakeup Needed")).toBeTruthy();
    expect(within(subrow).getByText("LS: RUNNING / FS: Completed")).toBeTruthy();
  });

  it("disambiguates subagent task-N badges with a 4-char conversation prefix and taskKey title while preserving exact task-N text queries", () => {
    const rootTask = makeTask({
      taskKey: "root-9999-aaaa/task-3",
      conversationId: "root-9999-aaaa",
      taskStepIndex: 3,
      parentConversationId: undefined,
    });
    const { unmount } = render(
      <TaskCapsuleRow task={rootTask} selected={false} onSelect={vi.fn()} />,
    );

    const rootLeaf = screen.getByText("task-3");
    const rootBadge = rootLeaf.closest("span[title]") as HTMLElement;
    expect(rootBadge.getAttribute("title")).toBe("root-9999-aaaa/task-3");
    expect(rootBadge.textContent).toBe("task-3");
    unmount();

    const subTask = makeTask({
      taskKey: "4f6f2d0a-70d5-44ce/task-3",
      conversationId: "4f6f2d0a-70d5-44ce",
      parentConversationId: "root-9999-aaaa",
      taskStepIndex: 3,
    });
    render(<TaskCapsuleRow task={subTask} selected={false} onSelect={vi.fn()} />);

    const subLeaf = screen.getByText("task-3");
    const subBadge = subLeaf.closest("span[title]") as HTMLElement;
    expect(subBadge.getAttribute("title")).toBe("4f6f2d0a-70d5-44ce/task-3");
    expect(subBadge.textContent).toBe("4f6f/task-3");
    expect(within(subBadge).getByText("4f6f/").getAttribute("aria-hidden")).toBe("true");
  });

  it("renders D-04 opaque boundary hints and D-10 exitDeliveryPending hint in SILENT_COMPUTING while removing overflow-hidden around dot (D-13)", () => {
    const boundaryCases: Array<{
      kind: "wsl_vm" | "remote_ssh" | "container_proxy";
      text: string;
    }> = [
      { kind: "wsl_vm", text: "WSL2 proxy boundary (guest activity opaque)" },
      { kind: "remote_ssh", text: "Remote SSH boundary (remote activity opaque)" },
      {
        kind: "container_proxy",
        text: "Container/device proxy boundary (inner activity opaque)",
      },
    ];

    for (const c of boundaryCases) {
      const task = makeTask({
        taskKey: `silent:${c.kind}`,
        status: "silent",
        health: {
          healthState: "SILENT_COMPUTING",
          boundaryKind: c.kind,
          wakeupNeeded: false,
          probeMode: "win32_cim",
          probeConfidence: "medium",
          listeningPorts: [],
          consecutiveZeroGrowth: 1,
          evaluatedAt: "2026-12-23T01:00:00.000Z",
        },
      });
      const { container, unmount } = render(
        <TaskCapsuleRow task={task} selected={false} onSelect={vi.fn()} />,
      );

      expect(container.querySelector(".vitals-dot-silent")).not.toBeNull();
      const subrow = screen.getByTestId("task-diagnostic-subrow");
      expect(subrow.className).toContain("border-l-status-info");
      expect(within(subrow).getByTestId("task-boundary-hint").textContent).toBe(c.text);

      // D-13: breathing-dot flex wrapper lacks overflow-hidden while title keeps truncate.
      const dotEl = container.querySelector(".vitals-dot-silent") as HTMLElement;
      expect(dotEl.parentElement?.className).not.toContain("overflow-hidden");
      const titleEl = dotEl.parentElement?.querySelector("span.truncate");
      expect(titleEl).not.toBeNull();

      unmount();
    }

    const pendingTask = makeTask({
      taskKey: "silent:exit-pending",
      status: "silent",
      health: {
        healthState: "SILENT_COMPUTING",
        exitDeliveryPending: true,
        wakeupNeeded: false,
        probeMode: "win32_cim",
        probeConfidence: "high",
        listeningPorts: [],
        consecutiveZeroGrowth: 1,
        evaluatedAt: "2026-12-23T01:00:00.000Z",
      },
    });
    const { container } = render(
      <TaskCapsuleRow task={pendingTask} selected={false} onSelect={vi.fn()} />,
    );
    expect(container.querySelector(".vitals-dot-silent")).not.toBeNull();
    const subrow = screen.getByTestId("task-diagnostic-subrow");
    expect(subrow.className).toContain("border-l-status-info");
    expect(within(subrow).getByTestId("task-exit-pending-hint").textContent).toBe(
      "Exit delivery pending (session busy)",
    );
  });

  it("refines WSL2 boundary hint for ok verdicts (including SUSPECTED_DEADLOCK stdin_blocked) and keeps fallback hint on fail-open (D-08)", () => {
    const cases: Array<{
      healthState: HealthState;
      probeStatus: "ok" | "no_match" | "ambiguous" | "timeout" | "error" | "unavailable";
      verdict:
        | "active_compute"
        | "remote_wait"
        | "non_interactive_wait"
        | "stdin_blocked"
        | "inconclusive";
      expectedText: string;
    }> = [
      {
        healthState: "SILENT_COMPUTING",
        probeStatus: "ok",
        verdict: "active_compute",
        expectedText: "WSL2 active compute",
      },
      {
        healthState: "SILENT_COMPUTING",
        probeStatus: "ok",
        verdict: "remote_wait",
        expectedText: "WSL2 remote wait",
      },
      {
        healthState: "SILENT_COMPUTING",
        probeStatus: "ok",
        verdict: "non_interactive_wait",
        expectedText: "WSL2 non-interactive wait",
      },
      {
        healthState: "SUSPECTED_DEADLOCK",
        probeStatus: "ok",
        verdict: "stdin_blocked",
        expectedText: "WSL2 probe: stdin blocked",
      },
      {
        healthState: "SILENT_COMPUTING",
        probeStatus: "no_match",
        verdict: "inconclusive",
        expectedText: "WSL2 proxy boundary (guest activity opaque)",
      },
      {
        healthState: "SILENT_COMPUTING",
        probeStatus: "timeout",
        verdict: "inconclusive",
        expectedText: "WSL2 proxy boundary (guest activity opaque)",
      },
    ];

    for (const c of cases) {
      const task = makeTask({
        taskKey: `wsl:${c.healthState}:${c.probeStatus}:${c.verdict}`,
        status: "silent",
        health: {
          healthState: c.healthState,
          ...(c.healthState === "SUSPECTED_DEADLOCK"
            ? { rootCause: "STDIN_BLOCKED" as const }
            : {}),
          boundaryKind: "wsl_vm",
          wakeupNeeded: c.healthState === "SUSPECTED_DEADLOCK",
          probeMode: "win32_cim",
          probeConfidence: "high",
          listeningPorts: [],
          consecutiveZeroGrowth: c.healthState === "SUSPECTED_DEADLOCK" ? 2 : 1,
          evaluatedAt: "2026-12-24T12:00:00.000Z",
          wslGuest: {
            probeStatus: c.probeStatus,
            verdict: c.verdict,
            distro: "Ubuntu",
            leafPid: 1001,
            leafComm: "cat",
            sampledAt: "2026-12-24T12:00:00.000Z",
            consecutiveZeroGrowth: c.healthState === "SUSPECTED_DEADLOCK" ? 2 : 0,
          },
        },
      });
      const { unmount } = render(
        <TaskCapsuleRow task={task} selected={false} onSelect={vi.fn()} />,
      );
      expect(screen.getByTestId("task-boundary-hint").textContent).toBe(c.expectedText);
      unmount();
    }
  });
});
