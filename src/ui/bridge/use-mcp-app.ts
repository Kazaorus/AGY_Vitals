import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
  type McpUiStyles,
} from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  DEFAULT_UI_PREFS,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  type HostDiagnosticsReport,
  isEntrypointToolResult,
  isLogTailResponse,
  isModelDiagnosticsResult,
  isRecordEscalationResult,
  isRescueKillTreeResult,
  isResetEscalationResult,
  isTelemetrySnapshot,
  isUiPrefs,
  type LogTailRequest,
  type LogTailResponse,
  MCP_TOOL_NAMES,
  normalizeUiPrefs,
  type PingLaneResult,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_VERSION,
  type RecordEscalationRequest,
  type RecordEscalationResult,
  type RescueKillTreeRequest,
  type RescueKillTreeResult,
  type ResetEscalationResult,
  type SchedulerMetricsSnapshot,
  type SurfaceType,
  type TelemetrySnapshot,
  type UiPrefs,
  type UiPrefsPatch,
} from "../../shared";
import { ToolScheduler } from "./tool-scheduler";

export type ActiveViewMode = "tasks" | "settings" | "diagnostics";

export interface OpenRawLogResult {
  opened: boolean;
  fallbackToDrawer: boolean;
  reason?: "METHOD_NOT_FOUND" | "HOST_REJECTED" | "NOT_CONNECTED" | "UNSUPPORTED";
}

export interface SendWakeupResult {
  ok: boolean;
  errorCode?: string;
}

const TOGGLE_AUX_PANE_RESULT_SCHEMA = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

export interface UseMcpAppOptions {
  appFactory?: () => App;
  initialSurface?: SurfaceType;
  enablePolling?: boolean;
  activeView?: ActiveViewMode | "telemetry";
}

export interface UseMcpAppResult {
  surface: SurfaceType;
  diagnostics: HostDiagnosticsReport | null;
  telemetry: TelemetrySnapshot | null;
  prefs: UiPrefs | null;
  capabilities: HostCapabilitiesSnapshot;
  hostContext: HostContextSnapshot;
  schedulerMetrics: SchedulerMetricsSnapshot;
  documentHidden: boolean;
  themeRevision: number;
  loading: boolean;
  telemetryLoading: boolean;
  prefsLoading: boolean;
  diagnosticsRefreshing: boolean;
  telemetryRefreshing: boolean;
  prefsRefreshing: boolean;
  prefsSaving: boolean;
  stressRunning: boolean;
  retryingConversation: boolean;
  errorCode: string | null;
  telemetryErrorCode: string | null;
  prefsLoadError: string | null;
  prefsSaveError: string | null;
  connected: boolean;
  pinnedConversationId: string;
  setPinnedConversationId: (conversationId: string) => void;
  refreshHostSnapshot: (options?: { manual?: boolean }) => Promise<void>;
  refreshTelemetry: (options?: {
    forceProbeLs?: boolean;
    manual?: boolean;
    pinnedConversationId?: string;
  }) => Promise<TelemetrySnapshot | null>;
  refreshPrefs: (options?: { manual?: boolean }) => Promise<UiPrefs | null>;
  updatePrefs: (patch: UiPrefsPatch) => Promise<boolean>;
  resetPrefs: () => Promise<boolean>;
  readLogTail: (request: LogTailRequest, taskKey: string) => Promise<LogTailResponse>;
  retryConversation: () => Promise<TelemetrySnapshot | null>;
  runStressTest: () => Promise<void>;
  resetStressMetrics: () => void;
  openRawLogInAuxPane: (uri: string) => Promise<OpenRawLogResult>;
  sendWakeupMessage: (promptText: string) => Promise<SendWakeupResult>;
  killProcessTree: (request: RescueKillTreeRequest) => Promise<RescueKillTreeResult>;
  recordEscalation: (request: RecordEscalationRequest) => Promise<RecordEscalationResult | null>;
  resetEscalation: (conversationId?: string) => Promise<ResetEscalationResult | null>;
}

const DEFAULT_HOST_CONTEXT: HostContextSnapshot = {
  theme: "unknown",
  displayMode: "inline",
  platform: "web",
};

function mapCapabilities(
  raw: McpUiHostCapabilities | undefined,
  surface: SurfaceType,
  toggleAuxPaneUnsupported: boolean,
): HostCapabilitiesSnapshot {
  const hasMessage = Boolean(raw?.message);
  return {
    serverTools: Boolean(raw?.serverTools),
    message: hasMessage,
    updateModelContext: Boolean(raw?.updateModelContext),
    openLinks: Boolean(raw?.openLinks),
    toggleAuxPane:
      surface === "global" || !hasMessage
        ? "unavailable_global"
        : toggleAuxPaneUnsupported
          ? "unsupported"
          : "unprobed",
  };
}

function isMethodNotFoundError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === -32601) {
      return true;
    }
  }
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /-32601|method\s+not\s+found/i.test(msg);
}

const MAX_HOST_CONTEXT_KEYS = 32;
const MAX_TOOL_INFO_KEYS = 16;

