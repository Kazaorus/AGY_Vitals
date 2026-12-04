import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileUp,
  Lock,
  Play,
  RefreshCw,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import { type ChangeEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  BUILTIN_HYGIENE_RULES,
  COMMUNITY_EXAMPLE_RULE_PACK,
  type CustomHygieneRule,
  type HygieneRuleExemption,
  type HygieneRuleMatcher,
  type HygieneRuleSeverity,
  type HygieneRuleValidationErrorCode,
  type HygieneRuleValidationIssue,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACK_JSON_BYTES,
  MAX_RULE_PACKS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  type RuleConflictWarning,
  type RulePack,
  redactLogForCopy,
  type SurfaceType,
  validateCustomHygieneRule,
  validateRulePack,
} from "../../shared";
import type { I18nKey, I18nTranslator } from "../../shared/i18n";
import { copyTextWithFallback } from "../bridge/clipboard";
import type {
  DeleteRuleInput,
  DeleteRuleResult,
  RulePackOverwritePreview,
  RulesErrorOperation,
  RulesListSnapshot,
  SaveLocalRuleInput,
  SaveLocalRuleResult,
  SaveRulePackInput,
  SaveRulePackResult,
  TestRulesInput,
  TestRulesResult,
  ToggleRuleInput,
  ToggleRuleResult,
} from "../bridge/use-mcp-app";
import { useSpinningIcon } from "../hooks/use-spinning-icon";
import { useI18n } from "../i18n/I18nProvider";

export type RulesViewTab = "list" | "tester" | "author";

export interface RulesDraftSeed {
  id: number;
  draftRule: CustomHygieneRule;
  sampleCommand: string;
}

export interface RulesViewProps {
  surface: SurfaceType;
  rulesData: RulesListSnapshot | null;
  loading: boolean;
  refreshing?: boolean;
  mutating: boolean;
  errorCode: string | null;
  errorOperation?: RulesErrorOperation | null;
  dryRunResult: TestRulesResult | null;
  dryRunRunning: boolean;
  draftSeed?: RulesDraftSeed | null;
  onRefresh: () => void;
  onSaveRulePack: (input: SaveRulePackInput) => Promise<SaveRulePackResult | null>;
  onSaveLocalRule: (input: SaveLocalRuleInput) => Promise<SaveLocalRuleResult | null>;
  onToggleRule: (input: ToggleRuleInput) => Promise<ToggleRuleResult | null>;
  onDeleteRule: (input: DeleteRuleInput) => Promise<DeleteRuleResult | null>;
  onTestRules: (input: TestRulesInput) => Promise<TestRulesResult | null>;
}

interface DeleteConfirmTarget {
  packId: string;
  ruleId?: string;
}

type RulesOperationKind = "fetch" | "mutation" | "test";

const RULE_TABS: ReadonlyArray<{ id: RulesViewTab; labelKey: I18nKey }> = [
  { id: "list", labelKey: "rules.tabs.list" },
  { id: "tester", labelKey: "rules.tabs.tester" },
  { id: "author", labelKey: "rules.tabs.author" },
];

const VALIDATION_KEY_MAP: Record<HygieneRuleValidationErrorCode, I18nKey> = {
  INVALID_INPUT: "rules.validation.INVALID_INPUT",
  INVALID_SLUG: "rules.validation.INVALID_SLUG",
  RESERVED_ID: "rules.validation.RESERVED_ID",
  DUPLICATE_RULE_ID: "rules.validation.DUPLICATE_RULE_ID",
  PACK_LIMIT_EXCEEDED: "rules.validation.PACK_LIMIT_EXCEEDED",
  TOTAL_RULE_LIMIT_EXCEEDED: "rules.validation.TOTAL_RULE_LIMIT_EXCEEDED",
  PACK_RULES_EMPTY: "rules.validation.PACK_RULES_EMPTY",
  PACK_RULES_LIMIT_EXCEEDED: "rules.validation.PACK_RULES_LIMIT_EXCEEDED",
  INVALID_PACK_METADATA: "rules.validation.INVALID_PACK_METADATA",
  INVALID_MATCHER: "rules.validation.INVALID_MATCHER",
  INVALID_SEVERITY: "rules.validation.INVALID_SEVERITY",
  INVALID_RULE_FIELDS: "rules.validation.INVALID_RULE_FIELDS",
  PATTERN_EMPTY: "rules.validation.PATTERN_EMPTY",
  PATTERN_TOO_LONG: "rules.validation.PATTERN_TOO_LONG",
  MESSAGE_EMPTY: "rules.validation.MESSAGE_EMPTY",
  MESSAGE_TOO_LONG: "rules.validation.MESSAGE_TOO_LONG",
  EXEMPTIONS_LIMIT_EXCEEDED: "rules.validation.EXEMPTIONS_LIMIT_EXCEEDED",
  EXEMPTION_INVALID: "rules.validation.EXEMPTION_INVALID",
  EXEMPTION_TOO_LONG: "rules.validation.EXEMPTION_TOO_LONG",
  REGEX_INVALID_FLAGS: "rules.validation.REGEX_INVALID_FLAGS",
  REGEX_SYNTAX_ERROR: "rules.validation.REGEX_SYNTAX_ERROR",
  REGEX_BACKREFERENCE_FORBIDDEN: "rules.validation.REGEX_BACKREFERENCE_FORBIDDEN",
  REGEX_LOOKAROUND_FORBIDDEN: "rules.validation.REGEX_LOOKAROUND_FORBIDDEN",
  REGEX_NESTED_QUANTIFIER: "rules.validation.REGEX_NESTED_QUANTIFIER",
  REGEX_AMBIGUOUS_ALTERNATION: "rules.validation.REGEX_AMBIGUOUS_ALTERNATION",
  REGEX_QUANTIFIER_BOUND_TOO_LARGE: "rules.validation.REGEX_QUANTIFIER_BOUND_TOO_LARGE",
};

const MATCHER_LABEL_KEYS: Record<HygieneRuleMatcher, I18nKey> = {
  commandPrefix: "rules.packs.matcher.commandPrefix",
  substring: "rules.packs.matcher.substring",
  regex: "rules.packs.matcher.regex",
};

const SEVERITY_LABEL_KEYS: Record<HygieneRuleSeverity, I18nKey> = {
  deny: "rules.packs.severity.deny",
  warn: "rules.packs.severity.warn",
  hint: "rules.packs.severity.hint",
};

function sanitizeRulePackValue<T>(value: T): T {
  if (typeof value === "string") {
    return redactLogForCopy(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRulePackValue(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = sanitizeRulePackValue(v);
      }
    }
    return out as T;
  }
  return value;
}

function formatSeverityPillClass(severity: HygieneRuleSeverity | "overwrite"): string {
  if (severity === "deny") {
    return "border-status-err-border bg-status-err-bg text-status-err";
  }
  if (severity === "warn" || severity === "overwrite") {
    return "border-status-warn-border bg-status-warn-bg text-status-warn";
  }
  return "border-status-info-border bg-status-info-bg text-status-info";
}

function formatDecisionPillClass(
  decision: "allow" | "deny" | "rewritten" | "warn" | "bypassed",
): string {
  if (decision === "deny") {
    return "border-status-err-border bg-status-err-bg text-status-err";
  }
  if (decision === "warn" || decision === "bypassed") {
    return "border-status-warn-border bg-status-warn-bg text-status-warn";
  }
  if (decision === "rewritten") {
    return "border-status-info-border bg-status-info-bg text-status-info";
  }
  return "border-status-ok-border bg-status-ok-bg text-status-ok";
}

