/**
 * Shared immutable constants for AGY Vitals across server, hooks, and MCP App UI.
 * Zero external runtime dependencies are permitted in src/shared/.
 */

export const PLUGIN_NAME = "agy-vitals";
export const PLUGIN_DISPLAY_NAME = "AGY Vitals";
export const PLUGIN_VERSION = "2.1.1";

export const MCP_SERVER_KEY = "core";
export const MCP_SERVER_FULL_NAME = "agy-vitals_core";

export const APP_RESOURCE_URI = "ui://agy-vitals/app.html";
export const APP_RESOURCE_MIME = "text/html;profile=mcp-app";
export const HOOK_PROBE_FILENAME = "hook-probe.json";

export const EVENTS_LOG_FILENAME = "events.jsonl";
export const HEALTH_SNAP_FILENAME = "health-snap.json";
export const UI_PREFS_FILENAME = "ui-prefs.json";
export const EVENTS_ROTATE_MAX_BYTES = 1_048_576;
export const EVENTS_ROTATE_MAX_LINES = 2_000;
export const EVENTS_ROTATE_KEEP_LINES = 500;
export const BRIDGE_EVENT_MAX_LINE_BYTES = 4_096;

export const ACTIVE_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_SESSIONS = 20;
export const STAT_RECONCILE_INTERVAL_MS = 2_500;
export const TASK_SILENT_THRESHOLD_MS = 15_000;

// Phase 3: OS process probe, cooldowns, debounce, and 6-state diagnostics
export const OS_PROBE_COOLDOWN_MS = 5_000;
export const CIM_PROBE_TIMEOUT_MS = 6_000;
export const CIM_PROBE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const NET_PORT_PROBE_COOLDOWN_MS = 20_000;
export const NET_PORT_PROBE_TIMEOUT_MS = 12_000;
export const STARTUP_GRACE_MS = 5_000;
export const DEADLOCK_CONSECUTIVE_ZERO_SAMPLES = 2;
export const PID_TIME_WINDOW_MS = 10_000;
export const ORPHAN_CREATION_EARLY_TOLERANCE_MS = 2_000;
export const ORPHAN_CREATION_MAX_LAG_MS = 60_000;

export const HEALTH_STATES = [
  "ACTIVE",
  "SILENT_COMPUTING",
  "NEEDS_APPROVAL",
  "SUSPECTED_DEADLOCK",
  "ZOMBIE_STALE",
  "DONE",
  "FAILED",
] as const;

export const LOG_TAIL_DEFAULT_CHUNK_BYTES = 32 * 1024;
export const LOG_TAIL_MAX_CHUNK_BYTES = 48 * 1024;
export const MAX_LOG_TAIL_RESPONSE_BYTES = 64 * 1024;
export const CONVERSATION_RPC_TIMEOUT_MS = 2_000;
export const CONVERSATION_RETRY_COOLDOWN_MS = 10_000;

// Phase 4: Source-level governance, zero-token alerts, and build gate limits
export const ALERT_STATE_FILENAME = "alert-state.json";
export const STOP_GUARD_STATE_FILENAME = "stop-guard-state.json";
export const ALERT_COOLDOWN_MS = 300_000;
export const ALERT_STATE_MAX_ENTRIES = 200;
export const STOP_GUARD_DEDUPE_TTL_MS = 300_000;
export const STOP_GUARD_MAX_ENTRIES = 100;
export const MAX_RULES_AGENTS_BYTES = 3_072;
export const MAX_DENY_REASON_CHARS = 400;
export const PRE_TOOL_ALLOW_MARKER = "# agy-vitals:allow";

export const MAX_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_TOOL_RESULT_BYTES = 1024 * 1024;
export const MAX_HOOK_BUNDLE_BYTES = 20 * 1024;
export const MAX_IN_FLIGHT_TOOLS = 4;
export const INLINE_MAX_HEIGHT_PX = 800;

export const SURFACE_SUBTITLES = {
  aux_pane: "Session",
  global: "Global",
  inline: "Snapshot",
} as const;

