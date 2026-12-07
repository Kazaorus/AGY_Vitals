import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_RULES_AGENTS_BYTES,
  validateRulesAgents,
  validateSkillMarkdown,
} from "../../scripts/build.mjs";
import {
  HEALTH_STATES,
  MCP_SERVER_KEY,
  MCP_TOOL_NAMES,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PRE_TOOL_ALLOW_MARKER,
} from "../../src/shared/constants";
import type { HealthRootCause } from "../../src/shared/types";

const ROOT_DIR = path.resolve(import.meta.dirname, "../..");
const PLUGIN_DIR = path.join(ROOT_DIR, "plugin");

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "suggestedPrompts",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

describe("plugin/plugin.json manifest contract", () => {
  it("contains only official top-level keys, AGY Vitals identity, relative SVG logo, and 3 prompts", () => {
    const raw = fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8");
    const manifest = JSON.parse(raw) as Record<string, unknown>;

    for (const key of Object.keys(manifest)) {
      expect(ALLOWED_PLUGIN_JSON_KEYS.has(key)).toBe(true);
    }
    expect(manifest).not.toHaveProperty("rules");
    expect(manifest).not.toHaveProperty("skills");

    expect(manifest.name).toBe(PLUGIN_NAME);
    expect(manifest.displayName).toBe(PLUGIN_DISPLAY_NAME);
    expect(manifest.version).toBe("2.0.1");
    expect(typeof manifest.description).toBe("string");
    expect((manifest.description as string).length).toBeGreaterThan(20);
    expect(manifest.logo).toBe("assets/logo.svg");

    expect(Array.isArray(manifest.suggestedPrompts)).toBe(true);
    const prompts = manifest.suggestedPrompts as unknown[];
    expect(prompts).toHaveLength(3);
    for (const prompt of prompts) {
      expect(typeof prompt).toBe("string");
      expect((prompt as string).trim().length).toBeGreaterThan(0);
    }
  });
});

const PLUGIN_ROOT_TOKEN = ["$", "{PLUGIN_ROOT}"].join("");
const PLUGIN_DATA_TOKEN = ["$", "{PLUGIN_DATA}"].join("");

describe("plugin/mcp_config.json manifest contract", () => {
  it("registers single mcpServers.core server using plugin root and data placeholders", () => {
    const raw = fs.readFileSync(path.join(PLUGIN_DIR, "mcp_config.json"), "utf8");
    const config = JSON.parse(raw) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };

    expect(Object.keys(config.mcpServers)).toEqual([MCP_SERVER_KEY]);
    const core = config.mcpServers[MCP_SERVER_KEY];
    expect(core.command).toBe("node");
    expect(core.args).toEqual([
      `${PLUGIN_ROOT_TOKEN}/dist/server/index.mjs`,
      `--data-dir=${PLUGIN_DATA_TOKEN}`,
      `--plugin-root=${PLUGIN_ROOT_TOKEN}`,
    ]);
  });
});

describe("plugin/hooks.json Windows cmd /c compatibility and narrowed matchers", () => {
  it("registers all 6 official lifecycle events with narrowed PreToolUse/PostToolUse matchers and safe commands", () => {
    const raw = fs.readFileSync(path.join(PLUGIN_DIR, "hooks.json"), "utf8");
    expect(raw).not.toContain("./");
    expect(raw).not.toContain("$PLUGIN_DATA");
    expect(raw).not.toContain(PLUGIN_DATA_TOKEN);
    expect(raw).not.toContain("%PLUGIN_DATA%");

    interface FlatHookHandler {
      type: string;
      command: string;
      timeout: number;
    }
    interface GroupedHookEntry {
      matcher: string;
      hooks: FlatHookHandler[];
    }

    const parsed = JSON.parse(raw) as {
      "agy-vitals-probe": {
        SessionStart: FlatHookHandler[];
        PreToolUse: GroupedHookEntry[];
        PostToolUse: GroupedHookEntry[];
        PreInvocation: FlatHookHandler[];
        PostInvocation: FlatHookHandler[];
        Stop: FlatHookHandler[];
      };
    };

    const probe = parsed["agy-vitals-probe"];
    expect(probe).toBeDefined();
    expect(Object.keys(probe).sort()).toEqual([
      "PostInvocation",
      "PostToolUse",
      "PreInvocation",
      "PreToolUse",
      "SessionStart",
      "Stop",
    ]);

    const expectedHandler: FlatHookHandler = {
      type: "command",
      command: "node dist/hooks/entry.cjs",
      timeout: 5,
    };

    expect(probe.PreToolUse).toHaveLength(1);
    expect(probe.PreToolUse[0].matcher).toBe("run_command");
    expect(probe.PreToolUse[0].hooks).toEqual([expectedHandler]);

    expect(probe.PostToolUse).toHaveLength(1);
    expect(probe.PostToolUse[0].matcher).toBe("run_command|invoke_subagent|manage_task");
    expect(probe.PostToolUse[0].hooks).toEqual([expectedHandler]);

    expect(probe.SessionStart).toEqual([expectedHandler]);
    expect(probe.PreInvocation).toEqual([expectedHandler]);
    expect(probe.PostInvocation).toEqual([expectedHandler]);
    expect(probe.Stop).toEqual([expectedHandler]);
  });
});

