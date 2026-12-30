import { getUiCapability, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ANALYTICS_SCOPES,
  ANALYTICS_TIME_WINDOWS,
  APP_RESOURCE_URI,
  CONTEXT_ATTACH_GRANULARITIES,
  type EntrypointToolResult,
  HEALTH_FILTER_KEYS,
  type HostContextProbeKeys,
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  LOG_TAIL_MAX_CHUNK_BYTES,
  type LogTailResponse,
  MAX_ANALYTICS_PAYLOAD_BYTES,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_LOG_TAIL_RESPONSE_BYTES,
  MAX_MODEL_DIAGNOSTICS_BYTES,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACK_AUTHOR_CHARS,
  MAX_RULE_PACK_DESCRIPTION_CHARS,
  MAX_RULE_PACK_NAME_CHARS,
  MAX_RULE_PACK_VERSION_CHARS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULE_TITLE_CHARS,
  MAX_RULES_PAYLOAD_BYTES,
  MAX_RULES_PER_PACK,
  MCP_TOOL_NAMES,
  normalizeHealthFilterKey,
  type PingLaneResult,
  PLUGIN_DISPLAY_NAME,
  type RescueKillTreeResult,
  type SessionFocusSource,
  SURFACE_SUBTITLES,
  type SurfaceType,
  type TelemetrySnapshot,
  type UiPrefs,
  type UiPrefsPatch,
} from "../../shared/index";
import { UiPrefsValidationFailure } from "../bridge/state-bridge";
import type { ServerRuntimeConfig } from "../cli";
import { buildHostDiagnosticsReport } from "../diagnostics/host-diagnostics";
import { MAX_RULE_PACK_JSON_BYTES } from "../rules/index";
import { safeLogStderr } from "../safe-stderr";
import { TelemetryService } from "../telemetry/telemetry-service";
import { fitTelemetrySnapshotUnderBudget } from "./telemetry-budget";

const MAX_ENTRYPOINT_PAYLOAD_BYTES = 64 * 1024;
const MAX_TELEMETRY_SNAPSHOT_BYTES = 512 * 1024;
const MAX_PING_DELAY_MS = 500;
const DEFAULT_PING_DELAY_MS = 30;

const entrypointInputSchema = z.object({
  refresh: z.boolean().optional(),
});

const diagnosticsInputSchema = z.object({
  surface: z.enum(["aux_pane", "global", "inline"]).optional(),
});

const pingLaneInputSchema = z.object({
  seq: z.number().int().min(0),
  laneId: z.string().max(16).optional(),
  delayMs: z.number().int().min(0).max(MAX_PING_DELAY_MS).optional(),
});

const listTasksInputSchema = z.object({
  surface: z.enum(["aux_pane", "global", "inline"]).optional(),
  conversationId: z.string().optional(),
  focusMode: z.enum(["host", "pinned"]).optional(),
  forceProbeLs: z.boolean().optional(),
});

const readLogTailInputSchema = z.object({
  logPath: z.string().min(1),
  mode: z.enum(["tail", "earlier", "follow"]).default("tail"),
  cursorOffset: z.number().int().min(0).optional(),
  chunkBytes: z.number().int().min(1024).max(LOG_TAIL_MAX_CHUNK_BYTES).optional(),
});

const retryConversationInputSchema = z.object({
  surface: z.enum(["aux_pane", "global", "inline"]).optional(),
  conversationId: z.string().optional(),
});

const getPrefsInputSchema = z.object({});

const healthFilterInputSchema = z.enum([...HEALTH_FILTER_KEYS, "DONE", "FAILED"]);

const updatePrefsInputSchema = z.object({
  resetToDefaults: z.boolean().optional(),
  silenceThresholdMs: z.number().int().optional(),
  deadlockConfirmMs: z.number().int().optional(),
  defaultHealthFilter: healthFilterInputSchema.optional(),
  collapseTerminalDefault: z.boolean().optional(),
  autoFollowDefault: z.boolean().optional(),
  wrapLinesDefault: z.boolean().optional(),
  autoEscalateEnabled: z.boolean().optional(),
  autoEscalateTaskCooldownMs: z.number().int().optional(),
  autoEscalateSessionCooldownMs: z.number().int().optional(),
  autoEscalateMaxPerSession: z.number().int().optional(),
  governanceStrictPreToolUse: z.boolean().optional(),
  locale: z.string().trim().min(2).max(32).optional(),
  contextAttachGranularity: z.enum(CONTEXT_ATTACH_GRANULARITIES).optional(),
});

const getDiagnosticsInputSchema = z.object({
  scope: z.enum(["session", "global"]).optional(),
  conversationId: z.string().optional(),
  onlyAlerts: z.boolean().optional(),
  includeLogTail: z.boolean().optional(),
  maxLogLines: z.number().int().min(1).max(40).optional(),
});

const rescueKillTreeInputSchema = z.object({
  taskKey: z.string().min(1),
  conversationId: z.string().min(1),
  targetPids: z.array(z.number().int().min(5).max(2_147_483_647)).min(1).max(32),
});

const recordEscalationInputSchema = z.object({
  taskKey: z.string().min(1),
  conversationId: z.string().min(1),
  rootSessionId: z.string().min(1).optional(),
  incidentFingerprint: z.string().min(1).max(512),
  severityLevel: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  outcome: z.enum(["sent", "cancelled"]),
});

const resetEscalationInputSchema = z.object({
  conversationId: z.string().min(1).optional(),
});

const getAnalyticsInputSchema = z.object({
  timeWindow: z.enum(ANALYTICS_TIME_WINDOWS).default("7d"),
  scope: z.enum(ANALYTICS_SCOPES).default("current"),
  conversationId: z.string().min(1).max(128).optional(),
  conversationIds: z.array(z.string().min(1).max(128)).max(64).optional(),
  topLimit: z.number().int().min(1).max(20).optional(),
});

