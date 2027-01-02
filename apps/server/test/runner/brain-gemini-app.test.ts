import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CodexBrainEvent } from "../../runner/brain-codex";
import {
  buildGeminiAppBrief,
  type GeminiAppBrainTurnRequest,
  GeminiAppSessions,
  geminiAppChatsFile,
  handleGeminiAppBrainTurn,
  parseDockJson,
  runGeminiAppTurn,
  stripDoneToken,
  versionAtLeast,
} from "../../runner/brain-gemini-app";
import { readGeminiAppPointer } from "../../runner/gemini-app-bridge";
import { removeDirs, tempDir } from "./helpers";

const FAKE = path.join(import.meta.dir, "fake-geminidock.mjs");
const RUN = "run-1234567890ab";
const SESSION = "sess-1234567890ab";

const dirs: string[] = [];
const ENV_KEYS = [
  "FAKE_GEMINIDOCK_LOG",
  "FAKE_GEMINIDOCK_STATE",
  "FAKE_GEMINIDOCK_MODE",
  "FAKE_GEMINIDOCK_CHECK",
  "FAKE_GEMINIDOCK_MOUNT",
  "FAKE_GEMINIDOCK_FREE",
  "FAKE_GEMINIDOCK_CONNECTOR_FROM",
  "FAKE_GEMINIDOCK_FAIL_FOLLOWUP",
  "FAKE_GEMINIDOCK_LIMIT_TEXT",
] as const;

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  removeDirs(dirs);
});

function temp(prefix = "gemini-app-"): string {
  const dir = tempDir(prefix);
  dirs.push(dir);
  return dir;
}

function fakeDock(root: string) {
  const bin = path.join(root, "geminidock");
  writeFileSync(bin, readFileSync(FAKE, "utf8"), { mode: 0o755 });
  chmodSync(bin, 0o755);
  const log = path.join(root, "dock.log");
  const state = path.join(root, "state");
  mkdirSync(state, { recursive: true });
  process.env.FAKE_GEMINIDOCK_LOG = log;
  process.env.FAKE_GEMINIDOCK_STATE = state;
  return { bin, log, state };
}

interface Logged {
  argv: string[];
  t: number;
  env?: { allowFolderMenu?: boolean };
}
const callsOf = (file: string): Logged[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Logged)
    : [];

interface RunOptions {
  mode?: string;
  check?: Record<string, unknown>;
  mount?: Record<string, unknown>;
  free?: number;
  connectorFromMissing?: boolean;
  failFollowup?: boolean;
  sessionSeed?: { workerId: string; cwd: string };
  abortAfterMs?: number;
  heartbeatMs?: number;
  maxTurnMs?: number;
  input?: Partial<Parameters<typeof runGeminiAppTurn>[0]>;
}

async function run(over: RunOptions = {}) {
  const root = temp();
  const runnerHome = path.join(root, "runner");
  const cwd = temp("gemini-app-cwd-");
  mkdirSync(runnerHome, { recursive: true });
  const { bin, log, state } = fakeDock(root);
  for (const key of [
    "FAKE_GEMINIDOCK_MODE",
    "FAKE_GEMINIDOCK_CHECK",
    "FAKE_GEMINIDOCK_MOUNT",
    "FAKE_GEMINIDOCK_FREE",
    "FAKE_GEMINIDOCK_CONNECTOR_FROM",
    "FAKE_GEMINIDOCK_FAIL_FOLLOWUP",
  ] as const)
    delete process.env[key];
  if (over.mode) process.env.FAKE_GEMINIDOCK_MODE = over.mode;
  if (over.check) process.env.FAKE_GEMINIDOCK_CHECK = JSON.stringify(over.check);
  if (over.mount) process.env.FAKE_GEMINIDOCK_MOUNT = JSON.stringify(over.mount);
  if (over.free !== undefined) process.env.FAKE_GEMINIDOCK_FREE = String(over.free);
  if (over.connectorFromMissing) process.env.FAKE_GEMINIDOCK_CONNECTOR_FROM = "missing";
  if (over.failFollowup) process.env.FAKE_GEMINIDOCK_FAIL_FOLLOWUP = "1";
  const sessions = new GeminiAppSessions(geminiAppChatsFile(runnerHome));
  if (over.sessionSeed)
    sessions.set(SESSION, {
      workerId: over.sessionSeed.workerId,
      convId: "conv_old",
      cwd: over.sessionSeed.cwd || cwd,
      lastRunId: "r_old",
      updatedAt: new Date().toISOString(),
    });
  const events: CodexBrainEvent[] = [];
  const controller = new AbortController();
  if (over.abortAfterMs !== undefined) setTimeout(() => controller.abort(), over.abortAfterMs);
  await runGeminiAppTurn(
    {
      runId: RUN,
      sessionId: SESSION,
      cwd,
      system: "SYSTEM CONTEXT",
      prompt: "PROMPT TEXT",
      profile: "work",
      agentId: "agent-1",
      token: "tok-1",
      socketPath: path.join(runnerHome, "mcp.sock"),
      mcpCommand: ["agentes-runner"],
      ...over.input,
    },
    {
      runnerHome,
      emit: (event) => events.push(event),
      signal: controller.signal,
      bin,
      pollMs: 5,
      heartbeatMs: over.heartbeatMs ?? 5,
      queueWaitMs: 2_000,
      maxTurnMs: over.maxTurnMs ?? 60_000,
      sessions,
      bridge: false,
    },
  );
  return { events, log, state, runnerHome, cwd, sessions };
}

