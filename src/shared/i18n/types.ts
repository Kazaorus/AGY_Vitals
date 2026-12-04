import type { enMessages } from "./locales/en";

/**
 * Built-in locale identifiers bundled inline in AGY Vitals.
 */
export type BuiltinLocale = "en" | "zh-CN";

/**
 * User-configurable UI language preference.
 * Supports "auto" (follow host locale), built-in locales, and registered extension packs.
 */
export type UiLocalePref = "auto" | BuiltinLocale | (string & {});

/**
 * Metadata describing a registered locale pack for UI language selectors.
 */
export interface LocaleOptionMeta {
  readonly id: string;
  readonly nativeLabel: string;
}

/**
 * Canonical union of all translation keys derived from the English baseline catalog.
 */
export type I18nKey = keyof typeof enMessages;

/**
 * Complete translation dictionary contract enforced at compile time for built-in locales.
 */
export type TranslationCatalog = Record<I18nKey, string>;

/**
 * Named interpolation parameters substituted into `{param}` placeholders.
 */
export type I18nParams = Readonly<Record<string, string | number>>;

/**
 * Translator function resolving a typed catalog key and interpolating optional parameters.
 */
export type I18nTranslator = (key: I18nKey, params?: I18nParams) => string;
