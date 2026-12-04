import {
  BUILTIN_RULE_IDS,
  LOCAL_CUSTOM_PACK_ID,
  MAX_DENY_REASON_CHARS,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_REGEX_QUANTIFIER_BOUND,
  MAX_RULE_CONFLICTS,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACKS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  PRE_TOOL_ALLOW_MARKER,
  RESERVED_PACK_IDS,
} from "./constants";
import { redactLogForCopy } from "./redaction";
import type { HangPatternProfileEntry } from "./types";

export type BuiltinRuleId = (typeof BUILTIN_RULE_IDS)[number];

export type HygieneRuleMatcher = "commandPrefix" | "substring" | "regex";
export type HygieneRuleSeverity = "deny" | "warn" | "hint";
export type HygieneExemptionMatcher = "substring" | "regex";

export interface BuiltinHygieneRuleMeta {
  readonly id: BuiltinRuleId;
  readonly tier: 1 | 3;
  readonly action: "deny" | "overwrite";
  readonly severity: "deny" | "overwrite";
  readonly summary: string;
  readonly remediation: string;
  readonly readonly: true;
}

export interface HygieneRuleExemption {
  matcher: HygieneExemptionMatcher;
  pattern: string;
  flags?: string;
}

export interface CustomHygieneRule {
  id: string;
  title?: string;
  enabled: boolean;
  matcher: HygieneRuleMatcher;
  pattern: string;
  flags?: string;
  severity: HygieneRuleSeverity;
  message: string;
  exemptions?: HygieneRuleExemption[];
}

export interface RulePack {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  enabled: boolean;
  updatedAt?: string;
  rules: CustomHygieneRule[];
}

export type HygieneRuleValidationErrorCode =
  | "INVALID_INPUT"
  | "INVALID_SLUG"
  | "RESERVED_ID"
  | "DUPLICATE_RULE_ID"
  | "PACK_LIMIT_EXCEEDED"
  | "TOTAL_RULE_LIMIT_EXCEEDED"
  | "PACK_RULES_EMPTY"
  | "PACK_RULES_LIMIT_EXCEEDED"
  | "INVALID_PACK_METADATA"
  | "INVALID_MATCHER"
  | "INVALID_SEVERITY"
  | "INVALID_RULE_FIELDS"
  | "PATTERN_EMPTY"
  | "PATTERN_TOO_LONG"
  | "MESSAGE_EMPTY"
  | "MESSAGE_TOO_LONG"
  | "EXEMPTIONS_LIMIT_EXCEEDED"
  | "EXEMPTION_INVALID"
  | "EXEMPTION_TOO_LONG"
  | "REGEX_INVALID_FLAGS"
  | "REGEX_SYNTAX_ERROR"
  | "REGEX_BACKREFERENCE_FORBIDDEN"
  | "REGEX_LOOKAROUND_FORBIDDEN"
  | "REGEX_NESTED_QUANTIFIER"
  | "REGEX_AMBIGUOUS_ALTERNATION"
  | "REGEX_QUANTIFIER_BOUND_TOO_LARGE";

export interface HygieneRuleValidationIssue {
  errorCode: HygieneRuleValidationErrorCode;
  path: string;
  ruleId?: string;
  detail?: string;
}

export type SlugKind = "pack" | "rule";

export type SlugValidationResult =
  | { ok: true; value: string }
  | { ok: false; errorCode: "INVALID_SLUG" | "RESERVED_ID"; detail: string };

export type SafeRegexValidationResult =
  | { ok: true; normalizedFlags: string }
  | { ok: false; errorCode: HygieneRuleValidationErrorCode; detail: string };

export type RuleValidationResult =
  | { ok: true; value: CustomHygieneRule; issues: [] }
  | { ok: false; issues: HygieneRuleValidationIssue[] };

export type RulePackValidationResult =
  | { ok: true; value: RulePack; issues: [] }
  | { ok: false; issues: HygieneRuleValidationIssue[] };

export interface ValidateRulePackOptions {
  allowEmptyRules?: boolean;
  existingOtherPackCount?: number;
  existingOtherRuleCount?: number;
}

export type RuleConflictKind =
  | "builtin_precedence"
  | "python_rewrite_order"
  | "duplicate_pattern"
  | "prefix_shadow";

export interface RuleConflictWarning {
  kind: RuleConflictKind;
  packId: string;
  ruleId: string;
  relatedRuleId?: string;
  severity: HygieneRuleSeverity;
  detail: string;
}

export interface RuleConflictSummary {
  conflicts: RuleConflictWarning[];
  conflictsTruncated: boolean;
  totalConflictCount: number;
}

export type CompactActiveExemption = [0, string] | [1, string, string?];

export interface CompactActiveRule {
  i: string;
  k: 0 | 1 | 2;
  p: string;
  f?: string;
  m: string;
  e?: CompactActiveExemption[];
}

export interface CompactActiveRulesIndex {
  v: 1;
  d: CompactActiveRule[];
  w: CompactActiveRule[];
}

export interface DryRunRuleMatch {
  fullId: string;
  packId: string;
  ruleId: string;
  severity: HygieneRuleSeverity | "overwrite";
  matcher: HygieneRuleMatcher | "builtin";
  message: string;
  tier: 1 | 2 | 3 | 4 | 5;
  exemptionMatched?: string;
}

export interface DryRunEvaluateInput {
  command: string;
  packs: readonly RulePack[];
  strictMode?: boolean;
  draftRule?: CustomHygieneRule | null;
  draftPackId?: string;
}

export interface DryRunEvaluateResult {
  decision: "allow" | "deny" | "rewritten" | "warn" | "bypassed";
  matchedRuleId?: string;
  reason?: string;
  rewrittenCommand?: string;
  hasAllowMarker: boolean;
  strictMode: boolean;
  winningMatch: DryRunRuleMatch | null;
  shadowedMatches: DryRunRuleMatch[];
  exemptedMatches: DryRunRuleMatch[];
  hintMatches: DryRunRuleMatch[];
}

export const MAX_RULE_PACK_NAME_CHARS = 80;
export const MAX_RULE_PACK_VERSION_CHARS = 32;
export const MAX_RULE_PACK_DESCRIPTION_CHARS = 240;
export const MAX_RULE_PACK_AUTHOR_CHARS = 64;
export const MAX_RULE_TITLE_CHARS = 80;

const PACK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const RULE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const RESERVED_PACK_ID_SET: ReadonlySet<string> = new Set(RESERVED_PACK_IDS);
const BUILTIN_RULE_ID_SET: ReadonlySet<string> = new Set(BUILTIN_RULE_IDS);

export const BUILTIN_HYGIENE_RULES: readonly BuiltinHygieneRuleMeta[] = [
  {
    id: "start_process_detached",
    tier: 1,
    action: "deny",
    severity: "deny",
    summary:
      "Start-Process / saps / start without -Wait or dual stdio redirection leaks pipe handles.",
    remediation: 'Start-Process -Wait -FilePath "<exe>" (or redirect stdout+stderr).',
    readonly: true,
  },
  {
    id: "cmd_c_start",
    tier: 1,
    action: "deny",
    severity: "deny",
    summary: "cmd /c start spawns a detached child process that leaks pipe handles.",
    remediation: "Run the executable directly or use Start-Process -Wait.",
    readonly: true,
  },
  {
    id: "dotnet_detached_start",
    tier: 1,
    action: "deny",
    severity: "deny",
    summary: "[Diagnostics.Process]::Start() without .WaitForExit() leaks pipe handles.",
    remediation: '[Diagnostics.Process]::Start("<exe>").WaitForExit().',
    readonly: true,
  },
  {
    id: "wscript_detached",
    tier: 1,
    action: "deny",
    severity: "deny",
    summary: "wscript.exe launches a detached GUI script host without terminal feedback.",
    remediation: 'Use cscript.exe //NoLogo "<script.vbs>".',
    readonly: true,
  },
  {
    id: "python_unbuffered",
    tier: 3,
    action: "overwrite",
    severity: "overwrite",
    summary:
      "Single-line Python/Pytest commands inject $env:PYTHONUNBUFFERED='1' to prevent buffered stalls.",
    remediation: "Automatically prepends $env:PYTHONUNBUFFERED='1'; before execution.",
    readonly: true,
  },
] as const;