function mapHostContext(raw: McpUiHostContext | undefined): HostContextSnapshot {
  if (!raw) {
    return DEFAULT_HOST_CONTEXT;
  }

  let maxHeight: number | undefined;
  if (raw.containerDimensions && "maxHeight" in raw.containerDimensions) {
    maxHeight = raw.containerDimensions.maxHeight;
  } else if (raw.containerDimensions && "height" in raw.containerDimensions) {
    maxHeight = raw.containerDimensions.height;
  }

  const rawRecord = raw as Record<string, unknown>;
  const rawKeys = Object.keys(rawRecord).sort().slice(0, MAX_HOST_CONTEXT_KEYS);
  const rawToolInfo = rawRecord.toolInfo;
  const toolInfoKeys =
    typeof rawToolInfo === "object" && rawToolInfo !== null && !Array.isArray(rawToolInfo)
      ? Object.keys(rawToolInfo as Record<string, unknown>)
          .sort()
          .slice(0, MAX_TOOL_INFO_KEYS)
      : undefined;

  return {
    theme: raw.theme === "dark" || raw.theme === "light" ? raw.theme : "unknown",
    displayMode: raw.displayMode ?? "inline",
    platform: raw.platform ?? "web",
    locale: raw.locale,
    timeZone: raw.timeZone,
    maxHeight,
    rawKeys,
    ...(toolInfoKeys ? { toolInfoKeys } : {}),
  };
}

