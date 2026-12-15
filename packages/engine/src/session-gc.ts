import {
  and,
  type Database,
  type Executor,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  schema,
  sql,
} from "@agenteschat/db";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";

const { agentQuestions, agentRuns, agentWorks, approvals } = schema;

/** Days a computer brain session may stay idle before the server forgets its session id (`SESSION_GC_DAYS`). */
export const DEFAULT_SESSION_GC_DAYS = 7;
const DAY_MS = 86_400_000;
const TERMINAL_RUN_STATUSES = ["done", "failed", "canceled"] as const;
const TERMINAL_WORK_STATUSES = ["done", "failed", "canceled"] as const;

/** `SESSION_GC_DAYS`: idle days before a brain session expires (default 7). `0` turns the sweep off. */
export function sessionGcDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SESSION_GC_DAYS?.trim();
  if (!raw) return DEFAULT_SESSION_GC_DAYS;
  if (raw === "0") return 0;
  const days = Number.parseInt(raw, 10);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_SESSION_GC_DAYS;
}

/** `SESSION_GC_DRY_RUN`: `1` only reports what would expire; `0` (default) clears expired session ids. */
export function sessionGcDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SESSION_GC_DRY_RUN?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** One expired computer-brain session, grouped by agent and session id. */
export interface ExpiredBrainSessionCandidate {
  agentId: string;
  brainSessionId: string;
  /** Latest `finished_at`/`updated_at`/`created_at` among the session's runs. */
  lastUsedAt: Date;
  runCount: number;
}

/** The result of reporting (`dryRun`) or clearing expired brain sessions. */
export interface BrainSessionGcResult {
  dryRun: boolean;
  maxAgeDays: number;
  cutoff: Date;
  /** Candidate sessions that met the age cutoff and passed every exclusion rule. */
  expiredSessions: number;
  /** Runs across those candidate sessions. */
  expiredRuns: number;
  /** Sessions whose terminal runs had `brain_session_id` cleared (0 on a dry run). */
  sessionsCleared: number;
  /** `agent_runs` rows changed to `brain_session_id = null` (0 on a dry run). */
  runsCleared: number;
  candidates: ExpiredBrainSessionCandidate[];
}

function resolveMaxAgeDays(maxAgeDays: number | undefined): number {
  if (maxAgeDays === undefined) return sessionGcDays();
  if (!Number.isFinite(maxAgeDays)) return sessionGcDays();
  return Math.max(0, Math.floor(maxAgeDays));
}

/**
 * Step 1 (read-only dry-run report): finds brain sessions whose runs have all ended, whose latest use is older than
 * `maxAgeDays` (default `SESSION_GC_DAYS`, 7 days), and which are not referenced by any active run, unfinished
 * background work, pending approval or open question.
 */
