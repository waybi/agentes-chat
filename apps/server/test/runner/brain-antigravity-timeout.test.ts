import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  DEFAULT_AGY_BACKGROUND_MAX_TURN_MS,
  DEFAULT_AGY_MAX_TURN_MS,
  DEFAULT_AGY_SILENCE_MS,
  runAntigravityTurn,
} from "../../runner/brain-antigravity";
import { type CodexBrainEvent, CodexThreads } from "../../runner/brain-codex";
import type { Spawn } from "../../runner/scope-gate";

const tempDirs: string[] = [];
const origSilence = process.env.AGY_SILENCE_MS;
const origMaxTurn = process.env.AGY_MAX_TURN_MS;

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agy-timeout-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (origSilence === undefined) delete process.env.AGY_SILENCE_MS;
  else process.env.AGY_SILENCE_MS = origSilence;
  if (origMaxTurn === undefined) delete process.env.AGY_MAX_TURN_MS;
  else process.env.AGY_MAX_TURN_MS = origMaxTurn;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeChildHandle {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  signals: Array<NodeJS.Signals | number | undefined>;
  close: (code?: number | null) => void;
}

function createFakeChild(opts: { ignoreTerm?: boolean } = {}): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  let closed = false;

  const close = (code: number | null = 0) => {
    if (closed) return;
    closed = true;
    stdout.end();
    stderr.end();
    emitter.emit("close", code);
  };

  const child = Object.assign(emitter, {
    pid: 999_999, // nonexistent pid: process.kill(-pid) throws ESRCH and killTree falls back to child.kill(signal)
    stdout,
    stderr,
    stdin,
    kill: (signal?: NodeJS.Signals | number) => {
      signals.push(signal);
      if (signal === "SIGKILL" || !opts.ignoreTerm) {
        setTimeout(() => close(null), 5);
      }
      return true;
    },
  }) as unknown as ChildProcess;

  return { child, stdout, stderr, signals, close };
}

function baseInput(dir: string) {
  const accountHome = path.join(dir, "account");
  const cwd = path.join(dir, "work");
  mkdirSync(accountHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    runId: "run-12345678",
    sessionId: "session-12345678",
    cwd,
    system: "system prompt",
    prompt: "hello",
    mcp: { token: "tok" },
    account: { id: "acct-1", home: accountHome },
  };
}

