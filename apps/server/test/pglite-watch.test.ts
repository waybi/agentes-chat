import { expect, test } from "bun:test";
import type { PgliteQueueDiagnostics, PgliteTurnDiagnostics } from "@agenteschat/db";
import { watchPglite } from "../src/pglite-watch";

type Line = { msg: string; fields?: Record<string, unknown> };

function waitingTurn(
  label = "select 1",
  stack = "Error: pglite turn\n    at health (file.ts:2:2)",
): PgliteTurnDiagnostics {
  return {
    kind: "query",
    lane: "low",
    label,
    enqueuedAt: 0,
    startedAt: null,
    waitedMs: 0,
    runningMs: null,
    longTurn: false,
    stack,
  };
}

function runningTurn(
  startedAt: number,
  options: { waiters?: boolean; longTurn?: boolean; runningMs?: number } = {},
): PgliteQueueDiagnostics {
  return {
    running: {
      kind: "transaction",
      lane: "low",
      label: "transaction",
      enqueuedAt: startedAt,
      startedAt,
      waitedMs: 0,
      runningMs: options.runningMs ?? 0,
      longTurn: options.longTurn ?? false,
      stack: "Error: pglite turn\n    at somewhere (file.ts:1:1)",
    },
    high: [],
    low: options.waiters === false ? [] : [waitingTurn()],
  };
}

function watched(
  options: {
    initial?: PgliteQueueDiagnostics | null;
    probe?: () => Promise<unknown>;
    probeMs?: number;
    longStuckMs?: number;
  } = {},
) {
  let at = 0;
  let exits = 0;
  let diagnostics: PgliteQueueDiagnostics | null = options.initial ?? runningTurn(0);
  const warns: Line[] = [];
  const errors: Line[] = [];
  const watch = watchPglite({
    diagnostics: () => diagnostics,
    probe: options.probe,
    probeMs: options.probeMs,
    log: {
      warn: (msg, fields) => warns.push({ msg, fields }),
      error: (msg, fields) => errors.push({ msg, fields }),
    },
    exit: () => exits++,
    everyMs: 3_600_000,
    warnMs: 45_000,
    stuckMs: 90_000,
    longStuckMs: options.longStuckMs,
    now: () => at,
  });
  return {
    warns,
    errors,
    setDiagnostics: (next: PgliteQueueDiagnostics | null) => {
      diagnostics = next;
    },
    check: async (atMs: number) => {
      at = atMs;
      await watch.check();
      watch.stop();
      return exits;
    },
  };
}

test("a turn stuck past its time with waiters: the process exits for a fresh one, with the turn and its queue named", async () => {
  const w = watched();
  expect(await w.check(0)).toBe(0);
  expect(await w.check(89_999)).toBe(0);
  expect(await w.check(90_000)).toBe(1);
  // And only once, however often the watchdog looks again.
  expect(await w.check(180_000)).toBe(1);
  expect(w.errors).toHaveLength(1);
  expect(w.errors[0]?.fields).toMatchObject({
    turnKind: "transaction",
    turnLane: "low",
    turnLongTurn: false,
    turnStartedAt: "1970-01-01T00:00:00.000Z",
    turnRunningMs: 90_000,
    waitingHigh: 0,
    waitingLow: 1,
  });
  expect(w.errors[0]?.fields?.turnStack).toContain("pglite turn");
  expect(w.errors[0]?.fields?.waiting).toEqual([expect.objectContaining({ kind: "query", label: "select 1" })]);
});

test("a turn past 90s with an empty queue warns but never exits", async () => {
  const w = watched({ initial: runningTurn(0, { waiters: false }) });
  expect(await w.check(0)).toBe(0);
  expect(await w.check(45_000)).toBe(0);
  expect(w.warns).toHaveLength(1);
  expect(await w.check(90_000)).toBe(0);
  expect(await w.check(600_000)).toBe(0);
  expect(w.errors).toHaveLength(0);
  expect(w.warns.some((line) => line.msg.includes("no queued waiters"))).toBe(true);
});

