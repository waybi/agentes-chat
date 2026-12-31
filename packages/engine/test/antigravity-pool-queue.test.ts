import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { schema } from "@agenteschat/db";
import {
  DEFAULT_ANTIGRAVITY_SIGN_IN_CAP,
  effectiveRoomRank,
  fullSignIns,
  ROOM_RANK_AGE_MS,
  ROOM_VIP_STARVATION_MS,
  roomGate,
  roomHead,
  roomVipStarvationMs,
  signInSlotOf,
  transitionRun,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { pairMachine, RUNNER } from "./machine-fixtures";

setDefaultTimeout(60_000);

let f: Fixture;
afterEach(async () => {
  delete process.env.ANTIGRAVITY_SIGN_IN_CAP;
  delete process.env.ROOM_VIP_STARVATION_MS;
  await f?.close();
  f = undefined as unknown as Fixture;
});

const { agentRuns, outbox } = schema;
const ACCOUNT = "0193f1c2-0000-7000-8000-00000000b001";
const AGY_KEY = `antigravity:${ACCOUNT}`;

async function computer() {
  const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, RUNNER);
  return machineId;
}

async function insertRun(values: Partial<typeof agentRuns.$inferInsert>) {
  const id = Bun.randomUUIDv7();
  const [run] = await f.db
    .insert(agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: id,
      triggerMessageId: id,
      trigger: "mention",
      hop: 1,
      status: "running",
      ...values,
    })
    .returning();
  if (!run) throw new Error("no run");
  return run;
}

const working = (machineId: string, key: string, beatAgo = 0) =>
  insertRun({
    heartbeatAt: new Date(Date.now() - beatAgo),
    transcript: { roomAsk: { machineId, at: Date.now() - 5_000, signIn: key } },
  });

const waiting = (machineId: string, key: string, extra: Record<string, unknown> = {}, sinceAgo = 60_000) =>
  insertRun({
    status: "waiting_input",
    waitingMachineId: machineId,
    transcript: {
      waitingForBrain: { kind: "antigravity", machineId, code: "busy", waitId: Bun.randomUUIDv7() },
      roomWaitSince: Date.now() - sinceAgo,
      signInWait: { key },
      ...extra,
    },
  });

const newcomer = () => ({ id: Bun.randomUUIDv7(), orgId: f.org.id });
const kicks = async () =>
  (await f.db.select().from(outbox))
    .filter((j) => j.dedupeKey?.includes(":sign-in-freed:"))
    .map((j) => (j.payload as { runId: string }).runId);

