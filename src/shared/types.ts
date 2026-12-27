import {
  ANALYTICS_SCOPES,
  ANALYTICS_TIME_WINDOWS,
  CONTEXT_ATTACH_GRANULARITIES,
  DEFAULT_UI_PREFS,
  HEALTH_FILTER_KEYS,
  HEALTH_STATES,
  PROBED_ENV_KEYS,
  SURFACE_SUBTITLES,
  UI_LOCALE_PREF_VALUES,
  UI_PREFS_LIMITS,
} from "./constants";

export type SurfaceType = "aux_pane" | "global" | "inline";
export type SurfaceSubtitle = (typeof SURFACE_SUBTITLES)[SurfaceType];
export type ProbedEnvKey = (typeof PROBED_ENV_KEYS)[number];
export type EnvPresenceState = "present" | "missing";

export interface RedactedEnvEntry {
  key: ProbedEnvKey;
  status: EnvPresenceState;
  length: number;
  preview: string;
  redacted: boolean;
}

export interface HookProbeSnapshot {
  schemaVersion: 1;
  capturedAt: string;
  hookEventName: string;
  platform: string;
  nodeVersion: string;
  durationMs: number;
  env: Record<ProbedEnvKey, RedactedEnvEntry>;
}

export interface ServerEnvSnapshot {
  capturedAt: string;
  platform: string;
  nodeVersion: string;
  serverName: string;
  pluginVersion: string;
  pluginDataDir: string;
  env: Record<ProbedEnvKey, RedactedEnvEntry>;
}

export type HookProbeStatus = "synced" | "pending" | "corrupt";

export interface HostContextProbeKeys {
  capturedAt: string;
  lastToolName?: string;
  extraKeys: string[];
  mcpReqKeys?: string[];
  metaKeys: string[];
  envelopeKeys?: string[];
  nestedAntigravityKeys: string[];
  sessionIdPresent?: boolean;
  resolvedConversationIdPresent: boolean;
}

export interface HostDiagnosticsReport {
  schemaVersion: 1;
  generatedAt: string;
  surface: SurfaceType;
  server: ServerEnvSnapshot;
  hookProbe: HookProbeSnapshot | null;
  hookProbeStatus: HookProbeStatus;
  hookProbeError?: string;
  hostContextProbe?: HostContextProbeKeys;
}

export interface EntrypointToolResult {
  surface: SurfaceType;
  surfaceSubtitle: SurfaceSubtitle;
  diagnostics: HostDiagnosticsReport;
  conversationId?: string;
}

export interface PingLaneRequest {
  seq: number;
  laneId?: string;
  delayMs?: number;
}

export interface PingLaneResult {
  seq: number;
  laneId: string;
  echoedAt: string;
  delayMs: number;
}

export interface HostCapabilitiesSnapshot {
  serverTools: boolean;
  message: boolean;
  updateModelContext: boolean;
  openLinks: boolean;
  toggleAuxPane: "available" | "unavailable_global" | "unsupported" | "unprobed";
}

export interface HostContextSnapshot {
  theme: "light" | "dark" | "unknown";
  displayMode: string;
  platform: string;
  locale?: string;
  timeZone?: string;
  maxHeight?: number;
  rawKeys?: string[];
  toolInfoKeys?: string[];
}

export type SchedulerLaneId = "A" | "B" | "C" | "D";
export type LaneState = "idle" | "in_flight" | "queued" | "error";

export interface LaneStatusSnapshot {
  laneId: SchedulerLaneId;
  state: LaneState;
  activeToolName?: string;
  startedAt?: string;
  completedCount: number;
  lastDurationMs?: number;
  lastError?: string;
}

export interface SchedulerMetricsSnapshot {
  maxConcurrency: 4;
  inFlightCount: number;
  peakInFlightCount: number;
  queuedCount: number;
  totalDispatched: number;
  totalCompleted: number;
  totalDeduped: number;
  totalFailed: number;
  documentHidden: boolean;
  pollIntervalMs: number;
  lanes: LaneStatusSnapshot[];
}

export interface ThemeSwatchReading {
  cssVar: string;
  label: string;
  fallback: string;
  computedValue: string;
  fallbackActive: boolean;
}

export interface BaselineExportReport {
  schemaVersion: 1;
  exportedAt: string;
  plugin: {
    name: string;
    displayName: string;
    version: string;
    serverName: string;
  };
  surface: SurfaceType;
  surfaceSubtitle: SurfaceSubtitle;
  diagnostics: HostDiagnosticsReport | null;
  capabilities: HostCapabilitiesSnapshot;
  hostContext: HostContextSnapshot;
  themeSwatches: ThemeSwatchReading[];
  scheduler: SchedulerMetricsSnapshot;
}

// ---------------------------------------------------------------------------
// Phase 2: ANSI Parsing Contract
// ---------------------------------------------------------------------------

export type AnsiSpanColor =
  | "default"
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "brightBlack"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite";

export type LogLineSeverity = "normal" | "warn" | "error";

export interface AnsiSpan {
  text: string;
  color: AnsiSpanColor;
  bold: boolean;
  dim: boolean;
}

export interface AnsiLogLine {
  lineNumber: number;
  rawText: string;
  plainText: string;
  severity: LogLineSeverity;
  isStderr: boolean;
  spans: AnsiSpan[];
}

// ---------------------------------------------------------------------------
// Phase 2: ConversationService & FS-Only Degradation Contract
// ---------------------------------------------------------------------------

export type ConversationRunState =
  | "RUN_STATE_IDLE"
  | "RUN_STATE_RUNNING"
  | "RUN_STATE_CANCELLING"
  | "RUN_STATE_UNKNOWN";

export type ConversationDegradedReason =
  | "missing_env"
  | "timeout"
  | "auth_error"
  | "unreachable"
  | "invalid_response";

export type ConversationServiceMode = "ls_and_fs" | "fs_only";

export interface ConversationServiceStatus {
  mode: ConversationServiceMode;
  degradedReason?: ConversationDegradedReason;
  degradedDetail?: string;
  lastAttemptAt: string;
  lastSuccessAt?: string;
  endpoint?: string;
}

export interface ConversationRecord {
  id: string;
  title?: string;
  runState: ConversationRunState;
  updateTime?: string;
  createTime?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  archived?: boolean;
}

// ---------------------------------------------------------------------------
// Phase 2: Dual-Source Fusion & Telemetry Model
// ---------------------------------------------------------------------------

export type TelemetryTaskStatus = "running" | "silent" | "completed" | "failed" | "pending";

export type DualSourceDiscrepancyKind =
  | "ls_running_fs_completed"
  | "ls_running_fs_failed"
  | "ls_running_fs_idle_undelivered"
  | "ls_idle_fs_running";

export interface DualSourceDiscrepancy {
  kind: DualSourceDiscrepancyKind;
  label: string;
  detail: string;
  severity: "warn" | "err";
}

export interface DualSourceStatus {
  lsRunState?: ConversationRunState;
  fsStatus: TelemetryTaskStatus;
  hasDiscrepancy: boolean;
  discrepancy?: DualSourceDiscrepancy;
}

export interface SubagentSummary {
  conversationId: string;
  typeName: string;
  role: string;
  state: "SUBAGENT_STATE_ALIVE" | "SUBAGENT_STATE_KILLED" | string;
  spawnStepIndex?: number;
  workspaceUris: string[];
}

// ---------------------------------------------------------------------------
// Phase 3: Windows OS Process Probe & 6-State Health Diagnostics Contract
// ---------------------------------------------------------------------------

export type OpaqueBoundaryKind = "none" | "wsl_vm" | "remote_ssh" | "container_proxy";

// ---------------------------------------------------------------------------
// Phase 12: On-Demand WSL2 Guest-Side Lightweight Probe Contract (redacted)
// ---------------------------------------------------------------------------

export type WslGuestProbeStatus =
  | "ok"
  | "no_match"
  | "ambiguous"
  | "unavailable"
  | "timeout"
  | "error";

export type WslGuestVerdict =
  | "active_compute"
  | "remote_wait"
  | "non_interactive_wait"
  | "stdin_blocked"
  | "inconclusive";

export type WslGuestStdinKind = "dev_null" | "pipe" | "tty" | "socket" | "other" | "unknown";

/**
 * Redacted WSL2 guest diagnostic digest safe for snapshot serialization, UI rendering,
 * and model diagnostics. Raw Linux cmdline and filesystem paths are intentionally excluded.
 */
export interface WslGuestDiagnostics {
  readonly probeStatus: WslGuestProbeStatus;
  readonly verdict: WslGuestVerdict;
  readonly distro?: string;
  readonly leafPid?: number;
  readonly leafComm?: string;
  readonly wchan?: string;
  readonly stdinKind?: WslGuestStdinKind;
  readonly establishedTcpCount?: number;
  readonly sampledAt: string;
  readonly consecutiveZeroGrowth: number;
}
export type TaskKind = "shell" | "schedule" | "unknown";
export type HealthState = (typeof HEALTH_STATES)[number];
export type HealthRootCause =
  | "GRANDCHILD_HANDLE_LEAK"
  | "STDOUT_BUFFERING"
  | "STDIN_BLOCKED"
  | "OPAQUE_PROXY_WAIT"
  | "UNKNOWN_SILENT"
  | "APPROVAL_GATE"
  | "PROCESS_EXITED_STALE_STATE";
export type WakeupReason =
  | "deadlock_detected"
  | "zombie_stale_detected"
  | "undelivered_messages"
  | "ls_running_fs_terminal";
export type ProbeConfidence = "high" | "medium" | "low" | "none";
export type ProbeMode = "win32_cim" | "noop_fallback";

export interface ListeningPortInfo {
  localAddress: string;
  localPort: number;
  owningProcess: number;
  state: string;
}

export interface ProcessTreeDigest {
  rootPid?: number;
  rootName?: string;
  rootCreationDateIso?: string;
  pidCreationDates?: Record<string, string>;
  rootCommandLineRedacted?: string;
  descendantPids: number[];
  orphanPids: number[];
  totalProcessCount: number;
  hasOrphanGrandchild: boolean;
  cpuDelta100ns?: string;
  ioTransferDeltaBytes?: string;
  otherTransferDeltaBytes?: string;
  otherOperationDelta?: string;
}

export interface TaskHealthDiagnostics {
  healthState: HealthState;
  rootCause?: HealthRootCause;
  wakeupNeeded: boolean;
  wakeupReason?: WakeupReason;
  probeMode: ProbeMode;
  probeConfidence: ProbeConfidence;
  probeExempt?: boolean;
  boundaryKind?: OpaqueBoundaryKind;
  exitDeliveryPending?: boolean;
  opaqueTimeoutOnly?: boolean;
  readonly wslGuest?: WslGuestDiagnostics;
  processTree?: ProcessTreeDigest;
  listeningPorts: ListeningPortInfo[];
  consecutiveZeroGrowth: number;
  evaluatedAt: string;
  summary?: string;
}

export type HealthStateCounts = Record<HealthState, number>;

export interface HealthUnreadAlert {
  id: string;
  taskKey: string;
  conversationId: string;
  parentConversationId?: string;
  healthState: HealthState;
  rootCause?: HealthRootCause;
  wakeupReason?: WakeupReason;
  listeningPorts?: number[];
  summary: string;
  detectedAt: string;
}

/**
 * In-memory OS process sample returned by IOsProcessProbe (uses ES bigint; never serialized raw to JSON).
 */
export interface OsProcessSample {
  pid: number;
  parentPid: number;
  name: string;
  commandLine?: string;
  executablePath?: string;
  creationDateIso?: string;
  creationTimeMs?: number;
  kernelModeTime100ns: bigint;
  userModeTime100ns: bigint;
  readTransferCount: bigint;
  writeTransferCount: bigint;
  otherTransferCount: bigint;
  otherOperationCount: bigint;
  workingSetSizeBytes?: number;
}

