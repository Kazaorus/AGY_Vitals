import os from "node:os";
import path from "node:path";

/**
 * Runtime configuration parsed from CLI flags and process environment for the AGY Vitals MCP server.
 */
export interface ServerRuntimeConfig {
  dataDir: string;
  pluginRoot: string;
  brainRoot?: string;
  appHtmlOverride?: string;
  env: NodeJS.ProcessEnv;
}

function normalizeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractFlagValue(
  argv: readonly string[],
  index: number,
  flagName: string,
): { value: string | undefined; consumedNext: boolean } {
  const arg = argv[index];
  const prefix = `${flagName}=`;
  if (arg.startsWith(prefix)) {
    return {
      value: normalizeNonEmpty(arg.slice(prefix.length)),
      consumedNext: false,
    };
  }
  if (arg === flagName) {
    const nextArg = argv[index + 1];
    if (typeof nextArg === "string" && !nextArg.startsWith("--")) {
      return {
        value: normalizeNonEmpty(nextArg),
        consumedNext: true,
      };
    }
    return { value: undefined, consumedNext: false };
  }
  return { value: undefined, consumedNext: false };
}

/**
 * Parses `--data-dir`, `--plugin-root`, and `--brain-root` CLI arguments with environment and temporary-dir fallbacks.
 */
export function parseServerCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ServerRuntimeConfig {
  let cliDataDir: string | undefined;
  let cliPluginRoot: string | undefined;
  let cliBrainRoot: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const dataDirFlag = extractFlagValue(argv, i, "--data-dir");
    if (dataDirFlag.value !== undefined || argv[i] === "--data-dir") {
      cliDataDir = dataDirFlag.value ?? cliDataDir;
      if (dataDirFlag.consumedNext) {
        i += 1;
      }
      continue;
    }

    const pluginRootFlag = extractFlagValue(argv, i, "--plugin-root");
    if (pluginRootFlag.value !== undefined || argv[i] === "--plugin-root") {
      cliPluginRoot = pluginRootFlag.value ?? cliPluginRoot;
      if (pluginRootFlag.consumedNext) {
        i += 1;
      }
      continue;
    }

    const brainRootFlag = extractFlagValue(argv, i, "--brain-root");
    if (brainRootFlag.value !== undefined || argv[i] === "--brain-root") {
      cliBrainRoot = brainRootFlag.value ?? cliBrainRoot;
      if (brainRootFlag.consumedNext) {
        i += 1;
      }
    }
  }

  const dataDir =
    cliDataDir ?? normalizeNonEmpty(env.PLUGIN_DATA) ?? path.join(os.tmpdir(), "agy-vitals-data");

  const pluginRoot = cliPluginRoot ?? normalizeNonEmpty(env.PLUGIN_ROOT) ?? process.cwd();
  const brainRoot = cliBrainRoot ?? normalizeNonEmpty(env.AGY_VITALS_BRAIN_ROOT);
  const appHtmlOverride = normalizeNonEmpty(env.AGY_VITALS_APP_HTML);

  return {
    dataDir,
    pluginRoot,
    ...(brainRoot !== undefined ? { brainRoot } : {}),
    ...(appHtmlOverride !== undefined ? { appHtmlOverride } : {}),
    env,
  };
}
