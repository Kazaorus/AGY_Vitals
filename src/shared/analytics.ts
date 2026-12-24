import {
  inferGovernanceRuleIds,
  normalizeCommandFingerprint,
  redactAnalyticsCommandText,
} from "./command-fingerprint";
import { ANALYTICS_TOP_LIMIT_DEFAULT } from "./constants";
import type {
  AnalyticsKpiSummary,
  AnalyticsQueryResult,
  AnalyticsScope,
  AnalyticsTimeWindow,
  GovernanceBlockHistoryRecord,
  HangPatternProfileEntry,
  HealthRootCause,
  HealthState,
  HistoryLedgerEntry,
  RootCauseDistributionItem,
  TaskHistoryRecord,
} from "./types";

export interface AggregateAnalyticsOptions {
  timeWindow?: AnalyticsTimeWindow;
  scope?: AnalyticsScope;
  conversationId?: string;
  conversationIds?: readonly string[] | ReadonlySet<string>;
  clearedAt?: string;
  nowMs?: number;
  generatedAt?: string;
  topLimit?: number;
}

const MS_PER_DAY = 86_400_000;

const PEAK_HEALTH_SEVERITY_RANK: Record<HealthState, number> = {
  DONE: 0,
  ACTIVE: 1,
  SILENT_COMPUTING: 2,
  FAILED: 3,
  NEEDS_APPROVAL: 4,
  ZOMBIE_STALE: 5,
  SUSPECTED_DEADLOCK: 6,
};

/**
 * Returns the monotonic severity rank of a HealthState for peak lifecycle tracking.
 */
export function getPeakHealthSeverityRank(state: HealthState): number {
  return PEAK_HEALTH_SEVERITY_RANK[state] ?? 0;
}

/**
 * Monotonically merges an incoming HealthState against the current peak state.
 */