test("an empty queue whose probe answers also never exits", async () => {
  const w = watched({ initial: runningTurn(0, { waiters: false }), probe: async () => {} });
  expect(await w.check(0)).toBe(0);
  expect(await w.check(90_000)).toBe(0);
  expect(await w.check(600_000)).toBe(0);
  expect(w.errors).toHaveLength(0);
});

test("an empty queue whose probe never answers is blocked and exits", async () => {
  const w = watched({
    initial: runningTurn(0, { waiters: false }),
    probe: () => new Promise<void>(() => {}),
    probeMs: 5,
  });
  expect(await w.check(0)).toBe(0);
  expect(await w.check(90_000)).toBe(1);
  expect(w.errors).toHaveLength(1);
  expect(w.errors[0]?.fields).toMatchObject({ probeTimedOut: true, waitingLow: 0 });
});

test("a known long turn gets the long limit instead of 90s", async () => {
  const w = watched({ initial: runningTurn(0, { longTurn: true }), longStuckMs: 300_000 });
  expect(await w.check(0)).toBe(0);
  expect(await w.check(90_000)).toBe(0);
  expect(await w.check(299_999)).toBe(0);
  expect(w.errors).toHaveLength(0);
  expect(await w.check(300_000)).toBe(1);
  expect(w.errors[0]?.fields).toMatchObject({ turnLongTurn: true, waitingLow: 1 });
});

test("running long warns once per turn; a turn that ends in time never exits", async () => {
  const w = watched();
  expect(await w.check(0)).toBe(0);
  expect(await w.check(44_999)).toBe(0);
  expect(w.warns).toHaveLength(0);
  expect(await w.check(45_000)).toBe(0);
  expect(w.warns).toHaveLength(1);
  expect(await w.check(60_000)).toBe(0);
  expect(w.warns).toHaveLength(1);
  // The turn ends, and the queue drains: no exit, and the next long turn warns again.
  w.setDiagnostics({ running: null, high: [], low: [] });
  expect(await w.check(61_000)).toBe(0);
  w.setDiagnostics(runningTurn(61_000));
  expect(await w.check(61_000)).toBe(0);
  expect(w.warns).toHaveLength(1);
  expect(await w.check(61_000 + 45_000)).toBe(0);
  expect(w.warns).toHaveLength(2);
  expect(await w.check(61_000 + 89_999)).toBe(0);
  expect(w.errors).toHaveLength(0);
});

test("no running turn, or no snapshot yet, is never a stuck queue", async () => {
  const w = watched();
  w.setDiagnostics(null);
  expect(await w.check(600_000)).toBe(0);
  w.setDiagnostics({ running: null, high: [], low: [] });
  expect(await w.check(600_000)).toBe(0);
  expect(w.warns).toHaveLength(0);
  expect(w.errors).toHaveLength(0);
});

test("diagnostic logs expand at most the first five waiting stacks", async () => {
  const diagnostics = runningTurn(0, { waiters: false });
  diagnostics.low = Array.from({ length: 7 }, (_, index) =>
    waitingTurn(`select ${index}`, `Error: pglite turn\n    at waiting ${index} (file.ts:3:3)`),
  );
  const w = watched({ initial: diagnostics });
  expect(await w.check(0)).toBe(0);
  expect(await w.check(45_000)).toBe(0);
  const waiting = w.warns[0]?.fields?.waiting as { stack: string | null }[];
  expect(waiting).toHaveLength(7);
  expect(waiting.slice(0, 5).every((turn) => typeof turn.stack === "string")).toBe(true);
  expect(waiting.slice(5).every((turn) => turn.stack === null)).toBe(true);
});

test("thresholds can be overridden from the environment", async () => {
  const previous = process.env.PGLITE_STUCK_MS;
  process.env.PGLITE_STUCK_MS = "1000";
  try {
    let at = 0;
    let exits = 0;
    const watch = watchPglite({
      diagnostics: () => runningTurn(0),
      log: { warn: () => {}, error: () => {} },
      exit: () => exits++,
      everyMs: 3_600_000,
      now: () => at,
    });
    at = 0;
    await watch.check();
    at = 1_000;
    await watch.check();
    watch.stop();
    expect(exits).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.PGLITE_STUCK_MS;
    else process.env.PGLITE_STUCK_MS = previous;
  }
});
