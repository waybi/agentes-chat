import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryRateLimiter, type RateLimiter, type RealtimeEvent, userTopic } from "@agenteschat/adapters";
import { type Database, eq, like, lt, schema } from "@agenteschat/db";
import {
  activeLink,
  claimLink,
  confirmLink,
  createOrganization,
  LINK_REQUESTS_PER_DAY,
  listLinks,
  mintLinkCode,
  PENDING_LINK_MS,
  removeLink,
  requestLink,
  SURFACE_CAPS,
  SURFACE_TRIES_PER_SENDER,
  senderTriesKey,
  setSurface,
  sha256,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
let rateLimiter: RateLimiter;
/** The limiter's clock, moved by the tests that cross a window. */
let clock = 0;

const SURFACE = {
  id: "example chat",
  name: "Example Chat",
  openUrl: "https://chat.example.com/open?text={text}",
  only: null,
};

beforeEach(async () => {
  f = await setup({ rightHand: true });
  setSurface(SURFACE);
  clock = Date.now();
  rateLimiter = createMemoryRateLimiter(() => clock);
});
afterEach(async () => {
  setSurface(null);
  await f.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub, rateLimiter, publicUrl: "https://app.example.com/" });
const SENDER = "sender-1001";

const ask = (email = f.owner.email, externalId = SENDER) =>
  requestLink(deps(), { externalId, display: "+1 555 0100", profileName: "Ana A.", email });

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const links = (userId = f.owner.id) =>
  f.db.select().from(schema.surfaceLinks).where(eq(schema.surfaceLinks.userId, userId));
const requests = () =>
  f.db.select().from(schema.verifications).where(like(schema.verifications.identifier, "surface-request:%"));
const emails = async (kind: string) =>
  (await f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "email.send")))
    .map((j) => j.payload as { key: string; to: string[]; template: Record<string, unknown> & { kind: string } })
    .filter((p) => p.template.kind === kind);
/** Two digits that are not `digits`. */
const other = (digits: string) => (digits === "10" ? "11" : "10");

/** What the service gets: the same shape whatever happened, with nothing of the account in it. */
function expectAck(answer: Awaited<ReturnType<typeof ask>>, recorded: boolean) {
  expect(answer.digits).toMatch(/^[1-9]\d$/);
  const left = answer.expiresAt.getTime() - Date.now();
  expect(left).toBeGreaterThan(PENDING_LINK_MS - 5000);
  expect(left).toBeLessThanOrEqual(PENDING_LINK_MS);
  expect(answer.link !== null).toBe(recorded);
}

test("an address with an account: a pending link in its oldest workspace, its digits hashed, and an email to it", async () => {
  await createOrganization(f.db, f.owner.id, { name: "Second", context: "Second." });
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => events.push(e));
  const asked = await ask(`  ${f.owner.email.toUpperCase()} `);
  expectAck(asked, true);
  expect(asked.link).toMatchObject({
    userId: f.owner.id,
    status: "pending",
    externalId: SENDER,
    display: "+1 555 0100",
    profileName: "Ana A.",
    orgId: f.org.id,
  });
  expect(asked.expiresAt.getTime() - (asked.link?.createdAt.getTime() ?? 0)).toBe(PENDING_LINK_MS);
  expect(events).toContainEqual({ type: "surface_link.changed", linkId: asked.link?.id ?? "", status: "pending" });
  expect(await listLinks(f.db, f.owner.id)).toMatchObject([{ id: asked.link?.id, status: "pending", asked: true }]);
  expect(await activeLink(f.db, SENDER)).toBeNull();

  const [request, ...more] = await requests();
  expect(more).toEqual([]);
  expect(request?.identifier).toBe(`surface-request:${asked.link?.id}`);
  expect(request?.value).toBe(sha256(`${asked.link?.id}:${asked.digits}`));
  expect(request?.expiresAt.getTime()).toBeGreaterThan(asked.expiresAt.getTime());

  const [sent, ...extra] = await emails("surface_request");
  expect(extra).toEqual([]);
  expect(sent?.to).toEqual([f.owner.email]);
  // Every field it has: none holds the digits.
  expect(sent?.template).toEqual({
    assistant: expect.anything(),
    kind: "surface_request",
    surface: "Example Chat",
    display: "+1 555 0100",
    locale: "pt-BR",
    url: `https://app.example.com/org/${f.org.id}/settings/notifications?link=1`,
  });
});

