import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import { ForbiddenError, perfSummary, ValidationError } from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;

afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function seedTriggerMessage(
  fx: Fixture,
  opts: {
    body?: string;
    createdAt: Date;
    authorType?: "person" | "agent";
    authorUserId?: string | null;
    authorAgentId?: string | null;
    meta?: Record<string, unknown>;
    stretchId?: string | null;
    deletedAt?: Date | null;
  },
) {
  const [msg] = await fx.db
    .insert(schema.messages)
    .values({
      orgId: fx.org.id,
      channelId: fx.general.id,
      authorType: opts.authorType ?? "person",
      authorUserId: opts.authorType === "agent" ? null : (opts.authorUserId ?? fx.owner.id),
      authorAgentId: opts.authorType === "agent" ? (opts.authorAgentId ?? fx.agent.id) : null,
      body: opts.body ?? "hello",
      meta: opts.meta ?? {},
      stretchId: opts.stretchId ?? null,
      createdAt: opts.createdAt,
      deletedAt: opts.deletedAt ?? null,
    })
    .returning();
  if (!msg) throw new Error("failed to seed message");
  return msg;
}

async function seedRun(
  fx: Fixture,
  opts: {
    agentId?: string;
    brain?: string | null;
    brainSessionId?: string | null;
    background?: boolean;
    status?: "queued" | "running" | "waiting_input" | "done" | "failed" | "canceled";
    error?: string | null;
    hop?: number;
    turns?: number;
    stretchId?: string | null;
    createdAt: Date;
    startedAt?: Date | null;
    finishedAt?: Date | null;
    transcript?: Record<string, unknown> | null;
    state?: Record<string, unknown> | null;
    profiles?: Record<string, unknown>[] | null;
    triggerBody?: string;
  },
) {
  const trigger = await seedTriggerMessage(fx, {
    body: opts.triggerBody ?? "trigger",
    createdAt: opts.createdAt,
    stretchId: opts.stretchId ?? null,
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: opts.agentId ?? fx.agent.id,
      channelId: fx.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: opts.hop ?? 1,
      stretchId: opts.stretchId ?? trigger.id,
      status: opts.status ?? "done",
      error: opts.error ?? null,
      turns: opts.turns ?? 1,
      brain: opts.brain === undefined ? "antigravity" : opts.brain,
      brainSessionId: opts.brainSessionId ?? null,
      background: opts.background ?? false,
      transcript: opts.transcript ?? null,
      state: opts.state ?? null,
      profiles: opts.profiles ?? null,
      createdAt: opts.createdAt,
      startedAt: opts.startedAt === undefined ? opts.createdAt : opts.startedAt,
      finishedAt:
        opts.finishedAt === undefined
          ? opts.status === "queued" || opts.status === "running" || opts.status === "waiting_input"
            ? null
            : new Date(opts.createdAt.getTime() + 5000)
          : opts.finishedAt,
    })
    .returning();
  if (!run) throw new Error("failed to seed run");
  return run;
}

async function seedStep(
  fx: Fixture,
  runId: string,
  seq: number,
  kind: "context" | "model_call" | "tool_call" | "tool_result" | "error",
  data: Record<string, unknown>,
  createdAt: Date,
) {
  const [step] = await fx.db
    .insert(schema.agentRunSteps)
    .values({
      orgId: fx.org.id,
      runId,
      seq,
      kind,
      data,
      createdAt,
    })
    .returning();
  if (!step) throw new Error("failed to seed step");
  return step;
}

