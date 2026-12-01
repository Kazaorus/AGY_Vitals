import type { HostCapabilitiesSnapshot, SessionFocusSource, SurfaceType } from "../../shared";

export interface SurfaceCapabilities {
  canCallServerTools: boolean;
  canSendMessage: boolean;
  canUpdateModelContext: boolean;
  canToggleAuxPane: boolean;
  canOpenLinks: boolean;
  isGlobalSurface: boolean;
  supportsSettings: boolean;
}

export interface DirectWakeupCheckParams {
  surfaceCaps: Pick<SurfaceCapabilities, "canSendMessage">;
  focusSource?: SessionFocusSource;
  hostBoundSessionIds: ReadonlySet<string> | null | undefined;
  taskConversationId: string;
}

/**
 * Returns true ONLY when the host explicitly confirmed session binding (`focusSource === "host"`)
 * AND the target task belongs to that host-bound session tree. All other states degrade to copy-safe wakeup.
 */
export function canDirectWakeupTask({
  surfaceCaps,
  focusSource,
  hostBoundSessionIds,
  taskConversationId,
}: DirectWakeupCheckParams): boolean {
  if (!surfaceCaps.canSendMessage || focusSource !== "host") {
    return false;
  }
  if (!hostBoundSessionIds || hostBoundSessionIds.size === 0) {
    return false;
  }
  return hostBoundSessionIds.has(taskConversationId);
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
