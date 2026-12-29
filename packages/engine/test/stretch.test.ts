import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, asc, eq, schema } from "@agenteschat/db";
import { type ModelRequest, systemText } from "@agenteschat/providers";
import {
  createAgent,
  createJobHandlers,
  DEFAULT_STRETCH_CACHE_READ_WEIGHT,
  DEFAULT_STRETCH_MAX_RAW_INPUT_TOKENS,
  drainOutbox,
  evaluateStretchTokens,
  FOLLOW_UP_JOB,
  FOLLOW_UP_TOOL,
  getMessage,
  insertMessage,
  postPersonMessage,
  receiptsFor,
  runAuthority,
  STRETCH,
  startOrJoinRun,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * Agents keep going until the work is done (ADR 0089): no count of runs, self-wakes or spend per stretch holds them,
 * a judge reads intent in any language, a person's input opens a fresh stretch, and what stops runaway work is the
 * hop backstop (silent) and the budget the gateway checks. Fake judges key on call order and the fake model on whose
 * prompt it is, never on what anyone wrote.
 */

setDefaultTimeout(60_000);

let f: Fixture;
beforeEach(() => {
  delete process.env.STRETCH_MAX_INPUT_TOKENS;
  delete process.env.STRETCH_CACHE_READ_WEIGHT;
  delete process.env.STRETCH_MAX_RAW_INPUT_TOKENS;
});
afterEach(async () => {
  delete process.env.STRETCH_MAX_INPUT_TOKENS;
  delete process.env.STRETCH_CACHE_READ_WEIGHT;
  delete process.env.STRETCH_MAX_RAW_INPUT_TOKENS;
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** Whose model call it is: its prompt names the agent, never its words. */
const isFor = (req: ModelRequest, name: string, handle: string) =>
  systemText(req.system).includes(`You are ${name} (@${handle})`);

/** An agent of #general. */
async function agentIn(fx: Fixture, name: string, handle: string) {
  const agent = await createAgent(
    fx.db,
    fx.owner.id,
    fx.org.id,
    { name, handle, role: "Analytics", credentialId: fx.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await fx.db.insert(schema.channelMembers).values({ orgId: fx.org.id, channelId: fx.general.id, agentId: agent.id });
  return agent;
}

/** Theo and Ada, two agents of #general. */
const team = async (fx: Fixture) => ({ theo: await agentIn(fx, "Theo", "theo"), ada: await agentIn(fx, "Ada", "ada") });

/** Each agent says its lines in turn (then "ok"); a structured call (the router's) hears nobody. */
const lines = (said: { theo: string[]; ada: string[] }) => {
  const turn = { theo: 0, ada: 0 };
  return (req: ModelRequest) => {
    if (req.outputSchema) return { chunks: ['{"needs_agent":0,"scores":[],"reason":"none"}'] };
    const who = isFor(req, "Theo", "theo") ? "theo" : isFor(req, "Ada", "ada") ? "ada" : null;
    if (!who) return { chunks: ["ok"] };
    return { chunks: [said[who][turn[who]++] ?? "ok"] };
  };
};

/** Theo and Ada hand the work back to each other forever. */
const pingPong = (req: ModelRequest) =>
  req.outputSchema
    ? { chunks: ['{"needs_agent":0,"scores":[],"reason":"none"}'] }
    : { chunks: [isFor(req, "Theo", "theo") ? "@ada sua vez: revisa o PR #12?" : "@theo revisei: corrige os testes?"] };

/** The mention judge's answers in order (how sure each message needs nothing from the agent it names), then `rest`. */
const inOrder = (scores: number[], rest = 1) => {
  let n = 0;
  return (kind: string) => (kind === "mention_needs_nothing" ? (scores[n++] ?? rest) : undefined);
};

const ask = (fx: Fixture, body: string) =>
  postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, { body });
const drain = (fx: Fixture) => drainOutbox(fx.db, fx.handlers, { maxBatches: 2000 });
const runsOf = (fx: Fixture) => fx.db.select().from(schema.agentRuns).orderBy(asc(schema.agentRuns.createdAt));
/** Agent lines that would stop the work for a person: a pause card, or a server line about a limit. */
const pausesOf = async (fx: Fixture) =>
  (await fx.db.select().from(schema.messages)).filter(
    (m) => m.meta.actionCard !== undefined || String(m.meta.bodyCode ?? "").startsWith("stretch_paused"),
  );

/** Every agent message past a person's carries its stretch: no path slips out of the count. */
async function expectStretched(fx: Fixture) {
  const loose = (await fx.db.select().from(schema.messages)).filter(
    (m) => m.authorType === "agent" && m.hop > 0 && !m.stretchId,
  );
  expect(loose.map((m) => [m.hop, m.body])).toEqual([]);
}

describe("Ada's question back wakes Theo, and a thanks wakes nobody", () => {
  const flows = {
    pt: {
      ask: "@theo, pode levantar os números do lançamento de ontem?",
      theo: ["@ada você tem o churn de setembro por plano?", "Valeu @ada, por agora basta. Ana, churn de 3,2%."],
      ada: ["@theo tenho: 3,2% no geral, 5% no Pro. Quer também o de agosto para comparar?"],
    },
    ja: {
      ask: "@theo 昨日のローンチの数字を出してもらえますか？",
      theo: ["@ada 9月のプラン別チャーンはありますか？", "@ada ありがとう、今はこれで十分です。"],
      ada: ["@theo あります。全体で3.2%、Proで5%です。比較のために8月分も要りますか？"],
    },
    ar: {
      ask: "@theo هل يمكنك تجهيز أرقام إطلاق الأمس؟",
      theo: ["@ada هل لديك معدل الإلغاء لشهر سبتمبر حسب الخطة؟", "@ada شكراً، هذا يكفي الآن."],
      ada: ["@theo نعم: 3.2% إجمالاً و5% في Pro. هل تريد أرقام أغسطس للمقارنة أيضاً؟"],
    },
  };
  for (const [language, flow] of Object.entries(flows)) {
    test(`in ${language}: hops 1, 2 and 3, then nothing, and Ada only mentioned on Theo's last message`, async () => {
      // Theo asks Ada (0.1: needs her), Ada answers and asks Theo back (0.1), Theo thanks her and asks nothing (0.9).
      f = await setup({ judge: inOrder([0.1, 0.1, 0.9]), reply: lines(flow) });
      const { theo, ada } = await team(f);
      const asked = await ask(f, flow.ask);
      await drain(f);

      const runs = await runsOf(f);
      expect(runs.map((r) => [r.agentId === theo.id ? "theo" : "ada", r.hop, r.status])).toEqual([
        ["theo", 1, "done"],
        ["ada", 2, "done"],
        ["theo", 3, "done"],
      ]);
      // One stretch, Ana's request.
      expect(new Set(runs.map((r) => r.stretchId))).toEqual(new Set([asked.id]));
      expect(await pausesOf(f)).toEqual([]);
      const last = await getMessage(f.db, f.org.id, runs[2]?.replyMessageId ?? "");
      if (!last) throw new Error("no reply");
      expect((await receiptsFor(f.db, f.org.id, [last])).get(last.id)?.referenced).toEqual([ada.id]);
      await expectStretched(f);
    });
  }
});

describe("agents that hand work back and forth go on with no pause card", () => {
  test("past 50 runs, until the hop backstop ends the chain silently", async () => {
    f = await setup({ judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined), reply: pingPong });
    await team(f);
    const asked = await ask(f, "@theo começa a revisão do PR #12");
    // A depth backstop of 60: past the old cap of 50 runs, and quicker than the default of 100.
    await drainOutbox(f.db, createJobHandlers({ ...f.jobDeps, maxHops: 60 }), { maxBatches: 4000 });

    const runs = await runsOf(f);
    expect(runs.map((r) => r.hop)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(runs.every((r) => r.stretchId === asked.id && r.status === "done")).toBe(true);
    // Nothing is posted about it: no card, no line, only the agents' own replies.
    expect(await pausesOf(f)).toEqual([]);
    const agentLines = (await f.db.select().from(schema.messages)).filter((m) => m.authorType === "agent");
    expect(agentLines.every((m) => !m.meta.bodyCode && !m.meta.actionCard)).toBe(true);
    await expectStretched(f);
  }, 180_000);
});

test("an agent spending fast keeps going until its budget runs out, then waits for it", async () => {
  f = await setup({
    judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
    // Each of Ada's answers costs US$ 12 at the model's price, against the US$ 50 default budget.
    reply: (req) =>
      req.outputSchema
        ? { chunks: ['{"needs_agent":0,"scores":[],"reason":"none"}'] }
        : isFor(req, "Ada", "ada")
          ? {
              chunks: ["@theo o churn é 3,2%. Confere com o painel?"],
              usage: { inputTokens: 6_000_000, outputTokens: 10 },
            }
          : { chunks: ["@ada puxa o churn de setembro?"] },
  });
  const { ada } = await team(f);
  await ask(f, "@theo levanta o churn de setembro");
  await drain(f);
  const adaRuns = (await runsOf(f)).filter((r) => r.agentId === ada.id);
  expect(adaRuns.slice(0, -1).every((r) => r.status === "done")).toBe(true);
  // The gateway refused its next call past the budget: the run waits for the budget to come back.
  expect(adaRuns.at(-1)).toMatchObject({ status: "waiting_input", state: { waitingForBrain: { code: "budget" } } });
  expect(adaRuns.length).toBeGreaterThan(2);
  expect(await pausesOf(f)).toEqual([]);
  await expectStretched(f);
});

test("a person's message read mid-run sets hop 1 and a new stretch: the hop backstop counts from there", async () => {
  f = await setup({
    judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined),
    reply: lines({ theo: ["@ada pode conferir o deploy?"], ada: ["Conferi: está no ar."] }),
  });
  const { theo, ada } = await team(f);
  const root = await ask(f, "Deploy de hoje");
  // Ada's run for Ana at hop 6 hands Theo the work.
  const [adaAt] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: ada.id,
      channelId: f.general.id,
      threadRootId: root.id,
      triggerMessageId: root.id,
      trigger: "mention",
      hop: 6,
      stretchId: root.id,
      status: "running",
    })
    .returning();
  const handBack = await f.db.transaction(async (tx) => {
    const m = await insertMessage(tx, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: ada.id, runId: adaAt?.id ?? "", hop: 6 },
      body: "@theo sua vez",
    });
    await startOrJoinRun(tx, m, theo.id, "mention");
    // Its reply ends Ada's run: what Theo says next starts one of hers, not her turn at work.
    await tx
      .update(schema.agentRuns)
      .set({ status: "done", finishedAt: new Date() })
      .where(eq(schema.agentRuns.id, adaAt?.id ?? ""));
    return m;
  });
  const [theoRun] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(and(eq(schema.agentRuns.agentId, theo.id), eq(schema.agentRuns.triggerMessageId, handBack.id)));
  expect(theoRun).toMatchObject({ hop: 7, stretchId: root.id, status: "queued" });
  // Ana writes to Theo before his run reads anything: it reads her message first.
  const said = await ask(f, "@theo e o deploy?");
  await drain(f);

  const [after] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, theoRun?.id ?? ""));
  expect(after).toMatchObject({ hop: 1, stretchId: said.id, status: "done" });
  // His hand-off to Ada is in Ana's new stretch, one hop past her message.
  const adaRun = (await runsOf(f)).find((r) => r.agentId === ada.id && r.stretchId === said.id);
  expect(adaRun).toMatchObject({ hop: 2, status: "done" });
  await expectStretched(f);
});

