import { type Database, rowsOf, type SQL, sql } from "@agenteschat/db";
import { UUID } from "./authority";
import { sessionMaxInputTokens } from "./brains/select";
import { ValidationError } from "./errors";
import { codeOf } from "./operator-paging";
import { requirePermission } from "./organizations";
import { STRETCH } from "./stretch";
import { DEFAULT_MAX_LOADED_GROUPS, DEFAULT_SOFT_MAX_TOOLS, TOOL_GROUP_THRESHOLD } from "./tool-loading";
import { nextStepAt } from "./work-analytics";

/**
 * Read-only performance telemetry summary for one workspace: session reuse and cold starts,
 * tool-loading cap hits, stretch brake activity, turn/stage/queue latency, context size,
 * token usage (across every billed_to bucket), and tool error rates.
 *
 * Counts, ratios, percentiles, UUIDs, handles/names, and static codes only — never message
 * bodies, tool payloads, transcript text, emails, or credentials.
 */

export const PERF_SUMMARY_DEFAULT_HOURS = 24;
export const PERF_SUMMARY_MAX_HOURS = 336;
export const PERF_SUMMARY_BRAINS = [
  "antigravity",
  "claude_code",
  "codex",
  "cursor",
  "devin",
  "grok",
  "opencode",
  "pi",
  "doubao",
  "model",
  "unknown",
] as const;

export type PerfSummaryBrain = (typeof PERF_SUMMARY_BRAINS)[number];

const ALLOWED_NOT_PICKED_UP = new Set([
  "size",
  "prompt",
  "rules",
  "org",
  "agent",
  "team",
  "skills",
  "repositories",
  "browsers",
  "serverNotes",
  "grants",
  "personal",
]);

export interface PerfSummaryOptions {
  hours?: number;
  since?: Date;
  until?: Date;
  agentId?: string;
  brain?: PerfSummaryBrain;
  includeBackground?: boolean;
}

export interface DistStats {
  count: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
  p99: number | null;
  max: number | null;
}

export interface SessionSummaryMetrics {
  totalRuns: number;
  conversationRuns: number;
  backgroundRuns: number;
  runsWithSession: number;
  distinctSessions: number;
  avgRunsPerSession: number | null;
  reusedRuns: number;
  coldStartRuns: number;
  reuseRate: number | null;
  conversationReusedRuns: number;
  conversationColdStartRuns: number;
  conversationReuseRate: number | null;
  notPickedUpRuns: number;
  notPickedUpReasons: Record<string, number>;
  modelCallSteps: number;
  stepsWithLastContext: number;
  lastContextCoverage: number | null;
  lastContextOverLimitCount: number;
  lastContextTokens: DistStats;
  maxContextTokens: DistStats;
  callsPerTurn: DistStats;
}

export interface ToolLoadingSourceCounts {
  judge: number;
  timeout: number;
  error: number;
  none: number;
  everyTool: number;
  absent: number;
}

export interface PerfSummary {
  schemaVersion: "1.0";
  generatedAt: string;
  orgId: string;
  window: {
    since: string;
    until: string;
    hours: number;
    filters: {
      agentId: string | null;
      brain: PerfSummaryBrain | null;
      includeBackground: boolean;
    };
  };
  overview: {
    totalRuns: number;
    doneRuns: number;
    failedRuns: number;
    canceledRuns: number;
    activeRuns: number;
    conversationRuns: number;
    backgroundRuns: number;
    hopGe2Runs: number;
    hopGe2Share: number | null;
    terminalFailureRate: number | null;
    overallFailureRate: number | null;
    turnsPerRun: DistStats;
    runDurationMs: DistStats;
    activeDurationMs: DistStats;
    topFailureReasons: { error: string; count: number }[];
  };
  sessions: {
    sessionMaxInputTokens: number;
    totals: SessionSummaryMetrics;
    byBrain: ({ brain: string } & SessionSummaryMetrics)[];
    byAgent: {
      agentId: string;
      handle: string | null;
      name: string | null;
      brain: string;
      runsWithSession: number;
      distinctSessions: number;
      avgRunsPerSession: number | null;
      conversationReusedRuns: number;
      conversationColdStartRuns: number;
      conversationReuseRate: number | null;
      notPickedUpReasons: Record<string, number>;
    }[];
  };
  toolLoading: {
    thresholds: {
      groupCap: number;
      softToolCap: number;
      judgeThreshold: number;
    };
    contextStepsWithTools: number;
    sourceCounts: ToolLoadingSourceCounts;
    groupsCount: DistStats;
    toolsCount: DistStats;
    capHits: {
      groupCapReached: number;
      groupCapExceeded: number;
      softToolCapReached: number;
      softToolCapExceeded: number;
      judgeEvaluated: number;
      judgeTruncatedExact: number;
      judgeTruncatedRate: number | null;
      fallbackApplied: number;
      fallbackRate: number | null;
    };
    byBrain: {
      brain: string;
      contextSteps: number;
      sourceCounts: ToolLoadingSourceCounts;
      avgTools: number | null;
      p90Tools: number | null;
      avgGroups: number | null;
      groupCapReached: number;
      judgeTruncatedExact: number;
    }[];
    topJudgeErrors: { reason: string; count: number }[];
  };
  stretchBrake: {
    activeConfig: {
      runs: number;
      unattendedRuns: number;
      maxTotalInputTokens: number;
      budgetShare: number;
    };
    cards: {
      total: number;
      paused: number;
      continued: number;
      byReason: { runs: number; tokens: number; spend: number; other: number };
      heldWakeupsTotal: number;
      distinctStretches: number;
    };
    toolRefusals: {
      total: number;
      byTool: { name: string; count: number }[];
    };
    hopDistribution: { hop: number; runs: number }[];
    maxHop: number;
    topStretches: {
      stretchId: string;
      runs: number;
      hopGe2Runs: number;
      maxHop: number;
      totalInputTokens: number;
      hasPauseCard: boolean;
      pauseReason: string | null;
    }[];
  };
  contextAndLatency: {
    context: {
      contextSteps: number;
      systemChars: DistStats;
      historyMessages: DistStats;
      truncatedRuns: number;
      wikiPages: DistStats & {
        runsWithWiki: number;
        wikiRunShare: number | null;
      };
      memoryItems: DistStats;
    };
    turns: {
      profiledRuns: number;
      profiledClaims: number;
      turnCount: number;
      turnErrorCount: number;
      turnMs: DistStats;
      firstEventMs: DistStats;
      firstTextMs: DistStats;
      stageMs: { stage: string; count: number; p50: number | null; p90: number | null; max: number | null }[];
      runnerStarts: {
        total: number;
        warm: number;
        cold: number;
        warmRate: number | null;
        coldInitMs: DistStats;
        warmFirstEventMs: DistStats;
        coldFirstEventMs: DistStats;
      };
    };
    queueWait: {
      busyStepWaits: {
        count: number;
        runsWaited: number;
        ms: DistStats;
      };
      profileRoomWait: {
        count: number;
        ms: DistStats;
      };
      liveWaitingSnapshot: {
        count: number;
        oldestWaitMs: number | null;
      };
    };
  };
  tokens: {
    totals: {
      calls: number;
      partialCalls: number;
      totalInputTokens: number;
      uncachedInputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      cacheHitRate: number | null;
      costNanoUsd: number;
    };
    perRunInputTokens: DistStats;
    hopGe2: {
      runs: number;
      inputTokens: number;
      inputTokenShare: number | null;
    };
    byBilledTo: {
      billedTo: string;
      calls: number;
      totalInputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      costNanoUsd: number;
    }[];
    byProvider: {
      provider: string;
      calls: number;
      totalInputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      costNanoUsd: number;
    }[];
    byAgent: {
      agentId: string;
      handle: string | null;
      name: string | null;
      runs: number;
      failedRuns: number;
      calls: number;
      totalInputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      costNanoUsd: number;
    }[];
  };
  toolErrors: {
    totalResults: number;
    errorCount: number;
    errorRate: number | null;
    topErrorTools: { name: string; errors: number; total: number; errorRate: number }[];
  };
  limitations: string[];
}

const emptyDist = (): DistStats => ({ count: 0, avg: null, p50: null, p90: null, p99: null, max: null });

const emptySources = (): ToolLoadingSourceCounts => ({
  judge: 0,
  timeout: 0,
  error: 0,
  none: 0,
  everyTool: 0,
  absent: 0,
});

const intOf = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

