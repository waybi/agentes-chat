import { afterEach, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { createIssue, expireApprovals, registerPushDevice } from "../src";
import { APPROVAL_EXPIRING_SOON_MS } from "../src/approvals";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const HOUR = 3_600_000;
const NOW = new Date("2026-11-06T12:00:00Z");
const deps = () => ({ db: f.db, pubsub: f.pubsub });

let n = 0;
async function ask(over: Partial<typeof schema.approvals.$inferInsert> = {}) {
  n += 1;
  const [row] = await f.db
    .insert(schema.approvals)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: crypto.randomUUID(),
      toolUseId: `use-${n}`,
      tool: "notes_create_page",
      scope: "custom:notes:write",
      params: {},
      actionHash: `hash-${n}`,
      title: `Create page ${n}`,
      ownerUserId: f.owner.id,
      expiresAt: new Date(NOW.getTime() + 24 * HOUR),
      ...over,
    })
    .returning();
  if (!row) throw new Error("no approval");
  return row;
}

test("a pending approval within four hours of its deadline is reminded once; farther or decided ones are not", async () => {
  f = await setup();
  await registerPushDevice(f.db, f.owner.id, {
    token: "ExponentPushToken[ana-expiring-0001]",
    platform: "ios",
    locale: "pt-BR",
  });
  const soon = await ask({ expiresAt: new Date(NOW.getTime() + APPROVAL_EXPIRING_SOON_MS - HOUR) });
  const far = await ask({ expiresAt: new Date(NOW.getTime() + APPROVAL_EXPIRING_SOON_MS + HOUR) });
  const decided = await ask({
    status: "approved",
    decidedAt: new Date(NOW.getTime() - HOUR),
    expiresAt: new Date(NOW.getTime() + HOUR),
  });

  expect(await expireApprovals(deps(), NOW)).toBe(0);
  const rows = await f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.orgId, f.org.id), eq(schema.notifications.kind, "approval")));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    userId: f.owner.id,
    waiting: true,
    latest: { expiresAt: soon.expiresAt.toISOString(), expiringSoon: true },
  });
  expect(rows.some((r) => r.source.approvalId === far.id || r.source.approvalId === decided.id)).toBe(false);
  // The warning does not move the approval's state or use the email reminder's column.
  const [stored] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, soon.id));
  expect(stored).toMatchObject({ status: "pending", remindedAt: null });

  const pushes = () => f.db.select().from(schema.outbox).where(eq(schema.outbox.kind, "push.send"));
  expect(await pushes()).toHaveLength(1);
  expect(await expireApprovals(deps(), new Date(NOW.getTime() + 60_000))).toBe(0);
  expect(await pushes()).toHaveLength(1);
  expect(await f.db.select().from(schema.notifications).where(eq(schema.notifications.kind, "approval"))).toHaveLength(
    1,
  );
});

test("an expired approval leaves a note with its id, redacted title, deadline and how to retry", async () => {
  f = await setup();
  const issue = await createIssue(deps(), { type: "person", userId: f.owner.id }, f.org.id, {
    title: "发布检查",
  });
  const expired = await ask({
    title: `Production release #${issue.number} — key sk-proj-1234567890abcdef1234567890`,
    why: `Needed for ticket #${issue.number}`,
    createdAt: new Date(NOW.getTime() - 5 * HOUR),
    expiresAt: new Date(NOW.getTime() - 60_000),
  });
  expect(await expireApprovals(deps(), NOW)).toBe(1);
  const [stored] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, expired.id));
  expect(stored?.status).toBe("expired");
  const [updated] = await f.db.select().from(schema.issues).where(eq(schema.issues.id, issue.id));
  expect(updated?.conversationChannelId).toBeTruthy();
  const notes = await f.db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.channelId, updated?.conversationChannelId ?? ""));
  const note = notes.find(
    (m) => (m.meta.approvalExpired as { approvalId?: string } | undefined)?.approvalId === expired.id,
  );
  expect(note).toBeTruthy();
  expect(note?.body).toContain(expired.id);
  expect(note?.body).toContain(expired.expiresAt.toISOString());
  expect(note?.body).toContain("重新发起审批");
  expect(note?.body).toContain("Production release");
  expect(note?.body).not.toContain("sk-proj-1234567890abcdef1234567890");
  expect(note?.threadId).toBe(updated?.conversationRootId);
});

test("an expiry with no linked issue still expires silently", async () => {
  f = await setup();
  const noIssue = await ask({
    title: "Release with no ticket #99999",
    expiresAt: new Date(NOW.getTime() - 60_000),
  });
  const noNumber = await ask({
    title: "Release with no ticket",
    why: "No number here either",
    expiresAt: new Date(NOW.getTime() - 60_000),
  });
  expect(await expireApprovals(deps(), NOW)).toBe(2);
  const rows = await f.db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.orgId, f.org.id), eq(schema.approvals.status, "expired")));
  expect(rows.map((r) => r.id).sort()).toEqual([noIssue.id, noNumber.id].sort());
  const notes = await f.db.select().from(schema.messages).where(eq(schema.messages.orgId, f.org.id));
  expect(notes.filter((m) => m.meta.approvalExpired)).toEqual([]);
});
