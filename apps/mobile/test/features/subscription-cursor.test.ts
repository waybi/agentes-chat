import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

/*
 * The phone cannot render its hooks here, so this pins the wiring by its text, as the other phone tests do: what the
 * server confirms (ADR 0279) has to reach the catch-up, or a list that holds the newest message reads the page again.
 * The frame's own path (the connection handing `latestMessageId` to `onSubscribed`) is covered by the web's test of
 * the same confirmation.
 */
describe("the phone's subscription confirmation (ADR 0279)", () => {
  test("the newest message the server confirmed goes into the catch-up", () => {
    const live = src("features/chat/live.ts");
    const from = live.indexOf("const offSubscribed = connection?.onSubscribed((id, latestMessageId) => {");
    expect(from).toBeGreaterThan(-1);
    const handler = live.slice(from, live.indexOf("return () => {", from));
    expect(handler).toContain("if (id !== channelId) return;");
    expect(handler).toContain("void catchUpChannel(api, qc, orgId, channelId, {");
    expect(handler).toContain("upTo: latestMessageId,");
  });
});