const last = (events: CodexBrainEvent[]) => events.at(-1);
const textOf = (events: CodexBrainEvent[]) =>
  events
    .filter((e): e is Extract<CodexBrainEvent, { type: "text_delta" }> => e.type === "text_delta")
    .map((e) => e.text)
    .join("");

// ── pure helpers ────────────────────────────────────────────────────────────────

test("parseDockJson tolerates log lines before the JSON and returns null for garbage", () => {
  expect(parseDockJson('warning: something\n{"ok":true,"version":"1"}')).toEqual({ ok: true, version: "1" });
  expect(parseDockJson("no json here")).toBeNull();
});

test("stripDoneToken removes the driver's done marker and trims", () => {
  expect(stripDoneToken("Hello\n<<GEMINIDOCK_DONE:r_abc>>\n", "<<GEMINIDOCK_DONE:r_abc>>")).toBe("Hello");
  expect(stripDoneToken("a <<GEMINIDOCK_DONE:r_other>> b", "")).toBe("a  b");
});

test("versionAtLeast compares dotted versions with a missing part as zero", () => {
  expect(versionAtLeast("1.159.4.1815", "1.159.4")).toBe(true);
  expect(versionAtLeast("1.159.3.9", "1.159.4")).toBe(false);
  expect(versionAtLeast("1.160", "1.159.4")).toBe(true);
});

test("the fresh brief carries the tool rules and the context; a resume brief carries only the request", () => {
  const fresh = buildGeminiAppBrief({ fresh: true, system: "SYS", prompt: "ASK", promptFresh: "FRESH" });
  expect(fresh).toContain("agenteschat_find_tools");
  expect(fresh).toContain("SYS");
  expect(fresh).toContain("FRESH");
  expect(fresh).not.toContain("ASK");
  const resumed = buildGeminiAppBrief({ fresh: false, system: "SYS", prompt: "ASK" });
  expect(resumed).not.toContain("SYS");
  expect(resumed).toContain("ASK");
});

// ── a full successful turn ──────────────────────────────────────────────────────

test("a turn: submit with mention and refusal settings, stream the result, finish done, clean the pointer", async () => {
  const { events, log, runnerHome, cwd, sessions } = await run();
  const ending = last(events);
  expect(ending).toMatchObject({ type: "done", text: "Hello world", session: { id: SESSION } });
  expect(textOf(events).trim()).toBe("Hello world");
  expect(events.some((e) => e.type === "note" && /heartbeat phase=/.test(e.text))).toBe(true);
  expect(readGeminiAppPointer(runnerHome)).toBeNull();
  const calls = callsOf(log);
  const submit = calls.find((c) => c.argv[0] === "worker" && c.argv[1] === "submit");
  expect(submit).toBeDefined();
  expect(submit?.argv).toContain("--mention");
  expect(submit?.argv[submit.argv.indexOf("--mention") + 1]).toBe("agenteschat");
  expect(submit?.argv[submit.argv.indexOf("--auto-approve") + 1]).toBe("strict");
  const key = submit?.argv[submit.argv.indexOf("--idempotency-key") + 1];
  expect(key?.startsWith(`gemini-app-${RUN}-`)).toBe(true);
  expect(submit?.env?.allowFolderMenu).toBe(true);
  expect(calls.some((c) => c.argv[0] === "worker" && c.argv[1] === "status")).toBe(true);
  const saved = sessions.get(SESSION);
  expect(saved).toMatchObject({ cwd, workerId: expect.any(String) });
  expect(saved?.lastRunId).toMatch(/^r_/);
});

