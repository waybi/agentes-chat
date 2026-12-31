import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type CodexBrainEvent, CodexThreads } from "../../runner/brain-codex";
import {
  DOUBAO_CHAT_NOTE,
  DOUBAO_SPOKEN_NOTE,
  type DoubaoTurnInput,
  type DoubaoTurnOptions,
  DoubaoTurnReader,
  doubaoChatBreach,
  doubaoChatsFile,
  doubaoPermission,
  doubaoPermissionMode,
  doubaoProblem,
  doubaoTurnArgs,
  handleDoubaoBrainTurn,
  isDoubaoInternalHint,
  isOurDoubaoTool,
  runDoubaoTurn,
} from "../../runner/brain-doubao";
import { doubaoConversationIdFromStorage, doubaoConversationTitle } from "../../runner/doubao-title";
import { CODEX_MCP_SERVER } from "../../runner/mcp";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  delete process.env.FAKE_DOUBAO_LOG;
  delete process.env.FAKE_DOUBAO_SESSIONS;
  delete process.env.FAKE_DOUBAO_EVENTS;
  delete process.env.FAKE_DOUBAO_DELAY_MS;
  delete process.env.FAKE_DOUBAO_TEST_MCP;
  removeDirs(dirs);
});

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-doubao.mjs");
const RUN = "0193aaaa-0000-7000-8000-0000000000d1";
const SESSION = "0193cccc-0000-7000-8000-0000000000d1";
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff00d1", handle: "dev" };

/** A temp `doubao` executable (the fake script with node's shebang) and its logs. */
function fakeDoubao(root: string) {
  const bin = path.join(root, "doubao");
  writeFileSync(bin, readFileSync(FAKE, "utf8"), { mode: 0o755 });
  chmodSync(bin, 0o755);
  const log = path.join(root, "doubao.log");
  const events = path.join(root, "doubao.events");
  process.env.FAKE_DOUBAO_LOG = log;
  process.env.FAKE_DOUBAO_SESSIONS = path.join(root, "doubao.sessions");
  process.env.FAKE_DOUBAO_EVENTS = events;
  return { bin, log, events };
}

interface Logged {
  phase: "start" | "end";
  argv?: string[];
  cwd?: string;
  pid?: number;
  session?: string | null;
  t: number;
}
const logOf = (file: string): Logged[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Logged)
    : [];

interface EventLogged {
  event: "request" | "permission" | "mcp";
  phase?: string;
  method?: string;
  params?: Record<string, unknown>;
  answer?: unknown;
  title?: string;
  kind?: string;
  runId?: string | null;
  token?: string | null;
  socket?: string | null;
  home?: string | null;
  name?: string | null;
}
const eventsOf = (file: string): EventLogged[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as EventLogged)
    : [];

const textOf = (event: CodexBrainEvent | undefined) =>
  event && event.type === "text_delta" ? (event as { text: string }).text : "";

// ── Command line and permission policy ──────────────────────────────────────────

test("command line: --acp with the folder, model, effort and permission mode", () => {
  expect(doubaoTurnArgs({ cwd: "/w", mode: "work" })).toEqual([
    "--acp",
    "-C",
    "/w",
    "--permission-mode",
    "bypass_permissions",
  ]);
  expect(doubaoTurnArgs({ cwd: "/w", model: "doubao-pro", effort: "high", mode: "plan" })).toEqual([
    "--acp",
    "-C",
    "/w",
    "--model",
    "doubao-pro",
    "--effort",
    "high",
    "--permission-mode",
    "default",
  ]);
  expect(doubaoPermissionMode("chat")).toBe("default");
  expect(doubaoPermissionMode("plan")).toBe("default");
  expect(doubaoPermissionMode("work")).toBe("bypass_permissions");
  expect(doubaoPermissionMode(undefined)).toBe("bypass_permissions");
});

test("a turn that went wrong: the plan's quota, a refused sign-in, anything else failed", () => {
  expect(doubaoProblem("usage limit reached. Your plan resets in 5 hours.", { worked: true })).toMatchObject([
    { type: "limit" },
    { type: "error", code: "plan_limit", worked: true },
  ]);
  expect(doubaoProblem("未登录，请先登录")).toEqual([
    { type: "error", code: "not_logged_in", message: "未登录，请先登录", retryable: true },
  ]);
  expect(doubaoProblem("something broke")).toEqual([
    { type: "error", code: "doubao_failed", message: "something broke", retryable: true },
  ]);
});