test("no account, an account that may not link, or one with no workspace to answer in: the same answer, nothing recorded, no email", async () => {
  expectAck(await ask("nobody@example.com"), false);
  const bea = await addMember(f.db, f.org.id, "member", "bea");
  setSurface({ ...SURFACE, only: [f.owner.email] });
  expectAck(await ask(bea.email, "sender-bea"), false);
  setSurface(SURFACE);
  await f.db.delete(schema.organizationMembers).where(eq(schema.organizationMembers.userId, bea.id));
  expectAck(await ask(bea.email, "sender-bea-2"), false);
  expect(await links()).toEqual([]);
  expect(await links(bea.id)).toEqual([]);
  expect(await requests()).toEqual([]);
  expect(await emails("surface_request")).toEqual([]);
});

test("a server that sends no email records the request and queues none", async () => {
  const asked = await requestLink(
    { db: f.db, rateLimiter },
    { externalId: SENDER, display: null, profileName: null, email: f.owner.email },
  );
  expectAck(asked, true);
  expect(await emails("surface_request")).toEqual([]);
});

test("one request waits per sender and address: the sender's second gets the same answer, records nothing and leaves the first one's digits working", async () => {
  const first = await ask();
  expectAck(await ask(), false);
  expect(await links()).toHaveLength(1);
  expect(await emails("surface_request")).toHaveLength(1);
  const done = await confirmLink(deps(), f.owner.id, first.link?.id ?? "", first.digits);
  expect(done).toMatchObject({ status: "active", asked: false });
});

test("a stranger who asked first for an address doesn't hold it: its person's own request is recorded and confirms", async () => {
  const stranger = await ask(f.owner.email, "sender-stranger");
  expectAck(stranger, true);
  const mine = await ask();
  expectAck(mine, true);
  expect((await links()).map((l) => l.externalId).sort()).toEqual([SENDER, "sender-stranger"]);
  expect(await requests()).toHaveLength(2);
  // Each waits apart, with its own digits: the stranger's are of no use on the person's request.
  const listed = await listLinks(f.db, f.owner.id);
  expect(listed.map((l) => [l.status, l.asked])).toEqual([
    ["pending", true],
    ["pending", true],
  ]);
  const done = await confirmLink(deps(), f.owner.id, mine.link?.id ?? "", mine.digits);
  expect(done).toMatchObject({ status: "active" });
  expect((await activeLink(f.db, SENDER))?.userId).toBe(f.owner.id);
  expect(await activeLink(f.db, "sender-stranger")).toBeNull();
});

test("two requests of one sender for one address at once record exactly one, and two senders' both", async () => {
  const answers = await Promise.all([ask(), ask()]);
  expect(answers.filter((a) => a.link).length).toBe(1);
  expect(await links()).toHaveLength(1);
  expect(await requests()).toHaveLength(1);
  const others = await Promise.all([ask(f.owner.email, "sender-a"), ask(f.owner.email, "sender-b")]);
  expect(others.filter((a) => a.link).length).toBe(2);
  expect(await requests()).toHaveLength(3);
});

test("a sender linked to another account gets the same answer and records nothing", async () => {
  const bea = await addMember(f.db, f.org.id, "member", "bea");
  const { code } = await mintLinkCode(f.db, bea.id, f.org.id);
  const { link } = await claimLink(deps(), { externalId: SENDER, display: null, profileName: null, code });
  await confirmLink(deps(), bea.id, link.id);
  expectAck(await ask(), false);
  expect(await links()).toEqual([]);
});

test("the right digits, typed by the signed-in owner, make the link active: the surface is told and the linked email goes", async () => {
  const bea = await addMember(f.db, f.org.id, "member", "bea");
  const asked = await ask();
  const id = asked.link?.id ?? "";
  // Another account holding the right digits finds no such link, and spends nothing.
  expect(await errorOf(confirmLink(deps(), bea.id, id, asked.digits))).toBe("surface.link_gone");
  expect(await errorOf(removeLink(deps(), bea.id, id))).toBe("surface.link_gone");
  expect(await activeLink(f.db, SENDER)).toBeNull();
  // No digits is not a try.
  expect(await errorOf(confirmLink(deps(), f.owner.id, id))).toBe("surface.digits_needed");
  expect(await errorOf(confirmLink(deps(), f.owner.id, id, ""))).toBe("surface.digits_needed");
  expect(await requests()).toHaveLength(1);
  expect(await activeLink(f.db, SENDER)).toBeNull();

  const done = await confirmLink(deps(), f.owner.id, id, asked.digits);
  expect(done).toMatchObject({ id, status: "active", orgId: f.org.id, asked: false });
  expect((await activeLink(f.db, SENDER))?.userId).toBe(f.owner.id);
  expect(await requests()).toEqual([]);
  const deliveries = await f.db.select().from(schema.surfaceDeliveries);
  expect(deliveries).toMatchObject([{ kind: "linked", linkId: id, orgId: f.org.id }]);
  expect(await emails("surface_linked")).toHaveLength(1);
});

