import { FallbackNoopProbe } from "./fallback-noop-probe";
import type { CreateOsProcessProbeOptions, IOsProcessProbe } from "./types";
import { Win32ProcessProbe } from "./win32-process-probe";

export { FallbackNoopProbe, type FallbackNoopProbeOptions } from "./fallback-noop-probe";
export type {
  CreateOsProcessProbeOptions,
  ExecFileAsyncFn,
  ExecFileOptions,
  IOsProcessProbe,
  PortProbeOptions,
  ProcessProbeOptions,
  Win32ProcessProbeOptions,
} from "./types";
export {
  buildWin32NetTcpListenScript,
  parseUint64BigInt,
  parseWin32CimProcessesJson,
  parseWin32CreationDateMs,
  parseWin32NetTcpJson,
  WIN32_CIM_PROCESS_SCRIPT,
  Win32ProcessProbe,
} from "./win32-process-probe";

/**
 * Platform factory returning Win32ProcessProbe on Windows and FallbackNoopProbe elsewhere.
 */
export function createOsProcessProbe(options: CreateOsProcessProbeOptions = {}): IOsProcessProbe {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return new Win32ProcessProbe(options);
  }
  return new FallbackNoopProbe({ nowFn: options.nowFn });
}
