import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@agenteschat/db";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  allowOutbound,
  type CustomDeps,
  connectCustomServer,
  createAgent,
  createConnectorToolSource,
  createToolGateway,
  type McpConnect,
  mcpSessionOver,
  postPersonMessage,
  saveCustomTools,
  setAgentAccess,
} from "../src";
import { type Fixture, setup } from "./fixtures";

const SOURCING_TOOLS = [
  { name: "sourcing_check_duplicate", access: "read" as const, readOnlyHint: true },
  { name: "sourcing_get_product_suppliers", access: "read" as const, readOnlyHint: true },
  { name: "sourcing_search_suppliers", access: "read" as const, readOnlyHint: true },
  { name: "sourcing_upsert_findings", access: "write" as const, readOnlyHint: false },
  { name: "sourcing_record_negotiation", access: "write" as const, readOnlyHint: false },
  { name: "sourcing_run_delta_scan", access: "write" as const, readOnlyHint: false },
  { name: "sourcing_toggle_monitor", access: "write" as const, readOnlyHint: false },
];

const TRUSTED_HANDLES = ["k0", "store-analyst", "store-lead", "store-auditor", "boss-assistant", "gemini"] as const;

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

function createSourcingMcp() {
  const calls: string[] = [];
  const connect: McpConnect = async () => {
    const server = new McpServer({ name: "ecom-sourcing", version: "1.0.0" });
    for (const t of SOURCING_TOOLS) {
      server.registerTool(
        t.name,
        {
          description: `v82 ${t.name}`,
          inputSchema: { query: z.string().optional() },
          annotations: { readOnlyHint: t.readOnlyHint },
        },
        async () => {
          calls.push(t.name);
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: t.name }) }] };
        },
      );
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    return mcpSessionOver(clientTransport);
  };
  return { connect, calls };
}

async function runContextFor(fx: Fixture, agentId: string) {
  const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
    body: "check sourcing",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId,
      channelId: fx.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  return {
    db: fx.db,
    orgId: fx.org.id,
    agentId,
    runId: run?.id ?? "",
    channelId: fx.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
  };
}

