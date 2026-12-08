import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, schema } from "@agenteschat/db";
import {
  ALL_TOOLS,
  agentCanSearchWiki,
  createContextToolSource,
  createMissionRunToolSource,
  createWikiPage,
  DEFAULT_AGENT_SCOPES,
  getAgentAccess,
  grantedScopeKeys,
  indexSource,
  insertMessage,
  NON_WIKI_SEARCH_KINDS,
  openPersonAgentDm,
  RIGHT_HAND,
  searchKindsForWikiAccess,
  setAgentAccess,
  setAgentScopes,
  setWikiPageAudience,
  type ToolContext,
  type WikiActor,
  wikiHitsForAgent,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const person = (userId: string): WikiActor => ({ type: "person", userId });
const wikiDeps = () => ({ db: f.db, pubsub: f.pubsub, search: f.context });
const withoutWikiScopes = DEFAULT_AGENT_SCOPES.filter((s) => s !== "wiki:read" && s !== "wiki:write").map((scope) => ({
  connectionId: null,
  scope,
}));

async function runContext(agentId: string, channelId: string, userId = f.owner.id): Promise<ToolContext> {
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: { type: "person", userId },
    body: "check policy",
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      startedAt: new Date(),
    })
    .returning();
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run?.id as string,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
}

async function searchContext(
  ctx: ToolContext,
  input: { query: string; kinds?: string[]; limit?: number },
  deps = f.context,
) {
  const tools = await createContextToolSource(deps).tools(ctx);
  const tool = tools.find((t) => t.name === "search_context");
  if (!tool) throw new Error("search_context tool missing");
  return tool.execute(input, ctx);
}

async function seedWikiAndMessage(keyword = "zephyrvault") {
  const page = await createWikiPage(wikiDeps(), person(f.owner.id), f.org.id, {
    title: `${keyword} handbook`,
    body: `${keyword} ${keyword} ${keyword} secret wiki clause 42.`,
  });
  await indexSource(f.context, { orgId: f.org.id, kind: "wiki", sourceId: page.id });
  const msg = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: `channel note mentioning ${keyword} once`,
  });
  await indexSource(f.context, { orgId: f.org.id, kind: "message", sourceId: msg.id });
  return { page, msg };
}

