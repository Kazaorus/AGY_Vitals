import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLineageForest,
  getTaskCompositeId,
  type HealthState,
  type SubagentSummary,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
} from "../../src/shared";
import { LineageTree } from "../../src/ui/components/LineageTree";
import { TaskCapsuleRow } from "../../src/ui/components/TaskCapsuleRow";

afterEach(() => {
  cleanup();
});

function makeTask(
  overrides: Partial<TelemetryTask> & { conversationId: string; taskKey: string },
): TelemetryTask {
  return {
    taskStepIndex: 1,
    title: overrides.title ?? "Background command",
    commandLine: overrides.commandLine ?? "npm run test",
    status: overrides.status ?? "running",
    logExists: true,
    logBytes: 1024,
    quietDurationMs: 0,
    recentBytesPerSec: 128,
    undeliveredCount: 0,
    dualSource: overrides.dualSource ?? {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: overrides.status ?? "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeHealth(
  healthState: HealthState,
  extras?: Partial<NonNullable<TelemetryTask["health"]>>,
) {
  return {
    healthState,
    wakeupNeeded: false,
    probeMode: "win32_cim" as const,
    probeConfidence: "high" as const,
    listeningPorts: [],
    consecutiveZeroGrowth: 0,
    evaluatedAt: "2026-11-28T09:00:00Z",
    ...extras,
  };
}

function makeSubagent(
  overrides: Partial<SubagentSummary> & { conversationId: string },
): SubagentSummary {
  return {
    typeName: "explorer",
    role: "Worker Agent",
    state: "SUBAGENT_STATE_ALIVE",
    workspaceUris: ["file:///f:/neiproj/agy-vitals"],
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<TelemetrySession> & { conversationId: string },
): TelemetrySession {
  return {
    lastActivityAt: "2026-11-28T09:00:00Z",
    undeliveredCount: 0,
    subagents: [],
    tasks: [],
    ...overrides,
  };
}

function makeSnapshot(sessions: TelemetrySession[]): TelemetrySnapshot {
  const allTasks = sessions.flatMap((s) => s.tasks);
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-28T09:00:00Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus: {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-28T09:00:00Z",
      lastSuccessAt: "2026-11-28T09:00:00Z",
    },
    summary: {
      activeSessionCount: sessions.length,
      totalTaskCount: allTasks.length,
      runningTaskCount: 0,
      silentTaskCount: 0,
      discrepancyCount: 0,
      undeliveredCount: 0,
    },
    sessions,
    tasks: allTasks,
  };
}

function renderTaskTestRow(task: TelemetryTask) {
  return (
    <div data-testid={`task-row-${getTaskCompositeId(task)}`} data-task-title={task.title}>
      {task.title}
    </div>
  );
}

describe("LineageTree and SubagentNodeRow", () => {
  it("caps visual indentation at depth >= 3 (<= 40px) and renders L3/L4 monospace badges", () => {
    const root = makeSession({
      conversationId: "root-conv-1111",
      workspaceName: "agy-vitals",
      title: "Root Session",
      lsRunState: "RUN_STATE_RUNNING",
      subagents: [makeSubagent({ conversationId: "l1-node", role: "Level 1 Planner" })],
    });
    const l1 = makeSession({
      conversationId: "l1-node",
      parentConversationId: "root-conv-1111",
      rootConversationId: "root-conv-1111",
      subagents: [makeSubagent({ conversationId: "l2-node", role: "Level 2 Builder" })],
    });
    const l2 = makeSession({
      conversationId: "l2-node",
      parentConversationId: "l1-node",
      rootConversationId: "root-conv-1111",
      subagents: [makeSubagent({ conversationId: "l3-node", role: "Level 3 Tester" })],
    });
    const l3 = makeSession({
      conversationId: "l3-node",
      parentConversationId: "l2-node",
      rootConversationId: "root-conv-1111",
      subagents: [makeSubagent({ conversationId: "l4-node", role: "Level 4 Leaf" })],
    });
    const l4 = makeSession({
      conversationId: "l4-node",
      parentConversationId: "l3-node",
      rootConversationId: "root-conv-1111",
      tasks: [
        makeTask({
          conversationId: "l4-node",
          taskKey: "l4:step-1",
          title: "Deep Leaf Command",
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, l1, l2, l3, l4]));
    const { container } = render(
      <LineageTree
        roots={forest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );

    const w1 = container.querySelector('[data-lineage-node="l1-node"]');
    const w2 = container.querySelector('[data-lineage-node="l2-node"]');
    const w3 = container.querySelector('[data-lineage-node="l3-node"]');
    const w4 = container.querySelector('[data-lineage-node="l4-node"]');

    expect(w1?.className).toContain("pl-4");
    expect(w2?.className).toContain("pl-4");
    expect(w3?.className).toContain("pl-2");
    expect(w4?.className).toContain("pl-0");
    expect(w1?.className).toContain("border-l");

    expect(screen.getByText("L3")).toBeTruthy();
    expect(screen.getByText("L4")).toBeTruthy();
    expect(screen.queryByText("L1")).toBeNull();
    expect(screen.queryByText("L2")).toBeNull();
    expect(screen.getByText("Deep Leaf Command")).toBeTruthy();
  });

  it("auto-expands alive/active subagents, auto-collapses killed ordinary terminal subagents, and toggles on click", () => {
    const aliveTask = makeTask({
      conversationId: "alive-sub",
      taskKey: "alive:1",
      title: "Running Watcher",
      status: "running",
      health: makeHealth("ACTIVE"),
    });
    const killedTask = makeTask({
      conversationId: "killed-sub",
      taskKey: "killed:1",
      title: "Old Completed Build",
      status: "completed",
      health: makeHealth("DONE"),
      dualSource: {
        lsRunState: "RUN_STATE_IDLE",
        fsStatus: "completed",
        hasDiscrepancy: false,
      },
    });

    const root = makeSession({
      conversationId: "root-conv",
      title: "Parent",
      subagents: [
        makeSubagent({
          conversationId: "alive-sub",
          role: "Active Worker",
          state: "SUBAGENT_STATE_ALIVE",
        }),
        makeSubagent({
          conversationId: "killed-sub",
          role: "Retired Worker",
          state: "SUBAGENT_STATE_KILLED",
        }),
      ],
    });
    const aliveSession = makeSession({
      conversationId: "alive-sub",
      parentConversationId: "root-conv",
      tasks: [aliveTask],
    });
    const killedSession = makeSession({
      conversationId: "killed-sub",
      parentConversationId: "root-conv",
      lsRunState: "RUN_STATE_IDLE",
      tasks: [killedTask],
    });

    const forest = buildLineageForest(makeSnapshot([root, aliveSession, killedSession]));
    render(
      <LineageTree
        roots={forest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );

    const aliveBtn = screen.getByRole("button", { name: /Active Worker/i });
    const killedBtn = screen.getByRole("button", { name: /Retired Worker/i });

    expect(aliveBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Running Watcher")).toBeTruthy();

    expect(killedBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Old Completed Build")).toBeNull();

    fireEvent.click(killedBtn);
    expect(killedBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Old Completed Build")).toBeTruthy();

    fireEvent.click(aliveBtn);
    expect(aliveBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Running Watcher")).toBeNull();
  });

  it("propagates NEEDS_APPROVAL badges up ancestors, highlights guide rail, and force-expands collapsed ancestors", () => {
    const baseRoot = makeSession({
      conversationId: "root-app",
      workspaceName: "agy-vitals",
      title: "Main Session",
      subagents: [makeSubagent({ conversationId: "parent-sub", role: "Parent Agent" })],
    });
    const baseParentSub = makeSession({
      conversationId: "parent-sub",
      parentConversationId: "root-app",
      subagents: [makeSubagent({ conversationId: "child-sub", role: "Child Agent" })],
    });
    const baseChildSub = makeSession({
      conversationId: "child-sub",
      parentConversationId: "parent-sub",
      tasks: [
        makeTask({
          conversationId: "child-sub",
          taskKey: "c:1",
          title: "Deploy Script",
          status: "running",
          health: makeHealth("ACTIVE"),
        }),
      ],
    });

    const initialForest = buildLineageForest(makeSnapshot([baseRoot, baseParentSub, baseChildSub]));
    const { container, rerender } = render(
      <LineageTree
        roots={initialForest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );

    const parentBtn = screen.getByRole("button", { name: /Parent Agent/i });
    expect(parentBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(parentBtn);
    expect(parentBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Deploy Script")).toBeNull();

    // Now trigger two NEEDS_APPROVAL tasks inside child-sub
    const approvalChildSub = makeSession({
      conversationId: "child-sub",
      parentConversationId: "parent-sub",
      tasks: [
        makeTask({
          conversationId: "child-sub",
          taskKey: "c:1",
          title: "Deploy Script",
          status: "pending",
          isApprovalPending: true,
          health: makeHealth("NEEDS_APPROVAL"),
        }),
        makeTask({
          conversationId: "child-sub",
          taskKey: "c:2",
          title: "Migrate DB",
          status: "pending",
          isApprovalPending: true,
          health: makeHealth("NEEDS_APPROVAL"),
        }),
      ],
    });
    const nextForest = buildLineageForest(
      makeSnapshot([baseRoot, baseParentSub, approvalChildSub]),
    );
    rerender(
      <LineageTree
        roots={nextForest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );

    const updatedParentBtn = screen.getByRole("button", { name: /Parent Agent/i });
    expect(updatedParentBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Deploy Script")).toBeTruthy();
    expect(screen.getByText("Migrate DB")).toBeTruthy();

    const approvalBadges = screen.getAllByText("Approval Needed (2)");
    // Root header + parent-sub + child-sub all display Approval Needed (2)
    expect(approvalBadges.length).toBe(3);

    const parentWrapper = container.querySelector('[data-lineage-node="parent-sub"]');
    const childWrapper = container.querySelector('[data-lineage-node="child-sub"]');
    expect(parentWrapper?.className).toContain("border-l-2");
    expect(parentWrapper?.className).toContain("border-status-warn");
    expect(childWrapper?.className).toContain("border-l-2");
    expect(childWrapper?.className).toContain("border-status-warn");
  });

  it("separates alive empty subagents, folds past empty subagents, and folds >3 ordinary terminal tasks", () => {
    const tasks: TelemetryTask[] = [
      makeTask({
        conversationId: "root-fold",
        taskKey: "t:protected",
        taskStepIndex: 1,
        title: "Protected Wakeup Done",
        status: "completed",
        finishedAt: "2026-11-28T08:00:00Z",
        health: makeHealth("DONE", { wakeupNeeded: true, wakeupReason: "undelivered_messages" }),
        dualSource: {
          lsRunState: "RUN_STATE_RUNNING",
          fsStatus: "completed",
          hasDiscrepancy: true,
        },
      }),
      ...Array.from({ length: 5 }, (_, idx) =>
        makeTask({
          conversationId: "root-fold",
          taskKey: `t:done-${idx + 1}`,
          taskStepIndex: idx + 2,
          title: `Ordinary Done ${idx + 1}`,
          status: "completed",
          finishedAt: `2026-11-28T08:0${5 - idx}:00Z`,
          health: makeHealth("DONE"),
          dualSource: {
            lsRunState: "RUN_STATE_IDLE",
            fsStatus: "completed",
            hasDiscrepancy: false,
          },
        }),
      ),
    ];

    const root = makeSession({
      conversationId: "root-fold",
      title: "Folding Session",
      tasks,
      subagents: [
        makeSubagent({
          conversationId: "alive-empty",
          role: "Researcher",
          typeName: "explorer",
          state: "SUBAGENT_STATE_ALIVE",
        }),
        makeSubagent({
          conversationId: "past-empty-1",
          role: "Past Planner 1",
          state: "SUBAGENT_STATE_KILLED",
        }),
        makeSubagent({
          conversationId: "past-empty-2",
          role: "Past Planner 2",
          state: "SUBAGENT_STATE_KILLED",
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root]));
    const { rerender } = render(
      <LineageTree
        roots={forest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );

    // Alive empty subagent renders as non-collapsible capsule with "Active · no shell tasks"
    expect(screen.getByText("Researcher")).toBeTruthy();
    expect(screen.getByText("Active · no shell tasks")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Researcher/i })).toBeNull();

    // Past empty subagents fold into "+2 past subagents"
    expect(screen.queryByText("Past Planner 1")).toBeNull();
    const pastToggle = screen.getByRole("button", { name: "+2 past subagents" });
    expect(pastToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(pastToggle);
    expect(pastToggle.textContent).toBe("Hide past subagents");
    expect(pastToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Past Planner 1")).toBeTruthy();
    expect(screen.getByText("Past Planner 2")).toBeTruthy();

    // Protected wakeup terminal task + first 3 ordinary terminal tasks visible; remaining 2 folded
    expect(screen.getByText("Protected Wakeup Done")).toBeTruthy();
    expect(screen.getByText("Ordinary Done 1")).toBeTruthy();
    expect(screen.getByText("Ordinary Done 2")).toBeTruthy();
    expect(screen.getByText("Ordinary Done 3")).toBeTruthy();
    expect(screen.queryByText("Ordinary Done 4")).toBeNull();
    expect(screen.queryByText("Ordinary Done 5")).toBeNull();

    const completedToggle = screen.getByRole("button", { name: "Completed (+2)" });
    expect(completedToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(completedToggle);
    expect(completedToggle.textContent).toBe("Hide 2 Completed");
    expect(completedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Ordinary Done 4")).toBeTruthy();
    expect(screen.getByText("Ordinary Done 5")).toBeTruthy();

    // When activeHealthFilter === "terminal", all terminal tasks render expanded without Completed (+N)
    rerender(
      <LineageTree
        roots={forest.roots}
        activeHealthFilter="terminal"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );
    expect(screen.queryByRole("button", { name: /Completed/i })).toBeNull();
    expect(screen.getByText("Ordinary Done 4")).toBeTruthy();
    expect(screen.getByText("Ordinary Done 5")).toBeTruthy();

    // Also verify within root container there are no stray empty buttons
    const rootContainer = screen.getByText(/Folding Session/).closest("[data-lineage-root]");
    expect(rootContainer).toBeTruthy();
    if (rootContainer) {
      expect(within(rootContainer as HTMLElement).getByText("Protected Wakeup Done")).toBeTruthy();
    }
  });

  it("renders dangling NEEDS_APPROVAL run_command tasks under collapsed subagent with amber tint, short prefix badge, and ancestor force-expansion", () => {
    const root = makeSession({
      conversationId: "root-main",
      workspaceName: "agy-vitals",
      title: "Main Session",
      subagents: [
        makeSubagent({
          conversationId: "a1b2c3d4-sub",
          role: "Builder Subagent",
          state: "SUBAGENT_STATE_KILLED",
        }),
      ],
    });
    const subRunning = makeSession({
      conversationId: "a1b2c3d4-sub",
      parentConversationId: "root-main",
      hasPendingApproval: true,
      tasks: [
        makeTask({
          conversationId: "a1b2c3d4-sub",
          parentConversationId: "root-main",
          taskKey: "a1b2c3d4-sub/task-3",
          taskStepIndex: 3,
          title: "npm run migrate",
          commandLine: "npm run migrate",
          status: "pending",
          isApprovalPending: true,
          logExists: false,
          logBytes: 0,
          health: makeHealth("NEEDS_APPROVAL", {
            rootCause: "APPROVAL_GATE",
            probeConfidence: "none",
          }),
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, subRunning]));
    const { container } = render(
      <LineageTree
        roots={forest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={(task) => (
          <TaskCapsuleRow task={task} selected={false} onSelect={() => {}} />
        )}
      />,
    );

    // Ancestor subagent button is force-expanded and shows pending approval count (1)
    const subBtn = screen.getByRole("button", { name: /Builder Subagent/i });
    expect(subBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByText("Approval Needed (1)").length).toBe(2);

    // Capsule row has amber NEEDS_APPROVAL styling and short prefix "a1b2/task-3" with full taskKey tooltip
    const taskRow = container.querySelector('[data-task-id="a1b2c3d4-sub::a1b2c3d4-sub/task-3"]');
    expect(taskRow?.getAttribute("data-health-state")).toBe("NEEDS_APPROVAL");
    expect(taskRow?.className).toContain("border-status-warn");

    const stepLeaf = screen.getByText("task-3");
    const stepBadge = stepLeaf.closest("span[title]") as HTMLElement;
    expect(stepBadge.getAttribute("title")).toBe("a1b2c3d4-sub/task-3");
    expect(stepBadge.textContent).toBe("a1b2/task-3");
  });

  it("removes overflow-hidden from SubagentNodeRow breathing-dot flex wrapper while preserving title truncate (D-13)", () => {
    const root = makeSession({
      conversationId: "root-halo",
      workspaceName: "agy-vitals",
      title: "Root Session",
      subagents: [
        makeSubagent({
          conversationId: "sub-halo",
          role: "Very Long Subagent Role Title That Should Still Truncate Cleanly",
          state: "SUBAGENT_STATE_ALIVE",
        }),
      ],
    });
    const sub = makeSession({
      conversationId: "sub-halo",
      parentConversationId: "root-halo",
      tasks: [
        makeTask({
          conversationId: "sub-halo",
          taskKey: "sub-halo:1",
          title: "Running build",
          status: "running",
          health: makeHealth("ACTIVE"),
        }),
      ],
    });

    const forest = buildLineageForest(makeSnapshot([root, sub]));
    const { container } = render(
      <LineageTree
        roots={forest.roots}
        activeHealthFilter="all"
        collapseTerminalDefault={true}
        renderTaskRow={renderTaskTestRow}
      />,
    );

    const subRow = container.querySelector('[data-subagent-id="sub-halo"]') as HTMLElement;
    const dotEl = subRow.querySelector(".vitals-dot-active") as HTMLElement;
    expect(dotEl).not.toBeNull();
    expect(dotEl.parentElement?.className).not.toContain("overflow-hidden");
    expect(dotEl.parentElement?.querySelector("span.truncate")).not.toBeNull();
  });
});