describe("antigravity sign-in slots, human VIP fast lane, and 30min anti-starvation", () => {
  test("signInSlotOf supports antigravity accounts with default cap 6, env override, and isolated keys", () => {
    const account = { id: ACCOUNT, label: "Gemini Pro", status: "active" as const };
    expect(DEFAULT_ANTIGRAVITY_SIGN_IN_CAP).toBe(6);
    // Even when Claude cap is 0, antigravity defaults to DEFAULT_ANTIGRAVITY_SIGN_IN_CAP (6).
    expect(signInSlotOf({ kind: "antigravity" }, 0)).toEqual({
      key: "antigravity:own",
      cap: DEFAULT_ANTIGRAVITY_SIGN_IN_CAP,
    });
    expect(signInSlotOf({ kind: "antigravity", account }, 0)).toEqual({
      key: AGY_KEY,
      cap: DEFAULT_ANTIGRAVITY_SIGN_IN_CAP,
    });
    expect(signInSlotOf({ kind: "antigravity", account }, 3)).toEqual({ key: AGY_KEY, cap: 3 });
    // Enterprise Google accounts still use antigravity sign-in slots; third-party providers do not.
    expect(signInSlotOf({ kind: "antigravity", account: { ...account, provider: "enterprise" } }, 2)).toEqual({
      key: AGY_KEY,
      cap: 2,
    });
    expect(signInSlotOf({ kind: "antigravity", account: { ...account, provider: "opencode" } }, 2)).toBeUndefined();

    // ANTIGRAVITY_SIGN_IN_CAP overrides default / passed cap; 0 disables it.
    process.env.ANTIGRAVITY_SIGN_IN_CAP = "4";
    expect(signInSlotOf({ kind: "antigravity", account }, 1)).toEqual({ key: AGY_KEY, cap: 4 });
    process.env.ANTIGRAVITY_SIGN_IN_CAP = "0";
    expect(signInSlotOf({ kind: "antigravity", account }, 2)).toBeUndefined();
    delete process.env.ANTIGRAVITY_SIGN_IN_CAP;

    // No key collision with claude_code on the same account ID.
    expect(signInSlotOf({ kind: "claude_code", account }, 2)?.key).toBe(ACCOUNT);
    expect(signInSlotOf({ kind: "antigravity", account }, 2)?.key).toBe(AGY_KEY);
  });

  test("effectiveRoomRank applies 10-min rank 2->1 and 30-min anti-starvation rank>=1->0 promotions", () => {
    const now = 10_000_000_000;
    expect(roomVipStarvationMs({})).toBe(ROOM_VIP_STARVATION_MS);
    expect(effectiveRoomRank(2, now - 5 * 60_000, now)).toBe(2);
    expect(effectiveRoomRank(2, now - ROOM_RANK_AGE_MS - 1, now)).toBe(1);
    expect(effectiveRoomRank(2, now - ROOM_VIP_STARVATION_MS, now)).toBe(0);
    expect(effectiveRoomRank(1, now - 15 * 60_000, now)).toBe(1);
    expect(effectiveRoomRank(1, now - ROOM_VIP_STARVATION_MS, now)).toBe(0);
    expect(effectiveRoomRank(0, now, now)).toBe(0);
    // Missing timestamp (since === 0) must never falsely promote.
    expect(effectiveRoomRank(2, 0, now)).toBe(2);
    expect(effectiveRoomRank(1, 0, now)).toBe(1);
  });

  test("human VIP fast lane: when cap >= 2, reserves 1 slot for rank 0 while capping non-VIP at cap - 1", async () => {
    f = await setup();
    const machineId = await computer();
    const slot2 = { key: AGY_KEY, cap: 2 };

    // 1 non-VIP running -> occupies 1 of 2 slots.
    await working(machineId, AGY_KEY);

    // 2nd non-VIP (rank 1 or rank 2) is blocked at cap - 1 = 1.
    const behindRank1 = await roomGate(f.db, newcomer(), machineId, { rank: 1, since: Date.now() }, slot2);
    expect(behindRank1?.cause).toBe("sign_in");
    const behindRank2 = await roomGate(f.db, newcomer(), machineId, { rank: 2, since: Date.now() }, slot2);
    expect(behindRank2?.cause).toBe("sign_in");

    // Human VIP (rank 0) enters immediately into the reserved 2nd slot.
    const vipRun = await insertRun({ heartbeatAt: new Date() });
    expect(await roomGate(f.db, vipRun, machineId, { rank: 0, since: Date.now() }, slot2)).toBeNull();

    // Now 2 runs are active -> even another human VIP is blocked at cap = 2.
    const secondVip = await roomGate(f.db, newcomer(), machineId, { rank: 0, since: Date.now() }, slot2);
    expect(secondVip?.cause).toBe("sign_in");

    // With cap = 3, 2 active runs still block a 3rd non-VIP (cap - 1 = 2), while a human VIP enters the 3rd slot.
    const slot3 = { key: AGY_KEY, cap: 3 };
    expect((await roomGate(f.db, newcomer(), machineId, { rank: 1, since: Date.now() }, slot3))?.cause).toBe("sign_in");
    expect(await roomGate(f.db, newcomer(), machineId, { rank: 0, since: Date.now() }, slot3)).toBeNull();
  });

  test("cap=6 admits 5 non-VIP runs, blocks the 6th non-VIP with sign_in, admits a rank-0 human into slot 6, and blocks the 7th VIP", async () => {
    f = await setup();
    const machineId = await computer();
    const slot6 = { key: AGY_KEY, cap: 6 };

    for (let i = 0; i < 5; i++) await working(machineId, AGY_KEY);

    // 6th non-VIP (rank 1 or rank 2) is blocked at cap - 1 = 5, keeping one slot for a person.
    expect((await roomGate(f.db, newcomer(), machineId, { rank: 1, since: Date.now() }, slot6))?.cause).toBe("sign_in");
    expect((await roomGate(f.db, newcomer(), machineId, { rank: 2, since: Date.now() }, slot6))?.cause).toBe("sign_in");

    // A rank-0 human enters the reserved 6th slot.
    const vipRun = await insertRun({ heartbeatAt: new Date() });
    expect(await roomGate(f.db, vipRun, machineId, { rank: 0, since: Date.now() }, slot6)).toBeNull();

    // Now all 6 slots are held: even another rank-0 human is blocked at cap = 6.
    expect((await roomGate(f.db, newcomer(), machineId, { rank: 0, since: Date.now() }, slot6))?.cause).toBe("sign_in");
  });

  test("when cap === 1, preserves strict rank 0 > rank 1 > rank 2 ordering", async () => {
    f = await setup();
    const machineId = await computer();
    const slot1 = { key: AGY_KEY, cap: 1 };

    const holder = await working(machineId, AGY_KEY);
    const r2 = await waiting(machineId, AGY_KEY, {}, 120_000);
    const r1 = await waiting(machineId, AGY_KEY, { roomAsked: true }, 60_000);
    const r0 = await waiting(machineId, AGY_KEY, { roomPeople: true }, 10_000);

    expect((await roomHead(f.db, machineId))?.id).toBe(r0.id);
    await transitionRun(f.db, holder.id, "running", "done");
    expect(await kicks()).toEqual([r0.id]);
    expect((await roomGate(f.db, r1, machineId, { rank: 1, since: Date.now() - 60_000 }, slot1))?.cause).toBe("line");
    expect((await roomGate(f.db, r2, machineId, { rank: 2, since: Date.now() - 120_000 }, slot1))?.cause).toBe("line");
    expect(await roomGate(f.db, r0, machineId, { rank: 0, since: Date.now() - 10_000 }, slot1)).toBeNull();
  });

  test("30-min anti-starvation promotes rank >= 1 to rank 0 and grants access to the reserved VIP slot", async () => {
    f = await setup();
    const machineId = await computer();
    const slot2 = { key: AGY_KEY, cap: 2 };

    // 1 non-VIP already running (fills the non-VIP quota of cap - 1 = 1).
    await working(machineId, AGY_KEY);

    // A background rank-2 run that has waited 31 minutes promotes to rank 0.
    const starvedSince = Date.now() - (ROOM_VIP_STARVATION_MS + 60_000);
    const starved = await waiting(machineId, AGY_KEY, {}, ROOM_VIP_STARVATION_MS + 60_000);
    // A newer human VIP waiting only 10 seconds ranks behind the starved run (same effective rank 0, older since).
    await waiting(machineId, AGY_KEY, { roomPeople: true }, 10_000);

    expect((await roomHead(f.db, machineId))?.id).toBe(starved.id);
    // The starved run is admitted into the reserved VIP slot even while 1 non-VIP is running.
    expect(await roomGate(f.db, starved, machineId, { rank: 2, since: starvedSince }, slot2)).toBeNull();
  });

  test("ROOM_VIP_STARVATION_MS env override controls anti-starvation threshold in DB queries and roomGate", async () => {
    process.env.ROOM_VIP_STARVATION_MS = "5000";
    f = await setup();
    const machineId = await computer();
    const slot2 = { key: AGY_KEY, cap: 2 };

    await working(machineId, AGY_KEY);
    const promotedSince = Date.now() - 6_000;
    const promoted = await waiting(machineId, AGY_KEY, {}, 6_000);
    await waiting(machineId, AGY_KEY, { roomPeople: true }, 1_000);

    expect((await roomHead(f.db, machineId))?.id).toBe(promoted.id);
    expect(await roomGate(f.db, promoted, machineId, { rank: 2, since: promotedSince }, slot2)).toBeNull();
  });

  test("fullSignIns tracks antigravity accounts while excluding antigravity:own", async () => {
    f = await setup();
    const machineId = await computer();
    await working(machineId, AGY_KEY);
    await working(machineId, AGY_KEY);
    await working(machineId, "antigravity:own");
    await working(machineId, "antigravity:own");

    const full = await fullSignIns(f.db, f.org.id, 2);
    expect(full.has(AGY_KEY)).toBe(true);
    expect(full.has("antigravity:own")).toBe(false);
    expect((await fullSignIns(f.db, f.org.id, 3)).has(AGY_KEY)).toBe(false);
  });
});
