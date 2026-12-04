import type {
  App as McpApp,
  McpUiHostCapabilities,
  McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AnalyticsClearResult,
  type AnalyticsQueryResult,
  BUILTIN_HYGIENE_RULES,
  buildRedactedEnvRecord,
  type ConversationServiceStatus,
  DEFAULT_UI_PREFS,
  type EntrypointToolResult,
  type EscalationSnapshotState,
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
import { registerLocalePack, resetLocaleRegistryForTests } from "../../src/shared/i18n";
import { App } from "../../src/ui/App";

const SECRET_TOKEN = "super-secret-csrf-token-i18n-999";
const SAMPLE_LOG_PATH =
  "C:\\Users\\Alice Smith\\.gemini\\antigravity\\brain\\conv-1111\\tasks\\task-7.log";
const SAMPLE_LOG_URI =
  "file:///C:/Users/Alice%20Smith/.gemini/antigravity/brain/conv-1111/tasks/task-7.log";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommandDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");
const originalNavigatorLanguageDescriptor = Object.getOwnPropertyDescriptor(navigator, "language");
const originalDocumentHiddenDescriptor = Object.getOwnPropertyDescriptor(document, "hidden");

afterEach(() => {
  cleanup();
  resetLocaleRegistryForTests();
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
  if (originalNavigatorLanguageDescriptor) {
    Object.defineProperty(navigator, "language", originalNavigatorLanguageDescriptor);
  }
  if (originalDocumentHiddenDescriptor) {
    Object.defineProperty(document, "hidden", originalDocumentHiddenDescriptor);
  } else {
    Reflect.deleteProperty(document, "hidden");
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeDiagnostics(surface: SurfaceType): HostDiagnosticsReport {
  const env = buildRedactedEnvRecord({
    ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
    ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    PLUGIN_ROOT: "C:\\Users\\Alice Smith\\.gemini\\config\\plugins\\agy-vitals",
    PLUGIN_DATA: "C:\\Users\\Alice Smith\\.gemini\\antigravity\\plugin_data\\agy-vitals",
  });

  return {
    schemaVersion: 1,
    generatedAt: "2026-12-02T08:00:00.000Z",
    surface,
    server: {
      capturedAt: "2026-12-02T08:00:00.000Z",
      platform: "win32",
      nodeVersion: "v24.22.1",
      serverName: "agy-vitals_core",
      pluginVersion: PLUGIN_VERSION,
      pluginDataDir: "C:\\Users\\Alice Smith\\.gemini\\antigravity\\plugin_data\\agy-vitals",
      env,
    },
    hookProbe: {
      schemaVersion: 1,
      capturedAt: "2026-12-02T07:59:58.000Z",
      hookEventName: "PreToolUse",
      platform: "win32",
      nodeVersion: "v24.22.1",
      durationMs: 4.5,
      env,
    },
    hookProbeStatus: "synced",
  };
}

function makeEntrypointResult(surface: SurfaceType): EntrypointToolResult {
  return {
    surface,
    surfaceSubtitle: SURFACE_SUBTITLES[surface],
    diagnostics: makeDiagnostics(surface),
  };
}

function makeRichTelemetrySnapshot(): TelemetrySnapshot {
  const convId = "conv-1111-2222-3333";
  const otherConvId = "conv-4444-5555-6666";

  const deadlockTask: TelemetryTask = {
    taskKey: "conv-1111/task-7",
    conversationId: convId,
    taskStepIndex: 7,
    title: "Stuck Dev Server",
    commandLine: "node server.js",
    startedAt: "2026-12-02T07:50:00.000Z",
    status: "silent",
    logPath: SAMPLE_LOG_PATH,
    logFileUri: SAMPLE_LOG_URI,
    logExists: true,
    logBytes: 65_536,
    lastLogGrowthAt: "2026-12-02T07:55:00.000Z",
    quietDurationMs: 57_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "SUSPECTED_DEADLOCK",
      rootCause: "GRANDCHILD_HANDLE_LEAK",
      wakeupNeeded: true,
      wakeupReason: "deadlock_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      processTree: {
        rootPid: 18420,
        rootName: "node.exe",
        rootCreationDateIso: "2026-12-02T07:50:01.000Z",
        rootCommandLineRedacted: "node C:\\Users\\<USER>\\app\\server.js",
        descendantPids: [19102],
        orphanPids: [19102],
        pidCreationDates: {
          "18420": "2026-12-02T07:50:01.000Z",
          "19102": "2026-12-02T07:50:02.000Z",
        },
        totalProcessCount: 2,
        hasOrphanGrandchild: true,
      },
      listeningPorts: [
        { localAddress: "127.0.0.1", localPort: 3000, owningProcess: 19102, state: "Listen" },
      ],
      consecutiveZeroGrowth: 2,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const activeTask: TelemetryTask = {
    taskKey: "conv-1111/task-2",
    conversationId: convId,
    taskStepIndex: 2,
    title: "Compile Bundle",
    commandLine: "npm run build",
    startedAt: "2026-12-02T07:58:00.000Z",
    status: "running",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 4096,
    lastLogGrowthAt: "2026-12-02T07:59:59.000Z",
    quietDurationMs: 1_000,
    recentBytesPerSec: 512,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "running",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "ACTIVE",
      wakeupNeeded: false,
      probeMode: "win32_cim",
      probeConfidence: "high",
      listeningPorts: [],
      consecutiveZeroGrowth: 0,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const silentTask: TelemetryTask = {
    taskKey: "conv-1111/task-3",
    conversationId: convId,
    taskStepIndex: 3,
    title: "Compute Matrix",
    commandLine: "python compute.py",
    startedAt: "2026-12-02T07:57:00.000Z",
    status: "silent",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 2048,
    lastLogGrowthAt: "2026-12-02T07:59:40.000Z",
    quietDurationMs: 20_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "SILENT_COMPUTING",
      rootCause: "STDOUT_BUFFERING",
      wakeupNeeded: false,
      probeMode: "win32_cim",
      probeConfidence: "medium",
      listeningPorts: [],
      consecutiveZeroGrowth: 1,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const approvalTask: TelemetryTask = {
    taskKey: "conv-1111/task-4",
    conversationId: convId,
    taskStepIndex: 4,
    title: "Approve Deploy",
    commandLine: "deploy.ps1",
    startedAt: "2026-12-02T07:56:00.000Z",
    status: "pending",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 1024,
    lastLogGrowthAt: "2026-12-02T07:56:05.000Z",
    quietDurationMs: 12_000,
    recentBytesPerSec: 0,
    isApprovalPending: true,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "pending",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "NEEDS_APPROVAL",
      rootCause: "APPROVAL_GATE",
      wakeupNeeded: false,
      probeMode: "noop_fallback",
      probeConfidence: "medium",
      listeningPorts: [],
      consecutiveZeroGrowth: 1,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const zombieTask: TelemetryTask = {
    taskKey: "conv-1111/task-5",
    conversationId: convId,
    taskStepIndex: 5,
    title: "Stale Worker",
    commandLine: "worker.exe",
    startedAt: "2026-12-02T07:45:00.000Z",
    status: "silent",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 512,
    lastLogGrowthAt: "2026-12-02T07:46:00.000Z",
    quietDurationMs: 90_000,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "silent",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "ZOMBIE_STALE",
      rootCause: "PROCESS_EXITED_STALE_STATE",
      wakeupNeeded: true,
      wakeupReason: "zombie_stale_detected",
      probeMode: "win32_cim",
      probeConfidence: "high",
      listeningPorts: [],
      consecutiveZeroGrowth: 3,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const completedTaskWithDiscrepancy: TelemetryTask = {
    taskKey: "conv-1111/task-1",
    conversationId: convId,
    taskStepIndex: 1,
    title: "Finished Migration",
    commandLine: "node migrate.js",
    startedAt: "2026-12-02T07:40:00.000Z",
    finishedAt: "2026-12-02T07:41:00.000Z",
    exitCode: 0,
    status: "completed",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 2048,
    lastLogGrowthAt: "2026-12-02T07:41:00.000Z",
    quietDurationMs: 0,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "completed",
      hasDiscrepancy: true,
      discrepancy: {
        kind: "ls_running_fs_completed",
        label: "LS: RUNNING / FS: Completed",
        detail: "Language Server still reports RUN_STATE_RUNNING while disk task completed.",
        severity: "warn",
      },
    },
    health: {
      healthState: "DONE",
      wakeupNeeded: false,
      probeMode: "noop_fallback",
      probeConfidence: "medium",
      listeningPorts: [],
      consecutiveZeroGrowth: 0,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const makePlainCompleted = (stepIndex: number, title: string): TelemetryTask => ({
    taskKey: `conv-1111/task-${stepIndex}`,
    conversationId: convId,
    taskStepIndex: stepIndex,
    title,
    commandLine: `echo step-${stepIndex}`,
    startedAt: "2026-12-02T07:38:00.000Z",
    finishedAt: "2026-12-02T07:39:00.000Z",
    exitCode: 0,
    status: "completed",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 1024,
    lastLogGrowthAt: "2026-12-02T07:39:00.000Z",
    quietDurationMs: 0,
    recentBytesPerSec: 0,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "completed",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "DONE",
      wakeupNeeded: false,
      probeMode: "noop_fallback",
      probeConfidence: "medium",
      listeningPorts: [],
      consecutiveZeroGrowth: 0,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  });

  const ordinaryTerminalTasks = [
    makePlainCompleted(6, "Archive Logs"),
    makePlainCompleted(8, "Cleanup Cache"),
    makePlainCompleted(9, "Sync Artifacts"),
    makePlainCompleted(10, "Lint Summary"),
  ];

  const otherSessionTask: TelemetryTask = {
    taskKey: "conv-4444/task-1",
    conversationId: otherConvId,
    taskStepIndex: 1,
    title: "Other Session Job",
    commandLine: "npm test",
    startedAt: "2026-12-02T07:59:00.000Z",
    status: "running",
    logPath: SAMPLE_LOG_PATH,
    logExists: true,
    logBytes: 1024,
    lastLogGrowthAt: "2026-12-02T07:59:58.000Z",
    quietDurationMs: 2_000,
    recentBytesPerSec: 256,
    undeliveredCount: 0,
    dualSource: {
      lsRunState: "RUN_STATE_RUNNING",
      fsStatus: "running",
      hasDiscrepancy: false,
    },
    health: {
      healthState: "ACTIVE",
      wakeupNeeded: false,
      probeMode: "win32_cim",
      probeConfidence: "high",
      listeningPorts: [],
      consecutiveZeroGrowth: 0,
      evaluatedAt: "2026-12-02T08:00:00.000Z",
    },
  };

  const allTasks = [
    deadlockTask,
    activeTask,
    silentTask,
    approvalTask,
    zombieTask,
    completedTaskWithDiscrepancy,
    ...ordinaryTerminalTasks,
    otherSessionTask,
  ];

  const escalation: EscalationSnapshotState = {
    enabled: true,
    countdownSeconds: 5,
    taskCooldownMs: 600_000,
    sessionCooldownMs: 180_000,
    maxPerSession: 3,
    readyCandidates: [
      {
        taskId: `${convId}::${deadlockTask.taskKey}`,
        taskKey: deadlockTask.taskKey,
        conversationId: convId,
        rootSessionId: convId,
        title: deadlockTask.title,
        healthState: "SUSPECTED_DEADLOCK",
        rootCause: "GRANDCHILD_HANDLE_LEAK",
        wakeupReason: "deadlock_detected",
        probeConfidence: "high",
        severityLevel: 3,
        incidentFingerprint: "SUSPECTED_DEADLOCK:GRANDCHILD_HANDLE_LEAK:18420",
        firstEligibleAt: "2026-12-02T07:59:00.000Z",
        graceMs: 30_000,
        quietDurationMs: 57_000,
        listeningPorts: [3000],
        suggestedPrompt:
          "[AGY Vitals] Task conv-1111/task-7: state=SUSPECTED_DEADLOCK. Inspect via vitals_get_diagnostics.",
      },
    ],
    sessions: {
      [convId]: {
        rootSessionId: convId,
        escalationCount: 1,
        maxPerSession: 3,
        circuitBreakerTripped: false,
      },
    },
  };

  const conversationStatus: ConversationServiceStatus = {
    mode: "fs_only",
    degradedReason: "unreachable",
    degradedDetail: "Connection refused",
    lastAttemptAt: "2026-12-02T08:00:00.000Z",
    endpoint: "localhost:5387",
  };

  return {
    schemaVersion: 1,
    generatedAt: "2026-12-02T08:00:00.000Z",
    windowHours: 24,
    maxSessions: 20,
    focusSource: "host",
    focusedConversationId: convId,
    focusedSessionIds: [convId],
    conversationStatus,
    summary: {
      activeSessionCount: 2,
      totalTaskCount: allTasks.length,
      runningTaskCount: 2,
      silentTaskCount: 3,
      discrepancyCount: 1,
      undeliveredCount: 0,
      wakeupNeededCount: 2,
      healthCounts: {
        ACTIVE: 2,
        SILENT_COMPUTING: 1,
        NEEDS_APPROVAL: 1,
        SUSPECTED_DEADLOCK: 1,
        ZOMBIE_STALE: 1,
        DONE: 5,
        FAILED: 0,
      },
    },
    sessions: [
      {
        conversationId: convId,
        title: "Primary Dev Session",
        lsRunState: "RUN_STATE_RUNNING",
        lastActivityAt: "2026-12-02T08:00:00.000Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [
          deadlockTask,
          activeTask,
          silentTask,
          approvalTask,
          zombieTask,
          completedTaskWithDiscrepancy,
          ...ordinaryTerminalTasks,
        ],
      },
      {
        conversationId: otherConvId,
        title: "Secondary Session",
        lsRunState: "RUN_STATE_RUNNING",
        lastActivityAt: "2026-12-02T07:59:58.000Z",
        undeliveredCount: 0,
        subagents: [],
        tasks: [otherSessionTask],
      },
    ],
    tasks: allTasks,
    escalation,
  };
}

function makeMockAppHarness(options?: {
  surface?: SurfaceType;
  hostContext?: McpUiHostContext;
  initialPrefs?: Partial<UiPrefs>;
  snapshot?: TelemetrySnapshot;
  includeUiPrefsInSnapshot?: boolean;
  onGetPrefs?: (currentPrefs: UiPrefs) => Promise<{ content: never[]; structuredContent: UiPrefs }>;
}) {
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

  const snapshot = options?.snapshot ?? makeRichTelemetrySnapshot();
  const handlers: {
    ontoolresult?: (params: { structuredContent?: unknown; isError?: boolean }) => void;
    onhostcontextchanged?: (params: McpUiHostContext) => void;
  } = {};

  const callServerToolMock = vi.fn(
    async (params: { name: string; arguments?: Record<string, unknown> }) => {
      if (params.name === MCP_TOOL_NAMES.GET_PREFS) {
        if (options?.onGetPrefs) {
          return options.onGetPrefs(currentPrefs);
        }
        return { content: [], structuredContent: currentPrefs };
      }
      if (params.name === MCP_TOOL_NAMES.UPDATE_PREFS) {
        const args = params.arguments ?? {};
        if (args.resetToDefaults === true) {
          currentPrefs = normalizeUiPrefs({ ...DEFAULT_UI_PREFS });
          return { content: [], structuredContent: currentPrefs };
        }
        const validation = validateUiPrefsPatch(currentPrefs, args);
        if (!validation.ok) {
          return {
            isError: true,
            content: [
              { type: "text", text: validation.errors.map((err) => err.message).join(" ") },
            ],
          };
        }
        currentPrefs = validation.value;
        return { content: [], structuredContent: currentPrefs };
      }
      if (params.name === MCP_TOOL_NAMES.LIST_TASKS) {
        return {
          content: [],
          structuredContent: options?.includeUiPrefsInSnapshot
            ? { ...snapshot, uiPrefs: currentPrefs }
            : snapshot,
        };
      }
      if (params.name === MCP_TOOL_NAMES.READ_LOG_TAIL) {
        const logResponse: LogTailResponse = {
          ok: true,
          logPath: SAMPLE_LOG_PATH,
          content: "\x1b[32m[TAIL] server listening on 3000\x1b[0m\n",
          startOffset: 32_768,
          endOffset: 65_536,
          totalBytes: 65_536,
          prevOffset: 32_768,
          hasEarlier: true,
          truncated: false,
          chunkBytes: LOG_TAIL_DEFAULT_CHUNK_BYTES,
        };
        return { content: [], structuredContent: logResponse };
      }
      if (params.name === MCP_TOOL_NAMES.RESCUE_KILL_TREE) {
        const result: RescueKillTreeResult = {
          ok: true,
          status: "killed",
          taskKey: "conv-1111/task-7",
          conversationId: "conv-1111-2222-3333",
          platform: "win32",
          summary: "Killed process tree",
          pidResults: [
            { pid: 18420, status: "killed", detail: "Killed via taskkill" },
            { pid: 19102, status: "killed", detail: "Killed via taskkill" },
          ],
          auditLogged: true,
          executedAt: "2026-12-02T08:01:00.000Z",
        };
        return { content: [], structuredContent: result };
      }
      if (params.name === MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS) {
        return { content: [], structuredContent: makeDiagnostics(surface) };
      }
      if (params.name === MCP_TOOL_NAMES.GET_ANALYTICS) {
        const result: AnalyticsQueryResult = {
          schemaVersion: 1,
          generatedAt: "2026-12-03T05:00:00.000Z",
          timeWindow:
            (params.arguments?.timeWindow as AnalyticsQueryResult["timeWindow"] | undefined) ??
            "7d",
          scope:
            (params.arguments?.scope as AnalyticsQueryResult["scope"] | undefined) ?? "current",
          kpi: {
            totalTasks: 4,
            terminalTasks: 4,
            doneCount: 3,
            failedCount: 1,
            successRate: 0.75,
            deadlockOrZombieCount: 1,
            deadlockOrZombieRate: 0.25,
            avgQuietDurationMs: 12_000,
            governanceBlocksTotal: 2,
            denyCount: 2,
            overwriteCount: 0,
            warnCount: 0,
            rescueCount: 1,
            rescueSuccessCount: 1,
          },
          rootCauseDistribution: [
            { rootCause: "GRANDCHILD_HANDLE_LEAK", count: 1, percentage: 100 },
          ],
          topHangPatterns: [
            {
              fingerprint: "node <PATH>",
              executable: "node",
              sampleCommandRedacted: "node C:\\Users\\<USER>\\server.js",
              dominantRootCause: "GRANDCHILD_HANDLE_LEAK",
              matchedRuleIds: ["start_process_detached"],
              totalHits: 2,
              deadlockCount: 1,
              zombieCount: 0,
              blockCount: 1,
              rescueCount: 1,
              lastSeenAt: "2026-12-03T04:55:00.000Z",
            },
          ],
          totalLedgerEntries: 6,
        };
        return { content: [], structuredContent: result };
      }
      if (params.name === MCP_TOOL_NAMES.CLEAR_ANALYTICS) {
        const cleared: AnalyticsClearResult = {
          ok: true,
          clearedAt: "2026-12-03T05:10:00.000Z",
          clearedTaskRecords: 4,
          clearedGovernanceRecords: 2,
          auditLogPreserved: true,
        };
        return { content: [], structuredContent: cleared };
      }
      if (params.name === MCP_TOOL_NAMES.LIST_RULES) {
        return {
          content: [],
          structuredContent: {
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
          },
        };
      }
      if (params.name === MCP_TOOL_NAMES.TEST_RULES) {
        const dryRun = evaluateHygieneRulesDryRun({
          command: String(params.arguments?.command ?? ""),
          packs: [],
          strictMode:
            typeof params.arguments?.strictMode === "boolean" ? params.arguments.strictMode : true,
          draftRule: params.arguments?.draftRule as never,
        });
        return { content: [], structuredContent: { ok: true, ...dryRun } };
      }
      return { content: [], structuredContent: makeDiagnostics(surface) };
    },
  );

  const capabilities: McpUiHostCapabilities =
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

  const sendMessageMock = vi.fn(async (_params?: unknown) => ({ isError: false }));
  const updateModelContextMock = vi.fn(async (_params?: unknown) => ({}));

  const mockApp = {
    set ontoolinput(_fn: unknown) {},
    set ontoolresult(fn: typeof handlers.ontoolresult) {
      handlers.ontoolresult = fn;
    },
    get ontoolresult() {
      return handlers.ontoolresult;
    },
    set ontoolcancelled(_fn: unknown) {},
    set onhostcontextchanged(fn: typeof handlers.onhostcontextchanged) {
      handlers.onhostcontextchanged = fn;
    },
    get onhostcontextchanged() {
      return handlers.onhostcontextchanged;
    },
    set onerror(_fn: unknown) {},
    connect: vi.fn(() => Promise.resolve()),
    getHostCapabilities: vi.fn(() => capabilities),
    getHostContext: vi.fn(() => currentHostContext),
    callServerTool: callServerToolMock,
    request: vi.fn(async () => ({ isError: false })),
    sendMessage: sendMessageMock,
    updateModelContext: updateModelContextMock,
  };

  return {
    app: mockApp as unknown as McpApp,
    callServerToolMock,
    sendMessageMock,
    updateModelContextMock,
    setServerPrefs: (patch: Partial<UiPrefs>) => {
      currentPrefs = normalizeUiPrefs({
        ...currentPrefs,
        ...patch,
        updatedAt: new Date(Date.now() + 1000).toISOString(),
      });
    },
    emitToolResult: (result: { structuredContent?: unknown; isError?: boolean }) => {
      act(() => {
        handlers.ontoolresult?.(result);
      });
    },
    emitHostContextChanged: (ctx: McpUiHostContext) => {
      act(() => {
        currentHostContext = { ...currentHostContext, ...ctx };
        handlers.onhostcontextchanged?.(ctx);
      });
    },
  };
}

describe("Phase 7 End-to-End Bilingual UI, Host Locale Sync & Extensibility", () => {
  it("renders full zh-CN and en localization across aux_pane, global, and inline surfaces (I18N-02)", async () => {
    const clipboardSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardSpy },
    });

    // 1. aux_pane under zh-CN: workspace, FS-Only modal, lineage, 6-state/root-cause rows,
    //    DiscrepancyBadge, KillConfirmBar, AutoEscalateBanner, LiveLogDrawer (with fallback kind="log"),
    //    SettingsView, and HostDiagnosticsView.
    const auxHarness = makeMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
      },
    });
    render(
      <App appFactory={() => auxHarness.app} initialSurface="aux_pane" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByText("会话")).toBeTruthy();
      expect(screen.getByText("仅本地 FS")).toBeTruthy();
      expect(screen.getAllByText("疑似死锁").length).toBeGreaterThanOrEqual(2);
    });
    expect(document.documentElement.lang).toBe("zh-CN");

    // SummaryBar 8-slot capsules + source indicator
    const filterGroup = screen.getByRole("group", { name: "按健康状态筛选任务" });
    expect(within(filterGroup).getByText("全部")).toBeTruthy();
    expect(within(filterGroup).getByText("异常告警")).toBeTruthy();
    expect(within(filterGroup).getAllByText("运行中").length).toBeGreaterThanOrEqual(1);
    expect(within(filterGroup).getByText("静默计算")).toBeTruthy();
    expect(within(filterGroup).getByText("待审批")).toBeTruthy();
    expect(within(filterGroup).getByText("疑似死锁")).toBeTruthy();
    expect(within(filterGroup).getByText("僵尸残留")).toBeTruthy();
    expect(within(filterGroup).getByText("已结束")).toBeTruthy();
    expect(screen.getByText("数据源: 仅本地 FS")).toBeTruthy();

    // FS-Only dialog
    fireEvent.click(screen.getByRole("button", { name: /FS-Only/i }));
    expect(screen.getByRole("dialog", { name: "FS-Only 降级详情" })).toBeTruthy();
    expect(screen.getByText("FS-Only 仅本地模式运行中")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭降级详情" }));

    // TaskCapsuleRow 6 states, root causes, quiet duration (静默 57秒), wakeup badge
    expect(screen.getByText("游离孙进程仍占用 stdout/stderr 管道未释放")).toBeTruthy();
    expect(screen.getByText("静默 57秒")).toBeTruthy();
    expect(screen.getAllByText("需要唤醒").length).toBeGreaterThanOrEqual(1);

    // LineageTree: DiscrepancyBadge visible and collapsed terminal task expands via 已结束 (+1)
    expect(screen.getByText("LS: 运行中")).toBeTruthy();
    expect(screen.getByText("LS: RUNNING / FS: 已完成")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "已结束 (+1)" }));
    expect(screen.getByRole("button", { name: "收起 1 个已结束" })).toBeTruthy();
    expect(screen.getAllByText("已完成").length).toBeGreaterThanOrEqual(4);

    // AutoEscalateBanner countdown in zh-CN
    expect(
      screen.getByText(/将在 \d+ 秒后自动唤醒上报 conv-1111\/task-7（SUSPECTED_DEADLOCK）/),
    ).toBeTruthy();

    // KillConfirmBar confirm + receipt in zh-CN
    const killButtons = screen.getAllByRole("button", { name: "终止进程树" });
    fireEvent.click(killButtons[0]);
    expect(screen.getByText("确认终止进程树？")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认终止进程树" }));
    });
    await waitFor(() => {
      expect(screen.getByText("进程树已清理（终止 2 个，已提前退出 0 个）。")).toBeTruthy();
    });

    // Open LiveLogDrawer & verify drawer header badge + controls + clipboard fallback kind === "log"
    fireEvent.click(screen.getByRole("button", { name: /Stuck Dev Server/ }));
    await waitFor(() => {
      const drawer = screen.getByRole("complementary", { name: "实时日志抽屉" });
      expect(drawer).toBeTruthy();
      expect(within(drawer).getByText("疑似死锁")).toBeTruthy();
      expect(within(drawer).queryByText("Deadlock")).toBeNull();
      expect(screen.getByText("跟随中")).toBeTruthy();
      expect(screen.getByRole("button", { name: "加载更早 32 KB" })).toBeTruthy();
      expect(screen.getByTestId("drawer-health-summary").textContent).toContain(
        "健康状态: SUSPECTED_DEADLOCK · GRANDCHILD_HANDLE_LEAK · PID 18420 (孤儿) · 端口: :3000",
      );
    });

    // Force clipboard rejection to exercise DrawerClipboardFallback.kind === "log"
    clipboardSpy.mockRejectedValueOnce(new Error("Clipboard blocked"));
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制脱敏日志" }));
    });
    expect(screen.getByLabelText("脱敏日志回退预览")).toBeTruthy();
    expect(
      screen.getByText(
        "剪贴板写入被 iframe 沙盒拦截。请在下方回退预览框中选中脱敏日志并按 Ctrl+C 手动复制。",
      ),
    ).toBeTruthy();

    // Open HostDiagnosticsView in aux_pane
    auxHarness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(screen.getByRole("button", { name: "切换宿主诊断" }));
    expect(screen.getByText("双侧环境变量矩阵")).toBeTruthy();
    expect(screen.getByText("宿主能力与上下文")).toBeTruthy();
    expect(screen.getByText("实时主题 Token 色板")).toBeTruthy();
    expect(screen.getByText("4 通道 ToolScheduler 并发压测")).toBeTruthy();
    expect(screen.getByText("脱敏基线诊断报告")).toBeTruthy();

    // Open SettingsView in aux_pane
    fireEvent.click(screen.getByRole("button", { name: "打开设置" }));
    expect(screen.getByRole("heading", { name: "偏好设置" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "界面语言" })).toBeTruthy();
    expect(screen.getAllByRole("switch")).toHaveLength(5);

    cleanup();

    // 2. global surface under zh-CN: GlobalFilterBar + global AutoEscalateBanner message
    const globalHarness = makeMockAppHarness({
      surface: "global",
      hostContext: {
        theme: "dark",
        displayMode: "fullscreen",
        platform: "desktop",
        locale: "zh-CN",
      },
    });
    render(
      <App appFactory={() => globalHarness.app} initialSurface="global" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("全局")).toBeTruthy();
      expect(screen.getByLabelText("按会话筛选")).toBeTruthy();
    });
    expect(screen.getByPlaceholderText("搜索任务、命令或会话…")).toBeTruthy();
    expect(
      screen.getByText("自动升级需要在会话侧边栏（aux_pane）中使用。当前有 1 个任务待唤醒。"),
    ).toBeTruthy();

    cleanup();

    // 3. inline surface under zh-CN & en: surface badge + HostDiagnosticsView 3 tabs
    const inlineZhHarness = makeMockAppHarness({
      surface: "inline",
      hostContext: {
        theme: "light",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
        containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
      },
    });
    render(
      <App appFactory={() => inlineZhHarness.app} initialSurface="inline" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("快照")).toBeTruthy();
    });
    inlineZhHarness.emitToolResult({ structuredContent: makeEntrypointResult("inline") });
    fireEvent.click(screen.getByRole("button", { name: "切换宿主诊断" }));
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "环境与能力",
      "主题色板",
      "4 通道压测",
    ]);

    cleanup();

    const inlineEnHarness = makeMockAppHarness({
      surface: "inline",
      hostContext: {
        theme: "light",
        displayMode: "inline",
        platform: "desktop",
        locale: "en",
        containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
      },
    });
    render(
      <App appFactory={() => inlineEnHarness.app} initialSurface="inline" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Snapshot")).toBeTruthy();
      expect(document.documentElement.lang).toBe("en");
    });
  });

  it("normalizes zh-* hostContext.locale in auto mode, ignores navigator.language, and preserves locale across theme-only updates (I18N-03)", async () => {
    Object.defineProperty(navigator, "language", {
      configurable: true,
      value: "zh-CN",
    });

    for (const zhVariant of ["zh_CN", "zh-Hans", "zh-TW"]) {
      const harness = makeMockAppHarness({
        surface: "aux_pane",
        hostContext: {
          theme: "dark",
          displayMode: "inline",
          platform: "desktop",
          locale: zhVariant,
        },
      });
      render(
        <App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />,
      );
      await waitFor(() => {
        expect(screen.getByText("会话")).toBeTruthy();
        expect(document.documentElement.lang).toBe("zh-CN");
      });
      cleanup();
    }

    // Unknown or missing hostContext.locale deterministically falls back to "en" even when navigator.language is "zh-CN".
    for (const fallbackLocale of [undefined, "fr-FR"]) {
      const harness = makeMockAppHarness({
        surface: "aux_pane",
        hostContext: {
          theme: "dark",
          displayMode: "inline",
          platform: "desktop",
          ...(fallbackLocale !== undefined ? { locale: fallbackLocale } : {}),
        },
      });
      render(
        <App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />,
      );
      await waitFor(() => {
        expect(screen.getByText("Session")).toBeTruthy();
        expect(document.documentElement.lang).toBe("en");
      });
      cleanup();
    }

    // Partial onhostcontextchanged({ theme: "light" }) preserves prior hostContext.locale = "zh-CN".
    const partialHarness = makeMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
      },
    });
    render(
      <App appFactory={() => partialHarness.app} initialSurface="aux_pane" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("会话")).toBeTruthy();
    });

    partialHarness.emitHostContextChanged({ theme: "light" });
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(screen.getByText("会话")).toBeTruthy();
    expect(screen.getByText("浅色")).toBeTruthy();
  });

  it("switches auto/en/zh-CN live in SettingsView via vitals_update_prefs without touching Web Storage (I18N-03)", async () => {
    const localGetSpy = vi.spyOn(Storage.prototype, "getItem");
    const localSetSpy = vi.spyOn(Storage.prototype, "setItem");
    const localRemoveSpy = vi.spyOn(Storage.prototype, "removeItem");
    const localClearSpy = vi.spyOn(Storage.prototype, "clear");

    const harness = makeMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "en-US",
      },
    });
    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Language" })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "简体中文" }));
    });
    await waitFor(() => {
      expect(screen.getByText("会话")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "界面语言" })).toBeTruthy();
      expect(document.documentElement.lang).toBe("zh-CN");
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "English" }));
    });
    await waitFor(() => {
      expect(screen.getByText("Session")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Language" })).toBeTruthy();
      expect(document.documentElement.lang).toBe("en");
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Auto (Host)" }));
    });

    const prefsUpdateLocales = harness.callServerToolMock.mock.calls
      .filter((c) => c[0].name === MCP_TOOL_NAMES.UPDATE_PREFS)
      .map((c) => c[0].arguments?.locale);
    expect(prefsUpdateLocales).toEqual(["zh-CN", "en", "auto"]);

    expect(localGetSpy).not.toHaveBeenCalled();
    expect(localSetSpy).not.toHaveBeenCalled();
    expect(localRemoveSpy).not.toHaveBeenCalled();
    expect(localClearSpy).not.toHaveBeenCalled();
  });

  it("dynamically renders a 3rd locale pack via registerLocalePack() without modifying UI components and falls back missing keys to en (I18N-01)", async () => {
    registerLocalePack("ja", { "surface.aux_pane": "セッション" }, { nativeLabel: "日本語" });

    const harness = makeMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "en-US",
      },
    });
    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "日本語" })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "日本語" }));
    });

    await waitFor(() => {
      expect(screen.getByText("セッション")).toBeTruthy();
      expect(document.documentElement.lang).toBe("ja");
    });

    // Missing keys in the partial Japanese pack cleanly fall back to English.
    expect(screen.getByRole("heading", { name: "Preferences" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload Preferences" })).toBeTruthy();
    expect(
      harness.callServerToolMock.mock.calls.some(
        (c) => c[0].name === MCP_TOOL_NAMES.UPDATE_PREFS && c[0].arguments?.locale === "ja",
      ),
    ).toBe(true);
  });

  it("keeps wakeup prompt, Markdown/JSON diagnostic reports, and SURFACE_SUBTITLES wire fields stable English under zh-CN (I18N-02)", async () => {
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedTexts.push(text);
        }),
      },
    });

    const harness = makeMockAppHarness({
      surface: "aux_pane",
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
      },
    });
    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText("会话")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "复制 Markdown 报告" }).length).toBeGreaterThan(
        0,
      );
    });

    // 1. Copy Markdown Report under zh-CN UI
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "复制 Markdown 报告" })[0]);
    });
    await waitFor(() => {
      expect(copiedTexts.length).toBeGreaterThanOrEqual(1);
    });
    const markdownReport = copiedTexts[0];
    expect(markdownReport).toContain("## AGY Vitals Diagnostic Report — conv-1111/task-7");
    expect(markdownReport).toContain("- **Title:** Stuck Dev Server");
    expect(markdownReport).toContain("- **Health State:** `SUSPECTED_DEADLOCK`");

    // 2. Trigger Wakeup Session under zh-CN UI -> sendMessage receives English [AGY Vitals] prompt
    const wakeupButtons = screen.getAllByRole("button", { name: "唤醒会话" });
    await act(async () => {
      fireEvent.click(wakeupButtons[0]);
    });
    await waitFor(() => {
      expect(harness.sendMessageMock).toHaveBeenCalledTimes(1);
    });
    const sentPayload = harness.sendMessageMock.mock.calls[0]?.[0] as
      | { content?: Array<{ type: string; text: string }> }
      | undefined;
    const sentPrompt = sentPayload?.content?.[0]?.text;
    expect(sentPrompt).toContain("[AGY Vitals] Task ");
    expect(sentPrompt).toContain("vitals_get_diagnostics");

    // 3. Copy Baseline JSON report under zh-CN UI -> surfaceSubtitle remains SURFACE_SUBTITLES.aux_pane ("Session")
    harness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(screen.getByRole("button", { name: "切换宿主诊断" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制基线 JSON" }));
    });
    await waitFor(() => {
      expect(copiedTexts.length).toBeGreaterThanOrEqual(2);
    });
    const baselineJson = JSON.parse(copiedTexts[copiedTexts.length - 1]) as {
      surface: string;
      surfaceSubtitle: string;
    };
    expect(baselineJson.surface).toBe("aux_pane");
    expect(baselineJson.surfaceSubtitle).toBe(SURFACE_SUBTITLES.aux_pane);
  });

  it("propagates external locale changes to mounted inline Snapshot via vitals_list_tasks uiPrefs piggyback", async () => {
    vi.useFakeTimers();

    const harness = makeMockAppHarness({
      surface: "inline",
      initialPrefs: { locale: "en" },
      includeUiPrefsInSnapshot: true,
      hostContext: {
        theme: "light",
        displayMode: "inline",
        platform: "desktop",
        locale: "en-US",
        containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="inline" enablePolling={true} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("Snapshot")).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");

    // Simulate another iframe updating persisted prefs on the server before the next poll.
    harness.setServerPrefs({ locale: "zh-CN" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });

    expect(screen.getByText("快照")).toBeTruthy();
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("rehydrates external locale changes immediately on visibilitychange (hidden -> visible) and window focus", async () => {
    vi.useFakeTimers();

    let hiddenFlag = false;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenFlag,
    });

    const harness = makeMockAppHarness({
      surface: "global",
      initialPrefs: { locale: "en" },
      hostContext: {
        theme: "dark",
        displayMode: "fullscreen",
        platform: "desktop",
        locale: "en-US",
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="global" enablePolling={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("Global")).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");

    // Advance past the 1000ms focus/visibility rehydration throttle window after initial fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });

    harness.setServerPrefs({ locale: "zh-CN" });

    hiddenFlag = true;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });

    hiddenFlag = false;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("全局")).toBeTruthy();
    expect(document.documentElement.lang).toBe("zh-CN");

    // Verify window focus also rehydrates after the throttle window.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });

    harness.setServerPrefs({ locale: "en" });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("Global")).toBeTruthy();
    expect(document.documentElement.lang).toBe("en");
  });

  it("prevents stale in-flight vitals_get_prefs from reverting a newer updatePrefs mutation (IN-02 epoch guard)", async () => {
    let getPrefsCallCount = 0;
    let resolveStaleGetPrefs:
      | ((value: { content: never[]; structuredContent: UiPrefs }) => void)
      | null = null;

    const harness = makeMockAppHarness({
      surface: "aux_pane",
      initialPrefs: { locale: "en" },
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "en-US",
      },
      onGetPrefs: (currentPrefs) => {
        getPrefsCallCount += 1;
        if (getPrefsCallCount === 1) {
          return Promise.resolve({ content: [], structuredContent: currentPrefs });
        }
        const staleSnapshot = { ...currentPrefs };
        return new Promise((resolve) => {
          resolveStaleGetPrefs = (res) =>
            resolve({ content: res.content, structuredContent: staleSnapshot });
        });
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByText("Session")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open Settings" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Reload Preferences" })).toBeTruthy();
    });

    // Trigger an in-flight GET_PREFS that stays pending with stale "en" preferences.
    fireEvent.click(screen.getByRole("button", { name: "Reload Preferences" }));
    await waitFor(() => {
      expect(resolveStaleGetPrefs).not.toBeNull();
    });

    // User switches language to zh-CN while the stale GET_PREFS is still in flight.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "简体中文" }));
    });
    await waitFor(() => {
      expect(screen.getByText("会话")).toBeTruthy();
      expect(document.documentElement.lang).toBe("zh-CN");
    });

    // Now resolve the stale GET_PREFS ("en") after UPDATE_PREFS ("zh-CN") already settled.
    await act(async () => {
      resolveStaleGetPrefs?.({
        content: [],
        structuredContent: normalizeUiPrefs({ ...DEFAULT_UI_PREFS, locale: "en" }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("会话")).toBeTruthy();
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("localizes Phase 8 context pill bar, self-test card, and Settings granularity in zh-CN/en and syncs contextAttachGranularity via uiPrefs piggyback", async () => {
    vi.useFakeTimers();

    const harness = makeMockAppHarness({
      surface: "aux_pane",
      initialPrefs: { locale: "zh-CN", contextAttachGranularity: "compact" },
      includeUiPrefsInSnapshot: true,
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "en-US",
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={true} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("会话")).toBeTruthy();
    expect(screen.getByRole("button", { name: /附着异常汇总/ })).toBeTruthy();

    // 1. Attach context on first task under zh-CN and verify AttachedContextPillBar localization
    const attachBtns = screen.getAllByRole("button", { name: "附着上下文" });
    await act(async () => {
      fireEvent.click(attachBtns[0]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.updateModelContextMock).toHaveBeenCalledTimes(1);
    const pillBar = screen.getByTestId("attached-context-pill-bar");
    expect(within(pillBar).getByText("紧凑").getAttribute("aria-pressed")).toBe("true");
    expect(within(pillBar).getByText("含日志尾部").getAttribute("aria-pressed")).toBe("false");
    expect(within(pillBar).getByRole("button", { name: "刷新" })).toBeTruthy();
    expect(within(pillBar).getByRole("button", { name: "预览" })).toBeTruthy();
    expect(within(pillBar).getByRole("button", { name: "清除" })).toBeTruthy();
    expect(screen.getByText("已将诊断上下文药丸附着到下一条消息。")).toBeTruthy();

    // 2. Verify ContextPillSelfTestCard localization in HostDiagnosticsView under zh-CN
    harness.emitToolResult({ structuredContent: makeEntrypointResult("aux_pane") });
    fireEvent.click(screen.getByRole("button", { name: "切换宿主诊断" }));
    expect(screen.getByText("Context Pill 自检")).toBeTruthy();
    expect(screen.getByRole("button", { name: "测试附着 (2 KB)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "测试替换 (6 KB)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "测试清空" })).toBeTruthy();

    // 3. Open SettingsView -> verify zh-CN Model Context Granularity card & role="switch" === 5
    fireEvent.click(screen.getByRole("button", { name: "打开设置" }));
    expect(screen.getAllByRole("switch")).toHaveLength(5);
    expect(screen.getByRole("heading", { name: "模型上下文附着粒度" })).toBeTruthy();
    const zhGranularityGroup = screen.getByRole("group", { name: "默认模型上下文附着粒度" });
    expect(
      within(zhGranularityGroup)
        .getByRole("button", { name: "紧凑摘要 (<= 2 KB)" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      within(zhGranularityGroup)
        .getByRole("button", { name: "含日志尾部 (<= 6 KB)" })
        .getAttribute("aria-pressed"),
    ).toBe("false");

    // 4. Switch language to English in SettingsView -> verify live translation of SettingsView & Pill Bar
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "English" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Model Context Granularity" })).toBeTruthy();
    const enGranularityGroup = screen.getByRole("group", {
      name: "Default Model Context Granularity",
    });
    expect(
      within(enGranularityGroup).getByRole("button", { name: "Compact (<= 2 KB)" }),
    ).toBeTruthy();
    expect(
      within(enGranularityGroup).getByRole("button", { name: "With Log Tail (<= 6 KB)" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back to Tasks" }));
    const enAttachBtns = screen.getAllByRole("button", { name: "Attach Context" });
    await act(async () => {
      fireEvent.click(enAttachBtns[0]);
      await Promise.resolve();
      await Promise.resolve();
    });
    const enPillBar = screen.getByTestId("attached-context-pill-bar");
    expect(within(enPillBar).getByText("Compact")).toBeTruthy();
    expect(within(enPillBar).getByText("With Log Tail")).toBeTruthy();
    expect(within(enPillBar).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(within(enPillBar).getByRole("button", { name: "Preview" })).toBeTruthy();
    expect(within(enPillBar).getByRole("button", { name: "Clear" })).toBeTruthy();

    // 5. Simulate another iframe changing locale -> zh-CN and contextAttachGranularity -> with_log_tail
    //    and propagate via vitals_list_tasks uiPrefs piggyback
    harness.setServerPrefs({ locale: "zh-CN", contextAttachGranularity: "with_log_tail" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
      await Promise.resolve();
    });

    expect(screen.getByText("会话")).toBeTruthy();
    expect(document.documentElement.lang).toBe("zh-CN");

    // Attach next task using the synced default granularity (with_log_tail)
    const zhAttachBtns = screen.getAllByRole("button", { name: "附着上下文" });
    await act(async () => {
      fireEvent.click(zhAttachBtns[1]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      harness.callServerToolMock.mock.calls.some((c) => c[0].name === MCP_TOOL_NAMES.READ_LOG_TAIL),
    ).toBe(true);
    const updatedPillBar = screen.getByTestId("attached-context-pill-bar");
    expect(within(updatedPillBar).getByText("含日志尾部").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(updatedPillBar).getByText("紧凑").getAttribute("aria-pressed")).toBe("false");
  });

  it("localizes InsightsView across zh-CN and en while keeping exported Markdown summary in stable English (ANAL-03)", async () => {
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedTexts.push(text);
        }),
      },
    });

    const harness = makeMockAppHarness({
      surface: "aux_pane",
      initialPrefs: { locale: "zh-CN" },
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
      },
    });

    render(<App appFactory={() => harness.app} initialSurface="aux_pane" enablePolling={false} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换统计洞察" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "切换统计洞察" }));

    await waitFor(() => {
      expect(screen.getByText("可靠性统计洞察")).toBeTruthy();
      expect(screen.getByText("终态成功率")).toBeTruthy();
      expect(screen.getByText("死锁 / 僵尸率")).toBeTruthy();
      expect(screen.getByText("高频卡死与拦截命令排行")).toBeTruthy();
    });

    // Exported Markdown remains stable English even under zh-CN UI
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制摘要 (Markdown)" }));
      await Promise.resolve();
    });
    expect(copiedTexts[0]).toContain("## AGY Vitals Reliability Analytics");
    expect(copiedTexts[0]).toContain("- **Success Rate:** 75.0% (3/4)");
  });

  it("localizes RulesView and Insights -> Draft Rule workflow across zh-CN and en while keeping inline read-only (RULE-03, RULE-04)", async () => {
    const zhHarness = makeMockAppHarness({
      surface: "aux_pane",
      initialPrefs: { locale: "zh-CN" },
      hostContext: {
        theme: "dark",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
      },
    });

    render(
      <App appFactory={() => zhHarness.app} initialSurface="aux_pane" enablePolling={false} />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "切换防呆规则" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "切换统计洞察" })).toBeTruthy();
    });

    // Switch to Insights -> expand row -> Draft Rule under zh-CN
    fireEvent.click(screen.getByRole("button", { name: "切换统计洞察" }));
    await waitFor(() => {
      expect(screen.getByText("node <PATH>")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /node <PATH>/ }));
    fireEvent.click(screen.getByRole("button", { name: "草拟防呆规则" }));

    await waitFor(() => {
      expect(screen.getByText("防呆规则包管理")).toBeTruthy();
      expect(screen.getByRole("tab", { name: "规则清单" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "试跑校验" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "导入与草拟" })).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "试跑草稿" }));
    });
    await waitFor(() => {
      expect(screen.getByText(/胜出规则：local-custom\/draft-node-/)).toBeTruthy();
    });

    // Switch back to Settings -> English -> verify RulesView re-renders in English
    fireEvent.click(screen.getByRole("button", { name: "打开设置" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "English" })).toBeTruthy();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "English" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Toggle Rules" }));
    await waitFor(() => {
      expect(screen.getByText("Hygiene Rule Packs")).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Rule List" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Dry-Run Tester" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Import & Draft" })).toBeTruthy();
    });

    cleanup();

    // inline surface under zh-CN hides Toggle Rules and Draft Rule
    const inlineHarness = makeMockAppHarness({
      surface: "inline",
      initialPrefs: { locale: "zh-CN" },
      hostContext: {
        theme: "light",
        displayMode: "inline",
        platform: "desktop",
        locale: "zh-CN",
        containerDimensions: { maxHeight: INLINE_MAX_HEIGHT_PX },
      },
    });
    render(
      <App appFactory={() => inlineHarness.app} initialSurface="inline" enablePolling={false} />,
    );
    await waitFor(() => {
      expect(screen.getByText("快照")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "切换防呆规则" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "切换统计洞察" }));
    await waitFor(() => {
      expect(screen.getByText("node <PATH>")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /node <PATH>/ }));
    expect(screen.queryByRole("button", { name: "草拟防呆规则" })).toBeNull();
  });
});
