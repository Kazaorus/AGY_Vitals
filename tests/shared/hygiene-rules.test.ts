import { describe, expect, it } from "vitest";
import {
  BUILTIN_RULE_IDS,
  LOCAL_CUSTOM_PACK_ID,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_RULE_CONFLICTS,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACKS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  PRE_TOOL_ALLOW_MARKER,
} from "../../src/shared/constants";
import {
  BUILTIN_HYGIENE_RULES,
  COMMUNITY_EXAMPLE_RULE_PACK,
  type CustomHygieneRule,
  compileActiveRulesIndex,
  deriveDraftRuleFromHangPattern,
  detectRuleConflicts,
  detectRuleConflictsWithSummary,
  evaluateHygieneRulesDryRun,
  type RulePack,
  validateCustomHygieneRule,
  validateRulePack,
  validateRulePackCollection,
  validateRulePackSlug,
  validateSafeRegexPattern,
} from "../../src/shared/hygiene-rules";
import type { HangPatternProfileEntry } from "../../src/shared/types";

function makeRule(overrides: Partial<CustomHygieneRule> = {}): CustomHygieneRule {
  return {
    id: "sample-rule",
    enabled: true,
    matcher: "commandPrefix",
    pattern: "pip install",
    severity: "warn",
    message: "Pass --no-input or -r requirements.txt.",
    ...overrides,
  };
}

function makePack(overrides: Partial<RulePack> = {}): RulePack {
  return {
    schemaVersion: 1,
    id: "custom-pack",
    name: "Custom Pack",
    version: "1.0.0",
    enabled: true,
    rules: [makeRule()],
    ...overrides,
  };
}

describe("validateRulePackSlug (D-11, encoding & Windows NTFS safety)", () => {
  it("accepts valid ASCII lowercase slugs up to exact max length", () => {
    expect(validateRulePackSlug("a", "pack")).toEqual({ ok: true, value: "a" });
    expect(validateRulePackSlug("local-custom", "pack")).toEqual({
      ok: true,
      value: "local-custom",
    });
    expect(validateRulePackSlug("cli_pack-01", "pack")).toEqual({
      ok: true,
      value: "cli_pack-01",
    });
    expect(validateRulePackSlug("a".repeat(48), "pack")).toEqual({
      ok: true,
      value: "a".repeat(48),
    });

    expect(validateRulePackSlug("r", "rule")).toEqual({ ok: true, value: "r" });
    expect(validateRulePackSlug("pip_install-01", "rule")).toEqual({
      ok: true,
      value: "pip_install-01",
    });
    expect(validateRulePackSlug("a".repeat(64), "rule")).toEqual({
      ok: true,
      value: "a".repeat(64),
    });
  });

  it("rejects reserved packId 'builtin' and all 5 BUILTIN_RULE_IDS", () => {
    const builtinPack = validateRulePackSlug("builtin", "pack");
    expect(builtinPack.ok).toBe(false);
    if (!builtinPack.ok) {
      expect(builtinPack.errorCode).toBe("RESERVED_ID");
    }

    for (const builtinRuleId of BUILTIN_RULE_IDS) {
      const res = validateRulePackSlug(builtinRuleId, "rule");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("RESERVED_ID");
      }
    }
  });

  it("rejects Windows NTFS reserved device names, path separators, non-ASCII, uppercase, and overlength slugs", () => {
    const ntfsReserved = [
      "con",
      "CON",
      "prn",
      "PRN",
      "aux",
      "AUX",
      "nul",
      "NUL",
      "com1",
      "COM9",
      "lpt1",
      "LPT9",
    ];
    for (const name of ntfsReserved) {
      const res = validateRulePackSlug(name, "pack");
      expect(res.ok, `expected pack slug '${name}' to be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("INVALID_SLUG");
      }
    }

    const invalidInputs = [
      "",
      "   ",
      "-leading-dash",
      "_leading-underscore",
      "UpperCase",
      "../traversal",
      "pack/sub",
      "pack\\sub",
      "规则包",
      "a".repeat(49),
    ];
    for (const bad of invalidInputs) {
      const res = validateRulePackSlug(bad, "pack");
      expect(res.ok, `expected pack slug '${bad}' to be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("INVALID_SLUG");
      }
    }

    const tooLongRule = validateRulePackSlug("a".repeat(65), "rule");
    expect(tooLongRule.ok).toBe(false);
    if (!tooLongRule.ok) {
      expect(tooLongRule.errorCode).toBe("INVALID_SLUG");
    }
  });
});

