import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type CodexBrainEvent, CodexThreads } from "../../runner/brain-codex";
import {
  doubaoChatsFile,
  doubaoPermissionMode,
  doubaoProblem,
  doubaoResultLine,
  doubaoTurnArgs,
  handleDoubaoBrainTurn,
  runDoubaoTurn,
} from "../../runner/brain-doubao";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  delete process.env.FAKE_DOUBAO_LOG;
  delete process.env.FAKE_DOUBAO_SESSIONS;
  delete process.env.FAKE_DOUBAO_DELAY_MS;
  removeDirs(dirs);
});

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-doubao.mjs");
const RUN = "0193aaaa-0000-7000-8000-0000000000d1";
const SESSION = "0193cccc-0000-7000-8000-0000000000d1";
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff00d1", handle: "dev" };

/** A temp `doubao` executable (the fake script with node's shebang) and its log. */
function fakeDoubao(root: string) {
  const bin = path.join(root, "doubao");
  writeFileSync(bin, readFileSync(FAKE, "utf8"), { mode: 0o755 });
  chmodSync(bin, 0o755);
  const log = path.join(root, "doubao.log");
  process.env.FAKE_DOUBAO_LOG = log;
  process.env.FAKE_DOUBAO_SESSIONS = path.join(root, "doubao.sessions");
  return { bin, log };
}

