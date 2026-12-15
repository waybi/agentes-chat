import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  perfSummary,
  pruneOldRunTranscripts,
  runTranscriptPruneDays,
  slimRunTranscript,
  stepContextPruneDays,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;

afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const DAY_MS = 86_400_000;
const FIXED_NOW = new Date("2027-01-04T12:00:00.000Z");
const RUN_AT = new Date("2026-12-15T10:00:00.000Z");

async function seedTriggerMessage(fx: Fixture, createdAt: Date) {
  const [msg] = await fx.db
    .insert(schema.messages)
    .values({
      orgId: fx.org.id,
      channelId: fx.general.id,
      authorType: "person",
      authorUserId: fx.owner.id,
      body: "trigger",
      meta: {},
      createdAt,
    })
    .returning();
  if (!msg) throw new Error("failed to seed message");
  return msg;
}

async function seedRun(
  fx: Fixture,
  opts: {
    status?: "queued" | "running" | "waiting_input" | "done" | "failed" | "canceled";
    createdAt?: Date;
    finishedAt?: Date | null;
    transcript?: Record<string, unknown> | null;
    brainSessionId?: string | null;
  } = {},
) {
  const createdAt = opts.createdAt ?? RUN_AT;
  const trigger = await seedTriggerMessage(fx, createdAt);
  const status = opts.status ?? "done";
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      stretchId: trigger.id,
      status,
      brain: "antigravity",
      brainSessionId: opts.brainSessionId ?? "sess-1",
      transcript: opts.transcript ?? null,
      createdAt,
      startedAt: createdAt,
      finishedAt: opts.finishedAt === undefined ? new Date(createdAt.getTime() + 5000) : opts.finishedAt,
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
    .values({ orgId: fx.org.id, runId, seq, kind, data, createdAt })
    .returning();
  if (!step) throw new Error("failed to seed step");
  return step;
}