describe("validateRulePack & validateCustomHygieneRule capacity bounds and empty/null rejection (D-12)", () => {
  it("accepts exact capacity boundaries and rejects every cap + 1", () => {
    // 1. Pattern length: 256 UTF-16 chars passes (including surrogate pair), 257 fails
    const exact256 = `${"a".repeat(254)}😀`;
    expect(exact256.length).toBe(MAX_RULE_PATTERN_CHARS);
    expect(
      validateCustomHygieneRule(makeRule({ matcher: "substring", pattern: exact256 })).ok,
    ).toBe(true);

    const over257 = `${"a".repeat(255)}😀`;
    expect(over257.length).toBe(MAX_RULE_PATTERN_CHARS + 1);
    const patternTooLong = validateCustomHygieneRule(
      makeRule({ matcher: "substring", pattern: over257 }),
    );
    expect(patternTooLong.ok).toBe(false);
    if (!patternTooLong.ok) {
      expect(patternTooLong.issues.some((i) => i.errorCode === "PATTERN_TOO_LONG")).toBe(true);
    }

    // 2. Message length: 240 chars passes, 241 fails
    expect(
      validateCustomHygieneRule(makeRule({ message: "m".repeat(MAX_RULE_MESSAGE_CHARS) })).ok,
    ).toBe(true);
    const msgTooLong = validateCustomHygieneRule(
      makeRule({ message: "m".repeat(MAX_RULE_MESSAGE_CHARS + 1) }),
    );
    expect(msgTooLong.ok).toBe(false);
    if (!msgTooLong.ok) {
      expect(msgTooLong.issues.some((i) => i.errorCode === "MESSAGE_TOO_LONG")).toBe(true);
    }

    // 3. Exemptions count (8 pass, 9 fail) & exemption length (128 pass, 129 fail)
    const eightExemptions = Array.from({ length: MAX_RULE_EXEMPTIONS }, (_, idx) => ({
      matcher: "substring" as const,
      pattern: idx === 0 ? "e".repeat(MAX_EXEMPTION_PATTERN_CHARS) : `--ok-${idx}`,
    }));
    expect(validateCustomHygieneRule(makeRule({ exemptions: eightExemptions })).ok).toBe(true);

    const nineExemptions = [
      ...eightExemptions,
      { matcher: "substring" as const, pattern: "--extra" },
    ];
    const exCountErr = validateCustomHygieneRule(makeRule({ exemptions: nineExemptions }));
    expect(exCountErr.ok).toBe(false);
    if (!exCountErr.ok) {
      expect(exCountErr.issues.some((i) => i.errorCode === "EXEMPTIONS_LIMIT_EXCEEDED")).toBe(true);
    }

    const exTooLongErr = validateCustomHygieneRule(
      makeRule({
        exemptions: [
          { matcher: "substring", pattern: "e".repeat(MAX_EXEMPTION_PATTERN_CHARS + 1) },
        ],
      }),
    );
    expect(exTooLongErr.ok).toBe(false);
    if (!exTooLongErr.ok) {
      expect(exTooLongErr.issues.some((i) => i.errorCode === "EXEMPTION_TOO_LONG")).toBe(true);
    }

    // 4. Single pack rules limit: 50 pass, 51 fail
    const fiftyRules = Array.from({ length: MAX_RULES_PER_PACK }, (_, i) =>
      makeRule({ id: `rule-${i}`, pattern: `cmd-${i}` }),
    );
    expect(validateRulePack(makePack({ rules: fiftyRules })).ok).toBe(true);

    const fiftyOneRules = [...fiftyRules, makeRule({ id: "rule-50", pattern: "cmd-50" })];
    const packRulesErr = validateRulePack(makePack({ rules: fiftyOneRules }));
    expect(packRulesErr.ok).toBe(false);
    if (!packRulesErr.ok) {
      expect(packRulesErr.issues.some((i) => i.errorCode === "PACK_RULES_LIMIT_EXCEEDED")).toBe(
        true,
      );
    }

    // 5. Collection limits: 20 packs pass, 21 fail; 200 total rules pass, 201 fail
    const twentyPacks = Array.from({ length: MAX_RULE_PACKS }, (_, pIdx) =>
      makePack({
        id: `pack-${String(pIdx).padStart(2, "0")}`,
        rules: Array.from({ length: 10 }, (_, rIdx) =>
          makeRule({ id: `r-${rIdx}`, pattern: `cmd-${pIdx}-${rIdx}` }),
        ),
      }),
    );
    expect(twentyPacks.reduce((sum, p) => sum + p.rules.length, 0)).toBe(MAX_TOTAL_CUSTOM_RULES);
    expect(validateRulePackCollection(twentyPacks).ok).toBe(true);

    const twentyOnePacks = [
      ...twentyPacks.slice(0, 19),
      makePack({ id: "pack-19", rules: [makeRule({ id: "r-0", pattern: "x0" })] }),
      makePack({ id: "pack-20", rules: [makeRule({ id: "r-0", pattern: "x1" })] }),
    ];
    const packCapErr = validateRulePackCollection(twentyOnePacks);
    expect(packCapErr.ok).toBe(false);
    if (!packCapErr.ok) {
      expect(packCapErr.issues.some((i) => i.errorCode === "PACK_LIMIT_EXCEEDED")).toBe(true);
    }

    const twoHundredOnePacks = [
      ...twentyPacks.slice(0, 3),
      makePack({
        id: "pack-overflow",
        rules: Array.from({ length: MAX_RULES_PER_PACK }, (_, rIdx) =>
          makeRule({ id: `over-${rIdx}`, pattern: `over-${rIdx}` }),
        ),
      }),
      ...Array.from({ length: 4 }, (_, i) =>
        makePack({
          id: `pack-b-${i}`,
          rules: Array.from({ length: i === 0 ? 31 : 30 }, (_, rIdx) =>
            makeRule({ id: `b-${rIdx}`, pattern: `b-${i}-${rIdx}` }),
          ),
        }),
      ),
    ];
    expect(twoHundredOnePacks.reduce((sum, p) => sum + p.rules.length, 0)).toBe(
      MAX_TOTAL_CUSTOM_RULES + 1,
    );
    const totalCapErr = validateRulePackCollection(twoHundredOnePacks);
    expect(totalCapErr.ok).toBe(false);
    if (!totalCapErr.ok) {
      expect(totalCapErr.issues.some((i) => i.errorCode === "TOTAL_RULE_LIMIT_EXCEEDED")).toBe(
        true,
      );
    }
  });

  it("rejects null, non-objects, empty pattern/message, duplicate ruleId, and empty rules on import while allowing empty local-custom when requested", () => {
    for (const invalid of [null, undefined, "bad", 42, []]) {
      const packRes = validateRulePack(invalid);
      expect(packRes.ok).toBe(false);
      if (!packRes.ok) {
        expect(packRes.issues[0]?.errorCode).toBe("INVALID_INPUT");
      }

      const ruleRes = validateCustomHygieneRule(invalid);
      expect(ruleRes.ok).toBe(false);
      if (!ruleRes.ok) {
        expect(ruleRes.issues[0]?.errorCode).toBe("INVALID_INPUT");
      }
    }

    const emptyPattern = validateCustomHygieneRule(makeRule({ pattern: "   " }));
    expect(emptyPattern.ok).toBe(false);
    if (!emptyPattern.ok) {
      expect(emptyPattern.issues.some((i) => i.errorCode === "PATTERN_EMPTY")).toBe(true);
    }

    const emptyMessage = validateCustomHygieneRule(makeRule({ message: "" }));
    expect(emptyMessage.ok).toBe(false);
    if (!emptyMessage.ok) {
      expect(emptyMessage.issues.some((i) => i.errorCode === "MESSAGE_EMPTY")).toBe(true);
    }

    // Empty rules array rejected on import (for both custom packs and local-custom without allowEmptyRules)
    const emptyImport = validateRulePack(makePack({ id: "imported-empty", rules: [] }));
    expect(emptyImport.ok).toBe(false);
    if (!emptyImport.ok) {
      expect(emptyImport.issues.some((i) => i.errorCode === "PACK_RULES_EMPTY")).toBe(true);
    }

    const emptyNonLocalWithFlag = validateRulePack(makePack({ id: "other-pack", rules: [] }), {
      allowEmptyRules: true,
    });
    expect(emptyNonLocalWithFlag.ok).toBe(false);

    // Only local-custom with allowEmptyRules: true is allowed to have 0 rules after deletion
    const emptyLocalAllowed = validateRulePack(makePack({ id: LOCAL_CUSTOM_PACK_ID, rules: [] }), {
      allowEmptyRules: true,
    });
    expect(emptyLocalAllowed.ok).toBe(true);

    // Duplicate rule IDs inside a pack
    const dupPack = validateRulePack(
      makePack({
        rules: [
          makeRule({ id: "dup-id", pattern: "npm init" }),
          makeRule({ id: "dup-id", pattern: "yarn init" }),
        ],
      }),
    );
    expect(dupPack.ok).toBe(false);
    if (!dupPack.ok) {
      expect(dupPack.issues.some((i) => i.errorCode === "DUPLICATE_RULE_ID")).toBe(true);
    }

    // String shorthand exemptions normalize cleanly
    const normalized = validateCustomHygieneRule({
      ...makeRule(),
      exemptions: ["--yes", "-Wait"],
    });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.value.exemptions).toEqual([
        { matcher: "substring", pattern: "--yes" },
        { matcher: "substring", pattern: "-Wait" },
      ]);
    }
  });
});

