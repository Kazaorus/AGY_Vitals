import type { McpUiStyles } from "@modelcontextprotocol/ext-apps";

export type ThemePolarity = "light" | "dark";
export type StyleVariableMap = Record<string, string | undefined>;
export type ThemeGuardAction = "passthrough" | "cached-restore" | "fallback-cleared" | "noop";

export interface ThemeGuardApplyParams {
  targetTheme: ThemePolarity | undefined;
  incomingVars: StyleVariableMap | undefined;
  applyVars: (vars: McpUiStyles) => void;
  root?: HTMLElement | null;
}

export interface ThemeGuardApplyResult {
  action: ThemeGuardAction;
  appliedVars?: StyleVariableMap;
  appliedPolarity: ThemePolarity | null;
}

const MAX_COLOR_INPUT_LENGTH = 96;
const MIN_OPAQUE_ALPHA = 0.05;
const SRGB_DARK_MAX_LUMINANCE = 0.18;
const SRGB_LIGHT_MIN_LUMINANCE = 0.45;
const OKLCH_DARK_MAX_LIGHTNESS = 0.48;
const OKLCH_LIGHT_MIN_LIGHTNESS = 0.65;

const HEX_SHORT_RE = /^#([0-9a-f]{3}|[0-9a-f]{4})$/;
const HEX_LONG_RE = /^#([0-9a-f]{6}|[0-9a-f]{8})$/;
const NUMBER_OR_PERCENT_RE = /^([+-]?(?:\d+|\d*\.\d+))(%?)$/;
const PERCENT_ONLY_RE = /^([+-]?(?:\d+|\d*\.\d+))%$/;
const ANGLE_RE = /^([+-]?(?:\d+|\d*\.\d+))(deg|rad|grad|turn)?$/;

function clamp01(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function clamp255(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 255) {
    return 255;
  }
  return value;
}

function srgbChannelToLinear(channel01: number): number {
  return channel01 <= 0.04045 ? channel01 / 12.92 : ((channel01 + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(r255: number, g255: number, b255: number): number {
  const r = srgbChannelToLinear(clamp01(r255 / 255));
  const g = srgbChannelToLinear(clamp01(g255 / 255));
  const b = srgbChannelToLinear(clamp01(b255 / 255));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function parseAlphaToken(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed === "none") {
    return 0;
  }
  const match = NUMBER_OR_PERCENT_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  return clamp01(match[2] === "%" ? numeric / 100 : numeric);
}

function parseRgbChannelToken(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed === "none") {
    return 0;
  }
  const match = NUMBER_OR_PERCENT_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  return clamp255(match[2] === "%" ? (numeric / 100) * 255 : numeric);
}

function parsePercentToken01(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed === "none") {
    return 0;
  }
  const match = PERCENT_ONLY_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  return clamp01(numeric / 100);
}

function parseAngleDegrees(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed === "none") {
    return 0;
  }
  const match = ANGLE_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  const unit = match[2] ?? "deg";
  if (unit === "deg") {
    return numeric;
  }
  if (unit === "turn") {
    return numeric * 360;
  }
  if (unit === "rad") {
    return (numeric * 180) / Math.PI;
  }
  if (unit === "grad") {
    return numeric * 0.9;
  }
  return null;
}

