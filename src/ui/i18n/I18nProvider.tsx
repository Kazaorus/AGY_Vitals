import { createContext, type ReactNode, useContext, useEffect, useMemo } from "react";
import {
  createTranslator,
  type I18nTranslator,
  normalizeHostLocale,
  resolveEffectiveLocale,
  type UiLocalePref,
} from "../../shared/i18n";

export interface I18nContextValue {
  localePref: UiLocalePref;
  effectiveLocale: string;
  hostLocale?: string;
  t: I18nTranslator;
}

const DEFAULT_I18N_VALUE: I18nContextValue = {
  localePref: "auto",
  effectiveLocale: "en",
  t: createTranslator("en"),
};

const I18nContext = createContext<I18nContextValue>(DEFAULT_I18N_VALUE);

export interface I18nProviderProps {
  localePref?: UiLocalePref;
  hostLocale?: string;
  /** Optional explicit override for isolated component unit tests. */
  locale?: string;
  children: ReactNode;
}

/**
 * React i18n context provider syncing `document.documentElement.lang` and falling back
 * statically to English when components render outside `<App>` in isolated unit tests.
 */
export function I18nProvider({
  localePref = "auto",
  hostLocale,
  locale,
  children,
}: I18nProviderProps) {
  const effectiveLocale = locale
    ? normalizeHostLocale(locale)
    : resolveEffectiveLocale(localePref, hostLocale);

  useEffect(() => {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = effectiveLocale;
    }
  }, [effectiveLocale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      localePref,
      effectiveLocale,
      hostLocale,
      t: createTranslator(effectiveLocale),
    }),
    [localePref, effectiveLocale, hostLocale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Returns the active i18n translator and resolved locale state.
 */
export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
