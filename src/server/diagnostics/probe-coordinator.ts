import {
  type BridgeEvent,
  getTaskCompositeId,
  type HealthUnreadAlert,
  type ListeningPortInfo,
  type ProcessMatchResult,
  redactLogForCopy,
  type TaskHealthDiagnostics,
  type TelemetrySession,
  type TelemetrySnapshot,
  type TelemetryTask,
  type UiPrefs,
} from "../../shared/index";
import type { IOsProcessProbe } from "../probe/index";
import { safeLogStderr } from "../safe-stderr";
import {
  buildHealthUnreadAlerts,
  type HealthEvaluationContext,
  HealthStateMachine,
  hasLatestHookApprovalPending,
  summarizeHealthCounts,
} from "./health-state-machine";
import { matchTasksToProcesses, type ProcessMatchTaskInput } from "./process-matcher";

/**
 * Configuration options for `OsProbeCoordinator`.
 */
export interface OsProbeCoordinatorOptions {
  osProbe: IOsProcessProbe;
  selfPid?: number;
  nowFn?: () => number;
}

/**
 * Input payload for `OsProbeCoordinator.diagnoseSnapshot`.
 */
export interface DiagnoseSnapshotInput {
  snapshot: TelemetrySnapshot;
  hookEvents: readonly BridgeEvent[];
  uiPrefs: UiPrefs;
  nowMs?: number;
  logTailHintByTaskId?: ReadonlyMap<string, string>;
}

/**
 * Output payload produced by `OsProbeCoordinator.diagnoseSnapshot`.
 */
export interface DiagnoseSnapshotOutput {
  snapshot: TelemetrySnapshot;
  unreadAlerts: HealthUnreadAlert[];
}

function isSilentShellCandidate(
  task: TelemetryTask,
  silenceThresholdMs: number,
  hookEvents: readonly BridgeEvent[],
): boolean {
  if (task.status === "completed" || task.status === "failed") {
    return false;
  }
  if (task.isApprovalPending === true || hasLatestHookApprovalPending(task, hookEvents)) {
    return false;
  }
  if (task.taskKind === "schedule") {
    return false;
  }
  if (task.status === "running" && task.recentBytesPerSec > 0) {
    return false;
  }
  return task.quietDurationMs >= silenceThresholdMs;
}

