export { enMessages } from "./locales/en";
export { zhCnMessages } from "./locales/zh-CN";
export {
  createTranslator,
  interpolateMessage,
  isRegisteredLocale,
  listRegisteredLocaleOptions,
  normalizeHostLocale,
  registerLocalePack,
  resetLocaleRegistryForTests,
  resolveEffectiveLocale,
  unregisterLocalePack,
} from "./registry";
export type {
  BuiltinLocale,
  I18nKey,
  I18nParams,
  I18nTranslator,
  LocaleOptionMeta,
  TranslationCatalog,
  UiLocalePref,
} from "./types";