export interface OsProcessSnapshot {
  mode: ProbeMode;
  supported: boolean;
  capturedAt: string;
  capturedAtMs: number;
  fromCache: boolean;
  processes: OsProcessSample[];
  error?: string;
}

export interface ProcessTreeCounters {
  cpuTime100ns: bigint;
  ioTransferBytes: bigint;
  otherTransferBytes: bigint;
  otherOperationCount: bigint;
}

export interface ProcessMatchDimensions {
  ancestorOrOrphanChain: boolean;
  commandFingerprint: boolean;
  timeWindow: boolean;
  hookBoost: boolean;
}

export interface ProcessMatchResult {
  taskCompositeId: string;
  confidence: ProbeConfidence;
  boundaryKind?: OpaqueBoundaryKind;
  score: number;
  ambiguousTie: boolean;
  rootPid?: number;
  rootName?: string;
  rootCreationDateIso?: string;
  rootCommandLineRedacted?: string;
  descendantPids: number[];
  orphanPids: number[];
  hasOrphanGrandchild: boolean;
  matchedProcesses: OsProcessSample[];
  counters?: ProcessTreeCounters;
  dimensions: ProcessMatchDimensions;
}

export interface FsTaskTelemetry {
  taskKey: string;
  conversationId: string;
  taskStepIndex: number;
  taskKind?: TaskKind;
  title: string;
  commandLine?: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number;
  status: TelemetryTaskStatus;
  logPath?: string;
  logExists: boolean;
  logBytes: number;
  lastLogGrowthAt?: string;
  quietDurationMs: number;
  recentBytesPerSec: number;
  notificationTimeoutSec?: number;
  isApprovalPending?: boolean;
  undeliveredCount?: number;
}

export interface PendingRunCommandSummary {
  stepIndex: number;
  title?: string;
  commandLine?: string;
  bypassSandbox?: boolean;
}

export interface FsSessionTelemetry {
  conversationId: string;
  brainDir: string;
  workspaceName?: string;
  annotationTitle?: string;
  sessionTitle?: string;
  lastUserViewTimeMs?: number;
  transcriptUpdatedAtMs?: number;
  lastActivityAt: string;
  undeliveredCount: number;
  tasks: FsTaskTelemetry[];
  subagents: SubagentSummary[];
  hasPendingApproval: boolean;
  resolvedStepIndices?: number[];
  pendingRunCommands?: PendingRunCommandSummary[];
}

export type TelemetryTask = FsTaskTelemetry & {
  logFileUri?: string;
  sessionTitle?: string;
  parentConversationId?: string;
  undeliveredCount: number;
  dualSource: DualSourceStatus;
  hookToolCallId?: string;
  health?: TaskHealthDiagnostics;
};

/**
 * Returns the globally unique composite task identifier `${conversationId}::${taskKey}`.
 */
export function getTaskCompositeId(
  task: Pick<FsTaskTelemetry, "conversationId" | "taskKey">,
): string {
  return `${task.conversationId}::${task.taskKey}`;
}

export interface TelemetrySession {
  conversationId: string;
  workspaceName?: string;
  title?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  lsRunState?: ConversationRunState;
  lastActivityAt: string;
  undeliveredCount: number;
  subagents: SubagentSummary[];
  tasks: TelemetryTask[];
  discrepancy?: DualSourceDiscrepancy;
  hasPendingApproval?: boolean;
}

export type SessionFocusSource = "host" | "pinned" | "hook" | "activity";

export interface SessionCatalogEntry {
  conversationId: string;
  title?: string;
  workspaceName?: string;
  lastActivityAt: string;
  inActiveWindow: boolean;
}

export interface TelemetrySnapshot {
  schemaVersion: 1;
  generatedAt: string;
  windowHours: number;
  maxSessions: number;
  focusedConversationId?: string;
  focusedSessionIds?: string[];
  focusSource?: SessionFocusSource;
  sessionCatalog?: SessionCatalogEntry[];
  conversationStatus: ConversationServiceStatus;
  summary: {
    activeSessionCount: number;
    totalTaskCount: number;
    runningTaskCount: number;
    silentTaskCount: number;
    discrepancyCount: number;
    undeliveredCount: number;
    healthCounts?: HealthStateCounts;
    wakeupNeededCount?: number;
    probeMode?: ProbeMode;
  };
  sessions: TelemetrySession[];
  tasks: TelemetryTask[];
  escalation?: EscalationSnapshotState;
  uiPrefs?: UiPrefs;
}

// ---------------------------------------------------------------------------
// Phase 2: Byte-Offset Log Tail Pagination Contract
// ---------------------------------------------------------------------------

export type LogTailMode = "tail" | "earlier" | "follow";

export interface LogTailRequest {
  logPath: string;
  mode: LogTailMode;
  cursorOffset?: number;
  chunkBytes?: number;
}

export interface LogTailResponse {
  ok: boolean;
  logPath: string;
  content: string;
  startOffset: number;
  endOffset: number;
  totalBytes: number;
  prevOffset: number;
  hasEarlier: boolean;
  truncated: boolean;
  chunkBytes: number;
  errorCode?: string;
  errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Phase 2 & Phase 4: PLUGIN_DATA Lock-Free State Bridge & Governance Contract
// ---------------------------------------------------------------------------

export type BridgeEventDecision =
  | "allow"
  | "deny"
  | "ask"
  | "force_ask"
  | "rewritten"
  | "bypassed"
  | "warn";

export interface BridgeEvent {
  schemaVersion: 1;
  ts: string;
  hookEventName: "SessionStart" | "PreInvocation" | "PreToolUse" | "PostToolUse";
  conversationId?: string;
  stepIdx?: number;
  toolCallId?: string;
  toolName?: string;
  commandPreview?: string;
  cwd?: string;
  decision?: BridgeEventDecision;
  matchedRuleId?: string;
  matchedRuleIds?: readonly string[];
  bypassSandbox?: boolean;
  waitMsBeforeAsync?: number;
  notificationTimeoutSec?: number;
  exitCode?: number;
  durationMs?: number;
  error?: string;
}

export interface HealthSnapshotTaskDigest {
  taskKey: string;
  conversationId: string;
  parentConversationId?: string;
  status: TelemetryTaskStatus;
  lastLogGrowthAt?: string;
  logBytes: number;
  undeliveredCount: number;
  discrepancyLabel?: string;
  healthState?: HealthState;
  rootCause?: HealthRootCause;
  wakeupNeeded?: boolean;
  wakeupReason?: WakeupReason;
  probeConfidence?: ProbeConfidence;
  listeningPorts?: ListeningPortInfo[];
  rootPid?: number;
  orphanPids?: number[];
}

export interface HealthSnapshot {
  schemaVersion: 1;
  revision: number;
  generatedAt: string;
  lsConnection: ConversationServiceStatus;
  activeSessionCount: number;
  runningTaskCount: number;
  discrepancyCount: number;
  probeMode?: ProbeMode;
  healthCounts?: HealthStateCounts;
  wakeupNeededCount?: number;
  unreadAlerts?: HealthUnreadAlert[];
  tasks: HealthSnapshotTaskDigest[];
}

export type HealthFilterKey = (typeof HEALTH_FILTER_KEYS)[number];
export type UiLocalePref = (typeof UI_LOCALE_PREF_VALUES)[number] | (string & {});
export type ContextAttachGranularity = (typeof CONTEXT_ATTACH_GRANULARITIES)[number];

const LOCALE_CODE_FORMAT_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const BUILTIN_LOCALE_PREF_SET = new Set<string>(UI_LOCALE_PREF_VALUES);
const ALLOWED_LOCALE_CODES = new Set<string>(UI_LOCALE_PREF_VALUES);

function findAllowedLocaleCode(normalizedLower: string): string | undefined {
  for (const code of ALLOWED_LOCALE_CODES) {
    if (code.toLowerCase() === normalizedLower) {
      return code;
    }
  }
  return undefined;
}

/**
 * Registers a dynamically added extension locale code in the zero-dependency allowlist.
 * Called by `registerLocalePack()` in `src/shared/i18n/registry.ts` so `src/shared/types.ts`
 * never imports the i18n bundle.
 */
export function registerAllowedLocaleCode(code: string): void {
  if (typeof code !== "string") {
    return;
  }
  const trimmed = code.trim().replace(/_/g, "-");
  if (
    trimmed.length < 2 ||
    trimmed.length > 32 ||
    trimmed.toLowerCase() === "auto" ||
    !LOCALE_CODE_FORMAT_RE.test(trimmed)
  ) {
    return;
  }
  if (!findAllowedLocaleCode(trimmed.toLowerCase())) {
    ALLOWED_LOCALE_CODES.add(trimmed);
  }
}

/**
 * Removes an extension locale code from the zero-dependency allowlist.
 * Built-in values ("auto", "en", "zh-CN") cannot be removed.
 */
export function unregisterAllowedLocaleCode(code: string): boolean {
  if (typeof code !== "string") {
    return false;
  }
  const trimmed = code.trim().replace(/_/g, "-");
  if (!trimmed) {
    return false;
  }
  const matched = findAllowedLocaleCode(trimmed.toLowerCase());
  if (!matched || BUILTIN_LOCALE_PREF_SET.has(matched)) {
    return false;
  }
  return ALLOWED_LOCALE_CODES.delete(matched);
}

/**
 * Resets the zero-dependency locale allowlist back to built-in values for test isolation.
 */
export function resetAllowedLocaleCodesForTests(): void {
  ALLOWED_LOCALE_CODES.clear();
  for (const builtin of UI_LOCALE_PREF_VALUES) {
    ALLOWED_LOCALE_CODES.add(builtin);
  }
}

/**
 * Checks whether a value is a syntactically well-formed locale preference string
 * ("auto" or a valid BCP-47-like tag within 2..32 chars), regardless of runtime registration.
 */
export function isWellFormedLocaleCode(raw: unknown): raw is string {
  if (typeof raw !== "string") {
    return false;
  }
  const trimmed = raw.trim().replace(/_/g, "-");
  if (trimmed.length < 2 || trimmed.length > 32) {
    return false;
  }
  return trimmed.toLowerCase() === "auto" || LOCALE_CODE_FORMAT_RE.test(trimmed);
}

function resolveAllowedLocaleCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim().replace(/_/g, "-");
  if (trimmed.length < 2 || trimmed.length > 32) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  const exact = findAllowedLocaleCode(lower);
  if (exact) {
    return exact;
  }
  if (!LOCALE_CODE_FORMAT_RE.test(trimmed)) {
    return undefined;
  }
  if (lower === "zh" || lower.startsWith("zh-")) {
    return findAllowedLocaleCode("zh-cn");
  }
  return undefined;
}

export type UiPrefsPatch = Partial<Omit<UiPrefs, "schemaVersion" | "updatedAt">>;

export type UiPrefsValidationField =
  | "silenceThresholdMs"
  | "deadlockConfirmMs"
  | "defaultHealthFilter"
  | "collapseTerminalDefault"
  | "autoFollowDefault"
  | "wrapLinesDefault"
  | "autoEscalateEnabled"
  | "autoEscalateTaskCooldownMs"
  | "autoEscalateSessionCooldownMs"
  | "autoEscalateMaxPerSession"
  | "governanceStrictPreToolUse"
  | "locale"
  | "contextAttachGranularity";

