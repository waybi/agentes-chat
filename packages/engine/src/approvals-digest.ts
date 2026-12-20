import type { PubSub } from "@agenteschat/adapters";
import {
  and,
  asc,
  type Database,
  type Executor,
  eq,
  gt,
  inArray,
  isNotNull,
  lte,
  or,
  rowsOf,
  schema,
  sql,
} from "@agenteschat/db";
import { activeCoversTo } from "./approval-covers";
import { adminsDecide, decidableBySql, decidingKeys, notifiedIds } from "./approvals";
import { ownsAgentSql } from "./audience";
import { personAgentDmKey } from "./dms";
import { NotFoundError } from "./errors";
import { publishMessageCreated } from "./events";
import { stringsOf } from "./format";
import { type Message, messageView } from "./messages";
import { enqueue } from "./outbox";
import { defineLodiLane } from "./right-hand-lane";
import { readLodiPrefs } from "./right-hand-prefs";
import { type LodiPost, lodiFor, postFromLodi, saidOnce } from "./right-hand-proactive";
import { localDate } from "./rrule";
import { accountInUse } from "./standing";
import { REQUEST_PERMISSION_TOOL } from "./tools/permission";

/**
 * "Resumir aprovações esperando": when several approvals wait on one person, the right hand posts one card in their DM
 * that tells the routine ones from the risky ones. It decides nothing and calls no model.
 *
 * - `queueApprovalsDigest` is called for whoever is told about a new approval. The job runs on the next 10-minute
 *   mark at least 10 minutes away, one job a person and mark, so every approval is looked at 10 to 20 minutes after it
 *   came and a person who decides at once gets no card.
 * - `postApprovalsDigest` is that job. Silent when the person turned it off, when `lodiFor` says no and under
 *   `DIGEST_FROM` waiting. It counts what the person was told about and may decide, never what an admin could decide
 *   silently. A card of the last 12 hours that still lists one of them is rewritten where it stands, the one the
 *   right hand posted there when asked what waits included: the same approvals are never on two of its cards.
 *   Otherwise one new message without a push, at most `DIGEST_A_DAY` a day. It answers whether such a card now holds
 *   what waits on the person: the reminder of asks left unread (`team-watch.ts`) leaves approvals to it only then,
 *   and calls it to get one. The day's card lists no approval for who it sums up for (`digestWaitingOn`).
 * - The card is `{ kind: "approvals", forUserId, params: { approvalIds, why: "", digest: true } }`: ids only, so each
 *   reader's app shows what that reader may see. What is routine is the server's word (`ApprovalView.routine`), and
 *   the card's group button decides through `decideApprovals` with `only: "routine"`, as the person who taps.
 */

export const APPROVALS_DIGEST_JOB = "approvals_digest.post";

const { approvals, messages, organizationMembers, users } = schema;

/** How many must wait on one person before the right hand sums them up. */
export const DIGEST_FROM = 1;
/** An approval blocking a run or mission for longer than this pushes its digest once (per approval and local day). */
export const DIGEST_BLOCKING_AFTER_MS = 4 * 3600_000;
const WAIT_MS = 10 * 60_000;
/** A card older than this is left alone: rewriting it would change something nobody is looking at any more. */
const FRESH_MS = 12 * 3600_000;
const DIGEST_A_DAY = 2;
/** What one card lists at most: what "Aprovar tudo" takes in one call. */
const MAX_ON_CARD = 50;

/** Queues the digest's job for these people, on the next 10-minute mark at least 10 minutes from `now`. */
export async function queueApprovalsDigest(db: Executor, orgId: string, userIds: string[], now = new Date()) {
  const runAt = new Date(Math.ceil((now.getTime() + WAIT_MS) / WAIT_MS) * WAIT_MS);
  for (const userId of new Set(userIds)) {
    await enqueue(db, {
      orgId,
      kind: APPROVALS_DIGEST_JOB,
      payload: { userId },
      runAt,
      dedupeKey: `${APPROVALS_DIGEST_JOB}:${orgId}:${userId}:${runAt.toISOString()}`,
      maxAttempts: 4,
    });
  }
}

/**
 * An approval this person can't have been told about, left out before it is read: an agent's own request (nobody
 * named, not access for good) whose owner is someone else still in the workspace, or whose owner role (ADR 0085,
 * addendum of 2026-11-21) someone else holds and this person doesn't. They alone are told, or who covers them. It
 * keeps an admin's job to their own agents' approvals instead of the whole workspace's.
 */
