import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import {
  ASK_AGENT_TOOL,
  consultationNotice,
  createAskAgentToolSource,
  DEFAULT_MAX_DELEGATION_HOPS,
  DELEGATION_SUMMARY_MAX,
  delegationHopRefusal,
  delegationSummary,
  enableOperatorEvents,
  getConversationStretchLive,
  handedFor,
  handOffsFrom,
  hopLimitReached,
  insertMessage,
  maxDelegationHops,
  openAgentDm,
  openDm,
  refusedAtHopLimit,
  STRETCH,
  stopConversationStretch,
  TELL_AGENT_TOOL,
  traceHandOff,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;

const ENV_AT_LOAD = process.env.MAX_DELEGATION_HOPS;
beforeAll(() => {
  delete process.env.MAX_DELEGATION_HOPS;
});
afterAll(() => {
  if (ENV_AT_LOAD === undefined) delete process.env.MAX_DELEGATION_HOPS;
  else process.env.MAX_DELEGATION_HOPS = ENV_AT_LOAD;
});

afterEach(async () => {
  delete process.env.MAX_DELEGATION_HOPS;
  enableOperatorEvents(false);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function addAgent(db: Fixture["db"], orgId: string, credentialId: string, name: string, handle: string) {
  const [row] = await db
    .insert(schema.agents)
    .values({
      orgId,
      name,
      handle,
      instructions: `${name} handles ${handle} tasks.`,
      model: "claude-sonnet-4-20250514",
      credentialId,
    })
    .returning();
  if (!row) throw new Error(`failed to insert agent ${handle}`);
  return row;
}

describe("Wave 1: delegation summary truncation & deduplication", () => {
  test("delegationSummary truncates >240 char payloads and appends [ref:<id>]", () => {
    expect(DELEGATION_SUMMARY_MAX).toBe(240);
    const id = "consult-1234";
    const longBody = "A".repeat(400);
    const summary = delegationSummary(longBody, id);
    expect(summary).toContain(`[ref:${id}]`);
    const beforeRef = summary.replace(` [ref:${id}]`, "");
    expect(beforeRef.length).toBeLessThanOrEqual(DELEGATION_SUMMARY_MAX);

    const shortBody = "Check staging logs";
    expect(delegationSummary(shortBody, id)).toBe(`Check staging logs [ref:${id}]`);
  });

  test("consultationNotice truncates long question and attaches [ref:<id>]", () => {
    const id = "consult-notice-1";
    const longQuestion = `Please investigate ${"detail ".repeat(80)}`;
    const notice = consultationNotice(
      {
        id,
        kind: "question",
        status: "answered",
        question: longQuestion,
        answer: "Fixed in staging.",
        askerRunId: "run-1",
        askerAgentId: "agent-1",
        targetAgentId: "agent-2",
      },
      "infra",
    );
    expect(notice.text).toContain(`[ref:${id}]`);
    expect(notice.text.length).toBeLessThan(longQuestion.length);
  });

  test("handOffsFrom and handedFor truncate long bodies and deduplicate repeated entries", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const infra = await addAgent(f.db, f.org.id, f.credential.id, "Infra", "infra");
    const longQuestion = `Investigate production latency spike across clusters: ${"segment ".repeat(60)}`;
    const longAnswer = `Root cause was connection pool exhaustion: ${"evidence ".repeat(60)}`;

    const rootMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev check latency",
    });
    const [askerRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: rootMsg.id,
        trigger: "mention",
        hop: 0,
        status: "done",
      })
      .returning();
    if (!askerRun) throw new Error("missing askerRun");

    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, infra.id);
    const dmMsg1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: askerRun.id, hop: 1 },
      body: longQuestion,
    });
    const dmMsg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: askerRun.id, hop: 1 },
      body: longQuestion,
    });

    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    await f.db.insert(schema.agentConsultations).values([
      {
        id: id1,
        orgId: f.org.id,
        kind: "note",
        askerRunId: askerRun.id,
        askerAgentId: f.agent.id,
        targetAgentId: infra.id,
        forUserId: f.owner.id,
        channelId: dm.id,
        messageId: dmMsg1.id,
        waitId: "w-dup-1",
        status: "answered",
        answeredAt: new Date(),
        question: longQuestion,
        answer: longAnswer,
        chain: [f.agent.id],
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        id: id2,
        orgId: f.org.id,
        kind: "note",
        askerRunId: askerRun.id,
        askerAgentId: f.agent.id,
        targetAgentId: infra.id,
        forUserId: f.owner.id,
        channelId: dm.id,
        messageId: dmMsg2.id,
        waitId: "w-dup-2",
        status: "answered",
        answeredAt: new Date(),
        question: longQuestion,
        answer: longAnswer,
        chain: [f.agent.id],
        expiresAt: new Date(Date.now() + 60_000),
      },
    ]);

    const out = await handOffsFrom(f.db, askerRun);
    expect(out).toHaveLength(1);
    expect(out[0]?.question).toContain("[ref:");
    expect(out[0]?.question.replace(/ \[ref:[^\]]+\]$/, "").length).toBeLessThanOrEqual(DELEGATION_SUMMARY_MAX);
    expect(out[0]?.answer?.replace(/ \[ref:[^\]]+\]$/, "").length).toBeLessThanOrEqual(DELEGATION_SUMMARY_MAX);

    const received = await handedFor(f.db, f.org.id, infra.id, f.owner.id);
    expect(received).toHaveLength(1);
    expect(received[0]?.question).toContain("[ref:");
    expect(received[0]?.question?.replace(/ \[ref:[^\]]+\]$/, "").length).toBeLessThanOrEqual(DELEGATION_SUMMARY_MAX);
  });

  test("traceHandOff folds duplicate hand-offs within window and truncates preview", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const infra = await addAgent(f.db, f.org.id, f.credential.id, "Infra", "infra");
    // Open owner's DM with infra so traceHandOff has a target DM to post into.
    await openDm(f.db, f.owner.id, f.org.id, { agentId: infra.id });

    const rootMsg1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev ask infra to deploy",
    });
    const rootMsg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev ask infra to deploy again",
    });
    const [askerRun1] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: rootMsg1.id,
        triggerMessageId: rootMsg1.id,
        trigger: "mention",
        hop: 0,
      })
      .returning();
    const [askerRun2] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: rootMsg2.id,
        triggerMessageId: rootMsg2.id,
        trigger: "mention",
        hop: 0,
      })
      .returning();
    if (!askerRun1 || !askerRun2) throw new Error("missing asker runs");

    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, infra.id);
    const longTask = `Deploy release candidate v2.5 with full smoke tests: ${"step ".repeat(80)}`;
    const dmMsg1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: askerRun1.id, hop: 1 },
      body: longTask,
    });
    const dmMsg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: askerRun2.id, hop: 1 },
      body: longTask,
    });

    const [row1] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        kind: "note",
        askerRunId: askerRun1.id,
        askerAgentId: f.agent.id,
        targetAgentId: infra.id,
        channelId: dm.id,
        messageId: dmMsg1.id,
        waitId: "w-trace-1",
        question: longTask,
        chain: [f.agent.id],
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning();
    const [row2] = await f.db
      .insert(schema.agentConsultations)
      .values({
        orgId: f.org.id,
        kind: "note",
        askerRunId: askerRun2.id,
        askerAgentId: f.agent.id,
        targetAgentId: infra.id,
        channelId: dm.id,
        messageId: dmMsg2.id,
        waitId: "w-trace-2",
        question: longTask,
        chain: [f.agent.id],
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning();
    if (!row1 || !row2) throw new Error("missing consultation rows");

    const first = await traceHandOff(f.db, row1);
    const second = await traceHandOff(f.db, row2);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(first?.body).toContain(`[ref:${row1.id}]`);
    expect(first?.body.length).toBeLessThan(longTask.length);
  });
});