export type UiPrefsValidationErrorCode =
  | "SILENCE_OUT_OF_RANGE"
  | "DEADLOCK_OUT_OF_RANGE"
  | "DEADLOCK_BELOW_SILENCE"
  | "AUTO_ESCALATE_COOLDOWN_OUT_OF_RANGE"
  | "AUTO_ESCALATE_MAX_OUT_OF_RANGE"
  | "INVALID_HEALTH_FILTER"
  | "INVALID_LOCALE_PREF"
  | "INVALID_CONTEXT_GRANULARITY"
  | "INVALID_FIELD_TYPE";

export interface UiPrefsValidationError {
  field: UiPrefsValidationField;
  code: UiPrefsValidationErrorCode;
  message: string;
}

export type UiPrefsValidationResult =
  | { ok: true; value: UiPrefs; errors: [] }
  | { ok: false; errors: UiPrefsValidationError[] };

export interface UiPrefs {
  schemaVersion: 1;
  updatedAt: string;
  silenceThresholdMs: number;
  deadlockConfirmMs: number;
  autoFollowDefault: boolean;
  wrapLinesDefault: boolean;
  autoEscalateEnabled: boolean;
  autoEscalateTaskCooldownMs?: number;
  autoEscalateSessionCooldownMs?: number;
  autoEscalateMaxPerSession?: number;
  governanceStrictPreToolUse?: boolean;
  defaultHealthFilter?: HealthFilterKey;
  collapseTerminalDefault?: boolean;
  locale?: UiLocalePref;
  contextAttachGranularity?: ContextAttachGranularity;
}

// ---------------------------------------------------------------------------
// Phase 6: Rescue Kill Tree, Escalation Arbiter & Model Diagnostics Contract
// ---------------------------------------------------------------------------

export type RescueGuardCode =
  | "GUARD_INVALID_PID"
  | "GUARD_SYSTEM_OR_ANCESTOR_PID"
  | "GUARD_DESCENDANT_BLOCKLISTED"
  | "GUARD_LOW_CONFIDENCE"
  | "GUARD_INELIGIBLE_STATE"
  | "GUARD_TASK_NOT_FOUND"
  | "GUARD_CREATION_DATE_MISSING"
  | "GUARD_CREATION_DATE_MISMATCH"
  | "GUARD_CIM_VERIFY_FAILED"
  | "GUARD_UNSUPPORTED_PLATFORM"
  | "GUARD_TASKKILL_FAILED";

export type KillPidOutcomeStatus = "killed" | "already_exited" | "blocked" | "failed";

export interface KillPidResult {
  pid: number;
  name?: string;
  status: KillPidOutcomeStatus;
  exitCode?: number;
  guardCode?: RescueGuardCode;
  detail?: string;
}

export interface RescueKillTreeRequest {
  taskKey: string;
  conversationId: string;
  targetPids: number[];
}

export type RescueKillTreeStatus = "killed" | "already_exited" | "partial" | "blocked" | "failed";

export interface RescueKillTreeResult {
  ok: boolean;
  status: RescueKillTreeStatus;
  taskKey: string;
  conversationId: string;
  platform: string;
  guardCode?: RescueGuardCode;
  summary: string;
  pidResults: KillPidResult[];
  auditLogged: boolean;
  executedAt: string;
}

export interface RescueAuditEntry {
  schemaVersion: 1;
  ts: string;
  action: "kill_tree";
  conversationId: string;
  taskKey: string;
  platform: string;
  healthState?: HealthState;
  probeConfidence?: ProbeConfidence;
  targetPids: number[];
  status: RescueKillTreeStatus;
  guardCode?: RescueGuardCode;
  pidResults: KillPidResult[];
  commandPreviewRedacted?: string;
}

export type EscalationSeverityLevel = 1 | 2 | 3;

export interface EscalationCandidate {
  taskId: string;
  taskKey: string;
  conversationId: string;
  rootSessionId: string;
  title: string;
  healthState: HealthState;
  rootCause?: HealthRootCause;
  wakeupReason?: WakeupReason;
  probeConfidence: ProbeConfidence;
  severityLevel: EscalationSeverityLevel;
  incidentFingerprint: string;
  firstEligibleAt: string;
  graceMs: number;
  quietDurationMs: number;
  listeningPorts: number[];
  suggestedPrompt: string;
}

export interface SessionEscalationSummary {
  rootSessionId: string;
  escalationCount: number;
  maxPerSession: number;
  circuitBreakerTripped: boolean;
  lastEscalatedAt?: string;
  cooldownRemainingMs?: number;
}

export interface EscalationSnapshotState {
  enabled: boolean;
  countdownSeconds: number;
  taskCooldownMs: number;
  sessionCooldownMs: number;
  maxPerSession: number;
  readyCandidates: EscalationCandidate[];
  sessions: Record<string, SessionEscalationSummary>;
}

export interface RecordEscalationRequest {
  taskKey: string;
  conversationId: string;
  rootSessionId?: string;
  incidentFingerprint: string;
  severityLevel?: EscalationSeverityLevel;
  outcome: "sent" | "cancelled";
}

export interface RecordEscalationResult {
  ok: boolean;
  outcome: "sent" | "cancelled";
  rootSessionId: string;
  taskId: string;
  sessionSummary: SessionEscalationSummary;
  recordedAt: string;
}

export interface ResetEscalationRequest {
  conversationId?: string;
}

export interface ResetEscalationResult {
  ok: boolean;
  clearedSessions: string[];
  resetAt: string;
}

export interface ModelDiagnosticsRequest {
  scope?: "session" | "global";
  conversationId?: string;
  onlyAlerts?: boolean;
  includeLogTail?: boolean;
  maxLogLines?: number;
}

export interface ModelDiagnosticsProcessSummary {
  rootPid?: number;
  rootName?: string;
  orphanPids: number[];
  totalProcessCount: number;
  hasOrphanGrandchild: boolean;
}

export interface ModelDiagnosticsTaskSummary {
  taskKey: string;
  conversationId: string;
  parentConversationId?: string;
  title: string;
  commandPreviewRedacted?: string;
  status: TelemetryTaskStatus;
  healthState: HealthState;
  rootCause?: HealthRootCause;
  wakeupNeeded: boolean;
  wakeupReason?: WakeupReason;
  probeConfidence: ProbeConfidence;
  exitDeliveryPending?: boolean;
  quietDurationMs: number;
  logBytes: number;
  logExists: boolean;
  processTreeSummary?: ModelDiagnosticsProcessSummary;
  readonly wslGuestSummary?: WslGuestDiagnostics;
  listeningPorts: number[];
  discrepancyLabel?: string;
  logTailLines?: string[];
  suggestedNextActions: string[];
}

export interface ModelDiagnosticsLineageSummary {
  conversationId: string;
  parentConversationId?: string;
  rootConversationId?: string;
  title?: string;
  lsRunState?: ConversationRunState;
  taskCount: number;
  alertCount: number;
  hasPendingApproval: boolean;
  aliveSubagentCount: number;
}

export interface ModelDiagnosticsResult {
  schemaVersion: 1;
  generatedAt: string;
  scope: "session" | "global";
  resolvedConversationId?: string;
  fallbackToGlobal: boolean;
  probeMode: ProbeMode;
  conversationServiceMode: ConversationServiceMode;
  truncated: boolean;
  healthCounts: HealthStateCounts;
  wakeupNeededCount: number;
  alertTaskCount: number;
  totalTaskCount: number;
  lineage: ModelDiagnosticsLineageSummary[];
  tasks: ModelDiagnosticsTaskSummary[];
  suggestedNextActions: string[];
}

export interface DiagnosticReportData {
  schemaVersion: 1;
  generatedAt: string;
  taskKey: string;
  conversationId: string;
  parentConversationId?: string;
  sessionTitle?: string;
  title: string;
  commandRedacted?: string;
  status: TelemetryTaskStatus;
  healthState: HealthState;
  rootCause?: HealthRootCause;
  wakeupNeeded: boolean;
  wakeupReason?: WakeupReason;
  probeMode: ProbeMode;
  probeConfidence: ProbeConfidence;
  quietDurationMs: number;
  logBytes: number;
  logExists: boolean;
  dualSource: {
    lsRunState?: ConversationRunState;
    fsStatus: TelemetryTaskStatus;
    hasDiscrepancy: boolean;
    discrepancyLabel?: string;
    discrepancyDetail?: string;
  };
  processTree?: {
    rootPid?: number;
    rootName?: string;
    descendantPids: number[];
    orphanPids: number[];
    totalProcessCount: number;
    hasOrphanGrandchild: boolean;
    rootCommandLineRedacted?: string;
  };
  listeningPorts: ListeningPortInfo[];
  logTail: string;
}

export interface AlertReadStateEntry {
  lastShownAtMs: number;
  healthState: HealthState;
  rootCause?: HealthRootCause;
  wakeupReason?: WakeupReason;
  showCount: number;
}

export interface AlertReadState {
  schemaVersion: 1;
  updatedAt: string;
  entries: Record<string, AlertReadStateEntry>;
}

export interface StopGuardDedupeEntry {
  recordedAtMs: number;
  executionNum?: number;
  terminationReason: string;
}

export interface StopGuardState {
  schemaVersion: 1;
  updatedAt: string;
  entries: Record<string, StopGuardDedupeEntry>;
}

// ---------------------------------------------------------------------------
// Runtime Type Guards
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalFiniteNonNegativeNumber(value: unknown): value is number | undefined {
  return value === undefined || isFiniteNonNegativeNumber(value);
}

function isSurfaceType(value: unknown): value is SurfaceType {
  return value === "aux_pane" || value === "global" || value === "inline";
}

function isTelemetryTaskStatus(value: unknown): value is TelemetryTaskStatus {
  return (
    value === "running" ||
    value === "silent" ||
    value === "completed" ||
    value === "failed" ||
    value === "pending"
  );
}

function isConversationRunState(value: unknown): value is ConversationRunState {
  return (
    value === "RUN_STATE_IDLE" ||
    value === "RUN_STATE_RUNNING" ||
    value === "RUN_STATE_CANCELLING" ||
    value === "RUN_STATE_UNKNOWN"
  );
}

function isConversationDegradedReason(value: unknown): value is ConversationDegradedReason {
  return (
    value === "missing_env" ||
    value === "timeout" ||
    value === "auth_error" ||
    value === "unreachable" ||
    value === "invalid_response"
  );
}

function isConversationServiceStatus(value: unknown): value is ConversationServiceStatus {
  if (!isPlainRecord(value)) {
    return false;
  }
  const modeValid = value.mode === "ls_and_fs" || value.mode === "fs_only";
  const reasonValid =
    value.degradedReason === undefined || isConversationDegradedReason(value.degradedReason);

  return (
    modeValid &&
    reasonValid &&
    isOptionalString(value.degradedDetail) &&
    isNonEmptyString(value.lastAttemptAt) &&
    isOptionalString(value.lastSuccessAt) &&
    isOptionalString(value.endpoint)
  );
}

function isDualSourceDiscrepancy(value: unknown): value is DualSourceDiscrepancy {
  if (!isPlainRecord(value)) {
    return false;
  }
  const kindValid =
    value.kind === "ls_running_fs_completed" ||
    value.kind === "ls_running_fs_failed" ||
    value.kind === "ls_running_fs_idle_undelivered" ||
    value.kind === "ls_idle_fs_running";
  const severityValid = value.severity === "warn" || value.severity === "err";
  return (
    kindValid && isNonEmptyString(value.label) && typeof value.detail === "string" && severityValid
  );
}

function isDualSourceStatus(value: unknown): value is DualSourceStatus {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    (value.lsRunState === undefined || isConversationRunState(value.lsRunState)) &&
    isTelemetryTaskStatus(value.fsStatus) &&
    typeof value.hasDiscrepancy === "boolean" &&
    (value.discrepancy === undefined || isDualSourceDiscrepancy(value.discrepancy))
  );
}

