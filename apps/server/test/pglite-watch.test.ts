import { expect, test } from "bun:test";
import type { PgliteQueueDiagnostics } from "@agenteschat/db";
import { watchPglite } from "../src/pglite-watch";

type Line = { msg: string; fields?: Record<string, unknown> };

function runningTurn(startedAt: number): PgliteQueueDiagnostics {
  return {
    running: {
      kind: "transaction",
      lane: "low",
      label: "transaction",
      enqueuedAt: startedAt,
      startedAt,
      waitedMs: 0,
      runningMs: 0,
      stack: "Error: pglite turn\n    at somewhere (file.ts:1:1)",
    },
    high: [],
    low: [
      {
        kind: "query",
        lane: "low",
        label: "select 1",
        enqueuedAt: startedAt,
        startedAt: null,
        waitedMs: 0,
        runningMs: null,
        stack: "Error: pglite turn\n    at health (file.ts:2:2)",
      },
    ],
  };
}

function watched() {
  let at = 0;
  let exits = 0;
  let diagnostics: PgliteQueueDiagnostics | null = runningTurn(0);
  const warns: Line[] = [];
  const errors: Line[] = [];
  const watch = watchPglite({
    diagnostics: () => diagnostics,
    log: {
      warn: (msg, fields) => warns.push({ msg, fields }),
      error: (msg, fields) => errors.push({ msg, fields }),
    },
    exit: () => exits++,
    everyMs: 3_600_000,
    warnMs: 45_000,
    stuckMs: 90_000,
    now: () => at,
  });
  return {
    warns,
    errors,
    setDiagnostics: (next: PgliteQueueDiagnostics | null) => {
      diagnostics = next;
    },
    check: (atMs: number) => {
      at = atMs;
      watch.check();
      watch.stop();
      return exits;
    },
  };
}

test("a turn stuck past its time: the process exits for a fresh one, with the turn and its queue named", () => {
  const w = watched();
  expect(w.check(0)).toBe(0);
  expect(w.check(89_999)).toBe(0);
  expect(w.check(90_000)).toBe(1);
  // And only once, however often the watchdog looks again.
  expect(w.check(180_000)).toBe(1);
  expect(w.errors).toHaveLength(1);
  expect(w.errors[0]?.fields).toMatchObject({
    turnKind: "transaction",
    turnLane: "low",
    turnStartedAt: "1970-01-01T00:00:00.000Z",
    turnRunningMs: 90_000,
    waitingHigh: 0,
    waitingLow: 1,
  });
  expect(w.errors[0]?.fields?.turnStack).toContain("pglite turn");
  expect(w.errors[0]?.fields?.waiting).toEqual([expect.objectContaining({ kind: "query", label: "select 1" })]);
});

test("running long warns once per turn; a turn that ends in time never exits", () => {
  const w = watched();
  expect(w.check(44_999)).toBe(0);
  expect(w.warns).toHaveLength(0);
  expect(w.check(45_000)).toBe(0);
  expect(w.warns).toHaveLength(1);
  expect(w.check(60_000)).toBe(0);
  expect(w.warns).toHaveLength(1);
  // The turn ends, and the queue drains: no exit, and the next long turn warns again.
  w.setDiagnostics({ running: null, high: [], low: [] });
  expect(w.check(61_000)).toBe(0);
  w.setDiagnostics(runningTurn(61_000));
  expect(w.check(61_000 + 45_000)).toBe(0);
  expect(w.warns).toHaveLength(2);
  expect(w.check(61_000 + 89_999)).toBe(0);
  expect(w.errors).toHaveLength(0);
});

test("no running turn, or no snapshot yet, is never a stuck queue", () => {
  const w = watched();
  w.setDiagnostics(null);
  expect(w.check(600_000)).toBe(0);
  w.setDiagnostics({ running: null, high: [], low: [] });
  expect(w.check(600_000)).toBe(0);
  expect(w.warns).toHaveLength(0);
  expect(w.errors).toHaveLength(0);
});
