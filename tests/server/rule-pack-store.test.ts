import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RulePackStore } from "../../src/server/rules";
import {
  ACTIVE_RULES_FILENAME,
  type CompactActiveRulesIndex,
  type CustomHygieneRule,
  LOCAL_CUSTOM_PACK_ID,
  MAX_RULE_PACKS,
  MAX_RULES_PER_PACK,
  MAX_TOTAL_CUSTOM_RULES,
  RULE_PACKS_DIRNAME,
  type RulePack,
} from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeRule(overrides: Partial<CustomHygieneRule> = {}): CustomHygieneRule {
  return {
    id: overrides.id ?? "rule-one",
    enabled: overrides.enabled ?? true,
    matcher: overrides.matcher ?? "substring",
    pattern: overrides.pattern ?? "dangerous-cli",
    ...(overrides.flags !== undefined ? { flags: overrides.flags } : {}),
    severity: overrides.severity ?? "warn",
    message: overrides.message ?? "Avoid dangerous-cli without confirmation.",
    ...(overrides.title !== undefined ? { title: overrides.title } : {}),
    ...(overrides.exemptions !== undefined ? { exemptions: overrides.exemptions } : {}),
  };
}

function makePack(overrides: Partial<RulePack> = {}): RulePack {
  return {
    schemaVersion: 1,
    id: overrides.id ?? "team-hygiene",
    name: overrides.name ?? "Team Hygiene Pack",
    version: overrides.version ?? "1.0.0",
    enabled: overrides.enabled ?? true,
    ...(overrides.description !== undefined ? { description: overrides.description } : {}),
    ...(overrides.author !== undefined ? { author: overrides.author } : {}),
    rules: overrides.rules ?? [makeRule()],
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("RulePackStore", () => {
  it("persists rule packs atomically, defends against path traversal/reserved names, skips corrupt files, and retries NTFS EPERM", async () => {
    const dataDir = await makeTempDir("agy-vitals-rules-atomic-");
    let nowMs = Date.parse("2026-12-03T12:00:00.000Z");
    let renameAttempts = 0;
    const sleepDelays: number[] = [];

    const store = new RulePackStore({
      dataDir,
      nowFn: () => nowMs,
      renameFn: async (oldPath, newPath) => {
        renameAttempts += 1;
        if (renameAttempts === 1) {
          throw makeErrno("EPERM", "Simulated transient Windows Defender lock");
        }
        await fs.rename(oldPath, newPath);
      },
      sleepFn: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    try {
      const saved = await store.saveRulePack({
        pack: makePack({
          id: "alpha-pack",
          rules: [
            makeRule({ id: "deny-rm", severity: "deny", pattern: "rm -rf" }),
            makeRule({ id: "hint-only", severity: "hint", pattern: "npm init" }),
          ],
        }),
      });
      expect(saved.ok).toBe(true);
      expect(renameAttempts).toBeGreaterThanOrEqual(2);
      expect(sleepDelays).toEqual([20]);

      const packFile = path.join(dataDir, RULE_PACKS_DIRNAME, "alpha-pack.json");
      const activeFile = path.join(dataDir, ACTIVE_RULES_FILENAME);
      const rawPack = JSON.parse(await fs.readFile(packFile, "utf8")) as RulePack;
      expect(rawPack.id).toBe("alpha-pack");
      expect(rawPack.updatedAt).toBe("2026-12-03T12:00:00.000Z");

      const activeIndex = JSON.parse(
        await fs.readFile(activeFile, "utf8"),
      ) as CompactActiveRulesIndex;
      expect(activeIndex.v).toBe(1);
      expect(activeIndex.d).toHaveLength(1);
      expect(activeIndex.d[0]?.i).toBe("alpha-pack/deny-rm");
      expect(activeIndex.w).toHaveLength(0);

      for (const badId of ["../escape", "sub/pack", "con", "nul", "com1", "lpt9", "builtin"]) {
        expect(() => store.resolvePackPath(badId)).toThrow();
        const rejected = await store.saveRulePack({
          pack: makePack({ id: badId }),
        });
        expect(rejected.ok).toBe(false);
        if (!rejected.ok && !rejected.requiresOverwriteConfirm) {
          expect(rejected.issues.length).toBeGreaterThan(0);
        }
      }

      // Inject corrupt/mismatched files into rule-packs directory; listing must isolate and continue.
      const packsDir = path.join(dataDir, RULE_PACKS_DIRNAME);
      await fs.writeFile(path.join(packsDir, "broken.json"), "{ invalid json", "utf8");
      await fs.writeFile(
        path.join(packsDir, "wrong-stem.json"),
        JSON.stringify(makePack({ id: "actual-stem" })),
        "utf8",
      );
      await fs.writeFile(path.join(packsDir, "README.txt"), "ignored", "utf8");

      const stderrChunks: string[] = [];
      const origStderrWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stderr.write;

      try {
        nowMs += 1_000;
        const snapshot = await store.listRulesSnapshot(true);
        expect(snapshot.packs).toHaveLength(1);
        expect(snapshot.packs[0]?.id).toBe("alpha-pack");
        expect(snapshot.activeRuleCount).toBe(1);
        expect(snapshot.totalCustomRuleCount).toBe(2);
        expect(snapshot.builtinRules).toHaveLength(5);
        expect(snapshot.governanceStrictPreToolUse).toBe(true);
        expect(stderrChunks.join("")).toContain("broken.json");
      } finally {
        process.stderr.write = origStderrWrite;
      }
    } finally {
      await store.close();
    }
  });

  it("enforces 20-pack and 200-rule global caps and requires explicit overwrite confirmation for existing packId", async () => {
    const dataDir = await makeTempDir("agy-vitals-rules-caps-");
    const store = new RulePackStore({ dataDir });

    try {
      // Seed 4 packs x 50 rules = 200 total rules.
      for (let i = 0; i < 4; i += 1) {
        const packId = `bulk-pack-${String(i).padStart(2, "0")}`;
        const rules: CustomHygieneRule[] = [];
        for (let r = 0; r < MAX_RULES_PER_PACK; r += 1) {
          rules.push(
            makeRule({
              id: `r-${r}`,
              pattern: `bulk-${i}-${r}`,
              severity: r % 2 === 0 ? "warn" : "deny",
            }),
          );
        }
        const res = await store.saveRulePack({ pack: makePack({ id: packId, rules }) });
        expect(res.ok).toBe(true);
      }

      // 201st rule across packs must fail without touching existing active-rules.json.
      const beforeActive = await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8");
      const overTotal = await store.saveRulePack({
        pack: makePack({ id: "extra-pack", rules: [makeRule({ id: "overflow" })] }),
      });
      expect(overTotal.ok).toBe(false);
      if (!overTotal.ok && !overTotal.requiresOverwriteConfirm) {
        expect(overTotal.issues.some((iss) => iss.errorCode === "TOTAL_RULE_LIMIT_EXCEEDED")).toBe(
          true,
        );
      }
      expect(await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8")).toBe(
        beforeActive,
      );

      // Clean and test 20-pack cap (20 packs x 1 rule = 20 packs, 21st rejected).
      for (let i = 0; i < 4; i += 1) {
        await store.deleteRule({ packId: `bulk-pack-${String(i).padStart(2, "0")}` });
      }
      for (let i = 0; i < MAX_RULE_PACKS; i += 1) {
        const res = await store.saveRulePack({
          pack: makePack({
            id: `cap-pack-${String(i).padStart(2, "0")}`,
            version: "1.0.0",
            rules: [makeRule({ id: "only-rule", pattern: `cap-${i}` })],
          }),
        });
        expect(res.ok).toBe(true);
      }

      const overPackCap = await store.saveRulePack({
        pack: makePack({ id: "cap-pack-21" }),
      });
      expect(overPackCap.ok).toBe(false);
      if (!overPackCap.ok && !overPackCap.requiresOverwriteConfirm) {
        expect(overPackCap.issues.some((iss) => iss.errorCode === "PACK_LIMIT_EXCEEDED")).toBe(
          true,
        );
      }

      // Importing existing packId without confirmOverwrite returns preview and leaves file unchanged.
      const incoming = makePack({
        id: "cap-pack-00",
        version: "2.1.0",
        rules: [
          makeRule({ id: "only-rule", severity: "deny", pattern: "cap-0-v2" }),
          makeRule({ id: "second-rule", severity: "warn", pattern: "cap-0-second" }),
        ],
      });
      const previewRes = await store.saveRulePack({
        packJson: JSON.stringify(incoming),
      });
      expect(previewRes.ok).toBe(false);
      if (!previewRes.ok && previewRes.requiresOverwriteConfirm) {
        expect(previewRes.requiresOverwriteConfirm).toBe(true);
        expect(previewRes.overwritePreview).toEqual({
          packId: "cap-pack-00",
          existingVersion: "1.0.0",
          incomingVersion: "2.1.0",
          existingRuleCount: 1,
          incomingRuleCount: 2,
        });
      } else {
        throw new Error("Expected overwrite confirmation preview");
      }
      const unchangedOnDisk = JSON.parse(
        await fs.readFile(path.join(dataDir, RULE_PACKS_DIRNAME, "cap-pack-00.json"), "utf8"),
      ) as RulePack;
      expect(unchangedOnDisk.version).toBe("1.0.0");
      expect(unchangedOnDisk.rules).toHaveLength(1);

      // Confirm overwrite upgrades atomically and recompiles active-rules.json.
      const confirmedRes = await store.saveRulePack({
        packJson: JSON.stringify(incoming),
        confirmOverwrite: true,
      });
      expect(confirmedRes.ok).toBe(true);
      const upgradedOnDisk = JSON.parse(
        await fs.readFile(path.join(dataDir, RULE_PACKS_DIRNAME, "cap-pack-00.json"), "utf8"),
      ) as RulePack;
      expect(upgradedOnDisk.version).toBe("2.1.0");
      expect(upgradedOnDisk.rules).toHaveLength(2);
      const activeAfterUpgrade = JSON.parse(
        await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8"),
      ) as CompactActiveRulesIndex;
      expect(activeAfterUpgrade.d.some((r) => r.i === "cap-pack-00/only-rule")).toBe(true);
      expect(activeAfterUpgrade.w.some((r) => r.i === "cap-pack-00/second-rule")).toBe(true);
    } finally {
      await store.close();
    }
  }, 30_000);

  it("manages local-custom rules, pack/rule toggles, deletion, and deterministic active-rules compilation", async () => {
    const dataDir = await makeTempDir("agy-vitals-rules-local-");
    const store = new RulePackStore({ dataDir });

    try {
      // Save two packs in reverse alphabetical order + local-custom rule.
      await store.saveRulePack({
        pack: makePack({
          id: "zebra-pack",
          rules: [
            makeRule({ id: "z-warn", severity: "warn", pattern: "z-cmd" }),
            makeRule({ id: "z-hint", severity: "hint", pattern: "z-hint" }),
          ],
        }),
      });

      const local1 = await store.saveLocalRule({
        rule: makeRule({ id: "local-deny", severity: "deny", pattern: "format c:" }),
      });
      expect(local1.ok).toBe(true);
      if (local1.ok) {
        expect(local1.pack.id).toBe(LOCAL_CUSTOM_PACK_ID);
        expect(local1.pack.name).toBe("Local Custom Rules");
        expect(local1.pack.version).toBe("1.0.0");
      }

      // Duplicate ruleId in local-custom requires allowOverwriteRuleId: true.
      const dupLocal = await store.saveLocalRule({
        rule: makeRule({ id: "local-deny", severity: "warn", pattern: "format c:" }),
      });
      expect(dupLocal.ok).toBe(false);
      if (!dupLocal.ok) {
        expect(dupLocal.requiresOverwriteConfirm).toBe(true);
        expect(dupLocal.issues.some((i) => i.errorCode === "DUPLICATE_RULE_ID")).toBe(true);
      }

      const overwriteLocal = await store.saveLocalRule({
        rule: makeRule({ id: "local-deny", severity: "deny", pattern: "format d:" }),
        allowOverwriteRuleId: true,
      });
      expect(overwriteLocal.ok).toBe(true);

      await store.saveRulePack({
        pack: makePack({
          id: "aardvark-pack",
          rules: [makeRule({ id: "a-deny", severity: "deny", pattern: "aardvark" })],
        }),
      });

      let active = JSON.parse(
        await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8"),
      ) as CompactActiveRulesIndex;
      // Sorted by packId asc: aardvark-pack < local-custom < zebra-pack; hints excluded.
      expect(active.d.map((r) => r.i)).toEqual(["aardvark-pack/a-deny", "local-custom/local-deny"]);
      expect(active.w.map((r) => r.i)).toEqual(["zebra-pack/z-warn"]);

      // Toggle single rule off and entire pack off.
      const toggleRuleOff = await store.toggleRule({
        packId: "zebra-pack",
        ruleId: "z-warn",
        enabled: false,
      });
      expect(toggleRuleOff.ok).toBe(true);
      const togglePackOff = await store.toggleRule({
        packId: "aardvark-pack",
        enabled: false,
      });
      expect(togglePackOff.ok).toBe(true);

      active = JSON.parse(
        await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8"),
      ) as CompactActiveRulesIndex;
      expect(active.d.map((r) => r.i)).toEqual(["local-custom/local-deny"]);
      expect(active.w).toEqual([]);

      // Delete last rule in local-custom preserves empty pack shell; delete entire zebra-pack removes file.
      const delLocalRule = await store.deleteRule({
        packId: LOCAL_CUSTOM_PACK_ID,
        ruleId: "local-deny",
      });
      expect(delLocalRule.ok).toBe(true);
      if (delLocalRule.ok) {
        expect(delLocalRule.deletedPack).toBe(false);
      }
      const localAfter = JSON.parse(
        await fs.readFile(
          path.join(dataDir, RULE_PACKS_DIRNAME, `${LOCAL_CUSTOM_PACK_ID}.json`),
          "utf8",
        ),
      ) as RulePack;
      expect(localAfter.rules).toEqual([]);

      const delZebra = await store.deleteRule({ packId: "zebra-pack" });
      expect(delZebra.ok).toBe(true);
      if (delZebra.ok) {
        expect(delZebra.deletedPack).toBe(true);
      }
      await expect(
        fs.stat(path.join(dataDir, RULE_PACKS_DIRNAME, "zebra-pack.json")),
      ).rejects.toThrow();

      // Re-verify active-rules.json is empty when all remaining rules are disabled or empty.
      active = JSON.parse(
        await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8"),
      ) as CompactActiveRulesIndex;
      expect(active).toEqual({ v: 1, d: [], w: [] });
      expect(MAX_TOTAL_CUSTOM_RULES).toBe(200);
    } finally {
      await store.close();
    }
  });

  it("serializes concurrent writes via writeChain, produces byte-identical active-rules on idempotent toggles, and drains in close()", async () => {
    const dataDir = await makeTempDir("agy-vitals-rules-concurrent-");
    let releaseGate: () => void = () => undefined;
    let firstWriteEntered = false;

    const store = new RulePackStore({
      dataDir,
      renameFn: async (oldPath, newPath) => {
        if (!firstWriteEntered) {
          firstWriteEntered = true;
          await new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
        }
        await fs.rename(oldPath, newPath);
      },
    });

    const p1 = store.saveRulePack({
      pack: makePack({
        id: "concurrent-a",
        rules: [makeRule({ id: "r1", severity: "deny", pattern: "cmd-a" })],
      }),
    });
    const p2 = store.saveLocalRule({
      rule: makeRule({ id: "r2", severity: "warn", pattern: "cmd-b" }),
    });
    const p3 = store.toggleRule({
      packId: "concurrent-a",
      ruleId: "r1",
      enabled: false,
    });
    const p4 = store.toggleRule({
      packId: "concurrent-a",
      ruleId: "r1",
      enabled: true,
    });

    // Release the first write gate and await close() to verify writeChain drainage.
    await new Promise((r) => setTimeout(r, 20));
    releaseGate();
    const closePromise = store.close();
    const results = await Promise.all([p1, p2, p3, p4]);
    await closePromise;

    for (const res of results) {
      expect(res.ok).toBe(true);
    }

    const activeFirst = await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8");
    const activeParsed = JSON.parse(activeFirst) as CompactActiveRulesIndex;
    expect(activeParsed.d.map((r) => r.i)).toEqual(["concurrent-a/r1"]);
    expect(activeParsed.w.map((r) => r.i)).toEqual(["local-custom/r2"]);

    // Idempotent toggle must produce byte-identical active-rules.json.
    await store.toggleRule({ packId: "concurrent-a", ruleId: "r1", enabled: true });
    const activeSecond = await fs.readFile(path.join(dataDir, ACTIVE_RULES_FILENAME), "utf8");
    expect(activeSecond).toBe(activeFirst);
  });

  it("evaluates Dry-Run testRules without writing any files to rule-packs or active-rules.json", async () => {
    const dataDir = await makeTempDir("agy-vitals-rules-dryrun-");
    const store = new RulePackStore({ dataDir });

    try {
      await store.saveRulePack({
        pack: makePack({
          id: "dryrun-pack",
          rules: [
            makeRule({
              id: "hint-npm",
              severity: "hint",
              matcher: "commandPrefix",
              pattern: "npm init",
              message: "Prefer npm init -y",
            }),
          ],
        }),
      });

      const beforeActiveStat = await fs.stat(path.join(dataDir, ACTIVE_RULES_FILENAME));
      const beforePackStat = await fs.stat(
        path.join(dataDir, RULE_PACKS_DIRNAME, "dryrun-pack.json"),
      );

      const dryRunRes = await store.testRules({
        command: "npm init",
        strictMode: true,
        draftRule: makeRule({
          id: "draft-warn",
          severity: "warn",
          matcher: "commandPrefix",
          pattern: "npm init",
          message: "Draft warning for npm init",
        }),
      });

      expect(dryRunRes.ok).toBe(true);
      if (dryRunRes.ok) {
        expect(dryRunRes.decision).toBe("warn");
        expect(dryRunRes.matchedRuleId).toBe(`${LOCAL_CUSTOM_PACK_ID}/draft-warn`);
        expect(dryRunRes.hintMatches.map((m) => m.fullId)).toEqual(["dryrun-pack/hint-npm"]);
      }

      // Invalid ReDoS draftRule must be rejected cleanly without writing.
      const badDraftRes = await store.testRules({
        command: "npm init",
        draftRule: makeRule({
          id: "bad-regex",
          matcher: "regex",
          pattern: "(a+)+",
          severity: "deny",
        }),
      });
      expect(badDraftRes.ok).toBe(false);
      if (!badDraftRes.ok) {
        expect(badDraftRes.issues.some((i) => i.errorCode === "REGEX_NESTED_QUANTIFIER")).toBe(
          true,
        );
      }

      const afterActiveStat = await fs.stat(path.join(dataDir, ACTIVE_RULES_FILENAME));
      const afterPackStat = await fs.stat(
        path.join(dataDir, RULE_PACKS_DIRNAME, "dryrun-pack.json"),
      );
      expect(afterActiveStat.mtimeMs).toBe(beforeActiveStat.mtimeMs);
      expect(afterPackStat.mtimeMs).toBe(beforePackStat.mtimeMs);
      const packFiles = await fs.readdir(path.join(dataDir, RULE_PACKS_DIRNAME));
      expect(packFiles).toEqual(["dryrun-pack.json"]);
    } finally {
      await store.close();
    }
  });
});