test("a known session in the same folder continues with worker followup; another folder starts fresh", async () => {
  const root = temp();
  const runnerHome = path.join(root, "runner");
  const firstCwd = temp("cwd-a-");
  mkdirSync(runnerHome, { recursive: true });
  const { bin, log } = fakeDock(root);
  const sessions = new GeminiAppSessions(geminiAppChatsFile(runnerHome));
  sessions.set(SESSION, {
    workerId: "w_existing",
    convId: "conv_old",
    cwd: firstCwd,
    lastRunId: "r_old",
    updatedAt: new Date().toISOString(),
  });
  const events: CodexBrainEvent[] = [];
  await runGeminiAppTurn(
    {
      runId: RUN,
      sessionId: SESSION,
      cwd: firstCwd,
      system: "SYS",
      prompt: "FOLLOW UP",
      profile: "work",
      agentId: "agent-1",
      token: "tok",
      socketPath: "/tmp/sock",
      mcpCommand: ["agentes-runner"],
    },
    {
      runnerHome,
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
      bin,
      pollMs: 5,
      heartbeatMs: 5,
      queueWaitMs: 2_000,
      maxTurnMs: 60_000,
      sessions,
      bridge: false,
    },
  );
  expect(events.at(-1)).toMatchObject({ type: "done", text: "Hello world" });
  const followup = callsOf(log).find((c) => c.argv[1] === "followup");
  expect(followup?.argv).toContain("--worker-id");
  expect(followup?.argv[followup.argv.indexOf("--worker-id") + 1]).toBe("w_existing");
  expect(followup?.argv).toContain("--mention");

  // Same session id, another folder: a fresh submit, not a followup.
  const secondCwd = temp("cwd-b-");
  const events2: CodexBrainEvent[] = [];
  writeFileSync(log, "");
  await runGeminiAppTurn(
    {
      runId: "run-222222222222",
      sessionId: SESSION,
      cwd: secondCwd,
      system: "SYS",
      prompt: "NEW FOLDER",
      profile: "work",
      agentId: "agent-1",
      token: "tok",
      socketPath: "/tmp/sock",
      mcpCommand: ["agentes-runner"],
    },
    {
      runnerHome,
      emit: (e) => events2.push(e),
      signal: new AbortController().signal,
      bin,
      pollMs: 5,
      heartbeatMs: 5,
      queueWaitMs: 2_000,
      maxTurnMs: 60_000,
      sessions,
      bridge: false,
    },
  );
  expect(callsOf(log).some((c) => c.argv[1] === "submit")).toBe(true);
  expect(callsOf(log).some((c) => c.argv[1] === "followup")).toBe(false);
});

test("a lost conversation starts fresh once with session_fresh and the context", async () => {
  const { events, sessions, cwd, log } = await run({
    failFollowup: true,
    sessionSeed: { workerId: "w_gone", cwd: "" },
  });
  expect(events.some((e) => e.type === "session_fresh")).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "done", text: "Hello world" });
  const calls = callsOf(log);
  expect(calls.some((c) => c.argv[1] === "followup")).toBe(true);
  expect(calls.some((c) => c.argv[1] === "submit")).toBe(true);
  // The two requests of one turn never share an idempotency key (the driver refuses a reused key).
  const keys = calls
    .filter((c) => c.argv[1] === "followup" || c.argv[1] === "submit")
    .map((c) => c.argv[c.argv.indexOf("--idempotency-key") + 1]);
  expect(keys.length).toBe(2);
  expect(new Set(keys).size).toBe(2);
  // The fresh brief carries the system context.
  const submit = calls.find((c) => c.argv[1] === "submit");
  const briefPath = submit?.argv[submit.argv.indexOf("--brief") + 1] ?? "";
  expect(readFileSync(briefPath, "utf8")).toContain("SYSTEM CONTEXT");
  expect(sessions.get(SESSION)).toMatchObject({ cwd });
});

// ── terminal states and errors ──────────────────────────────────────────────────