function extractConversationIdFromKeys(record: Record<string, unknown>): string | undefined {
  for (const key of [
    "antigravity.google/conversation_id",
    "antigravity.google/conversationId",
    "conversationId",
    "conversation_id",
    "com.google.antigravity/conversationId",
    "com.google.antigravity/conversation_id",
  ]) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  for (const [key, val] of Object.entries(record)) {
    if (
      (key.startsWith("antigravity.google/") || key.startsWith("com.google.antigravity/")) &&
      typeof val === "object" &&
      val !== null &&
      !Array.isArray(val)
    ) {
      const nested = extractConversationIdFromKeys(val as Record<string, unknown>);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function extractHostContextConversationId(raw: McpUiHostContext | undefined): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const direct = extractConversationIdFromKeys(record);
  if (direct) {
    return direct;
  }
  const toolInfo = record.toolInfo;
  if (typeof toolInfo === "object" && toolInfo !== null && !Array.isArray(toolInfo)) {
    return extractConversationIdFromKeys(toolInfo as Record<string, unknown>);
  }
  return undefined;
}

function inferSurfaceFromToolName(toolName: string | undefined): SurfaceType | undefined {
  if (toolName === MCP_TOOL_NAMES.OPEN_GLOBAL) {
    return "global";
  }
  if (toolName === MCP_TOOL_NAMES.SHOW_SNAPSHOT || toolName === MCP_TOOL_NAMES.GET_DIAGNOSTICS) {
    return "inline";
  }
  if (toolName === MCP_TOOL_NAMES.OPEN_SESSION) {
    return "aux_pane";
  }
  return undefined;
}

function extractErrorCode(error: unknown): string {
  if (error instanceof Error) {
    const trimmed = error.message.trim();
    if (trimmed.length > 0 && trimmed.length <= 48 && /^[A-Z0-9_:-]+$/.test(trimmed)) {
      return trimmed;
    }
    return trimmed.slice(0, 120) || "BRIDGE_ERROR";
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim().slice(0, 120);
  }
  return "BRIDGE_ERROR";
}

function extractToolResultErrorText(
  result: { content?: ReadonlyArray<{ type?: string; text?: string }> },
  fallback: string,
): string {
  const firstText = result.content?.find(
    (entry) =>
      entry.type === "text" && typeof entry.text === "string" && entry.text.trim().length > 0,
  )?.text;
  if (firstText) {
    return firstText.trim().slice(0, 120);
  }
  return fallback;
}

function isHostDiagnosticsReportPayload(value: unknown): value is HostDiagnosticsReport {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<HostDiagnosticsReport>;
  return (
    candidate.schemaVersion === 1 &&
    typeof candidate.generatedAt === "string" &&
    typeof candidate.hookProbeStatus === "string" &&
    typeof candidate.server === "object" &&
    candidate.server !== null
  );
}

/**
 * SEP-1865 MCP App React bridge hook.
 * Registers all notification/error handlers BEFORE calling app.connect(),
 * applies host theme CSS variables live, and routes tool calls through ToolScheduler.
 */
export function useMcpApp(options?: UseMcpAppOptions): UseMcpAppResult {
  const appFactoryRef = useRef(options?.appFactory);
  appFactoryRef.current = options?.appFactory;

  const initialSurface = options?.initialSurface ?? "aux_pane";
  const hasExplicitInitialSurfaceRef = useRef(options?.initialSurface !== undefined);
  hasExplicitInitialSurfaceRef.current = options?.initialSurface !== undefined;
  const enablePolling = options?.enablePolling ?? true;
  const activeView: ActiveViewMode =
    options?.activeView === "telemetry" || options?.activeView === undefined
      ? "tasks"
      : options.activeView;

  const scheduler = useMemo(() => new ToolScheduler(), []);
  const appRef = useRef<App | null>(null);
  const rawContextRef = useRef<McpUiHostContext | undefined>(undefined);

  const [surface, setSurface] = useState<SurfaceType>(initialSurface);
  const surfaceRef = useRef<SurfaceType>(surface);
  surfaceRef.current = surface;
  const boundConversationIdRef = useRef<string | undefined>(undefined);
  const [pinnedConversationId, setPinnedConversationIdState] = useState<string>("");
  const pinnedConversationIdRef = useRef<string>("");

  const [diagnostics, setDiagnostics] = useState<HostDiagnosticsReport | null>(null);
  const diagnosticsRef = useRef<HostDiagnosticsReport | null>(null);
  diagnosticsRef.current = diagnostics;

  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const telemetryRef = useRef<TelemetrySnapshot | null>(null);
  telemetryRef.current = telemetry;

  const [prefs, setPrefs] = useState<UiPrefs | null>(null);
  const prefsRef = useRef<UiPrefs | null>(null);
  prefsRef.current = prefs;
  const confirmedPrefsRef = useRef<UiPrefs | null>(null);
  const prefsMutationChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const prefsSavingCountRef = useRef(0);

  const [rawCapabilities, setRawCapabilities] = useState<McpUiHostCapabilities | undefined>(
    undefined,
  );
  const [hostContext, setHostContext] = useState<HostContextSnapshot>(DEFAULT_HOST_CONTEXT);
  const [schedulerMetrics, setSchedulerMetrics] = useState<SchedulerMetricsSnapshot>(() =>
    scheduler.getMetrics(),
  );
  const [themeRevision, setThemeRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [telemetryLoading, setTelemetryLoading] = useState(true);
  const [prefsLoading, setPrefsLoading] = useState(true);
  const [diagnosticsRefreshing, setDiagnosticsRefreshing] = useState(false);
  const [telemetryRefreshing, setTelemetryRefreshing] = useState(false);
  const [prefsRefreshing, setPrefsRefreshing] = useState(false);
  const [prefsSaving, setPrefsSaving] = useState(false);
  const [stressRunning, setStressRunning] = useState(false);
  const [retryingConversation, setRetryingConversation] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const errorCodeRef = useRef<string | null>(null);
  errorCodeRef.current = errorCode;

  const [telemetryErrorCode, setTelemetryErrorCode] = useState<string | null>(null);
  const telemetryErrorCodeRef = useRef<string | null>(null);
  telemetryErrorCodeRef.current = telemetryErrorCode;

  const [prefsLoadError, setPrefsLoadError] = useState<string | null>(null);
  const prefsLoadErrorRef = useRef<string | null>(null);
  prefsLoadErrorRef.current = prefsLoadError;

  const [prefsSaveError, setPrefsSaveError] = useState<string | null>(null);

  const manualDiagnosticsCountRef = useRef(0);
  const manualTelemetryCountRef = useRef(0);
  const manualPrefsCountRef = useRef(0);
  const [connected, setConnected] = useState(false);
  const [toggleAuxPaneUnsupported, setToggleAuxPaneUnsupported] = useState(false);
  const toggleAuxPaneUnsupportedRef = useRef(false);
  const sendingWakeupRef = useRef(false);

  const capabilities = useMemo(
    () => mapCapabilities(rawCapabilities, surface, toggleAuxPaneUnsupported),
    [rawCapabilities, surface, toggleAuxPaneUnsupported],
  );
  const capabilitiesRef = useRef<HostCapabilitiesSnapshot>(capabilities);
  capabilitiesRef.current = capabilities;

  useEffect(() => {
    const unsubscribe = scheduler.subscribe((snapshot) => {
      setSchedulerMetrics(snapshot);
    });
    return () => {
      unsubscribe();
      scheduler.dispose();
    };
  }, [scheduler]);

  useEffect(() => {
    let disposed = false;

    const app = appFactoryRef.current
      ? appFactoryRef.current()
      : new App({ name: PLUGIN_DISPLAY_NAME, version: PLUGIN_VERSION }, {});
    appRef.current = app;

    const applyAndStoreHostContext = (ctx: McpUiHostContext | undefined) => {
      if (!ctx || disposed) {
        return;
      }
      const prevVars = rawContextRef.current?.styles?.variables;
      const nextVars = ctx.styles?.variables;
      const mergedVars =
        prevVars || nextVars ? ({ ...prevVars, ...nextVars } as McpUiStyles) : undefined;

      rawContextRef.current = {
        ...rawContextRef.current,
        ...ctx,
        styles:
          ctx.styles || rawContextRef.current?.styles
            ? {
                ...rawContextRef.current?.styles,
                ...ctx.styles,
                variables: mergedVars,
              }
            : undefined,
      };

      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }

      const merged = app.getHostContext() ?? rawContextRef.current;
      setHostContext(mapHostContext(merged));
      setThemeRevision((rev) => rev + 1);
    };

    // Register ALL handlers BEFORE app.connect() to avoid missing initial host notifications.
    app.ontoolinput = () => {
      if (disposed) {
        return;
      }
      setLoading(true);
      setErrorCode(null);
    };

    app.ontoolresult = (result) => {
      if (disposed) {
        return;
      }
      if (isEntrypointToolResult(result.structuredContent)) {
        setSurface(result.structuredContent.surface);
        setDiagnostics(result.structuredContent.diagnostics);
        if (result.structuredContent.conversationId) {
          boundConversationIdRef.current = result.structuredContent.conversationId;
        }
        setErrorCode(null);
        setLoading(false);
        return;
      }
      if (isModelDiagnosticsResult(result.structuredContent)) {
        setSurface("inline");
        setErrorCode(null);
        setLoading(false);
        return;
      }
      if (isHostDiagnosticsReportPayload(result.structuredContent)) {
        setDiagnostics(result.structuredContent);
        setErrorCode(null);
        setLoading(false);
        return;
      }
      if (isTelemetrySnapshot(result.structuredContent)) {
        setTelemetry(result.structuredContent);
        setTelemetryErrorCode(null);
        setTelemetryLoading(false);
        return;
      }
      if (result.isError) {
        setErrorCode("TOOL_EXECUTION_ERROR");
        setTelemetryErrorCode("TOOL_EXECUTION_ERROR");
      }
      setLoading(false);
      setTelemetryLoading(false);
    };

    app.ontoolcancelled = () => {
      if (disposed) {
        return;
      }
      setLoading(false);
      setTelemetryLoading(false);
      setErrorCode("TOOL_CANCELLED");
      setTelemetryErrorCode("TOOL_CANCELLED");
    };

    app.onhostcontextchanged = (ctx) => {
      applyAndStoreHostContext(ctx);
    };

    app.onerror = (error) => {
      if (disposed) {
        return;
      }
      const code = extractErrorCode(error);
      setErrorCode(code);
      setTelemetryErrorCode(code);
      setLoading(false);
      setTelemetryLoading(false);
    };

    void (async () => {
      try {
        await app.connect();
        if (disposed) {
          return;
        }
        const caps = app.getHostCapabilities();
        setRawCapabilities(caps);

        const initialCtx = app.getHostContext();
        if (initialCtx) {
          const ctxConvId = extractHostContextConversationId(initialCtx);
          if (ctxConvId) {
            boundConversationIdRef.current = ctxConvId;
          }
          if (!hasExplicitInitialSurfaceRef.current) {
            const inferred = inferSurfaceFromToolName(initialCtx.toolInfo?.tool?.name);
            if (inferred) {
              setSurface(inferred);
            }
          }
          applyAndStoreHostContext(initialCtx);
        }

        setConnected(true);
        setLoading(false);
        if (!caps?.serverTools) {
          setTelemetryLoading(false);
          setPrefsLoading(false);
        }
      } catch (error) {
        if (disposed) {
          return;
        }
        const code = extractErrorCode(error);
        setErrorCode(code);
        setTelemetryErrorCode(code);
        setPrefsLoadError(code);
        setLoading(false);
        setTelemetryLoading(false);
        setPrefsLoading(false);
      }
    })();

    return () => {
      disposed = true;
      appRef.current = null;
    };
  }, []);

  const refreshHostSnapshot = useCallback(
    async (opts?: { manual?: boolean }) => {
      const app = appRef.current;
      if (!app) {
        return;
      }

      const isManual = opts?.manual === true;
      const shouldShowInitialSkeleton =
        diagnosticsRef.current === null && errorCodeRef.current === null;

      if (isManual) {
        manualDiagnosticsCountRef.current += 1;
        setDiagnosticsRefreshing(true);
        setErrorCode(null);
      }
      if (shouldShowInitialSkeleton) {
        setLoading(true);
      }

      try {
        const targetSurface = surfaceRef.current;
        const report = await scheduler.schedule({
          preferredLane: "A",
          toolName: MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
          dedupKey: `diagnostics:${targetSurface}`,
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
              arguments: { surface: targetSurface },
            });
            if (result.isError) {
              throw new Error("SERVER_TOOL_ERROR");
            }
            if (isHostDiagnosticsReportPayload(result.structuredContent)) {
              return result.structuredContent;
            }
            throw new Error("INVALID_DIAGNOSTICS_PAYLOAD");
          },
        });
        setDiagnostics(report);
        setErrorCode(null);
      } catch (error) {
        setErrorCode(extractErrorCode(error));
      } finally {
        if (shouldShowInitialSkeleton) {
          setLoading(false);
        }
        if (isManual) {
          manualDiagnosticsCountRef.current = Math.max(0, manualDiagnosticsCountRef.current - 1);
          if (manualDiagnosticsCountRef.current === 0) {
            setDiagnosticsRefreshing(false);
          }
        }
      }
    },
    [scheduler],
  );

  const refreshTelemetry = useCallback(
    async (opts?: {
      forceProbeLs?: boolean;
      manual?: boolean;
      pinnedConversationId?: string;
    }): Promise<TelemetrySnapshot | null> => {
      const app = appRef.current;
      if (!app) {
        return null;
      }

      const isManual = opts?.manual === true;
      const shouldShowInitialSkeleton =
        telemetryRef.current === null && telemetryErrorCodeRef.current === null;

      if (isManual) {
        manualTelemetryCountRef.current += 1;
        setTelemetryRefreshing(true);
        setTelemetryErrorCode(null);
      }
      if (shouldShowInitialSkeleton) {
        setTelemetryLoading(true);
      }

      try {
        const targetSurface = surfaceRef.current;
        const hostBoundId = boundConversationIdRef.current;
        const explicitPinnedId =
          opts?.pinnedConversationId !== undefined
            ? opts.pinnedConversationId.trim()
            : pinnedConversationIdRef.current.trim();
        const isExplicitOverride = explicitPinnedId.length > 0 && explicitPinnedId !== hostBoundId;
        const effectiveConversationId = isExplicitOverride
          ? explicitPinnedId
          : hostBoundId || undefined;
        const effectiveFocusMode = isExplicitOverride ? "pinned" : hostBoundId ? "host" : undefined;

        const snapshot = await scheduler.schedule({
          preferredLane: "A",
          toolName: MCP_TOOL_NAMES.LIST_TASKS,
          dedupKey: `tasks:list:${effectiveConversationId ?? "auto"}`,
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.LIST_TASKS,
              arguments: {
                surface: targetSurface,
                ...(effectiveConversationId
                  ? {
                      conversationId: effectiveConversationId,
                      ...(effectiveFocusMode ? { focusMode: effectiveFocusMode } : {}),
                    }
                  : {}),
                ...(opts?.forceProbeLs !== undefined ? { forceProbeLs: opts.forceProbeLs } : {}),
              },
            });
            if (result.isError) {
              throw new Error("TELEMETRY_TOOL_ERROR");
            }
            if (isTelemetrySnapshot(result.structuredContent)) {
              return result.structuredContent;
            }
            throw new Error("INVALID_TELEMETRY_PAYLOAD");
          },
        });
        if (
          snapshot.focusSource === "host" &&
          snapshot.focusedConversationId &&
          !boundConversationIdRef.current
        ) {
          boundConversationIdRef.current = snapshot.focusedConversationId;
        }
        setTelemetry(snapshot);
        setTelemetryErrorCode(null);
        return snapshot;
      } catch (error) {
        setTelemetryErrorCode(extractErrorCode(error));
        return null;
      } finally {
        if (shouldShowInitialSkeleton) {
          setTelemetryLoading(false);
        }
        if (isManual) {
          manualTelemetryCountRef.current = Math.max(0, manualTelemetryCountRef.current - 1);
          if (manualTelemetryCountRef.current === 0) {
            setTelemetryRefreshing(false);
          }
        }
      }
    },
    [scheduler],
  );

  const setPinnedConversationId = useCallback(
    (nextConversationId: string) => {
      const trimmed = nextConversationId.trim();
      const normalized =
        boundConversationIdRef.current && trimmed === boundConversationIdRef.current ? "" : trimmed;
      pinnedConversationIdRef.current = normalized;
      setPinnedConversationIdState(normalized);
      if (appRef.current && capabilitiesRef.current.serverTools) {
        void refreshTelemetry({ pinnedConversationId: normalized });
      }
    },
    [refreshTelemetry],
  );

  const readLogTail = useCallback(
    async (request: LogTailRequest, taskKey: string): Promise<LogTailResponse> => {
      const app = appRef.current;
      if (!app) {
        return {
          ok: false,
          logPath: request.logPath,
          content: "",
          startOffset: 0,
          endOffset: 0,
          totalBytes: 0,
          prevOffset: 0,
          hasEarlier: false,
          truncated: false,
          chunkBytes: request.chunkBytes ?? 0,
          errorCode: "APP_NOT_CONNECTED",
          errorMessage: "MCP App bridge is not connected",
        };
      }

      const dedupKey =
        request.mode === "earlier"
          ? `log:earlier:${taskKey}:${request.cursorOffset ?? 0}`
          : `log:tail:${taskKey}`;

      return scheduler.schedule({
        preferredLane: "B",
        toolName: MCP_TOOL_NAMES.READ_LOG_TAIL,
        dedupKey,
        task: async () => {
          const result = await app.callServerTool({
            name: MCP_TOOL_NAMES.READ_LOG_TAIL,
            arguments: {
              logPath: request.logPath,
              mode: request.mode,
              ...(request.cursorOffset !== undefined ? { cursorOffset: request.cursorOffset } : {}),
              ...(request.chunkBytes !== undefined ? { chunkBytes: request.chunkBytes } : {}),
            },
          });
          if (result.isError) {
            throw new Error("LOG_TAIL_TOOL_ERROR");
          }
          if (isLogTailResponse(result.structuredContent)) {
            return result.structuredContent;
          }
          throw new Error("INVALID_LOG_TAIL_PAYLOAD");
        },
      });
    },
    [scheduler],
  );

  const retryConversation = useCallback(async (): Promise<TelemetrySnapshot | null> => {
    const app = appRef.current;
    if (!app) {
      return null;
    }

    setRetryingConversation(true);
    setTelemetryErrorCode(null);

    try {
      const targetSurface = surfaceRef.current;
      const effectiveConversationId =
        boundConversationIdRef.current || pinnedConversationIdRef.current.trim() || undefined;
      const snapshot = await scheduler.schedule({
        preferredLane: "C",
        toolName: MCP_TOOL_NAMES.RETRY_CONVERSATION,
        dedupKey: "conversation:retry",
        task: async () => {
          const result = await app.callServerTool({
            name: MCP_TOOL_NAMES.RETRY_CONVERSATION,
            arguments: {
              surface: targetSurface,
              ...(effectiveConversationId ? { conversationId: effectiveConversationId } : {}),
            },
          });
          if (result.isError) {
            throw new Error("RETRY_CONVERSATION_ERROR");
          }
          if (isTelemetrySnapshot(result.structuredContent)) {
            return result.structuredContent;
          }
          throw new Error("INVALID_TELEMETRY_PAYLOAD");
        },
      });
      setTelemetry(snapshot);
      return snapshot;
    } catch (error) {
      setTelemetryErrorCode(extractErrorCode(error));
      return null;
    } finally {
      setRetryingConversation(false);
    }
  }, [scheduler]);

  const runStressTest = useCallback(async () => {
    const app = appRef.current;
    if (!app) {
      return;
    }

    setStressRunning(true);
    setErrorCode(null);

    try {
      await scheduler.runStressTest(async (req) => {
        const result = await app.callServerTool({
          name: MCP_TOOL_NAMES.PING_LANE,
          arguments: {
            seq: req.seq,
            laneId: req.laneId,
            delayMs: req.delayMs,
          },
        });
        if (result.isError) {
          throw new Error("PING_LANE_ERROR");
        }
        const structured = result.structuredContent as Partial<PingLaneResult> | undefined;
        if (
          structured &&
          typeof structured.seq === "number" &&
          typeof structured.laneId === "string" &&
          typeof structured.echoedAt === "string"
        ) {
          return {
            seq: structured.seq,
            laneId: structured.laneId,
            echoedAt: structured.echoedAt,
            delayMs:
              typeof structured.delayMs === "number" ? structured.delayMs : (req.delayMs ?? 0),
          };
        }
        return {
          seq: req.seq,
          laneId: req.laneId ?? "A",
          echoedAt: new Date().toISOString(),
          delayMs: req.delayMs ?? 0,
        };
      });
    } catch (error) {
      setErrorCode(extractErrorCode(error));
    } finally {
      setStressRunning(false);
    }
  }, [scheduler]);

  const resetStressMetrics = useCallback(() => {
    scheduler.resetMetrics();
  }, [scheduler]);

  const refreshPrefs = useCallback(
    async (opts?: { manual?: boolean }): Promise<UiPrefs | null> => {
      const app = appRef.current;
      if (!app) {
        return null;
      }

      const isManual = opts?.manual === true;
      const shouldShowInitialSkeleton =
        prefsRef.current === null && prefsLoadErrorRef.current === null;

      if (isManual) {
        manualPrefsCountRef.current += 1;
        setPrefsRefreshing(true);
        setPrefsLoadError(null);
      }
      if (shouldShowInitialSkeleton) {
        setPrefsLoading(true);
      }

      try {
        const loaded = await scheduler.schedule({
          preferredLane: "D",
          toolName: MCP_TOOL_NAMES.GET_PREFS,
          dedupKey: "prefs:get",
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.GET_PREFS,
              arguments: {},
            });
            if (result.isError) {
              throw new Error(extractToolResultErrorText(result, "PREFS_GET_ERROR"));
            }
            if (isUiPrefs(result.structuredContent)) {
              return normalizeUiPrefs(result.structuredContent);
            }
            throw new Error("INVALID_PREFS_PAYLOAD");
          },
        });
        confirmedPrefsRef.current = loaded;
        setPrefs(loaded);
        setPrefsLoadError(null);
        return loaded;
      } catch (error) {
        setPrefsLoadError(extractErrorCode(error));
        return null;
      } finally {
        if (shouldShowInitialSkeleton) {
          setPrefsLoading(false);
        }
        if (isManual) {
          manualPrefsCountRef.current = Math.max(0, manualPrefsCountRef.current - 1);
          if (manualPrefsCountRef.current === 0) {
            setPrefsRefreshing(false);
          }
        }
      }
    },
    [scheduler],
  );

  const executePrefsMutation = useCallback(
    async (mutation: {
      optimistic: (base: UiPrefs) => UiPrefs;
      args: Record<string, unknown>;
      refreshTelemetryAfterSave: boolean;
    }): Promise<boolean> => {
      const app = appRef.current;
      if (!app) {
        setPrefsSaveError("APP_NOT_CONNECTED");
        return false;
      }

      const run = prefsMutationChainRef.current.then(async (): Promise<boolean> => {
        const previousConfirmed = confirmedPrefsRef.current;
        const base =
          prefsRef.current ?? previousConfirmed ?? normalizeUiPrefs({ ...DEFAULT_UI_PREFS });
        const optimisticPrefs = mutation.optimistic(base);

        prefsSavingCountRef.current += 1;
        setPrefsSaving(true);
        setPrefsSaveError(null);
        setPrefs(optimisticPrefs);

        try {
          const saved = await scheduler.schedule({
            preferredLane: "C",
            toolName: MCP_TOOL_NAMES.UPDATE_PREFS,
            task: async () => {
              const result = await app.callServerTool({
                name: MCP_TOOL_NAMES.UPDATE_PREFS,
                arguments: mutation.args,
              });
              if (result.isError) {
                throw new Error(extractToolResultErrorText(result, "PREFS_UPDATE_ERROR"));
              }
              if (isUiPrefs(result.structuredContent)) {
                return normalizeUiPrefs(result.structuredContent);
              }
              throw new Error("INVALID_PREFS_PAYLOAD");
            },
          });

          confirmedPrefsRef.current = saved;
          setPrefs(saved);
          setPrefsLoadError(null);
          setPrefsSaveError(null);
          if (mutation.refreshTelemetryAfterSave) {
            void refreshTelemetry();
          }
          return true;
        } catch (error) {
          setPrefs(previousConfirmed);
          setPrefsSaveError(extractErrorCode(error));
          return false;
        } finally {
          prefsSavingCountRef.current = Math.max(0, prefsSavingCountRef.current - 1);
          if (prefsSavingCountRef.current === 0) {
            setPrefsSaving(false);
          }
        }
      });

      prefsMutationChainRef.current = run.catch(() => false);
      return run;
    },
    [scheduler, refreshTelemetry],
  );

  const updatePrefs = useCallback(
    (patch: UiPrefsPatch): Promise<boolean> =>
      executePrefsMutation({
        optimistic: (base) => normalizeUiPrefs({ ...base, ...patch }),
        args: { ...patch },
        refreshTelemetryAfterSave:
          patch.silenceThresholdMs !== undefined ||
          patch.deadlockConfirmMs !== undefined ||
          patch.autoEscalateEnabled !== undefined ||
          patch.autoEscalateTaskCooldownMs !== undefined ||
          patch.autoEscalateSessionCooldownMs !== undefined ||
          patch.autoEscalateMaxPerSession !== undefined,
      }),
    [executePrefsMutation],
  );

  const resetPrefs = useCallback(
    (): Promise<boolean> =>
      executePrefsMutation({
        optimistic: () => normalizeUiPrefs({ ...DEFAULT_UI_PREFS }),
        args: { resetToDefaults: true },
        refreshTelemetryAfterSave: true,
      }),
    [executePrefsMutation],
  );

  const openRawLogInAuxPane = useCallback(async (uri: string): Promise<OpenRawLogResult> => {
    const app = appRef.current;
    if (!app) {
      return { opened: false, fallbackToDrawer: true, reason: "NOT_CONNECTED" };
    }
    if (toggleAuxPaneUnsupportedRef.current) {
      return { opened: false, fallbackToDrawer: true, reason: "UNSUPPORTED" };
    }

    try {
      const response = await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: {
            tabType: "fileView",
            uri,
          },
        },
        TOGGLE_AUX_PANE_RESULT_SCHEMA,
      );
      if (response?.isError) {
        return { opened: false, fallbackToDrawer: true, reason: "HOST_REJECTED" };
      }
      return { opened: true, fallbackToDrawer: false };
    } catch (error) {
      if (isMethodNotFoundError(error)) {
        toggleAuxPaneUnsupportedRef.current = true;
        setToggleAuxPaneUnsupported(true);
        return { opened: false, fallbackToDrawer: true, reason: "METHOD_NOT_FOUND" };
      }
      return { opened: false, fallbackToDrawer: true, reason: "HOST_REJECTED" };
    }
  }, []);

  const sendWakeupMessage = useCallback(async (promptText: string): Promise<SendWakeupResult> => {
    const app = appRef.current;
    if (!app) {
      return { ok: false, errorCode: "APP_NOT_CONNECTED" };
    }
    if (!capabilitiesRef.current.message || surfaceRef.current === "global") {
      return { ok: false, errorCode: "MESSAGE_UNSUPPORTED" };
    }
    if (sendingWakeupRef.current) {
      return { ok: false, errorCode: "WAKEUP_IN_FLIGHT" };
    }

    sendingWakeupRef.current = true;
    try {
      const response = await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: promptText }],
      });
      if (response?.isError) {
        return { ok: false, errorCode: "HOST_REJECTED_MESSAGE" };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, errorCode: extractErrorCode(error) };
    } finally {
      sendingWakeupRef.current = false;
    }
  }, []);

  const killProcessTree = useCallback(
    async (request: RescueKillTreeRequest): Promise<RescueKillTreeResult> => {
      const app = appRef.current;
      if (!app) {
        return {
          ok: false,
          status: "failed",
          taskKey: request.taskKey,
          conversationId: request.conversationId,
          platform: "unknown",
          summary: "MCP App bridge is not connected.",
          pidResults: [],
          auditLogged: false,
          executedAt: new Date().toISOString(),
        };
      }

      try {
        const killResult = await scheduler.schedule({
          preferredLane: "C",
          toolName: MCP_TOOL_NAMES.RESCUE_KILL_TREE,
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.RESCUE_KILL_TREE,
              arguments: {
                taskKey: request.taskKey,
                conversationId: request.conversationId,
                targetPids: request.targetPids,
              },
            });
            if (isRescueKillTreeResult(result.structuredContent)) {
              return result.structuredContent;
            }
            if (result.isError) {
              throw new Error(extractToolResultErrorText(result, "RESCUE_KILL_ERROR"));
            }
            throw new Error("INVALID_RESCUE_KILL_PAYLOAD");
          },
        });
        void refreshTelemetry({ manual: false });
        return killResult;
      } catch (error) {
        void refreshTelemetry({ manual: false });
        return {
          ok: false,
          status: "failed",
          taskKey: request.taskKey,
          conversationId: request.conversationId,
          platform: "unknown",
          summary: extractErrorCode(error),
          pidResults: [],
          auditLogged: false,
          executedAt: new Date().toISOString(),
        };
      }
    },
    [scheduler, refreshTelemetry],
  );

  const recordEscalation = useCallback(
    async (request: RecordEscalationRequest): Promise<RecordEscalationResult | null> => {
      const app = appRef.current;
      if (!app) {
        return null;
      }
      try {
        const recorded = await scheduler.schedule({
          preferredLane: "C",
          toolName: MCP_TOOL_NAMES.RECORD_ESCALATION,
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.RECORD_ESCALATION,
              arguments: {
                taskKey: request.taskKey,
                conversationId: request.conversationId,
                ...(request.rootSessionId ? { rootSessionId: request.rootSessionId } : {}),
                incidentFingerprint: request.incidentFingerprint,
                ...(request.severityLevel !== undefined
                  ? { severityLevel: request.severityLevel }
                  : {}),
                outcome: request.outcome,
              },
            });
            if (result.isError) {
              throw new Error(extractToolResultErrorText(result, "RECORD_ESCALATION_ERROR"));
            }
            if (isRecordEscalationResult(result.structuredContent)) {
              return result.structuredContent;
            }
            throw new Error("INVALID_RECORD_ESCALATION_PAYLOAD");
          },
        });
        void refreshTelemetry({ manual: false });
        return recorded;
      } catch {
        return null;
      }
    },
    [scheduler, refreshTelemetry],
  );

  const resetEscalation = useCallback(
    async (conversationId?: string): Promise<ResetEscalationResult | null> => {
      const app = appRef.current;
      if (!app) {
        return null;
      }
      try {
        const resetResult = await scheduler.schedule({
          preferredLane: "C",
          toolName: MCP_TOOL_NAMES.RESET_ESCALATION,
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.RESET_ESCALATION,
              arguments: conversationId ? { conversationId } : {},
            });
            if (result.isError) {
              throw new Error(extractToolResultErrorText(result, "RESET_ESCALATION_ERROR"));
            }
            if (isResetEscalationResult(result.structuredContent)) {
              return result.structuredContent;
            }
            throw new Error("INVALID_RESET_ESCALATION_PAYLOAD");
          },
        });
        void refreshTelemetry({ manual: false });
        return resetResult;
      } catch {
        return null;
      }
    },
    [scheduler, refreshTelemetry],
  );

  // Trigger initial telemetry snapshot and persisted UI preferences once connected.
  useEffect(() => {
    if (!connected || !capabilities.serverTools) {
      return;
    }
    void refreshTelemetry();
    void refreshPrefs();
  }, [connected, capabilities.serverTools, refreshTelemetry, refreshPrefs]);

  // Visibility-aware background polling (2500ms active, 10000ms hidden).
  // Pause high-frequency polling while Settings is open so edits are never disrupted.
  useEffect(() => {
    if (!enablePolling || !connected || !capabilities.serverTools) {
      return;
    }

    const timer = setInterval(() => {
      if (activeView === "diagnostics") {
        void refreshHostSnapshot();
      } else if (activeView === "tasks") {
        void refreshTelemetry();
      }
    }, schedulerMetrics.pollIntervalMs);

    return () => {
      clearInterval(timer);
    };
  }, [
    enablePolling,
    connected,
    capabilities.serverTools,
    activeView,
    schedulerMetrics.pollIntervalMs,
    refreshHostSnapshot,
    refreshTelemetry,
  ]);

  return {
    surface,
    diagnostics,
    telemetry,
    prefs,
    capabilities,
    hostContext,
    schedulerMetrics,
    documentHidden: schedulerMetrics.documentHidden,
    themeRevision,
    loading,
    telemetryLoading,
    prefsLoading,
    diagnosticsRefreshing,
    telemetryRefreshing,
    prefsRefreshing,
    prefsSaving,
    stressRunning,
    retryingConversation,
    errorCode,
    telemetryErrorCode,
    prefsLoadError,
    prefsSaveError,
    connected,
    pinnedConversationId,
    setPinnedConversationId,
    refreshHostSnapshot,
    refreshTelemetry,
    refreshPrefs,
    updatePrefs,
    resetPrefs,
    readLogTail,
    retryConversation,
    runStressTest,
    resetStressMetrics,
    openRawLogInAuxPane,
    sendWakeupMessage,
    killProcessTree,
    recordEscalation,
    resetEscalation,
  };
}
