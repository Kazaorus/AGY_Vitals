import fs from "node:fs/promises";
import path from "node:path";
import {
  AUTO_ESCALATE_COUNTDOWN_SECONDS,
  buildWakeupPrompt,
  computeEscalationIncidentFingerprint,
  DEFAULT_UI_PREFS,
  ESCALATE_STATE_FILENAME,
  type EscalationCandidate,
  type EscalationSeverityLevel,
  type EscalationSnapshotState,
  getEffectiveHealthState,
  getEscalationGraceMs,
  getEscalationSeverityLevel,
  getTaskCompositeId,
  isTaskAutoEscalateEligible,
  type RecordEscalationRequest,
  type RecordEscalationResult,
  type ResetEscalationResult,
  type SessionEscalationSummary,
  type TelemetrySession,
  type TelemetrySnapshot,
  type UiPrefs,
} from "../../shared/index";
import { type RenameFn, type SleepFn, writeJsonAtomic } from "../bridge/atomic-fs";

const MAX_PERSISTED_TASKS = 250;
const MAX_PERSISTED_SESSIONS = 100;

interface PersistedTaskEscalationRecord {
  rootSessionId: string;
  firstEligibleAtMs?: number;
  lastSentAtMs?: number;
  lastSentFingerprint?: string;
  lastSentSeverity?: EscalationSeverityLevel;
  suppressedFingerprint?: string;
  suppressedSeverity?: EscalationSeverityLevel;
  updatedAtMs: number;
}

interface PersistedSessionEscalationRecord {
  escalationCount: number;
  lastEscalatedAtMs?: number;
  updatedAtMs: number;
}

interface PersistedEscalationState {
  schemaVersion: 1;
  updatedAt: string;
  tasks: Record<string, PersistedTaskEscalationRecord>;
  sessions: Record<string, PersistedSessionEscalationRecord>;
}

export interface EscalationManagerOptions {
  dataDir: string;
  nowFn?: () => number;
  renameFn?: RenameFn;
  sleepFn?: SleepFn;
}

function createEmptyState(nowIso: string): PersistedEscalationState {
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    tasks: {},
    sessions: {},
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedState(raw: unknown, nowIso: string): PersistedEscalationState {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1) {
    return createEmptyState(nowIso);
  }
  const tasks: Record<string, PersistedTaskEscalationRecord> = {};
  if (isPlainRecord(raw.tasks)) {
    for (const [key, val] of Object.entries(raw.tasks)) {
      if (!isPlainRecord(val) || typeof val.rootSessionId !== "string") {
        continue;
      }
      const rec: PersistedTaskEscalationRecord = {
        rootSessionId: val.rootSessionId,
        updatedAtMs:
          typeof val.updatedAtMs === "number" && Number.isFinite(val.updatedAtMs)
            ? val.updatedAtMs
            : 0,
      };
      if (typeof val.firstEligibleAtMs === "number" && Number.isFinite(val.firstEligibleAtMs)) {
        rec.firstEligibleAtMs = val.firstEligibleAtMs;
      }
      if (typeof val.lastSentAtMs === "number" && Number.isFinite(val.lastSentAtMs)) {
        rec.lastSentAtMs = val.lastSentAtMs;
      }
      if (typeof val.lastSentFingerprint === "string") {
        rec.lastSentFingerprint = val.lastSentFingerprint;
      }
      if (val.lastSentSeverity === 1 || val.lastSentSeverity === 2 || val.lastSentSeverity === 3) {
        rec.lastSentSeverity = val.lastSentSeverity;
      }
      if (typeof val.suppressedFingerprint === "string") {
        rec.suppressedFingerprint = val.suppressedFingerprint;
      }
      if (
        val.suppressedSeverity === 1 ||
        val.suppressedSeverity === 2 ||
        val.suppressedSeverity === 3
      ) {
        rec.suppressedSeverity = val.suppressedSeverity;
      }
      tasks[key] = rec;
    }
  }

  const sessions: Record<string, PersistedSessionEscalationRecord> = {};
  if (isPlainRecord(raw.sessions)) {
    for (const [key, val] of Object.entries(raw.sessions)) {
      if (!isPlainRecord(val)) {
        continue;
      }
      const count =
        typeof val.escalationCount === "number" &&
        Number.isInteger(val.escalationCount) &&
        val.escalationCount >= 0
          ? val.escalationCount
          : 0;
      const rec: PersistedSessionEscalationRecord = {
        escalationCount: count,
        updatedAtMs:
          typeof val.updatedAtMs === "number" && Number.isFinite(val.updatedAtMs)
            ? val.updatedAtMs
            : 0,
      };
      if (typeof val.lastEscalatedAtMs === "number" && Number.isFinite(val.lastEscalatedAtMs)) {
        rec.lastEscalatedAtMs = val.lastEscalatedAtMs;
      }
      sessions[key] = rec;
    }
  }

  return {
    schemaVersion: 1,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
    tasks,
    sessions,
  };
}