test("plan_limit emits limit + plan_limit(cause quota) and forgets the conversation", async () => {
  const { events, sessions } = await run({ mode: "plan_limit" });
  const error = last(events);
  expect(error).toMatchObject({
    type: "error",
    code: "plan_limit",
    retryable: true,
    cause: "quota",
  });
  expect(events.some((e) => e.type === "limit")).toBe(true);
  expect(sessions.get(SESSION)).toBeUndefined();
});

test("timed_out maps to gemini_app_timeout; empty result to gemini_app_empty_result", async () => {
  const timed = await run({ mode: "timeout" });
  expect(last(timed.events)).toMatchObject({ type: "error", code: "gemini_app_timeout", retryable: true });

  const empty = await run({ mode: "empty" });
  expect(last(empty.events)).toMatchObject({
    type: "error",
    code: "gemini_app_empty_result",
    retryable: true,
    cause: "empty_answer",
  });
});

test("a failed turn whose window shows a usage-limit notice becomes plan_limit", async () => {
  process.env.FAKE_GEMINIDOCK_LIMIT_TEXT = "You've reached your limit. It resets in 2 hours.";
  try {
    const { events } = await run({ mode: "fail" });
    expect(events.some((e) => e.type === "limit")).toBe(true);
    expect(last(events)).toMatchObject({ type: "error", code: "plan_limit", cause: "quota", retryable: true });
  } finally {
    delete process.env.FAKE_GEMINIDOCK_LIMIT_TEXT;
  }
});

test("needs_attention maps to gemini_app_blocked; a plain failure to gemini_app_failed", async () => {
  const blocked = await run({ mode: "needs_attention" });
  expect(last(blocked.events)).toMatchObject({ type: "error", code: "gemini_app_blocked", retryable: true });

  const failed = await run({ mode: "fail" });
  expect(last(failed.events)).toMatchObject({ type: "error", code: "gemini_app_failed", retryable: true });
  expect((last(failed.events) as { message: string }).message).toContain("the driver exploded");
});

test("preflight failures: not ready, unmounted, no slot", async () => {
  const notReady = await run({ check: { ok: false, error: "helper says no" } });
  expect(last(notReady.events)).toMatchObject({ type: "error", code: "gemini_app_not_ready" });

  const noAx = await run({ check: { axPermission: false } });
  expect(last(noAx.events)).toMatchObject({ type: "error", code: "gemini_app_not_ready" });
  expect((last(noAx.events) as { message: string }).message).toContain("Accessibility");

  const signedOut = await run({ check: { signedIn: false } });
  expect(last(signedOut.events)).toMatchObject({ type: "error", code: "gemini_app_not_ready" });

  const old = await run({ check: { appVersion: "1.158.0" } });
  expect((last(old.events) as { message: string }).message).toContain("1.159.4");

  const unmounted = await run({ mount: { ok: false, folder_mode: "unconnected" } });
  expect(last(unmounted.events)).toMatchObject({ type: "error", code: "gemini_app_unmounted" });

  const noSlot = await run({ free: 0 });
  expect(last(noSlot.events)).toMatchObject({ type: "error", code: "gemini_app_no_slot", retryable: true });
});

test("a missing connector is installed with setup-connector and checked again before submit", async () => {
  const { events, log, runnerHome } = await run({ connectorFromMissing: true });
  expect(events.at(-1)).toMatchObject({ type: "done", text: "Hello world" });
  const calls = callsOf(log);
  const setup = calls.find((c) => c.argv[0] === "setup-connector");
  expect(setup).toBeDefined();
  expect(setup?.argv).toContain("agenteschat");
  expect(setup?.argv[setup.argv.indexOf("--url") + 1]).toBe("http://127.0.0.1:18767/mcp");
  expect(setup?.argv[setup.argv.indexOf("--token-file") + 1]).toBe(path.join(runnerHome, "gemini-app-bridge.token"));
  // setup-connector ran before submit.
  expect(calls.findIndex((c) => c.argv[0] === "setup-connector")).toBeLessThan(
    calls.findIndex((c) => c.argv[1] === "submit"),
  );
});