export const PROBED_ENV_KEYS = [
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "PLUGIN_ROOT",
  "PLUGIN_DATA",
] as const;

export const SENSITIVE_ENV_KEYS = ["ANTIGRAVITY_CSRF_TOKEN"] as const;
export const PATH_ENV_KEYS = ["PLUGIN_ROOT", "PLUGIN_DATA"] as const;

export const SCHEDULER_DEFAULTS = {
  MAX_CONCURRENCY: 4,
  ACTIVE_POLL_MS: 2500,
  HIDDEN_POLL_MS: 10000,
  LOG_FOLLOW_ACTIVE_MS: 1500,
  LOG_FOLLOW_TERMINAL_MS: 5000,
} as const;

export const UI_LOCALE_PREF_VALUES = ["auto", "en", "zh-CN"] as const;

export const DEFAULT_UI_PREFS = {
  silenceThresholdMs: 15_000,
  deadlockConfirmMs: 30_000,
  autoFollowDefault: true,
  wrapLinesDefault: true,
  autoEscalateEnabled: false,
  autoEscalateTaskCooldownMs: 600_000,
  autoEscalateSessionCooldownMs: 180_000,
  autoEscalateMaxPerSession: 3,
  governanceStrictPreToolUse: true,
  defaultHealthFilter: "all",
  collapseTerminalDefault: true,
  locale: "auto",
  contextAttachGranularity: "compact",
} as const;

export const MCP_TOOL_NAMES = {
  OPEN_SESSION: "vitals_open_session",
  OPEN_GLOBAL: "vitals_open_global",
  SHOW_SNAPSHOT: "vitals_show_snapshot",
  GET_HOST_DIAGNOSTICS: "vitals_get_host_diagnostics",
  PING_LANE: "vitals_ping_lane",
  LIST_TASKS: "vitals_list_tasks",
  READ_LOG_TAIL: "vitals_read_log_tail",
  RETRY_CONVERSATION: "vitals_retry_conversation",
  GET_PREFS: "vitals_get_prefs",
  UPDATE_PREFS: "vitals_update_prefs",
  RESCUE_KILL_TREE: "vitals_rescue_kill_tree",
  GET_DIAGNOSTICS: "vitals_get_diagnostics",
  RECORD_ESCALATION: "vitals_record_escalation",
  RESET_ESCALATION: "vitals_reset_escalation",
  GET_ANALYTICS: "vitals_get_analytics",
  CLEAR_ANALYTICS: "vitals_clear_analytics",
  LIST_RULES: "vitals_list_rules",
  SAVE_RULE_PACK: "vitals_save_rule_pack",
  SAVE_LOCAL_RULE: "vitals_save_local_rule",
  TOGGLE_RULE: "vitals_toggle_rule",
  DELETE_RULE: "vitals_delete_rule",
  TEST_RULES: "vitals_test_rules",
} as const;

// Phase 5: Multi-surface optical UI, lineage tree, and persistent settings
export const HEALTH_FILTER_KEYS = [
  "all",
  "alerts",
  "ACTIVE",
  "SILENT_COMPUTING",
  "NEEDS_APPROVAL",
  "SUSPECTED_DEADLOCK",
  "ZOMBIE_STALE",
  "terminal",
] as const;

export const UI_PREFS_LIMITS = {
  SILENCE_MIN_MS: 5_000,
  SILENCE_MAX_MS: 120_000,
  DEADLOCK_MIN_MS: 10_000,
  DEADLOCK_MAX_MS: 300_000,
  AUTO_ESCALATE_COOLDOWN_MIN_MS: 0,
  AUTO_ESCALATE_COOLDOWN_MAX_MS: 86_400_000,
  AUTO_ESCALATE_MAX_PER_SESSION_MIN: 0,
  AUTO_ESCALATE_MAX_PER_SESSION_MAX: 100,
} as const;