function isSubagentSummary(value: unknown): value is SubagentSummary {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.conversationId) &&
    typeof value.typeName === "string" &&
    typeof value.role === "string" &&
    typeof value.state === "string" &&
    isOptionalFiniteNonNegativeNumber(value.spawnStepIndex) &&
    Array.isArray(value.workspaceUris) &&
    value.workspaceUris.every((item) => typeof item === "string")
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isValidPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isOptionalDecimalString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && /^\d+$/.test(value));
}

const HEALTH_STATE_SET: ReadonlySet<string> = new Set(HEALTH_STATES);

/**
 * Runtime type guard for Phase 3 TaskKind classification.
 */
export function isTaskKind(value: unknown): value is TaskKind {
  return value === "shell" || value === "schedule" || value === "unknown";
}

/**
 * Runtime type guard for the 7-literal Phase 3 HealthState union.
 */
export function isHealthState(value: unknown): value is HealthState {
  return typeof value === "string" && HEALTH_STATE_SET.has(value);
}

/**
 * Runtime type guard for Phase 11 OpaqueBoundaryKind literals.
 */
export function isOpaqueBoundaryKind(value: unknown): value is OpaqueBoundaryKind {
  return (
    value === "none" || value === "wsl_vm" || value === "remote_ssh" || value === "container_proxy"
  );
}

/**
 * Runtime type guard for Phase 3/11 HealthRootCause literals.
 */
export function isHealthRootCause(value: unknown): value is HealthRootCause {
  return (
    value === "GRANDCHILD_HANDLE_LEAK" ||
    value === "STDOUT_BUFFERING" ||
    value === "STDIN_BLOCKED" ||
    value === "OPAQUE_PROXY_WAIT" ||
    value === "UNKNOWN_SILENT" ||
    value === "APPROVAL_GATE" ||
    value === "PROCESS_EXITED_STALE_STATE"
  );
}

/**
 * Runtime type guard for Phase 3 WakeupReason literals.
 */
export function isWakeupReason(value: unknown): value is WakeupReason {
  return (
    value === "deadlock_detected" ||
    value === "zombie_stale_detected" ||
    value === "undelivered_messages" ||
    value === "ls_running_fs_terminal"
  );
}

/**
 * Runtime type guard for Phase 3 ProbeConfidence literals.
 */
export function isProbeConfidence(value: unknown): value is ProbeConfidence {
  return value === "high" || value === "medium" || value === "low" || value === "none";
}

/**
 * Runtime type guard for Phase 3 ProbeMode literals.
 */
export function isProbeMode(value: unknown): value is ProbeMode {
  return value === "win32_cim" || value === "noop_fallback";
}

/**
 * Runtime type guard for ListeningPortInfo entries.
 */
export function isListeningPortInfo(value: unknown): value is ListeningPortInfo {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.localAddress) &&
    isValidPort(value.localPort) &&
    isPositiveInteger(value.owningProcess) &&
    isNonEmptyString(value.state)
  );
}

function isOptionalStringRecord(value: unknown): value is Record<string, string> | undefined {
  if (value === undefined) {
    return true;
  }
  if (!isPlainRecord(value)) {
    return false;
  }
  return Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * Runtime type guard for ProcessTreeDigest JSON DTOs.
 */
export function isProcessTreeDigest(value: unknown): value is ProcessTreeDigest {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    (value.rootPid === undefined || isPositiveInteger(value.rootPid)) &&
    isOptionalString(value.rootName) &&
    isOptionalString(value.rootCreationDateIso) &&
    isOptionalStringRecord(value.pidCreationDates) &&
    isOptionalString(value.rootCommandLineRedacted) &&
    Array.isArray(value.descendantPids) &&
    value.descendantPids.every(isPositiveInteger) &&
    Array.isArray(value.orphanPids) &&
    value.orphanPids.every(isPositiveInteger) &&
    isFiniteNonNegativeNumber(value.totalProcessCount) &&
    typeof value.hasOrphanGrandchild === "boolean" &&
    isOptionalDecimalString(value.cpuDelta100ns) &&
    isOptionalDecimalString(value.ioTransferDeltaBytes) &&
    isOptionalDecimalString(value.otherTransferDeltaBytes) &&
    isOptionalDecimalString(value.otherOperationDelta)
  );
}

const WSL_GUEST_DISTRO_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const WSL_GUEST_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isWslGuestProbeStatus(value: unknown): value is WslGuestProbeStatus {
  return (
    value === "ok" ||
    value === "no_match" ||
    value === "ambiguous" ||
    value === "unavailable" ||
    value === "timeout" ||
    value === "error"
  );
}

function isWslGuestVerdict(value: unknown): value is WslGuestVerdict {
  return (
    value === "active_compute" ||
    value === "remote_wait" ||
    value === "non_interactive_wait" ||
    value === "stdin_blocked" ||
    value === "inconclusive"
  );
}

function isWslGuestStdinKind(value: unknown): value is WslGuestStdinKind {
  return (
    value === "dev_null" ||
    value === "pipe" ||
    value === "tty" ||
    value === "socket" ||
    value === "other" ||
    value === "unknown"
  );
}

/**
 * Runtime type guard for redacted Phase 12 WslGuestDiagnostics payloads.
 */
export function isWslGuestDiagnostics(value: unknown): value is WslGuestDiagnostics {
  if (!isPlainRecord(value)) {
    return false;
  }
  const hasValidDistro =
    value.distro === undefined ||
    (typeof value.distro === "string" && WSL_GUEST_DISTRO_RE.test(value.distro));
  const hasValidLeafPid = value.leafPid === undefined || isPositiveInteger(value.leafPid);
  const hasValidLeafComm =
    value.leafComm === undefined ||
    (isNonEmptyString(value.leafComm) &&
      value.leafComm.length <= 64 &&
      !value.leafComm.includes("/") &&
      !value.leafComm.includes("\\"));
  const hasValidWchan =
    value.wchan === undefined || (isNonEmptyString(value.wchan) && value.wchan.length <= 64);
  const hasValidStdinKind = value.stdinKind === undefined || isWslGuestStdinKind(value.stdinKind);
  const hasValidTcpCount =
    value.establishedTcpCount === undefined ||
    (typeof value.establishedTcpCount === "number" &&
      Number.isInteger(value.establishedTcpCount) &&
      value.establishedTcpCount >= 0);
  const hasValidSampledAt =
    isNonEmptyString(value.sampledAt) &&
    WSL_GUEST_ISO_TIMESTAMP_RE.test(value.sampledAt) &&
    !Number.isNaN(Date.parse(value.sampledAt));
  const hasValidConsecutiveZeroGrowth =
    typeof value.consecutiveZeroGrowth === "number" &&
    Number.isInteger(value.consecutiveZeroGrowth) &&
    value.consecutiveZeroGrowth >= 0;

  return (
    isWslGuestProbeStatus(value.probeStatus) &&
    isWslGuestVerdict(value.verdict) &&
    hasValidDistro &&
    hasValidLeafPid &&
    hasValidLeafComm &&
    hasValidWchan &&
    hasValidStdinKind &&
    hasValidTcpCount &&
    hasValidSampledAt &&
    hasValidConsecutiveZeroGrowth
  );
}

/**
 * Runtime type guard for TaskHealthDiagnostics attached to TelemetryTask.health.
 */
export function isTaskHealthDiagnostics(value: unknown): value is TaskHealthDiagnostics {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isHealthState(value.healthState) &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    typeof value.wakeupNeeded === "boolean" &&
    (value.wakeupReason === undefined || isWakeupReason(value.wakeupReason)) &&
    isProbeMode(value.probeMode) &&
    isProbeConfidence(value.probeConfidence) &&
    (value.probeExempt === undefined || typeof value.probeExempt === "boolean") &&
    (value.boundaryKind === undefined || isOpaqueBoundaryKind(value.boundaryKind)) &&
    (value.exitDeliveryPending === undefined || typeof value.exitDeliveryPending === "boolean") &&
    (value.opaqueTimeoutOnly === undefined || typeof value.opaqueTimeoutOnly === "boolean") &&
    (value.wslGuest === undefined || isWslGuestDiagnostics(value.wslGuest)) &&
    (value.processTree === undefined || isProcessTreeDigest(value.processTree)) &&
    Array.isArray(value.listeningPorts) &&
    value.listeningPorts.every(isListeningPortInfo) &&
    isFiniteNonNegativeNumber(value.consecutiveZeroGrowth) &&
    isNonEmptyString(value.evaluatedAt) &&
    isOptionalString(value.summary)
  );
}

/**
 * Runtime type guard for HealthStateCounts maps covering all 7 HealthState literals.
 */
export function isHealthStateCounts(value: unknown): value is HealthStateCounts {
  if (!isPlainRecord(value)) {
    return false;
  }
  return HEALTH_STATES.every((state) => isFiniteNonNegativeNumber(value[state]));
}

/**
 * Runtime type guard for HealthUnreadAlert items persisted in HealthSnapshot.
 */
export function isHealthUnreadAlert(value: unknown): value is HealthUnreadAlert {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.taskKey) &&
    isNonEmptyString(value.conversationId) &&
    isOptionalString(value.parentConversationId) &&
    isHealthState(value.healthState) &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    (value.wakeupReason === undefined || isWakeupReason(value.wakeupReason)) &&
    (value.listeningPorts === undefined ||
      (Array.isArray(value.listeningPorts) && value.listeningPorts.every(isValidPort))) &&
    typeof value.summary === "string" &&
    isNonEmptyString(value.detectedAt)
  );
}

function isTelemetryTask(value: unknown): value is TelemetryTask {
  if (!isPlainRecord(value)) {
    return false;
  }
  const exitCodeValid =
    value.exitCode === undefined ||
    (typeof value.exitCode === "number" && Number.isFinite(value.exitCode));
  const approvalValid =
    value.isApprovalPending === undefined || typeof value.isApprovalPending === "boolean";

  return (
    isNonEmptyString(value.taskKey) &&
    isNonEmptyString(value.conversationId) &&
    isFiniteNonNegativeNumber(value.taskStepIndex) &&
    (value.taskKind === undefined || isTaskKind(value.taskKind)) &&
    typeof value.title === "string" &&
    isOptionalString(value.commandLine) &&
    isOptionalString(value.startedAt) &&
    isOptionalString(value.finishedAt) &&
    exitCodeValid &&
    isTelemetryTaskStatus(value.status) &&
    isOptionalString(value.logPath) &&
    isOptionalString(value.logFileUri) &&
    typeof value.logExists === "boolean" &&
    isFiniteNonNegativeNumber(value.logBytes) &&
    isOptionalString(value.lastLogGrowthAt) &&
    isFiniteNonNegativeNumber(value.quietDurationMs) &&
    isFiniteNonNegativeNumber(value.recentBytesPerSec) &&
    approvalValid &&
    isOptionalString(value.sessionTitle) &&
    isOptionalString(value.parentConversationId) &&
    isFiniteNonNegativeNumber(value.undeliveredCount) &&
    isDualSourceStatus(value.dualSource) &&
    isOptionalString(value.hookToolCallId) &&
    (value.health === undefined || isTaskHealthDiagnostics(value.health))
  );
}

