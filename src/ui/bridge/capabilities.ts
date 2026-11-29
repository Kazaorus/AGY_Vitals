import type { HostCapabilitiesSnapshot, SurfaceType } from "../../shared";

export interface SurfaceCapabilities {
  canCallServerTools: boolean;
  canSendMessage: boolean;
  canUpdateModelContext: boolean;
  canToggleAuxPane: boolean;
  canOpenLinks: boolean;
  isGlobalSurface: boolean;
  supportsSettings: boolean;
}

/**
 * Centralized capability gate resolving surface-safe interactive permissions.
 * The global surface strictly disables all conversation-bound actions (D-08),
 * while the inline snapshot surface hides Settings controls (D-13).
 */
export function resolveSurfaceCapabilities(
  capabilities: HostCapabilitiesSnapshot,
  surface: SurfaceType,
): SurfaceCapabilities {
  const isGlobalSurface = surface === "global";

  return {
    canCallServerTools: capabilities.serverTools,
    canSendMessage: !isGlobalSurface && capabilities.message,
    canUpdateModelContext: !isGlobalSurface && capabilities.updateModelContext,
    canToggleAuxPane:
      !isGlobalSurface &&
      capabilities.toggleAuxPane !== "unavailable_global" &&
      capabilities.toggleAuxPane !== "unsupported",
    canOpenLinks: capabilities.openLinks,
    isGlobalSurface,
    supportsSettings: surface !== "inline",
  };
}