test("follow-up wakes in a row all run past the old cap of 50, and the last one still acts for Ana", async () => {
  f = await setup({
    followUps: true,
    reply: (req) =>
      JSON.stringify(req.messages.at(-1)?.content).includes("tool_result")
        ? { chunks: ["Ainda rodando, volto já."] }
        : {
            chunks: [],
            toolUses: [{ name: FOLLOW_UP_TOOL, input: { minutes: 5, note: "Check CI run 42.", about: "ver o CI" } }],
          },
  });
  await ask(f, "@dev acompanha o CI até terminar");
  await drain(f);
  for (let i = 0; i < 55; i++) {
    await f.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date() })
      .where(and(eq(schema.outbox.kind, FOLLOW_UP_JOB), eq(schema.outbox.status, "pending")));
    await drain(f);
  }
  const runs = await runsOf(f);
  expect(runs.length).toBe(56);
  expect(runs.every((r) => r.status === "done")).toBe(true);
  const last = runs.at(-1);
  if (!last) throw new Error("no run");
  // Each wake goes on one past the person's turn and no deeper: no other agent woke it, and no person waits on it.
  expect(runs.map((r) => r.hop)).toEqual([1, ...Array(55).fill(2)]);
  expect(await runAuthority(f.db, last)).toEqual({ kind: "person", personId: f.owner.id });
  expect(await pausesOf(f)).toEqual([]);
  await expectStretched(f);
}, 180_000);

