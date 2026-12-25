import type { PubSub } from "@agenteschat/adapters";
import { and, type Database, desc, type Executor, eq, gt, inArray, isNull, rowsOf, schema, sql } from "@agenteschat/db";
import { getAgentCached } from "./agents";
import { managesAgent, ownsAgent, REACH_COLUMNS } from "./audience";
import { recordAudit } from "./audit";
import { messageRoot } from "./authority";
import { routineBriefOfRun } from "./background";
import { eligibleChannelAgents, type RunTrigger, startOrJoinRun, takeConsultation } from "./dispatch";
import { isAgentOnlyDm } from "./dms";
import { ForbiddenError } from "./errors";
import { publishChannelEvent, publishMessageCreated } from "./events";
import { getMessage, insertMessage, type Message, messageView } from "./messages";
import { selfWakeSql } from "./notices";
import { resolveNotifications } from "./notifications";
import { recordOperatorEvent } from "./operator-events";
import { can, type Membership } from "./organizations";
import { enqueue } from "./outbox";
import { routineBriefOf } from "./routine-brief";
import { type AgentRun, replyThreadOf } from "./runs";
import type { ToolOutput } from "./tools/types";
import { effectiveAgentBudget } from "./usage";

const { agentConsultations, agentRuns, agents, channels, messages, usageRecords } = schema;

/**
 * A stretch (ADR 0089): the work agents do on their own since a person last acted on it. A person's message opens
 * one (it is its own), and so does work nobody asked for (a routine's report). A run that reads a person's
 * message, answer, approval or secret, and every run Continuar starts, gets a fresh one. Messages and runs carry
 * their stretch next to their hop, so every way agents wake each other is counted.
 *
 * No limit reads words. Agents start at most `runs` runs on their own in one stretch (`unattendedRuns` when nobody
 * asked for the work), consume at most `maxTotalInputTokens` weighted cumulative input tokens across the stretch
 * (`input + cache_write + cache_read * cacheReadWeight`, regardless of `billed_to`, covering subscription plans such
 * as Antigravity) with `maxRawInputTokens` as a hard ceiling on raw input, an agent's own follow-ups wake it at most
 * `selfWakes`
 * times there (a plan's agent has no budget share to stop it), and each agent spends at most `budgetShare` of its
 * monthly budget there. Past any of these, the wake-up is held and one card in the conversation says why, with
 * Continuar. Waiting costs nothing: only runs and API spend count. A crowded computer never lowers these: its line
 * orders and parks turns (ADR 0032 "Calm wakes").
 */
const stretchEnvInt = (name: string, fallback: number, min = 0) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};
const stretchEnvRatio = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : fallback;
};
const stretchEnvBool = (name: string, fallback = false) => {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return fallback;
};
/** A weight in `[0, 1]`: `0` is valid (count only uncached input), anything out of range falls back. */
const stretchEnvWeight = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
};

export const DEFAULT_STRETCH_CACHE_READ_WEIGHT = 0.1;
export const DEFAULT_STRETCH_MAX_RAW_INPUT_TOKENS = 35_000_000;

export const DEFAULT_MAX_DELEGATION_HOPS = 4;

/** Hard cap on cross-agent delegation hops (human = 0 -> agent 1 -> ... -> agent N). */
export function maxDelegationHops(): number {
  return stretchEnvInt("MAX_DELEGATION_HOPS", DEFAULT_MAX_DELEGATION_HOPS, 1);
}

