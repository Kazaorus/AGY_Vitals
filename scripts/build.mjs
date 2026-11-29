import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { build as viteBuild } from "vite";

export const MAX_HOOK_BUNDLE_BYTES = 20 * 1024;
export const MAX_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_RULES_AGENTS_BYTES = 3_072;

export const REQUIRED_STAGING_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "rules/AGENTS.md",
  "skills/vitals-triage/SKILL.md",
  "assets/logo.svg",
  "dist/server/index.mjs",
  "dist/hooks/entry.cjs",
  "dist/ui/app.html",
];

const EXTERNAL_SCRIPT_SRC_RE = /<script\b[^>]*\bsrc\s*=/i;
const EXTERNAL_STYLESHEET_LINK_RE = /<link\b[^>]*\brel\s*=\s*["']?stylesheet["']?/i;
const LEADING_FRONTMATTER_MARKER_RE = /^\uFEFF?---(?:\r?\n|$)/;
const SKILL_FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_NAME_RE = /^name:\s*([^\r\n]+?)\s*$/m;
const FRONTMATTER_DESCRIPTION_RE = /^description:\s*\S+/m;

/**
 * Validates that rules/AGENTS.md is non-empty plain Markdown under MAX_RULES_AGENTS_BYTES without YAML frontmatter.
 */
export function validateRulesAgents(content, bytes = Buffer.byteLength(content, "utf8")) {
  if (bytes <= 0 || content.trim().length === 0) {
    throw new Error("Plugin rule file rules/AGENTS.md is empty.");
  }
  if (bytes >= MAX_RULES_AGENTS_BYTES) {
    throw new Error(
      `Plugin rule file rules/AGENTS.md must be strictly < ${MAX_RULES_AGENTS_BYTES} bytes (actual: ${bytes} bytes).`,
    );
  }
  if (LEADING_FRONTMATTER_MARKER_RE.test(content)) {
    throw new Error(
      "Plugin rule file rules/AGENTS.md must be plain Markdown without YAML frontmatter.",
    );
  }
}

/**
 * Validates that skills/<name>/SKILL.md contains valid YAML frontmatter (name + description) and a non-empty body.
 */
export function validateSkillMarkdown(content, expectedName = "vitals-triage") {
  const match = SKILL_FRONTMATTER_RE.exec(content);
  if (!match) {
    throw new Error(
      `Skill file skills/${expectedName}/SKILL.md must start with valid YAML frontmatter (--- ... ---).`,
    );
  }

  const frontmatter = match[1];
  const nameMatch = FRONTMATTER_NAME_RE.exec(frontmatter);
  const parsedName = nameMatch ? nameMatch[1].replace(/^["']|["']$/g, "") : "";
  if (parsedName !== expectedName) {
    throw new Error(
      `Skill file skills/${expectedName}/SKILL.md frontmatter must declare name: ${expectedName}.`,
    );
  }

  if (!FRONTMATTER_DESCRIPTION_RE.test(frontmatter)) {
    throw new Error(
      `Skill file skills/${expectedName}/SKILL.md frontmatter must declare a non-empty description.`,
    );
  }

  const body = content.slice(match[0].length);
  if (body.trim().length === 0) {
    throw new Error(`Skill file skills/${expectedName}/SKILL.md body must not be empty.`);
  }
}

/**
 * Strips inline <script> and <style> bodies while preserving opening tags so
 * CSP checks inspect real HTML tags rather than string literals inside React/JS bundles.
 */
export function stripInlineScriptAndStyleBodies(htmlContent) {
  return htmlContent
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/gi, "$1$2");
}

function assertNoNodeModules(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules") {
      throw new Error(
        `Forbidden node_modules directory found in staging output: ${path.join(dirPath, entry.name)}`,
      );
    }
    if (entry.isDirectory()) {
      assertNoNodeModules(path.join(dirPath, entry.name));
    }
  }
}

/**
 * Validates that a single-file MCP App HTML bundle satisfies size and CSP constraints.
 */