test("one try: wrong digits end the request, and the right ones no longer work", async () => {
  const asked = await ask();
  const id = asked.link?.id ?? "";
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => events.push(e));
  expect(await errorOf(confirmLink(deps(), f.owner.id, id, other(asked.digits)))).toBe("surface.digits_wrong");
  expect(events).toContainEqual({ type: "surface_link.changed", linkId: id, status: "gone" });
  expect(await links()).toEqual([]);
  expect(await requests()).toEqual([]);
  expect(await errorOf(confirmLink(deps(), f.owner.id, id, asked.digits))).toBe("surface.link_gone");
  expect(await activeLink(f.db, SENDER)).toBeNull();
  expect(await f.db.select().from(schema.surfaceDeliveries)).toEqual([]);
  expect(await emails("surface_linked")).toEqual([]);
});

test("a sweep of expired rows at the link's last moment leaves the digits required", async () => {
  const asked = await ask();
  const id = asked.link?.id ?? "";
  // The sweeper's clock may run ahead of the one that judges the link: a minute past the link's end here.
  await f.db
    .delete(schema.verifications)
    .where(lt(schema.verifications.expiresAt, new Date(asked.expiresAt.getTime() + 60_000)));
  expect(await listLinks(f.db, f.owner.id)).toMatchObject([{ id, asked: true }]);
  expect(await errorOf(confirmLink(deps(), f.owner.id, id))).toBe("surface.digits_needed");
  expect(await activeLink(f.db, SENDER)).toBeNull();
});

test("digits typed for a link whose request is no longer on record are refused, whatever they are", async () => {
  const asked = await ask();
  const id = asked.link?.id ?? "";
  await f.db.delete(schema.verifications).where(eq(schema.verifications.identifier, `surface-request:${id}`));
  expect(await errorOf(confirmLink(deps(), f.owner.id, id, asked.digits))).toBe("surface.link_gone");
  expect(await errorOf(confirmLink(deps(), f.owner.id, id, other(asked.digits)))).toBe("surface.link_gone");
  expect(await activeLink(f.db, SENDER)).toBeNull();
  expect(await f.db.select().from(schema.surfaceDeliveries)).toEqual([]);
});

test("a request runs out after 10 minutes: not listed, not confirmed with the right digits, and a new one may be asked", async () => {
  const asked = await ask();
  const id = asked.link?.id ?? "";
  await f.db
    .update(schema.surfaceLinks)
    .set({ createdAt: new Date(Date.now() - PENDING_LINK_MS - 1000) })
    .where(eq(schema.surfaceLinks.id, id));
  expect(await listLinks(f.db, f.owner.id)).toEqual([]);
  expect(await errorOf(confirmLink(deps(), f.owner.id, id, asked.digits))).toBe("surface.link_gone");
  expect(await activeLink(f.db, SENDER)).toBeNull();
  const again = await ask();
  expectAck(again, true);
  expect((await links()).map((l) => l.id)).toEqual([again.link?.id ?? ""]);
});

test("a link made by a typed code asks for no digits", async () => {
  const { code } = await mintLinkCode(f.db, f.owner.id, f.org.id);
  const { link } = await claimLink(deps(), { externalId: SENDER, display: null, profileName: null, code });
  expect(await listLinks(f.db, f.owner.id)).toMatchObject([{ id: link.id, asked: false }]);
  expect((await confirmLink(deps(), f.owner.id, link.id)).status).toBe("active");
});

/** Ends the account's waiting request, so the next one is refused by a limit alone. */
const clearPending = () => f.db.delete(schema.surfaceLinks).where(eq(schema.surfaceLinks.userId, f.owner.id));

test("3 requests a day per sender: the 4th gets the same answer and records nothing", async () => {
  for (let i = 0; i < LINK_REQUESTS_PER_DAY.limit; i++) {
    expectAck(await ask(`nobody-${i}@example.com`), false);
  }
  expectAck(await ask(), false);
  expect(await links()).toEqual([]);
  expect(await emails("surface_request")).toEqual([]);
  // Another sender still may.
  expectAck(await ask(f.owner.email, "sender-other"), true);
});

