import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { insertMessage, openAgentDm } from "@agenteschat/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer({ reply: () => ({ chunks: ["ok"] }) });
});
afterEach(() => t.close());

type StretchLivePayload = {
  active: boolean;
  stretchId: string | null;
  totalInputTokens: number;
  maxTotalInputTokens: number;
  runCount: number;
  activeRuns: number;
  maxHop: number;
  stoppableRunIds: string[];
};

type StopStretchPayload = {
  stoppedCount: number;
  stoppedRunIds: string[];
  stretchId: string | null;
};

test("stretch-live requires session and channel access", async () => {
  const owner = browser(t);
  await signUp(owner, "owner-auth@example.com");
  const { orgId, channelId } = await seedOrg(owner);

  // Unauthenticated request fails with 401.
  const anon = browser(t);
  expect((await anon(`/api/app/organizations/${orgId}/channels/${channelId}/stretch-live`)).status).toBe(401);
  expect((await anon(`/api/app/organizations/${orgId}/channels/${channelId}/stretch-stop`, { json: {} })).status).toBe(
    401,
  );

  // A member who does not belong to a private channel gets 403/404.
  const priv = (await (
    await owner(`/api/app/organizations/${orgId}/channels`, {
      json: { name: "secret-ops", visibility: "private" },
    })
  ).json()) as { id: string };
  const member = await joinByInvitation(t, owner, orgId, "member-no-access@example.com");
  const resLive = await member(`/api/app/organizations/${orgId}/channels/${priv.id}/stretch-live`);
  expect(resLive.status).toBeGreaterThanOrEqual(403);
  const resStop = await member(`/api/app/organizations/${orgId}/channels/${priv.id}/stretch-stop`, { json: {} });
  expect(resStop.status).toBeGreaterThanOrEqual(403);
});

test("stretch-live returns inactive state when no runs exist, then aggregates tokens, hop depth, and stops active runs", async () => {
  const owner = browser(t);
  const me = ((await (await signUp(owner, "owner-live@example.com")).json()) as { user: { id: string } }).user;
  const { orgId, channelId, agentId, credentialId } = await seedOrg(owner);

  const emptyRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/stretch-live`);
  expect(emptyRes.status).toBe(200);
  const empty = (await emptyRes.json()) as StretchLivePayload;
  expect(empty.active).toBe(false);
  expect(empty.stretchId).toBeNull();
  expect(empty.totalInputTokens).toBe(0);
  expect(empty.activeRuns).toBe(0);
  expect(empty.stoppableRunIds).toEqual([]);

  const helper = (await (
    await owner(`/api/app/organizations/${orgId}/agents`, {
      json: {
        name: "Helper",
        handle: "helper",
        instructions: "Helps with deep investigations.",
        credentialId,
      },
    })
  ).json()) as { id: string };

  const rootMsg = await insertMessage(t.db, {
    orgId,
    channelId,
    author: { type: "person", userId: me.id },
    body: "@dev please investigate",
  });
  const stretchId = rootMsg.id;

  const [rootRun] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId,
      channelId,
      threadRootId: rootMsg.id,
      triggerMessageId: rootMsg.id,
      trigger: "mention",
      hop: 1,
      stretchId,
      status: "running",
    })
    .returning();
  if (!rootRun) throw new Error("failed to create root run");

  const dm = await openAgentDm(t.db, orgId, agentId, helper.id);
  const handoffMsg = await insertMessage(t.db, {
    orgId,
    channelId: dm.id,
    author: { type: "agent", agentId, runId: rootRun.id, hop: 1 },
    body: "Please check logs",
  });
  const [childRun] = await t.db
    .insert(schema.agentRuns)
    .values({
      orgId,
      agentId: helper.id,
      channelId: dm.id,
      threadRootId: handoffMsg.id,
      triggerMessageId: handoffMsg.id,
      trigger: "dm",
      hop: 2,
      stretchId,
      status: "running",
    })
    .returning();
  if (!childRun) throw new Error("failed to create child run");

  await t.db.insert(schema.usageRecords).values([
    {
      orgId,
      agentId,
      runId: rootRun.id,
      provider: "antigravity",
      model: "gemini-4-neon-high",
      requestedModel: "gemini-4-neon-high",
      inputTokens: 400_000,
      cacheReadTokens: 600_000,
      cacheWriteTokens: 50_000,
      outputTokens: 1_000,
      costNanoUsd: 0,
      billedTo: "plan",
    },
    {
      orgId,
      agentId: helper.id,
      runId: childRun.id,
      provider: "antigravity",
      model: "gemini-4-neon-high",
      requestedModel: "gemini-4-neon-high",
      inputTokens: 100_000,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      costNanoUsd: 0,
      billedTo: "plan",
    },
  ]);

  const liveRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/stretch-live`);
  expect(liveRes.status).toBe(200);
  const live = (await liveRes.json()) as StretchLivePayload;
  expect(live.active).toBe(true);
  expect(live.stretchId).toBe(stretchId);
  expect(live.totalInputTokens).toBe(1_200_000);
  expect(live.runCount).toBe(2);
  expect(live.activeRuns).toBe(2);
  expect(live.maxHop).toBe(2);
  expect(live.stoppableRunIds.sort()).toEqual([rootRun.id, childRun.id].sort());

  // Trigger circuit breaker via POST .../stretch-stop
  const stopRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/stretch-stop`, { json: {} });
  expect(stopRes.status).toBe(200);
  const stopped = (await stopRes.json()) as StopStretchPayload;
  expect(stopped.stretchId).toBe(stretchId);
  expect(stopped.stoppedCount).toBe(2);
  expect(stopped.stoppedRunIds.sort()).toEqual([rootRun.id, childRun.id].sort());

  // Verify both runs are no longer active
  const afterRuns = await t.db
    .select({ id: schema.agentRuns.id, status: schema.agentRuns.status })
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.stretchId, stretchId));
  expect(afterRuns.every((r) => r.status === "canceled" || r.status === "failed" || r.status === "done")).toBe(true);

  const afterLiveRes = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/stretch-live`);
  expect(afterLiveRes.status).toBe(200);
  const afterLive = (await afterLiveRes.json()) as StretchLivePayload;
  expect(afterLive.active).toBe(false);
  expect(afterLive.activeRuns).toBe(0);
  expect(afterLive.stoppableRunIds).toEqual([]);
});