describe("perfSummary (engine read-only telemetry)", () => {
  test("1. permission gate: member is rejected with ForbiddenError, owner succeeds", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member", "alice");
    await expect(perfSummary(f.db, member.id, f.org.id)).rejects.toBeInstanceOf(ForbiddenError);
    const res = await perfSummary(f.db, f.owner.id, f.org.id);
    expect(res.schemaVersion).toBe("1.0");
    expect(res.orgId).toBe(f.org.id);
  });

  test("2. parameter boundary validation rejects invalid hours, windows, and mutually exclusive args", async () => {
    f = await setup();
    const now = new Date("2026-12-15T12:00:00.000Z");
    await expect(perfSummary(f.db, f.owner.id, f.org.id, { hours: 0, until: now })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(perfSummary(f.db, f.owner.id, f.org.id, { hours: 337, until: now })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(perfSummary(f.db, f.owner.id, f.org.id, { since: now, until: now })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      perfSummary(f.db, f.owner.id, f.org.id, {
        since: new Date(now.getTime() - 15 * 86_400_000),
        until: now,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      perfSummary(f.db, f.owner.id, f.org.id, {
        hours: 24,
        since: new Date(now.getTime() - 3_600_000),
        until: now,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("3. empty window returns zero counts, null stats/rates, empty arrays, and no NaN", async () => {
    f = await setup();
    const res = await perfSummary(f.db, f.owner.id, f.org.id, { hours: 24 });
    expect(res.overview.totalRuns).toBe(0);
    expect(res.overview.terminalFailureRate).toBeNull();
    expect(res.overview.overallFailureRate).toBeNull();
    expect(res.overview.hopGe2Share).toBeNull();
    expect(res.overview.turnsPerRun).toEqual({ count: 0, avg: null, p50: null, p90: null, p99: null, max: null });
    expect(res.sessions.totals.reuseRate).toBeNull();
    expect(res.sessions.totals.conversationReuseRate).toBeNull();
    expect(res.sessions.byBrain).toEqual([]);
    expect(res.toolLoading.contextStepsWithTools).toBe(0);
    expect(res.stretchBrake.cards.total).toBe(0);
    expect(res.tokens.totals.calls).toBe(0);
    expect(res.toolErrors.errorRate).toBeNull();
    const json = JSON.stringify(res);
    expect(json).not.toContain("NaN");
    expect(json).not.toContain("Infinity");
  });

  test("4. Antigravity session reuse, background separation, notPickedUp reasons, and lastContext coverage", async () => {
    f = await setup();
    const base = new Date("2026-12-15T10:00:00.000Z");
    const until = new Date("2026-12-15T12:00:00.000Z");

    // 3 conversation runs sharing one session
    const r1 = await seedRun(f, {
      brain: "antigravity",
      brainSessionId: "sess-a",
      createdAt: new Date(base.getTime() + 1000),
    });
    const r2 = await seedRun(f, {
      brain: "antigravity",
      brainSessionId: "sess-a",
      createdAt: new Date(base.getTime() + 2000),
    });
    await seedRun(f, {
      brain: "antigravity",
      brainSessionId: "sess-a",
      createdAt: new Date(base.getTime() + 3000),
    });

    // 1 background routine run with its own fresh session
    await seedRun(f, {
      brain: "antigravity",
      brainSessionId: "sess-bg",
      background: true,
      createdAt: new Date(base.getTime() + 4000),
    });

    // 2 conversation runs that started fresh with notPickedUp reasons
    await seedRun(f, {
      brain: "antigravity",
      brainSessionId: "sess-b",
      transcript: { notPickedUp: ["size"] },
      createdAt: new Date(base.getTime() + 5000),
    });
    await seedRun(f, {
      brain: "antigravity",
      brainSessionId: "sess-c",
      transcript: { notPickedUp: ["team", "skills"] },
      createdAt: new Date(base.getTime() + 6000),
    });

    // model_call steps: 1 with lastContext=260000 (over the 240k session limit), 1 legacy without lastContext
    await seedStep(
      f,
      r1.id,
      1,
      "model_call",
      { lastContext: 260_000, maxContext: 260_000, calls: 3 },
      new Date(base.getTime() + 1500),
    );
    await seedStep(f, r2.id, 1, "model_call", { inputTokens: 999_999, calls: 1 }, new Date(base.getTime() + 2500));

    // Check conversationReuseRate excluding the 2 extra sessions first via filter? No, check full set + check background separation:
    // Conversation runs with session: 5 (sess-a x3: 1 cold + 2 reused; sess-b: 1 cold; sess-c: 1 cold) => reused=2, cold=3
    // With background excluded from conversationReuseRate: total reused=2, total cold=4 (includes sess-bg)
    const res = await perfSummary(f.db, f.owner.id, f.org.id, { hours: 4, until });
    expect(res.sessions.totals.distinctSessions).toBe(4);
    expect(res.sessions.totals.runsWithSession).toBe(6);
    expect(res.sessions.totals.avgRunsPerSession).toBe(1.5);
    expect(res.sessions.totals.reusedRuns).toBe(2);
    expect(res.sessions.totals.coldStartRuns).toBe(4);
    expect(res.sessions.totals.conversationReusedRuns).toBe(2);
    expect(res.sessions.totals.conversationColdStartRuns).toBe(3);
    expect(res.sessions.totals.conversationReuseRate).toBe(0.4);
    expect(res.sessions.totals.notPickedUpRuns).toBe(2);
    expect(res.sessions.totals.notPickedUpReasons).toEqual({ size: 1, team: 1, skills: 1 });
    expect(res.sessions.totals.modelCallSteps).toBe(2);
    expect(res.sessions.totals.stepsWithLastContext).toBe(1);
    expect(res.sessions.totals.lastContextCoverage).toBe(0.5);
    expect(res.sessions.totals.lastContextOverLimitCount).toBe(1);
    expect(res.sessions.totals.lastContextTokens.count).toBe(1);
    expect(res.sessions.totals.lastContextTokens.max).toBe(260_000);
    expect(res.limitations.some((l) => l.includes("lastContext"))).toBe(true);

    // Also verify pure 3-run single-session window yields exact 2/3 ≈ 0.667 unaffected by background
    const resSub = await perfSummary(f.db, f.owner.id, f.org.id, {
      since: new Date(base.getTime()),
      until: new Date(base.getTime() + 4500),
    });
    expect(resSub.sessions.totals.conversationColdStartRuns).toBe(1);
    expect(resSub.sessions.totals.conversationReusedRuns).toBe(2);
    expect(resSub.sessions.totals.conversationReuseRate).toBe(0.667);
    expect(resSub.sessions.totals.backgroundRuns).toBe(1);
  });

  test("5. tool-loading cap hits: exact judge truncation, soft tool cap, fallback errors, and everyTool", async () => {
    f = await setup();
    const base = new Date("2026-12-15T10:00:00.000Z");
    const until = new Date("2026-12-15T12:00:00.000Z");
    const tools46 = Array.from({ length: 46 }, (_, i) => `tool_${i}`);

    const r1 = await seedRun(f, { brain: "antigravity", createdAt: new Date(base.getTime() + 1000) });
    await seedStep(
      f,
      r1.id,
      1,
      "context",
      {
        tools: tools46,
        toolGroups: {
          source: "judge",
          kept: ["issues"],
          scores: { sandbox: 0.9, github: 0.8, files: 0.7, drive: 0.6, browser: 0.5 },
          groups: ["issues", "sandbox", "github", "files"],
        },
      },
      new Date(base.getTime() + 1100),
    );

    const r2 = await seedRun(f, { brain: "antigravity", createdAt: new Date(base.getTime() + 2000) });
    await seedStep(
      f,
      r2.id,
      1,
      "context",
      {
        tools: ["ask_user", "remember"],
        toolGroups: {
          source: "judge",
          kept: [],
          scores: { issues: 0.8, calendar: 0.1 },
          groups: ["issues"],
        },
      },
      new Date(base.getTime() + 2100),
    );

    const r3 = await seedRun(f, { brain: "antigravity", createdAt: new Date(base.getTime() + 3000) });
    await seedStep(
      f,
      r3.id,
      1,
      "context",
      {
        tools: ["ask_user"],
        toolGroups: { source: "timeout", groups: ["issues"] },
      },
      new Date(base.getTime() + 3100),
    );

    const r4 = await seedRun(f, { brain: "antigravity", createdAt: new Date(base.getTime() + 4000) });
    await seedStep(
      f,
      r4.id,
      1,
      "context",
      {
        tools: ["ask_user"],
        toolGroups: { source: "error", reason: "platform_cap", groups: ["issues"] },
      },
      new Date(base.getTime() + 4100),
    );

    const r5 = await seedRun(f, {
      brain: "claude_code",
      transcript: { toolGroups: ["*"] },
      createdAt: new Date(base.getTime() + 5000),
    });
    await seedStep(
      f,
      r5.id,
      1,
      "context",
      { tools: ["ask_user", "remember", "read_file"] },
      new Date(base.getTime() + 5100),
    );

    const res = await perfSummary(f.db, f.owner.id, f.org.id, { hours: 4, until });
    expect(res.toolLoading.contextStepsWithTools).toBe(5);
    expect(res.toolLoading.sourceCounts).toEqual({
      judge: 2,
      timeout: 1,
      error: 1,
      none: 0,
      everyTool: 1,
      absent: 0,
    });
    expect(res.toolLoading.capHits.judgeEvaluated).toBe(2);
    expect(res.toolLoading.capHits.judgeTruncatedExact).toBe(1);
    expect(res.toolLoading.capHits.judgeTruncatedRate).toBe(0.5);
    expect(res.toolLoading.capHits.groupCapReached).toBe(1);
    expect(res.toolLoading.capHits.softToolCapReached).toBe(1);
    expect(res.toolLoading.capHits.softToolCapExceeded).toBe(1);
    expect(res.toolLoading.capHits.fallbackApplied).toBe(2);
    expect(res.toolLoading.topJudgeErrors).toEqual([{ reason: "platform_cap", count: 1 }]);
  });

  test("6. stretch brake cards (excluding soft-deleted), tool refusals, hop distribution, and hop>=2 tokens", async () => {
    f = await setup();
    const base = new Date("2026-12-15T10:00:00.000Z");
    const until = new Date("2026-12-15T12:00:00.000Z");
    const stretchA = Bun.randomUUIDv7();
    const stretchB = Bun.randomUUIDv7();

    // 2 valid pause cards + 1 soft-deleted card
    await seedTriggerMessage(f, {
      authorType: "agent",
      createdAt: new Date(base.getTime() + 1000),
      stretchId: stretchA,
      meta: {
        actionCard: {
          kind: "stretch_paused",
          stretchId: stretchA,
          state: "paused",
          reason: "tokens",
          held: [{ agentId: f.agent.id }, { agentId: f.agent.id }],
        },
      },
    });
    await seedTriggerMessage(f, {
      authorType: "agent",
      createdAt: new Date(base.getTime() + 2000),
      stretchId: stretchB,
      meta: {
        actionCard: {
          kind: "stretch_paused",
          stretchId: stretchB,
          state: "continued",
          reason: "runs",
          held: [{ agentId: f.agent.id }],
        },
      },
    });
    await seedTriggerMessage(f, {
      authorType: "agent",
      createdAt: new Date(base.getTime() + 2500),
      deletedAt: new Date(base.getTime() + 2600),
      stretchId: stretchB,
      meta: {
        actionCard: {
          kind: "stretch_paused",
          stretchId: stretchB,
          state: "paused",
          reason: "spend",
          held: [{ agentId: f.agent.id }],
        },
      },
    });

    const r1 = await seedRun(f, { hop: 1, stretchId: stretchA, createdAt: new Date(base.getTime() + 3000) });
    const r2 = await seedRun(f, { hop: 2, stretchId: stretchA, createdAt: new Date(base.getTime() + 4000) });
    const r3 = await seedRun(f, { hop: 3, stretchId: stretchB, createdAt: new Date(base.getTime() + 5000) });

    await seedStep(
      f,
      r2.id,
      1,
      "tool_result",
      { name: "ask_agent", isError: true, data: { code: "stretch.limit" } },
      new Date(base.getTime() + 4100),
    );
    await seedStep(
      f,
      r3.id,
      1,
      "tool_result",
      { name: "tell_agent", isError: true, data: { code: "stretch.limit" } },
      new Date(base.getTime() + 5100),
    );

    await f.db.insert(schema.usageRecords).values([
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: r1.id,
        provider: "antigravity",
        model: "gemini-4-neon-high",
        requestedModel: "gemini-4-neon-high",
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 200,
        costNanoUsd: 0,
        billedTo: "plan",
        createdAt: new Date(base.getTime() + 3100),
      },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: r2.id,
        provider: "antigravity",
        model: "gemini-4-neon-high",
        requestedModel: "gemini-4-neon-high",
        inputTokens: 2000,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
        outputTokens: 300,
        costNanoUsd: 0,
        billedTo: "plan",
        createdAt: new Date(base.getTime() + 4200),
      },
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: r3.id,
        provider: "antigravity",
        model: "gemini-4-neon-high",
        requestedModel: "gemini-4-neon-high",
        inputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100,
        costNanoUsd: 0,
        billedTo: "plan",
        createdAt: new Date(base.getTime() + 5200),
      },
    ]);

    const res = await perfSummary(f.db, f.owner.id, f.org.id, { hours: 4, until });
    expect(res.stretchBrake.cards).toEqual({
      total: 2,
      paused: 1,
      continued: 1,
      byReason: { runs: 1, tokens: 1, spend: 0, other: 0 },
      heldWakeupsTotal: 3,
      distinctStretches: 2,
    });
    expect(res.stretchBrake.toolRefusals.total).toBe(2);
    expect(res.stretchBrake.toolRefusals.byTool).toEqual([
      { name: "ask_agent", count: 1 },
      { name: "tell_agent", count: 1 },
    ]);
    expect(res.stretchBrake.hopDistribution).toEqual([
      { hop: 1, runs: 1 },
      { hop: 2, runs: 1 },
      { hop: 3, runs: 1 },
    ]);
    expect(res.stretchBrake.maxHop).toBe(3);
    expect(res.stretchBrake.topStretches[0]).toMatchObject({
      stretchId: stretchA,
      runs: 2,
      hopGe2Runs: 1,
      maxHop: 2,
      totalInputTokens: 4000,
      hasPauseCard: true,
      pauseReason: "tokens",
    });
    expect(res.tokens.totals.totalInputTokens).toBe(5000);
    expect(res.tokens.hopGe2).toEqual({
      runs: 2,
      inputTokens: 4000,
      inputTokenShare: 0.8,
    });
  });

  test("7. turn timings, queue waits (busy steps + room_wait), context size, wikiPages, tool errors, and failure prefixes", async () => {
    f = await setup();
    const base = new Date("2026-12-15T10:00:00.000Z");
    const until = new Date("2026-12-15T12:00:00.000Z");

    const r1 = await seedRun(f, {
      status: "done",
      createdAt: new Date(base.getTime() + 1000),
      startedAt: new Date(base.getTime() + 2000),
      finishedAt: new Date(base.getTime() + 11_000),
      profiles: [
        {
          stages: [
            { stage: "room_wait", ms: 4200 },
            { stage: "model#1", ms: 8500 },
          ],
          turns: [{ ms: 8500, end: "done", firstEventMs: 900, firstTextMs: 1200 }],
          brain: [{ warm: false, initMs: 1500, firstEventMs: 2200 }],
        },
      ],
    });
    await seedStep(
      f,
      r1.id,
      1,
      "context",
      {
        systemChars: 18_500,
        historyMessages: 12,
        truncated: true,
        wikiPages: ["p1", "p2"],
        memoryItems: ["m1"],
      },
      new Date(base.getTime() + 2100),
    );
    await seedStep(
      f,
      r1.id,
      2,
      "error",
      { reason: "brain_unavailable", code: "busy" },
      new Date(base.getTime() + 3000),
    );
    await seedStep(f, r1.id, 3, "tool_result", { name: "use_tool", isError: true }, new Date(base.getTime() + 8000));
    await seedStep(f, r1.id, 4, "tool_result", { name: "use_tool", isError: true }, new Date(base.getTime() + 8500));
    await seedStep(f, r1.id, 5, "tool_result", { name: "use_tool", isError: false }, new Date(base.getTime() + 9000));
    await seedStep(f, r1.id, 6, "tool_result", { name: "read_file", isError: false }, new Date(base.getTime() + 9500));
    await seedStep(
      f,
      r1.id,
      7,
      "tool_result",
      { name: "read_file", isError: false },
      new Date(base.getTime() + 10_000),
    );

    await seedRun(f, {
      status: "failed",
      error: "provider_error: 429 rate limited secret details",
      createdAt: new Date(base.getTime() + 20_000),
      startedAt: new Date(base.getTime() + 20_500),
      finishedAt: new Date(base.getTime() + 22_000),
    });

    const res = await perfSummary(f.db, f.owner.id, f.org.id, { hours: 4, until });
    expect(res.overview.totalRuns).toBe(2);
    expect(res.overview.failedRuns).toBe(1);
    expect(res.overview.terminalFailureRate).toBe(0.5);
    expect(res.overview.topFailureReasons).toEqual([{ error: "provider_error:", count: 1 }]);

    expect(res.contextAndLatency.context.contextSteps).toBe(1);
    expect(res.contextAndLatency.context.systemChars.p50).toBe(18_500);
    expect(res.contextAndLatency.context.historyMessages.p50).toBe(12);
    expect(res.contextAndLatency.context.truncatedRuns).toBe(1);
    expect(res.contextAndLatency.context.wikiPages.runsWithWiki).toBe(1);
    expect(res.contextAndLatency.context.wikiPages.p50).toBe(2);
    expect(res.contextAndLatency.context.memoryItems.p50).toBe(1);

    expect(res.contextAndLatency.turns.profiledRuns).toBe(1);
    expect(res.contextAndLatency.turns.turnCount).toBe(1);
    expect(res.contextAndLatency.turns.turnMs.p50).toBe(8500);
    expect(res.contextAndLatency.turns.firstEventMs.p50).toBe(900);
    expect(res.contextAndLatency.turns.firstTextMs.p50).toBe(1200);
    expect(res.contextAndLatency.turns.stageMs.find((s) => s.stage === "model")?.p50).toBe(8500);
    expect(res.contextAndLatency.turns.runnerStarts).toMatchObject({
      total: 1,
      warm: 0,
      cold: 1,
      warmRate: 0,
    });
    expect(res.contextAndLatency.turns.runnerStarts.coldInitMs.p50).toBe(1500);
    expect(res.contextAndLatency.turns.runnerStarts.coldFirstEventMs.p50).toBe(2200);

    expect(res.contextAndLatency.queueWait.busyStepWaits.count).toBe(1);
    expect(res.contextAndLatency.queueWait.busyStepWaits.runsWaited).toBe(1);
    expect(res.contextAndLatency.queueWait.busyStepWaits.ms.p50).toBe(5000);
    expect(res.contextAndLatency.queueWait.profileRoomWait.count).toBe(1);
    expect(res.contextAndLatency.queueWait.profileRoomWait.ms.p50).toBe(4200);

    expect(res.toolErrors.totalResults).toBe(5);
    expect(res.toolErrors.errorCount).toBe(2);
    expect(res.toolErrors.errorRate).toBe(0.4);
    expect(res.toolErrors.topErrorTools).toEqual([{ name: "use_tool", errors: 2, total: 3, errorRate: 0.667 }]);
  });

  test("8. filters (agentId, brain, includeBackground=false) and strict privacy boundary", async () => {
    f = await setup();
    const [otherAgent] = await f.db
      .insert(schema.agents)
      .values({
        orgId: f.org.id,
        name: "Other",
        handle: "other",
        instructions: "test",
        model: "claude-sonnet-4-5",
      })
      .returning();
    if (!otherAgent) throw new Error("failed to seed other agent");
    const base = new Date("2026-12-15T10:00:00.000Z");
    const until = new Date("2026-12-15T12:00:00.000Z");
    const secretMarker = "SECRET_BODY_MARKER_XYZ";

    const r1 = await seedRun(f, {
      agentId: f.agent.id,
      brain: "antigravity",
      background: false,
      triggerBody: `private message ${secretMarker}`,
      transcript: { messages: [{ content: secretMarker }], notPickedUp: ["size", secretMarker] },
      createdAt: new Date(base.getTime() + 1000),
    });
    await seedStep(
      f,
      r1.id,
      1,
      "tool_result",
      { name: "read_file", isError: true, output: `leaked ${secretMarker}` },
      new Date(base.getTime() + 1500),
    );
    await seedRun(f, {
      agentId: f.agent.id,
      brain: "antigravity",
      background: true,
      createdAt: new Date(base.getTime() + 2000),
    });
    await seedRun(f, {
      agentId: otherAgent.id,
      brain: "codex",
      background: false,
      createdAt: new Date(base.getTime() + 3000),
    });

    await seedTriggerMessage(f, {
      createdAt: new Date(base.getTime() + 3500),
      body: `another ${secretMarker}`,
    });

    const full = await perfSummary(f.db, f.owner.id, f.org.id, { hours: 4, until });
    expect(full.overview.totalRuns).toBe(3);
    expect(JSON.stringify(full)).not.toContain(secretMarker);

    const byAgent = await perfSummary(f.db, f.owner.id, f.org.id, {
      hours: 4,
      until,
      agentId: otherAgent.id,
    });
    expect(byAgent.overview.totalRuns).toBe(1);

    const byBrain = await perfSummary(f.db, f.owner.id, f.org.id, {
      hours: 4,
      until,
      brain: "antigravity",
      includeBackground: false,
    });
    expect(byBrain.overview.totalRuns).toBe(1);
    expect(byBrain.overview.backgroundRuns).toBe(0);
  });
});
