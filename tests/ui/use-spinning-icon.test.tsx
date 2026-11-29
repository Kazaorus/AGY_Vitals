import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BaselineExportReport,
  HostContextSnapshot,
  SchedulerMetricsSnapshot,
  TelemetrySnapshot,
} from "../../src/shared";
import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  SURFACE_SUBTITLES,
} from "../../src/shared";
import { HostDiagnosticsView } from "../../src/ui/components/HostDiagnosticsView";
import { SurfaceHeader } from "../../src/ui/components/SurfaceHeader";
import { TelemetryWorkspace } from "../../src/ui/components/TelemetryWorkspace";
import {
  REFRESH_SPIN_CYCLE_MS,
  REFRESH_SPIN_FALLBACK_GRACE_MS,
  useSpinningIcon,
} from "../../src/ui/hooks/use-spinning-icon";

function SpinProbe({ active }: { active: boolean }) {
  const { spinning, onAnimationIteration } = useSpinningIcon(active);
  return (
    <button type="button" disabled={spinning} data-spinning={spinning ? "true" : "false"}>
      <svg
        data-testid="spin-icon"
        className={spinning ? "vitals-spin" : undefined}
        onAnimationIteration={onAnimationIteration}
        aria-hidden="true"
      />
    </button>
  );
}

const DEFAULT_HOST_CONTEXT: HostContextSnapshot = {
  theme: "dark",
  displayMode: "inline",
  platform: "desktop",
};

const EMPTY_TELEMETRY_SNAPSHOT: TelemetrySnapshot = {
  schemaVersion: 1,
  generatedAt: "2026-11-28T07:00:00.000Z",
  windowHours: 24,
  maxSessions: 20,
  conversationStatus: {
    mode: "ls_and_fs",
    lastAttemptAt: "2026-11-28T07:00:00.000Z",
    lastSuccessAt: "2026-11-28T07:00:00.000Z",
    endpoint: "localhost:5387",
  },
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
};

const EMPTY_SCHEDULER_METRICS: SchedulerMetricsSnapshot = {
  maxConcurrency: 4,
  inFlightCount: 0,
  peakInFlightCount: 0,
  queuedCount: 0,
  totalDispatched: 0,
  totalCompleted: 0,
  totalDeduped: 0,
  totalFailed: 0,
  documentHidden: false,
  pollIntervalMs: 2500,
  lanes: [
    { laneId: "A", state: "idle", completedCount: 0 },
    { laneId: "B", state: "idle", completedCount: 0 },
    { laneId: "C", state: "idle", completedCount: 0 },
    { laneId: "D", state: "idle", completedCount: 0 },
  ],
};

