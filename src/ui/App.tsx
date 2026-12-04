import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ANALYTICS_TOP_LIMIT_DEFAULT,
  ANALYTICS_TOP_LIMIT_INLINE,
  type AnalyticsClearResult,
  type AnalyticsQueryResult,
  type AnalyticsScope,
  type AnalyticsTimeWindow,
  type BaselineExportReport,
  DEFAULT_UI_PREFS,
  deriveDraftRuleFromHangPattern,
  getTaskCompositeId,
  type HangPatternProfileEntry,
  type HealthFilterKey,
  INLINE_MAX_HEIGHT_PX,
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  MCP_SERVER_FULL_NAME,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  SCHEDULER_DEFAULTS,
  SURFACE_SUBTITLES,
  type SurfaceType,
  type TelemetryTask,
  type ThemeSwatchReading,
  type UiPrefsPatch,
} from "../shared";
import {
  type ActiveViewMode,
  type AnalyticsErrorOperation,
  type RulesErrorOperation,
  type UpdateModelContextResult,
  type UseMcpAppOptions,
  useMcpApp,
} from "./bridge/use-mcp-app";
import type { AttachedContextPillState } from "./components/AttachedContextPillBar";
import { HostDiagnosticsView } from "./components/HostDiagnosticsView";
import { InsightsView } from "./components/InsightsView";
import { LiveLogDrawer } from "./components/LiveLogDrawer";
import { ReadinessCapsuleStrip } from "./components/ReadinessCapsuleStrip";
import { type RulesDraftSeed, RulesView } from "./components/RulesView";
import { SettingsView } from "./components/SettingsView";
import { SurfaceHeader } from "./components/SurfaceHeader";
import { TelemetryWorkspace } from "./components/TelemetryWorkspace";
import { readLiveThemeTokenSwatches } from "./components/ThemeTokenSwatchesCard";
import { I18nProvider, useI18n } from "./i18n/I18nProvider";

export interface AppProps extends UseMcpAppOptions {}

interface LogDrawerState {
  taskId: string;
  taskKey: string;
  logPath: string;
  content: string;
  startOffset: number;
  endOffset: number;
  totalBytes: number;
  hasEarlier: boolean;
  truncated: boolean;
  loadingInitial: boolean;
  loadingEarlier: boolean;
  errorCode: string | null;
  autoFollow: boolean;
  pendingNewBytes: number;
}

const ACTIVE_FOLLOW_STATUSES = new Set(["running", "silent", "pending"]);

function getRootContainerClass(surface: SurfaceType): string {
  if (surface === "inline") {
    return "w-full overflow-x-hidden overflow-y-auto bg-surface-1 text-fg-1";
  }
  return "min-h-screen w-full overflow-x-hidden bg-surface-1 text-fg-1";
}

function getMainContainerClass(surface: SurfaceType, tightInline: boolean): string {
  if (surface === "global") {
    return "mx-auto flex w-full max-w-[960px] min-w-0 flex-col gap-6 p-6";
  }
  if (surface === "inline") {
    return `flex w-full min-w-0 flex-col ${tightInline ? "gap-2 p-2" : "gap-4 p-4"}`;
  }
  return "flex w-full min-w-0 flex-col gap-4 p-4";
}

function toShortErrorCode(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim().slice(0, 48);
  }
  return "LOG_TAIL_ERROR";
}

/**
 * Multi-surface optical shell for AGY Vitals (aux_pane, global, and inline).
 * Supports four mutually exclusive header views (Tasks / Insights / Settings / Host Diagnostics)
 * and decoupled persisted preference defaults (D-13..D-16, Phase 9 D-01..D-03).
 */