function formatConflictMessage(conflict: RuleConflictWarning, t: I18nTranslator): string {
  const fullId = `${conflict.packId}/${conflict.ruleId}`;
  const related = conflict.relatedRuleId ?? "";
  switch (conflict.kind) {
    case "builtin_precedence":
      return t("rules.conflicts.kind.builtin_precedence", { ruleId: fullId });
    case "python_rewrite_order":
      return t(
        conflict.severity === "deny"
          ? "rules.conflicts.kind.python_rewrite_order_before"
          : "rules.conflicts.kind.python_rewrite_order_after",
        { ruleId: fullId },
      );
    case "duplicate_pattern":
      return t("rules.conflicts.kind.duplicate_pattern", { relatedRuleId: related });
    case "prefix_shadow":
      return t("rules.conflicts.kind.prefix_shadow", { relatedRuleId: related });
  }
}

function formatValidationIssue(issue: HygieneRuleValidationIssue, t: I18nTranslator): string {
  const key = VALIDATION_KEY_MAP[issue.errorCode] ?? "rules.validation.INVALID_INPUT";
  return t(key);
}

function ValidationIssuesAlert({
  issues,
  t,
}: {
  issues: readonly HygieneRuleValidationIssue[];
  t: I18nTranslator;
}) {
  if (issues.length === 0) {
    return null;
  }
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 rounded border border-status-err-border bg-status-err-bg p-3 text-xs font-normal text-status-err"
    >
      {issues.map((issue) => (
        <span key={`${issue.errorCode}-${issue.path}-${issue.ruleId ?? ""}-${issue.detail ?? ""}`}>
          {formatValidationIssue(issue, t)}
        </span>
      ))}
    </div>
  );
}

/**
 * Multi-surface optical Hygiene Rule Packs management view (RULE-03, RULE-04).
 * Provides 3 tabs (Rule List | Dry-Run Tester | Import & Draft), read-only built-in
 * core guards, sanitized JSON export with clipboard fallback, offline FileReader import,
 * in-place confirmations, and full-chain zero-write dry-run simulation.
 */
