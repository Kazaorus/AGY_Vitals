import { useEffect, useMemo } from "react";
import { THEME_SWATCH_TOKENS, type ThemeSwatchReading } from "../../shared";
import { useI18n } from "../i18n/I18nProvider";

export interface ThemeTokenSwatchesCardProps {
  theme: "light" | "dark" | "unknown";
  themeRevision: number;
  onReadingsChange?: (readings: ThemeSwatchReading[]) => void;
  compact?: boolean;
}

/**
 * Samples the 8 Antigravity host CSS variables from document.documentElement via getComputedStyle.
 */
export function readLiveThemeTokenSwatches(): ThemeSwatchReading[] {
  const canReadComputed =
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    typeof window.getComputedStyle === "function" &&
    document.documentElement !== null;

  const computedStyle = canReadComputed ? window.getComputedStyle(document.documentElement) : null;

  return THEME_SWATCH_TOKENS.map((token) => {
    const raw = computedStyle?.getPropertyValue(token.cssVar).trim() ?? "";
    const fallbackActive = raw.length === 0;
    return {
      cssVar: token.cssVar,
      label: token.label,
      fallback: token.fallback,
      computedValue: fallbackActive ? token.fallback : raw,
      fallbackActive,
    };
  });
}

/**
 * Displays live color swatches and getComputedStyle readings for all 8 host CSS tokens.
 */
export function ThemeTokenSwatchesCard({
  theme,
  themeRevision,
  onReadingsChange,
  compact = false,
}: ThemeTokenSwatchesCardProps) {
  const { t } = useI18n();
  const readings = useMemo(() => {
    void theme;
    void themeRevision;
    return readLiveThemeTokenSwatches();
  }, [theme, themeRevision]);

  useEffect(() => {
    onReadingsChange?.(readings);
  }, [onReadingsChange, readings]);

  return (
    <section
      aria-label={t("diagnostics.theme.title")}
      className={`min-w-0 rounded-lg border border-line-1 bg-surface-2 ${compact ? "p-4" : "p-4"}`}
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-fg-1">{t("diagnostics.theme.title")}</h2>
        <span className="rounded border border-line-1 bg-surface-1 px-2 py-1 text-xs font-semibold text-fg-2">
          {t("diagnostics.theme.badge", { theme })}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {readings.map((swatch) => (
          <div
            key={swatch.cssVar}
            className="flex min-w-0 items-center gap-2 rounded border border-line-1 bg-surface-1 p-2"
          >
            <span
              className="h-8 w-8 shrink-0 rounded border border-line-2"
              style={{
                backgroundColor: `var(${swatch.cssVar}, ${swatch.fallback})`,
              }}
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1">
                <span className="truncate text-xs font-semibold text-fg-1" title={swatch.label}>
                  {swatch.label}
                </span>
                {swatch.fallbackActive ? (
                  <span className="shrink-0 rounded border border-status-warn-border bg-status-warn-bg px-1 py-1 text-xs font-semibold text-status-warn">
                    {t("diagnostics.theme.fallbackActive")}
                  </span>
                ) : null}
              </div>
              <div
                className="truncate font-mono text-xs font-normal text-fg-3"
                title={swatch.cssVar}
              >
                {swatch.cssVar}
              </div>
              <div
                className="truncate font-mono text-xs font-normal text-fg-2"
                title={swatch.computedValue}
              >
                {swatch.computedValue}
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