export function App(props: AppProps = {}) {
  const [activeView, setActiveView] = useState<ActiveViewMode>("tasks");

  const {
    surface,
    diagnostics,
    telemetry,
    analytics,
    rulesData,
    prefs,
    capabilities,
    hostContext,
    schedulerMetrics,
    documentHidden,
    themeRevision,
    loading,
    telemetryLoading,
    analyticsLoading,
    rulesLoading,
    prefsLoading,
    diagnosticsRefreshing,
    telemetryRefreshing,
    analyticsRefreshing,
    analyticsClearing,
    rulesRefreshing,
    rulesMutating,
    dryRunResult,
    dryRunRunning,
    prefsRefreshing,
    prefsSaving,
    stressRunning,
    retryingConversation,
    errorCode,
    telemetryErrorCode,
    analyticsErrorCode,
    analyticsErrorOperation,
    rulesErrorCode,
    rulesErrorOperation,
    prefsLoadError,
    prefsSaveError,
    connected,
    pinnedConversationId,
    setPinnedConversationId,
    refreshHostSnapshot,
    refreshTelemetry,
    getAnalytics,
    clearAnalytics,
    refreshRules,
    saveRulePack,
    saveLocalRule,
    toggleRule,
    deleteRule,
    testRules,
    refreshPrefs,
    updatePrefs,
    resetPrefs,
    readLogTail,
    retryConversation,
    runStressTest,
    resetStressMetrics,
    openRawLogInAuxPane,
    sendWakeupMessage,
    updateModelContext,
    clearModelContext,
    killProcessTree,
    recordEscalation,
    resetEscalation,
  } = useMcpApp({
    ...props,
    activeView,
  });

  const effectiveView: ActiveViewMode =
    surface === "inline" && (activeView === "settings" || activeView === "rules")
      ? "tasks"
      : activeView;

  const draftSeedSeqRef = useRef(0);
  const [rulesDraftSeed, setRulesDraftSeed] = useState<RulesDraftSeed | null>(null);

  const [analyticsTimeWindow, setAnalyticsTimeWindow] = useState<AnalyticsTimeWindow>("7d");
  const [analyticsScope, setAnalyticsScope] = useState<AnalyticsScope>(() =>
    surface === "global" ? "all" : "current",
  );
  const effectiveAnalyticsScope: AnalyticsScope = surface === "global" ? "all" : analyticsScope;
  const analyticsTopLimit =
    surface === "inline" ? ANALYTICS_TOP_LIMIT_INLINE : ANALYTICS_TOP_LIMIT_DEFAULT;

  const [activeHealthFilter, setActiveHealthFilter] = useState<HealthFilterKey>("all");
  const initializedFromPrefsRef = useRef(false);

  useEffect(() => {
    if (!initializedFromPrefsRef.current && prefs !== null) {
      initializedFromPrefsRef.current = true;
      setActiveHealthFilter(prefs.defaultHealthFilter ?? DEFAULT_UI_PREFS.defaultHealthFilter);
    }
  }, [prefs]);

  const [drawerState, setDrawerState] = useState<LogDrawerState | null>(null);
  const drawerStateRef = useRef<LogDrawerState | null>(null);
  drawerStateRef.current = drawerState;
  const [attachedContext, setAttachedContext] = useState<AttachedContextPillState | null>(null);

  useEffect(() => {
    if (!attachedContext) {
      return;
    }
    if (
      surface === "global" ||
      telemetry?.focusSource !== "host" ||
      (attachedContext.hostConversationId !== undefined &&
        telemetry?.focusedConversationId !== attachedContext.hostConversationId)
    ) {
      setAttachedContext(null);
    }
  }, [attachedContext, surface, telemetry?.focusSource, telemetry?.focusedConversationId]);

  const handleDiagnosticsUpdateModelContext = useCallback(
    async (text: string): Promise<UpdateModelContextResult> => {
      const res = await updateModelContext(text);
      if (res.ok) {
        setAttachedContext(null);
      }
      return res;
    },
    [updateModelContext],
  );

  const handleDiagnosticsClearModelContext =
    useCallback(async (): Promise<UpdateModelContextResult> => {
      const res = await clearModelContext();
      if (res.ok) {
        setAttachedContext(null);
      }
      return res;
    }, [clearModelContext]);

  const selectedTaskId = drawerState?.taskId ?? null;

  const selectedTask = useMemo(() => {
    if (!telemetry || !selectedTaskId) {
      return null;
    }
    return telemetry.tasks.find((task) => getTaskCompositeId(task) === selectedTaskId) ?? null;
  }, [telemetry, selectedTaskId]);

  const inlineMaxHeight = Math.min(
    hostContext.maxHeight ?? INLINE_MAX_HEIGHT_PX,
    INLINE_MAX_HEIGHT_PX,
  );
  const tightInline = surface === "inline" && inlineMaxHeight < INLINE_MAX_HEIGHT_PX;

  const handleRefreshDiagnostics = useCallback(() => {
    void refreshHostSnapshot({ manual: true });
  }, [refreshHostSnapshot]);

  const handleRefreshTelemetry = useCallback(() => {
    void refreshTelemetry({ manual: true });
  }, [refreshTelemetry]);

  const handleReloadPrefs = useCallback(() => {
    void refreshPrefs({ manual: true });
  }, [refreshPrefs]);

  const handleRetryConversation = useCallback(() => {
    void retryConversation();
  }, [retryConversation]);

  const handleRunStressTest = useCallback(() => {
    void runStressTest();
  }, [runStressTest]);

  const handleToggleSettings = useCallback(() => {
    if (surface === "inline") {
      return;
    }
    setActiveView((prev) => {
      const next = prev === "settings" ? "tasks" : "settings";
      if (next === "settings" && prefs === null && connected && capabilities.serverTools) {
        void refreshPrefs();
      }
      return next;
    });
  }, [surface, prefs, connected, capabilities.serverTools, refreshPrefs]);

  const handleToggleDiagnostics = useCallback(() => {
    setActiveView((prev) => {
      const next = prev === "diagnostics" ? "tasks" : "diagnostics";
      if (next === "diagnostics" && diagnostics === null && connected && capabilities.serverTools) {
        void refreshHostSnapshot();
      }
      return next;
    });
  }, [diagnostics, connected, capabilities.serverTools, refreshHostSnapshot]);

  const handleToggleInsights = useCallback(() => {
    const next: ActiveViewMode = activeView === "insights" ? "tasks" : "insights";
    setActiveView(next);
    if (next === "insights" && connected && capabilities.serverTools) {
      void getAnalytics({
        timeWindow: analyticsTimeWindow,
        scope: effectiveAnalyticsScope,
        topLimit: analyticsTopLimit,
      });
    }
  }, [
    activeView,
    connected,
    capabilities.serverTools,
    getAnalytics,
    analyticsTimeWindow,
    effectiveAnalyticsScope,
    analyticsTopLimit,
  ]);

  const handleToggleRules = useCallback(() => {
    if (surface === "inline") {
      return;
    }
    setActiveView((prev) => {
      const next = prev === "rules" ? "tasks" : "rules";
      if (next === "rules" && rulesData === null && connected && capabilities.serverTools) {
        void refreshRules();
      }
      return next;
    });
  }, [surface, rulesData, connected, capabilities.serverTools, refreshRules]);

  const handleRefreshRules = useCallback(() => {
    void refreshRules({ manual: true });
  }, [refreshRules]);

  const handleDraftRuleFromInsights = useCallback(
    (pattern: HangPatternProfileEntry) => {
      if (surface === "inline") {
        return;
      }
      const draftRule = deriveDraftRuleFromHangPattern(pattern);
      const sampleCommand = pattern.sampleCommandRedacted ?? "";
      draftSeedSeqRef.current += 1;
      setRulesDraftSeed({
        id: draftSeedSeqRef.current,
        draftRule,
        sampleCommand,
      });
      setActiveView("rules");
    },
    [surface],
  );

  const handleRefreshAnalytics = useCallback(() => {
    void getAnalytics({
      timeWindow: analyticsTimeWindow,
      scope: effectiveAnalyticsScope,
      topLimit: analyticsTopLimit,
      manual: true,
    });
  }, [getAnalytics, analyticsTimeWindow, effectiveAnalyticsScope, analyticsTopLimit]);

  const handleAnalyticsTimeWindowChange = useCallback(
    (nextWindow: AnalyticsTimeWindow) => {
      setAnalyticsTimeWindow(nextWindow);
      if (connected && capabilities.serverTools) {
        void getAnalytics({
          timeWindow: nextWindow,
          scope: effectiveAnalyticsScope,
          topLimit: analyticsTopLimit,
        });
      }
    },
    [connected, capabilities.serverTools, getAnalytics, effectiveAnalyticsScope, analyticsTopLimit],
  );

  const handleAnalyticsScopeChange = useCallback(
    (nextScope: AnalyticsScope) => {
      const resolvedScope: AnalyticsScope = surface === "global" ? "all" : nextScope;
      setAnalyticsScope(resolvedScope);
      if (connected && capabilities.serverTools) {
        void getAnalytics({
          timeWindow: analyticsTimeWindow,
          scope: resolvedScope,
          topLimit: analyticsTopLimit,
        });
      }
    },
    [
      surface,
      connected,
      capabilities.serverTools,
      getAnalytics,
      analyticsTimeWindow,
      analyticsTopLimit,
    ],
  );

  const handleBackToTasks = useCallback(() => {
    setActiveView("tasks");
  }, []);

  const handleUpdatePrefs = useCallback(
    async (patch: UiPrefsPatch): Promise<boolean> => {
      const ok = await updatePrefs(patch);
      if (ok && patch.defaultHealthFilter !== undefined) {
        setActiveHealthFilter(patch.defaultHealthFilter);
      }
      return ok;
    },
    [updatePrefs],
  );

  const handleResetPrefs = useCallback(async (): Promise<boolean> => {
    const ok = await resetPrefs();
    if (ok) {
      setActiveHealthFilter(DEFAULT_UI_PREFS.defaultHealthFilter);
    }
    return ok;
  }, [resetPrefs]);

  const handleResetEscalation = useCallback(
    async (conversationId?: string): Promise<boolean> => {
      const res = await resetEscalation(conversationId);
      return res?.ok === true;
    },
    [resetEscalation],
  );

  const activeEscalationSessionId = useMemo(() => {
    const targetConvId =
      surface === "aux_pane" && pinnedConversationId
        ? pinnedConversationId
        : telemetry?.focusedConversationId;
    if (!targetConvId || !telemetry) {
      return undefined;
    }
    const focused = telemetry.sessions.find((session) => session.conversationId === targetConvId);
    return focused?.rootConversationId ?? targetConvId;
  }, [surface, pinnedConversationId, telemetry]);

  const defaultAutoFollow = prefs?.autoFollowDefault ?? DEFAULT_UI_PREFS.autoFollowDefault;
  const defaultWrapLines = prefs?.wrapLinesDefault ?? DEFAULT_UI_PREFS.wrapLinesDefault;
  const collapseTerminalDefault =
    prefs?.collapseTerminalDefault ?? DEFAULT_UI_PREFS.collapseTerminalDefault;

  const loadInitialTailForTask = useCallback(
    async (task: TelemetryTask) => {
      const taskId = getTaskCompositeId(task);
      const logPath = task.logPath ?? "";
      if (!logPath) {
        const emptyState: LogDrawerState = {
          taskId,
          taskKey: task.taskKey,
          logPath: "",
          content: "",
          startOffset: 0,
          endOffset: 0,
          totalBytes: 0,
          hasEarlier: false,
          truncated: false,
          loadingInitial: false,
          loadingEarlier: false,
          errorCode: null,
          autoFollow: defaultAutoFollow,
          pendingNewBytes: 0,
        };
        drawerStateRef.current = emptyState;
        setDrawerState(emptyState);
        return;
      }

      const initialState: LogDrawerState = {
        taskId,
        taskKey: task.taskKey,
        logPath,
        content: "",
        startOffset: 0,
        endOffset: 0,
        totalBytes: task.logBytes,
        hasEarlier: false,
        truncated: false,
        loadingInitial: true,
        loadingEarlier: false,
        errorCode: null,
        autoFollow: defaultAutoFollow,
        pendingNewBytes: 0,
      };
      drawerStateRef.current = initialState;
      setDrawerState(initialState);

      try {
        const res = await readLogTail(
          {
            logPath,
            mode: "tail",
            chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
          },
          taskId,
        );
        if (drawerStateRef.current?.taskId !== taskId) {
          return;
        }
        if (!res.ok) {
          setDrawerState((prev) =>
            prev && prev.taskId === taskId
              ? {
                  ...prev,
                  loadingInitial: false,
                  errorCode: res.errorCode ?? "READ_ERROR",
                }
              : prev,
          );
          return;
        }
        setDrawerState((prev) =>
          prev && prev.taskId === taskId
            ? {
                ...prev,
                content: res.content,
                startOffset: res.startOffset,
                endOffset: res.endOffset,
                totalBytes: res.totalBytes,
                hasEarlier: res.hasEarlier,
                truncated: res.truncated,
                loadingInitial: false,
                errorCode: null,
                pendingNewBytes: 0,
              }
            : prev,
        );
      } catch (error) {
        if (drawerStateRef.current?.taskId !== taskId) {
          return;
        }
        setDrawerState((prev) =>
          prev && prev.taskId === taskId
            ? {
                ...prev,
                loadingInitial: false,
                errorCode: toShortErrorCode(error),
              }
            : prev,
        );
      }
    },
    [readLogTail, defaultAutoFollow],
  );

  const handleSelectTask = useCallback(
    (task: TelemetryTask | null) => {
      if (!task) {
        drawerStateRef.current = null;
        setDrawerState(null);
        return;
      }
      void loadInitialTailForTask(task);
    },
    [loadInitialTailForTask],
  );

  const handleLoadEarlier = useCallback(async () => {
    const current = drawerStateRef.current;
    if (
      !current?.logPath ||
      current.loadingInitial ||
      current.loadingEarlier ||
      !current.hasEarlier
    ) {
      return;
    }

    const requestCursor = current.startOffset;
    const requestTaskId = current.taskId;
    setDrawerState((prev) =>
      prev && prev.taskId === requestTaskId ? { ...prev, loadingEarlier: true } : prev,
    );

    try {
      const res = await readLogTail(
        {
          logPath: current.logPath,
          mode: "earlier",
          cursorOffset: requestCursor,
          chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
        },
        requestTaskId,
      );
      if (drawerStateRef.current?.taskId !== requestTaskId) {
        return;
      }
      if (!res.ok) {
        setDrawerState((prev) =>
          prev && prev.taskId === requestTaskId
            ? {
                ...prev,
                loadingEarlier: false,
                errorCode: res.errorCode ?? "READ_ERROR",
              }
            : prev,
        );
        return;
      }
      setDrawerState((prev) =>
        prev && prev.taskId === requestTaskId
          ? {
              ...prev,
              content: `${res.content}${prev.content}`,
              startOffset: res.startOffset,
              hasEarlier: res.hasEarlier,
              totalBytes: Math.max(prev.totalBytes, res.totalBytes),
              loadingEarlier: false,
              errorCode: null,
            }
          : prev,
      );
    } catch (error) {
      if (drawerStateRef.current?.taskId !== requestTaskId) {
        return;
      }
      setDrawerState((prev) =>
        prev && prev.taskId === requestTaskId
          ? {
              ...prev,
              loadingEarlier: false,
              errorCode: toShortErrorCode(error),
            }
          : prev,
      );
    }
  }, [readLogTail]);

  const pollLogFollow = useCallback(
    async (taskId: string, logPath: string, cursorOffset: number) => {
      try {
        const res = await readLogTail(
          {
            logPath,
            mode: "follow",
            cursorOffset,
            chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
          },
          taskId,
        );
        if (drawerStateRef.current?.taskId !== taskId) {
          return;
        }
        if (!res.ok) {
          setDrawerState((prev) =>
            prev && prev.taskId === taskId
              ? { ...prev, errorCode: res.errorCode ?? "READ_ERROR" }
              : prev,
          );
          return;
        }
        setDrawerState((prev) => {
          if (!prev || prev.taskId !== taskId) {
            return prev;
          }
          if (res.truncated) {
            return {
              ...prev,
              content: res.content,
              startOffset: res.startOffset,
              endOffset: res.endOffset,
              totalBytes: res.totalBytes,
              hasEarlier: res.hasEarlier,
              truncated: true,
              pendingNewBytes: 0,
              errorCode: null,
            };
          }
          const hasNewBytes = res.endOffset > prev.endOffset || res.content.length > 0;
          if (!hasNewBytes && res.totalBytes === prev.totalBytes) {
            return prev;
          }
          return {
            ...prev,
            content: hasNewBytes ? `${prev.content}${res.content}` : prev.content,
            endOffset: Math.max(prev.endOffset, res.endOffset),
            totalBytes: Math.max(prev.totalBytes, res.totalBytes),
            truncated: false,
            pendingNewBytes: 0,
            errorCode: null,
          };
        });
      } catch (error) {
        if (drawerStateRef.current?.taskId !== taskId) {
          return;
        }
        setDrawerState((prev) =>
          prev && prev.taskId === taskId ? { ...prev, errorCode: toShortErrorCode(error) } : prev,
        );
      }
    },
    [readLogTail],
  );

  const handleAutoFollowChange = useCallback(
    (next: boolean) => {
      setDrawerState((prev) => {
        if (!prev) {
          return prev;
        }
        return {
          ...prev,
          autoFollow: next,
          pendingNewBytes: next ? 0 : prev.pendingNewBytes,
        };
      });
      const current = drawerStateRef.current;
      if (next && current?.logPath && !current.loadingInitial) {
        void pollLogFollow(current.taskId, current.logPath, current.endOffset);
      }
    },
    [pollLogFollow],
  );

  // Follow polling cadence: 1500ms active, 5000ms terminal, 10000ms hidden.
  const followIntervalMs = useMemo(() => {
    if (documentHidden) {
      return SCHEDULER_DEFAULTS.HIDDEN_POLL_MS;
    }
    if (selectedTask && ACTIVE_FOLLOW_STATUSES.has(selectedTask.status)) {
      return SCHEDULER_DEFAULTS.LOG_FOLLOW_ACTIVE_MS;
    }
    return SCHEDULER_DEFAULTS.LOG_FOLLOW_TERMINAL_MS;
  }, [documentHidden, selectedTask]);

  const shouldFollowLog =
    connected &&
    capabilities.serverTools &&
    effectiveView === "tasks" &&
    Boolean(drawerState?.autoFollow) &&
    !drawerState?.loadingInitial &&
    (drawerState?.logPath.length ?? 0) > 0;

  useEffect(() => {
    if (!shouldFollowLog) {
      return;
    }

    const timer = setInterval(() => {
      const current = drawerStateRef.current;
      if (!current?.autoFollow || !current.logPath || current.loadingInitial) {
        return;
      }
      void pollLogFollow(current.taskId, current.logPath, current.endOffset);
    }, followIntervalMs);

    return () => {
      clearInterval(timer);
    };
  }, [shouldFollowLog, followIntervalMs, pollLogFollow]);

  const effectivePendingNewBytes = useMemo(() => {
    if (!drawerState || drawerState.autoFollow) {
      return 0;
    }
    const deltaFromTask = selectedTask
      ? Math.max(0, selectedTask.logBytes - drawerState.endOffset)
      : 0;
    return Math.max(drawerState.pendingNewBytes, deltaFromTask);
  }, [drawerState, selectedTask]);

  const buildExportReport = useCallback(
    (themeSwatches?: ThemeSwatchReading[]): BaselineExportReport => ({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      plugin: {
        name: PLUGIN_NAME,
        displayName: PLUGIN_DISPLAY_NAME,
        version: PLUGIN_VERSION,
        serverName: MCP_SERVER_FULL_NAME,
      },
      surface,
      surfaceSubtitle: SURFACE_SUBTITLES[surface],
      diagnostics,
      capabilities,
      hostContext,
      themeSwatches:
        themeSwatches && themeSwatches.length > 0 ? themeSwatches : readLiveThemeTokenSwatches(),
      scheduler: schedulerMetrics,
    }),
    [surface, diagnostics, capabilities, hostContext, schedulerMetrics],
  );

  const headerLoading =
    effectiveView === "diagnostics"
      ? diagnosticsRefreshing
      : effectiveView === "settings"
        ? prefsRefreshing
        : effectiveView === "insights"
          ? analyticsRefreshing
          : effectiveView === "rules"
            ? rulesRefreshing
            : telemetryRefreshing;
  const headerOnRefresh =
    effectiveView === "diagnostics"
      ? handleRefreshDiagnostics
      : effectiveView === "settings"
        ? handleReloadPrefs
        : effectiveView === "insights"
          ? handleRefreshAnalytics
          : effectiveView === "rules"
            ? handleRefreshRules
            : handleRefreshTelemetry;

  return (
    <I18nProvider
      localePref={prefs?.locale ?? DEFAULT_UI_PREFS.locale}
      hostLocale={hostContext.locale}
    >
      <AppShell
        surface={surface}
        inlineMaxHeight={inlineMaxHeight}
        tightInline={tightInline}
        hostContext={hostContext}
        effectiveView={effectiveView}
        headerLoading={headerLoading}
        headerOnRefresh={headerOnRefresh}
        handleToggleInsights={handleToggleInsights}
        handleToggleRules={handleToggleRules}
        handleToggleSettings={handleToggleSettings}
        handleToggleDiagnostics={handleToggleDiagnostics}
        capabilities={capabilities}
        telemetry={telemetry}
        analytics={analytics}
        analyticsTimeWindow={analyticsTimeWindow}
        effectiveAnalyticsScope={effectiveAnalyticsScope}
        analyticsLoading={analyticsLoading}
        analyticsRefreshing={analyticsRefreshing}
        analyticsClearing={analyticsClearing}
        analyticsErrorCode={analyticsErrorCode}
        analyticsErrorOperation={analyticsErrorOperation}
        handleAnalyticsTimeWindowChange={handleAnalyticsTimeWindowChange}
        handleAnalyticsScopeChange={handleAnalyticsScopeChange}
        handleRefreshAnalytics={handleRefreshAnalytics}
        clearAnalytics={clearAnalytics}
        handleDraftRuleFromInsights={handleDraftRuleFromInsights}
        rulesData={rulesData}
        rulesLoading={rulesLoading}
        rulesRefreshing={rulesRefreshing}
        rulesMutating={rulesMutating}
        rulesErrorCode={rulesErrorCode}
        rulesErrorOperation={rulesErrorOperation}
        dryRunResult={dryRunResult}
        dryRunRunning={dryRunRunning}
        rulesDraftSeed={rulesDraftSeed}
        handleRefreshRules={handleRefreshRules}
        saveRulePack={saveRulePack}
        saveLocalRule={saveLocalRule}
        toggleRule={toggleRule}
        deleteRule={deleteRule}
        testRules={testRules}
        retryingConversation={retryingConversation}
        handleRetryConversation={handleRetryConversation}
        diagnostics={diagnostics}
        schedulerMetrics={schedulerMetrics}
        loading={loading}
        themeRevision={themeRevision}
        diagnosticsRefreshing={diagnosticsRefreshing}
        stressRunning={stressRunning}
        errorCode={errorCode}
        handleRefreshDiagnostics={handleRefreshDiagnostics}
        handleRunStressTest={handleRunStressTest}
        resetStressMetrics={resetStressMetrics}
        buildExportReport={buildExportReport}
        prefs={prefs}
        prefsLoading={prefsLoading}
        prefsSaving={prefsSaving}
        prefsLoadError={prefsLoadError}
        prefsSaveError={prefsSaveError}
        handleBackToTasks={handleBackToTasks}
        handleReloadPrefs={handleReloadPrefs}
        handleUpdatePrefs={handleUpdatePrefs}
        handleResetPrefs={handleResetPrefs}
        activeEscalationSessionId={activeEscalationSessionId}
        handleResetEscalation={handleResetEscalation}
        telemetryLoading={telemetryLoading}
        telemetryRefreshing={telemetryRefreshing}
        telemetryErrorCode={telemetryErrorCode}
        selectedTaskId={selectedTaskId}
        handleSelectTask={handleSelectTask}
        handleRefreshTelemetry={handleRefreshTelemetry}
        activeHealthFilter={activeHealthFilter}
        setActiveHealthFilter={setActiveHealthFilter}
        collapseTerminalDefault={collapseTerminalDefault}
        killProcessTree={killProcessTree}
        openRawLogInAuxPane={openRawLogInAuxPane}
        sendWakeupMessage={sendWakeupMessage}
        updateModelContext={updateModelContext}
        clearModelContext={clearModelContext}
        handleDiagnosticsUpdateModelContext={handleDiagnosticsUpdateModelContext}
        handleDiagnosticsClearModelContext={handleDiagnosticsClearModelContext}
        attachedContext={attachedContext}
        setAttachedContext={setAttachedContext}
        recordEscalation={recordEscalation}
        resetEscalation={resetEscalation}
        readLogTail={readLogTail}
        pinnedConversationId={pinnedConversationId}
        setPinnedConversationId={setPinnedConversationId}
        drawerState={drawerState}
        defaultWrapLines={defaultWrapLines}
        effectivePendingNewBytes={effectivePendingNewBytes}
        handleAutoFollowChange={handleAutoFollowChange}
        handleLoadEarlier={handleLoadEarlier}
        loadInitialTailForTask={loadInitialTailForTask}
      />
    </I18nProvider>
  );
}

