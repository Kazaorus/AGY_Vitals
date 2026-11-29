import type { ListeningPortInfo, OsProcessSnapshot } from "../../shared/index";
import type { IOsProcessProbe, PortProbeOptions, ProcessProbeOptions } from "./types";

/**
 * Options for FallbackNoopProbe.
 */
export interface FallbackNoopProbeOptions {
  nowFn?: () => number;
}

/**
 * Transparent no-op OS probe for non-Windows platforms.
 * Never spawns subprocesses and never throws; reports supported=false.
 */
export class FallbackNoopProbe implements IOsProcessProbe {
  readonly mode = "noop_fallback" as const;
  readonly supported = false;
  private readonly nowFn: () => number;

  constructor(options: FallbackNoopProbeOptions = {}) {
    this.nowFn = options.nowFn ?? Date.now;
  }

  async listProcesses(_options?: ProcessProbeOptions): Promise<OsProcessSnapshot> {
    const nowMs = this.nowFn();
    return {
      mode: this.mode,
      supported: this.supported,
      capturedAt: new Date(nowMs).toISOString(),
      capturedAtMs: nowMs,
      fromCache: false,
      processes: [],
    };
  }

  async listListeningPorts(
    _pids: readonly number[],
    _options?: PortProbeOptions,
  ): Promise<ListeningPortInfo[]> {
    return [];
  }
}
