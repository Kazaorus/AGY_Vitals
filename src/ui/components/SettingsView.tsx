import { AlertTriangle, Check, RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  CONTEXT_ATTACH_GRANULARITIES,
  type ContextAttachGranularity,
  DEFAULT_UI_PREFS,
  type EscalationSnapshotState,
  type HealthFilterKey,
  normalizeUiPrefs,
  type SessionEscalationSummary,
  type SurfaceType,
  UI_PREFS_LIMITS,
  UI_PREFS_PRESETS,
  type UiPrefs,
  type UiPrefsPatch,
  type UiPrefsValidationError,
  type UiPrefsValidationErrorCode,
  type UiPrefsValidationResult,
  validateUiPrefsPatch,
} from "../../shared";
import {
  type I18nTranslator,
  listRegisteredLocaleOptions,
  resolveEffectiveLocale,
} from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface SettingsViewProps {
  surface: SurfaceType;
  prefs: UiPrefs | null;
  hostLocale?: string;
  loading: boolean;
  saving: boolean;
  loadError: string | null;
  saveError: string | null;
  onBackToTasks: () => void;
  onReloadPrefs: () => void;
  onUpdatePrefs: (patch: UiPrefsPatch) => Promise<boolean>;
  onResetPrefs: () => Promise<boolean>;
  escalationState?: EscalationSnapshotState;
  activeConversationId?: string;
  onResetEscalation?: (conversationId?: string) => Promise<boolean>;
}

const HEALTH_FILTER_VALUES: readonly HealthFilterKey[] = [
  "all",
  "alerts",
  "ACTIVE",
  "SILENT_COMPUTING",
  "NEEDS_APPROVAL",
  "SUSPECTED_DEADLOCK",
  "ZOMBIE_STALE",
  "terminal",
];

/**
 * Maps a structured UiPrefsValidationErrorCode to the active localized validation message.
 */
export function formatValidationErrorCode(
  code: UiPrefsValidationErrorCode,
  t: I18nTranslator,
): string {
  return t(`settings.validation.${code}`);
}

function findValidationError(
  validation: UiPrefsValidationResult | null,
  field: UiPrefsValidationError["field"],
): UiPrefsValidationError | undefined {
  if (!validation || validation.ok) {
    return undefined;
  }
  return validation.errors.find((err) => err.field === field);
}

type FailedAction = { kind: "update"; patch: UiPrefsPatch } | { kind: "reset" };

function parseSecondsDraftToMs(draft: string): number {
  const trimmed = draft.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  return Number(trimmed) * 1000;
}

function parseNonNegativeIntDraft(draft: string): number {
  const trimmed = draft.trim();
  if (!/^\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  return Number(trimmed);
}

function resolveCircuitBreakerSession(
  escalationState: EscalationSnapshotState | undefined,
  activeConversationId: string | undefined,
): SessionEscalationSummary | null {
  if (!escalationState) {
    return null;
  }
  if (activeConversationId && escalationState.sessions[activeConversationId]) {
    return escalationState.sessions[activeConversationId];
  }
  const allSessions = Object.values(escalationState.sessions);
  const tripped = allSessions.find((session) => session.circuitBreakerTripped);
  if (tripped) {
    return tripped;
  }
  return allSessions[0] ?? null;
}

interface SwitchRowProps {
  label: string;
  description?: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}

function SwitchRow({ label, description, checked, disabled, onToggle }: SwitchRowProps) {
  const labelId = useId();
  const descId = useId();

  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span id={labelId} className="text-sm font-semibold text-fg-1">
          {label}
        </span>
        {description ? (
          <p id={descId} className="text-sm font-normal text-fg-2">
            {description}
          </p>
        ) : null}
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={description ? descId : undefined}
        disabled={disabled}
        onClick={onToggle}
        className={`relative inline-flex h-6 w-10 shrink-0 items-center rounded-full p-1 transition-colors disabled:opacity-50 ${
          checked ? "bg-accent" : "border border-line-2 bg-surface-3"
        }`}
      >
        <span
          aria-hidden="true"
          className={`inline-block h-4 w-4 rounded-full transition-transform ${
            checked ? "translate-x-4 bg-fg-inverse" : "translate-x-0 bg-fg-1"
          }`}
        />
      </button>
    </div>
  );
}

/**
 * 4-group persistent preferences view backed by ui-prefs.json (via vitals_get_prefs / vitals_update_prefs).
 * Implements optimistic saves with automatic rollback error banners, real-time range and cross-field
 * threshold validation, preset capsules, and inline Reset to Defaults confirmation.
 */
