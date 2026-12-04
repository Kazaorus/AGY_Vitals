import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  App as McpApp,
  McpUiHostCapabilities,
  McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UI_PREFS,
  type HostCapabilitiesSnapshot,
  MCP_TOOL_NAMES,
  normalizeUiPrefs,
  type SurfaceType,
  type UiPrefs,
} from "../../src/shared";
import {
  canDirectAttachContext,
  canDirectWakeupTask,
  resolveSurfaceCapabilities,
} from "../../src/ui/bridge/capabilities";
import { useMcpApp } from "../../src/ui/bridge/use-mcp-app";

const ALL_ENABLED_CAPS: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: true,
  updateModelContext: true,
  openLinks: true,
  toggleAuxPane: "available",
};

describe("resolveSurfaceCapabilities (D-08 & D-13)", () => {
  it("forces all conversation-bound capabilities to false on the global surface", () => {
    const resolved = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "global");

    expect(resolved).toEqual({
      canCallServerTools: true,
      canSendMessage: false,
      canUpdateModelContext: false,
      canToggleAuxPane: false,
      canOpenLinks: true,
      isGlobalSurface: true,
      supportsSettings: true,
    });
  });

  it("passes through aux_pane and inline capabilities while gating Settings on inline", () => {
    const auxResolved = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "aux_pane");
    expect(auxResolved).toEqual({
      canCallServerTools: true,
      canSendMessage: true,
      canUpdateModelContext: true,
      canToggleAuxPane: true,
      canOpenLinks: true,
      isGlobalSurface: false,
      supportsSettings: true,
    });

    const inlineResolved = resolveSurfaceCapabilities(
      {
        ...ALL_ENABLED_CAPS,
        message: false,
        toggleAuxPane: "unprobed",
      },
      "inline",
    );
    expect(inlineResolved).toEqual({
      canCallServerTools: true,
      canSendMessage: false,
      canUpdateModelContext: true,
      canToggleAuxPane: true,
      canOpenLinks: true,
      isGlobalSurface: false,
      supportsSettings: false,
    });

    const disabledAuxToggle = resolveSurfaceCapabilities(
      {
        ...ALL_ENABLED_CAPS,
        toggleAuxPane: "unavailable_global",
      },
      "aux_pane",
    );
    expect(disabledAuxToggle.canToggleAuxPane).toBe(false);
  });
});

describe("canDirectWakeupTask (cross-session wakeup guardrail)", () => {
  const auxCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "aux_pane");
  const globalCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "global");
  const hostSessions = new Set(["conv-host-root", "conv-host-child"]);

  it("returns true only when surfaceCaps.canSendMessage, focusSource==='host', and task is inside hostBoundSessionIds", () => {
    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-host-root",
      }),
    ).toBe(true);

    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-host-child",
      }),
    ).toBe(true);
  });

  it("returns false for foreign sessions, non-host focus sources, missing binding, or global surface", () => {
    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-other-session",
      }),
    ).toBe(false);

    for (const focusSource of ["hook", "pinned", "activity", undefined] as const) {
      expect(
        canDirectWakeupTask({
          surfaceCaps: auxCaps,
          focusSource,
          hostBoundSessionIds: hostSessions,
          taskConversationId: "conv-host-root",
        }),
      ).toBe(false);
    }

    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: new Set<string>(),
        taskConversationId: "conv-host-root",
      }),
    ).toBe(false);

    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: null,
        taskConversationId: "conv-host-root",
      }),
    ).toBe(false);

    expect(
      canDirectWakeupTask({
        surfaceCaps: globalCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-host-root",
      }),
    ).toBe(false);
  });
});

describe("theme.css optical tokens and accessibility rules (D-02)", () => {
  it("defines 6 host-derived color-mix() optical tokens, graded dots, reduced-motion fallback, and zero dark:/CDN overrides", () => {
    const css = readFileSync(resolve(process.cwd(), "src/ui/styles/theme.css"), "utf8");

    expect(css).toContain("--color-optical-err-glow: color-mix(");
    expect(css).toContain("--color-optical-warn-glow: color-mix(");
    expect(css).toContain("--color-optical-ok-glow: color-mix(");
    expect(css).toContain("--color-optical-info-ring: color-mix(");
    expect(css).toContain("--color-optical-approval-tint:");
    expect(css).toContain("--color-optical-hairline-strong:");

    expect(css).toContain("select:focus-visible");
    expect(css).toContain("@keyframes vitals-breathe-critical");
    expect(css).toContain("@keyframes vitals-breathe-approval");
    expect(css).toContain("@keyframes vitals-breathe-active");
    expect(css).toContain(".vitals-dot-critical");
    expect(css).toContain(".vitals-dot-approval");
    expect(css).toContain(".vitals-dot-active");
    expect(css).toContain(".vitals-dot-silent");
    expect(css).toContain(".vitals-dot-done");
    expect(css).toContain(".vitals-dot-failed");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");

    expect(css).not.toMatch(/\bdark:/);
    expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
  });
});

