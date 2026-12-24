import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AnalyticsClearResult,
  AnalyticsQueryResult,
  HangPatternProfileEntry,
} from "../../src/shared";
import { InsightsView } from "../../src/ui/components/InsightsView";
import { I18nProvider } from "../../src/ui/i18n/I18nProvider";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  cleanup();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  if (originalExecCommandDescriptor) {
    Object.defineProperty(document, "execCommand", originalExecCommandDescriptor);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makePattern(index: number): HangPatternProfileEntry {
  return {
    fingerprint: `node <PATH> --worker-${index}`,
    executable: "node",
    sampleCommandRedacted: `node C:\\Users\\<USER>\\app\\worker-${index}.js --port 300${index}`,
    dominantRootCause: index % 2 === 0 ? "GRANDCHILD_HANDLE_LEAK" : "STDOUT_BUFFERING",
    matchedRuleIds: index === 1 ? ["start_process_detached", "python_unbuffered"] : [],
    totalHits: 20 - index,
    deadlockCount: 5,
    zombieCount: 2,
    blockCount: index === 1 ? 3 : 0,
    rescueCount: 4,
    lastSeenAt: `2026-12-03T04:${String(59 - index).padStart(2, "0")}:00.000Z`,
  };
}

function makeRichAnalytics(overrides: Partial<AnalyticsQueryResult> = {}): AnalyticsQueryResult {
  const patterns = Array.from({ length: 10 }, (_, idx) => makePattern(idx + 1));
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-03T05:00:00.000Z",
    timeWindow: "7d",
    scope: "all",
    kpi: {
      totalTasks: 20,
      terminalTasks: 16,
      doneCount: 12,
      failedCount: 4,
      successRate: 0.75,
      deadlockOrZombieCount: 5,
      deadlockOrZombieRate: 0.25,
      avgQuietDurationMs: 74_000,
      governanceBlocksTotal: 6,
      denyCount: 4,
      overwriteCount: 2,
      warnCount: 0,
      rescueCount: 3,
      rescueSuccessCount: 2,
    },
    rootCauseDistribution: [
      { rootCause: "GRANDCHILD_HANDLE_LEAK", count: 4, percentage: 50.0 },
      { rootCause: "STDOUT_BUFFERING", count: 2, percentage: 25.0 },
      { rootCause: "APPROVAL_GATE", count: 2, percentage: 25.0 },
    ],
    topHangPatterns: patterns,
    totalLedgerEntries: 26,
    ...overrides,
  };
}

function makeEmptyAnalytics(scope: "current" | "all" = "current"): AnalyticsQueryResult {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-03T05:00:00.000Z",
    timeWindow: "7d",
    scope,
    ...(scope === "current" ? { resolvedConversationId: "conv-empty-1111" } : {}),
    kpi: {
      totalTasks: 0,
      terminalTasks: 0,
      doneCount: 0,
      failedCount: 0,
      successRate: null,
      deadlockOrZombieCount: 0,
      deadlockOrZombieRate: null,
      avgQuietDurationMs: null,
      governanceBlocksTotal: 0,
      denyCount: 0,
      overwriteCount: 0,
      warnCount: 0,
      rescueCount: 0,
      rescueSuccessCount: 0,
    },
    rootCauseDistribution: [],
    topHangPatterns: [],
    totalLedgerEntries: 0,
  };
}

