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
import { ContextPillSelfTestCard } from "../../src/ui/components/ContextPillSelfTestCard";
import { EnvInheritanceCard } from "../../src/ui/components/EnvInheritanceCard";
import { HostDiagnosticsView } from "../../src/ui/components/HostDiagnosticsView";
import { ReadinessCapsuleStrip } from "../../src/ui/components/ReadinessCapsuleStrip";
import { SchedulerStressCard } from "../../src/ui/components/SchedulerStressCard";
import { ThemeTokenSwatchesCard } from "../../src/ui/components/ThemeTokenSwatchesCard";
import { I18nProvider } from "../../src/ui/i18n/I18nProvider";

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

  it("distinguishes toggleAuxPane unsupported from unprobed in both en and zh-CN", () => {
    const unsupportedCaps: HostCapabilitiesSnapshot = {
      serverTools: true,
      message: true,
      updateModelContext: true,
      openLinks: true,
      toggleAuxPane: "unsupported",
    };

    const { rerender } = render(
      <CapabilitiesMatrixCard
        surface="aux_pane"
        capabilities={unsupportedCaps}
        hostContext={makeHostContext()}
      />,
    );

    const enRow = screen.getByText("toggle-aux-pane").parentElement;
    expect(enRow?.textContent).toContain("unsupported");
    expect(enRow?.textContent).not.toContain("unprobed");

    rerender(
      <I18nProvider locale="zh-CN">
        <CapabilitiesMatrixCard
          surface="aux_pane"
          capabilities={unsupportedCaps}
          hostContext={makeHostContext()}
        />
      </I18nProvider>,
    );

    const zhRow = screen.getByText("toggle-aux-pane").parentElement;
    expect(zhRow?.textContent).toContain("不支持");
    expect(zhRow?.textContent).not.toContain("未探测");
  });

  it("renders ReadinessCapsuleStrip in both default en and zh-CN across pending/synced/corrupt and scheduler states", () => {
    const { rerender } = render(
      <ReadinessCapsuleStrip
        surface="aux_pane"
        diagnostics={makeDiagnostics("aux_pane", "synced")}
        capabilities={makeCapabilities("aux_pane")}
        schedulerMetrics={makeSchedulerMetrics()}
        loading={false}
      />,
    );

    expect(screen.getByRole("region", { name: "Host Readiness Summary" })).toBeTruthy();
    expect(screen.getByText("MCP Env")).toBeTruthy();
    expect(screen.getByText("Hook Probe")).toBeTruthy();
    expect(screen.getByText("Synced")).toBeTruthy();
    expect(screen.getByText("Capabilities")).toBeTruthy();
    expect(screen.getByText("Scheduler Gate")).toBeTruthy();
    expect(screen.getByText("0/4 Idle")).toBeTruthy();

    rerender(
      <I18nProvider locale="zh-CN">
        <ReadinessCapsuleStrip
          surface="global"
          diagnostics={makeDiagnostics("global", "corrupt")}
          capabilities={makeCapabilities("global")}
          schedulerMetrics={makeSchedulerMetrics({
            totalDispatched: 6,
            peakInFlightCount: 4,
            maxConcurrency: 4,
          })}
          loading={false}
        />
      </I18nProvider>,
    );

    expect(screen.getByRole("region", { name: "宿主就绪摘要" })).toBeTruthy();
    expect(screen.getByText("MCP 环境变量")).toBeTruthy();
    expect(screen.getByText("Hook 探针")).toBeTruthy();
    expect(screen.getByText("已损坏")).toBeTruthy();
    expect(screen.getByText("宿主能力")).toBeTruthy();
    expect(screen.getByText("调度器限流")).toBeTruthy();
    expect(screen.getByText("4/4 已验证")).toBeTruthy();

    rerender(
      <I18nProvider locale="zh-CN">
        <ReadinessCapsuleStrip
          surface="inline"
          diagnostics={makeDiagnostics("inline", "pending")}
          capabilities={makeCapabilities("inline")}
          schedulerMetrics={makeSchedulerMetrics({
            totalDispatched: 6,
            peakInFlightCount: 5,
            maxConcurrency: 4,
          })}
          loading={false}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("待探测")).toBeTruthy();
    expect(screen.getByText("5/4 超限")).toBeTruthy();
  });
});