describe("canDirectAttachContext (cross-session model context guardrail)", () => {
  const auxCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "aux_pane");
  const inlineCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "inline");
  const globalCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "global");
  const unsupportedCaps = resolveSurfaceCapabilities(
    { ...ALL_ENABLED_CAPS, updateModelContext: false },
    "aux_pane",
  );
  const hostSessions = new Set(["conv-host-root", "conv-host-child"]);

  it("returns true only when surfaceCaps.canUpdateModelContext, focusSource==='host', and all targetConversationIds are in hostBoundSessionIds", () => {
    expect(
      canDirectAttachContext({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        targetConversationIds: ["conv-host-root"],
      }),
    ).toBe(true);

    expect(
      canDirectAttachContext({
        surfaceCaps: inlineCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        targetConversationIds: ["conv-host-root", "conv-host-child"],
      }),
    ).toBe(true);
  });

  it("returns false for global, missing capability, non-host focus sources, empty targets/bindings, or any foreign conversation ID", () => {
    expect(
      canDirectAttachContext({
        surfaceCaps: globalCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        targetConversationIds: ["conv-host-root"],
      }),
    ).toBe(false);

    expect(
      canDirectAttachContext({
        surfaceCaps: unsupportedCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        targetConversationIds: ["conv-host-root"],
      }),
    ).toBe(false);

    for (const focusSource of ["hook", "pinned", "activity", undefined] as const) {
      expect(
        canDirectAttachContext({
          surfaceCaps: auxCaps,
          focusSource,
          hostBoundSessionIds: hostSessions,
          targetConversationIds: ["conv-host-root"],
        }),
      ).toBe(false);
    }

    expect(
      canDirectAttachContext({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: new Set<string>(),
        targetConversationIds: ["conv-host-root"],
      }),
    ).toBe(false);

    expect(
      canDirectAttachContext({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: null,
        targetConversationIds: ["conv-host-root"],
      }),
    ).toBe(false);

    expect(
      canDirectAttachContext({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: undefined,
        targetConversationIds: ["conv-host-root"],
      }),
    ).toBe(false);

    expect(
      canDirectAttachContext({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        targetConversationIds: [],
      }),
    ).toBe(false);

    expect(
      canDirectAttachContext({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        targetConversationIds: ["conv-host-root", "conv-foreign"],
      }),
    ).toBe(false);
  });
});

