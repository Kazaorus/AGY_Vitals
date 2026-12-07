import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { App, McpUiHostContext, McpUiStyles } from "@modelcontextprotocol/ext-apps";
import * as extApps from "@modelcontextprotocol/ext-apps";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { THEME_SWATCH_TOKENS } from "../../src/shared";
import {
  HostThemeVariableGuard,
  inferColorPolarity,
  inferVariablesThemePolarity,
  parseCssColorLuminance,
} from "../../src/ui/bridge/theme-guard";
import { useMcpApp } from "../../src/ui/bridge/use-mcp-app";
import { readLiveThemeTokenSwatches } from "../../src/ui/components/ThemeTokenSwatchesCard";

vi.mock("@modelcontextprotocol/ext-apps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/ext-apps")>();
  return {
    ...actual,
    applyDocumentTheme: vi.fn(actual.applyDocumentTheme),
    applyHostStyleVariables: vi.fn(actual.applyHostStyleVariables),
  };
});

const REAL_DARK_VARS = {
  "--color-background-primary": "#0f1117",
  "--color-background-secondary": "#161a23",
  "--color-background-tertiary": "#1f2532",
  "--color-text-primary": "#e5e7eb",
  "--color-text-secondary": "#9ca3af",
  "--color-border-primary": "#2a3140",
  "--color-ring-primary": "#60a5fa",
  "--color-text-danger": "#f87171",
} as unknown as McpUiStyles;

const REAL_LIGHT_VARS = {
  "--color-background-primary": "#f4f7fb",
  "--color-background-secondary": "#e8eef5",
  "--color-background-tertiary": "#dde5ef",
  "--color-text-primary": "#1f2937",
  "--color-text-secondary": "#4b5563",
  "--color-border-primary": "#cbd5e1",
  "--color-ring-primary": "#2563eb",
  "--color-text-danger": "#dc2626",
} as unknown as McpUiStyles;

function clearDocumentThemeState(): void {
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("style");
}

afterEach(() => {
  cleanup();
  clearDocumentThemeState();
  vi.clearAllMocks();
});

describe("parseCssColorLuminance & inferColorPolarity", () => {
  it("parses hex, rgb/rgba, hsl/hsla, oklch, named colors, and rejects dead zones, transparent, or dynamic expressions", () => {
    expect(inferColorPolarity("#fff")).toBe("light");
    expect(inferColorPolarity("#000")).toBe("dark");
    expect(inferColorPolarity("#f4f7fb")).toBe("light");
    expect(inferColorPolarity("#0f1117")).toBe("dark");
    expect(inferColorPolarity("#f4f7fbff")).toBe("light");
    expect(inferColorPolarity("#0000")).toBeNull();
    expect(inferColorPolarity("#ffffff05")).toBeNull();
    expect(parseCssColorLuminance("#ffffff")).toBeCloseTo(1, 5);
    expect(parseCssColorLuminance("#000000")).toBeCloseTo(0, 5);

    expect(inferColorPolarity("rgb(255, 255, 255)")).toBe("light");
    expect(inferColorPolarity("rgba(15, 17, 23, 0.95)")).toBe("dark");
    expect(inferColorPolarity("rgb(255 255 255 / 90%)")).toBe("light");
    expect(inferColorPolarity("rgb(15 17 23 / 0.85)")).toBe("dark");
    expect(inferColorPolarity("rgb(100% 100% 100%)")).toBe("light");
    expect(inferColorPolarity("rgb(5% 6% 8%)")).toBe("dark");
    expect(inferColorPolarity("rgba(255, 255, 255, 0)")).toBeNull();
    expect(inferColorPolarity("rgb(255 255 255 / 0%)")).toBeNull();

    expect(inferColorPolarity("hsl(210, 40%, 96%)")).toBe("light");
    expect(inferColorPolarity("hsl(220 20% 10% / 0.9)")).toBe("dark");
    expect(inferColorPolarity("hsla(0, 0%, 100%, 0)")).toBeNull();

    expect(inferColorPolarity("oklch(0.95 0.01 250)")).toBe("light");
    expect(inferColorPolarity("oklch(20% 0.02 250 / 0.9)")).toBe("dark");
    expect(inferColorPolarity("oklch(0.55 0.02 250)")).toBeNull();
    expect(inferColorPolarity("oklch(0.95 0.01 250 / 0.02)")).toBeNull();

    expect(inferColorPolarity("white")).toBe("light");
    expect(inferColorPolarity("black")).toBe("dark");
    expect(inferColorPolarity("transparent")).toBeNull();

    expect(inferColorPolarity("var(--surface-1)")).toBeNull();
    expect(inferColorPolarity("light-dark(#ffffff, #0f1117)")).toBeNull();
    expect(inferColorPolarity("calc(10% + 20%)")).toBeNull();
    expect(inferColorPolarity("color-mix(in srgb, #fff 50%, #000)")).toBeNull();

    // Mid-gray dead zone
    expect(inferColorPolarity("#808080")).toBeNull();
    expect(inferColorPolarity("rgb(140, 140, 140)")).toBeNull();

    // ReDoS / oversized input protection
    expect(inferColorPolarity(`#${"a".repeat(120)}`)).toBeNull();
    expect(parseCssColorLuminance(`rgb(${"1,".repeat(50)}1)`)).toBeNull();
  });
});