describe("validateSafeRegexPattern static ReDoS guard (D-12)", () => {
  it("accepts safe regex patterns with escaped metacharacters, character classes, and whitelisted flags", () => {
    const validCases: Array<[string, string | undefined, string]> = [
      [String.raw`\[a+\]`, undefined, ""],
      [String.raw`a\++`, "i", "i"],
      [String.raw`^pip\s+install`, "im", "im"],
      [String.raw`^npm\s+init\b`, "mi", "im"],
      [String.raw`(?:^|\s)-r\s`, "i", "i"],
      ["(?:foo|bar)+", "", ""],
      ["[a+*?()]+", "m", "m"],
      ["a{1,100}", undefined, ""],
    ];

    for (const [pattern, flags, expectedFlags] of validCases) {
      const res = validateSafeRegexPattern(pattern, flags);
      expect(res.ok, `expected '${pattern}' (flags=${String(flags)}) to pass`).toBe(true);
      if (res.ok) {
        expect(res.normalizedFlags).toBe(expectedFlags);
      }
    }
  });

  it("rejects nested quantifiers, backreferences, lookarounds, ambiguous alternations, huge bounds, non-whitelisted flags, and syntax errors", () => {
    const negativeCases: Array<[string, string | undefined, string]> = [
      ["(a+)+", "", "REGEX_NESTED_QUANTIFIER"],
      ["(.*a)*", "", "REGEX_NESTED_QUANTIFIER"],
      ["([a-z]+){2,}", "", "REGEX_NESTED_QUANTIFIER"],
      ["((?:a|b)+)+", "", "REGEX_NESTED_QUANTIFIER"],
      ["(a{1,5}){2,}", "", "REGEX_NESTED_QUANTIFIER"],
      [String.raw`(a)\1`, "", "REGEX_BACKREFERENCE_FORBIDDEN"],
      [String.raw`(?<x>a)\k<x>`, "", "REGEX_BACKREFERENCE_FORBIDDEN"],
      ["(?=foo)bar", "", "REGEX_LOOKAROUND_FORBIDDEN"],
      ["(?!foo)bar", "", "REGEX_LOOKAROUND_FORBIDDEN"],
      ["(?<=foo)bar", "", "REGEX_LOOKAROUND_FORBIDDEN"],
      ["(?<!foo)bar", "", "REGEX_LOOKAROUND_FORBIDDEN"],
      ["(a|ab)+", "", "REGEX_AMBIGUOUS_ALTERNATION"],
      ["(foo|foobar)+", "i", "REGEX_AMBIGUOUS_ALTERNATION"],
      ["(|a)+", "", "REGEX_AMBIGUOUS_ALTERNATION"],
      ["(a*|b)+", "", "REGEX_AMBIGUOUS_ALTERNATION"],
      ["a{1,101}", "", "REGEX_QUANTIFIER_BOUND_TOO_LARGE"],
      ["a{101,}", "", "REGEX_QUANTIFIER_BOUND_TOO_LARGE"],
      ["^npm", "g", "REGEX_INVALID_FLAGS"],
      ["^npm", "u", "REGEX_INVALID_FLAGS"],
      ["^npm", "y", "REGEX_INVALID_FLAGS"],
      ["^npm", "ig", "REGEX_INVALID_FLAGS"],
      ["[unclosed", "", "REGEX_SYNTAX_ERROR"],
    ];

    for (const [pattern, flags, expectedCode] of negativeCases) {
      const res = validateSafeRegexPattern(pattern, flags);
      expect(res.ok, `expected '${pattern}' (flags=${String(flags)}) to fail`).toBe(false);
      if (!res.ok) {
        expect(res.errorCode, `pattern='${pattern}'`).toBe(expectedCode);
      }
    }

    // Regex exemptions also pass through ReDoS guard
    const unsafeExemption = validateCustomHygieneRule(
      makeRule({
        exemptions: [{ matcher: "regex", pattern: "(a+)+" }],
      }),
    );
    expect(unsafeExemption.ok).toBe(false);
    if (!unsafeExemption.ok) {
      expect(unsafeExemption.issues.some((i) => i.errorCode === "REGEX_NESTED_QUANTIFIER")).toBe(
        true,
      );
    }
  });
});

