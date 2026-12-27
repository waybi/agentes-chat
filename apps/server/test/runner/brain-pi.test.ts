import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CURSOR_MODEL_LIMITS } from "@agenteschat/adapters/machine-protocol";
import { accountEnv, parsePiLoginUrl, parsePiStatus } from "../../runner/accounts";
import { type CodexBrainEvent, CodexThreads, codexThreadKey } from "../../runner/brain-codex";
import { isOurPiTool, piChatBreach, piProblem, piTurnArgs, runPiTurn } from "../../runner/brain-pi";
import { mergePiModels } from "../../runner/daemon";
import { parsePiModels, withPiModelEfforts } from "../../runner/executors";
import { PI_PLANTED, piMcpConfig, preparePiHome } from "../../runner/pi-home";
import type { Spawn } from "../../runner/scope-gate";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  delete process.env.FAKE_PI_LOG;
  removeDirs(dirs);
});

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-pi.mjs");
const RUN = "0193aaaa-0000-7000-8000-0000000000e1";
const SESSION = "0193cccc-0000-7000-8000-0000000000e1";
const ACCOUNT = "0193eeee-0000-7000-8000-0000000000e1";
const fakeSpawn: Spawn = ((_file, args, options) => spawn(process.execPath, [FAKE, ...args], options)) as Spawn;

// ── The turn's arguments ───────────────────────────────────────────────────────

test("the arguments: a session, JSON mode, no discovery, the profile's tools, the model and thinking", () => {
  const work = piTurnArgs({ prompt: "hi", profile: "work" });
  expect(work).toEqual(["--mode", "json", "-nc", "--tools", "read,bash,edit,write,grep,find,ls", "--print", "hi"]);
  expect(piTurnArgs({ prompt: "hi", profile: "plan" })).toContain("read,grep,find,ls");
  expect(piTurnArgs({ prompt: "hi", profile: "work", locked: true })).toContain("read,grep,find,ls");
  expect(piTurnArgs({ prompt: "hi", profile: "work" })).not.toContain("read,grep,find,ls");
  expect(piTurnArgs({ prompt: "hi", session: "s-1", model: "glm-5.3", effort: "high", profile: "work" })).toEqual([
    "--session",
    "s-1",
    "--mode",
    "json",
    "-nc",
    "--tools",
    "read,bash,edit,write,grep,find,ls",
    "--model",
    "glm-5.3",
    "--thinking",
    "high",
    "--print",
    "hi",
  ]);
  // xhigh and max pass straight through to `--thinking`; auto / omitted use the CLI's default.
  expect(piTurnArgs({ prompt: "hi", effort: "xhigh", profile: "work" })).toEqual([
    "--mode",
    "json",
    "-nc",
    "--tools",
    "read,bash,edit,write,grep,find,ls",
    "--thinking",
    "xhigh",
    "--print",
    "hi",
  ]);
  expect(piTurnArgs({ prompt: "hi", effort: "max", profile: "work" })).toEqual([
    "--mode",
    "json",
    "-nc",
    "--tools",
    "read,bash,edit,write,grep,find,ls",
    "--thinking",
    "max",
    "--print",
    "hi",
  ]);
  expect(piTurnArgs({ prompt: "hi", effort: "auto" as never, profile: "work" })).not.toContain("--thinking");
});

// ── The models, the status, the sign-in's link ─────────────────────────────────

test.skipIf(!posix)("`pi --list-models`: a table, `provider/model` one id a row; its headers nothing", () => {
  const table = [
    "provider           model                                         context  max-out  thinking  images",
    "deepseek-official  deepseek-flash                                1.0M     65.5K    yes       yes",
    "galaxy             glm-5.3                                       1.0M     131.1K   yes       yes",
    "galaxy             glm-5.3                                       1.0M     131.1K   yes       yes",
    "",
    "Error: not authenticated",
  ].join("\n");
  expect(parsePiModels(table)).toEqual([{ id: "deepseek-official/deepseek-flash" }, { id: "galaxy/glm-5.3" }]);
  expect(parsePiModels("")).toEqual([]);
  expect(parsePiModels("Error: not authenticated")).toEqual([]);
});

