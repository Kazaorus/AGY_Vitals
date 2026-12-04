import {
  registerAllowedLocaleCode,
  resetAllowedLocaleCodesForTests,
  unregisterAllowedLocaleCode,
} from "../types";
import { enMessages } from "./locales/en";
import { zhCnMessages } from "./locales/zh-CN";
import type {
  I18nKey,
  I18nParams,
  I18nTranslator,
  LocaleOptionMeta,
  TranslationCatalog,
  UiLocalePref,
} from "./types";

interface LocaleRegistryEntry {
  meta: LocaleOptionMeta;
  catalog: Partial<TranslationCatalog>;
}

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const LOCALE_CODE_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const BUILTIN_PROTECTED_LOCALES = new Set(["en", "zh-CN"]);

const LOCALE_REGISTRY = new Map<string, LocaleRegistryEntry>();

function seedBuiltinLocales(): void {
  LOCALE_REGISTRY.clear();
  LOCALE_REGISTRY.set("en", {
    meta: { id: "en", nativeLabel: "English" },
    catalog: { ...enMessages },
  });
  LOCALE_REGISTRY.set("zh-CN", {
    meta: { id: "zh-CN", nativeLabel: "简体中文" },
    catalog: { ...zhCnMessages },
  });
}

seedBuiltinLocales();

function sanitizeCatalogPatch(catalog: Partial<TranslationCatalog>): Partial<TranslationCatalog> {
  const sanitized: Partial<TranslationCatalog> = {};
  for (const [rawKey, value] of Object.entries(catalog)) {
    if (typeof value === "string" && Object.hasOwn(enMessages, rawKey)) {
      sanitized[rawKey as I18nKey] = value;
    }
  }
  return sanitized;
}

function findRegisteredKey(rawCode: string): string | undefined {
  const normalizedTarget = rawCode.trim().replace(/_/g, "-").toLowerCase();
  if (!normalizedTarget) {
    return undefined;
  }
  for (const key of LOCALE_REGISTRY.keys()) {
    if (key.toLowerCase() === normalizedTarget) {
      return key;
    }
  }
  return undefined;
}

/**
 * Registers or updates a locale pack in the runtime i18n registry without mutating `enMessages`.
 */
export function registerLocalePack(
  locale: string,
  catalog: Partial<TranslationCatalog>,
  meta?: { nativeLabel?: string },
): void {
  const trimmed = typeof locale === "string" ? locale.trim().replace(/_/g, "-") : "";
  if (
    trimmed.length < 2 ||
    trimmed.length > 32 ||
    trimmed.toLowerCase() === "auto" ||
    !LOCALE_CODE_RE.test(trimmed)
  ) {
    throw new Error(`Invalid locale identifier: "${String(locale)}"`);
  }

  const existingKey = findRegisteredKey(trimmed);
  const canonicalId = existingKey ?? trimmed;
  const existing = existingKey ? LOCALE_REGISTRY.get(existingKey) : undefined;
  const cleanPatch = sanitizeCatalogPatch(catalog);
  const nativeLabel = meta?.nativeLabel?.trim() || existing?.meta.nativeLabel || canonicalId;

  LOCALE_REGISTRY.set(canonicalId, {
    meta: { id: canonicalId, nativeLabel },
    catalog: existing ? { ...existing.catalog, ...cleanPatch } : cleanPatch,
  });
  registerAllowedLocaleCode(canonicalId);
}

/**
 * Unregisters an extension locale pack from the registry.
 * Built-in locales ("en", "zh-CN") are protected and always return false.
 */
export function unregisterLocalePack(code: string): boolean {
  if (typeof code !== "string") {
    return false;
  }
  const existingKey = findRegisteredKey(code);
  if (!existingKey || BUILTIN_PROTECTED_LOCALES.has(existingKey)) {
    return false;
  }
  const removed = LOCALE_REGISTRY.delete(existingKey);
  if (removed) {
    unregisterAllowedLocaleCode(existingKey);
  }
  return removed;
}

/**
 * Resets the locale registry back to built-in ("en", "zh-CN") packs for test isolation.
 */
export function resetLocaleRegistryForTests(): void {
  resetAllowedLocaleCodesForTests();
  seedBuiltinLocales();
}

/**
 * Returns metadata for all currently registered locale packs.
 */
export function listRegisteredLocaleOptions(): readonly LocaleOptionMeta[] {
  return [...LOCALE_REGISTRY.values()].map((entry) => ({ ...entry.meta }));
}

/**
 * Checks whether a locale identifier is registered in the active locale registry.
 */
export function isRegisteredLocale(locale: string): boolean {
  if (typeof locale !== "string") {
    return false;
  }
  return findRegisteredKey(locale) !== undefined;
}

/**
 * Normalizes a host-provided BCP-47 locale string deterministically without sniffing browser globals.
 * Maps zh / zh-* variants to "zh-CN" when registered, matches base subtags, and falls back to "en".
 */
export function normalizeHostLocale(
  rawLocale: string | undefined,
  registeredLocales?: readonly string[],
): string {
  const locales = registeredLocales ?? [...LOCALE_REGISTRY.keys()];
  if (!rawLocale || typeof rawLocale !== "string") {
    return "en";
  }
  const normalized = rawLocale.trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) {
    return "en";
  }

  const exact = locales.find((loc) => loc.toLowerCase() === normalized);
  if (exact) {
    return exact;
  }

  if (normalized === "zh" || normalized.startsWith("zh-")) {
    const zhCn = locales.find((loc) => loc.toLowerCase() === "zh-cn");
    return zhCn ?? "en";
  }

  const baseTag = normalized.split("-")[0];
  if (baseTag) {
    const baseMatch = locales.find((loc) => loc.toLowerCase() === baseTag);
    if (baseMatch) {
      return baseMatch;
    }
  }

  return "en";
}

/**
 * Resolves the active effective locale from persisted user preference and hostContext.locale.
 */
export function resolveEffectiveLocale(
  pref: UiLocalePref | undefined,
  hostLocale: string | undefined,
  registeredLocales?: readonly string[],
): string {
  const locales = registeredLocales ?? [...LOCALE_REGISTRY.keys()];
  if (!pref || pref === "auto") {
    return normalizeHostLocale(hostLocale, locales);
  }
  return normalizeHostLocale(pref, locales);
}

/**
 * Substitutes `{param}` placeholders in a translation template using plain text replacement.
 */
export function interpolateMessage(template: string, params?: I18nParams): string {
  if (typeof template !== "string") {
    return "";
  }
  if (!params || typeof params !== "object") {
    return template;
  }
  return template.replace(PLACEHOLDER_RE, (fullMatch, key: string) => {
    const value = Object.hasOwn(params, key) ? params[key] : undefined;
    return value !== undefined ? String(value) : fullMatch;
  });
}

/**
 * Creates a translator bound to `effectiveLocale` with deterministic fallback to `enMessages`.
 */
export function createTranslator(effectiveLocale: string): I18nTranslator {
  const resolvedId = normalizeHostLocale(effectiveLocale);
  const entry = LOCALE_REGISTRY.get(resolvedId);
  const catalog = entry?.catalog;

  return (key: I18nKey, params?: I18nParams): string => {
    const template =
      (catalog && Object.hasOwn(catalog, key) ? catalog[key] : undefined) ??
      (Object.hasOwn(enMessages, key) ? enMessages[key] : undefined);
    if (typeof template !== "string") {
      return String(key);
    }
    return interpolateMessage(template, params);
  };
}
