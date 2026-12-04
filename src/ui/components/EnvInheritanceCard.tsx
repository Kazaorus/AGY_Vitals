import { AlertTriangle, RefreshCw, ShieldCheck } from "lucide-react";
import {
  type HostDiagnosticsReport,
  hashSecretPreview,
  PROBED_ENV_KEYS,
  type ProbedEnvKey,
  type RedactedEnvEntry,
  redactUserPaths,
} from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface EnvInheritanceCardProps {
  diagnostics: HostDiagnosticsReport | null;
  loading?: boolean;
  onRefresh?: () => void;
  compact?: boolean;
}

function getDisplayPreview(entry: RedactedEnvEntry, t: I18nTranslator): string {
  if (entry.status === "missing") {
    return entry.key === "ANTIGRAVITY_CSRF_TOKEN" || entry.preview === "missing"
      ? t("diagnostics.env.status.missing")
      : redactUserPaths(entry.preview);
  }
  if (entry.key === "ANTIGRAVITY_CSRF_TOKEN") {
    return entry.preview.startsWith("sha256:") ? entry.preview : hashSecretPreview(entry.preview);
  }
  return redactUserPaths(entry.preview);
}

interface EnvStatusBadgeProps {
  entry: RedactedEnvEntry;
  t: I18nTranslator;
}