interface Logged {
  phase: "start" | "end";
  argv?: string[];
  cwd?: string;
  prompt?: string;
  session?: string;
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
const starts = (file: string) => logOf(file).filter((l) => l.phase === "start");

// ── The turn's arguments and stream lines ───────────────────────────────────────

test("command line: stream-json with the prompt on stdin, the resume, model, effort and permission mode", () => {
  expect(doubaoTurnArgs({ cwd: "/w", mode: "work" })).toEqual([
    "-C",
    "/w",
    "--permission-mode",
    "always_allow",
    "-p",
    "-",
    "--output-format",
    "stream-json",
  ]);
  expect(doubaoTurnArgs({ cwd: "/w", session: "db-0001", model: "doubao-seed", effort: "high", mode: "plan" })).toEqual(
    [
      "-C",
      "/w",
      "--resume",
      "db-0001",
      "--model",
      "doubao-seed",
      "--effort",
      "high",
      "--permission-mode",
      "ask_always",
      "-p",
      "-",
      "--output-format",
      "stream-json",
    ],
  );
  expect(doubaoPermissionMode("chat")).toBe("ask_always");
  expect(doubaoPermissionMode("work")).toBe("always_allow");
  expect(doubaoPermissionMode(undefined)).toBe("always_allow");
});

test("Doubao's result object is flattened to the text the stream parser reads; other lines pass unchanged", () => {
  const flat = JSON.parse(
    doubaoResultLine(JSON.stringify({ type: "result", result: { type: "text", content: "Hi" } })),
  );
  expect(flat).toEqual({ type: "result", result: "Hi" });
  const blocks = JSON.parse(
    doubaoResultLine(
      JSON.stringify({ type: "result", result: { type: "text", content: [{ type: "text", text: "a" }] } }),
    ),
  );
  expect(blocks.result).toBe("a");
  const plain = JSON.stringify({ type: "result", result: "already text" });
  expect(doubaoResultLine(plain)).toBe(plain);
  expect(doubaoResultLine("not json")).toBe("not json");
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

// ── A turn, through the fake CLI ───────────────────────────────────────────────

test.skipIf(!posix)(
  "a turn reads the stream-json assistant text and session id, and the next turn resumes it",
  async () => {
    const root = tempDir("brain-doubao-");
    dirs.push(root);
    const { bin, log } = fakeDoubao(root);
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const chats = new CodexThreads(doubaoChatsFile(path.join(root, "runner")));
    const run = async (resume: boolean, prompt: string) => {
      const events: CodexBrainEvent[] = [];
      await runDoubaoTurn(
        { runId: RUN, sessionId: SESSION, resume, cwd: ws, prompt, mode: "work" },
        { chats, emit: (e) => events.push(e), signal: new AbortController().signal, bin },
      );
      return events;
    };

    const first = await run(false, "hello");
    expect(first.filter((e) => e.type === "text_delta").map((e) => e.text)).toEqual(["Doubao says: hello"]);
    expect(first.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: hello",
      session: { id: "db-0001" },
    });
    expect(chats.get(SESSION)).toBe("db-0001");
    expect(starts(log)[0]?.argv).toContain("-C");
    const firstArgv = starts(log)[0]?.argv ?? [];
    expect(firstArgv[firstArgv.indexOf("-C") + 1]).toBe(ws);
    expect(starts(log)[0]?.prompt).toBe("hello");

    const second = await run(true, "again");
    expect(second.at(-1)).toMatchObject({ type: "done", text: "Doubao says: again", session: { id: "db-0001" } });
    const argv = starts(log)[1]?.argv ?? [];
    expect(argv.slice(argv.indexOf("--resume"), argv.indexOf("--resume") + 2)).toEqual(["--resume", "db-0001"]);
  },
  20_000,
);

test.skipIf(!posix)(
  "brain.turn persists the session in doubao-chats.json, passes --resume on the next turn, and serializes concurrent turns",
  async () => {
    const root = tempDir("brain-doubao-");
    dirs.push(root);
    const { bin, log } = fakeDoubao(root);
    process.env.FAKE_DOUBAO_DELAY_MS = "200";
    const ws = path.join(root, "ws");
    const runnerHome = path.join(root, "runner");
    mkdirSync(ws, { recursive: true });
    mkdirSync(runnerHome, { recursive: true });
    const ctx = { folder: ws, exec: true, runnerHome, bin };
    const ask = (sessionId: string, resume: boolean, prompt: string) => {
      const events: CodexBrainEvent[] = [];
      return handleDoubaoBrainTurn(
        ctx,
        {
          runId: RUN,
          kind: "doubao",
          session: { id: sessionId, resume },
          system: "You are Doubao.",
          prompt,
          agent: AGENT,
          permissions: { mode: "work" },
        },
        { signal: new AbortController().signal, emit: (e) => events.push(e) },
      ).then(() => events);
    };

    // Two concurrent turns of different sessions: one runs after the other, never overlapping.
    const [a, b] = await Promise.all([
      ask(SESSION, false, "one SLOW"),
      ask(SESSION.replace(/d1$/, "d2"), false, "two"),
    ]);
    expect(a.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: You are Doubao. one SLOW",
      session: { id: "db-0001" },
    });
    expect(b.at(-1)).toMatchObject({
      type: "done",
      text: "Doubao says: You are Doubao. two",
      session: { id: "db-0002" },
    });
    expect(logOf(log).map((l) => l.phase)).toEqual(["start", "end", "start", "end"]);

    // Persisted on disk: the runner's own session id -> the CLI's session id.
    const kept = JSON.parse(readFileSync(doubaoChatsFile(runnerHome), "utf8"));
    expect(kept[SESSION]).toBe("db-0001");
    expect(kept[SESSION.replace(/d1$/, "d2")]).toBe("db-0002");

    // The next turn of the first session resumes db-0001, even if the server's `session.resume` hint is false
    // (e.g., when no usage row was recorded for the first turn), and does not repeat `system`.
    const again = await ask(SESSION, false, "three");
    expect(again.at(-1)).toMatchObject({ type: "done", text: "Doubao says: three", session: { id: "db-0001" } });
    const firstStart = starts(log)[0];
    expect(firstStart?.prompt).toBe("You are Doubao.\n\none SLOW");
    const lastStart = starts(log).at(-1);
    expect(lastStart?.prompt).toBe("three");
    const last = lastStart?.argv ?? [];
    expect(last.slice(last.indexOf("--resume"), last.indexOf("--resume") + 2)).toEqual(["--resume", "db-0001"]);
  },
  20_000,
);
