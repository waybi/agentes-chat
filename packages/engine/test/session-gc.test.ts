import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { expireOldBrainSessions, findExpiredBrainSessions, sessionGcDays, sessionGcDryRun } from "../src";
import { type Fixture, setup } from "./fixtures";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-15T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

async function insertRun(
  fixture: Fixture,
  opts: {
    session: string | null;
    status?: "queued" | "running" | "waiting_approval" | "waiting_input" | "done" | "failed" | "canceled";
    createdAt?: Date;
    updatedAt?: Date;
    finishedAt?: Date | null;
    workId?: string | null;
    background?: boolean;
  },
) {
  const status = opts.status ?? "done";
  const created = opts.createdAt ?? ago(10);
  const updated = opts.updatedAt ?? created;
  const finished =
    opts.finishedAt === undefined
      ? status === "done" || status === "failed" || status === "canceled"
        ? updated
        : null
      : opts.finishedAt;
  const [row] = await fixture.db
    .insert(schema.agentRuns)
    .values({
      orgId: fixture.org.id,
      agentId: fixture.agent.id,
      channelId: fixture.general.id,
      threadRootId: crypto.randomUUID(),
      triggerMessageId: crypto.randomUUID(),
      trigger: "mention",
      hop: 1,
      status,
      brainSessionId: opts.session,
      workId: opts.workId ?? null,
      background: opts.background ?? false,
      transcript: { messages: [{ role: "user", content: "keep me" }] },
      createdAt: created,
      updatedAt: updated,
      finishedAt: finished,
    })
    .returning();
  if (!row) throw new Error("run not inserted");
  return row;
}

