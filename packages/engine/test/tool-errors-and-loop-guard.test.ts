import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq, schema } from "@agenteschat/db";
import {
  addChannelMember,
  clearBridgeLoopGuard,
  createChannel,
  createContextToolSource,
  createToolGateway,
  createWikiPage,
  createWikiToolSource,
  grantScopes,
  invokeToolForRun,
  postPersonMessage,
  presentTools,
  resolveCall,
  type ToolContext,
  type ToolDefinition,
} from "../src";
import {
  canonicalJson,
  isDeterministicToolFailure,
  isToolLoopGuardEnabled,
  TurnLoopGuard,
  toolLoopGuardMax,
} from "../src/tools/loop-guard";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function ctxOf(fx: Fixture, extra: Partial<ToolContext> = {}): Promise<ToolContext> {
  const msg = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
    body: "check this",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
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
    agentId: fx.agent.id,
    runId: run?.id ?? "",
    channelId: fx.general.id,
    threadRootId: msg.id,
    triggerMessageId: msg.id,
    ...extra,
  };
}

// ── 1. directory.ts: multi-harness prefixes + use_tool field aliases + empty tool error ──

describe("directory.ts: multi-harness prefixes and use_tool aliases", () => {
  const makeTool = (name: string): ToolDefinition => ({
    name,
    description: `Tool ${name}`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    scope: "drive:read",
    execute: async (input) => ({ content: `${name}:${JSON.stringify(input)}` }),
  });

  const target = makeTool("drive_search_files");
  const all = new Map<string, ToolDefinition>([[target.name, target]]);
  const shown = presentTools([target], () => false, []);

  const resolve = (name: string, input: Record<string, unknown>) => resolveCall(shown, all, { name, input });

  test("strips multiple MCP harness prefixes on direct and use_tool calls", () => {
    const prefixes = ["mcp__agentes__", "mcp__agentes:", "agenteschat_agentes:", "agenteschat_agentes__"];
    for (const prefix of prefixes) {
      const direct = resolve(`${prefix}drive_search_files`, { q: "roadmap" });
      expect(direct).toEqual({ call: { name: "drive_search_files", input: { q: "roadmap" } } });

      const viaUse = resolve(`${prefix}use_tool`, {
        tool: `${prefix}drive_search_files`,
        arguments: { q: "roadmap" },
      });
      expect(viaUse).toEqual({ call: { name: "drive_search_files", input: { q: "roadmap" } } });
    }
  });

  test("transparently accepts name/tool_name and args/input aliases in use_tool", () => {
    const withNameArgs = resolve("use_tool", { name: "drive_search_files", args: { q: "spec" } });
    expect(withNameArgs).toEqual({ call: { name: "drive_search_files", input: { q: "spec" } } });

    const withToolNameInput = resolve("use_tool", { tool_name: "drive_search_files", input: { q: "budget" } });
    expect(withToolNameInput).toEqual({ call: { name: "drive_search_files", input: { q: "budget" } } });

    // Empty `tool` falls back to `name`, null `arguments` falls back to `args`.
    const fallback = resolve("use_tool", {
      tool: "   ",
      name: "drive_search_files",
      arguments: null,
      args: { q: "ok" },
    });
    expect(fallback).toEqual({ call: { name: "drive_search_files", input: { q: "ok" } } });
  });

  test("returns a clear corrective error when use_tool has an empty or missing tool name", () => {
    const empty = resolveCall(shown, all, { name: "use_tool", input: { tool: "" } });
    expect(empty).toEqual({
      error: 'Name the tool in "tool" and give its input in "arguments". Find the exact name with find_tools.',
    });

    const missing = resolveCall(shown, all, { name: "use_tool", input: { arguments: { q: "x" } } });
    expect(missing).toEqual({
      error: 'Name the tool in "tool" and give its input in "arguments". Find the exact name with find_tools.',
    });
  });
});

// ── 2. context/tools.ts: read_conversation & expand actionable errors + UUID support ──