export function RulesView({
  surface,
  rulesData,
  loading,
  refreshing = false,
  mutating,
  errorCode,
  errorOperation,
  dryRunResult,
  dryRunRunning,
  draftSeed = null,
  onRefresh,
  onSaveRulePack,
  onSaveLocalRule,
  onToggleRule,
  onDeleteRule,
  onTestRules,
}: RulesViewProps) {
  const { t } = useI18n();
  const isGlobal = surface === "global";
  const { spinning: refreshSpinning, onAnimationIteration: handleRefreshAnimationIteration } =
    useSpinningIcon(refreshing);

  const [activeTab, setActiveTab] = useState<RulesViewTab>("list");
  const [lastOp, setLastOp] = useState<RulesOperationKind>("fetch");
  const [builtinExpanded, setBuiltinExpanded] = useState(false);
  const [expandedPacks, setExpandedPacks] = useState<Set<string>>(() => new Set());
  const [deleteTarget, setDeleteTarget] = useState<DeleteConfirmTarget | null>(null);
  const [copiedPackId, setCopiedPackId] = useState<string | null>(null);
  const [clipboardFallbackText, setClipboardFallbackText] = useState<string | null>(null);

  // Dry-Run Tester state
  const [testerCommand, setTesterCommand] = useState("");
  const [testerStrictMode, setTesterStrictMode] = useState<boolean>(
    () => rulesData?.governanceStrictPreToolUse ?? true,
  );
  const strictModeTouchedRef = useRef(false);
  const [includeDraftInDryRun, setIncludeDraftInDryRun] = useState(false);
  const [testerEmptyNotice, setTesterEmptyNotice] = useState(false);
  const [testerDraftIssues, setTesterDraftIssues] = useState<HygieneRuleValidationIssue[]>([]);

  // Author single rule draft state
  const [draftRuleId, setDraftRuleId] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftMatcher, setDraftMatcher] = useState<HygieneRuleMatcher>("commandPrefix");
  const [draftSeverity, setDraftSeverity] = useState<HygieneRuleSeverity>("warn");
  const [draftPattern, setDraftPattern] = useState("");
  const [draftFlags, setDraftFlags] = useState("");
  const [draftMessage, setDraftMessage] = useState("");
  const [draftExemptionsText, setDraftExemptionsText] = useState("");
  const [authorIssues, setAuthorIssues] = useState<HygieneRuleValidationIssue[]>([]);
  const [authorSavedRuleId, setAuthorSavedRuleId] = useState<string | null>(null);
  const [localOverwritePending, setLocalOverwritePending] = useState<{
    ruleId: string;
    rule: CustomHygieneRule;
  } | null>(null);

  // Import JSON pack state
  const [importJsonText, setImportJsonText] = useState("");
  const [importIssues, setImportIssues] = useState<HygieneRuleValidationIssue[]>([]);
  const [importFileErrorKey, setImportFileErrorKey] = useState<I18nKey | null>(null);
  const [importSuccess, setImportSuccess] = useState<{
    packId: string;
    activeCount: number;
  } | null>(null);
  const [packOverwritePending, setPackOverwritePending] = useState<{
    packJson: string;
    preview: RulePackOverwritePreview;
  } | null>(null);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appliedSeedIdRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const testerCommandId = useId();
  const draftRuleIdInputId = useId();
  const draftTitleInputId = useId();
  const draftMatcherSelectId = useId();
  const draftSeveritySelectId = useId();
  const draftPatternInputId = useId();
  const draftFlagsInputId = useId();
  const draftMessageInputId = useId();
  const draftExemptionsInputId = useId();
  const importTextareaId = useId();

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!strictModeTouchedRef.current && rulesData) {
      setTesterStrictMode(rulesData.governanceStrictPreToolUse);
    }
  }, [rulesData]);

  // Apply Insights -> Rules draft seed whenever a new seed arrives.
  useEffect(() => {
    if (!draftSeed || draftSeed.id === appliedSeedIdRef.current) {
      return;
    }
    appliedSeedIdRef.current = draftSeed.id;
    const seed = draftSeed.draftRule;
    setActiveTab("author");
    setDraftRuleId(seed.id);
    setDraftTitle(seed.title ?? "");
    setDraftMatcher(seed.matcher);
    setDraftSeverity(seed.severity);
    setDraftPattern(seed.pattern);
    setDraftFlags(seed.flags ?? "");
    setDraftMessage(seed.message);
    setDraftExemptionsText((seed.exemptions ?? []).map((ex) => ex.pattern).join("\n"));
    setTesterCommand(draftSeed.sampleCommand);
    setIncludeDraftInDryRun(true);
    setTesterEmptyNotice(false);
    setTesterDraftIssues([]);
    setAuthorIssues([]);
    setAuthorSavedRuleId(null);
    setLocalOverwritePending(null);
  }, [draftSeed]);

  const builtinRules = rulesData?.builtinRules ?? BUILTIN_HYGIENE_RULES;
  const packs = rulesData?.packs ?? [];
  const activeRuleCount = rulesData?.activeRuleCount ?? 0;
  const conflicts = rulesData?.conflicts ?? [];
  const totalConflictCount = rulesData?.totalConflictCount ?? conflicts.length;
  const conflictsTruncated =
    rulesData?.conflictsTruncated === true || totalConflictCount > conflicts.length;
  const limits = rulesData?.limits ?? {
    maxPacks: MAX_RULE_PACKS,
    maxTotalRules: MAX_TOTAL_CUSTOM_RULES,
    maxRulesPerPack: MAX_RULES_PER_PACK,
    maxPatternChars: MAX_RULE_PATTERN_CHARS,
    maxExemptions: MAX_RULE_EXEMPTIONS,
    maxExemptionPatternChars: MAX_EXEMPTION_PATTERN_CHARS,
    maxMessageChars: MAX_RULE_MESSAGE_CHARS,
  };
  const enabledPackCount = useMemo(() => packs.filter((p) => p.enabled).length, [packs]);

  const conflictsByRule = useMemo(() => {
    const map = new Map<string, RuleConflictWarning[]>();
    for (const conflict of conflicts) {
      const key = `${conflict.packId}/${conflict.ruleId}`;
      const existing = map.get(key) ?? [];
      existing.push(conflict);
      map.set(key, existing);
    }
    return map;
  }, [conflicts]);

  const buildDraftRuleCandidate = useCallback((): unknown => {
    const exemptionLines = draftExemptionsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const exemptions: HygieneRuleExemption[] | undefined =
      exemptionLines.length > 0
        ? exemptionLines.map((pattern) => ({ matcher: "substring", pattern }))
        : undefined;

    return {
      id: draftRuleId.trim(),
      ...(draftTitle.trim().length > 0 ? { title: draftTitle.trim() } : {}),
      enabled: true,
      matcher: draftMatcher,
      pattern: draftPattern,
      ...(draftMatcher === "regex" && draftFlags.trim().length > 0
        ? { flags: draftFlags.trim() }
        : {}),
      severity: draftSeverity,
      message: draftMessage,
      ...(exemptions ? { exemptions } : {}),
    };
  }, [
    draftRuleId,
    draftTitle,
    draftMatcher,
    draftPattern,
    draftFlags,
    draftSeverity,
    draftMessage,
    draftExemptionsText,
  ]);

  const hasDraftInput =
    draftRuleId.trim().length > 0 ||
    draftPattern.trim().length > 0 ||
    draftMessage.trim().length > 0;
  const shouldIncludeDraft = includeDraftInDryRun && hasDraftInput;

  useEffect(() => {
    if (!hasDraftInput && includeDraftInDryRun) {
      setIncludeDraftInDryRun(false);
      setTesterDraftIssues([]);
    }
  }, [hasDraftInput, includeDraftInDryRun]);

  const togglePackExpanded = useCallback((packId: string) => {
    setExpandedPacks((prev) => {
      const next = new Set(prev);
      if (next.has(packId)) {
        next.delete(packId);
      } else {
        next.add(packId);
      }
      return next;
    });
  }, []);

  const handleManualRefresh = useCallback(() => {
    setLastOp("fetch");
    onRefresh();
  }, [onRefresh]);

  const handleExportPack = useCallback(async (pack: RulePack) => {
    const sanitized = sanitizeRulePackValue(pack);
    const prettyJson = JSON.stringify(sanitized, null, 2);
    const copyRes = await copyTextWithFallback(prettyJson);
    if (copyRes.ok) {
      setClipboardFallbackText(null);
      setCopiedPackId(pack.id);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        setCopiedPackId((current) => (current === pack.id ? null : current));
      }, 2_000);
    } else {
      setCopiedPackId(null);
      setClipboardFallbackText(copyRes.fallbackText ?? prettyJson);
    }
  }, []);

  const handleToggleRuleClick = useCallback(
    async (input: ToggleRuleInput) => {
      setLastOp("mutation");
      await onToggleRule(input);
    },
    [onToggleRule],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) {
      return;
    }
    setLastOp("mutation");
    const result = await onDeleteRule({
      packId: deleteTarget.packId,
      ...(deleteTarget.ruleId ? { ruleId: deleteTarget.ruleId } : {}),
    });
    if (result?.ok) {
      setDeleteTarget(null);
    }
  }, [deleteTarget, onDeleteRule]);

  const handleRunDryRun = useCallback(
    async (override?: { command?: string; draftRule?: CustomHygieneRule }) => {
      const targetCommand = override?.command ?? testerCommand;
      if (targetCommand.trim().length === 0) {
        setTesterEmptyNotice(true);
        return;
      }
      setTesterEmptyNotice(false);
      setTesterDraftIssues([]);

      let draftToTest: CustomHygieneRule | undefined = override?.draftRule;
      if (!draftToTest && shouldIncludeDraft) {
        const validation = validateCustomHygieneRule(buildDraftRuleCandidate());
        if (!validation.ok) {
          setTesterDraftIssues(validation.issues);
          return;
        }
        draftToTest = validation.value;
      }

      setLastOp("test");
      await onTestRules({
        command: targetCommand,
        strictMode: testerStrictMode,
        ...(draftToTest ? { draftRule: draftToTest } : {}),
      });
    },
    [testerCommand, shouldIncludeDraft, buildDraftRuleCandidate, onTestRules, testerStrictMode],
  );

  const handleSaveDraft = useCallback(
    async (allowOverwriteRuleId = false) => {
      setAuthorSavedRuleId(null);
      setLocalOverwritePending(null);
      const validation = validateCustomHygieneRule(buildDraftRuleCandidate());
      if (!validation.ok) {
        setAuthorIssues(validation.issues);
        return;
      }
      setAuthorIssues([]);
      setLastOp("mutation");
      const res = await onSaveLocalRule({
        rule: validation.value,
        ...(allowOverwriteRuleId ? { allowOverwriteRuleId: true } : {}),
      });
      if (!res) {
        return;
      }
      if (res.ok) {
        setAuthorSavedRuleId(res.rule.id);
        setLocalOverwritePending(null);
        return;
      }
      if (res.requiresOverwriteConfirm) {
        setLocalOverwritePending({
          ruleId: res.existingRuleId ?? validation.value.id,
          rule: validation.value,
        });
        return;
      }
      setAuthorIssues(res.issues);
    },
    [buildDraftRuleCandidate, onSaveLocalRule],
  );

  const handleTestDraftFromAuthor = useCallback(async () => {
    setAuthorSavedRuleId(null);
    const validation = validateCustomHygieneRule(buildDraftRuleCandidate());
    if (!validation.ok) {
      setAuthorIssues(validation.issues);
      return;
    }
    setAuthorIssues([]);
    setIncludeDraftInDryRun(true);
    setActiveTab("tester");
    if (testerCommand.trim().length > 0) {
      await handleRunDryRun({ command: testerCommand, draftRule: validation.value });
    } else {
      setTesterEmptyNotice(true);
    }
  }, [buildDraftRuleCandidate, testerCommand, handleRunDryRun]);

  const handleFillExample = useCallback(() => {
    setImportJsonText(JSON.stringify(COMMUNITY_EXAMPLE_RULE_PACK, null, 2));
    setImportIssues([]);
    setImportFileErrorKey(null);
    setImportSuccess(null);
    setPackOverwritePending(null);
  }, []);

  const handleFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    setImportFileErrorKey(null);
    setImportIssues([]);
    setImportSuccess(null);
    setPackOverwritePending(null);

    const trimmedName = file.name.trim();
    const dotIdx = trimmedName.lastIndexOf(".");
    const hasExtension = dotIdx > 0 && dotIdx < trimmedName.length - 1;
    const ext = hasExtension ? trimmedName.slice(dotIdx).toLowerCase() : "";
    const mime = file.type.trim().toLowerCase();
    const mimeAccepted =
      mime === "" ||
      mime === "application/json" ||
      mime === "text/json" ||
      mime === "text/plain" ||
      mime.endsWith("+json");

    if ((hasExtension && ext !== ".json") || !mimeAccepted) {
      setImportFileErrorKey("rules.import.fileInvalidType");
      return;
    }

    if (file.size > MAX_RULE_PACK_JSON_BYTES) {
      setImportFileErrorKey("rules.import.fileTooLarge");
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      setImportJsonText(content);
    };
    reader.onerror = () => {
      setImportFileErrorKey("rules.import.fileReadError");
    };
    reader.readAsText(file);
  }, []);

  const handleImportPack = useCallback(
    async (confirmOverwrite = false) => {
      setImportSuccess(null);
      setImportFileErrorKey(null);
      const rawText =
        confirmOverwrite && packOverwritePending ? packOverwritePending.packJson : importJsonText;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        setImportIssues([
          {
            errorCode: "INVALID_INPUT",
            path: "packJson",
            detail: "Invalid JSON syntax.",
          },
        ]);
        return;
      }

      const localCheck = validateRulePack(parsed, { allowEmptyRules: true });
      if (!localCheck.ok) {
        setImportIssues(localCheck.issues);
        return;
      }

      setImportIssues([]);
      setLastOp("mutation");
      const res = await onSaveRulePack({
        packJson: rawText,
        ...(confirmOverwrite ? { confirmOverwrite: true } : {}),
      });
      if (!res) {
        return;
      }
      if (res.ok) {
        setPackOverwritePending(null);
        setImportSuccess({
          packId: res.pack.id,
          activeCount: res.activeRuleCount,
        });
        return;
      }
      if (res.requiresOverwriteConfirm) {
        setPackOverwritePending({
          packJson: rawText,
          preview: res.overwritePreview,
        });
        return;
      }
      setImportIssues(res.issues);
    },
    [importJsonText, onSaveRulePack, packOverwritePending],
  );

  const effectiveErrorOp = errorOperation ?? lastOp;
  const errorBannerText = errorCode
    ? t(
        effectiveErrorOp === "mutation"
          ? "rules.error.mutationFailed"
          : effectiveErrorOp === "test"
            ? "rules.error.testFailed"
            : "rules.error.fetchFailed",
        { errorCode },
      )
    : null;

  return (
    <section
      aria-label={t("rules.title")}
      className={`flex w-full min-w-0 flex-col ${isGlobal ? "gap-4" : "gap-3"}`}
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-1 bg-surface-2 p-4">
        <div className="flex min-w-0 items-center gap-2">
          <Shield size={18} className="shrink-0 text-accent" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-base font-semibold leading-tight text-fg-1">{t("rules.title")}</h2>
            <p className="text-xs font-normal text-fg-2">{t("rules.subtitle")}</p>
          </div>
        </div>

        <button
          type="button"
          disabled={refreshSpinning}
          onClick={handleManualRefresh}
          aria-label={t("rules.actions.refresh")}
          title={t("rules.actions.refresh")}
          className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
        >
          <RefreshCw
            size={14}
            className={refreshSpinning ? "vitals-spin" : undefined}
            onAnimationIteration={handleRefreshAnimationIteration}
            aria-hidden="true"
          />
          <span>{t("rules.actions.refresh")}</span>
        </button>
      </div>

      {/* Top Summary Strip */}
      <section
        aria-label={t("rules.summary.ariaLabel")}
        className="flex flex-wrap items-center gap-2 rounded-lg border border-line-1 bg-surface-2 px-4 py-2 text-xs font-semibold text-fg-1"
      >
        <span className="rounded border border-line-1 bg-surface-1 px-2 py-1 font-mono">
          {t("rules.summary.enabledPacks", { enabled: enabledPackCount, total: packs.length })}
        </span>
        <span className="rounded border border-line-1 bg-surface-1 px-2 py-1 font-mono">
          {t("rules.summary.activeRules", {
            count: activeRuleCount,
            limit: limits.maxTotalRules,
          })}
        </span>
        <span
          className={`rounded border px-2 py-1 font-mono ${
            conflicts.length > 0
              ? "border-status-warn-border bg-status-warn-bg text-status-warn"
              : "border-line-1 bg-surface-1 text-fg-2"
          }`}
        >
          {conflictsTruncated
            ? t("rules.summary.conflictsTruncated", {
                shown: conflicts.length,
                total: totalConflictCount,
              })
            : t("rules.summary.conflicts", { count: conflicts.length })}
        </span>
      </section>

      {/* Error Banner */}
      {errorBannerText ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-3 text-xs font-normal text-status-err"
        >
          <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{errorBannerText}</span>
        </div>
      ) : null}

      {/* Initial Loading State */}
      {loading && rulesData === null ? (
        <div
          aria-busy="true"
          className="flex flex-col gap-2 rounded-lg border border-line-1 bg-surface-2 p-4 text-xs font-normal text-fg-2"
        >
          <span>{t("rules.loading")}</span>
          <div className="h-3 w-2/3 animate-pulse rounded bg-surface-3" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-surface-3" />
        </div>
      ) : null}

      {/* 3-Segment Tab Bar */}
      <div
        role="tablist"
        aria-label={t("rules.tabs.ariaLabel")}
        className="grid grid-cols-3 gap-1 rounded-lg border border-line-1 bg-surface-2 p-1"
      >
        {RULE_TABS.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`rules-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`rules-tabpanel-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`rounded px-2 py-2 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
                selected
                  ? "border border-accent bg-surface-1 text-accent"
                  : "border border-transparent bg-transparent text-fg-2 hover:bg-surface-3"
              }`}
            >
              {t(tab.labelKey)}
            </button>
          );
        })}
      </div>

      {/* Tab 1: Rule List */}
      {activeTab === "list" ? (
        <div
          role="tabpanel"
          id="rules-tabpanel-list"
          aria-labelledby="rules-tab-list"
          className="flex min-w-0 flex-col gap-3"
        >
          {/* Built-in Core Guards Folding Card (default collapsed, strictly read-only) */}
          <section
            data-testid="rules-builtin-card"
            aria-label={t("rules.builtin.title")}
            className="flex flex-col gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={builtinExpanded}
                onClick={() => setBuiltinExpanded((prev) => !prev)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <Lock size={14} className="shrink-0 text-fg-2" aria-hidden="true" />
                <span className="truncate text-sm font-semibold text-fg-1">
                  {t("rules.builtin.title")}
                </span>
                {builtinExpanded ? (
                  <ChevronDown size={14} className="shrink-0 text-fg-2" aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} className="shrink-0 text-fg-2" aria-hidden="true" />
                )}
              </button>

              <div className="flex shrink-0 flex-wrap items-center gap-1">
                <span className="rounded border border-line-1 bg-surface-1 px-2 py-0.5 font-mono text-xs font-semibold text-fg-2">
                  {t("rules.builtin.countBadge", { count: builtinRules.length })}
                </span>
                <span
                  className={`rounded border px-2 py-0.5 text-xs font-semibold ${
                    (rulesData?.governanceStrictPreToolUse ?? true)
                      ? "border-status-ok-border bg-status-ok-bg text-status-ok"
                      : "border-status-warn-border bg-status-warn-bg text-status-warn"
                  }`}
                >
                  {(rulesData?.governanceStrictPreToolUse ?? true)
                    ? t("rules.builtin.strictOn")
                    : t("rules.builtin.strictOff")}
                </span>
              </div>
            </div>

            {builtinExpanded ? (
              <div className="flex flex-col gap-2 border-t border-line-1 pt-2">
                <p className="text-xs font-normal text-fg-2">{t("rules.builtin.readonlyNote")}</p>
                <div className="flex flex-col gap-2">
                  {builtinRules.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex flex-col gap-1 rounded border border-line-1 bg-surface-1 p-3 text-xs font-normal"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-fg-1">{rule.id}</span>
                        <div className="flex items-center gap-1">
                          <span className="rounded border border-line-1 bg-surface-2 px-2 py-0.5 font-mono text-fg-2">
                            {t("rules.builtin.tierLabel", { tier: rule.tier })}
                          </span>
                          <span
                            className={`rounded border px-2 py-0.5 font-semibold ${formatSeverityPillClass(
                              rule.severity,
                            )}`}
                          >
                            {t(
                              rule.action === "deny"
                                ? "rules.builtin.action.deny"
                                : "rules.builtin.action.overwrite",
                            )}
                          </span>
                        </div>
                      </div>
                      <p className="text-fg-2">{rule.summary}</p>
                      <p className="font-mono text-fg-3">
                        {t("rules.builtin.remediation", { text: rule.remediation })}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </section>

          {/* Clipboard Fallback Preview */}
          {clipboardFallbackText !== null ? (
            <div
              role="alert"
              data-testid="rules-clipboard-fallback"
              className="flex flex-col gap-2 rounded-lg border border-status-warn-border bg-status-warn-bg p-3 text-xs font-normal text-fg-1"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-status-warn">
                  {t("rules.packs.clipboardFallback.message")}
                </span>
                <button
                  type="button"
                  onClick={() => setClipboardFallbackText(null)}
                  className="shrink-0 rounded border border-line-1 bg-surface-1 px-2 py-1 text-xs font-normal text-fg-1 hover:bg-surface-3"
                >
                  {t("rules.packs.clipboardFallback.dismiss")}
                </button>
              </div>
              <textarea
                readOnly
                aria-label={t("rules.packs.clipboardFallback.label")}
                value={clipboardFallbackText}
                onFocus={(event) => event.currentTarget.select()}
                rows={5}
                className="max-h-40 w-full overflow-auto rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
              />
            </div>
          ) : null}

          {/* In-Place Red Destructive Delete Confirmation Bar */}
          {deleteTarget ? (
            <section
              data-testid="rules-delete-confirm-bar"
              aria-label={t("rules.deleteConfirm.ariaLabel")}
              className="flex flex-col gap-2 rounded-lg border border-status-err-border bg-status-err-bg p-4"
            >
              <div className="flex items-center gap-2">
                <ShieldAlert size={16} className="shrink-0 text-status-err" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-status-err">
                  {deleteTarget.ruleId
                    ? t("rules.deleteConfirm.ruleTitle", {
                        packId: deleteTarget.packId,
                        ruleId: deleteTarget.ruleId,
                      })
                    : t("rules.deleteConfirm.packTitle", { packId: deleteTarget.packId })}
                </h3>
              </div>
              <p className="text-xs font-normal text-fg-1">{t("rules.deleteConfirm.body")}</p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => setDeleteTarget(null)}
                  className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-4 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
                >
                  {t("rules.deleteConfirm.cancel")}
                </button>
                <button
                  type="button"
                  disabled={mutating}
                  onClick={() => {
                    void handleConfirmDelete();
                  }}
                  className="inline-flex h-8 items-center rounded bg-status-err px-4 text-xs font-normal text-fg-inverse transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {mutating ? t("rules.deleteConfirm.deleting") : t("rules.deleteConfirm.confirm")}
                </button>
              </div>
            </section>
          ) : null}

          {/* Custom Rule Packs List */}
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-fg-1">{t("rules.packs.title")}</h3>
          </div>

          {packs.length === 0 ? (
            <div className="rounded-lg border border-line-1 bg-surface-2 p-4 text-xs font-normal text-fg-2">
              {t("rules.packs.empty")}
            </div>
          ) : (
            <div
              data-testid="rules-packs-layout"
              className={isGlobal ? "grid grid-cols-1 gap-4 md:grid-cols-2" : "flex flex-col gap-3"}
            >
              {packs.map((pack) => {
                const expanded = expandedPacks.has(pack.id);
                const enabledRulesCount = pack.rules.filter((r) => r.enabled).length;
                const togglePackLabel = t("rules.packs.togglePack", { packId: pack.id });

                return (
                  <article
                    key={pack.id}
                    data-testid={`rules-pack-card-${pack.id}`}
                    className="flex min-w-0 flex-col gap-2 rounded-lg border border-line-1 bg-surface-2 p-4"
                  >
                    {/* Pack Header: sibling buttons only, zero nested <button> */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => togglePackExpanded(pack.id)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        {expanded ? (
                          <ChevronDown
                            size={14}
                            className="shrink-0 text-fg-2"
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronRight
                            size={14}
                            className="shrink-0 text-fg-2"
                            aria-hidden="true"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-semibold text-fg-1">
                              {pack.name}
                            </span>
                            <span className="rounded border border-line-1 bg-surface-1 px-1.5 py-0.5 font-mono text-xs font-normal text-fg-2">
                              {pack.id}
                            </span>
                            <span className="rounded border border-line-1 bg-surface-1 px-1.5 py-0.5 font-mono text-xs font-normal text-fg-2">
                              {t("rules.packs.versionBadge", { version: pack.version })}
                            </span>
                          </div>
                          <div className="text-xs font-normal text-fg-2">
                            {t("rules.packs.ruleCount", {
                              enabled: enabledRulesCount,
                              total: pack.rules.length,
                            })}
                          </div>
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={pack.enabled}
                          aria-label={togglePackLabel}
                          disabled={mutating}
                          onClick={() => {
                            void handleToggleRuleClick({
                              packId: pack.id,
                              enabled: !pack.enabled,
                            });
                          }}
                          className={`relative inline-flex h-6 w-10 shrink-0 items-center rounded-full p-1 transition-colors disabled:opacity-50 ${
                            pack.enabled ? "bg-accent" : "border border-line-2 bg-surface-3"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`inline-block h-4 w-4 rounded-full transition-transform ${
                              pack.enabled ? "translate-x-4 bg-fg-inverse" : "translate-x-0 bg-fg-1"
                            }`}
                          />
                        </button>

                        <button
                          type="button"
                          aria-label={`${t("rules.packs.exportJson")} ${pack.id}`}
                          title={t("rules.packs.exportJson")}
                          onClick={() => {
                            void handleExportPack(pack);
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded border border-line-1 bg-surface-1 px-2 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3"
                        >
                          {copiedPackId === pack.id ? (
                            <Check size={12} className="text-status-ok" aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>
                            {copiedPackId === pack.id
                              ? t("rules.packs.copied")
                              : t("rules.packs.exportJson")}
                          </span>
                        </button>

                        <button
                          type="button"
                          disabled={mutating}
                          aria-label={`${t("rules.packs.deletePack")} ${pack.id}`}
                          title={t("rules.packs.deletePack")}
                          onClick={() => setDeleteTarget({ packId: pack.id })}
                          className="inline-flex h-7 w-7 items-center justify-center rounded border border-status-err-border bg-surface-1 text-status-err transition-colors hover:bg-status-err-bg disabled:opacity-50"
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {expanded ? (
                      <div className="flex flex-col gap-2 border-t border-line-1 pt-2">
                        {pack.description ? (
                          <p className="text-xs font-normal text-fg-2">{pack.description}</p>
                        ) : null}

                        <div className="flex flex-col gap-2">
                          {pack.rules.map((rule) => {
                            const ruleConflicts =
                              conflictsByRule.get(`${pack.id}/${rule.id}`) ?? [];
                            return (
                              <div
                                key={rule.id}
                                className="flex flex-col gap-2 rounded border border-line-1 bg-surface-1 p-3 text-xs font-normal"
                              >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1">
                                      <span className="font-mono font-semibold text-fg-1">
                                        {rule.id}
                                      </span>
                                      <span
                                        className={`rounded border px-1.5 py-0.5 font-semibold ${formatSeverityPillClass(
                                          rule.severity,
                                        )}`}
                                      >
                                        {t(SEVERITY_LABEL_KEYS[rule.severity])}
                                      </span>
                                      <span className="rounded border border-line-1 bg-surface-2 px-1.5 py-0.5 font-mono text-fg-2">
                                        {t(MATCHER_LABEL_KEYS[rule.matcher])}
                                      </span>
                                      {rule.flags ? (
                                        <span className="rounded border border-line-1 bg-surface-2 px-1.5 py-0.5 font-mono text-fg-2">
                                          {t("rules.packs.flags", { flags: rule.flags })}
                                        </span>
                                      ) : null}
                                      {rule.exemptions && rule.exemptions.length > 0 ? (
                                        <span className="rounded border border-line-1 bg-surface-2 px-1.5 py-0.5 text-fg-2">
                                          {t("rules.packs.exemptionsCount", {
                                            count: rule.exemptions.length,
                                          })}
                                        </span>
                                      ) : null}
                                    </div>
                                    {rule.title ? (
                                      <p className="mt-1 font-semibold text-fg-1">{rule.title}</p>
                                    ) : null}
                                  </div>

                                  <div className="flex shrink-0 items-center gap-1">
                                    <button
                                      type="button"
                                      role="switch"
                                      aria-checked={rule.enabled}
                                      aria-label={t("rules.packs.toggleRule", {
                                        ruleId: rule.id,
                                      })}
                                      disabled={mutating}
                                      onClick={() => {
                                        void handleToggleRuleClick({
                                          packId: pack.id,
                                          ruleId: rule.id,
                                          enabled: !rule.enabled,
                                        });
                                      }}
                                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-50 ${
                                        rule.enabled
                                          ? "bg-accent"
                                          : "border border-line-2 bg-surface-3"
                                      }`}
                                    >
                                      <span
                                        aria-hidden="true"
                                        className={`inline-block h-4 w-4 rounded-full transition-transform ${
                                          rule.enabled
                                            ? "translate-x-4 bg-fg-inverse"
                                            : "translate-x-0 bg-fg-1"
                                        }`}
                                      />
                                    </button>

                                    <button
                                      type="button"
                                      disabled={mutating}
                                      aria-label={`${t("rules.packs.deleteRule")} ${rule.id}`}
                                      title={t("rules.packs.deleteRule")}
                                      onClick={() =>
                                        setDeleteTarget({ packId: pack.id, ruleId: rule.id })
                                      }
                                      className="inline-flex h-6 w-6 items-center justify-center rounded border border-status-err-border bg-surface-2 text-status-err transition-colors hover:bg-status-err-bg disabled:opacity-50"
                                    >
                                      <Trash2 size={12} aria-hidden="true" />
                                    </button>
                                  </div>
                                </div>

                                <code className="break-all rounded border border-line-1 bg-surface-2 px-2 py-1 font-mono text-fg-1">
                                  {rule.pattern}
                                </code>
                                <p className="text-fg-2">{rule.message}</p>

                                {ruleConflicts.length > 0 ? (
                                  <div className="flex flex-wrap gap-1">
                                    {ruleConflicts.map((conflict) => (
                                      <span
                                        key={`${conflict.kind}-${conflict.packId}-${conflict.ruleId}-${conflict.relatedRuleId ?? "self"}`}
                                        data-testid="rules-conflict-badge"
                                        className="rounded border border-status-warn-border bg-status-warn-bg px-2 py-0.5 text-xs font-normal text-status-warn"
                                      >
                                        {formatConflictMessage(conflict, t)}
                                      </span>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {/* Tab 2: Dry-Run Tester */}
      {activeTab === "tester" ? (
        <div
          role="tabpanel"
          id="rules-tabpanel-tester"
          aria-labelledby="rules-tab-tester"
          className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-1 bg-surface-2 p-4"
        >
          <div>
            <h3 className="text-sm font-semibold text-fg-1">{t("rules.tester.title")}</h3>
            <p className="text-xs font-normal text-fg-2">{t("rules.tester.subtitle")}</p>
          </div>

          {activeRuleCount === 0 && !shouldIncludeDraft ? (
            <div className="rounded border border-status-info-border bg-status-info-bg px-3 py-2 text-xs font-normal text-status-info">
              {t("rules.tester.noCustomRulesHint")}
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            <label htmlFor={testerCommandId} className="text-xs font-semibold text-fg-1">
              {t("rules.tester.commandLabel")}
            </label>
            <textarea
              id={testerCommandId}
              rows={3}
              value={testerCommand}
              onChange={(event) => {
                setTesterCommand(event.target.value);
                if (testerEmptyNotice && event.target.value.trim().length > 0) {
                  setTesterEmptyNotice(false);
                }
              }}
              placeholder={t("rules.tester.commandPlaceholder")}
              className="w-full rounded border border-line-1 bg-surface-1 p-2 font-mono text-xs font-normal text-fg-1"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  role="switch"
                  aria-checked={testerStrictMode}
                  aria-label={t("rules.tester.strictMode")}
                  onClick={() => {
                    strictModeTouchedRef.current = true;
                    setTesterStrictMode((prev) => !prev);
                  }}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                    testerStrictMode ? "bg-accent" : "border border-line-2 bg-surface-3"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 rounded-full transition-transform ${
                      testerStrictMode ? "translate-x-4 bg-fg-inverse" : "translate-x-0 bg-fg-1"
                    }`}
                  />
                </button>
                <span className="text-xs font-normal text-fg-1">
                  {t("rules.tester.strictMode")}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  role="switch"
                  aria-checked={shouldIncludeDraft}
                  aria-label={t("rules.tester.includeDraft")}
                  disabled={!hasDraftInput && !includeDraftInDryRun}
                  onClick={() => setIncludeDraftInDryRun((prev) => !prev)}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors disabled:opacity-50 ${
                    shouldIncludeDraft ? "bg-accent" : "border border-line-2 bg-surface-3"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 rounded-full transition-transform ${
                      shouldIncludeDraft ? "translate-x-4 bg-fg-inverse" : "translate-x-0 bg-fg-1"
                    }`}
                  />
                </button>
                <span className="text-xs font-normal text-fg-1">
                  {t("rules.tester.includeDraft")}
                </span>
              </div>
            </div>

            <button
              type="button"
              disabled={dryRunRunning}
              onClick={() => {
                void handleRunDryRun();
              }}
              className="inline-flex h-8 items-center gap-2 rounded border border-accent bg-surface-1 px-4 text-xs font-semibold text-accent transition-colors hover:bg-surface-3 disabled:opacity-50"
            >
              <Play size={14} aria-hidden="true" />
              <span>{dryRunRunning ? t("rules.tester.running") : t("rules.tester.run")}</span>
            </button>
          </div>

          {testerEmptyNotice ? (
            <div
              role="status"
              className="rounded border border-status-warn-border bg-status-warn-bg px-3 py-2 text-xs font-normal text-status-warn"
            >
              {t("rules.tester.emptyCommandNotice")}
            </div>
          ) : null}

          <ValidationIssuesAlert issues={testerDraftIssues} t={t} />

          {dryRunResult ? (
            dryRunResult.ok ? (
              <div
                data-testid="rules-tester-result"
                className="flex flex-col gap-3 rounded-lg border border-line-1 bg-surface-1 p-3 text-xs font-normal"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-fg-2">
                      {t("rules.tester.result.decision")}:
                    </span>
                    <span
                      data-testid="rules-tester-decision-badge"
                      className={`rounded border px-2 py-0.5 font-mono font-semibold ${formatDecisionPillClass(
                        dryRunResult.decision,
                      )}`}
                    >
                      {t(`rules.tester.result.decisionValue.${dryRunResult.decision}`)}
                    </span>
                  </div>

                  <span
                    className={`rounded border px-2 py-0.5 font-mono ${
                      dryRunResult.hasAllowMarker
                        ? "border-status-warn-border bg-status-warn-bg text-status-warn"
                        : "border-line-1 bg-surface-2 text-fg-2"
                    }`}
                  >
                    {dryRunResult.hasAllowMarker
                      ? t("rules.tester.result.allowMarkerPresent")
                      : t("rules.tester.result.allowMarkerAbsent")}
                  </span>
                </div>

                <div className="font-mono font-semibold text-fg-1">
                  {dryRunResult.winningMatch
                    ? t("rules.tester.result.matchedRule", {
                        ruleId: dryRunResult.winningMatch.fullId,
                      })
                    : t("rules.tester.result.noMatch")}
                </div>

                {dryRunResult.reason ? (
                  <div className="flex flex-col gap-1">
                    <span className="font-semibold text-fg-2">
                      {t("rules.tester.result.reason")}
                    </span>
                    <p className="rounded border border-line-1 bg-surface-2 p-2 text-fg-1">
                      {dryRunResult.reason}
                    </p>
                  </div>
                ) : null}

                {dryRunResult.rewrittenCommand ? (
                  <div className="flex flex-col gap-1">
                    <span className="font-semibold text-fg-2">
                      {t("rules.tester.result.rewrittenCommand")}
                    </span>
                    <code className="break-all rounded border border-line-1 bg-surface-2 p-2 font-mono text-fg-1">
                      {dryRunResult.rewrittenCommand}
                    </code>
                  </div>
                ) : null}

                {dryRunResult.shadowedMatches.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="font-semibold text-fg-2">
                      {t("rules.tester.result.shadowed", {
                        count: dryRunResult.shadowedMatches.length,
                      })}
                    </span>
                    <ul className="flex flex-col gap-1">
                      {dryRunResult.shadowedMatches.map((m) => (
                        <li
                          key={m.fullId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-line-1 bg-surface-2 px-2 py-1"
                        >
                          <span className="font-mono font-semibold text-fg-1">{m.fullId}</span>
                          <span className="text-fg-2">{m.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {dryRunResult.exemptedMatches.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="font-semibold text-fg-2">
                      {t("rules.tester.result.exempted", {
                        count: dryRunResult.exemptedMatches.length,
                      })}
                    </span>
                    <ul className="flex flex-col gap-1">
                      {dryRunResult.exemptedMatches.map((m) => (
                        <li
                          key={m.fullId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-line-1 bg-surface-2 px-2 py-1"
                        >
                          <span className="font-mono font-semibold text-fg-1">{m.fullId}</span>
                          <span className="font-mono text-fg-2">{m.exemptionMatched ?? ""}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {dryRunResult.hintMatches.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="font-semibold text-fg-2">
                      {t("rules.tester.result.hints", {
                        count: dryRunResult.hintMatches.length,
                      })}
                    </span>
                    <ul className="flex flex-col gap-1">
                      {dryRunResult.hintMatches.map((m) => (
                        <li
                          key={m.fullId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded border border-status-info-border bg-status-info-bg px-2 py-1 text-status-info"
                        >
                          <span className="font-mono font-semibold">{m.fullId}</span>
                          <span>{m.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : (
              <ValidationIssuesAlert issues={dryRunResult.issues} t={t} />
            )
          ) : null}
        </div>
      ) : null}

      {/* Tab 3: Import & Draft (2-col on global, single-col on aux_pane) */}
      {activeTab === "author" ? (
        <div
          role="tabpanel"
          id="rules-tabpanel-author"
          aria-labelledby="rules-tab-author"
          data-testid="rules-author-layout"
          className={isGlobal ? "grid grid-cols-1 gap-4 md:grid-cols-2" : "flex flex-col gap-3"}
        >
          {/* Single Rule Draft Form (local-custom) */}
          <section
            aria-label={t("rules.author.draftTitle")}
            className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-1 bg-surface-2 p-4"
          >
            <div>
              <h3 className="text-sm font-semibold text-fg-1">{t("rules.author.draftTitle")}</h3>
              <p className="text-xs font-normal text-fg-2">{t("rules.author.draftSubtitle")}</p>
            </div>

            <div className="flex flex-col gap-2 text-xs font-normal">
              <div className="flex flex-col gap-1">
                <label htmlFor={draftRuleIdInputId} className="font-semibold text-fg-1">
                  {t("rules.author.field.ruleId")}
                </label>
                <input
                  id={draftRuleIdInputId}
                  type="text"
                  value={draftRuleId}
                  onChange={(event) => {
                    setDraftRuleId(event.target.value);
                    setLocalOverwritePending(null);
                  }}
                  className="rounded border border-line-1 bg-surface-1 px-2 py-1.5 font-mono text-fg-1"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={draftTitleInputId} className="font-semibold text-fg-1">
                  {t("rules.author.field.title")}
                </label>
                <input
                  id={draftTitleInputId}
                  type="text"
                  value={draftTitle}
                  onChange={(event) => setDraftTitle(event.target.value)}
                  className="rounded border border-line-1 bg-surface-1 px-2 py-1.5 text-fg-1"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor={draftMatcherSelectId} className="font-semibold text-fg-1">
                    {t("rules.author.field.matcher")}
                  </label>
                  <select
                    id={draftMatcherSelectId}
                    value={draftMatcher}
                    onChange={(event) => setDraftMatcher(event.target.value as HygieneRuleMatcher)}
                    className="rounded border border-line-1 bg-surface-1 px-2 py-1.5 text-fg-1"
                  >
                    <option value="commandPrefix">{t("rules.packs.matcher.commandPrefix")}</option>
                    <option value="substring">{t("rules.packs.matcher.substring")}</option>
                    <option value="regex">{t("rules.packs.matcher.regex")}</option>
                  </select>
                </div>

                <div className="flex flex-col gap-1">
                  <label htmlFor={draftSeveritySelectId} className="font-semibold text-fg-1">
                    {t("rules.author.field.severity")}
                  </label>
                  <select
                    id={draftSeveritySelectId}
                    value={draftSeverity}
                    onChange={(event) =>
                      setDraftSeverity(event.target.value as HygieneRuleSeverity)
                    }
                    className="rounded border border-line-1 bg-surface-1 px-2 py-1.5 text-fg-1"
                  >
                    <option value="warn">{t("rules.packs.severity.warn")}</option>
                    <option value="deny">{t("rules.packs.severity.deny")}</option>
                    <option value="hint">{t("rules.packs.severity.hint")}</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={draftPatternInputId} className="font-semibold text-fg-1">
                  {t("rules.author.field.pattern")}
                </label>
                <input
                  id={draftPatternInputId}
                  type="text"
                  value={draftPattern}
                  onChange={(event) => setDraftPattern(event.target.value)}
                  className="rounded border border-line-1 bg-surface-1 px-2 py-1.5 font-mono text-fg-1"
                />
              </div>

              {draftMatcher === "regex" ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor={draftFlagsInputId} className="font-semibold text-fg-1">
                    {t("rules.author.field.flags")}
                  </label>
                  <input
                    id={draftFlagsInputId}
                    type="text"
                    value={draftFlags}
                    onChange={(event) => setDraftFlags(event.target.value)}
                    className="rounded border border-line-1 bg-surface-1 px-2 py-1.5 font-mono text-fg-1"
                  />
                </div>
              ) : null}

              <div className="flex flex-col gap-1">
                <label htmlFor={draftMessageInputId} className="font-semibold text-fg-1">
                  {t("rules.author.field.message")}
                </label>
                <textarea
                  id={draftMessageInputId}
                  rows={2}
                  value={draftMessage}
                  onChange={(event) => setDraftMessage(event.target.value)}
                  className="rounded border border-line-1 bg-surface-1 p-2 text-fg-1"
                />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={draftExemptionsInputId} className="font-semibold text-fg-1">
                  {t("rules.author.field.exemptions")}
                </label>
                <textarea
                  id={draftExemptionsInputId}
                  rows={2}
                  value={draftExemptionsText}
                  onChange={(event) => setDraftExemptionsText(event.target.value)}
                  className="rounded border border-line-1 bg-surface-1 p-2 font-mono text-fg-1"
                />
              </div>
            </div>

            <ValidationIssuesAlert issues={authorIssues} t={t} />

            {localOverwritePending ? (
              <section
                data-testid="rules-local-overwrite-confirm"
                aria-label={t("rules.overwriteConfirm.ariaLabel")}
                className="flex flex-col gap-2 rounded-lg border border-status-warn-border bg-status-warn-bg p-3 text-xs font-normal"
              >
                <p className="font-semibold text-status-warn">
                  {t("rules.localOverwriteConfirm.title", {
                    ruleId: localOverwritePending.ruleId,
                  })}
                </p>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => setLocalOverwritePending(null)}
                    className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 hover:bg-surface-3 disabled:opacity-50"
                  >
                    {t("rules.overwriteConfirm.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => {
                      void handleSaveDraft(true);
                    }}
                    className="inline-flex h-8 items-center rounded bg-status-warn px-3 text-xs font-normal text-fg-inverse hover:opacity-90 disabled:opacity-50"
                  >
                    {t("rules.localOverwriteConfirm.confirm")}
                  </button>
                </div>
              </section>
            ) : null}

            {authorSavedRuleId ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 rounded border border-status-ok-border bg-status-ok-bg px-3 py-2 text-xs font-normal text-status-ok"
              >
                <Check size={14} className="shrink-0" aria-hidden="true" />
                <span>{t("rules.author.saveSuccess", { ruleId: authorSavedRuleId })}</span>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={dryRunRunning}
                onClick={() => {
                  void handleTestDraftFromAuthor();
                }}
                className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3 disabled:opacity-50"
              >
                <Play size={14} aria-hidden="true" />
                <span>{t("rules.author.actions.testDraft")}</span>
              </button>
              <button
                type="button"
                disabled={mutating}
                onClick={() => {
                  void handleSaveDraft(false);
                }}
                className="inline-flex h-8 items-center gap-2 rounded border border-accent bg-surface-1 px-3 text-xs font-semibold text-accent transition-colors hover:bg-surface-3 disabled:opacity-50"
              >
                <span>
                  {mutating
                    ? t("rules.author.actions.saving")
                    : t("rules.author.actions.saveDraft")}
                </span>
              </button>
            </div>
          </section>

          {/* Community JSON Rule Pack Import */}
          <section
            aria-label={t("rules.import.title")}
            className="flex min-w-0 flex-col gap-3 rounded-lg border border-line-1 bg-surface-2 p-4"
          >
            <div>
              <h3 className="text-sm font-semibold text-fg-1">{t("rules.import.title")}</h3>
              <p className="text-xs font-normal text-fg-2">{t("rules.import.subtitle")}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleFillExample}
                className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3"
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>{t("rules.import.fillExample")}</span>
              </button>

              <input
                ref={fileInputRef}
                data-testid="rules-import-file-input"
                type="file"
                accept=".json,application/json"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-8 items-center gap-2 rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 transition-colors hover:bg-surface-3"
              >
                <FileUp size={14} aria-hidden="true" />
                <span>{t("rules.import.selectFile")}</span>
              </button>
            </div>

            <div className="flex flex-col gap-1 text-xs font-normal">
              <label htmlFor={importTextareaId} className="font-semibold text-fg-1">
                {t("rules.import.textareaLabel")}
              </label>
              <textarea
                id={importTextareaId}
                rows={8}
                value={importJsonText}
                onChange={(event) => {
                  setImportJsonText(event.target.value);
                  setPackOverwritePending(null);
                  setImportSuccess(null);
                }}
                placeholder={t("rules.import.textareaPlaceholder")}
                className="w-full rounded border border-line-1 bg-surface-1 p-2 font-mono text-fg-1"
              />
            </div>

            {importFileErrorKey ? (
              <div
                role="alert"
                className="rounded border border-status-err-border bg-status-err-bg px-3 py-2 text-xs font-normal text-status-err"
              >
                {t(importFileErrorKey)}
              </div>
            ) : null}

            <ValidationIssuesAlert issues={importIssues} t={t} />

            {packOverwritePending ? (
              <section
                data-testid="rules-pack-overwrite-confirm"
                aria-label={t("rules.overwriteConfirm.ariaLabel")}
                className="flex flex-col gap-2 rounded-lg border border-status-warn-border bg-status-warn-bg p-3 text-xs font-normal"
              >
                <h4 className="font-semibold text-status-warn">
                  {t("rules.overwriteConfirm.title", {
                    packId: packOverwritePending.preview.packId,
                  })}
                </h4>
                <p className="text-fg-1">
                  {t("rules.overwriteConfirm.comparison", {
                    existingVersion: packOverwritePending.preview.existingVersion,
                    existingCount: packOverwritePending.preview.existingRuleCount,
                    incomingVersion: packOverwritePending.preview.incomingVersion,
                    incomingCount: packOverwritePending.preview.incomingRuleCount,
                  })}
                </p>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => setPackOverwritePending(null)}
                    className="inline-flex h-8 items-center rounded border border-line-1 bg-surface-1 px-3 text-xs font-normal text-fg-1 hover:bg-surface-3 disabled:opacity-50"
                  >
                    {t("rules.overwriteConfirm.cancel")}
                  </button>
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => {
                      void handleImportPack(true);
                    }}
                    className="inline-flex h-8 items-center rounded bg-status-warn px-3 text-xs font-normal text-fg-inverse hover:opacity-90 disabled:opacity-50"
                  >
                    {t("rules.overwriteConfirm.confirm")}
                  </button>
                </div>
              </section>
            ) : null}

            {importSuccess ? (
              <div
                role="status"
                aria-live="polite"
                className="flex items-center gap-2 rounded border border-status-ok-border bg-status-ok-bg px-3 py-2 text-xs font-normal text-status-ok"
              >
                <Check size={14} className="shrink-0" aria-hidden="true" />
                <span>
                  {t("rules.import.success", {
                    packId: importSuccess.packId,
                    activeCount: importSuccess.activeCount,
                  })}
                </span>
              </div>
            ) : null}

            <div className="flex justify-end">
              <button
                type="button"
                disabled={mutating || importJsonText.trim().length === 0}
                onClick={() => {
                  void handleImportPack(false);
                }}
                className="inline-flex h-8 items-center gap-2 rounded border border-accent bg-surface-1 px-4 text-xs font-semibold text-accent transition-colors hover:bg-surface-3 disabled:opacity-50"
              >
                <span>{mutating ? t("rules.import.importing") : t("rules.import.submit")}</span>
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}