function createBridgeMockApp(options?: {
  surface?: SurfaceType;
  capabilities?: McpUiHostCapabilities;
  updateModelContextImpl?: (params: unknown) => Promise<unknown>;
  getPrefsImpl?: () => UiPrefs;
}) {
  const surface = options?.surface ?? "aux_pane";
  const hostContext: McpUiHostContext = {
    theme: "dark",
    displayMode: surface === "global" ? "fullscreen" : "inline",
    platform: "desktop",
  };
  const updateModelContextMock = vi.fn(options?.updateModelContextImpl ?? (async () => ({})));
  const callServerToolMock = vi.fn(
    async (params: { name: string; arguments?: Record<string, unknown> }) => {
      if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
        return {
          content: [],
          structuredContent: options?.getPrefsImpl?.() ?? normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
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
    connect: vi.fn(async () => undefined),
    getHostCapabilities: vi.fn(
      () =>
        options?.capabilities ?? {
          serverTools: { listChanged: false },
          message: { text: {} },
          updateModelContext: { text: {} },
          openLinks: {},
        },
    ),
    getHostContext: vi.fn(() => hostContext),
    callServerTool: callServerToolMock,
    updateModelContext: updateModelContextMock,
  };

  return {
    app: mockApp as unknown as McpApp,
    updateModelContextMock,
    callServerToolMock,
  };
}

describe("useMcpApp updateModelContext / clearModelContext & areUiPrefsEqual", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("sends text content and empty-content clear on aux_pane/inline, serializes concurrent calls, and catches rejections", async () => {
    const events: string[] = [];
    let resolveFirst: (() => void) | undefined;

    const mock = createBridgeMockApp({
      surface: "aux_pane",
      updateModelContextImpl: (params) => {
        const payload = params as { content: unknown[] };
        if (payload.content.length === 1) {
          events.push("start:update");
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveFirst = () => {
              events.push("end:update");
              resolve({});
            };
          });
        }
        events.push("start:clear");
        events.push("end:clear");
        return Promise.resolve({});
      },
    });

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => mock.app,
        initialSurface: "aux_pane",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(result.current.connected).toBe(true);
    });

    let pUpdate!: Promise<{ ok: boolean; bytes: number; durationMs: number; errorCode?: string }>;
    let pClear!: Promise<{ ok: boolean; bytes: number; durationMs: number; errorCode?: string }>;

    act(() => {
      pUpdate = result.current.updateModelContext("hello 中文");
      pClear = result.current.clearModelContext();
    });

    await waitFor(() => {
      expect(mock.updateModelContextMock).toHaveBeenCalledTimes(1);
    });
    expect(events).toEqual(["start:update"]);

    resolveFirst?.();
    const [updateRes, clearRes] = await Promise.all([pUpdate, pClear]);

    expect(events).toEqual(["start:update", "end:update", "start:clear", "end:clear"]);
    expect(mock.updateModelContextMock).toHaveBeenNthCalledWith(1, {
      content: [{ type: "text", text: "hello 中文" }],
    });
    expect(mock.updateModelContextMock).toHaveBeenNthCalledWith(2, { content: [] });
    expect(updateRes).toMatchObject({
      ok: true,
      bytes: new TextEncoder().encode("hello 中文").byteLength,
    });
    expect(updateRes.durationMs).toBeGreaterThanOrEqual(0);
    expect(clearRes).toMatchObject({ ok: true, bytes: 0 });
  });

  it("short-circuits MODEL_CONTEXT_UNSUPPORTED on global or missing capability and catches EmptyResultSchema rejections", async () => {
    const globalMock = createBridgeMockApp({
      surface: "global",
      capabilities: {
        serverTools: { listChanged: false },
        updateModelContext: { text: {} },
      },
    });

    const globalHook = renderHook(() =>
      useMcpApp({
        appFactory: () => globalMock.app,
        initialSurface: "global",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(globalHook.result.current.connected).toBe(true);
    });

    const globalRes = await globalHook.result.current.updateModelContext("blocked");
    expect(globalRes).toMatchObject({
      ok: false,
      errorCode: "MODEL_CONTEXT_UNSUPPORTED",
      bytes: 7,
      durationMs: 0,
    });
    expect(globalMock.updateModelContextMock).not.toHaveBeenCalled();

    const longErrMsg = `EmptyResultSchema parse error: ${"x".repeat(200)}`;
    const rejectingMock = createBridgeMockApp({
      surface: "inline",
      updateModelContextImpl: async () => {
        throw new Error(longErrMsg);
      },
    });

    const inlineHook = renderHook(() =>
      useMcpApp({
        appFactory: () => rejectingMock.app,
        initialSurface: "inline",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(inlineHook.result.current.connected).toBe(true);
    });

    const failedRes = await inlineHook.result.current.updateModelContext("payload");
    expect(failedRes.ok).toBe(false);
    expect(failedRes.bytes).toBe(7);
    expect(failedRes.durationMs).toBeGreaterThanOrEqual(0);
    expect(failedRes.errorCode).toBeTruthy();
    expect(failedRes.errorMessage?.length).toBeLessThanOrEqual(160);
  });

  it("detects contextAttachGranularity changes in areUiPrefsEqual during refreshPrefs", async () => {
    let currentGranularity: "compact" | "with_log_tail" = "compact";
    const mock = createBridgeMockApp({
      surface: "aux_pane",
      getPrefsImpl: () =>
        normalizeUiPrefs({
          ...DEFAULT_UI_PREFS,
          contextAttachGranularity: currentGranularity,
        }),
    });

    const { result } = renderHook(() =>
      useMcpApp({
        appFactory: () => mock.app,
        initialSurface: "aux_pane",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(result.current.prefs?.contextAttachGranularity).toBe("compact");
    });

    currentGranularity = "with_log_tail";
    await act(async () => {
      await result.current.refreshPrefs();
    });

    expect(result.current.prefs?.contextAttachGranularity).toBe("with_log_tail");
  });
});
