import { McpServer } from "@modelcontextprotocol/server";
import { MCP_SERVER_FULL_NAME, PLUGIN_VERSION } from "../../shared/index";
import type { ServerRuntimeConfig } from "../cli";
import { safeLogStderr } from "../safe-stderr";
import { TelemetryService } from "../telemetry/telemetry-service";
import { registerVitalsTools } from "./register-tools";
import { registerUiResource } from "./resource-provider";

/**
 * Optional dependency overrides for `createVitalsServer` (primarily for isolated tests).
 */
export interface CreateVitalsServerOptions {
  telemetryService?: TelemetryService;
  fetchFn?: typeof fetch;
  enableChokidar?: boolean;
  autoStartTelemetry?: boolean;
}

/**
 * Instantiates and configures the AGY Vitals MCP server with its single-file UI resource,
 * TelemetryService lifecycle hooks, and all 8 MCP tools.
 */
export function createVitalsServer(
  config: ServerRuntimeConfig,
  options: CreateVitalsServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: MCP_SERVER_FULL_NAME,
      version: PLUGIN_VERSION,
    },
    {
      capabilities: {
        resources: {},
        tools: {
          listChanged: true,
        },
      },
    },
  );

  const telemetryService =
    options.telemetryService ??
    new TelemetryService({
      brainRoot: config.brainRoot,
      dataDir: config.dataDir,
      env: config.env,
      fetchFn: options.fetchFn,
      enableChokidar: options.enableChokidar,
    });

  if (options.autoStartTelemetry === true) {
    void telemetryService.start().catch((error: unknown) => {
      safeLogStderr("Telemetry startup warning", String(error));
    });
  }

  registerUiResource(server, config);
  registerVitalsTools(server, config, telemetryService);

  const originalClose = server.close.bind(server);
  server.close = async () => {
    try {
      await telemetryService.close();
    } finally {
      await originalClose();
    }
  };

  return server;
}