const toldSomeoneElse = (userId: string) => sql`(${approvals.approvers} is null
  and ${approvals.tool} <> ${REQUEST_PERMISSION_TOOL}
  and ((${approvals.ownerUserId} <> ${userId}
    and exists (select 1 from ${organizationMembers} join ${users} on ${users.id} = ${organizationMembers.userId}
      where ${organizationMembers.orgId} = ${approvals.orgId}
        and ${organizationMembers.userId} = ${approvals.ownerUserId} and ${accountInUse}))
  or (${approvals.ownerRoleId} is not null and not coalesce(${ownsAgentSql("approvals", sql`${userId}::text`)}, false)
    and exists (select 1 from organization_member_roles hr
      join ${organizationMembers} on ${organizationMembers.orgId} = hr.org_id
        and ${organizationMembers.userId} = hr.user_id
      join ${users} on ${users.id} = hr.user_id
      where hr.org_id = ${approvals.orgId} and hr.role_id = ${approvals.ownerRoleId} and ${accountInUse}))))`;

/** The approvals waiting that this person was told about and may decide, oldest first: what the digest sums up. */
export async function digestWaitingOn(db: Database, orgId: string, userId: string, now: Date): Promise<string[]> {
  // Someone who covers another person is told about that person's too: nothing is left out for them. Read on the
  // clock `notifiedIds` reads its covers on.
  const covers = (await activeCoversTo(db, orgId, userId)).length > 0;
  const rows = await db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.orgId, orgId),
        eq(approvals.status, "pending"),
        gt(approvals.expiresAt, now),
        decidableBySql(userId),
        covers ? undefined : sql`not ${toldSomeoneElse(userId)}`,
      ),
    )
    .orderBy(asc(approvals.createdAt))
    .limit(200);
  // Who is told depends on these alone, and most of a person's approvals share them. An access request goes to who
  // manages its own agent (`approverIds`, ADR 0085 addendum of 2026-11-17): its agent is part of what it depends on.
  const toldOf = new Map<string, Promise<string[]>>();
  const mine: string[] = [];
  for (const row of rows) {
    const key = JSON.stringify([
      decidingKeys(row),
      adminsDecide(row),
      adminsDecide(row) ? row.agentId : null,
      row.ownerUserId,
      row.ownerRoleId,
      row.approvers,
      row.requestedByUserId,
      row.highRisk,
    ]);
    const told = toldOf.get(key) ?? notifiedIds(db, row);
    toldOf.set(key, told);
    if ((await told).includes(userId)) mine.push(row.id);
  }
  return mine.slice(0, MAX_ON_CARD);
}

/**
 * The right hand's latest approvals card for this person in their DM with it since `since`, its own digest or the one
 * it posted there when asked: its message, the approvals it lists and the line it gave.
 */
async function lastCard(db: Executor, orgId: string, lodiId: string, userId: string, since: Date) {
  const [row] = rowsOf<{ id: string; ids: unknown; why: unknown }>(
    await db.execute(sql`select id, meta->'actionCard'->'params'->'approvalIds' as ids,
        meta->'actionCard'->'params'->>'why' as why from messages
      where org_id = ${orgId} and author_agent_id = ${lodiId} and created_at > ${since.toISOString()}::timestamptz
        and channel_id = (select id from channels where org_id = ${orgId}
          and dm_key = ${personAgentDmKey(userId, lodiId)})
        and deleted_at is null and meta->'actionCard'->>'kind' = 'approvals'
        and meta->'actionCard'->>'forUserId' = ${userId}
      order by created_at desc limit 1`),
  );
  return row ? { id: row.id, ids: stringsOf(row.ids), why: typeof row.why === "string" ? row.why : "" } : null;
}

const cardOf = (userId: string, approvalIds: string[], why = "") => ({
  kind: "approvals",
  forUserId: userId,
  params: { approvalIds, why, digest: true },
});

/** The waiting approvals that block a run or mission and have waited over `DIGEST_BLOCKING_AFTER_MS`. */
async function blockingWaiting(db: Executor, orgId: string, ids: string[], now: Date): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: approvals.id })
    .from(approvals)
    .where(
      and(
        eq(approvals.orgId, orgId),
        inArray(approvals.id, ids),
        eq(approvals.status, "pending"),
        lte(approvals.createdAt, new Date(now.getTime() - DIGEST_BLOCKING_AFTER_MS)),
        or(isNotNull(approvals.runId), isNotNull(approvals.missionId)),
      ),
    );
  return rows.map((r) => r.id);
}

/**
 * Claims this local day's push for the blocking approvals of one digest post (atomic with the post's transaction).
 * `cardKey`: an existing card pushes at most once a day. True when at least one approval was claimed and, with a
 * card, the card's day was claimed too.
 */