function collectTaskTreePids(health: TaskHealthDiagnostics): Set<number> {
  const pids = new Set<number>();
  const tree = health.processTree;
  if (!tree) {
    return pids;
  }
  if (typeof tree.rootPid === "number" && Number.isInteger(tree.rootPid) && tree.rootPid > 0) {
    pids.add(tree.rootPid);
  }
  for (const pid of tree.descendantPids) {
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  for (const pid of tree.orphanPids) {
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return pids;
}

/**
 * Coordinates on-demand batch OS process probing (`IOsProcessProbe`), 3D process attribution
 * (`matchTasksToProcesses`), debounced 6-state health convergence (`HealthStateMachine`),
 * and tier-2 listening port probing (`listListeningPorts`) with zero steady-state polling.
 */
export class OsProbeCoordinator {
  private readonly osProbe: IOsProcessProbe;
  private readonly selfPid: number;
  private readonly nowFn: () => number;
  private readonly stateMachine = new HealthStateMachine();

  constructor(options: OsProbeCoordinatorOptions) {
    this.osProbe = options.osProbe;
    this.selfPid = options.selfPid ?? process.pid;
    this.nowFn = options.nowFn ?? Date.now;
  }

  /**
   * Evaluates all tasks in `input.snapshot`, invoking OS process and listening-port probes
   * strictly on demand and synchronizing `TaskHealthDiagnostics` across `tasks` and `sessions`.
   */
  async diagnoseSnapshot(input: DiagnoseSnapshotInput): Promise<DiagnoseSnapshotOutput> {
    const nowMs = input.nowMs ?? this.nowFn();
    const { snapshot, hookEvents, uiPrefs } = input;

    const activeTaskIds = new Set<string>(snapshot.tasks.map((task) => getTaskCompositeId(task)));
    this.stateMachine.evictStaleTasks(activeTaskIds);

    const workspaceByConv = new Map<string, string>();
    for (const session of snapshot.sessions) {
      if (session.workspaceName) {
        workspaceByConv.set(session.conversationId, session.workspaceName);
      }
    }

    const silentCandidates = snapshot.tasks.filter((task) =>
      isSilentShellCandidate(task, uiPrefs.silenceThresholdMs, hookEvents),
    );

    let matchesByTaskId = new Map<string, ProcessMatchResult>();
    let probeExecuted = false;
    let snapshotCapturedAtMs: number | undefined;

    if (silentCandidates.length > 0 && this.osProbe.supported) {
      const procSnapshot = await this.osProbe.listProcesses();
      if (!procSnapshot.error) {
        probeExecuted = true;
        snapshotCapturedAtMs = procSnapshot.capturedAtMs;
        const prevRootPids = this.stateMachine.getPreviousRootPids();
        const matchInputs: ProcessMatchTaskInput[] = silentCandidates.map((task) => {
          const taskCompositeId = getTaskCompositeId(task);
          return {
            taskCompositeId,
            conversationId: task.conversationId,
            taskStepIndex: task.taskStepIndex,
            title: task.title,
            commandLine: task.commandLine,
            startedAt: task.startedAt,
            workspaceName: workspaceByConv.get(task.conversationId),
            hookToolCallId: task.hookToolCallId,
            previousRootPid: prevRootPids.get(taskCompositeId),
          };
        });

        matchesByTaskId = matchTasksToProcesses(matchInputs, procSnapshot.processes, {
          selfPid: this.selfPid,
          hookEvents,
        });
      }
    }

    const evalCtx: HealthEvaluationContext = {
      nowMs,
      silenceThresholdMs: uiPrefs.silenceThresholdMs,
      deadlockConfirmMs: uiPrefs.deadlockConfirmMs,
      probeMode: this.osProbe.mode,
      probeExecuted,
      ...(snapshotCapturedAtMs !== undefined ? { snapshotCapturedAtMs } : {}),
      hookEvents,
      ...(input.logTailHintByTaskId ? { logTailHintByTaskId: input.logTailHintByTaskId } : {}),
    };

    const evaluatedTasks: TelemetryTask[] = [];
    const taskPidsForPortProbe = new Map<string, Set<number>>();
    const combinedPortProbePids = new Set<number>();

    for (const task of snapshot.tasks) {
      const compositeId = getTaskCompositeId(task);
      const rawHealth = this.stateMachine.evaluateTask(
        task,
        matchesByTaskId.get(compositeId),
        evalCtx,
      );
      const health: TaskHealthDiagnostics = {
        ...rawHealth,
        ...(rawHealth.summary !== undefined
          ? { summary: redactLogForCopy(rawHealth.summary) }
          : {}),
      };

      if (health.healthState === "SUSPECTED_DEADLOCK" || health.healthState === "ZOMBIE_STALE") {
        const pidSet = collectTaskTreePids(health);
        if (pidSet.size > 0) {
          taskPidsForPortProbe.set(compositeId, pidSet);
          for (const pid of pidSet) {
            combinedPortProbePids.add(pid);
          }
        }
      }

      evaluatedTasks.push({
        ...task,
        health,
      });
    }

    if (combinedPortProbePids.size > 0 && this.osProbe.supported) {
      let ports: ListeningPortInfo[] = [];
      try {
        ports = await this.osProbe.listListeningPorts(Array.from(combinedPortProbePids));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        safeLogStderr("OsProbeCoordinator port probe fail-open warning", message);
        ports = [];
      }

      if (ports.length > 0) {
        for (const task of evaluatedTasks) {
          const compositeId = getTaskCompositeId(task);
          const pidSet = taskPidsForPortProbe.get(compositeId);
          if (!pidSet || !task.health) {
            continue;
          }
          const matchedPorts = ports.filter((port) => pidSet.has(port.owningProcess));
          if (matchedPorts.length > 0) {
            task.health = {
              ...task.health,
              listeningPorts: matchedPorts,
            };
          }
        }
      }
    }

    const updatedByCompositeId = new Map<string, TelemetryTask>();
    for (const task of evaluatedTasks) {
      updatedByCompositeId.set(getTaskCompositeId(task), task);
    }

    const updatedSessions: TelemetrySession[] = snapshot.sessions.map((session) => ({
      ...session,
      tasks: session.tasks.map((task) => {
        const updated = updatedByCompositeId.get(getTaskCompositeId(task));
        return updated ?? task;
      }),
    }));

    const { healthCounts, wakeupNeededCount } = summarizeHealthCounts(evaluatedTasks);
    const unreadAlerts = buildHealthUnreadAlerts(evaluatedTasks).map((alert) => ({
      ...alert,
      summary: redactLogForCopy(alert.summary),
    }));

    const updatedSnapshot: TelemetrySnapshot = {
      ...snapshot,
      summary: {
        ...snapshot.summary,
        healthCounts,
        wakeupNeededCount,
        probeMode: this.osProbe.mode,
      },
      sessions: updatedSessions,
      tasks: evaluatedTasks,
    };

    return {
      snapshot: updatedSnapshot,
      unreadAlerts,
    };
  }
}