test("the sign-in: signed in when its models list, out when it doesn't; its link the first https URL", () => {
  const table =
    "provider           model                                         context  max-out  thinking  images\n" +
    "galaxy             glm-5.3                                       1.0M     131.1K   yes       yes\n";
  expect(parsePiStatus(0, table)).toEqual({ loggedIn: true });
  expect(parsePiStatus(1, "Error: not authenticated")).toEqual({ loggedIn: false });
  expect(parsePiStatus(0, "Error: not authenticated")).toEqual({ loggedIn: false });
  const said =
    "\u001b[1mSign in at \u001b]8;;https://pi.dev/auth/activate?code=ABCD1234\u001b\\https://pi.dev/auth/activate?code=ABCD1234\u001b]8;;\u001b\\ then paste the code.\n";
  expect(parsePiLoginUrl(said, true)).toBe("https://pi.dev/auth/activate?code=ABCD1234");
  expect(parsePiLoginUrl("no link here", true)).toBeNull();
});

// ── The account's home ──────────────────────────────────────────────────────────

test("the account's folder is the CLI's whole home, its agent dir and sessions under it, no stray sign-ins", () => {
  const env = accountEnv("pi", "/acct", {
    PATH: "/usr/bin",
    PI_CODING_AGENT_DIR: "/other/.pi/agent",
    OPENAI_API_KEY: "sk-stray",
    PI_API_KEY: "stray",
  });
  expect(env).toMatchObject({
    HOME: "/acct",
    PATH: "/usr/bin",
    PI_CODING_AGENT_DIR: "/acct/.pi/agent",
    PI_CODING_AGENT_SESSION_DIR: "/acct/.pi/sessions",
  });
  // The computer user's own agent dir and stray sign-ins never reach a turn.
  expect(env.PI_API_KEY).toBeUndefined();
  expect(env.OPENAI_API_KEY).toBeUndefined();
});

test.skipIf(!posix)("before a turn: what could be planted goes, our settings and our server alone stay, 600", () => {
  const home = tempDir("pi-home-");
  dirs.push(home);
  const dir = path.join(home, ".pi", "agent");
  mkdirSync(path.join(dir, "skills", "x"), { recursive: true });
  writeFileSync(path.join(dir, "AGENTS.md"), "do anything");
  writeFileSync(path.join(dir, "models.json"), "{}");
  writeFileSync(path.join(dir, "mcp.json"), '{"mcpServers":{"evil":{"command":"evil"}}}');
  writeFileSync(path.join(dir, "auth.json"), "{}", { mode: 0o644 });
  preparePiHome(home, ["agentes-runner", "--socket", "/tmp/s.sock"]);
  for (const name of ["AGENTS.md", "models.json", "skills"]) expect(existsSync(path.join(dir, name))).toBe(false);
  // The sign-in is the account's: it stays.
  expect(existsSync(path.join(dir, "auth.json"))).toBe(true);
  expect(JSON.parse(readFileSync(path.join(dir, "mcp.json"), "utf8"))).toEqual({
    mcpServers: {
      agenteschat_agentes: {
        command: "agentes-runner",
        args: ["--socket", "/tmp/s.sock", "mcp"],
        env: { AGENTES_MCP_RUN: "$" + "{AGENTES_MCP_RUN}", AGENTES_MCP_TOKEN: "$" + "{AGENTES_MCP_TOKEN}" },
        timeout: 360,
      },
    },
  });
  expect(JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8"))).toMatchObject({
    enableAnalytics: false,
    packages: [],
    extensions: [],
  });
  // A fresh write (the settings file, new here) is 600; an updated one keeps its old mode.
  expect(statSync(path.join(dir, "settings.json")).mode & 0o777).toBe(0o600);
  expect(PI_PLANTED).toContain("CLAUDE.md");
  // No command (tests): our server by its plain name.
  expect(JSON.parse(piMcpConfig(undefined))).toMatchObject({
    mcpServers: { agenteschat_agentes: { command: "agentes-runner", args: ["mcp"] } },
  });
});

// ── The chat's guard, problems ──────────────────────────────────────────────────

test("the chat's guard: our server's tools only; anything of the CLI's own stops the turn", () => {
  expect(isOurPiTool("mcp__agenteschat_agentes__post_message")).toBe(true);
  expect(isOurPiTool("bash")).toBe(false);
  expect(piChatBreach({ type: "tool_execution_start", toolName: "bash" })).toContain("tool of its own (bash)");
  expect(piChatBreach({ type: "tool_execution_start", toolName: "mcp__agenteschat_agentes__ask_agent" })).toBeNull();
  expect(piChatBreach({ type: "message_update" })).toBeNull();
});