export const STRETCH = {
  get pauseDisabled() {
    return stretchEnvBool("STRETCH_PAUSE_DISABLED", false);
  },
  get runs() {
    return stretchEnvInt("STRETCH_RUNS", 100, 0);
  },
  get unattendedRuns() {
    return stretchEnvInt("STRETCH_UNATTENDED_RUNS", 50, 0);
  },
  get selfWakes() {
    return stretchEnvInt("STRETCH_SELF_WAKES", 50, 0);
  },
  get maxTotalInputTokens() {
    return stretchEnvInt("STRETCH_MAX_INPUT_TOKENS", 0, 0);
  },
  /** How much of each cache read counts against `maxTotalInputTokens`: `1` is the old 1:1 reading, `0` ignores it. */
  get cacheReadWeight() {
    return stretchEnvWeight("STRETCH_CACHE_READ_WEIGHT", DEFAULT_STRETCH_CACHE_READ_WEIGHT);
  },
  /**
   * Hard ceiling on raw cumulative input (`input + cache_write + cache_read`), so a cache-heavy loop can't go on
   * forever on the discounted meter. Unset: `max(35M, maxTotalInputTokens)` while the weighted limit is on, else 0.
   */
  get maxRawInputTokens() {
    const maxWeighted = this.maxTotalInputTokens;
    const fallback = maxWeighted > 0 ? Math.max(DEFAULT_STRETCH_MAX_RAW_INPUT_TOKENS, maxWeighted) : 0;
    const raw = process.env.STRETCH_MAX_RAW_INPUT_TOKENS;
    if (raw === undefined || raw.trim() === "") return fallback;
    return stretchEnvInt("STRETCH_MAX_RAW_INPUT_TOKENS", fallback, 0);
  },
  get budgetShare() {
    return stretchEnvRatio("STRETCH_BUDGET_SHARE", 0.2);
  },
  get maxDelegationHops() {
    return maxDelegationHops();
  },
};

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
 * Whether a stretch is work a person asked for (their message, decision or Continuar opened it) within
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
 * How many links up a chain of questions and hand-offs between agents the walks to where people read go
 * (`peopleRun`, `consultationOrigin`): notes have no depth cap of their own, the stretch bounds them.
 */
export const MAX_HANDOFF_LINKS = 10;

/** The outbox job that posts (or extends) a stretch's pause card. */
export const STRETCH_JOB = "stretch.paused";

/** What a tool that would wake an agent says once its stretch is at its limit. */
export const STRETCH_REFUSAL =
  "You and the other agents did what you may do on your own since a person last wrote. Tell the people here what is done and what is left. They can let you go on.";

/** A message's stretch: the one it carries, else (a root: a person's message, a routine's report) its own id. */
export const stretchOf = (m: Pick<Message, "id" | "stretchId">) => m.stretchId ?? m.id;

/** A run's stretch: the one it carries, else (an older row) its trigger. */
export const runStretchOf = (r: Pick<AgentRun, "stretchId" | "triggerMessageId">) => r.stretchId ?? r.triggerMessageId;

/** Why a stretch holds a wake-up: its runs or total input tokens reached `limit`, or the agent spent `limit`% of its monthly budget. */
export type StretchStop = { reason: "runs" | "spend" | "tokens"; limit: number };

/**
 * Whether one more run of `agentId` that agents started would pass its stretch's limits: the stretch's runs at hop
 * 2 or more (the ones agents or their events started; a person's message starts hop 1), but for those an agent's own
 * timer started (`SELF_WAKE_NOTICES`: no other agent in that loop, only its spend counts), against `STRETCH.runs`, or
 * `STRETCH.unattendedRuns` when nobody asked for the work (an agent wrote the stretch's first message, or it is a
 * routine's brief: what a routine's run starts counts like its report's); for a `selfWake` (the wake-up is its own
 * timer), this agent's timer runs in the stretch against `STRETCH.selfWakes`; weighted cumulative input tokens
 * (`input + cache_write + cache_read * STRETCH.cacheReadWeight`, regardless of `billed_to`) across the stretch against
 * `STRETCH.maxTotalInputTokens`, and raw cumulative input (`input + cache_write + cache_read`) against
 * `STRETCH.maxRawInputTokens`; and
 * this agent's spend on its own such runs, billed to the workspace (a plan costs it nothing), against
 * `STRETCH.budgetShare` of its monthly budget.
 * A wake-up on `triggerId` that already has its run (a redelivered event) is never held.
 */