interface AppShellProps {
  surface: SurfaceType;
  inlineMaxHeight: number;
  tightInline: boolean;
  hostContext: ReturnType<typeof useMcpApp>["hostContext"];
  effectiveView: ActiveViewMode;
  headerLoading: boolean;
  headerOnRefresh: () => void;
  handleToggleInsights: () => void;
  handleToggleRules: () => void;
  handleToggleSettings: () => void;
  handleToggleDiagnostics: () => void;
  capabilities: ReturnType<typeof useMcpApp>["capabilities"];
  telemetry: ReturnType<typeof useMcpApp>["telemetry"];
  analytics: AnalyticsQueryResult | null;
  analyticsTimeWindow: AnalyticsTimeWindow;
  effectiveAnalyticsScope: AnalyticsScope;
  analyticsLoading: boolean;
  analyticsRefreshing: boolean;
  analyticsClearing: boolean;
  analyticsErrorCode: string | null;
  analyticsErrorOperation: AnalyticsErrorOperation | null;
  handleAnalyticsTimeWindowChange: (next: AnalyticsTimeWindow) => void;
  handleAnalyticsScopeChange: (next: AnalyticsScope) => void;
  handleRefreshAnalytics: () => void;
  clearAnalytics: () => Promise<AnalyticsClearResult | null>;
  handleDraftRuleFromInsights: (pattern: HangPatternProfileEntry) => void;
  rulesData: ReturnType<typeof useMcpApp>["rulesData"];
  rulesLoading: boolean;
  rulesRefreshing: boolean;
  rulesMutating: boolean;
  rulesErrorCode: string | null;
  rulesErrorOperation: RulesErrorOperation | null;
  dryRunResult: ReturnType<typeof useMcpApp>["dryRunResult"];
  dryRunRunning: boolean;
  rulesDraftSeed: RulesDraftSeed | null;
  handleRefreshRules: () => void;
  saveRulePack: ReturnType<typeof useMcpApp>["saveRulePack"];
  saveLocalRule: ReturnType<typeof useMcpApp>["saveLocalRule"];
  toggleRule: ReturnType<typeof useMcpApp>["toggleRule"];
  deleteRule: ReturnType<typeof useMcpApp>["deleteRule"];
  testRules: ReturnType<typeof useMcpApp>["testRules"];
  retryingConversation: boolean;
  handleRetryConversation: () => void;
  diagnostics: ReturnType<typeof useMcpApp>["diagnostics"];
  schedulerMetrics: ReturnType<typeof useMcpApp>["schedulerMetrics"];
  loading: boolean;
  themeRevision: number;
  diagnosticsRefreshing: boolean;
  stressRunning: boolean;
  errorCode: string | null;
  handleRefreshDiagnostics: () => void;
  handleRunStressTest: () => void;
  resetStressMetrics: () => void;
  buildExportReport: (themeSwatches?: ThemeSwatchReading[]) => BaselineExportReport;
  prefs: ReturnType<typeof useMcpApp>["prefs"];
  prefsLoading: boolean;
  prefsSaving: boolean;
  prefsLoadError: string | null;
  prefsSaveError: string | null;
  handleBackToTasks: () => void;
  handleReloadPrefs: () => void;
  handleUpdatePrefs: (patch: UiPrefsPatch) => Promise<boolean>;
  handleResetPrefs: () => Promise<boolean>;
  activeEscalationSessionId: string | undefined;
  handleResetEscalation: (conversationId?: string) => Promise<boolean>;
  telemetryLoading: boolean;
  telemetryRefreshing: boolean;
  telemetryErrorCode: string | null;
  selectedTaskId: string | null;
  handleSelectTask: (task: TelemetryTask | null) => void;
  handleRefreshTelemetry: () => void;
  activeHealthFilter: HealthFilterKey;
  setActiveHealthFilter: (next: HealthFilterKey) => void;
  collapseTerminalDefault: boolean;
  killProcessTree: ReturnType<typeof useMcpApp>["killProcessTree"];
  openRawLogInAuxPane: ReturnType<typeof useMcpApp>["openRawLogInAuxPane"];
  sendWakeupMessage: ReturnType<typeof useMcpApp>["sendWakeupMessage"];
  updateModelContext: ReturnType<typeof useMcpApp>["updateModelContext"];
  clearModelContext: ReturnType<typeof useMcpApp>["clearModelContext"];
  handleDiagnosticsUpdateModelContext: (text: string) => Promise<UpdateModelContextResult>;
  handleDiagnosticsClearModelContext: () => Promise<UpdateModelContextResult>;
  attachedContext: AttachedContextPillState | null;
  setAttachedContext: (next: AttachedContextPillState | null) => void;
  recordEscalation: ReturnType<typeof useMcpApp>["recordEscalation"];
  resetEscalation: ReturnType<typeof useMcpApp>["resetEscalation"];
  readLogTail: ReturnType<typeof useMcpApp>["readLogTail"];
  pinnedConversationId: string;
  setPinnedConversationId: (conversationId: string) => void;
  drawerState: LogDrawerState | null;
  defaultWrapLines: boolean;
  effectivePendingNewBytes: number;
  handleAutoFollowChange: (next: boolean) => void;
  handleLoadEarlier: () => Promise<void>;
  loadInitialTailForTask: (task: TelemetryTask) => Promise<void>;
}

