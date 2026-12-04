import { AlertTriangle, Copy, RotateCcw, Send, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  AUTO_ESCALATE_COUNTDOWN_SECONDS,
  type EscalationCandidate,
  type EscalationSnapshotState,
  type SessionEscalationSummary,
  type SurfaceType,
} from "../../shared";
import { useI18n } from "../i18n/I18nProvider";

export interface AutoEscalateBannerProps {
  surface: SurfaceType;
  escalation: EscalationSnapshotState | undefined;
  canSendMessage: boolean;
  activeRootSessionId?: string;
  onSendEscalation: (candidate: EscalationCandidate) => Promise<void> | void;
  onCancelEscalation: (candidate: EscalationCandidate) => Promise<void> | void;
  onCopyWakeupPrompt: (candidate: EscalationCandidate) => Promise<void> | void;
  onResetCircuitBreaker: (conversationId?: string) => Promise<void> | void;
  busy?: boolean;
}

function findTrippedSession(
  escalation: EscalationSnapshotState | undefined,
  activeRootSessionId: string | undefined,
): SessionEscalationSummary | null {
  if (!escalation || escalation.maxPerSession <= 0) {
    return null;
  }
  if (activeRootSessionId) {
    const active = escalation.sessions[activeRootSessionId];
    if (active?.circuitBreakerTripped) {
      return active;
    }
  }
  for (const summary of Object.values(escalation.sessions)) {
    if (summary.circuitBreakerTripped) {
      return summary;
    }
  }
  return null;
}

/**
 * Workspace-top Auto-Escalate controller banner supporting 3 modes (D-13..D-16):
 * 1. aux_pane active 5s cancelable countdown (keyed ONLY on stable scalar taskId::incidentFingerprint)
 * 2. global degraded notice with Copy Wakeup Prompt
 * 3. Circuit breaker reached banner with Reset Circuit Breaker action
 */