function bigTranscript() {
  return {
    promptKey: "prompt-key-1",
    softPromptKey: "soft-key-1",
    toolGroups: ["core", "wiki"],
    notPickedUp: ["size"],
    usage: { plan: "pro" },
    repo: "acme/rocket",
    session: "sess-1",
    sessionLost: "/old/folder",
    hop: 1,
    stretchId: "stretch-1",
    system: [{ text: `system canary ${"s".repeat(5000)}` }],
    messages: Array.from({ length: 4 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message canary ${i} ${"m".repeat(2000)}` }],
    })),
  };
}

function bigContextStep() {
  return {
    systemChars: 18_500,
    historyMessages: 12,
    historyCount: 12,
    wikiPages: ["p1", "p2"],
    memoryItems: ["m1"],
    memoryCount: 1,
    tools: ["read_file", "search_context"],
    toolCount: 2,
    toolGroups: {
      groups: ["core"],
      kept: ["core"],
      scores: { core: 0.9 },
      source: "judge",
    },
    source: "judge",
    fallback: false,
    truncated: true,
    system: `raw system ${"x".repeat(6000)}`,
    messages: Array.from({ length: 10 }, () => ({ role: "user", content: "y".repeat(800) })),
    rawPrompt: "z".repeat(6000),
  };
}

describe("run-prune", () => {
  test("config defaults and disabled values", () => {
    expect(runTranscriptPruneDays({})).toBe(14);
    expect(stepContextPruneDays({})).toBe(30);
    expect(runTranscriptPruneDays({ DB_TRANSCRIPT_PRUNE_DAYS: "0" })).toBe(0);
    expect(stepContextPruneDays({ DB_STEP_CONTEXT_PRUNE_DAYS: "0" })).toBe(0);
    expect(runTranscriptPruneDays({ DB_TRANSCRIPT_PRUNE_DAYS: "7" })).toBe(7);
  });

  test("slimRunTranscript is idempotent and computes exact saved bytes", () => {
    expect(slimRunTranscript(null)).toEqual({ slimmed: null, savedBytes: 0, changed: false });
    expect(slimRunTranscript({ pruned: true, promptKey: "k" })).toEqual({
      slimmed: null,
      savedBytes: 0,
      changed: false,
    });

    const original = bigTranscript();
    const first = slimRunTranscript(original, FIXED_NOW.toISOString());
    expect(first.changed).toBe(true);
    expect(first.slimmed).not.toBeNull();
    const slimmed = first.slimmed as Record<string, unknown>;
    expect(slimmed.pruned).toBe(true);
    expect(slimmed.prunedAt).toBe(FIXED_NOW.toISOString());
    expect(slimmed.promptKey).toBe("prompt-key-1");
    expect(slimmed.softPromptKey).toBe("soft-key-1");
    expect(slimmed.toolGroups).toEqual(["core", "wiki"]);
    expect(slimmed.notPickedUp).toEqual(["size"]);
    expect(slimmed.usage).toEqual({ plan: "pro" });
    expect(slimmed.repo).toBe("acme/rocket");
    expect(slimmed.session).toBe("sess-1");
    expect(slimmed.sessionLost).toBe("/old/folder");
    expect(slimmed.hop).toBe(1);
    expect(slimmed.stretchId).toBe("stretch-1");
    expect(slimmed.system).toBeUndefined();
    expect(slimmed.messages).toBeUndefined();
    expect(slimmed.systemChars).toBe(original.system[0]?.text.length);
    expect(slimmed.originalMessageCount).toBe(4);
    expect(first.savedBytes).toBe(
      Buffer.byteLength(JSON.stringify(original)) - Buffer.byteLength(JSON.stringify(slimmed)),
    );
    expect(JSON.stringify(slimmed)).not.toContain("system canary");
    expect(JSON.stringify(slimmed)).not.toContain("message canary");

    expect(slimRunTranscript(slimmed)).toEqual({ slimmed: null, savedBytes: 0, changed: false });
  });

  test("dryRun counts runs, steps and estimated bytes without writing", async () => {
    f = await setup();
    const transcript = bigTranscript();
    const stepData = bigContextStep();
    const run = await seedRun(f, { transcript });
    await seedStep(f, run.id, 1, "context", stepData, RUN_AT);

    const result = await pruneOldRunTranscripts(f.db, {
      now: FIXED_NOW,
      stepDays: 14,
      dryRun: true,
    });
    expect(result.dryRun).toBe(true);
    expect(result.runs).toBe(1);
    expect(result.steps).toBe(1);
    expect(result.savedBytes).toBe(0);
    expect(result.estimatedSavedBytes).toBeGreaterThan(4000);

    const [afterRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(afterRun?.transcript).toEqual(transcript);
    const [afterStep] = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.seq, 1)));
    expect(afterStep?.data).toEqual(stepData);
  });

  test("active runs (running, queued, waiting_input) are never matched even with old timestamps", async () => {
    f = await setup();
    for (const status of ["running", "queued", "waiting_input"] as const) {
      const run = await seedRun(f, {
        status,
        createdAt: new Date(FIXED_NOW.getTime() - 40 * DAY_MS),
        finishedAt: new Date(FIXED_NOW.getTime() - 40 * DAY_MS),
        transcript: bigTranscript(),
      });
      await seedStep(f, run.id, 1, "context", bigContextStep(), new Date(FIXED_NOW.getTime() - 40 * DAY_MS));
    }

    const result = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW });
    expect(result.runs).toBe(0);
    expect(result.steps).toBe(0);
    expect(result.savedBytes).toBe(0);
    expect(result.estimatedSavedBytes).toBe(0);

    const runs = await f.db.select().from(schema.agentRuns);
    expect(runs).toHaveLength(3);
    for (const run of runs) {
      expect((run.transcript as Record<string, unknown>).pruned).toBeUndefined();
      expect(JSON.stringify(run.transcript)).toContain("system canary");
    }
    const steps = await f.db.select().from(schema.agentRunSteps);
    expect(steps.every((s) => s.data.pruned !== true)).toBe(true);
  });

  test("old terminal runs are slimmed without deleting rows; telemetry survives and perf-summary is unchanged", async () => {
    f = await setup();
    const transcript = bigTranscript();
    const stepData = bigContextStep();
    const run = await seedRun(f, { status: "done", transcript });
    await seedStep(f, run.id, 1, "context", stepData, RUN_AT);
    await seedStep(f, run.id, 2, "model_call", { lastContext: 120_000, maxContext: 120_000, calls: 1 }, RUN_AT);

    const perfOpts = { until: new Date("2026-12-15T12:00:00.000Z"), hours: 4 };
    const before = await perfSummary(f.db, f.owner.id, f.org.id, perfOpts);

    const rowsBefore = {
      runs: (await f.db.select().from(schema.agentRuns)).length,
      steps: (await f.db.select().from(schema.agentRunSteps)).length,
    };

    const result = await pruneOldRunTranscripts(f.db, {
      now: FIXED_NOW,
      days: 14,
      stepDays: 14,
    });
    expect(result.runs).toBe(1);
    expect(result.steps).toBe(1);
    expect(result.savedBytes).toBeGreaterThan(4000);

    const rowsAfter = {
      runs: (await f.db.select().from(schema.agentRuns)).length,
      steps: (await f.db.select().from(schema.agentRunSteps)).length,
    };
    expect(rowsAfter).toEqual(rowsBefore);

    const [afterRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    const slimmed = afterRun?.transcript as Record<string, unknown>;
    expect(slimmed.pruned).toBe(true);
    expect(slimmed.promptKey).toBe("prompt-key-1");
    expect(slimmed.softPromptKey).toBe("soft-key-1");
    expect(slimmed.toolGroups).toEqual(["core", "wiki"]);
    expect(slimmed.notPickedUp).toEqual(["size"]);
    expect(slimmed.usage).toEqual({ plan: "pro" });
    expect(slimmed.repo).toBe("acme/rocket");
    expect(slimmed.session).toBe("sess-1");
    expect(slimmed.sessionLost).toBe("/old/folder");
    expect(slimmed.hop).toBe(1);
    expect(slimmed.stretchId).toBe("stretch-1");
    expect(slimmed.system).toBeUndefined();
    expect(slimmed.messages).toBeUndefined();
    expect(typeof slimmed.systemChars).toBe("number");
    expect(slimmed.originalMessageCount).toBe(4);
    expect(JSON.stringify(slimmed)).not.toContain("system canary");
    expect(JSON.stringify(slimmed)).not.toContain("message canary");

    const [afterStep] = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.seq, 1)));
    const data = afterStep?.data as Record<string, unknown>;
    expect(data.pruned).toBe(true);
    expect(data.systemChars).toBe(18_500);
    expect(data.historyMessages).toBe(12);
    expect(data.historyCount).toBe(12);
    expect(data.wikiPages).toEqual(["p1", "p2"]);
    expect(data.memoryItems).toEqual(["m1"]);
    expect(data.memoryCount).toBe(1);
    expect(data.tools).toEqual(["read_file", "search_context"]);
    expect(data.toolCount).toBe(2);
    expect(data.toolGroups).toEqual({ groups: ["core"], kept: ["core"], scores: { core: 0.9 }, source: "judge" });
    expect(data.source).toBe("judge");
    expect(data.fallback).toBe(false);
    expect(data.truncated).toBe(true);
    expect(data.system).toBeUndefined();
    expect(data.messages).toBeUndefined();
    expect(data.rawPrompt).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain("xxxxxxxxxx");

    const after = await perfSummary(f.db, f.owner.id, f.org.id, perfOpts);
    expect(after.overview.totalRuns).toBe(before.overview.totalRuns);
    expect(after.sessions.totals.notPickedUpRuns).toBe(before.sessions.totals.notPickedUpRuns);
    expect(after.sessions.totals.notPickedUpReasons).toEqual(before.sessions.totals.notPickedUpReasons);
    expect(after.toolLoading).toEqual(before.toolLoading);
    expect(after.contextAndLatency.context).toEqual(before.contextAndLatency.context);
    expect(after.tokens.totals).toEqual(before.tokens.totals);
    expect(after.sessions.totals.modelCallSteps).toBe(before.sessions.totals.modelCallSteps);

    // A second pass finds nothing and changes nothing: the prune is idempotent.
    const second = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, days: 14, stepDays: 14 });
    expect(second.runs).toBe(0);
    expect(second.steps).toBe(0);
    expect(second.savedBytes).toBe(0);
  });

  test("DB_TRANSCRIPT_PRUNE_DAYS=0 disables the sweep", async () => {
    f = await setup();
    const transcript = bigTranscript();
    const stepData = bigContextStep();
    const run = await seedRun(f, { transcript });
    await seedStep(f, run.id, 1, "context", stepData, RUN_AT);

    const previous = process.env.DB_TRANSCRIPT_PRUNE_DAYS;
    process.env.DB_TRANSCRIPT_PRUNE_DAYS = "0";
    try {
      const result = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, stepDays: 14 });
      expect(result.runs).toBe(0);
      expect(result.steps).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.DB_TRANSCRIPT_PRUNE_DAYS;
      else process.env.DB_TRANSCRIPT_PRUNE_DAYS = previous;
    }

    const [afterRun] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(afterRun?.transcript).toEqual(transcript);
    const [afterStep] = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.seq, 1)));
    expect(afterStep?.data).toEqual(stepData);
  });

  test("steps of runs younger than stepDays stay intact while their transcript is slimmed", async () => {
    f = await setup();
    const stepData = bigContextStep();
    const run = await seedRun(f, {
      transcript: bigTranscript(),
      createdAt: new Date(FIXED_NOW.getTime() - 20 * DAY_MS),
    });
    await seedStep(f, run.id, 1, "context", stepData, run.createdAt);

    const result = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, days: 14, stepDays: 30 });
    expect(result.runs).toBe(1);
    expect(result.steps).toBe(0);

    const [afterStep] = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(and(eq(schema.agentRunSteps.runId, run.id), eq(schema.agentRunSteps.seq, 1)));
    expect(afterStep?.data).toEqual(stepData);
  });
});
