import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { createDatabase, untimedTransaction } from "../src/client";
import { dbLane, isPgliteMaintenanceSql, openPglite, type PgliteQueueDiagnostics } from "../src/pglite";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withFolder<T>(run: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), "agentes-pglite-stuck-"));
  try {
    return await run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("a query on the outer handle inside a transaction is refused instead of queueing behind itself", async () => {
  await withFolder(async (folder) => {
    const { pg, ready } = openPglite(folder);
    await ready;
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await pg.query("create table kept (id int)");
      // The refusal is what saves the queue: it throws where the caller is, the transaction rolls back,
      // and the next query runs at once instead of waiting behind a turn that waits for it.
      await expect(
        pg.transaction(async (tx) => {
          await tx.query("insert into kept values (1)");
          await pg.query("select 1");
        }),
      ).rejects.toThrow(/use the transaction it was given \(tx\) instead/);
      expect(warned.mock.calls.some((call) => String(call[0]).includes("pglite-reentrant-turn"))).toBe(true);
      const { rows } = await pg.query<{ n: number }>("select count(*)::int as n from kept");
      expect(rows[0]?.n).toBe(0);
      // A transaction asked the same way from inside one is refused the same way.
      await expect(
        pg.transaction(async () => {
          await pg.transaction(async () => {});
        }),
      ).rejects.toThrow(/inside a running transaction/);
      await pg.query("select 1");
    } finally {
      warned.mockRestore();
      await pg.close();
    }
  });
}, 20_000);

test("a transaction's own nested savepoint still runs: only the outer handle is refused", async () => {
  await withFolder(async (folder) => {
    // Through Drizzle, where a transaction nested in one is a savepoint on the same connection: it must
    // keep working, since the refusal is only for calls on the outer handle.
    const handle = createDatabase({ url: `pglite://${folder}`, poolMax: 1 });
    try {
      await handle.db.execute(sql`create table kept (id int)`);
      await handle.db.transaction(async (tx) => {
        await tx.execute(sql`insert into kept values (1)`);
        await tx.transaction(async (sp) => {
          await sp.execute(sql`insert into kept values (2)`);
        });
      });
      const rows = (await handle.db.execute(sql`select count(*)::int as n from kept`)) as unknown as {
        rows: { n: number }[];
      };
      expect(rows.rows[0]?.n).toBe(2);
    } finally {
      await handle.close();
    }
  });
}, 20_000);

test("work started inside a transaction but asking after it ended queues as usual", async () => {
  await withFolder(async (folder) => {
    const { pg, ready } = openPglite(folder);
    await ready;
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Started inside the transaction, asking only after it commits: the scope it inherited is since
      // inactive, so the refusal (for a call that would wait behind a running turn) does not fire.
      let deferred: Promise<{ rows: { x: number }[] }> | undefined;
      const tx = pg.transaction(async () => {
        deferred = (async () => {
          await sleep(60);
          return pg.query<{ x: number }>("select 1 as x");
        })();
        await held;
      });
      await sleep(10);
      release();
      await tx;
      expect((await deferred)?.rows).toEqual([{ x: 1 }]);
    } finally {
      await pg.close();
    }
  });
}, 20_000);

test("the diagnostics name the running turn, its lane and stack, and who waits behind it", async () => {
  await withFolder(async (folder) => {
    const { pg, ready } = openPglite(folder);
    await ready;
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const low = dbLane.run("low", () =>
        pg.transaction(async (tx) => {
          await held;
          await tx.query("select 1");
        }),
      );
      await sleep(20);
      const waitingLow = pg.query("select 2 as two");
      const waitingHigh = dbLane.run("high", () => pg.query("select 3 as three"));
      await sleep(20);
      const diagnostics = pg.queueDiagnostics();
      expect(diagnostics.running?.kind).toBe("transaction");
      expect(diagnostics.running?.lane).toBe("low");
      expect(diagnostics.running?.label).toBe("transaction");
      expect(diagnostics.running?.longTurn).toBe(false);
      expect(diagnostics.running?.startedAt).toBeTypeOf("number");
      expect(diagnostics.running?.runningMs).toBeGreaterThanOrEqual(0);
      expect(diagnostics.running?.stack).toContain("pglite-stuck.test");
      expect(diagnostics.low).toHaveLength(1);
      expect(diagnostics.low[0]?.label).toContain("select 2");
      expect(diagnostics.low[0]?.startedAt).toBeNull();
      expect(diagnostics.high).toHaveLength(1);
      expect(diagnostics.high[0]?.label).toContain("select 3");
      expect(diagnostics.high[0]?.waitedMs).toBeGreaterThanOrEqual(0);
      release();
      await Promise.all([low, waitingLow, waitingHigh]);
      expect(pg.queueDiagnostics()).toEqual({ running: null, high: [], low: [] });
    } finally {
      await pg.close();
    }
  });
}, 20_000);