export async function stretchStop(
  db: Executor,
  orgId: string,
  stretchId: string,
  agentId: string,
  triggerId: string | null = null,
  selfWake = false,
): Promise<StretchStop | null> {
  if (STRETCH.pauseDisabled) return null;
  const [row] = rowsOf<{
    started: boolean;
    runs: number;
    self_wakes: number;
    unattended: boolean;
    uncached_tokens: string | number | null;
    cache_read_tokens: string | number | null;
    spent: string | number | null;
  }>(
    await db.execute(sql`with all_runs as (
        select r.id, r.agent_id, r.hop, r.created_at, exists (select 1 from ${messages} t
            where t.org_id = r.org_id and t.id = r.trigger_message_id and ${selfWakeSql(sql`t`, sql`r.agent_id`)}) as own
        from ${agentRuns} r
        where r.org_id = ${orgId}::uuid and r.stretch_id = ${stretchId}::uuid
      ),
      runs as (select id, agent_id, created_at, own from all_runs where hop >= 2),
      mine as (select id, created_at from runs where agent_id = ${agentId}::uuid)
      select exists (select 1 from ${agentRuns} s where ${triggerId}::uuid is not null
          and s.trigger_message_id = ${triggerId}::uuid and s.agent_id = ${agentId}::uuid) as started,
        (select count(*) from runs where not own)::int as runs,
        (select count(*) from runs where own and agent_id = ${agentId}::uuid)::int as self_wakes,
        ${unattendedSql(orgId, stretchId)} as unattended,
        (select coalesce(sum(u.input_tokens::bigint + coalesce(u.cache_write_tokens, 0)::bigint), 0)
          from ${usageRecords} u
          where u.org_id = ${orgId}::uuid
            and u.created_at >= (select min(created_at) from all_runs)
            and u.run_id in (select id from all_runs)) as uncached_tokens,
        (select coalesce(sum(coalesce(u.cache_read_tokens, 0)::bigint), 0)
          from ${usageRecords} u
          where u.org_id = ${orgId}::uuid
            and u.created_at >= (select min(created_at) from all_runs)
            and u.run_id in (select id from all_runs)) as cache_read_tokens,
        (select sum(u.cost_nano_usd) from ${usageRecords} u
          where u.org_id = ${orgId}::uuid and u.agent_id = ${agentId}::uuid and u.billed_to = 'org'
            and u.created_at >= (select min(created_at) from mine) and u.run_id in (select id from mine)) as spent`),
  );
  if (!row || row.started === true || (row.started as unknown) === "t") return null;
  const yes = (v: unknown) => v === true || v === "t";
  const limit = yes(row.unattended) ? STRETCH.unattendedRuns : STRETCH.runs;
  if (limit > 0 && Number(row.runs) >= limit) return { reason: "runs", limit };
  const selfWakeLimit = STRETCH.selfWakes;
  if (selfWake && selfWakeLimit > 0 && Number(row.self_wakes) >= selfWakeLimit) {
    return { reason: "runs", limit: selfWakeLimit };
  }
  const uncachedTokens = Number(row.uncached_tokens ?? 0);
  const cacheReadTokens = Number(row.cache_read_tokens ?? 0);
  const rawTokens = uncachedTokens + cacheReadTokens;
  const effectiveTokens = Math.round(uncachedTokens + cacheReadTokens * STRETCH.cacheReadWeight);
  const maxTokens = STRETCH.maxTotalInputTokens;
  if (maxTokens > 0 && effectiveTokens >= maxTokens) return { reason: "tokens", limit: maxTokens };
  const maxRawTokens = STRETCH.maxRawInputTokens;
  if (maxRawTokens > 0 && rawTokens >= maxRawTokens) return { reason: "tokens", limit: maxRawTokens };
  const spent = Number(row.spent ?? 0);
  if (spent <= 0) return null;
  const agent = await getAgentCached(db, orgId, agentId);
  if (!agent) return null;
  return spent >= (await effectiveAgentBudget(db, agent)) * STRETCH.budgetShare
    ? { reason: "spend", limit: Math.round(STRETCH.budgetShare * 100) }
    : null;
}