describe("detectRuleConflicts & compileActiveRulesIndex (D-01, D-02)", () => {
  it("reports builtin_precedence, python_rewrite_order, duplicate_pattern, and prefix_shadow", () => {
    const packs: RulePack[] = [
      makePack({
        id: "alpha-pack",
        rules: [
          makeRule({
            id: "r-start-process",
            matcher: "commandPrefix",
            pattern: "Start-Process",
            severity: "warn",
          }),
          makeRule({
            id: "r-py-deny",
            matcher: "commandPrefix",
            pattern: "python",
            severity: "deny",
          }),
          makeRule({
            id: "r-pip-broad",
            matcher: "commandPrefix",
            pattern: "pip",
            severity: "deny",
          }),
          makeRule({
            id: "r-dup-a",
            matcher: "substring",
            pattern: "rm -rf /",
            severity: "deny",
          }),
        ],
      }),
      makePack({
        id: "beta-pack",
        rules: [
          makeRule({
            id: "r-py-warn",
            matcher: "commandPrefix",
            pattern: "pytest",
            severity: "warn",
          }),
          makeRule({
            id: "r-pip-install",
            matcher: "commandPrefix",
            pattern: "pip install",
            severity: "warn",
          }),
          makeRule({
            id: "r-dup-b",
            matcher: "substring",
            pattern: "RM -RF /",
            severity: "warn",
          }),
        ],
      }),
    ];

    const conflicts = detectRuleConflicts(packs);
    expect(
      conflicts.some((c) => c.kind === "builtin_precedence" && c.ruleId === "r-start-process"),
    ).toBe(true);
    expect(
      conflicts.some(
        (c) =>
          c.kind === "python_rewrite_order" && c.ruleId === "r-py-deny" && c.severity === "deny",
      ),
    ).toBe(true);
    expect(
      conflicts.some(
        (c) =>
          c.kind === "python_rewrite_order" && c.ruleId === "r-py-warn" && c.severity === "warn",
      ),
    ).toBe(true);
    expect(
      conflicts.some(
        (c) =>
          c.kind === "duplicate_pattern" &&
          c.packId === "beta-pack" &&
          c.ruleId === "r-dup-b" &&
          c.relatedRuleId === "alpha-pack/r-dup-a",
      ),
    ).toBe(true);
    expect(
      conflicts.some(
        (c) =>
          c.kind === "prefix_shadow" &&
          c.packId === "beta-pack" &&
          c.ruleId === "r-pip-install" &&
          c.relatedRuleId === "alpha-pack/r-pip-broad",
      ),
    ).toBe(true);
  });

  it("compiles compact { v: 1, d, w } index excluding disabled packs/rules and hint rules in deterministic packId order", () => {
    const packs: RulePack[] = [
      makePack({
        id: "zeta-pack",
        enabled: true,
        rules: [
          makeRule({ id: "z-hint", severity: "hint", pattern: "npm init" }),
          makeRule({
            id: "z-deny",
            severity: "deny",
            matcher: "regex",
            pattern: "^rm\\s+-rf",
            flags: "i",
            exemptions: [{ matcher: "substring", pattern: "--dry-run" }],
          }),
          makeRule({ id: "z-disabled", enabled: false, severity: "deny", pattern: "disabled" }),
        ],
      }),
      makePack({
        id: "disabled-pack",
        enabled: false,
        rules: [makeRule({ id: "off", severity: "deny", pattern: "should-not-appear" })],
      }),
      makePack({
        id: "alpha-pack",
        enabled: true,
        rules: [
          makeRule({
            id: "a-warn",
            severity: "warn",
            matcher: "commandPrefix",
            pattern: "pip install",
          }),
          makeRule({ id: "a-deny", severity: "deny", matcher: "substring", pattern: "danger-cmd" }),
        ],
      }),
    ];

    const index = compileActiveRulesIndex(packs);
    expect(index.v).toBe(1);
    expect(index.d).toEqual([
      {
        i: "alpha-pack/a-deny",
        k: 1,
        p: "danger-cmd",
        m: "Pass --no-input or -r requirements.txt.",
      },
      {
        i: "zeta-pack/z-deny",
        k: 2,
        p: "^rm\\s+-rf",
        f: "i",
        m: "Pass --no-input or -r requirements.txt.",
        e: [[0, "--dry-run"]],
      },
    ]);
    expect(index.w).toEqual([
      {
        i: "alpha-pack/a-warn",
        k: 0,
        p: "pip install",
        m: "Pass --no-input or -r requirements.txt.",
      },
    ]);
  });
});