export async function findExpiredBrainSessions(
  db: Executor,
  opts: { now?: Date; maxAgeDays?: number } = {},
): Promise<ExpiredBrainSessionCandidate[]> {
  const maxAgeDays = resolveMaxAgeDays(opts.maxAgeDays);
  if (maxAgeDays <= 0) return [];
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - maxAgeDays * DAY_MS);

  const rows = await db
    .select({
      agentId: agentRuns.agentId,
      brainSessionId: agentRuns.brainSessionId,
      lastUsedAt:
        sql<Date>`max(coalesce(${agentRuns.finishedAt}, ${agentRuns.updatedAt}, ${agentRuns.createdAt}))`.mapWith(
          (value: string | Date) => new Date(value),
        ),
      runCount: sql<number>`count(*)`.mapWith(Number),
    })
    .from(agentRuns)
    .where(isNotNull(agentRuns.brainSessionId))
    .groupBy(agentRuns.agentId, agentRuns.brainSessionId);

  // Strong exclusions (any match protects the session): active runs, unfinished long work, pending approvals,
  // open questions. They are read across every run sharing the session id, not only the grouped agent.
  const [activeRows, workRows, approvalRows, questionRows] = await Promise.all([
    db
      .selectDistinct({ sessionId: agentRuns.brainSessionId })
      .from(agentRuns)
      .where(and(isNotNull(agentRuns.brainSessionId), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]))),
    db
      .selectDistinct({ sessionId: agentRuns.brainSessionId })
      .from(agentRuns)
      .innerJoin(agentWorks, eq(agentWorks.id, agentRuns.workId))
      .where(
        and(
          isNotNull(agentRuns.brainSessionId),
          or(notInArray(agentWorks.status, [...TERMINAL_WORK_STATUSES]), isNull(agentWorks.finishedAt)),
        ),
      ),
    db
      .selectDistinct({ sessionId: agentRuns.brainSessionId })
      .from(approvals)
      .innerJoin(agentRuns, eq(agentRuns.id, approvals.runId))
      .where(and(isNotNull(agentRuns.brainSessionId), eq(approvals.status, "pending"))),
    db
      .selectDistinct({ sessionId: agentRuns.brainSessionId })
      .from(agentQuestions)
      .innerJoin(agentRuns, eq(agentRuns.id, agentQuestions.runId))
      .where(and(isNotNull(agentRuns.brainSessionId), eq(agentQuestions.status, "open"))),
  ]);

  const excluded = new Set<string>();
  for (const list of [activeRows, workRows, approvalRows, questionRows]) {
    for (const row of list) if (row.sessionId) excluded.add(row.sessionId);
  }

  const candidates: ExpiredBrainSessionCandidate[] = [];
  for (const row of rows) {
    const sessionId = row.brainSessionId;
    if (!sessionId || excluded.has(sessionId)) continue;
    const lastUsedAt = row.lastUsedAt instanceof Date ? row.lastUsedAt : new Date(row.lastUsedAt);
    if (!Number.isFinite(lastUsedAt.getTime()) || lastUsedAt.getTime() >= cutoff.getTime()) continue;
    candidates.push({
      agentId: row.agentId,
      brainSessionId: sessionId,
      lastUsedAt,
      runCount: Number(row.runCount) || 0,
    });
  }
  candidates.sort(
    (a, b) =>
      a.lastUsedAt.getTime() - b.lastUsedAt.getTime() ||
      a.agentId.localeCompare(b.agentId) ||
      a.brainSessionId.localeCompare(b.brainSessionId),
  );
  return candidates;
}

/**
 * Step 2: with `dryRun: true`, returns the report from `findExpiredBrainSessions` without writing; otherwise clears
 * `agent_runs.brain_session_id` on the terminal runs of each expired session (no row is deleted and no message or
 * transcript changes), so the next turn starts a clean session instead of resuming a missing one.
 */
export async function expireOldBrainSessions(
  db: Database,
  opts: { now?: Date; maxAgeDays?: number; dryRun?: boolean } = {},
): Promise<BrainSessionGcResult> {
  const maxAgeDays = resolveMaxAgeDays(opts.maxAgeDays);
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - maxAgeDays * DAY_MS);
  const dryRun = opts.dryRun === true;
  if (maxAgeDays <= 0) {
    return {
      dryRun,
      maxAgeDays,
      cutoff,
      expiredSessions: 0,
      expiredRuns: 0,
      sessionsCleared: 0,
      runsCleared: 0,
      candidates: [],
    };
  }

  if (dryRun) {
    const candidates = await findExpiredBrainSessions(db, { now, maxAgeDays });
    return {
      dryRun: true,
      maxAgeDays,
      cutoff,
      expiredSessions: candidates.length,
      expiredRuns: candidates.reduce((sum, candidate) => sum + candidate.runCount, 0),
      sessionsCleared: 0,
      runsCleared: 0,
      candidates,
    };
  }

  const outcome = await db.transaction(async (tx) => {
    const candidates = await findExpiredBrainSessions(tx, { now, maxAgeDays });
    let sessionsCleared = 0;
    let runsCleared = 0;
    for (const candidate of candidates) {
      const cleared = await tx
        .update(agentRuns)
        .set({ brainSessionId: null })
        .where(
          and(
            eq(agentRuns.agentId, candidate.agentId),
            eq(agentRuns.brainSessionId, candidate.brainSessionId),
            inArray(agentRuns.status, [...TERMINAL_RUN_STATUSES]),
          ),
        )
        .returning({ id: agentRuns.id });
      if (cleared.length > 0) {
        sessionsCleared++;
        runsCleared += cleared.length;
      }
    }
    return { candidates, sessionsCleared, runsCleared };
  });

  return {
    dryRun: false,
    maxAgeDays,
    cutoff,
    expiredSessions: outcome.candidates.length,
    expiredRuns: outcome.candidates.reduce((sum, candidate) => sum + candidate.runCount, 0),
    sessionsCleared: outcome.sessionsCleared,
    runsCleared: outcome.runsCleared,
    candidates: outcome.candidates,
  };
}
