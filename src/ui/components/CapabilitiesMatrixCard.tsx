import { SlidersHorizontal } from "lucide-react";
import type {
  HostCapabilitiesSnapshot,
  HostContextProbeKeys,
  HostContextSnapshot,
  SurfaceType,
} from "../../shared";

export interface CapabilitiesMatrixCardProps {
  surface: SurfaceType;
  capabilities: HostCapabilitiesSnapshot;
  hostContext: HostContextSnapshot;
  hostContextProbe?: HostContextProbeKeys;
  compact?: boolean;
}

interface CapabilityRow {
  id: string;
  label: string;
  statusText: string;
  tone: "ok" | "warn" | "muted";
}

function getToggleAuxPaneRow(
  capabilities: HostCapabilitiesSnapshot,
  surface: SurfaceType,
): CapabilityRow {
  if (surface === "global" || capabilities.toggleAuxPane === "unavailable_global") {
    return {
      id: "toggle-aux-pane",
      label: "toggle-aux-pane",
      statusText: "unavailable_global",
      tone: "muted",
    };
  }
  if (capabilities.toggleAuxPane === "available") {
    return {
      id: "toggle-aux-pane",
      label: "toggle-aux-pane",
      statusText: "available",
      tone: "ok",
    };
  }
  return {
    id: "toggle-aux-pane",
    label: "toggle-aux-pane",
    statusText: "unprobed",
    tone: "warn",
  };
}

function toneClassName(tone: "ok" | "warn" | "muted"): string {
  if (tone === "ok") {
    return "border-status-ok-border bg-status-ok-bg text-status-ok";
  }
  if (tone === "warn") {
    return "border-status-warn-border bg-status-warn-bg text-status-warn";
  }
  return "border-line-1 bg-surface-1 text-fg-2";
}

/**
 * Displays probed SEP-1865 hostCapabilities and hostContext metadata with strict global gating.
 */
export function CapabilitiesMatrixCard({
  surface,
  capabilities,
  hostContext,
  hostContextProbe,
  compact = false,
}: CapabilitiesMatrixCardProps) {
  const isGlobal = surface === "global";

  const rows: CapabilityRow[] = [
    {
      id: "serverTools",
      label: "serverTools",
      statusText: capabilities.serverTools ? "supported" : "unsupported",
      tone: capabilities.serverTools ? "ok" : "muted",
    },
    isGlobal
      ? {
          id: "message",
          label: "message",
          statusText: "message: unavailable (global surface)",
          tone: "muted",
        }
      : {
          id: "message",
          label: "message",
          statusText: capabilities.message ? "supported" : "unsupported",
          tone: capabilities.message ? "ok" : "muted",
        },
    {
      id: "updateModelContext",
      label: "updateModelContext",
      statusText: capabilities.updateModelContext ? "supported" : "unsupported",
      tone: capabilities.updateModelContext ? "ok" : "muted",
    },
    {
      id: "openLinks",
      label: "openLinks",
      statusText: capabilities.openLinks ? "supported" : "unsupported",
      tone: capabilities.openLinks ? "ok" : "muted",
    },
    getToggleAuxPaneRow(capabilities, surface),
  ];

  const contextItems = [
    { label: "theme", value: hostContext.theme },
    { label: "displayMode", value: hostContext.displayMode },
    { label: "platform", value: hostContext.platform },
    {
      label: "containerDimensions.maxHeight",
      value: hostContext.maxHeight !== undefined ? `${hostContext.maxHeight}px` : "unbounded",
    },
  ];

  const probeItems = [
    {
      label: "hostBinding",
      value: hostContextProbe?.resolvedConversationIdPresent
        ? "bound"
        : "unverified (copy-safe wakeup)",
    },
    {
      label: "hostContext.keys",
      value:
        hostContext.rawKeys && hostContext.rawKeys.length > 0
          ? hostContext.rawKeys.join(", ")
          : "none",
    },
    {
      label: "mcp.extra.keys",
      value:
        hostContextProbe && hostContextProbe.extraKeys.length > 0
          ? hostContextProbe.extraKeys.join(", ")
          : "none",
    },
    {
      label: "mcpReq.keys",
      value:
        hostContextProbe?.mcpReqKeys && hostContextProbe.mcpReqKeys.length > 0
          ? hostContextProbe.mcpReqKeys.join(", ")
          : "none",
    },
    {
      label: "mcpReq.envelope.keys",
      value:
        hostContextProbe?.envelopeKeys && hostContextProbe.envelopeKeys.length > 0
          ? hostContextProbe.envelopeKeys.join(", ")
          : "none",
    },
    {
      label: "mcp._meta.keys",
      value:
        hostContextProbe && hostContextProbe.metaKeys.length > 0
          ? hostContextProbe.metaKeys.join(", ")
          : "none",
    },
    {
      label: "mcp.sessionId",
      value: hostContextProbe?.sessionIdPresent ? "present" : "absent",
    },
    ...(hostContext.toolInfoKeys && hostContext.toolInfoKeys.length > 0
      ? [
          {
            label: "hostContext.toolInfo.keys",
            value: hostContext.toolInfoKeys.join(", "),
          },
        ]
      : []),
    ...(hostContextProbe && hostContextProbe.nestedAntigravityKeys.length > 0
      ? [
          {
            label: "mcp.antigravity.keys",
            value: hostContextProbe.nestedAntigravityKeys.join(", "),
          },
        ]
      : []),
  ];

  return (
    <section
      aria-label="Host Capabilities & Context"
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-4" : "p-4"}`}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <SlidersHorizontal className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <h2 className="text-lg font-semibold text-fg-1">Host Capabilities & Context</h2>
        </div>
        <span className="rounded border border-line-1 bg-surface-1 px-2 py-1 text-xs font-semibold text-fg-2">
          {surface}
        </span>
      </div>

      <div className="flex flex-col gap-2">
        {rows.map((row) => (
          <div
            key={row.id}
            className="flex min-w-0 items-center justify-between gap-2 rounded border border-line-1 bg-surface-1 px-2 py-2"
          >
            <span className="truncate font-mono text-xs font-semibold text-fg-1" title={row.label}>
              {row.label}
            </span>
            <span
              className={`shrink-0 rounded border px-2 py-1 text-xs font-semibold ${toneClassName(row.tone)}`}
            >
              {row.statusText}
            </span>
          </div>
        ))}
      </div>

      <div className="mt-4 rounded border border-line-1 bg-surface-1 p-2">
        <div className="mb-2 text-xs font-semibold text-fg-3">hostContext</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {contextItems.map((item) => (
            <div key={item.label} className="min-w-0">
              <div
                className="truncate font-mono text-xs font-semibold text-fg-3"
                title={item.label}
              >
                {item.label}
              </div>
              <div className="truncate font-mono text-xs font-normal text-fg-1" title={item.value}>
                {item.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div
        data-testid="host-context-probe-section"
        className="mt-2 rounded border border-line-1 bg-surface-1 p-2"
      >
        <div className="mb-2 text-xs font-semibold text-fg-3">hostContextProbe (keys only)</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {probeItems.map((item) => (
            <div key={item.label} className="min-w-0">
              <div
                className="truncate font-mono text-xs font-semibold text-fg-3"
                title={item.label}
              >
                {item.label}
              </div>
              <div
                className="break-words whitespace-normal font-mono text-xs font-normal text-fg-1"
                title={item.value}
              >
                {item.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      {isGlobal ? (
        <p className="mt-2 text-xs font-normal text-fg-2">
          Conversation-bound actions are disabled on the global surface.
        </p>
      ) : null}
    </section>
  );
}
