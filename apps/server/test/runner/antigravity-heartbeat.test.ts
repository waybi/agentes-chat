import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  createHeartbeatThrottler,
  HEARTBEAT_INTERVAL_MS,
  heartbeatNote,
  runAntigravityTurn,
} from "../../runner/brain-antigravity";
import { type CodexBrainEvent, CodexThreads } from "../../runner/brain-codex";
import type { Spawn } from "../../runner/scope-gate";

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agy-heartbeat-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("createHeartbeatThrottler: at most one heartbeat every 3,000 ms", () => {
  test("defaults to 3 seconds, emits the first beat, then strictly throttles high-frequency events", () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(3000);
    let clock = 10_000;
    const throttle = createHeartbeatThrottler(HEARTBEAT_INTERVAL_MS, () => clock);
    const emitted = [];
    // A burst every 100 ms over almost three seconds: only the leading edge gets through.
    for (let i = 0; i < 30; i++) {
      clock = 10_000 + i * 100;
      const beat = throttle.update({ phase: "tool", tool: `tool_${i}` }, clock);
      if (beat) emitted.push(beat);
    }
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ phase: "tool", tool: "tool_0", elapsedMs: 0, at: 10_000 });
    expect(throttle.lastEmittedAt).toBe(10_000);

    // Exactly 3,000 ms later one more beat carries the latest pending tool and elapsed time.
    clock = 13_000;
    const next = throttle.update({ phase: "tool", tool: "tool_30" }, clock);
    expect(next).toMatchObject({ phase: "tool", tool: "tool_30", elapsedMs: 3000, at: 13_000 });
    expect(throttle.update({ phase: "thinking" }, 13_001)).toBeNull();
    expect(throttle.update({ phase: "writing" }, 15_999)).toBeNull();
    expect(throttle.update({ phase: "writing" }, 16_000)).toMatchObject({
      phase: "writing",
      elapsedMs: 6000,
      at: 16_000,
    });
    throttle.stop();
  });

  test("phase/tool changes while throttled are kept as the pending payload; raw text is never carried", () => {
    const throttle = createHeartbeatThrottler(3000);
    expect(throttle.update({ phase: "thinking", text: "raw secret output" }, 0)).toEqual({
      phase: "thinking",
      elapsedMs: 0,
      at: 0,
    });
    expect(throttle.update({ phase: "tool", tool: "read_file", text: "x".repeat(5000) }, 1000)).toBeNull();
    const beat = throttle.update({ phase: "tool", tool: "read_file", text: "more raw words" }, 3000);
    expect(beat).toEqual({ phase: "tool", tool: "read_file", elapsedMs: 3000, at: 3000 });
    expect(JSON.stringify(beat)).not.toContain("raw");
    expect(JSON.stringify(beat)).not.toContain("more");
    expect(heartbeatNote(beat as NonNullable<typeof beat>)).toBe("heartbeat phase=tool tool=read_file elapsed=3s");
    throttle.dispose();
  });

  test("prime starts the window without emitting; reset and tick alias behave as documented", () => {
    const throttle = createHeartbeatThrottler(3000);
    throttle.prime(0);
    expect(throttle.update({ phase: "tool", tool: "run_command" }, 0)).toBeNull();
    expect(throttle.update({ phase: "tool", tool: "run_command" }, 2999)).toBeNull();
    expect(throttle.update({ phase: "tool", tool: "run_command" }, 3000)).toEqual({
      phase: "tool",
      tool: "run_command",
      elapsedMs: 3000,
      at: 3000,
    });
    expect(throttle.tick({ phase: "thinking" }, 3001)).toBeNull();
    throttle.reset(5000);
    expect(throttle.tick({ phase: "thinking" }, 5000)).toEqual({
      phase: "thinking",
      elapsedMs: 0,
      at: 5000,
    });
    throttle.stop();
  });

  test("stop/dispose frees all state, rejects later updates and never creates timers", () => {
    let timers = 0;
    const originalTimeout = globalThis.setTimeout;
    const originalInterval = globalThis.setInterval;
    const originalImmediate = globalThis.setImmediate;
    const count =
      (original: typeof setTimeout) =>
      (...args: Parameters<typeof setTimeout>) => {
        timers++;
        return original(...args);
      };
    globalThis.setTimeout = count(originalTimeout) as unknown as typeof setTimeout;
    globalThis.setInterval = count(originalInterval as unknown as typeof setTimeout) as unknown as typeof setInterval;
    globalThis.setImmediate = count(
      originalImmediate as unknown as typeof setTimeout,
    ) as unknown as typeof setImmediate;
    try {
      const throttle = createHeartbeatThrottler(3000);
      for (let i = 0; i < 5000; i++) {
        throttle.update({ phase: i % 2 === 0 ? "thinking" : "tool", tool: `tool_${i}` }, i * 100);
      }
      expect(timers).toBe(0);
      expect(throttle.active).toBe(true);
      expect(throttle.startedAt).toBe(0);
      throttle.dispose();
      expect(throttle.active).toBe(false);
      expect(throttle.startedAt).toBeNull();
      expect(throttle.lastEmittedAt).toBeNull();
      expect(throttle.update({ phase: "tool", tool: "after" }, 10_000_000)).toBeNull();
      throttle.dispose();
    } finally {
      globalThis.setTimeout = originalTimeout;
      globalThis.setInterval = originalInterval;
      globalThis.setImmediate = originalImmediate;
    }
  });
});