function isTelemetrySession(value: unknown): value is TelemetrySession {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.conversationId) &&
    isOptionalString(value.workspaceName) &&
    isOptionalString(value.title) &&
    isOptionalString(value.parentConversationId) &&
    isOptionalString(value.rootConversationId) &&
    (value.lsRunState === undefined || isConversationRunState(value.lsRunState)) &&
    isNonEmptyString(value.lastActivityAt) &&
    isFiniteNonNegativeNumber(value.undeliveredCount) &&
    Array.isArray(value.subagents) &&
    value.subagents.every(isSubagentSummary) &&
    Array.isArray(value.tasks) &&
    value.tasks.every(isTelemetryTask) &&
    (value.discrepancy === undefined || isDualSourceDiscrepancy(value.discrepancy)) &&
    (value.hasPendingApproval === undefined || typeof value.hasPendingApproval === "boolean")
  );
}

function isRedactedEnvEntry(value: unknown, expectedKey: ProbedEnvKey): value is RedactedEnvEntry {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.key === expectedKey &&
    (value.status === "present" || value.status === "missing") &&
    typeof value.length === "number" &&
    Number.isFinite(value.length) &&
    value.length >= 0 &&
    typeof value.preview === "string" &&
    typeof value.redacted === "boolean"
  );
}

function isRedactedEnvRecord(value: unknown): value is Record<ProbedEnvKey, RedactedEnvEntry> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return PROBED_ENV_KEYS.every((key) => isRedactedEnvEntry(value[key], key));
}

/**
 * Runtime type guard for HookProbeSnapshot loaded from disk.
 */
export function isHookProbeSnapshot(value: unknown): value is HookProbeSnapshot {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.capturedAt) &&
    isNonEmptyString(value.hookEventName) &&
    isNonEmptyString(value.platform) &&
    isNonEmptyString(value.nodeVersion) &&
    typeof value.durationMs === "number" &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0 &&
    isRedactedEnvRecord(value.env)
  );
}

function isServerEnvSnapshot(value: unknown): value is ServerEnvSnapshot {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.capturedAt) &&
    isNonEmptyString(value.platform) &&
    isNonEmptyString(value.nodeVersion) &&
    isNonEmptyString(value.serverName) &&
    isNonEmptyString(value.pluginVersion) &&
    typeof value.pluginDataDir === "string" &&
    isRedactedEnvRecord(value.env)
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Runtime type guard for redacted HostContextProbeKeys attached to HostDiagnosticsReport.
 */
export function isHostContextProbeKeys(value: unknown): value is HostContextProbeKeys {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.capturedAt) &&
    isOptionalString(value.lastToolName) &&
    isStringArray(value.extraKeys) &&
    (value.mcpReqKeys === undefined || isStringArray(value.mcpReqKeys)) &&
    isStringArray(value.metaKeys) &&
    (value.envelopeKeys === undefined || isStringArray(value.envelopeKeys)) &&
    isStringArray(value.nestedAntigravityKeys) &&
    (value.sessionIdPresent === undefined || typeof value.sessionIdPresent === "boolean") &&
    typeof value.resolvedConversationIdPresent === "boolean"
  );
}

/**
 * Runtime type guard for HostDiagnosticsReport aggregated on the server.
 */
export function isHostDiagnosticsReport(value: unknown): value is HostDiagnosticsReport {
  if (!isPlainRecord(value)) {
    return false;
  }
  const statusValid =
    value.hookProbeStatus === "synced" ||
    value.hookProbeStatus === "pending" ||
    value.hookProbeStatus === "corrupt";
  const hookProbeValid = value.hookProbe === null || isHookProbeSnapshot(value.hookProbe);
  const errorValid = value.hookProbeError === undefined || typeof value.hookProbeError === "string";
  const probeKeysValid =
    value.hostContextProbe === undefined || isHostContextProbeKeys(value.hostContextProbe);

  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.generatedAt) &&
    isSurfaceType(value.surface) &&
    isServerEnvSnapshot(value.server) &&
    statusValid &&
    hookProbeValid &&
    errorValid &&
    probeKeysValid
  );
}

/**
 * Runtime type guard for EntrypointToolResult returned by MCP entrypoint tools.
 */
export function isEntrypointToolResult(value: unknown): value is EntrypointToolResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (!isSurfaceType(value.surface)) {
    return false;
  }
  return (
    value.surfaceSubtitle === SURFACE_SUBTITLES[value.surface] &&
    isHostDiagnosticsReport(value.diagnostics)
  );
}

function isSessionFocusSource(value: unknown): value is SessionFocusSource {
  return value === "host" || value === "pinned" || value === "hook" || value === "activity";
}

function isSessionCatalogEntry(value: unknown): value is SessionCatalogEntry {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.conversationId) &&
    isOptionalString(value.title) &&
    isOptionalString(value.workspaceName) &&
    isNonEmptyString(value.lastActivityAt) &&
    typeof value.inActiveWindow === "boolean"
  );
}

/**
 * Runtime type guard for TelemetrySnapshot returned by vitals_list_tasks.
 */
export function isTelemetrySnapshot(value: unknown): value is TelemetrySnapshot {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (!isPlainRecord(value.summary)) {
    return false;
  }
  const summaryValid =
    isFiniteNonNegativeNumber(value.summary.activeSessionCount) &&
    isFiniteNonNegativeNumber(value.summary.totalTaskCount) &&
    isFiniteNonNegativeNumber(value.summary.runningTaskCount) &&
    isFiniteNonNegativeNumber(value.summary.silentTaskCount) &&
    isFiniteNonNegativeNumber(value.summary.discrepancyCount) &&
    isFiniteNonNegativeNumber(value.summary.undeliveredCount) &&
    (value.summary.healthCounts === undefined || isHealthStateCounts(value.summary.healthCounts)) &&
    isOptionalFiniteNonNegativeNumber(value.summary.wakeupNeededCount) &&
    (value.summary.probeMode === undefined || isProbeMode(value.summary.probeMode));

  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.generatedAt) &&
    isFiniteNonNegativeNumber(value.windowHours) &&
    isFiniteNonNegativeNumber(value.maxSessions) &&
    isOptionalString(value.focusedConversationId) &&
    (value.focusedSessionIds === undefined ||
      (Array.isArray(value.focusedSessionIds) &&
        value.focusedSessionIds.every((id) => isNonEmptyString(id)))) &&
    (value.focusSource === undefined || isSessionFocusSource(value.focusSource)) &&
    (value.sessionCatalog === undefined ||
      (Array.isArray(value.sessionCatalog) && value.sessionCatalog.every(isSessionCatalogEntry))) &&
    isConversationServiceStatus(value.conversationStatus) &&
    summaryValid &&
    Array.isArray(value.sessions) &&
    value.sessions.every(isTelemetrySession) &&
    Array.isArray(value.tasks) &&
    value.tasks.every(isTelemetryTask) &&
    (value.escalation === undefined || isEscalationSnapshotState(value.escalation)) &&
    (value.uiPrefs === undefined || isUiPrefs(value.uiPrefs))
  );
}

/**
 * Runtime type guard for LogTailResponse returned by vitals_read_log_tail.
 */
export function isLogTailResponse(value: unknown): value is LogTailResponse {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.ok === "boolean" &&
    typeof value.logPath === "string" &&
    typeof value.content === "string" &&
    isFiniteNonNegativeNumber(value.startOffset) &&
    isFiniteNonNegativeNumber(value.endOffset) &&
    isFiniteNonNegativeNumber(value.totalBytes) &&
    isFiniteNonNegativeNumber(value.prevOffset) &&
    typeof value.hasEarlier === "boolean" &&
    typeof value.truncated === "boolean" &&
    isFiniteNonNegativeNumber(value.chunkBytes) &&
    isOptionalString(value.errorCode) &&
    isOptionalString(value.errorMessage)
  );
}

/**
 * Runtime type guard for BridgeEvent lines stored in events.jsonl.
 */
export function isBridgeEvent(value: unknown): value is BridgeEvent {
  if (!isPlainRecord(value)) {
    return false;
  }
  const eventValid =
    value.hookEventName === "SessionStart" ||
    value.hookEventName === "PreInvocation" ||
    value.hookEventName === "PreToolUse" ||
    value.hookEventName === "PostToolUse";
  const decisionValid =
    value.decision === undefined ||
    value.decision === "allow" ||
    value.decision === "deny" ||
    value.decision === "ask" ||
    value.decision === "force_ask" ||
    value.decision === "rewritten" ||
    value.decision === "bypassed" ||
    value.decision === "warn";
  const exitCodeValid =
    value.exitCode === undefined ||
    (typeof value.exitCode === "number" && Number.isInteger(value.exitCode));
  const bypassSandboxValid =
    value.bypassSandbox === undefined || typeof value.bypassSandbox === "boolean";

  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.ts) &&
    eventValid &&
    isOptionalString(value.conversationId) &&
    isOptionalFiniteNonNegativeNumber(value.stepIdx) &&
    isOptionalString(value.toolCallId) &&
    isOptionalString(value.toolName) &&
    isOptionalString(value.commandPreview) &&
    isOptionalString(value.cwd) &&
    decisionValid &&
    isOptionalString(value.matchedRuleId) &&
    (value.matchedRuleIds === undefined || isStringArray(value.matchedRuleIds)) &&
    bypassSandboxValid &&
    isOptionalFiniteNonNegativeNumber(value.waitMsBeforeAsync) &&
    isOptionalFiniteNonNegativeNumber(value.notificationTimeoutSec) &&
    exitCodeValid &&
    isOptionalFiniteNonNegativeNumber(value.durationMs) &&
    isOptionalString(value.error)
  );
}

function isHealthSnapshotTaskDigest(value: unknown): value is HealthSnapshotTaskDigest {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.taskKey) &&
    isNonEmptyString(value.conversationId) &&
    isOptionalString(value.parentConversationId) &&
    isTelemetryTaskStatus(value.status) &&
    isOptionalString(value.lastLogGrowthAt) &&
    isFiniteNonNegativeNumber(value.logBytes) &&
    isFiniteNonNegativeNumber(value.undeliveredCount) &&
    isOptionalString(value.discrepancyLabel) &&
    (value.healthState === undefined || isHealthState(value.healthState)) &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    (value.wakeupNeeded === undefined || typeof value.wakeupNeeded === "boolean") &&
    (value.wakeupReason === undefined || isWakeupReason(value.wakeupReason)) &&
    (value.probeConfidence === undefined || isProbeConfidence(value.probeConfidence)) &&
    (value.listeningPorts === undefined ||
      (Array.isArray(value.listeningPorts) && value.listeningPorts.every(isListeningPortInfo))) &&
    (value.rootPid === undefined || isPositiveInteger(value.rootPid)) &&
    (value.orphanPids === undefined ||
      (Array.isArray(value.orphanPids) && value.orphanPids.every(isPositiveInteger)))
  );
}

/**
 * Runtime type guard for HealthSnapshot persisted to health-snap.json.
 */
export function isHealthSnapshot(value: unknown): value is HealthSnapshot {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isFiniteNonNegativeNumber(value.revision) &&
    isNonEmptyString(value.generatedAt) &&
    isConversationServiceStatus(value.lsConnection) &&
    isFiniteNonNegativeNumber(value.activeSessionCount) &&
    isFiniteNonNegativeNumber(value.runningTaskCount) &&
    isFiniteNonNegativeNumber(value.discrepancyCount) &&
    (value.probeMode === undefined || isProbeMode(value.probeMode)) &&
    (value.healthCounts === undefined || isHealthStateCounts(value.healthCounts)) &&
    isOptionalFiniteNonNegativeNumber(value.wakeupNeededCount) &&
    (value.unreadAlerts === undefined ||
      (Array.isArray(value.unreadAlerts) && value.unreadAlerts.every(isHealthUnreadAlert))) &&
    Array.isArray(value.tasks) &&
    value.tasks.every(isHealthSnapshotTaskDigest)
  );
}

