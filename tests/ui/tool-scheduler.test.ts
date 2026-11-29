import type { App } from "@modelcontextprotocol/ext-apps";
import * as extApps from "@modelcontextprotocol/ext-apps";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEDULER_DEFAULTS } from "../../src/shared";
import { ToolScheduler } from "../../src/ui/bridge/tool-scheduler";
import { useMcpApp } from "../../src/ui/bridge/use-mcp-app";

vi.mock("@modelcontextprotocol/ext-apps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/ext-apps")>();
  return {
    ...actual,
    applyDocumentTheme: vi.fn(actual.applyDocumentTheme),
    applyHostStyleVariables: vi.fn(actual.applyHostStyleVariables),
  };
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("ToolScheduler", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("enforces <= 4 concurrent in-flight calls and drains excess tasks in FIFO order", async () => {
    const scheduler = new ToolScheduler({ bindDocumentVisibility: false });
    let activeCount = 0;
    let observedMaxActive = 0;
    const startOrder: number[] = [];

    const tasks = Array.from({ length: 10 }, (_, idx) =>
      scheduler.schedule({
        toolName: "vitals_ping_lane",
        task: async () => {
          startOrder.push(idx);
          activeCount += 1;
          observedMaxActive = Math.max(observedMaxActive, activeCount);
          await delay(15);
          activeCount -= 1;
          return idx;
        },
      }),
    );

    const metricsDuring = scheduler.getMetrics();
    expect(metricsDuring.inFlightCount).toBe(4);
    expect(metricsDuring.queuedCount).toBe(6);

    const results = await Promise.all(tasks);
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(startOrder).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(observedMaxActive).toBeLessThanOrEqual(4);

    const metricsAfter = scheduler.getMetrics();
    expect(metricsAfter.peakInFlightCount).toBe(4);
    expect(metricsAfter.inFlightCount).toBe(0);
    expect(metricsAfter.queuedCount).toBe(0);
    expect(metricsAfter.totalDispatched).toBe(10);
    expect(metricsAfter.totalCompleted).toBe(10);

    scheduler.dispose();
  });

  it("deduplicates concurrent in-flight requests sharing the same dedupKey", async () => {
    const scheduler = new ToolScheduler({ bindDocumentVisibility: false });
    let executionCount = 0;

    const run = async () => {
      executionCount += 1;
      await delay(20);
      return { ok: true, executionCount };
    };

    const first = scheduler.schedule({
      toolName: "vitals_get_host_diagnostics",
      dedupKey: "diag:aux_pane",
      task: run,
    });
    const second = scheduler.schedule({
      toolName: "vitals_get_host_diagnostics",
      dedupKey: "diag:aux_pane",
      task: run,
    });

    expect(first).toBe(second);

    const [res1, res2] = await Promise.all([first, second]);
    expect(res1).toEqual({ ok: true, executionCount: 1 });
    expect(res2).toEqual({ ok: true, executionCount: 1 });
    expect(executionCount).toBe(1);

    const metrics = scheduler.getMetrics();
    expect(metrics.totalDeduped).toBe(1);
    expect(metrics.totalDispatched).toBe(1);
    expect(metrics.totalCompleted).toBe(1);

    scheduler.dispose();
  });

  it("throttles pollIntervalMs between 2500ms (visible) and 10000ms (hidden) on visibilitychange", () => {
    let hiddenValue = false;
    const originalHiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenValue,
    });

    try {
      const scheduler = new ToolScheduler();
      expect(scheduler.getMetrics().documentHidden).toBe(false);
      expect(scheduler.getMetrics().pollIntervalMs).toBe(SCHEDULER_DEFAULTS.ACTIVE_POLL_MS);
      expect(scheduler.getMetrics().pollIntervalMs).toBe(2500);

      hiddenValue = true;
      document.dispatchEvent(new Event("visibilitychange"));
      expect(scheduler.getMetrics().documentHidden).toBe(true);
      expect(scheduler.getMetrics().pollIntervalMs).toBe(SCHEDULER_DEFAULTS.HIDDEN_POLL_MS);
      expect(scheduler.getMetrics().pollIntervalMs).toBe(10000);

      scheduler.setDocumentHidden(false);
      expect(scheduler.getMetrics().documentHidden).toBe(false);
      expect(scheduler.getMetrics().pollIntervalMs).toBe(2500);

      scheduler.dispose();
    } finally {
      if (originalHiddenDesc) {
        Object.defineProperty(document, "hidden", originalHiddenDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).hidden;
      }
    }
  });

  it("runs 8-call + 1-duplicate stress test within <= 4 peak concurrency", async () => {
    const scheduler = new ToolScheduler({ bindDocumentVisibility: false });

    const metrics = await scheduler.runStressTest(async (req) => {
      await delay(10);
      return {
        seq: req.seq,
        laneId: req.laneId ?? "A",
        echoedAt: new Date().toISOString(),
        delayMs: req.delayMs ?? 10,
      };
    });

    expect(metrics.peakInFlightCount).toBeLessThanOrEqual(4);
    expect(metrics.totalDispatched).toBeGreaterThanOrEqual(8);
    expect(metrics.totalCompleted).toBeGreaterThanOrEqual(8);
    expect(metrics.totalDeduped).toBeGreaterThanOrEqual(1);
    expect(metrics.inFlightCount).toBe(0);
    expect(metrics.queuedCount).toBe(0);

    scheduler.dispose();
  });
});