function createFakeChild(): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  close: (code?: number | null) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  let closed = false;
  const close = (code: number | null = 0) => {
    if (closed) return;
    closed = true;
    stdout.end();
    stderr.end();
    emitter.emit("close", code);
  };
  const child = Object.assign(emitter, {
    pid: 999_999,
    stdout,
    stderr,
    stdin,
    kill: () => {
      setTimeout(() => close(null), 5);
      return true;
    },
  }) as unknown as ChildProcess;
  return { child, stdout, stderr, close };
}

test("an Antigravity turn emits throttled note heartbeats while keeping done and usage intact", async () => {
  const dir = makeTempDir();
  const accountHome = path.join(dir, "account");
  const cwd = path.join(dir, "work");
  mkdirSync(accountHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const events: CodexBrainEvent[] = [];
  const fake = createFakeChild();
  let clock = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const spawnFn = (() => {
    fake.stdout.write(`${JSON.stringify({ event: "init", conversation_id: "conv-heartbeat" })}\n`);
    let n = 0;
    timer = setInterval(() => {
      clock += 1500;
      n++;
      if (n <= 4) {
        fake.stdout.write(
          `${JSON.stringify({
            event: "step_update",
            step_update: {
              step_type: "tool",
              state: "ACTIVE",
              tool_name: `tool_${n}`,
              tool_info: { name: `tool_${n}` },
            },
          })}\n`,
        );
        return;
      }
      clearInterval(timer);
      timer = undefined;
      fake.stdout.write(
        `${JSON.stringify({
          event: "step_update",
          step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "done" },
        })}\n`,
      );
      fake.stdout.write(
        `${JSON.stringify({
          event: "step_update",
          step_update: {
            step_type: "agent_response",
            state: "DONE",
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        })}\n`,
      );
      fake.stdout.write(
        `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done", num_turns: 1 } })}\n`,
      );
      fake.close(0);
    }, 5);
    return fake.child;
  }) as unknown as Spawn;

  try {
    await runAntigravityTurn(
      {
        runId: "run-heartbeat",
        sessionId: "session-heartbeat",
        cwd,
        system: "system",
        prompt: "hello",
        mcp: { token: "tok" },
        account: { id: "acct-1", home: accountHome },
      },
      {
        chats: new CodexThreads(path.join(dir, "chats.json")),
        emit: (e) => events.push(e),
        signal: new AbortController().signal,
        spawn: spawnFn,
        now: () => clock,
        heartbeatMs: 3000,
        slotsDir: path.join(dir, "slots"),
      },
    );
  } finally {
    if (timer) clearInterval(timer);
  }

  const notes = events.filter((e) => e.type === "note");
  expect(notes.length).toBe(2);
  expect(notes.map((e) => (e as { text: string }).text)).toEqual([
    "heartbeat phase=tool tool=tool_2 elapsed=3s",
    "heartbeat phase=tool tool=tool_4 elapsed=6s",
  ]);
  expect(events.at(-1)).toEqual({
    type: "done",
    text: "done",
    session: { id: "session-heartbeat" },
    timings: { warm: false, initMs: 0, firstEventMs: 1500 },
  });
  expect(events.find((e) => e.type === "usage")).toEqual({
    type: "usage",
    input: 100,
    output: 10,
    source: "plan",
    calls: 1,
    maxContext: 100,
    lastContext: 100,
  });
});