describe("brain-antigravity silence & wall-clock timeout watchdog", () => {
  test("exports expected default timeout constants", () => {
    expect(DEFAULT_AGY_SILENCE_MS).toBe(6 * 60_000);
    expect(DEFAULT_AGY_MAX_TURN_MS).toBe(15 * 60_000);
    expect(DEFAULT_AGY_BACKGROUND_MAX_TURN_MS).toBe(30 * 60_000);
  });

  test("triggers turn_silence when child stops emitting output, flushes buffered text, and emits stalled + error", async () => {
    const dir = makeTempDir();
    const events: CodexBrainEvent[] = [];
    const fake = createFakeChild();
    const spawnFn: Spawn = (() => {
      fake.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conv-1" })}\n`);
      fake.stdout.write(
        `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "partial hello" } })}\n`,
      );
      return fake.child;
    }) as unknown as Spawn;

    await runAntigravityTurn(baseInput(dir), {
      chats: new CodexThreads(path.join(dir, "chats.json")),
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
      spawn: spawnFn,
      redactHold: 6, // holds back tail until flush("", true)
      silenceMs: 100,
      maxTurnMs: 2_000,
      slotsDir: path.join(dir, "slots"),
    });

    const text = events
      .filter((e): e is Extract<CodexBrainEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    expect(text).toBe("partial hello");
    expect(fake.signals).toContain("SIGTERM");

    const stalled = events.find((e) => e.type === "stalled");
    expect(stalled).toBeDefined();
    if (stalled?.type === "stalled") {
      expect(stalled.phase).toBe("model");
      expect(stalled.resumed).toBe(false);
      expect(stalled.silentMs).toBeGreaterThanOrEqual(100);
    }

    const err = events.at(-1);
    expect(err?.type).toBe("error");
    if (err?.type === "error") {
      expect(err.code).toBe("turn_silence");
      expect(err.retryable).toBe(false);
      expect(err.worked).toBe(true);
    }
  });

  test("resets silence timer on valid JSONL events so active turn completes normally", async () => {
    const dir = makeTempDir();
    const events: CodexBrainEvent[] = [];
    const fake = createFakeChild();
    const spawnFn: Spawn = (() => {
      fake.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conv-2" })}\n`);
      let count = 0;
      const tick = setInterval(() => {
        count++;
        if (count <= 3) {
          fake.stdout.write(
            `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: `chunk${count} ` } })}\n`,
          );
        } else {
          clearInterval(tick);
          fake.stdout.write(
            `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "chunk1 chunk2 chunk3" } })}\n`,
          );
          fake.close(0);
        }
      }, 50);
      return fake.child;
    }) as unknown as Spawn;

    await runAntigravityTurn(baseInput(dir), {
      chats: new CodexThreads(path.join(dir, "chats.json")),
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
      spawn: spawnFn,
      silenceMs: 120,
      maxTurnMs: 2_000,
      slotsDir: path.join(dir, "slots"),
    });

    const last = events.at(-1);
    expect(last?.type).toBe("done");
    expect(events.some((e) => e.type === "stalled")).toBe(false);
  });

  test("triggers turn_timeout wall-clock hard cap even while continuously streaming", async () => {
    const dir = makeTempDir();
    const events: CodexBrainEvent[] = [];
    const fake = createFakeChild();
    let emitterTimer: ReturnType<typeof setInterval> | undefined;
    const spawnFn: Spawn = (() => {
      fake.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conv-3" })}\n`);
      emitterTimer = setInterval(() => {
        if (!fake.stdout.writableEnded) {
          fake.stdout.write(
            `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "." } })}\n`,
          );
        }
      }, 30);
      return fake.child;
    }) as unknown as Spawn;

    try {
      await runAntigravityTurn(baseInput(dir), {
        chats: new CodexThreads(path.join(dir, "chats.json")),
        emit: (e) => events.push(e),
        signal: new AbortController().signal,
        spawn: spawnFn,
        silenceMs: 500,
        maxTurnMs: 150,
        slotsDir: path.join(dir, "slots"),
      });
    } finally {
      if (emitterTimer) clearInterval(emitterTimer);
    }

    expect(fake.signals).toContain("SIGTERM");
    const err = events.at(-1);
    expect(err?.type).toBe("error");
    if (err?.type === "error") {
      expect(err.code).toBe("turn_timeout");
      expect(err.retryable).toBe(false);
      expect(err.worked).toBe(true);
    }
    expect(events.some((e) => e.type === "stalled")).toBe(true);
  });

  test("escalates from SIGTERM to SIGKILL after killGraceMs and releases slot for next turn", async () => {
    const dir = makeTempDir();
    const slotsDir = path.join(dir, "slots");
    const events1: CodexBrainEvent[] = [];
    const stubborn = createFakeChild({ ignoreTerm: true });
    await runAntigravityTurn(baseInput(dir), {
      chats: new CodexThreads(path.join(dir, "chats.json")),
      emit: (e) => events1.push(e),
      signal: new AbortController().signal,
      spawn: (() => stubborn.child) as unknown as Spawn,
      silenceMs: 80,
      maxTurnMs: 2_000,
      killGraceMs: 40,
      slots: 1,
      slotWaitMs: 50,
      slotsDir,
    });

    expect(stubborn.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(events1.at(-1)?.type).toBe("error");

    // Verify slot was released cleanly in finally block
    const events2: CodexBrainEvent[] = [];
    const healthy = createFakeChild();
    await runAntigravityTurn(baseInput(dir), {
      chats: new CodexThreads(path.join(dir, "chats.json")),
      emit: (e) => events2.push(e),
      signal: new AbortController().signal,
      spawn: (() => {
        setTimeout(() => {
          healthy.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conv-ok" })}\n`);
          healthy.stdout.write(
            `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } })}\n`,
          );
          healthy.close(0);
        }, 5);
        return healthy.child;
      }) as unknown as Spawn,
      slots: 1,
      slotWaitMs: 50,
      slotsDir,
    });
    expect(events2.at(-1)?.type).toBe("done");
  });

  test("honors AGY_SILENCE_MS=0 and AGY_MAX_TURN_MS=0 env overrides to disable timers", async () => {
    process.env.AGY_SILENCE_MS = "0";
    process.env.AGY_MAX_TURN_MS = "0";
    const dir = makeTempDir();
    const events: CodexBrainEvent[] = [];
    const fake = createFakeChild();
    const spawnFn: Spawn = (() => {
      setTimeout(() => {
        fake.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conv-env" })}\n`);
        fake.stdout.write(
          `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done after wait" } })}\n`,
        );
        fake.close(0);
      }, 120);
      return fake.child;
    }) as unknown as Spawn;

    await runAntigravityTurn(baseInput(dir), {
      chats: new CodexThreads(path.join(dir, "chats.json")),
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
      spawn: spawnFn,
      slotsDir: path.join(dir, "slots"),
    });

    expect(events.at(-1)?.type).toBe("done");
  });
});
