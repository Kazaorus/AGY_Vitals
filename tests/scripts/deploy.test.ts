import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_HOOK_BUNDLE_BYTES,
  MAX_RULES_AGENTS_BYTES,
  validateStagingDir,
} from "../../scripts/build.mjs";
import { deployPlugin, resolvePluginTargetDir, uninstallPlugin } from "../../scripts/deploy.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createValidStagingFixture(root: string): string {
  const staging = path.join(root, "dist-plugin");
  const files: Array<[string, string]> = [
    ["plugin.json", JSON.stringify({ name: "agy-vitals" })],
    ["mcp_config.json", JSON.stringify({ mcpServers: { core: { command: "node", args: [] } } })],
    ["hooks.json", JSON.stringify({ "agy-vitals-probe": {} })],
    [
      "rules/AGENTS.md",
      "# AGY Vitals Rules\n\n1. Never launch detached Start-Process without -Wait.\n",
    ],
    [
      "skills/vitals-triage/SKILL.md",
      [
        "---",
        "name: vitals-triage",
        "description: Diagnose stuck background tasks and subagents.",
        "---",
        "",
        "# Vitals Triage",
        "",
        "Inspect vitals_show_snapshot before acting.",
        "",
      ].join("\n"),
    ],
    ["assets/logo.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"></svg>'],
    ["dist/server/index.mjs", "console.error('server');\n"],
    ["dist/hooks/entry.cjs", "process.stdout.write('{}');\n"],
    [
      "dist/ui/app.html",
      "<!doctype html><html><head><style>body{}</style></head><body><script>console.log(1)</script></body></html>",
    ],
  ];

  for (const [relPath, content] of files) {
    const absPath = path.join(staging, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  return staging;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("validateStagingDir gatekeeping", () => {
  it("accepts a clean staging directory and reports artifact byte sizes", () => {
    const sandbox = makeTempDir("agy-vitals-stage-ok-");
    const staging = createValidStagingFixture(sandbox);

    const result = validateStagingDir(staging);
    expect(result.valid).toBe(true);
    expect(result.sizes.hookBytes).toBeLessThan(MAX_HOOK_BUNDLE_BYTES);
    expect(result.sizes.htmlBytes).toBeGreaterThan(0);
    expect(result.sizes.rulesAgentsBytes).toBeGreaterThan(0);
    expect(result.sizes.rulesAgentsBytes).toBeLessThan(MAX_RULES_AGENTS_BYTES);
    expect(result.sizes.skillBytes).toBeGreaterThan(0);
  });

  it("rejects staging directories containing node_modules, oversized hooks, or external HTML refs", () => {
    const sandbox = makeTempDir("agy-vitals-stage-bad-");

    const dirtyNodeModules = createValidStagingFixture(path.join(sandbox, "nm"));
    fs.mkdirSync(path.join(dirtyNodeModules, "node_modules", "pkg"), { recursive: true });
    expect(() => validateStagingDir(dirtyNodeModules)).toThrow(/node_modules/);

    const oversizedHook = createValidStagingFixture(path.join(sandbox, "hook"));
    fs.writeFileSync(
      path.join(oversizedHook, "dist/hooks/entry.cjs"),
      "x".repeat(MAX_HOOK_BUNDLE_BYTES),
      "utf8",
    );
    expect(() => validateStagingDir(oversizedHook)).toThrow(/20480/);

    const externalScriptHtml = createValidStagingFixture(path.join(sandbox, "ext-script"));
    fs.writeFileSync(
      path.join(externalScriptHtml, "dist/ui/app.html"),
      '<html><body><script src="./assets/index.js"></script></body></html>',
      "utf8",
    );
    expect(() => validateStagingDir(externalScriptHtml)).toThrow(/<script src=/);

    const externalCssHtml = createValidStagingFixture(path.join(sandbox, "ext-css"));
    fs.writeFileSync(
      path.join(externalCssHtml, "dist/ui/app.html"),
      '<html><head><link rel="stylesheet" href="https://cdn.example.com/a.css"></head></html>',
      "utf8",
    );
    expect(() => validateStagingDir(externalCssHtml)).toThrow(/stylesheet/);
  });

  it("rejects invalid rules/AGENTS.md (empty, >= 3072 B, or carrying YAML frontmatter)", () => {
    const sandbox = makeTempDir("agy-vitals-stage-rules-bad-");

    const emptyRules = createValidStagingFixture(path.join(sandbox, "empty-rules"));
    fs.writeFileSync(path.join(emptyRules, "rules/AGENTS.md"), "   \n", "utf8");
    expect(() => validateStagingDir(emptyRules)).toThrow(/empty/i);

    const oversizedRules = createValidStagingFixture(path.join(sandbox, "big-rules"));
    fs.writeFileSync(
      path.join(oversizedRules, "rules/AGENTS.md"),
      "x".repeat(MAX_RULES_AGENTS_BYTES),
      "utf8",
    );
    expect(() => validateStagingDir(oversizedRules)).toThrow(/3072/);

    const frontmatterRules = createValidStagingFixture(path.join(sandbox, "fm-rules"));
    fs.writeFileSync(
      path.join(frontmatterRules, "rules/AGENTS.md"),
      "---\nname: bad\n---\n\n# Rules\n",
      "utf8",
    );
    expect(() => validateStagingDir(frontmatterRules)).toThrow(/frontmatter/i);
  });

  it("rejects invalid skills/vitals-triage/SKILL.md (missing frontmatter, wrong name, missing description, or empty body)", () => {
    const sandbox = makeTempDir("agy-vitals-stage-skill-bad-");

    const noFm = createValidStagingFixture(path.join(sandbox, "no-fm"));
    fs.writeFileSync(path.join(noFm, "skills/vitals-triage/SKILL.md"), "# No FM\n", "utf8");
    expect(() => validateStagingDir(noFm)).toThrow(/frontmatter/i);

    const wrongName = createValidStagingFixture(path.join(sandbox, "wrong-name"));
    fs.writeFileSync(
      path.join(wrongName, "skills/vitals-triage/SKILL.md"),
      "---\nname: other-skill\ndescription: Valid description.\n---\n\n# Body\n",
      "utf8",
    );
    expect(() => validateStagingDir(wrongName)).toThrow(/vitals-triage/);

    const missingDesc = createValidStagingFixture(path.join(sandbox, "no-desc"));
    fs.writeFileSync(
      path.join(missingDesc, "skills/vitals-triage/SKILL.md"),
      "---\nname: vitals-triage\n---\n\n# Body\n",
      "utf8",
    );
    expect(() => validateStagingDir(missingDesc)).toThrow(/description/i);

    const emptyBody = createValidStagingFixture(path.join(sandbox, "empty-body"));
    fs.writeFileSync(
      path.join(emptyBody, "skills/vitals-triage/SKILL.md"),
      "---\nname: vitals-triage\ndescription: Valid description.\n---\n\n   ",
      "utf8",
    );
    expect(() => validateStagingDir(emptyBody)).toThrow(/empty/i);
  });
});

describe("resolvePluginTargetDir", () => {
  it("resolves default ~/.gemini/config/plugins/agy-vitals and supports --target override", () => {
    const fakeHome = path.join("C:", "Users", "example");
    expect(resolvePluginTargetDir([], fakeHome)).toBe(
      path.join(fakeHome, ".gemini", "config", "plugins", "agy-vitals"),
    );

    const customTarget = path.join(os.tmpdir(), "custom-agy-vitals");
    expect(resolvePluginTargetDir([`--target=${customTarget}`], fakeHome)).toBe(
      path.resolve(customTarget),
    );
    expect(resolvePluginTargetDir(["--target", customTarget], fakeHome)).toBe(
      path.resolve(customTarget),
    );
  });
});

describe("deployPlugin and uninstallPlugin", () => {
  it("performs Clean Mirror Copy, removes stale files, mirrors rules & skills, and rejects dirty source directories", () => {
    const sandbox = makeTempDir("agy-vitals-deploy-");
    const sourceDir = createValidStagingFixture(sandbox);
    const targetDir = path.join(sandbox, "installed", "agy-vitals");

    fs.mkdirSync(path.join(targetDir, "obsolete-dir"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "obsolete.txt"), "stale", "utf8");
    fs.writeFileSync(path.join(targetDir, "obsolete-dir", "old.js"), "stale", "utf8");

    const deployRes = deployPlugin({ sourceDir, targetDir });
    expect(deployRes.deployed).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "obsolete.txt"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "obsolete-dir"))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "rules/AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "skills/vitals-triage/SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "dist/hooks/entry.cjs"))).toBe(true);

    fs.mkdirSync(path.join(sourceDir, "node_modules"), { recursive: true });
    expect(() => deployPlugin({ sourceDir, targetDir })).toThrow(/node_modules/);
  });

  it("idempotently uninstalls targetDir and protects home/root directories", () => {
    const sandbox = makeTempDir("agy-vitals-uninstall-");
    const targetDir = path.join(sandbox, "agy-vitals");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, "plugin.json"), "{}", "utf8");

    expect(uninstallPlugin({ targetDir })).toEqual({
      removed: true,
      targetDir: path.resolve(targetDir),
    });
    expect(fs.existsSync(targetDir)).toBe(false);

    expect(uninstallPlugin({ targetDir })).toEqual({
      removed: false,
      targetDir: path.resolve(targetDir),
    });

    const fakeHome = path.join(sandbox, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    expect(() => uninstallPlugin({ targetDir: fakeHome, homeDir: fakeHome })).toThrow(/Refusing/);
    expect(() =>
      uninstallPlugin({ targetDir: path.parse(targetDir).root, homeDir: fakeHome }),
    ).toThrow(/Refusing/);
  });
});