describe("useMcpApp", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("registers all handlers BEFORE app.connect() and syncs host theme styles live", async () => {
    const callOrder: string[] = [];
    let handlers: {
      ontoolinput?: (params: { arguments?: Record<string, unknown> }) => void;
      ontoolresult?: (params: Record<string, unknown>) => void;
      ontoolcancelled?: (params: { reason?: string }) => void;
      onhostcontextchanged?: (params: Record<string, unknown>) => void;
      onerror?: (err: Error) => void;
    } = {};

    let currentHostContext: Record<string, unknown> = {
      theme: "light",
      displayMode: "inline",
      platform: "web",
      styles: {
        variables: {
          "--color-background-primary": "#ffffff",
          "--color-text-primary": "#1f1f1f",
        },
      },
    };

    const mockApp = {
      set ontoolinput(fn: typeof handlers.ontoolinput) {
        callOrder.push("set:ontoolinput");
        handlers.ontoolinput = fn;
      },
      get ontoolinput() {
        return handlers.ontoolinput;
      },
      set ontoolresult(fn: typeof handlers.ontoolresult) {
        callOrder.push("set:ontoolresult");
        handlers.ontoolresult = fn;
      },
      get ontoolresult() {
        return handlers.ontoolresult;
      },
      set ontoolcancelled(fn: typeof handlers.ontoolcancelled) {
        callOrder.push("set:ontoolcancelled");
        handlers.ontoolcancelled = fn;
      },
      get ontoolcancelled() {
        return handlers.ontoolcancelled;
      },
      set onhostcontextchanged(fn: typeof handlers.onhostcontextchanged) {
        callOrder.push("set:onhostcontextchanged");
        handlers.onhostcontextchanged = fn;
      },
      get onhostcontextchanged() {
        return handlers.onhostcontextchanged;
      },
      set onerror(fn: typeof handlers.onerror) {
        callOrder.push("set:onerror");
        handlers.onerror = fn;
      },
      get onerror() {
        return handlers.onerror;
      },
      connect: vi.fn(async () => {
        callOrder.push("connect");
      }),
      getHostCapabilities: vi.fn(() => ({
        serverTools: { listChanged: false },
        message: { text: {} },
        updateModelContext: { text: {} },
        openLinks: {},
      })),
      getHostContext: vi.fn(() => currentHostContext),
      callServerTool: vi.fn(async () => ({ content: [], structuredContent: {} })),
    };

    const { result, unmount } = renderHook(() =>
      useMcpApp({
        appFactory: () => mockApp as unknown as App,
        initialSurface: "aux_pane",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(result.current.connected).toBe(true);
    });

    const connectIdx = callOrder.indexOf("connect");
    expect(connectIdx).toBeGreaterThan(-1);
    for (const required of [
      "set:ontoolinput",
      "set:ontoolresult",
      "set:ontoolcancelled",
      "set:onhostcontextchanged",
      "set:onerror",
    ]) {
      const idx = callOrder.indexOf(required);
      expect(idx).toBeGreaterThan(-1);
      expect(idx).toBeLessThan(connectIdx);
    }

    expect(extApps.applyDocumentTheme).toHaveBeenCalledWith("light");
    expect(extApps.applyHostStyleVariables).toHaveBeenCalledWith({
      "--color-background-primary": "#ffffff",
      "--color-text-primary": "#1f1f1f",
    });

    const prevRevision = result.current.themeRevision;

    act(() => {
      currentHostContext = {
        ...currentHostContext,
        theme: "dark",
        styles: {
          variables: {
            "--color-background-primary": "#111827",
            "--color-text-primary": "#f9fafb",
          },
        },
      };
      handlers.onhostcontextchanged?.({
        theme: "dark",
        styles: {
          variables: {
            "--color-background-primary": "#111827",
            "--color-text-primary": "#f9fafb",
          },
        },
      });
    });

    expect(extApps.applyDocumentTheme).toHaveBeenLastCalledWith("dark");
    expect(extApps.applyHostStyleVariables).toHaveBeenLastCalledWith({
      "--color-background-primary": "#111827",
      "--color-text-primary": "#f9fafb",
    });
    expect(result.current.hostContext.theme).toBe("dark");
    expect(result.current.themeRevision).toBe(prevRevision + 1);

    handlers = {};
    unmount();
  });
});