test("an agent's own follow-ups in work nobody asked for: its wakes keep going, with no pause", async () => {
  f = await setup({
    followUps: true,
    reply: (req) =>
      JSON.stringify(req.messages.at(-1)?.content).includes("tool_result")
        ? { chunks: ["PR #7 ainda em revisão, volto a olhar."] }
        : {
            chunks: [],
            toolUses: [{ name: FOLLOW_UP_TOOL, input: { minutes: 5, note: "Check PR #7.", about: "ver o PR" } }],
          },
  });
  const { theo } = await team(f);
  // Theo hands Dev the tracking: an agent's message opens the stretch.
  const handed = await f.db.transaction(async (tx) => {
    const message = await insertMessage(tx, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: theo.id, runId: null, hop: 1, stretchId: null },
      body: "Dev, acompanha o PR #7 até ser aprovado.",
    });
    await startOrJoinRun(tx, message, f.agent.id, "mention");
    return message;
  });
  await drain(f);
  const wakes = 15;
  for (let i = 0; i < wakes; i++) {
    await f.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date() })
      .where(and(eq(schema.outbox.kind, FOLLOW_UP_JOB), eq(schema.outbox.status, "pending")));
    await drain(f);
  }
  const runs = (await runsOf(f)).filter((r) => r.agentId === f.agent.id);
  expect(runs.length).toBe(wakes + 1);
  expect(runs.every((r) => r.status === "done" && r.stretchId === handed.id && r.hop === 2)).toBe(true);
  expect(await pausesOf(f)).toEqual([]);
});