/** A wake-up a stretch's limit holds, as its card job carries it. */
export interface StretchHold {
  stretchId: string;
  /** Where the card goes: the held message's conversation, or the refused run's. */
  channelId: string;
  threadId: string | null;
  /** Who the card is written as: the agent the work stopped at, and its run when one wrote the held message. */
  authorAgentId: string;
  runId: string | null;
  hop: number;
  /** What Continuar starts: this agent on this message (null: on the card). */
  agentId: string;
  messageId: string | null;
  trigger: RunTrigger;
  stop: StretchStop;
  /**
   * The agent the card names, when it isn't `agentId`: a refused tool's wake-up whose agent spent its budget share
   * (the card says whose money it is; Continuar still wakes the agent that was refused).
   */
  stoppedAgentId?: string;
  /** The run the wake-up goes on from: Continuar starts it where that run answered (`placeAfter`, ADR 0214). */
  after?: Pick<AgentRun, "threadRootId" | "replyInThread">;
}

/** Holds a wake-up: the card job, once per stretch, message (or refused run) and agent. */
export async function pauseStretch(tx: Executor, orgId: string, hold: StretchHold) {
  await enqueue(tx, {
    orgId,
    kind: STRETCH_JOB,
    payload: { ...hold },
    dedupeKey: `${STRETCH_JOB}:${hold.stretchId}:${hold.messageId ?? hold.runId}:${hold.agentId}`,
    // The card is the only sign the work stopped: it keeps trying for hours, past a database outage, before giving up.
    maxAttempts: 8,
  });
}

/**
 * What `startOrJoinRun` holds: `agentId` woken by `message` (an agent's, at hop 1 or more) past its stretch. Held
 * inside the agents' private DM, its card goes where the people of this work read: with the run that wrote the
 * message, up the chain (`peopleRun`). Continuar still starts the held run in that DM.
 */
export async function holdOf(
  tx: Executor,
  message: Pick<
    Message,
    "id" | "orgId" | "channelId" | "threadId" | "hop" | "stretchId" | "authorAgentId" | "agentRunId"
  >,
  agentId: string,
  trigger: RunTrigger,
  stop: StretchStop,
  after?: Pick<AgentRun, "threadRootId" | "replyInThread">,
): Promise<StretchHold> {
  const hold: StretchHold = {
    stretchId: stretchOf(message),
    channelId: message.channelId,
    threadId: message.threadId,
    authorAgentId: message.authorAgentId ?? agentId,
    runId: message.agentRunId,
    hop: message.hop,
    agentId,
    messageId: message.id,
    trigger,
    stop,
    ...(after ? { after } : {}),
  };
  const [channel] = await tx
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, message.orgId), eq(channels.id, message.channelId)));
  const [writer] =
    channel && isAgentOnlyDm(channel) && message.agentRunId
      ? await tx
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.orgId, message.orgId), eq(agentRuns.id, message.agentRunId)))
      : [];
  if (!writer) return hold;
  const at = await peopleRun(tx, writer);
  return {
    ...hold,
    channelId: at.channelId,
    threadId: replyThreadOf(at),
    authorAgentId: at.agentId,
    runId: at.id,
    hop: at.hop,
  };
}

type ToolRun = Pick<
  AgentRun,
  | "id"
  | "orgId"
  | "agentId"
  | "channelId"
  | "threadRootId"
  | "triggerMessageId"
  | "replyInThread"
  | "hop"
  | "stretchId"
  | "background"
>;

/**
 * A tool that would wake an agent (`ask_agent`, `tell_agent`: the other one; `follow_up`: this one later) when
 * the stretch is at its limit: the pause card goes out, where the people of this work read (a routine's run: where
 * it reports; its Continuar wakes the agent there again), and the tool is refused. Null: it may go on.
 */
