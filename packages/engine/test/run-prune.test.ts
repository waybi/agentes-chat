import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import {
  DEFAULT_MCP_CALL_PRUNE_DAYS,
  LIGHT_VACUUM_TABLES,
  mcpCallPruneDays,
  perfSummary,
  pgliteLightVacuumEnabled,
  pruneOldRunTranscripts,
  runPgliteLightMaintenance,
  runTranscriptPruneDays,
  slimMcpCallResult,
  slimRunTranscript,
  stepContextPruneDays,
} from "../src";
import { storedTranscript, systemBlocksFingerprint } from "../src/run-tools";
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

  test("mcpCallPruneDays parses DB_MCP_CALL_PRUNE_DAYS with default 7 and 0 to disable", () => {
    expect(DEFAULT_MCP_CALL_PRUNE_DAYS).toBe(7);
    expect(mcpCallPruneDays({})).toBe(7);
    expect(mcpCallPruneDays({ DB_MCP_CALL_PRUNE_DAYS: "" })).toBe(7);
    expect(mcpCallPruneDays({ DB_MCP_CALL_PRUNE_DAYS: "0" })).toBe(0);
    expect(mcpCallPruneDays({ DB_MCP_CALL_PRUNE_DAYS: "3" })).toBe(3);
    expect(mcpCallPruneDays({ DB_MCP_CALL_PRUNE_DAYS: "-2" })).toBe(7);
    expect(mcpCallPruneDays({ DB_MCP_CALL_PRUNE_DAYS: "abc" })).toBe(7);
  });

  test("slimMcpCallResult strips large text/images/arguments while keeping audit fields and is idempotent", () => {
    const raw = {
      ok: true,
      toolName: "read_file",
      durationMs: 42,
      text: "x".repeat(20_000),
      images: [{ mediaType: "image/png", data: "b".repeat(8_000) }],
      arguments: { path: "/tmp/a", blob: "z".repeat(4_000) },
      error: { code: "E_DEMO", message: "m".repeat(1000) },
    };
    const { slimmed, savedBytes, changed } = slimMcpCallResult(raw, FIXED_NOW.toISOString());
    expect(changed).toBe(true);
    expect(savedBytes).toBeGreaterThan(30_000);
    expect(slimmed).not.toBeNull();
    expect(slimmed?.ok).toBe(true);
    expect(slimmed?.toolName).toBe("read_file");
    expect(slimmed?.durationMs).toBe(42);
    expect(slimmed?.text).toBeUndefined();
    expect(slimmed?.textChars).toBe(20_000);
    expect(slimmed?.images).toBeUndefined();
    expect(slimmed?.imageCount).toBe(1);
    expect(slimmed?.arguments).toBeUndefined();
    expect(typeof slimmed?.argumentsChars).toBe("number");
    expect((slimmed?.error as { code?: string; message?: string })?.code).toBe("E_DEMO");
    expect(((slimmed?.error as { message?: string })?.message ?? "").length).toBe(500);
    expect(slimmed?.pruned).toBe(true);

    // Idempotent on second call
    expect(slimMcpCallResult(slimmed, FIXED_NOW.toISOString())).toEqual({
      slimmed: null,
      savedBytes: 0,
      changed: false,
    });
  });

  test("pruneOldRunTranscripts slims old machine_mcp_calls rows without deleting them and respects dryRun/0", async () => {
    f = await setup();
    const [machine] = await f.db
      .insert(schema.machines)
      .values({ orgId: f.org.id, name: "mac-1" })
      .returning();
    if (!machine) throw new Error("machine seed failed");

    const oldAt = new Date(FIXED_NOW.getTime() - 10 * DAY_MS);
    const recentAt = new Date(FIXED_NOW.getTime() - 2 * DAY_MS);
    const bigResult = {
      ok: true,
      text: "payload-".repeat(4000),
      images: [{ mediaType: "image/png", data: "a".repeat(2000) }],
    };
    const recentResult = { ok: true, text: "fresh-".repeat(2000) };

    await f.db.insert(schema.machineMcpCalls).values([
      { machineId: machine.id, callId: "call-old-1", orgId: f.org.id, result: bigResult, createdAt: oldAt },
      { machineId: machine.id, callId: "call-recent-1", orgId: f.org.id, result: recentResult, createdAt: recentAt },
    ]);

    // Dry run estimates savings without mutating rows
    const dry = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, days: 0, mcpCallDays: 7, dryRun: true });
    expect(dry.mcpCalls).toBe(1);
    expect(dry.estimatedSavedBytes).toBeGreaterThan(20_000);
    expect(dry.savedBytes).toBe(0);

    // Disabled with mcpCallDays: 0
    const off = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, days: 0, mcpCallDays: 0 });
    expect(off.mcpCalls).toBe(0);

    // Live prune slims only the old row and keeps both rows intact
    const live = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, days: 0, mcpCallDays: 7 });
    expect(live.mcpCalls).toBe(1);
    expect(live.savedBytes).toBeGreaterThan(20_000);

    const rows = await f.db.select().from(schema.machineMcpCalls);
    expect(rows.length).toBe(2);
    const oldRow = rows.find((r) => r.callId === "call-old-1");
    const recentRow = rows.find((r) => r.callId === "call-recent-1");
    expect(oldRow?.result?.pruned).toBe(true);
    expect(oldRow?.result?.ok).toBe(true);
    expect(oldRow?.result?.text).toBeUndefined();
    expect(oldRow?.result?.imageCount).toBe(1);
    expect(recentRow?.result).toEqual(recentResult);

    // Second pass is idempotent
    const second = await pruneOldRunTranscripts(f.db, { now: FIXED_NOW, days: 0, mcpCallDays: 7 });
    expect(second.mcpCalls).toBe(0);
  });

  test("runPgliteLightMaintenance enforces builtInDatabase, env guard, and never uses VACUUM FULL", async () => {
    expect(pgliteLightVacuumEnabled({})).toBe(true);
    expect(pgliteLightVacuumEnabled({ DB_LIGHT_VACUUM: "0" })).toBe(false);
    expect(pgliteLightVacuumEnabled({ DB_LIGHT_VACUUM: "false" })).toBe(false);
    expect(pgliteLightVacuumEnabled({ DB_LIGHT_VACUUM: "1" })).toBe(true);

    const executed: string[] = [];
    const mockDb = {
      execute: async (query: unknown) => {
        executed.push(JSON.stringify(query));
        return [] as never;
      },
    };

    // External PostgreSQL must ALWAYS skip
    const ext = await runPgliteLightMaintenance(mockDb, { builtInDatabase: false });
    expect(ext.ran).toBe(false);
    expect(ext.skippedReason).toBe("external_database");
    expect(executed.length).toBe(0);

    // DB_LIGHT_VACUUM=0 skips
    const disabled = await runPgliteLightMaintenance(mockDb, {
      builtInDatabase: true,
      env: { DB_LIGHT_VACUUM: "0" },
    });
    expect(disabled.ran).toBe(false);
    expect(disabled.skippedReason).toBe("disabled");
    expect(executed.length).toBe(0);

    // Dry run returns exact statements without executing
    const dry = await runPgliteLightMaintenance(mockDb, { builtInDatabase: true, dryRun: true });
    expect(dry.ran).toBe(false);
    expect(dry.skippedReason).toBe("dry_run");
    expect(dry.tables).toEqual([...LIGHT_VACUUM_TABLES]);
    for (const stmt of dry.statements) {
      expect(stmt.startsWith("VACUUM (ANALYZE) ")).toBe(true);
      expect(stmt.toUpperCase()).not.toContain("FULL");
    }
    expect(executed.length).toBe(0);

    // Real embedded PGlite executes VACUUM (ANALYZE) outside a transaction cleanly
    f = await setup();
    const real = await runPgliteLightMaintenance(f.db, { builtInDatabase: true });
    expect(real.ran).toBe(true);
    expect(real.tables).toEqual([...LIGHT_VACUUM_TABLES]);
  });

  test("storedTranscript with keepSystem preserves existing DB system blocks while omitting them from payload", async () => {
    f = await setup();
    const initialSystem = [{ text: "S".repeat(60_000) }];
    const initialTranscript = {
      system: initialSystem,
      systemChars: 60_000,
      hardPromptKey: "hard-1",
      softPromptKey: "soft-1",
      messages: [{ role: "user", content: "hello" }],
    };
    const run = await seedRun(f, { status: "running", transcript: initialTranscript });

    // Fingerprint detects unchanged vs changed system
    const h1 = systemBlocksFingerprint(initialSystem);
    expect(systemBlocksFingerprint([{ text: "S".repeat(60_000) }])).toBe(h1);
    expect(systemBlocksFingerprint([{ text: "S".repeat(60_000) }, { text: "extra" }])).not.toBe(h1);

    // Update messages with keepSystem: true — DB keeps full system intact
    const updatedTranscript = {
      ...initialTranscript,
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "world" },
      ],
    };
    const keepSql = storedTranscript(updatedTranscript, { keepSystem: true });
    const stringChunks = keepSql.queryChunks.filter((c): c is string => typeof c === "string");
    expect(stringChunks.some((s) => s.includes("S".repeat(1000)))).toBe(false);
    expect(stringChunks.join("")).not.toContain("S".repeat(1000));

    await f.db
      .update(schema.agentRuns)
      .set({ transcript: keepSql })
      .where(eq(schema.agentRuns.id, run.id));

    const [row] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    const saved = row?.transcript as Record<string, unknown>;
    expect(saved.system).toEqual(initialSystem);
    expect(saved.hardPromptKey).toBe("hard-1");
    expect(saved.softPromptKey).toBe("soft-1");
    expect((saved.messages as unknown[]).length).toBe(2);
  });
});