export const COMMUNITY_EXAMPLE_RULE_PACK: RulePack = {
  schemaVersion: 1,
  id: "community-cli-hygiene",
  name: "Community CLI Hygiene",
  version: "1.0.0",
  description:
    "Sample declarative rules demonstrating commandPrefix, substring, and safe regex with exemptions.",
  author: "AGY Vitals",
  enabled: true,
  rules: [
    {
      id: "pip-install-no-input",
      title: "Warn on interactive pip install",
      enabled: true,
      matcher: "commandPrefix",
      pattern: "pip install",
      severity: "warn",
      message: "Pass --no-input or -r requirements.txt so pip never blocks on hidden prompts.",
      exemptions: [
        { matcher: "substring", pattern: "--no-input" },
        { matcher: "substring", pattern: "-r " },
      ],
    },
    {
      id: "npx-create-non-interactive",
      title: "Warn on interactive npx create scaffolds",
      enabled: true,
      matcher: "substring",
      pattern: "npx create-",
      severity: "warn",
      message: "Add --yes so npx scaffolding does not wait silently for confirmation.",
      exemptions: [{ matcher: "substring", pattern: "--yes" }],
    },
    {
      id: "npm-init-prompt-hint",
      title: "Hint on interactive npm init",
      enabled: true,
      matcher: "regex",
      pattern: "^npm\\s+init\\b",
      flags: "i",
      severity: "hint",
      message: "Use npm init -y in automated runs to avoid interactive prompts.",
      exemptions: [{ matcher: "regex", pattern: "(?:^|\\s)(?:-y|--yes)(?:\\s|$)", flags: "i" }],
    },
  ],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a rule pack or rule slug against strict ASCII lowercase patterns,
 * reserved built-in IDs, and Windows NTFS reserved device names.
 */
export function validateRulePackSlug(id: unknown, kind: SlugKind): SlugValidationResult {
  if (typeof id !== "string") {
    return {
      ok: false,
      errorCode: "INVALID_SLUG",
      detail: `${kind} ID must be a string.`,
    };
  }

  const pattern = kind === "pack" ? PACK_SLUG_RE : RULE_SLUG_RE;
  if (!pattern.test(id)) {
    return {
      ok: false,
      errorCode: "INVALID_SLUG",
      detail: `${kind} ID must match ${pattern.source}.`,
    };
  }

  if (kind === "pack") {
    if (RESERVED_PACK_ID_SET.has(id)) {
      return {
        ok: false,
        errorCode: "RESERVED_ID",
        detail: `Pack ID "${id}" is reserved.`,
      };
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(id)) {
      return {
        ok: false,
        errorCode: "INVALID_SLUG",
        detail: `Pack ID "${id}" collides with a Windows reserved device name.`,
      };
    }
  } else if (BUILTIN_RULE_ID_SET.has(id)) {
    return {
      ok: false,
      errorCode: "RESERVED_ID",
      detail: `Rule ID "${id}" collides with a built-in rule ID.`,
    };
  }

  return { ok: true, value: id };
}

// ---------------------------------------------------------------------------
// Zero-dependency single-pass static ReDoS analyzer (D-12, T-10-03)
// ---------------------------------------------------------------------------

interface CharSet {
  ascii: Uint32Array; // 4 * 32 = 128 bits
  nonAscii: boolean;
}

interface BranchState {
  hasRepeatingQuantifier: boolean;
  containsAmbiguousAlternation: boolean;
  hasAdjacentNullableOverlap: boolean;
  canMatchEmpty: boolean;
  isPrefixOpen: boolean;
  firstChars: CharSet;
  pendingNullableFirstChars: CharSet;
}

interface GroupFrame {
  branches: BranchState[];
}

interface ParsedAtom {
  firstChars: CharSet;
  isZeroWidth: boolean;
  canMatchEmpty?: boolean;
  hasRepeatingQuantifier: boolean;
  containsAmbiguousAlternation?: boolean;
  hasAdjacentNullableOverlap?: boolean;
}

function createEmptyCharSet(): CharSet {
  return { ascii: new Uint32Array(4), nonAscii: false };
}

function addAsciiChar(set: CharSet, code: number): void {
  if (code >= 0 && code < 128) {
    set.ascii[code >>> 5] |= 1 << (code & 31);
  } else if (code >= 128) {
    set.nonAscii = true;
  }
}

function addAsciiRange(set: CharSet, start: number, end: number): void {
  const lo = Math.max(0, start);
  const hi = Math.min(127, end);
  for (let code = lo; code <= hi; code += 1) {
    set.ascii[code >>> 5] |= 1 << (code & 31);
  }
  if (end >= 128) {
    set.nonAscii = true;
  }
}

function addCharSet(target: CharSet, src: CharSet): void {
  target.ascii[0] |= src.ascii[0];
  target.ascii[1] |= src.ascii[1];
  target.ascii[2] |= src.ascii[2];
  target.ascii[3] |= src.ascii[3];
  if (src.nonAscii) {
    target.nonAscii = true;
  }
}

function invertCharSet(src: CharSet): CharSet {
  const out = createEmptyCharSet();
  out.ascii[0] = ~src.ascii[0] >>> 0;
  out.ascii[1] = ~src.ascii[1] >>> 0;
  out.ascii[2] = ~src.ascii[2] >>> 0;
  out.ascii[3] = ~src.ascii[3] >>> 0;
  out.nonAscii = !src.nonAscii;
  return out;
}

function foldCaseAscii(set: CharSet): void {
  for (let code = 65; code <= 90; code += 1) {
    const upperBit = (set.ascii[code >>> 5] >>> (code & 31)) & 1;
    const lower = code + 32;
    const lowerBit = (set.ascii[lower >>> 5] >>> (lower & 31)) & 1;
    if (upperBit || lowerBit) {
      addAsciiChar(set, code);
      addAsciiChar(set, lower);
    }
  }
}

function charSetsIntersect(a: CharSet, b: CharSet): boolean {
  if (
    (a.ascii[0] & b.ascii[0]) !== 0 ||
    (a.ascii[1] & b.ascii[1]) !== 0 ||
    (a.ascii[2] & b.ascii[2]) !== 0 ||
    (a.ascii[3] & b.ascii[3]) !== 0
  ) {
    return true;
  }
  return a.nonAscii && b.nonAscii;
}

function createDotCharSet(): CharSet {
  const set = createEmptyCharSet();
  set.ascii[0] = 0xffffffff;
  set.ascii[1] = 0xffffffff;
  set.ascii[2] = 0xffffffff;
  set.ascii[3] = 0xffffffff;
  // Exclude \n (10) and \r (13)
  set.ascii[0] &= ~((1 << 10) | (1 << 13));
  set.nonAscii = true;
  return set;
}

function createDigitCharSet(): CharSet {
  const set = createEmptyCharSet();
  addAsciiRange(set, 48, 57);
  return set;
}

function createWordCharSet(): CharSet {
  const set = createEmptyCharSet();
  addAsciiRange(set, 48, 57);
  addAsciiRange(set, 65, 90);
  addAsciiRange(set, 97, 122);
  addAsciiChar(set, 95);
  return set;
}

function createWhitespaceCharSet(): CharSet {
  const set = createEmptyCharSet();
  for (const code of [9, 10, 11, 12, 13, 32]) {
    addAsciiChar(set, code);
  }
  set.nonAscii = true;
  return set;
}

function createEscapeCharSet(esc: string, caseInsensitive: boolean): CharSet {
  const set = createEmptyCharSet();
  switch (esc) {
    case "d":
      return createDigitCharSet();
    case "D":
      return invertCharSet(createDigitCharSet());
    case "w":
      return createWordCharSet();
    case "W":
      return invertCharSet(createWordCharSet());
    case "s":
      return createWhitespaceCharSet();
    case "S":
      return invertCharSet(createWhitespaceCharSet());
    case "n":
      addAsciiChar(set, 10);
      return set;
    case "r":
      addAsciiChar(set, 13);
      return set;
    case "t":
      addAsciiChar(set, 9);
      return set;
    case "f":
      addAsciiChar(set, 12);
      return set;
    case "v":
      addAsciiChar(set, 11);
      return set;
    case "0":
      addAsciiChar(set, 0);
      return set;
    default: {
      const code = esc.charCodeAt(0);
      addAsciiChar(set, code);
      if (caseInsensitive) {
        foldCaseAscii(set);
      }
      return set;
    }
  }
}

function createWildcardCharSet(): CharSet {
  const set = createEmptyCharSet();
  set.ascii[0] = 0xffffffff;
  set.ascii[1] = 0xffffffff;
  set.ascii[2] = 0xffffffff;
  set.ascii[3] = 0xffffffff;
  set.nonAscii = true;
  return set;
}

interface ParsedEscapeAtom {
  charSet: CharSet;
  singleCode: number | null;
  isZeroWidth: boolean;
  nextIndex: number;
}

function parseEscapeAtom(
  pattern: string,
  backslashIndex: number,
  caseInsensitive: boolean,
  inCharClass: boolean,
): ParsedEscapeAtom {
  const esc = pattern[backslashIndex + 1] ?? "";
  if (esc === "d" || esc === "D" || esc === "w" || esc === "W" || esc === "s" || esc === "S") {
    return {
      charSet: createEscapeCharSet(esc, caseInsensitive),
      singleCode: null,
      isZeroWidth: false,
      nextIndex: backslashIndex + 2,
    };
  }

  if (!inCharClass && (esc === "b" || esc === "B")) {
    return {
      charSet: createEmptyCharSet(),
      singleCode: null,
      isZeroWidth: true,
      nextIndex: backslashIndex + 2,
    };
  }

  if (esc === "x") {
    const hex = pattern.slice(backslashIndex + 2, backslashIndex + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      const code = Number.parseInt(hex, 16);
      const set = createEmptyCharSet();
      addAsciiChar(set, code);
      if (caseInsensitive) {
        foldCaseAscii(set);
      }
      return {
        charSet: set,
        singleCode: code,
        isZeroWidth: false,
        nextIndex: backslashIndex + 4,
      };
    }
  }

  if (esc === "u") {
    if (pattern[backslashIndex + 2] === "{") {
      const braceMatch = /^\{([0-9a-fA-F]+)\}/.exec(pattern.slice(backslashIndex + 2));
      if (braceMatch) {
        const code = Number.parseInt(braceMatch[1], 16);
        const set = createEmptyCharSet();
        addAsciiChar(set, code);
        if (caseInsensitive) {
          foldCaseAscii(set);
        }
        return {
          charSet: set,
          singleCode: code,
          isZeroWidth: false,
          nextIndex: backslashIndex + 2 + braceMatch[0].length,
        };
      }
    }
    const hex4 = pattern.slice(backslashIndex + 2, backslashIndex + 6);
    if (/^[0-9a-fA-F]{4}$/.test(hex4)) {
      const code = Number.parseInt(hex4, 16);
      const set = createEmptyCharSet();
      addAsciiChar(set, code);
      if (caseInsensitive) {
        foldCaseAscii(set);
      }
      return {
        charSet: set,
        singleCode: code,
        isZeroWidth: false,
        nextIndex: backslashIndex + 6,
      };
    }
  }

  if (esc === "c") {
    const ctrl = pattern[backslashIndex + 2] ?? "";
    if (/^[a-zA-Z]$/.test(ctrl)) {
      const code = ctrl.toUpperCase().charCodeAt(0) & 31;
      const set = createEmptyCharSet();
      addAsciiChar(set, code);
      return {
        charSet: set,
        singleCode: code,
        isZeroWidth: false,
        nextIndex: backslashIndex + 3,
      };
    }
  }

  if ((esc === "p" || esc === "P") && pattern[backslashIndex + 2] === "{") {
    const closeBrace = pattern.indexOf("}", backslashIndex + 3);
    if (closeBrace >= 0) {
      return {
        charSet: createWildcardCharSet(),
        singleCode: null,
        isZeroWidth: false,
        nextIndex: closeBrace + 1,
      };
    }
  }

  const singleCode =
    esc === "n"
      ? 10
      : esc === "r"
        ? 13
        : esc === "t"
          ? 9
          : esc === "f"
            ? 12
            : esc === "v"
              ? 11
              : esc === "0"
                ? 0
                : inCharClass && esc === "b"
                  ? 8
                  : esc.charCodeAt(0);
  const set = createEmptyCharSet();
  addAsciiChar(set, singleCode);
  if (caseInsensitive) {
    foldCaseAscii(set);
  }
  return {
    charSet: set,
    singleCode,
    isZeroWidth: false,
    nextIndex: backslashIndex + 2,
  };
}

function createBranchState(): BranchState {
  return {
    hasRepeatingQuantifier: false,
    containsAmbiguousAlternation: false,
    hasAdjacentNullableOverlap: false,
    canMatchEmpty: true,
    isPrefixOpen: true,
    firstChars: createEmptyCharSet(),
    pendingNullableFirstChars: createEmptyCharSet(),
  };
}

interface ParsedQuantifier {
  isRepeating: boolean;
  canMatchZero: boolean;
  nextIndex: number;
  boundTooLarge: boolean;
}

function parseQuantifier(pattern: string, startIdx: number): ParsedQuantifier | null {
  const ch = pattern[startIdx];
  if (ch === "*") {
    const next = pattern[startIdx + 1] === "?" ? startIdx + 2 : startIdx + 1;
    return { isRepeating: true, canMatchZero: true, nextIndex: next, boundTooLarge: false };
  }
  if (ch === "+") {
    const next = pattern[startIdx + 1] === "?" ? startIdx + 2 : startIdx + 1;
    return { isRepeating: true, canMatchZero: false, nextIndex: next, boundTooLarge: false };
  }
  if (ch === "?") {
    const next = pattern[startIdx + 1] === "?" ? startIdx + 2 : startIdx + 1;
    return { isRepeating: false, canMatchZero: true, nextIndex: next, boundTooLarge: false };
  }
  if (ch === "{") {
    const slice = pattern.slice(startIdx);
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(slice);
    if (!match) {
      return null;
    }
    const min = Number(match[1]);
    const hasComma = match[2] !== undefined;
    const max = !hasComma ? min : match[2] === "" ? Number.POSITIVE_INFINITY : Number(match[2]);
    const boundTooLarge =
      min > MAX_REGEX_QUANTIFIER_BOUND ||
      (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND);
    const afterBrace = startIdx + match[0].length;
    const next = pattern[afterBrace] === "?" ? afterBrace + 1 : afterBrace;
    return {
      isRepeating: max > 1,
      canMatchZero: min === 0,
      nextIndex: next,
      boundTooLarge,
    };
  }
  return null;
}

function parseCharClass(
  pattern: string,
  startIdx: number,
  caseInsensitive: boolean,
): { charSet: CharSet; nextIndex: number } {
  let i = startIdx + 1; // skip '['
  let negated = false;
  if (pattern[i] === "^") {
    negated = true;
    i += 1;
  }

  let set = createEmptyCharSet();
  let prevSingleCode: number | null = null;
  let pendingRange = false;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "]" && !(i === startIdx + 1 || (negated && i === startIdx + 2))) {
      i += 1;
      break;
    }
    if (ch === "\\" && i + 1 < pattern.length) {
      const parsedEsc = parseEscapeAtom(pattern, i, caseInsensitive, true);
      i = parsedEsc.nextIndex;
      if (parsedEsc.singleCode === null) {
        addCharSet(set, parsedEsc.charSet);
        prevSingleCode = null;
        pendingRange = false;
      } else {
        const code = parsedEsc.singleCode;
        if (pendingRange && prevSingleCode !== null && code >= prevSingleCode) {
          addAsciiRange(set, prevSingleCode, code);
          prevSingleCode = null;
          pendingRange = false;
        } else {
          addAsciiChar(set, code);
          prevSingleCode = code;
          pendingRange = false;
        }
      }
      continue;
    }

    if (ch === "-" && prevSingleCode !== null && pattern[i + 1] !== "]") {
      pendingRange = true;
      i += 1;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (pendingRange && prevSingleCode !== null && code >= prevSingleCode) {
      addAsciiRange(set, prevSingleCode, code);
      prevSingleCode = null;
      pendingRange = false;
    } else {
      addAsciiChar(set, code);
      prevSingleCode = code;
      pendingRange = false;
    }
    i += 1;
  }

  if (caseInsensitive) {
    foldCaseAscii(set);
  }
  if (negated) {
    set = invertCharSet(set);
  }

  return { charSet: set, nextIndex: i };
}

