import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  APP_RESOURCE_URI,
  type EntrypointToolResult,
  HEALTH_FILTER_KEYS,
  LOG_TAIL_DEFAULT_CHUNK_BYTES,
  LOG_TAIL_MAX_CHUNK_BYTES,
  type LogTailResponse,
  MAX_LOG_TAIL_RESPONSE_BYTES,
  MAX_MODEL_DIAGNOSTICS_BYTES,
  MCP_TOOL_NAMES,
  normalizeHealthFilterKey,
  type PingLaneResult,
  PLUGIN_DISPLAY_NAME,
  type RescueKillTreeResult,
  SURFACE_SUBTITLES,
  type SurfaceType,
  type TelemetrySnapshot,
  type UiPrefs,
  type UiPrefsPatch,
} from "../../shared/index";
import { UiPrefsValidationFailure } from "../bridge/state-bridge";
import type { ServerRuntimeConfig } from "../cli";
import { buildHostDiagnosticsReport } from "../diagnostics/host-diagnostics";
import { TelemetryService } from "../telemetry/telemetry-service";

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

function toStructuredRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

function extractMetaConversationId(extra: unknown): string | undefined {
  if (typeof extra !== "object" || extra === null) {
    return undefined;
  }
  const meta = (extra as { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) {
    return undefined;
  }
  const record = meta as Record<string, unknown>;
  for (const key of ["conversationId", "conversation_id"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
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
): Promise<{
  content: [{ type: "text"; text: string }];
  structuredContent: Record<string, unknown>;
}> {
  const diagnostics = await buildHostDiagnosticsReport({
    surface,
    dataDir: config.dataDir,
    env: config.env,
  });

  const payload: EntrypointToolResult = {
    surface,
    surfaceSubtitle: SURFACE_SUBTITLES[surface],
    diagnostics,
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

/**
 * Registers all 4 model-visible tools (`aux_pane`, `global`, `inline`, and read-only `vitals_get_diagnostics`)
 * and 10 app-only diagnostics, scheduling, telemetry, log tail, retry, preferences, rescue, and escalation tools
 * (14 tools total) on the MCP server.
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
  registerAppTool(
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
    async () => createEntrypointPayload("aux_pane", config, MCP_TOOL_NAMES.OPEN_SESSION),
  );

  registerAppTool(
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
    async () => createEntrypointPayload("global", config, MCP_TOOL_NAMES.OPEN_GLOBAL),
  );

  registerAppTool(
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
    async () => createEntrypointPayload("inline", config, MCP_TOOL_NAMES.SHOW_SNAPSHOT),
  );

  registerAppTool(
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
      });

      assertPayloadUnderBudget(report, MCP_TOOL_NAMES.GET_HOST_DIAGNOSTICS);

      return {
        content: [{ type: "text", text: JSON.stringify(report) }],
        structuredContent: toStructuredRecord(report),
      };
    },
  );

  registerAppTool(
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

  registerAppTool(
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
      const conversationId = args?.conversationId?.trim() || extractMetaConversationId(extra);
      const snapshot = await resolvedTelemetryService.getSnapshot({
        surface: args?.surface,
        conversationId,
        forceProbeLs: args?.forceProbeLs,
      });

      const response = {
        content: [{ type: "text" as const, text: formatTelemetryText(snapshot) }],
        structuredContent: toStructuredRecord(snapshot),
      };
      assertPayloadUnderBudget(response, MCP_TOOL_NAMES.LIST_TASKS, MAX_TELEMETRY_SNAPSHOT_BYTES);
      return response;
    },
  );

  registerAppTool(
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

  registerAppTool(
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

      const response = {
        content: [{ type: "text" as const, text: formatTelemetryText(snapshot) }],
        structuredContent: toStructuredRecord(snapshot),
      };
      assertPayloadUnderBudget(
        response,
        MCP_TOOL_NAMES.RETRY_CONVERSATION,
        MAX_TELEMETRY_SNAPSHOT_BYTES,
      );
      return response;
    },
  );

  registerAppTool(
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

  registerAppTool(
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
      const envelope = await resolvedTelemetryService.getModelDiagnostics(
        args,
        extractMetaConversationId(extra),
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

  registerAppTool(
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

  registerAppTool(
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

  registerAppTool(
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
}