const clearAnalyticsInputSchema = z.object({});

const listRulesInputSchema = z.object({});

const hygieneRuleExemptionInputSchema = z.union([
  z.string().min(1).max(MAX_EXEMPTION_PATTERN_CHARS),
  z.object({
    matcher: z.enum(["substring", "regex"]),
    pattern: z.string().min(1).max(MAX_EXEMPTION_PATTERN_CHARS),
    flags: z.string().max(4).optional(),
  }),
]);

const customHygieneRuleInputSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().max(MAX_RULE_TITLE_CHARS).optional(),
  enabled: z.boolean(),
  matcher: z.enum(["commandPrefix", "substring", "regex"]),
  pattern: z.string().min(1).max(MAX_RULE_PATTERN_CHARS),
  flags: z.string().max(4).optional(),
  severity: z.enum(["deny", "warn", "hint"]),
  message: z.string().min(1).max(MAX_RULE_MESSAGE_CHARS),
  exemptions: z.array(hygieneRuleExemptionInputSchema).max(MAX_RULE_EXEMPTIONS).optional(),
});

const rulePackInputSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(48),
  name: z.string().min(1).max(MAX_RULE_PACK_NAME_CHARS),
  version: z.string().min(1).max(MAX_RULE_PACK_VERSION_CHARS),
  description: z.string().max(MAX_RULE_PACK_DESCRIPTION_CHARS).optional(),
  author: z.string().max(MAX_RULE_PACK_AUTHOR_CHARS).optional(),
  enabled: z.boolean(),
  updatedAt: z.string().max(64).optional(),
  rules: z.array(customHygieneRuleInputSchema).max(MAX_RULES_PER_PACK),
});

const saveRulePackInputSchema = z.object({
  packJson: z.string().min(1).max(MAX_RULE_PACK_JSON_BYTES).optional(),
  pack: rulePackInputSchema.optional(),
  confirmOverwrite: z.boolean().optional(),
});

const saveLocalRuleInputSchema = z.object({
  rule: customHygieneRuleInputSchema,
  allowOverwriteRuleId: z.boolean().optional(),
});

const toggleRuleInputSchema = z.object({
  packId: z
    .string()
    .min(1)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  ruleId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
    .optional(),
  enabled: z.boolean(),
});

const deleteRuleInputSchema = z.object({
  packId: z
    .string()
    .min(1)
    .max(48)
    .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  ruleId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
    .optional(),
});

const testRulesInputSchema = z.object({
  command: z.string().min(1).max(4_096),
  strictMode: z.boolean().optional(),
  draftRule: customHygieneRuleInputSchema.optional(),
});

function toStructuredRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

const MAX_HOST_PROBE_KEYS = 32;

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectSortedKeys(record: Record<string, unknown> | undefined): string[] {
  if (!record) {
    return [];
  }
  return Object.keys(record).sort().slice(0, MAX_HOST_PROBE_KEYS);
}

function collectMergedSortedKeys(records: Array<Record<string, unknown> | undefined>): string[] {
  const keys = new Set<string>();
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const key of Object.keys(record)) {
      keys.add(key);
    }
  }
  return [...keys].sort().slice(0, MAX_HOST_PROBE_KEYS);
}

function collectNestedAntigravityKeys(
  records: Array<Record<string, unknown> | undefined>,
): string[] {
  const keys = new Set<string>();
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const [key, value] of Object.entries(record)) {
      if (
        (key.startsWith("antigravity.google/") || key.startsWith("com.google.antigravity/")) &&
        isPlainObjectRecord(value)
      ) {
        for (const nestedKey of Object.keys(value)) {
          keys.add(`${key}.${nestedKey}`);
        }
      }
    }
  }
  return [...keys].sort().slice(0, MAX_HOST_PROBE_KEYS);
}

/**
 * Captures redacted key-only host context metadata from MCP request `extra` (never values or secrets).
 */
export function captureHostContextProbeKeys(
  extra: unknown,
  toolName: string,
  resolvedConversationId: string | undefined,
): HostContextProbeKeys {
  const extraRecord = isPlainObjectRecord(extra) ? extra : undefined;
  const mcpReqRecord =
    extraRecord && isPlainObjectRecord(extraRecord.mcpReq) ? extraRecord.mcpReq : undefined;
  const sdkV2Meta =
    mcpReqRecord && isPlainObjectRecord(mcpReqRecord._meta) ? mcpReqRecord._meta : undefined;
  const envelopeRecord =
    mcpReqRecord && isPlainObjectRecord(mcpReqRecord.envelope) ? mcpReqRecord.envelope : undefined;
  const envelopeMeta =
    envelopeRecord && isPlainObjectRecord(envelopeRecord._meta) ? envelopeRecord._meta : undefined;
  const sdkV1Meta =
    extraRecord && isPlainObjectRecord(extraRecord._meta) ? extraRecord._meta : undefined;

  return {
    capturedAt: new Date().toISOString(),
    lastToolName: toolName,
    extraKeys: collectSortedKeys(extraRecord),
    mcpReqKeys: collectSortedKeys(mcpReqRecord),
    metaKeys: collectMergedSortedKeys([sdkV2Meta, envelopeMeta, sdkV1Meta]),
    envelopeKeys: collectSortedKeys(envelopeRecord),
    nestedAntigravityKeys: collectNestedAntigravityKeys([
      sdkV2Meta,
      envelopeMeta,
      envelopeRecord,
      sdkV1Meta,
      extraRecord,
    ]),
    sessionIdPresent:
      typeof extraRecord?.sessionId === "string" && extraRecord.sessionId.trim().length > 0,
    resolvedConversationIdPresent:
      typeof resolvedConversationId === "string" && resolvedConversationId.trim().length > 0,
  };
}

