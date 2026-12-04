import fs from "node:fs/promises";
import path from "node:path";
import {
  ACTIVE_RULES_FILENAME,
  BUILTIN_HYGIENE_RULES,
  type BuiltinHygieneRuleMeta,
  type CustomHygieneRule,
  compileActiveRulesIndex,
  type DryRunEvaluateResult,
  detectRuleConflictsWithSummary,
  evaluateHygieneRulesDryRun,
  type HygieneRuleValidationIssue,
  LOCAL_CUSTOM_PACK_ID,
  MAX_EXEMPTION_PATTERN_CHARS,
  MAX_RULE_EXEMPTIONS,
  MAX_RULE_MESSAGE_CHARS,
  MAX_RULE_PACK_JSON_BYTES,
  MAX_RULE_PACKS,
  MAX_RULE_PATTERN_CHARS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  RULE_PACKS_DIRNAME,
  type RuleConflictWarning,
  type RulePack,
  validateCustomHygieneRule,
  validateRulePack,
  validateRulePackSlug,
} from "../../shared/index";
import { type RenameFn, type SleepFn, writeJsonAtomic } from "../bridge/atomic-fs";

export { MAX_RULE_PACK_JSON_BYTES };

export interface RulePackStoreOptions {
  dataDir: string;
  renameFn?: RenameFn;
  sleepFn?: SleepFn;
  nowFn?: () => number;
}

export interface RulesLimitsSnapshot {
  maxPacks: number;
  maxTotalRules: number;
  maxRulesPerPack: number;
  maxPatternChars: number;
  maxExemptions: number;
  maxExemptionPatternChars: number;
  maxMessageChars: number;
}

export interface RulesListSnapshot {
  builtinRules: readonly BuiltinHygieneRuleMeta[];
  packs: RulePack[];
  activeRuleCount: number;
  totalCustomRuleCount: number;
  conflicts: RuleConflictWarning[];
  conflictsTruncated?: boolean;
  totalConflictCount?: number;
  governanceStrictPreToolUse: boolean;
  limits: RulesLimitsSnapshot;
}

export interface SaveRulePackInput {
  packJson?: string;
  pack?: unknown;
  confirmOverwrite?: boolean;
}

export interface RulePackOverwritePreview {
  packId: string;
  existingVersion: string;
  incomingVersion: string;
  existingRuleCount: number;
  incomingRuleCount: number;
}

export type SaveRulePackResult =
  | {
      ok: true;
      pack: RulePack;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      requiresOverwriteConfirm: true;
      overwritePreview: RulePackOverwritePreview;
    }
  | {
      ok: false;
      requiresOverwriteConfirm?: false;
      issues: HygieneRuleValidationIssue[];
    };

export interface SaveLocalRuleInput {
  rule: unknown;
  allowOverwriteRuleId?: boolean;
}

export type SaveLocalRuleResult =
  | {
      ok: true;
      pack: RulePack;
      rule: CustomHygieneRule;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      requiresOverwriteConfirm?: boolean;
      existingRuleId?: string;
      issues: HygieneRuleValidationIssue[];
    };

export interface ToggleRuleInput {
  packId: string;
  ruleId?: string;
  enabled: boolean;
}

export type ToggleRuleResult =
  | {
      ok: true;
      pack: RulePack;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      errorCode: "INVALID_SLUG" | "RESERVED_ID" | "PACK_NOT_FOUND" | "RULE_NOT_FOUND";
      detail: string;
    };

export interface DeleteRuleInput {
  packId: string;
  ruleId?: string;
}

export type DeleteRuleResult =
  | {
      ok: true;
      deletedPackId: string;
      deletedRuleId?: string;
      deletedPack: boolean;
      pack?: RulePack;
      activeRuleCount: number;
      conflicts: RuleConflictWarning[];
      conflictsTruncated?: boolean;
      totalConflictCount?: number;
    }
  | {
      ok: false;
      errorCode: "INVALID_SLUG" | "RESERVED_ID" | "PACK_NOT_FOUND" | "RULE_NOT_FOUND";
      detail: string;
    };