const HEALTH_FILTER_KEY_SET: ReadonlySet<string> = new Set(HEALTH_FILTER_KEYS);
const CONTEXT_ATTACH_GRANULARITY_SET: ReadonlySet<string> = new Set(CONTEXT_ATTACH_GRANULARITIES);

const BOOLEAN_PREF_FIELDS = [
  "collapseTerminalDefault",
  "autoFollowDefault",
  "wrapLinesDefault",
  "autoEscalateEnabled",
  "governanceStrictPreToolUse",
] as const;

type BooleanPrefField = (typeof BOOLEAN_PREF_FIELDS)[number];

function clampInt(value: number, min: number, max: number): number {
  const rounded = Math.round(value);
  return Math.min(max, Math.max(min, rounded));
}

/**
 * Runtime type guard for Phase 8 ContextAttachGranularity values.
 */
export function isContextAttachGranularity(value: unknown): value is ContextAttachGranularity {
  return typeof value === "string" && CONTEXT_ATTACH_GRANULARITY_SET.has(value);
}

/**
 * Runtime type guard for Phase 5 HealthFilterKey values.
 */
export function isHealthFilterKey(value: unknown): value is HealthFilterKey {
  return typeof value === "string" && HEALTH_FILTER_KEY_SET.has(value);
}

/**
 * Normalizes legacy ("DONE" / "FAILED") or unknown filter values into a canonical HealthFilterKey.
 */
export function normalizeHealthFilterKey(value: unknown): HealthFilterKey {
  if (value === "DONE" || value === "FAILED") {
    return "terminal";
  }
  if (isHealthFilterKey(value)) {
    return value;
  }
  return "all";
}

function isAcceptedStoredHealthFilter(value: unknown): boolean {
  return value === undefined || isHealthFilterKey(value) || value === "DONE" || value === "FAILED";
}

function isOptionalNonNegativeInteger(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

/**
 * Runtime type guard for UiPrefs persisted to ui-prefs.json.
 */
export function isUiPrefs(value: unknown): value is UiPrefs {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.updatedAt) &&
    isFiniteNonNegativeNumber(value.silenceThresholdMs) &&
    isFiniteNonNegativeNumber(value.deadlockConfirmMs) &&
    typeof value.autoFollowDefault === "boolean" &&
    typeof value.wrapLinesDefault === "boolean" &&
    typeof value.autoEscalateEnabled === "boolean" &&
    isOptionalNonNegativeInteger(value.autoEscalateTaskCooldownMs) &&
    isOptionalNonNegativeInteger(value.autoEscalateSessionCooldownMs) &&
    isOptionalNonNegativeInteger(value.autoEscalateMaxPerSession) &&
    (value.governanceStrictPreToolUse === undefined ||
      typeof value.governanceStrictPreToolUse === "boolean") &&
    isAcceptedStoredHealthFilter(value.defaultHealthFilter) &&
    (value.collapseTerminalDefault === undefined ||
      typeof value.collapseTerminalDefault === "boolean") &&
    (value.locale === undefined || resolveAllowedLocaleCode(value.locale) !== undefined) &&
    (value.contextAttachGranularity === undefined ||
      isContextAttachGranularity(value.contextAttachGranularity))
  );
}

/**
 * Normalizes partial or legacy UiPrefs records into a complete, bounds-clamped UiPrefs object.
 */
export function normalizeUiPrefs(
  raw: Partial<Omit<UiPrefs, "defaultHealthFilter">> & { defaultHealthFilter?: unknown },
  nowIso?: string,
): UiPrefs {
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.length > 0
      ? raw.updatedAt
      : (nowIso ?? new Date().toISOString());

  const silenceThresholdMs =
    typeof raw.silenceThresholdMs === "number" && Number.isFinite(raw.silenceThresholdMs)
      ? clampInt(
          raw.silenceThresholdMs,
          UI_PREFS_LIMITS.SILENCE_MIN_MS,
          UI_PREFS_LIMITS.SILENCE_MAX_MS,
        )
      : DEFAULT_UI_PREFS.silenceThresholdMs;

  const clampedDeadlock =
    typeof raw.deadlockConfirmMs === "number" && Number.isFinite(raw.deadlockConfirmMs)
      ? clampInt(
          raw.deadlockConfirmMs,
          UI_PREFS_LIMITS.DEADLOCK_MIN_MS,
          UI_PREFS_LIMITS.DEADLOCK_MAX_MS,
        )
      : DEFAULT_UI_PREFS.deadlockConfirmMs;

  const deadlockConfirmMs = Math.max(clampedDeadlock, silenceThresholdMs);

  const autoEscalateTaskCooldownMs =
    typeof raw.autoEscalateTaskCooldownMs === "number" &&
    Number.isFinite(raw.autoEscalateTaskCooldownMs)
      ? clampInt(
          raw.autoEscalateTaskCooldownMs,
          UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MIN_MS,
          UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MAX_MS,
        )
      : DEFAULT_UI_PREFS.autoEscalateTaskCooldownMs;

  const autoEscalateSessionCooldownMs =
    typeof raw.autoEscalateSessionCooldownMs === "number" &&
    Number.isFinite(raw.autoEscalateSessionCooldownMs)
      ? clampInt(
          raw.autoEscalateSessionCooldownMs,
          UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MIN_MS,
          UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MAX_MS,
        )
      : DEFAULT_UI_PREFS.autoEscalateSessionCooldownMs;

  const autoEscalateMaxPerSession =
    typeof raw.autoEscalateMaxPerSession === "number" &&
    Number.isFinite(raw.autoEscalateMaxPerSession)
      ? clampInt(
          raw.autoEscalateMaxPerSession,
          UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MIN,
          UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MAX,
        )
      : DEFAULT_UI_PREFS.autoEscalateMaxPerSession;

  return {
    schemaVersion: 1,
    updatedAt,
    silenceThresholdMs,
    deadlockConfirmMs,
    autoFollowDefault:
      typeof raw.autoFollowDefault === "boolean"
        ? raw.autoFollowDefault
        : DEFAULT_UI_PREFS.autoFollowDefault,
    wrapLinesDefault:
      typeof raw.wrapLinesDefault === "boolean"
        ? raw.wrapLinesDefault
        : DEFAULT_UI_PREFS.wrapLinesDefault,
    autoEscalateEnabled:
      typeof raw.autoEscalateEnabled === "boolean"
        ? raw.autoEscalateEnabled
        : DEFAULT_UI_PREFS.autoEscalateEnabled,
    autoEscalateTaskCooldownMs,
    autoEscalateSessionCooldownMs,
    autoEscalateMaxPerSession,
    governanceStrictPreToolUse:
      typeof raw.governanceStrictPreToolUse === "boolean"
        ? raw.governanceStrictPreToolUse
        : DEFAULT_UI_PREFS.governanceStrictPreToolUse,
    defaultHealthFilter: normalizeHealthFilterKey(raw.defaultHealthFilter),
    collapseTerminalDefault:
      typeof raw.collapseTerminalDefault === "boolean"
        ? raw.collapseTerminalDefault
        : DEFAULT_UI_PREFS.collapseTerminalDefault,
    locale: resolveAllowedLocaleCode(raw.locale) ?? DEFAULT_UI_PREFS.locale,
    contextAttachGranularity: isContextAttachGranularity(raw.contextAttachGranularity)
      ? raw.contextAttachGranularity
      : DEFAULT_UI_PREFS.contextAttachGranularity,
  };
}

/**
 * Validates and applies a partial UiPrefs patch against the current preferences,
 * enforcing integer range bounds and the cross-field deadlockConfirmMs >= silenceThresholdMs invariant.
 */
