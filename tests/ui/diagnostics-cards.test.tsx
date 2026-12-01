import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BaselineExportReport,
  buildRedactedEnvRecord,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  type HostDiagnosticsReport,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  type SchedulerMetricsSnapshot,
  SURFACE_SUBTITLES,
  type SurfaceType,
  THEME_SWATCH_TOKENS,
} from "../../src/shared";
import { BaselineReportBar } from "../../src/ui/components/BaselineReportBar";
import { CapabilitiesMatrixCard } from "../../src/ui/components/CapabilitiesMatrixCard";
import { EnvInheritanceCard } from "../../src/ui/components/EnvInheritanceCard";
import { HostDiagnosticsView } from "../../src/ui/components/HostDiagnosticsView";
import { SchedulerStressCard } from "../../src/ui/components/SchedulerStressCard";
import { ThemeTokenSwatchesCard } from "../../src/ui/components/ThemeTokenSwatchesCard";

const SECRET_TOKEN = "super-secret-csrf-token-value-123456";
const LONG_WINDOWS_PATH =
  "C:\\Users\\Alice Smith\\.gemini\\antigravity\\plugin_data\\agy-vitals\\nested\\segment\\for\\truncation";

function makeDiagnostics(
  surface: SurfaceType = "aux_pane",
  hookProbeStatus: "synced" | "pending" | "corrupt" = "synced",
): HostDiagnosticsReport {
  const serverEnv = buildRedactedEnvRecord({
    ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
    ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    PLUGIN_ROOT: "C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\agy-vitals",
    PLUGIN_DATA: LONG_WINDOWS_PATH,
  });

  const hookProbe =
    hookProbeStatus === "synced"
      ? {
          schemaVersion: 1 as const,
          capturedAt: "2026-11-26T16:00:00.000Z",
          hookEventName: "PreToolUse",
          platform: "win32",
          nodeVersion: "v24.22.1",
          durationMs: 12,
          env: buildRedactedEnvRecord({
            ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
            ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
            PLUGIN_ROOT: "C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\agy-vitals",
            PLUGIN_DATA: LONG_WINDOWS_PATH,
          }),
        }
      : null;

  return {
    schemaVersion: 1,
    generatedAt: "2026-11-26T16:00:01.000Z",
    surface,
    server: {
      capturedAt: "2026-11-26T16:00:01.000Z",
      platform: "win32",
      nodeVersion: "v24.22.1",
      serverName: "agy-vitals_core",
      pluginVersion: PLUGIN_VERSION,
      pluginDataDir: "C:\\Users\\Alice Smith\\.gemini\\plugin_data\\agy-vitals",
      env: serverEnv,
    },
    hookProbe,
    hookProbeStatus,
    ...(hookProbeStatus === "corrupt" ? { hookProbeError: "Unexpected JSON token" } : {}),
  };
}

function makeCapabilities(surface: SurfaceType = "aux_pane"): HostCapabilitiesSnapshot {
  if (surface === "global") {
    return {
      serverTools: true,
      message: false,
      updateModelContext: false,
      openLinks: true,
      toggleAuxPane: "unavailable_global",
    };
  }
  return {
    serverTools: true,
    message: true,
    updateModelContext: true,
    openLinks: true,
    toggleAuxPane: "unprobed",
  };
}

function makeHostContext(overrides: Partial<HostContextSnapshot> = {}): HostContextSnapshot {
  return {
    theme: "dark",
    displayMode: "aux_pane",
    platform: "win32",
    maxHeight: 800,
    ...overrides,
  };
}

function makeSchedulerMetrics(
  overrides: Partial<SchedulerMetricsSnapshot> = {},
): SchedulerMetricsSnapshot {
  return {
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
    ...overrides,
  };
}