test("our tools, Doubao's internal hints and the permission policy", () => {
  expect(isOurDoubaoTool(`${CODEX_MCP_SERVER} / post_message`)).toBe(true);
  expect(isOurDoubaoTool(`mcp__${CODEX_MCP_SERVER}__post_message`)).toBe(true);
  expect(isOurDoubaoTool("正在使用mcp__acp_deadbeef00112233__post_message")).toBe(true);
  expect(isOurDoubaoTool("other", [{ path: "mcp__acp_DEADBEEF00112233__post_message" }])).toBe(true);
  expect(isOurDoubaoTool("Run shell command", [{ path: "/tmp/a.txt" }])).toBe(false);

  expect(isDoubaoInternalHint({ title: "查找合适的工具", input: {} })).toBe(true);
  expect(isDoubaoInternalHint({ title: "继续处理任务中" })).toBe(true);
  expect(isDoubaoInternalHint({ title: "正在新增记忆", input: {}, output: "" })).toBe(true);
  expect(isDoubaoInternalHint({ title: "Run shell command", input: { command: "ls" } })).toBe(false);
  expect(isDoubaoInternalHint({ title: "查找合适的工具", input: { query: "x" } })).toBe(false);
  expect(isDoubaoInternalHint({ title: "查找合适的工具", output: "found" })).toBe(false);

  const work = { profile: "work" as const, chat: false };
  const plan = { profile: "plan" as const, chat: false };
  const chat = { profile: "work" as const, chat: true };
  const ours = { title: `${CODEX_MCP_SERVER} / post_message`, kind: "execute" };
  expect(doubaoPermission(ours, work)).toBe("allow");
  expect(doubaoPermission(ours, plan)).toBe("allow");
  expect(doubaoPermission(ours, chat)).toBe("allow");
  expect(doubaoPermission({ title: "Run shell command", kind: "execute" }, work)).toBe("allow");
  expect(doubaoPermission({ title: "Read a file", kind: "read" }, plan)).toBe("allow");
  expect(doubaoPermission({ title: "Search", kind: "search" }, plan)).toBe("allow");
  expect(doubaoPermission({ title: "Run shell command", kind: "execute" }, plan)).toBe("reject");
  expect(doubaoPermission({ title: "Edit a file", kind: "edit" }, plan)).toBe("reject");
  expect(doubaoPermission({ title: "Run shell command", kind: "execute" }, chat)).toBe("reject");
  expect(doubaoChatBreach("shell")).toContain("tool of its own (shell)");
  expect(DOUBAO_CHAT_NOTE).toContain(`${CODEX_MCP_SERVER} MCP server's tools`);
  expect(DOUBAO_SPOKEN_NOTE).toContain("no tools");
});

// ── What a turn reads ──────────────────────────────────────────────────────────

const chunk = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});
const content = (text: string) => [{ type: "content", content: { type: "text", text } }];

test("updates: text streamed, our bridge calls and hints suppressed, a local tool executed after its title updates", () => {
  const reader = new DoubaoTurnReader({ redact: (t) => t.replaceAll("s3cr3t", "<redacted>") });
  const events = [
    chunk("Let me "),
    { sessionUpdate: "tool_call", toolCallId: "h1", title: "查找合适的工具", status: "pending" },
    { sessionUpdate: "tool_call_update", toolCallId: "h1", status: "completed" },
    {
      sessionUpdate: "tool_call",
      toolCallId: "m1",
      title: "继续处理任务中",
      status: "pending",
      locations: [{ path: "mcp__acp_deadbeef00112233__post_message" }],
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "m1",
      title: `${CODEX_MCP_SERVER} / post_message`,
      status: "completed",
      rawInput: { body: "hi" },
      content: content("posted"),
    },
    { sessionUpdate: "tool_call", toolCallId: "c1", title: "继续处理任务中", kind: "execute", status: "pending" },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      title: "Run shell command",
      rawInput: { command: "ls s3cr3t" },
    },
    { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: content("a.txt s3cr3t") },
    chunk("Done."),
  ].flatMap((u) => reader.update(u));
  expect(events).toEqual([
    { type: "text_delta", text: "Let me " },
    {
      type: "tool_call",
      id: "c1",
      name: "Run shell command",
      input: { command: "ls <redacted>" },
      executed: { content: "a.txt <redacted>" },
    },
    { type: "text_delta", text: "\n\nDone." },
  ]);
  expect(reader.streamed).toBe("Let me \n\nDone.");
  expect(reader.answer).toBe("Done.");
  expect(reader.worked).toBe(true);
  expect(reader.running.size).toBe(0);
});

