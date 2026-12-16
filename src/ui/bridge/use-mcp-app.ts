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
  ANALYTICS_TOP_LIMIT_DEFAULT,
  ANALYTICS_TOP_LIMIT_INLINE,
  type AnalyticsClearResult,
  type AnalyticsQueryRequest,
  type AnalyticsQueryResult,
  type BuiltinHygieneRuleMeta,
  type CustomHygieneRule,
  DEFAULT_UI_PREFS,
  type DryRunEvaluateResult,
  type HostCapabilitiesSnapshot,
  type HostContextSnapshot,
  type HostDiagnosticsReport,
  type HygieneRuleValidationIssue,
  isAnalyticsScope,
  isAnalyticsTimeWindow,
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
  type RuleConflictWarning,
  type RulePack,
  type SchedulerMetricsSnapshot,
  type SurfaceType,
  type TelemetrySnapshot,
  type UiPrefs,
  type UiPrefsPatch,
} from "../../shared";
import { HostThemeVariableGuard, type StyleVariableMap, type ThemePolarity } from "./theme-guard";
import { ToolScheduler } from "./tool-scheduler";

export type ActiveViewMode = "tasks" | "insights" | "rules" | "settings" | "diagnostics";

export interface RulesLimitsSnapshot {
  maxPacks: number;
  maxTotalRules: number;
  maxRulesPerPack: number;
  maxPatternChars: number;
  maxExemptions: number;
  maxExemptionPatternChars: number;
  maxMessageChars: number;
}

export interface RulesListSnapshot {
  builtinRules: readonly BuiltinHygieneRuleMeta[];
  packs: RulePack[];
  activeRuleCount: number;
  totalCustomRuleCount: number;
  conflicts: RuleConflictWarning[];
  conflictsTruncated?: boolean;
  totalConflictCount?: number;
  governanceStrictPreToolUse: boolean;
  limits: RulesLimitsSnapshot;
}

export interface SaveRulePackInput {
  packJson?: string;
  pack?: unknown;
  confirmOverwrite?: boolean;
}

export interface RulePackOverwritePreview {
  packId: string;
  existingVersion: string;
  incomingVersion: string;
  existingRuleCount: number;
  incomingRuleCount: number;
}

export type SaveRulePackResult =
  | {
      ok: true;
      pack: RulePack;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      requiresOverwriteConfirm: true;
      overwritePreview: RulePackOverwritePreview;
    }
  | {
      ok: false;
      requiresOverwriteConfirm?: false;
      issues: HygieneRuleValidationIssue[];
    };

export interface SaveLocalRuleInput {
  rule: unknown;
  allowOverwriteRuleId?: boolean;
}

export type SaveLocalRuleResult =
  | {
      ok: true;
      pack: RulePack;
      rule: CustomHygieneRule;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      requiresOverwriteConfirm?: boolean;
      existingRuleId?: string;
      issues: HygieneRuleValidationIssue[];
    };

export interface ToggleRuleInput {
  packId: string;
  ruleId?: string;
  enabled: boolean;
}

export type ToggleRuleResult =
  | {
      ok: true;
      pack: RulePack;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      errorCode: "INVALID_SLUG" | "RESERVED_ID" | "PACK_NOT_FOUND" | "RULE_NOT_FOUND";
      detail: string;
    };

export interface DeleteRuleInput {
  packId: string;
  ruleId?: string;
}

export type DeleteRuleResult =
  | {
      ok: true;
      deletedPackId: string;
      deletedRuleId?: string;
      deletedPack: boolean;
      pack?: RulePack;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      errorCode: "INVALID_SLUG" | "RESERVED_ID" | "PACK_NOT_FOUND" | "RULE_NOT_FOUND";
      detail: string;
    };

export interface TestRulesInput {
  command: string;
  strictMode?: boolean;
  draftRule?: unknown;
}

export type TestRulesResult =
  | ({ ok: true } & DryRunEvaluateResult)
  | {
      ok: false;
      issues: HygieneRuleValidationIssue[];
    };

export interface OpenRawLogResult {
  opened: boolean;
  fallbackToDrawer: boolean;
  reason?: "METHOD_NOT_FOUND" | "HOST_REJECTED" | "NOT_CONNECTED" | "UNSUPPORTED";
}

export interface SendWakeupResult {
  ok: boolean;
  errorCode?: string;
}

export interface UpdateModelContextResult {
  ok: boolean;
  bytes: number;
  durationMs: number;
  errorCode?: string;
  errorMessage?: string;
}

const UTF8_ENCODER = new TextEncoder();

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

export type AnalyticsErrorOperation = "fetch" | "clear";
export type RulesErrorOperation = "fetch" | "mutation" | "test";