export async function refusedAtLimit(db: Database, run: ToolRun, wakes: string): Promise<ToolOutput | null> {
  const stretchId = runStretchOf(run);
  const stop = await stretchStop(db, run.orgId, stretchId, wakes, null, wakes === run.agentId);
  if (!stop) return null;
  const at = await peopleRun(db, run);
  const report = at.background ? (await routineBriefOfRun(db, at))?.deliverTo : undefined;
  await pauseStretch(db, run.orgId, {
    stretchId,
    channelId: report?.channelId ?? at.channelId,
    threadId: report ? report.threadId : replyThreadOf(at),
    authorAgentId: at.agentId,
    runId: at.id,
    hop: at.hop,
    agentId: at.agentId,
    messageId: null,
    trigger: "mention",
    stop,
    ...(stop.reason === "spend" ? { stoppedAgentId: wakes } : {}),
    // Continuar wakes it again where it answered; a routine's run, where the routine reports.
    ...(report ? {} : { after: { threadRootId: at.threadRootId, replyInThread: at.replyInThread } }),
  });
  return { content: STRETCH_REFUSAL, isError: true, data: { code: "stretch.limit" } };
}

/**
 * The run whose conversation people read: this one, or for a run in the agents' private DM (answering another
 * agent's question or note) the run that asked, up the chain.
 */
async function peopleRun(db: Executor, run: ToolRun): Promise<ToolRun> {
  let at = run;
  for (let i = 0; i < MAX_HANDOFF_LINKS; i++) {
    const [channel] = await db
      .select({ kind: channels.kind, dmKey: channels.dmKey })
      .from(channels)
      .where(and(eq(channels.orgId, at.orgId), eq(channels.id, at.channelId)));
    if (!channel || !isAgentOnlyDm(channel)) return at;
    const trigger = await getMessage(db, at.orgId, at.triggerMessageId);
    const note = (trigger?.meta.agentNote as { runId?: unknown } | undefined)?.runId;
    const [asker] = await db
      .select()
      .from(agentRuns)
      .where(
        typeof note === "string"
          ? and(eq(agentRuns.orgId, at.orgId), eq(agentRuns.id, note))
          : sql`${agentRuns.id} = (select ${agentConsultations.askerRunId} from ${agentConsultations}
              where ${agentConsultations.orgId} = ${at.orgId}::uuid
                and ${agentConsultations.messageId} = ${at.triggerMessageId}::uuid limit 1)`,
      );
    if (!asker) return at;
    at = asker;
  }
  return at;
}

/** `meta.actionCard` of a stretch's pause card (ADR 0089). Only the card job and Continuar write it. */
export interface StretchCard {
  kind: "stretch_paused";
  stretchId: string;
  state: "paused" | "continued";
  /** `runs` or `tokens` once any wake-up stopped at a stretch-wide limit; `spend` while only agents' budget shares held them. */
  reason: "runs" | "spend" | "tokens";
  /** The run or token limit reached; with `spend`, the budget share in percent. */
  limit: number;
  /**
   * Who hears of it and may go on (with the agents' owners and admins): the person behind the work, else the
   * routine's creator.
   */
  forUserId: string | null;
  /** The agents that stopped, in order. */
  agentIds: string[];
  /** What Continuar starts: each agent on the message that would have woken it (null: on this card). */
  /** `threadId` (when `messageId` is null): the thread of the card's channel it was held in (null: the timeline). */
  held: {
    agentId: string;
    messageId: string | null;
    threadId?: string | null;
    trigger: RunTrigger;
    /** The run it goes on from, whose place it starts in (`StretchHold.after`). */
    after?: Pick<AgentRun, "threadRootId" | "replyInThread">;
  }[];
  continuedByUserId: string | null;
  continuedAt: string | null;
}

/** The inbox row of a stretch's pause card (`notifyMessage`), done once someone lets the work go on. */
export const stretchPausedGroup = (stretchId: string) => `stretch_paused:${stretchId}`;

export const stretchCardOf = (meta: Record<string, unknown> | null | undefined): StretchCard | null => {
  const card = meta?.actionCard as Partial<StretchCard> | undefined;
  return card?.kind === "stretch_paused" && typeof card.stretchId === "string" && Array.isArray(card.held)
    ? (card as StretchCard)
    : null;
};

/** One card per stretch: its writers take turns. */
const lockCard = (tx: Executor, stretchId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stretch-card:${stretchId}`}))`);

