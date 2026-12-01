import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EscalationCandidate, EscalationSnapshotState } from "../../src/shared";
import { AutoEscalateBanner } from "../../src/ui/components/AutoEscalateBanner";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeCandidate(overrides: Partial<EscalationCandidate> = {}): EscalationCandidate {
  return {
    taskId: "conv-1::task-4",
    taskKey: "task-4",
    conversationId: "conv-1",
    rootSessionId: "root-1",
    title: "Stuck Build Task",
    healthState: "SUSPECTED_DEADLOCK",
    rootCause: "STDOUT_BUFFERING",
    wakeupReason: "deadlock_detected",
    probeConfidence: "high",
    severityLevel: 3,
    incidentFingerprint: "SUSPECTED_DEADLOCK:STDOUT_BUFFERING:deadlock_detected:18420::4096",
    firstEligibleAt: "2026-11-28T10:00:00.000Z",
    graceMs: 30_000,
    quietDurationMs: 45_000,
    listeningPorts: [3000],
    suggestedPrompt:
      "[AGY Vitals] Task task-4: state=SUSPECTED_DEADLOCK. Inspect via vitals_get_diagnostics.",
    ...overrides,
  };
}

function makeEscalationState(
  overrides: Partial<EscalationSnapshotState> = {},
): EscalationSnapshotState {
  return {
    enabled: true,
    countdownSeconds: 5,
    taskCooldownMs: 600_000,
    sessionCooldownMs: 180_000,
    maxPerSession: 3,
    readyCandidates: [makeCandidate()],
    sessions: {
      "root-1": {
        rootSessionId: "root-1",
        escalationCount: 1,
        maxPerSession: 3,
        circuitBreakerTripped: false,
      },
    },
    ...overrides,
  };
}