describe("plugin/rules/AGENTS.md always-on governance rules contract", () => {
  it("stays under 2,560 B (and build gate < 3,072 B), has no YAML frontmatter, and covers all 5 hygiene rules", () => {
    const rulesPath = path.join(PLUGIN_DIR, "rules/AGENTS.md");
    const content = fs.readFileSync(rulesPath, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");

    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(2_560);
    expect(bytes).toBeLessThan(MAX_RULES_AGENTS_BYTES);
    expect(() => validateRulesAgents(content, bytes)).not.toThrow();

    expect(content).not.toMatch(/^\uFEFF?---/);
    expect(content).toContain("-Wait");
    expect(content).toContain("PYTHONUNBUFFERED");
    expect(content).toContain("@(...)");
    expect(content).toContain("sleep");
    expect(content).toContain(PRE_TOOL_ALLOW_MARKER);
  });
});

describe("plugin/skills/vitals-triage/SKILL.md on-demand triage manual contract", () => {
  it("contains valid YAML frontmatter and covers all 7 health states, 5 root causes, and safety SOP", () => {
    const skillPath = path.join(PLUGIN_DIR, "skills/vitals-triage/SKILL.md");
    const content = fs.readFileSync(skillPath, "utf8");

    expect(() => validateSkillMarkdown(content, "vitals-triage")).not.toThrow();
    expect(content).toMatch(/^---\r?\n[\s\S]*?\r?\n---/);
    expect(content).toMatch(/^name:\s*vitals-triage\s*$/m);

    for (const state of HEALTH_STATES) {
      expect(content).toContain(state);
    }

    const rootCauses: HealthRootCause[] = [
      "GRANDCHILD_HANDLE_LEAK",
      "STDOUT_BUFFERING",
      "STDIN_BLOCKED",
      "APPROVAL_GATE",
      "PROCESS_EXITED_STALE_STATE",
    ];
    for (const cause of rootCauses) {
      expect(content).toContain(cause);
    }

    expect(content).toContain(MCP_TOOL_NAMES.SHOW_SNAPSHOT);
    expect(content).toContain(PRE_TOOL_ALLOW_MARKER);
  });
});

describe("plugin/assets/logo.svg visual contract", () => {
  it("uses 128x128 transparent viewBox with optical rings and ECG pulse inside [16, 112] safe zone", () => {
    const svg = fs.readFileSync(path.join(PLUGIN_DIR, "assets/logo.svg"), "utf8");
    expect(svg).toContain('viewBox="0 0 128 128"');
    expect(svg).toContain('fill="none"');
    expect(svg).not.toMatch(/<rect\b/i);
    expect(svg).toContain("<circle");
    expect(svg).toContain("M26 64 L44 64 L54 36 L68 92 L80 54 L88 64 L102 64");

    const circleMatch = /cx="(\d+)"\s+cy="(\d+)"\s+r="(\d+)"/.exec(svg);
    expect(circleMatch).not.toBeNull();
    if (circleMatch) {
      const cx = Number(circleMatch[1]);
      const cy = Number(circleMatch[2]);
      const r = Number(circleMatch[3]);
      expect(cx - r).toBeGreaterThanOrEqual(16);
      expect(cy - r).toBeGreaterThanOrEqual(16);
      expect(cx + r).toBeLessThanOrEqual(112);
      expect(cy + r).toBeLessThanOrEqual(112);
    }
  });
});
