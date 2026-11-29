import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateStagingDir } from "./build.mjs";

const PLUGIN_DIR_NAME = "agy-vitals";

function extractFlagValue(argv, flagName) {
  const prefix = `--${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
    if (arg === `--${flagName}` && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return undefined;
}

function isInsideDirectory(candidate, parentDir) {
  const rel = path.relative(parentDir, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertSafeTargetDir(targetDir, homeDir = os.homedir()) {
  const resolved = path.resolve(targetDir);
  const root = path.parse(resolved).root;
  const resolvedHome = path.resolve(homeDir);
  const resolvedTmp = path.resolve(os.tmpdir());

  if (resolved === root) {
    throw new Error(`Refusing to modify filesystem root: ${resolved}`);
  }
  if (resolved === resolvedHome || isInsideDirectory(resolvedHome, resolved)) {
    throw new Error(`Refusing to modify home directory or its ancestor: ${resolved}`);
  }
  if (resolved === resolvedTmp) {
    throw new Error(`Refusing to modify system temp root directly: ${resolved}`);
  }

  const baseName = path.basename(resolved);
  const isPluginScoped = baseName.includes(PLUGIN_DIR_NAME);
  const isSandboxTemp = isInsideDirectory(resolved, resolvedTmp);

  if (!isPluginScoped && !isSandboxTemp) {
    throw new Error(
      `Refusing to modify unsafe target directory (must target '${PLUGIN_DIR_NAME}' or a temp sandbox): ${resolved}`,
    );
  }

  return resolved;
}

/**
 * Resolves the target plugin install directory (`~/.gemini/config/plugins/agy-vitals` by default).
 */
export function resolvePluginTargetDir(argv = process.argv.slice(2), homeDir = os.homedir()) {
  const customTarget = extractFlagValue(argv, "target");
  if (customTarget && customTarget.trim().length > 0) {
    return path.resolve(customTarget.trim());
  }
  return path.join(homeDir, ".gemini", "config", "plugins", PLUGIN_DIR_NAME);
}

/**
 * Performs a Clean Mirror Copy from a validated dist-plugin/ directory to targetDir.
 */
export function deployPlugin({ sourceDir, targetDir, homeDir = os.homedir() }) {
  const resolvedSource = path.resolve(sourceDir);
  const resolvedTarget = assertSafeTargetDir(targetDir, homeDir);

  const validation = validateStagingDir(resolvedSource);

  fs.rmSync(resolvedTarget, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
  fs.cpSync(resolvedSource, resolvedTarget, {
    recursive: true,
    force: true,
    dereference: true,
  });

  return {
    deployed: true,
    sourceDir: resolvedSource,
    targetDir: resolvedTarget,
    files: validation.files,
  };
}

/**
 * Idempotently removes an installed AGY Vitals plugin directory without touching config.json.
 */
export function uninstallPlugin({ targetDir, homeDir = os.homedir() }) {
  const resolvedTarget = assertSafeTargetDir(targetDir, homeDir);
  if (!fs.existsSync(resolvedTarget)) {
    return {
      removed: false,
      targetDir: resolvedTarget,
    };
  }

  fs.rmSync(resolvedTarget, { recursive: true, force: true });
  return {
    removed: true,
    targetDir: resolvedTarget,
  };
}

function runCli() {
  const argv = process.argv.slice(2);
  const defaultRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const customSource = extractFlagValue(argv, "source");
  const sourceDir = customSource
    ? path.resolve(customSource)
    : path.join(defaultRootDir, "dist-plugin");
  const targetDir = resolvePluginTargetDir(argv);

  if (argv.includes("--uninstall")) {
    const result = uninstallPlugin({ targetDir });
    if (result.removed) {
      console.log(`Uninstalled AGY Vitals plugin directory: ${result.targetDir}`);
    } else {
      console.log(`AGY Vitals plugin directory already absent: ${result.targetDir}`);
    }
    console.log(
      "Manage plugin state in Antigravity Customizations: [AGY Vitals](customization://agy-vitals)",
    );
    return;
  }

  const result = deployPlugin({ sourceDir, targetDir });
  console.log(`Deployed AGY Vitals (Clean Mirror Copy) to: ${result.targetDir}`);
  console.log(
    "Manage or toggle the plugin in Antigravity Customizations: [AGY Vitals](customization://agy-vitals)",
  );
}

const isMain =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    runCli();
  } catch (error) {
    console.error("[agy-vitals deploy] Failed:", error);
    process.exitCode = 1;
  }
}