export function SettingsView({
  surface,
  prefs,
  hostLocale,
  loading,
  saving,
  loadError,
  saveError,
  onBackToTasks,
  onReloadPrefs,
  onUpdatePrefs,
  onResetPrefs,
  escalationState,
  activeConversationId,
  onResetEscalation,
}: SettingsViewProps) {
  const { t, hostLocale: contextHostLocale } = useI18n();
  const effectiveHostLocale = hostLocale ?? contextHostLocale;
  const effectivePrefs = useMemo(() => normalizeUiPrefs(prefs ?? { ...DEFAULT_UI_PREFS }), [prefs]);

  const savedSilenceSec = Math.round(effectivePrefs.silenceThresholdMs / 1000);
  const savedDeadlockSec = Math.round(effectivePrefs.deadlockConfirmMs / 1000);
  const savedTaskCooldownMin = Math.round(
    (effectivePrefs.autoEscalateTaskCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateTaskCooldownMs) /
      60_000,
  );
  const savedSessionCooldownMin = Math.round(
    (effectivePrefs.autoEscalateSessionCooldownMs ??
      DEFAULT_UI_PREFS.autoEscalateSessionCooldownMs) / 60_000,
  );
  const savedMaxPerSession =
    effectivePrefs.autoEscalateMaxPerSession ?? DEFAULT_UI_PREFS.autoEscalateMaxPerSession;

  const [silenceSecondsDraft, setSilenceSecondsDraft] = useState<string>(() =>
    String(savedSilenceSec),
  );
  const [deadlockSecondsDraft, setDeadlockSecondsDraft] = useState<string>(() =>
    String(savedDeadlockSec),
  );
  const [taskCooldownMinDraft, setTaskCooldownMinDraft] = useState<string>(() =>
    String(savedTaskCooldownMin),
  );
  const [sessionCooldownMinDraft, setSessionCooldownMinDraft] = useState<string>(() =>
    String(savedSessionCooldownMin),
  );
  const [maxPerSessionDraft, setMaxPerSessionDraft] = useState<string>(() =>
    String(savedMaxPerSession),
  );
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resettingBreaker, setResettingBreaker] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  const lastFailedActionRef = useRef<FailedAction | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const committingThresholdRef = useRef(false);
  const committingEscalationRef = useRef(false);

  const silenceInputId = useId();
  const silenceErrorId = useId();
  const deadlockInputId = useId();
  const deadlockErrorId = useId();
  const healthFilterSelectId = useId();
  const taskCooldownInputId = useId();
  const taskCooldownErrorId = useId();
  const sessionCooldownInputId = useId();
  const sessionCooldownErrorId = useId();
  const maxPerSessionInputId = useId();
  const maxPerSessionErrorId = useId();
  const localeErrorId = useId();
  const granularityErrorId = useId();

  useEffect(() => {
    setSilenceSecondsDraft(String(savedSilenceSec));
    setDeadlockSecondsDraft(String(savedDeadlockSec));
  }, [savedSilenceSec, savedDeadlockSec]);

  useEffect(() => {
    setTaskCooldownMinDraft(String(savedTaskCooldownMin));
    setSessionCooldownMinDraft(String(savedSessionCooldownMin));
    setMaxPerSessionDraft(String(savedMaxPerSession));
  }, [savedTaskCooldownMin, savedSessionCooldownMin, savedMaxPerSession]);

  useEffect(() => {
    if (saveError) {
      setSilenceSecondsDraft(String(savedSilenceSec));
      setDeadlockSecondsDraft(String(savedDeadlockSec));
      setTaskCooldownMinDraft(String(savedTaskCooldownMin));
      setSessionCooldownMinDraft(String(savedSessionCooldownMin));
      setMaxPerSessionDraft(String(savedMaxPerSession));
    }
  }, [
    saveError,
    savedSilenceSec,
    savedDeadlockSec,
    savedTaskCooldownMin,
    savedSessionCooldownMin,
    savedMaxPerSession,
  ]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const triggerSavedFeedback = useCallback(() => {
    setJustSaved(true);
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = setTimeout(() => {
      setJustSaved(false);
      savedTimerRef.current = null;
    }, 2000);
  }, []);

  const runUpdate = useCallback(
    async (patch: UiPrefsPatch): Promise<boolean> => {
      lastFailedActionRef.current = { kind: "update", patch };
      const ok = await onUpdatePrefs(patch);
      if (ok) {
        lastFailedActionRef.current = null;
        triggerSavedFeedback();
      }
      return ok;
    },
    [onUpdatePrefs, triggerSavedFeedback],
  );

  const runReset = useCallback(async (): Promise<boolean> => {
    lastFailedActionRef.current = { kind: "reset" };
    const ok = await onResetPrefs();
    if (ok) {
      lastFailedActionRef.current = null;
      setConfirmingReset(false);
      triggerSavedFeedback();
    }
    return ok;
  }, [onResetPrefs, triggerSavedFeedback]);

  const handleRetrySave = async () => {
    const failed = lastFailedActionRef.current;
    if (!failed) {
      onReloadPrefs();
      return;
    }
    if (failed.kind === "reset") {
      await runReset();
      return;
    }
    await runUpdate(failed.patch);
  };

  const parsedSilenceMs = parseSecondsDraftToMs(silenceSecondsDraft);
  const parsedDeadlockMs = parseSecondsDraftToMs(deadlockSecondsDraft);

  const thresholdValidation = useMemo(
    () =>
      validateUiPrefsPatch(effectivePrefs, {
        silenceThresholdMs: parsedSilenceMs,
        deadlockConfirmMs: parsedDeadlockMs,
      }),
    [effectivePrefs, parsedSilenceMs, parsedDeadlockMs],
  );

  const silenceError = findValidationError(thresholdValidation, "silenceThresholdMs");

  const deadlockError = findValidationError(thresholdValidation, "deadlockConfirmMs");

  const localeValidation = useMemo(
    () =>
      prefs?.locale !== undefined
        ? validateUiPrefsPatch(effectivePrefs, { locale: prefs.locale })
        : null,
    [effectivePrefs, prefs?.locale],
  );
  const localeError = findValidationError(localeValidation, "locale");

  const granularityValidation = useMemo(
    () =>
      prefs?.contextAttachGranularity !== undefined
        ? validateUiPrefsPatch(effectivePrefs, {
            contextAttachGranularity: prefs.contextAttachGranularity,
          })
        : null,
    [effectivePrefs, prefs?.contextAttachGranularity],
  );
  const granularityError = findValidationError(granularityValidation, "contextAttachGranularity");

  const isThresholdDirty =
    parsedSilenceMs !== effectivePrefs.silenceThresholdMs ||
    parsedDeadlockMs !== effectivePrefs.deadlockConfirmMs;

  const commitThresholds = async (override?: {
    silenceMs?: number;
    deadlockMs?: number;
  }): Promise<void> => {
    if (saving || committingThresholdRef.current) {
      return;
    }
    const nextSilenceMs = override?.silenceMs ?? parsedSilenceMs;
    const nextDeadlockMs = override?.deadlockMs ?? parsedDeadlockMs;

    const validation = validateUiPrefsPatch(effectivePrefs, {
      silenceThresholdMs: nextSilenceMs,
      deadlockConfirmMs: nextDeadlockMs,
    });
    if (!validation.ok) {
      return;
    }

    const patch: UiPrefsPatch = {};
    if (nextSilenceMs !== effectivePrefs.silenceThresholdMs) {
      patch.silenceThresholdMs = nextSilenceMs;
    }
    if (nextDeadlockMs !== effectivePrefs.deadlockConfirmMs) {
      patch.deadlockConfirmMs = nextDeadlockMs;
    }
    if (Object.keys(patch).length === 0) {
      return;
    }

    committingThresholdRef.current = true;
    try {
      const ok = await runUpdate(patch);
      if (!ok) {
        setSilenceSecondsDraft(String(savedSilenceSec));
        setDeadlockSecondsDraft(String(savedDeadlockSec));
      }
    } finally {
      committingThresholdRef.current = false;
    }
  };

  const handleSilencePresetClick = (seconds: number) => {
    if (saving) {
      return;
    }
    const nextSilenceMs = seconds * 1000;
    setSilenceSecondsDraft(String(seconds));

    const currentDeadlockMs = Number.isInteger(parsedDeadlockMs)
      ? parsedDeadlockMs
      : effectivePrefs.deadlockConfirmMs;
    const validation = validateUiPrefsPatch(effectivePrefs, {
      silenceThresholdMs: nextSilenceMs,
      deadlockConfirmMs: currentDeadlockMs,
    });
    if (!validation.ok) {
      return;
    }
    void commitThresholds({ silenceMs: nextSilenceMs, deadlockMs: currentDeadlockMs });
  };

  const handleDeadlockPresetClick = (seconds: number) => {
    if (saving) {
      return;
    }
    const nextDeadlockMs = seconds * 1000;
    setDeadlockSecondsDraft(String(seconds));

    const currentSilenceMs = Number.isInteger(parsedSilenceMs)
      ? parsedSilenceMs
      : effectivePrefs.silenceThresholdMs;
    const validation = validateUiPrefsPatch(effectivePrefs, {
      silenceThresholdMs: currentSilenceMs,
      deadlockConfirmMs: nextDeadlockMs,
    });
    if (!validation.ok) {
      return;
    }
    void commitThresholds({ silenceMs: currentSilenceMs, deadlockMs: nextDeadlockMs });
  };

  const cooldownMinMinutes = Math.round(UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MIN_MS / 60_000);
  const cooldownMaxMinutes = Math.round(UI_PREFS_LIMITS.AUTO_ESCALATE_COOLDOWN_MAX_MS / 60_000);

  const parsedTaskCooldownMin = parseNonNegativeIntDraft(taskCooldownMinDraft);
  const parsedSessionCooldownMin = parseNonNegativeIntDraft(sessionCooldownMinDraft);
  const parsedMaxPerSession = parseNonNegativeIntDraft(maxPerSessionDraft);

  const taskCooldownError =
    !Number.isInteger(parsedTaskCooldownMin) ||
    parsedTaskCooldownMin < cooldownMinMinutes ||
    parsedTaskCooldownMin > cooldownMaxMinutes
      ? t("settings.escalate.taskCooldownError")
      : undefined;

  const sessionCooldownError =
    !Number.isInteger(parsedSessionCooldownMin) ||
    parsedSessionCooldownMin < cooldownMinMinutes ||
    parsedSessionCooldownMin > cooldownMaxMinutes
      ? t("settings.escalate.sessionCooldownError")
      : undefined;

  const maxPerSessionError =
    !Number.isInteger(parsedMaxPerSession) ||
    parsedMaxPerSession < UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MIN ||
    parsedMaxPerSession > UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MAX
      ? t("settings.escalate.maxPerSessionError")
      : undefined;

  const isEscalationValid =
    taskCooldownError === undefined &&
    sessionCooldownError === undefined &&
    maxPerSessionError === undefined;

  const nextTaskCooldownMs = parsedTaskCooldownMin * 60_000;
  const nextSessionCooldownMs = parsedSessionCooldownMin * 60_000;
  const savedTaskCooldownMs =
    effectivePrefs.autoEscalateTaskCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateTaskCooldownMs;
  const savedSessionCooldownMs =
    effectivePrefs.autoEscalateSessionCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateSessionCooldownMs;

  const isEscalationDirty =
    nextTaskCooldownMs !== savedTaskCooldownMs ||
    nextSessionCooldownMs !== savedSessionCooldownMs ||
    parsedMaxPerSession !== savedMaxPerSession;

  const commitEscalationRules = async (): Promise<void> => {
    if (saving || committingEscalationRef.current || !isEscalationValid || !isEscalationDirty) {
      return;
    }

    const patch: UiPrefsPatch = {};
    if (nextTaskCooldownMs !== savedTaskCooldownMs) {
      patch.autoEscalateTaskCooldownMs = nextTaskCooldownMs;
    }
    if (nextSessionCooldownMs !== savedSessionCooldownMs) {
      patch.autoEscalateSessionCooldownMs = nextSessionCooldownMs;
    }
    if (parsedMaxPerSession !== savedMaxPerSession) {
      patch.autoEscalateMaxPerSession = parsedMaxPerSession;
    }
    if (Object.keys(patch).length === 0) {
      return;
    }

    committingEscalationRef.current = true;
    try {
      const ok = await runUpdate(patch);
      if (!ok) {
        setTaskCooldownMinDraft(String(savedTaskCooldownMin));
        setSessionCooldownMinDraft(String(savedSessionCooldownMin));
        setMaxPerSessionDraft(String(savedMaxPerSession));
      }
    } finally {
      committingEscalationRef.current = false;
    }
  };

  const circuitBreakerSession = useMemo(
    () => resolveCircuitBreakerSession(escalationState, activeConversationId),
    [escalationState, activeConversationId],
  );
  const breakerUsedCount = circuitBreakerSession?.escalationCount ?? 0;
  const breakerMaxDisplay = savedMaxPerSession > 0 ? String(savedMaxPerSession) : "∞";
  const breakerTripped =
    savedMaxPerSession > 0 && circuitBreakerSession?.circuitBreakerTripped === true;

  const handleResetCircuitBreaker = async () => {
    if (!onResetEscalation || resettingBreaker) {
      return;
    }
    setResettingBreaker(true);
    try {
      const targetId = circuitBreakerSession?.rootSessionId ?? activeConversationId;
      const ok = await onResetEscalation(targetId);
      if (ok) {
        triggerSavedFeedback();
      }
    } finally {
      setResettingBreaker(false);
    }
  };

  const containerClass =
    surface === "global"
      ? "mx-auto flex w-full max-w-[720px] min-w-0 flex-col gap-4"
      : "flex w-full min-w-0 flex-col gap-4";

  const localeOptions = listRegisteredLocaleOptions();
  const currentLocalePref = effectivePrefs.locale ?? DEFAULT_UI_PREFS.locale;
  const currentGranularity: ContextAttachGranularity =
    effectivePrefs.contextAttachGranularity ?? DEFAULT_UI_PREFS.contextAttachGranularity;
  const resolvedLocaleCode = resolveEffectiveLocale(currentLocalePref, effectiveHostLocale);
  const resolvedLocaleOption = localeOptions.find(
    (option) => option.id.toLowerCase() === resolvedLocaleCode.toLowerCase(),
  );
  const resolvedLocaleDisplay = resolvedLocaleOption
    ? `${resolvedLocaleOption.nativeLabel} (${resolvedLocaleOption.id})`
    : resolvedLocaleCode;
  const trimmedHostLocale = effectiveHostLocale?.trim();
  const languageHint =
    currentLocalePref === "auto"
      ? trimmedHostLocale
        ? t("settings.language.hostHint", {
            locale: trimmedHostLocale,
            resolved: resolvedLocaleDisplay,
          })
        : t("settings.language.hostUnset")
      : trimmedHostLocale
        ? t("settings.language.explicitHint", {
            resolved: resolvedLocaleDisplay,
            hostLocale: trimmedHostLocale,
          })
        : t("settings.language.explicitHintNoHost", {
            resolved: resolvedLocaleDisplay,
          });

  const renderToolbar = () => (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <h1 className="text-lg font-semibold leading-tight text-fg-1">{t("settings.title")}</h1>
        {saving ? (
          <span
            role="status"
            aria-live="polite"
            className="inline-flex items-center gap-1 rounded border border-line-1 bg-surface-2 px-2 py-1 text-xs font-semibold leading-none text-fg-2"
          >
            {t("settings.saving")}
          </span>
        ) : justSaved ? (
          <span
            role="status"
            aria-live="polite"
            className="inline-flex items-center gap-1 rounded border border-status-ok-border bg-status-ok-bg px-2 py-1 text-xs font-semibold leading-none text-status-ok"
          >
            <Check size={12} aria-hidden="true" />
            <span>{t("settings.saved")}</span>
          </span>
        ) : null}
      </div>

      <button
        type="button"
        onClick={onBackToTasks}
        className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-2 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3"
      >
        {t("settings.backToTasks")}
      </button>
    </div>
  );

  const renderErrorBanners = () => (
    <>
      {loadError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4 text-sm font-normal text-status-err"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-1 h-4 w-4 shrink-0 text-status-err" aria-hidden="true" />
            <span className="min-w-0">{t("settings.loadErrorBanner", { error: loadError })}</span>
          </div>
          <button
            type="button"
            onClick={onReloadPrefs}
            disabled={loading || saving}
            className="inline-flex shrink-0 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
          >
            <RefreshCw size={16} aria-hidden="true" />
            <span>{t("settings.reloadPrefs")}</span>
          </button>
        </div>
      ) : null}

      {saveError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4 text-sm font-normal text-status-err"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-1 h-4 w-4 shrink-0 text-status-err" aria-hidden="true" />
            <span className="min-w-0">{t("settings.saveErrorBanner", { error: saveError })}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              void handleRetrySave();
            }}
            disabled={saving}
            className="inline-flex shrink-0 items-center gap-2 rounded border border-status-err-border bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span>{t("settings.retrySave")}</span>
          </button>
        </div>
      ) : null}
    </>
  );

  if (loading && prefs === null) {
    return (
      <div className={containerClass}>
        {renderToolbar()}
        {renderErrorBanners()}
        <section
          aria-label={t("settings.loadingLabel")}
          aria-busy="true"
          className="flex min-w-0 flex-col gap-4"
        >
          {["prefs-skel-1", "prefs-skel-2", "prefs-skel-3", "prefs-skel-4"].map((id) => (
            <div
              key={id}
              className="flex flex-col gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
            >
              <div className="h-4 w-40 animate-pulse rounded bg-surface-3" />
              <div className="h-8 w-full animate-pulse rounded bg-surface-3" />
            </div>
          ))}
        </section>
      </div>
    );
  }

  const silenceMinSec = UI_PREFS_LIMITS.SILENCE_MIN_MS / 1000;
  const silenceMaxSec = UI_PREFS_LIMITS.SILENCE_MAX_MS / 1000;
  const deadlockMinSec = UI_PREFS_LIMITS.DEADLOCK_MIN_MS / 1000;
  const deadlockMaxSec = UI_PREFS_LIMITS.DEADLOCK_MAX_MS / 1000;
  const secondsUnit = t("settings.thresholds.unitSeconds");

  return (
    <div className={containerClass}>
      {renderToolbar()}
      {renderErrorBanners()}

      {/* Language Selector */}
      <section className="flex flex-col gap-4 rounded-lg border border-line-1 bg-surface-2 p-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-sm font-semibold text-fg-1">{t("settings.language.title")}</h2>
          <p className="text-sm font-normal text-fg-2">{t("settings.language.description")}</p>
        </div>

        <fieldset
          aria-label={t("settings.language.fieldsetLabel")}
          aria-describedby={localeError ? localeErrorId : undefined}
          className="m-0 flex flex-wrap items-center gap-2 border-0 p-0"
        >
          <button
            type="button"
            disabled={saving}
            aria-pressed={currentLocalePref === "auto"}
            onClick={() => {
              if (currentLocalePref !== "auto") {
                void runUpdate({ locale: "auto" });
              }
            }}
            className={`rounded border px-3 py-1.5 text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
              currentLocalePref === "auto"
                ? "border-accent bg-surface-1 text-accent"
                : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3"
            }`}
          >
            {t("settings.language.auto")}
          </button>

          {localeOptions.map((option) => {
            const isSelected = currentLocalePref.toLowerCase() === option.id.toLowerCase();
            return (
              <button
                key={option.id}
                type="button"
                disabled={saving}
                aria-pressed={isSelected}
                onClick={() => {
                  if (!isSelected) {
                    void runUpdate({ locale: option.id });
                  }
                }}
                className={`rounded border px-3 py-1.5 text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
                  isSelected
                    ? "border-accent bg-surface-1 text-accent"
                    : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3"
                }`}
              >
                {option.nativeLabel}
              </button>
            );
          })}
        </fieldset>

        <p className="text-xs font-normal text-fg-2">{languageHint}</p>

        {localeError ? (
          <p id={localeErrorId} className="text-xs font-semibold text-status-err">
            {formatValidationErrorCode(localeError.code, t)}
          </p>
        ) : null}
      </section>

      {/* Card 1: Diagnostics Thresholds */}
      <section className="flex flex-col gap-4 rounded-lg border border-line-1 bg-surface-2 p-4">
        <h2 className="text-sm font-semibold text-fg-1">{t("settings.thresholds.title")}</h2>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={silenceInputId} className="text-sm font-semibold text-fg-1">
              {t("settings.thresholds.silenceLabel")}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={silenceInputId}
                type="number"
                min={silenceMinSec}
                max={silenceMaxSec}
                step={1}
                value={silenceSecondsDraft}
                disabled={saving}
                aria-invalid={silenceError ? "true" : undefined}
                aria-describedby={silenceError ? silenceErrorId : undefined}
                onChange={(event) => setSilenceSecondsDraft(event.target.value)}
                onBlur={() => {
                  if (thresholdValidation.ok && isThresholdDirty) {
                    void commitThresholds();
                  }
                }}
                className={`h-8 w-24 rounded border bg-surface-1 px-2 font-mono text-sm font-normal text-fg-1 ${
                  silenceError ? "border-status-err" : "border-line-1"
                }`}
              />
              <span className="text-sm font-normal text-fg-2">{secondsUnit}</span>
            </div>
          </div>

          <fieldset
            aria-label={t("settings.thresholds.silencePresetsLabel")}
            className="m-0 flex flex-wrap items-center gap-2 border-0 p-0"
          >
            {UI_PREFS_PRESETS.SILENCE_SECONDS.map((seconds) => {
              const isSelected = Number(silenceSecondsDraft.trim()) === seconds;
              return (
                <button
                  key={seconds}
                  type="button"
                  disabled={saving}
                  aria-pressed={isSelected}
                  onClick={() => handleSilencePresetClick(seconds)}
                  className={`rounded border px-2 py-1 font-mono text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
                    isSelected
                      ? "border-accent bg-surface-1 text-accent"
                      : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3"
                  }`}
                >
                  {seconds}
                  {secondsUnit}
                </button>
              );
            })}
          </fieldset>

          {silenceError ? (
            <p id={silenceErrorId} className="text-xs font-semibold text-status-err">
              {formatValidationErrorCode(silenceError.code, t)}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={deadlockInputId} className="text-sm font-semibold text-fg-1">
              {t("settings.thresholds.deadlockLabel")}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={deadlockInputId}
                type="number"
                min={deadlockMinSec}
                max={deadlockMaxSec}
                step={1}
                value={deadlockSecondsDraft}
                disabled={saving}
                aria-invalid={deadlockError ? "true" : undefined}
                aria-describedby={deadlockError ? deadlockErrorId : undefined}
                onChange={(event) => setDeadlockSecondsDraft(event.target.value)}
                onBlur={() => {
                  if (thresholdValidation.ok && isThresholdDirty) {
                    void commitThresholds();
                  }
                }}
                className={`h-8 w-24 rounded border bg-surface-1 px-2 font-mono text-sm font-normal text-fg-1 ${
                  deadlockError ? "border-status-err" : "border-line-1"
                }`}
              />
              <span className="text-sm font-normal text-fg-2">{secondsUnit}</span>
            </div>
          </div>

          <fieldset
            aria-label={t("settings.thresholds.deadlockPresetsLabel")}
            className="m-0 flex flex-wrap items-center gap-2 border-0 p-0"
          >
            {UI_PREFS_PRESETS.DEADLOCK_SECONDS.map((seconds) => {
              const isSelected = Number(deadlockSecondsDraft.trim()) === seconds;
              return (
                <button
                  key={seconds}
                  type="button"
                  disabled={saving}
                  aria-pressed={isSelected}
                  onClick={() => handleDeadlockPresetClick(seconds)}
                  className={`rounded border px-2 py-1 font-mono text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
                    isSelected
                      ? "border-accent bg-surface-1 text-accent"
                      : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3"
                  }`}
                >
                  {seconds}
                  {secondsUnit}
                </button>
              );
            })}
          </fieldset>

          {deadlockError ? (
            <p id={deadlockErrorId} className="text-xs font-semibold text-status-err">
              {formatValidationErrorCode(deadlockError.code, t)}
            </p>
          ) : null}
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={saving || !thresholdValidation.ok || !isThresholdDirty}
            onClick={() => {
              void commitThresholds();
            }}
            className="inline-flex h-8 items-center rounded bg-accent px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saving ? t("settings.thresholds.applying") : t("settings.thresholds.apply")}
          </button>
        </div>
      </section>

      {/* Card 2: View & Log Defaults */}
      <section className="flex flex-col gap-4 rounded-lg border border-line-1 bg-surface-2 p-4">
        <h2 className="text-sm font-semibold text-fg-1">{t("settings.viewDefaults.title")}</h2>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={healthFilterSelectId} className="text-sm font-semibold text-fg-1">
              {t("settings.viewDefaults.healthFilterLabel")}
            </label>
            <select
              id={healthFilterSelectId}
              value={effectivePrefs.defaultHealthFilter ?? "all"}
              disabled={saving}
              onChange={(event) => {
                void runUpdate({
                  defaultHealthFilter: event.target.value as HealthFilterKey,
                });
              }}
              className="h-8 min-w-[180px] rounded border border-line-1 bg-surface-1 px-2 text-sm font-normal text-fg-1 disabled:opacity-50"
            >
              {HEALTH_FILTER_VALUES.map((value) => (
                <option key={value} value={value}>
                  {t(`settings.viewDefaults.filter.${value}`)}
                </option>
              ))}
            </select>
          </div>
          <p className="text-xs font-semibold text-fg-2">
            {t("settings.viewDefaults.healthFilterHint")}
          </p>
        </div>

        <SwitchRow
          label={t("settings.viewDefaults.collapseTerminal")}
          checked={
            effectivePrefs.collapseTerminalDefault ?? DEFAULT_UI_PREFS.collapseTerminalDefault
          }
          disabled={saving}
          onToggle={() => {
            const current =
              effectivePrefs.collapseTerminalDefault ?? DEFAULT_UI_PREFS.collapseTerminalDefault;
            void runUpdate({ collapseTerminalDefault: !current });
          }}
        />

        <SwitchRow
          label={t("settings.viewDefaults.autoFollow")}
          checked={effectivePrefs.autoFollowDefault}
          disabled={saving}
          onToggle={() => {
            void runUpdate({ autoFollowDefault: !effectivePrefs.autoFollowDefault });
          }}
        />

        <SwitchRow
          label={t("settings.viewDefaults.wrapLines")}
          checked={effectivePrefs.wrapLinesDefault}
          disabled={saving}
          onToggle={() => {
            void runUpdate({ wrapLinesDefault: !effectivePrefs.wrapLinesDefault });
          }}
        />
      </section>

      {/* Model Context Granularity */}
      <section className="flex flex-col gap-4 rounded-lg border border-line-1 bg-surface-2 p-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-sm font-semibold text-fg-1">{t("settings.contextAttach.title")}</h2>
          <p className="text-sm font-normal text-fg-2">{t("settings.contextAttach.description")}</p>
        </div>

        <fieldset
          aria-label={t("settings.contextAttach.fieldsetLabel")}
          aria-describedby={granularityError ? granularityErrorId : undefined}
          className="m-0 flex flex-wrap items-center gap-2 border-0 p-0"
        >
          {CONTEXT_ATTACH_GRANULARITIES.map((option) => {
            const isSelected = currentGranularity === option;
            return (
              <button
                key={option}
                type="button"
                disabled={saving}
                aria-pressed={isSelected}
                onClick={() => {
                  if (!isSelected) {
                    void runUpdate({ contextAttachGranularity: option });
                  }
                }}
                className={`rounded border px-3 py-1.5 text-xs font-semibold leading-none transition-colors disabled:opacity-50 ${
                  isSelected
                    ? "border-accent bg-surface-1 text-accent"
                    : "border-line-1 bg-surface-1 text-fg-2 hover:bg-surface-3"
                }`}
              >
                {t(
                  option === "compact"
                    ? "settings.contextAttach.compact"
                    : "settings.contextAttach.withLogTail",
                )}
              </button>
            );
          })}
        </fieldset>

        <p className="text-xs font-normal text-fg-2">{t("settings.contextAttach.hint")}</p>

        {granularityError ? (
          <p id={granularityErrorId} className="text-xs font-semibold text-status-err">
            {formatValidationErrorCode(granularityError.code, t)}
          </p>
        ) : null}
      </section>

      {/* Card 3: Source-Level Governance */}
      <section className="flex flex-col gap-4 rounded-lg border border-line-1 bg-surface-2 p-4">
        <h2 className="text-sm font-semibold text-fg-1">{t("settings.governance.title")}</h2>

        <SwitchRow
          label={t("settings.governance.strictLabel")}
          description={t("settings.governance.strictDesc")}
          checked={
            effectivePrefs.governanceStrictPreToolUse ?? DEFAULT_UI_PREFS.governanceStrictPreToolUse
          }
          disabled={saving}
          onToggle={() => {
            const current =
              effectivePrefs.governanceStrictPreToolUse ??
              DEFAULT_UI_PREFS.governanceStrictPreToolUse;
            void runUpdate({ governanceStrictPreToolUse: !current });
          }}
        />
      </section>

      {/* Card 4: Auto-Escalate to Model */}
      <section className="flex flex-col gap-4 rounded-lg border border-line-1 bg-surface-2 p-4">
        <h2 className="text-sm font-semibold text-fg-1">{t("settings.escalate.title")}</h2>

        <SwitchRow
          label={t("settings.escalate.enableLabel")}
          description={t("settings.escalate.enableDesc")}
          checked={effectivePrefs.autoEscalateEnabled}
          disabled={saving}
          onToggle={() => {
            void runUpdate({ autoEscalateEnabled: !effectivePrefs.autoEscalateEnabled });
          }}
        />

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={taskCooldownInputId} className="text-sm font-semibold text-fg-1">
              {t("settings.escalate.taskCooldownLabel")}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={taskCooldownInputId}
                type="number"
                min={cooldownMinMinutes}
                max={cooldownMaxMinutes}
                step={1}
                value={taskCooldownMinDraft}
                disabled={saving}
                aria-invalid={taskCooldownError ? "true" : undefined}
                aria-describedby={taskCooldownError ? taskCooldownErrorId : undefined}
                onChange={(event) => setTaskCooldownMinDraft(event.target.value)}
                onBlur={() => {
                  if (isEscalationValid && isEscalationDirty) {
                    void commitEscalationRules();
                  }
                }}
                className={`h-8 w-24 rounded border bg-surface-1 px-2 font-mono text-sm font-normal text-fg-1 ${
                  taskCooldownError ? "border-status-err" : "border-line-1"
                }`}
              />
              <span className="text-xs font-semibold text-fg-2">
                {t("settings.escalate.noCooldownHint")}
              </span>
            </div>
          </div>
          {taskCooldownError ? (
            <p id={taskCooldownErrorId} className="text-xs font-semibold text-status-err">
              {taskCooldownError}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={sessionCooldownInputId} className="text-sm font-semibold text-fg-1">
              {t("settings.escalate.sessionCooldownLabel")}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={sessionCooldownInputId}
                type="number"
                min={cooldownMinMinutes}
                max={cooldownMaxMinutes}
                step={1}
                value={sessionCooldownMinDraft}
                disabled={saving}
                aria-invalid={sessionCooldownError ? "true" : undefined}
                aria-describedby={sessionCooldownError ? sessionCooldownErrorId : undefined}
                onChange={(event) => setSessionCooldownMinDraft(event.target.value)}
                onBlur={() => {
                  if (isEscalationValid && isEscalationDirty) {
                    void commitEscalationRules();
                  }
                }}
                className={`h-8 w-24 rounded border bg-surface-1 px-2 font-mono text-sm font-normal text-fg-1 ${
                  sessionCooldownError ? "border-status-err" : "border-line-1"
                }`}
              />
              <span className="text-xs font-semibold text-fg-2">
                {t("settings.escalate.noCooldownHint")}
              </span>
            </div>
          </div>
          {sessionCooldownError ? (
            <p id={sessionCooldownErrorId} className="text-xs font-semibold text-status-err">
              {sessionCooldownError}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={maxPerSessionInputId} className="text-sm font-semibold text-fg-1">
              {t("settings.escalate.maxPerSessionLabel")}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={maxPerSessionInputId}
                type="number"
                min={UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MIN}
                max={UI_PREFS_LIMITS.AUTO_ESCALATE_MAX_PER_SESSION_MAX}
                step={1}
                value={maxPerSessionDraft}
                disabled={saving}
                aria-invalid={maxPerSessionError ? "true" : undefined}
                aria-describedby={maxPerSessionError ? maxPerSessionErrorId : undefined}
                onChange={(event) => setMaxPerSessionDraft(event.target.value)}
                onBlur={() => {
                  if (isEscalationValid && isEscalationDirty) {
                    void commitEscalationRules();
                  }
                }}
                className={`h-8 w-24 rounded border bg-surface-1 px-2 font-mono text-sm font-normal text-fg-1 ${
                  maxPerSessionError ? "border-status-err" : "border-line-1"
                }`}
              />
              <span className="text-xs font-semibold text-fg-2">
                {t("settings.escalate.unlimitedHint")}
              </span>
            </div>
          </div>
          {maxPerSessionError ? (
            <p id={maxPerSessionErrorId} className="text-xs font-semibold text-status-err">
              {maxPerSessionError}
            </p>
          ) : null}
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={saving || !isEscalationValid || !isEscalationDirty}
            onClick={() => {
              void commitEscalationRules();
            }}
            className="inline-flex h-8 items-center rounded bg-accent px-4 text-sm font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {saving ? t("settings.escalate.applying") : t("settings.escalate.apply")}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-1 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-semibold text-fg-2">
              {t("settings.escalate.breakerStatus", {
                used: breakerUsedCount,
                max: breakerMaxDisplay,
              })}
            </span>
            {breakerTripped ? (
              <span className="rounded border border-status-warn-border bg-status-warn-bg px-2 py-1 text-xs font-semibold leading-none text-status-warn">
                {t("settings.escalate.limitReached")}
              </span>
            ) : null}
          </div>

          <button
            type="button"
            disabled={saving || resettingBreaker || !onResetEscalation}
            onClick={() => {
              void handleResetCircuitBreaker();
            }}
            className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span>{t("settings.escalate.resetBreaker")}</span>
          </button>
        </div>
      </section>

      {/* Settings Footer: Reset to Defaults with inline confirmation */}
      <footer className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-1 bg-surface-2 p-4">
        {confirmingReset ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-fg-1">
              {t("settings.reset.confirmPrompt")}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  void runReset();
                }}
                className="inline-flex h-8 items-center rounded border border-status-err-border bg-status-err-bg px-4 text-sm font-normal text-status-err transition-colors hover:bg-surface-3 disabled:opacity-50"
              >
                {t("settings.reset.confirmButton")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => setConfirmingReset(false)}
                className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
              >
                {t("settings.reset.keepButton")}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex w-full items-center justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => setConfirmingReset(true)}
              className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-4 text-sm font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              <RotateCcw size={16} aria-hidden="true" />
              <span>{t("settings.reset.triggerButton")}</span>
            </button>
          </div>
        )}
      </footer>
    </div>
  );
}
