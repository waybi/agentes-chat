import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dbLane, openPglite } from "../src/pglite";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a low turn that waited 200ms goes first once, then the page's high turn, then the rest", async () => {
  const folder = mkdtempSync(join(tmpdir(), "agentes-lanes-"));
  const { pg, ready } = openPglite(folder);
  await ready;
  const order: string[] = [];
  try {
    // The first low turn holds the lane while the other low work queues behind it and waits past the promotion
    // line. It holds it in a transaction, which can wait without taking the event loop: queued behind a turn that
    // blocks the loop (`pg_sleep`), the others would only enter the queue once it was over, and no promotion
    // would be due at all.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const low1 = dbLane.run("low", () =>
      pg.transaction(async (tx) => {
        await held;
        await tx.query("SELECT 1");
        order.push("low1");
      }),
    );
    await sleep(10);
    const low2 = dbLane.run("low", () => pg.query("SELECT 1").then(() => order.push("low2")));
    const low3 = dbLane.run("low", () => pg.query("SELECT 1").then(() => order.push("low3")));
    const high = dbLane.run("high", () => pg.query("SELECT 1").then(() => order.push("high")));
    // Long enough for the turns behind it to cross the line before the first one ends.
    await sleep(250);
    release();
    await Promise.all([low1, low2, low3, high]);
    // One promotion, not every low turn that is now old enough: otherwise the page waits behind the whole batch.
    expect(order).toEqual(["low1", "low2", "high", "low3"]);
  } finally {
    await pg.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
