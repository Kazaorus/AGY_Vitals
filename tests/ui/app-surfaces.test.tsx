import type {
  App as McpApp,
  McpUiHostCapabilities,
  McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AnalyticsClearResult,
  type AnalyticsQueryResult,
  type AnalyticsScope,
  type AnalyticsTimeWindow,
  BUILTIN_HYGIENE_RULES,
  buildRedactedEnvRecord,
  type ConversationServiceStatus,
  DEFAULT_UI_PREFS,
  type EntrypointToolResult,
  evaluateHygieneRulesDryRun,
  type HostDiagnosticsReport,
  INLINE_MAX_HEIGHT_PX,
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  type LogTailResponse,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACKS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  MCP_TOOL_NAMES,
  type ModelDiagnosticsResult,
  normalizeUiPrefs,
  PLUGIN_VERSION,
  type RescueKillTreeResult,
  SURFACE_SUBTITLES,
  type SurfaceType,
  type TelemetrySnapshot,
  type TelemetryTask,
  type UiPrefs,
  validateUiPrefsPatch,
} from "../../src/shared";
import { App } from "../../src/ui/App";
import { useMcpApp } from "../../src/ui/bridge/use-mcp-app";
import {
  REFRESH_SPIN_CYCLE_MS,
  REFRESH_SPIN_FALLBACK_GRACE_MS,
} from "../../src/ui/hooks/use-spinning-icon";

const SECRET_TOKEN = "super-secret-csrf-token-should-never-appear-999";
const VERY_LONG_WINDOWS_PATH =
  "C:\\Users\\Alice Smith\\.gemini\\antigravity\\plugin_data\\agy-vitals\\very-long-segment\\nested\\telemetry";
const SAMPLE_LOG_PATH =
  "C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1111\\tasks\\task-1.log";

interface MockAppHarness {
  app: McpApp;
  emitToolInput: () => void;
  emitToolResult: (result: { structuredContent?: unknown; isError?: boolean }) => void;
  emitHostContextChanged: (ctx: McpUiHostContext) => void;
  emitError: (error: Error) => void;
  callServerToolMock: ReturnType<typeof vi.fn>;
  requestMock: ReturnType<typeof vi.fn>;
  sendMessageMock: ReturnType<typeof vi.fn>;
  updateModelContextMock: ReturnType<typeof vi.fn>;
  resolveConnect?: () => void;
}

function makeDiagnostics(
  surface: SurfaceType,
  hookProbeStatus: "synced" | "pending" | "corrupt" = "synced",
): HostDiagnosticsReport {
  const env = buildRedactedEnvRecord({
    ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
    ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    PLUGIN_ROOT: "C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\agy-vitals",
    PLUGIN_DATA: VERY_LONG_WINDOWS_PATH,
  });

  return {
    schemaVersion: 1,
    generatedAt: "2026-11-26T16:40:00.000Z",
    surface,
    server: {
      capturedAt: "2026-11-26T16:40:00.000Z",
      platform: "win32",
      nodeVersion: "v24.22.1",
      serverName: "agy-vitals_core",
      pluginVersion: PLUGIN_VERSION,
      pluginDataDir: VERY_LONG_WINDOWS_PATH,
      env,
    },
    hookProbe:
      hookProbeStatus === "synced"
        ? {
            schemaVersion: 1,
            capturedAt: "2026-11-26T16:39:59.000Z",
            hookEventName: "PreToolUse",
            platform: "win32",
            nodeVersion: "v24.22.1",
            durationMs: 4.2,
            env,
          }
        : null,
    hookProbeStatus,
  };
}

function makeEntrypointResult(surface: SurfaceType): EntrypointToolResult {
  return {
    surface,
    surfaceSubtitle: SURFACE_SUBTITLES[surface],
    diagnostics: makeDiagnostics(surface, "synced"),
  };
}

function makeTask(overrides: Partial<TelemetryTask> = {}): TelemetryTask {
  return {
    taskKey: "conv-1111/task-1",
    conversationId: "conv-1111-2222-3333",
    taskStepIndex: 1,
    title: "Run Vitest UI Suite",
    commandLine: "npm run test:ui",
    startedAt: "2026-11-27T01:00:00.000Z",
    status: "running",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 65_536,
    lastLogGrowthAt: "2026-11-27T01:05:00.000Z",
    quietDurationMs: 2_000,
    recentBytesPerSec: 1_024,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "running",
      hasDiscrepancy: false,
    },
    ...overrides,
  };
}

function makeTelemetrySnapshot(
  tasks: TelemetryTask[] = [makeTask()],
  conversationStatus: ConversationServiceStatus = {
    mode: "ls_and_fs",
    lastAttemptAt: "2026-11-27T01:05:00.000Z",
    lastSuccessAt: "2026-11-27T01:05:00.000Z",
    endpoint: "localhost:5387",
  },
): TelemetrySnapshot {
  const byConv = new Map<string, TelemetryTask[]>();
  for (const task of tasks) {
    const bucket = byConv.get(task.conversationId) ?? [];
    bucket.push(task);
    byConv.set(task.conversationId, bucket);
  }

  return {
    schemaVersion: 1,
    generatedAt: "2026-11-27T01:05:05.000Z",
    windowHours: 24,
    maxSessions: 20,
    conversationStatus,
    summary: {
      activeSessionCount: byConv.size,
      totalTaskCount: tasks.length,
      runningTaskCount: tasks.filter((t) => t.status === "running").length,
      silentTaskCount: tasks.filter((t) => t.status === "silent").length,
      discrepancyCount: tasks.filter((t) => t.dualSource.hasDiscrepancy).length,
      undeliveredCount: tasks.reduce((acc, t) => acc + t.undeliveredCount, 0),
    },
    sessions: Array.from(byConv.entries()).map(([conversationId, sessionTasks]) => ({
      conversationId,
      title: "Phase 2 Session",
      lsRunState: sessionTasks[0]?.dualSource.lsRunState,
      lastActivityAt: "2026-11-27T01:05:00.000Z",
      undeliveredCount: sessionTasks[0]?.undeliveredCount ?? 0,
      subagents: [],
      tasks: sessionTasks,
    })),
    tasks,
  };
}