function hslToRgb255(hDeg: number, s01: number, l01: number): [number, number, number] {
  const h = ((hDeg % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l01 - 1)) * s01;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l01 - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

function splitFunctionArgs(
  inner: string,
  allowFourCommaArgs: boolean,
): { components: string[]; alpha: number } | null {
  const slashParts = inner.split("/");
  if (slashParts.length > 2) {
    return null;
  }

  let alpha = 1;
  if (slashParts.length === 2) {
    const parsedAlpha = parseAlphaToken(slashParts[1]);
    if (parsedAlpha === null) {
      return null;
    }
    alpha = parsedAlpha;
  }

  const head = slashParts[0].trim();
  if (head.length === 0) {
    return null;
  }

  if (head.includes(",")) {
    if (slashParts.length === 2) {
      return null;
    }
    const commaParts = head.split(",").map((part) => part.trim());
    if (commaParts.length === 4 && allowFourCommaArgs) {
      const parsedAlpha = parseAlphaToken(commaParts[3]);
      if (parsedAlpha === null) {
        return null;
      }
      return { components: commaParts.slice(0, 3), alpha: parsedAlpha };
    }
    if (commaParts.length !== 3) {
      return null;
    }
    return { components: commaParts, alpha };
  }

  const spaceParts = head.split(/\s+/);
  if (spaceParts.length !== 3) {
    return null;
  }
  return { components: spaceParts, alpha };
}

function parseHexLuminance(raw: string): number | null {
  const shortMatch = HEX_SHORT_RE.exec(raw);
  if (shortMatch) {
    const digits = shortMatch[1];
    if (digits.length === 4) {
      const alpha = Number.parseInt(digits[3] + digits[3], 16) / 255;
      if (alpha <= MIN_OPAQUE_ALPHA) {
        return null;
      }
    }
    const r = Number.parseInt(digits[0] + digits[0], 16);
    const g = Number.parseInt(digits[1] + digits[1], 16);
    const b = Number.parseInt(digits[2] + digits[2], 16);
    return relativeLuminance(r, g, b);
  }

  const longMatch = HEX_LONG_RE.exec(raw);
  if (longMatch) {
    const digits = longMatch[1];
    if (digits.length === 8) {
      const alpha = Number.parseInt(digits.slice(6, 8), 16) / 255;
      if (alpha <= MIN_OPAQUE_ALPHA) {
        return null;
      }
    }
    const r = Number.parseInt(digits.slice(0, 2), 16);
    const g = Number.parseInt(digits.slice(2, 4), 16);
    const b = Number.parseInt(digits.slice(4, 6), 16);
    return relativeLuminance(r, g, b);
  }

  return null;
}

interface ParsedOklch {
  l: number;
  c: number;
  hDeg: number;
}

function parseOklch(raw: string): ParsedOklch | null {
  if (!raw.startsWith("oklch(") || !raw.endsWith(")")) {
    return null;
  }
  const inner = raw.slice("oklch(".length, -1).trim();
  const parsed = splitFunctionArgs(inner, false);
  if (!parsed || parsed.alpha <= MIN_OPAQUE_ALPHA) {
    return null;
  }

  const [lToken, cToken, hToken] = parsed.components;
  if (lToken === "none") {
    return null;
  }
  const lMatch = NUMBER_OR_PERCENT_RE.exec(lToken);
  if (!lMatch) {
    return null;
  }
  const lNumeric = Number(lMatch[1]);
  if (!Number.isFinite(lNumeric)) {
    return null;
  }
  const l = clamp01(lMatch[2] === "%" ? lNumeric / 100 : lNumeric);

  let c = 0;
  if (cToken !== "none") {
    const cMatch = NUMBER_OR_PERCENT_RE.exec(cToken);
    if (!cMatch) {
      return null;
    }
    const cNumeric = Number(cMatch[1]);
    if (!Number.isFinite(cNumeric) || cNumeric < 0) {
      return null;
    }
    c = cMatch[2] === "%" ? (cNumeric / 100) * 0.4 : cNumeric;
  }

  const hDeg = parseAngleDegrees(hToken);
  if (hDeg === null) {
    return null;
  }

  return { l, c, hDeg };
}

function oklchToRelativeLuminance(oklch: ParsedOklch): number {
  const hRad = (oklch.hDeg * Math.PI) / 180;
  const a = oklch.c * Math.cos(hRad);
  const b = oklch.c * Math.sin(hRad);

  const l_ = oklch.l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = oklch.l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = oklch.l - 0.0894841775 * a - 1.291485548 * b;

  const lCubed = l_ * l_ * l_;
  const mCubed = m_ * m_ * m_;
  const sCubed = s_ * s_ * s_;

  const r = clamp01(4.0767416621 * lCubed - 3.3077115913 * mCubed + 0.2309699292 * sCubed);
  const g = clamp01(-1.2684380046 * lCubed + 2.6097574011 * mCubed - 0.3413193965 * sCubed);
  const bl = clamp01(-0.0041960863 * lCubed - 0.7034186147 * mCubed + 1.707614701 * sCubed);

  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function normalizeColorInput(value: string): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COLOR_INPUT_LENGTH) {
    return null;
  }
  const raw = trimmed.toLowerCase();
  if (
    raw.includes("var(") ||
    raw.includes("light-dark(") ||
    raw.includes("calc(") ||
    raw.includes("color-mix(") ||
    raw.includes("env(")
  ) {
    return null;
  }
  return raw;
}

/**
 * Computes WCAG sRGB linear relative luminance in [0, 1] for supported static CSS color literals.
 * Returns null for transparent, dynamic CSS expressions, oversized inputs, or unsupported formats.
 */
