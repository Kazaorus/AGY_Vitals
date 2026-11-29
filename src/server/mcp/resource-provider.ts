import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  APP_RESOURCE_MIME,
  APP_RESOURCE_URI,
  MAX_HTML_BYTES,
  PLUGIN_DISPLAY_NAME,
  redactUserPaths,
} from "../../shared/index";
import type { ServerRuntimeConfig } from "../cli";

function isExistingFile(filePath: string): boolean {
  try {
    return fsSync.existsSync(filePath) && fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the single-file MCP App HTML path in priority order:
 * `AGY_VITALS_APP_HTML` override -> `${pluginRoot}/dist/ui/app.html` -> `${pluginRoot}/dist/ui/index.html`.
 */
export function resolveAppHtmlPath(
  config: Pick<ServerRuntimeConfig, "pluginRoot" | "appHtmlOverride">,
): string {
  const candidates: string[] = [];
  if (config.appHtmlOverride && config.appHtmlOverride.trim().length > 0) {
    candidates.push(config.appHtmlOverride.trim());
  }
  candidates.push(
    path.join(config.pluginRoot, "dist", "ui", "app.html"),
    path.join(config.pluginRoot, "dist", "ui", "index.html"),
  );

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }

  const redactedCandidates = candidates.map((candidate) => redactUserPaths(candidate)).join(", ");
  throw new Error(`MCP App HTML bundle not found. Checked: ${redactedCandidates}`);
}

/**
 * Reads the single-file MCP App HTML bundle and enforces non-empty and <= 10 MiB constraints.
 */
export async function readAppHtml(htmlPath: string): Promise<string> {
  const contentBuffer = await fsPromises.readFile(htmlPath);
  if (contentBuffer.byteLength === 0) {
    throw new Error(`MCP App HTML bundle is empty: ${redactUserPaths(htmlPath)}`);
  }
  if (contentBuffer.byteLength > MAX_HTML_BYTES) {
    throw new Error(
      `MCP App HTML bundle (${contentBuffer.byteLength} bytes) exceeds ${MAX_HTML_BYTES} byte limit: ${redactUserPaths(htmlPath)}`,
    );
  }
  return contentBuffer.toString("utf8");
}

/**
 * Registers the `ui://agy-vitals/app.html` single-file resource on the MCP server.
 */
export function registerUiResource(server: McpServer, config: ServerRuntimeConfig): void {
  registerAppResource(
    server,
    PLUGIN_DISPLAY_NAME,
    APP_RESOURCE_URI,
    {
      title: PLUGIN_DISPLAY_NAME,
      description: "AGY Vitals self-contained single-file MCP App UI",
      mimeType: APP_RESOURCE_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = resolveAppHtmlPath(config);
      const html = await readAppHtml(htmlPath);
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_RESOURCE_MIME,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );
}
