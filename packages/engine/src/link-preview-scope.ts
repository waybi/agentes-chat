import { writtenUrls } from "@agenteschat/adapters";
import { and, type Database, desc, eq, inArray, isNull, or, type SQL, schema, sql } from "@agenteschat/db";
import { readableChannelIds } from "./channels";
import { linkPreviewKey } from "./link-previews";
import { ownTyped } from "./message-origin";
import { postedBySql } from "./message-place";
import { getMessage, type Message } from "./messages";
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from "./web-tools";

const { agentRunSteps, messages } = schema;

/** Messages before an agent's where a person may have written its link: its thread's, the channel's top-level ones. */
const THREAD_LIMIT = 200;
const CHANNEL_LIMIT = 50;

/** Our web tools, whose `data.urls` are the addresses they found or opened. */
const WEB_TOOLS = [WEB_SEARCH_TOOL, WEB_FETCH_TOOL];
/** Browser tools whose `data.url` is the page the browser shows (others may repeat an address the agent gave). */
const PAGE_TOOLS = ["browser_open", "browser_do", "browser_read"];

/**
 * The words of a message its person typed. Quoted lines repeat someone else's message, and an answer given on an
 * agent's card carries the card's text. A quoted line ends at `\n` (`quoteLines`), not at the other breaks `.` stops at.
 */
const typedWords = (m: Pick<Message, "authorType" | "origin" | "meta" | "body">) =>
  ownTyped(m) && !m.meta.choiceReply && !m.meta.blockReply ? m.body.replace(/^[ \t]*>[^\n]*/gm, "") : "";

/**
 * Whether the server may read `url` for the card under this message (ADR 0278 §8): the person reads the message, the
 * address is in it, and no agent made the address up. A link a person typed counts in their own message, and in
 * someone else's when they typed it before in the same conversation; an agent's also counts when its run got that exact
 * address from a web search or opened it. Anything else a tool returned doesn't: an agent can write an address
 * somewhere and read it back.
 */
export async function mayPreviewLink(
  db: Database,
  userId: string,
  orgId: string,
  messageId: string,
  url: string,
): Promise<boolean> {
  const key = linkPreviewKey(url);
  if (!key) return false;
  const m = await getMessage(db, orgId, messageId);
  if (!m || m.deletedAt || !m.body.includes(url)) return false;
  if (!(await readableChannelIds(db, orgId, userId, [m.channelId])).has(m.channelId)) return false;
  return typedWords(m).includes(url) || (await runReached(db, m, key)) || (await typedBefore(db, m, key));
}

async function runReached(db: Database, m: Message, key: string): Promise<boolean> {
  if (m.authorType !== "agent" || !m.agentRunId) return false;
  const name = sql<string>`${agentRunSteps.data}->>'name'`;
  const steps = await db
    .select({ name, data: sql<{ url?: unknown; urls?: unknown } | null>`${agentRunSteps.data}->'data'` })
    .from(agentRunSteps)
    .where(
      and(
        eq(agentRunSteps.orgId, m.orgId),
        eq(agentRunSteps.runId, m.agentRunId),
        eq(agentRunSteps.kind, "tool_result"),
        inArray(name, [...WEB_TOOLS, ...PAGE_TOOLS]),
        sql`${agentRunSteps.data}->>'isError' is distinct from 'true'`,
      ),
    );
  return steps.some(({ name, data }) => {
    const urls = WEB_TOOLS.includes(name) ? data?.urls : [data?.url];
    return Array.isArray(urls) && urls.some((u) => typeof u === "string" && linkPreviewKey(u) === key);
  });
}

async function typedBefore(db: Database, m: Message, key: string): Promise<boolean> {
  const before = (place: SQL | undefined, limit: number) =>
    db
      .select({ authorType: messages.authorType, origin: messages.origin, meta: messages.meta, body: messages.body })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, m.orgId),
          eq(messages.channelId, m.channelId),
          isNull(messages.deletedAt),
          postedBySql(messages, m),
          place,
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(limit);
  const found = await Promise.all([
    m.threadId ? before(or(eq(messages.id, m.threadId), eq(messages.threadId, m.threadId)), THREAD_LIMIT) : [],
    before(isNull(messages.threadId), CHANNEL_LIMIT),
  ]);
  return found.flat().some((b) => writtenUrls(typedWords(b)).some((u) => linkPreviewKey(u) === key));
}