export function validateUiPrefsPatch(
  current: UiPrefs,
  patch: Record<string, unknown>,
  nowIso?: string,
): UiPrefsValidationResult {
  const base = normalizeUiPrefs(current, nowIso);
  const errors: UiPrefsValidationError[] = [];

  let nextSilence = base.silenceThresholdMs;
  let silenceValid = true;
  if (patch.silenceThresholdMs !== undefined) {
    const rawSilence = patch.silenceThresholdMs;
    if (typeof rawSilence !== "number") {
      silenceValid = false;
      errors.push({
        field: "silenceThresholdMs",
        code: "INVALID_FIELD_TYPE",
        message: "Silence threshold must be a finite integer.",
      });
    } else if (
      !Number.isInteger(rawSilence) ||
      rawSilence < UI_PREFS_LIMITS.SILENCE_MIN_MS ||
      rawSilence > UI_PREFS_LIMITS.SILENCE_MAX_MS
    ) {
      silenceValid = false;
      errors.push({
        field: "silenceThresholdMs",
        code: "SILENCE_OUT_OF_RANGE",
        message: "Silence threshold must be between 5 and 120 seconds.",
      });
    } else {
      nextSilence = rawSilence;
    }
  }

  let nextDeadlock = base.deadlockConfirmMs;
  let deadlockValid = true;
  if (patch.deadlockConfirmMs !== undefined) {
    const rawDeadlock = patch.deadlockConfirmMs;
    if (typeof rawDeadlock !== "number") {
      deadlockValid = false;
      errors.push({
        field: "deadlockConfirmMs",
        code: "INVALID_FIELD_TYPE",
        message: "Deadlock confirmation must be a finite integer.",
      });
    } else if (
      !Number.isInteger(rawDeadlock) ||
      rawDeadlock < UI_PREFS_LIMITS.DEADLOCK_MIN_MS ||
      rawDeadlock > UI_PREFS_LIMITS.DEADLOCK_MAX_MS
    ) {
      deadlockValid = false;
      errors.push({
        field: "deadlockConfirmMs",
        code: "DEADLOCK_OUT_OF_RANGE",
        message: "Deadlock confirmation must be between 10 and 300 seconds.",
      });
    } else {
      nextDeadlock = rawDeadlock;
    }
  }

  if (silenceValid && deadlockValid && nextDeadlock < nextSilence) {
    errors.push({
      field: "deadlockConfirmMs",
      code: "DEADLOCK_BELOW_SILENCE",
      message: "Deadlock confirmation must be greater than or equal to silence threshold.",
    });
  }

  let nextTaskCooldown =
    base.autoEscalateTaskCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateTaskCooldownMs;
  if (patch.autoEscalateTaskCooldownMs !== undefined) {
    const rawVal = patch.autoEscalateTaskCooldownMs;
    if (typeof rawVal !== "number") {
      errors.push({
        field: "autoEscalateTaskCooldownMs",
        code: "INVALID_FIELD_TYPE",
        message: "Task escalation cooldown must be a finite integer.",
      });
    } else if (
      !Number.isInteger(rawVal) ||
      rawVal < UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MIN_MS ||
      rawVal > UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MAX_MS
    ) {
      errors.push({
        field: "autoEscalateTaskCooldownMs",
        code: "AUTO_ESCALATE_COOLDOWN_OUT_OF_RANGE",
        message: "Task escalation cooldown must be between 0 and 86400000 ms (0 = no cooldown).",
      });
    } else {
      nextTaskCooldown = rawVal;
    }
  }

  let nextSessionCooldown =
    base.autoEscalateSessionCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateSessionCooldownMs;
  if (patch.autoEscalateSessionCooldownMs !== undefined) {
    const rawVal = patch.autoEscalateSessionCooldownMs;
    if (typeof rawVal !== "number") {
      errors.push({
        field: "autoEscalateSessionCooldownMs",
        code: "INVALID_FIELD_TYPE",
        message: "Session escalation cooldown must be a finite integer.",
      });
    } else if (
      !Number.isInteger(rawVal) ||
      rawVal < UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MIN_MS ||
      rawVal > UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MAX_MS
    ) {
      errors.push({
        field: "autoEscalateSessionCooldownMs",
        code: "AUTO_ESCALATE_COOLDOWN_OUT_OF_RANGE",
        message: "Session escalation cooldown must be between 0 and 86400000 ms (0 = no cooldown).",
      });
    } else {
      nextSessionCooldown = rawVal;
    }
  }

  let nextMaxPerSession =
    base.autoEscalateMaxPerSession ?? DEFAULT_UI_PREFS.autoEscalateMaxPerSession;
  if (patch.autoEscalateMaxPerSession !== undefined) {
    const rawVal = patch.autoEscalateMaxPerSession;
    if (typeof rawVal !== "number") {
      errors.push({
        field: "autoEscalateMaxPerSession",
        code: "INVALID_FIELD_TYPE",
        message: "Max escalations per session must be a finite integer.",
      });
    } else if (
      !Number.isInteger(rawVal) ||
      rawVal < UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MIN ||
      rawVal > UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MAX
    ) {
      errors.push({
        field: "autoEscalateMaxPerSession",
        code: "AUTO_ESCALATE_MAX_OUT_OF_RANGE",
        message: "Max escalations per session must be between 0 and 100 (0 = unlimited).",
      });
    } else {
      nextMaxPerSession = rawVal;
    }
  }

  let nextHealthFilter: HealthFilterKey = base.defaultHealthFilter ?? "all";
  if (patch.defaultHealthFilter !== undefined) {
    const rawFilter = patch.defaultHealthFilter;
    if (isHealthFilterKey(rawFilter) || rawFilter === "DONE" || rawFilter === "FAILED") {
      nextHealthFilter = normalizeHealthFilterKey(rawFilter);
    } else {
      errors.push({
        field: "defaultHealthFilter",
        code: "INVALID_HEALTH_FILTER",
        message: "Default health filter must be a valid health filter key.",
      });
    }
  }

  let nextLocale: UiLocalePref = base.locale ?? DEFAULT_UI_PREFS.locale;
  if (patch.locale !== undefined) {
    const resolvedLocale = resolveAllowedLocaleCode(patch.locale);
    if (resolvedLocale === undefined) {
      errors.push({
        field: "locale",
        code: "INVALID_LOCALE_PREF",
        message: "Locale preference must be 'auto' or a supported locale.",
      });
    } else {
      nextLocale = resolvedLocale;
    }
  }

  let nextContextGranularity: ContextAttachGranularity =
    base.contextAttachGranularity ?? DEFAULT_UI_PREFS.contextAttachGranularity;
  if (patch.contextAttachGranularity !== undefined) {
    if (isContextAttachGranularity(patch.contextAttachGranularity)) {
      nextContextGranularity = patch.contextAttachGranularity;
    } else {
      errors.push({
        field: "contextAttachGranularity",
        code: "INVALID_CONTEXT_GRANULARITY",
        message: "Context attachment granularity must be 'compact' or 'with_log_tail'.",
      });
    }
  }

  const nextBooleans: Record<BooleanPrefField, boolean> = {
    collapseTerminalDefault:
      base.collapseTerminalDefault ?? DEFAULT_UI_PREFS.collapseTerminalDefault,
    autoFollowDefault: base.autoFollowDefault,
    wrapLinesDefault: base.wrapLinesDefault,
    autoEscalateEnabled: base.autoEscalateEnabled,
    governanceStrictPreToolUse:
      base.governanceStrictPreToolUse ?? DEFAULT_UI_PREFS.governanceStrictPreToolUse,
  };

  for (const field of BOOLEAN_PREF_FIELDS) {
    const rawVal = patch[field];
    if (rawVal !== undefined) {
      if (typeof rawVal !== "boolean") {
        errors.push({
          field,
          code: "INVALID_FIELD_TYPE",
          message: `${field} must be a boolean.`,
        });
      } else {
        nextBooleans[field] = rawVal;
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      schemaVersion: 1,
      updatedAt: nowIso ?? new Date().toISOString(),
      silenceThresholdMs: nextSilence,
      deadlockConfirmMs: nextDeadlock,
      autoFollowDefault: nextBooleans.autoFollowDefault,
      wrapLinesDefault: nextBooleans.wrapLinesDefault,
      autoEscalateEnabled: nextBooleans.autoEscalateEnabled,
      autoEscalateTaskCooldownMs: nextTaskCooldown,
      autoEscalateSessionCooldownMs: nextSessionCooldown,
      autoEscalateMaxPerSession: nextMaxPerSession,
      governanceStrictPreToolUse: nextBooleans.governanceStrictPreToolUse,
      defaultHealthFilter: nextHealthFilter,
      collapseTerminalDefault: nextBooleans.collapseTerminalDefault,
      locale: nextLocale,
      contextAttachGranularity: nextContextGranularity,
    },
    errors: [],
  };
}

/**
 * Runtime type guard for AlertReadStateEntry records persisted in alert-state.json.
 */
export function isAlertReadStateEntry(value: unknown): value is AlertReadStateEntry {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isFiniteNonNegativeNumber(value.lastShownAtMs) &&
    isHealthState(value.healthState) &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    (value.wakeupReason === undefined || isWakeupReason(value.wakeupReason)) &&
    typeof value.showCount === "number" &&
    Number.isInteger(value.showCount) &&
    value.showCount >= 0
  );
}

/**
 * Runtime type guard for AlertReadState persisted to alert-state.json.
 */
export function isAlertReadState(value: unknown): value is AlertReadState {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.updatedAt) &&
    isPlainRecord(value.entries) &&
    Object.values(value.entries).every(isAlertReadStateEntry)
  );
}

function isStopGuardDedupeEntry(value: unknown): value is StopGuardDedupeEntry {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isFiniteNonNegativeNumber(value.recordedAtMs) &&
    isOptionalFiniteNonNegativeNumber(value.executionNum) &&
    isNonEmptyString(value.terminationReason)
  );
}

/**
 * Runtime type guard for StopGuardState persisted to stop-guard-state.json.
 */
export function isStopGuardState(value: unknown): value is StopGuardState {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.updatedAt) &&
    isPlainRecord(value.entries) &&
    Object.values(value.entries).every(isStopGuardDedupeEntry)
  );
}

// ---------------------------------------------------------------------------
// Phase 6: Rescue, Escalation, and Model Diagnostics Runtime Type Guards
// ---------------------------------------------------------------------------

const RESCUE_GUARD_CODES: ReadonlySet<string> = new Set<RescueGuardCode>([
  "GUARD_INVALID_PID",
  "GUARD_SYSTEM_OR_ANCESTOR_PID",
  "GUARD_DESCENDANT_BLOCKLISTED",
  "GUARD_LOW_CONFIDENCE",
  "GUARD_INELIGIBLE_STATE",
  "GUARD_TASK_NOT_FOUND",
  "GUARD_CREATION_DATE_MISSING",
  "GUARD_CREATION_DATE_MISMATCH",
  "GUARD_CIM_VERIFY_FAILED",
  "GUARD_UNSUPPORTED_PLATFORM",
  "GUARD_TASKKILL_FAILED",
]);

/**
 * Runtime type guard for RescueGuardCode literals.
 */
export function isRescueGuardCode(value: unknown): value is RescueGuardCode {
  return typeof value === "string" && RESCUE_GUARD_CODES.has(value);
}

function isKillPidOutcomeStatus(value: unknown): value is KillPidOutcomeStatus {
  return (
    value === "killed" || value === "already_exited" || value === "blocked" || value === "failed"
  );
}

function isKillPidResult(value: unknown): value is KillPidResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  const exitCodeValid =
    value.exitCode === undefined ||
    (typeof value.exitCode === "number" && Number.isInteger(value.exitCode));
  return (
    typeof value.pid === "number" &&
    Number.isInteger(value.pid) &&
    value.pid >= 0 &&
    isOptionalString(value.name) &&
    isKillPidOutcomeStatus(value.status) &&
    exitCodeValid &&
    (value.guardCode === undefined || isRescueGuardCode(value.guardCode)) &&
    isOptionalString(value.detail)
  );
}

function isRescueKillTreeStatus(value: unknown): value is RescueKillTreeStatus {
  return (
    value === "killed" ||
    value === "already_exited" ||
    value === "partial" ||
    value === "blocked" ||
    value === "failed"
  );
}

/**
 * Runtime type guard for RescueKillTreeResult returned by vitals_rescue_kill_tree.
 */
export function isRescueKillTreeResult(value: unknown): value is RescueKillTreeResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.ok === "boolean" &&
    isRescueKillTreeStatus(value.status) &&
    isNonEmptyString(value.taskKey) &&
    isNonEmptyString(value.conversationId) &&
    isNonEmptyString(value.platform) &&
    (value.guardCode === undefined || isRescueGuardCode(value.guardCode)) &&
    typeof value.summary === "string" &&
    Array.isArray(value.pidResults) &&
    value.pidResults.every(isKillPidResult) &&
    typeof value.auditLogged === "boolean" &&
    isNonEmptyString(value.executedAt)
  );
}

function isEscalationSeverityLevel(value: unknown): value is EscalationSeverityLevel {
  return value === 1 || value === 2 || value === 3;
}

function isEscalationCandidate(value: unknown): value is EscalationCandidate {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.taskId) &&
    isNonEmptyString(value.taskKey) &&
    isNonEmptyString(value.conversationId) &&
    isNonEmptyString(value.rootSessionId) &&
    typeof value.title === "string" &&
    isHealthState(value.healthState) &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    (value.wakeupReason === undefined || isWakeupReason(value.wakeupReason)) &&
    isProbeConfidence(value.probeConfidence) &&
    isEscalationSeverityLevel(value.severityLevel) &&
    isNonEmptyString(value.incidentFingerprint) &&
    isNonEmptyString(value.firstEligibleAt) &&
    isFiniteNonNegativeNumber(value.graceMs) &&
    isFiniteNonNegativeNumber(value.quietDurationMs) &&
    Array.isArray(value.listeningPorts) &&
    value.listeningPorts.every(isValidPort) &&
    typeof value.suggestedPrompt === "string"
  );
}

function isSessionEscalationSummary(value: unknown): value is SessionEscalationSummary {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.rootSessionId) &&
    isFiniteNonNegativeNumber(value.escalationCount) &&
    isFiniteNonNegativeNumber(value.maxPerSession) &&
    typeof value.circuitBreakerTripped === "boolean" &&
    isOptionalString(value.lastEscalatedAt) &&
    isOptionalFiniteNonNegativeNumber(value.cooldownRemainingMs)
  );
}

/**
 * Runtime type guard for EscalationSnapshotState attached to TelemetrySnapshot.escalation.
 */
export function isEscalationSnapshotState(value: unknown): value is EscalationSnapshotState {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.enabled === "boolean" &&
    isFiniteNonNegativeNumber(value.countdownSeconds) &&
    isFiniteNonNegativeNumber(value.taskCooldownMs) &&
    isFiniteNonNegativeNumber(value.sessionCooldownMs) &&
    isFiniteNonNegativeNumber(value.maxPerSession) &&
    Array.isArray(value.readyCandidates) &&
    value.readyCandidates.every(isEscalationCandidate) &&
    isPlainRecord(value.sessions) &&
    Object.values(value.sessions).every(isSessionEscalationSummary)
  );
}

/**
 * Runtime type guard for RecordEscalationResult returned by vitals_record_escalation.
 */
export function isRecordEscalationResult(value: unknown): value is RecordEscalationResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.ok === "boolean" &&
    (value.outcome === "sent" || value.outcome === "cancelled") &&
    isNonEmptyString(value.rootSessionId) &&
    isNonEmptyString(value.taskId) &&
    isSessionEscalationSummary(value.sessionSummary) &&
    isNonEmptyString(value.recordedAt)
  );
}