export function mergePeakHealthState(current: HealthState, incoming: HealthState): HealthState {
  return getPeakHealthSeverityRank(incoming) > getPeakHealthSeverityRank(current)
    ? incoming
    : current;
}

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) {
    return undefined;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function resolveWindowStartMs(timeWindow: AnalyticsTimeWindow, nowMs: number): number {
  if (timeWindow === "7d") {
    return nowMs - 7 * MS_PER_DAY;
  }
  if (timeWindow === "30d") {
    return nowMs - 30 * MS_PER_DAY;
  }
  return Number.NEGATIVE_INFINITY;
}

function buildAllowedConversationSet(options?: AggregateAnalyticsOptions): Set<string> {
  const allowed = new Set<string>();
  if (options?.conversationId && options.conversationId.trim().length > 0) {
    allowed.add(options.conversationId.trim());
  }
  if (options?.conversationIds) {
    for (const id of options.conversationIds) {
      if (typeof id === "string" && id.trim().length > 0) {
        allowed.add(id.trim());
      }
    }
  }
  return allowed;
}

function formatDurationCompact(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs === 0 ? `${mins}m` : `${mins}m${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins === 0 ? `${hours}h` : `${hours}h${remMins}m`;
}

function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) {
    return "N/A";
  }
  return `${(ratio * 100).toFixed(1)}%`;
}

function isDirtyExecutable(executable: string): boolean {
  return (
    executable.includes(";") ||
    /\s/.test(executable) ||
    executable.toLowerCase().includes("<truncated")
  );
}

function resolveNormalizedIdentity(entry: {
  fingerprint: string;
  executable: string;
  sampleCommandRedacted: string;
}): { fingerprint: string; executable: string; sampleCommandRedacted: string } {
  const existingSample = redactAnalyticsCommandText(entry.sampleCommandRedacted ?? "").trim();
  const existingFingerprint = entry.fingerprint.trim();
  const existingExecutable = entry.executable.trim();
  const dirtyExecutable = existingExecutable.length > 0 && isDirtyExecutable(existingExecutable);

  if (existingFingerprint.length > 0 && existingExecutable.length > 0 && !dirtyExecutable) {
    return {
      fingerprint: redactAnalyticsCommandText(existingFingerprint),
      executable: existingExecutable,
      sampleCommandRedacted: existingSample,
    };
  }

  const normalized = normalizeCommandFingerprint(existingSample);
  return {
    fingerprint:
      existingFingerprint.length > 0 && !dirtyExecutable
        ? redactAnalyticsCommandText(existingFingerprint)
        : normalized.fingerprint,
    executable:
      existingExecutable.length > 0 && !dirtyExecutable
        ? existingExecutable
        : normalized.executable,
    sampleCommandRedacted:
      existingSample.length > 0 ? existingSample : normalized.sampleCommandRedacted,
  };
}

function compareIsoDesc(aIso: string, bIso: string): number {
  const aMs = parseTimestampMs(aIso) ?? 0;
  const bMs = parseTimestampMs(bIso) ?? 0;
  if (bMs !== aMs) {
    return bMs - aMs;
  }
  return bIso < aIso ? -1 : bIso > aIso ? 1 : 0;
}

interface PatternAccumulator {
  fingerprint: string;
  executable: string;
  sampleCommandRedacted: string;
  sampleTsMs: number;
  rootCauseCounts: Map<HealthRootCause, number>;
  matchedRuleIds: Set<string>;
  warnRuleIds: Set<string>;
  totalHits: number;
  deadlockCount: number;
  zombieCount: number;
  blockCount: number;
  warnCount: number;
  rescueCount: number;
  lastSeenAt: string;
  lastSeenAtMs: number;
}

function getOrCreateAccumulator(
  buckets: Map<string, PatternAccumulator>,
  identity: { fingerprint: string; executable: string; sampleCommandRedacted: string },
  tsIso: string,
  tsMs: number,
): PatternAccumulator {
  const existing = buckets.get(identity.fingerprint);
  if (existing) {
    if (identity.executable.length > 0 && existing.executable.length === 0) {
      existing.executable = identity.executable;
    }
    if (
      identity.sampleCommandRedacted.length > 0 &&
      (existing.sampleCommandRedacted.length === 0 || tsMs >= existing.sampleTsMs)
    ) {
      existing.sampleCommandRedacted = identity.sampleCommandRedacted;
      existing.sampleTsMs = tsMs;
    }
    if (
      tsMs > existing.lastSeenAtMs ||
      (tsMs === existing.lastSeenAtMs && tsIso > existing.lastSeenAt)
    ) {
      existing.lastSeenAtMs = tsMs;
      existing.lastSeenAt = tsIso;
    }
    return existing;
  }

  const created: PatternAccumulator = {
    fingerprint: identity.fingerprint,
    executable: identity.executable,
    sampleCommandRedacted: identity.sampleCommandRedacted,
    sampleTsMs: identity.sampleCommandRedacted.length > 0 ? tsMs : -1,
    rootCauseCounts: new Map(),
    matchedRuleIds: new Set(),
    warnRuleIds: new Set(),
    totalHits: 0,
    deadlockCount: 0,
    zombieCount: 0,
    blockCount: 0,
    warnCount: 0,
    rescueCount: 0,
    lastSeenAt: tsIso,
    lastSeenAtMs: tsMs,
  };
  buckets.set(identity.fingerprint, created);
  return created;
}

function pickDominantRootCause(
  counts: ReadonlyMap<HealthRootCause, number>,
): HealthRootCause | undefined {
  let bestCause: HealthRootCause | undefined;
  let bestCount = -1;
  for (const [cause, count] of counts.entries()) {
    if (
      count > bestCount ||
      (count === bestCount && bestCause !== undefined && cause < bestCause)
    ) {
      bestCause = cause;
      bestCount = count;
    }
  }
  return bestCause;
}

/**
 * Aggregates task lifecycle and PreToolUse governance history entries into D-08/D-09 KPIs,
 * root-cause distributions, and ranked high-signal hang/governance pattern profiles.
 */
export function aggregateAnalytics(
  entries: readonly HistoryLedgerEntry[],
  options: AggregateAnalyticsOptions = {},
): AnalyticsQueryResult {
  const timeWindow: AnalyticsTimeWindow = options.timeWindow ?? "7d";
  const scope: AnalyticsScope = options.scope ?? "all";
  const nowMs = options.nowMs ?? Date.now();
  const generatedAt = options.generatedAt ?? new Date(nowMs).toISOString();
  const windowStartMs = resolveWindowStartMs(timeWindow, nowMs);
  const clearedAtMs = parseTimestampMs(options.clearedAt);
  const allowedConversations = scope === "current" ? buildAllowedConversationSet(options) : null;
  const resolvedTopLimit =
    typeof options.topLimit === "number" && Number.isFinite(options.topLimit)
      ? Math.max(1, Math.floor(options.topLimit))
      : ANALYTICS_TOP_LIMIT_DEFAULT;

  const filteredTasks: TaskHistoryRecord[] = [];
  const filteredBlocks: GovernanceBlockHistoryRecord[] = [];

  for (const entry of entries) {
    if (entry.kind === "task") {
      if (allowedConversations !== null) {
        const matchesDirect = allowedConversations.has(entry.conversationId);
        const matchesParent =
          entry.parentConversationId !== undefined &&
          allowedConversations.has(entry.parentConversationId);
        if (!matchesDirect && !matchesParent) {
          continue;
        }
      }
      const entryTsMs = parseTimestampMs(entry.lastSeenAt ?? entry.finishedAt ?? entry.firstSeenAt);
      if (entryTsMs === undefined) {
        if (timeWindow !== "all" || clearedAtMs !== undefined) {
          continue;
        }
      } else {
        if (entryTsMs < windowStartMs) {
          continue;
        }
        if (clearedAtMs !== undefined && entryTsMs <= clearedAtMs) {
          continue;
        }
      }
      filteredTasks.push(entry);
    } else if (entry.kind === "governance_block") {
      if (allowedConversations !== null && !allowedConversations.has(entry.conversationId)) {
        continue;
      }
      const entryTsMs = parseTimestampMs(entry.ts);
      if (entryTsMs === undefined) {
        if (timeWindow !== "all" || clearedAtMs !== undefined) {
          continue;
        }
      } else {
        if (entryTsMs < windowStartMs) {
          continue;
        }
        if (clearedAtMs !== undefined && entryTsMs <= clearedAtMs) {
          continue;
        }
      }
      filteredBlocks.push(entry);
    }
  }

  let doneCount = 0;
  let failedCount = 0;
  let deadlockOrZombieCount = 0;
  let quietSumMs = 0;
  let rescueCount = 0;
  let rescueSuccessCount = 0;

  const rootCauseTotals = new Map<HealthRootCause, number>();
  const patternBuckets = new Map<string, PatternAccumulator>();

  for (const task of filteredTasks) {
    if (task.finalStatus === "failed" || task.finalHealthState === "FAILED") {
      failedCount += 1;
    } else if (task.finalStatus === "completed" || task.finalHealthState === "DONE") {
      doneCount += 1;
    }

    const taskDeadlock = task.hadDeadlock || task.peakHealthState === "SUSPECTED_DEADLOCK";
    const taskZombie = task.hadZombie || task.peakHealthState === "ZOMBIE_STALE";
    if (taskDeadlock || taskZombie) {
      deadlockOrZombieCount += 1;
    }

    const rawQuietMs = Number.isFinite(task.maxQuietDurationMs)
      ? Math.max(0, task.maxQuietDurationMs)
      : 0;
    const isTerminal =
      task.finalStatus === "completed" ||
      task.finalStatus === "failed" ||
      task.finalHealthState === "DONE" ||
      task.finalHealthState === "FAILED";
    const firstSeenMs = isTerminal ? parseTimestampMs(task.firstSeenAt) : undefined;
    const finishedMs = isTerminal ? parseTimestampMs(task.finishedAt) : undefined;
    const lifetimeMs =
      firstSeenMs !== undefined && finishedMs !== undefined
        ? Math.max(0, finishedMs - firstSeenMs)
        : undefined;
    quietSumMs += lifetimeMs !== undefined && rawQuietMs > lifetimeMs ? lifetimeMs : rawQuietMs;

    if (task.rescued) {
      rescueCount += 1;
      if (task.rescueStatus === "killed" || task.rescueStatus === "already_exited") {
        rescueSuccessCount += 1;
      }
    }

    if (task.rootCause !== undefined) {
      rootCauseTotals.set(task.rootCause, (rootCauseTotals.get(task.rootCause) ?? 0) + 1);
    }

    // D-08 high-signal filter: exclude ordinary FAILED and normal recovered SILENT_COMPUTING.
    if (taskDeadlock || taskZombie || task.rescued) {
      const identity = resolveNormalizedIdentity(task);
      const tsIso = task.lastSeenAt || task.finishedAt || task.firstSeenAt;
      const tsMs = parseTimestampMs(tsIso) ?? 0;
      const bucket = getOrCreateAccumulator(patternBuckets, identity, tsIso, tsMs);
      bucket.totalHits += 1;
      if (taskDeadlock) {
        bucket.deadlockCount += 1;
      }
      if (taskZombie) {
        bucket.zombieCount += 1;
      }
      if (task.rescued) {
        bucket.rescueCount += 1;
      }
      if (task.rootCause !== undefined) {
        bucket.rootCauseCounts.set(
          task.rootCause,
          (bucket.rootCauseCounts.get(task.rootCause) ?? 0) + 1,
        );
      }
    }
  }

  let denyCount = 0;
  let overwriteCount = 0;
  let warnCount = 0;

  for (const block of filteredBlocks) {
    if (block.action === "deny") {
      denyCount += 1;
    } else if (block.action === "overwrite") {
      overwriteCount += 1;
    } else if (block.action === "warn") {
      warnCount += 1;
    }

    const identity = resolveNormalizedIdentity(block);
    const ruleIds = inferGovernanceRuleIds(
      identity.sampleCommandRedacted,
      block.decision,
      block.matchedRuleIds,
    );
    const tsMs = parseTimestampMs(block.ts) ?? 0;
    const bucket = getOrCreateAccumulator(patternBuckets, identity, block.ts, tsMs);
    bucket.totalHits += 1;
    bucket.blockCount += 1;
    for (const ruleId of ruleIds) {
      bucket.matchedRuleIds.add(ruleId);
    }
    if (block.action === "warn") {
      bucket.warnCount += 1;
      for (const ruleId of ruleIds) {
        bucket.warnRuleIds.add(ruleId);
      }
    }
  }

  const totalTasks = filteredTasks.length;
  const terminalTasks = doneCount + failedCount;
  const governanceBlocksTotal = filteredBlocks.length;

  const kpi: AnalyticsKpiSummary = {
    totalTasks,
    terminalTasks,
    doneCount,
    failedCount,
    successRate: terminalTasks > 0 ? doneCount / terminalTasks : null,
    deadlockOrZombieCount,
    deadlockOrZombieRate: totalTasks > 0 ? deadlockOrZombieCount / totalTasks : null,
    avgQuietDurationMs: totalTasks > 0 ? quietSumMs / totalTasks : null,
    governanceBlocksTotal,
    denyCount,
    overwriteCount,
    warnCount,
    rescueCount,
    rescueSuccessCount,
  };

  let rootCauseCountSum = 0;
  for (const count of rootCauseTotals.values()) {
    rootCauseCountSum += count;
  }

  const rootCauseDistribution: RootCauseDistributionItem[] = [...rootCauseTotals.entries()]
    .map(([rootCause, count]) => ({
      rootCause,
      count,
      percentage:
        rootCauseCountSum > 0 ? Number(((count / rootCauseCountSum) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.rootCause < b.rootCause ? -1 : a.rootCause > b.rootCause ? 1 : 0;
    });

  const topHangPatterns: HangPatternProfileEntry[] = [...patternBuckets.values()]
    .map((bucket) => ({
      fingerprint: bucket.fingerprint,
      executable: bucket.executable,
      sampleCommandRedacted: bucket.sampleCommandRedacted,
      ...(pickDominantRootCause(bucket.rootCauseCounts) !== undefined
        ? { dominantRootCause: pickDominantRootCause(bucket.rootCauseCounts) }
        : {}),
      matchedRuleIds: [...bucket.matchedRuleIds].sort(),
      totalHits: bucket.totalHits,
      deadlockCount: bucket.deadlockCount,
      zombieCount: bucket.zombieCount,
      blockCount: bucket.blockCount,
      warnCount: bucket.warnCount,
      warnRuleIds: [...bucket.warnRuleIds].sort(),
      rescueCount: bucket.rescueCount,
      lastSeenAt: bucket.lastSeenAt,
    }))
    .sort((a, b) => {
      if (b.totalHits !== a.totalHits) {
        return b.totalHits - a.totalHits;
      }
      const timeOrder = compareIsoDesc(a.lastSeenAt, b.lastSeenAt);
      if (timeOrder !== 0) {
        return timeOrder;
      }
      return a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0;
    })
    .slice(0, resolvedTopLimit);

  return {
    schemaVersion: 1,
    generatedAt,
    timeWindow,
    scope,
    ...(options.conversationId ? { resolvedConversationId: options.conversationId } : {}),
    ...(options.clearedAt ? { clearedAt: options.clearedAt } : {}),
    kpi,
    rootCauseDistribution,
    topHangPatterns,
    totalLedgerEntries: totalTasks + governanceBlocksTotal,
  };
}

function sanitizeAnalyticsResult(result: AnalyticsQueryResult): AnalyticsQueryResult {
  return {
    ...result,
    ...(result.resolvedConversationId
      ? { resolvedConversationId: redactAnalyticsCommandText(result.resolvedConversationId) }
      : {}),
    topHangPatterns: result.topHangPatterns.map((pattern) => ({
      ...pattern,
      fingerprint: redactAnalyticsCommandText(pattern.fingerprint),
      executable: redactAnalyticsCommandText(pattern.executable),
      sampleCommandRedacted: redactAnalyticsCommandText(pattern.sampleCommandRedacted),
      matchedRuleIds: [...pattern.matchedRuleIds],
      ...(pattern.warnRuleIds !== undefined ? { warnRuleIds: [...pattern.warnRuleIds] } : {}),
    })),
  };
}

/**
 * Formats an aggregated analytics report into stable, redacted English Markdown (D-11).
 */
export function formatAnalyticsMarkdown(result: AnalyticsQueryResult): string {
  const safe = sanitizeAnalyticsResult(result);
  const { kpi } = safe;
  const lines: string[] = [
    `## AGY Vitals Reliability Analytics (${safe.timeWindow} / ${safe.scope})`,
    "",
    `- **Generated At:** ${safe.generatedAt}`,
    `- **Scope:** \`${safe.scope}\`${safe.resolvedConversationId ? ` (conversation: \`${safe.resolvedConversationId}\`)` : ""}`,
    `- **Time Window:** \`${safe.timeWindow}\``,
    ...(safe.clearedAt ? [`- **Cleared Watermark:** ${safe.clearedAt}`] : []),
    `- **Total Ledger Entries:** ${safe.totalLedgerEntries}`,
    "",
    "### Reliability KPIs",
    `- **Tasks Observed:** ${kpi.totalTasks} (terminal: ${kpi.terminalTasks}, done: ${kpi.doneCount}, failed: ${kpi.failedCount})`,
    `- **Success Rate:** ${formatPercent(kpi.successRate)} (${kpi.doneCount}/${kpi.terminalTasks})`,
    `- **Deadlock / Zombie Rate:** ${formatPercent(kpi.deadlockOrZombieRate)} (${kpi.deadlockOrZombieCount}/${kpi.totalTasks})`,
    `- **Avg Quiet Duration:** ${kpi.avgQuietDurationMs !== null ? `${formatDurationCompact(kpi.avgQuietDurationMs)} (${Math.round(kpi.avgQuietDurationMs)} ms)` : "N/A"}`,
    `- **Governance Blocks:** ${kpi.governanceBlocksTotal} (deny: ${kpi.denyCount}, overwrite: ${kpi.overwriteCount}, warn: ${kpi.warnCount})`,
    `- **Rescues:** ${kpi.rescueCount} (succeeded: ${kpi.rescueSuccessCount})`,
    "",
    "### Root Cause Distribution",
  ];

  if (safe.rootCauseDistribution.length === 0) {
    lines.push("- None recorded");
  } else {
    for (const item of safe.rootCauseDistribution) {
      lines.push(`- \`${item.rootCause}\`: ${item.count} (${item.percentage.toFixed(1)}%)`);
    }
  }

  lines.push("", "### Top Hang & Governance Patterns");
  if (safe.topHangPatterns.length === 0) {
    lines.push("- No high-signal hang or governance patterns recorded");
  } else {
    safe.topHangPatterns.forEach((pattern, index) => {
      const details = [
        `hits=${pattern.totalHits}`,
        `deadlock=${pattern.deadlockCount}`,
        `zombie=${pattern.zombieCount}`,
        `blocked=${pattern.blockCount}`,
        `rescued=${pattern.rescueCount}`,
      ];
      if (pattern.dominantRootCause) {
        details.push(`cause=${pattern.dominantRootCause}`);
      }
      if (pattern.matchedRuleIds.length > 0) {
        details.push(`rules=[${pattern.matchedRuleIds.join(", ")}]`);
      }
      lines.push(`${index + 1}. \`${pattern.fingerprint}\` — ${details.join(", ")}`);
      if (pattern.sampleCommandRedacted.length > 0) {
        lines.push(`   - Sample: \`${pattern.sampleCommandRedacted}\``);
      }
    });
  }

  return redactAnalyticsCommandText(lines.join("\n"));
}

/**
 * Formats an aggregated analytics report into stable, redacted JSON (D-11).
 */
export function formatAnalyticsJson(result: AnalyticsQueryResult): string {
  const safe = sanitizeAnalyticsResult(result);
  return redactAnalyticsCommandText(JSON.stringify(safe, null, 2));
}