describe("AutoEscalateBanner", () => {
  it("ticks 5s countdown smoothly without resetting across 2.5s telemetry poll re-renders and auto-sends once at 0", () => {
    vi.useFakeTimers();
    const onSendEscalation = vi.fn();
    const onCancelEscalation = vi.fn();

    const { rerender } = render(
      <AutoEscalateBanner
        surface="aux_pane"
        escalation={makeEscalationState()}
        canSendMessage={true}
        activeRootSessionId="root-1"
        onSendEscalation={onSendEscalation}
        onCancelEscalation={onCancelEscalation}
        onCopyWakeupPrompt={vi.fn()}
        onResetCircuitBreaker={vi.fn()}
      />,
    );

    expect(screen.getByText("Auto-escalating task-4 (SUSPECTED_DEADLOCK) in 5s…")).toBeTruthy();
    expect(screen.getByText("Session escalations: 1/3")).toBeTruthy();

    // Advance 2s -> should show 3s.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("Auto-escalating task-4 (SUSPECTED_DEADLOCK) in 3s…")).toBeTruthy();

    // Simulate a 2.5s telemetry poll delivering brand-new object references for the SAME (taskId, incidentFingerprint).
    rerender(
      <AutoEscalateBanner
        surface="aux_pane"
        escalation={makeEscalationState({
          readyCandidates: [makeCandidate({ quietDurationMs: 47_500 })],
        })}
        canSendMessage={true}
        activeRootSessionId="root-1"
        onSendEscalation={onSendEscalation}
        onCancelEscalation={onCancelEscalation}
        onCopyWakeupPrompt={vi.fn()}
        onResetCircuitBreaker={vi.fn()}
      />,
    );

    // Countdown MUST NOT reset to 5s!
    expect(screen.getByText("Auto-escalating task-4 (SUSPECTED_DEADLOCK) in 3s…")).toBeTruthy();

    // Advance 3 more seconds -> reaches 0 and auto-sends exactly once.
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(onSendEscalation).toHaveBeenCalledTimes(1);
    expect(onSendEscalation.mock.calls[0][0].taskKey).toBe("task-4");

    // Additional timer ticks must not re-fire.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onSendEscalation).toHaveBeenCalledTimes(1);
  });

  it("halts auto-send on Cancel Escalation and sends immediately once on Send Escalation Now", () => {
    vi.useFakeTimers();
    const onSendEscalation = vi.fn();
    const onCancelEscalation = vi.fn();

    const { unmount } = render(
      <AutoEscalateBanner
        surface="aux_pane"
        escalation={makeEscalationState()}
        canSendMessage={true}
        activeRootSessionId="root-1"
        onSendEscalation={onSendEscalation}
        onCancelEscalation={onCancelEscalation}
        onCopyWakeupPrompt={vi.fn()}
        onResetCircuitBreaker={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Cancel Escalation" }));
    expect(onCancelEscalation).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onSendEscalation).not.toHaveBeenCalled();

    unmount();

    // Re-mount fresh candidate and click Send Escalation Now.
    render(
      <AutoEscalateBanner
        surface="aux_pane"
        escalation={makeEscalationState()}
        canSendMessage={true}
        activeRootSessionId="root-1"
        onSendEscalation={onSendEscalation}
        onCancelEscalation={onCancelEscalation}
        onCopyWakeupPrompt={vi.fn()}
        onResetCircuitBreaker={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send Escalation Now" }));
    expect(onSendEscalation).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(onSendEscalation).toHaveBeenCalledTimes(1);
  });

  it("renders global degraded notice with Copy Wakeup Prompt and Dismiss Notice without sending messages", () => {
    vi.useFakeTimers();
    const onSendEscalation = vi.fn();
    const onCopyWakeupPrompt = vi.fn();

    render(
      <AutoEscalateBanner
        surface="global"
        escalation={makeEscalationState()}
        canSendMessage={false}
        onSendEscalation={onSendEscalation}
        onCancelEscalation={vi.fn()}
        onCopyWakeupPrompt={onCopyWakeupPrompt}
        onResetCircuitBreaker={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("auto-escalate-countdown")).toBeNull();
    const notice = screen.getByTestId("auto-escalate-global-notice");
    expect(notice.textContent).toContain(
      "Auto-Escalate requires a session side pane (aux_pane). 1 task(s) are ready for wakeup.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy Wakeup Prompt" }));
    expect(onCopyWakeupPrompt).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onSendEscalation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Notice" }));
    expect(screen.queryByTestId("auto-escalate-global-notice")).toBeNull();
  });

  it("degrades unverified aux_pane (canSendMessage=false) to safe copy notice without auto-sending", () => {
    vi.useFakeTimers();
    const onSendEscalation = vi.fn();
    const onCopyWakeupPrompt = vi.fn();

    render(
      <AutoEscalateBanner
        surface="aux_pane"
        escalation={makeEscalationState()}
        canSendMessage={false}
        activeRootSessionId="root-1"
        onSendEscalation={onSendEscalation}
        onCancelEscalation={vi.fn()}
        onCopyWakeupPrompt={onCopyWakeupPrompt}
        onResetCircuitBreaker={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("auto-escalate-countdown")).toBeNull();
    const notice = screen.getByTestId("auto-escalate-unverified-notice");
    expect(notice.textContent).toContain(
      "Direct Auto-Escalate paused: host session binding unverified. Copy the wakeup prompt for 1 task(s) to paste into the target session.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy Wakeup Prompt" }));
    expect(onCopyWakeupPrompt).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onSendEscalation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Notice" }));
    expect(screen.queryByTestId("auto-escalate-unverified-notice")).toBeNull();
  });

  it("renders circuit breaker reached banner with Reset Circuit Breaker and stays hidden on inline surface", () => {
    const onResetCircuitBreaker = vi.fn();
    const trippedState = makeEscalationState({
      readyCandidates: [],
      sessions: {
        "root-1": {
          rootSessionId: "root-1",
          escalationCount: 3,
          maxPerSession: 3,
          circuitBreakerTripped: true,
        },
      },
    });

    const { rerender } = render(
      <AutoEscalateBanner
        surface="aux_pane"
        escalation={trippedState}
        canSendMessage={true}
        activeRootSessionId="root-1"
        onSendEscalation={vi.fn()}
        onCancelEscalation={vi.fn()}
        onCopyWakeupPrompt={vi.fn()}
        onResetCircuitBreaker={onResetCircuitBreaker}
      />,
    );

    const breaker = screen.getByTestId("auto-escalate-circuit-breaker");
    expect(breaker.textContent).toContain("Auto-Escalate circuit breaker reached (3/3).");

    fireEvent.click(screen.getByRole("button", { name: "Reset Circuit Breaker" }));
    expect(onResetCircuitBreaker).toHaveBeenCalledWith("root-1");

    // Inline surface never renders AutoEscalateBanner.
    rerender(
      <AutoEscalateBanner
        surface="inline"
        escalation={makeEscalationState()}
        canSendMessage={true}
        activeRootSessionId="root-1"
        onSendEscalation={vi.fn()}
        onCancelEscalation={vi.fn()}
        onCopyWakeupPrompt={vi.fn()}
        onResetCircuitBreaker={onResetCircuitBreaker}
      />,
    );
    expect(screen.queryByTestId("auto-escalate-banner")).toBeNull();
  });
});