/** The card's English text (what agents read, and the fallback) and its code for the apps. */
function cardText(card: StretchCard, names: string[]) {
  const who = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "The agents");
  const body =
    card.reason === "spend"
      ? `${who} paused to check with you. ${names.length > 1 ? "Each" : "It"} used ${card.limit}% of the month's budget.`
      : `${who} paused to check with you before going on.`;
  return {
    body,
    meta: {
      bodyCode: card.reason === "spend" ? "stretch_paused_spend" : "stretch_paused_runs",
      // `count`: how many agents (its plural); the apps name them in the reader's language.
      bodyParams: {
        agents: names.join(", "),
        count: names.length,
        ...(card.reason === "spend" ? { percent: card.limit } : {}),
      },
    },
  };
}

/**
 * Who hears of a pause and may go on first: the person behind `messageId`'s work, else its routine's creator (of
 * the report it started from, or of the brief that opened the stretch: work a routine's run started).
 */
async function accountableFor(db: Database, orgId: string, messageId: string, stretchId: string) {
  const root = await messageRoot(db, orgId, messageId);
  if (root.kind === "person") return root.personId;
  if (root.kind !== "routine_report" || !root.backgroundRunId) {
    return routineBriefOf((await getMessage(db, orgId, stretchId))?.meta)?.creatorUserId ?? null;
  }
  const [row] = await db
    .select({ meta: messages.meta })
    .from(agentRuns)
    .innerJoin(messages, and(eq(messages.orgId, agentRuns.orgId), eq(messages.id, agentRuns.triggerMessageId)))
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, root.backgroundRunId)));
  return routineBriefOf(row?.meta)?.creatorUserId ?? null;
}

/**
 * Job `stretch.paused`: the stretch's card for the held wake-up, written as the agent the work stopped at (so the
 * person behind it hears of it, `notifyMessage`), or the card already waiting for this stretch with this wake-up
 * added. One card per stretch, wherever it waits: the ways a wake-up is held place it differently (the held
 * message's conversation, the refused run's reply thread, a long work's own thread, a routine's report), so one
 * stretch held in two of them would otherwise show the same agents' pause twice.
 */
export async function postStretchCard(deps: { db: Database; pubsub?: PubSub }, orgId: string, hold: StretchHold) {
  const { db } = deps;
  const behind = hold.messageId ?? (await runTriggerOf(db, orgId, hold.runId));
  const forUserId = behind ? await accountableFor(db, orgId, behind, hold.stretchId) : null;
  const entry = {
    agentId: hold.agentId,
    messageId: hold.messageId,
    ...(hold.messageId ? {} : { threadId: hold.threadId }),
    trigger: hold.trigger,
    ...(hold.after ? { after: hold.after } : {}),
  };
  const stopped = hold.stoppedAgentId ?? hold.agentId;
  const card = await db.transaction(async (tx) => {
    await lockCard(tx, hold.stretchId);
    // Where it can wait: this hold's channel, or one the stretch's runs work in (by their index, not the meta). A
    // wake-up with no message starts on the card, so only a card in its own channel can hold it.
    const [open] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          hold.messageId
            ? // One list of channels, not `channel = x or channel in (…)`: the planner can't take an OR into the
              // channel index, and read every message of the week instead.
              sql`${messages.channelId} in (select ${hold.channelId}::uuid union
            select ${agentRuns.channelId} from ${agentRuns}
            where ${agentRuns.orgId} = ${orgId}::uuid and ${agentRuns.stretchId} = ${hold.stretchId}::uuid)`
            : eq(messages.channelId, hold.channelId),
          gt(messages.createdAt, new Date(Date.now() - 7 * 86_400_000)),
          isNull(messages.deletedAt),
          sql`${messages.meta}->'actionCard'->>'kind' = 'stretch_paused'`,
          sql`${messages.meta}->'actionCard'->>'stretchId' = ${hold.stretchId}`,
          sql`${messages.meta}->'actionCard'->>'state' = 'paused'`,
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    const was = open ? stretchCardOf(open.meta) : null;
    const next: StretchCard = was
      ? {
          ...was,
          ...(was.reason === "spend" && hold.stop.reason !== "spend"
            ? { reason: hold.stop.reason, limit: hold.stop.limit }
            : {}),
          agentIds: was.agentIds.includes(stopped) ? was.agentIds : [...was.agentIds, stopped],
          held: was.held.some(
            (h) =>
              h.agentId === entry.agentId &&
              h.messageId === entry.messageId &&
              (h.threadId ?? null) === (entry.threadId ?? null),
          )
            ? was.held
            : [...was.held, entry],
        }
      : {
          kind: "stretch_paused",
          stretchId: hold.stretchId,
          state: "paused",
          reason: hold.stop.reason,
          limit: hold.stop.limit,
          forUserId,
          agentIds: [stopped],
          held: [entry],
          continuedByUserId: null,
          continuedAt: null,
        };
    const named = await tx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), inArray(agents.id, next.agentIds)));
    const text = cardText(
      next,
      next.agentIds.flatMap((id) => named.find((a) => a.id === id)?.name ?? []),
    );
    const meta = { ...text.meta, actionCard: next };
    if (open) {
      const [row] = await tx
        .update(messages)
        .set({ body: text.body, meta: { ...open.meta, ...meta } })
        .where(and(eq(messages.orgId, orgId), eq(messages.id, open.id)))
        .returning();
      return row ?? null;
    }
    const author =
      hold.runId !== null
        ? ({ type: "agent", agentId: hold.authorAgentId, runId: hold.runId, hop: hold.hop } as const)
        : ({
            type: "agent",
            agentId: hold.authorAgentId,
            runId: null,
            hop: hold.hop,
            stretchId: hold.stretchId,
          } as const);
    const message = await insertMessage(tx, {
      orgId,
      channelId: hold.channelId,
      threadId: hold.threadId,
      author,
      body: text.body,
      meta,
    });
    // Its run tells the person behind it; the card tells them (or the routine's creator) either way.
    await enqueue(tx, {
      orgId,
      kind: "notifications.message",
      payload: { messageId: message.id },
      dedupeKey: `notifications.message:${message.id}`,
      maxAttempts: 4,
    });
    return message;
  });
  if (card && deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(card));
  return card;
}