function appendAtomToBranch(
  branch: BranchState,
  atom: ParsedAtom,
  quantifier: ParsedQuantifier | null,
): void {
  const atomHasRepeating = atom.hasRepeatingQuantifier || Boolean(quantifier?.isRepeating);
  if (atomHasRepeating) {
    branch.hasRepeatingQuantifier = true;
  }
  if (atom.containsAmbiguousAlternation) {
    branch.containsAmbiguousAlternation = true;
  }
  if (atom.hasAdjacentNullableOverlap) {
    branch.hasAdjacentNullableOverlap = true;
  }

  if (atom.isZeroWidth) {
    return;
  }

  if (charSetsIntersect(branch.pendingNullableFirstChars, atom.firstChars)) {
    branch.hasAdjacentNullableOverlap = true;
  }

  if (branch.isPrefixOpen) {
    addCharSet(branch.firstChars, atom.firstChars);
  }

  const atomNullable = Boolean(atom.canMatchEmpty) || Boolean(quantifier?.canMatchZero);
  if (atomNullable) {
    addCharSet(branch.pendingNullableFirstChars, atom.firstChars);
  } else {
    branch.canMatchEmpty = false;
    branch.isPrefixOpen = false;
    branch.pendingNullableFirstChars = createEmptyCharSet();
  }
}

/**
 * Single-pass, zero-dependency static ReDoS validator for regex rules and exemptions.
 * Rejects non-whitelisted flags, invalid syntax, backreferences, lookarounds,
 * nested quantifiers, ambiguous quantified alternations, and >100 quantifier bounds.
 */
export function validateSafeRegexPattern(
  pattern: unknown,
  flags: unknown = "",
  maxLength: number = MAX_RULE_PATTERN_CHARS,
): SafeRegexValidationResult {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return {
      ok: false,
      errorCode: "PATTERN_EMPTY",
      detail: "Regex pattern must be a non-empty string.",
    };
  }
  if (pattern.length > maxLength) {
    return {
      ok: false,
      errorCode: "PATTERN_TOO_LONG",
      detail: `Regex pattern exceeds ${maxLength} UTF-16 characters.`,
    };
  }

  if (flags !== undefined && typeof flags !== "string") {
    return {
      ok: false,
      errorCode: "REGEX_INVALID_FLAGS",
      detail: "Regex flags must be a string containing only 'i' and/or 'm'.",
    };
  }

  const rawFlags = flags ?? "";
  let hasI = false;
  let hasM = false;
  for (let i = 0; i < rawFlags.length; i += 1) {
    const ch = rawFlags[i];
    if (ch === "i") {
      hasI = true;
    } else if (ch === "m") {
      hasM = true;
    } else {
      return {
        ok: false,
        errorCode: "REGEX_INVALID_FLAGS",
        detail: `Unsupported regex flag "${ch}". Only "i" and "m" are permitted.`,
      };
    }
  }
  const normalizedFlags = `${hasI ? "i" : ""}${hasM ? "m" : ""}`;

  try {
    new RegExp(pattern, normalizedFlags);
  } catch (err) {
    return {
      ok: false,
      errorCode: "REGEX_SYNTAX_ERROR",
      detail: err instanceof Error ? err.message : "Invalid regular expression syntax.",
    };
  }

  const stack: GroupFrame[] = [{ branches: [createBranchState()] }];
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];

    // 1. Escape sequence outside character class
    if (ch === "\\") {
      const next = pattern[i + 1];
      if ((next >= "1" && next <= "9") || (next === "k" && pattern[i + 2] === "<")) {
        return {
          ok: false,
          errorCode: "REGEX_BACKREFERENCE_FORBIDDEN",
          detail: "Backreferences (\\1..\\9, \\k<name>) are forbidden for ReDoS safety.",
        };
      }
      const parsedEsc = parseEscapeAtom(pattern, i, hasI, false);
      const atom: ParsedAtom = {
        firstChars: parsedEsc.charSet,
        isZeroWidth: parsedEsc.isZeroWidth,
        hasRepeatingQuantifier: false,
      };
      i = parsedEsc.nextIndex;
      const quant = parseQuantifier(pattern, i);
      if (quant?.boundTooLarge) {
        return {
          ok: false,
          errorCode: "REGEX_QUANTIFIER_BOUND_TOO_LARGE",
          detail: `Quantifier bound exceeds maximum ${MAX_REGEX_QUANTIFIER_BOUND}.`,
        };
      }
      if (quant) {
        i = quant.nextIndex;
      }
      const curBranch =
        stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1];
      appendAtomToBranch(curBranch, atom, quant);
      continue;
    }

    // 2. Character class [...]
    if (ch === "[") {
      const parsedClass = parseCharClass(pattern, i, hasI);
      i = parsedClass.nextIndex;
      const quant = parseQuantifier(pattern, i);
      if (quant?.boundTooLarge) {
        return {
          ok: false,
          errorCode: "REGEX_QUANTIFIER_BOUND_TOO_LARGE",
          detail: `Quantifier bound exceeds maximum ${MAX_REGEX_QUANTIFIER_BOUND}.`,
        };
      }
      if (quant) {
        i = quant.nextIndex;
      }
      const curBranch =
        stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1];
      appendAtomToBranch(
        curBranch,
        {
          firstChars: parsedClass.charSet,
          isZeroWidth: false,
          hasRepeatingQuantifier: false,
        },
        quant,
      );
      continue;
    }

    // 3. Group open (
    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const prefix2 = pattern.slice(i, i + 3);
        const prefix3 = pattern.slice(i, i + 4);
        if (prefix2 === "(?=" || prefix2 === "(?!" || prefix3 === "(?<=" || prefix3 === "(?<!") {
          return {
            ok: false,
            errorCode: "REGEX_LOOKAROUND_FORBIDDEN",
            detail: "Lookahead and lookbehind assertions are forbidden.",
          };
        }
        if (prefix2 === "(?:") {
          i += 3;
        } else if (pattern[i + 2] === "<") {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle <= i + 3) {
            return {
              ok: false,
              errorCode: "REGEX_SYNTAX_ERROR",
              detail: "Malformed named capture group.",
            };
          }
          i = closeAngle + 1;
        } else {
          return {
            ok: false,
            errorCode: "REGEX_SYNTAX_ERROR",
            detail:
              "Unsupported regex group extension. Use (?:...) or (?<name>...), and declare flags (i, m) in rule.flags.",
          };
        }
      } else {
        i += 1;
      }
      stack.push({ branches: [createBranchState()] });
      continue;
    }

    // 4. Alternation |
    if (ch === "|") {
      stack[stack.length - 1].branches.push(createBranchState());
      i += 1;
      continue;
    }

    // 5. Group close )
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) {
        return {
          ok: false,
          errorCode: "REGEX_SYNTAX_ERROR",
          detail: "Unmatched closing parenthesis.",
        };
      }
      i += 1;
      const quant = parseQuantifier(pattern, i);
      if (quant?.boundTooLarge) {
        return {
          ok: false,
          errorCode: "REGEX_QUANTIFIER_BOUND_TOO_LARGE",
          detail: `Quantifier bound exceeds maximum ${MAX_REGEX_QUANTIFIER_BOUND}.`,
        };
      }
      if (quant) {
        i = quant.nextIndex;
      }

      const groupFirstChars = createEmptyCharSet();
      let groupCanMatchEmpty = false;
      let groupHasRepeating = false;
      let groupContainsAmbiguousAlternation = false;
      let groupHasAdjacentNullableOverlap = false;
      for (const branch of frame.branches) {
        addCharSet(groupFirstChars, branch.firstChars);
        if (branch.canMatchEmpty) {
          groupCanMatchEmpty = true;
        }
        if (branch.hasRepeatingQuantifier) {
          groupHasRepeating = true;
        }
        if (branch.containsAmbiguousAlternation) {
          groupContainsAmbiguousAlternation = true;
        }
        if (branch.hasAdjacentNullableOverlap) {
          groupHasAdjacentNullableOverlap = true;
        }
      }

      if (frame.branches.length > 1) {
        for (let bIdx = 0; bIdx < frame.branches.length; bIdx += 1) {
          if (frame.branches[bIdx].canMatchEmpty) {
            groupContainsAmbiguousAlternation = true;
            break;
          }
          for (let otherIdx = bIdx + 1; otherIdx < frame.branches.length; otherIdx += 1) {
            if (
              charSetsIntersect(
                frame.branches[bIdx].firstChars,
                frame.branches[otherIdx].firstChars,
              )
            ) {
              groupContainsAmbiguousAlternation = true;
              break;
            }
          }
          if (groupContainsAmbiguousAlternation) {
            break;
          }
        }
      }

      if (quant?.isRepeating) {
        if (groupContainsAmbiguousAlternation) {
          return {
            ok: false,
            errorCode: "REGEX_AMBIGUOUS_ALTERNATION",
            detail: "Quantified alternation has nullable or overlapping branches.",
          };
        }
        if (frame.branches.length === 1 && frame.branches[0].canMatchEmpty) {
          return {
            ok: false,
            errorCode: "REGEX_NESTED_QUANTIFIER",
            detail: "Quantified group can match empty string repeatedly.",
          };
        }
        const hasWrapAroundNullableOverlap = frame.branches.some((branch) =>
          charSetsIntersect(branch.pendingNullableFirstChars, groupFirstChars),
        );
        if (groupHasRepeating || groupHasAdjacentNullableOverlap || hasWrapAroundNullableOverlap) {
          return {
            ok: false,
            errorCode: "REGEX_NESTED_QUANTIFIER",
            detail:
              "Nested repeating quantifiers or overlapping optional atoms are forbidden for ReDoS safety.",
          };
        }
      }

      const parentBranch =
        stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1];
      appendAtomToBranch(
        parentBranch,
        {
          firstChars: groupFirstChars,
          isZeroWidth: false,
          canMatchEmpty: groupCanMatchEmpty,
          hasRepeatingQuantifier: groupHasRepeating || Boolean(quant?.isRepeating),
          containsAmbiguousAlternation: groupContainsAmbiguousAlternation,
          hasAdjacentNullableOverlap: groupHasAdjacentNullableOverlap,
        },
        quant,
      );
      continue;
    }

    // 6. Anchors & single-character atoms
    const isAnchor = ch === "^" || ch === "$";
    let atomSet = createEmptyCharSet();
    if (!isAnchor) {
      if (ch === ".") {
        atomSet = createDotCharSet();
      } else {
        addAsciiChar(atomSet, ch.charCodeAt(0));
        if (hasI) {
          foldCaseAscii(atomSet);
        }
      }
    }
    i += 1;
    const quant = parseQuantifier(pattern, i);
    if (quant?.boundTooLarge) {
      return {
        ok: false,
        errorCode: "REGEX_QUANTIFIER_BOUND_TOO_LARGE",
        detail: `Quantifier bound exceeds maximum ${MAX_REGEX_QUANTIFIER_BOUND}.`,
      };
    }
    if (quant) {
      i = quant.nextIndex;
    }
    const curBranch = stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1];
    appendAtomToBranch(
      curBranch,
      {
        firstChars: atomSet,
        isZeroWidth: isAnchor,
        hasRepeatingQuantifier: false,
      },
      quant,
    );
  }

  return { ok: true, normalizedFlags };
}