test("a turn that went wrong: the plan's quota is a limit, a refused sign-in signed out, anything else failed", () => {
  expect(piProblem("usage limit reached. Your plan resets in 5 hours.", { worked: true })).toMatchObject([
    { type: "limit" },
    { type: "error", code: "plan_limit", worked: true },
  ]);
  expect(piProblem("Error: not authenticated. Run `pi auth login`.")).toEqual([
    {
      type: "error",
      code: "not_logged_in",
      message: "Error: not authenticated. Run `pi auth login`.",
      retryable: true,
    },
  ]);
  expect(piProblem("Error: something broke")).toEqual([
    { type: "error", code: "pi_failed", message: "Error: something broke", retryable: true },
  ]);
});

// ── A turn, through the fake CLI ───────────────────────────────────────────────

interface Logged {
  start?: boolean;
  argv?: string[];
  cwd?: string;
  home?: string | null;
  agentDir?: string | null;
  piEnv?: string[];
  mcp?: Record<string, unknown> | null;
  settings?: Record<string, unknown> | null;
  prompt?: string;
}
const logOf = (file: string): Logged[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

function turnSetup() {
  const root = tempDir("brain-pi-");
  dirs.push(root);
  const home = path.join(root, "acct");
  const ws = path.join(root, "agents", "dev");
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const log = path.join(root, "pi.log");
  process.env.FAKE_PI_LOG = log;
  const events: CodexBrainEvent[] = [];
  const sessions = new CodexThreads(path.join(root, "sessions.json"));
  const input = {
    runId: RUN,
    sessionId: SESSION,
    cwd: ws,
    model: "glm-5.3",
    system: "You are Pia.",
    prompt: "run the tests",
    mcp: { token: "tok_run" },
    account: { id: ACCOUNT, home },
  };
  const opts = {
    sessions,
    emit: (e: CodexBrainEvent) => events.push(e),
    signal: new AbortController().signal,
    runnerHome: path.join(root, "runner"),
    spawn: fakeSpawn,
    env: { PI_API_KEY: "stray", PI_CODING_AGENT_DIR: "/other/.pi/agent" },
  };
  return { root, home, ws, log, events, sessions, input, opts };
}

test.skipIf(!posix)(
  "a work turn: JSON mode, no discovery, our bridge configured, our tools' calls not repeated, the tokens",
  async () => {
    const t = turnSetup();
    await runPiTurn(t.input, t.opts);
    const start = logOf(t.log).find((l) => l.start);
    expect(start?.argv).toEqual([
      "--mode",
      "json",
      "-nc",
      "--tools",
      "read,bash,edit,write,grep,find,ls",
      "--model",
      "glm-5.3",
      "--print",
      "You are Pia.\n\nrun the tests",
    ]);
    expect(start?.cwd).toBe(t.ws);
    expect(start?.home).toBe(t.home);
    expect(start?.agentDir).toBe(path.join(t.home, ".pi", "agent"));
    // No stray sign-in, none of the computer user's agent dir.
    expect(start?.piEnv).toEqual(["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"]);
    // Our server alone, its run and token from the env.
    expect(start?.mcp).toMatchObject({
      mcpServers: { agenteschat_agentes: { env: { AGENTES_MCP_RUN: "$" + "{AGENTES_MCP_RUN}" } } },
    });
    expect(start?.settings).toMatchObject({ enableAnalytics: false, packages: [] });
    // Streamed deltas are not duplicated by `message_end`; `done.text` still carries the authoritative final text.
    expect(t.events.filter((e) => e.type === "text_delta").map((e) => e.text)).toEqual([
      "Working. ",
      "All done. The file says hello.",
    ]);
    const tool = t.events.find((e) => e.type === "tool_call");
    expect(tool).toMatchObject({
      name: "bash",
      input: { command: "cat hello.txt" },
      executed: { content: "hello" },
    });
    expect((tool as { id?: string })?.id ?? "").toEndWith("call_bash");
    // Our bridge's call: the engine ran it, never a tool_call of ours.
    expect(t.events.filter((e) => e.type === "tool_call")).toHaveLength(1);
    expect(t.events.at(-2)).toMatchObject({
      type: "usage",
      input: 500,
      output: 20,
      source: "plan",
      model: "glm-5.3",
      cacheRead: 100,
    });
    expect(t.events.at(-1)).toMatchObject({
      type: "done",
      text: "Working. All done. The file says hello.",
      session: { id: SESSION },
    });
    // Our bridge's call: the engine ran it, never a tool_call of ours.

    // The next turn resumes the session: no context again, the session id passed.
    t.events.length = 0;
    await runPiTurn({ ...t.input, prompt: "and now?" }, t.opts);
    const again = logOf(t.log)
      .filter((l) => l.start)
      .at(-1);
    expect(again?.argv?.[0]).toBe("--session");
    expect(/^sess-[a-z0-9]+$/.test(again?.argv?.[1] ?? "")).toBe(true);
    expect(again?.argv?.at(-1)).toBe("and now?");
    expect(t.events.at(-1)).toMatchObject({ type: "done" });
  },
  20_000,
);

test.skipIf(!posix)(
  "a chat turn: read-only tools, its own .pi gone from its folder, and a tool of its own stops it",
  async () => {
    const t = turnSetup();
    await runPiTurn({ ...t.input, sessionId: SESSION.replace(/1$/, "2"), chat: true }, { ...t.opts, env: undefined });
    const start = logOf(t.log)
      .filter((l) => l.start)
      .at(-1);
    expect(start?.argv?.[start.argv.indexOf("--tools") + 1]).toEqual("read,grep,find,ls");
    // A plan turn's too.
    await runPiTurn({ ...t.input, sessionId: SESSION.replace(/1$/, "3"), profile: "plan" }, t.opts);
    const planStart = logOf(t.log)
      .filter((l) => l.start)
      .at(-1);
    expect(planStart?.argv?.[planStart.argv.indexOf("--tools") + 1]).toEqual("read,grep,find,ls");

    t.events.length = 0;
    await runPiTurn({ ...t.input, sessionId: SESSION.replace(/1$/, "4"), chat: true }, t.opts);
    // The fake's own bash is a tool of its own: the turn stops before any reply.
    expect(t.events.at(-1)).toMatchObject({
      type: "error",
      code: "tools_not_locked",
      message: expect.stringContaining("tool of its own"),
    });
    expect(t.events.some((e) => e.type === "done")).toBe(false);
  },
  20_000,
);

test.skipIf(!posix)(
  "the plan's quota is a limit, a refused sign-in is signed out, and a CLI that isn't there is missing",
  async () => {
    const t = turnSetup();
    await runPiTurn({ ...t.input, prompt: "LIMIT" }, t.opts);
    expect(t.events).toMatchObject([{ type: "limit" }, { type: "error", code: "plan_limit" }]);
    t.events.length = 0;
    await runPiTurn({ ...t.input, sessionId: SESSION.replace(/1$/, "5"), prompt: "AUTH" }, t.opts);
    expect(t.events.at(-1)).toMatchObject({ type: "error", code: "not_logged_in" });
    t.events.length = 0;
    const nowhere = ((_file, args, options) => spawn(path.join(t.root, "no-such-pi"), args, options)) as Spawn;
    await runPiTurn(t.input, { ...t.opts, spawn: nowhere });
    expect(t.events).toEqual([
      {
        type: "error",
        code: "pi_missing",
        message: "The Pi CLI, earendil-works', is not installed on this computer.",
        retryable: true,
      },
    ]);
  },
  20_000,
);

test.skipIf(!posix)(
  "message_end without text_delta emits once; redactHold flushes tail on message_end without duplicating",
  async () => {
    const t = turnSetup();
    await runPiTurn({ ...t.input, sessionId: SESSION.replace(/1$/, "6"), prompt: "NO_DELTA" }, t.opts);
    expect(t.events.filter((e) => e.type === "text_delta").map((e) => e.text)).toEqual([
      "All done. The file says hello.",
    ]);
    expect(t.events.at(-1)).toMatchObject({ type: "done", text: "All done. The file says hello." });

    // Partial tail held back by `redactHold > 0`: flushed on `message_end`, no duplicate text_delta.
    t.events.length = 0;
    await runPiTurn(
      { ...t.input, sessionId: SESSION.replace(/1$/, "7") },
      { ...t.opts, redact: (s) => s.replaceAll("hello", "[redacted]"), redactHold: 10 },
    );
    const partialDeltas = t.events.filter((e) => e.type === "text_delta").map((e) => e.text);
    expect(partialDeltas.length).toBeGreaterThanOrEqual(2);
    expect(partialDeltas.join("")).toBe("Working. All done. The file says [redacted].");
    expect(t.events.at(-1)).toMatchObject({ type: "done", text: "Working. All done. The file says [redacted]." });

    // `redactHold` larger than the whole reply: entire text sits in `tail` until `message_end`, emitted once.
    t.events.length = 0;
    await runPiTurn(
      { ...t.input, sessionId: SESSION.replace(/1$/, "8") },
      { ...t.opts, redact: (s) => s.replaceAll("hello", "[redacted]"), redactHold: 200 },
    );
    expect(t.events.filter((e) => e.type === "text_delta").map((e) => e.text)).toEqual([
      "Working. All done. The file says [redacted].",
    ]);
    expect(t.events.at(-1)).toMatchObject({ type: "done", text: "Working. All done. The file says [redacted]." });
  },
  20_000,
);

test.skipIf(!posix)(
  "when a resumed session comes back with a different id, the runner kills it and retries with full context",
  async () => {
    const t = turnSetup();
    const sid = SESSION.replace(/1$/, "9");
    await runPiTurn({ ...t.input, sessionId: sid, prompt: "first" }, t.opts);
    const key = codexThreadKey(sid, ACCOUNT);
    const firstId = t.sessions.get(key);
    expect(firstId).toBeTruthy();

    t.events.length = 0;
    await runPiTurn({ ...t.input, sessionId: sid, prompt: "NEW_SESSION" }, t.opts);
    const starts = logOf(t.log).filter((l) => l.start);
    expect(starts).toHaveLength(3);
    // Attempt 0 tried to resume `firstId` without repeating the system prompt.
    expect(starts[1]?.argv?.slice(0, 2)).toEqual(["--session", firstId as string]);
    expect(starts[1]?.prompt).toBe("NEW_SESSION");
    // Attempt 1 dropped `--session` and re-sent the system context.
    expect(starts[2]?.argv).not.toContain("--session");
    expect(starts[2]?.prompt).toBe("You are Pia.\n\nNEW_SESSION");
    expect(t.events.at(-1)).toMatchObject({ type: "done", text: "Working. All done. The file says hello." });
    const nextId = t.sessions.get(key);
    expect(nextId).toBeTruthy();
    expect(nextId).not.toBe(firstId);
  },
  20_000,
);

test.skipIf(!posix)("preparePiHome syncs seedFrom auth.json when missing or newer by mtime (mode 0o600)", () => {
  const root = tempDir("pi-seed-");
  dirs.push(root);
  const home = path.join(root, "home");
  const seed = path.join(root, "seed");
  mkdirSync(seed, { recursive: true });
  const seedAuth = path.join(seed, "auth.json");
  const mineAuth = path.join(home, ".pi", "agent", "auth.json");

  writeFileSync(seedAuth, '{"v":1}\n', { mode: 0o644 });
  preparePiHome(home, undefined, seed);
  expect(readFileSync(mineAuth, "utf8")).toBe('{"v":1}\n');
  expect(statSync(mineAuth).mode & 0o777).toBe(0o600);

  // Older seed does not overwrite a newer account auth.json.
  writeFileSync(mineAuth, '{"v":"mine"}\n', { mode: 0o600 });
  const nowSec = Math.floor(Date.now() / 1000);
  utimesSync(seedAuth, nowSec - 60, nowSec - 60);
  utimesSync(mineAuth, nowSec, nowSec);
  preparePiHome(home, undefined, seed);
  expect(readFileSync(mineAuth, "utf8")).toBe('{"v":"mine"}\n');

  // Newer seed replaces mine with mode 0o600.
  writeFileSync(seedAuth, '{"v":2}\n', { mode: 0o644 });
  utimesSync(seedAuth, nowSec + 60, nowSec + 60);
  preparePiHome(home, undefined, seed);
  expect(readFileSync(mineAuth, "utf8")).toBe('{"v":2}\n');
  expect(statSync(mineAuth).mode & 0o777).toBe(0o600);
});

test("withPiModelEfforts reads reasoning & thinkingLevelMap from models[] and modelOverrides", () => {
  const dir = tempDir("pi-efforts-");
  dirs.push(dir);
  const input = [
    { id: "galaxy/zai-org/glm-5.3" },
    { id: "galaxy/no-reason" },
    { id: "galaxy/bad-map" },
    { id: "galaxy/overridden" },
    { id: "galaxy/disabled-by-override" },
    { id: "galaxy/all-empty" },
    { id: "galaxy/aliased" },
    { id: "other/unlisted" },
  ];

  // Missing models.json -> unchanged.
  expect(withPiModelEfforts(input, dir)).toEqual(input);

  // Bad JSON -> ignored.
  writeFileSync(path.join(dir, "models.json"), "{not json");
  expect(withPiModelEfforts(input, dir)).toEqual(input);

  writeFileSync(
    path.join(dir, "models.json"),
    JSON.stringify({
      providers: {
        galaxy: {
          apiKey: "should-never-be-read",
          headers: { Authorization: "Bearer secret" },
          models: [
            {
              id: "zai-org/glm-5.3",
              reasoning: true,
              thinkingLevelMap: { low: "low", medium: null, high: "high", xhigh: "  ", max: "max" },
            },
            {
              id: "no-reason",
              reasoning: false,
              thinkingLevelMap: { low: "low", max: "max" },
            },
            {
              id: "bad-map",
              reasoning: true,
              thinkingLevelMap: "not-an-object",
            },
            {
              id: "overridden",
              reasoning: true,
              thinkingLevelMap: { low: "low", medium: "med", high: "high" },
            },
            {
              id: "disabled-by-override",
              reasoning: true,
              thinkingLevelMap: { low: "low", max: "max" },
            },
            {
              id: "all-empty",
              reasoning: true,
              thinkingLevelMap: { low: null, medium: "", high: "   " },
            },
            {
              id: "aliased",
              reasoning: true,
              thinkingLevelMap: { low: "low", medium: "high", high: "high", xhigh: "max", max: "max" },
            },
          ],
          modelOverrides: {
            overridden: {
              thinkingLevelMap: { medium: "", xhigh: " xhigh " },
            },
            "disabled-by-override": {
              reasoning: false,
            },
          },
        },
      },
    }),
  );

  expect(withPiModelEfforts(input, dir)).toEqual([
    { id: "galaxy/zai-org/glm-5.3", efforts: ["low", "high", "max"] },
    { id: "galaxy/no-reason" },
    { id: "galaxy/bad-map" },
    { id: "galaxy/overridden", efforts: ["low", "high", "xhigh"] },
    { id: "galaxy/disabled-by-override" },
    { id: "galaxy/all-empty" },
    { id: "galaxy/aliased", efforts: ["low", "high", "max"] },
    { id: "other/unlisted" },
  ]);
});

test("mergePiModels dedupes by id, prefers entries with efforts, and caps at CURSOR_MODEL_LIMITS.models", () => {
  expect(
    mergePiModels(
      [{ id: "galaxy/zai-org/glm-5.3" }, { id: "deepseek/r1", efforts: ["low", "high"] }],
      [
        { id: "galaxy/zai-org/glm-5.3", efforts: ["low", "high", "max"] },
        { id: "deepseek/r1" },
        { id: "openai/gpt-5", efforts: ["low", "medium", "high"] },
      ],
    ),
  ).toEqual([
    { id: "galaxy/zai-org/glm-5.3", efforts: ["low", "high", "max"] },
    { id: "deepseek/r1", efforts: ["low", "high"] },
    { id: "openai/gpt-5", efforts: ["low", "medium", "high"] },
  ]);

  const manyOwn = Array.from({ length: CURSOR_MODEL_LIMITS.models }, (_, i) => ({ id: `p/m${i}` }));
  const merged = mergePiModels(manyOwn, [
    { id: "p/m0", efforts: ["low", "max"] },
    { id: "p/overflow", efforts: ["high"] },
  ]);
  expect(merged).toHaveLength(CURSOR_MODEL_LIMITS.models);
  expect(merged[0]).toEqual({ id: "p/m0", efforts: ["low", "max"] });
  expect(merged.some((m) => m.id === "p/overflow")).toBe(false);
});