describe("context/tools.ts: read_conversation and expand errors", () => {
  test("read_conversation supports channel UUID, lists readable public channels without leaking private ones, and validates message/thread_id formats", async () => {
    f = await setup();
    const engineering = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "engineering",
      visibility: "public",
    });
    await addChannelMember(f.db, f.owner.id, f.org.id, engineering.id, { agentId: f.agent.id });
    const secretPrivate = await createChannel(f.db, f.owner.id, f.org.id, {
      name: "secret-private",
      visibility: "private",
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, engineering.id, {
      body: "deploy checklist ready",
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, secretPrivate.id, {
      body: "top secret",
    });

    const gateway = createToolGateway({
      sources: [createContextToolSource(f.context)],
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ scope: "context:read", connectionId: null }]);
    const ctx = await ctxOf(f);
    const call = async (name: string, input: Record<string, unknown>) => {
      const res = await gateway.invoke(ctx, { toolUseId: `tu_${Math.random()}`, name, input });
      if (res.type !== "result") throw new Error(`unexpected ${res.type}`);
      return res.output;
    };

    // Channel UUID works directly when readable.
    const byUuid = await call("read_conversation", { channel: engineering.id });
    expect(byUuid.isError).not.toBe(true);
    expect(byUuid.content).toContain("deploy checklist ready");

    // Non-existent channel lists readable public channels sorted by name.
    const missingChan = await call("read_conversation", { channel: "#does-not-exist" });
    expect(missingChan.isError).toBe(true);
    expect(missingChan.data).toEqual({ code: "tool.not_found" });
    expect(missingChan.content).toContain('Channel "#does-not-exist" not found or not readable.');
    expect(missingChan.content).toContain("Readable channels: #engineering, #general.");
    expect(missingChan.content).toContain("Do not retry with the same name.");
    expect(missingChan.content).not.toContain("secret-private");

    // Unreadable private channel uses the exact same message format and does not leak existence.
    const privateByName = await call("read_conversation", { channel: "secret-private" });
    expect(privateByName.isError).toBe(true);
    expect(privateByName.data).toEqual({ code: "tool.not_found" });
    expect(privateByName.content).toBe(
      'Channel "#secret-private" not found or not readable. Readable channels: #engineering, #general. Do not retry with the same name.',
    );

    const privateByUuid = await call("read_conversation", { channel: secretPrivate.id });
    expect(privateByUuid.isError).toBe(true);
    expect(privateByUuid.data).toEqual({ code: "tool.not_found" });
    expect(privateByUuid.content).toBe(
      `Channel "${secretPrivate.id}" not found or not readable. Readable channels: #engineering, #general. Do not retry with the same name.`,
    );

    // Non-existent message UUID returns structured tool.not_found.
    const missingMsg = await call("read_conversation", { message: "11111111-2222-4333-8444-555555555555" });
    expect(missingMsg.isError).toBe(true);
    expect(missingMsg.data).toEqual({ code: "tool.not_found" });

    // Invalid message format returns format guidance.
    const badMsg = await call("read_conversation", { message: "not-a-uuid-or-link" });
    expect(badMsg.isError).toBe(true);
    expect(badMsg.content).toContain("36-char message UUID or a full message link");

    // Invalid thread_id format returns UUID guidance.
    const badThread = await call("read_conversation", { thread_id: "short-id" });
    expect(badThread.isError).toBe(true);
    expect(badThread.content).toContain("36-char message UUID");
  });

  test("expand distinguishes invalid item_id format from unreadable/missing UUID", async () => {
    f = await setup();
    const gateway = createToolGateway({
      sources: [createContextToolSource(f.context)],
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ scope: "context:read", connectionId: null }]);
    const ctx = await ctxOf(f);
    const call = async (item_id: string) => {
      const res = await gateway.invoke(ctx, {
        toolUseId: `tu_${Math.random()}`,
        name: "expand",
        input: { item_id },
      });
      if (res.type !== "result") throw new Error(`unexpected ${res.type}`);
      return res.output;
    };

    const badFormat = await call("packages/engine/src/executor.ts");
    expect(badFormat.isError).toBe(true);
    expect(badFormat.content).toBe(
      "Not found: item_id must be a 36-char context/message UUID or a truncated tool_use id from this run (not a file path or short id). Use search_context, read_conversation, or read_file instead.",
    );

    const missingUuid = await call("11111111-2222-4333-8444-555555555555");
    expect(missingUuid.isError).toBe(true);
    expect(missingUuid.data).toEqual({ code: "tool.not_found" });
    expect(missingUuid.content).toBe(
      "Not found or not readable in this conversation's scope. Do not retry the same item_id; use search_context or read_conversation.",
    );
  });

  test("read_wiki_page transparently accepts slug and title aliases alongside page", async () => {
    f = await setup();
    const created = await createWikiPage(
      { db: f.db, pubsub: f.pubsub },
      { type: "person", userId: f.owner.id },
      f.org.id,
      { title: "Deployment Runbook", body: "Step 1: run bun test." },
    );
    const gateway = createToolGateway({
      sources: [createWikiToolSource({ pubsub: f.pubsub })],
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ scope: "wiki:read", connectionId: null }]);
    const ctx = await ctxOf(f);
    const call = async (input: Record<string, unknown>) => {
      const res = await gateway.invoke(ctx, {
        toolUseId: `tu_${Math.random()}`,
        name: "read_wiki_page",
        input,
      });
      if (res.type !== "result") throw new Error(`unexpected ${res.type}`);
      return res.output;
    };

    const byPage = await call({ page: created.slug });
    expect(byPage.isError).not.toBe(true);
    expect(byPage.content).toContain("Step 1: run bun test.");

    const bySlug = await call({ slug: created.slug });
    expect(bySlug.isError).not.toBe(true);
    expect(bySlug.content).toContain("Step 1: run bun test.");

    const byTitle = await call({ title: "Deployment Runbook" });
    expect(byTitle.isError).not.toBe(true);
    expect(byTitle.content).toContain("Step 1: run bun test.");

    const empty = await call({});
    expect(empty.isError).toBe(true);
    expect(empty.data).toEqual({ code: "tool.invalid_input" });
  });
});