describe("InsightsView multi-surface layout, visualizations, export, and safety", () => {
  it("adapts across global (all-only, 2-col, Top 10, clear), aux_pane (single-col, Top 10, clear), and inline (Top 5, no Clear History)", () => {
    const rich = makeRichAnalytics();

    // 1) global: locked scope="all" (no scope toggle), 2-col responsive grid, Top 10, Clear History visible
    const { rerender } = render(
      <I18nProvider localePref="en">
        <InsightsView
          surface="global"
          analytics={rich}
          timeWindow="7d"
          scope="current"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(screen.queryByRole("group", { name: "Analytics Scope" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Current Session" })).toBeNull();
    expect(screen.getByTestId("insights-kpi-grid").className).toContain("md:grid-cols-2");
    expect(screen.getByTestId("insights-detail-layout").className).toContain("md:grid-cols-2");
    expect(screen.getByText("Top 10")).toBeTruthy();
    expect(screen.getAllByTestId("insights-pattern-row")).toHaveLength(10);
    expect(screen.getByRole("button", { name: "Clear History" })).toBeTruthy();

    // 2) aux_pane: single-col layout, scope toggle present, Top 10, Clear History visible
    rerender(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={makeRichAnalytics({ scope: "current" })}
          timeWindow="7d"
          scope="current"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(screen.getByRole("group", { name: "Analytics Scope" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Current Session" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.getByTestId("insights-kpi-grid").className).toContain("grid-cols-1");
    expect(screen.getByTestId("insights-detail-layout").className).toContain("flex-col");
    expect(screen.getByTestId("insights-detail-layout").className).not.toContain("md:grid-cols-2");
    expect(screen.getAllByTestId("insights-pattern-row")).toHaveLength(10);
    expect(screen.getByRole("button", { name: "Clear History" })).toBeTruthy();

    // 3) inline: compact Top 5, export visible, Clear History & confirmation bar STRICTLY hidden
    rerender(
      <I18nProvider localePref="en">
        <InsightsView
          surface="inline"
          analytics={makeRichAnalytics({ scope: "current" })}
          timeWindow="7d"
          scope="current"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("Top 5")).toBeTruthy();
    expect(screen.getAllByTestId("insights-pattern-row")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "Copy Summary (Markdown)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy JSON" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear History" })).toBeNull();
    expect(screen.queryByTestId("insights-clear-confirm-bar")).toBeNull();
  });

  it("handles empty current session CTA, null KPI dashes, and timeWindow / scope controls", () => {
    const onTimeWindowChange = vi.fn();
    const onScopeChange = vi.fn();

    render(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={makeEmptyAnalytics("current")}
          timeWindow="7d"
          scope="current"
          loading={false}
          errorCode={null}
          onTimeWindowChange={onTimeWindowChange}
          onScopeChange={onScopeChange}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("No Analytics Recorded for Current Session")).toBeTruthy();
    expect(screen.getAllByText("—")).toHaveLength(3);
    expect(screen.getByText("0 / 0 terminal")).toBeTruthy();
    expect(screen.getByText("0 / 0 observed")).toBeTruthy();
    expect(screen.getByText("0 tasks observed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Switch to All Sessions" }));
    expect(onScopeChange).toHaveBeenCalledWith("all");

    fireEvent.click(screen.getByRole("button", { name: "30d" }));
    expect(onTimeWindowChange).toHaveBeenCalledWith("30d");

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(onTimeWindowChange).toHaveBeenCalledWith("all");
  });

  it("renders optical KPI values, CSS horizontal root-cause bars, and non-nested expandable pattern rows", () => {
    render(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={makeRichAnalytics()}
          timeWindow="7d"
          scope="all"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("75.0%")).toBeTruthy();
    expect(screen.getByText("12 / 16 terminal")).toBeTruthy();
    expect(screen.getByText("25.0%")).toBeTruthy();
    expect(screen.getByText("5 / 20 observed")).toBeTruthy();
    expect(screen.getByText("1m 14s")).toBeTruthy();
    expect(screen.getByText("deny 4 · rewrite 2 · warn 0 · rescue 2")).toBeTruthy();

    expect(screen.getByText("4 (50.0%)")).toBeTruthy();
    expect(screen.getAllByText("2 (25.0%)")).toHaveLength(2);

    const firstRow = screen.getAllByTestId("insights-pattern-row")[0];
    const rowTrigger = within(firstRow).getByRole("button");
    expect(rowTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(rowTrigger.querySelector("button")).toBeNull();
    expect(within(firstRow).queryByTestId("insights-pattern-details")).toBeNull();

    fireEvent.click(rowTrigger);
    expect(rowTrigger.getAttribute("aria-expanded")).toBe("true");
    const details = within(firstRow).getByTestId("insights-pattern-details");
    expect(details.textContent).toContain("node C:\\Users\\<USER>\\app\\worker-1.js --port 3001");
    expect(details.textContent).toContain("start_process_detached");
    expect(details.textContent).toContain("python_unbuffered");
  });

  it("supports redacted Markdown/JSON clipboard export with 2s Copied feedback, sandbox fallback, and in-place red clear confirmation", async () => {
    vi.useFakeTimers();
    const copiedPayloads: string[] = [];
    const writeTextMock = vi.fn(async (text: string) => {
      copiedPayloads.push(text);
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    let resolveClear!: (value: AnalyticsClearResult | null) => void;
    const onClearAnalytics = vi.fn(
      () =>
        new Promise<AnalyticsClearResult | null>((resolve) => {
          resolveClear = resolve;
        }),
    );

    render(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={makeRichAnalytics()}
          timeWindow="7d"
          scope="all"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={onClearAnalytics}
        />
      </I18nProvider>,
    );

    // Copy Markdown -> 2s Copied feedback
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Summary (Markdown)" }));
      await Promise.resolve();
    });
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(copiedPayloads[0]).toContain("## AGY Vitals Reliability Analytics (7d / all)");
    expect(copiedPayloads[0]).toContain("Success Rate:");
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();

    // Clipboard blocked -> readonly textarea fallback
    writeTextMock.mockRejectedValueOnce(new Error("Blocked"));
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy JSON" }));
      await Promise.resolve();
    });
    const fallbackRegion = screen.getByTestId("insights-clipboard-fallback");
    const textarea = within(fallbackRegion).getByRole("textbox", {
      name: "Redacted analytics export fallback preview",
    }) as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(true);
    expect(JSON.parse(textarea.value)).toMatchObject({
      schemaVersion: 1,
      timeWindow: "7d",
      scope: "all",
    });

    // Clear History -> Cancel keeps data; Confirm disables buttons during flight and shows receipt
    fireEvent.click(screen.getByRole("button", { name: "Clear History" }));
    const confirmBar = screen.getByTestId("insights-clear-confirm-bar");
    expect(confirmBar.textContent).toContain("rescue-audit.jsonl");
    expect(confirmBar.className).toContain("border-status-err-border");

    fireEvent.click(within(confirmBar).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("insights-clear-confirm-bar")).toBeNull();
    expect(onClearAnalytics).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Clear History" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm Clear" }) as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    expect(onClearAnalytics).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveClear({
        ok: true,
        clearedAt: "2026-12-03T05:30:00.000Z",
        clearedTaskRecords: 20,
        clearedGovernanceRecords: 6,
        auditLogPreserved: true,
      });
      await Promise.resolve();
    });

    expect(screen.queryByTestId("insights-clear-confirm-bar")).toBeNull();
    expect(screen.getByTestId("insights-clear-receipt").textContent).toContain(
      "Cleared 20 task record(s) and 6 governance event(s). rescue-audit.jsonl preserved.",
    );
  });

  it("renders zh-CN translations cleanly and complies with zero-prohibited-UI-pattern hygiene", () => {
    render(
      <I18nProvider localePref="zh-CN">
        <InsightsView
          surface="aux_pane"
          analytics={makeRichAnalytics({ scope: "current" })}
          timeWindow="7d"
          scope="current"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(screen.getByText("可靠性统计洞察")).toBeTruthy();
    expect(screen.getByText("终态成功率")).toBeTruthy();
    expect(screen.getByText("死锁 / 僵尸率")).toBeTruthy();
    expect(screen.getByText("平均静默时长")).toBeTruthy();
    expect(screen.getByText("源头治理拦截")).toBeTruthy();
    expect(screen.getByText("根因分布")).toBeTruthy();
    expect(screen.getByText("高频卡死与拦截命令排行")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制摘要 (Markdown)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制 JSON" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "清空历史" })).toBeTruthy();

    // Static hygiene scan across Phase 9 UI source files
    const uiFiles = [
      "src/ui/components/InsightsView.tsx",
      "src/ui/components/SurfaceHeader.tsx",
      "src/ui/bridge/use-mcp-app.ts",
      "src/ui/App.tsx",
    ];
    for (const relPath of uiFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
      expect(content).not.toMatch(/\bdark:/);
      expect(content).not.toMatch(/\bfont-medium\b/);
      expect(content).not.toMatch(/\bfont-bold\b/);
      expect(content).not.toMatch(/\blocalStorage\b/);
      expect(content).not.toMatch(/\bsessionStorage\b/);
      expect(content).not.toMatch(/\bnavigator\.language\b/);
      expect(content).not.toMatch(/dangerouslySetInnerHTML/);
    }
  });

  it("renders distinct clearFailed vs fetchFailed error messages when clearAnalytics fails (WR-05)", () => {
    const { rerender } = render(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={makeRichAnalytics()}
          timeWindow="7d"
          scope="all"
          loading={false}
          errorCode="ANALYTICS_CLEAR_ERROR"
          errorOperation="clear"
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(
      screen.getByText("Failed to clear analytics history (ANALYTICS_CLEAR_ERROR)."),
    ).toBeTruthy();
    expect(screen.queryByText(/Failed to load reliability insights/)).toBeNull();

    rerender(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={makeRichAnalytics()}
          timeWindow="7d"
          scope="all"
          loading={false}
          errorCode="ANALYTICS_QUERY_ERROR"
          errorOperation="fetch"
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    expect(
      screen.getByText("Failed to load reliability insights (ANALYTICS_QUERY_ERROR)."),
    ).toBeTruthy();
    expect(screen.queryByText(/Failed to clear analytics history/)).toBeNull();
  });

  it("keeps Governance Blocks KPI pure (deny + overwrite), separates warn badges, and hides Draft Rule CTA on inline", () => {
    const warnPattern: HangPatternProfileEntry = {
      ...makePattern(1),
      blockCount: 5,
      warnCount: 2,
      matchedRuleIds: ["start_process_detached", "custom-pack/warn-sleep"],
      warnRuleIds: ["custom-pack/warn-sleep"],
    };
    const analytics = makeRichAnalytics({
      kpi: {
        ...makeRichAnalytics().kpi,
        governanceBlocksTotal: 9,
        denyCount: 4,
        overwriteCount: 2,
        warnCount: 3,
        rescueSuccessCount: 2,
      },
      topHangPatterns: [warnPattern],
    });
    const onDraftRule = vi.fn();

    const renderView = (
      surface: "aux_pane" | "global" | "inline",
      localePref: "en" | "zh-CN" = "en",
    ) => (
      <I18nProvider localePref={localePref}>
        <InsightsView
          surface={surface}
          analytics={analytics}
          timeWindow="7d"
          scope="all"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
          onDraftRule={onDraftRule}
        />
      </I18nProvider>
    );

    const { rerender } = render(renderView("aux_pane", "en"));

    const govCard = screen.getByText("Governance Blocks").closest("div") as HTMLElement;
    expect(within(govCard).getByText("6")).toBeTruthy();
    expect(within(govCard).queryByText("9")).toBeNull();
    expect(within(govCard).getByText("deny 4 · rewrite 2 · warn 3 · rescue 2")).toBeTruthy();

    const firstRow = screen.getAllByTestId("insights-pattern-row")[0];
    expect(within(firstRow).getByTestId("insights-pattern-warn-badge").textContent).toBe("warn 2");

    fireEvent.click(within(firstRow).getByRole("button"));
    const details = within(firstRow).getByTestId("insights-pattern-details");
    const denyBadge = within(details).getByText("start_process_detached");
    const warnBadge = within(details).getByText("custom-pack/warn-sleep");
    expect(denyBadge.className).toContain("text-status-warn");
    expect(warnBadge.className).toContain("border-status-info-border");
    expect(warnBadge.className).toContain("bg-status-info-bg");
    expect(warnBadge.className).toContain("text-status-info");

    const draftButton = within(details).getByRole("button", { name: "Draft Rule" });
    fireEvent.click(draftButton);
    expect(onDraftRule).toHaveBeenCalledTimes(1);
    expect(onDraftRule).toHaveBeenCalledWith(warnPattern);

    rerender(renderView("global", "en"));
    expect(
      within(screen.getAllByTestId("insights-pattern-row")[0]).getByRole("button", {
        name: "Draft Rule",
      }),
    ).toBeTruthy();

    rerender(renderView("aux_pane", "zh-CN"));
    expect(screen.getByText("拦截 4 · 改写 2 · 告警 3 · 救援 2")).toBeTruthy();
    expect(
      within(screen.getAllByTestId("insights-pattern-row")[0]).getByRole("button", {
        name: "草拟防呆规则",
      }),
    ).toBeTruthy();

    rerender(renderView("inline", "en"));
    const inlineDetails = within(screen.getAllByTestId("insights-pattern-row")[0]).getByTestId(
      "insights-pattern-details",
    );
    expect(within(inlineDetails).queryByRole("button", { name: "Draft Rule" })).toBeNull();
    expect(within(inlineDetails).getByText("custom-pack/warn-sleep").className).toContain(
      "text-status-info",
    );
  });

  it("renders OPAQUE_PROXY_WAIT and UNKNOWN_SILENT distribution bars with bg-status-info (D-08)", () => {
    const analytics = makeRichAnalytics({
      rootCauseDistribution: [
        { rootCause: "OPAQUE_PROXY_WAIT", count: 3, percentage: 50.0 },
        { rootCause: "UNKNOWN_SILENT", count: 2, percentage: 33.3 },
        { rootCause: "GRANDCHILD_HANDLE_LEAK", count: 1, percentage: 16.7 },
      ],
    });

    render(
      <I18nProvider localePref="en">
        <InsightsView
          surface="aux_pane"
          analytics={analytics}
          timeWindow="7d"
          scope="all"
          loading={false}
          errorCode={null}
          onTimeWindowChange={vi.fn()}
          onScopeChange={vi.fn()}
          onRefresh={vi.fn()}
          onClearAnalytics={vi.fn(async () => null)}
        />
      </I18nProvider>,
    );

    const section = screen.getByRole("region", { name: "Root Cause Distribution" });
    const items = within(section).getAllByRole("listitem");
    expect(items).toHaveLength(3);

    const opaqueBar = items[0].querySelector("div.h-full") as HTMLElement;
    expect(opaqueBar.className).toContain("bg-status-info");
    expect(opaqueBar.className).not.toContain("bg-status-err");
    expect(opaqueBar.className).not.toContain("bg-status-warn");

    const unknownBar = items[1].querySelector("div.h-full") as HTMLElement;
    expect(unknownBar.className).toContain("bg-status-info");
    expect(unknownBar.className).not.toContain("bg-status-err");
    expect(unknownBar.className).not.toContain("bg-status-warn");

    const leakBar = items[2].querySelector("div.h-full") as HTMLElement;
    expect(leakBar.className).toContain("bg-status-err");
  });
});