test("a chat turn's reader: a local tool is a breach, our Agentes MCP tool is not, and running keeps the watchdog alive", () => {
  const reader = new DoubaoTurnReader({ chat: true });
  reader.update({ sessionUpdate: "tool_call", toolCallId: "m", title: "继续处理任务中", status: "pending" });
  reader.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "m",
    title: `${CODEX_MCP_SERVER} / post_message`,
    status: "completed",
    rawInput: { body: "hi" },
  });
  expect(reader.breach).toBeUndefined();
  reader.update({
    sessionUpdate: "tool_call",
    toolCallId: "l",
    title: "Run shell command",
    kind: "execute",
    rawInput: { command: "ls" },
    status: "pending",
  });
  expect(reader.running.has("l")).toBe(true);
  reader.update({ sessionUpdate: "tool_call_update", toolCallId: "l", status: "completed", content: content("x") });
  expect(reader.breach).toContain("Run shell command");
  expect(reader.running.size).toBe(0);
});

test("a Doubao conversation title is one trimmed line of at most 20 characters", () => {
  expect(doubaoConversationTitle("  任务 #853\n\t详情页  提速  ")).toBe("任务 #853 详情页 提速");
  expect(doubaoConversationTitle("一二三四五六七八九十一二三四五六七八九十超出")).toBe(
    "一二三四五六七八九十一二三四五六七八九十",
  );
  expect(doubaoConversationTitle(" \n\t ")).toBe("");
});

test("the app conversation id is read from Doubao CLI's local login storage", () => {
  const uuid = "050c31dd-b0a1-481c-8d36-aaf2ca2e4ecc";
  const id = "38463098949230338";
  const mapped = JSON.stringify({
    version: 1,
    values: { [`acp:conversation:${id}`]: JSON.stringify(uuid) },
  });
  expect(doubaoConversationIdFromStorage(mapped, uuid)).toBe(id);
  expect(doubaoConversationIdFromStorage(mapped, "other-session")).toBeNull();
  const recorded = JSON.stringify({
    version: 1,
    values: { [`acp:session:${uuid}`]: JSON.stringify(JSON.stringify({ id: uuid, conversationId: id })) },
  });
  expect(doubaoConversationIdFromStorage(recorded, uuid)).toBe(id);
});

// ── A turn, through the fake ACP CLI ───────────────────────────────────────────

function turnSetup() {
  const root = tempDir("brain-doubao-");
  dirs.push(root);
  const { bin, log, events } = fakeDoubao(root);
  const ws = path.join(root, "ws");
  const runnerHome = path.join(root, "runner");
  mkdirSync(ws, { recursive: true });
  mkdirSync(runnerHome, { recursive: true });
  const sessions = new CodexThreads(doubaoChatsFile(runnerHome));
  const run = async (
    input: Partial<DoubaoTurnInput> & { prompt: string },
    options: Partial<DoubaoTurnOptions> = {},
  ) => {
    const out: CodexBrainEvent[] = [];
    await runDoubaoTurn(
      {
        runId: RUN,
        sessionId: SESSION,
        cwd: ws,
        system: "You are Doubao.",
        mcp: { token: "tok_run" },
        ...input,
      },
      {
        sessions,
        emit: (e) => out.push(e),
        signal: new AbortController().signal,
        bin,
        runnerHome,
        ...options,
      },
    );
    return out;
  };
  return { root, bin, log, events, ws, runnerHome, sessions, run };
}