function createMockAppHarness(options?: {
  surface?: SurfaceType;
  capabilities?: McpUiHostCapabilities;
  hostContext?: McpUiHostContext;
  deferConnect?: boolean;
  telemetrySnapshot?: TelemetrySnapshot;
  initialPrefs?: Partial<UiPrefs>;
  callServerToolImpl?: (params: {
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<unknown>;
  requestImpl?: (request: unknown, schema: unknown) => Promise<unknown>;
  sendMessageImpl?: (params: unknown) => Promise<unknown>;
  updateModelContextImpl?: (params: unknown) => Promise<unknown>;
}): MockAppHarness {
  const surface = options?.surface ?? "aux_pane";
  let currentHostContext: McpUiHostContext = options?.hostContext ?? {
    theme: "dark",
    displayMode: surface === "global" ? "fullscreen" : "inline",
    platform: "desktop",
    containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
  };
  let currentPrefs: UiPrefs = normalizeUiPrefs({
    ...DEFAULT_UI_PREFS,
    ...options?.initialPrefs,
  });

  const handlers: {
    ontoolinput?: (params: { arguments?: Record<string, unknown> }) => void;
    ontoolresult?: (params: { structuredContent?: unknown; isError?: boolean }) => void;
    ontoolcancelled?: (params: { reason?: string }) => void;
    onhostcontextchanged?: (params: McpUiHostContext) => void;
    onerror?: (err: Error) => void;
  } = {};

  const defaultSnapshot = options?.telemetrySnapshot ?? makeTelemetrySnapshot();

  const callServerToolMock = vi.fn(
    options?.callServerToolImpl ??
      (async (params: { name: string; arguments?: Record<string, unknown> }) => {
        if (params.name === MCP_TOOL_NAMES.PING_LANE) {
          return {
            content: [],
            structuredContent: {
              seq: params.arguments?.seq ?? 1,
              laneId: params.arguments?.laneId ?? "A",
              echoedAt: "2026-11-26T16:40:01.000Z",
              delayMs: 0,
            },
          };
        }
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return {
            content: [],
            structuredContent: currentPrefs,
          };
        }
        if (params.name === MCP_TOOL_NAMES.UPDATE_PREFS) {
          const args = params.arguments ?? {};
          if (args.resetToDefaults === true) {
            currentPrefs = normalizeUiPrefs({ ...DEFAULT_UI_PREFS });
            return {
              content: [],
              structuredContent: currentPrefs,
            };
          }
          const validation = validateUiPrefsPatch(currentPrefs, args);
          if (!validation.ok) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: validation.errors.map((err) => err.message).join(" "),
                },
              ],
            };
          }
          currentPrefs = validation.value;
          return {
            content: [],
            structuredContent: currentPrefs,
          };
        }
        if (
          params.name === MCP_TOOL_NAMES.LIST_TASKS ||
          params.name === MCP_TOOL_NAMES.RETRY_CONVERSATION
        ) {
          return {
            content: [],
            structuredContent: defaultSnapshot,
          };
        }
        if (params.name === MCP_TOOL_NAMES.READ_LOG_TAIL) {
          const mode = params.arguments?.mode ?? "tail";
          const response: LogTailResponse =
            mode === "earlier"
              ? {
                  ok: true,
                  logPath: SAMPLE_LOG_PATH,
                  content: "\x1b[36m[EARLIER] chunk line 0\x1b[0m\n",
                  startOffset: 0,
                  endOffset: 32_768,
                  totalBytes: 65_536,
                  prevOffset: 0,
                  hasEarlier: false,
                  truncated: false,
                  chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
                }
              : mode === "follow"
                ? {
                    ok: true,
                    logPath: SAMPLE_LOG_PATH,
                    content: "\x1b[32m[FOLLOW] streamed delta\x1b[0m\n",
                    startOffset: 65_536,
                    endOffset: 65_565,
                    totalBytes: 65_565,
                    prevOffset: 65_536,
                    hasEarlier: true,
                    truncated: false,
                    chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
                  }
                : {
                    ok: true,
                    logPath: SAMPLE_LOG_PATH,
                    content: "\x1b[32m[TAIL] initial output line\x1b[0m\n",
                    startOffset: 32_768,
                    endOffset: 65_536,
                    totalBytes: 65_536,
                    prevOffset: 32_768,
                    hasEarlier: true,
                    truncated: false,
                    chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
                  };
          return {
            content: [],
            structuredContent: response,
          };
        }
        if (params.name === MCP_TOOL_NAMES.GET_ANALYTICS) {
          const timeWindow =
            (params.arguments?.timeWindow as AnalyticsTimeWindow | undefined) ?? "7d";
          const scope =
            (params.arguments?.scope as AnalyticsScope | undefined) ??
            (surface === "global" ? "all" : "current");
          const result: AnalyticsQueryResult = {
            schemaVersion: 1,
            generatedAt: "2026-12-03T05:00:00.000Z",
            timeWindow,
            scope,
            ...(scope === "current"
              ? {
                  resolvedConversationId:
                    (params.arguments?.conversationId as string | undefined) ??
                    "conv-1111-2222-3333",
                }
              : {}),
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
          return {
            content: [],
            structuredContent: result,
          };
        }
        if (params.name === MCP_TOOL_NAMES.CLEAR_ANALYTICS) {
          const cleared: AnalyticsClearResult = {
            ok: true,
            clearedAt: "2026-12-03T05:05:00.000Z",
            clearedTaskRecords: 0,
            clearedGovernanceRecords: 0,
            auditLogPreserved: true,
          };
          return {
            content: [],
            structuredContent: cleared,
          };
        }
        return {
          content: [],
          structuredContent: makeDiagnostics(surface, "synced"),
        };
      }),
  );

  const defaultCapabilities: McpUiHostCapabilities =
    surface === "global"
      ? {
          serverTools: { listChanged: false },
          openLinks: {},
        }
      : {
          serverTools: { listChanged: false },
          message: { text: {} },
          updateModelContext: { text: {} },
          openLinks: {},
        };

  const requestMock = vi.fn(options?.requestImpl ?? (async () => ({ isError: false })));
  const sendMessageMock = vi.fn(options?.sendMessageImpl ?? (async () => ({ isError: false })));
  const updateModelContextMock = vi.fn(options?.updateModelContextImpl ?? (async () => ({})));

  let resolveConnect: (() => void) | undefined;

  const mockApp = {
    set ontoolinput(fn: typeof handlers.ontoolinput) {
      handlers.ontoolinput = fn;
    },
    get ontoolinput() {
      return handlers.ontoolinput;
    },
    set ontoolresult(fn: typeof handlers.ontoolresult) {
      handlers.ontoolresult = fn;
    },
    get ontoolresult() {
      return handlers.ontoolresult;
    },
    set ontoolcancelled(fn: typeof handlers.ontoolcancelled) {
      handlers.ontoolcancelled = fn;
    },
    get ontoolcancelled() {
      return handlers.ontoolcancelled;
    },
    set onhostcontextchanged(fn: typeof handlers.onhostcontextchanged) {
      handlers.onhostcontextchanged = fn;
    },
    get onhostcontextchanged() {
      return handlers.onhostcontextchanged;
    },
    set onerror(fn: typeof handlers.onerror) {
      handlers.onerror = fn;
    },
    get onerror() {
      return handlers.onerror;
    },
    connect: vi.fn(() => {
      if (options?.deferConnect) {
        return new Promise<void>((resolve) => {
          resolveConnect = resolve;
        });
      }
      return Promise.resolve();
    }),
    getHostCapabilities: vi.fn(() => options?.capabilities ?? defaultCapabilities),
    getHostContext: vi.fn(() => currentHostContext),
    callServerTool: callServerToolMock,
    request: requestMock,
    sendMessage: sendMessageMock,
    updateModelContext: updateModelContextMock,
  };

  return {
    app: mockApp as unknown as McpApp,
    emitToolInput: () => {
      act(() => {
        handlers.ontoolinput?.({});
      });
    },
    emitToolResult: (result) => {
      act(() => {
        handlers.ontoolresult?.(result);
      });
    },
    emitHostContextChanged: (ctx) => {
      act(() => {
        currentHostContext = { ...currentHostContext, ...ctx };
        handlers.onhostcontextchanged?.(ctx);
      });
    },
    emitError: (error) => {
      act(() => {
        handlers.onerror?.(error);
      });
    },
    callServerToolMock,
    requestMock,
    sendMessageMock,
    updateModelContextMock,
    ...(options?.deferConnect ? { resolveConnect: () => resolveConnect?.() } : {}),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("App multi-surface integration and Phase 2 telemetry workspace", () => {
  it("defaults to TelemetryWorkspace (D-03) and toggles cleanly to HostDiagnosticsView via topbar icon", async () => {
    const harness = createMockAppHarness({ surface: "aux_pane" });
    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });
    expect(screen.queryByText("Telemetry Shell Ready for Phase 2")).toBeNull();
    expect(screen.queryByText("Dual-Side Env Matrix")).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh Telemetry" })).toBeTruthy();

    const toggleButton = screen.getByRole("button", { name: "Toggle Host Diagnostics" });
    expect(toggleButton.getAttribute("aria-pressed")).toBe("false");

    harness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(toggleButton);

    expect(toggleButton.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Dual-Side Env Matrix")).toBeTruthy();
    expect(screen.getByText("Synced")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Refresh Host Snapshot" }).length).toBeGreaterThan(
      0,
    );
    expect(screen.queryByText(/Run Vitest UI Suite/)).toBeNull();

    fireEvent.click(toggleButton);

    expect(toggleButton.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByText("Dual-Side Env Matrix")).toBeNull();
    expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
  });

  it("opens LiveLogDrawer on task click, paginates Load Earlier 32 KB, streams follow deltas, and retries FS-Only connection", async () => {
    let recovered = false;
    const degradedSnapshot = makeTelemetrySnapshot([makeTask()], {
      mode: "fs_only",
      degradedReason: "unreachable",
      degradedDetail: "Connection refused",
      lastAttemptAt: "2026-11-27T01:05:00.000Z",
      endpoint: "localhost:5387",
    });
    const recoveredSnapshot = makeTelemetrySnapshot([makeTask()], {
      mode: "ls_and_fs",
      lastAttemptAt: "2026-11-27T01:05:10.000Z",
      lastSuccessAt: "2026-11-27T01:05:10.000Z",
      endpoint: "localhost:5387",
    });

    const harness = createMockAppHarness({
      surface: "aux_pane",
      callServerToolImpl: async (params) => {
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return {
            content: [],
            structuredContent: recovered ? recoveredSnapshot : degradedSnapshot,
          };
        }
        if (params.name === MCP_TOOL_NAMES.RETRY_CONVERSATION) {
          recovered = true;
          return {
            content: [],
            structuredContent: recoveredSnapshot,
          };
        }
        if (params.name === MCP_TOOL_NAMES.READ_LOG_TAIL) {
          const mode = params.arguments?.mode;
          if (mode === "earlier") {
            return {
              content: [],
              structuredContent: {
                ok: true,
                logPath: SAMPLE_LOG_PATH,
                content: "[EARLIER] earlier line\n",
                startOffset: 0,
                endOffset: 32_768,
                totalBytes: 65_536,
                prevOffset: 0,
                hasEarlier: false,
                truncated: false,
                chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
              } satisfies LogTailResponse,
            };
          }
          if (mode === "follow") {
            return {
              content: [],
              structuredContent: {
                ok: true,
                logPath: SAMPLE_LOG_PATH,
                content: "[FOLLOW] new streamed line\n",
                startOffset: 65_536,
                endOffset: 65_563,
                totalBytes: 65_563,
                prevOffset: 65_536,
                hasEarlier: true,
                truncated: false,
                chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
              } satisfies LogTailResponse,
            };
          }
          return {
            content: [],
            structuredContent: {
              ok: true,
              logPath: SAMPLE_LOG_PATH,
              content: "[TAIL] initial log line\n",
              startOffset: 32_768,
              endOffset: 65_536,
              totalBytes: 65_536,
              prevOffset: 32_768,
              hasEarlier: true,
              truncated: false,
              chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
            } satisfies LogTailResponse,
          };
        }
        return {
          content: [],
          structuredContent: makeDiagnostics("aux_pane", "synced"),
        };
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText("FS-Only")).toBeTruthy();
    });

    // Open FS-Only popover and retry ConversationService connection.
    fireEvent.click(screen.getByRole("button", { name: /FS-Only/i }));
    expect(screen.getByRole("dialog", { name: "FS-Only Degradation Details" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry Connection" }));

    await waitFor(() => {
      expect(harness.callServerToolMock).toHaveBeenCalledWith({
        name: MCP_TOOL_NAMES.RETRY_CONVERSATION,
        arguments: { surface: "aux_pane" },
      });
    });
    await waitFor(() => {
      expect(screen.queryByText("FS-Only")).toBeNull();
    });

    // Click task row to open LiveLogDrawer and load initial 32 KB tail.
    const taskButton = screen.getByRole("button", { name: /Run Vitest UI Suite/ });
    fireEvent.click(taskButton);

    await waitFor(() => {
      expect(screen.getByText("[TAIL] initial log line")).toBeTruthy();
    });
    expect(harness.callServerToolMock).toHaveBeenCalledWith({
      name: MCP_TOOL_NAMES.READ_LOG_TAIL,
      arguments: {
        logPath: SAMPLE_LOG_PATH,
        mode: "tail",
        chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
      },
    });

    // Click Load Earlier 32 KB and verify earlier chunk prepends seamlessly.
    fireEvent.click(screen.getByRole("button", { name: "Load Earlier 32 KB" }));
    await waitFor(() => {
      expect(screen.getByText("[EARLIER] earlier line")).toBeTruthy();
    });
    expect(screen.getByText("[TAIL] initial log line")).toBeTruthy();

    // Pause and resume Auto-Follow to trigger immediate follow delta fetch.
    fireEvent.click(screen.getByRole("button", { name: "Toggle Auto-Follow" }));
    expect(screen.getByRole("button", { name: /Resume Auto-Follow/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Resume Auto-Follow/ }));

    await waitFor(() => {
      expect(screen.getByText("[FOLLOW] new streamed line")).toBeTruthy();
    });
  });

  it("schedules list/follow polling through 4-lane ToolScheduler and throttles on document.hidden", async () => {
    vi.useFakeTimers();
    let hiddenFlag = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenFlag,
    });

    const harness = createMockAppHarness({ surface: "aux_pane" });
    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={true} />);

    // Flush connect() and initial vitals_list_tasks call.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
        .length,
    ).toBe(1);

    // Open log drawer for active running task (1500ms follow cadence).
    fireEvent.click(screen.getByRole("button", { name: /Run Vitest UI Suite/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Advance 2600ms -> 1 follow tick (>= 1500ms) + 1 list tick (>= 2500ms).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    const listCallsVisible = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;
    const followCallsVisible = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.READ_LOG_TAIL && c[0].arguments?.mode === "follow",
    ).length;
    expect(listCallsVisible).toBeGreaterThanOrEqual(2);
    expect(followCallsVisible).toBeGreaterThanOrEqual(1);

    // Switch document.hidden = true -> both cadences throttle to 10,000ms.
    hiddenFlag = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });

    const listBeforeHidden = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;
    const followBeforeHidden = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.READ_LOG_TAIL && c[0].arguments?.mode === "follow",
    ).length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(
      harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
        .length,
    ).toBe(listBeforeHidden);
    expect(
      harness.callServerToolMock.mock.calls.filter(
        (c) => c[0].name === MCP_TOOL_NAMES.READ_LOG_TAIL && c[0].arguments?.mode === "follow",
      ).length,
    ).toBe(followBeforeHidden);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500);
    });
    expect(
      harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
        .length,
    ).toBeGreaterThan(listBeforeHidden);
    expect(
      harness.callServerToolMock.mock.calls.filter(
        (c) => c[0].name === MCP_TOOL_NAMES.READ_LOG_TAIL && c[0].arguments?.mode === "follow",
      ).length,
    ).toBeGreaterThan(followBeforeHidden);
  });

  it("Backstop long-text: protects 320px narrow aux_pane header pills and truncates long redacted paths in HostDiagnosticsView", async () => {
    const harness = createMockAppHarness({ surface: "aux_pane" });
    const { container } = render(
      <div style={{ width: "320px" }}>
        <App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />
      </div>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });

    const rootEl = container.querySelector('[data-surface="aux_pane"]');
    expect(rootEl?.className).toContain("overflow-x-hidden");

    const brandTitle = screen.getByText("AGY Vitals");
    const surfacePill = screen.getByText("Session");
    const brandGroup = brandTitle.parentElement;
    expect(brandGroup?.className).toContain("overflow-hidden");
    expect(brandGroup?.className).toContain("min-w-0");
    expect(brandTitle.className).toContain("whitespace-nowrap");
    expect(brandTitle.className).toContain("shrink-0");
    expect(brandTitle.className).toContain("min-[400px]:inline");
    expect(surfacePill.className).toContain("whitespace-nowrap");
    expect(surfacePill.className).toContain("shrink-0");
    expect(surfacePill.className).toContain("min-[500px]:inline-flex");
    const themePill = screen.getByText("Dark");
    expect(themePill.className).toContain("min-[660px]:inline-flex");
    const fsOnlyLabel = screen.queryByText("FS-Only");
    if (fsOnlyLabel) {
      expect(fsOnlyLabel.className).toContain("min-[580px]:inline");
    }

    harness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    const redactedPath =
      "C:\\Users\\<USER>\\.gemini\\antigravity\\plugin_data\\agy-vitals\\very-long-segment\\nested\\telemetry";
    const pathNodes = screen.getAllByTitle(redactedPath);
    expect(pathNodes.length).toBeGreaterThan(0);
    for (const node of pathNodes) {
      expect(node.className).toContain("truncate");
      expect(node.className).toContain("font-mono");
    }

    expect(container.textContent).not.toContain("Alice Smith");
    expect(container.textContent).not.toContain(SECRET_TOKEN);
  });

  it("Backstop overflow: caps inline surface <= 800px in both TelemetryWorkspace in-place drawer and HostDiagnosticsView 3 tabs", async () => {
    const harness = createMockAppHarness({
      surface: "inline",
      hostContext: {
        theme: "light",
        displayMode: "inline",
        platform: "web",
        containerDimensions: { maxHeight: 800 },
      },
    });

    const { container } = render(
      <App appFactory={() => harness.app} initialSurface="inline" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Snapshot")).toBeTruthy();
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });

    const rootEl = container.querySelector('[data-surface="inline"]') as HTMLElement | null;
    expect(rootEl).not.toBeNull();
    expect(rootEl?.className).toContain("overflow-x-hidden");
    expect(rootEl?.className).toContain("overflow-y-auto");
    expect(rootEl?.style.maxHeight).toBe("800px");
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();

    // Inline drawer mounts in-place with max-h <= 260px.
    fireEvent.click(screen.getByRole("button", { name: /Run Vitest UI Suite/ }));
    await waitFor(() => {
      const drawer = screen.getByRole("region", { name: "Live Log Drawer" });
      expect(drawer.getAttribute("data-layout-mode")).toBe("inline");
      expect((drawer as HTMLElement).style.maxHeight).toBe("260px");
    });

    // Switch to HostDiagnosticsView and verify 3 tabs + dynamic maxHeight cap.
    harness.emitToolResult({ structuredContent: makeEntrypointResult("inline") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Env & Caps",
      "Theme Tokens",
      "4-Lane Test",
    ]);

    expect(screen.getByText("Dual-Side Env Matrix")).toBeTruthy();
    expect(screen.getByText("Host Capabilities & Context")).toBeTruthy();
    expect(screen.queryByText("Live Theme Token Swatches")).toBeNull();
    expect(screen.queryByText("4-Lane ToolScheduler Stress Test")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "4-Lane Test" }));
    expect(screen.getByText("4-Lane ToolScheduler Stress Test")).toBeTruthy();
    expect(screen.queryByText("Dual-Side Env Matrix")).toBeNull();

    harness.emitHostContextChanged({
      containerDimensions: { maxHeight: 600 },
    });
    expect(rootEl?.style.maxHeight).toBe("600px");
  });

  it("renders global surface with centered wide container and strict capability gating", async () => {
    const harness = createMockAppHarness({
      surface: "global",
      hostContext: {
        theme: "dark",
        displayMode: "fullscreen",
        platform: "desktop",
      },
    });

    const { container } = render(
      <App appFactory={() => harness.app} initialSurface="global" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Global")).toBeTruthy();
      expect(screen.getAllByText(/Phase 2 Session/).length).toBeGreaterThanOrEqual(1);
    });

    const mainEl = container.querySelector("main");
    expect(mainEl?.className).toContain("max-w-[960px]");

    harness.emitToolResult({ structuredContent: makeEntrypointResult("global") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    expect(screen.getByText("message: unavailable (global surface)")).toBeTruthy();
    expect(
      screen.getByText("Conversation-bound actions are disabled on the global surface."),
    ).toBeTruthy();
    expect(screen.queryByText(/send message|wake session|follow-?up/i)).toBeNull();
  });

  it("renders loading skeletons before connect and shows error banner with retry in both TelemetryWorkspace and HostDiagnosticsView", async () => {
    const harness = createMockAppHarness({
      surface: "aux_pane",
      deferConnect: true,
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    const tasksRegion = screen.getByRole("region", { name: "Active Background Tasks" });
    expect(tasksRegion.getAttribute("aria-busy")).toBe("true");

    harness.emitError(new Error("E_HOST_DOWN"));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(screen.getByText(/Telemetry fetch failed \(E_HOST_DOWN\)\./)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));
    expect(screen.getByText(/Host bridge request failed \(E_HOST_DOWN\)\./)).toBeTruthy();

    const retryButtons = screen.getAllByRole("button", { name: "Refresh Host Snapshot" });
    fireEvent.click(retryButtons[0]);

    await waitFor(() => {
      expect(harness.callServerToolMock).toHaveBeenCalledWith({
        name: MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
        arguments: { surface: "aux_pane" },
      });
    });
  });

  it("expands only the clicked row via composite selectedTaskId when two sessions share identical taskKey and title", async () => {
    const taskA = makeTask({
      taskKey: "shared-uuid/task-3",
      conversationId: "conv-aaaa-1111",
      taskStepIndex: 3,
      title: "Duplicate Named Task",
    });
    const taskB = makeTask({
      taskKey: "shared-uuid/task-3",
      conversationId: "conv-bbbb-2222",
      taskStepIndex: 3,
      title: "Duplicate Named Task",
    });

    const harness = createMockAppHarness({
      surface: "global",
      telemetrySnapshot: makeTelemetrySnapshot([taskA, taskB]),
    });

    const { container } = render(
      <App appFactory={() => harness.app} initialSurface="global" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Duplicate Named Task/)).toHaveLength(2);
    });

    const buttons = screen
      .getAllByRole("button")
      .filter((btn) => btn.hasAttribute("data-task-key"));
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]);

    await waitFor(() => {
      expect(screen.getAllByRole("complementary", { name: "Live Log Drawer" })).toHaveLength(1);
    });

    expect(buttons[0].getAttribute("aria-expanded")).toBe("true");
    expect(buttons[1].getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll('[aria-label="Live Log Drawer"]')).toHaveLength(1);
  });

  it("keeps top-right Refresh button silent during background polling on Session (aux_pane) and Global, animating only on manual click", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });

    const createDeferredControl = <T,>() => {
      const pending: Array<{
        resolve: (value: T) => void;
        reject: (reason?: unknown) => void;
      }> = [];
      return {
        next: () =>
          new Promise<T>((resolve, reject) => {
            pending.push({ resolve, reject });
          }),
        count: () => pending.length,
        resolveAt: (index: number, value: T) => {
          pending[index]?.resolve(value);
        },
      };
    };

    const assertRefreshButtonIdle = (button: HTMLButtonElement) => {
      expect(button.disabled).toBe(false);
      const icon = button.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("class") ?? "").not.toContain("vitals-spin");
    };

    const assertRefreshButtonSpinning = (button: HTMLButtonElement) => {
      expect(button.disabled).toBe(true);
      const icon = button.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("class") ?? "").toContain("vitals-spin");
    };

    // 1) Session (aux_pane) surface: initial auto-load + background poll stay silent; manual click spins.
    const sessionListQueue = createDeferredControl<unknown>();
    const sessionHarness = createMockAppHarness({
      surface: "aux_pane",
      callServerToolImpl: (params) => {
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return sessionListQueue.next();
        }
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return Promise.resolve({
            content: [],
            structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
          });
        }
        return Promise.resolve({
          content: [],
          structuredContent: makeDiagnostics("aux_pane", "synced"),
        });
      },
    });

    render(
      <App appFactory={() => sessionHarness.app} initialSurface="aux_pane" enablePolling={true} />,
    );

    // Flush connect() and trigger initial LIST_TASKS call (kept pending).
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionListQueue.count()).toBe(1);
    const sessionHeaderBtn = screen.getByRole("button", {
      name: "Refresh Telemetry",
    }) as HTMLButtonElement;
    assertRefreshButtonIdle(sessionHeaderBtn);

    // Resolve initial telemetry snapshot.
    await act(async () => {
      sessionListQueue.resolveAt(0, {
        content: [],
        structuredContent: makeTelemetrySnapshot(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    assertRefreshButtonIdle(sessionHeaderBtn);

    // Advance 2500ms so background polling starts a new LIST_TASKS call (kept in-flight).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionListQueue.count()).toBe(2);
    assertRefreshButtonIdle(sessionHeaderBtn);

    // Resolve background poll; button remains silent throughout.
    await act(async () => {
      sessionListQueue.resolveAt(1, {
        content: [],
        structuredContent: makeTelemetrySnapshot(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    assertRefreshButtonIdle(sessionHeaderBtn);

    // Manual Refresh click starts spinning/disabling immediately.
    fireEvent.click(sessionHeaderBtn);
    assertRefreshButtonSpinning(sessionHeaderBtn);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sessionListQueue.count()).toBe(3);
    assertRefreshButtonSpinning(sessionHeaderBtn);

    // A background tick firing while manual refresh is still in-flight must not break or clear state.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    assertRefreshButtonSpinning(sessionHeaderBtn);

    // Resolve manual refresh quickly; icon MUST keep spinning until the 360deg cycle finishes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
      sessionListQueue.resolveAt(2, {
        content: [],
        structuredContent: makeTelemetrySnapshot(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    assertRefreshButtonSpinning(sessionHeaderBtn);

    // Still mid-rotation before cycle completes -> stays spinning.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    assertRefreshButtonSpinning(sessionHeaderBtn);

    // Completing the CSS iteration settles the spinner cleanly before fallback timeout.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(140);
      fireEvent.animationIteration(sessionHeaderBtn.querySelector("svg") as SVGSVGElement);
    });
    assertRefreshButtonIdle(sessionHeaderBtn);

    cleanup();

    // 2) Global surface (with empty task list + Host Diagnostics toggle): background polls stay silent everywhere.
    const globalListQueue = createDeferredControl<unknown>();
    const globalDiagQueue = createDeferredControl<unknown>();
    const globalHarness = createMockAppHarness({
      surface: "global",
      hostContext: {
        theme: "dark",
        displayMode: "fullscreen",
        platform: "desktop",
      },
      callServerToolImpl: (params) => {
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return globalListQueue.next();
        }
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return Promise.resolve({
            content: [],
            structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
          });
        }
        return globalDiagQueue.next();
      },
    });

    render(
      <App appFactory={() => globalHarness.app} initialSurface="global" enablePolling={true} />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      globalListQueue.resolveAt(0, {
        content: [],
        structuredContent: makeTelemetrySnapshot([]),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const globalRefreshButtons = screen.getAllByRole("button", {
      name: "Refresh Telemetry",
    }) as HTMLButtonElement[];
    expect(globalRefreshButtons).toHaveLength(2);
    for (const btn of globalRefreshButtons) {
      assertRefreshButtonIdle(btn);
    }

    // Background poll on Global surface must not animate/disable either header or empty-state Refresh button.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(globalListQueue.count()).toBe(2);
    for (const btn of globalRefreshButtons) {
      assertRefreshButtonIdle(btn);
    }

    await act(async () => {
      globalListQueue.resolveAt(1, {
        content: [],
        structuredContent: makeTelemetrySnapshot([]),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Manual Refresh click on Global top-right button animates cleanly until resolved.
    fireEvent.click(globalRefreshButtons[0]);
    for (const btn of globalRefreshButtons) {
      assertRefreshButtonSpinning(btn);
    }
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(globalListQueue.count()).toBe(3);
    for (const btn of globalRefreshButtons) {
      assertRefreshButtonSpinning(btn);
    }

    // Fast manual refresh resolution keeps spinning until the fallback cycle completes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40);
      globalListQueue.resolveAt(2, {
        content: [],
        structuredContent: makeTelemetrySnapshot([]),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    for (const btn of globalRefreshButtons) {
      assertRefreshButtonSpinning(btn);
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_SPIN_CYCLE_MS + REFRESH_SPIN_FALLBACK_GRACE_MS);
    });
    for (const btn of globalRefreshButtons) {
      assertRefreshButtonIdle(btn);
    }

    // Switch to Host Diagnostics view: background poll must not spin button or flash skeletons.
    globalHarness.emitToolResult({ structuredContent: makeEntrypointResult("global") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    const diagHeaderBtn = screen.getByRole("button", {
      name: "Refresh Host Snapshot",
    }) as HTMLButtonElement;
    assertRefreshButtonIdle(diagHeaderBtn);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(globalDiagQueue.count()).toBe(1);
    assertRefreshButtonIdle(diagHeaderBtn);
    expect(screen.queryByTestId("env-matrix-skeleton")).toBeNull();

    await act(async () => {
      globalDiagQueue.resolveAt(0, {
        content: [],
        structuredContent: makeDiagnostics("global", "synced"),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    assertRefreshButtonIdle(diagHeaderBtn);

    // Manual click on Diagnostics header Refresh button spins and stops cleanly when done.
    fireEvent.click(diagHeaderBtn);
    assertRefreshButtonSpinning(diagHeaderBtn);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(globalDiagQueue.count()).toBe(2);
    assertRefreshButtonSpinning(diagHeaderBtn);

    // Fast resolution keeps Diagnostics Refresh spinning until animation iteration finishes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
      globalDiagQueue.resolveAt(1, {
        content: [],
        structuredContent: makeDiagnostics("global", "synced"),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    assertRefreshButtonSpinning(diagHeaderBtn);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REFRESH_SPIN_CYCLE_MS - 50);
      fireEvent.animationIteration(diagHeaderBtn.querySelector("svg") as SVGSVGElement);
    });
    assertRefreshButtonIdle(diagHeaderBtn);
  });

  it("loads prefs via 4-lane scheduler, decouples D-16 capsule filtering, persists settings with rollback, and feeds log defaults without localStorage", async () => {
    const localGetSpy = vi.spyOn(Storage.prototype, "getItem");
    const localSetSpy = vi.spyOn(Storage.prototype, "setItem");

    const activeTask = makeTask({
      taskKey: "prefs:active",
      taskStepIndex: 1,
      title: "Healthy Active Task",
      commandLine: "npm run dev",
      status: "running",
    });
    const deadlockTask = makeTask({
      taskKey: "prefs:deadlock",
      taskStepIndex: 2,
      title: "Deadlocked Worker",
      commandLine: "node worker.js",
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

    let failNextUpdate = false;
    let storedPrefs: UiPrefs = normalizeUiPrefs({
      ...DEFAULT_UI_PREFS,
      defaultHealthFilter: "alerts",
      autoFollowDefault: false,
      wrapLinesDefault: false,
    });
    let maxConcurrent = 0;
    let currentInFlight = 0;

    const harness = createMockAppHarness({
      surface: "aux_pane",
      telemetrySnapshot: makeTelemetrySnapshot([activeTask, deadlockTask]),
      callServerToolImpl: async (params) => {
        currentInFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, currentInFlight);
        try {
          if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
            return {
              content: [],
              structuredContent: storedPrefs,
            };
          }
          if (params.name === MCP_TOOL_NAMES.UPDATE_PREFS) {
            if (failNextUpdate) {
              return {
                isError: true,
                content: [{ type: "text", text: "E_DISK_READ_ONLY" }],
              };
            }
            const args = params.arguments ?? {};
            if (args.resetToDefaults === true) {
              storedPrefs = normalizeUiPrefs({ ...DEFAULT_UI_PREFS });
            } else {
              const validation = validateUiPrefsPatch(storedPrefs, args);
              if (!validation.ok) {
                return {
                  isError: true,
                  content: [{ type: "text", text: validation.errors[0]?.message ?? "INVALID" }],
                };
              }
              storedPrefs = validation.value;
            }
            return {
              content: [],
              structuredContent: storedPrefs,
            };
          }
          if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
            return {
              content: [],
              structuredContent: makeTelemetrySnapshot([activeTask, deadlockTask]),
            };
          }
          if (params.name === MCP_TOOL_NAMES.READ_LOG_TAIL) {
            return {
              content: [],
              structuredContent: {
                ok: true,
                logPath: SAMPLE_LOG_PATH,
                content: "Line 1\n",
                startOffset: 0,
                endOffset: 7,
                totalBytes: 7,
                prevOffset: 0,
                hasEarlier: false,
                truncated: false,
                chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
              } satisfies LogTailResponse,
            };
          }
          return {
            content: [],
            structuredContent: makeDiagnostics("aux_pane", "synced"),
          };
        } finally {
          currentInFlight -= 1;
        }
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    // Initial load fetches LIST_TASKS + GET_PREFS within <= 4 concurrency and applies defaultHealthFilter: "alerts".
    await waitFor(() => {
      expect(screen.getByText(/Deadlocked Worker/)).toBeTruthy();
      expect(screen.queryByText(/Healthy Active Task/)).toBeNull();
    });
    expect(maxConcurrent).toBeLessThanOrEqual(4);
    expect(
      harness.callServerToolMock.mock.calls.some((c) => c[0].name === MCP_TOOL_NAMES.GET_PREFS),
    ).toBe(true);

    // D-16: Clicking "All" capsule in main view shows all tasks WITHOUT calling vitals_update_prefs.
    fireEvent.click(screen.getByRole("button", { name: /All\s*2/ }));
    expect(screen.getByText(/Healthy Active Task/)).toBeTruthy();
    expect(
      harness.callServerToolMock.mock.calls.filter(
        (c) => c[0].name === MCP_TOOL_NAMES.UPDATE_PREFS,
      ),
    ).toHaveLength(0);

    // Open LiveLogDrawer -> honors autoFollowDefault: false and wrapLinesDefault: false from UiPrefs.
    fireEvent.click(screen.getByRole("button", { name: /Deadlocked Worker/ }));
    await waitFor(() => {
      expect(screen.getByText("Line 1")).toBeTruthy();
    });
    expect(
      screen.getByRole("button", { name: "Toggle Auto-Follow" }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      screen.getByRole("button", { name: "Toggle Line Wrap" }).getAttribute("aria-pressed"),
    ).toBe("false");

    // Switch to SettingsView (mutually exclusive with Host Diagnostics and Tasks).
    const settingsBtn = screen.getByRole("button", { name: "Open Settings" });
    fireEvent.click(settingsBtn);
    expect(settingsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Preferences")).toBeTruthy();

    // Update Silence Threshold preset -> calls vitals_update_prefs and triggers telemetry refresh.
    const listCallsBeforeThreshold = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "10s" }));
    await waitFor(() => {
      expect(
        harness.callServerToolMock.mock.calls.some(
          (c) =>
            c[0].name === MCP_TOOL_NAMES.UPDATE_PREFS &&
            c[0].arguments?.silenceThresholdMs === 10_000,
        ),
      ).toBe(true);
      expect(
        harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
          .length,
      ).toBeGreaterThan(listCallsBeforeThreshold);
    });

    // Save failure -> rolls back optimistic state and renders Retry Save Preferences banner.
    failNextUpdate = true;
    const autoEscalateSwitch = screen.getByRole("switch", {
      name: /Enable Auto-Escalate to Model/,
    });
    expect(autoEscalateSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(autoEscalateSwitch);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Retry Save Preferences" })).toBeTruthy();
    });
    expect(
      screen
        .getByRole("switch", { name: /Enable Auto-Escalate to Model/ })
        .getAttribute("aria-checked"),
    ).toBe("false");

    // Retry succeeds after clearing error condition.
    failNextUpdate = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry Save Preferences" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Retry Save Preferences" })).toBeNull();
      expect(
        screen
          .getByRole("switch", { name: /Enable Auto-Escalate to Model/ })
          .getAttribute("aria-checked"),
      ).toBe("true");
    });

    // Back to Tasks restores workspace cleanly and confirms zero localStorage usage.
    fireEvent.click(screen.getByRole("button", { name: "Back to Tasks" }));
    expect(screen.getByRole("button", { name: /Deadlocked Worker/ })).toBeTruthy();
    expect(localGetSpy).not.toHaveBeenCalled();
    expect(localSetSpy).not.toHaveBeenCalled();
  });

  it("infers inline surface for vitals_get_diagnostics via toolInfo and ontoolresult (RESC-05)", async () => {
    const harness = createMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
        toolInfo: {
          tool: {
            name: MCP_TOOL_NAMES.GET_DIAGNOSTICS,
            inputSchema: { type: "object" },
          },
        },
      },
    });

    const { container } = render(<App appFactory={() => harness.app} enablePolling={false} />);

    await waitFor(() => {
      expect(container.querySelector('[data-surface="inline"]')).not.toBeNull();
    });
    expect(screen.getByText("Snapshot")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();

    // Also verify ontoolresult receiving a ModelDiagnosticsResult switches surface to inline.
    cleanup();
    const harness2 = createMockAppHarness({ surface: "aux_pane" });
    const { container: container2 } = render(
      <App appFactory={() => harness2.app} enablePolling={false} />,
    );
    await waitFor(() => {
      expect(container2.querySelector('[data-surface="aux_pane"]')).not.toBeNull();
    });

    const modelDiagPayload: ModelDiagnosticsResult = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T10:00:00.000Z",
      scope: "session",
      resolvedConversationId: "conv-1111-2222-3333",
      fallbackToGlobal: false,
      probeMode: "win32_cim",
      conversationServiceMode: "ls_and_fs",
      truncated: false,
      healthCounts: {
        ACTIVE: 1,
        SILENT_COMPUTING: 0,
        NEEDS_APPROVAL: 0,
        SUSPECTED_DEADLOCK: 0,
        ZOMBIE_STALE: 0,
        DONE: 0,
        FAILED: 0,
      },
      wakeupNeededCount: 0,
      alertTaskCount: 0,
      totalTaskCount: 1,
      lineage: [],
      tasks: [],
      suggestedNextActions: [],
    };
    harness2.emitToolResult({ structuredContent: modelDiagPayload });
    await waitFor(() => {
      expect(container2.querySelector('[data-surface="inline"]')).not.toBeNull();
    });
  });

  it("wires Phase 6 Open Raw Log (-32601 fallback), Wakeup sendMessage ContentBlock[], and Kill Tree via App bridge", async () => {
    const deadlockTask = makeTask({
      taskKey: "rescue/task-9",
      taskStepIndex: 9,
      title: "Frozen Dev Server",
      status: "silent",
      logFileUri:
        "file:///C:/Users/Alice%20Smith/.gemini/antigravity/brain/conv-1111/tasks/task-1.log",
      health: {
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupNeeded: true,
        wakeupReason: "deadlock_detected",
        probeMode: "win32_cim",
        probeConfidence: "high",
        processTree: {
          rootPid: 22001,
          rootName: "node.exe",
          rootCreationDateIso: "2026-11-28T10:00:00.000Z",
          descendantPids: [],
          orphanPids: [22002],
          pidCreationDates: {
            "22001": "2026-11-28T10:00:00.000Z",
            "22002": "2026-11-28T10:00:01.000Z",
          },
          totalProcessCount: 2,
          hasOrphanGrandchild: true,
        },
        listeningPorts: [],
        consecutiveZeroGrowth: 2,
        evaluatedAt: "2026-11-28T10:02:00.000Z",
      },
    });

    const killResponse: RescueKillTreeResult = {
      ok: true,
      status: "killed",
      taskKey: "rescue/task-9",
      conversationId: deadlockTask.conversationId,
      platform: "win32",
      summary: "Process tree terminated.",
      pidResults: [
        { pid: 22001, status: "killed", exitCode: 0 },
        { pid: 22002, status: "already_exited", exitCode: 128 },
      ],
      auditLogged: true,
      executedAt: "2026-11-28T10:03:00.000Z",
    };

    const hostBoundDeadlockSnapshot: TelemetrySnapshot = {
      ...makeTelemetrySnapshot([deadlockTask]),
      focusSource: "host",
      focusedConversationId: deadlockTask.conversationId,
      focusedSessionIds: [deadlockTask.conversationId],
    };

    const harness = createMockAppHarness({
      surface: "aux_pane",
      telemetrySnapshot: hostBoundDeadlockSnapshot,
      requestImpl: async () => {
        const err = new Error("Method not found") as Error & { code: number };
        err.code = -32601;
        throw err;
      },
      callServerToolImpl: async (params) => {
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return {
            content: [],
            structuredContent: hostBoundDeadlockSnapshot,
          };
        }
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return {
            content: [],
            structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
          };
        }
        if (params.name === MCP_TOOL_NAMES.READ_LOG_TAIL) {
          return {
            content: [],
            structuredContent: {
              ok: true,
              logPath: SAMPLE_LOG_PATH,
              content: "fallback drawer log line\n",
              startOffset: 0,
              endOffset: 25,
              totalBytes: 25,
              prevOffset: 0,
              hasEarlier: false,
              truncated: false,
              chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
            } satisfies LogTailResponse,
          };
        }
        if (params.name === MCP_TOOL_NAMES.RESCUE_KILL_TREE) {
          return {
            content: [],
            structuredContent: killResponse,
          };
        }
        return {
          content: [],
          structuredContent: makeDiagnostics("aux_pane", "synced"),
        };
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText(/Frozen Dev Server/)).toBeTruthy();
    });

    // 1) Open Raw Log hits -32601 -> falls back seamlessly to LiveLogDrawer and memorizes unsupported.
    fireEvent.click(screen.getByRole("button", { name: "Open Raw Log" }));
    await waitFor(() => {
      expect(screen.getByText("fallback drawer log line")).toBeTruthy();
    });
    expect(harness.requestMock).toHaveBeenCalledTimes(1);
    expect(harness.requestMock.mock.calls[0][0]).toEqual({
      method: "com.google.antigravity/toggle-aux-pane",
      params: {
        tabType: "fileView",
        uri: deadlockTask.logFileUri,
      },
    });

    // Closing and clicking Open Raw Log again must NOT call toggle-aux-pane RPC again.
    fireEvent.click(screen.getByRole("button", { name: "Close Log Drawer" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Raw Log" }));
    await waitFor(() => {
      expect(screen.getByText("fallback drawer log line")).toBeTruthy();
    });
    expect(harness.requestMock).toHaveBeenCalledTimes(1);

    // 2) Wakeup Session calls app.sendMessage with ContentBlock[] array.
    fireEvent.click(screen.getByRole("button", { name: "Wakeup Session" }));
    await waitFor(() => {
      expect(harness.sendMessageMock).toHaveBeenCalledTimes(1);
    });
    const sentArg = harness.sendMessageMock.mock.calls[0][0] as {
      role: string;
      content: Array<{ type: string; text: string }>;
    };
    expect(sentArg.role).toBe("user");
    expect(Array.isArray(sentArg.content)).toBe(true);
    expect(sentArg.content[0]?.type).toBe("text");
    expect(sentArg.content[0]?.text).toContain("SUSPECTED_DEADLOCK");

    // 3) Terminate Process Tree -> Confirm Kill Tree invokes vitals_rescue_kill_tree and refreshes snapshot.
    const listCountBeforeKill = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Terminate Process Tree" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm Kill Tree" }));

    await waitFor(() => {
      expect(
        harness.callServerToolMock.mock.calls.some(
          (c) => c[0].name === MCP_TOOL_NAMES.RESCUE_KILL_TREE,
        ),
      ).toBe(true);
      expect(
        harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
          .length,
      ).toBeGreaterThan(listCountBeforeKill);
    });
    expect(screen.getByTestId("kill-receipt-bar").textContent).toContain(
      "Process tree cleared (1 terminated, 1 already exited).",
    );
  });

  it("allows pinning a different session while host-bound and restores host mode when returning to hostBoundId", async () => {
    const hostBoundId = "conv-host-aaaa";
    const otherId = "conv-other-bbbb";

    const hostSnapshot: TelemetrySnapshot = {
      ...makeTelemetrySnapshot([
        makeTask({
          taskKey: `${hostBoundId}/task-1`,
          conversationId: hostBoundId,
          title: "Host Session Task",
        }),
      ]),
      focusSource: "host",
      focusedConversationId: hostBoundId,
      focusedSessionIds: [hostBoundId],
    };

    const pinnedSnapshot: TelemetrySnapshot = {
      ...makeTelemetrySnapshot([
        makeTask({
          taskKey: `${otherId}/task-2`,
          conversationId: otherId,
          title: "Other Pinned Task",
        }),
      ]),
      focusSource: "pinned",
      focusedConversationId: otherId,
      focusedSessionIds: [otherId],
    };

    const harness = createMockAppHarness({
      surface: "aux_pane",
      callServerToolImpl: async (params) => {
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return {
            content: [],
            structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
          };
        }
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          const requestedId = params.arguments?.conversationId;
          const requestedMode = params.arguments?.focusMode;
          const snapshot =
            requestedId === otherId && requestedMode === "pinned" ? pinnedSnapshot : hostSnapshot;
          return {
            content: [],
            structuredContent: snapshot,
          };
        }
        return {
          content: [],
          structuredContent: makeDiagnostics("aux_pane", "synced"),
        };
      },
    });

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => harness.app,
        initialSurface: "aux_pane",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(result.current.telemetry?.focusSource).toBe("host");
      expect(result.current.telemetry?.focusedConversationId).toBe(hostBoundId);
    });

    act(() => {
      result.current.setPinnedConversationId(otherId);
    });

    await waitFor(() => {
      const listCalls = harness.callServerToolMock.mock.calls.filter(
        (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
      );
      const lastCallArgs = listCalls[listCalls.length - 1]?.[0].arguments;
      expect(lastCallArgs).toEqual({
        surface: "aux_pane",
        conversationId: otherId,
        focusMode: "pinned",
      });
      expect(result.current.telemetry?.focusSource).toBe("pinned");
      expect(result.current.telemetry?.focusedConversationId).toBe(otherId);
      expect(result.current.pinnedConversationId).toBe(otherId);
    });

    act(() => {
      result.current.setPinnedConversationId(hostBoundId);
    });

    await waitFor(() => {
      const listCalls = harness.callServerToolMock.mock.calls.filter(
        (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
      );
      const lastCallArgs = listCalls[listCalls.length - 1]?.[0].arguments;
      expect(lastCallArgs).toEqual({
        surface: "aux_pane",
        conversationId: hostBoundId,
        focusMode: "host",
      });
      expect(result.current.pinnedConversationId).toBe("");
      expect(result.current.telemetry?.focusSource).toBe("host");
      expect(result.current.telemetry?.focusedConversationId).toBe(hostBoundId);
    });
  });

  it("syncs hostContext.locale = zh-CN across aux_pane, global, and inline surfaces", async () => {
    for (const [surface, expectedBadge] of [
      ["aux_pane", "会话"],
      ["global", "全局"],
      ["inline", "快照"],
    ] as const) {
      const harness = createMockAppHarness({
        surface,
        hostContext: {
          theme: "dark",
          displayMode: surface === "global" ? "fullscreen" : "inline",
          platform: "desktop",
          locale: "zh-CN",
          containerDimensions:
            surface === "inline" ? { maxHeight: INLINE_MAX_HEIGHT_PX } : undefined,
        },
      });

      render(<App appFactory={() => harness.app} initialSurface={surface} enablePolling={false} />);

      await waitFor(() => {
        expect(screen.getByText(expectedBadge)).toBeTruthy();
        expect(screen.getByRole("button", { name: "刷新遥测" })).toBeTruthy();
      });

      expect(document.documentElement.lang).toBe("zh-CN");
      expect(screen.getByRole("button", { name: "切换宿主诊断" })).toBeTruthy();
      if (surface !== "inline") {
        expect(screen.getByRole("button", { name: "打开设置" })).toBeTruthy();
      }
      cleanup();
    }
  });

  it("persists SettingsView language switch via vitals_update_prefs without redundant telemetry poll and preserves locale on partial onhostcontextchanged", async () => {
    const harness = createMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "en-US",
        containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText("Session")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
    });
    expect(document.documentElement.lang).toBe("en");

    // Partial hostContext update changing only theme preserves existing locale ("en-US").
    harness.emitHostContextChanged({ theme: "light" });
    expect(document.documentElement.lang).toBe("en");

    // Open Settings and switch to 简体中文 -> calls vitals_update_prefs({ locale: "zh-CN" }) without redundant LIST_TASKS.
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Language" })).toBeTruthy();
    });

    const listCallsBeforeLocaleSwitch = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;

    fireEvent.click(screen.getByRole("button", { name: "简体中文" }));

    await waitFor(() => {
      expect(screen.getByText("会话")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "偏好设置" })).toBeTruthy();
      expect(document.documentElement.lang).toBe("zh-CN");
    });

    expect(
      harness.callServerToolMock.mock.calls.some(
        (c) => c[0].name === MCP_TOOL_NAMES.UPDATE_PREFS && c[0].arguments?.locale === "zh-CN",
      ),
    ).toBe(true);
    expect(
      harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
        .length,
    ).toBe(listCallsBeforeLocaleSwitch);

    // Partial hostContext update changing only theme preserves explicit locale ("zh-CN").
    harness.emitHostContextChanged({ theme: "dark" });
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByText("会话")).toBeTruthy();
  });

  it("wires App -> HostDiagnosticsView -> ContextPillSelfTestCard to mockApp.updateModelContext across aux_pane, inline, and global", async () => {
    // 1. aux_pane end-to-end: Attach (2 KB), Replace (6 KB), Clear
    const auxHarness = createMockAppHarness({ surface: "aux_pane" });
    render(
      <App appFactory={() => auxHarness.app} initialSurface="aux_pane" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Session")).toBeTruthy();
    });

    auxHarness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    expect(screen.getByText("Context Pill Self-Test")).toBeTruthy();
    expect(auxHarness.updateModelContextMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Test Attach (2 KB)" }));
    await waitFor(() => {
      expect(auxHarness.updateModelContextMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText("PASS")).toBeTruthy();
    });
    const firstArg = auxHarness.updateModelContextMock.mock.calls[0]?.[0] as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(firstArg.content).toHaveLength(1);
    expect(firstArg.content[0]?.type).toBe("text");
    expect(
      new TextEncoder().encode(firstArg.content[0]?.text ?? "").byteLength,
    ).toBeLessThanOrEqual(2_048);

    fireEvent.click(screen.getByRole("button", { name: "Test Replace (6 KB)" }));
    await waitFor(() => {
      expect(auxHarness.updateModelContextMock).toHaveBeenCalledTimes(2);
    });
    const secondArg = auxHarness.updateModelContextMock.mock.calls[1]?.[0] as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(secondArg.content).toHaveLength(1);
    expect(new TextEncoder().encode(secondArg.content[0]?.text ?? "").byteLength).toBeGreaterThan(
      2_048,
    );
    expect(
      new TextEncoder().encode(secondArg.content[0]?.text ?? "").byteLength,
    ).toBeLessThanOrEqual(6_144);

    fireEvent.click(screen.getByRole("button", { name: "Test Clear" }));
    await waitFor(() => {
      expect(auxHarness.updateModelContextMock).toHaveBeenCalledTimes(3);
    });
    expect(auxHarness.updateModelContextMock).toHaveBeenNthCalledWith(3, { content: [] });
    cleanup();

    // 2. inline surface: strictly 3 tabs, mounts ContextPillSelfTestCard inside 4-Lane Test tab
    const inlineHarness = createMockAppHarness({ surface: "inline" });
    render(
      <App appFactory={() => inlineHarness.app} initialSurface="inline" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Snapshot")).toBeTruthy();
    });
    inlineHarness.emitToolResult({ structuredContent: makeEntrypointResult("inline") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Env & Caps",
      "Theme Tokens",
      "4-Lane Test",
    ]);
    fireEvent.click(screen.getByRole("tab", { name: "4-Lane Test" }));
    fireEvent.click(screen.getByRole("button", { name: "Test Attach (2 KB)" }));
    await waitFor(() => {
      expect(inlineHarness.updateModelContextMock).toHaveBeenCalledTimes(1);
    });
    cleanup();

    // 3. global surface: all 3 buttons disabled
    const globalHarness = createMockAppHarness({ surface: "global" });
    render(
      <App appFactory={() => globalHarness.app} initialSurface="global" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("Global")).toBeTruthy();
    });
    globalHarness.emitToolResult({ structuredContent: makeEntrypointResult("global") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));

    expect(
      (screen.getByRole("button", { name: "Test Attach (2 KB)" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Test Replace (6 KB)" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: "Test Clear" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(globalHarness.updateModelContextMock).not.toHaveBeenCalled();
  });

  it("preserves attachedContext across Tasks <-> Settings and resets stale pill after Diagnostics self-test replace/clear (WR-02)", async () => {
    const task = makeTask();
    const hostSnapshot: TelemetrySnapshot = {
      ...makeTelemetrySnapshot([task]),
      focusSource: "host",
      focusedConversationId: task.conversationId,
      focusedSessionIds: [task.conversationId],
    };
    const harness = createMockAppHarness({
      surface: "aux_pane",
      telemetrySnapshot: hostSnapshot,
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Attach Context" }));
    });
    expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
      "Attached: Run Vitest UI Suite",
    );

    // Tasks -> Settings -> Tasks preserves AttachedContextPillBar.
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Back to Tasks" })).toBeTruthy();
    });
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Back to Tasks" }));
    await waitFor(() => {
      expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
        "Attached: Run Vitest UI Suite",
      );
    });

    // Tasks -> Diagnostics (Test Clear) -> Tasks resets the stale pill bar.
    harness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));
    fireEvent.click(screen.getByRole("button", { name: "Test Clear" }));
    await waitFor(() => {
      expect(screen.getByText("PASS")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));
    await waitFor(() => {
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();

    // Re-attach -> Diagnostics (Test Attach 2 KB) -> Tasks also resets the stale pill bar.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Attach Context" }));
    });
    expect(screen.getByTestId("attached-context-pill-bar")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));
    fireEvent.click(screen.getByRole("button", { name: "Test Attach (2 KB)" }));
    await waitFor(() => {
      expect(screen.getByText("PASS")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));
    await waitFor(() => {
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();
  });

  it("schedules getAnalytics on Lane D with dedupKey + sequence guard, clearAnalytics on Lane C, and pauses 2.5s LIST_TASKS polling in insights view", async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });

    const pendingAnalytics: Array<{
      timeWindow: AnalyticsTimeWindow;
      resolve: (value: unknown) => void;
    }> = [];

    const makeAnalyticsPayload = (
      timeWindow: AnalyticsTimeWindow,
      totalTasks: number,
    ): AnalyticsQueryResult => ({
      schemaVersion: 1,
      generatedAt: "2026-12-03T05:10:00.000Z",
      timeWindow,
      scope: "all",
      kpi: {
        totalTasks,
        terminalTasks: totalTasks,
        doneCount: totalTasks,
        failedCount: 0,
        successRate: totalTasks > 0 ? 1 : null,
        deadlockOrZombieCount: 0,
        deadlockOrZombieRate: totalTasks > 0 ? 0 : null,
        avgQuietDurationMs: totalTasks > 0 ? 1_000 : null,
        governanceBlocksTotal: 0,
        denyCount: 0,
        overwriteCount: 0,
        warnCount: 0,
        rescueCount: 0,
        rescueSuccessCount: 0,
      },
      rootCauseDistribution: [],
      topHangPatterns: [],
      totalLedgerEntries: totalTasks,
    });

    const harness = createMockAppHarness({
      surface: "aux_pane",
      callServerToolImpl: (params) => {
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return Promise.resolve({
            content: [],
            structuredContent: makeTelemetrySnapshot(),
          });
        }
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return Promise.resolve({
            content: [],
            structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
          });
        }
        if (params.name === MCP_TOOL_NAMES.GET_ANALYTICS) {
          const timeWindow =
            (params.arguments?.timeWindow as AnalyticsTimeWindow | undefined) ?? "7d";
          return new Promise((resolve) => {
            pendingAnalytics.push({ timeWindow, resolve });
          });
        }
        if (params.name === MCP_TOOL_NAMES.CLEAR_ANALYTICS) {
          return Promise.resolve({
            content: [],
            structuredContent: {
              ok: true,
              clearedAt: "2026-12-03T05:20:00.000Z",
              clearedTaskRecords: 12,
              clearedGovernanceRecords: 3,
              auditLogPreserved: true,
            } satisfies AnalyticsClearResult,
          });
        }
        return Promise.resolve({
          content: [],
          structuredContent: makeDiagnostics("aux_pane", "synced"),
        });
      },
    });

    const { result, rerender } = renderHook(
      ({ activeView }: { activeView: "tasks" | "insights" }) =>
        useMcpApp({
          appFactory: () => harness.app,
          initialSurface: "aux_pane",
          enablePolling: true,
          activeView,
        }),
      { initialProps: { activeView: "insights" as "tasks" | "insights" } },
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const listCallsAtInsightsStart = harness.callServerToolMock.mock.calls.filter(
      (c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS,
    ).length;

    // 2.5s polling must remain paused while activeView === "insights".
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500);
    });
    expect(
      harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
        .length,
    ).toBe(listCallsAtInsightsStart);

    // Switching back to tasks resumes 2.5s polling.
    rerender({ activeView: "tasks" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    expect(
      harness.callServerToolMock.mock.calls.filter((c) => c[0].name === MCP_TOOL_NAMES.LIST_TASKS)
        .length,
    ).toBeGreaterThan(listCallsAtInsightsStart);

    // Single-flight dedupKey deduplicates identical in-flight getAnalytics calls on Lane D.
    let pDup1!: Promise<AnalyticsQueryResult | null>;
    let pDup2!: Promise<AnalyticsQueryResult | null>;
    let pNewer!: Promise<AnalyticsQueryResult | null>;
    await act(async () => {
      pDup1 = result.current.getAnalytics({ timeWindow: "7d", scope: "all" });
      pDup2 = result.current.getAnalytics({ timeWindow: "7d", scope: "all" });
      await Promise.resolve();
    });
    expect(pendingAnalytics).toHaveLength(1);
    expect(result.current.schedulerMetrics.totalDeduped).toBeGreaterThanOrEqual(1);

    // Rapid switch to 30d while 7d is still in flight; resolve 30d first, then stale 7d.
    await act(async () => {
      pNewer = result.current.getAnalytics({ timeWindow: "30d", scope: "all" });
      await Promise.resolve();
    });
    expect(pendingAnalytics).toHaveLength(2);

    await act(async () => {
      pendingAnalytics[1]?.resolve({
        content: [],
        structuredContent: makeAnalyticsPayload("30d", 42),
      });
      await pNewer;
    });
    expect(result.current.analytics?.timeWindow).toBe("30d");
    expect(result.current.analytics?.kpi.totalTasks).toBe(42);

    // Resolving stale 7d afterwards MUST NOT overwrite newer 30d result.
    await act(async () => {
      pendingAnalytics[0]?.resolve({
        content: [],
        structuredContent: makeAnalyticsPayload("7d", 7),
      });
      await Promise.all([pDup1, pDup2]);
    });
    expect(result.current.analytics?.timeWindow).toBe("30d");
    expect(result.current.analytics?.kpi.totalTasks).toBe(42);

    // clearAnalytics executes on Lane C and resets analytics immediately.
    const clearOutcome = await act(async () => result.current.clearAnalytics());
    expect(clearOutcome?.ok).toBe(true);
    expect(clearOutcome?.auditLogPreserved).toBe(true);
    expect(result.current.analytics?.totalLedgerEntries).toBe(0);
    expect(result.current.analytics?.clearedAt).toBe("2026-12-03T05:20:00.000Z");
    expect(
      result.current.schedulerMetrics.lanes.find((l) => l.laneId === "C")?.completedCount,
    ).toBe(1);
    expect(
      result.current.schedulerMetrics.lanes.find((l) => l.laneId === "D")?.completedCount,
    ).toBeGreaterThanOrEqual(2);
    expect(result.current.schedulerMetrics.totalDeduped).toBeGreaterThanOrEqual(1);
  });

  it("isolates post-clear getAnalytics dedupKey and resets analyticsLoading/analyticsRefreshing on clearAnalytics (WR-04)", async () => {
    const pendingAnalytics: Array<{ resolve: (value: unknown) => void }> = [];

    const makeAnalyticsPayload = (totalTasks: number): AnalyticsQueryResult => ({
      schemaVersion: 1,
      generatedAt: "2026-12-03T06:00:00.000Z",
      timeWindow: "7d",
      scope: "all",
      kpi: {
        totalTasks,
        terminalTasks: totalTasks,
        doneCount: totalTasks,
        failedCount: 0,
        successRate: totalTasks > 0 ? 1 : null,
        deadlockOrZombieCount: 0,
        deadlockOrZombieRate: totalTasks > 0 ? 0 : null,
        avgQuietDurationMs: totalTasks > 0 ? 500 : null,
        governanceBlocksTotal: 0,
        denyCount: 0,
        overwriteCount: 0,
        warnCount: 0,
        rescueCount: 0,
        rescueSuccessCount: 0,
      },
      rootCauseDistribution: [],
      topHangPatterns: [],
      totalLedgerEntries: totalTasks,
    });

    const harness = createMockAppHarness({
      surface: "aux_pane",
      callServerToolImpl: (params) => {
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return Promise.resolve({
            content: [],
            structuredContent: makeTelemetrySnapshot(),
          });
        }
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return Promise.resolve({
            content: [],
            structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
          });
        }
        if (params.name === MCP_TOOL_NAMES.GET_ANALYTICS) {
          return new Promise((resolve) => {
            pendingAnalytics.push({ resolve });
          });
        }
        if (params.name === MCP_TOOL_NAMES.CLEAR_ANALYTICS) {
          return Promise.resolve({
            content: [],
            structuredContent: {
              ok: true,
              clearedAt: "2026-12-03T06:00:05.000Z",
              clearedTaskRecords: 5,
              clearedGovernanceRecords: 1,
              auditLogPreserved: true,
            } satisfies AnalyticsClearResult,
          });
        }
        return Promise.resolve({
          content: [],
          structuredContent: makeDiagnostics("aux_pane", "synced"),
        });
      },
    });

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => harness.app,
        initialSurface: "aux_pane",
        enablePolling: false,
        activeView: "insights",
      }),
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Start pre-clear manual getAnalytics and keep it in flight.
    let preClearPromise!: Promise<AnalyticsQueryResult | null>;
    await act(async () => {
      preClearPromise = result.current.getAnalytics({
        timeWindow: "7d",
        scope: "all",
        manual: true,
      });
      await Promise.resolve();
    });
    expect(pendingAnalytics).toHaveLength(1);
    expect(result.current.analyticsLoading).toBe(true);
    expect(result.current.analyticsRefreshing).toBe(true);

    // 2. Trigger clearAnalytics while pre-clear getAnalytics is still in flight.
    await act(async () => {
      await result.current.clearAnalytics();
    });
    expect(result.current.analyticsLoading).toBe(false);
    expect(result.current.analyticsRefreshing).toBe(false);

    // 3. Re-query identical timeWindow/scope while pre-clear request is still unresolved:
    //    must NOT coalesce onto pre-clear Promise (clear epoch changed dedupKey).
    let postClearPromise!: Promise<AnalyticsQueryResult | null>;
    await act(async () => {
      postClearPromise = result.current.getAnalytics({ timeWindow: "7d", scope: "all" });
      await Promise.resolve();
    });
    expect(pendingAnalytics).toHaveLength(2);

    // 4. Resolve post-clear with 0 tasks, then resolve stale pre-clear with 99 tasks.
    await act(async () => {
      pendingAnalytics[1]?.resolve({
        content: [],
        structuredContent: makeAnalyticsPayload(0),
      });
      await postClearPromise;
    });
    expect(result.current.analytics?.kpi.totalTasks).toBe(0);

    await act(async () => {
      pendingAnalytics[0]?.resolve({
        content: [],
        structuredContent: makeAnalyticsPayload(99),
      });
      await preClearPromise;
    });
    expect(result.current.analytics?.kpi.totalTasks).toBe(0);
    expect(result.current.analyticsLoading).toBe(false);
    expect(result.current.analyticsRefreshing).toBe(false);
  });

  it("toggles App between Tasks, Insights, Settings, and Diagnostics across surfaces while preserving attachedContext", async () => {
    const task = makeTask();
    const hostSnapshot: TelemetrySnapshot = {
      ...makeTelemetrySnapshot([task]),
      focusSource: "host",
      focusedConversationId: task.conversationId,
      focusedSessionIds: [task.conversationId],
    };

    const auxHarness = createMockAppHarness({
      surface: "aux_pane",
      telemetrySnapshot: hostSnapshot,
    });

    render(
      <App appFactory={() => auxHarness.app} initialSurface="aux_pane" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Run Vitest UI Suite/)).toBeTruthy();
    });

    // Attach context pill before switching to Insights
    fireEvent.click(screen.getByRole("button", { name: "Attach Context" }));
    await waitFor(() => {
      expect(screen.getByTestId("attached-context-pill-bar")).toBeTruthy();
    });

    // Toggle to Insights via SurfaceHeader button
    const insightsBtn = screen.getByRole("button", { name: "Toggle Insights" });
    fireEvent.click(insightsBtn);

    await waitFor(() => {
      expect(screen.getByText("Reliability Insights")).toBeTruthy();
    });
    expect(insightsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Refresh Insights" })).toBeTruthy();
    expect(screen.queryByTestId("attached-context-pill-bar")).toBeNull();

    // Switch back to Tasks -> attachedContext pill is preserved intact
    fireEvent.click(insightsBtn);
    await waitFor(() => {
      expect(screen.getByTestId("attached-context-pill-bar").textContent).toContain(
        "Attached: Run Vitest UI Suite",
      );
    });

    cleanup();

    // inline surface exposes Toggle Insights while hiding Clear History and Settings
    const inlineHarness = createMockAppHarness({ surface: "inline" });
    render(
      <App appFactory={() => inlineHarness.app} initialSurface="inline" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Snapshot")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Insights" }));
    await waitFor(() => {
      expect(screen.getByText("Reliability Insights")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Clear History" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
  });

  it("integrates RulesView in App.tsx: toggles Rules, wires Insights -> Draft Rule -> Test Draft, and enforces inline fallback + existing view contracts", async () => {
    const mockPatternSample = "pip install requests";
    const mockAnalyticsWithPattern: AnalyticsQueryResult = {
      schemaVersion: 1,
      generatedAt: "2026-12-03T06:00:00.000Z",
      timeWindow: "7d",
      scope: "current",
      resolvedConversationId: "conv-1111-2222-3333",
      kpi: {
        totalTasks: 5,
        terminalTasks: 5,
        doneCount: 4,
        failedCount: 1,
        successRate: 0.8,
        deadlockOrZombieCount: 1,
        deadlockOrZombieRate: 0.2,
        avgQuietDurationMs: 12_000,
        governanceBlocksTotal: 2,
        denyCount: 1,
        overwriteCount: 1,
        warnCount: 1,
        rescueCount: 1,
        rescueSuccessCount: 1,
      },
      rootCauseDistribution: [{ rootCause: "STDIN_BLOCKED", count: 1, percentage: 100 }],
      topHangPatterns: [
        {
          fingerprint: "pip install <ARG>",
          executable: "pip",
          sampleCommandRedacted: mockPatternSample,
          dominantRootCause: "STDIN_BLOCKED",
          matchedRuleIds: ["local-custom/pip-warn"],
          warnCount: 1,
          warnRuleIds: ["local-custom/pip-warn"],
          totalHits: 3,
          deadlockCount: 1,
          zombieCount: 0,
          blockCount: 1,
          rescueCount: 0,
          lastSeenAt: "2026-12-03T05:55:00.000Z",
        },
      ],
      totalLedgerEntries: 7,
    };

    const mockRulesSnapshot = {
      builtinRules: BUILTIN_HYGIENE_RULES,
      packs: [],
      activeRuleCount: 0,
      totalCustomRuleCount: 0,
      conflicts: [],
      governanceStrictPreToolUse: true,
      limits: {
        maxPacks: MAX_RULE_PACKS,
        maxTotalRules: MAX_TOTAL_CUSTOM_RULES,
        maxRulesPerPack: MAX_RULES_PER_PACK,
        maxPatternChars: MAX_RULE_PATTERN_CHARS,
        maxExemptions: MAX_RULE_EXEMPTIONS,
        maxExemptionPatternChars: MAX_EXEMPTION_PATTERN_CHARS,
        maxMessageChars: MAX_RULE_MESSAGE_CHARS,
      },
    };

    const auxHarness = createMockAppHarness({
      surface: "aux_pane",
      callServerToolImpl: async (params) => {
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return { content: [], structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }) };
        }
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return { content: [], structuredContent: makeTelemetrySnapshot() };
        }
        if (params.name === MCP_TOOL_NAMES.GET_ANALYTICS) {
          return { content: [], structuredContent: mockAnalyticsWithPattern };
        }
        if (params.name === MCP_TOOL_NAMES.LIST_RULES) {
          return { content: [], structuredContent: mockRulesSnapshot };
        }
        if (params.name === MCP_TOOL_NAMES.TEST_RULES) {
          const dryRun = evaluateHygieneRulesDryRun({
            command: String(params.arguments?.command ?? ""),
            packs: mockRulesSnapshot.packs,
            strictMode:
              typeof params.arguments?.strictMode === "boolean"
                ? params.arguments.strictMode
                : true,
            draftRule: params.arguments?.draftRule as never,
          });
          return {
            content: [],
            structuredContent: { ok: true, ...dryRun },
          };
        }
        return { content: [], structuredContent: makeDiagnostics("aux_pane", "synced") };
      },
    });

    render(
      <App appFactory={() => auxHarness.app} initialSurface="aux_pane" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Toggle Insights" })).not.toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Toggle Rules" })).not.toBeNull();

    // 1) InsightsView -> expand top pattern -> click "Draft Rule" -> opens RulesView Author tab prefilled
    fireEvent.click(screen.getByRole("button", { name: "Toggle Insights" }));
    await waitFor(() => {
      expect(screen.getByText("pip install <ARG>")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /pip install <ARG>/ }));
    fireEvent.click(screen.getByRole("button", { name: "Draft Rule" }));

    await waitFor(() => {
      expect(screen.getByText("Hygiene Rule Packs")).toBeTruthy();
    });
    expect(screen.getByRole("tab", { name: "Import & Draft" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect((screen.getByLabelText("Severity") as HTMLSelectElement).value).toBe("warn");
    expect((screen.getByLabelText("Pattern") as HTMLInputElement).value).toBe("pip install");

    // 2) Clicking "Test Draft" immediately switches to Dry-Run Tester and simulates with draftRule
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Test Draft" }));
    });
    await waitFor(() => {
      expect(
        auxHarness.callServerToolMock.mock.calls.some(
          (c) =>
            c[0].name === MCP_TOOL_NAMES.TEST_RULES &&
            c[0].arguments?.command === mockPatternSample &&
            Boolean(c[0].arguments?.draftRule),
        ),
      ).toBe(true);
    });
    expect(screen.getByRole("tab", { name: "Dry-Run Tester" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(
      (screen.getByLabelText("PowerShell Command to Simulate") as HTMLTextAreaElement).value,
    ).toBe(mockPatternSample);
    expect(screen.getByText(/Winning Rule: local-custom\/draft-pip-/)).toBeTruthy();

    // 3) SettingsView retains strictly 5 role="switch" controls
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getAllByRole("switch")).toHaveLength(5);
    });
    cleanup();

    // 4) inline surface hides Toggle Rules and Draft Rule, and keeps HostDiagnosticsView at 3 tabs
    const inlineHarness = createMockAppHarness({
      surface: "inline",
      callServerToolImpl: async (params) => {
        if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
          return { content: [], structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS }) };
        }
        if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
          return { content: [], structuredContent: makeTelemetrySnapshot() };
        }
        if (params.name === MCP_TOOL_NAMES.GET_ANALYTICS) {
          return { content: [], structuredContent: mockAnalyticsWithPattern };
        }
        return { content: [], structuredContent: makeDiagnostics("inline", "synced") };
      },
    });
    render(
      <App appFactory={() => inlineHarness.app} initialSurface="inline" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Snapshot")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Toggle Rules" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Toggle Insights" }));
    await waitFor(() => {
      expect(screen.getByText("pip install <ARG>")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /pip install <ARG>/ }));
    expect(screen.queryByRole("button", { name: "Draft Rule" })).toBeNull();

    inlineHarness.emitToolResult({ structuredContent: makeEntrypointResult("inline") });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Host Diagnostics" }));
    expect(screen.getAllByRole("tab")).toHaveLength(3);
  });
});