function extractConversationIdFromRecord(record: Record<string, unknown>): string | undefined {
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
      isPlainObjectRecord(val)
    ) {
      const nested = extractConversationIdFromRecord(val);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function extractHeaderConversationId(headers: unknown): string | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  if (typeof (headers as { get?: unknown }).get === "function") {
    const headerGetter = headers as { get: (name: string) => unknown };
    for (const headerName of ["x-antigravity-conversation-id", "x-conversation-id"]) {
      const val = headerGetter.get(headerName);
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
    return undefined;
  }
  if (!isPlainObjectRecord(headers)) {
    return undefined;
  }
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (typeof value === "string" && value.trim().length > 0) {
      normalized.set(lowerKey, value.trim());
    } else if (Array.isArray(value)) {
      const first = value.find(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      );
      if (first) {
        normalized.set(lowerKey, first.trim());
      }
    }
  }
  return normalized.get("x-antigravity-conversation-id") ?? normalized.get("x-conversation-id");
}

/**
 * Extracts a host-provided conversationId from MCP SDK v2 `mcpReq._meta` / `mcpReq.envelope` /
 * `http.req.headers` or SDK v1 fallback `_meta` / `requestInfo.headers`.
 */
export function extractMetaConversationId(extra: unknown): string | undefined {
  if (!isPlainObjectRecord(extra)) {
    return undefined;
  }
  const mcpReq = extra.mcpReq;
  if (isPlainObjectRecord(mcpReq)) {
    if (isPlainObjectRecord(mcpReq._meta)) {
      const fromV2Meta = extractConversationIdFromRecord(mcpReq._meta);
      if (fromV2Meta) {
        return fromV2Meta;
      }
    }
    if (isPlainObjectRecord(mcpReq.envelope)) {
      const fromEnvelope = extractConversationIdFromRecord(mcpReq.envelope);
      if (fromEnvelope) {
        return fromEnvelope;
      }
      if (isPlainObjectRecord(mcpReq.envelope._meta)) {
        const fromEnvelopeMeta = extractConversationIdFromRecord(mcpReq.envelope._meta);
        if (fromEnvelopeMeta) {
          return fromEnvelopeMeta;
        }
      }
    }
  }
  const meta = extra._meta;
  if (isPlainObjectRecord(meta)) {
    const fromMeta = extractConversationIdFromRecord(meta);
    if (fromMeta) {
      return fromMeta;
    }
  }
  const http = extra.http;
  if (isPlainObjectRecord(http) && isPlainObjectRecord(http.req)) {
    const fromHttpHeaders = extractHeaderConversationId(http.req.headers);
    if (fromHttpHeaders) {
      return fromHttpHeaders;
    }
  }
  const requestInfo = extra.requestInfo;
  if (isPlainObjectRecord(requestInfo)) {
    const fromHeaders = extractHeaderConversationId(requestInfo.headers);
    if (fromHeaders) {
      return fromHeaders;
    }
  }
  return undefined;
}

function assertPayloadUnderBudget(
  payload: unknown,
  toolName: string,
  budgetBytes = MAX_ENTRYPOINT_PAYLOAD_BYTES,
): void {
  const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (bytes >= budgetBytes) {
    throw new Error(`Tool ${toolName} payload (${bytes} bytes) exceeds ${budgetBytes} byte budget`);
  }
}

