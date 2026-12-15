import { afterEach, describe, expect, test } from "bun:test";
import type { PerfSummary } from "@agenteschat/engine";
import { browser, createTestServer, joinByInvitation, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;

afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe("GET /api/app/organizations/:orgId/usage/perf-summary", () => {
  test("1. unauthenticated request returns 401", async () => {
    t = await createTestServer();
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);

    const anon = browser(t);
    const res = await anon(`/api/app/organizations/${orgId}/usage/perf-summary`);
    expect(res.status).toBe(401);
  });

  test("2. non-admin member returns 403", async () => {
    t = await createTestServer();
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const member = await joinByInvitation(t, owner, orgId, "member@example.com");

    const res = await member(`/api/app/organizations/${orgId}/usage/perf-summary`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "forbidden" } });
  });

  test("3. invalid query parameters return 400", async () => {
    t = await createTestServer();
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId } = await seedOrg(owner);
    const base = `/api/app/organizations/${orgId}/usage/perf-summary`;

    expect((await owner(`${base}?hours=0`)).status).toBe(400);
    expect((await owner(`${base}?hours=999`)).status).toBe(400);
    expect((await owner(`${base}?hours=24&since=2026-12-14T00:00:00Z`)).status).toBe(400);
    expect((await owner(`${base}?agentId=bad`)).status).toBe(400);
  });

  test("4. admin request after a real drained turn returns 200 with complete PerfSummary schema", async () => {
    t = await createTestServer();
    const owner = browser(t);
    await signUp(owner, "owner@example.com");
    const { orgId, channelId } = await seedOrg(owner);

    const posted = await owner(`/api/app/organizations/${orgId}/channels/${channelId}/messages`, {
      json: { body: "@dev status?" },
    });
    expect(posted.status).toBe(201);
    await t.drain();

    const res = await owner(`/api/app/organizations/${orgId}/usage/perf-summary?hours=24`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as PerfSummary;

    expect(body.schemaVersion).toBe("1.0");
    expect(body.orgId).toBe(orgId);
    expect(body.window.hours).toBe(24);
    expect(body.overview.totalRuns).toBeGreaterThanOrEqual(1);
    expect(body.contextAndLatency.context.contextSteps).toBeGreaterThanOrEqual(1);
    expect(body.tokens.totals.calls).toBeGreaterThanOrEqual(1);
    expect(body.sessions).toBeDefined();
    expect(body.toolLoading).toBeDefined();
    expect(body.stretchBrake).toBeDefined();
    expect(body.toolErrors).toBeDefined();
    expect(Array.isArray(body.limitations)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("@dev status?");
  });
});