describe("Host Diagnostics Bilingual (zh-CN) & Technical Identifier Invariants", () => {
  it("renders all 5 diagnostic cards in zh-CN across aux_pane, global, and inline while preserving raw keys and redaction", () => {
    const auxProps = {
      surface: "aux_pane" as const,
      diagnostics: makeDiagnostics("aux_pane", "synced"),
      capabilities: makeCapabilities("aux_pane"),
      hostContext: makeHostContext({
        displayMode: "aux_pane",
        rawKeys: ["displayMode", "platform", "theme"],
      }),
      schedulerMetrics: makeSchedulerMetrics(),
      themeRevision: 0,
      loading: false,
      stressRunning: false,
      errorCode: "E_BRIDGE_TIMEOUT",
      onRefresh: vi.fn(),
      onRunStressTest: vi.fn(),
      onResetMetrics: vi.fn(),
      buildExportReport: () => makeExportReport("aux_pane"),
    };

    const { rerender, container } = render(
      <I18nProvider locale="zh-CN">
        <HostDiagnosticsView {...auxProps} />
      </I18nProvider>,
    );

    expect(screen.getByText("双侧环境变量矩阵")).toBeTruthy();
    expect(screen.getByText("宿主能力与上下文")).toBeTruthy();
    expect(screen.getByText("实时主题 Token 色板")).toBeTruthy();
    expect(screen.getByText("4 通道 ToolScheduler 并发压测")).toBeTruthy();
    expect(screen.getByText("脱敏基线诊断报告")).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新宿主快照" })).toBeTruthy();
    expect(screen.getByText(/宿主桥接请求失败（E_BRIDGE_TIMEOUT）/)).toBeTruthy();

    // Raw env keys, MCP capability keys, CSS variable names, and hostContext keys stay untranslated
    expect(screen.getByText("ANTIGRAVITY_LS_ADDRESS")).toBeTruthy();
    expect(screen.getByText("ANTIGRAVITY_CSRF_TOKEN")).toBeTruthy();
    expect(screen.getByText("PLUGIN_ROOT")).toBeTruthy();
    expect(screen.getByText("PLUGIN_DATA")).toBeTruthy();
    expect(screen.getByText("serverTools")).toBeTruthy();
    expect(screen.getByText("message")).toBeTruthy();
    expect(screen.getByText("updateModelContext")).toBeTruthy();
    expect(screen.getByText("openLinks")).toBeTruthy();
    expect(screen.getByText("toggle-aux-pane")).toBeTruthy();
    expect(screen.getByText("hostContext.keys")).toBeTruthy();
    expect(screen.getByText("mcp.extra.keys")).toBeTruthy();
    expect(screen.getByText("mcpReq.keys")).toBeTruthy();
    expect(screen.getByText("mcp._meta.keys")).toBeTruthy();
    for (const token of THEME_SWATCH_TOKENS) {
      expect(screen.getByText(token.cssVar)).toBeTruthy();
    }

    // Secret token and user path redaction must hold under zh-CN
    expect(container.textContent).not.toContain(SECRET_TOKEN);
    expect(container.textContent).not.toContain("Alice Smith");
    expect(container.textContent).toContain("sha256:");
    expect(screen.getAllByText("已脱敏").length).toBeGreaterThan(0);
    expect(screen.getAllByText("已注入").length).toBeGreaterThan(0);

    // Switch to global surface in zh-CN
    rerender(
      <I18nProvider locale="zh-CN">
        <HostDiagnosticsView
          {...auxProps}
          surface="global"
          errorCode={null}
          diagnostics={makeDiagnostics("global", "pending")}
          capabilities={makeCapabilities("global")}
          hostContext={makeHostContext({ displayMode: "global", maxHeight: undefined })}
          buildExportReport={() => makeExportReport("global")}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("等待首次 Hook 探针")).toBeTruthy();
    expect(screen.getByText("message: 不可用（global 视图）")).toBeTruthy();
    expect(screen.getByText("全局视图（global）中已禁用会话绑定操作。")).toBeTruthy();
    expect(screen.getByText("无限制")).toBeTruthy();
    expect(screen.getByText("Hook: 待探测")).toBeTruthy();

    // Switch to inline surface in zh-CN and verify localized 3 tabs
    rerender(
      <I18nProvider locale="zh-CN">
        <HostDiagnosticsView
          {...auxProps}
          surface="inline"
          errorCode={null}
          diagnostics={makeDiagnostics("inline", "synced")}
          capabilities={makeCapabilities("inline")}
          hostContext={makeHostContext({ displayMode: "inline", maxHeight: 640 })}
          buildExportReport={() => makeExportReport("inline")}
        />
      </I18nProvider>,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["环境与能力", "主题色板", "4 通道压测"]);

    fireEvent.click(screen.getByRole("tab", { name: "主题色板" }));
    expect(screen.getByText("实时主题 Token 色板")).toBeTruthy();
    expect(screen.getByText("主题: dark")).toBeTruthy();
    expect(screen.getAllByText("使用兜底值").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("tab", { name: "4 通道压测" }));
    expect(screen.getByText("4 通道 ToolScheduler 并发压测")).toBeTruthy();
  });

  it("localizes SchedulerStressCard and BaselineReportBar in zh-CN while keeping BaselineExportReport JSON schema intact", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    const { rerender } = render(
      <I18nProvider locale="zh-CN">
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
          onRunStressTest={vi.fn()}
          onResetMetrics={vi.fn()}
        />
        <BaselineReportBar report={makeExportReport("aux_pane")} />
      </I18nProvider>,
    );

    expect(screen.getByRole("button", { name: "正在运行 4 通道压测…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重置压测指标" })).toBeTruthy();
    expect(screen.getByText("通过 (<= 4)")).toBeTruthy();
    expect(screen.getByText("4/4 已达并发上限")).toBeTruthy();
    expect(screen.getByText("1 个调用排队中")).toBeTruthy();
    expect(screen.getByText("后台隐藏 (10000ms)")).toBeTruthy();
    expect(screen.getByText("通道 A")).toBeTruthy();
    expect(screen.getByText("已派发")).toBeTruthy();
    expect(screen.getByText("峰值并发")).toBeTruthy();
    expect(screen.getByText("已去重")).toBeTruthy();
    expect(screen.getByText("已完成")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "复制基线 JSON" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "已复制基线 JSON" })).toBeTruthy();
    });

    const exported = JSON.parse(writeTextMock.mock.calls[0][0] as string) as BaselineExportReport;
    expect(exported.schemaVersion).toBe(1);
    expect(exported.surface).toBe("aux_pane");
    expect(exported.surfaceSubtitle).toBe(SURFACE_SUBTITLES.aux_pane);
    expect(exported.diagnostics?.server.env.ANTIGRAVITY_CSRF_TOKEN.preview).toMatch(/^sha256:/);
    expect(exported.diagnostics?.server.pluginDataDir).toContain("<USER>");
    expect(JSON.stringify(exported)).not.toContain("Alice Smith");
    expect(JSON.stringify(exported)).not.toContain(SECRET_TOKEN);

    writeTextMock.mockRejectedValueOnce(new Error("NotAllowedError"));
    rerender(
      <I18nProvider locale="zh-CN">
        <SchedulerStressCard
          metrics={makeSchedulerMetrics({
            inFlightCount: 2,
            peakInFlightCount: 5,
            queuedCount: 3,
            totalDispatched: 7,
            documentHidden: false,
            pollIntervalMs: 2500,
          })}
          running={false}
          onRunStressTest={vi.fn()}
          onResetMetrics={vi.fn()}
        />
        <BaselineReportBar report={makeExportReport("aux_pane")} />
      </I18nProvider>,
    );

    expect(screen.getByRole("button", { name: "重新运行 4 通道压测" })).toBeTruthy();
    expect(screen.getByText("失败 (> 4)")).toBeTruthy();
    expect(screen.getByText("2/4 运行中")).toBeTruthy();
    expect(screen.getByText("3 个调用排队中")).toBeTruthy();
    expect(screen.getByText("前台可见 (2500ms)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /复制基线 JSON|已复制基线 JSON/ }));
    await waitFor(() => {
      expect(screen.getByText(/剪贴板写入被 iframe 沙盒拦截/)).toBeTruthy();
    });
    expect(screen.getByRole("textbox", { name: "脱敏 JSON 预览" })).toBeTruthy();
  });
});