async function runTriggerOf(db: Database, orgId: string, runId: string | null) {
  if (!runId) return null;
  const [run] = await db
    .select({ triggerMessageId: agentRuns.triggerMessageId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), eq(agentRuns.id, runId)));
  return run?.triggerMessageId ?? null;
}

/**
 * Continuar on a pause card (`POST …/messages/{id}/answer-now`): the card moves from paused to continued (once:
 * a second press starts nothing), and each held wake-up whose agent is still active there starts at hop 1 in a
 * fresh stretch, past the old one's limits. Who asked, the agents' owners or an admin who manages every one of them
 * (`managesAgent`, ADR 0085 addendum of 2026-11-17), the same people as Continuar under a stopped reply. Audited.
 */
export async function continueStretch(
  deps: { db: Database; pubsub?: PubSub },
  userId: string,
  membership: Membership,
  message: Message,
  card: StretchCard,
): Promise<{ runs: { agentId: string; runId: string }[] }> {
  const { db } = deps;
  const owners = await db
    .select(REACH_COLUMNS)
    .from(agents)
    .where(and(eq(agents.orgId, message.orgId), inArray(agents.id, card.agentIds)));
  const manages =
    owners.length === 0 ? can(membership, "manage_agents") : owners.every((a) => managesAgent(a, userId, membership));
  if (card.forUserId !== userId && !owners.some((a) => ownsAgent(a, userId, membership.roleIds)) && !manages)
    throw new ForbiddenError("Only who asked, the agents' owners or an admin can do this", "run.answer_forbidden");
  const stretchId = Bun.randomUUIDv7();
  const done = await db.transaction(async (tx) => {
    await lockCard(tx, card.stretchId);
    // What it holds now: a wake-up held after the caller read the card may have joined it since.
    const now = stretchCardOf((await getMessage(tx, message.orgId, message.id))?.meta);
    if (now?.state !== "paused") return null;
    const next: StretchCard = {
      ...now,
      state: "continued",
      continuedByUserId: userId,
      continuedAt: new Date().toISOString(),
    };
    const [row] = await tx
      .update(messages)
      .set({ meta: sql`jsonb_set(${messages.meta}, '{actionCard}', ${JSON.stringify(next)}::jsonb)` })
      .where(
        and(
          eq(messages.orgId, message.orgId),
          eq(messages.id, message.id),
          sql`${messages.meta}->'actionCard'->>'state' = 'paused'`,
        ),
      )
      .returning();
    if (!row) return null;
    const runs: AgentRun[] = [];
    const started: { agentId: string; runId: string }[] = [];
    for (const h of next.held) {
      // No message: on the card, in the thread it was held in (the card may wait in another one).
      const trigger = h.messageId
        ? await getMessage(tx, message.orgId, h.messageId)
        : h.threadId === undefined
          ? row
          : { ...row, threadId: h.threadId };
      if (!trigger || trigger.deletedAt) continue;
      const [active] = await eligibleChannelAgents(tx, message.orgId, trigger.channelId, [h.agentId]);
      if (!active) continue;
      const out = await startOrJoinRun(tx, trigger, h.agentId, h.trigger, {
        granted: stretchId,
        ...(h.after ? { after: h.after } : {}),
      });
      if (!out) continue;
      // A question or a note the stretch held is answered by the run that takes it now (ADR 0095).
      await takeConsultation(
        tx,
        { orgId: message.orgId, messageId: trigger.id },
        "created" in out ? out.created.id : out.joined,
      );
      if ("joined" in out) {
        await rerootRun(tx, { id: out.joined }, stretchId);
        // Should that run end before reading it, the run it is handed on to counts in the new stretch, not in the
        // spent one.
        await tx
          .update(messages)
          .set({ stretchId })
          .where(and(eq(messages.orgId, trigger.orgId), eq(messages.id, trigger.id)));
      } else runs.push(out.created);
      started.push({ agentId: h.agentId, runId: "created" in out ? out.created.id : out.joined });
    }
    await recordAudit(tx, {
      orgId: message.orgId,
      actor: { type: "person", id: userId },
      action: "stretch.continued",
      target: { type: "message", id: message.id },
      details: { stretchId: card.stretchId, newStretchId: stretchId, runs: started },
      channelId: message.channelId,
    });
    return { row, runs, started };
  });
  // Already continued (from the card, or another inbox): the row still open is done too.
  await resolveNotifications(deps, message.orgId, { groupKey: stretchPausedGroup(card.stretchId) }).catch(() => 0);
  if (!done) return { runs: [] };
  if (deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(done.row));
  for (const run of done.runs) {
    await publishChannelEvent(deps.pubsub, {
      type: "agent.thinking",
      channelId: run.channelId,
      threadId: replyThreadOf(run),
      agentId: run.agentId,
      runId: run.id,
    });
  }
  return { runs: done.started };
}