function pruneMapByUpdatedAt<T extends { updatedAtMs: number }>(
  map: Record<string, T>,
  maxEntries: number,
): void {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) {
    return;
  }
  entries.sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
  const toDelete = entries.length - maxEntries;
  for (let i = 0; i < toDelete; i += 1) {
    delete map[entries[i][0]];
  }
}

function buildRootSessionResolver(sessions: readonly TelemetrySession[]): {
  resolveRootSessionId: (conversationId: string, parentHint?: string) => string;
  sessionById: Map<string, TelemetrySession>;
} {
  const sessionById = new Map<string, TelemetrySession>();
  const parentById = new Map<string, string>();
  const explicitRootById = new Map<string, string>();

  for (const session of sessions) {
    sessionById.set(session.conversationId, session);
    if (session.parentConversationId && session.parentConversationId !== session.conversationId) {
      parentById.set(session.conversationId, session.parentConversationId);
    }
    if (session.rootConversationId && session.rootConversationId !== session.conversationId) {
      explicitRootById.set(session.conversationId, session.rootConversationId);
    }
    for (const sub of session.subagents) {
      if (sub.conversationId && sub.conversationId !== session.conversationId) {
        if (!parentById.has(sub.conversationId)) {
          parentById.set(sub.conversationId, session.conversationId);
        }
      }
    }
  }

  const resolveRootSessionId = (conversationId: string, parentHint?: string): string => {
    const explicitRoot = explicitRootById.get(conversationId);
    let curr = explicitRoot ?? conversationId;
    const seen = new Set<string>([conversationId]);
    if (parentHint && !parentById.has(conversationId) && parentHint !== conversationId) {
      curr = parentHint;
    }
    while (parentById.has(curr) && !seen.has(curr)) {
      seen.add(curr);
      const next = parentById.get(curr);
      if (!next) {
        break;
      }
      curr = next;
    }
    return curr;
  };

  return { resolveRootSessionId, sessionById };
}

function buildSessionSummary(
  rootSessionId: string,
  record: PersistedSessionEscalationRecord | undefined,
  maxPerSession: number,
  sessionCooldownMs: number,
  nowMs: number,
): SessionEscalationSummary {
  const escalationCount = record?.escalationCount ?? 0;
  const circuitBreakerTripped = maxPerSession > 0 && escalationCount >= maxPerSession;
  let cooldownRemainingMs: number | undefined;
  if (sessionCooldownMs > 0 && record?.lastEscalatedAtMs !== undefined) {
    const remaining = sessionCooldownMs - (nowMs - record.lastEscalatedAtMs);
    if (remaining > 0) {
      cooldownRemainingMs = Math.ceil(remaining);
    }
  }

  return {
    rootSessionId,
    escalationCount,
    maxPerSession,
    circuitBreakerTripped,
    ...(record?.lastEscalatedAtMs !== undefined
      ? { lastEscalatedAt: new Date(record.lastEscalatedAtMs).toISOString() }
      : {}),
    ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs } : {}),
  };
}