// ---------------------------------------------------------------------------
// Declarative rule & rule-pack validation (D-11, D-12)
// ---------------------------------------------------------------------------

function normalizeExemptions(
  rawExemptions: unknown,
  ruleId: string | undefined,
  basePath: string,
  issues: HygieneRuleValidationIssue[],
): HygieneRuleExemption[] | undefined {
  if (rawExemptions === undefined) {
    return undefined;
  }
  if (!Array.isArray(rawExemptions)) {
    issues.push({
      errorCode: "EXEMPTION_INVALID",
      path: `${basePath}.exemptions`,
      ruleId,
      detail: "exemptions must be an array.",
    });
    return undefined;
  }
  if (rawExemptions.length > MAX_RULE_EXEMPTIONS) {
    issues.push({
      errorCode: "EXEMPTIONS_LIMIT_EXCEEDED",
      path: `${basePath}.exemptions`,
      ruleId,
      detail: `At most ${MAX_RULE_EXEMPTIONS} exemptions are permitted per rule.`,
    });
    return undefined;
  }

  const out: HygieneRuleExemption[] = [];
  for (let idx = 0; idx < rawExemptions.length; idx += 1) {
    const item = rawExemptions[idx];
    const exPath = `${basePath}.exemptions[${idx}]`;

    if (typeof item === "string") {
      if (item.trim().length === 0) {
        issues.push({
          errorCode: "EXEMPTION_INVALID",
          path: exPath,
          ruleId,
          detail: "Exemption substring must be non-empty.",
        });
        continue;
      }
      if (item.length > MAX_EXEMPTION_PATTERN_CHARS) {
        issues.push({
          errorCode: "EXEMPTION_TOO_LONG",
          path: exPath,
          ruleId,
          detail: `Exemption pattern exceeds ${MAX_EXEMPTION_PATTERN_CHARS} UTF-16 chars.`,
        });
        continue;
      }
      out.push({ matcher: "substring", pattern: item });
      continue;
    }

    if (!isPlainRecord(item)) {
      issues.push({
        errorCode: "EXEMPTION_INVALID",
        path: exPath,
        ruleId,
        detail: "Exemption entry must be a string or { matcher, pattern, flags? } object.",
      });
      continue;
    }

    const matcher = item.matcher;
    if (matcher !== "substring" && matcher !== "regex") {
      issues.push({
        errorCode: "EXEMPTION_INVALID",
        path: `${exPath}.matcher`,
        ruleId,
        detail: 'Exemption matcher must be "substring" or "regex".',
      });
      continue;
    }

    const pattern = item.pattern;
    if (
      typeof pattern !== "string" ||
      pattern.length === 0 ||
      (matcher === "substring" && pattern.trim().length === 0)
    ) {
      issues.push({
        errorCode: "EXEMPTION_INVALID",
        path: `${exPath}.pattern`,
        ruleId,
        detail: "Exemption pattern must be non-empty.",
      });
      continue;
    }

    if (pattern.length > MAX_EXEMPTION_PATTERN_CHARS) {
      issues.push({
        errorCode: "EXEMPTION_TOO_LONG",
        path: `${exPath}.pattern`,
        ruleId,
        detail: `Exemption pattern exceeds ${MAX_EXEMPTION_PATTERN_CHARS} UTF-16 chars.`,
      });
      continue;
    }

    if (matcher === "regex") {
      const regexRes = validateSafeRegexPattern(pattern, item.flags, MAX_EXEMPTION_PATTERN_CHARS);
      if (!regexRes.ok) {
        issues.push({
          errorCode: regexRes.errorCode,
          path: `${exPath}.pattern`,
          ruleId,
          detail: regexRes.detail,
        });
        continue;
      }
      out.push({
        matcher: "regex",
        pattern,
        ...(regexRes.normalizedFlags ? { flags: regexRes.normalizedFlags } : {}),
      });
    } else {
      out.push({ matcher: "substring", pattern });
    }
  }

  return out.length > 0 ? out : undefined;
}

function validateRuleInternal(
  input: unknown,
  basePath: string,
): { value?: CustomHygieneRule; issues: HygieneRuleValidationIssue[] } {
  if (!isPlainRecord(input)) {
    return {
      issues: [
        {
          errorCode: "INVALID_INPUT",
          path: basePath,
          detail: "Rule entry must be a plain object.",
        },
      ],
    };
  }

  const issues: HygieneRuleValidationIssue[] = [];
  const rawId = input.id;
  const slugRes = validateRulePackSlug(rawId, "rule");
  const ruleId = slugRes.ok ? slugRes.value : typeof rawId === "string" ? rawId : undefined;
  if (!slugRes.ok) {
    issues.push({
      errorCode: slugRes.errorCode,
      path: `${basePath}.id`,
      ruleId,
      detail: slugRes.detail,
    });
  }

  let normalizedTitle: string | undefined;
  if (input.title !== undefined) {
    if (typeof input.title !== "string" || input.title.trim().length > MAX_RULE_TITLE_CHARS) {
      issues.push({
        errorCode: "INVALID_RULE_FIELDS",
        path: `${basePath}.title`,
        ruleId,
        detail: `Rule title must be a string up to ${MAX_RULE_TITLE_CHARS} chars.`,
      });
    } else if (input.title.trim().length > 0) {
      normalizedTitle = input.title.trim();
    }
  }

  if (typeof input.enabled !== "boolean") {
    issues.push({
      errorCode: "INVALID_RULE_FIELDS",
      path: `${basePath}.enabled`,
      ruleId,
      detail: "Rule enabled flag must be a boolean.",
    });
  }

  const matcher = input.matcher;
  if (matcher !== "commandPrefix" && matcher !== "substring" && matcher !== "regex") {
    issues.push({
      errorCode: "INVALID_MATCHER",
      path: `${basePath}.matcher`,
      ruleId,
      detail: 'Matcher must be "commandPrefix", "substring", or "regex".',
    });
  }

  const severity = input.severity;
  if (severity !== "deny" && severity !== "warn" && severity !== "hint") {
    issues.push({
      errorCode: "INVALID_SEVERITY",
      path: `${basePath}.severity`,
      ruleId,
      detail: 'Severity must be "deny", "warn", or "hint".',
    });
  }

  const rawPattern = input.pattern;
  let normalizedFlags = "";
  if (typeof rawPattern !== "string" || rawPattern.trim().length === 0) {
    issues.push({
      errorCode: "PATTERN_EMPTY",
      path: `${basePath}.pattern`,
      ruleId,
      detail: "Rule pattern must be a non-empty string.",
    });
  } else if (rawPattern.length > MAX_RULE_PATTERN_CHARS) {
    issues.push({
      errorCode: "PATTERN_TOO_LONG",
      path: `${basePath}.pattern`,
      ruleId,
      detail: `Rule pattern exceeds ${MAX_RULE_PATTERN_CHARS} UTF-16 chars.`,
    });
  } else if (matcher === "regex") {
    const regexRes = validateSafeRegexPattern(rawPattern, input.flags, MAX_RULE_PATTERN_CHARS);
    if (!regexRes.ok) {
      issues.push({
        errorCode: regexRes.errorCode,
        path: `${basePath}.pattern`,
        ruleId,
        detail: regexRes.detail,
      });
    } else {
      normalizedFlags = regexRes.normalizedFlags;
    }
  }

  const rawMessage = input.message;
  if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
    issues.push({
      errorCode: "MESSAGE_EMPTY",
      path: `${basePath}.message`,
      ruleId,
      detail: "Rule message must be a non-empty string.",
    });
  } else if (rawMessage.trim().length > MAX_RULE_MESSAGE_CHARS) {
    issues.push({
      errorCode: "MESSAGE_TOO_LONG",
      path: `${basePath}.message`,
      ruleId,
      detail: `Rule message exceeds ${MAX_RULE_MESSAGE_CHARS} UTF-16 chars.`,
    });
  }

  const normalizedExemptions = normalizeExemptions(input.exemptions, ruleId, basePath, issues);

  if (issues.length > 0) {
    return { issues };
  }

  const normalizedPattern =
    matcher === "commandPrefix" ? (rawPattern as string).trim() : (rawPattern as string);

  return {
    issues: [],
    value: {
      id: ruleId as string,
      ...(normalizedTitle ? { title: normalizedTitle } : {}),
      enabled: input.enabled as boolean,
      matcher: matcher as HygieneRuleMatcher,
      pattern: normalizedPattern,
      ...(matcher === "regex" && normalizedFlags ? { flags: normalizedFlags } : {}),
      severity: severity as HygieneRuleSeverity,
      message: (rawMessage as string).trim(),
      ...(normalizedExemptions ? { exemptions: normalizedExemptions } : {}),
    },
  };
}