// Phase 6: Safe one-click rescue, wakeup, model diagnostics, and auto-escalation
export const RESCUE_AUDIT_FILENAME = "rescue-audit.jsonl";
export const RESCUE_AUDIT_ROTATE_MAX_BYTES = 524_288;
export const RESCUE_AUDIT_ROTATE_MAX_LINES = 1_000;
export const RESCUE_AUDIT_ROTATE_KEEP_LINES = 300;
export const PRE_KILL_CIM_TIMEOUT_MS = 4_000;
export const TASKKILL_TIMEOUT_MS = 5_000;
export const ESCALATE_STATE_FILENAME = "escalate-state.json";
export const MAX_MODEL_DIAGNOSTICS_BYTES = 51_200;
export const MODEL_DIAGNOSTICS_DEFAULT_LOG_LINES = 10;
export const REPORT_LOG_MAX_LINES = 40;
export const REPORT_LOG_MAX_BYTES = 8_192;
export const WAKEUP_PROMPT_MAX_CHARS = 600;
export const AUTO_ESCALATE_GRACE_DEADLOCK_MS = 30_000;
export const AUTO_ESCALATE_GRACE_TERMINAL_MS = 20_000;
export const AUTO_ESCALATE_COUNTDOWN_SECONDS = 5;

export const UI_PREFS_PRESETS = {
  SILENCE_SECONDS: [10, 15, 30, 60],
  DEADLOCK_SECONDS: [15, 30, 60, 120],
} as const;

export const TERMINAL_VISIBLE_LIMIT = 3;
export const INLINE_VISIBLE_TASK_LIMIT = 5;
export const INLINE_DRAWER_MAX_HEIGHT_PX = 260;
export const INLINE_DRAWER_TIGHT_MAX_HEIGHT_PX = 240;
export const LINEAGE_MAX_INDENT_DEPTH = 3;

export interface ThemeSwatchTokenDef {
  readonly cssVar: string;
  readonly label: string;
  readonly fallback: string;
}

export const THEME_SWATCH_TOKENS: readonly ThemeSwatchTokenDef[] = [
  { cssVar: "--color-background-primary", label: "bg-primary", fallback: "#ffffff" },
  { cssVar: "--color-background-secondary", label: "bg-secondary", fallback: "#f5f5f5" },
  { cssVar: "--color-background-tertiary", label: "bg-tertiary", fallback: "#ebebeb" },
  { cssVar: "--color-text-primary", label: "text-primary", fallback: "#1f1f1f" },
  { cssVar: "--color-text-secondary", label: "text-secondary", fallback: "#666666" },
  { cssVar: "--color-border-primary", label: "border-primary", fallback: "#e5e5e5" },
  { cssVar: "--color-ring-primary", label: "ring-primary", fallback: "#2563eb" },
  { cssVar: "--color-text-danger", label: "text-danger", fallback: "#dc2626" },
] as const;

// Phase 8: Diagnostic context pill attachment budgets and granularity defaults
export const CONTEXT_ATTACH_GRANULARITIES = ["compact", "with_log_tail"] as const;
export const CONTEXT_ATTACH_COMPACT_MAX_BYTES = 2_048;
export const CONTEXT_ATTACH_FULL_MAX_BYTES = 6_144;
export const CONTEXT_ATTACH_SINGLE_LOG_MAX_LINES = 20;
export const CONTEXT_ATTACH_SINGLE_LOG_MAX_BYTES = 3_584;
export const CONTEXT_ATTACH_SESSION_MAX_ALERTS = 8;
export const CONTEXT_ATTACH_SESSION_ALERT_LOG_LINES = 6;
export const CONTEXT_ATTACH_SESSION_ALERT_LOG_BYTES = 512;
export const CONTEXT_ATTACH_LOG_TAIL_CONCURRENCY = 2;

// Phase 9: Cross-session reliability analytics, history ledger rotation, and profiling limits
export const TASK_HISTORY_FILENAME = "task-history.jsonl";
export const ANALYTICS_META_FILENAME = "analytics-meta.json";
export const TASK_HISTORY_MAX_RECORDS = 2_000;
export const TASK_HISTORY_MAX_BYTES = 2_097_152;
export const TASK_HISTORY_ROTATE_KEEP_RECORDS = 1_500;
export const TASK_HISTORY_FLUSH_DEBOUNCE_MS = 5_000;
export const MAX_ANALYTICS_PAYLOAD_BYTES = 262_144;
export const ANALYTICS_TOP_LIMIT_DEFAULT = 10;
export const ANALYTICS_TOP_LIMIT_INLINE = 5;
export const ANALYTICS_TIME_WINDOWS = ["7d", "30d", "all"] as const;
export const ANALYTICS_SCOPES = ["current", "all"] as const;