async function claimDigestPush(
  tx: Executor,
  orgId: string,
  day: string,
  blockingIds: string[],
  cardKey?: string,
): Promise<boolean> {
  if (blockingIds.length === 0) return false;
  if (cardKey && !(await saidOnce(tx, orgId, `approvals_digest.push_card:${cardKey}:${day}`))) return false;
  let claimed = false;
  for (const id of blockingIds) if (await saidOnce(tx, orgId, `approvals_digest.push:${id}:${day}`)) claimed = true;
  return claimed;
}

/** The job. True when a card of the last hours holds what waits on the person once it ends. */
export async function postApprovalsDigest(
  deps: { db: Database; pubsub?: PubSub },
  orgId: string,
  payload: Record<string, unknown>,
  now = new Date(),
): Promise<boolean> {
  const { db } = deps;
  const userId = typeof payload.userId === "string" ? payload.userId : "";
  if (!userId) return false;
  // Someone who left since the job was queued has nothing waiting.
  const member = await readLodiPrefs(db, orgId, userId).catch((error) => {
    if (error instanceof NotFoundError) return null;
    throw error;
  });
  if (!member || member.prefs.digestOff) return false;
  const lodi = await lodiFor(db, orgId, userId);
  if (!lodi) return false;
  const waiting = await digestWaitingOn(db, orgId, userId, now);
  if (waiting.length < DIGEST_FROM) return false;
  const blocking = await blockingWaiting(db, orgId, waiting, now);

  const fresh = (tx: Executor) => lastCard(tx, orgId, lodi.id, userId, new Date(now.getTime() - FRESH_MS));
  const open = (card: { ids: string[] } | null) => card?.ids.some((id) => waiting.includes(id)) === true;
  const last = await fresh(db);
  if (last && open(last)) {
    // What was decided on it keeps its line: the card grows by what came since. Past what one card holds, the
    // decided leave first, oldest first, never one still waiting (`waiting` is no longer than a card).
    const all = [...last.ids, ...waiting.filter((id) => !last.ids.includes(id))];
    const settled = all.filter((id) => !waiting.includes(id));
    const dropped = new Set(settled.slice(0, Math.max(0, all.length - MAX_ON_CARD)));
    const ids = all.filter((id) => !dropped.has(id));
    const changed = ids.join() !== last.ids.join();
    if (!changed && blocking.length === 0) return true;
    const day = localDate(now, member.dayTimezone);
    let push = false;
    let updated: Message | null = null;
    await db.transaction(async (tx) => {
      await readLodiPrefs(tx, orgId, userId, true);
      const claimed = await claimDigestPush(tx, orgId, day, blocking, last.id);
      const [current] = await tx
        .select({ meta: messages.meta })
        .from(messages)
        .where(and(eq(messages.orgId, orgId), eq(messages.id, last.id)));
      if (!current) return;
      const meta = { ...current.meta };
      if (changed) meta.actionCard = cardOf(userId, ids, last.why);
      if (claimed) {
        push = true;
        meta.forUserId = userId;
        await enqueue(tx, {
          orgId,
          kind: "notifications.message",
          payload: { messageId: last.id },
          dedupeKey: `notifications.message:${last.id}:digest:${day}`,
          maxAttempts: 4,
        });
      }
      if (changed || claimed) {
        const [row] = await tx
          .update(messages)
          .set({ meta })
          .where(and(eq(messages.orgId, orgId), eq(messages.id, last.id)))
          .returning();
        updated = row ?? null;
      }
    });
    if (updated && deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(updated));
    return push || changed || open(await fresh(db));
  }
  const day = localDate(now, member.dayTimezone);
  /** Takes one of the day's places, inside the post's transaction: a post that fails gives it back. */
  const placeLeft = async (tx: Executor) => {
    for (let n = 1; n <= DIGEST_A_DAY; n++)
      if (await saidOnce(tx, orgId, `approvals_digest.day:${userId}:${day}:${n}`)) return true;
    return false;
  };
  const post: LodiPost = {
    bodyCode: "action_approvals",
    meta: { actionCard: cardOf(userId, waiting) },
    push: false,
    // Another worker posted it meanwhile, or the day's messages are spent. The member's row is locked first, so two
    // workers post one after the other and the second sees the first one's card.
    posted: async (tx) => {
      await readLodiPrefs(tx, orgId, userId, true);
      if (open(await fresh(tx)) || !(await placeLeft(tx))) return true;
      post.push = await claimDigestPush(tx, orgId, day, blocking);
      return false;
    },
    lodi,
  };
  const posted = await postFromLodi(deps, orgId, userId, post);
  // Not posted: another worker's card holds them, or the day's places are spent and none does.
  return posted !== null || open(await fresh(db));
}

export const approvalsDigestLane = defineLodiLane({
  switch: "digest",
  live: true,
  jobs: { [APPROVALS_DIGEST_JOB]: postApprovalsDigest },
});