describe("inferVariablesThemePolarity", () => {
  it("prioritizes primary background, then secondary background, then inverted primary text, and returns null for font-only maps", () => {
    expect(
      inferVariablesThemePolarity({
        "--color-background-primary": "#0f1117",
        "--color-text-primary": "#1f1f1f",
      }),
    ).toBe("dark");

    expect(
      inferVariablesThemePolarity({
        "--color-background-primary": "#808080",
        "--color-background-secondary": "#f4f7fb",
      }),
    ).toBe("light");

    expect(
      inferVariablesThemePolarity({
        "--color-background-primary": "var(--dynamic-bg)",
        "--color-text-primary": "#e5e7eb",
      }),
    ).toBe("dark");

    expect(
      inferVariablesThemePolarity({
        "--color-text-primary": "#1f1f1f",
      }),
    ).toBe("light");

    expect(
      inferVariablesThemePolarity({
        "--font-sans": "Inter, system-ui, sans-serif",
      }),
    ).toBeNull();
    expect(inferVariablesThemePolarity(undefined)).toBeNull();
  });
});

describe("HostThemeVariableGuard", () => {
  it("handles full Dark -> System(light) -> Light -> Dark -> Light 1-beat lag sequence while preserving non-color vars", () => {
    const guard = new HostThemeVariableGuard();
    const applyVars = (vars: McpUiStyles) => extApps.applyHostStyleVariables(vars);

    // 1. Init in Dark with real Dark variables
    const darkInit = {
      ...REAL_DARK_VARS,
      "--color-dark-only": "#111827",
      "--font-sans": "Segoe UI",
    };
    const r1 = guard.apply({
      targetTheme: "dark",
      incomingVars: darkInit,
      applyVars,
    });
    expect(r1.action).toBe("passthrough");
    expect(extApps.applyHostStyleVariables).toHaveBeenLastCalledWith(darkInit);
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#0f1117",
    );
    expect(document.documentElement.style.getPropertyValue("--font-sans")).toBe("Segoe UI");

    // 2. Switch to System (light) while host sends stale Dark variables
    const staleDarkWithFont = {
      ...REAL_DARK_VARS,
      "--font-sans": "Inter",
    };
    const r2 = guard.apply({
      targetTheme: "light",
      incomingVars: staleDarkWithFont,
      applyVars,
    });
    expect(r2.action).toBe("fallback-cleared");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--color-dark-only")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--font-sans")).toBe("Inter");

    // 3. Switch to Light and host pushes System's lagged real Light variables (#f4f7fb)
    const lightWithExtra = {
      ...REAL_LIGHT_VARS,
      "--color-light-only": "#eef2f7",
    };
    const r3 = guard.apply({
      targetTheme: "light",
      incomingVars: lightWithExtra,
      applyVars,
    });
    expect(r3.action).toBe("passthrough");
    expect(extApps.applyHostStyleVariables).toHaveBeenLastCalledWith(lightWithExtra);
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#f4f7fb",
    );
    expect(document.documentElement.style.getPropertyValue("--color-light-only")).toBe("#eef2f7");

    // 4. Switch to Dark while host pushes lagged Light variables (#f4f7fb)
    const staleLightVars = {
      ...REAL_LIGHT_VARS,
      "--color-background-secondary": "#e6ecf3",
    };
    const r4 = guard.apply({
      targetTheme: "dark",
      incomingVars: staleLightVars,
      applyVars,
    });
    expect(r4.action).toBe("cached-restore");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#0f1117",
    );
    expect(document.documentElement.style.getPropertyValue("--color-light-only")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--font-sans")).toBe("Inter");

    // 5. Switch back to Light while host pushes lagged Dark variables -> immediately restores #e6ecf3 / #f4f7fb
    const r5 = guard.apply({
      targetTheme: "light",
      incomingVars: REAL_DARK_VARS,
      applyVars,
    });
    expect(r5.action).toBe("cached-restore");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#f4f7fb",
    );
    expect(document.documentElement.style.getPropertyValue("--color-background-secondary")).toBe(
      "#e6ecf3",
    );
    expect(document.documentElement.style.getPropertyValue("--color-dark-only")).toBe("");
  });

  it("clears inline --color-* on first Light -> Dark mismatch so :root[data-theme='dark'] fallback activates and swatches report fallbackActive", () => {
    const guard = new HostThemeVariableGuard();
    const applyVars = (vars: McpUiStyles) => extApps.applyHostStyleVariables(vars);

    extApps.applyDocumentTheme("light");
    guard.apply({
      targetTheme: "light",
      incomingVars: REAL_LIGHT_VARS,
      applyVars,
    });

    const beforeSwatches = readLiveThemeTokenSwatches();
    expect(beforeSwatches.every((swatch) => swatch.fallbackActive === false)).toBe(true);

    extApps.applyDocumentTheme("dark");
    const result = guard.apply({
      targetTheme: "dark",
      incomingVars: REAL_LIGHT_VARS,
      applyVars,
    });

    expect(result.action).toBe("fallback-cleared");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    for (const token of THEME_SWATCH_TOKENS) {
      expect(document.documentElement.style.getPropertyValue(token.cssVar)).toBe("");
    }

    const afterSwatches = readLiveThemeTokenSwatches();
    expect(afterSwatches.every((swatch) => swatch.fallbackActive === true)).toBe(true);

    const css = readFileSync(resolve(process.cwd(), "src/ui/styles/theme.css"), "utf8");
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain("--vitals-fb-bg-primary:");
    expect(css).not.toMatch(/^\s*--color-(?:background|text|border|ring)-/m);
  });

  it("handles theme-only notification without variables followed by matching variables update and cleans stale keys", () => {
    const guard = new HostThemeVariableGuard();
    const applyVars = (vars: McpUiStyles) => extApps.applyHostStyleVariables(vars);

    guard.apply({
      targetTheme: "light",
      incomingVars: {
        ...REAL_LIGHT_VARS,
        "--color-light-only": "#dbeafe",
      },
      applyVars,
    });

    // Partial notification: only theme changed to dark, no styles.variables
    const partialRes = guard.apply({
      targetTheme: "dark",
      incomingVars: undefined,
      applyVars,
    });
    expect(partialRes.action).toBe("fallback-cleared");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--color-light-only")).toBe("");

    // Subsequent notification delivers real dark variables
    const nextDarkVars = { ...REAL_DARK_VARS };
    const followUpRes = guard.apply({
      targetTheme: "dark",
      incomingVars: nextDarkVars,
      applyVars,
    });
    expect(followUpRes.action).toBe("passthrough");
    expect(extApps.applyHostStyleVariables).toHaveBeenLastCalledWith(nextDarkVars);
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#0f1117",
    );

    // Switch back to light without variables -> cached-restore applies cached light vars
    const cachedLightRes = guard.apply({
      targetTheme: "light",
      incomingVars: undefined,
      applyVars,
    });
    expect(cachedLightRes.action).toBe("cached-restore");
    expect(document.documentElement.style.getPropertyValue("--color-light-only")).toBe("#dbeafe");

    // Next matched light update omits --color-light-only -> stale key from cached restore is cleaned
    const compactLightVars = { ...REAL_LIGHT_VARS };
    const compactRes = guard.apply({
      targetTheme: "light",
      incomingVars: compactLightVars,
      applyVars,
    });
    expect(compactRes.action).toBe("passthrough");
    expect(document.documentElement.style.getPropertyValue("--color-light-only")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#f4f7fb",
    );
  });
});