export function parseCssColorLuminance(value: string): number | null {
  const raw = normalizeColorInput(value);
  if (!raw) {
    return null;
  }

  if (raw === "white") {
    return 1;
  }
  if (raw === "black") {
    return 0;
  }
  if (raw === "transparent") {
    return null;
  }

  if (raw.startsWith("#")) {
    return parseHexLuminance(raw);
  }

  if ((raw.startsWith("rgb(") || raw.startsWith("rgba(")) && raw.endsWith(")")) {
    const inner = raw.slice(raw.indexOf("(") + 1, -1).trim();
    const parsed = splitFunctionArgs(inner, true);
    if (!parsed || parsed.alpha <= MIN_OPAQUE_ALPHA) {
      return null;
    }
    const r = parseRgbChannelToken(parsed.components[0]);
    const g = parseRgbChannelToken(parsed.components[1]);
    const b = parseRgbChannelToken(parsed.components[2]);
    if (r === null || g === null || b === null) {
      return null;
    }
    return relativeLuminance(r, g, b);
  }

  if ((raw.startsWith("hsl(") || raw.startsWith("hsla(")) && raw.endsWith(")")) {
    const inner = raw.slice(raw.indexOf("(") + 1, -1).trim();
    const parsed = splitFunctionArgs(inner, true);
    if (!parsed || parsed.alpha <= MIN_OPAQUE_ALPHA) {
      return null;
    }
    const h = parseAngleDegrees(parsed.components[0]);
    const s = parsePercentToken01(parsed.components[1]);
    const l = parsePercentToken01(parsed.components[2]);
    if (h === null || s === null || l === null) {
      return null;
    }
    const [r, g, b] = hslToRgb255(h, s, l);
    return relativeLuminance(r, g, b);
  }

  if (raw.startsWith("oklch(")) {
    const oklch = parseOklch(raw);
    return oklch ? oklchToRelativeLuminance(oklch) : null;
  }

  return null;
}

/**
 * Infers "light" or "dark" polarity for a single CSS color literal,
 * returning null for mid-gray dead zones, transparent colors, or dynamic expressions.
 */
export function inferColorPolarity(value: string): ThemePolarity | null {
  const raw = normalizeColorInput(value);
  if (!raw) {
    return null;
  }

  if (raw.startsWith("oklch(")) {
    const oklch = parseOklch(raw);
    if (!oklch) {
      return null;
    }
    if (oklch.l <= OKLCH_DARK_MAX_LIGHTNESS) {
      return "dark";
    }
    if (oklch.l >= OKLCH_LIGHT_MIN_LIGHTNESS) {
      return "light";
    }
    return null;
  }

  const luminance = parseCssColorLuminance(raw);
  if (luminance === null) {
    return null;
  }
  if (luminance <= SRGB_DARK_MAX_LUMINANCE) {
    return "dark";
  }
  if (luminance >= SRGB_LIGHT_MIN_LUMINANCE) {
    return "light";
  }
  return null;
}

/**
 * Infers the effective UI theme polarity represented by a host style variable bundle.
 * Checks primary background first, then secondary background, then inverts primary text.
 */
export function inferVariablesThemePolarity(
  vars: StyleVariableMap | undefined,
): ThemePolarity | null {
  if (!vars) {
    return null;
  }

  const bgPrimary = vars["--color-background-primary"];
  if (typeof bgPrimary === "string") {
    const polarity = inferColorPolarity(bgPrimary);
    if (polarity !== null) {
      return polarity;
    }
  }

  const bgSecondary = vars["--color-background-secondary"];
  if (typeof bgSecondary === "string") {
    const polarity = inferColorPolarity(bgSecondary);
    if (polarity !== null) {
      return polarity;
    }
  }

  const textPrimary = vars["--color-text-primary"];
  if (typeof textPrimary === "string") {
    const textPolarity = inferColorPolarity(textPrimary);
    if (textPolarity === "dark") {
      return "light";
    }
    if (textPolarity === "light") {
      return "dark";
    }
  }

  return null;
}

/**
 * Protects the UI against Antigravity host notifications that push lagged CSS color variables
 * belonging to the previous theme polarity, while passing normal updates through verbatim.
 */
export class HostThemeVariableGuard {
  private cachedColorVars: Partial<Record<ThemePolarity, Record<string, string>>> = {};
  private appliedColorKeys = new Set<string>();
  private appliedPolarity: ThemePolarity | null = null;
  private lastAppliedViaMismatch = false;

  reset(): void {
    this.cachedColorVars = {};
    this.appliedColorKeys.clear();
    this.appliedPolarity = null;
    this.lastAppliedViaMismatch = false;
  }

  private splitVars(vars: StyleVariableMap): {
    colorVars: Record<string, string>;
    nonColorVars: Record<string, string>;
  } {
    const colorVars: Record<string, string> = {};
    const nonColorVars: Record<string, string> = {};

    for (const [key, value] of Object.entries(vars)) {
      if (typeof value !== "string") {
        continue;
      }
      if (key.startsWith("--color-")) {
        colorVars[key] = value;
      } else {
        nonColorVars[key] = value;
      }
    }

    return { colorVars, nonColorVars };
  }