describe("evaluateHygieneRulesDryRun, deriveDraftRuleFromHangPattern, BUILTIN_HYGIENE_RULES, and COMMUNITY_EXAMPLE_RULE_PACK (D-01, D-04, D-09, D-13, D-14)", () => {
  it("handles empty commands safely and evaluates full tiered precedence, exemptions, quotes, escape hatches, hints, and draftRule", () => {
    const packs: RulePack[] = [
      makePack({
        id: "cli-pack",
        rules: [
          makeRule({
            id: "deny-start-process",
            matcher: "commandPrefix",
            pattern: "Start-Process",
            severity: "deny",
            message: "Custom Start-Process rule",
          }),
          makeRule({
            id: "deny-py-eval",
            matcher: "substring",
            pattern: "-c",
            severity: "deny",
            message: "Avoid inline python -c.",
          }),
          makeRule({
            id: "warn-pip",
            matcher: "commandPrefix",
            pattern: "pip install",
            severity: "warn",
            message: "Prefer --no-input.",
            exemptions: [{ matcher: "substring", pattern: "--no-input" }],
          }),
          makeRule({
            id: "hint-npm",
            matcher: "commandPrefix",
            pattern: "npm",
            severity: "hint",
            message: "Consider --silent in CI.",
          }),
        ],
      }),
    ];

    // Empty command -> safe allow
    const emptyRes = evaluateHygieneRulesDryRun({ command: "   ", packs });
    expect(emptyRes.decision).toBe("allow");
    expect(emptyRes.winningMatch).toBeNull();
    expect(emptyRes.shadowedMatches).toEqual([]);
    expect(emptyRes.exemptedMatches).toEqual([]);
    expect(emptyRes.hintMatches).toEqual([]);

    // Built-in 4 hard denies beat custom deny, with custom deny listed in shadowedMatches
    const tier1Win = evaluateHygieneRulesDryRun({
      command: "Start-Process notepad.exe",
      packs,
    });
    expect(tier1Win.decision).toBe("deny");
    expect(tier1Win.matchedRuleId).toBe("start_process_detached");
    expect(tier1Win.shadowedMatches.some((m) => m.fullId === "cli-pack/deny-start-process")).toBe(
      true,
    );

    // Escape hatches: # agy-vitals:allow and strictMode: false
    const markerBypass = evaluateHygieneRulesDryRun({
      command: `Start-Process notepad.exe ${PRE_TOOL_ALLOW_MARKER}`,
      packs,
    });
    expect(markerBypass.decision).toBe("bypassed");
    expect(markerBypass.hasAllowMarker).toBe(true);
    expect(markerBypass.matchedRuleId).toBe("start_process_detached");

    const strictOffBypass = evaluateHygieneRulesDryRun({
      command: "python -c 'print(1)'",
      packs,
      strictMode: false,
    });
    expect(strictOffBypass.decision).toBe("bypassed");
    expect(strictOffBypass.strictMode).toBe(false);
    expect(strictOffBypass.matchedRuleId).toBe("cli-pack/deny-py-eval");

    // Custom deny beats python_unbuffered (Tier 2 > Tier 3)
    const tier2Win = evaluateHygieneRulesDryRun({
      command: "python -c 'print(1)'",
      packs,
    });
    expect(tier2Win.decision).toBe("deny");
    expect(tier2Win.matchedRuleId).toBe("cli-pack/deny-py-eval");
    expect(tier2Win.shadowedMatches.some((m) => m.fullId === "python_unbuffered")).toBe(true);

    // Built-in python_unbuffered beats custom warn (Tier 3 > Tier 4)
    const pyWarnPack = makePack({
      id: "py-warn",
      rules: [
        makeRule({
          id: "warn-python",
          matcher: "commandPrefix",
          pattern: "python",
          severity: "warn",
          message: "Python advisory",
        }),
      ],
    });
    const tier3Win = evaluateHygieneRulesDryRun({
      command: "python script.py",
      packs: [pyWarnPack],
    });
    expect(tier3Win.decision).toBe("rewritten");
    expect(tier3Win.matchedRuleId).toBe("python_unbuffered");
    expect(tier3Win.rewrittenCommand).toBe("$env:PYTHONUNBUFFERED='1'; python script.py");
    expect(tier3Win.shadowedMatches.some((m) => m.fullId === "py-warn/warn-python")).toBe(true);

    // Custom warn wins (Tier 4), exemptions skip match, quoted text ignored
    const warnWin = evaluateHygieneRulesDryRun({ command: "pip install requests", packs });
    expect(warnWin.decision).toBe("warn");
    expect(warnWin.matchedRuleId).toBe("cli-pack/warn-pip");

    const exempted = evaluateHygieneRulesDryRun({
      command: "pip install --no-input requests",
      packs,
    });
    expect(exempted.decision).toBe("allow");
    expect(exempted.exemptedMatches).toHaveLength(1);
    expect(exempted.exemptedMatches[0]?.fullId).toBe("cli-pack/warn-pip");
    expect(exempted.exemptedMatches[0]?.exemptionMatched).toBe("--no-input");

    const quotedIgnored = evaluateHygieneRulesDryRun({
      command: 'echo "pip install requests"',
      packs,
    });
    expect(quotedIgnored.decision).toBe("allow");
    expect(quotedIgnored.winningMatch).toBeNull();

    // Hint rules only populate hintMatches and keep decision 'allow'
    const hintOnly = evaluateHygieneRulesDryRun({ command: "npm test", packs });
    expect(hintOnly.decision).toBe("allow");
    expect(hintOnly.winningMatch).toBeNull();
    expect(hintOnly.hintMatches.some((m) => m.fullId === "cli-pack/hint-npm")).toBe(true);

    // Unsaved draftRule joins evaluation
    const withDraft = evaluateHygieneRulesDryRun({
      command: "cargo test --all",
      packs,
      draftRule: makeRule({
        id: "draft-cargo",
        matcher: "commandPrefix",
        pattern: "cargo test",
        severity: "warn",
        message: "Draft cargo warning",
      }),
    });
    expect(withDraft.decision).toBe("warn");
    expect(withDraft.matchedRuleId).toBe(`${LOCAL_CUSTOM_PACK_ID}/draft-cargo`);
  });

  it("derives safe warn-default drafts from HangPatternProfileEntry and validates builtin/community packs", () => {
    const pattern: HangPatternProfileEntry = {
      fingerprint: "pip install <PATH>",
      executable: "pip",
      sampleCommandRedacted: "pip install C:\\Users\\<USER>\\reqs.txt --token=<REDACTED>",
      dominantRootCause: "STDIN_BLOCKED",
      matchedRuleIds: [],
      totalHits: 5,
      deadlockCount: 4,
      zombieCount: 1,
      blockCount: 0,
      rescueCount: 2,
      lastSeenAt: "2026-12-03T10:00:00.000Z",
    };

    const draft = deriveDraftRuleFromHangPattern(pattern);
    expect(draft.severity).toBe("warn");
    expect(draft.enabled).toBe(true);
    expect(draft.matcher).toBe("commandPrefix");
    expect(draft.pattern).toBe("pip install");
    expect(draft.message).toContain("STDIN_BLOCKED");
    expect(validateCustomHygieneRule(draft).ok).toBe(true);

    // Fallback when executable is missing -> safe substring without placeholders
    const noExeDraft = deriveDraftRuleFromHangPattern({
      fingerprint: "<PATH> --watch <NUM>",
      executable: "",
      sampleCommandRedacted: "custom-runner --watch 8080",
      matchedRuleIds: [],
      totalHits: 2,
      deadlockCount: 2,
      zombieCount: 0,
      blockCount: 0,
      rescueCount: 0,
      lastSeenAt: "2026-12-03T10:00:00.000Z",
    });
    expect(noExeDraft.severity).toBe("warn");
    expect(validateCustomHygieneRule(noExeDraft).ok).toBe(true);

    // Built-in 5 read-only rules metadata
    expect(BUILTIN_HYGIENE_RULES).toHaveLength(5);
    expect(BUILTIN_HYGIENE_RULES.map((r) => r.id)).toEqual([...BUILTIN_RULE_IDS]);
    expect(BUILTIN_HYGIENE_RULES.every((r) => r.readonly === true)).toBe(true);

    // Built-in offline community example rule pack
    expect(COMMUNITY_EXAMPLE_RULE_PACK.id).toBe("community-cli-hygiene");
    expect(COMMUNITY_EXAMPLE_RULE_PACK.rules).toHaveLength(3);
    expect(new Set(COMMUNITY_EXAMPLE_RULE_PACK.rules.map((r) => r.matcher))).toEqual(
      new Set(["commandPrefix", "substring", "regex"]),
    );
    expect(COMMUNITY_EXAMPLE_RULE_PACK.rules.every((r) => (r.exemptions?.length ?? 0) > 0)).toBe(
      true,
    );
    expect(validateRulePack(COMMUNITY_EXAMPLE_RULE_PACK).ok).toBe(true);
  });

  it("rejects CR-01 ReDoS bypass vectors while preserving valid non-capturing and named capturing groups", () => {
    const bypassVectors: Array<[string, string | undefined, string[]]> = [
      ["((a|ab))+", undefined, ["REGEX_AMBIGUOUS_ALTERNATION"]],
      ["(?:a?a)+", undefined, ["REGEX_NESTED_QUANTIFIER"]],
      ["((?:a?)a)+", undefined, ["REGEX_NESTED_QUANTIFIER"]],
      ["(?:aa?)+", undefined, ["REGEX_NESTED_QUANTIFIER"]],
      ["(?i:a|A)+", undefined, ["REGEX_SYNTAX_ERROR"]],
      ["(?i-m:foo)+", undefined, ["REGEX_SYNTAX_ERROR"]],
      [String.raw`(\x61|a)+`, undefined, ["REGEX_AMBIGUOUS_ALTERNATION"]],
      [String.raw`(\u0061|a)+`, undefined, ["REGEX_AMBIGUOUS_ALTERNATION"]],
      [String.raw`(\u{61}|a)+`, undefined, ["REGEX_AMBIGUOUS_ALTERNATION"]],
      [String.raw`(\cA|\x01)+`, undefined, ["REGEX_AMBIGUOUS_ALTERNATION"]],
      [String.raw`(\p{L}|a)+`, undefined, ["REGEX_AMBIGUOUS_ALTERNATION"]],
      ["(?<=foo)bar", undefined, ["REGEX_LOOKAROUND_FORBIDDEN"]],
    ];

    for (const [pattern, flags, allowedCodes] of bypassVectors) {
      const res = validateSafeRegexPattern(pattern, flags);
      expect(res.ok, `expected ReDoS/extension vector '${pattern}' to fail`).toBe(false);
      if (!res.ok) {
        expect(allowedCodes).toContain(res.errorCode);
      }
    }

    const safeGroups: Array<[string, string | undefined]> = [
      ["(?:foo|bar)+", undefined],
      ["(?<cmd>npm|yarn)\\s+init", "i"],
      ["(?:a?b)+", undefined],
      ["(?:^|\\s)(?:-y|--yes)(?:\\s|$)", "i"],
      ["(?:a|ab)", undefined],
      ["(?:a?a)", undefined],
      [String.raw`^[\x41-\x5a]+$`, undefined],
    ];
    for (const [pattern, flags] of safeGroups) {
      const res = validateSafeRegexPattern(pattern, flags);
      expect(res.ok, `expected valid pattern '${pattern}' to pass`).toBe(true);
    }
  });

  it("preserves case for case-sensitive regex rules in detectRuleConflicts and bounds high-conflict outputs deterministically (CR-02, IN-02)", () => {
    const casePacks: RulePack[] = [
      makePack({
        id: "regex-case-pack",
        rules: [
          makeRule({
            id: "upper-foo",
            matcher: "regex",
            pattern: "^Foo",
            flags: "",
            severity: "deny",
          }),
          makeRule({
            id: "lower-foo",
            matcher: "regex",
            pattern: "^foo",
            flags: "",
            severity: "warn",
          }),
          makeRule({
            id: "ci-bar-a",
            matcher: "regex",
            pattern: "^Bar",
            flags: "i",
            severity: "deny",
          }),
          makeRule({
            id: "ci-bar-b",
            matcher: "regex",
            pattern: "^bar",
            flags: "i",
            severity: "warn",
          }),
        ],
      }),
    ];

    const caseConflicts = detectRuleConflicts(casePacks);
    expect(
      caseConflicts.some((c) => c.kind === "duplicate_pattern" && c.ruleId === "lower-foo"),
    ).toBe(false);
    expect(
      caseConflicts.some(
        (c) =>
          c.kind === "duplicate_pattern" &&
          c.ruleId === "ci-bar-b" &&
          c.relatedRuleId === "regex-case-pack/ci-bar-a",
      ),
    ).toBe(true);

    // 4 packs * 50 chained commandPrefix rules (200 total rules -> 19,900 prefix_shadow pairs)
    const chainedPacks: RulePack[] = Array.from({ length: 4 }, (_, pIdx) => {
      const severity = pIdx === 3 ? "deny" : pIdx === 2 ? "warn" : "hint";
      return makePack({
        id: `chain-pack-${pIdx}`,
        rules: Array.from({ length: MAX_RULES_PER_PACK }, (_, rIdx) => {
          const globalIdx = pIdx * MAX_RULES_PER_PACK + rIdx;
          const prefixTokens = Array.from({ length: globalIdx + 1 }, (__, tIdx) => `t${tIdx}`).join(
            " ",
          );
          return makeRule({
            id: `r-${String(globalIdx).padStart(3, "0")}`,
            matcher: "commandPrefix",
            pattern: prefixTokens,
            severity,
            message: `Chained prefix rule ${globalIdx}`,
          });
        }),
      });
    });

    const summary = detectRuleConflictsWithSummary(chainedPacks);
    expect(summary.conflicts).toHaveLength(MAX_RULE_CONFLICTS);
    expect(summary.conflictsTruncated).toBe(true);
    expect(summary.totalConflictCount).toBeGreaterThan(MAX_RULE_CONFLICTS);
    // Ordered deterministically by severity: deny > warn > hint
    const severities = summary.conflicts.map((c) => c.severity);
    const firstWarnIdx = severities.indexOf("warn");
    const lastDenyIdx = severities.lastIndexOf("deny");
    if (firstWarnIdx >= 0 && lastDenyIdx >= 0) {
      expect(lastDenyIdx).toBeLessThan(firstWarnIdx);
    }
  });
});