export function AutoEscalateBanner({
  surface,
  escalation,
  canSendMessage,
  activeRootSessionId,
  onSendEscalation,
  onCancelEscalation,
  onCopyWakeupPrompt,
  onResetCircuitBreaker,
  busy = false,
}: AutoEscalateBannerProps) {
  const { t } = useI18n();
  const isInline = surface === "inline";
  const enabled = escalation?.enabled === true;
  const readyCandidates = enabled ? (escalation?.readyCandidates ?? []) : [];
  const activeCandidate = !isInline && readyCandidates.length > 0 ? readyCandidates[0] : undefined;

  const countdownKey =
    activeCandidate && canSendMessage
      ? `${activeCandidate.taskId}::${activeCandidate.incidentFingerprint}`
      : null;

  const globalNoticeKey =
    activeCandidate && !canSendMessage
      ? `${activeCandidate.taskId}::${activeCandidate.incidentFingerprint}`
      : null;

  const configuredCountdownSeconds = Math.max(
    1,
    Math.floor(escalation?.countdownSeconds ?? AUTO_ESCALATE_COUNTDOWN_SECONDS),
  );

  const [secondsLeft, setSecondsLeft] = useState<number>(configuredCountdownSeconds);
  const [dismissedGlobalKey, setDismissedGlobalKey] = useState<string | null>(null);

  const activeCandidateRef = useRef<EscalationCandidate | undefined>(activeCandidate);
  activeCandidateRef.current = activeCandidate;

  const onSendEscalationRef = useRef(onSendEscalation);
  onSendEscalationRef.current = onSendEscalation;

  const configuredSecondsRef = useRef(configuredCountdownSeconds);
  configuredSecondsRef.current = configuredCountdownSeconds;

  const resolvedCountdownKeyRef = useRef<string | null>(null);

  // CRITICAL: Depend ONLY on the stable scalar countdownKey so 2.5s telemetry polls never reset the timer.
  useEffect(() => {
    if (!countdownKey) {
      setSecondsLeft(0);
      return;
    }

    const startSeconds = Math.max(1, configuredSecondsRef.current);
    setSecondsLeft(startSeconds);
    resolvedCountdownKeyRef.current = null;

    const timerId = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          clearInterval(timerId);
          if (resolvedCountdownKeyRef.current !== countdownKey) {
            resolvedCountdownKeyRef.current = countdownKey;
            const candidate = activeCandidateRef.current;
            if (candidate) {
              void onSendEscalationRef.current(candidate);
            }
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      clearInterval(timerId);
    };
  }, [countdownKey]);

  if (isInline || !escalation) {
    return null;
  }

  const trippedSession = findTrippedSession(escalation, activeRootSessionId);
  const showActiveCountdown = Boolean(countdownKey && activeCandidate);
  const showGlobalDegraded =
    Boolean(globalNoticeKey && activeCandidate) && dismissedGlobalKey !== globalNoticeKey;
  const showCircuitBreaker = trippedSession !== null;

  if (!showActiveCountdown && !showGlobalDegraded && !showCircuitBreaker) {
    return null;
  }

  const candidateSessionSummary = activeCandidate
    ? escalation.sessions[activeCandidate.rootSessionId]
    : undefined;
  const sessionUsed = candidateSessionSummary?.escalationCount ?? 0;
  const sessionMaxLabel = escalation.maxPerSession > 0 ? String(escalation.maxPerSession) : "∞";

  const handleCancelClick = () => {
    if (!activeCandidate || !countdownKey) {
      return;
    }
    resolvedCountdownKeyRef.current = countdownKey;
    void onCancelEscalation(activeCandidate);
  };

  const handleSendNowClick = () => {
    if (!activeCandidate || !countdownKey) {
      return;
    }
    if (resolvedCountdownKeyRef.current === countdownKey) {
      return;
    }
    resolvedCountdownKeyRef.current = countdownKey;
    void onSendEscalation(activeCandidate);
  };

  return (
    <div data-testid="auto-escalate-banner" className="flex w-full min-w-0 flex-col gap-2">
      {showActiveCountdown && activeCandidate ? (
        <section
          role="status"
          aria-live="polite"
          aria-label={t("escalate.countdown.ariaLabel")}
          data-testid="auto-escalate-countdown"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-warn-border border-l-[3px] border-l-status-warn bg-status-warn-bg px-4 py-2"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Zap size={16} className="mt-1 shrink-0 text-status-warn" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="text-sm font-semibold text-fg-1">
                {t("escalate.countdown.message", {
                  taskKey: activeCandidate.taskKey,
                  healthState: activeCandidate.healthState,
                  seconds: secondsLeft,
                })}
              </p>
              <span className="font-mono text-xs font-semibold text-fg-2">
                {t("escalate.countdown.sessionQuota", {
                  used: sessionUsed,
                  max: sessionMaxLabel,
                })}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleCancelClick}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              {t("escalate.countdown.cancel")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleSendNowClick}
              className="inline-flex h-8 items-center gap-2 rounded bg-accent px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              <Send size={16} aria-hidden="true" />
              <span>{t("escalate.countdown.sendNow")}</span>
            </button>
          </div>
        </section>
      ) : null}

      {showGlobalDegraded && activeCandidate ? (
        <section
          role="status"
          aria-live="polite"
          aria-label={
            surface === "global"
              ? t("escalate.degraded.globalAriaLabel")
              : t("escalate.degraded.safeCopyAriaLabel")
          }
          data-testid={
            surface === "global" ? "auto-escalate-global-notice" : "auto-escalate-unverified-notice"
          }
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-info-border border-l-[3px] border-l-status-info bg-status-info-bg px-4 py-2"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Zap size={16} className="mt-1 shrink-0 text-status-info" aria-hidden="true" />
            <p className="min-w-0 text-sm font-semibold text-fg-1">
              {surface === "global"
                ? t("escalate.degraded.globalMessage", { count: readyCandidates.length })
                : t("escalate.degraded.unverifiedMessage", { count: readyCandidates.length })}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void onCopyWakeupPrompt(activeCandidate);
              }}
              className="inline-flex h-8 items-center gap-2 rounded bg-accent px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90"
            >
              <Copy size={16} aria-hidden="true" />
              <span>{t("action.copyWakeupPrompt")}</span>
            </button>
            <button
              type="button"
              onClick={() => setDismissedGlobalKey(globalNoticeKey)}
              className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
            >
              {t("workspace.notice.dismiss")}
            </button>
          </div>
        </section>
      ) : null}

      {showCircuitBreaker && trippedSession ? (
        <section
          role="status"
          aria-live="polite"
          aria-label={t("escalate.breaker.ariaLabel")}
          data-testid="auto-escalate-circuit-breaker"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-warn-border border-l-[3px] border-l-status-warn bg-status-warn-bg px-4 py-2"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle size={16} className="shrink-0 text-status-warn" aria-hidden="true" />
            <p className="min-w-0 text-sm font-semibold text-fg-1">
              {t("escalate.breaker.message", {
                used: trippedSession.escalationCount,
                max: trippedSession.maxPerSession,
              })}
            </p>
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void onResetCircuitBreaker(trippedSession.rootSessionId);
            }}
            className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span>{t("escalate.breaker.reset")}</span>
          </button>
        </section>
      ) : null}
    </div>
  );
}
