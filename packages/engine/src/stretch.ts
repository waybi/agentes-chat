import { type Executor, eq, rowsOf, schema, sql } from "@agenteschat/db";
import type { Message } from "./messages";
import { recordOperatorEvent } from "./operator-events";
import type { AgentRun } from "./runs";

const { agentRuns, messages } = schema;

/**
 * A stretch (ADR 0089): the work agents do on their own since a person last acted on it. A person's message opens
 * one (it is its own), and so does work nobody asked for (a routine's report). A run that reads a person's
 * message, answer, approval or secret gets a fresh one. Messages and runs carry their stretch next to their hop. No
 * count of runs, self-wakes or spend in a stretch holds agents: a stretch only orders a crowded computer's line (work
 * a person asked for lately goes first, ADR 0032 "Calm wakes").
 */

/**
 * How long work a person asked for (a stretch they opened) goes before agents' own in a computer's line
 * (`transcript.roomAsked`, ADR 0032 "Calm wakes").
 */
export const PERSON_ASKED_MS = 4 * 3600_000;

/** Nobody asked for the stretch's work: an agent wrote its first message (not a person-requested mission wake), or it is a routine's brief. */
const unattendedSql = (orgId: string, stretchId: string) => sql`exists (select 1 from ${messages} m
  where m.org_id = ${orgId}::uuid and m.id = ${stretchId}::uuid
    and (m.meta ? 'routineBrief'
      or (m.author_type = 'agent' and coalesce(m.meta->'missionInbox'->>'requestedBy', '') = '')))`;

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

/** Bilingual refusal returned to an agent when a cross-agent delegation hits `maxDelegationHops()`. */
export function delegationHopRefusal(hop: number, maxHops: number): ToolOutput {
  return {
    content: `已达到最大跨 Agent 委派深度限制（当前第 ${hop} 跳，上限 ${maxHops} 跳）。请停止继续委派其他 Agent，立即使用已有信息收尾并向人类汇报当前结论与剩余缺口。 (Delegation hop limit reached: hop ${hop}/${maxHops}. Stop delegating to other agents, wrap up with existing information, and report back to the user.)`,
    isError: true,
    data: { code: "run.hop_limit", reason: "hop_limit", hop, maxHops },
  };
}

/**
 * The depth backstop (`AGENT_MAX_HOPS`) holds a message: agents handing work to each other this many links deep with
 * no person in between. Nothing is posted; the operator hears of it.
 */
export async function hopLimitReached(
  db: Executor,
  message: Pick<Message, "id" | "orgId" | "hop">,
  maxHops = maxDelegationHops(),
): Promise<boolean> {
  const effectiveMax = Math.min(maxHops, maxDelegationHops());
  if (message.hop < effectiveMax) return false;
  await recordOperatorEvent(db, {
    type: "run.hop_limit",
    orgId: message.orgId,
    data: { messageId: message.id, hop: message.hop, maxHops: effectiveMax, reason: "hop_limit" },
  });
  return true;
}

const ACTIVE_STRETCH_STATUSES = ["queued", "running", "waiting_approval", "waiting_input"] as const;

/** Live token usage, hop depth, and stoppable runs for a conversation's current stretch. */
export interface StretchLive {
  active: boolean;
  stretchId: string | null;
  totalInputTokens: number;
  maxTotalInputTokens: number;
  runCount: number;
  activeRuns: number;
  maxHop: number;
  stoppableRunIds: string[];
}

/** Result of stopping an active conversation stretch via the circuit breaker. */
export interface StopStretchResult {
  stoppedCount: number;
  stoppedRunIds: string[];
  stretchId: string | null;
}

/**
 * Read-only live snapshot of the latest/active stretch in a conversation: cumulative input tokens
 * (`input + cache_read + cache_write`), run count, active run count, max hop, and stoppable run ids.
 */