/**
 * A person acted on this run's work (it read their message, they decided what it waited on, they let it go on):
 * hop 1 and a fresh stretch, in the row and on `run`, so what it starts from here counts from zero.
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
 * Enforces the hard delegation hop cap (`MAX_DELEGATION_HOPS`, default 4) for `ask_agent` / `tell_agent`.
 * Records a structured `run.hop_limit` operator event when refused.
 */
export async function refusedAtHopLimit(
  db: Executor,
  run: Pick<AgentRun, "id" | "orgId" | "channelId" | "agentId" | "hop">,
  chainLength: number,
  targetAgentId: string,
): Promise<ToolOutput | null> {
  const maxHops = maxDelegationHops();
  if (run.hop < maxHops && chainLength < maxHops) return null;
  await recordOperatorEvent(db, {
    type: "run.hop_limit",
    orgId: run.orgId,
    data: {
      runId: run.id,
      channelId: run.channelId,
      agentId: run.agentId,
      targetAgentId,
      hop: run.hop,
      chainLength,
      maxHops,
      reason: "hop_limit",
    },
  });
  return delegationHopRefusal(Math.max(run.hop, chainLength), maxHops);
}

/**
 * The depth backstop (`AGENT_MAX_HOPS` / `MAX_DELEGATION_HOPS`) holds a message once its hop reaches the
 * effective cap, recording a structured `run.hop_limit` operator event.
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