const EMPTY_EXPORT_REPORT: BaselineExportReport = {
  schemaVersion: 1,
  exportedAt: "2026-11-28T07:00:00.000Z",
  plugin: {
    name: PLUGIN_NAME,
    displayName: PLUGIN_DISPLAY_NAME,
    version: PLUGIN_VERSION,
    serverName: "agy-vitals_core",
  },
  surface: "aux_pane",
  surfaceSubtitle: SURFACE_SUBTITLES.aux_pane,
  diagnostics: null,
  capabilities: {
    serverTools: true,
    message: true,
    updateModelContext: true,
    openLinks: true,
    toggleAuxPane: "unprobed",
  },
  hostContext: DEFAULT_HOST_CONTEXT,
  themeSwatches: [],
  scheduler: EMPTY_SCHEDULER_METRICS,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSpinningIcon", () => {
  it("completes at least one full 360deg rotation on a fast 30ms refresh and stops on animationiteration", () => {
    vi.useFakeTimers();
    const { rerender } = render(<SpinProbe active={false} />);

    const button = screen.getByRole("button") as HTMLButtonElement;
    const icon = screen.getByTestId("spin-icon");
    expect(button.disabled).toBe(false);
    expect(icon.getAttribute("class") ?? "").not.toContain("vitals-spin");

    rerender(<SpinProbe active={true} />);
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    // Simulate fast 30ms local MCP response.
    act(() => {
      vi.advanceTimersByTime(30);
    });
    rerender(<SpinProbe active={false} />);
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    // Mid-rotation (500ms elapsed): must remain spinning.
    act(() => {
      vi.advanceTimersByTime(470);
    });
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    // Iteration completes at 600ms: stops cleanly on boundary.
    act(() => {
      vi.advanceTimersByTime(100);
      fireEvent.animationIteration(icon);
    });
    expect(button.disabled).toBe(false);
    expect(icon.getAttribute("class") ?? "").not.toContain("vitals-spin");
  });

  it("keeps spinning across multiple cycles for slow 1500ms refreshes and settles at exact iteration boundary (1800ms)", () => {
    vi.useFakeTimers();
    const { rerender } = render(<SpinProbe active={true} />);
    const button = screen.getByRole("button") as HTMLButtonElement;
    const icon = screen.getByTestId("spin-icon");

    // 600ms: iteration 1 ends while request is still active -> keep spinning.
    act(() => {
      vi.advanceTimersByTime(REFRESH_SPIN_CYCLE_MS);
      fireEvent.animationIteration(icon);
    });
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    // 1200ms: iteration 2 ends while request is still active -> keep spinning.
    act(() => {
      vi.advanceTimersByTime(REFRESH_SPIN_CYCLE_MS);
      fireEvent.animationIteration(icon);
    });
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    // 1500ms: request resolves mid-cycle (180deg) -> do NOT snap back!
    act(() => {
      vi.advanceTimersByTime(300);
    });
    rerender(<SpinProbe active={false} />);
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    // 1800ms: iteration 3 finishes -> settles cleanly at 0deg.
    act(() => {
      vi.advanceTimersByTime(300);
      fireEvent.animationIteration(icon);
    });
    expect(button.disabled).toBe(false);
    expect(icon.getAttribute("class") ?? "").not.toContain("vitals-spin");
  });

  it("falls back to timeout slightly above cycle completion when animationiteration events do not fire", () => {
    vi.useFakeTimers();
    const { rerender } = render(<SpinProbe active={true} />);
    const button = screen.getByRole("button") as HTMLButtonElement;
    const icon = screen.getByTestId("spin-icon");

    // Fast 30ms refresh -> remaining 570ms + 80ms grace = 650ms.
    act(() => {
      vi.advanceTimersByTime(30);
    });
    rerender(<SpinProbe active={false} />);
    expect(button.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(REFRESH_SPIN_CYCLE_MS - 30 + REFRESH_SPIN_FALLBACK_GRACE_MS - 1);
    });
    expect(button.disabled).toBe(true);
    expect(icon.getAttribute("class") ?? "").toContain("vitals-spin");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.disabled).toBe(false);
    expect(icon.getAttribute("class") ?? "").not.toContain("vitals-spin");
  });

  it("applies full-cycle spin behavior across SurfaceHeader, TelemetryWorkspace, and HostDiagnosticsView Refresh buttons", () => {
    vi.useFakeTimers();

    // 1) SurfaceHeader
    const headerRender = render(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        diagnosticsExpanded={false}
        loading={true}
        onRefresh={vi.fn()}
        onToggleDiagnostics={vi.fn()}
        refreshLabel="Refresh Telemetry"
      />,
    );
    const headerBtn = screen.getByRole("button", {
      name: "Refresh Telemetry",
    }) as HTMLButtonElement;
    const headerIcon = headerBtn.querySelector("svg") as SVGSVGElement;
    expect(headerIcon.getAttribute("class") ?? "").toContain("vitals-spin");

    headerRender.rerender(
      <SurfaceHeader
        surface="aux_pane"
        theme="dark"
        diagnosticsExpanded={false}
        loading={false}
        onRefresh={vi.fn()}
        onToggleDiagnostics={vi.fn()}
        refreshLabel="Refresh Telemetry"
      />,
    );
    expect(headerBtn.disabled).toBe(true);
    expect(headerIcon.getAttribute("class") ?? "").toContain("vitals-spin");

    act(() => {
      fireEvent.animationIteration(headerIcon);
    });
    expect(headerBtn.disabled).toBe(false);
    expect(headerIcon.getAttribute("class") ?? "").not.toContain("vitals-spin");
    cleanup();

    // 2) TelemetryWorkspace (empty state + error banner)
    const workspaceRender = render(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={DEFAULT_HOST_CONTEXT}
        snapshot={EMPTY_TELEMETRY_SNAPSHOT}
        loading={false}
        refreshing={true}
        errorCode="E_TIMEOUT"
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    const workspaceButtons = screen.getAllByRole("button", {
      name: "Refresh Telemetry",
    }) as HTMLButtonElement[];
    expect(workspaceButtons).toHaveLength(2);
    for (const btn of workspaceButtons) {
      expect(btn.disabled).toBe(true);
      expect(btn.querySelector("svg")?.getAttribute("class") ?? "").toContain("vitals-spin");
    }

    workspaceRender.rerender(
      <TelemetryWorkspace
        surface="aux_pane"
        hostContext={DEFAULT_HOST_CONTEXT}
        snapshot={EMPTY_TELEMETRY_SNAPSHOT}
        loading={false}
        refreshing={false}
        errorCode="E_TIMEOUT"
        selectedTaskId={null}
        onSelectTask={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    for (const btn of workspaceButtons) {
      expect(btn.disabled).toBe(true);
      expect(btn.querySelector("svg")?.getAttribute("class") ?? "").toContain("vitals-spin");
    }

    act(() => {
      fireEvent.animationIteration(workspaceButtons[0].querySelector("svg") as SVGSVGElement);
    });
    for (const btn of workspaceButtons) {
      expect(btn.disabled).toBe(false);
      expect(btn.querySelector("svg")?.getAttribute("class") ?? "").not.toContain("vitals-spin");
    }
    cleanup();

    // 3) HostDiagnosticsView (error banner)
    const diagRender = render(
      <HostDiagnosticsView
        surface="aux_pane"
        diagnostics={null}
        capabilities={{
          serverTools: true,
          message: true,
          updateModelContext: true,
          openLinks: true,
          toggleAuxPane: "unprobed",
        }}
        hostContext={DEFAULT_HOST_CONTEXT}
        schedulerMetrics={EMPTY_SCHEDULER_METRICS}
        themeRevision={0}
        loading={false}
        refreshing={true}
        stressRunning={false}
        errorCode="E_HOST_DOWN"
        onRefresh={vi.fn()}
        onRunStressTest={vi.fn()}
        onResetMetrics={vi.fn()}
        buildExportReport={() => EMPTY_EXPORT_REPORT}
      />,
    );
    const diagBtn = within(screen.getByRole("alert")).getByRole("button", {
      name: "Refresh Host Snapshot",
    }) as HTMLButtonElement;
    const diagIcon = diagBtn.querySelector("svg") as SVGSVGElement;
    expect(diagBtn.disabled).toBe(true);
    expect(diagIcon.getAttribute("class") ?? "").toContain("vitals-spin");

    diagRender.rerender(
      <HostDiagnosticsView
        surface="aux_pane"
        diagnostics={null}
        capabilities={{
          serverTools: true,
          message: true,
          updateModelContext: true,
          openLinks: true,
          toggleAuxPane: "unprobed",
        }}
        hostContext={DEFAULT_HOST_CONTEXT}
        schedulerMetrics={EMPTY_SCHEDULER_METRICS}
        themeRevision={0}
        loading={false}
        refreshing={false}
        stressRunning={false}
        errorCode="E_HOST_DOWN"
        onRefresh={vi.fn()}
        onRunStressTest={vi.fn()}
        onResetMetrics={vi.fn()}
        buildExportReport={() => EMPTY_EXPORT_REPORT}
      />,
    );
    expect(diagBtn.disabled).toBe(true);
    expect(diagIcon.getAttribute("class") ?? "").toContain("vitals-spin");

    act(() => {
      fireEvent.animationIteration(diagIcon);
    });
    expect(diagBtn.disabled).toBe(false);
    expect(diagIcon.getAttribute("class") ?? "").not.toContain("vitals-spin");
  });
});