export interface UseMcpAppResult {
  surface: SurfaceType;
  diagnostics: HostDiagnosticsReport | null;
  telemetry: TelemetrySnapshot | null;
  analytics: AnalyticsQueryResult | null;
  rulesData: RulesListSnapshot | null;
  prefs: UiPrefs | null;
  capabilities: HostCapabilitiesSnapshot;
  hostContext: HostContextSnapshot;
  schedulerMetrics: SchedulerMetricsSnapshot;
  documentHidden: boolean;
  themeRevision: number;
  loading: boolean;
  telemetryLoading: boolean;
  analyticsLoading: boolean;
  rulesLoading: boolean;
  prefsLoading: boolean;
  diagnosticsRefreshing: boolean;
  telemetryRefreshing: boolean;
  analyticsRefreshing: boolean;
  analyticsClearing: boolean;
  rulesRefreshing: boolean;
  rulesMutating: boolean;
  dryRunResult: TestRulesResult | null;
  dryRunRunning: boolean;
  prefsRefreshing: boolean;
  prefsSaving: boolean;
  stressRunning: boolean;
  retryingConversation: boolean;
  errorCode: string | null;
  telemetryErrorCode: string | null;
  analyticsErrorCode: string | null;
  analyticsErrorOperation: AnalyticsErrorOperation | null;
  rulesErrorCode: string | null;
  rulesErrorOperation: RulesErrorOperation | null;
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
  getAnalytics: (
    options?: AnalyticsQueryRequest & { manual?: boolean },
  ) => Promise<AnalyticsQueryResult | null>;
  clearAnalytics: () => Promise<AnalyticsClearResult | null>;
  refreshRules: (options?: { manual?: boolean }) => Promise<RulesListSnapshot | null>;
  saveRulePack: (input: SaveRulePackInput) => Promise<SaveRulePackResult | null>;
  saveLocalRule: (input: SaveLocalRuleInput) => Promise<SaveLocalRuleResult | null>;
  toggleRule: (input: ToggleRuleInput) => Promise<ToggleRuleResult | null>;
  deleteRule: (input: DeleteRuleInput) => Promise<DeleteRuleResult | null>;
  testRules: (input: TestRulesInput) => Promise<TestRulesResult | null>;
  refreshPrefs: (options?: { manual?: boolean }) => Promise<UiPrefs | null>;
  updatePrefs: (patch: UiPrefsPatch) => Promise<boolean>;
  resetPrefs: () => Promise<boolean>;
  readLogTail: (request: LogTailRequest, taskKey: string) => Promise<LogTailResponse>;
  retryConversation: () => Promise<TelemetrySnapshot | null>;
  runStressTest: () => Promise<void>;
  resetStressMetrics: () => void;
  openRawLogInAuxPane: (uri: string) => Promise<OpenRawLogResult>;
  sendWakeupMessage: (promptText: string) => Promise<SendWakeupResult>;
  updateModelContext: (text: string) => Promise<UpdateModelContextResult>;
  clearModelContext: () => Promise<UpdateModelContextResult>;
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

function extractRawToolResultErrorText(result: {
  content?: ReadonlyArray<{ type?: string; text?: string }>;
}): string {
  const firstText = result.content?.find(
    (entry) =>
      entry.type === "text" && typeof entry.text === "string" && entry.text.trim().length > 0,
  )?.text;
  return firstText ? firstText.trim() : "";
}

function sanitizeTelemetryErrorText(rawText: string): string {
  const redacted = rawText
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "<PATH>")
    .replace(/[A-Za-z]:\/[^\s"'`]+/g, "<PATH>")
    .replace(/\/Users\/[^\s"'`]+/g, "<PATH>")
    .replace(/\/home\/[^\s"'`]+/g, "<PATH>")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.slice(0, 120);
}

function extractTelemetryToolError(
  result: { content?: ReadonlyArray<{ type?: string; text?: string }> },
  fallback: string,
): string {
  const raw = extractRawToolResultErrorText(result);
  if (!raw) {
    return fallback;
  }
  if (/exceeds\s+\d+\s+byte\s+budget/i.test(raw)) {
    return "TELEMETRY_PAYLOAD_TOO_LARGE";
  }
  const sanitized = sanitizeTelemetryErrorText(raw);
  return sanitized.length > 0 ? sanitized : fallback;
}

function extractToolResultErrorText(
  result: { content?: ReadonlyArray<{ type?: string; text?: string }> },
  fallback: string,
): string {
  const raw = extractRawToolResultErrorText(result);
  if (raw) {
    return raw.slice(0, 120);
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

function isAnalyticsQueryResultPayload(value: unknown): value is AnalyticsQueryResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AnalyticsQueryResult>;
  return (
    candidate.schemaVersion === 1 &&
    typeof candidate.generatedAt === "string" &&
    isAnalyticsTimeWindow(candidate.timeWindow) &&
    isAnalyticsScope(candidate.scope) &&
    typeof candidate.kpi === "object" &&
    candidate.kpi !== null &&
    !Array.isArray(candidate.kpi) &&
    Array.isArray(candidate.rootCauseDistribution) &&
    Array.isArray(candidate.topHangPatterns) &&
    typeof candidate.totalLedgerEntries === "number"
  );
}

function isAnalyticsClearResultPayload(value: unknown): value is AnalyticsClearResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<AnalyticsClearResult>;
  return (
    typeof candidate.ok === "boolean" &&
    typeof candidate.clearedAt === "string" &&
    typeof candidate.clearedTaskRecords === "number" &&
    typeof candidate.clearedGovernanceRecords === "number" &&
    candidate.auditLogPreserved === true
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRulesListSnapshotPayload(value: unknown): value is RulesListSnapshot {
  if (!isPlainObject(value)) {
    return false;
  }
  return (
    Array.isArray(value.builtinRules) &&
    Array.isArray(value.packs) &&
    typeof value.activeRuleCount === "number" &&
    typeof value.totalCustomRuleCount === "number" &&
    Array.isArray(value.conflicts) &&
    typeof value.governanceStrictPreToolUse === "boolean" &&
    isPlainObject(value.limits)
  );
}

function isRulesOutcomePayload<T extends { ok: boolean }>(value: unknown): value is T {
  return isPlainObject(value) && typeof value.ok === "boolean";
}

function buildClearedAnalyticsResult(
  prev: AnalyticsQueryResult,
  clearedAt: string,
): AnalyticsQueryResult {
  return {
    schemaVersion: 1,
    generatedAt: clearedAt,
    timeWindow: prev.timeWindow,
    scope: prev.scope,
    ...(prev.resolvedConversationId ? { resolvedConversationId: prev.resolvedConversationId } : {}),
    clearedAt,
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

const FOCUS_PREFS_SYNC_THROTTLE_MS = 1000;

function areUiPrefsEqual(a: UiPrefs | null, b: UiPrefs): boolean {
  if (!a) {
    return false;
  }
  return (
    a.silenceThresholdMs === b.silenceThresholdMs &&
    a.deadlockConfirmMs === b.deadlockConfirmMs &&
    a.autoFollowDefault === b.autoFollowDefault &&
    a.wrapLinesDefault === b.wrapLinesDefault &&
    a.autoEscalateEnabled === b.autoEscalateEnabled &&
    a.autoEscalateTaskCooldownMs === b.autoEscalateTaskCooldownMs &&
    a.autoEscalateSessionCooldownMs === b.autoEscalateSessionCooldownMs &&
    a.autoEscalateMaxPerSession === b.autoEscalateMaxPerSession &&
    a.governanceStrictPreToolUse === b.governanceStrictPreToolUse &&
    a.defaultHealthFilter === b.defaultHealthFilter &&
    a.collapseTerminalDefault === b.collapseTerminalDefault &&
    a.locale === b.locale &&
    a.contextAttachGranularity === b.contextAttachGranularity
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
  const activeViewRef = useRef<ActiveViewMode>(activeView);
  activeViewRef.current = activeView;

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

  const [analytics, setAnalytics] = useState<AnalyticsQueryResult | null>(null);
  const analyticsRef = useRef<AnalyticsQueryResult | null>(null);
  analyticsRef.current = analytics;

  const [rulesData, setRulesData] = useState<RulesListSnapshot | null>(null);
  const rulesDataRef = useRef<RulesListSnapshot | null>(null);
  rulesDataRef.current = rulesData;

  const [prefs, setPrefs] = useState<UiPrefs | null>(null);
  const prefsRef = useRef<UiPrefs | null>(null);
  prefsRef.current = prefs;
  const confirmedPrefsRef = useRef<UiPrefs | null>(null);
  const prefsMutationChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const prefsMutationEpochRef = useRef(0);
  const prefsSavingCountRef = useRef(0);
  const lastFocusPrefsSyncAtRef = useRef(0);

  const [rawCapabilities, setRawCapabilities] = useState<McpUiHostCapabilities | undefined>(
    undefined,
  );
  const [hostContext, setHostContext] = useState<HostContextSnapshot>(DEFAULT_HOST_CONTEXT);
  const [schedulerMetrics, setSchedulerMetrics] = useState<SchedulerMetricsSnapshot>(() =>
    scheduler.getMetrics(),
  );
  const wasDocumentHiddenRef = useRef(schedulerMetrics.documentHidden);
  const [themeRevision, setThemeRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [telemetryLoading, setTelemetryLoading] = useState(true);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [prefsLoading, setPrefsLoading] = useState(true);
  const [diagnosticsRefreshing, setDiagnosticsRefreshing] = useState(false);
  const [telemetryRefreshing, setTelemetryRefreshing] = useState(false);
  const [analyticsRefreshing, setAnalyticsRefreshing] = useState(false);
  const [analyticsClearing, setAnalyticsClearing] = useState(false);
  const analyticsClearingRef = useRef(false);
  const [rulesRefreshing, setRulesRefreshing] = useState(false);
  const [rulesMutating, setRulesMutating] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<TestRulesResult | null>(null);
  const [dryRunRunning, setDryRunRunning] = useState(false);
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

  const [analyticsErrorCode, setAnalyticsErrorCode] = useState<string | null>(null);
  const analyticsErrorCodeRef = useRef<string | null>(null);
  analyticsErrorCodeRef.current = analyticsErrorCode;
  const [analyticsErrorOperation, setAnalyticsErrorOperation] =
    useState<AnalyticsErrorOperation | null>(null);
  const [rulesErrorCode, setRulesErrorCode] = useState<string | null>(null);
  const [rulesErrorOperation, setRulesErrorOperation] = useState<RulesErrorOperation | null>(null);

  const [prefsLoadError, setPrefsLoadError] = useState<string | null>(null);
  const prefsLoadErrorRef = useRef<string | null>(null);
  prefsLoadErrorRef.current = prefsLoadError;

  const [prefsSaveError, setPrefsSaveError] = useState<string | null>(null);

  const manualDiagnosticsCountRef = useRef(0);
  const manualTelemetryCountRef = useRef(0);
  const manualAnalyticsCountRef = useRef(0);
  const analyticsRequestSeqRef = useRef(0);
  const analyticsClearEpochRef = useRef(0);
  const manualRulesCountRef = useRef(0);
  const rulesRequestSeqRef = useRef(0);
  const rulesMutationEpochRef = useRef(0);
  const rulesListAbortRef = useRef<AbortController | null>(null);
  const dryRunRequestSeqRef = useRef(0);
  const rulesTestAbortRef = useRef<AbortController | null>(null);
  const rulesTestDedupKeyRef = useRef<string | null>(null);
  const rulesMutatingCountRef = useRef(0);
  const rulesMutationChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const manualPrefsCountRef = useRef(0);
  const [connected, setConnected] = useState(false);
  const connectedRef = useRef(false);
  connectedRef.current = connected;
  const [toggleAuxPaneUnsupported, setToggleAuxPaneUnsupported] = useState(false);
  const toggleAuxPaneUnsupportedRef = useRef(false);
  const sendingWakeupRef = useRef(false);
  const modelContextChainRef = useRef<Promise<void>>(Promise.resolve());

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

    const themeGuard = new HostThemeVariableGuard();

    const applyAndStoreHostContext = (ctx: McpUiHostContext | undefined) => {
      if (!ctx || disposed) {
        return;
      }
      const prevContext = rawContextRef.current;
      const prevVars = prevContext?.styles?.variables;
      const incomingVars = ctx.styles?.variables as StyleVariableMap | undefined;
      const effectiveTheme: ThemePolarity | undefined =
        ctx.theme === "dark" || ctx.theme === "light"
          ? ctx.theme
          : prevContext?.theme === "dark" || prevContext?.theme === "light"
            ? prevContext.theme
            : undefined;

      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
      }

      const guardResult = themeGuard.apply({
        targetTheme: effectiveTheme,
        incomingVars,
        applyVars: (vars) => applyHostStyleVariables(vars),
      });

      let nextVars: McpUiStyles | undefined;
      if (guardResult.action === "passthrough") {
        nextVars =
          prevVars || ctx.styles?.variables
            ? ({ ...prevVars, ...ctx.styles?.variables } as McpUiStyles)
            : undefined;
      } else if (guardResult.action === "cached-restore") {
        const preservedNonColor: Record<string, string | undefined> = {};
        if (prevVars) {
          for (const [key, value] of Object.entries(prevVars)) {
            if (!key.startsWith("--color-")) {
              preservedNonColor[key] = value;
            }
          }
        }
        nextVars = {
          ...preservedNonColor,
          ...guardResult.appliedVars,
        } as McpUiStyles;
      } else if (guardResult.action === "fallback-cleared") {
        const preservedNonColor: Record<string, string | undefined> = {};
        if (prevVars) {
          for (const [key, value] of Object.entries(prevVars)) {
            if (!key.startsWith("--color-")) {
              preservedNonColor[key] = value;
            }
          }
        }
        if (guardResult.appliedVars) {
          for (const [key, value] of Object.entries(guardResult.appliedVars)) {
            if (!key.startsWith("--color-")) {
              preservedNonColor[key] = value;
            }
          }
        }
        nextVars =
          Object.keys(preservedNonColor).length > 0
            ? (preservedNonColor as McpUiStyles)
            : undefined;
      } else {
        nextVars = prevVars;
      }

      const nextLocale = ctx.locale ?? prevContext?.locale;

      rawContextRef.current = {
        ...prevContext,
        ...ctx,
        ...(nextLocale !== undefined ? { locale: nextLocale } : {}),
        styles:
          ctx.styles || prevContext?.styles || nextVars !== undefined
            ? {
                ...prevContext?.styles,
                ...ctx.styles,
                variables: nextVars,
              }
            : undefined,
      };

      const sdkHostContext = app.getHostContext();
      const merged = sdkHostContext
        ? {
            ...sdkHostContext,
            ...rawContextRef.current,
            ...(rawContextRef.current.locale !== undefined || sdkHostContext.locale !== undefined
              ? { locale: rawContextRef.current.locale ?? sdkHostContext.locale }
              : {}),
          }
        : rawContextRef.current;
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
      rawContextRef.current = undefined;
      themeGuard.reset();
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

  const syncRulesStrictModeFromPrefs = useCallback((strictMode: boolean | undefined) => {
    const resolved = strictMode ?? true;
    setRulesData((prev) => {
      if (!prev || prev.governanceStrictPreToolUse === resolved) {
        return prev;
      }
      const next: RulesListSnapshot = {
        ...prev,
        governanceStrictPreToolUse: resolved,
      };
      rulesDataRef.current = next;
      return next;
    });
  }, []);

  const applyExternalPrefs = useCallback(
    (incoming: UiPrefs, requestEpoch: number, opts?: { allowInSettings?: boolean }): boolean => {
      if (requestEpoch !== prefsMutationEpochRef.current || prefsSavingCountRef.current > 0) {
        return false;
      }
      if (!opts?.allowInSettings && activeViewRef.current === "settings") {
        return false;
      }
      const normalized = normalizeUiPrefs(incoming);
      if (
        areUiPrefsEqual(confirmedPrefsRef.current, normalized) &&
        areUiPrefsEqual(prefsRef.current, normalized)
      ) {
        syncRulesStrictModeFromPrefs(normalized.governanceStrictPreToolUse);
        return false;
      }
      confirmedPrefsRef.current = normalized;
      prefsRef.current = normalized;
      setPrefs(normalized);
      setPrefsLoadError(null);
      syncRulesStrictModeFromPrefs(normalized.governanceStrictPreToolUse);
      return true;
    },
    [syncRulesStrictModeFromPrefs],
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

      const requestEpoch = prefsMutationEpochRef.current;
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
              throw new Error(extractTelemetryToolError(result, "TELEMETRY_TOOL_ERROR"));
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
        if (snapshot.uiPrefs) {
          applyExternalPrefs(snapshot.uiPrefs, requestEpoch);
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
    [scheduler, applyExternalPrefs],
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
            throw new Error(extractTelemetryToolError(result, "LOG_TAIL_TOOL_ERROR"));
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

    const requestEpoch = prefsMutationEpochRef.current;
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
            throw new Error(extractTelemetryToolError(result, "RETRY_CONVERSATION_ERROR"));
          }
          if (isTelemetrySnapshot(result.structuredContent)) {
            return result.structuredContent;
          }
          throw new Error("INVALID_TELEMETRY_PAYLOAD");
        },
      });
      if (snapshot.uiPrefs) {
        applyExternalPrefs(snapshot.uiPrefs, requestEpoch);
      }
      setTelemetry(snapshot);
      return snapshot;
    } catch (error) {
      setTelemetryErrorCode(extractErrorCode(error));
      return null;
    } finally {
      setRetryingConversation(false);
    }
  }, [scheduler, applyExternalPrefs]);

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

      const requestEpoch = prefsMutationEpochRef.current;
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
        if (requestEpoch === prefsMutationEpochRef.current && prefsSavingCountRef.current === 0) {
          confirmedPrefsRef.current = loaded;
          if (!areUiPrefsEqual(prefsRef.current, loaded)) {
            prefsRef.current = loaded;
            setPrefs(loaded);
          }
          setPrefsLoadError(null);
          syncRulesStrictModeFromPrefs(loaded.governanceStrictPreToolUse);
        }
        return loaded;
      } catch (error) {
        if (requestEpoch === prefsMutationEpochRef.current && prefsSavingCountRef.current === 0) {
          setPrefsLoadError(extractErrorCode(error));
        }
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
    [scheduler, syncRulesStrictModeFromPrefs],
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

      // Bump mutation epoch synchronously so any earlier in-flight GET_PREFS or
      // telemetry snapshot cannot revert the user's newer preference choice.
      prefsMutationEpochRef.current += 1;

      const run = prefsMutationChainRef.current.then(async (): Promise<boolean> => {
        const previousConfirmed = confirmedPrefsRef.current;
        const base =
          prefsRef.current ?? previousConfirmed ?? normalizeUiPrefs({ ...DEFAULT_UI_PREFS });
        const optimisticPrefs = mutation.optimistic(base);

        prefsSavingCountRef.current += 1;
        setPrefsSaving(true);
        setPrefsSaveError(null);
        prefsRef.current = optimisticPrefs;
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
          prefsRef.current = saved;
          setPrefs(saved);
          setPrefsLoadError(null);
          setPrefsSaveError(null);
          syncRulesStrictModeFromPrefs(saved.governanceStrictPreToolUse);
          if (mutation.refreshTelemetryAfterSave) {
            void refreshTelemetry();
          }
          return true;
        } catch (error) {
          prefsRef.current = previousConfirmed;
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
    [scheduler, refreshTelemetry, syncRulesStrictModeFromPrefs],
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

  const runModelContextOperation = useCallback(
    (mode: "update" | "clear", text: string): Promise<UpdateModelContextResult> => {
      const bytes = mode === "update" ? UTF8_ENCODER.encode(text).byteLength : 0;
      const app = appRef.current;
      if (!app) {
        return Promise.resolve({
          ok: false,
          bytes,
          durationMs: 0,
          errorCode: "APP_NOT_CONNECTED",
          errorMessage: "MCP App bridge is not connected.",
        });
      }
      if (!capabilitiesRef.current.updateModelContext || surfaceRef.current === "global") {
        return Promise.resolve({
          ok: false,
          bytes,
          durationMs: 0,
          errorCode: "MODEL_CONTEXT_UNSUPPORTED",
          errorMessage: "Model context updates are unavailable on this surface.",
        });
      }

      const run = modelContextChainRef.current.then(async (): Promise<UpdateModelContextResult> => {
        const activeApp = appRef.current;
        if (!activeApp) {
          return {
            ok: false,
            bytes,
            durationMs: 0,
            errorCode: "APP_NOT_CONNECTED",
            errorMessage: "MCP App bridge is not connected.",
          };
        }
        if (!capabilitiesRef.current.updateModelContext || surfaceRef.current === "global") {
          return {
            ok: false,
            bytes,
            durationMs: 0,
            errorCode: "MODEL_CONTEXT_UNSUPPORTED",
            errorMessage: "Model context updates are unavailable on this surface.",
          };
        }

        const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        try {
          await activeApp.updateModelContext(
            mode === "update" ? { content: [{ type: "text", text }] } : { content: [] },
          );
          const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          return {
            ok: true,
            bytes,
            durationMs: Math.max(0, Math.round(endedAt - startedAt)),
          };
        } catch (error) {
          const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
          const rawMessage =
            error instanceof Error
              ? error.message.trim()
              : typeof error === "string"
                ? error.trim()
                : "Model context update rejected by host.";
          return {
            ok: false,
            bytes,
            durationMs: Math.max(0, Math.round(endedAt - startedAt)),
            errorCode: extractErrorCode(error),
            errorMessage: rawMessage.slice(0, 160) || "Model context update rejected by host.",
          };
        }
      });

      modelContextChainRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const updateModelContext = useCallback(
    (text: string): Promise<UpdateModelContextResult> => runModelContextOperation("update", text),
    [runModelContextOperation],
  );

  const clearModelContext = useCallback(
    (): Promise<UpdateModelContextResult> => runModelContextOperation("clear", ""),
    [runModelContextOperation],
  );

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

  const getAnalytics = useCallback(
    async (
      opts?: AnalyticsQueryRequest & { manual?: boolean },
    ): Promise<AnalyticsQueryResult | null> => {
      const app = appRef.current;
      if (!app) {
        return null;
      }

      const requestSeq = ++analyticsRequestSeqRef.current;
      const isManual = opts?.manual === true;
      const targetSurface = surfaceRef.current;
      const timeWindow = opts?.timeWindow ?? "7d";
      const scope = opts?.scope ?? (targetSurface === "global" ? "all" : "current");
      const topLimit =
        opts?.topLimit ??
        (targetSurface === "inline" ? ANALYTICS_TOP_LIMIT_INLINE : ANALYTICS_TOP_LIMIT_DEFAULT);
      const explicitConversationId = opts?.conversationId?.trim();
      const resolvedConversationId =
        scope === "current"
          ? explicitConversationId ||
            pinnedConversationIdRef.current.trim() ||
            boundConversationIdRef.current ||
            telemetryRef.current?.focusedConversationId ||
            undefined
          : undefined;

      if (isManual) {
        manualAnalyticsCountRef.current += 1;
        setAnalyticsRefreshing(true);
      }
      setAnalyticsLoading(true);
      setAnalyticsErrorCode(null);
      setAnalyticsErrorOperation(null);

      try {
        const dedupKey = `analytics:get:${analyticsClearEpochRef.current}:${timeWindow}:${scope}:${resolvedConversationId ?? "auto"}:${topLimit}`;
        const resultPayload = await scheduler.schedule({
          preferredLane: "D",
          toolName: MCP_TOOL_NAMES.GET_ANALYTICS,
          dedupKey,
          task: async () => {
            const result = await app.callServerTool({
              name: MCP_TOOL_NAMES.GET_ANALYTICS,
              arguments: {
                timeWindow,
                scope,
                topLimit,
                ...(resolvedConversationId ? { conversationId: resolvedConversationId } : {}),
                ...(opts?.conversationIds && opts.conversationIds.length > 0
                  ? { conversationIds: opts.conversationIds }
                  : {}),
              },
            });
            if (result.isError) {
              throw new Error(extractToolResultErrorText(result, "ANALYTICS_QUERY_ERROR"));
            }
            if (isAnalyticsQueryResultPayload(result.structuredContent)) {
              return result.structuredContent;
            }
            throw new Error("INVALID_ANALYTICS_PAYLOAD");
          },
        });

        if (requestSeq !== analyticsRequestSeqRef.current) {
          return null;
        }
        analyticsRef.current = resultPayload;
        setAnalytics(resultPayload);
        setAnalyticsErrorCode(null);
        setAnalyticsErrorOperation(null);
        return resultPayload;
      } catch (error) {
        if (requestSeq === analyticsRequestSeqRef.current) {
          setAnalyticsErrorCode(extractErrorCode(error));
          setAnalyticsErrorOperation("fetch");
        }
        return null;
      } finally {
        if (requestSeq === analyticsRequestSeqRef.current) {
          setAnalyticsLoading(false);
        }
        if (isManual) {
          manualAnalyticsCountRef.current = Math.max(0, manualAnalyticsCountRef.current - 1);
          if (manualAnalyticsCountRef.current === 0) {
            setAnalyticsRefreshing(false);
          }
        }
      }
    },
    [scheduler],
  );

  const clearAnalytics = useCallback(async (): Promise<AnalyticsClearResult | null> => {
    const app = appRef.current;
    if (!app || analyticsClearingRef.current) {
      return null;
    }

    analyticsClearingRef.current = true;
    setAnalyticsClearing(true);
    setAnalyticsErrorCode(null);
    setAnalyticsErrorOperation(null);
    analyticsClearEpochRef.current += 1;
    analyticsRequestSeqRef.current += 1;
    manualAnalyticsCountRef.current = 0;
    setAnalyticsLoading(false);
    setAnalyticsRefreshing(false);

    try {
      const clearResult = await scheduler.schedule({
        preferredLane: "C",
        toolName: MCP_TOOL_NAMES.CLEAR_ANALYTICS,
        task: async () => {
          const result = await app.callServerTool({
            name: MCP_TOOL_NAMES.CLEAR_ANALYTICS,
            arguments: {},
          });
          if (result.isError) {
            throw new Error(extractToolResultErrorText(result, "ANALYTICS_CLEAR_ERROR"));
          }
          if (isAnalyticsClearResultPayload(result.structuredContent)) {
            return result.structuredContent;
          }
          throw new Error("INVALID_ANALYTICS_CLEAR_PAYLOAD");
        },
      });

      setAnalytics((prev) => {
        const next = prev ? buildClearedAnalyticsResult(prev, clearResult.clearedAt) : null;
        analyticsRef.current = next;
        return next;
      });
      setAnalyticsErrorCode(null);
      setAnalyticsErrorOperation(null);
      return clearResult;
    } catch (error) {
      setAnalyticsErrorCode(extractErrorCode(error));
      setAnalyticsErrorOperation("clear");
      return null;
    } finally {
      analyticsClearingRef.current = false;
      setAnalyticsClearing(false);
    }
  }, [scheduler]);

  const refreshRules = useCallback(
    async (opts?: { manual?: boolean }): Promise<RulesListSnapshot | null> => {
      const app = appRef.current;
      if (!app) {
        return null;
      }

      const requestSeq = ++rulesRequestSeqRef.current;
      const requestEpoch = rulesMutationEpochRef.current;
      const isManual = opts?.manual === true;
      const shouldShowInitialSkeleton = rulesDataRef.current === null;

      if (isManual) {
        manualRulesCountRef.current += 1;
        setRulesRefreshing(true);
      }
      if (shouldShowInitialSkeleton) {
        setRulesLoading(true);
      }
      setRulesErrorCode(null);
      setRulesErrorOperation(null);

      let taskController: AbortController | null = null;
      try {
        const snapshot = await scheduler.schedule({
          preferredLane: "D",
          toolName: MCP_TOOL_NAMES.LIST_RULES,
          dedupKey: `rules:list:${requestEpoch}`,
          task: async () => {
            const controller = new AbortController();
            taskController = controller;
            rulesListAbortRef.current = controller;
            try {
              const result = await app.callServerTool({
                name: MCP_TOOL_NAMES.LIST_RULES,
                arguments: {},
              });
              if (result.isError) {
                throw new Error(extractToolResultErrorText(result, "RULES_LIST_ERROR"));
              }
              if (isRulesListSnapshotPayload(result.structuredContent)) {
                return result.structuredContent;
              }
              throw new Error("INVALID_RULES_LIST_PAYLOAD");
            } finally {
              if (rulesListAbortRef.current === controller) {
                rulesListAbortRef.current = null;
              }
            }
          },
        });

        const controllerAborted =
          taskController !== null && (taskController as AbortController).signal.aborted;
        if (
          controllerAborted ||
          requestEpoch !== rulesMutationEpochRef.current ||
          requestSeq !== rulesRequestSeqRef.current
        ) {
          return null;
        }
        rulesDataRef.current = snapshot;
        setRulesData(snapshot);
        setRulesErrorCode(null);
        setRulesErrorOperation(null);
        return snapshot;
      } catch (error) {
        const controllerAborted =
          taskController !== null && (taskController as AbortController).signal.aborted;
        if (
          !controllerAborted &&
          requestEpoch === rulesMutationEpochRef.current &&
          requestSeq === rulesRequestSeqRef.current
        ) {
          setRulesErrorCode(extractErrorCode(error));
          setRulesErrorOperation("fetch");
        }
        return null;
      } finally {
        if (
          shouldShowInitialSkeleton &&
          requestEpoch === rulesMutationEpochRef.current &&
          requestSeq === rulesRequestSeqRef.current
        ) {
          setRulesLoading(false);
        }
        if (isManual) {
          manualRulesCountRef.current = Math.max(0, manualRulesCountRef.current - 1);
          if (manualRulesCountRef.current === 0) {
            setRulesRefreshing(false);
          }
        }
      }
    },
    [scheduler],
  );

  const executeRulesMutation = useCallback(
    async <T extends { ok: boolean }>(
      toolName: string,
      args: Record<string, unknown>,
      fallbackErrorCode: string,
      invalidPayloadCode: string,
    ): Promise<T | null> => {
      const app = appRef.current;
      if (!app) {
        setRulesErrorCode("APP_NOT_CONNECTED");
        setRulesErrorOperation("mutation");
        return null;
      }

      // Advance epoch synchronously and abort any in-flight LIST_RULES from a prior epoch
      // so stale pre-mutation responses can never overwrite post-mutation state.
      rulesMutationEpochRef.current += 1;
      rulesListAbortRef.current?.abort();
      rulesListAbortRef.current = null;

      const run = rulesMutationChainRef.current.then(async (): Promise<T | null> => {
        rulesMutatingCountRef.current += 1;
        setRulesMutating(true);
        setRulesErrorCode(null);
        setRulesErrorOperation(null);

        try {
          const outcome = await scheduler.schedule({
            preferredLane: "C",
            toolName,
            task: async () => {
              const result = await app.callServerTool({
                name: toolName,
                arguments: args,
              });
              if (result.isError) {
                throw new Error(extractToolResultErrorText(result, fallbackErrorCode));
              }
              if (isRulesOutcomePayload<T>(result.structuredContent)) {
                return result.structuredContent;
              }
              throw new Error(invalidPayloadCode);
            },
          });

          setRulesErrorCode(null);
          setRulesErrorOperation(null);
          if (outcome.ok) {
            rulesMutationEpochRef.current += 1;
            void refreshRules();
          }
          return outcome;
        } catch (error) {
          setRulesErrorCode(extractErrorCode(error));
          setRulesErrorOperation("mutation");
          return null;
        } finally {
          rulesMutatingCountRef.current = Math.max(0, rulesMutatingCountRef.current - 1);
          if (rulesMutatingCountRef.current === 0) {
            setRulesMutating(false);
          }
        }
      });

      rulesMutationChainRef.current = run.catch(() => null);
      return run;
    },
    [scheduler, refreshRules],
  );

  const saveRulePack = useCallback(
    (input: SaveRulePackInput): Promise<SaveRulePackResult | null> =>
      executeRulesMutation<SaveRulePackResult>(
        MCP_TOOL_NAMES.SAVE_RULE_PACK,
        {
          ...(input.packJson !== undefined ? { packJson: input.packJson } : {}),
          ...(input.pack !== undefined ? { pack: input.pack } : {}),
          ...(input.confirmOverwrite !== undefined
            ? { confirmOverwrite: input.confirmOverwrite }
            : {}),
        },
        "SAVE_RULE_PACK_ERROR",
        "INVALID_SAVE_RULE_PACK_PAYLOAD",
      ),
    [executeRulesMutation],
  );

  const saveLocalRule = useCallback(
    (input: SaveLocalRuleInput): Promise<SaveLocalRuleResult | null> =>
      executeRulesMutation<SaveLocalRuleResult>(
        MCP_TOOL_NAMES.SAVE_LOCAL_RULE,
        {
          rule: input.rule,
          ...(input.allowOverwriteRuleId !== undefined
            ? { allowOverwriteRuleId: input.allowOverwriteRuleId }
            : {}),
        },
        "SAVE_LOCAL_RULE_ERROR",
        "INVALID_SAVE_LOCAL_RULE_PAYLOAD",
      ),
    [executeRulesMutation],
  );

  const toggleRule = useCallback(
    (input: ToggleRuleInput): Promise<ToggleRuleResult | null> =>
      executeRulesMutation<ToggleRuleResult>(
        MCP_TOOL_NAMES.TOGGLE_RULE,
        {
          packId: input.packId,
          ...(input.ruleId !== undefined ? { ruleId: input.ruleId } : {}),
          enabled: input.enabled,
        },
        "TOGGLE_RULE_ERROR",
        "INVALID_TOGGLE_RULE_PAYLOAD",
      ),
    [executeRulesMutation],
  );

  const deleteRule = useCallback(
    (input: DeleteRuleInput): Promise<DeleteRuleResult | null> =>
      executeRulesMutation<DeleteRuleResult>(
        MCP_TOOL_NAMES.DELETE_RULE,
        {
          packId: input.packId,
          ...(input.ruleId !== undefined ? { ruleId: input.ruleId } : {}),
        },
        "DELETE_RULE_ERROR",
        "INVALID_DELETE_RULE_PAYLOAD",
      ),
    [executeRulesMutation],
  );

  const testRules = useCallback(
    async (input: TestRulesInput): Promise<TestRulesResult | null> => {
      const app = appRef.current;
      if (!app) {
        setRulesErrorCode("APP_NOT_CONNECTED");
        setRulesErrorOperation("test");
        return null;
      }

      const requestSeq = ++dryRunRequestSeqRef.current;
      setDryRunRunning(true);
      setRulesErrorCode(null);
      setRulesErrorOperation(null);

      const draftKey = input.draftRule ? JSON.stringify(input.draftRule) : "none";
      const dedupKey = `rules:test:${input.strictMode === undefined ? "auto" : String(input.strictMode)}:${input.command}:${draftKey}`;
      if (rulesTestDedupKeyRef.current !== null && rulesTestDedupKeyRef.current !== dedupKey) {
        rulesTestAbortRef.current?.abort();
        rulesTestAbortRef.current = null;
      }
      rulesTestDedupKeyRef.current = dedupKey;

      let taskController: AbortController | null = null;
      try {
        const outcome = await scheduler.schedule({
          preferredLane: "D",
          toolName: MCP_TOOL_NAMES.TEST_RULES,
          dedupKey,
          task: async () => {
            const controller = new AbortController();
            taskController = controller;
            rulesTestAbortRef.current = controller;
            try {
              const result = await app.callServerTool({
                name: MCP_TOOL_NAMES.TEST_RULES,
                arguments: {
                  command: input.command,
                  ...(input.strictMode !== undefined ? { strictMode: input.strictMode } : {}),
                  ...(input.draftRule !== undefined ? { draftRule: input.draftRule } : {}),
                },
              });
              if (result.isError) {
                throw new Error(extractToolResultErrorText(result, "TEST_RULES_ERROR"));
              }
              if (isRulesOutcomePayload<TestRulesResult>(result.structuredContent)) {
                return result.structuredContent;
              }
              throw new Error("INVALID_TEST_RULES_PAYLOAD");
            } finally {
              if (rulesTestAbortRef.current === controller) {
                rulesTestAbortRef.current = null;
              }
            }
          },
        });

        const controllerAborted =
          taskController !== null && (taskController as AbortController).signal.aborted;
        if (controllerAborted || requestSeq !== dryRunRequestSeqRef.current) {
          return null;
        }
        setDryRunResult(outcome);
        setRulesErrorCode(null);
        setRulesErrorOperation(null);
        return outcome;
      } catch (error) {
        const controllerAborted =
          taskController !== null && (taskController as AbortController).signal.aborted;
        if (!controllerAborted && requestSeq === dryRunRequestSeqRef.current) {
          setRulesErrorCode(extractErrorCode(error));
          setRulesErrorOperation("test");
        }
        return null;
      } finally {
        if (requestSeq === dryRunRequestSeqRef.current) {
          setDryRunRunning(false);
        }
      }
    },
    [scheduler],
  );

  const triggerFocusPrefsRehydration = useCallback(() => {
    if (!connectedRef.current || !capabilitiesRef.current.serverTools) {
      return;
    }
    if (activeViewRef.current === "settings" || prefsSavingCountRef.current > 0) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden) {
      return;
    }
    const now = Date.now();
    if (now - lastFocusPrefsSyncAtRef.current < FOCUS_PREFS_SYNC_THROTTLE_MS) {
      return;
    }
    lastFocusPrefsSyncAtRef.current = now;
    void refreshPrefs();
  }, [refreshPrefs]);

  // Trigger initial telemetry snapshot and persisted UI preferences once connected.
  useEffect(() => {
    if (!connected || !capabilities.serverTools) {
      return;
    }
    lastFocusPrefsSyncAtRef.current = Date.now();
    void refreshTelemetry();
    void refreshPrefs();
  }, [connected, capabilities.serverTools, refreshTelemetry, refreshPrefs]);

  // Load hygiene rule packs on demand when entering the Rules view.
  useEffect(() => {
    if (!connected || !capabilities.serverTools || activeView !== "rules") {
      return;
    }
    if (rulesDataRef.current === null) {
      void refreshRules();
    }
  }, [connected, capabilities.serverTools, activeView, refreshRules]);

  // Rehydrate persisted preferences immediately when a hidden iframe becomes visible again.
  useEffect(() => {
    const prevHidden = wasDocumentHiddenRef.current;
    wasDocumentHiddenRef.current = schedulerMetrics.documentHidden;
    if (prevHidden && !schedulerMetrics.documentHidden) {
      triggerFocusPrefsRehydration();
    }
  }, [schedulerMetrics.documentHidden, triggerFocusPrefsRehydration]);

  // Rehydrate persisted preferences when the iframe window regains focus.
  useEffect(() => {
    if (!connected || !capabilities.serverTools || typeof window === "undefined") {
      return;
    }
    const handleWindowFocus = () => {
      triggerFocusPrefsRehydration();
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [connected, capabilities.serverTools, triggerFocusPrefsRehydration]);

  // Visibility-aware background polling (2500ms active, 10000ms hidden).
  // Pause high-frequency polling while Settings or Insights is open so edits/charts are never disrupted.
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
    analytics,
    rulesData,
    prefs,
    capabilities,
    hostContext,
    schedulerMetrics,
    documentHidden: schedulerMetrics.documentHidden,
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
  };
}