/**
 * Runtime type guard for ResetEscalationResult returned by vitals_reset_escalation.
 */
export function isResetEscalationResult(value: unknown): value is ResetEscalationResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    typeof value.ok === "boolean" &&
    Array.isArray(value.clearedSessions) &&
    value.clearedSessions.every((entry) => typeof entry === "string") &&
    isNonEmptyString(value.resetAt)
  );
}

function isModelDiagnosticsProcessSummary(value: unknown): value is ModelDiagnosticsProcessSummary {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    (value.rootPid === undefined || isPositiveInteger(value.rootPid)) &&
    isOptionalString(value.rootName) &&
    Array.isArray(value.orphanPids) &&
    value.orphanPids.every(isPositiveInteger) &&
    isFiniteNonNegativeNumber(value.totalProcessCount) &&
    typeof value.hasOrphanGrandchild === "boolean"
  );
}

function isModelDiagnosticsTaskSummary(value: unknown): value is ModelDiagnosticsTaskSummary {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.taskKey) &&
    isNonEmptyString(value.conversationId) &&
    isOptionalString(value.parentConversationId) &&
    typeof value.title === "string" &&
    isOptionalString(value.commandPreviewRedacted) &&
    isTelemetryTaskStatus(value.status) &&
    isHealthState(value.healthState) &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    typeof value.wakeupNeeded === "boolean" &&
    (value.wakeupReason === undefined || isWakeupReason(value.wakeupReason)) &&
    isProbeConfidence(value.probeConfidence) &&
    (value.exitDeliveryPending === undefined || typeof value.exitDeliveryPending === "boolean") &&
    isFiniteNonNegativeNumber(value.quietDurationMs) &&
    isFiniteNonNegativeNumber(value.logBytes) &&
    typeof value.logExists === "boolean" &&
    (value.processTreeSummary === undefined ||
      isModelDiagnosticsProcessSummary(value.processTreeSummary)) &&
    (value.wslGuestSummary === undefined || isWslGuestDiagnostics(value.wslGuestSummary)) &&
    Array.isArray(value.listeningPorts) &&
    value.listeningPorts.every(isValidPort) &&
    isOptionalString(value.discrepancyLabel) &&
    (value.logTailLines === undefined ||
      (Array.isArray(value.logTailLines) &&
        value.logTailLines.every((line) => typeof line === "string"))) &&
    Array.isArray(value.suggestedNextActions) &&
    value.suggestedNextActions.every((item) => typeof item === "string")
  );
}

function isModelDiagnosticsLineageSummary(value: unknown): value is ModelDiagnosticsLineageSummary {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value.conversationId) &&
    isOptionalString(value.parentConversationId) &&
    isOptionalString(value.rootConversationId) &&
    isOptionalString(value.title) &&
    (value.lsRunState === undefined || isConversationRunState(value.lsRunState)) &&
    isFiniteNonNegativeNumber(value.taskCount) &&
    isFiniteNonNegativeNumber(value.alertCount) &&
    typeof value.hasPendingApproval === "boolean" &&
    isFiniteNonNegativeNumber(value.aliveSubagentCount)
  );
}

/**
 * Runtime type guard for ModelDiagnosticsResult returned by vitals_get_diagnostics.
 */
export function isModelDiagnosticsResult(value: unknown): value is ModelDiagnosticsResult {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isNonEmptyString(value.generatedAt) &&
    (value.scope === "session" || value.scope === "global") &&
    isOptionalString(value.resolvedConversationId) &&
    typeof value.fallbackToGlobal === "boolean" &&
    isProbeMode(value.probeMode) &&
    (value.conversationServiceMode === "ls_and_fs" ||
      value.conversationServiceMode === "fs_only") &&
    typeof value.truncated === "boolean" &&
    isHealthStateCounts(value.healthCounts) &&
    isFiniteNonNegativeNumber(value.wakeupNeededCount) &&
    isFiniteNonNegativeNumber(value.alertTaskCount) &&
    isFiniteNonNegativeNumber(value.totalTaskCount) &&
    Array.isArray(value.lineage) &&
    value.lineage.every(isModelDiagnosticsLineageSummary) &&
    Array.isArray(value.tasks) &&
    value.tasks.every(isModelDiagnosticsTaskSummary) &&
    Array.isArray(value.suggestedNextActions) &&
    value.suggestedNextActions.every((item) => typeof item === "string")
  );
}

// ---------------------------------------------------------------------------
// Phase 9: Cross-Session Task Reliability Analytics & Hang Pattern Profiling
// ---------------------------------------------------------------------------

export type AnalyticsTimeWindow = (typeof ANALYTICS_TIME_WINDOWS)[number];
export type AnalyticsScope = (typeof ANALYTICS_SCOPES)[number];
export type GovernanceBlockAction = "deny" | "overwrite" | "warn";

export interface TaskHistoryRecord {
  schemaVersion: 1;
  kind: "task";
  id: string;
  conversationId: string;
  taskKey: string;
  parentConversationId?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  finishedAt?: string;
  finalStatus: TelemetryTaskStatus;
  finalHealthState: HealthState;
  peakHealthState: HealthState;
  hadDeadlock: boolean;
  hadZombie: boolean;
  rootCause?: HealthRootCause;
  maxQuietDurationMs: number;
  rescued: boolean;
  rescueStatus?: RescueKillTreeStatus;
  rescuedAt?: string;
  fingerprint: string;
  executable: string;
  sampleCommandRedacted: string;
}

export interface GovernanceBlockHistoryRecord {
  schemaVersion: 1;
  kind: "governance_block";
  id: string;
  ts: string;
  conversationId: string;
  action: GovernanceBlockAction;
  decision: BridgeEventDecision;
  matchedRuleIds: string[];
  fingerprint: string;
  executable: string;
  sampleCommandRedacted: string;
}

export type HistoryLedgerEntry = TaskHistoryRecord | GovernanceBlockHistoryRecord;

export interface AnalyticsMetaState {
  schemaVersion: 1;
  clearedAt?: string;
  updatedAt?: string;
}

export interface AnalyticsKpiSummary {
  totalTasks: number;
  terminalTasks: number;
  doneCount: number;
  failedCount: number;
  successRate: number | null;
  deadlockOrZombieCount: number;
  deadlockOrZombieRate: number | null;
  avgQuietDurationMs: number | null;
  governanceBlocksTotal: number;
  denyCount: number;
  overwriteCount: number;
  warnCount: number;
  rescueCount: number;
  rescueSuccessCount: number;
}

export interface RootCauseDistributionItem {
  rootCause: HealthRootCause;
  count: number;
  percentage: number;
}

export interface HangPatternProfileEntry {
  fingerprint: string;
  executable: string;
  sampleCommandRedacted: string;
  dominantRootCause?: HealthRootCause;
  matchedRuleIds: string[];
  totalHits: number;
  deadlockCount: number;
  zombieCount: number;
  blockCount: number;
  warnCount?: number;
  warnRuleIds?: string[];
  rescueCount: number;
  lastSeenAt: string;
}

export interface AnalyticsQueryRequest {
  timeWindow?: AnalyticsTimeWindow;
  scope?: AnalyticsScope;
  conversationId?: string;
  conversationIds?: string[];
  topLimit?: number;
}

export interface AnalyticsQueryResult {
  schemaVersion: 1;
  generatedAt: string;
  timeWindow: AnalyticsTimeWindow;
  scope: AnalyticsScope;
  resolvedConversationId?: string;
  clearedAt?: string;
  kpi: AnalyticsKpiSummary;
  rootCauseDistribution: RootCauseDistributionItem[];
  topHangPatterns: HangPatternProfileEntry[];
  totalLedgerEntries: number;
}

export interface AnalyticsClearResult {
  ok: boolean;
  clearedAt: string;
  clearedTaskRecords: number;
  clearedGovernanceRecords: number;
  auditLogPreserved: true;
}

const ANALYTICS_TIME_WINDOW_SET: ReadonlySet<string> = new Set(ANALYTICS_TIME_WINDOWS);
const ANALYTICS_SCOPE_SET: ReadonlySet<string> = new Set(ANALYTICS_SCOPES);

function isBridgeEventDecision(value: unknown): value is BridgeEventDecision {
  return (
    value === "allow" ||
    value === "deny" ||
    value === "ask" ||
    value === "force_ask" ||
    value === "rewritten" ||
    value === "bypassed" ||
    value === "warn"
  );
}

function isGovernanceBlockAction(value: unknown): value is GovernanceBlockAction {
  return value === "deny" || value === "overwrite" || value === "warn";
}

/**
 * Runtime type guard for Phase 9 AnalyticsTimeWindow values ("7d" | "30d" | "all").
 */
export function isAnalyticsTimeWindow(value: unknown): value is AnalyticsTimeWindow {
  return typeof value === "string" && ANALYTICS_TIME_WINDOW_SET.has(value);
}

/**
 * Runtime type guard for Phase 9 AnalyticsScope values ("current" | "all").
 */
export function isAnalyticsScope(value: unknown): value is AnalyticsScope {
  return typeof value === "string" && ANALYTICS_SCOPE_SET.has(value);
}

/**
 * Runtime type guard for TaskHistoryRecord entries persisted in task-history.jsonl.
 */
export function isTaskHistoryRecord(value: unknown): value is TaskHistoryRecord {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    value.kind === "task" &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.conversationId) &&
    isNonEmptyString(value.taskKey) &&
    isOptionalString(value.parentConversationId) &&
    isNonEmptyString(value.firstSeenAt) &&
    isNonEmptyString(value.lastSeenAt) &&
    isOptionalString(value.finishedAt) &&
    isTelemetryTaskStatus(value.finalStatus) &&
    isHealthState(value.finalHealthState) &&
    isHealthState(value.peakHealthState) &&
    typeof value.hadDeadlock === "boolean" &&
    typeof value.hadZombie === "boolean" &&
    (value.rootCause === undefined || isHealthRootCause(value.rootCause)) &&
    isFiniteNonNegativeNumber(value.maxQuietDurationMs) &&
    typeof value.rescued === "boolean" &&
    (value.rescueStatus === undefined || isRescueKillTreeStatus(value.rescueStatus)) &&
    isOptionalString(value.rescuedAt) &&
    typeof value.fingerprint === "string" &&
    typeof value.executable === "string" &&
    typeof value.sampleCommandRedacted === "string"
  );
}

/**
 * Runtime type guard for GovernanceBlockHistoryRecord entries persisted in task-history.jsonl.
 */
export function isGovernanceBlockHistoryRecord(
  value: unknown,
): value is GovernanceBlockHistoryRecord {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    value.kind === "governance_block" &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.ts) &&
    isNonEmptyString(value.conversationId) &&
    isGovernanceBlockAction(value.action) &&
    isBridgeEventDecision(value.decision) &&
    isStringArray(value.matchedRuleIds) &&
    typeof value.fingerprint === "string" &&
    typeof value.executable === "string" &&
    typeof value.sampleCommandRedacted === "string"
  );
}

/**
 * Runtime type guard for discriminated HistoryLedgerEntry records in task-history.jsonl.
 */
export function isHistoryLedgerEntry(value: unknown): value is HistoryLedgerEntry {
  return isTaskHistoryRecord(value) || isGovernanceBlockHistoryRecord(value);
}

/**
 * Runtime type guard for AnalyticsMetaState persisted to analytics-meta.json.
 */
export function isAnalyticsMetaState(value: unknown): value is AnalyticsMetaState {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    value.schemaVersion === 1 &&
    isOptionalString(value.clearedAt) &&
    isOptionalString(value.updatedAt)
  );
}
