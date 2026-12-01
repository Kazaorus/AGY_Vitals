import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { HostCapabilitiesSnapshot } from "../../src/shared";
import { canDirectWakeupTask, resolveSurfaceCapabilities } from "../../src/ui/bridge/capabilities";

const ALL_ENABLED_CAPS: HostCapabilitiesSnapshot = {
  serverTools: true,
  message: true,
  updateModelContext: true,
  openLinks: true,
  toggleAuxPane: "available",
};

describe("resolveSurfaceCapabilities (D-08 & D-13)", () => {
  it("forces all conversation-bound capabilities to false on the global surface", () => {
    const resolved = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "global");

    expect(resolved).toEqual({
      canCallServerTools: true,
      canSendMessage: false,
      canUpdateModelContext: false,
      canToggleAuxPane: false,
      canOpenLinks: true,
      isGlobalSurface: true,
      supportsSettings: true,
    });
  });

  it("passes through aux_pane and inline capabilities while gating Settings on inline", () => {
    const auxResolved = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "aux_pane");
    expect(auxResolved).toEqual({
      canCallServerTools: true,
      canSendMessage: true,
      canUpdateModelContext: true,
      canToggleAuxPane: true,
      canOpenLinks: true,
      isGlobalSurface: false,
      supportsSettings: true,
    });

    const inlineResolved = resolveSurfaceCapabilities(
      {
        ...ALL_ENABLED_CAPS,
        message: false,
        toggleAuxPane: "unprobed",
      },
      "inline",
    );
    expect(inlineResolved).toEqual({
      canCallServerTools: true,
      canSendMessage: false,
      canUpdateModelContext: true,
      canToggleAuxPane: true,
      canOpenLinks: true,
      isGlobalSurface: false,
      supportsSettings: false,
    });

    const disabledAuxToggle = resolveSurfaceCapabilities(
      {
        ...ALL_ENABLED_CAPS,
        toggleAuxPane: "unavailable_global",
      },
      "aux_pane",
    );
    expect(disabledAuxToggle.canToggleAuxPane).toBe(false);
  });
});

describe("canDirectWakeupTask (cross-session wakeup guardrail)", () => {
  const auxCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "aux_pane");
  const globalCaps = resolveSurfaceCapabilities(ALL_ENABLED_CAPS, "global");
  const hostSessions = new Set(["conv-host-root", "conv-host-child"]);

  it("returns true only when surfaceCaps.canSendMessage, focusSource==='host', and task is inside hostBoundSessionIds", () => {
    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-host-root",
      }),
    ).toBe(true);

    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-host-child",
      }),
    ).toBe(true);
  });

  it("returns false for foreign sessions, non-host focus sources, missing binding, or global surface", () => {
    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-other-session",
      }),
    ).toBe(false);

    for (const focusSource of ["hook", "pinned", "activity", undefined] as const) {
      expect(
        canDirectWakeupTask({
          surfaceCaps: auxCaps,
          focusSource,
          hostBoundSessionIds: hostSessions,
          taskConversationId: "conv-host-root",
        }),
      ).toBe(false);
    }

    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: new Set<string>(),
        taskConversationId: "conv-host-root",
      }),
    ).toBe(false);

    expect(
      canDirectWakeupTask({
        surfaceCaps: auxCaps,
        focusSource: "host",
        hostBoundSessionIds: null,
        taskConversationId: "conv-host-root",
      }),
    ).toBe(false);

    expect(
      canDirectWakeupTask({
        surfaceCaps: globalCaps,
        focusSource: "host",
        hostBoundSessionIds: hostSessions,
        taskConversationId: "conv-host-root",
      }),
    ).toBe(false);
  });
});

describe("theme.css optical tokens and accessibility rules (D-02)", () => {
  it("defines 6 host-derived color-mix() optical tokens, graded dots, reduced-motion fallback, and zero dark:/CDN overrides", () => {
    const css = readFileSync(resolve(process.cwd(), "src/ui/styles/theme.css"), "utf8");

    expect(css).toContain("--color-optical-err-glow: color-mix(");
    expect(css).toContain("--color-optical-warn-glow: color-mix(");
    expect(css).toContain("--color-optical-ok-glow: color-mix(");
    expect(css).toContain("--color-optical-info-ring: color-mix(");
    expect(css).toContain("--color-optical-approval-tint:");
    expect(css).toContain("--color-optical-hairline-strong:");

    expect(css).toContain("select:focus-visible");
    expect(css).toContain("@keyframes vitals-breathe-critical");
    expect(css).toContain("@keyframes vitals-breathe-approval");
    expect(css).toContain("@keyframes vitals-breathe-active");
    expect(css).toContain(".vitals-dot-critical");
    expect(css).toContain(".vitals-dot-approval");
    expect(css).toContain(".vitals-dot-active");
    expect(css).toContain(".vitals-dot-silent");
    expect(css).toContain(".vitals-dot-done");
    expect(css).toContain(".vitals-dot-failed");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");

    expect(css).not.toMatch(/\bdark:/);
    expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
  });
});
