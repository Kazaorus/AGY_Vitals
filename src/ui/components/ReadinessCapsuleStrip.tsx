import {
  type HostCapabilitiesSnapshot,
  type HostDiagnosticsReport,
  PROBED_ENV_KEYS,
  type SchedulerMetricsSnapshot,
  type SurfaceType,
} from "../../shared";
import type { I18nTranslator } from "../../shared/i18n";
import { useI18n } from "../i18n/I18nProvider";

export interface ReadinessCapsuleStripProps {
  surface: SurfaceType;
  diagnostics: HostDiagnosticsReport | null;
  capabilities: HostCapabilitiesSnapshot;
  schedulerMetrics: SchedulerMetricsSnapshot;
  loading: boolean;
}

type CapsuleTone = "ok" | "warn" | "err" | "info";

interface CapsuleItem {
  id: string;
  label: string;
  value: string;
  statusText: string;
  tone: CapsuleTone;
}

function getGridClass(surface: SurfaceType): string {
  if (surface === "global") {
    return "grid grid-cols-2 sm:grid-cols-4 gap-4";
  }
  if (surface === "inline") {
    return "grid grid-cols-2 sm:grid-cols-4 gap-2";
  }
  return "grid grid-cols-2 gap-2";
}

function getDotClass(tone: CapsuleTone): string {
  if (tone === "ok") {
    return "vitals-pulse-dot bg-status-ok";
  }
  if (tone === "warn") {
    return "vitals-pulse-dot bg-status-warn";
  }
  if (tone === "err") {
    return "vitals-pulse-dot bg-status-err";
  }
  return "vitals-pulse-dot bg-status-info";
}

function buildCapsules(
  diagnostics: HostDiagnosticsReport | null,
  capabilities: HostCapabilitiesSnapshot,
  schedulerMetrics: SchedulerMetricsSnapshot,
  t: I18nTranslator,
): CapsuleItem[] {
  const totalEnv = PROBED_ENV_KEYS.length;
  const presentEnvCount = diagnostics
    ? PROBED_ENV_KEYS.filter((key) => diagnostics.server.env[key].status === "present").length
    : 0;
  const envTone: CapsuleTone =
    presentEnvCount === totalEnv ? "ok" : presentEnvCount > 0 ? "warn" : "err";

  let hookValue = t("diagnostics.readiness.hookPending");
  let hookTone: CapsuleTone = "warn";
  let hookStatusText = t("diagnostics.readiness.hookPendingStatus");
  if (diagnostics?.hookProbeStatus === "synced") {
    hookValue = t("diagnostics.readiness.hookSynced");
    hookTone = "ok";
    hookStatusText = t("diagnostics.readiness.hookSyncedStatus");
  } else if (diagnostics?.hookProbeStatus === "corrupt") {
    hookValue = t("diagnostics.readiness.hookCorrupt");
    hookTone = "err";
    hookStatusText = t("diagnostics.readiness.hookCorruptStatus");
  }

  const capList = [
    capabilities.serverTools,
    capabilities.message,
    capabilities.updateModelContext,
    capabilities.openLinks,
  ];
  const capSupportedCount = capList.filter(Boolean).length;
  const capTone: CapsuleTone =
    capSupportedCount === capList.length ? "ok" : capSupportedCount > 0 ? "warn" : "err";

  let schedulerValue = t("diagnostics.readiness.schedulerIdle");
  let schedulerTone: CapsuleTone = "info";
  let schedulerStatusText = t("diagnostics.readiness.schedulerIdleStatus");
  if (schedulerMetrics.totalDispatched > 0) {
    if (schedulerMetrics.peakInFlightCount <= schedulerMetrics.maxConcurrency) {
      schedulerValue = t("diagnostics.readiness.schedulerVerified", {
        peak: schedulerMetrics.peakInFlightCount,
      });
      schedulerTone = "ok";
      schedulerStatusText = t("diagnostics.readiness.schedulerVerifiedStatus");
    } else {
      schedulerValue = t("diagnostics.readiness.schedulerExceeded", {
        peak: schedulerMetrics.peakInFlightCount,
      });
      schedulerTone = "err";
      schedulerStatusText = t("diagnostics.readiness.schedulerExceededStatus");
    }
  }

  return [
    {
      id: "mcp-env",
      label: t("diagnostics.readiness.mcpEnv"),
      value: `${presentEnvCount}/${totalEnv}`,
      statusText: t("diagnostics.readiness.mcpEnvStatus", {
        present: presentEnvCount,
        total: totalEnv,
      }),
      tone: envTone,
    },
    {
      id: "hook-probe",
      label: t("diagnostics.readiness.hookProbe"),
      value: hookValue,
      statusText: hookStatusText,
      tone: hookTone,
    },
    {
      id: "capabilities",
      label: t("diagnostics.readiness.capabilities"),
      value: `${capSupportedCount}/4`,
      statusText: t("diagnostics.readiness.capabilitiesStatus", {
        supported: capSupportedCount,
      }),
      tone: capTone,
    },
    {
      id: "scheduler-gate",
      label: t("diagnostics.readiness.schedulerGate"),
      value: schedulerValue,
      statusText: schedulerStatusText,
      tone: schedulerTone,
    },
  ];
}

/**
 * Primary Visual Anchor: 4 compact optical readiness capsules with equal-height loading skeletons.
 */
export function ReadinessCapsuleStrip({
  surface,
  diagnostics,
  capabilities,
  schedulerMetrics,
  loading,
}: ReadinessCapsuleStripProps) {
  const { t } = useI18n();
  const gridClass = getGridClass(surface);
  const regionLabel = t("diagnostics.readiness.ariaLabel");

  if (loading) {
    return (
      <section aria-label={regionLabel} aria-busy="true" className={gridClass}>
        {["mcp-env", "hook-probe", "capabilities", "scheduler-gate"].map((id) => (
          <div
            key={id}
            className="flex flex-col justify-between gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="h-4 w-24 animate-pulse rounded bg-surface-3" />
              <div className="h-2 w-2 rounded-full bg-surface-3" />
            </div>
            <div className="h-7 w-20 animate-pulse rounded bg-surface-3" />
          </div>
        ))}
      </section>
    );
  }

  const capsules = buildCapsules(diagnostics, capabilities, schedulerMetrics, t);

  return (
    <section aria-label={regionLabel} className={gridClass}>
      {capsules.map((item) => (
        <div
          key={item.id}
          className="flex flex-col justify-between gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-semibold leading-snug text-fg-2">
              {item.label}
            </span>
            <span className="inline-flex shrink-0 items-center">
              <span className={getDotClass(item.tone)} aria-hidden="true" />
              <span className="sr-only">{item.statusText}</span>
            </span>
          </div>
          <div className="truncate text-2xl font-semibold leading-tight text-fg-1">
            {item.value}
          </div>
        </div>
      ))}
    </section>
  );
}