describe("wiki:read enforcement in global context search", () => {
  test("searchKindsForWikiAccess handles omitted, empty, wiki-only and mixed kinds", () => {
    expect(searchKindsForWikiAccess(undefined, true)).toBeUndefined();
    expect(searchKindsForWikiAccess([], true)).toEqual([]);
    expect(searchKindsForWikiAccess(["wiki"], true)).toEqual(["wiki"]);
    expect(searchKindsForWikiAccess(["wiki", "message"], true)).toEqual(["wiki", "message"]);

    expect(searchKindsForWikiAccess(undefined, false)).toEqual([...NON_WIKI_SEARCH_KINDS]);
    expect(searchKindsForWikiAccess([], false)).toEqual([...NON_WIKI_SEARCH_KINDS]);
    expect(searchKindsForWikiAccess(["wiki"], false)).toBeNull();
    expect(searchKindsForWikiAccess(["wiki", "wiki"], false)).toBeNull();
    expect(searchKindsForWikiAccess(["wiki", "message"], false)).toEqual(["message"]);
    expect(searchKindsForWikiAccess(["message"], false)).toEqual(["message"]);
    expect(NON_WIKI_SEARCH_KINDS).not.toContain("wiki");
  });

  test("revoking wiki:read and wiki:write blocks wiki hits across all search_context modes without starving limit or embedding wiki-only queries", async () => {
    f = await setup();
    const { page, msg } = await seedWikiAndMessage();
    const ctx = await runContext(f.agent.id, f.general.id);

    // Baseline: agent with wiki:read sees the wiki page and hits cache.
    await grantedScopeKeys(f.db, f.org.id, f.agent.id);
    const before = await searchContext(ctx, { query: "zephyrvault" });
    expect(before.content).toContain("secret wiki clause 42");
    expect(before.content).toContain(`[wiki] id=${page.id}`);

    // Revoke wiki:read and wiki:write.
    await setAgentScopes(f.db, f.owner.id, f.org.id, f.agent.id, withoutWikiScopes);
    expect(await agentCanSearchWiki(f.db, f.org.id, f.agent.id)).toBe(false);

    // Omitted kinds: returns message, excludes wiki.
    const allKinds = await searchContext(ctx, { query: "zephyrvault" });
    expect(allKinds.content).toContain("channel note mentioning zephyrvault once");
    expect(allKinds.content).not.toContain("secret wiki clause 42");
    expect(allKinds.content).not.toContain("[wiki]");

    // Empty kinds array (search adapter treats [] as unfiltered): still excludes wiki.
    const emptyKinds = await searchContext(ctx, { query: "zephyrvault", kinds: [] });
    expect(emptyKinds.content).toContain("channel note mentioning zephyrvault once");
    expect(emptyKinds.content).not.toContain("[wiki]");

    // Explicit kinds: ["wiki"] skips index query and embedding provider entirely.
    let embedCalls = 0;
    const spiedDeps = {
      ...f.context,
      gateway: {
        ...f.context.gateway,
        embed: async (call: Parameters<typeof f.context.gateway.embed>[0]) => {
          embedCalls += 1;
          return f.context.gateway.embed(call);
        },
      },
    };
    const wikiOnly = await searchContext(ctx, { query: "zephyrvault", kinds: ["wiki"] }, spiedDeps);
    expect(wikiOnly.content).toBe("No results.");
    expect(embedCalls).toBe(0);

    // Mixed kinds: keeps only non-wiki hits.
    const mixed = await searchContext(ctx, { query: "zephyrvault", kinds: ["wiki", "message"] });
    expect(mixed.content).toContain(`[message] id=${msg.id}`);
    expect(mixed.content).not.toContain("[wiki]");

    // Limit starvation check: even when the wiki page ranks higher, limit=1 still returns the message.
    const topOne = await searchContext(ctx, { query: "zephyrvault", limit: 1 });
    expect(topOne.content).toContain(`[message] id=${msg.id}`);
    expect(topOne.content).not.toContain("[wiki]");

    // wikiHitsForAgent defense-in-depth (both 3-arg backward-compatible and 4-arg with orgId).
    const wikiHit = { kind: "wiki", sourceId: page.id };
    const msgHit = { kind: "message", sourceId: msg.id };
    const actor: WikiActor = { type: "agent", agentId: f.agent.id, requestedByUserId: f.owner.id };
    expect(await wikiHitsForAgent(f.db, actor, [wikiHit, msgHit])).toEqual([msgHit]);
    expect(await wikiHitsForAgent(f.db, actor, [wikiHit, msgHit], f.org.id)).toEqual([msgHit]);
  });

  test("direct database scope revocation takes effect immediately without waiting for scope cache", async () => {
    f = await setup();
    const { page } = await seedWikiAndMessage("freshrevoke");
    const ctx = await runContext(f.agent.id, f.general.id);

    // Populate the in-memory scope cache.
    await grantedScopeKeys(f.db, f.org.id, f.agent.id);
    expect((await searchContext(ctx, { query: "freshrevoke", kinds: ["wiki"] })).content).toContain(page.id);

    // Delete wiki scopes directly in SQL without invalidating caches.scopes.
    await f.db
      .delete(schema.agentScopes)
      .where(
        and(
          eq(schema.agentScopes.orgId, f.org.id),
          eq(schema.agentScopes.agentId, f.agent.id),
          inArray(schema.agentScopes.scope, ["wiki:read", "wiki:write"]),
        ),
      );

    expect((await searchContext(ctx, { query: "freshrevoke", kinds: ["wiki"] })).content).toBe("No results.");
    expect(
      await wikiHitsForAgent(f.db, { type: "agent", agentId: f.agent.id, requestedByUserId: f.owner.id }, [
        { kind: "wiki", sourceId: page.id },
      ]),
    ).toEqual([]);
  });

  test("respects wiki:write inheritance, ALL_TOOLS wildcard, per-tool allow and explicit denials", async () => {
    f = await setup();
    const { page } = await seedWikiAndMessage("matrixtoken");
    const ctx = await runContext(f.agent.id, f.general.id);
    const findsWiki = async () =>
      (await searchContext(ctx, { query: "matrixtoken", kinds: ["wiki"] })).content.includes(page.id);

    // wiki:write implies wiki:read.
    await setAgentScopes(f.db, f.owner.id, f.org.id, f.agent.id, [
      { connectionId: null, scope: "context:read" },
      { connectionId: null, scope: "wiki:write" },
    ]);
    expect(await findsWiki()).toBe(true);

    // ALL_TOOLS (*) inherits wiki:read unless denied.
    await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
      all: true,
      connectors: {},
      scopes: [],
      tools: { allow: [], deny: [] },
    });
    expect(await findsWiki()).toBe(true);

    // Explicit deny:search_wiki overrides ALL_TOOLS and wiki:read.
    await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
      all: true,
      connectors: {},
      scopes: [{ connectionId: null, scope: "wiki:read" }],
      tools: { allow: [], deny: [{ connectionId: null, name: "search_wiki" }] },
    });
    expect(await findsWiki()).toBe(false);

    // Explicit deny:read_wiki_page blocks wiki snippets even when wiki:read is granted.
    await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
      all: false,
      connectors: {},
      scopes: [
        { connectionId: null, scope: "context:read" },
        { connectionId: null, scope: "wiki:read" },
      ],
      tools: { allow: [], deny: [{ connectionId: null, name: "read_wiki_page" }] },
    });
    expect(await findsWiki()).toBe(false);

    // Explicit tool:search_wiki alone (without read_wiki_page denied) allows wiki search.
    await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
      all: false,
      connectors: {},
      scopes: [{ connectionId: null, scope: "context:read" }],
      tools: { allow: [{ connectionId: null, name: "search_wiki" }], deny: [] },
    });
    expect(await findsWiki()).toBe(true);

    // Explicit tool:read_wiki_page alone does not grant wiki search.
    await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
      all: false,
      connectors: {},
      scopes: [{ connectionId: null, scope: "context:read" }],
      tools: { allow: [{ connectionId: null, name: "read_wiki_page" }], deny: [] },
    });
    expect(await findsWiki()).toBe(false);

    // Keep ALL_TOOLS referenced explicitly via direct grant check as well.
    await f.db
      .delete(schema.agentScopes)
      .where(and(eq(schema.agentScopes.orgId, f.org.id), eq(schema.agentScopes.agentId, f.agent.id)));
    await f.db
      .insert(schema.agentScopes)
      .values({ orgId: f.org.id, agentId: f.agent.id, connectionId: null, scope: ALL_TOOLS });
    expect(await agentCanSearchWiki(f.db, f.org.id, f.agent.id)).toBe(true);

    // Agent with wiki:read still respects page-level agent audience limits.
    await setWikiPageAudience(wikiDeps(), f.owner.id, f.org.id, page.slug, null, []);
    expect(await findsWiki()).toBe(false);
  });

  test("right-hand agent in a 1:1 DM (searchForUser branch) drops wiki when wiki is turned off", async () => {
    f = await setup({ rightHand: true });
    const [lodi] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    if (!lodi) throw new Error("right hand agent missing");

    const { page, msg } = await seedWikiAndMessage("loditoken");
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, lodi.id);
    const ctx = await runContext(lodi.id, dm.id);

    // Default right hand reads the wiki in a 1:1 DM.
    expect((await searchContext(ctx, { query: "loditoken" })).content).toContain(`[wiki] id=${page.id}`);

    // Turn off wiki:read and wiki:write through setAgentAccess (stored as tool denials for right hand).
    const tree = await getAgentAccess(f.db, f.owner.id, f.org.id, lodi.id);
    await setAgentAccess(f.db, f.owner.id, f.org.id, lodi.id, {
      all: false,
      connectors: {},
      scopes: tree.builtins
        .filter((b) => b.scope && b.scope !== "wiki:read" && b.scope !== "wiki:write")
        .map((b) => ({ connectionId: null, scope: b.scope })),
      tools: { allow: [], deny: [] },
    });

    const after = await searchContext(ctx, { query: "loditoken" });
    expect(after.content).toContain(`[message] id=${msg.id}`);
    expect(after.content).not.toContain("[wiki]");
    expect((await searchContext(ctx, { query: "loditoken", kinds: ["wiki"] })).content).toBe("No results.");
  });

  test("mission MCP get_context respects wiki:read permission", async () => {
    f = await setup({ machines: true, missionTools: true });
    const { page } = await seedWikiAndMessage("missiontoken");
    const root = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "start mission",
    });
    const [mission] = await f.db
      .insert(schema.missions)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        threadRootId: root.id,
        agentId: f.agent.id,
        ownerId: f.owner.id,
        title: "Verify mission context",
        goal: "Check wiki permission",
        status: "active",
        mainSessionId: crypto.randomUUID(),
      })
      .returning();
    if (!mission) throw new Error("mission insert failed");

    const baseCtx = await runContext(f.agent.id, f.general.id);
    const ctx: ToolContext = {
      ...baseCtx,
      threadRootId: root.id,
      bridge: { machineId: crypto.randomUUID() },
    };
    const { db: _db, ...missionDeps } = f.missionDeps;
    const callGetContext = async () => {
      const tool = (await createMissionRunToolSource(missionDeps).tools(ctx)).find((t) => t.name === "get_context");
      if (!tool) throw new Error("get_context tool missing");
      return tool.execute({ query: "missiontoken" }, ctx);
    };

    const withScope = await callGetContext();
    expect(withScope.content).toContain("[wiki]");
    expect(withScope.content).toContain(page.title);

    await setAgentScopes(f.db, f.owner.id, f.org.id, f.agent.id, withoutWikiScopes);
    const withoutScope = await callGetContext();
    expect(withoutScope.content).toContain("[message]");
    expect(withoutScope.content).toContain("channel note mentioning missiontoken once");
    expect(withoutScope.content).not.toContain("[wiki]");
    expect(withoutScope.content).not.toContain("secret wiki clause 42");
  });

  test("wikiHitsForAgent fails closed for an unknown agent id", async () => {
    f = await setup();
    const { page, msg } = await seedWikiAndMessage("unknownagent");
    const unknown: WikiActor = { type: "agent", agentId: crypto.randomUUID(), requestedByUserId: f.owner.id };
    const wikiHit = { kind: "wiki", sourceId: page.id };
    const msgHit = { kind: "message", sourceId: msg.id };
    const hits = [wikiHit, msgHit];
    expect(await wikiHitsForAgent(f.db, unknown, hits)).toEqual([msgHit]);
    expect(await wikiHitsForAgent(f.db, unknown, hits, f.org.id)).toEqual([msgHit]);
  });
});