/**
 * Validates and normalizes a single declarative CustomHygieneRule.
 */
export function validateCustomHygieneRule(input: unknown): RuleValidationResult {
  const result = validateRuleInternal(input, "rule");
  if (result.issues.length > 0 || !result.value) {
    return { ok: false, issues: result.issues };
  }
  return { ok: true, value: result.value, issues: [] };
}

/**
 * Validates and normalizes a declarative RulePack JSON object against Schema,
 * slug/NTFS safety, ReDoS guard, and capacity limits.
 */
export function validateRulePack(
  input: unknown,
  options: ValidateRulePackOptions = {},
): RulePackValidationResult {
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      issues: [
        {
          errorCode: "INVALID_INPUT",
          path: "pack",
          detail: "Rule pack must be a plain JSON object.",
        },
      ],
    };
  }

  const issues: HygieneRuleValidationIssue[] = [];

  if (input.schemaVersion !== 1) {
    issues.push({
      errorCode: "INVALID_INPUT",
      path: "pack.schemaVersion",
      detail: "schemaVersion must equal 1.",
    });
  }

  const packSlug = validateRulePackSlug(input.id, "pack");
  if (!packSlug.ok) {
    issues.push({
      errorCode: packSlug.errorCode,
      path: "pack.id",
      detail: packSlug.detail,
    });
  }
  const packId = packSlug.ok ? packSlug.value : "";

  if (
    options.existingOtherPackCount !== undefined &&
    options.existingOtherPackCount + 1 > MAX_RULE_PACKS
  ) {
    issues.push({
      errorCode: "PACK_LIMIT_EXCEEDED",
      path: "pack",
      detail: `Maximum ${MAX_RULE_PACKS} rule packs exceeded.`,
    });
  }

  if (
    typeof input.name !== "string" ||
    input.name.trim().length === 0 ||
    input.name.trim().length > MAX_RULE_PACK_NAME_CHARS
  ) {
    issues.push({
      errorCode: "INVALID_PACK_METADATA",
      path: "pack.name",
      detail: `Pack name must be 1..${MAX_RULE_PACK_NAME_CHARS} chars.`,
    });
  }

  if (
    typeof input.version !== "string" ||
    input.version.trim().length === 0 ||
    input.version.trim().length > MAX_RULE_PACK_VERSION_CHARS
  ) {
    issues.push({
      errorCode: "INVALID_PACK_METADATA",
      path: "pack.version",
      detail: `Pack version must be 1..${MAX_RULE_PACK_VERSION_CHARS} chars.`,
    });
  }

  let normalizedDescription: string | undefined;
  if (input.description !== undefined) {
    if (
      typeof input.description !== "string" ||
      input.description.trim().length > MAX_RULE_PACK_DESCRIPTION_CHARS
    ) {
      issues.push({
        errorCode: "INVALID_PACK_METADATA",
        path: "pack.description",
        detail: `Pack description must be <= ${MAX_RULE_PACK_DESCRIPTION_CHARS} chars.`,
      });
    } else if (input.description.trim().length > 0) {
      normalizedDescription = input.description.trim();
    }
  }

  let normalizedAuthor: string | undefined;
  if (input.author !== undefined) {
    if (
      typeof input.author !== "string" ||
      input.author.trim().length > MAX_RULE_PACK_AUTHOR_CHARS
    ) {
      issues.push({
        errorCode: "INVALID_PACK_METADATA",
        path: "pack.author",
        detail: `Pack author must be <= ${MAX_RULE_PACK_AUTHOR_CHARS} chars.`,
      });
    } else if (input.author.trim().length > 0) {
      normalizedAuthor = input.author.trim();
    }
  }

  if (typeof input.enabled !== "boolean") {
    issues.push({
      errorCode: "INVALID_PACK_METADATA",
      path: "pack.enabled",
      detail: "Pack enabled flag must be a boolean.",
    });
  }

  if (!Array.isArray(input.rules)) {
    issues.push({
      errorCode: "INVALID_INPUT",
      path: "pack.rules",
      detail: "Pack rules must be an array.",
    });
    return { ok: false, issues };
  }

  const allowEmpty = options.allowEmptyRules === true && packId === LOCAL_CUSTOM_PACK_ID;
  if (input.rules.length === 0 && !allowEmpty) {
    issues.push({
      errorCode: "PACK_RULES_EMPTY",
      path: "pack.rules",
      detail: "Rule pack must contain at least 1 rule.",
    });
  }

  if (input.rules.length > MAX_RULES_PER_PACK) {
    issues.push({
      errorCode: "PACK_RULES_LIMIT_EXCEEDED",
      path: "pack.rules",
      detail: `Rule pack exceeds maximum ${MAX_RULES_PER_PACK} rules.`,
    });
  }

  if (
    options.existingOtherRuleCount !== undefined &&
    options.existingOtherRuleCount + input.rules.length > MAX_TOTAL_CUSTOM_RULES
  ) {
    issues.push({
      errorCode: "TOTAL_RULE_LIMIT_EXCEEDED",
      path: "pack.rules",
      detail: `Total custom rules exceed maximum ${MAX_TOTAL_CUSTOM_RULES}.`,
    });
  }

  const seenRuleIds = new Set<string>();
  const normalizedRules: CustomHygieneRule[] = [];

  for (let idx = 0; idx < input.rules.length; idx += 1) {
    const ruleResult = validateRuleInternal(input.rules[idx], `pack.rules[${idx}]`);
    if (ruleResult.issues.length > 0 || !ruleResult.value) {
      issues.push(...ruleResult.issues);
      continue;
    }
    if (seenRuleIds.has(ruleResult.value.id)) {
      issues.push({
        errorCode: "DUPLICATE_RULE_ID",
        path: `pack.rules[${idx}].id`,
        ruleId: ruleResult.value.id,
        detail: `Duplicate rule ID "${ruleResult.value.id}" within pack.`,
      });
      continue;
    }
    seenRuleIds.add(ruleResult.value.id);
    normalizedRules.push(ruleResult.value);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const updatedAt =
    typeof input.updatedAt === "string" && input.updatedAt.trim().length > 0
      ? input.updatedAt.trim()
      : undefined;

  return {
    ok: true,
    issues: [],
    value: {
      schemaVersion: 1,
      id: packId,
      name: (input.name as string).trim(),
      version: (input.version as string).trim(),
      ...(normalizedDescription ? { description: normalizedDescription } : {}),
      ...(normalizedAuthor ? { author: normalizedAuthor } : {}),
      enabled: input.enabled as boolean,
      ...(updatedAt ? { updatedAt } : {}),
      rules: normalizedRules,
    },
  };
}

/**
 * Validates an entire collection of RulePacks, enforcing global pack (20) and total rule (200) caps.
 */
