import { and, type Executor, eq, rowsOf, schema, sql, tryXactLock } from "@agenteschat/db";
import { insertMessageWithRuns, type Message } from "./messages";
import { recordOperatorEvent } from "./operator-events";
import type { AgentRun } from "./runs";

const { agentRuns, messages, usageRecords } = schema;

/**
 * A stretch (ADR 0089): the work agents do on their own since a person last acted on it. A person's message opens
 * one (it is its own), and so does work nobody asked for (a routine's report). A run that reads a person's
 * message, answer, approval or secret gets a fresh one. Messages and runs carry their stretch next to their hop.
 *
 * Per ADR 0089 (2026-12-20 addendum), run-count/spend caps and the old `StretchCard` UI are gone; per the
 * 2026-12-29 (#673) addendum, a lightweight cardless backend token guard (`stretchTokenStop`) remains available
 * via env knobs (`STRETCH_MAX_INPUT_TOKENS`, `STRETCH_CACHE_READ_WEIGHT`, `STRETCH_MAX_RAW_INPUT_TOKENS`).
 */

/** Default weight applied to `cache_read_tokens` against `STRETCH_MAX_INPUT_TOKENS` (`1` = legacy 1:1, `0` = ignore). */
export const DEFAULT_STRETCH_CACHE_READ_WEIGHT = 0.1;
/** Default raw input hard ceiling (`input + cache_write + cache_read`) when weighted capping is active (Issue #673: 35M → 50M). */
export const DEFAULT_STRETCH_MAX_RAW_INPUT_TOKENS = 50_000_000;

const stretchEnvInt = (name: string, fallback: number, min = 0) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
};

/** A weight in `[0, 1]`: `0` is valid (count only uncached input), anything out of range falls back. */
const stretchEnvWeight = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
};

export const STRETCH = {
  /** Weighted cumulative input cap across one stretch (`STRETCH_MAX_INPUT_TOKENS`; `0` disables). */
  get maxTotalInputTokens() {
    return stretchEnvInt("STRETCH_MAX_INPUT_TOKENS", 0, 0);
  },
  /** How much of each cache read counts against `maxTotalInputTokens`: `0.1` by default, `1` = 1:1, `0` = ignore. */
  get cacheReadWeight() {
    return stretchEnvWeight("STRETCH_CACHE_READ_WEIGHT", DEFAULT_STRETCH_CACHE_READ_WEIGHT);
  },
  /**
   * Hard ceiling on raw cumulative input (`input + cache_write + cache_read`), so a cache-heavy loop cannot run
   * forever on the discounted meter. Unset: `max(50M, maxTotalInputTokens)` while weighted cap is on, else `0`.
   * Explicit `0` disables; explicit `> 0` enforces even when `STRETCH_MAX_INPUT_TOKENS` is `0`.
   */
  get maxRawInputTokens() {
    const maxWeighted = this.maxTotalInputTokens;
    const fallback = maxWeighted > 0 ? Math.max(DEFAULT_STRETCH_MAX_RAW_INPUT_TOKENS, maxWeighted) : 0;
    const raw = process.env.STRETCH_MAX_RAW_INPUT_TOKENS;
    if (raw === undefined || raw.trim() === "") return fallback;
    return stretchEnvInt("STRETCH_MAX_RAW_INPUT_TOKENS", fallback, 0);
  },
};

export interface StretchTokenStop {
  mode: "weighted" | "raw";
  limit: number;
  used: number;
  rawTokens: number;
  weightedTokens: number;
  uncachedTokens: number;
  cacheReadTokens: number;
  cacheReadWeight: number;
}