// ── 3. loop-guard.ts: pure logic + gateway + MCP bridge integration ──

describe("loop-guard.ts: pure unit tests", () => {
  test("canonicalJson sorts keys recursively, handles circular refs, and caps length", () => {
    expect(canonicalJson({ a: 1, b: { y: 2, x: 1 } })).toBe(canonicalJson({ b: { x: 1, y: 2 }, a: 1 }));
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(canonicalJson(circular)).toBe('{"a":1,"self":"[Circular]"}');

    const long = canonicalJson({ text: "x".repeat(500) }, 64);
    expect(long).toContain("...[truncated:");
    expect(long.length).toBeLessThan(100);
  });

  test("isDeterministicToolFailure strictly whitelists deterministic failures and ignores transient errors", () => {
    // Deterministic codes
    for (const code of [
      "tool.invalid_input",
      "tool.unknown",
      "tool.not_allowed",
      "tool.not_found",
      "tool.surface",
      "tool.personal_lost",
      "tool.credential",
    ]) {
      expect(isDeterministicToolFailure({ content: "err", isError: true, data: { code } })).toBe(code);
    }
    // Deterministic refusals
    for (const refusal of ["policy", "noAccess", "surface", "credential"]) {
      expect(isDeterministicToolFailure({ content: "err", isError: true, data: { refusal } })).toBe(
        `refusal.${refusal}`,
      );
    }
    // Deterministic prefixes
    expect(isDeterministicToolFailure({ content: "Invalid input: missing query", isError: true })).toBe(
      "tool.invalid_input",
    );
    expect(isDeterministicToolFailure({ content: "Unknown tool foo", isError: true })).toBe("tool.unknown");
    expect(isDeterministicToolFailure({ content: "Not allowed: lacks scope", isError: true })).toBe("tool.not_allowed");
    expect(isDeterministicToolFailure({ content: "Not found: item_id must be a 36-char UUID", isError: true })).toBe(
      "tool.invalid_input",
    );
    expect(
      isDeterministicToolFailure({ content: 'Channel "#missing" not found or not readable.', isError: true }),
    ).toBe("tool.not_found");
    expect(
      isDeterministicToolFailure({
        content: "Not found or not readable in this conversation's scope.",
        isError: true,
      }),
    ).toBe("tool.not_found");
    expect(isDeterministicToolFailure({ content: "file not found: /tmp/x", isError: true })).toBe("tool.not_found");
    expect(isDeterministicToolFailure({ content: "File not found: abc is no file", isError: true })).toBe(
      "tool.not_found",
    );
    expect(
      isDeterministicToolFailure({ content: "This address points to an internal network", isError: true }),
    ).toBe("tool.not_allowed");

    // Transient / unknown / non-error -> always null
    expect(isDeterministicToolFailure({ content: "ok", isError: false, data: { code: "tool.invalid_input" } })).toBe(
      null,
    );
    expect(
      isDeterministicToolFailure({ content: "Tool failed: ETIMEDOUT", isError: true, data: { code: "tool.failed" } }),
    ).toBe(null);
    expect(
      isDeterministicToolFailure({
        content: "HTTP 429 rate limited",
        isError: true,
        data: { code: "tool.failed", status: 429 },
      }),
    ).toBe(null);
    expect(
      isDeterministicToolFailure({ content: "HTTP 503 service unavailable", isError: true, data: { status: 503 } }),
    ).toBe(null);
    expect(isDeterministicToolFailure({ content: "Machine is offline", isError: true })).toBe(null);
  });

  test("TurnLoopGuard warns on 3rd failure, blocks on 4th, resets on success, and respects env switches", () => {
    expect(isToolLoopGuardEnabled({})).toBe(true);
    expect(isToolLoopGuardEnabled({ ENGINE_TOOL_LOOP_GUARD: "0" })).toBe(false);
    expect(isToolLoopGuardEnabled({ ENGINE_TOOL_LOOP_GUARD: "false" })).toBe(false);
    expect(toolLoopGuardMax({})).toBe(3);
    expect(toolLoopGuardMax({ ENGINE_TOOL_LOOP_MAX: "5" })).toBe(5);
    expect(toolLoopGuardMax({ ENGINE_TOOL_LOOP_MAX: "0" })).toBe(3);

    const guard = new TurnLoopGuard({ enabled: true, max: 3 });
    const err = { content: "Invalid input: bad arg", isError: true, data: { code: "tool.invalid_input" } };

    // Attempts 1 and 2: no warning, not blocked
    expect(guard.check("my_tool", { a: 1, b: 2 })).toEqual({ blocked: false });
    expect(guard.recordResult("my_tool", { a: 1, b: 2 }, err).content).toBe("Invalid input: bad arg");
    expect(guard.check("my_tool", { b: 2, a: 1 })).toEqual({ blocked: false });
    expect(guard.recordResult("my_tool", { b: 2, a: 1 }, err).content).toBe("Invalid input: bad arg");

    // Attempt 3 (different key order, same canonical params): appends warning
    expect(guard.check("my_tool", { a: 1, b: 2 })).toEqual({ blocked: false });
    const third = guard.recordResult("my_tool", { a: 1, b: 2 }, err);
    expect(third.content).toContain("Loop guard warning");
    expect(third.content).toContain("next identical call in this turn will be blocked");

    // Attempt 4: blocked
    const fourth = guard.check("my_tool", { b: 2, a: 1 });
    expect(fourth.blocked).toBe(true);
    if (fourth.blocked) {
      expect(fourth.attempts).toBe(3);
      expect(fourth.deterministicCode).toBe("tool.invalid_input");
      expect(fourth.output.isError).toBe(true);
      expect(fourth.output.data).toEqual({
        code: "tool.loop_guard",
        tool: "my_tool",
        attempts: 3,
        deterministicCode: "tool.invalid_input",
      });
    }

    // Different params or different tool are NOT blocked
    expect(guard.check("my_tool", { a: 1, b: 3 })).toEqual({ blocked: false });
    expect(guard.check("other_tool", { a: 1, b: 2 })).toEqual({ blocked: false });

    // Success resets counter
    guard.recordResult("my_tool", { a: 1, b: 2 }, { content: "ok" });
    expect(guard.check("my_tool", { a: 1, b: 2 })).toEqual({ blocked: false });

    // Disabled guard never warns or blocks
    const disabled = new TurnLoopGuard({ enabled: false, max: 1 });
    expect(disabled.recordResult("my_tool", { a: 1 }, err).content).toBe("Invalid input: bad arg");
    expect(disabled.check("my_tool", { a: 1 })).toEqual({ blocked: false });
  });
});