function AppShell({
  surface,
  inlineMaxHeight,
  tightInline,
  hostContext,
  effectiveView,
  headerLoading,
  headerOnRefresh,
  handleToggleInsights,
  handleToggleRules,
  handleToggleSettings,
  handleToggleDiagnostics,
  capabilities,
  telemetry,
  analytics,
  analyticsTimeWindow,
  effectiveAnalyticsScope,
  analyticsLoading,
  analyticsRefreshing,
  analyticsClearing,
  analyticsErrorCode,
  analyticsErrorOperation,
  handleAnalyticsTimeWindowChange,
  handleAnalyticsScopeChange,
  handleRefreshAnalytics,
  clearAnalytics,
  handleDraftRuleFromInsights,
  rulesData,
  rulesLoading,
  rulesRefreshing,
  rulesMutating,
  rulesErrorCode,
  rulesErrorOperation,
  dryRunResult,
  dryRunRunning,
  rulesDraftSeed,
  handleRefreshRules,
  saveRulePack,
  saveLocalRule,
  toggleRule,
  deleteRule,
  testRules,
  retryingConversation,
  handleRetryConversation,
  diagnostics,
  schedulerMetrics,
  loading,
  themeRevision,
  diagnosticsRefreshing,
  stressRunning,
  errorCode,
  handleRefreshDiagnostics,
  handleRunStressTest,
  resetStressMetrics,
  buildExportReport,
  prefs,
  prefsLoading,
  prefsSaving,
  prefsLoadError,
  prefsSaveError,
  handleBackToTasks,
  handleReloadPrefs,
  handleUpdatePrefs,
  handleResetPrefs,
  activeEscalationSessionId,
  handleResetEscalation,
  telemetryLoading,
  telemetryRefreshing,
  telemetryErrorCode,
  selectedTaskId,
  handleSelectTask,
  handleRefreshTelemetry,
  activeHealthFilter,
  setActiveHealthFilter,
  collapseTerminalDefault,
  killProcessTree,
  openRawLogInAuxPane,
  sendWakeupMessage,
  updateModelContext,
  clearModelContext,
  handleDiagnosticsUpdateModelContext,
  handleDiagnosticsClearModelContext,
  attachedContext,
  setAttachedContext,
  recordEscalation,
  resetEscalation,
  readLogTail,
  pinnedConversationId,
  setPinnedConversationId,
  drawerState,
  defaultWrapLines,
  effectivePendingNewBytes,
  handleAutoFollowChange,
  handleLoadEarlier,
  loadInitialTailForTask,
}: AppShellProps) {
  const { t } = useI18n();
  const headerRefreshLabel =
    effectiveView === "diagnostics"
      ? t("header.refreshDiagnostics")
      : effectiveView === "settings"
        ? t("header.reloadPrefs")
        : effectiveView === "insights"
          ? t("header.refreshAnalytics")
          : effectiveView === "rules"
            ? t("header.refreshRules")
            : t("header.refreshTelemetry");

  return (
    <div
      data-surface={surface}
      className={getRootContainerClass(surface)}
      style={surface === "inline" ? { maxHeight: `${inlineMaxHeight}px` } : undefined}
    >
      <SurfaceHeader
        surface={surface}
        theme={hostContext.theme}
        activeView={effectiveView}
        loading={headerLoading}
        onRefresh={headerOnRefresh}
        onToggleInsights={handleToggleInsights}
        onToggleRules={handleToggleRules}
        onToggleSettings={handleToggleSettings}
        onToggleDiagnostics={handleToggleDiagnostics}
        capabilities={capabilities}
        conversationStatus={telemetry?.conversationStatus}
        retryingConversation={retryingConversation}
        onRetryConversation={handleRetryConversation}
        refreshLabel={headerRefreshLabel}
      />

      <main className={getMainContainerClass(surface, tightInline)}>
        {effectiveView === "diagnostics" ? (
          <>
            <ReadinessCapsuleStrip
              surface={surface}
              diagnostics={diagnostics}
              capabilities={capabilities}
              schedulerMetrics={schedulerMetrics}
              loading={loading}
            />

            <HostDiagnosticsView
              surface={surface}
              diagnostics={diagnostics}
              capabilities={capabilities}
              hostContext={hostContext}
              schedulerMetrics={schedulerMetrics}
              themeRevision={themeRevision}
              loading={loading}
              refreshing={diagnosticsRefreshing}
              stressRunning={stressRunning}
              errorCode={errorCode}
              onRefresh={handleRefreshDiagnostics}
              onRunStressTest={handleRunStressTest}
              onResetMetrics={resetStressMetrics}
              buildExportReport={buildExportReport}
              onUpdateModelContext={handleDiagnosticsUpdateModelContext}
              onClearModelContext={handleDiagnosticsClearModelContext}
            />
          </>
        ) : effectiveView === "insights" ? (
          <InsightsView
            surface={surface}
            analytics={analytics}
            timeWindow={analyticsTimeWindow}
            scope={effectiveAnalyticsScope}
            loading={analyticsLoading}
            refreshing={analyticsRefreshing}
            clearing={analyticsClearing}
            errorCode={analyticsErrorCode}
            errorOperation={analyticsErrorOperation}
            onTimeWindowChange={handleAnalyticsTimeWindowChange}
            onScopeChange={handleAnalyticsScopeChange}
            onRefresh={handleRefreshAnalytics}
            onClearAnalytics={clearAnalytics}
            onDraftRule={surface !== "inline" ? handleDraftRuleFromInsights : undefined}
          />
        ) : effectiveView === "rules" ? (
          <RulesView
            surface={surface}
            rulesData={rulesData}
            loading={rulesLoading}
            refreshing={rulesRefreshing}
            mutating={rulesMutating}
            errorCode={rulesErrorCode}
            errorOperation={rulesErrorOperation}
            dryRunResult={dryRunResult}
            dryRunRunning={dryRunRunning}
            draftSeed={rulesDraftSeed}
            onRefresh={handleRefreshRules}
            onSaveRulePack={saveRulePack}
            onSaveLocalRule={saveLocalRule}
            onToggleRule={toggleRule}
            onDeleteRule={deleteRule}
            onTestRules={testRules}
          />
        ) : effectiveView === "settings" ? (
          <SettingsView
            surface={surface}
            prefs={prefs}
            hostLocale={hostContext.locale}
            loading={prefsLoading}
            saving={prefsSaving}
            loadError={prefsLoadError}
            saveError={prefsSaveError}
            onBackToTasks={handleBackToTasks}
            onReloadPrefs={handleReloadPrefs}
            onUpdatePrefs={handleUpdatePrefs}
            onResetPrefs={handleResetPrefs}
            escalationState={telemetry?.escalation}
            activeConversationId={activeEscalationSessionId}
            onResetEscalation={handleResetEscalation}
          />
        ) : (
          <TelemetryWorkspace
            surface={surface}
            hostContext={hostContext}
            snapshot={telemetry}
            loading={telemetryLoading}
            refreshing={telemetryRefreshing}
            errorCode={telemetryErrorCode}
            selectedTaskId={selectedTaskId}
            onSelectTask={handleSelectTask}
            onRefresh={handleRefreshTelemetry}
            capabilities={capabilities}
            activeHealthFilter={activeHealthFilter}
            onHealthFilterChange={setActiveHealthFilter}
            collapseTerminalDefault={collapseTerminalDefault}
            onKillProcessTree={killProcessTree}
            onOpenRawLogInAuxPane={openRawLogInAuxPane}
            onSendWakeupMessage={sendWakeupMessage}
            onRecordEscalation={recordEscalation}
            onResetEscalation={resetEscalation}
            onReadLogTail={readLogTail}
            pinnedSessionId={pinnedConversationId}
            onPinSessionChange={setPinnedConversationId}
            drawerContentTaskId={drawerState?.taskId ?? null}
            drawerContentText={drawerState?.content ?? ""}
            defaultContextGranularity={
              prefs?.contextAttachGranularity ?? DEFAULT_UI_PREFS.contextAttachGranularity
            }
            attachedContext={attachedContext}
            onAttachedContextChange={setAttachedContext}
            onUpdateModelContext={updateModelContext}
            onClearModelContext={clearModelContext}
            renderDrawer={(task, drawerOptions) => {
              const current = drawerState;
              if (!current || current.taskId !== getTaskCompositeId(task)) {
                return null;
              }
              return (
                <LiveLogDrawer
                  task={task}
                  surface={surface}
                  layoutMode={drawerOptions.mode}
                  inlineMaxHeightPx={drawerOptions.inlineMaxHeightPx}
                  content={current.content}
                  startOffset={current.startOffset}
                  endOffset={current.endOffset}
                  totalBytes={current.totalBytes}
                  hasEarlier={current.hasEarlier}
                  truncated={current.truncated}
                  loadingInitial={current.loadingInitial}
                  loadingEarlier={current.loadingEarlier}
                  errorCode={current.errorCode}
                  autoFollow={current.autoFollow}
                  wrapLines={defaultWrapLines}
                  pendingNewBytes={effectivePendingNewBytes}
                  onAutoFollowChange={handleAutoFollowChange}
                  onLoadEarlier={() => {
                    void handleLoadEarlier();
                  }}
                  onRefresh={() => {
                    handleRefreshTelemetry();
                    void loadInitialTailForTask(task);
                  }}
                  onClose={drawerOptions.onClose}
                  onCopyJsonReport={drawerOptions.onCopyJsonReport}
                  copiedJsonFeedback={drawerOptions.copiedJsonFeedback}
                  canOpenRawLog={drawerOptions.canOpenRawLog}
                  onOpenRawLog={drawerOptions.onOpenRawLog}
                  clipboardFallback={drawerOptions.clipboardFallback}
                  onDismissClipboardFallback={drawerOptions.onDismissClipboardFallback}
                />
              );
            }}
          />
        )}
      </main>
    </div>
  );
}
