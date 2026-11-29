import {
  type RescueAuditEntry,
  type RescueKillTreeResult,
  redactLogForCopy,
} from "../../shared/index";
import { RescueAuditLog } from "./rescue-audit-log";
import type { IProcessKiller, ProcessKillContext } from "./types";

export interface FallbackNoopProcessKillerOptions {
  dataDir: string;
  platform: string;
  nowFn?: () => number;
}

/**
 * Graceful non-Windows fallback process killer returning `GUARD_UNSUPPORTED_PLATFORM`
 * while still persisting a redacted audit record.
 */
export class FallbackNoopProcessKiller implements IProcessKiller {
  readonly platform: string;
  readonly supported = false;

  private readonly nowFn: () => number;
  private readonly auditLog: RescueAuditLog;

  constructor(options: FallbackNoopProcessKillerOptions) {
    this.platform = options.platform;
    this.nowFn = options.nowFn ?? Date.now;
    this.auditLog = new RescueAuditLog({ dataDir: options.dataDir });
  }

  async killTree(context: ProcessKillContext): Promise<RescueKillTreeResult> {
    const executedAt = new Date(this.nowFn()).toISOString();
    const { request, task } = context;

    const pidResults = request.targetPids.map((pid) => ({
      pid,
      status: "blocked" as const,
      guardCode: "GUARD_UNSUPPORTED_PLATFORM" as const,
      detail: `Process tree kill is not supported on platform ${this.platform}`,
    }));

    const commandPreview = task?.health?.processTree?.rootCommandLineRedacted ?? task?.commandLine;
    const auditEntry: RescueAuditEntry = {
      schemaVersion: 1,
      ts: executedAt,
      action: "kill_tree",
      conversationId: request.conversationId,
      taskKey: request.taskKey,
      platform: this.platform,
      ...(task?.health?.healthState ? { healthState: task.health.healthState } : {}),
      ...(task?.health?.probeConfidence ? { probeConfidence: task.health.probeConfidence } : {}),
      targetPids: [...request.targetPids],
      status: "blocked",
      guardCode: "GUARD_UNSUPPORTED_PLATFORM",
      pidResults,
      ...(commandPreview ? { commandPreviewRedacted: redactLogForCopy(commandPreview) } : {}),
    };

    const auditLogged = await this.auditLog.append(auditEntry);

    return {
      ok: false,
      status: "blocked",
      taskKey: request.taskKey,
      conversationId: request.conversationId,
      platform: this.platform,
      guardCode: "GUARD_UNSUPPORTED_PLATFORM",
      summary: `Process tree termination is currently supported on Windows only (platform=${this.platform}).`,
      pidResults,
      auditLogged,
      executedAt,
    };
  }
}
