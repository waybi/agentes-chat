import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { asc, schema } from "@agenteschat/db";
import {
  answerNow,
  capLoadedGroups,
  chooseToolGroups,
  createFakeJudge,
  DEFAULT_MAX_LOADED_GROUPS,
  DEFAULT_SOFT_MAX_TOOLS,
  deferrableGroups,
  drainOutbox,
  insertMessage,
  type Judge,
  keptToolGroups,
  type PreviousRun,
  postPersonMessage,
  presentTools,
  STRETCH,
  startOrJoinRun,
  stretchCardOf,
  stretchStop,
  TOOL_GROUPS_TIMEOUT_MS,
  type ToolDefinition,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;

const ENV_KEYS = [
  "TOOL_PRUNE_KEEP_LISTED",
  "MAX_LOADED_GROUPS",
  "MAX_LOADED_TOOLS",
  "STRETCH_PAUSE_DISABLED",
  "STRETCH_RUNS",
  "STRETCH_UNATTENDED_RUNS",
  "STRETCH_SELF_WAKES",
  "STRETCH_MAX_INPUT_TOKENS",
  "STRETCH_CACHE_READ_WEIGHT",
  "STRETCH_MAX_RAW_INPUT_TOKENS",
  "STRETCH_BUDGET_SHARE",
] as const;

/** What the shell had when this file loaded: this file's own values never leak into the next one. */
const ENV_AT_LOAD = new Map(ENV_KEYS.map((k) => [k, process.env[k]] as const));
beforeAll(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterAll(() => {
  for (const [k, was] of ENV_AT_LOAD) {
    if (was === undefined) delete process.env[k];
    else process.env[k] = was;
  }
});

afterEach(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const makeTool = (name: string, scope: string, extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: `${name.replace(/_/g, " ")}.`,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  scope,
  execute: async () => ({ content: `${name} ok` }),
  ...extra,
});

function twelveGroupTools(): ToolDefinition[] {
  const core = [
    makeTool("ask_user", ""),
    makeTool("remember", "memory:write"),
    makeTool("search_context", "context:read"),
    makeTool("read_wiki_page", "wiki:read"),
  ];
  const groups: [string, string][] = [
    ["wiki", "wiki:write"],
    ["issues", "issues:read"],
    ["browser", "browser:use"],
    ["sandbox", "sandbox:exec"],
    ["github", "github:read"],
    ["calendar", "calendar:read"],
    ["schedule", "schedule:write"],
    ["drive", "drive:read"],
    ["sentry", "sentry:read"],
    ["linear", "linear:read"],
    ["vault", "vault:write"],
    ["setup", "setup:write"],
  ];
  const nonCore = groups.flatMap(([prefix, scope]) =>
    Array.from({ length: 4 }, (_, i) => makeTool(`${prefix}_tool_${i + 1}`, scope)),
  );
  return [...core, ...nonCore];
}

describe("P0-3a: tool-group pruning breaks 12-group ratchet lock and bounds loaded tools", () => {
  test("timeout is 2500ms, hard group cap is 4, and soft tool cap is 45 by default", () => {
    expect(TOOL_GROUPS_TIMEOUT_MS).toBe(2500);
    expect(DEFAULT_MAX_LOADED_GROUPS).toBe(4);
    expect(DEFAULT_SOFT_MAX_TOOLS).toBe(45);
  });

  test("keptToolGroups drops 12-group timeout/error fallbacks and keeps only used groups; judge <= 4 still inherits", () => {
    const allTools = twelveGroupTools();
    const now = Date.now();
    const allTwelve = [
      "wiki",
      "issues",
      "browser",
      "sandbox",
      "github",
      "calendar",
      "schedule",
      "drive",
      "sentry",
      "linear",
      "vault",
      "setup",
    ];
    const afterTimeout: PreviousRun = {
      id: "run-1",
      updatedAt: new Date(now - 60_000),
      toolGroups: allTwelve,
      toolGroupSource: "timeout",
      autoModel: null,
      calledTools: ["issues_tool_1"],
    };
    expect(keptToolGroups(afterTimeout, allTools, now)).toEqual({
      used: ["issues"],
      listed: [],
    });

    const afterSmallJudge: PreviousRun = {
      id: "run-2",
      updatedAt: new Date(now - 60_000),
      toolGroups: ["issues", "sentry"],
      toolGroupSource: "judge",
      autoModel: null,
      calledTools: ["issues_tool_1"],
    };
    expect(keptToolGroups(afterSmallJudge, allTools, now)).toEqual({
      used: ["issues"],
      listed: ["sentry"],
    });

    process.env.TOOL_PRUNE_KEEP_LISTED = "1";
    expect(keptToolGroups(afterTimeout, allTools, now).listed).toHaveLength(11);
  });

  test("timeout and judge failure fall back to kept + up to 2 role defaults instead of all 12 groups", async () => {
    const allTools = twelveGroupTools();
    const slow: Judge = { name: "slow", ask: () => new Promise(() => {}) };
    const broken: Judge = {
      name: "broken",
      ask: async () => {
        throw new Error("judge unavailable");
      },
    };
    const input = {
      orgId: "org-1",
      agent: { name: "Ada", role: "Developer", instructions: "Fixes backend code and Sentry alerts." },
      message: "Check the latest failure",
      recent: [],
      tools: allTools,
      keep: ["issues"],
      timeoutMs: 5,
    };

    const timedOut = await chooseToolGroups(slow, input);
    expect(timedOut.source).toBe("timeout");
    expect(timedOut.kept).toEqual(["issues"]);
    expect(timedOut.groups.length).toBeLessThanOrEqual(3);
    expect(timedOut.groups[0]).toBe("issues");

    const errored = await chooseToolGroups(broken, input);
    expect(errored.source).toBe("error");
    expect(errored.groups.length).toBeLessThanOrEqual(3);

    process.env.TOOL_PRUNE_KEEP_LISTED = "1";
    process.env.MAX_LOADED_GROUPS = "99";
    const legacy = await chooseToolGroups(broken, input);
    expect(legacy.groups).toHaveLength(12);
  });

  test("judge picks are bounded by 4 non-core groups and soft 45-tool cap, prioritizing highest scores", async () => {
    const manyTools = [
      ...Array.from({ length: 20 }, (_, i) => makeTool(`core_${i}`, "")),
      ...Array.from({ length: 15 }, (_, i) => makeTool(`issues_${i}`, "issues:read")),
      ...Array.from({ length: 15 }, (_, i) => makeTool(`drive_${i}`, "drive:read")),
      ...Array.from({ length: 8 }, (_, i) => makeTool(`sentry_${i}`, "sentry:read")),
      ...Array.from({ length: 8 }, (_, i) => makeTool(`github_${i}`, "github:read")),
      ...Array.from({ length: 8 }, (_, i) => makeTool(`linear_${i}`, "linear:read")),
    ];
    const judge = createFakeJudge((_kind, _id, _state, q) => {
      const text = JSON.stringify(q.instructions);
      if (text.includes("Issues:")) return 0.95;
      if (text.includes("Files (Drive):")) return 0.9;
      if (text.includes("Sentry:")) return 0.85;
      if (text.includes("GitHub:")) return 0.8;
      return 0.75;
    });
    const choice = await chooseToolGroups(judge, {
      orgId: "org-1",
      agent: { name: "Ada", role: "Dev", instructions: "" },
      message: "Check everything",
      recent: [],
      tools: manyTools,
    });
    expect(choice.source).toBe("judge");
    expect(choice.groups.length).toBeLessThanOrEqual(4);
    const shown = presentTools(manyTools, undefined, choice.groups);
    expect(shown.length).toBeLessThanOrEqual(45);
  });

  test("the cap keeps the head of `keep`: the tools a message needs survive a longer kept list", async () => {
    const allTools = [...twelveGroupTools(), makeTool("open_file", "files:read")];
    const choice = await chooseToolGroups(
      createFakeJudge(() => 0),
      {
        orgId: "org-1",
        agent: { name: "Ada", role: "Developer", instructions: "" },
        message: "what is in this?",
        recent: [],
        tools: allTools,
        // The order the executor passes: what this message needs, then what the previous run used, then what it listed.
        keep: ["files", "drive", "issues", "browser", "github", "calendar"],
      },
    );
    // Four are kept, the judge is not asked, and the files and the Drive are in: the agent can open what was sent.
    expect(choice.source).toBe("none");
    expect(choice.kept).toEqual(["files", "drive", "issues", "browser"]);
    expect(choice.groups).toEqual(["files", "drive", "issues", "browser"]);
  });

  test("a run that kept its groups without asking (`none`) passes them on, a timeout still does not", () => {
    const allTools = twelveGroupTools();
    const now = Date.now();
    const afterNone: PreviousRun = {
      id: "run-3",
      updatedAt: new Date(now - 60_000),
      toolGroups: ["issues", "sentry"],
      toolGroupSource: "none",
      autoModel: null,
      calledTools: ["issues_tool_1"],
    };
    expect(keptToolGroups(afterNone, allTools, now)).toEqual({ used: ["issues"], listed: ["sentry"] });
  });

  test("a big connector costs its two directory tools, not its whole set, against the soft cap", () => {
    const manyTools = [
      ...Array.from({ length: 20 }, (_, i) => makeTool(`core_${i}`, "")),
      ...Array.from({ length: 50 }, (_, i) =>
        makeTool(`big_${i}`, "big:read", { connectionId: "conn-1", connectorLabel: "Big" }),
      ),
      ...Array.from({ length: 8 }, (_, i) => makeTool(`issues_${i}`, "issues:read")),
    ];
    expect(capLoadedGroups(["big", "issues"], [], deferrableGroups(manyTools), manyTools)).toEqual(["big", "issues"]);
  });
});

describe("P0-4a: stretch defaults and subscription token brake", () => {
  test("defaults allow uninterrupted runs (100/50/0), weight cache reads at 0.1, and respond to env overrides including 0 and pauseDisabled", () => {
    expect(STRETCH.pauseDisabled).toBe(false);
    expect(STRETCH.runs).toBe(100);
    expect(STRETCH.unattendedRuns).toBe(50);
    expect(STRETCH.maxTotalInputTokens).toBe(0);
    expect(STRETCH.cacheReadWeight).toBe(0.1);
    // No weighted token limit: no raw hard cap either.
    expect(STRETCH.maxRawInputTokens).toBe(0);

    process.env.STRETCH_PAUSE_DISABLED = "true";
    process.env.STRETCH_RUNS = "0";
    process.env.STRETCH_UNATTENDED_RUNS = "0";
    process.env.STRETCH_SELF_WAKES = "0";
    process.env.STRETCH_MAX_INPUT_TOKENS = "8000000";
    expect(STRETCH.pauseDisabled).toBe(true);
    expect(STRETCH.runs).toBe(0);
    expect(STRETCH.unattendedRuns).toBe(0);
    expect(STRETCH.selfWakes).toBe(0);
    expect(STRETCH.maxTotalInputTokens).toBe(8_000_000);
    expect(STRETCH.cacheReadWeight).toBe(0.1);
    // With the weighted limit on, unset raw cap defaults to max(35M, maxTotalInputTokens).
    expect(STRETCH.maxRawInputTokens).toBe(35_000_000);

    process.env.STRETCH_CACHE_READ_WEIGHT = "0";
    expect(STRETCH.cacheReadWeight).toBe(0);
    process.env.STRETCH_CACHE_READ_WEIGHT = "0.25";
    expect(STRETCH.cacheReadWeight).toBe(0.25);
  });

  test("subscription plan (billedTo='plan', cost=0) stops on weighted input; cache reads count 0.1 by default and 1 at 1:1", async () => {
    process.env.STRETCH_MAX_INPUT_TOKENS = "3000000";
    f = await setup({
      reply: () => ({ chunks: ["Done."] }),
    });
    const asked = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev investigate the logs",
    });
    await drainOutbox(f.db, f.handlers);

    const [subRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: asked.id,
        triggerMessageId: Bun.randomUUIDv7(),
        trigger: "dm",
        hop: 2,
        stretchId: asked.id,
        status: "done",
      })
      .returning();

    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: subRun?.id,
      provider: "antigravity",
      model: "gemini-4-neon-high",
      requestedModel: "gemini-4-neon-high",
      inputTokens: 300_000,
      cacheReadTokens: 2_800_000,
      cacheWriteTokens: 0,
      outputTokens: 2_000,
      costNanoUsd: 0,
      billedTo: "plan",
    });

    // Default weight 0.1: 300k + 2.8M * 0.1 = 580k < 3M, so a cache-heavy session is not stopped by mistake.
    expect(STRETCH.cacheReadWeight).toBe(0.1);
    expect(await stretchStop(f.db, f.org.id, asked.id, f.agent.id)).toBeNull();

    // Weight 1 restores the 1:1 reading: 3.1M >= 3M stops.
    process.env.STRETCH_CACHE_READ_WEIGHT = "1";
    const stop = await stretchStop(f.db, f.org.id, asked.id, f.agent.id);
    expect(stop).toEqual({ reason: "tokens", limit: 3_000_000 });

    // Master switch bypasses stretch pauses completely.
    process.env.STRETCH_PAUSE_DISABLED = "true";
    expect(await stretchStop(f.db, f.org.id, asked.id, f.agent.id)).toBeNull();
    delete process.env.STRETCH_PAUSE_DISABLED;

    // Default (0) disables the token brake without affecting other rules.
    delete process.env.STRETCH_MAX_INPUT_TOKENS;
    expect(await stretchStop(f.db, f.org.id, asked.id, f.agent.id)).toBeNull();
    process.env.STRETCH_MAX_INPUT_TOKENS = "3000000";

    const handOff = await f.db.transaction(async (tx) => {
      const m = await insertMessage(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: f.agent.id, runId: subRun?.id ?? null, hop: 2, stretchId: asked.id },
        body: "@dev next step",
      });
      expect(await startOrJoinRun(tx, m, f.agent.id, "mention")).toBeNull();
      return m;
    });
    await drainOutbox(f.db, f.handlers);

    const cards = (await f.db.select().from(schema.messages).orderBy(asc(schema.messages.createdAt))).filter((m) =>
      stretchCardOf(m.meta),
    );
    expect(cards).toHaveLength(1);
    const card = cards[0];
    if (!card) throw new Error("missing stretch pause card");
    expect(card.meta).toMatchObject({
      bodyCode: "stretch_paused_runs",
      actionCard: {
        kind: "stretch_paused",
        state: "paused",
        reason: "tokens",
        limit: 3_000_000,
        held: [{ agentId: f.agent.id, messageId: handOff.id }],
      },
    });

    const resumed = await answerNow({ db: f.db, pubsub: f.pubsub, gateway: f.gateway }, f.owner.id, f.org.id, card.id);
    expect(resumed.runs).toHaveLength(1);
  });
});
