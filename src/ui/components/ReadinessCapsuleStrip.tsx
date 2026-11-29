import {
  type HostCapabilitiesSnapshot,
  type HostDiagnosticsReport,
  PROBED_ENV_KEYS,
  type SchedulerMetricsSnapshot,
  type SurfaceType,
} from "../../shared";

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
): CapsuleItem[] {
  const totalEnv = PROBED_ENV_KEYS.length;
  const presentEnvCount = diagnostics
    ? PROBED_ENV_KEYS.filter((key) => diagnostics.server.env[key].status === "present").length
    : 0;
  const envTone: CapsuleTone =
    presentEnvCount === totalEnv ? "ok" : presentEnvCount > 0 ? "warn" : "err";

  let hookValue = "Pending";
  let hookTone: CapsuleTone = "warn";
  let hookStatusText = "Hook probe pending";
  if (diagnostics?.hookProbeStatus === "synced") {
    hookValue = "Synced";
    hookTone = "ok";
    hookStatusText = "Hook probe synced";
  } else if (diagnostics?.hookProbeStatus === "corrupt") {
    hookValue = "Corrupt";
    hookTone = "err";
    hookStatusText = "Hook probe corrupt";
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

  let schedulerValue = "0/4 Idle";
  let schedulerTone: CapsuleTone = "info";
  let schedulerStatusText = "Scheduler idle within 4-lane cap";
  if (schedulerMetrics.totalDispatched > 0) {
    if (schedulerMetrics.peakInFlightCount <= schedulerMetrics.maxConcurrency) {
      schedulerValue = `${schedulerMetrics.peakInFlightCount}/4 Verified`;
      schedulerTone = "ok";
      schedulerStatusText = "Scheduler peak concurrency verified within 4-lane cap";
    } else {
      schedulerValue = `${schedulerMetrics.peakInFlightCount}/4 Exceeded`;
      schedulerTone = "err";
      schedulerStatusText = "Scheduler peak concurrency exceeded 4-lane cap";
    }
  }

  return [
    {
      id: "mcp-env",
      label: "MCP Env",
      value: `${presentEnvCount}/${totalEnv}`,
      statusText: `${presentEnvCount} of ${totalEnv} server environment variables present`,
      tone: envTone,
    },
    {
      id: "hook-probe",
      label: "Hook Probe",
      value: hookValue,
      statusText: hookStatusText,
      tone: hookTone,
    },
    {
      id: "capabilities",
      label: "Capabilities",
      value: `${capSupportedCount}/4`,
      statusText: `${capSupportedCount} of 4 core host capabilities supported`,
      tone: capTone,
    },
    {
      id: "scheduler-gate",
      label: "Scheduler Gate",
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
  const gridClass = getGridClass(surface);

  if (loading) {
    return (
      <section aria-label="Host Readiness Summary" aria-busy="true" className={gridClass}>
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

  const capsules = buildCapsules(diagnostics, capabilities, schedulerMetrics);

  return (
    <section aria-label="Host Readiness Summary" className={gridClass}>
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