describe("cardless cross-run token brake (#673: 0.1 weight, 10M weighted, 50M raw hard cap)", () => {
  test("env defaults, weight validation, and 50M raw ceiling evaluation", () => {
    expect(DEFAULT_STRETCH_CACHE_READ_WEIGHT).toBe(0.1);
    expect(DEFAULT_STRETCH_MAX_RAW_INPUT_TOKENS).toBe(50_000_000);
    expect(STRETCH.maxTotalInputTokens).toBe(0);
    expect(STRETCH.cacheReadWeight).toBe(0.1);
    expect(STRETCH.maxRawInputTokens).toBe(0);

    process.env.STRETCH_MAX_INPUT_TOKENS = "10000000";
    expect(STRETCH.maxTotalInputTokens).toBe(10_000_000);
    expect(STRETCH.maxRawInputTokens).toBe(50_000_000);

    process.env.STRETCH_CACHE_READ_WEIGHT = "0";
    expect(STRETCH.cacheReadWeight).toBe(0);
    process.env.STRETCH_CACHE_READ_WEIGHT = "1";
    expect(STRETCH.cacheReadWeight).toBe(1);
    process.env.STRETCH_CACHE_READ_WEIGHT = "1.5";
    expect(STRETCH.cacheReadWeight).toBe(0.1);
    process.env.STRETCH_CACHE_READ_WEIGHT = "bad";
    expect(STRETCH.cacheReadWeight).toBe(0.1);
    delete process.env.STRETCH_CACHE_READ_WEIGHT;

    // Explicit 0 disables raw ceiling; explicit value overrides; explicit value works even if weighted cap is 0.
    process.env.STRETCH_MAX_RAW_INPUT_TOKENS = "0";
    expect(STRETCH.maxRawInputTokens).toBe(0);
    process.env.STRETCH_MAX_RAW_INPUT_TOKENS = "60000000";
    expect(STRETCH.maxRawInputTokens).toBe(60_000_000);
    delete process.env.STRETCH_MAX_INPUT_TOKENS;
    expect(STRETCH.maxRawInputTokens).toBe(60_000_000);
    delete process.env.STRETCH_MAX_RAW_INPUT_TOKENS;

    // ZA132 baseline (34.07M raw, 95%+ cache read): passes cleanly under 10M weighted / 50M raw.
    const limits = { maxTotalInputTokens: 10_000_000, cacheReadWeight: 0.1, maxRawInputTokens: 50_000_000 };
    expect(evaluateStretchTokens(1_500_000, 32_570_000, limits)).toBeNull();
    // Raw ceiling triggers at 50M even while weighted tokens (6.8M) remain below 10M.
    expect(evaluateStretchTokens(2_000_000, 48_000_000, limits)).toMatchObject({
      mode: "raw",
      limit: 50_000_000,
      used: 50_000_000,
      rawTokens: 50_000_000,
      weightedTokens: 6_800_000,
    });
    // Weighted ceiling triggers at 10M even while raw tokens (15.5M) remain below 50M.
    expect(evaluateStretchTokens(9_500_000, 6_000_000, limits)).toMatchObject({
      mode: "weighted",
      limit: 10_000_000,
      used: 10_100_000,
      rawTokens: 15_500_000,
    });
  });

  test("allows 34.07M raw, stops at 50M with one cardless plain-text notice, and resumes on human reply", async () => {
    process.env.STRETCH_MAX_INPUT_TOKENS = "10000000";
    process.env.STRETCH_CACHE_READ_WEIGHT = "0.1";
    f = await setup({ judge: (kind) => (kind === "mention_needs_nothing" ? 0.1 : undefined) });
    const { theo, ada } = await team(f);
    const root = await ask(f, "@theo start the review");
    const [seedRun] = await f.db
      .update(schema.agentRuns)
      .set({ status: "done", finishedAt: new Date() })
      .where(and(eq(schema.agentRuns.triggerMessageId, root.id), eq(schema.agentRuns.agentId, theo.id)))
      .returning();
    if (!seedRun) throw new Error("missing seedRun");

    // 34.07M raw (1.5M uncached + 32.57M cache read) -> weighted 4.757M < 10M, raw < 50M -> allowed.
    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: theo.id,
      runId: seedRun.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 1_500_000,
      outputTokens: 50_000,
      cacheReadTokens: 32_570_000,
      cacheWriteTokens: 0,
      costNanoUsd: 0,
    });

    const handoffOk = await f.db.transaction(async (tx) => {
      const m = await insertMessage(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: theo.id, runId: seedRun.id, hop: 1 },
        body: "@ada check part 1",
      });
      const started = await startOrJoinRun(tx, m, ada.id, "mention");
      return { m, started };
    });
    expect(handoffOk.started && "created" in handoffOk.started).toBe(true);
    // Mark Ada's run done so subsequent wakes attempt to create a new run rather than joining.
    if (handoffOk.started && "created" in handoffOk.started) {
      await f.db
        .update(schema.agentRuns)
        .set({ status: "done", finishedAt: new Date() })
        .where(eq(schema.agentRuns.id, handoffOk.started.created.id));
    }

    // Add 16M more cache-read tokens -> raw = 50.07M >= 50M (weighted = 6.357M < 10M) -> raw cap trips!
    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: ada.id,
      runId: handoffOk.started && "created" in handoffOk.started ? handoffOk.started.created.id : seedRun.id,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      requestedModel: "claude-sonnet-5-5",
      inputTokens: 0,
      outputTokens: 10_000,
      cacheReadTokens: 16_000_000,
      cacheWriteTokens: 0,
      costNanoUsd: 0,
    });

    // Two subsequent agent handoffs in the same stretch are both blocked, and only ONE plain-text notice is posted.
    const blocked1 = await f.db.transaction(async (tx) => {
      const m = await insertMessage(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: ada.id, runId: null, hop: 2, stretchId: root.id },
        body: "@theo check part 2",
      });
      return startOrJoinRun(tx, m, theo.id, "mention");
    });
    const blocked2 = await f.db.transaction(async (tx) => {
      const m = await insertMessage(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: theo.id, runId: null, hop: 3, stretchId: root.id },
        body: "@ada check part 3",
      });
      return startOrJoinRun(tx, m, ada.id, "mention");
    });
    expect(blocked1).toBeNull();
    expect(blocked2).toBeNull();

    // No StretchCard / stretch_paused bodyCode revived; exactly one plain-text guard notice carrying the stretch id.
    expect(await pausesOf(f)).toEqual([]);
    const guardNotices = (await f.db.select().from(schema.messages)).filter((m) => m.meta.stretchTokenGuard);
    expect(guardNotices).toHaveLength(1);
    expect(guardNotices[0]?.stretchId).toBe(root.id);
    expect(guardNotices[0]?.body).toContain("50.00M");
    expect(guardNotices[0]?.meta.actionCard).toBeUndefined();
    await expectStretched(f);

    // A human reply starts a fresh stretch (hop 0) and wakes the agent again without any card button.
    const freshHuman = await ask(f, "@theo continue in a new stretch");
    const freshRuns = await f.db
      .select()
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.triggerMessageId, freshHuman.id), eq(schema.agentRuns.agentId, theo.id)));
    expect(freshRuns).toHaveLength(1);
    expect(freshRuns[0]).toMatchObject({ stretchId: freshHuman.id, hop: 1, status: "queued" });
  });
});