describe("useMcpApp theme polarity guard integration", () => {
  it("synchronizes data-theme, inline CSS variables, and hostContext.theme across lagged transitions while preserving locale", async () => {
    let onHostContextChanged: ((ctx: McpUiHostContext) => void) | undefined;
    const initialContext: McpUiHostContext = {
      theme: "dark",
      displayMode: "inline",
      platform: "desktop",
      locale: "zh-CN",
      styles: {
        variables: REAL_DARK_VARS,
      },
    };

    const mockApp = {
      ontoolinput: undefined,
      ontoolresult: undefined,
      ontoolcancelled: undefined,
      set onhostcontextchanged(fn: ((ctx: McpUiHostContext) => void) | undefined) {
        onHostContextChanged = fn;
      },
      get onhostcontextchanged() {
        return onHostContextChanged;
      },
      onerror: undefined,
      connect: vi.fn(async () => undefined),
      getHostCapabilities: vi.fn(() => ({
        serverTools: { listChanged: false },
        message: { text: {} },
      })),
      getHostContext: vi.fn(() => initialContext),
      callServerTool: vi.fn(async () => ({ content: [], structuredContent: {} })),
    };

    const { result, unmount } = renderHook(() =>
      useMcpApp({
        appFactory: () => mockApp as unknown as App,
        initialSurface: "aux_pane",
        enablePolling: false,
      }),
    );

    await waitFor(() => {
      expect(result.current.connected).toBe(true);
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#0f1117",
    );
    expect(extApps.applyHostStyleVariables).toHaveBeenCalledWith(REAL_DARK_VARS);
    expect(result.current.hostContext.theme).toBe("dark");
    expect(result.current.hostContext.locale).toBe("zh-CN");

    // 1. Switch to light with lagged dark vars -> clear inline dark colors, preserve locale
    act(() => {
      onHostContextChanged?.({
        theme: "light",
        styles: {
          variables: REAL_DARK_VARS,
        },
      });
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe("");
    expect(result.current.hostContext.theme).toBe("light");
    expect(result.current.hostContext.locale).toBe("zh-CN");

    // 2. Host catches up with real light vars -> passthrough verbatim
    act(() => {
      onHostContextChanged?.({
        theme: "light",
        styles: {
          variables: REAL_LIGHT_VARS,
        },
      });
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#f4f7fb",
    );
    expect(extApps.applyHostStyleVariables).toHaveBeenLastCalledWith(REAL_LIGHT_VARS);
    expect(result.current.hostContext.theme).toBe("light");

    // 3. Switch back to dark with lagged light vars -> immediately restores cached Dark vars
    act(() => {
      onHostContextChanged?.({
        theme: "dark",
        styles: {
          variables: REAL_LIGHT_VARS,
        },
      });
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--color-background-primary")).toBe(
      "#0f1117",
    );
    expect(result.current.hostContext.theme).toBe("dark");
    expect(result.current.hostContext.locale).toBe("zh-CN");

    unmount();
  });
});