  private removeInlineKeys(root: HTMLElement | null, keys: Iterable<string>): void {
    const canRemove = Boolean(root?.style && typeof root.style.removeProperty === "function");
    for (const key of keys) {
      if (!key.startsWith("--color-")) {
        continue;
      }
      if (canRemove) {
        root?.style.removeProperty(key);
      }
      this.appliedColorKeys.delete(key);
    }
  }

  private restoreOrClearForTarget(
    targetTheme: ThemePolarity,
    applyVars: (vars: McpUiStyles) => void,
    root: HTMLElement | null,
    nonColorVars: Record<string, string>,
  ): ThemeGuardApplyResult {
    const cachedTarget = this.cachedColorVars[targetTheme];
    if (cachedTarget && Object.keys(cachedTarget).length > 0) {
      const staleKeys = [...this.appliedColorKeys].filter(
        (key) => !Object.hasOwn(cachedTarget, key),
      );
      this.removeInlineKeys(root, staleKeys);
      applyVars(cachedTarget as McpUiStyles);
      for (const key of Object.keys(cachedTarget)) {
        this.appliedColorKeys.add(key);
      }
      this.appliedPolarity = targetTheme;
      this.lastAppliedViaMismatch = true;
      return {
        action: "cached-restore",
        appliedVars: { ...nonColorVars, ...cachedTarget },
        appliedPolarity: targetTheme,
      };
    }

    this.removeInlineKeys(root, [...this.appliedColorKeys]);
    this.appliedPolarity = null;
    this.lastAppliedViaMismatch = false;
    const hasNonColorVars = Object.keys(nonColorVars).length > 0;
    return {
      action: "fallback-cleared",
      ...(hasNonColorVars ? { appliedVars: { ...nonColorVars } } : {}),
      appliedPolarity: null,
    };
  }

  apply(params: ThemeGuardApplyParams): ThemeGuardApplyResult {
    const { targetTheme, incomingVars, applyVars } = params;
    const root =
      params.root !== undefined
        ? params.root
        : typeof document !== "undefined"
          ? document.documentElement
          : null;

    if (!incomingVars) {
      if (
        targetTheme !== undefined &&
        this.appliedPolarity !== null &&
        this.appliedPolarity !== targetTheme
      ) {
        return this.restoreOrClearForTarget(targetTheme, applyVars, root, {});
      }
      return {
        action: "noop",
        appliedPolarity: this.appliedPolarity,
      };
    }

    const { colorVars, nonColorVars } = this.splitVars(incomingVars);
    const hasColorVars = Object.keys(colorVars).length > 0;
    const hasNonColorVars = Object.keys(nonColorVars).length > 0;
    const varPolarity = inferVariablesThemePolarity(incomingVars);

    if (targetTheme !== undefined && varPolarity !== null && varPolarity !== targetTheme) {
      if (hasColorVars) {
        this.cachedColorVars[varPolarity] = {
          ...this.cachedColorVars[varPolarity],
          ...colorVars,
        };
      }
      if (hasNonColorVars) {
        applyVars(nonColorVars as McpUiStyles);
      }
      return this.restoreOrClearForTarget(targetTheme, applyVars, root, nonColorVars);
    }

    if (
      !hasColorVars &&
      targetTheme !== undefined &&
      this.appliedPolarity !== null &&
      this.appliedPolarity !== targetTheme
    ) {
      if (hasNonColorVars) {
        applyVars(incomingVars as McpUiStyles);
      }
      return this.restoreOrClearForTarget(targetTheme, applyVars, root, nonColorVars);
    }

    if (this.lastAppliedViaMismatch) {
      const staleKeys = [...this.appliedColorKeys].filter((key) => !Object.hasOwn(colorVars, key));
      this.removeInlineKeys(root, staleKeys);
    }

    applyVars(incomingVars as McpUiStyles);

    if (hasColorVars) {
      for (const key of Object.keys(colorVars)) {
        this.appliedColorKeys.add(key);
      }
      if (varPolarity !== null && (targetTheme === undefined || varPolarity === targetTheme)) {
        const isFullThemeUpdate = typeof colorVars["--color-background-primary"] === "string";
        this.cachedColorVars[varPolarity] = isFullThemeUpdate
          ? { ...colorVars }
          : { ...this.cachedColorVars[varPolarity], ...colorVars };
        this.appliedPolarity = varPolarity;
      }
    }

    this.lastAppliedViaMismatch = false;
    return {
      action: "passthrough",
      appliedVars: incomingVars,
      appliedPolarity: this.appliedPolarity,
    };
  }
}