test("a turn running past the stuck limit is reported once, with its queue", async () => {
  await withFolder(async (folder) => {
    const seen: PgliteQueueDiagnostics[] = [];
    const { pg, ready } = openPglite(folder, {
      stuckWarnMs: 60,
      onStuckTurn: (diagnostics) => seen.push(diagnostics),
    });
    await ready;
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tx = pg.transaction(async (tx) => {
        await held;
        await tx.query("select 1");
      });
      await sleep(10);
      const waiting = pg.query("select 1");
      await sleep(200);
      release();
      await Promise.all([tx, waiting]);
      // One report per stuck turn, however many checks pass while it runs.
      expect(seen).toHaveLength(1);
      expect(seen[0]?.running?.kind).toBe("transaction");
      expect(seen[0]?.running?.longTurn).toBe(false);
      expect(seen[0]?.running?.runningMs).toBeGreaterThanOrEqual(60);
      expect(seen[0]?.running?.stack).toContain("pglite-stuck.test");
      expect(seen[0]?.low).toHaveLength(1);
    } finally {
      await pg.close();
    }
  });
}, 20_000);

test("the database handle exposes the same diagnostics, empty while idle", async () => {
  await withFolder(async (folder) => {
    const handle = createDatabase({ url: `pglite://${folder}`, poolMax: 1 });
    try {
      await handle.ping();
      expect(handle.queueDiagnostics?.()).toEqual({ running: null, high: [], low: [] });
    } finally {
      await handle.close();
    }
  });
}, 20_000);

test("an untimed transaction marks its turn as a long turn", async () => {
  await withFolder(async (folder) => {
    const handle = createDatabase({ url: `pglite://${folder}`, poolMax: 1 });
    try {
      await handle.db.execute(sql`create table kept (id int)`);
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const work = untimedTransaction(handle.db, async (tx) => {
        await held;
        await tx.execute(sql`select 1`);
      });
      let running: PgliteQueueDiagnostics["running"] = null;
      for (let i = 0; i < 100 && !running; i++) {
        await sleep(10);
        running = handle.queueDiagnostics?.()?.running ?? null;
      }
      expect(running?.kind).toBe("transaction");
      expect(running?.longTurn).toBe(true);
      release();
      await work;
      expect(handle.queueDiagnostics?.()?.running).toBeNull();
    } finally {
      await handle.close();
    }
  });
}, 20_000);

test("VACUUM and ANALYZE statements are recognized and flagged as long turns", async () => {
  expect(isPgliteMaintenanceSql("VACUUM (ANALYZE) agent_runs")).toBe(true);
  expect(isPgliteMaintenanceSql("vacuum")).toBe(true);
  expect(isPgliteMaintenanceSql("  ANALYZE agent_runs")).toBe(true);
  expect(isPgliteMaintenanceSql("-- daily maintenance\nVACUUM (ANALYZE) agent_runs")).toBe(true);
  expect(isPgliteMaintenanceSql("/* maintenance */ ANALYZE agent_runs")).toBe(true);
  expect(isPgliteMaintenanceSql("EXPLAIN ANALYZE select 1")).toBe(false);
  expect(isPgliteMaintenanceSql("select 'vacuum'")).toBe(false);
  await withFolder(async (folder) => {
    const { pg, ready } = openPglite(folder);
    await ready;
    try {
      await pg.query("create table kept (id int)");
      await sleep(0);
      const normal = pg.query("select 1");
      expect(pg.queueDiagnostics().running).toMatchObject({ longTurn: false, label: "select 1" });
      await normal;
      await sleep(0);
      const vacuum = pg.query("VACUUM (ANALYZE) kept");
      expect(pg.queueDiagnostics().running).toMatchObject({
        longTurn: true,
        label: expect.stringContaining("VACUUM"),
      });
      await vacuum;
      await sleep(0);
      const analyze = pg.query("ANALYZE kept");
      expect(pg.queueDiagnostics().running).toMatchObject({ longTurn: true });
      await analyze;
      await sleep(0);
      expect(pg.queueDiagnostics().running).toBeNull();
    } finally {
      await pg.close();
    }
  });
}, 20_000);