describe("ContextPillSelfTestCard & HostDiagnosticsView integration (D-12 & D-13)", () => {
  it("triggers 2 KB Attach, 6 KB Replace, and Clear only on explicit clicks and shows byte/duration/status receipts", async () => {
    const onUpdateModelContext = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, bytes: 1980, durationMs: 12 })
      .mockResolvedValueOnce({ ok: true, bytes: 5920, durationMs: 18 });
    const onClearModelContext = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, bytes: 0, durationMs: 6 });

    render(
      <ContextPillSelfTestCard
        surface="aux_pane"
        capabilities={makeCapabilities("aux_pane")}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    // Must never auto-trigger on mount (D-13 / T-08-05)
    expect(onUpdateModelContext).not.toHaveBeenCalled();
    expect(onClearModelContext).not.toHaveBeenCalled();
    expect(screen.getByText("Ready")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Test Attach (2 KB)" }));
    await waitFor(() => {
      expect(screen.getByText("PASS")).toBeTruthy();
      expect(screen.getByText("1980 B")).toBeTruthy();
    });

    const attachPayload = onUpdateModelContext.mock.calls[0]?.[0] as string;
    expect(new TextEncoder().encode(attachPayload).byteLength).toBeLessThanOrEqual(2_048);
    expect(attachPayload).toContain("[AGY Vitals Diagnostic Context]");
    expect(attachPayload).not.toContain("Alice Smith");

    fireEvent.click(screen.getByRole("button", { name: "Test Replace (6 KB)" }));
    await waitFor(() => {
      expect(screen.getByText("5920 B")).toBeTruthy();
      expect(screen.getByText("18ms")).toBeTruthy();
    });

    const replacePayload = onUpdateModelContext.mock.calls[1]?.[0] as string;
    expect(new TextEncoder().encode(replacePayload).byteLength).toBeGreaterThan(2_048);
    expect(new TextEncoder().encode(replacePayload).byteLength).toBeLessThanOrEqual(6_144);
    expect(replacePayload).toContain("Log tail (redacted):");

    fireEvent.click(screen.getByRole("button", { name: "Test Clear" }));
    await waitFor(() => {
      expect(onClearModelContext).toHaveBeenCalledTimes(1);
      expect(screen.getByText("0 B")).toBeTruthy();
      expect(screen.getByText("6ms")).toBeTruthy();
    });
  });

  it("disables all 3 buttons on global or missing capability with bilingual notice and renders errorCode on failure", async () => {
    const onUpdateModelContext = vi.fn().mockResolvedValue({
      ok: false,
      bytes: 2000,
      durationMs: 9,
      errorCode: "PAYLOAD_TOO_LARGE",
      errorMessage: "Exceeds host context ceiling",
    });
    const onClearModelContext = vi.fn();

    const { rerender } = render(
      <ContextPillSelfTestCard
        surface="global"
        capabilities={makeCapabilities("global")}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    expect(
      (screen.getByRole("button", { name: "Test Attach (2 KB)" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Test Replace (6 KB)" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: "Test Clear" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("Unsupported")).toBeTruthy();
    expect(screen.getByText(/Model context pills are disabled on the global surface/)).toBeTruthy();

    rerender(
      <I18nProvider locale="zh-CN">
        <ContextPillSelfTestCard
          surface="global"
          capabilities={makeCapabilities("global")}
          onUpdateModelContext={onUpdateModelContext}
          onClearModelContext={onClearModelContext}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("Context Pill 自检")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "测试附着 (2 KB)" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/全局视图（global）已禁用模型上下文药丸/)).toBeTruthy();

    rerender(
      <ContextPillSelfTestCard
        surface="aux_pane"
        capabilities={{ ...makeCapabilities("aux_pane"), updateModelContext: false }}
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );
    expect(
      screen.getByText(/Host did not advertise updateModelContext capability on this surface/),
    ).toBeTruthy();

    rerender(
      <ContextPillSelfTestCard
        surface="inline"
        capabilities={makeCapabilities("inline")}
        compact
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test Attach (2 KB)" }));
    await waitFor(() => {
      expect(screen.getByText("FAIL")).toBeTruthy();
      expect(screen.getByText(/PAYLOAD_TOO_LARGE/)).toBeTruthy();
    });
  });

  it("mounts ContextPillSelfTestCard inside inline four_lane tabpanel while keeping strictly 3 tabs", async () => {
    const onUpdateModelContext = vi.fn().mockResolvedValue({
      ok: true,
      bytes: 1850,
      durationMs: 7,
    });
    const onClearModelContext = vi.fn().mockResolvedValue({
      ok: true,
      bytes: 0,
      durationMs: 4,
    });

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
        onUpdateModelContext={onUpdateModelContext}
        onClearModelContext={onClearModelContext}
      />,
    );

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Env & Caps", "Theme Tokens", "4-Lane Test"]);
    expect(screen.queryByText("Context Pill Self-Test")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "4-Lane Test" }));
    expect(screen.getByText("4-Lane ToolScheduler Stress Test")).toBeTruthy();
    expect(screen.getByText("Context Pill Self-Test")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Test Attach (2 KB)" }));
    await waitFor(() => {
      expect(onUpdateModelContext).toHaveBeenCalledTimes(1);
    });
  });
});