test("the pointer holds the run's tool credentials while the turn runs, and cancel clears it", async () => {
  // The fake `slow` mode keeps the run active; mid-turn we read the pointer the bridge would use.
  const root = temp();
  const runnerHome = path.join(root, "runner");
  const cwd = temp("cwd-");
  mkdirSync(runnerHome, { recursive: true });
  const { bin, log } = fakeDock(root);
  process.env.FAKE_GEMINIDOCK_MODE = "slow";
  const events: CodexBrainEvent[] = [];
  const controller = new AbortController();
  const running = runGeminiAppTurn(
    {
      runId: RUN,
      sessionId: SESSION,
      cwd,
      system: "",
      prompt: "SLOW",
      profile: "plan",
      agentId: "agent-1",
      token: "tok-pointer",
      socketPath: "/tmp/mcp.sock",
      mcpCommand: ["agentes-runner"],
      maxTurnMs: 30_000,
    },
    {
      runnerHome,
      emit: (e) => events.push(e),
      signal: controller.signal,
      bin,
      pollMs: 5,
      heartbeatMs: 5,
      queueWaitMs: 2_000,
      bridge: false,
    },
  );
  // Wait until the driver accepted the run and the poll loop is active, then abort mid-turn.
  const until = Date.now() + 4_000;
  while (Date.now() < until && !callsOf(log).some((c) => c.argv[1] === "submit")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 120));
  const pointer = readGeminiAppPointer(runnerHome);
  expect(pointer).toMatchObject({
    engineRunId: RUN,
    agentId: "agent-1",
    token: "tok-pointer",
    socketPath: "/tmp/mcp.sock",
    mcpCommand: ["agentes-runner"],
    profile: "plan",
    cwd,
  });
  controller.abort();
  await running;
  expect(last(events)).toMatchObject({ type: "error", code: "canceled" });
  expect(readGeminiAppPointer(runnerHome)).toBeNull();
  expect(callsOf(path.join(root, "dock.log")).some((c) => c.argv[1] === "cancel")).toBe(true);
});

test("the queue lock serializes turns: a second turn waits and then runs", async () => {
  const root = temp();
  const runnerHome = path.join(root, "runner");
  const cwd = temp("cwd-");
  mkdirSync(runnerHome, { recursive: true });
  const { bin, log } = fakeDock(root);
  const base = {
    sessionId: SESSION,
    cwd,
    system: "",
    prompt: "P",
    profile: "work" as const,
    agentId: "agent-1",
    token: "t",
    socketPath: "/tmp/s",
    mcpCommand: ["x"],
  };
  const order: string[] = [];
  const opts = {
    runnerHome,
    signal: new AbortController().signal,
    bin,
    pollMs: 5,
    heartbeatMs: 5,
    queueWaitMs: 3_000,
    bridge: false as const,
  };
  const first = runGeminiAppTurn(
    { ...base, runId: "run-aaaaaaaaaaaa" },
    { ...opts, emit: (e) => e.type === "done" && order.push("first") },
  );
  // Let the first turn take the machine slot (its submit reached the driver), then start the second: it queues.
  const until = Date.now() + 4_000;
  while (Date.now() < until && !callsOf(log).some((c) => c.argv[1] === "submit")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const second = runGeminiAppTurn(
    { ...base, runId: "run-bbbbbbbbbbbb" },
    { ...opts, emit: (e) => e.type === "done" && order.push("second") },
  );
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "second"]);
});

// ── handler guards ──────────────────────────────────────────────────────────────

test("the handler refuses chat mode and non-macOS before touching the driver", async () => {
  const req = {
    runId: RUN,
    kind: "gemini_app",
    session: { id: SESSION, resume: false },
    system: "",
    prompt: "P",
    mcp: { token: "tok" },
    agent: { id: "agent-1", handle: "dev" },
    permissions: { mode: "chat" },
  } as unknown as GeminiAppBrainTurnRequest;
  const events: CodexBrainEvent[] = [];
  await handleGeminiAppBrainTurn({ folder: temp(), exec: true, runnerHome: temp() }, req, {
    signal: new AbortController().signal,
    emit: (e) => events.push(e),
  });
  expect(events[0]).toMatchObject({ type: "error", code: "gemini_app_mode_unsupported" });

  const events2: CodexBrainEvent[] = [];
  await handleGeminiAppBrainTurn(
    { folder: temp(), exec: true, runnerHome: temp(), platform: "linux" },
    { ...req, permissions: { mode: "work" } },
    { signal: new AbortController().signal, emit: (e) => events2.push(e) },
  );
  expect(events2[0]).toMatchObject({ type: "error", code: "brain_system" });
});