/**
 * Server-side persistent Auto-Escalate arbiter (`RESC-06`, D-13..D-16).
 * Persists `${PLUGIN_DATA}/escalate-state.json` atomically and enforces:
 * - D-14 whitelist (strictly excluding `NEEDS_APPROVAL`, `ACTIVE`, `SILENT_COMPUTING`, low/none deadlocks)
 * - D-15 grace periods (`30s` deadlock/zombie, `20s` silent terminal wakeup)
 * - D-16 configurable task/session cooldowns and per-session circuit breaker (including `0` = no cooldown / unlimited)
 * - Incident fingerprint deduplication preventing 2.5s poll loops from re-firing identical incidents
 */
export class EscalationManager {
  private readonly statePath: string;
  private readonly nowFn: () => number;
  private readonly renameFn?: RenameFn;
  private readonly sleepFn?: SleepFn;
  private stateCache: PersistedEscalationState | null = null;
  private opChain: Promise<unknown> = Promise.resolve();

  constructor(options: EscalationManagerOptions) {
    this.statePath = path.join(options.dataDir, ESCALATE_STATE_FILENAME);
    this.nowFn = options.nowFn ?? Date.now;
    this.renameFn = options.renameFn;
    this.sleepFn = options.sleepFn;
  }

  getStatePath(): string {
    return this.statePath;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.opChain.then(fn);
    this.opChain = task.catch(() => undefined);
    return task;
  }