export function validateSingleFileHtml(
  htmlContent,
  htmlBytes = Buffer.byteLength(htmlContent, "utf8"),
) {
  if (htmlBytes <= 0) {
    throw new Error("Built HTML file dist/ui/app.html is empty.");
  }
  if (htmlBytes >= MAX_HTML_BYTES) {
    throw new Error(
      `Built HTML file exceeds ${MAX_HTML_BYTES} bytes limit (actual: ${htmlBytes} bytes).`,
    );
  }
  const htmlTagsOnly = stripInlineScriptAndStyleBodies(htmlContent);
  if (EXTERNAL_SCRIPT_SRC_RE.test(htmlTagsOnly)) {
    throw new Error(
      "Single-file HTML validation failed: external or relative <script src=...> reference detected.",
    );
  }
  if (EXTERNAL_STYLESHEET_LINK_RE.test(htmlTagsOnly)) {
    throw new Error(
      'Single-file HTML validation failed: external or relative <link rel="stylesheet"> reference detected.',
    );
  }
}

/**
 * Validates the assembled dist-plugin staging directory before packaging or deployment.
 */
export function validateStagingDir(stagingDir) {
  const resolved = path.resolve(stagingDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Staging directory does not exist: ${resolved}`);
  }

  assertNoNodeModules(resolved);

  for (const relPath of REQUIRED_STAGING_FILES) {
    const fullPath = path.join(resolved, relPath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new Error(`Missing required plugin staging artifact: ${relPath}`);
    }
  }

  const serverBytes = fs.statSync(path.join(resolved, "dist/server/index.mjs")).size;
  if (serverBytes <= 0) {
    throw new Error("Built server bundle dist/server/index.mjs is empty.");
  }

  const hookBytes = fs.statSync(path.join(resolved, "dist/hooks/entry.cjs")).size;
  if (hookBytes <= 0) {
    throw new Error("Built hook bundle dist/hooks/entry.cjs is empty.");
  }
  if (hookBytes >= MAX_HOOK_BUNDLE_BYTES) {
    throw new Error(
      `Hook bundle dist/hooks/entry.cjs must be strictly < ${MAX_HOOK_BUNDLE_BYTES} bytes (actual: ${hookBytes} bytes).`,
    );
  }

  const htmlPath = path.join(resolved, "dist/ui/app.html");
  const htmlBytes = fs.statSync(htmlPath).size;
  const htmlContent = fs.readFileSync(htmlPath, "utf8");
  validateSingleFileHtml(htmlContent, htmlBytes);

  const rulesPath = path.join(resolved, "rules/AGENTS.md");
  const rulesAgentsBytes = fs.statSync(rulesPath).size;
  const rulesContent = fs.readFileSync(rulesPath, "utf8");
  validateRulesAgents(rulesContent, rulesAgentsBytes);

  const skillPath = path.join(resolved, "skills/vitals-triage/SKILL.md");
  const skillBytes = fs.statSync(skillPath).size;
  const skillContent = fs.readFileSync(skillPath, "utf8");
  validateSkillMarkdown(skillContent, "vitals-triage");

  return {
    valid: true,
    stagingDir: resolved,
    files: [...REQUIRED_STAGING_FILES],
    sizes: {
      serverBytes,
      hookBytes,
      htmlBytes,
      rulesAgentsBytes,
      skillBytes,
    },
  };
}

/**
 * Bundles the zero-dependency synchronous hook entrypoint into a single minified CJS artifact.
 */
export async function buildHookBundle(options) {
  const rootDir = path.resolve(options.rootDir);
  const outfile = path.resolve(options.outfile);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(rootDir, "src/hooks/entry.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    minify: true,
    legalComments: "none",
  });

  const hookBytes = fs.statSync(outfile).size;
  if (hookBytes <= 0 || hookBytes >= MAX_HOOK_BUNDLE_BYTES) {
    throw new Error(
      `Hook bundle size check failed for ${outfile}: ${hookBytes} bytes (limit < ${MAX_HOOK_BUNDLE_BYTES}).`,
    );
  }

  return hookBytes;
}

/**
 * Builds all three self-contained artifacts and assembles the clean dist-plugin/ staging directory.
 */
export async function buildAllArtifacts(options = {}) {
  const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const rootDir = path.resolve(options.rootDir ?? defaultRootDir);
  const distDir = path.resolve(options.distDir ?? path.join(rootDir, "dist"));
  const stagingDir = path.resolve(options.stagingDir ?? path.join(rootDir, "dist-plugin"));

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.rmSync(stagingDir, { recursive: true, force: true });

  const serverOutfile = path.join(distDir, "server/index.mjs");
  fs.mkdirSync(path.dirname(serverOutfile), { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(rootDir, "src/server/index.ts")],
    outfile: serverOutfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });

  const hookOutfile = path.join(distDir, "hooks/entry.cjs");
  await buildHookBundle({ rootDir, outfile: hookOutfile });

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await viteBuild({
      root: rootDir,
      mode: "production",
      configFile: path.join(rootDir, "vite.config.ts"),
      build: {
        outDir: path.join(distDir, "ui"),
        emptyOutDir: true,
        assetsInlineLimit: 100_000_000,
        cssCodeSplit: false,
      },
      logLevel: options.logLevel ?? "info",
    });
  } finally {
    if (prevNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = prevNodeEnv;
    }
  }

  const builtIndexHtml = path.join(distDir, "ui/index.html");
  const appHtmlPath = path.join(distDir, "ui/app.html");
  if (!fs.existsSync(builtIndexHtml)) {
    throw new Error(`Vite build did not emit expected HTML file: ${builtIndexHtml}`);
  }
  fs.copyFileSync(builtIndexHtml, appHtmlPath);
  validateSingleFileHtml(fs.readFileSync(appHtmlPath, "utf8"), fs.statSync(appHtmlPath).size);

  const copyPairs = [
    ["plugin/plugin.json", "plugin.json"],
    ["plugin/mcp_config.json", "mcp_config.json"],
    ["plugin/hooks.json", "hooks.json"],
    ["plugin/rules/AGENTS.md", "rules/AGENTS.md"],
    ["plugin/skills/vitals-triage/SKILL.md", "skills/vitals-triage/SKILL.md"],
    ["plugin/assets/logo.svg", "assets/logo.svg"],
    [path.relative(rootDir, serverOutfile), "dist/server/index.mjs"],
    [path.relative(rootDir, hookOutfile), "dist/hooks/entry.cjs"],
    [path.relative(rootDir, appHtmlPath), "dist/ui/app.html"],
  ];

  for (const [srcRel, dstRel] of copyPairs) {
    const srcAbs = path.isAbsolute(srcRel) ? srcRel : path.join(rootDir, srcRel);
    const dstAbs = path.join(stagingDir, dstRel);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
  }

  const validation = validateStagingDir(stagingDir);

  if (!options.quiet) {
    console.log("AGY Vitals build complete (dist-plugin/):", {
      "dist/server/index.mjs": `${validation.sizes.serverBytes} B`,
      "dist/hooks/entry.cjs": `${validation.sizes.hookBytes} B (< ${MAX_HOOK_BUNDLE_BYTES} B)`,
      "dist/ui/app.html": `${validation.sizes.htmlBytes} B (< ${MAX_HTML_BYTES} B)`,
      "rules/AGENTS.md": `${validation.sizes.rulesAgentsBytes} B (< ${MAX_RULES_AGENTS_BYTES} B)`,
      "skills/vitals-triage/SKILL.md": `${validation.sizes.skillBytes} B`,
    });
  }

  return validation;
}

const resolvedEntryPath = process.argv[1]
  ? fs.existsSync(process.argv[1])
    ? fs.realpathSync(path.resolve(process.argv[1]))
    : path.resolve(process.argv[1])
  : "";

const isMain =
  Boolean(resolvedEntryPath) && pathToFileURL(resolvedEntryPath).href === import.meta.url;

if (isMain) {
  buildAllArtifacts().catch((error) => {
    console.error("[agy-vitals build] Failed:", error);
    process.exitCode = 1;
  });
}