describe("Wave 2: hard 4-hop delegation depth cap", () => {
  test("MAX_DELEGATION_HOPS defaults to 4 and honors env override with min 1", () => {
    expect(DEFAULT_MAX_DELEGATION_HOPS).toBe(4);
    expect(maxDelegationHops()).toBe(4);
    expect(STRETCH.maxDelegationHops).toBe(4);

    process.env.MAX_DELEGATION_HOPS = "6";
    expect(maxDelegationHops()).toBe(6);

    process.env.MAX_DELEGATION_HOPS = "1";
    expect(maxDelegationHops()).toBe(1);

    process.env.MAX_DELEGATION_HOPS = "0";
    expect(maxDelegationHops()).toBe(DEFAULT_MAX_DELEGATION_HOPS);
  });

  test("delegationHopRefusal returns bilingual CN/EN error and structured run.hop_limit payload", () => {
    const refusal = delegationHopRefusal(4, 4);
    expect(refusal.isError).toBe(true);
    expect(refusal.content).toContain("Delegation hop limit reached");
    expect(refusal.content).toContain("已达到最大跨 Agent 委派深度限制");
    expect(refusal.data).toMatchObject({
      code: "run.hop_limit",
      reason: "hop_limit",
      hop: 4,
      maxHops: 4,
    });
  });

  test("ask_agent and tell_agent allow hops 1-3, refuse hop 4 with operator event, and exempt heads_up", async () => {
    enableOperatorEvents(true);
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const infra = await addAgent(f.db, f.org.id, f.credential.id, "Infra", "infra");

    const rootMsg1 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev coordinate release",
    });
    const rootMsg2 = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev coordinate release step 4",
    });

    // Hop 3 (< 4): refusedAtHopLimit returns null (allowed).
    const [hop3Run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: rootMsg1.id,
        triggerMessageId: rootMsg1.id,
        trigger: "dm",
        hop: 3,
        stretchId: rootMsg1.id,
        status: "running",
      })
      .returning();
    if (!hop3Run) throw new Error("missing hop3Run");
    expect(await refusedAtHopLimit(f.db, hop3Run, 3, infra.id)).toBeNull();

    // Hop 4 (>= 4): ask_agent and tell_agent are refused and emit run.hop_limit operator event.
    const [hop4Run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: rootMsg2.id,
        triggerMessageId: rootMsg2.id,
        trigger: "dm",
        hop: 4,
        stretchId: rootMsg2.id,
        status: "running",
      })
      .returning();
    if (!hop4Run) throw new Error("missing hop4Run");

    const toolCtx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: hop4Run.id,
      channelId: f.general.id,
      threadId: null,
      threadRootId: rootMsg2.id,
      replyInThread: false,
      triggerMessageId: rootMsg2.id,
      triggerUserId: f.owner.id,
      hop: 4,
      stretchId: rootMsg2.id,
      scopes: new Set<string>(),
    };
    const source = createAskAgentToolSource({ pubsub: f.pubsub });
    const tools = await source.tools(toolCtx);
    const askTool = tools.find((t) => t.name === ASK_AGENT_TOOL);
    const tellTool = tools.find((t) => t.name === TELL_AGENT_TOOL);
    if (!askTool || !tellTool) throw new Error("missing consultation tools");

    const askRes = await askTool.execute({ agent: "infra", question: "Can you verify this?" }, toolCtx);
    expect(askRes.isError).toBe(true);
    expect(askRes.content).toContain("已达到最大跨 Agent 委派深度限制");
    expect(askRes.data).toMatchObject({ code: "run.hop_limit", reason: "hop_limit", hop: 4, maxHops: 4 });

    const tellRes = await tellTool.execute({ agent: "infra", message: "Please deploy now" }, toolCtx);
    expect(tellRes.isError).toBe(true);
    expect(tellRes.data).toMatchObject({ code: "run.hop_limit", reason: "hop_limit" });

    // heads_up: true bypasses hop cap and delivers normally.
    const headsUpRes = await tellTool.execute(
      { agent: "infra", message: "FYI deploy is done", heads_up: true },
      toolCtx,
    );
    expect(headsUpRes.isError).toBeFalsy();

    const events = await f.db
      .select()
      .from(schema.operatorEvents)
      .where(eq(schema.operatorEvents.type, "run.hop_limit"));
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0]?.data).toMatchObject({ reason: "hop_limit", maxHops: 4 });
  });

  test("hopLimitReached enforces Math.min(maxHops, maxDelegationHops())", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const rootMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev loop check",
    });

    expect(await hopLimitReached(f.db, { orgId: f.org.id, id: rootMsg.id, hop: 3 }, 10)).toBe(false);
    expect(await hopLimitReached(f.db, { orgId: f.org.id, id: rootMsg.id, hop: 4 }, 10)).toBe(true);
  });
});