const round1 = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
};

const round3 = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
};

const ratio = (num: number, den: number): number | null =>
  den > 0 && Number.isFinite(num) && Number.isFinite(den) ? round3(num / den) : null;

const avgRatio = (num: number, den: number): number | null =>
  den > 0 && Number.isFinite(num) && Number.isFinite(den) ? round1(num / den) : null;

interface RawDist {
  count?: number | string | null;
  avg?: number | string | null;
  p50?: number | string | null;
  p90?: number | string | null;
  p99?: number | string | null;
  max?: number | string | null;
}

function parseDist(raw: RawDist | null | undefined): DistStats {
  if (!raw) return emptyDist();
  const count = intOf(raw.count);
  if (count <= 0) return emptyDist();
  return {
    count,
    avg: round1(raw.avg),
    p50: round1(raw.p50),
    p90: round1(raw.p90),
    p99: round1(raw.p99),
    max: round1(raw.max),
  };
}

function normalizeFailureCode(raw: string | null | undefined): string {
  if (!raw) return "unknown";
  if (raw.startsWith("provider_error:")) return "provider_error:";
  if (raw.startsWith("gave_up:")) return "gave_up:";
  const prefix = raw.split(":", 1)[0]?.trim() ?? "";
  return codeOf(prefix) ?? "other";
}

function sanitizeCode(raw: string | null | undefined, fallback = "unknown"): string {
  return codeOf(raw) ?? fallback;
}

function normalizeJudgeErrorReason(raw: string | null | undefined): string {
  if (!raw || raw.trim() === "") return "unspecified_or_jev_off";
  const exact = codeOf(raw.trim());
  if (exact) return exact;
  if (/429|rate.?limit/i.test(raw)) return "rate_limit";
  if (/timeout|timed.?out|abort/i.test(raw)) return "timeout";
  if (/ECONN|fetch failed|network|socket|dns/i.test(raw)) return "network_error";
  if (/\b5\d\d\b/.test(raw)) return "http_5xx";
  if (/\b4\d\d\b/.test(raw)) return "http_4xx";
  if (/jev|disabled|unconfigured|no .*key|no .*judge/i.test(raw)) return "judge_unavailable";
  return "other_error";
}

function readOnlyQuery(db: Database, statement: SQL) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    await tx.execute(sql`set local jit = off`);
    await tx.execute(sql`set local statement_timeout = '20s'`);
    return tx.execute(statement);
  });
}

function resolveOptions(options: PerfSummaryOptions = {}) {
  if (options.hours !== undefined && options.since !== undefined) {
    throw new ValidationError("Provide either hours or since, not both");
  }
  const until = options.until ? new Date(options.until.getTime()) : new Date();
  if (Number.isNaN(until.getTime())) {
    throw new ValidationError("until must be a valid ISO-8601 datetime");
  }

  let since: Date;
  if (options.since !== undefined) {
    since = new Date(options.since.getTime());
    if (Number.isNaN(since.getTime())) {
      throw new ValidationError("since must be a valid ISO-8601 datetime");
    }
    if (since.getTime() >= until.getTime()) {
      throw new ValidationError("since must be strictly before until");
    }
    if (until.getTime() - since.getTime() > PERF_SUMMARY_MAX_HOURS * 3_600_000) {
      throw new ValidationError(`Window must not exceed ${PERF_SUMMARY_MAX_HOURS} hours (14 days)`);
    }
  } else {
    const hours = options.hours ?? PERF_SUMMARY_DEFAULT_HOURS;
    if (!Number.isInteger(hours) || hours < 1 || hours > PERF_SUMMARY_MAX_HOURS) {
      throw new ValidationError(`hours must be an integer between 1 and ${PERF_SUMMARY_MAX_HOURS}`);
    }
    since = new Date(until.getTime() - hours * 3_600_000);
  }

  const agentId = options.agentId ?? null;
  if (agentId !== null && !UUID.test(agentId)) {
    throw new ValidationError("agentId must be a valid UUID");
  }

  const brain = options.brain ?? null;
  if (brain !== null && !PERF_SUMMARY_BRAINS.includes(brain)) {
    throw new ValidationError(`brain must be one of: ${PERF_SUMMARY_BRAINS.join(", ")}`);
  }

  const includeBackground = options.includeBackground ?? true;
  const hours = round1((until.getTime() - since.getTime()) / 3_600_000) ?? 0;

  return { since, until, hours, agentId, brain, includeBackground };
}

const distSql = (expr: string, prefix: string, filter = "") => {
  const f = filter ? ` filter (where ${filter})` : "";
  return sql.raw(
    `count(${expr})${f}::int as "${prefix}_count", ` +
      `avg(${expr})${f}::float8 as "${prefix}_avg", ` +
      `percentile_cont(0.5) within group (order by ${expr})${f}::float8 as "${prefix}_p50", ` +
      `percentile_cont(0.9) within group (order by ${expr})${f}::float8 as "${prefix}_p90", ` +
      `percentile_cont(0.99) within group (order by ${expr})${f}::float8 as "${prefix}_p99", ` +
      `max(${expr})${f}::float8 as "${prefix}_max"`,
  );
};

function pickDist(row: Record<string, unknown> | undefined, prefix: string): DistStats {
  if (!row) return emptyDist();
  return parseDist({
    count: row[`${prefix}_count`] as number | null,
    avg: row[`${prefix}_avg`] as number | null,
    p50: row[`${prefix}_p50`] as number | null,
    p90: row[`${prefix}_p90`] as number | null,
    p99: row[`${prefix}_p99`] as number | null,
    max: row[`${prefix}_max`] as number | null,
  });
}

/**
 * Workspace-scoped performance telemetry summary (requires `view_usage` permission).
 */
export async function perfSummary(
  db: Database,
  actorId: string,
  orgId: string,
  options: PerfSummaryOptions = {},
): Promise<PerfSummary> {
  await requirePermission(db, actorId, orgId, "view_usage");
  return queryPerfSummary(db, orgId, options);
}

/**
 * Read-only performance telemetry query (for CLI/snapshot scripts and `perfSummary`).
 * Executes strictly inside `READ ONLY` transactions with `jit = off` and a 20s statement timeout.
 */