test.skipIf(!posix)(
  "a turn speaks ACP v1, persists the session, and the next turn loads it without replaying history",
  async () => {
    const t = turnSetup();
    const first = await t.run({ prompt: "hello" });
    expect(first.filter((e) => e.type === "text_delta").map(textOf)).toEqual(["Doubao says: You are Doubao. hello"]);
    expect(first.find((e) => e.type === "usage")).toEqual({
      type: "usage",
      input: 1100,
      output: 100,
      source: "plan",
      cacheRead: 100,
    });
    expect(first.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: You are Doubao. hello",
      session: { id: SESSION },
    });
    const stored = t.sessions.get(SESSION) ?? "";
    expect(stored).toMatch(/^acp-/);
    const start = logOf(t.log)[0];
    expect(start?.phase).toBe("start");
    expect(start?.argv).toEqual(["--acp", "-C", t.ws, "--permission-mode", "bypass_permissions"]);
    const created = eventsOf(t.events).find((e) => e.event === "request" && e.method === "session/new");
    expect(created?.params?.mcpServers).toMatchObject([
      { name: CODEX_MCP_SERVER, command: "agentes-runner", args: ["mcp", "--run", RUN] },
    ]);
    expect(first.filter((e) => e.type === "tool_call")).toEqual([]);

    const second = await t.run({ prompt: "again" });
    const said = second.filter((e) => e.type === "text_delta").map(textOf);
    expect(said).toEqual(["Doubao says: again"]);
    expect(said.join("")).not.toContain("hello");
    expect(second.at(-1)).toMatchObject({ type: "done", text: "Doubao says: again", session: { id: SESSION } });
    const requests = eventsOf(t.events).filter((e) => e.event === "request");
    expect(requests.map((e) => e.method)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "initialize",
      "session/load",
      "session/prompt",
    ]);
    const prompts = requests
      .filter((e) => e.method === "session/prompt")
      .map((e) => (e.params?.prompt as { text?: string }[] | undefined)?.[0]?.text);
    expect(prompts).toEqual(["You are Doubao.\n\nhello", "again"]);
  },
  20_000,
);

test.skipIf(!posix)(
  "a new Doubao session names its app conversation at dispatch, and a resumed turn leaves the name alone",
  async () => {
    const t = turnSetup();
    const renamed: Array<{ id: string; title: string }> = [];
    const options = {
      conversationIdFor: () => "38463098949230338",
      renameConversation: (id: string, title: string) => {
        renamed.push({ id, title });
      },
      titleWaitMs: 1000,
      titlePollMs: 10,
    };
    const title = "【详情页 10×+ 提速】完整任务标题超长截断测试";
    await t.run({ prompt: "hello", title }, options);
    expect(renamed).toEqual([{ id: "38463098949230338", title: doubaoConversationTitle(title) }]);
    await t.run({ prompt: "again", title: "不应覆盖旧标题" }, options);
    expect(renamed).toHaveLength(1);
  },
  20_000,
);

test.skipIf(!posix)(
  "a stale stored session falls back to session/new with the context and session_fresh",
  async () => {
    const t = turnSetup();
    t.sessions.set(SESSION, "legacy-0001");
    const events = await t.run({
      prompt: "now",
      promptFresh: "The conversation so far.",
    });
    expect(events[0]).toEqual({ type: "session_fresh" });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: You are Doubao. The conversation so far.",
      session: { id: SESSION },
    });
    expect(t.sessions.get(SESSION)).not.toBe("legacy-0001");
    const methods = eventsOf(t.events)
      .filter((e) => e.event === "request")
      .map((e) => e.method);
    expect(methods).toEqual(["initialize", "session/load", "session/new", "session/prompt"]);
  },
  20_000,
);

test.skipIf(!posix)(
  "a changed model and effort sync to the loaded session's config options only when they differ",
  async () => {
    const t = turnSetup();
    await t.run({ model: "doubao-seed", prompt: "one" });
    const set = () =>
      eventsOf(t.events)
        .filter((e) => e.event === "request" && e.method === "session/set_config_option")
        .map((e) => e.params);
    expect(set()).toEqual([]);
    await t.run({ model: "doubao-pro", effort: "high", prompt: "two" });
    expect(set()).toEqual([
      { sessionId: t.sessions.get(SESSION), configId: "model", value: "doubao-pro" },
      { sessionId: t.sessions.get(SESSION), configId: "effort", value: "high" },
    ]);
    await t.run({ model: "doubao-pro", effort: "high", prompt: "three" });
    expect(set()).toHaveLength(2);
  },
  20_000,
);