function fitRulesPayloadUnderBudget(
  response: {
    content: Array<{ type: "text"; text: string }>;
    structuredContent: Record<string, unknown>;
  },
  toolName: string,
  budgetBytes = MAX_RULES_PAYLOAD_BYTES,
): void {
  if (Buffer.byteLength(JSON.stringify(response), "utf8") < budgetBytes) {
    return;
  }

  const sc = response.structuredContent;

  // Stage 1: Binary-trim conflicts array while preserving totalConflictCount + conflictsTruncated.
  if (Array.isArray(sc.conflicts) && sc.conflicts.length > 0) {
    const originalConflicts = sc.conflicts;
    if (typeof sc.totalConflictCount !== "number") {
      sc.totalConflictCount = originalConflicts.length;
    }
    sc.conflictsTruncated = true;

    let lo = 0;
    let hi = originalConflicts.length;
    let bestCount = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      sc.conflicts = originalConflicts.slice(0, mid);
      if (Buffer.byteLength(JSON.stringify(response), "utf8") < budgetBytes) {
        bestCount = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    sc.conflicts = originalConflicts.slice(0, bestCount);
    if (Buffer.byteLength(JSON.stringify(response), "utf8") < budgetBytes) {
      return;
    }
  }

  // Stage 2: Strip optional metadata from packs/rules on the response copy so LIST_RULES/DELETE_RULE recover cleanly.
  if (Array.isArray(sc.packs)) {
    sc.packs = sc.packs.map((pack) => {
      if (!isPlainObjectRecord(pack)) {
        return pack;
      }
      const { description: _d, author: _a, rules, ...restPack } = pack;
      const trimmedRules = Array.isArray(rules)
        ? rules.map((rule) => {
            if (!isPlainObjectRecord(rule)) {
              return rule;
            }
            const { title: _t, ...restRule } = rule;
            return restRule;
          })
        : rules;
      return { ...restPack, rules: trimmedRules };
    });
    if (Buffer.byteLength(JSON.stringify(response), "utf8") < budgetBytes) {
      return;
    }
  }

  // Stage 3: Last-resort trim of shadowed/hint/exempted arrays on TEST_RULES or message/exemption previews.
  for (const key of ["shadowedMatches", "exemptedMatches", "hintMatches"] as const) {
    if (Array.isArray(sc[key]) && sc[key].length > 0) {
      sc[key] = [];
      if (Buffer.byteLength(JSON.stringify(response), "utf8") < budgetBytes) {
        return;
      }
    }
  }

  if (Array.isArray(sc.packs)) {
    sc.packs = sc.packs.map((pack) => {
      if (!isPlainObjectRecord(pack) || !Array.isArray(pack.rules)) {
        return pack;
      }
      return {
        ...pack,
        rules: pack.rules.map((rule) => {
          if (!isPlainObjectRecord(rule)) {
            return rule;
          }
          const { exemptions: _ex, ...restRule } = rule;
          return {
            ...restRule,
            ...(typeof restRule.message === "string"
              ? { message: restRule.message.slice(0, 120) }
              : {}),
          };
        }),
      };
    });
  }

  assertPayloadUnderBudget(response, toolName, budgetBytes);
}

function formatTelemetryText(snapshot: TelemetrySnapshot): string {
  const parts = [
    `${PLUGIN_DISPLAY_NAME} Telemetry`,
    `mode=${snapshot.conversationStatus.mode}`,
    `sessions=${snapshot.summary.activeSessionCount}`,
    `tasks=${snapshot.summary.totalTaskCount}`,
    `running=${snapshot.summary.runningTaskCount}`,
    `discrepancies=${snapshot.summary.discrepancyCount}`,
  ];
  if (snapshot.summary.healthCounts) {
    parts.push(`deadlock=${snapshot.summary.healthCounts.SUSPECTED_DEADLOCK}`);
    parts.push(`zombie=${snapshot.summary.healthCounts.ZOMBIE_STALE}`);
    parts.push(`wakeup=${snapshot.summary.wakeupNeededCount ?? 0}`);
  }
  return parts.join(" | ");
}

function formatLogTailText(response: LogTailResponse): string {
  if (!response.ok) {
    return `${PLUGIN_DISPLAY_NAME} Log Tail Error: ${response.errorCode ?? "READ_ERROR"}`;
  }
  return `${PLUGIN_DISPLAY_NAME} Log Tail: bytes ${response.startOffset}-${response.endOffset} of ${response.totalBytes}`;
}

function trimLogTailResponseForEnvelope(
  response: LogTailResponse,
  summaryText: string,
): LogTailResponse {
  const buildEnvelope = (candidate: LogTailResponse) => ({
    content: [{ type: "text" as const, text: summaryText }],
    structuredContent: toStructuredRecord(candidate),
  });

  if (
    Buffer.byteLength(JSON.stringify(buildEnvelope(response)), "utf8") < MAX_LOG_TAIL_RESPONSE_BYTES
  ) {
    return response;
  }

  let trimmedContent = response.content;
  while (trimmedContent.length > 0) {
    trimmedContent = trimmedContent.slice(Math.floor(trimmedContent.length * 0.3));
    const candidate: LogTailResponse = {
      ...response,
      content: trimmedContent,
      hasEarlier: true,
    };
    if (
      Buffer.byteLength(JSON.stringify(buildEnvelope(candidate)), "utf8") <
      MAX_LOG_TAIL_RESPONSE_BYTES
    ) {
      return candidate;
    }
  }

  return {
    ...response,
    content: "",
    endOffset: response.startOffset,
  };
}

function formatEntrypointText(result: EntrypointToolResult): string {
  const { diagnostics, surfaceSubtitle } = result;
  return [
    `${PLUGIN_DISPLAY_NAME} (${surfaceSubtitle})`,
    `server=${diagnostics.server.serverName}`,
    `hookProbe=${diagnostics.hookProbeStatus}`,
    `generatedAt=${diagnostics.generatedAt}`,
  ].join(" | ");
}

async function createEntrypointPayload(
  surface: SurfaceType,
  config: ServerRuntimeConfig,
  toolName: string,
  extra?: unknown,
  onCaptureProbe?: (probe: HostContextProbeKeys) => void,
): Promise<{
  content: [{ type: "text"; text: string }];
  structuredContent: Record<string, unknown>;
}> {
  const conversationId = extractMetaConversationId(extra);
  const hostContextProbe = captureHostContextProbeKeys(extra, toolName, conversationId);
  onCaptureProbe?.(hostContextProbe);

  const diagnostics = await buildHostDiagnosticsReport({
    surface,
    dataDir: config.dataDir,
    env: config.env,
    hostContextProbe,
  });

  const payload: EntrypointToolResult = {
    surface,
    surfaceSubtitle: SURFACE_SUBTITLES[surface],
    diagnostics,
    ...(conversationId !== undefined ? { conversationId } : {}),
  };

  assertPayloadUnderBudget(payload, toolName);

  return {
    content: [{ type: "text", text: formatEntrypointText(payload) }],
    structuredContent: toStructuredRecord(payload),
  };
}

function formatUiPrefsText(prefs: UiPrefs): string {
  return [
    `${PLUGIN_DISPLAY_NAME} Preferences`,
    `silence=${prefs.silenceThresholdMs}ms`,
    `deadlock=${prefs.deadlockConfirmMs}ms`,
    `filter=${prefs.defaultHealthFilter ?? "all"}`,
    `collapseTerminal=${String(prefs.collapseTerminalDefault ?? true)}`,
    `strictPreTool=${String(prefs.governanceStrictPreToolUse ?? true)}`,
    `autoEscalate=${String(prefs.autoEscalateEnabled)}`,
    `locale=${prefs.locale ?? "auto"}`,
    `contextGranularity=${prefs.contextAttachGranularity ?? "compact"}`,
  ].join(" | ");
}

function formatRescueKillText(result: RescueKillTreeResult): string {
  const parts = [
    `${PLUGIN_DISPLAY_NAME} Rescue Kill Tree`,
    `status=${result.status}`,
    `ok=${String(result.ok)}`,
    ...(result.guardCode ? [`guard=${result.guardCode}`] : []),
    `pids=${result.pidResults.length}`,
  ];
  return `${parts.join(" | ")} — ${result.summary}`;
}

const ANTIGRAVITY_UI_EXTENSION_ID = "com.google.antigravity/ui";

/**
 * Returns true when the connected MCP client advertises UI support via
 * `io.modelcontextprotocol/ui` or `com.google.antigravity/ui`.
 */
export function isUiCapableClient(server: McpServer): boolean {
  const capabilities = server.server.getClientCapabilities();
  if (!capabilities) {
    return false;
  }
  if (getUiCapability(capabilities)) {
    return true;
  }
  const extensions = capabilities.extensions;
  return (
    extensions !== undefined &&
    extensions !== null &&
    typeof extensions === "object" &&
    ANTIGRAVITY_UI_EXTENSION_ID in extensions &&
    extensions[ANTIGRAVITY_UI_EXTENSION_ID] !== undefined
  );
}

/**
 * Registers all 4 model-visible tools (`aux_pane`, `global`, `inline`, and read-only `vitals_get_diagnostics`)
 * and 18 app-only diagnostics, scheduling, telemetry, log tail, retry, preferences, rescue, escalation,
 * reliability analytics, and declarative hygiene rule-pack tools (22 tools total) on the MCP server.
 */
export function registerVitalsTools(
  server: McpServer,
  config: ServerRuntimeConfig,
  telemetryService?: TelemetryService,
): void {
  const resolvedTelemetryService =
    telemetryService ??
    new TelemetryService({
      brainRoot: config.brainRoot,
      dataDir: config.dataDir,
      env: config.env,
    });
  const uiDependentTools: Array<ReturnType<typeof registerAppTool>> = [];
  const registerUiOnlyTool = ((...args: Parameters<typeof registerAppTool>) => {
    const [targetServer, toolName, toolConfig, cb] = args;
    const guardedCb = (async (...cbArgs: Parameters<typeof cb>) => {
      if (!isUiCapableClient(server)) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Tool ${toolName} requires an MCP Apps UI-capable host (io.modelcontextprotocol/ui). Use vitals_get_diagnostics for read-only plain-text diagnostics on non-UI hosts.`,
            },
          ],
        };
      }
      return await (cb as (...inner: unknown[]) => unknown)(...cbArgs);
    }) as typeof cb;
    const registered = registerAppTool(targetServer, toolName, toolConfig, guardedCb);
    uiDependentTools.push(registered);
    return registered;
  }) as typeof registerAppTool;

  let latestHostContextProbe: HostContextProbeKeys | undefined;
  const setLatestHostContextProbe = (probe: HostContextProbeKeys): void => {
    latestHostContextProbe = probe;
  };
  const recordHostContextProbe = (
    extra: unknown,
    toolName: string,
    resolvedConversationId: string | undefined,
  ): void => {
    latestHostContextProbe = captureHostContextProbeKeys(extra, toolName, resolvedConversationId);
  };
  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.OPEN_SESSION,
    {
      title: PLUGIN_DISPLAY_NAME,
      description:
        "Open AGY Vitals in the conversation side pane (aux_pane) with dual-side host diagnostics.",
      inputSchema: entrypointInputSchema,
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            {
              type: "aux_pane",
              title: PLUGIN_DISPLAY_NAME,
            },
          ],
        },
      },
    },
    async (_args, extra) =>
      createEntrypointPayload(
        "aux_pane",
        config,
        MCP_TOOL_NAMES.OPEN_SESSION,
        extra,
        setLatestHostContextProbe,
      ),
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.OPEN_GLOBAL,
    {
      title: PLUGIN_DISPLAY_NAME,
      description: "Open AGY Vitals global sidebar view with dual-side host diagnostics.",
      inputSchema: entrypointInputSchema,
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            {
              type: "global",
              title: PLUGIN_DISPLAY_NAME,
            },
          ],
        },
      },
    },
    async (_args, extra) =>
      createEntrypointPayload(
        "global",
        config,
        MCP_TOOL_NAMES.OPEN_GLOBAL,
        extra,
        setLatestHostContextProbe,
      ),
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.SHOW_SNAPSHOT,
    {
      title: PLUGIN_DISPLAY_NAME,
      description:
        "Render an inline AGY Vitals live telemetry snapshot and log viewer card in the conversation.",
      inputSchema: entrypointInputSchema,
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (_args, extra) =>
      createEntrypointPayload(
        "inline",
        config,
        MCP_TOOL_NAMES.SHOW_SNAPSHOT,
        extra,
        setLatestHostContextProbe,
      ),
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS,
    {
      title: "Get Host Diagnostics",
      description:
        "App-only diagnostics tool aggregating redacted server environment and hook-probe.json.",
      inputSchema: diagnosticsInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const surface: SurfaceType = args?.surface ?? "aux_pane";
      const report = await buildHostDiagnosticsReport({
        surface,
        dataDir: config.dataDir,
        env: config.env,
        hostContextProbe: latestHostContextProbe,
      });

      assertPayloadUnderBudget(report, MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS);

      return {
        content: [{ type: "text", text: JSON.stringify(report) }],
        structuredContent: toStructuredRecord(report),
      };
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.PING_LANE,
    {
      title: "Ping Scheduler Lane",
      description:
        "App-only loopback ping tool for verifying the 4-lane ToolScheduler concurrency cap.",
      inputSchema: pingLaneInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const delayMs = Math.min(
        Math.max(args.delayMs ?? DEFAULT_PING_DELAY_MS, 0),
        MAX_PING_DELAY_MS,
      );
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
      }

      const result: PingLaneResult = {
        seq: args.seq,
        laneId: args.laneId ?? "A",
        echoedAt: new Date().toISOString(),
        delayMs,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: toStructuredRecord(result),
      };
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.LIST_TASKS,
    {
      title: "List Telemetry Tasks",
      description:
        "App-only tool returning fused ConversationService and local .system_generated telemetry tasks.",
      inputSchema: listTasksInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, extra) => {
      const metaConversationId = extractMetaConversationId(extra);
      recordHostContextProbe(extra, MCP_TOOL_NAMES.LIST_TASKS, metaConversationId);
      const argConversationId = args?.conversationId?.trim() || undefined;
      const conversationId = argConversationId ?? metaConversationId;
      let focusSource: SessionFocusSource | undefined;
      if (!conversationId) {
        focusSource = undefined;
      } else if (
        metaConversationId &&
        argConversationId &&
        argConversationId !== metaConversationId
      ) {
        focusSource = "pinned";
      } else if (
        metaConversationId &&
        (!argConversationId || argConversationId === metaConversationId)
      ) {
        focusSource = "host";
      } else {
        focusSource = args?.focusMode ?? "pinned";
      }
      const snapshot = await resolvedTelemetryService.getSnapshot({
        surface: args?.surface,
        conversationId,
        focusSource,
        forceProbeLs: args?.forceProbeLs,
      });

      const { content, structuredContent } = fitTelemetrySnapshotUnderBudget({
        snapshot,
        formatText: formatTelemetryText,
        toolName: MCP_TOOL_NAMES.LIST_TASKS,
        budgetBytes: MAX_TELEMETRY_SNAPSHOT_BYTES,
      });
      return { content, structuredContent };
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.READ_LOG_TAIL,
    {
      title: "Read Task Log Tail",
      description:
        "App-only byte-offset log reader strictly bounded inside brainRoot and under 64 KB per response.",
      inputSchema: readLogTailInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const rawTail = await resolvedTelemetryService.readLogTail({
        logPath: args.logPath,
        mode: args.mode,
        cursorOffset: args.cursorOffset,
        chunkBytes: args.chunkBytes ?? LOG_TAIL_DEFAULT_CHUNK_BYTES,
      });

      const summaryText = formatLogTailText(rawTail);
      const boundedTail = trimLogTailResponseForEnvelope(rawTail, summaryText);
      const response = {
        content: [{ type: "text" as const, text: summaryText }],
        structuredContent: toStructuredRecord(boundedTail),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.READ_LOG_TAIL, MAX_LOG_TAIL_RESPONSE_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.RETRY_CONVERSATION,
    {
      title: "Retry ConversationService Connection",
      description:
        "App-only tool bypassing retry cooldown to probe ConversationService connectivity and return fresh telemetry.",
      inputSchema: retryConversationInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, extra) => {
      const conversationId = args?.conversationId?.trim() || extractMetaConversationId(extra);
      const snapshot = await resolvedTelemetryService.retryConversation({
        surface: args?.surface,
        conversationId,
      });

      const { content, structuredContent } = fitTelemetrySnapshotUnderBudget({
        snapshot,
        formatText: formatTelemetryText,
        toolName: MCP_TOOL_NAMES.RETRY_CONVERSATION,
        budgetBytes: MAX_TELEMETRY_SNAPSHOT_BYTES,
      });
      return { content, structuredContent };
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.GET_PREFS,
    {
      title: "Get UI Preferences",
      description:
        "App-only tool returning normalized persisted AGY Vitals preferences from ui-prefs.json.",
      inputSchema: getPrefsInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async () => {
      const prefs = await resolvedTelemetryService.getUiPrefs();
      const response = {
        content: [{ type: "text" as const, text: formatUiPrefsText(prefs) }],
        structuredContent: toStructuredRecord(prefs),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.GET_PREFS);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.UPDATE_PREFS,
    {
      title: "Update UI Preferences",
      description:
        "App-only tool validating and atomically persisting AGY Vitals preferences to ui-prefs.json.",
      inputSchema: updatePrefsInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const { resetToDefaults, defaultHealthFilter, ...rest } = args ?? {};
      const patch: UiPrefsPatch = {
        ...rest,
        ...(defaultHealthFilter !== undefined
          ? { defaultHealthFilter: normalizeHealthFilterKey(defaultHealthFilter) }
          : {}),
      };
      try {
        const updated = await resolvedTelemetryService.updateUiPrefs(patch, {
          resetToDefaults,
        });
        const response = {
          content: [{ type: "text" as const, text: formatUiPrefsText(updated) }],
          structuredContent: toStructuredRecord(updated),
        };
        assertPayloadUnderBudget(response, MCP_TOOL_NAMES.UPDATE_PREFS);
        return response;
      } catch (error: unknown) {
        if (error instanceof UiPrefsValidationFailure) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: error.errors.map((err) => err.message).join(" "),
              },
            ],
          };
        }
        throw error;
      }
    },
  );

  registerAppTool(
    server,
    MCP_TOOL_NAMES.GET_DIAGNOSTICS,
    {
      title: "Get Vitals Diagnostics (Read-Only)",
      description:
        "Read-only, fully redacted AGY Vitals diagnostics for the current session or global scope (< 50 KB), rendering a compact inline snapshot card.",
      inputSchema: getDiagnosticsInputSchema,
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, extra) => {
      const metaConversationId = extractMetaConversationId(extra);
      recordHostContextProbe(extra, MCP_TOOL_NAMES.GET_DIAGNOSTICS, metaConversationId);
      const envelope = await resolvedTelemetryService.getModelDiagnostics(
        args,
        metaConversationId,
        {
          hostUiSupported: isUiCapableClient(server),
        },
      );
      const response = {
        content: envelope.content,
        structuredContent: toStructuredRecord(envelope.structuredContent),
      };
      assertPayloadUnderBudget(
        response,
        MCP_TOOL_NAMES.GET_DIAGNOSTICS,
        MAX_MODEL_DIAGNOSTICS_BYTES,
      );
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.RESCUE_KILL_TREE,
    {
      title: "Rescue Kill Process Tree",
      description:
        "App-only 5-guard process tree terminator for verified deadlocked/zombie tasks with live CreationDate TOCTOU check and redacted audit logging.",
      inputSchema: rescueKillTreeInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.killProcessTree({
        taskKey: args.taskKey,
        conversationId: args.conversationId,
        targetPids: args.targetPids,
      });
      const response = {
        content: [{ type: "text" as const, text: formatRescueKillText(result) }],
        structuredContent: toStructuredRecord(result),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.RESCUE_KILL_TREE);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.RECORD_ESCALATION,
    {
      title: "Record Auto-Escalation Outcome",
      description:
        "App-only tool persisting Auto-Escalate sent/cancelled outcomes and circuit breaker counts to escalate-state.json.",
      inputSchema: recordEscalationInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.recordEscalation({
        taskKey: args.taskKey,
        conversationId: args.conversationId,
        rootSessionId: args.rootSessionId,
        incidentFingerprint: args.incidentFingerprint,
        severityLevel: args.severityLevel,
        outcome: args.outcome,
      });
      const response = {
        content: [
          {
            type: "text" as const,
            text: `${PLUGIN_DISPLAY_NAME} Escalation ${result.outcome} | session=${result.rootSessionId} | count=${result.sessionSummary.escalationCount}/${result.sessionSummary.maxPerSession}`,
          },
        ],
        structuredContent: toStructuredRecord(result),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.RECORD_ESCALATION);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.RESET_ESCALATION,
    {
      title: "Reset Escalation Circuit Breaker",
      description:
        "App-only tool resetting persisted Auto-Escalate circuit breaker counts, cooldowns, and suppressions.",
      inputSchema: resetEscalationInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.resetEscalation(args?.conversationId);
      const response = {
        content: [
          {
            type: "text" as const,
            text: `${PLUGIN_DISPLAY_NAME} Escalation Circuit Breaker Reset | cleared=${result.clearedSessions.length}`,
          },
        ],
        structuredContent: toStructuredRecord(result),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.RESET_ESCALATION);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.GET_ANALYTICS,
    {
      title: "Get Reliability Analytics",
      description:
        "App-only read-only tool returning cross-session task reliability KPIs, root-cause distributions, and normalized hang/governance pattern profiles.",
      inputSchema: getAnalyticsInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, extra) => {
      const metaConversationId = extractMetaConversationId(extra);
      const result = await resolvedTelemetryService.getAnalytics(
        {
          timeWindow: args?.timeWindow ?? "7d",
          scope: args?.scope ?? "current",
          conversationId: args?.conversationId,
          conversationIds: args?.conversationIds,
          topLimit: args?.topLimit,
        },
        metaConversationId,
      );
      const response = {
        content: [
          {
            type: "text" as const,
            text: `${PLUGIN_DISPLAY_NAME} Analytics | window=${result.timeWindow} | scope=${result.scope} | tasks=${result.kpi.totalTasks} | blocks=${result.kpi.governanceBlocksTotal}`,
          },
        ],
        structuredContent: toStructuredRecord(result),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.GET_ANALYTICS, MAX_ANALYTICS_PAYLOAD_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.CLEAR_ANALYTICS,
    {
      title: "Clear Reliability Analytics",
      description:
        "App-only tool clearing task-history.jsonl and advancing the clearedAt watermark in analytics-meta.json while strictly preserving rescue-audit.jsonl.",
      inputSchema: clearAnalyticsInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async () => {
      const result = await resolvedTelemetryService.clearAnalytics();
      const response = {
        content: [
          {
            type: "text" as const,
            text: `${PLUGIN_DISPLAY_NAME} Analytics Cleared | tasks=${result.clearedTaskRecords} | blocks=${result.clearedGovernanceRecords} | auditPreserved=${String(result.auditLogPreserved)}`,
          },
        ],
        structuredContent: toStructuredRecord(result),
      };
      assertPayloadUnderBudget(
        response,
        MCP_TOOL_NAMES.CLEAR_ANALYTICS,
        MAX_ANALYTICS_PAYLOAD_BYTES,
      );
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.LIST_RULES,
    {
      title: "List Hygiene Rules",
      description:
        "App-only read-only tool returning built-in read-only rules, custom rule packs, conflicts, strict governance state, and capacity limits.",
      inputSchema: listRulesInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async () => {
      const payload = await resolvedTelemetryService.listRules();
      const response = {
        content: [
          {
            type: "text" as const,
            text: `${PLUGIN_DISPLAY_NAME} Rules | packs=${payload.packs.length} | active=${payload.activeRuleCount} | conflicts=${payload.totalConflictCount ?? payload.conflicts.length}`,
          },
        ],
        structuredContent: toStructuredRecord(payload),
      };
      fitRulesPayloadUnderBudget(response, MCP_TOOL_NAMES.LIST_RULES, MAX_RULES_PAYLOAD_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.SAVE_RULE_PACK,
    {
      title: "Save Hygiene Rule Pack",
      description:
        "App-only tool validating and atomically persisting a declarative custom rule pack with ReDoS checks, overwrite confirmation, and active-rules.json compilation.",
      inputSchema: saveRulePackInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.saveRulePack({
        packJson: args?.packJson,
        pack: args?.pack,
        confirmOverwrite: args?.confirmOverwrite,
      });
      const summaryText = result.ok
        ? `${PLUGIN_DISPLAY_NAME} Rule Pack Saved | pack=${result.pack.id} | active=${result.activeRuleCount}`
        : result.requiresOverwriteConfirm
          ? `${PLUGIN_DISPLAY_NAME} Rule Pack Overwrite Confirm Required | pack=${result.overwritePreview.packId}`
          : `${PLUGIN_DISPLAY_NAME} Rule Pack Rejected | issues=${result.issues.length}`;
      const response = {
        content: [{ type: "text" as const, text: summaryText }],
        structuredContent: toStructuredRecord(result),
      };
      fitRulesPayloadUnderBudget(response, MCP_TOOL_NAMES.SAVE_RULE_PACK, MAX_RULES_PAYLOAD_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.SAVE_LOCAL_RULE,
    {
      title: "Save Local Custom Hygiene Rule",
      description:
        "App-only tool inserting or updating a single rule inside the personal local-custom rule pack and recompiling active-rules.json.",
      inputSchema: saveLocalRuleInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.saveLocalRule({
        rule: args.rule,
        allowOverwriteRuleId: args.allowOverwriteRuleId,
      });
      const summaryText = result.ok
        ? `${PLUGIN_DISPLAY_NAME} Local Rule Saved | rule=${result.rule.id} | active=${result.activeRuleCount}`
        : `${PLUGIN_DISPLAY_NAME} Local Rule Rejected | issues=${result.issues.length}`;
      const response = {
        content: [{ type: "text" as const, text: summaryText }],
        structuredContent: toStructuredRecord(result),
      };
      fitRulesPayloadUnderBudget(response, MCP_TOOL_NAMES.SAVE_LOCAL_RULE, MAX_RULES_PAYLOAD_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.TOGGLE_RULE,
    {
      title: "Toggle Hygiene Rule or Pack",
      description:
        "App-only tool enabling or disabling an entire custom rule pack or a single rule within a pack and recompiling active-rules.json.",
      inputSchema: toggleRuleInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.toggleRule({
        packId: args.packId,
        ruleId: args.ruleId,
        enabled: args.enabled,
      });
      const summaryText = result.ok
        ? `${PLUGIN_DISPLAY_NAME} Rule Toggled | pack=${result.pack.id} | active=${result.activeRuleCount}`
        : `${PLUGIN_DISPLAY_NAME} Rule Toggle Failed | code=${result.errorCode}`;
      const response = {
        content: [{ type: "text" as const, text: summaryText }],
        structuredContent: toStructuredRecord(result),
      };
      fitRulesPayloadUnderBudget(response, MCP_TOOL_NAMES.TOGGLE_RULE, MAX_RULES_PAYLOAD_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.DELETE_RULE,
    {
      title: "Delete Hygiene Rule or Pack",
      description:
        "App-only tool deleting a custom rule pack or single rule within a pack and recompiling active-rules.json.",
      inputSchema: deleteRuleInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.deleteRule({
        packId: args.packId,
        ruleId: args.ruleId,
      });
      const summaryText = result.ok
        ? `${PLUGIN_DISPLAY_NAME} Rule Deleted | pack=${result.deletedPackId} | deletedPack=${String(result.deletedPack)} | active=${result.activeRuleCount}`
        : `${PLUGIN_DISPLAY_NAME} Rule Delete Failed | code=${result.errorCode}`;
      const response = {
        content: [{ type: "text" as const, text: summaryText }],
        structuredContent: toStructuredRecord(result),
      };
      fitRulesPayloadUnderBudget(response, MCP_TOOL_NAMES.DELETE_RULE, MAX_RULES_PAYLOAD_BYTES);
      return response;
    },
  );

  registerUiOnlyTool(
    server,
    MCP_TOOL_NAMES.TEST_RULES,
    {
      title: "Dry-Run Hygiene Rules Tester",
      description:
        "App-only zero-side-effect simulator evaluating a command against built-in rules, persisted custom packs (including hints), and an optional unsaved draft rule.",
      inputSchema: testRulesInputSchema,
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      const result = await resolvedTelemetryService.testRules({
        command: args.command,
        strictMode: args.strictMode,
        draftRule: args.draftRule,
      });
      const summaryText = result.ok
        ? `${PLUGIN_DISPLAY_NAME} Dry-Run | decision=${result.decision} | rule=${result.matchedRuleId ?? "none"} | hints=${result.hintMatches.length}`
        : `${PLUGIN_DISPLAY_NAME} Dry-Run Rejected | issues=${result.issues.length}`;
      const response = {
        content: [{ type: "text" as const, text: summaryText }],
        structuredContent: toStructuredRecord(result),
      };
      fitRulesPayloadUnderBudget(response, MCP_TOOL_NAMES.TEST_RULES, MAX_RULES_PAYLOAD_BYTES);
      return response;
    },
  );

  const previousOnInitialized = server.server.oninitialized;
  server.server.oninitialized = () => {
    previousOnInitialized?.();
    if (!isUiCapableClient(server)) {
      let changed = false;
      for (const tool of uiDependentTools) {
        if (tool.enabled) {
          tool.enabled = false;
          changed = true;
        }
      }
      if (changed && server.isConnected()) {
        try {
          void Promise.resolve(server.server.sendToolListChanged()).catch((error: unknown) => {
            safeLogStderr("Failed to send tools/list_changed notification", String(error));
          });
        } catch (error: unknown) {
          safeLogStderr("Failed to send tools/list_changed notification", String(error));
        }
      }
    }
  };
}