// Phase 10: Configurable custom hygiene rule packs
export const ACTIVE_RULES_FILENAME = "active-rules.json";
export const RULE_PACKS_DIRNAME = "rule-packs";
export const LOCAL_CUSTOM_PACK_ID = "local-custom";
export const RESERVED_PACK_IDS = ["builtin"] as const;
export const BUILTIN_RULE_IDS = [
  "start_process_detached",
  "cmd_c_start",
  "dotnet_detached_start",
  "wscript_detached",
  "python_unbuffered",
] as const;
export const MAX_RULE_PACKS = 20;
export const MAX_TOTAL_CUSTOM_RULES = 200;
export const MAX_RULES_PER_PACK = 50;
export const MAX_RULE_PATTERN_CHARS = 256;
export const MAX_RULE_EXEMPTIONS = 8;
export const MAX_EXEMPTION_PATTERN_CHARS = 128;
export const MAX_RULE_MESSAGE_CHARS = 240;
export const MAX_ACTIVE_RULES_BYTES = 262_144;
export const MAX_RULES_PAYLOAD_BYTES = 262_144;
export const MAX_RULE_PACK_JSON_BYTES = 131_072;
export const MAX_RULE_CONFLICTS = 100;
export const MAX_REGEX_QUANTIFIER_BOUND = 100;

// Quick 261205-tb6: Dangling PreToolUse approval detection thresholds (single numeric literals for tree-shaking)
export const DANGLING_PRETOOL_BYPASS_GRACE_MS = 2_000;
export const DANGLING_PRETOOL_WAIT_BUFFER_MS = 4_000;
export const DANGLING_PRETOOL_MIN_WAIT_MS = 8_000;
export const DANGLING_PRETOOL_DEFAULT_WAIT_MS = 5_000;
export const DANGLING_PRETOOL_MAX_WAIT_MS = 10_000;
export const DANGLING_PRETOOL_MAX_AGE_MS = 1_800_000;

// Quick 261205-wdv: Telemetry idle auto-pause threshold (single numeric literal for tree-shaking)
export const TELEMETRY_IDLE_PAUSE_MS = 60_000;

// Phase 11: False-positive convergence, opaque boundary guard, and bounded log-tail hints (single numeric literals for tree-shaking)
export const OPAQUE_BOUNDARY_DEADLOCK_MS = 600_000;
export const OPAQUE_BOUNDARY_MAX_TIMEOUT_MS = 1_800_000;
export const ZOMBIE_CONSECUTIVE_UNMATCHED_SAMPLES = 2;
export const ZOMBIE_SESSION_ACTIVITY_GRACE_MS = 45_000;
export const ZOMBIE_EXIT_DELIVERY_MAX_QUIET_MS = 90_000;
export const LOG_TAIL_HINT_MAX_TASKS = 8;
export const LOG_TAIL_HINT_CHUNK_BYTES = 2_048;

// Phase 12: On-demand WSL2 guest-side lightweight probe (single numeric literals for tree-shaking)
export const WSL_GUEST_COOLDOWN_MS = 15_000;
export const WSL_GUEST_TIMEOUT_MS = 4_000;
export const WSL_GUEST_DISTRO_TTL_MS = 15_000;
export const WSL_GUEST_MAX_BUFFER_BYTES = 2_097_152;
export const WSL_GUEST_MAX_SCAN_PIDS = 512;
export const WSL_GUEST_MAX_CMDLINE_BYTES = 512;
export const WSL_GUEST_CONSECUTIVE_ZERO_SAMPLES = 2;
export const WSL_GUEST_MAX_COMM_CHARS = 64;