export function validateRulePackCollection(
  packs: readonly unknown[],
):
  | { ok: true; value: RulePack[]; issues: [] }
  | { ok: false; issues: HygieneRuleValidationIssue[] } {
  const issues: HygieneRuleValidationIssue[] = [];
  if (packs.length > MAX_RULE_PACKS) {
    issues.push({
      errorCode: "PACK_LIMIT_EXCEEDED",
      path: "packs",
      detail: `Maximum ${MAX_RULE_PACKS} rule packs exceeded.`,
    });
  }

  const validated: RulePack[] = [];
  const seenPackIds = new Set<string>();
  let totalRules = 0;

  for (let idx = 0; idx < packs.length; idx += 1) {
    const res = validateRulePack(packs[idx], { allowEmptyRules: true });
    if (!res.ok) {
      for (const issue of res.issues) {
        issues.push({
          ...issue,
          path: `packs[${idx}].${issue.path}`,
        });
      }
      continue;
    }
    if (seenPackIds.has(res.value.id)) {
      issues.push({
        errorCode: "INVALID_INPUT",
        path: `packs[${idx}].id`,
        detail: `Duplicate pack ID "${res.value.id}".`,
      });
      continue;
    }
    seenPackIds.add(res.value.id);
    totalRules += res.value.rules.length;
    validated.push(res.value);
  }

  if (totalRules > MAX_TOTAL_CUSTOM_RULES) {
    issues.push({
      errorCode: "TOTAL_RULE_LIMIT_EXCEEDED",
      path: "packs",
      detail: `Total custom rules (${totalRules}) exceed maximum ${MAX_TOTAL_CUSTOM_RULES}.`,
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true, value: validated, issues: [] };
}

// ---------------------------------------------------------------------------
// Static conflict & precedence overlap detector (D-07, D-01)
// ---------------------------------------------------------------------------

const BUILTIN_PRECEDENCE_HINTS: ReadonlyArray<{
  re: RegExp;
  builtinId: BuiltinRuleId;
}> = [
  { re: /\bstart-process\b|\bsaps\b/i, builtinId: "start_process_detached" },
  { re: /\bcmd(?:\.exe)?\s+\/[ck]\s+start\b/i, builtinId: "cmd_c_start" },
  { re: /diagnostics\.process/i, builtinId: "dotnet_detached_start" },
  { re: /\bwscript(?:\.exe)?\b/i, builtinId: "wscript_detached" },
];

const PYTHON_TARGET_RE = /\b(?:python(?:3(?:\.\d+)?)?|py|pytest)(?:\.exe)?\b/i;

const SEVERITY_RANK: Record<HygieneRuleSeverity, number> = {
  deny: 0,
  warn: 1,
  hint: 2,
};

function sortPacksDeterministic(packs: readonly RulePack[]): RulePack[] {
  return [...packs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function hasExemptionMatchingText(rule: CustomHygieneRule, text: string): boolean {
  if (!rule.exemptions || rule.exemptions.length === 0) {
    return false;
  }
  const lower = text.toLowerCase();
  for (const ex of rule.exemptions) {
    if (ex.matcher === "substring") {
      if (lower.includes(ex.pattern.toLowerCase())) {
        return true;
      }
    } else {
      try {
        if (new RegExp(ex.pattern, ex.flags ?? "").test(text)) {
          return true;
        }
      } catch {
        // Ignore invalid regex in conflict hint
      }
    }
  }
  return false;
}

/**
 * Statically detects built-in precedence overlaps, Python rewrite ordering interactions,
 * cross-pack/in-pack duplicate patterns, and commandPrefix shadowing, returning a bounded
 * summary ordered deterministically by severity priority (`deny` > `warn` > `hint`).
 */
export function detectRuleConflictsWithSummary(
  packs: readonly RulePack[],
  maxConflicts: number = MAX_RULE_CONFLICTS,
): RuleConflictSummary {
  const cap = Math.max(0, maxConflicts);
  const denyWarnings: RuleConflictWarning[] = [];
  const warnWarnings: RuleConflictWarning[] = [];
  const hintWarnings: RuleConflictWarning[] = [];
  let totalConflictCount = 0;

  const pushWarning = (warning: RuleConflictWarning): void => {
    totalConflictCount += 1;
    if (warning.severity === "deny") {
      if (denyWarnings.length < cap) {
        denyWarnings.push(warning);
      }
    } else if (warning.severity === "warn") {
      if (warnWarnings.length < cap) {
        warnWarnings.push(warning);
      }
    } else if (hintWarnings.length < cap) {
      hintWarnings.push(warning);
    }
  };

  const sortedPacks = sortPacksDeterministic(packs);

  const activeOrdered: Array<{ packId: string; rule: CustomHygieneRule; order: number }> = [];
  let orderCounter = 0;

  for (const pack of sortedPacks) {
    for (const rule of pack.rules) {
      if (!pack.enabled || !rule.enabled) {
        continue;
      }
      activeOrdered.push({ packId: pack.id, rule, order: orderCounter });
      orderCounter += 1;

      // 1. Built-in 4 hard denies precedence
      for (const hint of BUILTIN_PRECEDENCE_HINTS) {
        if (hint.re.test(rule.pattern)) {
          pushWarning({
            kind: "builtin_precedence",
            packId: pack.id,
            ruleId: rule.id,
            relatedRuleId: hint.builtinId,
            severity: rule.severity,
            detail: `Built-in Tier 1 rule "${hint.builtinId}" always executes before custom rules and cannot be downgraded.`,
          });
          break;
        }
      }

      // 2. Built-in python_unbuffered rewrite ordering
      if (PYTHON_TARGET_RE.test(rule.pattern)) {
        pushWarning({
          kind: "python_rewrite_order",
          packId: pack.id,
          ruleId: rule.id,
          relatedRuleId: "python_unbuffered",
          severity: rule.severity,
          detail:
            rule.severity === "deny"
              ? 'Custom "deny" evaluates before built-in "python_unbuffered" rewrite (Tier 2 > Tier 3).'
              : 'Single-line Python commands match built-in "python_unbuffered" rewrite first (Tier 3 > Tier 4/5); this rule only triggers when rewrite does not apply.',
        });
      }
    }
  }

  // Sort by D-01 effective precedence: severity rank (deny < warn < hint), then packId asc + rule order
  const byPrecedence = [...activeOrdered].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.rule.severity] - SEVERITY_RANK[b.rule.severity];
    if (sevDiff !== 0) {
      return sevDiff;
    }
    return a.order - b.order;
  });

  // 3. Duplicate normalized pattern (preserve case for case-sensitive regex rules)
  const seenPatterns = new Map<string, { packId: string; rule: CustomHygieneRule }>();
  for (const item of byPrecedence) {
    let normKey: string;
    if (item.rule.matcher === "regex") {
      const rawFlags = item.rule.flags ?? "";
      const normFlags = `${rawFlags.includes("i") ? "i" : ""}${rawFlags.includes("m") ? "m" : ""}`;
      const normPattern = normFlags.includes("i")
        ? item.rule.pattern.trim().toLowerCase()
        : item.rule.pattern.trim();
      normKey = `regex\0${normFlags}\0${normPattern}`;
    } else {
      const basePattern =
        item.rule.matcher === "commandPrefix"
          ? item.rule.pattern.trim().toLowerCase()
          : item.rule.pattern.toLowerCase();
      normKey = `${item.rule.matcher}\0${basePattern}\0`;
    }
    const existing = seenPatterns.get(normKey);
    if (existing) {
      pushWarning({
        kind: "duplicate_pattern",
        packId: item.packId,
        ruleId: item.rule.id,
        relatedRuleId: `${existing.packId}/${existing.rule.id}`,
        severity: item.rule.severity,
        detail: `Duplicate pattern shadowed by higher-precedence rule "${existing.packId}/${existing.rule.id}".`,
      });
    } else {
      seenPatterns.set(normKey, item);
    }
  }

  // 4. commandPrefix shadowing
  const prefixRules = byPrecedence.filter((item) => item.rule.matcher === "commandPrefix");
  for (let i = 0; i < prefixRules.length; i += 1) {
    const earlier = prefixRules[i];
    const pEarlier = earlier.rule.pattern.trim().toLowerCase();
    for (let j = i + 1; j < prefixRules.length; j += 1) {
      const later = prefixRules[j];
      const pLater = later.rule.pattern.trim().toLowerCase();
      if (
        pLater.length > pEarlier.length &&
        pLater.startsWith(pEarlier) &&
        /\s/.test(pLater[pEarlier.length]) &&
        !hasExemptionMatchingText(earlier.rule, later.rule.pattern)
      ) {
        pushWarning({
          kind: "prefix_shadow",
          packId: later.packId,
          ruleId: later.rule.id,
          relatedRuleId: `${earlier.packId}/${earlier.rule.id}`,
          severity: later.rule.severity,
          detail: `Prefix "${later.rule.pattern}" may be shadowed by broader rule "${earlier.packId}/${earlier.rule.id}" ("${earlier.rule.pattern}").`,
        });
      }
    }
  }

  const conflicts = [...denyWarnings, ...warnWarnings, ...hintWarnings].slice(0, cap);
  return {
    conflicts,
    conflictsTruncated: totalConflictCount > conflicts.length,
    totalConflictCount,
  };
}

/**
 * Statically detects built-in precedence overlaps, Python rewrite ordering interactions,
 * cross-pack/in-pack duplicate patterns, and commandPrefix shadowing (bounded to MAX_RULE_CONFLICTS).
 */
export function detectRuleConflicts(packs: readonly RulePack[]): RuleConflictWarning[] {
  return detectRuleConflictsWithSummary(packs, MAX_RULE_CONFLICTS).conflicts;
}

// ---------------------------------------------------------------------------
// Compact active-rules.json compiler (D-01, D-02)
// ---------------------------------------------------------------------------

function toCompactMatcherKind(matcher: HygieneRuleMatcher): 0 | 1 | 2 {
  if (matcher === "commandPrefix") {
    return 0;
  }
  if (matcher === "substring") {
    return 1;
  }
  return 2;
}

function toCompactExemptions(
  exemptions: readonly HygieneRuleExemption[] | undefined,
): CompactActiveExemption[] | undefined {
  if (!exemptions || exemptions.length === 0) {
    return undefined;
  }
  return exemptions.map((ex): CompactActiveExemption => {
    if (ex.matcher === "substring") {
      return [0, ex.pattern];
    }
    return ex.flags ? [1, ex.pattern, ex.flags] : [1, ex.pattern];
  });
}

/**
 * Compiles enabled deny/warn custom rules into the minimal `{ v: 1, d, w }` Hook index,
 * excluding disabled packs/rules and `hint` rules while preserving deterministic packId order.
 */
export function compileActiveRulesIndex(packs: readonly RulePack[]): CompactActiveRulesIndex {
  const sortedPacks = sortPacksDeterministic(packs);
  const denyBucket: CompactActiveRule[] = [];
  const warnBucket: CompactActiveRule[] = [];

  for (const pack of sortedPacks) {
    if (!pack.enabled) {
      continue;
    }
    for (const rule of pack.rules) {
      if (!rule.enabled || rule.severity === "hint") {
        continue;
      }
      const compactExemptions = toCompactExemptions(rule.exemptions);
      const compactRule: CompactActiveRule = {
        i: `${pack.id}/${rule.id}`,
        k: toCompactMatcherKind(rule.matcher),
        p: rule.pattern,
        ...(rule.matcher === "regex" && rule.flags ? { f: rule.flags } : {}),
        m: rule.message,
        ...(compactExemptions ? { e: compactExemptions } : {}),
      };
      if (rule.severity === "deny") {
        denyBucket.push(compactRule);
      } else {
        warnBucket.push(compactRule);
      }
    }
  }

  const d = denyBucket.slice(0, MAX_TOTAL_CUSTOM_RULES);
  const remaining = Math.max(0, MAX_TOTAL_CUSTOM_RULES - d.length);
  const w = warnBucket.slice(0, remaining);

  return { v: 1, d, w };
}

// ---------------------------------------------------------------------------
// Isomorphic PowerShell scanner & full-chain Dry-Run simulator (D-01..D-04, D-13)
// ---------------------------------------------------------------------------

interface ScannedStatement {
  stripped: string;
  code: string;
}

interface InternalScanResult {
  stripped: string;
  comments: string[];
  hasAllowMarker: boolean;
  isMultiLine: boolean;
  hasHereString: boolean;
  statements: ScannedStatement[];
}

const ALLOW_COMMENT_RE =
  /^(?:#\s*agy-vitals:allow(?:\s|$)|<#\s*agy-vitals:allow(?:\s[\s\S]*?)?#>)/i;
const CMD_PREFIX = String.raw`^(?:(?:\$\(|\()\s*)?(?:&\s*|\.\s+)?(?:\$[A-Za-z_]\w*\s*=\s*)?`;
const START_PROCESS_CMD_RE = new RegExp(`${CMD_PREFIX}(?:start-process|saps|start)(?=\\s|$)`, "i");
const CMD_C_PREFIX_RE = new RegExp(`${CMD_PREFIX}cmd(?:\\.exe)?\\s+\\/[ck](?:\\s|$)`, "i");
const CMD_C_START_RE = new RegExp(
  `${CMD_PREFIX}cmd(?:\\.exe)?\\s+\\/[ck]\\s+(?:["']\\s*)?(?:&\\s*)?start(?:\\.exe)?(?:\\s|$|["'])`,
  "i",
);
const DOTNET_START_RE = /\[(?:system\.)?diagnostics\.process\]::start\s*\(/i;
const WAIT_FOR_EXIT_RE = /\.waitforexit\s*\(/i;
const WSCRIPT_CMD_RE = new RegExp(`${CMD_PREFIX}wscript(?:\\.exe)?(?:\\s|$)`, "i");
const FLAG_WAIT_RE = /(?:^|\s)-wait(?:\s|$|:\s*(?:\$true|1)\b)/i;
const FLAG_REDIRECT_OUT_RE = /(?:^|\s)-redirectstandardoutput(?:\s|$|:)/i;
const FLAG_REDIRECT_ERR_RE = /(?:^|\s)-redirectstandarderror(?:\s|$|:)/i;
const UNSAFE_PYTHON_STRIPPED_RE =
  /[|;><&{}`]|\$\(|\$\{|(?:^|\s)(?:-u|--version|-V|--help|-h)(?:\s|$)/;
const UNSAFE_PYTHON_RAW_RE = /\$\(|\$\{|\bPYTHONUNBUFFERED\b/i;
const PYTHON_BASENAME_RE = /^(?:python(?:3(?:\.\d+)?)?|py|pytest)(?:\.exe)?$/i;
const STMT_CALL_PREFIX_RE = /^(?:\$[A-Za-z_]\w*\s*=\s*)?(?:&\s*|\.\s+)?/;

const BUILTIN_DENY_MESSAGES: Record<Exclude<BuiltinRuleId, "python_unbuffered">, string> = {
  start_process_detached:
    'Start-Process/saps/start without -Wait or output redirection leaks pipe handles. Fix: Start-Process -Wait -FilePath "<exe>" (or redirect stdout+stderr).',
  cmd_c_start:
    "cmd /c start spawns a detached process that leaks pipe handles. Fix: run the exe directly or use Start-Process -Wait.",
  dotnet_detached_start:
    'Process::Start() without .WaitForExit() leaks pipe handles. Fix: [Diagnostics.Process]::Start("<exe>").WaitForExit().',
  wscript_detached:
    'wscript.exe spawns a detached GUI host. Fix: use cscript.exe //NoLogo "<script.vbs>".',
};

function scanPowerShellInternal(command: string): InternalScanResult {
  const len = command.length;
  const comments: string[] = [];
  const statements: ScannedStatement[] = [];
  let stripped = "";
  let stmtStripped = "";
  let stmtCode = "";
  const isMultiLine = command.includes("\n") || command.includes("\r");
  let hasHereString = false;

  const flushStatement = (): void => {
    if (stmtStripped.trim().length > 0 || stmtCode.trim().length > 0) {
      statements.push({ stripped: stmtStripped, code: stmtCode });
    }
    stmtStripped = "";
    stmtCode = "";
  };

  const pushCode = (strippedChunk: string, codeChunk: string): void => {
    stripped += strippedChunk;
    stmtStripped += strippedChunk;
    stmtCode += codeChunk;
  };

  let i = 0;
  while (i < len) {
    const ch = command[i];

    if (ch === "\r" || ch === "\n") {
      stripped += ch;
      flushStatement();
      i += 1;
      continue;
    }

    if (ch === "`" && i + 1 < len) {
      const pair = ch + command[i + 1];
      pushCode(pair, pair);
      i += 2;
      continue;
    }

    const next = command[i + 1];
    if (
      ch === "@" &&
      (next === '"' || next === "'") &&
      (command[i + 2] === "\r" || command[i + 2] === "\n")
    ) {
      hasHereString = true;
      const start = i;
      i += 2;
      while (i < len) {
        if (
          command[i] === next &&
          command[i + 1] === "@" &&
          (command[i - 1] === "\n" || command[i - 1] === "\r")
        ) {
          i += 2;
          break;
        }
        i += 1;
      }
      pushCode(" ", command.slice(start, i));
      continue;
    }

    if (ch === "<" && next === "#") {
      const start = i;
      i += 2;
      while (i < len) {
        if (command[i] === "#" && command[i + 1] === ">") {
          i += 2;
          break;
        }
        i += 1;
      }
      comments.push(command.slice(start, i).trim());
      pushCode(" ", " ");
      continue;
    }

    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (command[i] === "'") {
          if (command[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      pushCode("''", command.slice(start, i));
      continue;
    }

    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        const cur = command[i];
        if (cur === "`" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      pushCode('""', command.slice(start, i));
      continue;
    }

    if (ch === "#" && (i === 0 || /[\s;()|&{}]/.test(command[i - 1]))) {
      const start = i;
      while (i < len && command[i] !== "\r" && command[i] !== "\n") {
        i += 1;
      }
      comments.push(command.slice(start, i).trim());
      continue;
    }

    if (";|{}".includes(ch)) {
      stripped += ch;
      if (ch === "|" && next === "|") {
        stripped += "|";
        i += 2;
      } else {
        i += 1;
      }
      flushStatement();
      continue;
    }

    if (ch === "&" && next === "&") {
      stripped += "&&";
      flushStatement();
      i += 2;
      continue;
    }

    pushCode(ch, ch);
    i += 1;
  }

  flushStatement();

  return {
    stripped,
    comments,
    hasAllowMarker: comments.some((comment) => ALLOW_COMMENT_RE.test(comment)),
    isMultiLine,
    hasHereString,
    statements,
  };
}

function detectBuiltinHardDenies(statements: readonly ScannedStatement[]): DryRunRuleMatch[] {
  const hits: DryRunRuleMatch[] = [];
  const seen = new Set<string>();

  for (const stmt of statements) {
    const seg = stmt.stripped.trim();
    if (seg.length === 0) {
      continue;
    }

    const pushHit = (id: Exclude<BuiltinRuleId, "python_unbuffered">): void => {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
      hits.push({
        fullId: id,
        packId: "builtin",
        ruleId: id,
        severity: "deny",
        matcher: "builtin",
        message: BUILTIN_DENY_MESSAGES[id],
        tier: 1,
      });
    };

    if (START_PROCESS_CMD_RE.test(seg)) {
      const hasWait = FLAG_WAIT_RE.test(seg);
      const hasDualRedirect = FLAG_REDIRECT_OUT_RE.test(seg) && FLAG_REDIRECT_ERR_RE.test(seg);
      if (!hasWait && !hasDualRedirect) {
        pushHit("start_process_detached");
      }
    }

    if (CMD_C_PREFIX_RE.test(seg) && CMD_C_START_RE.test(stmt.code.trim())) {
      pushHit("cmd_c_start");
    }

    if (DOTNET_START_RE.test(seg) && !WAIT_FOR_EXIT_RE.test(seg)) {
      pushHit("dotnet_detached_start");
    }

    if (WSCRIPT_CMD_RE.test(seg)) {
      pushHit("wscript_detached");
    }
  }

  return hits;
}

function extractFirstExecutableToken(trimmed: string): string | null {
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    const endQuote = trimmed.indexOf(first, 1);
    if (endQuote <= 1) {
      return null;
    }
    return trimmed.slice(1, endQuote);
  }
  const match = /^(\S+)/.exec(trimmed);
  return match ? match[1] : null;
}

function tryBuildPythonRewrite(rawCommand: string, scan: InternalScanResult): string | undefined {
  if (scan.isMultiLine || scan.hasHereString || scan.comments.length > 0) {
    return undefined;
  }
  const trimmed = rawCommand.trim();
  const strippedTrimmed = scan.stripped.trim();
  if (
    !trimmed ||
    !strippedTrimmed ||
    UNSAFE_PYTHON_STRIPPED_RE.test(strippedTrimmed) ||
    UNSAFE_PYTHON_RAW_RE.test(trimmed)
  ) {
    return undefined;
  }
  const firstToken = extractFirstExecutableToken(trimmed);
  if (firstToken === null) {
    return undefined;
  }
  const baseName = firstToken.slice(
    Math.max(firstToken.lastIndexOf("/"), firstToken.lastIndexOf("\\")) + 1,
  );
  if (!PYTHON_BASENAME_RE.test(baseName)) {
    return undefined;
  }
  return `$env:PYTHONUNBUFFERED='1'; ${trimmed}`;
}

function matchesCustomPattern(rule: CustomHygieneRule, segments: readonly string[]): boolean {
  if (rule.matcher === "commandPrefix") {
    const prefixLower = rule.pattern.trim().toLowerCase();
    if (!prefixLower) {
      return false;
    }
    return segments.some((seg) => {
      const cmd = seg.replace(STMT_CALL_PREFIX_RE, "").toLowerCase();
      return (
        cmd === prefixLower ||
        (cmd.startsWith(prefixLower) && /^\s/.test(cmd.slice(prefixLower.length)))
      );
    });
  }
  if (rule.matcher === "substring") {
    const subLower = rule.pattern.toLowerCase();
    return segments.some((seg) => seg.toLowerCase().includes(subLower));
  }
  const regexCheck = validateSafeRegexPattern(rule.pattern, rule.flags, MAX_RULE_PATTERN_CHARS);
  if (!regexCheck.ok) {
    return false;
  }
  try {
    const re = new RegExp(rule.pattern, regexCheck.normalizedFlags);
    return segments.some((seg) => re.test(seg));
  } catch {
    return false;
  }
}

function findMatchedExemption(
  rule: CustomHygieneRule,
  segments: readonly string[],
): string | undefined {
  if (!rule.exemptions || rule.exemptions.length === 0) {
    return undefined;
  }
  for (const ex of rule.exemptions) {
    if (ex.matcher === "substring") {
      const exLower = ex.pattern.toLowerCase();
      if (segments.some((seg) => seg.toLowerCase().includes(exLower))) {
        return ex.pattern;
      }
    } else {
      const regexCheck = validateSafeRegexPattern(
        ex.pattern,
        ex.flags,
        MAX_EXEMPTION_PATTERN_CHARS,
      );
      if (!regexCheck.ok) {
        continue;
      }
      try {
        const re = new RegExp(ex.pattern, regexCheck.normalizedFlags);
        if (segments.some((seg) => re.test(seg))) {
          return ex.pattern;
        }
      } catch {
        // Fail-open
      }
    }
  }
  return undefined;
}

function clampDenyReason(reason: string): string {
  return reason.length < MAX_DENY_REASON_CHARS
    ? reason
    : reason.slice(0, MAX_DENY_REASON_CHARS - 1);
}

function mergePacksWithDraft(
  packs: readonly RulePack[],
  draftRule: CustomHygieneRule | null | undefined,
  draftPackId: string,
): RulePack[] {
  const sorted = sortPacksDeterministic(packs);
  if (!draftRule) {
    return sorted;
  }
  const targetIdx = sorted.findIndex((p) => p.id === draftPackId);
  if (targetIdx >= 0) {
    const existingPack = sorted[targetIdx];
    const filteredRules = existingPack.rules.filter((r) => r.id !== draftRule.id);
    const updated: RulePack = {
      ...existingPack,
      enabled: true,
      rules: [...filteredRules, draftRule],
    };
    return [...sorted.slice(0, targetIdx), updated, ...sorted.slice(targetIdx + 1)];
  }
  return sortPacksDeterministic([
    ...sorted,
    {
      schemaVersion: 1,
      id: draftPackId,
      name: "Draft Preview",
      version: "1.0.0",
      enabled: true,
      rules: [draftRule],
    },
  ]);
}

/**
 * Evaluates a sample PowerShell command against built-in 5 rules, enabled custom rule packs
 * (including `hint` rules), and an optional unsaved `draftRule` with zero side effects.
 */
export function evaluateHygieneRulesDryRun(input: DryRunEvaluateInput): DryRunEvaluateResult {
  const strictMode = input.strictMode ?? true;
  const rawCommand = typeof input.command === "string" ? input.command : "";
  if (rawCommand.trim().length === 0) {
    return {
      decision: "allow",
      hasAllowMarker: false,
      strictMode,
      winningMatch: null,
      shadowedMatches: [],
      exemptedMatches: [],
      hintMatches: [],
    };
  }

  const scan = scanPowerShellInternal(rawCommand);
  const strippedSegments = scan.statements
    .map((stmt) => stmt.stripped.trim())
    .filter((seg) => seg.length > 0);

  const tier1Hits = detectBuiltinHardDenies(scan.statements);
  const tier2Hits: DryRunRuleMatch[] = [];
  const tier4Hits: DryRunRuleMatch[] = [];
  const hintMatches: DryRunRuleMatch[] = [];
  const exemptedMatches: DryRunRuleMatch[] = [];

  const effectivePacks = mergePacksWithDraft(
    input.packs,
    input.draftRule,
    input.draftPackId ?? LOCAL_CUSTOM_PACK_ID,
  );

  for (const pack of effectivePacks) {
    if (!pack.enabled) {
      continue;
    }
    for (const rule of pack.rules) {
      if (!rule.enabled) {
        continue;
      }
      if (!matchesCustomPattern(rule, strippedSegments)) {
        continue;
      }
      const tier: 2 | 4 | 5 = rule.severity === "deny" ? 2 : rule.severity === "warn" ? 4 : 5;
      const baseMatch: DryRunRuleMatch = {
        fullId: `${pack.id}/${rule.id}`,
        packId: pack.id,
        ruleId: rule.id,
        severity: rule.severity,
        matcher: rule.matcher,
        message: rule.message,
        tier,
      };
      const matchedEx = findMatchedExemption(rule, strippedSegments);
      if (matchedEx !== undefined) {
        exemptedMatches.push({ ...baseMatch, exemptionMatched: matchedEx });
        continue;
      }
      if (rule.severity === "deny") {
        tier2Hits.push(baseMatch);
      } else if (rule.severity === "warn") {
        tier4Hits.push(baseMatch);
      } else {
        hintMatches.push(baseMatch);
      }
    }
  }

  const rewrittenCommand = tryBuildPythonRewrite(rawCommand, scan);
  const tier3Hits: DryRunRuleMatch[] =
    rewrittenCommand !== undefined
      ? [
          {
            fullId: "python_unbuffered",
            packId: "builtin",
            ruleId: "python_unbuffered",
            severity: "overwrite",
            matcher: "builtin",
            message: BUILTIN_HYGIENE_RULES[4].summary,
            tier: 3,
          },
        ]
      : [];

  const runtimeOrdered = [...tier1Hits, ...tier2Hits, ...tier3Hits, ...tier4Hits];
  if (runtimeOrdered.length === 0) {
    return {
      decision: "allow",
      hasAllowMarker: scan.hasAllowMarker,
      strictMode,
      winningMatch: null,
      shadowedMatches: [],
      exemptedMatches,
      hintMatches,
    };
  }

  const [winningMatch, ...shadowedMatches] = runtimeOrdered;

  if (winningMatch.tier === 1 || winningMatch.tier === 2) {
    if (scan.hasAllowMarker || !strictMode) {
      return {
        decision: "bypassed",
        matchedRuleId: winningMatch.fullId,
        hasAllowMarker: scan.hasAllowMarker,
        strictMode,
        winningMatch,
        shadowedMatches,
        exemptedMatches,
        hintMatches,
      };
    }
    const prefix = winningMatch.tier === 1 ? "Blocked: " : `Blocked [${winningMatch.fullId}]: `;
    const reason = clampDenyReason(
      `${prefix}${winningMatch.message} To bypass: ${PRE_TOOL_ALLOW_MARKER}`,
    );
    return {
      decision: "deny",
      matchedRuleId: winningMatch.fullId,
      reason,
      hasAllowMarker: scan.hasAllowMarker,
      strictMode,
      winningMatch,
      shadowedMatches,
      exemptedMatches,
      hintMatches,
    };
  }

  if (winningMatch.tier === 3) {
    return {
      decision: "rewritten",
      matchedRuleId: "python_unbuffered",
      rewrittenCommand,
      hasAllowMarker: scan.hasAllowMarker,
      strictMode,
      winningMatch,
      shadowedMatches,
      exemptedMatches,
      hintMatches,
    };
  }

  return {
    decision: "warn",
    matchedRuleId: winningMatch.fullId,
    reason: winningMatch.message,
    hasAllowMarker: scan.hasAllowMarker,
    strictMode,
    winningMatch,
    shadowedMatches,
    exemptedMatches,
    hintMatches,
  };
}

// ---------------------------------------------------------------------------
// Insights -> Rule Draft derivation (D-14, T-10-04)
// ---------------------------------------------------------------------------

const PLACEHOLDER_RE = /<(?:PATH|NUM|ID|URL|STR|ARG|SCRIPT|USER|REDACTED|EMPTY)>/g;
const LEADING_ENV_TOKEN_RE =
  /^(?:\$env:[A-Za-z_]\w*\s*=\s*\S+\s*;?\s*|[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/i;
const SAFE_SUBCOMMAND_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,30}$/;

function fnv1aShortHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 4);
}

function toSafeSlugSegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return cleaned || "cmd";
}

/**
 * Derives a safe `severity: "warn"` draft rule from a Phase 9 HangPatternProfileEntry,
 * preferring `commandPrefix` when a clean executable/subcommand exists and falling back
 * to redacted placeholder-stripped `substring` otherwise.
 */
export function deriveDraftRuleFromHangPattern(
  pattern: HangPatternProfileEntry,
): CustomHygieneRule {
  const safeSample = redactLogForCopy(pattern.sampleCommandRedacted ?? "")
    .replace(LEADING_ENV_TOKEN_RE, "")
    .trim();
  const safeExe = (pattern.executable ?? "").trim();
  const exeClean = /^[A-Za-z0-9._-]+$/.test(safeExe) && !safeExe.startsWith("<");

  let matcher: HygieneRuleMatcher = "substring";
  let rulePattern = "";

  if (exeClean) {
    matcher = "commandPrefix";
    const tokens = safeSample.split(/\s+/).filter(Boolean);
    const second = tokens[1];
    if (
      tokens.length >= 2 &&
      tokens[0].toLowerCase() === safeExe.toLowerCase() &&
      SAFE_SUBCOMMAND_RE.test(second) &&
      !second.startsWith("-")
    ) {
      rulePattern = `${tokens[0]} ${second}`;
    } else {
      rulePattern = safeExe;
    }
  } else {
    const withoutPlaceholders = safeSample.replace(PLACEHOLDER_RE, " ").replace(/\s+/g, " ").trim();
    const fpClean = redactLogForCopy(pattern.fingerprint ?? "")
      .replace(PLACEHOLDER_RE, " ")
      .replace(/\s+/g, " ")
      .trim();
    const candidate = withoutPlaceholders || fpClean || "command";
    rulePattern = candidate.slice(0, MAX_RULE_PATTERN_CHARS).trim() || "command";
  }

  rulePattern = rulePattern.slice(0, MAX_RULE_PATTERN_CHARS);

  const hashSuffix = fnv1aShortHex(`${pattern.fingerprint}\0${rulePattern}`);
  const exeSlug = toSafeSlugSegment(exeClean ? safeExe : rulePattern).slice(0, 40);
  let ruleId = `draft-${exeSlug}-${hashSuffix}`.slice(0, 64);
  if (!RULE_SLUG_RE.test(ruleId) || BUILTIN_RULE_ID_SET.has(ruleId)) {
    ruleId = `draft-${hashSuffix}`;
  }

  const rootCauseNote = pattern.dominantRootCause ? ` (${pattern.dominantRootCause})` : "";
  const message =
    `Review "${rulePattern}"${rootCauseNote} before execution to avoid silent hangs or detached prompts.`.slice(
      0,
      MAX_RULE_MESSAGE_CHARS,
    );

  return {
    id: ruleId,
    title: `Draft guard for ${rulePattern}`.slice(0, MAX_RULE_TITLE_CHARS),
    enabled: true,
    matcher,
    pattern: rulePattern,
    severity: "warn",
    message,
  };
}