export async function queryPerfSummary(
  db: Database,
  orgId: string,
  options: PerfSummaryOptions = {},
): Promise<PerfSummary> {
  if (!UUID.test(orgId)) {
    throw new ValidationError("orgId must be a valid UUID");
  }
  const resolved = resolveOptions(options);
  const sinceIso = resolved.since.toISOString();
  const untilIso = resolved.until.toISOString();
  const nowMs = Date.now();
  const maxInputTokens = sessionMaxInputTokens();

  const brainClause = (alias: string) => {
    if (resolved.brain === null) return sql``;
    if (resolved.brain === "unknown") return sql` and ${sql.raw(alias)}.brain is null`;
    return sql` and ${sql.raw(alias)}.brain = ${resolved.brain}`;
  };
  const agentClause = (alias: string) =>
    resolved.agentId ? sql` and ${sql.raw(alias)}.agent_id = ${resolved.agentId}::uuid` : sql``;
  const bgClause = (alias: string) =>
    resolved.includeBackground ? sql`` : sql` and ${sql.raw(alias)}.background = false`;

  const runsWhere = sql`ar.org_id = ${orgId}::uuid and ar.created_at >= ${sinceIso}::timestamptz and ar.created_at < ${untilIso}::timestamptz${agentClause("ar")}${brainClause("ar")}${bgClause("ar")}`;
  const busyStep = sql`s.kind = 'error' and s.data->>'reason' = 'brain_unavailable' and s.data->>'code' = 'busy'`;

  const needRunFilterOnUsage = resolved.brain !== null || !resolved.includeBackground;
  const usageFilter = needRunFilterOnUsage
    ? sql`u.org_id = ${orgId}::uuid and u.created_at >= ${sinceIso}::timestamptz and u.created_at < ${untilIso}::timestamptz${agentClause("u")}${brainClause("ar")}${bgClause("ar")}`
    : sql`u.org_id = ${orgId}::uuid and u.created_at >= ${sinceIso}::timestamptz and u.created_at < ${untilIso}::timestamptz${agentClause("u")}`;
  const usageJoin = needRunFilterOnUsage
    ? sql`inner join agent_runs ar on ar.id = u.run_id and ar.org_id = ${orgId}::uuid`
    : sql`left join agent_runs ar on ar.id = u.run_id and ar.org_id = ${orgId}::uuid`;

  const [
    overviewRes,
    failureRes,
    sessionRunRes,
    sessionAgentRes,
    notPickedUpRes,
    modelCallRes,
    toolLoadingRes,
    toolLoadingErrRes,
    stretchCardsRes,
    stretchRefusalRes,
    hopDistRes,
    topStretchesRes,
    contextRes,
    profileRes,
    busyWaitRes,
    liveWaitRes,
    usageTotalsRes,
    usagePerRunRes,
    usageByBilledRes,
    usageByProviderRes,
    usageByAgentRes,
    runsByAgentRes,
    toolErrorTotalsRes,
    toolErrorTopRes,
  ] = await Promise.all([
    // 1. Overview
    readOnlyQuery(
      db,
      sql`
        with r as (
          select
            ar.status,
            ar.background,
            ar.hop,
            ar.turns::float8 as turns,
            case when ar.finished_at is not null
              then greatest(0, extract(epoch from (ar.finished_at - ar.created_at)) * 1000)::float8
              else null end as run_ms,
            case when ar.finished_at is not null and ar.started_at is not null
              then greatest(0, extract(epoch from (ar.finished_at - ar.started_at)) * 1000)::float8
              else null end as active_ms
          from agent_runs ar
          where ${runsWhere}
        )
        select
          count(*)::int as total_runs,
          count(*) filter (where status = 'done')::int as done_runs,
          count(*) filter (where status = 'failed')::int as failed_runs,
          count(*) filter (where status = 'canceled')::int as canceled_runs,
          count(*) filter (where status not in ('done', 'failed', 'canceled'))::int as active_runs,
          count(*) filter (where not background)::int as conversation_runs,
          count(*) filter (where background)::int as background_runs,
          count(*) filter (where hop >= 2)::int as hop_ge2_runs,
          ${distSql("turns", "turns")},
          ${distSql("run_ms", "run_ms", "run_ms is not null")},
          ${distSql("active_ms", "active_ms", "active_ms is not null")}
        from r`,
    ),
    // 2. Failure reasons
    readOnlyQuery(
      db,
      sql`
        select
          case
            when ar.error like 'provider_error:%' then 'provider_error:'
            when ar.error like 'gave_up:%' then 'gave_up:'
            else coalesce(ar.error, 'unknown')
          end as error,
          count(*)::int as count
        from agent_runs ar
        where ${runsWhere} and ar.status = 'failed'
        group by 1
        order by count desc, 1 asc`,
    ),
    // 3. Sessions per brain & total
    readOnlyQuery(
      db,
      sql`
        with r as (
          select
            coalesce(ar.brain, 'unknown') as brain,
            ar.background,
            ar.brain_session_id,
            case
              when ar.brain_session_id is null then null
              when exists (
                select 1 from agent_runs prev
                where prev.org_id = ar.org_id
                  and prev.brain_session_id = ar.brain_session_id
                  and (prev.created_at < ar.created_at or (prev.created_at = ar.created_at and prev.id < ar.id))
              ) then true
              else false
            end as is_reused
          from agent_runs ar
          where ${runsWhere}
        )
        select
          grouping(brain)::int as g_brain,
          brain,
          count(*)::int as total_runs,
          count(*) filter (where not background)::int as conversation_runs,
          count(*) filter (where background)::int as background_runs,
          count(*) filter (where brain_session_id is not null)::int as runs_with_session,
          count(distinct brain_session_id) filter (where brain_session_id is not null)::int as distinct_sessions,
          count(*) filter (where is_reused is true)::int as reused_runs,
          count(*) filter (where is_reused is false)::int as cold_start_runs,
          count(*) filter (where not background and is_reused is true)::int as conv_reused_runs,
          count(*) filter (where not background and is_reused is false)::int as conv_cold_start_runs
        from r
        group by grouping sets ((brain), ())`,
    ),
    // 4. Sessions by agent
    readOnlyQuery(
      db,
      sql`
        with r as (
          select
            ar.agent_id,
            coalesce(ar.brain, 'unknown') as brain,
            ar.background,
            ar.brain_session_id,
            case
              when exists (
                select 1 from agent_runs prev
                where prev.org_id = ar.org_id
                  and prev.brain_session_id = ar.brain_session_id
                  and (prev.created_at < ar.created_at or (prev.created_at = ar.created_at and prev.id < ar.id))
              ) then true
              else false
            end as is_reused
          from agent_runs ar
          where ${runsWhere} and ar.brain_session_id is not null
        )
        select
          r.agent_id,
          a.handle,
          a.name,
          r.brain,
          count(*)::int as runs_with_session,
          count(distinct r.brain_session_id)::int as distinct_sessions,
          count(*) filter (where not r.background and r.is_reused)::int as conv_reused_runs,
          count(*) filter (where not r.background and not r.is_reused)::int as conv_cold_start_runs
        from r
        left join agents a on a.id = r.agent_id and a.org_id = ${orgId}::uuid
        group by r.agent_id, a.handle, a.name, r.brain
        order by runs_with_session desc, r.agent_id asc`,
    ),
    // 5. notPickedUp reasons (narrow set: brain_session_id IS NOT NULL AND background = false)
    readOnlyQuery(
      db,
      sql`
        select
          ar.id as run_id,
          ar.agent_id,
          coalesce(ar.brain, 'unknown') as brain,
          ar.transcript->'notPickedUp' as reasons
        from agent_runs ar
        where ${runsWhere}
          and ar.brain_session_id is not null
          and ar.background = false
          and ar.transcript is not null
          and ar.transcript ? 'notPickedUp'
          and jsonb_typeof(ar.transcript->'notPickedUp') = 'array'
          and jsonb_array_length(ar.transcript->'notPickedUp') > 0`,
    ),
    // 6. model_call steps (lastContext, maxContext, calls)
    readOnlyQuery(
      db,
      sql`
        with mc as (
          select
            coalesce(ar.brain, 'unknown') as brain,
            case when s.data ? 'lastContext' and jsonb_typeof(s.data->'lastContext') = 'number'
              then (s.data->>'lastContext')::float8 else null end as last_ctx,
            case when s.data ? 'maxContext' and jsonb_typeof(s.data->'maxContext') = 'number'
              then (s.data->>'maxContext')::float8 else null end as max_ctx,
            case when s.data ? 'calls' and jsonb_typeof(s.data->'calls') = 'number'
              then (s.data->>'calls')::float8 else null end as calls
          from agent_runs ar
          inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'model_call'
          where ${runsWhere}
        )
        select
          grouping(brain)::int as g_brain,
          brain,
          count(*)::int as model_call_steps,
          count(*) filter (where last_ctx is not null)::int as steps_with_last_ctx,
          count(*) filter (where last_ctx >= ${maxInputTokens})::int as over_limit_count,
          ${distSql("last_ctx", "last_ctx", "last_ctx is not null")},
          ${distSql("max_ctx", "max_ctx", "max_ctx is not null")},
          ${distSql("calls", "calls", "calls is not null")}
        from mc
        group by grouping sets ((brain), ())`,
    ),
    // 7. Tool-loading stats
    readOnlyQuery(
      db,
      sql`
        with tl as (
          select
            coalesce(ar.brain, 'unknown') as brain,
            case
              when s.data ? 'toolGroups' and jsonb_typeof(s.data->'toolGroups') = 'object' then
                case
                  when s.data->'toolGroups'->>'source' in ('judge', 'timeout', 'error', 'none')
                    then s.data->'toolGroups'->>'source'
                  else 'absent'
                end
              when (
                case
                  when ar.state is not null and jsonb_typeof(ar.state->'toolGroups') = 'array'
                    then ar.state->'toolGroups' ? '*'
                  when ar.state is null and ar.transcript is not null and jsonb_typeof(ar.transcript->'toolGroups') = 'array'
                    then ar.transcript->'toolGroups' ? '*'
                  else false
                end
              ) then 'everyTool'
              else 'absent'
            end as source,
            case when jsonb_typeof(s.data->'tools') = 'array'
              then jsonb_array_length(s.data->'tools')::float8 else null end as tools_count,
            case when s.data ? 'toolGroups' and jsonb_typeof(s.data->'toolGroups'->'groups') = 'array'
              then jsonb_array_length(s.data->'toolGroups'->'groups')::float8 else null end as groups_count,
            case
              when s.data ? 'toolGroups'
                and jsonb_typeof(s.data->'toolGroups') = 'object'
                and s.data->'toolGroups'->>'source' = 'judge' then
                (
                  select count(distinct g)::int from (
                    select jsonb_array_elements_text(
                      case when jsonb_typeof(s.data->'toolGroups'->'kept') = 'array'
                        then s.data->'toolGroups'->'kept' else '[]'::jsonb end
                    ) as g
                    union
                    select kv.key as g
                    from jsonb_each_text(
                      case when jsonb_typeof(s.data->'toolGroups'->'scores') = 'object'
                        then s.data->'toolGroups'->'scores' else '{}'::jsonb end
                    ) kv
                    where kv.value ~ '^-?[0-9]+(\.[0-9]+)?$'
                      and kv.value::numeric >= ${TOOL_GROUP_THRESHOLD}
                  ) wanted
                ) > coalesce(
                  case when jsonb_typeof(s.data->'toolGroups'->'groups') = 'array'
                    then jsonb_array_length(s.data->'toolGroups'->'groups') else 0 end,
                  0
                )
              else false
            end as judge_truncated_exact
          from agent_runs ar
          inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'context'
          where ${runsWhere} and (s.data ? 'tools' or s.data ? 'toolGroups')
        )
        select
          grouping(brain)::int as g_brain,
          brain,
          count(*)::int as context_steps,
          count(*) filter (where source = 'judge')::int as src_judge,
          count(*) filter (where source = 'timeout')::int as src_timeout,
          count(*) filter (where source = 'error')::int as src_error,
          count(*) filter (where source = 'none')::int as src_none,
          count(*) filter (where source = 'everyTool')::int as src_every_tool,
          count(*) filter (where source = 'absent')::int as src_absent,
          count(*) filter (where groups_count >= ${DEFAULT_MAX_LOADED_GROUPS})::int as group_cap_reached,
          count(*) filter (where groups_count > ${DEFAULT_MAX_LOADED_GROUPS})::int as group_cap_exceeded,
          count(*) filter (where tools_count >= ${DEFAULT_SOFT_MAX_TOOLS})::int as soft_tool_cap_reached,
          count(*) filter (where tools_count > ${DEFAULT_SOFT_MAX_TOOLS})::int as soft_tool_cap_exceeded,
          count(*) filter (where source = 'judge')::int as judge_evaluated,
          count(*) filter (where judge_truncated_exact)::int as judge_truncated_exact,
          count(*) filter (where source in ('timeout', 'error'))::int as fallback_applied,
          ${distSql("groups_count", "groups", "groups_count is not null")},
          ${distSql("tools_count", "tools", "tools_count is not null")}
        from tl
        group by grouping sets ((brain), ())`,
    ),
    // 8. Tool-loading judge error reasons
    readOnlyQuery(
      db,
      sql`
        select
          s.data->'toolGroups'->>'reason' as reason,
          count(*)::int as count
        from agent_runs ar
        inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'context'
        where ${runsWhere}
          and s.data ? 'toolGroups'
          and s.data->'toolGroups'->>'source' = 'error'
        group by 1
        order by count desc, 1 asc
        limit 50`,
    ),
    // 9. Stretch pause cards from messages (partition-pruned)
    readOnlyQuery(
      db,
      sql`
        select
          coalesce(m.meta->'actionCard'->>'stretchId', m.stretch_id::text, m.id::text) as stretch_id,
          m.meta->'actionCard'->>'state' as card_state,
          m.meta->'actionCard'->>'reason' as card_reason,
          case when jsonb_typeof(m.meta->'actionCard'->'held') = 'array'
            then jsonb_array_length(m.meta->'actionCard'->'held')::int else 0 end as held_count
        from messages m
        where m.org_id = ${orgId}::uuid
          and m.created_at >= ${sinceIso}::timestamptz
          and m.created_at < ${untilIso}::timestamptz
          and m.author_type = 'agent'
          and m.deleted_at is null
          and m.meta->'actionCard'->>'kind' = 'stretch_paused'${
            resolved.agentId
              ? sql` and (m.author_agent_id = ${resolved.agentId}::uuid or (jsonb_typeof(m.meta->'actionCard'->'agentIds') = 'array' and (m.meta->'actionCard'->'agentIds') ? ${resolved.agentId}))`
              : sql``
          }`,
    ),
    // 10. Stretch tool refusals
    readOnlyQuery(
      db,
      sql`
        select
          coalesce(s.data->>'name', 'unknown') as name,
          count(*)::int as count
        from agent_runs ar
        inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'tool_result'
        where ${runsWhere}
          and s.data->'data'->>'code' = 'stretch.limit'
        group by 1
        order by count desc, 1 asc`,
    ),
    // 11. Hop distribution
    readOnlyQuery(
      db,
      sql`
        select ar.hop::int as hop, count(*)::int as runs
        from agent_runs ar
        where ${runsWhere}
        group by ar.hop
        order by ar.hop asc`,
    ),
    // 12. Top stretches
    readOnlyQuery(
      db,
      sql`
        with sr as (
          select
            coalesce(ar.stretch_id, ar.trigger_message_id) as stretch_id,
            ar.id as run_id,
            ar.hop
          from agent_runs ar
          where ${runsWhere}
        ),
        su as (
          select
            u.run_id,
            sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens)::float8 as input_tokens
          from usage_records u
          where u.org_id = ${orgId}::uuid
            and u.created_at >= ${sinceIso}::timestamptz
            and u.created_at < ${untilIso}::timestamptz
            and u.run_id is not null
          group by u.run_id
        )
        select
          sr.stretch_id::text as stretch_id,
          count(*)::int as runs,
          count(*) filter (where sr.hop >= 2)::int as hop_ge2_runs,
          max(sr.hop)::int as max_hop,
          coalesce(sum(su.input_tokens), 0)::float8 as total_input_tokens
        from sr
        left join su on su.run_id = sr.run_id
        group by sr.stretch_id
        order by total_input_tokens desc, runs desc, sr.stretch_id asc
        limit 10`,
    ),
    // 13. Context step metrics
    readOnlyQuery(
      db,
      sql`
        with c as (
          select
            ar.id as run_id,
            case when s.data ? 'systemChars' and jsonb_typeof(s.data->'systemChars') = 'number'
              then (s.data->>'systemChars')::float8 else null end as system_chars,
            case when s.data ? 'historyMessages' and jsonb_typeof(s.data->'historyMessages') = 'number'
              then (s.data->>'historyMessages')::float8 else null end as history_messages,
            coalesce((s.data->>'truncated')::boolean, false) as truncated,
            case when jsonb_typeof(s.data->'wikiPages') = 'array'
              then jsonb_array_length(s.data->'wikiPages')::float8 else null end as wiki_pages,
            case when jsonb_typeof(s.data->'memoryItems') = 'array'
              then jsonb_array_length(s.data->'memoryItems')::float8 else null end as memory_items
          from agent_runs ar
          inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'context'
          where ${runsWhere}
            and (s.data ? 'systemChars' or s.data ? 'historyMessages' or s.data ? 'wikiPages' or s.data ? 'memoryItems' or s.data ? 'tools' or s.data ? 'toolGroups')
        )
        select
          count(*)::int as context_steps,
          count(distinct run_id)::int as context_runs,
          count(distinct run_id) filter (where truncated)::int as truncated_runs,
          count(distinct run_id) filter (where wiki_pages > 0)::int as runs_with_wiki,
          ${distSql("system_chars", "sys", "system_chars is not null")},
          ${distSql("history_messages", "hist", "history_messages is not null")},
          ${distSql("wiki_pages", "wiki", "wiki_pages is not null")},
          ${distSql("memory_items", "mem", "memory_items is not null")}
        from c`,
    ),
    // 14. Profiles (turns, stages, room_wait, runnerStarts)
    readOnlyQuery(
      db,
      sql`
        with pr_runs as materialized (
          select ar.id as run_id, ar.profiles
          from agent_runs ar
          where ${runsWhere}
            and ar.profiles is not null
            and jsonb_typeof(ar.profiles) = 'array'
            and jsonb_array_length(ar.profiles) > 0
        ),
        p as materialized (
          select pr_runs.run_id, claim.value as claim
          from pr_runs, jsonb_array_elements(pr_runs.profiles) claim
        ),
        t as (
          select
            case when jsonb_typeof(turn->'ms') = 'number' then (turn->>'ms')::float8 else null end as ms,
            turn->>'end' as turn_end,
            case when jsonb_typeof(turn->'firstEventMs') = 'number' then (turn->>'firstEventMs')::float8 else null end as first_event_ms,
            case when jsonb_typeof(turn->'firstTextMs') = 'number' then (turn->>'firstTextMs')::float8 else null end as first_text_ms
          from p, jsonb_array_elements(
            case when jsonb_typeof(p.claim->'turns') = 'array' then p.claim->'turns' else '[]'::jsonb end
          ) turn
        ),
        st as (
          select
            regexp_replace(coalesce(stg->>'stage', ''), '#[0-9]+$', '') as stage,
            case when jsonb_typeof(stg->'ms') = 'number' then (stg->>'ms')::float8 else null end as ms
          from p, jsonb_array_elements(
            case when jsonb_typeof(p.claim->'stages') = 'array' then p.claim->'stages' else '[]'::jsonb end
          ) stg
        ),
        b as (
          select
            coalesce((br->>'warm')::boolean, false) as warm,
            case when jsonb_typeof(br->'initMs') = 'number' then (br->>'initMs')::float8 else null end as init_ms,
            case when jsonb_typeof(br->'firstEventMs') = 'number' then (br->>'firstEventMs')::float8 else null end as first_event_ms
          from p, jsonb_array_elements(
            case when jsonb_typeof(p.claim->'brain') = 'array' then p.claim->'brain' else '[]'::jsonb end
          ) br
        )
        select
          (select count(*)::int from pr_runs) as profiled_runs,
          (select count(*)::int from p) as profiled_claims,
          (
            select to_jsonb(ts) from (
              select
                count(*)::int as turn_count,
                count(*) filter (where turn_end = 'error')::int as turn_error_count,
                ${distSql("ms", "turn_ms", "ms is not null")},
                ${distSql("first_event_ms", "first_event", "first_event_ms is not null")},
                ${distSql("first_text_ms", "first_text", "first_text_ms is not null")}
              from t
            ) ts
          ) as turns_stats,
          (
            select coalesce(jsonb_agg(sg order by p50 desc nulls last, stage asc), '[]'::jsonb) from (
              select
                stage,
                count(*)::int as count,
                percentile_cont(0.5) within group (order by ms)::float8 as p50,
                percentile_cont(0.9) within group (order by ms)::float8 as p90,
                max(ms)::float8 as max
              from st
              where stage <> '' and ms is not null
              group by stage
            ) sg
          ) as stages_stats,
          (
            select to_jsonb(rw) from (
              select
                count(*)::int as count,
                ${distSql("ms", "rw", "ms is not null")}
              from st
              where stage = 'room_wait' and ms is not null
            ) rw
          ) as room_wait_stats,
          (
            select to_jsonb(bs) from (
              select
                count(*)::int as total,
                count(*) filter (where warm)::int as warm,
                count(*) filter (where not warm)::int as cold,
                ${distSql("init_ms", "cold_init", "not warm and init_ms is not null")},
                ${distSql("first_event_ms", "warm_fe", "warm and first_event_ms is not null")},
                ${distSql("first_event_ms", "cold_fe", "not warm and first_event_ms is not null")}
              from b
            ) bs
          ) as brain_stats`,
    ),
    // 15. Busy step waits (hits partial index agent_run_steps_run_id_idx)
    readOnlyQuery(
      db,
      sql`
        with w as (
          select
            ar.id as run_id,
            greatest(
              0,
              extract(epoch from least(coalesce(${nextStepAt}, ar.finished_at, now()), ${untilIso}::timestamptz) - s.created_at) * 1000
            )::float8 as wait_ms
          from agent_runs ar
          inner join agent_run_steps s on s.run_id = ar.id
          where ${runsWhere} and ${busyStep}
        )
        select
          count(*)::int as count,
          count(distinct run_id)::int as runs_waited,
          ${distSql("wait_ms", "wait", "wait_ms is not null")}
        from w`,
    ),
    // 16. Live waiting snapshot
    readOnlyQuery(
      db,
      sql`
        select
          case
            when ar.state is not null then ar.state->>'roomWaitSince'
            else ar.transcript->>'roomWaitSince'
          end as room_wait_since
        from agent_runs ar
        where ar.org_id = ${orgId}::uuid
          and ar.status in ('queued', 'waiting_input')${agentClause("ar")}${brainClause("ar")}${bgClause("ar")}
          and (
            (ar.state is not null and ar.state ? 'roomWaitSince')
            or (ar.state is null and ar.transcript is not null and ar.transcript ? 'roomWaitSince')
          )`,
    ),
    // 17. Usage totals & hop>=2 tokens
    readOnlyQuery(
      db,
      sql`
        select
          count(*)::int as calls,
          count(*) filter (where u.partial)::int as partial_calls,
          coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), 0)::float8 as total_input_tokens,
          coalesce(sum(u.input_tokens), 0)::float8 as uncached_input_tokens,
          coalesce(sum(u.cache_read_tokens), 0)::float8 as cache_read_tokens,
          coalesce(sum(u.cache_write_tokens), 0)::float8 as cache_write_tokens,
          coalesce(sum(u.output_tokens), 0)::float8 as output_tokens,
          coalesce(sum(u.cost_nano_usd), 0)::float8 as cost_nano_usd,
          count(distinct u.run_id) filter (where ar.hop >= 2)::int as hop_ge2_runs,
          coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens) filter (where ar.hop >= 2), 0)::float8 as hop_ge2_input_tokens
        from usage_records u
        ${usageJoin}
        where ${usageFilter}`,
    ),
    // 18. Per-run input token distribution
    readOnlyQuery(
      db,
      sql`
        with per_run as (
          select
            u.run_id,
            sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens)::float8 as total_input
          from usage_records u
          ${usageJoin}
          where ${usageFilter} and u.run_id is not null
          group by u.run_id
        )
        select ${distSql("total_input", "run_in", "total_input is not null")}
        from per_run`,
    ),
    // 19. Usage by billed_to
    readOnlyQuery(
      db,
      sql`
        select
          u.billed_to,
          count(*)::int as calls,
          coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), 0)::float8 as total_input_tokens,
          coalesce(sum(u.cache_read_tokens), 0)::float8 as cache_read_tokens,
          coalesce(sum(u.output_tokens), 0)::float8 as output_tokens,
          coalesce(sum(u.cost_nano_usd), 0)::float8 as cost_nano_usd
        from usage_records u
        ${usageJoin}
        where ${usageFilter}
        group by u.billed_to
        order by total_input_tokens desc, u.billed_to asc`,
    ),
    // 20. Usage by provider
    readOnlyQuery(
      db,
      sql`
        select
          u.provider,
          count(*)::int as calls,
          coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), 0)::float8 as total_input_tokens,
          coalesce(sum(u.cache_read_tokens), 0)::float8 as cache_read_tokens,
          coalesce(sum(u.output_tokens), 0)::float8 as output_tokens,
          coalesce(sum(u.cost_nano_usd), 0)::float8 as cost_nano_usd
        from usage_records u
        ${usageJoin}
        where ${usageFilter}
        group by u.provider
        order by total_input_tokens desc, u.provider asc`,
    ),
    // 21. Usage by agent
    readOnlyQuery(
      db,
      sql`
        select
          u.agent_id,
          a.handle,
          a.name,
          count(*)::int as calls,
          coalesce(sum(u.input_tokens + u.cache_read_tokens + u.cache_write_tokens), 0)::float8 as total_input_tokens,
          coalesce(sum(u.cache_read_tokens), 0)::float8 as cache_read_tokens,
          coalesce(sum(u.output_tokens), 0)::float8 as output_tokens,
          coalesce(sum(u.cost_nano_usd), 0)::float8 as cost_nano_usd
        from usage_records u
        ${usageJoin}
        left join agents a on a.id = u.agent_id and a.org_id = ${orgId}::uuid
        where ${usageFilter} and u.agent_id is not null
        group by u.agent_id, a.handle, a.name`,
    ),
    // 22. Runs by agent (merged into tokens.byAgent)
    readOnlyQuery(
      db,
      sql`
        select
          ar.agent_id,
          a.handle,
          a.name,
          count(*)::int as runs,
          count(*) filter (where ar.status = 'failed')::int as failed_runs
        from agent_runs ar
        left join agents a on a.id = ar.agent_id and a.org_id = ${orgId}::uuid
        where ${runsWhere}
        group by ar.agent_id, a.handle, a.name`,
    ),
    // 23. Tool error totals
    readOnlyQuery(
      db,
      sql`
        select
          count(*)::int as total_results,
          count(*) filter (where coalesce((s.data->>'isError')::boolean, false))::int as error_count
        from agent_runs ar
        inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'tool_result'
        where ${runsWhere}`,
    ),
    // 24. Top error tools
    readOnlyQuery(
      db,
      sql`
        select
          coalesce(s.data->>'name', 'unknown') as name,
          count(*) filter (where coalesce((s.data->>'isError')::boolean, false))::int as errors,
          count(*)::int as total
        from agent_runs ar
        inner join agent_run_steps s on s.run_id = ar.id and s.kind = 'tool_result'
        where ${runsWhere}
        group by 1
        having count(*) filter (where coalesce((s.data->>'isError')::boolean, false)) > 0
        order by errors desc, 1 asc
        limit 10`,
    ),
  ]);

  // --- Assemble Overview ---
  const ov = rowsOf<Record<string, unknown>>(overviewRes)[0] ?? {};
  const totalRuns = intOf(ov.total_runs);
  const doneRuns = intOf(ov.done_runs);
  const failedRuns = intOf(ov.failed_runs);
  const canceledRuns = intOf(ov.canceled_runs);
  const activeRuns = intOf(ov.active_runs);
  const conversationRuns = intOf(ov.conversation_runs);
  const backgroundRuns = intOf(ov.background_runs);
  const hopGe2Runs = intOf(ov.hop_ge2_runs);
  const terminalTotal = doneRuns + failedRuns + canceledRuns;

  const failureMap = new Map<string, number>();
  for (const row of rowsOf<{ error: string | null; count: number }>(failureRes)) {
    const key = normalizeFailureCode(row.error);
    failureMap.set(key, (failureMap.get(key) ?? 0) + intOf(row.count));
  }
  const topFailureReasons = [...failureMap.entries()]
    .map(([error, count]) => ({ error, count }))
    .sort((a, b) => b.count - a.count || a.error.localeCompare(b.error))
    .slice(0, 10);

  // --- Assemble Sessions ---
  const notPickedUpTotalReasons: Record<string, number> = {};
  let notPickedUpTotalRuns = 0;
  const notPickedUpByBrain = new Map<string, { runs: number; reasons: Record<string, number> }>();
  const notPickedUpByAgentBrain = new Map<string, Record<string, number>>();

  for (const row of rowsOf<{ run_id: string; agent_id: string; brain: string; reasons: unknown }>(notPickedUpRes)) {
    if (!Array.isArray(row.reasons)) continue;
    const valid = [
      ...new Set(row.reasons.filter((x): x is string => typeof x === "string" && ALLOWED_NOT_PICKED_UP.has(x))),
    ];
    if (valid.length === 0) continue;

    notPickedUpTotalRuns += 1;
    let brainBucket = notPickedUpByBrain.get(row.brain);
    if (!brainBucket) {
      brainBucket = { runs: 0, reasons: {} };
      notPickedUpByBrain.set(row.brain, brainBucket);
    }
    brainBucket.runs += 1;

    const abKey = `${row.agent_id}|${row.brain}`;
    let agentReasons = notPickedUpByAgentBrain.get(abKey);
    if (!agentReasons) {
      agentReasons = {};
      notPickedUpByAgentBrain.set(abKey, agentReasons);
    }

    for (const reason of valid) {
      notPickedUpTotalReasons[reason] = (notPickedUpTotalReasons[reason] ?? 0) + 1;
      brainBucket.reasons[reason] = (brainBucket.reasons[reason] ?? 0) + 1;
      agentReasons[reason] = (agentReasons[reason] ?? 0) + 1;
    }
  }

  const mcByBrain = new Map<string, Record<string, unknown>>();
  let mcTotalRow: Record<string, unknown> | undefined;
  for (const row of rowsOf<Record<string, unknown>>(modelCallRes)) {
    if (intOf(row.g_brain) === 1) {
      mcTotalRow = row;
    } else if (typeof row.brain === "string") {
      mcByBrain.set(row.brain, row);
    }
  }

  function buildSessionMetrics(
    runRow: Record<string, unknown> | undefined,
    mcRow: Record<string, unknown> | undefined,
    npRuns: number,
    npReasons: Record<string, number>,
  ): SessionSummaryMetrics {
    const tRuns = intOf(runRow?.total_runs);
    const cRuns = intOf(runRow?.conversation_runs);
    const bRuns = intOf(runRow?.background_runs);
    const rWithSess = intOf(runRow?.runs_with_session);
    const dSess = intOf(runRow?.distinct_sessions);
    const reused = intOf(runRow?.reused_runs);
    const cold = intOf(runRow?.cold_start_runs);
    const convReused = intOf(runRow?.conv_reused_runs);
    const convCold = intOf(runRow?.conv_cold_start_runs);
    const mcSteps = intOf(mcRow?.model_call_steps);
    const withLast = intOf(mcRow?.steps_with_last_ctx);

    return {
      totalRuns: tRuns,
      conversationRuns: cRuns,
      backgroundRuns: bRuns,
      runsWithSession: rWithSess,
      distinctSessions: dSess,
      avgRunsPerSession: avgRatio(rWithSess, dSess),
      reusedRuns: reused,
      coldStartRuns: cold,
      reuseRate: ratio(reused, reused + cold),
      conversationReusedRuns: convReused,
      conversationColdStartRuns: convCold,
      conversationReuseRate: ratio(convReused, convReused + convCold),
      notPickedUpRuns: npRuns,
      notPickedUpReasons: npReasons,
      modelCallSteps: mcSteps,
      stepsWithLastContext: withLast,
      lastContextCoverage: ratio(withLast, mcSteps),
      lastContextOverLimitCount: intOf(mcRow?.over_limit_count),
      lastContextTokens: pickDist(mcRow, "last_ctx"),
      maxContextTokens: pickDist(mcRow, "max_ctx"),
      callsPerTurn: pickDist(mcRow, "calls"),
    };
  }

  let sessionTotalRow: Record<string, unknown> | undefined;
  const sessionBrainRows: Record<string, unknown>[] = [];
  for (const row of rowsOf<Record<string, unknown>>(sessionRunRes)) {
    if (intOf(row.g_brain) === 1) sessionTotalRow = row;
    else if (typeof row.brain === "string") sessionBrainRows.push(row);
  }

  const sessionsTotals = buildSessionMetrics(
    sessionTotalRow,
    mcTotalRow,
    notPickedUpTotalRuns,
    notPickedUpTotalReasons,
  );
  const sessionsByBrain = sessionBrainRows
    .map((row) => {
      const brain = String(row.brain);
      const np = notPickedUpByBrain.get(brain);
      return {
        brain,
        ...buildSessionMetrics(row, mcByBrain.get(brain), np?.runs ?? 0, np?.reasons ?? {}),
      };
    })
    .sort((a, b) => b.totalRuns - a.totalRuns || a.brain.localeCompare(b.brain));

  const sessionsByAgent = rowsOf<Record<string, unknown>>(sessionAgentRes).map((row) => {
    const agentId = String(row.agent_id);
    const brain = String(row.brain);
    const runsWithSession = intOf(row.runs_with_session);
    const distinctSessions = intOf(row.distinct_sessions);
    const convReused = intOf(row.conv_reused_runs);
    const convCold = intOf(row.conv_cold_start_runs);
    return {
      agentId,
      handle: typeof row.handle === "string" ? row.handle : null,
      name: typeof row.name === "string" ? row.name : null,
      brain,
      runsWithSession,
      distinctSessions,
      avgRunsPerSession: avgRatio(runsWithSession, distinctSessions),
      conversationReusedRuns: convReused,
      conversationColdStartRuns: convCold,
      conversationReuseRate: ratio(convReused, convReused + convCold),
      notPickedUpReasons: notPickedUpByAgentBrain.get(`${agentId}|${brain}`) ?? {},
    };
  });

  // --- Assemble Tool-Loading ---
  let tlTotalRow: Record<string, unknown> | undefined;
  const tlBrainRows: Record<string, unknown>[] = [];
  for (const row of rowsOf<Record<string, unknown>>(toolLoadingRes)) {
    if (intOf(row.g_brain) === 1) tlTotalRow = row;
    else if (typeof row.brain === "string") tlBrainRows.push(row);
  }

  const parseSources = (row: Record<string, unknown> | undefined): ToolLoadingSourceCounts =>
    row
      ? {
          judge: intOf(row.src_judge),
          timeout: intOf(row.src_timeout),
          error: intOf(row.src_error),
          none: intOf(row.src_none),
          everyTool: intOf(row.src_every_tool),
          absent: intOf(row.src_absent),
        }
      : emptySources();

  const tlContextSteps = intOf(tlTotalRow?.context_steps);
  const tlJudgeEvaluated = intOf(tlTotalRow?.judge_evaluated);
  const tlJudgeTruncatedExact = intOf(tlTotalRow?.judge_truncated_exact);
  const tlFallbackApplied = intOf(tlTotalRow?.fallback_applied);

  const toolLoading = {
    thresholds: {
      groupCap: DEFAULT_MAX_LOADED_GROUPS,
      softToolCap: DEFAULT_SOFT_MAX_TOOLS,
      judgeThreshold: TOOL_GROUP_THRESHOLD,
    },
    contextStepsWithTools: tlContextSteps,
    sourceCounts: parseSources(tlTotalRow),
    groupsCount: pickDist(tlTotalRow, "groups"),
    toolsCount: pickDist(tlTotalRow, "tools"),
    capHits: {
      groupCapReached: intOf(tlTotalRow?.group_cap_reached),
      groupCapExceeded: intOf(tlTotalRow?.group_cap_exceeded),
      softToolCapReached: intOf(tlTotalRow?.soft_tool_cap_reached),
      softToolCapExceeded: intOf(tlTotalRow?.soft_tool_cap_exceeded),
      judgeEvaluated: tlJudgeEvaluated,
      judgeTruncatedExact: tlJudgeTruncatedExact,
      judgeTruncatedRate: ratio(tlJudgeTruncatedExact, tlJudgeEvaluated),
      fallbackApplied: tlFallbackApplied,
      fallbackRate: ratio(tlFallbackApplied, tlContextSteps),
    },
    byBrain: tlBrainRows
      .map((row) => ({
        brain: String(row.brain),
        contextSteps: intOf(row.context_steps),
        sourceCounts: parseSources(row),
        avgTools: round1(row.tools_avg),
        p90Tools: round1(row.tools_p90),
        avgGroups: round1(row.groups_avg),
        groupCapReached: intOf(row.group_cap_reached),
        judgeTruncatedExact: intOf(row.judge_truncated_exact),
      }))
      .sort((a, b) => b.contextSteps - a.contextSteps || a.brain.localeCompare(b.brain)),
    topJudgeErrors: (() => {
      const merged = new Map<string, number>();
      for (const row of rowsOf<{ reason: string | null; count: number }>(toolLoadingErrRes)) {
        const key = normalizeJudgeErrorReason(row.reason);
        merged.set(key, (merged.get(key) ?? 0) + intOf(row.count));
      }
      return [...merged.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
        .slice(0, 10);
    })(),
  };

  // --- Assemble Stretch Brake ---
  const pauseCardByStretch = new Map<string, string>();
  const cardByReason = { runs: 0, tokens: 0, spend: 0, other: 0 };
  let cardsTotal = 0;
  let cardsPaused = 0;
  let cardsContinued = 0;
  let heldWakeupsTotal = 0;

  for (const row of rowsOf<{
    stretch_id: string;
    card_state: string | null;
    card_reason: string | null;
    held_count: number;
  }>(stretchCardsRes)) {
    cardsTotal += 1;
    if (row.card_state === "paused") cardsPaused += 1;
    else if (row.card_state === "continued") cardsContinued += 1;

    if (row.card_reason === "runs") cardByReason.runs += 1;
    else if (row.card_reason === "tokens") cardByReason.tokens += 1;
    else if (row.card_reason === "spend") cardByReason.spend += 1;
    else cardByReason.other += 1;

    heldWakeupsTotal += intOf(row.held_count);
    if (row.stretch_id) {
      pauseCardByStretch.set(row.stretch_id, row.card_reason ?? "other");
    }
  }

  const toolRefusalByTool = rowsOf<{ name: string | null; count: number }>(stretchRefusalRes).map((r) => ({
    name: sanitizeCode(r.name),
    count: intOf(r.count),
  }));
  const toolRefusalsTotal = toolRefusalByTool.reduce((sum, r) => sum + r.count, 0);

  const hopDistribution = rowsOf<{ hop: number; runs: number }>(hopDistRes).map((r) => ({
    hop: intOf(r.hop),
    runs: intOf(r.runs),
  }));
  const maxHop = hopDistribution.reduce((max, h) => Math.max(max, h.hop), 0);

  const topStretches = rowsOf<{
    stretch_id: string;
    runs: number;
    hop_ge2_runs: number;
    max_hop: number;
    total_input_tokens: number;
  }>(topStretchesRes).map((r) => {
    const pauseReason = pauseCardByStretch.get(r.stretch_id) ?? null;
    return {
      stretchId: r.stretch_id,
      runs: intOf(r.runs),
      hopGe2Runs: intOf(r.hop_ge2_runs),
      maxHop: intOf(r.max_hop),
      totalInputTokens: Math.round(Number(r.total_input_tokens) || 0),
      hasPauseCard: pauseReason !== null,
      pauseReason,
    };
  });

  // --- Assemble Context & Latency ---
  const ctxRow = rowsOf<Record<string, unknown>>(contextRes)[0] ?? {};
  const contextRuns = intOf(ctxRow.context_runs);
  const runsWithWiki = intOf(ctxRow.runs_with_wiki);

  const profRow = rowsOf<{
    profiled_runs: number;
    profiled_claims: number;
    turns_stats: Record<string, unknown> | null;
    stages_stats: { stage: string; count: number; p50: number | null; p90: number | null; max: number | null }[] | null;
    room_wait_stats: Record<string, unknown> | null;
    brain_stats: Record<string, unknown> | null;
  }>(profileRes)[0];

  const turnsStats = profRow?.turns_stats ?? {};
  const brainStats = profRow?.brain_stats ?? {};
  const roomWaitStats = profRow?.room_wait_stats ?? {};
  const runnerTotal = intOf(brainStats.total);
  const runnerWarm = intOf(brainStats.warm);
  const runnerCold = intOf(brainStats.cold);

  const busyRow = rowsOf<Record<string, unknown>>(busyWaitRes)[0] ?? {};

  let liveCount = 0;
  let oldestWaitMs: number | null = null;
  for (const row of rowsOf<{ room_wait_since: string | null }>(liveWaitRes)) {
    if (!row.room_wait_since) continue;
    const rawNum = Number(row.room_wait_since);
    const startedMs = Number.isFinite(rawNum) ? rawNum : Date.parse(row.room_wait_since);
    if (!Number.isFinite(startedMs)) continue;
    liveCount += 1;
    const waitMs = Math.max(0, Math.round(nowMs - startedMs));
    if (oldestWaitMs === null || waitMs > oldestWaitMs) oldestWaitMs = waitMs;
  }

  // --- Assemble Tokens ---
  const ut = rowsOf<Record<string, unknown>>(usageTotalsRes)[0] ?? {};
  const totalInputTokens = Math.round(Number(ut.total_input_tokens) || 0);
  const cacheReadTokens = Math.round(Number(ut.cache_read_tokens) || 0);
  const hopGe2InputTokens = Math.round(Number(ut.hop_ge2_input_tokens) || 0);

  const perRunRow = rowsOf<Record<string, unknown>>(usagePerRunRes)[0] ?? {};

  const agentTokensMap = new Map<
    string,
    {
      agentId: string;
      handle: string | null;
      name: string | null;
      runs: number;
      failedRuns: number;
      calls: number;
      totalInputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
      costNanoUsd: number;
    }
  >();

  for (const row of rowsOf<Record<string, unknown>>(runsByAgentRes)) {
    const agentId = String(row.agent_id);
    agentTokensMap.set(agentId, {
      agentId,
      handle: typeof row.handle === "string" ? row.handle : null,
      name: typeof row.name === "string" ? row.name : null,
      runs: intOf(row.runs),
      failedRuns: intOf(row.failed_runs),
      calls: 0,
      totalInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      costNanoUsd: 0,
    });
  }

  for (const row of rowsOf<Record<string, unknown>>(usageByAgentRes)) {
    const agentId = String(row.agent_id);
    const existing = agentTokensMap.get(agentId) ?? {
      agentId,
      handle: typeof row.handle === "string" ? row.handle : null,
      name: typeof row.name === "string" ? row.name : null,
      runs: 0,
      failedRuns: 0,
      calls: 0,
      totalInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      costNanoUsd: 0,
    };
    existing.calls = intOf(row.calls);
    existing.totalInputTokens = Math.round(Number(row.total_input_tokens) || 0);
    existing.cacheReadTokens = Math.round(Number(row.cache_read_tokens) || 0);
    existing.outputTokens = Math.round(Number(row.output_tokens) || 0);
    existing.costNanoUsd = Math.round(Number(row.cost_nano_usd) || 0);
    agentTokensMap.set(agentId, existing);
  }

  const tokensByAgent = [...agentTokensMap.values()].sort(
    (a, b) => b.totalInputTokens - a.totalInputTokens || b.runs - a.runs || a.agentId.localeCompare(b.agentId),
  );

  // --- Assemble Tool Errors ---
  const teRow = rowsOf<Record<string, unknown>>(toolErrorTotalsRes)[0] ?? {};
  const teTotal = intOf(teRow.total_results);
  const teErrorCount = intOf(teRow.error_count);
  const topErrorTools = rowsOf<{ name: string | null; errors: number; total: number }>(toolErrorTopRes).map((r) => {
    const errors = intOf(r.errors);
    const total = intOf(r.total);
    return {
      name: sanitizeCode(r.name),
      errors,
      total,
      errorRate: ratio(errors, total) ?? 0,
    };
  });

  // --- Assemble Limitations ---
  const limitations: string[] = [];
  if (
    sessionsTotals.modelCallSteps > 0 &&
    sessionsTotals.lastContextCoverage !== null &&
    sessionsTotals.lastContextCoverage < 1
  ) {
    limitations.push(
      `Only ${sessionsTotals.stepsWithLastContext}/${sessionsTotals.modelCallSteps} model_call steps include lastContext (legacy runner rows excluded from lastContextTokens).`,
    );
  }
  const profiledRuns = intOf(profRow?.profiled_runs);
  if (totalRuns > 0 && profiledRuns < totalRuns) {
    limitations.push(
      `Turn and stage timings cover ${profiledRuns}/${totalRuns} runs with saved profiles; unprofiled runs are excluded.`,
    );
  }
  if (tlFallbackApplied > 0) {
    limitations.push(
      `${tlFallbackApplied} tool-loading steps fell back due to judge timeout/error without scores and are excluded from judgeTruncatedExact (see fallbackApplied).`,
    );
  }

  return {
    schemaVersion: "1.0",
    generatedAt: new Date(nowMs).toISOString(),
    orgId,
    window: {
      since: sinceIso,
      until: untilIso,
      hours: resolved.hours,
      filters: {
        agentId: resolved.agentId,
        brain: resolved.brain,
        includeBackground: resolved.includeBackground,
      },
    },
    overview: {
      totalRuns,
      doneRuns,
      failedRuns,
      canceledRuns,
      activeRuns,
      conversationRuns,
      backgroundRuns,
      hopGe2Runs,
      hopGe2Share: ratio(hopGe2Runs, totalRuns),
      terminalFailureRate: ratio(failedRuns, terminalTotal),
      overallFailureRate: ratio(failedRuns, totalRuns),
      turnsPerRun: pickDist(ov, "turns"),
      runDurationMs: pickDist(ov, "run_ms"),
      activeDurationMs: pickDist(ov, "active_ms"),
      topFailureReasons,
    },
    sessions: {
      sessionMaxInputTokens: maxInputTokens,
      totals: sessionsTotals,
      byBrain: sessionsByBrain,
      byAgent: sessionsByAgent,
    },
    toolLoading,
    stretchBrake: {
      activeConfig: {
        runs: STRETCH.runs,
        unattendedRuns: STRETCH.unattendedRuns,
        maxTotalInputTokens: STRETCH.maxTotalInputTokens,
        budgetShare: STRETCH.budgetShare,
      },
      cards: {
        total: cardsTotal,
        paused: cardsPaused,
        continued: cardsContinued,
        byReason: cardByReason,
        heldWakeupsTotal,
        distinctStretches: pauseCardByStretch.size,
      },
      toolRefusals: {
        total: toolRefusalsTotal,
        byTool: toolRefusalByTool,
      },
      hopDistribution,
      maxHop,
      topStretches,
    },
    contextAndLatency: {
      context: {
        contextSteps: intOf(ctxRow.context_steps),
        systemChars: pickDist(ctxRow, "sys"),
        historyMessages: pickDist(ctxRow, "hist"),
        truncatedRuns: intOf(ctxRow.truncated_runs),
        wikiPages: {
          ...pickDist(ctxRow, "wiki"),
          runsWithWiki,
          wikiRunShare: ratio(runsWithWiki, contextRuns),
        },
        memoryItems: pickDist(ctxRow, "mem"),
      },
      turns: {
        profiledRuns,
        profiledClaims: intOf(profRow?.profiled_claims),
        turnCount: intOf(turnsStats.turn_count),
        turnErrorCount: intOf(turnsStats.turn_error_count),
        turnMs: pickDist(turnsStats, "turn_ms"),
        firstEventMs: pickDist(turnsStats, "first_event"),
        firstTextMs: pickDist(turnsStats, "first_text"),
        stageMs: (profRow?.stages_stats ?? []).map((s) => ({
          stage: sanitizeCode(s.stage),
          count: intOf(s.count),
          p50: round1(s.p50),
          p90: round1(s.p90),
          max: round1(s.max),
        })),
        runnerStarts: {
          total: runnerTotal,
          warm: runnerWarm,
          cold: runnerCold,
          warmRate: ratio(runnerWarm, runnerTotal),
          coldInitMs: pickDist(brainStats, "cold_init"),
          warmFirstEventMs: pickDist(brainStats, "warm_fe"),
          coldFirstEventMs: pickDist(brainStats, "cold_fe"),
        },
      },
      queueWait: {
        busyStepWaits: {
          count: intOf(busyRow.count),
          runsWaited: intOf(busyRow.runs_waited),
          ms: pickDist(busyRow, "wait"),
        },
        profileRoomWait: {
          count: intOf(roomWaitStats.count),
          ms: pickDist(roomWaitStats, "rw"),
        },
        liveWaitingSnapshot: {
          count: liveCount,
          oldestWaitMs,
        },
      },
    },
    tokens: {
      totals: {
        calls: intOf(ut.calls),
        partialCalls: intOf(ut.partial_calls),
        totalInputTokens,
        uncachedInputTokens: Math.round(Number(ut.uncached_input_tokens) || 0),
        cacheReadTokens,
        cacheWriteTokens: Math.round(Number(ut.cache_write_tokens) || 0),
        outputTokens: Math.round(Number(ut.output_tokens) || 0),
        cacheHitRate: ratio(cacheReadTokens, totalInputTokens),
        costNanoUsd: Math.round(Number(ut.cost_nano_usd) || 0),
      },
      perRunInputTokens: pickDist(perRunRow, "run_in"),
      hopGe2: {
        runs: intOf(ut.hop_ge2_runs),
        inputTokens: hopGe2InputTokens,
        inputTokenShare: ratio(hopGe2InputTokens, totalInputTokens),
      },
      byBilledTo: rowsOf<Record<string, unknown>>(usageByBilledRes).map((r) => ({
        billedTo: sanitizeCode(String(r.billed_to ?? "unknown")),
        calls: intOf(r.calls),
        totalInputTokens: Math.round(Number(r.total_input_tokens) || 0),
        cacheReadTokens: Math.round(Number(r.cache_read_tokens) || 0),
        outputTokens: Math.round(Number(r.output_tokens) || 0),
        costNanoUsd: Math.round(Number(r.cost_nano_usd) || 0),
      })),
      byProvider: rowsOf<Record<string, unknown>>(usageByProviderRes).map((r) => ({
        provider: sanitizeCode(String(r.provider ?? "unknown")),
        calls: intOf(r.calls),
        totalInputTokens: Math.round(Number(r.total_input_tokens) || 0),
        cacheReadTokens: Math.round(Number(r.cache_read_tokens) || 0),
        outputTokens: Math.round(Number(r.output_tokens) || 0),
        costNanoUsd: Math.round(Number(r.cost_nano_usd) || 0),
      })),
      byAgent: tokensByAgent,
    },
    toolErrors: {
      totalResults: teTotal,
      errorCount: teErrorCount,
      errorRate: ratio(teErrorCount, teTotal),
      topErrorTools,
    },
    limitations,
  };
}
