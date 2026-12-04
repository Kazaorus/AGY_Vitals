import { redactLogForCopy } from "../shared/redaction";
import type { HealthUnreadAlert } from "../shared/types";
import {
  isAlertEligibleForRender,
  readAlertStateSync,
  readHealthSnapUnreadAlertsSync,
  recordRenderedAlertsSync,
  sanitizeAlertSummary,
} from "./alert-state";
import { trimNonEmpty } from "./hook-utils";

export interface InvocationAlertRenderResult {
  stdoutObj: Record<string, unknown>;
  renderedCount: number;
  focusedCount: number;
  otherSessionCount: number;
}

const MAX_FOCUSED_ALERTS = 4;

const EMPTY_RENDER_RESULT: InvocationAlertRenderResult = {
  stdoutObj: {},
  renderedCount: 0,
  focusedCount: 0,
  otherSessionCount: 0,
};

const ALERT_BADGE_MAP: Record<string, string> = {
  SUSPECTED_DEADLOCK: "DEADLOCK",
  ZOMBIE_STALE: "ZOMBIE",
  NEEDS_APPROVAL: "APPROVAL",
};

function formatOtherSessionsSummary(otherSessions: readonly HealthUnreadAlert[]): string {
  const uniqueOtherSessions = new Set(otherSessions.map((a) => a.conversationId)).size;
  return `+ ${otherSessions.length} alert(s) in ${uniqueOtherSessions} other session(s) — open AGY Vitals Global view.`;
}

function formatFocusedAlertLine(alert: HealthUnreadAlert, currentConvId?: string): string {
  const badge = ALERT_BADGE_MAP[alert.healthState] ?? "WAKEUP";
  const isSubagent =
    currentConvId !== undefined &&
    alert.parentConversationId === currentConvId &&
    alert.conversationId !== currentConvId;
  const subagentTag = isSubagent ? " `(subagent)`" : "";
  const causeTag = alert.rootCause ? ` (${alert.rootCause})` : "";
  const portsTag =
    Array.isArray(alert.listeningPorts) && alert.listeningPorts.length > 0
      ? ` [ports: ${alert.listeningPorts.slice(0, 3).join(",")}]`
      : "";
  const sanitizedSummary = sanitizeAlertSummary(alert.summary, 140);
  const summaryPart = sanitizedSummary.length > 0 ? ` — ${sanitizedSummary}` : "";

  return `- **[${badge}]**${subagentTag} \`${alert.taskKey}\`${causeTag}${portsTag}${summaryPart}`;
}

/**
 * Renders zero-token `metadata.user_markdown` alerts (`systemMessage: ""`) for `PreInvocation`
 * and `PostInvocation` with 5-minute cooldown, deterioration bypass, and cross-session isolation.
 */
export function renderInvocationZeroTokenAlerts(
  payload: Record<string, unknown> | null,
  hookEventName: "PreInvocation" | "PostInvocation",
  pluginDataDir: string,
  nowMs = Date.now(),
): InvocationAlertRenderResult {
  try {
    const alerts = readHealthSnapUnreadAlertsSync(pluginDataDir);
    if (alerts.length === 0) {
      return EMPTY_RENDER_RESULT;
    }

    const state = readAlertStateSync(pluginDataDir);
    const eligible = alerts.filter((alert) =>
      isAlertEligibleForRender(alert, state, nowMs, hookEventName),
    );
    if (eligible.length === 0) {
      return EMPTY_RENDER_RESULT;
    }

    const currentConvId = trimNonEmpty(payload?.conversationId ?? payload?.conversation_id);
    const focused: HealthUnreadAlert[] = [];
    const otherSessions: HealthUnreadAlert[] = [];

    for (const alert of eligible) {
      if (
        !currentConvId ||
        alert.conversationId === currentConvId ||
        alert.parentConversationId === currentConvId
      ) {
        focused.push(alert);
      } else {
        otherSessions.push(alert);
      }
    }

    let rawMarkdown: string;

    if (focused.length === 0) {
      rawMarkdown = `> **AGY Vitals**: ${formatOtherSessionsSummary(otherSessions)}`;
    } else {
      const lines: string[] = ["> **AGY Vitals**"];
      for (const alert of focused.slice(0, MAX_FOCUSED_ALERTS)) {
        lines.push(formatFocusedAlertLine(alert, currentConvId));
      }
      if (focused.length > MAX_FOCUSED_ALERTS) {
        lines.push(
          `- + ${focused.length - MAX_FOCUSED_ALERTS} more in this session — open AGY Vitals Session view.`,
        );
      }
      if (otherSessions.length > 0) {
        lines.push(`- ${formatOtherSessionsSummary(otherSessions)}`);
      }
      rawMarkdown = lines.join("\n");
    }

    const markdown = redactLogForCopy(rawMarkdown);
    recordRenderedAlertsSync(pluginDataDir, state, eligible, nowMs);

    return {
      stdoutObj: {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: "",
              metadata: {
                user_markdown: markdown,
              },
            },
          },
        ],
        terminationBehavior: "",
      },
      renderedCount: eligible.length,
      focusedCount: focused.length,
      otherSessionCount: otherSessions.length,
    };
  } catch {
    return EMPTY_RENDER_RESULT;
  }
}