async function insertWork(fixture: Fixture, status: "queued" | "live" | "done" | "failed" | "canceled", at: Date) {
  const [work] = await fixture.db
    .insert(schema.agentWorks)
    .values({
      orgId: fixture.org.id,
      agentId: fixture.agent.id,
      channelId: fixture.general.id,
      anchorMessageId: crypto.randomUUID(),
      ownThread: false,
      title: "background task",
      status,
      how: "agent",
      lastUpdateAt: at,
      startedAt: at,
      finishedAt: status === "done" || status === "failed" || status === "canceled" ? at : null,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!work) throw new Error("work not inserted");
  return work;
}

describe("brain session GC (server step 1 and 2)", () => {
  test("dry-run reports expired sessions without writing; real run clears only ended runs and keeps history", async () => {
    const fx = await setup();
    f = fx;
    const old = await insertRun(fx, {
      session: "sess-old-1",
      createdAt: ago(11),
      updatedAt: ago(11),
      finishedAt: ago(11),
    });
    const older = await insertRun(fx, {
      session: "sess-old-1",
      status: "canceled",
      createdAt: ago(9),
      updatedAt: ago(9),
      finishedAt: ago(9),
    });
    const recent = await insertRun(fx, {
      session: "sess-recent",
      createdAt: ago(2),
      updatedAt: ago(2),
      finishedAt: ago(2),
    });
    const exactlyCutoff = await insertRun(fx, {
      session: "sess-cutoff",
      createdAt: ago(7),
      updatedAt: ago(7),
      finishedAt: ago(7),
    });

    const candidates = await findExpiredBrainSessions(fx.db, { now: NOW });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ agentId: fx.agent.id, brainSessionId: "sess-old-1", runCount: 2 });
    expect(candidates[0]?.lastUsedAt.toISOString()).toBe(ago(9).toISOString());

    const dry = await expireOldBrainSessions(fx.db, { now: NOW, dryRun: true });
    expect(dry).toMatchObject({
      dryRun: true,
      maxAgeDays: 7,
      expiredSessions: 1,
      expiredRuns: 2,
      sessionsCleared: 0,
      runsCleared: 0,
    });
    expect(dry.candidates).toHaveLength(1);
    const unchanged = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, old.id));
    expect(unchanged[0]?.brainSessionId).toBe("sess-old-1");

    const ran = await expireOldBrainSessions(fx.db, { now: NOW, dryRun: false });
    expect(ran).toMatchObject({
      dryRun: false,
      expiredSessions: 1,
      expiredRuns: 2,
      sessionsCleared: 1,
      runsCleared: 2,
    });

    const rows = await fx.db.select().from(schema.agentRuns);
    expect(rows).toHaveLength(4);
    expect(rows.find((row) => row.id === old.id)?.brainSessionId).toBeNull();
    expect(rows.find((row) => row.id === older.id)?.brainSessionId).toBeNull();
    // Rows, transcripts and the message history are untouched.
    expect(rows.find((row) => row.id === old.id)?.transcript).toEqual({
      messages: [{ role: "user", content: "keep me" }],
    });
    expect(rows.find((row) => row.id === recent.id)?.brainSessionId).toBe("sess-recent");
    expect(rows.find((row) => row.id === exactlyCutoff.id)?.brainSessionId).toBe("sess-cutoff");
    expect(await findExpiredBrainSessions(fx.db, { now: NOW })).toEqual([]);
  });

  test("an active run with the same brain session always blocks clearing", async () => {
    const fx = await setup();
    f = fx;
    for (const status of ["queued", "running", "waiting_approval", "waiting_input"] as const) {
      const session = `sess-active-${status}`;
      const finished = await insertRun(fx, {
        session,
        createdAt: ago(20),
        updatedAt: ago(20),
        finishedAt: ago(20),
      });
      const active = await insertRun(fx, {
        session,
        status,
        createdAt: ago(1),
        updatedAt: ago(1),
        finishedAt: null,
      });
      expect(await findExpiredBrainSessions(fx.db, { now: NOW })).toEqual([]);
      const result = await expireOldBrainSessions(fx.db, { now: NOW, dryRun: false });
      expect(result).toMatchObject({ expiredSessions: 0, sessionsCleared: 0, runsCleared: 0 });
      const stored = await fx.db.select().from(schema.agentRuns);
      expect(stored.find((row) => row.id === finished.id)?.brainSessionId).toBe(session);
      expect(stored.find((row) => row.id === active.id)?.brainSessionId).toBe(session);
      // Clean up this scenario's runs so the next status starts with an empty database.
      await fx.db.delete(schema.agentRuns);
    }
  });

  test("unfinished background work, pending approvals and open questions protect their session", async () => {
    const fx = await setup();
    f = fx;
    const at = ago(12);
    const liveWork = await insertWork(fx, "live", at);
    const liveRun = await insertRun(fx, { session: "sess-work", finishedAt: at, updatedAt: at, workId: liveWork.id });
    const queuedWork = await insertWork(fx, "queued", at);
    const queuedRun = await insertRun(fx, {
      session: "sess-queued-work",
      finishedAt: at,
      updatedAt: at,
      workId: queuedWork.id,
    });
    const approvalRun = await insertRun(fx, { session: "sess-approval", finishedAt: at, updatedAt: at });
    const [approval] = await fx.db
      .insert(schema.approvals)
      .values({
        orgId: fx.org.id,
        runId: approvalRun.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: "tool-approval",
        tool: "post_message",
        scope: "chat:write",
        params: {},
        actionHash: "hash-approval",
        title: "Send it",
        expiresAt: new Date(NOW.getTime() + DAY_MS),
      })
      .returning();
    const questionRun = await insertRun(fx, { session: "sess-question", finishedAt: at, updatedAt: at });
    const [question] = await fx.db
      .insert(schema.agentQuestions)
      .values({
        orgId: fx.org.id,
        runId: questionRun.id,
        agentId: fx.agent.id,
        channelId: fx.general.id,
        toolUseId: "tool-question",
        text: "Which one?",
        expiresAt: new Date(NOW.getTime() + DAY_MS),
      })
      .returning();

    expect(await findExpiredBrainSessions(fx.db, { now: NOW })).toEqual([]);
    const blocked = await expireOldBrainSessions(fx.db, { now: NOW });
    expect(blocked).toMatchObject({ expiredSessions: 0, sessionsCleared: 0, runsCleared: 0 });
    for (const run of [liveRun, queuedRun, approvalRun, questionRun]) {
      const [row] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
      expect(row?.brainSessionId).toBe(run.brainSessionId);
    }

    // Once each wait ends and the former waits are old, the sessions become eligible.
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "done", finishedAt: at, updatedAt: at })
      .where(eq(schema.agentWorks.id, liveWork.id));
    await fx.db
      .update(schema.agentWorks)
      .set({ status: "failed", finishedAt: at, updatedAt: at })
      .where(eq(schema.agentWorks.id, queuedWork.id));
    await fx.db
      .update(schema.approvals)
      .set({ status: "approved" })
      .where(eq(schema.approvals.id, approval?.id ?? ""));
    await fx.db
      .update(schema.agentQuestions)
      .set({ status: "answered" })
      .where(eq(schema.agentQuestions.id, question?.id ?? ""));

    const expired = await expireOldBrainSessions(fx.db, { now: NOW });
    expect(expired.expiredSessions).toBe(4);
    expect(expired.sessionsCleared).toBe(4);
    expect(expired.runsCleared).toBe(4);
  });

  test("defaults to 7 days, SESSION_GC_DAYS=0 disables and SESSION_GC_DRY_RUN=1 only reports", async () => {
    expect(sessionGcDays({})).toBe(7);
    expect(sessionGcDays({ SESSION_GC_DAYS: "0" })).toBe(0);
    expect(sessionGcDays({ SESSION_GC_DAYS: "14" })).toBe(14);
    expect(sessionGcDays({ SESSION_GC_DAYS: "nope" })).toBe(7);
    expect(sessionGcDryRun({})).toBe(false);
    expect(sessionGcDryRun({ SESSION_GC_DRY_RUN: "0" })).toBe(false);
    expect(sessionGcDryRun({ SESSION_GC_DRY_RUN: "1" })).toBe(true);

    const fx = await setup();
    f = fx;
    await insertRun(fx, { session: "sess-6d", createdAt: ago(6), updatedAt: ago(6), finishedAt: ago(6) });
    await insertRun(fx, { session: "sess-8d", createdAt: ago(8), updatedAt: ago(8), finishedAt: ago(8) });
    expect((await findExpiredBrainSessions(fx.db, { now: NOW })).map((c) => c.brainSessionId)).toEqual(["sess-8d"]);

    const disabled = await expireOldBrainSessions(fx.db, { now: NOW, maxAgeDays: 0 });
    expect(disabled).toMatchObject({ expiredSessions: 0, sessionsCleared: 0, runsCleared: 0 });
    expect(await findExpiredBrainSessions(fx.db, { now: NOW, maxAgeDays: 0 })).toEqual([]);

    const rows = await fx.db.select().from(schema.agentRuns);
    expect(rows.every((row) => row.brainSessionId !== null)).toBe(true);
  });
});