function EnvStatusBadge({ entry, t }: EnvStatusBadgeProps) {
  const isPresent = entry.status === "present";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-semibold ${
        isPresent
          ? "border-status-ok-border bg-status-ok-bg text-status-ok"
          : "border-status-warn-border bg-status-warn-bg text-status-warn"
      }`}
    >
      <span
        className={`h-2 w-2 rounded-full ${isPresent ? "bg-status-ok" : "bg-status-warn"}`}
        aria-hidden="true"
      />
      <span>
        {isPresent ? t("diagnostics.env.status.present") : t("diagnostics.env.status.missing")}
      </span>
    </span>
  );
}

interface EnvCellProps {
  entry: RedactedEnvEntry | undefined;
  sideLabel: string;
  t: I18nTranslator;
}

function EnvCell({ entry, sideLabel, t }: EnvCellProps) {
  if (!entry) {
    return (
      <div className="min-w-0 rounded border border-line-1 bg-surface-1 p-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-fg-3">{sideLabel}</span>
          <span className="text-xs font-semibold text-fg-3">
            {t("diagnostics.env.unavailable")}
          </span>
        </div>
      </div>
    );
  }

  const displayPreview = getDisplayPreview(entry, t);

  return (
    <div className="min-w-0 rounded border border-line-1 bg-surface-1 p-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <EnvStatusBadge entry={entry} t={t} />
          {entry.key === "ANTIGRAVITY_CSRF_TOKEN" && entry.redacted ? (
            <span className="inline-flex items-center rounded border border-status-info-border bg-status-info-bg px-2 py-1 text-xs font-semibold text-status-info">
              {t("diagnostics.env.redacted")}
            </span>
          ) : null}
        </div>
        <span className="font-mono text-xs font-semibold text-fg-3">
          {t("diagnostics.env.chars", { length: entry.length })}
        </span>
      </div>
      <div
        className="mt-1 min-w-0 truncate font-mono text-xs font-normal text-fg-2"
        title={displayPreview}
      >
        {displayPreview}
      </div>
    </div>
  );
}

function renderEnvRow(
  key: ProbedEnvKey,
  serverEntry: RedactedEnvEntry | undefined,
  hookEntry: RedactedEnvEntry | undefined,
  hookSynced: boolean,
  t: I18nTranslator,
) {
  const mcpServerSideLabel = t("diagnostics.env.sideMcpServer");
  const hookSideLabel = t("diagnostics.env.sideHook");

  return (
    <div key={key} className="min-w-0 rounded border border-line-1 bg-surface-2 p-2">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="truncate font-mono text-xs font-semibold text-fg-1" title={key}>
          {key}
        </span>
      </div>
      <div
        className={hookSynced ? "grid grid-cols-1 gap-2 sm:grid-cols-2" : "grid grid-cols-1 gap-2"}
      >
        <div className="min-w-0">
          <div className="mb-1 text-xs font-semibold text-fg-3">{mcpServerSideLabel}</div>
          <EnvCell entry={serverEntry} sideLabel={mcpServerSideLabel} t={t} />
        </div>
        {hookSynced ? (
          <div className="min-w-0">
            <div className="mb-1 text-xs font-semibold text-fg-3">{hookSideLabel}</div>
            <EnvCell entry={hookEntry} sideLabel={hookSideLabel} t={t} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Dual-side (MCP Server + Hook) redacted environment variable matrix card.
 */
export function EnvInheritanceCard({
  diagnostics,
  loading = false,
  onRefresh,
  compact = false,
}: EnvInheritanceCardProps) {
  const { t } = useI18n();
  const hookSynced = diagnostics?.hookProbeStatus === "synced" && diagnostics.hookProbe !== null;
  const hookStatusLabel =
    diagnostics?.hookProbeStatus === "synced"
      ? t("diagnostics.readiness.hookSynced")
      : diagnostics?.hookProbeStatus === "corrupt"
        ? t("diagnostics.readiness.hookCorrupt")
        : t("diagnostics.readiness.hookPending");

  return (
    <section
      aria-label={t("diagnostics.env.title")}
      aria-busy={loading}
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-4" : "p-4"}`}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="h-4 w-4 shrink-0 text-status-ok" aria-hidden="true" />
          <h2 className="text-lg font-semibold text-fg-1">{t("diagnostics.env.title")}</h2>
        </div>
        <span
          className={`inline-flex items-center rounded border px-2 py-1 text-xs font-semibold ${
            hookSynced
              ? "border-status-ok-border bg-status-ok-bg text-status-ok"
              : "border-status-warn-border bg-status-warn-bg text-status-warn"
          }`}
        >
          {t("diagnostics.env.hookBadge", { status: hookStatusLabel })}
        </span>
      </div>

      {loading ? (
        <div className="flex flex-col gap-2" data-testid="env-matrix-skeleton">
          {PROBED_ENV_KEYS.map((key) => (
            <div
              key={key}
              className="h-16 w-full animate-pulse rounded border border-line-1 bg-surface-3"
            />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            {PROBED_ENV_KEYS.map((key) =>
              renderEnvRow(
                key,
                diagnostics?.server.env[key],
                diagnostics?.hookProbe?.env[key],
                hookSynced,
                t,
              ),
            )}
          </div>

          {!hookSynced ? (
            <div className="rounded border border-status-warn-border bg-status-warn-bg p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className="mt-1 h-4 w-4 shrink-0 text-status-warn"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <h3 className="text-lg font-semibold text-fg-1">
                    {t("diagnostics.env.awaitingTitle")}
                  </h3>
                  <p className="mt-1 text-sm font-normal text-fg-2">
                    {t("diagnostics.env.awaitingBody")}
                  </p>
                  {diagnostics?.hookProbeStatus === "corrupt" && diagnostics.hookProbeError ? (
                    <p className="mt-2 font-mono text-xs font-normal text-status-err">
                      {t("diagnostics.env.parseNote", { error: diagnostics.hookProbeError })}
                    </p>
                  ) : null}
                  {onRefresh ? (
                    <div className="mt-4">
                      <button
                        type="button"
                        onClick={onRefresh}
                        className="inline-flex items-center gap-2 rounded border border-line-1 bg-surface-1 px-4 py-2 text-sm font-normal text-fg-1 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      >
                        <RefreshCw className="h-4 w-4" aria-hidden="true" />
                        <span>{t("diagnostics.refreshSnapshot")}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