export interface TestRulesInput {
  command: string;
  strictMode?: boolean;
  draftRule?: unknown;
}

export type TestRulesResult =
  | ({ ok: true } & DryRunEvaluateResult)
  | {
      ok: false;
      issues: HygieneRuleValidationIssue[];
    };

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function buildRulesLimits(): RulesLimitsSnapshot {
  return {
    maxPacks: MAX_RULE_PACKS,
    maxTotalRules: MAX_TOTAL_CUSTOM_RULES,
    maxRulesPerPack: MAX_RULES_PER_PACK,
    maxPatternChars: MAX_RULE_PATTERN_CHARS,
    maxExemptions: MAX_RULE_EXEMPTIONS,
    maxExemptionPatternChars: MAX_EXEMPTION_PATTERN_CHARS,
    maxMessageChars: MAX_RULE_MESSAGE_CHARS,
  };
}

function sortPacksAsc(packs: readonly RulePack[]): RulePack[] {
  return [...packs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function summarizeCompiledState(packs: readonly RulePack[]): {
  activeRuleCount: number;
  conflicts: RuleConflictWarning[];
  conflictsTruncated: boolean;
  totalConflictCount: number;
} {
  const compiled = compileActiveRulesIndex(packs);
  const summary = detectRuleConflictsWithSummary(packs);
  return {
    activeRuleCount: compiled.d.length + compiled.w.length,
    conflicts: summary.conflicts,
    conflictsTruncated: summary.conflictsTruncated,
    totalConflictCount: summary.totalConflictCount,
  };
}

/**
 * Serialized, NTFS-atomic store for declarative hygiene rule packs (`rule-packs/*.json`)
 * and the precompiled Hook index (`active-rules.json`).
 */
export class RulePackStore {
  private readonly dataDir: string;
  private readonly packsDir: string;
  private readonly activeRulesPath: string;
  private readonly renameFn?: RenameFn;
  private readonly sleepFn?: SleepFn;
  private readonly nowFn: () => number;

  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: RulePackStoreOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.packsDir = path.join(this.dataDir, RULE_PACKS_DIRNAME);
    this.activeRulesPath = path.join(this.dataDir, ACTIVE_RULES_FILENAME);
    this.renameFn = options.renameFn;
    this.sleepFn = options.sleepFn;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(work);
    this.writeChain = task.catch(() => undefined);
    return task;
  }

  /**
   * Awaits all in-flight serialized write operations without starting new writes.
   */
  async close(): Promise<void> {
    await this.writeChain;
  }

  /**
   * Validates `packId` against slug & Windows reserved device rules and guarantees
   * the resolved file path stays strictly inside `${dataDir}/rule-packs`.
   */
  resolvePackPath(packId: string): string {
    const slugRes = validateRulePackSlug(packId, "pack");
    if (!slugRes.ok) {
      throw new Error(slugRes.detail);
    }

    const expectedName = `${slugRes.value}.json`;
    const resolved = path.resolve(this.packsDir, expectedName);
    const prefix = this.packsDir.endsWith(path.sep) ? this.packsDir : `${this.packsDir}${path.sep}`;
    if (!resolved.startsWith(prefix) || path.basename(resolved) !== expectedName) {
      throw new Error(`Resolved rule pack path escaped storage root for "${packId}".`);
    }
    return resolved;
  }

  private async loadPacksFromDisk(): Promise<RulePack[]> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(this.packsDir, { withFileTypes: true });
    } catch (error: unknown) {
      if (isEnoent(error)) {
        return [];
      }
      throw error;
    }

    const packs: RulePack[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }

      const stem = entry.name.slice(0, -".json".length);
      const stemCheck = validateRulePackSlug(stem, "pack");
      if (!stemCheck.ok) {
        process.stderr.write(`[agy-vitals] Skipping invalid rule pack filename "${entry.name}".\n`);
        continue;
      }

      const filePath = this.resolvePackPath(stemCheck.value);
      try {
        const rawText = await fs.readFile(filePath, "utf8");
        const parsed: unknown = JSON.parse(rawText);
        const validated = validateRulePack(parsed, { allowEmptyRules: true });
        if (!validated.ok) {
          process.stderr.write(
            `[agy-vitals] Skipping invalid rule pack "${entry.name}": ${validated.issues[0]?.errorCode ?? "INVALID_INPUT"}.\n`,
          );
          continue;
        }
        if (validated.value.id !== stemCheck.value) {
          process.stderr.write(
            `[agy-vitals] Skipping mismatched rule pack "${entry.name}" (id=${validated.value.id}).\n`,
          );
          continue;
        }
        packs.push(validated.value);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `[agy-vitals] Skipping unreadable rule pack "${entry.name}": ${detail}.\n`,
        );
      }
    }

    return sortPacksAsc(packs);
  }

  private async writeCompiledActiveRules(packs: readonly RulePack[]): Promise<void> {
    const compiled = compileActiveRulesIndex(packs);
    await writeJsonAtomic(this.activeRulesPath, compiled, {
      renameFn: this.renameFn,
      sleepFn: this.sleepFn,
    });
  }

  /**
   * Lists built-in read-only rules, persisted custom rule packs (sorted by packId asc),
   * active runtime rule count, static conflicts, and schema capacity limits.
   */
  async listRulesSnapshot(governanceStrictPreToolUse = true): Promise<RulesListSnapshot> {
    await this.writeChain;
    const packs = await this.loadPacksFromDisk();
    const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
      summarizeCompiledState(packs);
    const totalCustomRuleCount = packs.reduce((sum, pack) => sum + pack.rules.length, 0);

    return {
      builtinRules: BUILTIN_HYGIENE_RULES,
      packs,
      activeRuleCount,
      totalCustomRuleCount,
      conflicts,
      conflictsTruncated,
      totalConflictCount,
      governanceStrictPreToolUse,
      limits: buildRulesLimits(),
    };
  }

  /**
   * Validates and atomically persists a declarative RulePack (`packJson` or `pack`),
   * enforcing capacity limits and returning an overwrite preview when `packId` already
   * exists unless `confirmOverwrite === true`.
   */
  saveRulePack(input: SaveRulePackInput): Promise<SaveRulePackResult> {
    return this.enqueueWrite(async () => {
      let rawCandidate: unknown;
      if (input.pack !== undefined) {
        rawCandidate = input.pack;
      } else if (typeof input.packJson === "string") {
        if (Buffer.byteLength(input.packJson, "utf8") > MAX_RULE_PACK_JSON_BYTES) {
          return {
            ok: false,
            issues: [
              {
                errorCode: "INVALID_INPUT",
                path: "packJson",
                detail: `Rule pack JSON exceeds ${MAX_RULE_PACK_JSON_BYTES} bytes.`,
              },
            ],
          };
        }
        try {
          rawCandidate = JSON.parse(input.packJson);
        } catch (error: unknown) {
          return {
            ok: false,
            issues: [
              {
                errorCode: "INVALID_INPUT",
                path: "packJson",
                detail: error instanceof Error ? error.message : "Invalid JSON syntax.",
              },
            ],
          };
        }
      } else {
        return {
          ok: false,
          issues: [
            {
              errorCode: "INVALID_INPUT",
              path: "pack",
              detail: "Either packJson or pack must be provided.",
            },
          ],
        };
      }

      const initialCheck = validateRulePack(rawCandidate, { allowEmptyRules: true });
      if (!initialCheck.ok) {
        return { ok: false, issues: initialCheck.issues };
      }

      const existingPacks = await this.loadPacksFromDisk();
      const existingPack = existingPacks.find((p) => p.id === initialCheck.value.id);
      const otherPacks = existingPacks.filter((p) => p.id !== initialCheck.value.id);
      const otherRuleCount = otherPacks.reduce((sum, p) => sum + p.rules.length, 0);

      const fullCheck = validateRulePack(rawCandidate, {
        allowEmptyRules: true,
        existingOtherPackCount: otherPacks.length,
        existingOtherRuleCount: otherRuleCount,
      });
      if (!fullCheck.ok) {
        return { ok: false, issues: fullCheck.issues };
      }

      if (existingPack && input.confirmOverwrite !== true) {
        return {
          ok: false,
          requiresOverwriteConfirm: true,
          overwritePreview: {
            packId: existingPack.id,
            existingVersion: existingPack.version,
            incomingVersion: fullCheck.value.version,
            existingRuleCount: existingPack.rules.length,
            incomingRuleCount: fullCheck.value.rules.length,
          },
        };
      }

      const normalizedPack: RulePack = {
        ...fullCheck.value,
        updatedAt: new Date(this.nowFn()).toISOString(),
      };
      const packPath = this.resolvePackPath(normalizedPack.id);
      await writeJsonAtomic(packPath, normalizedPack, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });

      const nextPacks = sortPacksAsc([...otherPacks, normalizedPack]);
      await this.writeCompiledActiveRules(nextPacks);
      const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
        summarizeCompiledState(nextPacks);

      return {
        ok: true,
        pack: normalizedPack,
        activeRuleCount,
        conflicts,
        conflictsTruncated,
        totalConflictCount,
      };
    });
  }

  /**
   * Inserts or updates a single rule inside the personal `local-custom` rule pack,
   * auto-initializing pack metadata when absent and compiling `active-rules.json`.
   */
  saveLocalRule(input: SaveLocalRuleInput): Promise<SaveLocalRuleResult> {
    return this.enqueueWrite(async () => {
      const ruleCheck = validateCustomHygieneRule(input.rule);
      if (!ruleCheck.ok) {
        return { ok: false, issues: ruleCheck.issues };
      }

      const existingPacks = await this.loadPacksFromDisk();
      const localPack = existingPacks.find((p) => p.id === LOCAL_CUSTOM_PACK_ID);
      const otherPacks = existingPacks.filter((p) => p.id !== LOCAL_CUSTOM_PACK_ID);
      const otherRuleCount = otherPacks.reduce((sum, p) => sum + p.rules.length, 0);

      if (!localPack && otherPacks.length + 1 > MAX_RULE_PACKS) {
        return {
          ok: false,
          issues: [
            {
              errorCode: "PACK_LIMIT_EXCEEDED",
              path: "pack",
              detail: `Maximum ${MAX_RULE_PACKS} rule packs exceeded.`,
            },
          ],
        };
      }

      const existingRules = localPack?.rules ?? [];
      const existingIdx = existingRules.findIndex((r) => r.id === ruleCheck.value.id);
      if (existingIdx >= 0 && input.allowOverwriteRuleId !== true) {
        return {
          ok: false,
          requiresOverwriteConfirm: true,
          existingRuleId: ruleCheck.value.id,
          issues: [
            {
              errorCode: "DUPLICATE_RULE_ID",
              path: "rule.id",
              ruleId: ruleCheck.value.id,
              detail: `Rule ID "${ruleCheck.value.id}" already exists in "${LOCAL_CUSTOM_PACK_ID}".`,
            },
          ],
        };
      }

      const nextRules =
        existingIdx >= 0
          ? [
              ...existingRules.slice(0, existingIdx),
              ruleCheck.value,
              ...existingRules.slice(existingIdx + 1),
            ]
          : [...existingRules, ruleCheck.value];

      if (nextRules.length > MAX_RULES_PER_PACK) {
        return {
          ok: false,
          issues: [
            {
              errorCode: "PACK_RULES_LIMIT_EXCEEDED",
              path: "pack.rules",
              ruleId: ruleCheck.value.id,
              detail: `Rule pack exceeds maximum ${MAX_RULES_PER_PACK} rules.`,
            },
          ],
        };
      }

      if (otherRuleCount + nextRules.length > MAX_TOTAL_CUSTOM_RULES) {
        return {
          ok: false,
          issues: [
            {
              errorCode: "TOTAL_RULE_LIMIT_EXCEEDED",
              path: "pack.rules",
              ruleId: ruleCheck.value.id,
              detail: `Total custom rules exceed maximum ${MAX_TOTAL_CUSTOM_RULES}.`,
            },
          ],
        };
      }

      const nextPack: RulePack = {
        schemaVersion: 1,
        id: LOCAL_CUSTOM_PACK_ID,
        name: localPack?.name ?? "Local Custom Rules",
        version: localPack?.version ?? "1.0.0",
        ...(localPack?.description ? { description: localPack.description } : {}),
        ...(localPack?.author ? { author: localPack.author } : {}),
        enabled: localPack?.enabled ?? true,
        updatedAt: new Date(this.nowFn()).toISOString(),
        rules: nextRules,
      };

      const packPath = this.resolvePackPath(LOCAL_CUSTOM_PACK_ID);
      await writeJsonAtomic(packPath, nextPack, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });

      const nextPacks = sortPacksAsc([...otherPacks, nextPack]);
      await this.writeCompiledActiveRules(nextPacks);
      const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
        summarizeCompiledState(nextPacks);

      return {
        ok: true,
        pack: nextPack,
        rule: ruleCheck.value,
        activeRuleCount,
        conflicts,
        conflictsTruncated,
        totalConflictCount,
      };
    });
  }

  /**
   * Enables or disables an entire rule pack or a single rule within a pack, then
   * recompiles `active-rules.json` atomically.
   */
  toggleRule(input: ToggleRuleInput): Promise<ToggleRuleResult> {
    return this.enqueueWrite(async () => {
      const packSlug = validateRulePackSlug(input.packId, "pack");
      if (!packSlug.ok) {
        return { ok: false, errorCode: packSlug.errorCode, detail: packSlug.detail };
      }

      let normalizedRuleId: string | undefined;
      if (input.ruleId !== undefined) {
        const ruleSlug = validateRulePackSlug(input.ruleId, "rule");
        if (!ruleSlug.ok) {
          return { ok: false, errorCode: ruleSlug.errorCode, detail: ruleSlug.detail };
        }
        normalizedRuleId = ruleSlug.value;
      }

      const existingPacks = await this.loadPacksFromDisk();
      const targetPack = existingPacks.find((p) => p.id === packSlug.value);
      if (!targetPack) {
        return {
          ok: false,
          errorCode: "PACK_NOT_FOUND",
          detail: `Rule pack "${packSlug.value}" does not exist.`,
        };
      }

      let updatedPack: RulePack;
      const nowIso = new Date(this.nowFn()).toISOString();
      if (normalizedRuleId === undefined) {
        updatedPack = {
          ...targetPack,
          enabled: input.enabled,
          updatedAt: nowIso,
        };
      } else {
        const hasRule = targetPack.rules.some((r) => r.id === normalizedRuleId);
        if (!hasRule) {
          return {
            ok: false,
            errorCode: "RULE_NOT_FOUND",
            detail: `Rule "${normalizedRuleId}" does not exist in pack "${packSlug.value}".`,
          };
        }
        updatedPack = {
          ...targetPack,
          updatedAt: nowIso,
          rules: targetPack.rules.map((r) =>
            r.id === normalizedRuleId ? { ...r, enabled: input.enabled } : r,
          ),
        };
      }

      const packPath = this.resolvePackPath(updatedPack.id);
      await writeJsonAtomic(packPath, updatedPack, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });

      const nextPacks = sortPacksAsc(
        existingPacks.map((p) => (p.id === updatedPack.id ? updatedPack : p)),
      );
      await this.writeCompiledActiveRules(nextPacks);
      const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
        summarizeCompiledState(nextPacks);

      return {
        ok: true,
        pack: updatedPack,
        activeRuleCount,
        conflicts,
        conflictsTruncated,
        totalConflictCount,
      };
    });
  }

  /**
   * Deletes an entire rule pack or a single rule within a pack, then recompiles
   * `active-rules.json` atomically. Preserves an empty `local-custom` shell when its
   * last rule is removed; deletes non-local packs if their last rule is deleted.
   */
  deleteRule(input: DeleteRuleInput): Promise<DeleteRuleResult> {
    return this.enqueueWrite(async () => {
      const packSlug = validateRulePackSlug(input.packId, "pack");
      if (!packSlug.ok) {
        return { ok: false, errorCode: packSlug.errorCode, detail: packSlug.detail };
      }

      let normalizedRuleId: string | undefined;
      if (input.ruleId !== undefined) {
        const ruleSlug = validateRulePackSlug(input.ruleId, "rule");
        if (!ruleSlug.ok) {
          return { ok: false, errorCode: ruleSlug.errorCode, detail: ruleSlug.detail };
        }
        normalizedRuleId = ruleSlug.value;
      }

      const existingPacks = await this.loadPacksFromDisk();
      const targetPack = existingPacks.find((p) => p.id === packSlug.value);
      if (!targetPack) {
        return {
          ok: false,
          errorCode: "PACK_NOT_FOUND",
          detail: `Rule pack "${packSlug.value}" does not exist.`,
        };
      }

      const packPath = this.resolvePackPath(targetPack.id);
      const otherPacks = existingPacks.filter((p) => p.id !== targetPack.id);

      if (normalizedRuleId === undefined) {
        await fs.rm(packPath, { force: true });
        await this.writeCompiledActiveRules(otherPacks);
        const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
          summarizeCompiledState(otherPacks);
        return {
          ok: true,
          deletedPackId: targetPack.id,
          deletedPack: true,
          activeRuleCount,
          conflicts,
          conflictsTruncated,
          totalConflictCount,
        };
      }

      const hasRule = targetPack.rules.some((r) => r.id === normalizedRuleId);
      if (!hasRule) {
        return {
          ok: false,
          errorCode: "RULE_NOT_FOUND",
          detail: `Rule "${normalizedRuleId}" does not exist in pack "${packSlug.value}".`,
        };
      }

      const remainingRules = targetPack.rules.filter((r) => r.id !== normalizedRuleId);
      if (remainingRules.length === 0 && targetPack.id !== LOCAL_CUSTOM_PACK_ID) {
        await fs.rm(packPath, { force: true });
        await this.writeCompiledActiveRules(otherPacks);
        const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
          summarizeCompiledState(otherPacks);
        return {
          ok: true,
          deletedPackId: targetPack.id,
          deletedRuleId: normalizedRuleId,
          deletedPack: true,
          activeRuleCount,
          conflicts,
          conflictsTruncated,
          totalConflictCount,
        };
      }

      const updatedPack: RulePack = {
        ...targetPack,
        updatedAt: new Date(this.nowFn()).toISOString(),
        rules: remainingRules,
      };
      await writeJsonAtomic(packPath, updatedPack, {
        renameFn: this.renameFn,
        sleepFn: this.sleepFn,
      });

      const nextPacks = sortPacksAsc([...otherPacks, updatedPack]);
      await this.writeCompiledActiveRules(nextPacks);
      const { activeRuleCount, conflicts, conflictsTruncated, totalConflictCount } =
        summarizeCompiledState(nextPacks);

      return {
        ok: true,
        deletedPackId: targetPack.id,
        deletedRuleId: normalizedRuleId,
        deletedPack: false,
        pack: updatedPack,
        activeRuleCount,
        conflicts,
        conflictsTruncated,
        totalConflictCount,
      };
    });
  }

  /**
   * Executes a zero-side-effect Dry-Run evaluation of `command` against all persisted
   * rule packs (including `hint` rules) and an optional unsaved `draftRule`.
   */
  async testRules(input: TestRulesInput): Promise<TestRulesResult> {
    let validDraftRule: CustomHygieneRule | undefined;
    if (input.draftRule !== undefined && input.draftRule !== null) {
      const ruleCheck = validateCustomHygieneRule(input.draftRule);
      if (!ruleCheck.ok) {
        return { ok: false, issues: ruleCheck.issues };
      }
      validDraftRule = ruleCheck.value;
    }

    await this.writeChain;
    const packs = await this.loadPacksFromDisk();
    const evaluation = evaluateHygieneRulesDryRun({
      command: input.command,
      packs,
      strictMode: input.strictMode,
      draftRule: validDraftRule,
    });

    return {
      ok: true,
      ...evaluation,
    };
  }
}
