import { FallbackNoopProbe } from "./fallback-noop-probe";
import type {
  CreateOsProcessProbeOptions,
  CreateWslGuestProbeOptions,
  IOsProcessProbe,
  IWslGuestProbe,
} from "./types";
import { Win32ProcessProbe } from "./win32-process-probe";
import { NoopWslGuestProbe, WslGuestProbe } from "./wsl-guest-probe";

export { FallbackNoopProbe, type FallbackNoopProbeOptions } from "./fallback-noop-probe";
export type {
  CreateOsProcessProbeOptions,
  CreateWslGuestProbeOptions,
  ExecFileAsyncFn,
  ExecFileOptions,
  IOsProcessProbe,
  IWslGuestProbe,
  PortProbeOptions,
  ProcessProbeOptions,
  Win32ProcessProbeOptions,
  WslExecFileAsyncFn,
  WslExecFileOptions,
  WslGuestProbeOptions,
  WslGuestProcessRecord,
  WslGuestSnapshot,
  WslGuestTaskSample,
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
export {
  decodeWslOutput,
  isValidWslDistroName,
  NoopWslGuestProbe,
  parseWslProcSnapshot,
  WSL_GUEST_PROC_SCRIPT,
  WslGuestProbe,
} from "./wsl-guest-probe";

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

/**
 * Platform factory returning WslGuestProbe on Windows and NoopWslGuestProbe elsewhere.
 */
export function createWslGuestProbe(options: CreateWslGuestProbeOptions = {}): IWslGuestProbe {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return new WslGuestProbe(options);
  }
  return new NoopWslGuestProbe(options.nowFn);
}