// ── brain.turn, MCP bridge and concurrency ─────────────────────────────────────

test.skipIf(!posix)(
  "brain.turn attaches our stdio MCP bridge: discover -> initialize -> tools/list -> tools/call, with no duplicate tool events",
  async () => {
    const root = tempDir("brain-doubao-");
    dirs.push(root);
    const { bin, events } = fakeDoubao(root);
    const ws = path.join(root, "ws");
    const runnerHome = path.join(root, "runner");
    mkdirSync(ws, { recursive: true });
    mkdirSync(runnerHome, { recursive: true });
    const socketPath = path.join(runnerHome, "runner.sock");
    const ctx = {
      folder: ws,
      exec: true,
      runnerHome,
      bin,
      mcp: { socketPath, command: [process.execPath, FAKE] },
    };
    const out: CodexBrainEvent[] = [];
    await handleDoubaoBrainTurn(
      ctx,
      {
        runId: RUN,
        kind: "doubao",
        session: { id: SESSION, resume: false },
        system: "You are Doubao.",
        prompt: "USE_MCP CALL_TOOL:post_message",
        agent: AGENT,
        permissions: { mode: "work" },
        mcp: { token: "tok_run" },
      },
      { signal: new AbortController().signal, emit: (e) => out.push(e) },
    );
    expect(out.filter((e) => e.type === "tool_call")).toEqual([]);
    const done = out.at(-1);
    expect(done).toMatchObject({ type: "done" });
    expect((done as { text?: string }).text).toContain("MCP result: MCP post_message ok:");
    const created = eventsOf(events).find((e) => e.event === "request" && e.method === "session/new");
    expect(created?.params?.mcpServers).toEqual([
      {
        name: CODEX_MCP_SERVER,
        command: process.execPath,
        args: [FAKE, "mcp", "--run", RUN],
        env: [
          { name: "AGENTES_MCP_TOKEN", value: "tok_run" },
          { name: "AGENTES_MCP_SOCKET", value: socketPath },
          { name: "AGENTES_RUNNER_HOME", value: runnerHome },
        ],
      },
    ]);
    const logged = eventsOf(events);
    expect(logged.find((e) => e.event === "mcp" && e.phase === "start")).toMatchObject({
      runId: RUN,
      token: "tok_run",
      socket: socketPath,
      home: runnerHome,
    });
    const mcpMethods = logged.filter((e) => e.event === "mcp" && e.phase === "method");
    expect(mcpMethods.map((e) => e.method)).toEqual(["server/discover", "initialize", "tools/list", "tools/call"]);
    expect(mcpMethods.at(-1)?.name).toBe("post_message");
  },
  20_000,
);

test.skipIf(!posix)(
  "concurrent brain.turn calls overlap in parallel: no runner-wide queue",
  async () => {
    const root = tempDir("brain-doubao-");
    dirs.push(root);
    const { bin, log } = fakeDoubao(root);
    process.env.FAKE_DOUBAO_DELAY_MS = "500";
    const ws = path.join(root, "ws");
    const runnerHome = path.join(root, "runner");
    mkdirSync(ws, { recursive: true });
    mkdirSync(runnerHome, { recursive: true });
    const ctx = { folder: ws, exec: true, runnerHome, bin };
    const second = SESSION.replace(/d1$/, "d2");
    const ask = (sessionId: string, prompt: string) => {
      const out: CodexBrainEvent[] = [];
      return handleDoubaoBrainTurn(
        ctx,
        {
          runId: RUN,
          kind: "doubao",
          session: { id: sessionId, resume: false },
          system: "You are Doubao.",
          prompt,
          agent: AGENT,
          permissions: { mode: "work" },
          mcp: { token: "tok_run" },
        },
        { signal: new AbortController().signal, emit: (e) => out.push(e) },
      ).then(() => out);
    };
    const started = Date.now();
    const [a, b] = await Promise.all([ask(SESSION, "one SLOW"), ask(second, "two SLOW")]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1_000);
    expect(logOf(log).map((l) => l.phase)).toEqual(["start", "start", "end", "end"]);
    expect(a.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: You are Doubao. one SLOW",
      session: { id: SESSION },
    });
    expect(b.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: You are Doubao. two SLOW",
      session: { id: second },
    });
    const kept = JSON.parse(readFileSync(doubaoChatsFile(runnerHome), "utf8")) as Record<string, string>;
    expect(kept[SESSION]).toMatch(/^acp-/);
    expect(kept[second]).toMatch(/^acp-/);
    expect(kept[SESSION]).not.toBe(kept[second]);
  },
  20_000,
);