function makeExportReport(surface: SurfaceType = "aux_pane"): BaselineExportReport {
  return {
    schemaVersion: 1,
    exportedAt: "2026-11-26T16:00:05.000Z",
    plugin: {
      name: PLUGIN_NAME,
      displayName: PLUGIN_DISPLAY_NAME,
      version: PLUGIN_VERSION,
      serverName: "agy-vitals_core",
    },
    surface,
    surfaceSubtitle: SURFACE_SUBTITLES[surface],
    diagnostics: makeDiagnostics(surface, "synced"),
    capabilities: makeCapabilities(surface),
    hostContext: makeHostContext({ displayMode: surface }),
    themeSwatches: [],
    scheduler: makeSchedulerMetrics(),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Host Diagnostics 5 Cards & Multi-Surface View", () => {
  it("renders single-column stack on aux_pane and 2-column grid with strict global gating on global", () => {
    const auxProps = {
      surface: "aux_pane" as const,
      diagnostics: makeDiagnostics("aux_pane", "synced"),
      capabilities: makeCapabilities("aux_pane"),
      hostContext: makeHostContext({ displayMode: "aux_pane" }),
      schedulerMetrics: makeSchedulerMetrics(),
      themeRevision: 0,
      loading: false,
      stressRunning: false,
      errorCode: null,
      onRefresh: vi.fn(),
      onRunStressTest: vi.fn(),
      onResetMetrics: vi.fn(),
      buildExportReport: () => makeExportReport("aux_pane"),
    };

    const { rerender, container } = render(<HostDiagnosticsView {...auxProps} />);

    expect(screen.getByText("Dual-Side Env Matrix")).toBeTruthy();
    expect(screen.getByText("Host Capabilities & Context")).toBeTruthy();
    expect(screen.getByText("Live Theme Token Swatches")).toBeTruthy();
    expect(screen.getByText("4-Lane ToolScheduler Stress Test")).toBeTruthy();
    expect(screen.getByText("Copy Baseline JSON")).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(container.textContent).not.toContain(SECRET_TOKEN);

    rerender(
      <HostDiagnosticsView
        {...auxProps}
        surface="global"
        diagnostics={makeDiagnostics("global", "synced")}
        capabilities={makeCapabilities("global")}
        hostContext={makeHostContext({ displayMode: "global" })}
        buildExportReport={() => makeExportReport("global")}
      />,
    );

    const gridEl = container.querySelector(".md\\:grid-cols-2");
    expect(gridEl).not.toBeNull();
    expect(screen.getByText("message: unavailable (global surface)")).toBeTruthy();
    expect(screen.queryByText(/send message|follow-?up|wake session/i)).toBeNull();
  });

  it("renders 3-tab compact layout on inline and switches panels without stacking all cards", () => {
    render(
      <HostDiagnosticsView
        surface="inline"
        diagnostics={makeDiagnostics("inline", "synced")}
        capabilities={makeCapabilities("inline")}
        hostContext={makeHostContext({ displayMode: "inline", maxHeight: 640 })}
        schedulerMetrics={makeSchedulerMetrics()}
        themeRevision={0}
        loading={false}
        stressRunning={false}
        errorCode={null}
        onRefresh={vi.fn()}
        onRunStressTest={vi.fn()}
        onResetMetrics={vi.fn()}
        buildExportReport={() => makeExportReport("inline")}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Env & Caps", "Theme Tokens", "4-Lane Test"]);

    expect(screen.getByText("Dual-Side Env Matrix")).toBeTruthy();
    expect(screen.getByText("Host Capabilities & Context")).toBeTruthy();
    expect(screen.queryByText("Live Theme Token Swatches")).toBeNull();
    expect(screen.queryByText("4-Lane ToolScheduler Stress Test")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Theme Tokens" }));
    expect(screen.getByText("Live Theme Token Swatches")).toBeTruthy();
    expect(screen.queryByText("Dual-Side Env Matrix")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "4-Lane Test" }));
    expect(screen.getByText("4-Lane ToolScheduler Stress Test")).toBeTruthy();
    expect(screen.queryByText("Live Theme Token Swatches")).toBeNull();
  });

  it("renders Awaiting First Hook Probe when pending while preserving Server env and shows bridge error banner", () => {
    const onRefresh = vi.fn();

    render(
      <HostDiagnosticsView
        surface="aux_pane"
        diagnostics={makeDiagnostics("aux_pane", "pending")}
        capabilities={makeCapabilities("aux_pane")}
        hostContext={makeHostContext()}
        schedulerMetrics={makeSchedulerMetrics()}
        themeRevision={0}
        loading={false}
        stressRunning={false}
        errorCode="E_BRIDGE_TIMEOUT"
        onRefresh={onRefresh}
        onRunStressTest={vi.fn()}
        onResetMetrics={vi.fn()}
        buildExportReport={() => makeExportReport("aux_pane")}
      />,
    );

    expect(screen.getByText("Awaiting First Hook Probe")).toBeTruthy();
    expect(
      screen.getByText(
        /No hook probe snapshot recorded in PLUGIN_DATA yet\. Run any tool call in Antigravity to trigger dist\/hooks\/entry\.cjs, then click "Refresh Host Snapshot" to verify Hook environment inheritance\./,
      ),
    ).toBeTruthy();
    expect(screen.getByText("localhost:5387")).toBeTruthy();
    expect(
      screen.getByText(
        /Host bridge request failed \(E_BRIDGE_TIMEOUT\)\. Open Antigravity MCP Servers settings to verify "agy-vitals_core" is running, then click "Refresh Host Snapshot" to retry\./,
      ),
    ).toBeTruthy();

    const refreshButtons = screen.getAllByRole("button", { name: "Refresh Host Snapshot" });
    fireEvent.click(refreshButtons[0]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("enforces exact Verb+Noun CTAs, lane bars, singular/plural queue label, and reset callback on SchedulerStressCard", () => {
    const onRunStressTest = vi.fn();
    const onResetMetrics = vi.fn();

    const { rerender } = render(
      <SchedulerStressCard
        metrics={makeSchedulerMetrics()}
        running={false}
        onRunStressTest={onRunStressTest}
        onResetMetrics={onResetMetrics}
      />,
    );

    const runButton = screen.getByRole("button", { name: "Run 4-Lane Stress Test" });
    fireEvent.click(runButton);
    expect(onRunStressTest).toHaveBeenCalledTimes(1);
    expect(screen.getByText("0/4 Idle")).toBeTruthy();
    expect(screen.getByText("0 calls queued")).toBeTruthy();
    expect(screen.getByText("Lane A")).toBeTruthy();
    expect(screen.getByText("Lane D")).toBeTruthy();

    rerender(
      <SchedulerStressCard
        metrics={makeSchedulerMetrics({
          inFlightCount: 4,
          peakInFlightCount: 4,
          queuedCount: 1,
          totalDispatched: 5,
          documentHidden: true,
          pollIntervalMs: 10000,
        })}
        running
        onRunStressTest={onRunStressTest}
        onResetMetrics={onResetMetrics}
      />,
    );

    const runningButton = screen.getByRole("button", { name: "Running 4-Lane Stress Test…" });
    expect((runningButton as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("4/4 Ceiling Reached")).toBeTruthy();
    expect(screen.getByText("1 call queued")).toBeTruthy();
    expect(screen.getByText("Hidden (10000ms)")).toBeTruthy();
    expect(screen.getByText("PASS (<= 4)")).toBeTruthy();

    rerender(
      <SchedulerStressCard
        metrics={makeSchedulerMetrics({
          inFlightCount: 0,
          peakInFlightCount: 4,
          queuedCount: 0,
          totalDispatched: 8,
          totalCompleted: 7,
          totalDeduped: 1,
        })}
        running={false}
        onRunStressTest={onRunStressTest}
        onResetMetrics={onResetMetrics}
      />,
    );

    expect(screen.getByRole("button", { name: "Re-run 4-Lane Stress Test" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset Stress Metrics" }));
    expect(onResetMetrics).toHaveBeenCalledTimes(1);
  });

  it("copies redacted JSON to clipboard and falls back to expanded selectable textarea when sandbox blocks clipboard", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const report = makeExportReport("aux_pane");
    const { rerender } = render(<BaselineReportBar report={report} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy Baseline JSON" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Copied Baseline JSON" })).toBeTruthy();
    });

    const copiedPayload = writeTextMock.mock.calls[0][0] as string;
    expect(copiedPayload).not.toContain("Alice Smith");
    expect(copiedPayload).not.toContain(SECRET_TOKEN);
    expect(copiedPayload).toContain("<USER>");

    writeTextMock.mockRejectedValueOnce(new Error("NotAllowedError"));
    rerender(<BaselineReportBar report={report} />);
    fireEvent.click(
      screen.getByRole("button", { name: /Copy Baseline JSON|Copied Baseline JSON/ }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          /Clipboard write blocked by iframe sandbox\. Expand "Redacted JSON Preview" below and press Ctrl\+C to copy the baseline report manually\./,
        ),
      ).toBeTruthy();
    });

    const textarea = screen.getByRole("textbox", {
      name: "Redacted JSON Preview",
    }) as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(true);
    expect(textarea.value).not.toContain("Alice Smith");
    expect(textarea.value).not.toContain(SECRET_TOKEN);
    expect(textarea.value).toContain("<USER>");
  });

  it("renders all 8 theme token swatches with fallback indicators and long-path truncation protection", () => {
    render(
      <div>
        <ThemeTokenSwatchesCard theme="dark" themeRevision={1} />
        <EnvInheritanceCard diagnostics={makeDiagnostics("aux_pane", "synced")} loading={false} />
      </div>,
    );

    for (const token of THEME_SWATCH_TOKENS) {
      expect(screen.getByText(token.label)).toBeTruthy();
      expect(screen.getByText(token.cssVar)).toBeTruthy();
    }
    expect(screen.getAllByText("fallback active").length).toBeGreaterThan(0);

    const expectedRedactedPath =
      "C:\\Users\\<USER>\\.gemini\\antigravity\\plugin_data\\agy-vitals\\nested\\segment\\for\\truncation";
    const truncatedNodes = screen.getAllByTitle(expectedRedactedPath);
    expect(truncatedNodes.length).toBeGreaterThan(0);
    expect(truncatedNodes[0].className).toContain("truncate");
    expect(truncatedNodes[0].className).toContain("font-mono");
  });

  it("renders aria-busy skeleton when loading, re-samples CSS variables on themeRevision, and caps inline maxHeight", () => {
    const onReadingsChange = vi.fn();
    document.documentElement.style.setProperty("--color-background-primary", "rgb(17, 24, 39)");

    const { rerender } = render(
      <div>
        <EnvInheritanceCard diagnostics={null} loading />
        <ThemeTokenSwatchesCard
          theme="dark"
          themeRevision={1}
          onReadingsChange={onReadingsChange}
        />
        <HostDiagnosticsView
          surface="inline"
          diagnostics={makeDiagnostics("inline", "synced")}
          capabilities={makeCapabilities("inline")}
          hostContext={makeHostContext({ displayMode: "inline", maxHeight: 560 })}
          schedulerMetrics={makeSchedulerMetrics()}
          themeRevision={1}
          loading={false}
          stressRunning={false}
          errorCode={null}
          onRefresh={vi.fn()}
          onRunStressTest={vi.fn()}
          onResetMetrics={vi.fn()}
          buildExportReport={() => makeExportReport("inline")}
        />
      </div>,
    );

    const envSection = screen.getAllByRole("region", { name: "Dual-Side Env Matrix" })[0];
    expect(envSection.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("env-matrix-skeleton")).toBeTruthy();

    expect(screen.getByText("rgb(17, 24, 39)")).toBeTruthy();
    expect(onReadingsChange).toHaveBeenCalled();

    document.documentElement.style.setProperty("--color-background-primary", "rgb(255, 255, 255)");
    rerender(
      <div>
        <EnvInheritanceCard diagnostics={null} loading={false} />
        <ThemeTokenSwatchesCard
          theme="light"
          themeRevision={2}
          onReadingsChange={onReadingsChange}
        />
        <HostDiagnosticsView
          surface="inline"
          diagnostics={makeDiagnostics("inline", "synced")}
          capabilities={makeCapabilities("inline")}
          hostContext={makeHostContext({ displayMode: "inline", maxHeight: 560 })}
          schedulerMetrics={makeSchedulerMetrics()}
          themeRevision={2}
          loading={false}
          stressRunning={false}
          errorCode={null}
          onRefresh={vi.fn()}
          onRunStressTest={vi.fn()}
          onResetMetrics={vi.fn()}
          buildExportReport={() => makeExportReport("inline")}
        />
      </div>,
    );

    expect(screen.getByText("rgb(255, 255, 255)")).toBeTruthy();
    const tablist = screen.getByRole("tablist");
    expect(tablist.parentElement?.style.maxHeight).toBe("560px");
    document.documentElement.style.removeProperty("--color-background-primary");
  });

  it("renders key-only hostContextProbe section on CapabilitiesMatrixCard without leaking values", () => {
    const { rerender } = render(
      <CapabilitiesMatrixCard
        surface="aux_pane"
        capabilities={makeCapabilities("aux_pane")}
        hostContext={makeHostContext({
          rawKeys: ["displayMode", "platform", "theme", "toolInfo"],
          toolInfoKeys: ["id", "name"],
        })}
        hostContextProbe={{
          capturedAt: "2026-11-30T12:00:00.000Z",
          lastToolName: "vitals_open_session",
          extraKeys: ["_meta", "mcpReq", "requestId", "sessionId"],
          mcpReqKeys: ["_meta", "envelope", "id", "method"],
          envelopeKeys: ["_meta", "jsonrpc"],
          metaKeys: ["com.google.antigravity/ui", "progressToken"],
          nestedAntigravityKeys: ["com.google.antigravity/ui.entrypoints"],
          sessionIdPresent: true,
          resolvedConversationIdPresent: false,
        }}
      />,
    );

    const probeSection = screen.getByTestId("host-context-probe-section");
    expect(probeSection.textContent).toContain("unverified (copy-safe wakeup)");
    expect(probeSection.textContent).toContain("displayMode, platform, theme, toolInfo");
    expect(probeSection.textContent).toContain("_meta, mcpReq, requestId, sessionId");
    expect(probeSection.textContent).toContain("mcpReq.keys");
    expect(probeSection.textContent).toContain("_meta, envelope, id, method");
    expect(probeSection.textContent).toContain("mcpReq.envelope.keys");
    expect(probeSection.textContent).toContain("_meta, jsonrpc");
    expect(probeSection.textContent).toContain("com.google.antigravity/ui, progressToken");
    expect(probeSection.textContent).toContain("mcp.sessionId");
    expect(probeSection.textContent).toContain("present");
    expect(probeSection.textContent).toContain("id, name");
    expect(probeSection.textContent).toContain("com.google.antigravity/ui.entrypoints");

    const metaKeysValueEl = screen.getByTitle("com.google.antigravity/ui, progressToken");
    expect(metaKeysValueEl.className).toContain("break-words");
    expect(metaKeysValueEl.className).toContain("whitespace-normal");
    expect(metaKeysValueEl.className).not.toContain("truncate");

    rerender(
      <CapabilitiesMatrixCard
        surface="aux_pane"
        capabilities={makeCapabilities("aux_pane")}
        hostContext={makeHostContext()}
        hostContextProbe={{
          capturedAt: "2026-11-30T12:01:00.000Z",
          lastToolName: "vitals_list_tasks",
          extraKeys: ["_meta"],
          mcpReqKeys: [],
          envelopeKeys: [],
          metaKeys: ["conversationId"],
          nestedAntigravityKeys: [],
          sessionIdPresent: false,
          resolvedConversationIdPresent: true,
        }}
      />,
    );

    const boundSection = screen.getByTestId("host-context-probe-section");
    expect(boundSection.textContent).toContain("bound");
    expect(boundSection.textContent).toContain("absent");
    expect(boundSection.textContent).not.toContain("unverified (copy-safe wakeup)");
    expect(boundSection.textContent).toContain("none");
  });
});