test("3 emails a day per address, whoever asks: a stranger who spent them doesn't block its person's own request", async () => {
  for (let i = 0; i < LINK_REQUESTS_PER_DAY.limit; i++) {
    expectAck(await ask(f.owner.email, `sender-${i}`), true);
    await clearPending();
  }
  const mine = await ask();
  expectAck(mine, true);
  expect(await emails("surface_request")).toHaveLength(LINK_REQUESTS_PER_DAY.limit);
  // No email came, and it is confirmed in the app like any other.
  const done = await confirmLink(deps(), f.owner.id, mine.link?.id ?? "", mine.digits);
  expect(done).toMatchObject({ status: "active" });
  // The day's window over, a request for the address is emailed again.
  clock += LINK_REQUESTS_PER_DAY.windowMs + 1000;
  expectAck(await ask(f.owner.email, "sender-next-day"), true);
  expect(await emails("surface_request")).toHaveLength(LINK_REQUESTS_PER_DAY.limit + 1);
});

test("a sender asking again while its request waits takes none of the address's emails: its person's own request is still emailed", async () => {
  expectAck(await ask(f.owner.email, "sender-stranger"), true);
  expectAck(await ask(f.owner.email, "sender-stranger"), false);
  expectAck(await ask(f.owner.email, "sender-stranger"), false);
  expect(await emails("surface_request")).toHaveLength(1);
  const mine = await ask();
  expectAck(mine, true);
  const sent = await emails("surface_request");
  expect(sent.map((e) => e.key)).toContain(`surface-request:${mine.link?.id}`);
  expect(sent).toHaveLength(2);
});

test("no limit is counted inside a transaction: the limiter may take a connection of its own", async () => {
  const open = f.db.transaction.bind(f.db);
  let inside = 0;
  const db = Object.assign(Object.create(f.db), {
    transaction: async (...args: Parameters<typeof open>) => {
      inside++;
      try {
        return await open(...args);
      } finally {
        inside--;
      }
    },
  }) as typeof f.db;
  const counted: number[] = [];
  const watched: typeof rateLimiter = {
    ...rateLimiter,
    consume: (...args) => {
      counted.push(inside);
      return rateLimiter.consume(...args);
    },
  };
  const input = { externalId: SENDER, display: null, profileName: null, email: f.owner.email };
  expectAck(await requestLink({ ...deps(), db, rateLimiter: watched }, input), true);
  // The sender's hour, everyone's cap, the sender's day and the address's emails.
  expect(counted).toEqual([0, 0, 0, 0]);
  expect(await emails("surface_request")).toHaveLength(1);
});

test("5 tries an hour per sender, typed codes included: past them a request records nothing, with the same answer", async () => {
  for (let i = 0; i < SURFACE_TRIES_PER_SENDER.limit; i++) {
    await rateLimiter.consume(senderTriesKey(SENDER), SURFACE_TRIES_PER_SENDER);
  }
  expectAck(await ask(), false);
  expect(await links()).toEqual([]);
  // The hour over, the same sender is recorded: the day's count never saw the refused try.
  clock += SURFACE_TRIES_PER_SENDER.windowMs + 1000;
  expectAck(await ask(), true);
});

test("past the cap shared by every sender the bridge is busy, whatever the address", async () => {
  for (let i = 0; i < SURFACE_CAPS.claims.limit; i++) {
    await rateLimiter.consume("surface:all:claims", SURFACE_CAPS.claims);
  }
  expect(await errorOf(ask())).toBe("surface.busy");
  expect(await errorOf(ask("nobody@example.com", "sender-other"))).toBe("surface.busy");
  expect(await links()).toEqual([]);
});

test("a failed query is rethrown without the address it carried", async () => {
  const email = "ana.secret@example.com";
  const broken = {
    select: () => {
      throw new Error(`Failed query: select from users where email = $1\nparams: ${email}`);
    },
  } as unknown as Database;
  const thrown = await requestLink(
    { db: broken, rateLimiter },
    { externalId: SENDER, display: null, profileName: null, email },
  ).catch((error: unknown) => error);
  expect(thrown).toBeInstanceOf(Error);
  const error = thrown as Error;
  expect(`${error.message}\n${error.stack}\n${String(error.cause)}`).not.toContain("ana.secret");
});