describe("gateway.ts & run-tools.ts: loop guard integration", () => {
  test("blocks 4th identical deterministic failure before execution/approval and writes tool_result audit step", async () => {
    f = await setup();
    let executions = 0;
    const flaky: ToolDefinition = {
      name: "demo_action",
      description: "Demo tool",
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" }, count: { type: "integer" } },
        required: ["target"],
        additionalProperties: false,
      },
      scope: "",
      sensitive: true,
      execute: async () => {
        executions++;
        return { content: "ran" };
      },
    };
    const transient: ToolDefinition = {
      name: "transient_tool",
      description: "Always throws timeout",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      scope: "",
      execute: async () => {
        executions++;
        throw new Error("ETIMEDOUT: upstream 503");
      },
    };
    const gateway = createToolGateway({
      sources: [{ name: "demo", tools: async () => [flaky, transient] }],
    });
    const loopGuard = new TurnLoopGuard({ enabled: true, max: 3 });
    const ctx = await ctxOf(f, { loopGuard });

    // 1..3: missing required `target` -> deterministic `tool.invalid_input`
    const r1 = await gateway.invoke(ctx, { toolUseId: "tu_1", name: "demo_action", input: { count: 1 } });
    const r2 = await gateway.invoke(ctx, { toolUseId: "tu_2", name: "demo_action", input: { count: 1 } });
    const r3 = await gateway.invoke(ctx, { toolUseId: "tu_3", name: "demo_action", input: { count: 1 } });
    expect(r1.type === "result" && r1.output.isError).toBe(true);
    expect(r2.type === "result" && r2.output.isError).toBe(true);
    expect(r3.type === "result" && r3.output.content).toContain("Loop guard warning");

    // 4th identical call -> intercepted with tool.loop_guard, zero executions, zero approvals
    const r4 = await gateway.invoke(ctx, { toolUseId: "tu_4", name: "demo_action", input: { count: 1 } });
    expect(r4).toMatchObject({
      type: "result",
      output: {
        isError: true,
        data: {
          code: "tool.loop_guard",
          tool: "demo_action",
          attempts: 3,
          deterministicCode: "tool.invalid_input",
        },
      },
    });
    expect(executions).toBe(0);
    expect(await f.db.select().from(schema.approvals)).toHaveLength(0);

    // Verify agent_run_steps contains tool_result with code: "tool.loop_guard"
    const steps = await f.db
      .select()
      .from(schema.agentRunSteps)
      .where(eq(schema.agentRunSteps.runId, ctx.runId))
      .orderBy(asc(schema.agentRunSteps.seq));
    const guardStep = steps.find(
      (s) =>
        s.kind === "tool_result" && (s.data.data as Record<string, unknown> | undefined)?.code === "tool.loop_guard",
    );
    expect(guardStep).toBeDefined();
    expect(guardStep?.data.data).toMatchObject({
      code: "tool.loop_guard",
      tool: "demo_action",
      attempts: 3,
      deterministicCode: "tool.invalid_input",
    });

    // Transient errors are NEVER blocked even after 5 identical calls
    for (let i = 1; i <= 5; i++) {
      const tr = await gateway.invoke(ctx, { toolUseId: `tr_${i}`, name: "transient_tool", input: { id: "same" } });
      expect(tr.type).toBe("result");
      if (tr.type === "result") {
        expect(tr.output.isError).toBe(true);
        expect(tr.output.data?.code).toBe("tool.failed");
      }
    }
    expect(executions).toBe(5);

    // A fresh TurnLoopGuard (simulating new turn/retry) allows the call again
    const freshCtx = { ...ctx, loopGuard: new TurnLoopGuard({ enabled: true, max: 3 }) };
    const rFresh = await gateway.invoke(freshCtx, { toolUseId: "tu_fresh", name: "demo_action", input: { count: 1 } });
    expect(rFresh.type === "result" && rFresh.output.data?.code).toBe("tool.invalid_input");
  });

  test("MCP bridge (invokeToolForRun) enforces per-turn loop guard and resets on clearBridgeLoopGuard", async () => {
    f = await setup();
    const gateway = createToolGateway({
      sources: [createContextToolSource(f.context)],
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ scope: "context:read", connectionId: null }]);
    const ctx = await ctxOf(f);
    const id = { orgId: f.org.id, agentId: f.agent.id, runId: ctx.runId, machineId: "m1" };
    const call = (n: number) =>
      invokeToolForRun({ db: f.db, pubsub: f.pubsub, tools: gateway }, id, {
        id: `bridge_${n}`,
        name: "expand",
        input: { item_id: "not-a-uuid-path.ts" },
      });

    const b1 = await call(1);
    const b2 = await call(2);
    const b3 = await call(3);
    expect(b1.result.isError).toBe(true);
    expect(b2.result.isError).toBe(true);
    expect(b3.result.content).toContain("Loop guard warning");

    const b4 = await call(4);
    expect(b4.result.isError).toBe(true);
    expect(b4.code).toBe("tool.loop_guard");

    // Clearing the bridge loop guard (as takeBridgeResult does at turn end) resets cleanly
    clearBridgeLoopGuard(ctx.runId);
    const b5 = await call(5);
    expect(b5.result.isError).toBe(true);
    expect(b5.code).not.toBe("tool.loop_guard");
  });
});