describe("Wave 3: getConversationStretchLive & stopConversationStretch", () => {
  test("aggregates input+cache tokens across stretch and stops all active runs + open consultations", async () => {
    f = await setup({ reply: () => ({ chunks: ["ok"] }) });
    const infra = await addAgent(f.db, f.org.id, f.credential.id, "Infra", "infra");

    const empty = await getConversationStretchLive(f.db, f.org.id, f.general.id);
    expect(empty.active).toBe(false);
    expect(empty.totalInputTokens).toBe(0);

    const rootMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev run analysis",
    });
    const stretchId = rootMsg.id;

    const [r1] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: rootMsg.id,
        triggerMessageId: rootMsg.id,
        trigger: "mention",
        hop: 1,
        stretchId,
        status: "running",
      })
      .returning();
    const dm = await openAgentDm(f.db, f.org.id, f.agent.id, infra.id);
    const dmMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "agent", agentId: f.agent.id, runId: r1?.id ?? null, hop: 1, stretchId },
      body: "Check metrics",
    });
    const [r2] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: infra.id,
        channelId: dm.id,
        threadRootId: dmMsg.id,
        triggerMessageId: dmMsg.id,
        trigger: "dm",
        hop: 2,
        stretchId,
        status: "queued",
      })
      .returning();
    if (!r1 || !r2) throw new Error("missing runs");

    await f.db.insert(schema.agentConsultations).values({
      orgId: f.org.id,
      kind: "question",
      askerRunId: r1.id,
      askerAgentId: f.agent.id,
      targetAgentId: infra.id,
      channelId: dm.id,
      messageId: dmMsg.id,
      targetRunId: r2.id,
      waitId: "w-stop-1",
      status: "open",
      question: "Check metrics",
      chain: [f.agent.id],
      expiresAt: new Date(Date.now() + 60_000),
    });

    await f.db.insert(schema.usageRecords).values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: r1.id,
        provider: "antigravity",
        model: "gemini-4-neon-high",
        requestedModel: "gemini-4-neon-high",
        inputTokens: 500_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 100_000,
        outputTokens: 1_500,
        costNanoUsd: 0,
        billedTo: "plan",
      },
      {
        orgId: f.org.id,
        agentId: infra.id,
        runId: r2.id,
        provider: "antigravity",
        model: "gemini-4-neon-high",
        requestedModel: "gemini-4-neon-high",
        inputTokens: 200_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500,
        costNanoUsd: 0,
        billedTo: "plan",
      },
    ]);

    const live = await getConversationStretchLive(f.db, f.org.id, f.general.id);
    expect(live.active).toBe(true);
    expect(live.stretchId).toBe(stretchId);
    expect(live.totalInputTokens).toBe(1_800_000);
    expect(live.runCount).toBe(2);
    expect(live.activeRuns).toBe(2);
    expect(live.maxHop).toBe(2);

    const stopped = await stopConversationStretch({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id);
    expect(stopped.stretchId).toBe(stretchId);
    expect(stopped.stoppedCount).toBe(2);
    expect(stopped.stoppedRunIds.sort()).toEqual([r1.id, r2.id].sort());

    const after = await getConversationStretchLive(f.db, f.org.id, f.general.id);
    expect(after.active).toBe(false);
    expect(after.activeRuns).toBe(0);
    expect(after.stoppableRunIds).toEqual([]);
  });
});