/** Pure evaluation of stretch cumulative tokens against weighted & raw hard ceilings. */
export function evaluateStretchTokens(
  uncachedTokens: number,
  cacheReadTokens: number,
  limits: { maxTotalInputTokens: number; cacheReadWeight: number; maxRawInputTokens: number } = {
    maxTotalInputTokens: STRETCH.maxTotalInputTokens,
    cacheReadWeight: STRETCH.cacheReadWeight,
    maxRawInputTokens: STRETCH.maxRawInputTokens,
  },
): StretchTokenStop | null {
  const uncached = Math.max(0, Math.round(uncachedTokens));
  const cacheRead = Math.max(0, Math.round(cacheReadTokens));
  const rawTokens = uncached + cacheRead;
  const weightedTokens = Math.round(uncached + cacheRead * limits.cacheReadWeight);
  if (limits.maxTotalInputTokens > 0 && weightedTokens >= limits.maxTotalInputTokens) {
    return {
      mode: "weighted",
      limit: limits.maxTotalInputTokens,
      used: weightedTokens,
      rawTokens,
      weightedTokens,
      uncachedTokens: uncached,
      cacheReadTokens: cacheRead,
      cacheReadWeight: limits.cacheReadWeight,
    };
  }
  if (limits.maxRawInputTokens > 0 && rawTokens >= limits.maxRawInputTokens) {
    return {
      mode: "raw",
      limit: limits.maxRawInputTokens,
      used: rawTokens,
      rawTokens,
      weightedTokens,
      uncachedTokens: uncached,
      cacheReadTokens: cacheRead,
      cacheReadWeight: limits.cacheReadWeight,
    };
  }
  return null;
}

/**
 * Checks whether `stretchId` has reached `STRETCH.maxTotalInputTokens` (weighted) or `STRETCH.maxRawInputTokens`
 * (raw hard cap) across all runs of the stretch regardless of `billed_to` (covering both plan and API brains).
 * Redelivered events whose `(trigger_message_id, agent_id)` run already exists are never held.
 */
export async function stretchTokenStop(
  db: Executor,
  orgId: string,
  stretchId: string,
  triggerId?: string,
  agentId?: string,
): Promise<StretchTokenStop | null> {
  const maxTotalInputTokens = STRETCH.maxTotalInputTokens;
  const maxRawInputTokens = STRETCH.maxRawInputTokens;
  if (maxTotalInputTokens <= 0 && maxRawInputTokens <= 0) return null;
  if (triggerId && agentId) {
    const [existing] = await db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.triggerMessageId, triggerId), eq(agentRuns.agentId, agentId)))
      .limit(1);
    if (existing) return null;
  }
  const [row] = rowsOf<{
    uncached_tokens: string | number | null;
    cache_read_tokens: string | number | null;
  }>(
    await db.execute(sql`with all_runs as (
        select id, created_at from ${agentRuns}
        where org_id = ${orgId}::uuid
          and (stretch_id = ${stretchId}::uuid or (stretch_id is null and trigger_message_id = ${stretchId}::uuid))
      )
      select
        (select coalesce(sum(u.input_tokens::bigint + coalesce(u.cache_write_tokens, 0)::bigint), 0)
          from ${usageRecords} u
          where u.org_id = ${orgId}::uuid
            and u.created_at >= (select min(created_at) from all_runs)
            and u.run_id in (select id from all_runs)) as uncached_tokens,
        (select coalesce(sum(coalesce(u.cache_read_tokens, 0)::bigint), 0)
          from ${usageRecords} u
          where u.org_id = ${orgId}::uuid
            and u.created_at >= (select min(created_at) from all_runs)
            and u.run_id in (select id from all_runs)) as cache_read_tokens`),
  );
  return evaluateStretchTokens(Number(row?.uncached_tokens ?? 0), Number(row?.cache_read_tokens ?? 0), {
    maxTotalInputTokens,
    cacheReadWeight: STRETCH.cacheReadWeight,
    maxRawInputTokens,
  });
}

