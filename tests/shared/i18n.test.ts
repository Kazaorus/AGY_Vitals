import { afterEach, describe, expect, it } from "vitest";
import type { HygieneRuleValidationErrorCode } from "../../src/shared";
import {
  createTranslator,
  enMessages,
  type I18nKey,
  interpolateMessage,
  isRegisteredLocale,
  listRegisteredLocaleOptions,
  normalizeHostLocale,
  registerLocalePack,
  resetLocaleRegistryForTests,
  resolveEffectiveLocale,
  unregisterLocalePack,
  zhCnMessages,
} from "../../src/shared/i18n";
import { isUiPrefs, type UiPrefs, validateUiPrefsPatch } from "../../src/shared/types";

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)];
  return matches.map((m) => m[1] ?? "").sort();
}

describe("i18n catalogs & engine", () => {
  afterEach(() => {
    resetLocaleRegistryForTests();
  });

  it("maintains 100% key parity, non-empty strings, and placeholder parity between en and zh-CN", () => {
    const enKeys = Object.keys(enMessages).sort();
    const zhKeys = Object.keys(zhCnMessages).sort();

    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(150);

    for (const key of enKeys as I18nKey[]) {
      const enVal = enMessages[key];
      const zhVal = zhCnMessages[key];

      expect(typeof enVal).toBe("string");
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(typeof zhVal).toBe("string");
      expect(zhVal.trim().length).toBeGreaterThan(0);

      expect(extractPlaceholders(zhVal)).toEqual(extractPlaceholders(enVal));
    }

    expect(zhCnMessages["task.quiet"]).toBe("静默 {duration}");
    expect(zhCnMessages["duration.seconds"]).toBe("{seconds}秒");
    expect(zhCnMessages["duration.minutesSeconds"]).toBe("{minutes}分{seconds}秒");
    expect(zhCnMessages["duration.hoursMinutes"]).toBe("{hours}时{minutes}分");
    expect(enMessages["header.toggleInsights"]).toBe("Toggle Insights");
    expect(zhCnMessages["header.toggleInsights"]).toBe("切换统计洞察");
    expect(enMessages["insights.title"]).toBe("Reliability Insights");
    expect(zhCnMessages["insights.title"]).toBe("可靠性统计洞察");
    expect(extractPlaceholders(zhCnMessages["insights.clearConfirm.body"])).toEqual(["auditFile"]);
  });

  it("covers Phase 12 WSL2 guest badge and drawer summary keys with symmetric interpolation", () => {
    const tEn = createTranslator("en");
    const tZh = createTranslator("zh-CN");

    expect(tEn("boundary.wsl_active_compute")).toBe("WSL2 active compute");
    expect(tZh("boundary.wsl_active_compute")).toBe("WSL2 活跃计算");
    expect(tEn("boundary.wsl_remote_wait")).toBe("WSL2 remote wait");
    expect(tZh("boundary.wsl_remote_wait")).toBe("WSL2 远端等待");
    expect(tEn("boundary.wsl_non_interactive_wait")).toBe("WSL2 non-interactive wait");
    expect(tZh("boundary.wsl_non_interactive_wait")).toBe("WSL2 非交互等待");
    expect(tEn("boundary.wsl_stdin_blocked")).toBe("WSL2 probe: stdin blocked");
    expect(tZh("boundary.wsl_stdin_blocked")).toBe("WSL2 探针确认 stdin 阻塞");

    expect(tEn("drawer.healthWslDistro", { distro: "Ubuntu-24.04" })).toBe("WSL2 Ubuntu-24.04");
    expect(tZh("drawer.healthWslDistro", { distro: "Ubuntu-24.04" })).toBe("WSL2 Ubuntu-24.04");
    expect(tEn("drawer.healthWslLeaf", { comm: "python3", pid: 4210 })).toBe("python3 (PID 4210)");
    expect(tZh("drawer.healthWslLeaf", { comm: "python3", pid: 4210 })).toBe("python3 (PID 4210)");
    expect(tEn("drawer.healthWslWchan", { wchan: "pipe_read" })).toBe("wchan pipe_read");
    expect(tZh("drawer.healthWslWchan", { wchan: "pipe_read" })).toBe("wchan pipe_read");
    expect(tEn("drawer.healthWslStdin", { stdinKind: "dev_null" })).toBe("stdin dev_null");
    expect(tZh("drawer.healthWslStdin", { stdinKind: "dev_null" })).toBe("stdin dev_null");
    expect(tEn("drawer.healthWslTcp", { tcpCount: 2 })).toBe("2 TCP");
    expect(tZh("drawer.healthWslTcp", { tcpCount: 2 })).toBe("2 个活跃 TCP");
    expect(tEn("drawer.healthWslFallback", { status: "timeout" })).toBe(
      "WSL2 probe fallback (timeout); keeping cross-boundary guard",
    );
    expect(tZh("drawer.healthWslFallback", { status: "timeout" })).toBe(
      "WSL2 探针回退（timeout），沿用跨界保护",
    );
  });

  it("covers Phase 10 rules.*, header rules, insights warn placeholder, and all HygieneRuleValidationErrorCode keys symmetrically", () => {
    const enCatalog = enMessages as Record<string, string>;
    const zhCatalog = zhCnMessages as Record<string, string>;

    expect(enMessages["header.toggleRules"]).toBe("Toggle Rules");
    expect(zhCnMessages["header.toggleRules"]).toBe("切换防呆规则");
    expect(enMessages["header.refreshRules"]).toBe("Refresh Rules");
    expect(zhCnMessages["header.refreshRules"]).toBe("刷新防呆规则");

    expect(enMessages["insights.kpi.governanceBlocksSub"]).toBe(
      "deny {deny} · rewrite {overwrite} · warn {warn} · rescue {rescued}",
    );
    expect(zhCnMessages["insights.kpi.governanceBlocksSub"]).toBe(
      "拦截 {deny} · 改写 {overwrite} · 告警 {warn} · 救援 {rescued}",
    );
    expect(extractPlaceholders(enMessages["insights.kpi.governanceBlocksSub"])).toEqual([
      "deny",
      "overwrite",
      "rescued",
      "warn",
    ]);

    expect(enMessages["insights.patterns.actions.draftRule"]).toBe("Draft Rule");
    expect(zhCnMessages["insights.patterns.actions.draftRule"]).toBe("草拟防呆规则");
    expect(enMessages["rules.title"]).toBeTruthy();
    expect(zhCnMessages["rules.title"]).toBeTruthy();

    const validationCodes: readonly HygieneRuleValidationErrorCode[] = [
      "INVALID_INPUT",
      "INVALID_SLUG",
      "RESERVED_ID",
      "DUPLICATE_RULE_ID",
      "PACK_LIMIT_EXCEEDED",
      "TOTAL_RULE_LIMIT_EXCEEDED",
      "PACK_RULES_EMPTY",
      "PACK_RULES_LIMIT_EXCEEDED",
      "INVALID_PACK_METADATA",
      "INVALID_MATCHER",
      "INVALID_SEVERITY",
      "INVALID_RULE_FIELDS",
      "PATTERN_EMPTY",
      "PATTERN_TOO_LONG",
      "MESSAGE_EMPTY",
      "MESSAGE_TOO_LONG",
      "EXEMPTIONS_LIMIT_EXCEEDED",
      "EXEMPTION_INVALID",
      "EXEMPTION_TOO_LONG",
      "REGEX_INVALID_FLAGS",
      "REGEX_SYNTAX_ERROR",
      "REGEX_BACKREFERENCE_FORBIDDEN",
      "REGEX_LOOKAROUND_FORBIDDEN",
      "REGEX_NESTED_QUANTIFIER",
      "REGEX_AMBIGUOUS_ALTERNATION",
      "REGEX_QUANTIFIER_BOUND_TOO_LARGE",
    ];

    for (const code of validationCodes) {
      const key = `rules.validation.${code}`;
      expect(typeof enCatalog[key]).toBe("string");
      expect((enCatalog[key] ?? "").trim().length).toBeGreaterThan(0);
      expect(typeof zhCatalog[key]).toBe("string");
      expect((zhCatalog[key] ?? "").trim().length).toBeGreaterThan(0);
    }
  });

  it("normalizes BCP-47 host locales deterministically without browser sniffing", () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, "en"],
      ["", "en"],
      ["   ", "en"],
      ["en", "en"],
      ["en-US", "en"],
      ["zh", "zh-CN"],
      ["zh-CN", "zh-CN"],
      ["zh_CN", "zh-CN"],
      ["ZH-hans-cn", "zh-CN"],
      ["zh-TW", "zh-CN"],
      ["zh-HK", "zh-CN"],
      ["fr-FR", "en"],
      ["unknown-x-private", "en"],
    ];

    for (const [input, expected] of cases) {
      expect(normalizeHostLocale(input)).toBe(expected);
    }
  });

  it("resolves effective locale from user pref and hostContext.locale", () => {
    expect(resolveEffectiveLocale(undefined, undefined)).toBe("en");
    expect(resolveEffectiveLocale("auto", undefined)).toBe("en");
    expect(resolveEffectiveLocale("auto", "zh-CN")).toBe("zh-CN");
    expect(resolveEffectiveLocale("auto", "zh_HK")).toBe("zh-CN");
    expect(resolveEffectiveLocale("auto", "fr-FR")).toBe("en");

    expect(resolveEffectiveLocale("en", "zh-CN")).toBe("en");
    expect(resolveEffectiveLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(resolveEffectiveLocale("zh_cn", "en-US")).toBe("zh-CN");
  });

  it("interpolates placeholders safely and falls back missing params or partial locales to en", () => {
    expect(interpolateMessage("Showing {matched} of {total} tasks")).toBe(
      "Showing {matched} of {total} tasks",
    );
    expect(
      interpolateMessage("Showing {matched} of {total} tasks", {
        matched: 3,
        total: 10,
      }),
    ).toBe("Showing 3 of 10 tasks");
    expect(
      interpolateMessage("Retry in {seconds}s", {
        seconds: undefined as unknown as number,
      }),
    ).toBe("Retry in {seconds}s");

    const tEn = createTranslator("en");
    expect(tEn("surface.aux_pane")).toBe("Session");
    expect(tEn("workspace.scope.allSessions", { count: 7 })).toBe("All Sessions (7)");

    const tZh = createTranslator("zh-CN");
    expect(tZh("surface.aux_pane")).toBe("会话");
    expect(tZh("task.quiet", { duration: tZh("duration.seconds", { seconds: 57 }) })).toBe(
      "静默 57秒",
    );

    const tUnknown = createTranslator("de-DE");
    expect(tUnknown("surface.global")).toBe("Global");

    // Dynamic unknown keys or Object.prototype property names with params never throw
    expect(tEn("nonexistent.dynamic.key" as unknown as I18nKey, { count: 3 })).toBe(
      "nonexistent.dynamic.key",
    );
    expect(tZh("toString" as unknown as I18nKey, { count: 1 })).toBe("toString");
    expect(tEn("constructor" as unknown as I18nKey, { value: "x" })).toBe("constructor");
    expect(interpolateMessage("Value {toString}", { count: 1 })).toBe("Value {toString}");
    expect(interpolateMessage(undefined as unknown as string, { count: 1 })).toBe("");
  });

  it("supports registerLocalePack, unregisterLocalePack, and resetLocaleRegistryForTests safely", () => {
    const originalSurfaceEn = enMessages["surface.aux_pane"];

    registerLocalePack(
      "ja",
      {
        "surface.aux_pane": "セッション",
      },
      { nativeLabel: "日本語" },
    );

    expect(isRegisteredLocale("ja")).toBe(true);
    expect(normalizeHostLocale("ja")).toBe("ja");
    expect(normalizeHostLocale("ja-JP")).toBe("ja");
    expect(resolveEffectiveLocale("ja", "en-US")).toBe("ja");
    expect(listRegisteredLocaleOptions().map((opt) => opt.id)).toContain("ja");

    const tJa = createTranslator("ja");
    expect(tJa("surface.aux_pane")).toBe("セッション");
    // Missing keys in partial pack fall back deterministically to enMessages
    expect(tJa("surface.global")).toBe("Global");
    expect(enMessages["surface.aux_pane"]).toBe(originalSurfaceEn);

    // Built-in locales cannot be unregistered
    expect(unregisterLocalePack("en")).toBe(false);
    expect(unregisterLocalePack("zh-CN")).toBe(false);

    // Extension pack can be unregistered cleanly
    expect(unregisterLocalePack("ja")).toBe(true);
    expect(isRegisteredLocale("ja")).toBe(false);
    expect(normalizeHostLocale("ja")).toBe("en");
  });

  it("synchronizes registerLocalePack and unregisterLocalePack with shared/types allowlist", () => {
    const basePrefs: UiPrefs = {
      schemaVersion: 1,
      updatedAt: "2026-12-02T08:00:00Z",
      silenceThresholdMs: 15_000,
      deadlockConfirmMs: 30_000,
      autoFollowDefault: true,
      wrapLinesDefault: true,
      autoEscalateEnabled: false,
      governanceStrictPreToolUse: true,
      defaultHealthFilter: "all",
      collapseTerminalDefault: true,
      locale: "auto",
    };

    expect(isUiPrefs({ ...basePrefs, locale: "ja" })).toBe(false);
    const beforeRegister = validateUiPrefsPatch(basePrefs, { locale: "ja" });
    expect(beforeRegister.ok).toBe(false);
    if (!beforeRegister.ok) {
      expect(beforeRegister.errors[0]?.code).toBe("INVALID_LOCALE_PREF");
    }

    registerLocalePack("ja", { "surface.aux_pane": "セッション" }, { nativeLabel: "日本語" });
    expect(isUiPrefs({ ...basePrefs, locale: "ja" })).toBe(true);
    const afterRegister = validateUiPrefsPatch(basePrefs, { locale: "ja" });
    expect(afterRegister.ok).toBe(true);
    if (afterRegister.ok) {
      expect(afterRegister.value.locale).toBe("ja");
    }

    expect(unregisterLocalePack("ja")).toBe(true);
    expect(isUiPrefs({ ...basePrefs, locale: "ja" })).toBe(false);
    const afterUnregister = validateUiPrefsPatch(basePrefs, { locale: "ja" });
    expect(afterUnregister.ok).toBe(false);
    if (!afterUnregister.ok) {
      expect(afterUnregister.errors[0]?.code).toBe("INVALID_LOCALE_PREF");
    }
  });
});