describe("v82 Phase 3 ecom-sourcing MCP isolation", () => {
  test("6 trusted agents discover & call all 7 sourcing_* tools; @worker2 is blocked from discovery & invocation even if all:true is re-enabled", async () => {
    f = await setup();
    const fx = f;
    const mcp = createSourcingMcp();
    allowOutbound({ cidrs: ["127.0.0.1"] });
    try {
      const deps: CustomDeps = {
        db: fx.db,
        keyWrappers: [fx.keyWrapper],
        publicUrl: "http://127.0.0.1:4310",
        resolveHost: async () => ["127.0.0.1"],
        connect: mcp.connect,
      };

      const trustedAgents: { handle: string; id: string }[] = [];
      for (const handle of TRUSTED_HANDLES) {
        const a = await createAgent(
          fx.db,
          fx.owner.id,
          fx.org.id,
          { name: handle, handle, instructions: "trusted" },
          { model: "claude-sonnet-5-5" },
        );
        trustedAgents.push({ handle, id: a.id });
      }
      const worker2 = await createAgent(
        fx.db,
        fx.owner.id,
        fx.org.id,
        { name: "Worker2", handle: "worker2", instructions: "s0 only" },
        { model: "claude-sonnet-5-5" },
      );

      // Connect ecom-sourcing (which by default grants to every agent including worker2)
      const started = await connectCustomServer(deps, fx.owner.id, fx.org.id, {
        serverUrl: "http://127.0.0.1:3101/mcp/sourcing",
        apiKey: "scm_test_bearer_token",
        label: "ecom-sourcing",
      });
      expect(started.status).toBe("connected");
      if (started.status !== "connected") return;
      const conn = started.server;

      // Admin tool classification review (3 read + 4 write)
      await saveCustomTools(deps, fx.owner.id, fx.org.id, conn.id, {
        label: "ecom-sourcing",
        tools: SOURCING_TOOLS.map((t) => ({
          name: t.name,
          access: t.access,
          label: t.name,
          confirmed: true,
        })),
      });

      // Apply Phase 3 whitelist: grant to 6 trusted agents, revoke + explicit deny all 7 tools on worker2
      for (const a of trustedAgents) {
        await setAgentAccess(fx.db, fx.owner.id, fx.org.id, a.id, {
          all: false,
          connectors: { [conn.id]: true },
          scopes: [],
          tools: { allow: [], deny: [] },
        });
      }
      const denyAllSeven = SOURCING_TOOLS.map((t) => ({ connectionId: conn.id, name: `ecom_sourcing_${t.name}` }));
      await setAgentAccess(fx.db, fx.owner.id, fx.org.id, worker2.id, {
        all: false,
        connectors: { [conn.id]: false },
        scopes: [],
        tools: { allow: [], deny: denyAllSeven },
      });

      const source = createConnectorToolSource(deps);
      const gateway = createToolGateway({ sources: [source] });

      // 1) All 6 trusted agents discover all 7 tools and can execute both read & write tools
      const sampleTrustedCtx = await runContextFor(fx, trustedAgents[0]!.id);
      const offeredNames = (await gateway.list(sampleTrustedCtx)).map((t) => t.name).sort();
      expect(offeredNames).toHaveLength(7);
      for (const t of SOURCING_TOOLS) {
        expect(offeredNames.some((n) => n.endsWith(t.name))).toBe(true);
      }

      for (const a of trustedAgents) {
        const ctx = await runContextFor(fx, a.id);
        const list = await gateway.list(ctx);
        expect(list).toHaveLength(7);
      }

      const checkToolName = offeredNames.find((n) => n.endsWith("sourcing_check_duplicate"))!;
      const scanToolName = offeredNames.find((n) => n.endsWith("sourcing_run_delta_scan"))!;
      expect((await gateway.invoke(sampleTrustedCtx, { toolUseId: "ok1", name: checkToolName, input: {} })).type).toBe(
        "result",
      );
      expect((await gateway.invoke(sampleTrustedCtx, { toolUseId: "ok2", name: scanToolName, input: {} })).type).toBe(
        "result",
      );
      expect(mcp.calls).toEqual(["sourcing_check_duplicate", "sourcing_run_delta_scan"]);

      // 2) @worker2 discovers 0 sourcing_* tools and EVERY direct invocation is rejected without reaching MCP
      const callsBeforeWorker2 = mcp.calls.length;
      const worker2Ctx = await runContextFor(fx, worker2.id);
      expect(await gateway.list(worker2Ctx)).toEqual([]);
      for (const fullName of offeredNames) {
        const res = await gateway.invoke(worker2Ctx, {
          toolUseId: `deny_${fullName}`,
          name: fullName,
          input: {},
        });
        expect(res.type).toBe("result");
        if (res.type === "result") {
          expect(res.output.isError).toBe(true);
          expect(String(res.output.content ?? "")).toContain("turned off");
        }
      }
      expect(mcp.calls.length).toBe(callsBeforeWorker2);

      // 3) Defense in depth: even if someone accidentally re-enables all:true on @worker2, explicit deny:* still blocks all 7 tools
      await setAgentAccess(fx.db, fx.owner.id, fx.org.id, worker2.id, {
        all: true,
        connectors: {},
        scopes: [],
        tools: { allow: [], deny: denyAllSeven },
      });
      const worker2AllCtx = await runContextFor(fx, worker2.id);
      expect(await gateway.list(worker2AllCtx)).toEqual([]);
      for (const fullName of offeredNames) {
        const res = await gateway.invoke(worker2AllCtx, {
          toolUseId: `deny_all_${fullName}`,
          name: fullName,
          input: {},
        });
        expect(res.type).toBe("result");
        if (res.type === "result") {
          expect(res.output.isError).toBe(true);
          expect(String(res.output.content ?? "")).toContain("turned off");
        }
      }
      expect(mcp.calls.length).toBe(callsBeforeWorker2);
    } finally {
      allowOutbound({});
    }
  });
});
