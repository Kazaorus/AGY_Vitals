import {
  buildRedactedEnvRecord,
  type HostContextProbeKeys,
  type HostDiagnosticsReport,
  MCP_SERVER_FULL_NAME,
  PLUGIN_VERSION,
  redactUserPaths,
  type ServerEnvSnapshot,
  type SurfaceType,
  sanitizeReportForExport,
} from "../../shared/index";
import { readHookProbeSnapshot } from "./hook-probe-reader";

/**
 * Parameters for building an aggregated dual-side HostDiagnosticsReport.
 */
export interface BuildHostDiagnosticsOptions {
  surface: SurfaceType;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  hostContextProbe?: HostContextProbeKeys;
}

/**
 * Aggregates redacted MCP server environment state with the latest Hook probe snapshot on disk.
 */
export async function buildHostDiagnosticsReport(
  options: BuildHostDiagnosticsOptions,
): Promise<HostDiagnosticsReport> {
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const envSource = options.env ?? process.env;

  const serverSnapshot: ServerEnvSnapshot = {
    capturedAt: timestamp,
    platform: process.platform,
    nodeVersion: process.version,
    serverName: MCP_SERVER_FULL_NAME,
    pluginVersion: PLUGIN_VERSION,
    pluginDataDir: redactUserPaths(options.dataDir),
    env: buildRedactedEnvRecord(envSource),
  };

  const probeResult = await readHookProbeSnapshot(options.dataDir);

  const report: HostDiagnosticsReport = {
    schemaVersion: 1,
    generatedAt: timestamp,
    surface: options.surface,
    server: serverSnapshot,
    hookProbe: probeResult.probe,
    hookProbeStatus: probeResult.status,
    ...(probeResult.status === "corrupt" ? { hookProbeError: probeResult.error } : {}),
    ...(options.hostContextProbe ? { hostContextProbe: options.hostContextProbe } : {}),
  };

  return sanitizeReportForExport(report);
}