test.skipIf(!posix)(
  "chat mode rejects local tools, stops on a local breach, and still allows our Agentes MCP tools; plan also refuses execution",
  async () => {
    const root = tempDir("brain-doubao-");
    dirs.push(root);
    const { bin, events } = fakeDoubao(root);
    const ws = path.join(root, "ws");
    const runnerHome = path.join(root, "runner");
    mkdirSync(ws, { recursive: true });
    mkdirSync(runnerHome, { recursive: true });
    const ctx = {
      folder: ws,
      exec: true,
      runnerHome,
      bin,
      mcp: { socketPath: path.join(runnerHome, "runner.sock"), command: [process.execPath, FAKE] },
    };
    let n = 0;
    const ask = async (mode: "chat" | "plan" | "work", prompt: string) => {
      const sessionId = SESSION.replace(/d1$/, String(++n).padStart(2, "0"));
      const out: CodexBrainEvent[] = [];
      await handleDoubaoBrainTurn(
        ctx,
        {
          runId: RUN,
          kind: "doubao",
          session: { id: sessionId, resume: false },
          system: "You are Doubao.",
          prompt,
          agent: AGENT,
          permissions: { mode },
          mcp: { token: "tok_run" },
        },
        { signal: new AbortController().signal, emit: (e) => out.push(e) },
      );
      return out;
    };

    // chat LOCAL_TOOL: permission rejected, local tool fails, turn completes without a tool_call event.
    const chatLocal = await ask("chat", "LOCAL_TOOL");
    expect(
      eventsOf(events)
        .filter((e) => e.event === "permission")
        .at(-1)?.answer,
    ).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    expect(chatLocal.filter((e) => e.type === "tool_call")).toEqual([]);
    expect(chatLocal.at(-1)).toMatchObject({ type: "done" });

    // chat FORCE_LOCAL_BREACH: a completed local tool stops the turn immediately.
    const breach = await ask("chat", "FORCE_LOCAL_BREACH");
    expect(breach.at(-1)).toMatchObject({ type: "error", code: "tools_not_locked" });
    expect((breach.at(-1) as { message?: string }).message).toContain("Run shell command");
    expect(breach.some((e) => e.type === "text_delta" && textOf(e).includes("Should not be seen"))).toBe(false);

    // chat USE_MCP: our Agentes MCP tool is allowed and the turn completes.
    const chatMcp = await ask("chat", "USE_MCP CALL_TOOL:post_message");
    expect(chatMcp.filter((e) => e.type === "tool_call")).toEqual([]);
    expect(chatMcp.at(-1)).toMatchObject({ type: "done" });
    expect((chatMcp.at(-1) as { text?: string }).text).toContain("MCP post_message ok");
    const chatPrompt = eventsOf(events)
      .filter((e) => e.event === "request" && e.method === "session/prompt")
      .map((e) => (e.params?.prompt as { text?: string }[] | undefined)?.[0]?.text ?? "")
      .find((text) => text.includes("USE_MCP"));
    expect(chatPrompt?.startsWith(DOUBAO_CHAT_NOTE)).toBe(true);

    // plan LOCAL_TOOL: execution is refused by the runner's permission policy.
    const planLocal = await ask("plan", "LOCAL_TOOL");
    expect(
      eventsOf(events)
        .filter((e) => e.event === "permission")
        .at(-1)?.answer,
    ).toEqual({
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    expect(planLocal.at(-1)).toMatchObject({ type: "done" });

    // work LOCAL_TOOL: bypass_permissions runs it without asking and emits the executed tool_call.
    const workLocal = await ask("work", "LOCAL_TOOL");
    expect(workLocal.find((e) => e.type === "tool_call")).toMatchObject({
      type: "tool_call",
      name: "Run shell command",
      executed: { content: "a.txt\n" },
    });
  },
  30_000,
);