const formatMillions = (tokens: number) =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(2)}M` : `${tokens.toLocaleString("en-US")}`;

/** Plain-text notice posted once when a stretch hits the backend token ceiling (no action card). */
export function formatStretchTokenNotice(stop: StretchTokenStop): string {
  const detail =
    stop.mode === "raw"
      ? `原始累计输入 ${formatMillions(stop.rawTokens)} / ${formatMillions(stop.limit)}（加权有效输入 ${formatMillions(stop.weightedTokens)}）`
      : `加权有效输入 ${formatMillions(stop.weightedTokens)} / ${formatMillions(stop.limit)}（原始累计输入 ${formatMillions(stop.rawTokens)}）`;
  return `本轮自动续跑已达 Token 保护上限：${detail}，已暂停继续自动唤醒。直接回复一条消息即可开启新一轮继续。`;
}

/**
 * Posts at most one cardless plain-text notice per stretch when `stretchTokenStop` trips, and records the
 * `run.stretch_token_limit` operator event. Returns true if this call posted the notice.
 */
export async function notifyStretchTokenLimit(
  tx: Executor,
  input: {
    orgId: string;
    channelId: string;
    threadId: string | null;
    agentId: string;
    hop: number;
    stretchId: string;
    triggerMessageId: string;
    stop: StretchTokenStop;
  },
): Promise<boolean> {
  await recordOperatorEvent(tx, {
    type: "run.stretch_token_limit",
    orgId: input.orgId,
    data: {
      stretchId: input.stretchId,
      messageId: input.triggerMessageId,
      agentId: input.agentId,
      ...input.stop,
    },
  });
  if (!(await tryXactLock(tx, `stretch-token-guard:${input.stretchId}`))) return false;
  const [already] = rowsOf<{ exists: boolean | string }>(
    await tx.execute(sql`select exists (
      select 1 from ${messages} m
      where m.org_id = ${input.orgId}::uuid
        and m.stretch_id = ${input.stretchId}::uuid
        and m.meta ? 'stretchTokenGuard'
    ) as exists`),
  );
  if (already?.exists === true || already?.exists === "t") return false;
  await insertMessageWithRuns(
    tx,
    {
      orgId: input.orgId,
      channelId: input.channelId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      author: {
        type: "agent",
        agentId: input.agentId,
        runId: null,
        hop: input.hop,
        stretchId: input.stretchId,
      },
      body: formatStretchTokenNotice(input.stop),
      meta: {
        notice: "stretch_token_limit",
        stretchTokenGuard: {
          stretchId: input.stretchId,
          ...input.stop,
        },
      },
    },
    { startRuns: false, handled: true },
  );
  return true;
}

/**
 * How long work a person asked for (a stretch they opened) goes before agents' own in a computer's line
 * (`transcript.roomAsked`, ADR 0032 "Calm wakes").
 */
export const PERSON_ASKED_MS = 4 * 3600_000;

/** Nobody asked for the stretch's work: an agent wrote its first message, or it is a routine's brief. */
const unattendedSql = (orgId: string, stretchId: string) => sql`exists (select 1 from ${messages} m
  where m.org_id = ${orgId}::uuid and m.id = ${stretchId}::uuid and (m.author_type = 'agent' or m.meta ? 'routineBrief'))`;

/**
 * Whether a stretch is work a person asked for (their message or decision opened it) within
 * `PERSON_ASKED_MS`. Stretch ids are UUIDv7: their first 48 bits are when it opened.
 */
export async function personAskedLately(db: Executor, orgId: string, stretchId: string): Promise<boolean> {
  const [row] = rowsOf<{ asked: boolean | string }>(
    await db.execute(sql`select (not ${unattendedSql(orgId, stretchId)}
      and ('x' || left(replace(${stretchId}::text, '-', ''), 12))::bit(48)::bigint > ${Date.now() - PERSON_ASKED_MS}) as asked`),
  );
  return row?.asked === true || row?.asked === "t";
}

/**
 * How many links up a chain of questions and hand-offs between agents the walk to where people read goes
 * (`consultationOrigin`).
 */
export const MAX_HANDOFF_LINKS = 10;

/** A message's stretch: the one it carries, else (a root: a person's message, a routine's report) its own id. */
export const stretchOf = (m: Pick<Message, "id" | "stretchId">) => m.stretchId ?? m.id;

/** A run's stretch: the one it carries, else (an older row) its trigger. */
export const runStretchOf = (r: Pick<AgentRun, "stretchId" | "triggerMessageId">) => r.stretchId ?? r.triggerMessageId;

/**
 * A person acted on this run's work (it read their message, they decided what it waited on):
 * hop 1 and a fresh stretch, in the row and on `run`, so the hop backstop counts from here.
 */
export async function rerootRun(
  db: Executor,
  run: { id: string; hop?: number; stretchId?: string | null },
  stretchId: string,
) {
  await db.update(agentRuns).set({ hop: 1, stretchId }).where(eq(agentRuns.id, run.id));
  run.hop = 1;
  run.stretchId = stretchId;
}

/**
 * The depth backstop (`AGENT_MAX_HOPS`) holds a message: agents handing work to each other this many links deep with
 * no person in between. Nothing is posted; the operator hears of it.
 */
export async function hopLimitReached(
  db: Executor,
  message: Pick<Message, "id" | "orgId" | "hop">,
  maxHops: number,
): Promise<boolean> {
  if (message.hop < maxHops) return false;
  await recordOperatorEvent(db, {
    type: "run.hop_limit",
    orgId: message.orgId,
    data: { messageId: message.id, hop: message.hop },
  });
  return true;
}