export async function getConversationStretchLive(db: Executor, orgId: string, channelId: string): Promise<StretchLive> {
  const maxTotalInputTokens = STRETCH.maxTotalInputTokens;
  const [activeHead] = await db
    .select({
      id: agentRuns.id,
      stretchId: agentRuns.stretchId,
      triggerMessageId: agentRuns.triggerMessageId,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.channelId, channelId),
        inArray(agentRuns.status, [...ACTIVE_STRETCH_STATUSES]),
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(1);
  const [latestHead] = activeHead
    ? [activeHead]
    : await db
        .select({
          id: agentRuns.id,
          stretchId: agentRuns.stretchId,
          triggerMessageId: agentRuns.triggerMessageId,
        })
        .from(agentRuns)
        .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.channelId, channelId)))
        .orderBy(desc(agentRuns.createdAt))
        .limit(1);
  if (!latestHead) {
    return {
      active: false,
      stretchId: null,
      totalInputTokens: 0,
      maxTotalInputTokens,
      runCount: 0,
      activeRuns: 0,
      maxHop: 0,
      stoppableRunIds: [],
    };
  }
  const stretchId = runStretchOf(latestHead);
  const [summary] = rowsOf<{
    run_count: number | string;
    active_runs: number | string;
    max_hop: number | string | null;
    total_input_tokens: number | string | null;
    stoppable_run_ids: string[] | null;
  }>(
    await db.execute(sql`with stretch_runs as (
        select r.id, r.status, r.hop, r.created_at
        from ${agentRuns} r
        where r.org_id = ${orgId}::uuid
          and (r.stretch_id = ${stretchId}::uuid
            or (r.stretch_id is null and r.trigger_message_id = ${stretchId}::uuid)
            or r.id = ${latestHead.id}::uuid)
      )
      select
        (select count(*) from stretch_runs)::int as run_count,
        (select count(*) from stretch_runs where status in ('queued', 'running', 'waiting_approval', 'waiting_input'))::int as active_runs,
        (select coalesce(max(hop), 0) from stretch_runs)::int as max_hop,
        (select coalesce(array_agg(id::text order by created_at desc), array[]::text[])
          from stretch_runs
          where status in ('queued', 'running', 'waiting_approval', 'waiting_input')) as stoppable_run_ids,
        (select coalesce(sum(u.input_tokens::bigint + coalesce(u.cache_read_tokens, 0)::bigint + coalesce(u.cache_write_tokens, 0)::bigint), 0)
          from ${usageRecords} u
          where u.org_id = ${orgId}::uuid
            and u.created_at >= (select min(created_at) from stretch_runs)
            and u.run_id in (select id from stretch_runs)) as total_input_tokens`),
  );
  const activeRuns = Number(summary?.active_runs ?? 0);
  const stoppableRunIds = Array.isArray(summary?.stoppable_run_ids) ? summary.stoppable_run_ids : [];
  return {
    active: activeRuns > 0,
    stretchId,
    totalInputTokens: Number(summary?.total_input_tokens ?? 0),
    maxTotalInputTokens,
    runCount: Number(summary?.run_count ?? 0),
    activeRuns,
    maxHop: Number(summary?.max_hop ?? 0),
    stoppableRunIds,
  };
}

/**
 * Circuit breaker for a conversation stretch: stops all active runs in the channel and its current stretch
 * (including delegated helper chains marked `chain_stopped`), audited under the requesting user.
 */
export async function stopConversationStretch(
  deps: { db: Database; pubsub?: PubSub },
  userId: string,
  orgId: string,
  channelId: string,
): Promise<StopStretchResult> {
  const { db } = deps;
  const live = await getConversationStretchLive(db, orgId, channelId);
  const channelActive = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.orgId, orgId),
        eq(agentRuns.channelId, channelId),
        inArray(agentRuns.status, [...ACTIVE_STRETCH_STATUSES]),
      ),
    );
  const targetIds = [...new Set([...live.stoppableRunIds, ...channelActive.map((r) => r.id)])];
  if (targetIds.length === 0) {
    return { stoppedCount: 0, stoppedRunIds: [], stretchId: live.stretchId };
  }
  const [{ stopRun }, { stopHelpers }] = await Promise.all([import("./cancel"), import("./consultations")]);
  const rows = await db
    .select({ run: agentRuns, channelKind: channels.kind })
    .from(agentRuns)
    .leftJoin(channels, eq(channels.id, agentRuns.channelId))
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, targetIds)));
  const stoppedSet = new Set<string>();
  for (const { run, channelKind } of rows) {
    await stopHelpers(deps, userId, orgId, run.id, "stretch_stopped").catch(() => []);
    const stopped = await stopRun(
      deps,
      orgId,
      run,
      channelKind,
      { type: "person", id: userId },
      { forAll: true },
    ).catch(() => null);
    if (stopped) stoppedSet.add(stopped.id);
  }
  // Check if stopHelpers canceled any additional child runs in targetIds.
  const after = await db
    .select({ id: agentRuns.id, status: agentRuns.status })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, targetIds)));
  for (const r of after) {
    if (r.status === "canceled") stoppedSet.add(r.id);
  }
  const stoppedRunIds = [...stoppedSet];
  await recordAudit(db, {
    orgId,
    actor: { type: "person", id: userId },
    action: "stretch.stopped",
    target: { type: "channel", id: channelId },
    details: { stretchId: live.stretchId, stoppedRunIds, stoppedCount: stoppedRunIds.length },
    channelId,
  }).catch(() => {});
  return {
    stoppedCount: stoppedRunIds.length,
    stoppedRunIds,
    stretchId: live.stretchId,
  };
}