  private async loadState(nowIso: string): Promise<PersistedEscalationState> {
    if (this.stateCache !== null) {
      return this.stateCache;
    }
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      this.stateCache = parsePersistedState(parsed, nowIso);
    } catch {
      this.stateCache = createEmptyState(nowIso);
    }
    return this.stateCache;
  }

  private async saveState(state: PersistedEscalationState, nowIso: string): Promise<void> {
    state.updatedAt = nowIso;
    pruneMapByUpdatedAt(state.tasks, MAX_PERSISTED_TASKS);
    pruneMapByUpdatedAt(state.sessions, MAX_PERSISTED_SESSIONS);
    await writeJsonAtomic(this.statePath, state, {
      renameFn: this.renameFn,
      sleepFn: this.sleepFn,
    });
  }

  /**
   * Evaluates a diagnosed telemetry snapshot against persisted escalation state and UiPrefs,
   * returning ready escalation candidates and per-root-session circuit breaker summaries.
   */
  evaluateSnapshot(
    snapshot: TelemetrySnapshot,
    prefs: UiPrefs,
    nowMsOverride?: number,
  ): Promise<EscalationSnapshotState> {
    return this.enqueue(async () => {
      const nowMs = nowMsOverride ?? this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const state = await this.loadState(nowIso);

      const taskCooldownMs =
        prefs.autoEscalateTaskCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateTaskCooldownMs;
      const sessionCooldownMs =
        prefs.autoEscalateSessionCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateSessionCooldownMs;
      const maxPerSession =
        prefs.autoEscalateMaxPerSession ?? DEFAULT_UI_PREFS.autoEscalateMaxPerSession;

      const { resolveRootSessionId, sessionById } = buildRootSessionResolver(snapshot.sessions);
      const observedRootSessionIds = new Set<string>(Object.keys(state.sessions));
      for (const session of snapshot.sessions) {
        observedRootSessionIds.add(
          resolveRootSessionId(session.conversationId, session.parentConversationId),
        );
      }

      const readyCandidates: EscalationCandidate[] = [];
      let dirty = false;

      if (prefs.autoEscalateEnabled) {
        for (const task of snapshot.tasks) {
          const taskId = getTaskCompositeId(task);
          const rootSessionId = resolveRootSessionId(
            task.conversationId,
            task.parentConversationId,
          );
          observedRootSessionIds.add(rootSessionId);

          if (!isTaskAutoEscalateEligible(task)) {
            const existing = state.tasks[taskId];
            if (existing?.firstEligibleAtMs !== undefined) {
              delete existing.firstEligibleAtMs;
              existing.updatedAtMs = nowMs;
              dirty = true;
            }
            continue;
          }

          let taskRec = state.tasks[taskId];
          if (!taskRec) {
            taskRec = {
              rootSessionId,
              firstEligibleAtMs: nowMs,
              updatedAtMs: nowMs,
            };
            state.tasks[taskId] = taskRec;
            dirty = true;
          } else {
            if (taskRec.rootSessionId !== rootSessionId) {
              taskRec.rootSessionId = rootSessionId;
              dirty = true;
            }
            if (taskRec.firstEligibleAtMs === undefined) {
              taskRec.firstEligibleAtMs = nowMs;
              taskRec.updatedAtMs = nowMs;
              dirty = true;
            }
          }

          const graceMs = getEscalationGraceMs(task);
          const elapsedGraceMs = nowMs - (taskRec.firstEligibleAtMs ?? nowMs);
          if (elapsedGraceMs < graceMs) {
            continue;
          }

          const fingerprint = computeEscalationIncidentFingerprint(task);
          const severityLevel = getEscalationSeverityLevel(task);

          // User explicitly cancelled this incident fingerprint; do not re-offer until incident changes.
          if (taskRec.suppressedFingerprint === fingerprint) {
            continue;
          }

          // Same-incident dedup (essential even when taskCooldownMs === 0 / maxPerSession === 0).
          if (taskRec.lastSentFingerprint === fingerprint) {
            continue;
          }

          // Per-task cooldown check (broken only if severity strictly worsened).
          if (
            taskCooldownMs > 0 &&
            taskRec.lastSentAtMs !== undefined &&
            nowMs - taskRec.lastSentAtMs < taskCooldownMs
          ) {
            const prevSeverity = taskRec.lastSentSeverity ?? 0;
            if (severityLevel <= prevSeverity) {
              continue;
            }
          }

          const sessionRec = state.sessions[rootSessionId];

          // Per-session circuit breaker cap check.
          if (maxPerSession > 0 && (sessionRec?.escalationCount ?? 0) >= maxPerSession) {
            continue;
          }

          // Per-session global cooldown check.
          if (
            sessionCooldownMs > 0 &&
            sessionRec?.lastEscalatedAtMs !== undefined &&
            nowMs - sessionRec.lastEscalatedAtMs < sessionCooldownMs
          ) {
            continue;
          }

          const taskSession = sessionById.get(task.conversationId);
          const healthState = getEffectiveHealthState(task);
          const ports = [
            ...new Set((task.health?.listeningPorts ?? []).map((port) => port.localPort)),
          ];

          readyCandidates.push({
            taskId,
            taskKey: task.taskKey,
            conversationId: task.conversationId,
            rootSessionId,
            title: task.title,
            healthState,
            ...(task.health?.rootCause ? { rootCause: task.health.rootCause } : {}),
            ...(task.health?.wakeupReason ? { wakeupReason: task.health.wakeupReason } : {}),
            probeConfidence: task.health?.probeConfidence ?? "none",
            severityLevel,
            incidentFingerprint: fingerprint,
            firstEligibleAt: new Date(taskRec.firstEligibleAtMs ?? nowMs).toISOString(),
            graceMs,
            quietDurationMs: task.quietDurationMs,
            listeningPorts: ports,
            suggestedPrompt: buildWakeupPrompt(task, taskSession),
          });
        }
      }

      if (dirty) {
        await this.saveState(state, nowIso);
      }

      readyCandidates.sort((a, b) => {
        if (b.severityLevel !== a.severityLevel) {
          return b.severityLevel - a.severityLevel;
        }
        if (b.quietDurationMs !== a.quietDurationMs) {
          return b.quietDurationMs - a.quietDurationMs;
        }
        return a.taskId.localeCompare(b.taskId);
      });

      const sessions: Record<string, SessionEscalationSummary> = {};
      for (const rootSessionId of observedRootSessionIds) {
        sessions[rootSessionId] = buildSessionSummary(
          rootSessionId,
          state.sessions[rootSessionId],
          maxPerSession,
          sessionCooldownMs,
          nowMs,
        );
      }

      return {
        enabled: prefs.autoEscalateEnabled,
        countdownSeconds: AUTO_ESCALATE_COUNTDOWN_SECONDS,
        taskCooldownMs,
        sessionCooldownMs,
        maxPerSession,
        readyCandidates,
        sessions,
      };
    });
  }

  /**
   * Persists an escalation outcome (`"sent"` increments session cap and cooldown timestamps;
   * `"cancelled"` suppresses the incident fingerprint without burning the session cap).
   */
  recordEscalation(
    request: RecordEscalationRequest,
    prefs: UiPrefs,
    nowMsOverride?: number,
  ): Promise<RecordEscalationResult> {
    return this.enqueue(async () => {
      const nowMs = nowMsOverride ?? this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const state = await this.loadState(nowIso);

      const taskId = `${request.conversationId}::${request.taskKey}`;
      const existingTask = state.tasks[taskId];
      const rootSessionId =
        request.rootSessionId?.trim() || existingTask?.rootSessionId || request.conversationId;
      const severityLevel: EscalationSeverityLevel = request.severityLevel ?? 1;

      const taskRec: PersistedTaskEscalationRecord = existingTask ?? {
        rootSessionId,
        updatedAtMs: nowMs,
      };
      taskRec.rootSessionId = rootSessionId;
      taskRec.updatedAtMs = nowMs;

      let sessionRec = state.sessions[rootSessionId];
      if (!sessionRec) {
        sessionRec = {
          escalationCount: 0,
          updatedAtMs: nowMs,
        };
        state.sessions[rootSessionId] = sessionRec;
      }

      if (request.outcome === "sent") {
        sessionRec.escalationCount += 1;
        sessionRec.lastEscalatedAtMs = nowMs;
        sessionRec.updatedAtMs = nowMs;

        taskRec.lastSentAtMs = nowMs;
        taskRec.lastSentFingerprint = request.incidentFingerprint;
        taskRec.lastSentSeverity = severityLevel;
        delete taskRec.suppressedFingerprint;
        delete taskRec.suppressedSeverity;
      } else {
        taskRec.suppressedFingerprint = request.incidentFingerprint;
        taskRec.suppressedSeverity = severityLevel;
      }

      state.tasks[taskId] = taskRec;
      await this.saveState(state, nowIso);

      const sessionCooldownMs =
        prefs.autoEscalateSessionCooldownMs ?? DEFAULT_UI_PREFS.autoEscalateSessionCooldownMs;
      const maxPerSession =
        prefs.autoEscalateMaxPerSession ?? DEFAULT_UI_PREFS.autoEscalateMaxPerSession;

      return {
        ok: true,
        outcome: request.outcome,
        rootSessionId,
        taskId,
        sessionSummary: buildSessionSummary(
          rootSessionId,
          sessionRec,
          maxPerSession,
          sessionCooldownMs,
          nowMs,
        ),
        recordedAt: nowIso,
      };
    });
  }

  /**
   * Resets circuit breaker counts, cooldowns, and suppressions for one root session
   * or all persisted sessions when `conversationId` is omitted.
   */
  resetEscalation(conversationId?: string, nowMsOverride?: number): Promise<ResetEscalationResult> {
    return this.enqueue(async () => {
      const nowMs = nowMsOverride ?? this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const state = await this.loadState(nowIso);

      const target = conversationId?.trim() || undefined;
      const clearedSessions: string[] = [];

      if (target) {
        const hadSession = target in state.sessions;
        delete state.sessions[target];
        let hadTask = false;
        for (const [taskId, taskRec] of Object.entries(state.tasks)) {
          if (taskRec.rootSessionId === target || taskId.startsWith(`${target}::`)) {
            delete state.tasks[taskId];
            hadTask = true;
          }
        }
        if (hadSession || hadTask) {
          clearedSessions.push(target);
        }
      } else {
        const allRoots = new Set<string>(Object.keys(state.sessions));
        for (const taskRec of Object.values(state.tasks)) {
          allRoots.add(taskRec.rootSessionId);
        }
        clearedSessions.push(...allRoots);
        state.sessions = {};
        state.tasks = {};
      }

      await this.saveState(state, nowIso);

      return {
        ok: true,
        clearedSessions,
        resetAt: nowIso,
      };
    });
  }
}
