import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AGY_SIGN_IN_FILE,
  agyHomeLockDir,
  holdAgySignIn,
  prepareAgyHome,
  writeAgySettings,
} from "../../runner/agy-home";
import {
  AGY_LOCK_STALE_MS,
  AgyLockTimeoutError,
  acquireAgySlot,
  acquireFileLock,
  acquireFileLockSync,
  agySlotsDir,
  antigravityRunnerSlots,
  antigravitySlotWaitMs,
  isProcessAlive,
  readLockMeta,
  withFileLock,
  withFileLockSync,
} from "../../runner/agy-lock";
import {
  type AntigravityBrainContext,
  type AntigravityBrainTurnRequest,
  handleAntigravityBrainTurn,
  LockedAntigravityChats,
} from "../../runner/brain-antigravity";
import type { CodexBrainEvent } from "../../runner/brain-codex";
import type { Spawn } from "../../runner/scope-gate";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  removeDirs(dirs);
});

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-agy.mjs");
const RUN = "0193aaaa-0000-7000-8000-0000000000c1";
const SESSION = "0193cccc-0000-7000-8000-0000000000c1";
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff00c1", handle: "dev" };
const ACCOUNT = "0193eeee-0000-7000-8000-0000000000c1";

describe("agy cross-process file lock", () => {
  test("acquires, writes owner metadata, serializes concurrent async callers, and releases in finally", async () => {
    const root = tempDir("agy-lock-");
    dirs.push(root);
    const lockDir = path.join(root, "home.lock");

    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    await Promise.all(
      ["a", "b", "c"].map((id) =>
        withFileLock(
          lockDir,
          async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            const meta = readLockMeta(lockDir);
            expect(meta?.pid).toBe(process.pid);
            expect(meta?.runId).toBe(id);
            order.push(`start:${id}`);
            await new Promise((r) => setTimeout(r, 25));
            order.push(`end:${id}`);
            active--;
          },
          { runId: id, retryMs: 5, timeoutMs: 2_000 },
        ),
      ),
    );

    expect(maxActive).toBe(1);
    expect(order).toHaveLength(6);
    expect(existsSync(lockDir)).toBe(false);
  });

  test("releases lock when critical section throws and supports nested sync re-entry", () => {
    const root = tempDir("agy-lock-sync-");
    dirs.push(root);
    const lockDir = path.join(root, "sync.lock");

    let innerRan = false;
    withFileLockSync(lockDir, () => {
      expect(existsSync(lockDir)).toBe(true);
      withFileLockSync(lockDir, () => {
        innerRan = true;
      });
      expect(existsSync(lockDir)).toBe(true);
    });
    expect(innerRan).toBe(true);
    expect(existsSync(lockDir)).toBe(false);

    expect(() =>
      withFileLockSync(lockDir, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(lockDir)).toBe(false);
  });

  test("times out with AgyLockTimeoutError when held by a live PID within stale window", async () => {
    const root = tempDir("agy-lock-timeout-");
    dirs.push(root);
    const lockDir = path.join(root, "held.lock");

    const held = acquireFileLockSync(lockDir, { pid: process.pid });
    try {
      await expect(acquireFileLock(lockDir, { timeoutMs: 60, retryMs: 10 })).rejects.toBeInstanceOf(
        AgyLockTimeoutError,
      );
      expect(() => acquireFileLockSync(lockDir, { timeoutMs: 40, retryMs: 5 })).toThrow(AgyLockTimeoutError);
    } finally {
      held.release();
    }
    expect(existsSync(lockDir)).toBe(false);
  });

  test("reclaims zombie PID lock and stale (>2min) lock; stale owner release never deletes new owner's lock", async () => {
    const root = tempDir("agy-lock-reclaim-");
    dirs.push(root);
    const lockDir = path.join(root, "zombie.lock");

    // 1. Dead PID lock is reclaimed immediately.
    const deadHandle = acquireFileLockSync(lockDir, { pid: 999_999, isPidAlive: () => false });
    const reclaimed = await acquireFileLock(lockDir, {
      timeoutMs: 1_000,
      retryMs: 5,
      isPidAlive: (pid) => pid === process.pid,
    });
    expect(reclaimed.pid).toBe(process.pid);
    expect(readLockMeta(lockDir)?.token).toBe(reclaimed.token);

    // Old owner calling release() must NOT delete the new owner's lock.
    deadHandle.release();
    expect(existsSync(lockDir)).toBe(true);
    expect(readLockMeta(lockDir)?.token).toBe(reclaimed.token);

    // 2. Live PID lock older than AGY_LOCK_STALE_MS (2 min) is reclaimed.
    const now = Date.now();
    writeFileSync(
      path.join(lockDir, "meta.json"),
      JSON.stringify({ pid: process.pid, createdAt: now - AGY_LOCK_STALE_MS - 1_000, token: "old-token" }),
    );
    const fresh = acquireFileLockSync(lockDir, { now: () => now, timeoutMs: 1_000 });
    expect(fresh.token).not.toBe("old-token");
    expect(readLockMeta(lockDir)?.token).toBe(fresh.token);

    // Reclaimed handle's release() also must NOT delete `fresh`.
    reclaimed.release();
    expect(existsSync(lockDir)).toBe(true);
    fresh.release();
    expect(existsSync(lockDir)).toBe(false);
  });

  test.skipIf(!posix)("serializes across real OS child processes", async () => {
    const root = tempDir("agy-lock-proc-");
    dirs.push(root);
    const lockDir = path.join(root, "cross.lock");
    const readyFile = path.join(root, "ready");
    const releasedFile = path.join(root, "released");

    const script = `
      import { mkdirSync, writeFileSync, rmSync } from "node:fs";
      import path from "node:path";
      const lockDir = process.argv[1];
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(path.join(lockDir, "meta.json"), JSON.stringify({
        pid: process.pid,
        createdAt: Date.now(),
        token: "child-token",
      }));
      writeFileSync(process.argv[2], String(process.pid));
      setTimeout(() => {
        rmSync(lockDir, { recursive: true, force: true });
        writeFileSync(process.argv[3], String(Date.now()));
      }, 160);
    `;

    const child = spawn(process.execPath, ["-e", script, lockDir, readyFile, releasedFile], { stdio: "ignore" });
    const childDone = new Promise<void>((resolve) => {
      (child as unknown as EventEmitter).once("close", () => resolve());
    });
    const deadline = Date.now() + 3_000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(existsSync(readyFile)).toBe(true);
    const childPid = Number(readFileSync(readyFile, "utf8").trim());
    expect(isProcessAlive(childPid)).toBe(true);

    const startWait = Date.now();
    const handle = await acquireFileLock(lockDir, { timeoutMs: 3_000, retryMs: 10 });
    const waited = Date.now() - startWait;
    handle.release();

    await childDone;
    expect(waited).toBeGreaterThanOrEqual(80);
    expect(existsSync(releasedFile)).toBe(true);
    expect(existsSync(lockDir)).toBe(false);
  });

  test("LockedAntigravityChats merges concurrent updates from separate instances without clobbering antigravity-chats.json", () => {
    const root = tempDir("agy-chats-");
    dirs.push(root);
    const file = path.join(root, "antigravity-chats.json");

    const first = new LockedAntigravityChats(file);
    const second = new LockedAntigravityChats(file);

    first.set("acc:s1", "conv-1");
    second.set("acc:s2", "conv-2");

    const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    expect(onDisk).toEqual({ "acc:s1": "conv-1", "acc:s2": "conv-2" });

    first.delete("acc:s1");
    const afterDelete = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    expect(afterDelete).toEqual({ "acc:s2": "conv-2" });
  });

  test("prepareAgyHome, writeAgySettings, and holdAgySignIn leave no stray home lock behind", () => {
    const root = tempDir("agy-home-lock-");
    dirs.push(root);
    const home = path.join(root, "acc");
    mkdirSync(home, { recursive: true });

    writeAgySettings(home, "oauth-personal");
    prepareAgyHome(home, ["/usr/bin/agentes-runner"]);
    const release = holdAgySignIn(home, {
      auth: { access_token: "a" },
      type: "oauth-personal",
    });
    expect(existsSync(path.join(home, AGY_SIGN_IN_FILE))).toBe(true);
    expect(existsSync(agyHomeLockDir(home))).toBe(false);
    release();
    expect(existsSync(path.join(home, AGY_SIGN_IN_FILE))).toBe(false);
    expect(existsSync(agyHomeLockDir(home))).toBe(false);
  });
});

describe("agy per-account cross-process slot pool", () => {
  test("parses ANTIGRAVITY_RUNNER_SLOTS (default 6, min 1) and ANTIGRAVITY_SLOT_WAIT_MS (default 500)", () => {
    expect(antigravityRunnerSlots({})).toBe(6);
    expect(antigravityRunnerSlots({ ANTIGRAVITY_RUNNER_SLOTS: "4" })).toBe(4);
    expect(antigravityRunnerSlots({ ANTIGRAVITY_RUNNER_SLOTS: "0" })).toBe(1);
    expect(antigravityRunnerSlots({ ANTIGRAVITY_RUNNER_SLOTS: "-3" })).toBe(1);
    expect(antigravityRunnerSlots({ ANTIGRAVITY_RUNNER_SLOTS: "abc" })).toBe(6);
    expect(antigravitySlotWaitMs({})).toBe(500);
    expect(antigravitySlotWaitMs({ ANTIGRAVITY_SLOT_WAIT_MS: "0" })).toBe(0);
    expect(antigravitySlotWaitMs({ ANTIGRAVITY_SLOT_WAIT_MS: "250" })).toBe(250);
  });

  test("default (omitted slots) allows 6 concurrent slots and returns null for the 7th", async () => {
    const root = tempDir("agy-slots-default-");
    dirs.push(root);
    const slotsDir = agySlotsDir(root);

    const held = [];
    for (let i = 0; i < 6; i++) {
      const lease = await acquireAgySlot(slotsDir, { waitMs: 50, retryMs: 10, env: {}, runId: `r${i}` });
      expect(lease?.slot).toBe(i);
      held.push(lease);
    }
    const seventh = await acquireAgySlot(slotsDir, { waitMs: 40, retryMs: 10, env: {}, runId: "r6" });
    expect(seventh).toBeNull();

    for (const lease of held) lease?.release();
    for (let i = 0; i < 6; i++) expect(existsSync(path.join(slotsDir, `slot-${i}`))).toBe(false);
  });

  test("enforces slot cap, returns null when full, frees slot on release, and reclaims zombie slots", async () => {
    const root = tempDir("agy-slots-");
    dirs.push(root);
    const slotsDir = agySlotsDir(root);

    const s0 = await acquireAgySlot(slotsDir, { slots: 2, waitMs: 50, runId: "r0" });
    const s1 = await acquireAgySlot(slotsDir, { slots: 2, waitMs: 50, runId: "r1" });
    expect(s0?.slot).toBe(0);
    expect(s1?.slot).toBe(1);

    // 3rd contender sees all slots occupied and returns null after short wait.
    const s2 = await acquireAgySlot(slotsDir, { slots: 2, waitMs: 40, retryMs: 10, runId: "r2" });
    expect(s2).toBeNull();

    // Release slot-0 -> next contender acquires slot-0.
    s0?.release();
    const s3 = await acquireAgySlot(slotsDir, { slots: 2, waitMs: 50, runId: "r3" });
    expect(s3?.slot).toBe(0);

    // Zombie PID occupying slot-1 is reclaimed automatically.
    writeFileSync(
      path.join(slotsDir, "slot-1", "meta.json"),
      JSON.stringify({ pid: 999_998, createdAt: Date.now(), token: "dead-slot" }),
    );
    const reclaimed = await acquireAgySlot(slotsDir, {
      slots: 2,
      waitMs: 50,
      isPidAlive: (pid) => pid === process.pid,
      runId: "r4",
    });
    expect(reclaimed?.slot).toBe(1);

    s1?.release(); // stale handle must not delete `reclaimed`
    expect(existsSync(path.join(slotsDir, "slot-1"))).toBe(true);

    s3?.release();
    reclaimed?.release();
    expect(existsSync(path.join(slotsDir, "slot-0"))).toBe(false);
    expect(existsSync(path.join(slotsDir, "slot-1"))).toBe(false);
  });

  test.skipIf(!posix)(
    "handleAntigravityBrainTurn emits retryable busy error when all slots are occupied and releases its slot after turn",
    async () => {
      const root = tempDir("agy-turn-slot-");
      dirs.push(root);
      const ws = path.join(root, "ws");
      const home = path.join(root, "home");
      const accountDir = path.join(root, "accounts", "antigravity", ACCOUNT);
      for (const d of [ws, home, accountDir]) mkdirSync(d, { recursive: true });
      mkdirSync(path.dirname(path.join(accountDir, AGY_SIGN_IN_FILE)), { recursive: true });
      writeFileSync(
        path.join(accountDir, AGY_SIGN_IN_FILE),
        JSON.stringify({ access_token: "fake-access", refresh_token: "fake-refresh", token_type: "Bearer" }),
      );

      const ctx: AntigravityBrainContext = {
        folder: ws,
        exec: true,
        runnerHome: home,
        platform: "linux",
        slots: 2,
        slotWaitMs: 30,
        accounts: {
          accountDir: (kind: string, id: string) => (kind === "antigravity" && id === ACCOUNT ? accountDir : null),
        },
        mcp: { socketPath: path.join(home, "mcp.sock"), command: ["/usr/bin/agentes-runner"] },
        spawn: ((_, args, options) => spawn(process.execPath, [FAKE, ...args], options)) as Spawn,
      };
      const req: AntigravityBrainTurnRequest = {
        runId: RUN,
        kind: "antigravity",
        session: { id: SESSION, resume: false },
        cwd: "",
        system: "You are Dev.",
        prompt: "hi",
        mcp: { token: "tok_run" },
        agent: AGENT,
        account: ACCOUNT,
      };

      // Pre-occupy both slots -> turn must emit retryable busy error for engine queueing.
      const slotsDir = agySlotsDir(accountDir);
      const lease0 = await acquireAgySlot(slotsDir, { slots: 2, waitMs: 50 });
      const lease1 = await acquireAgySlot(slotsDir, { slots: 2, waitMs: 50 });
      expect(lease0).not.toBeNull();
      expect(lease1).not.toBeNull();

      try {
        const busyEvents: CodexBrainEvent[] = [];
        await handleAntigravityBrainTurn(ctx, req, {
          signal: new AbortController().signal,
          emit: (e) => busyEvents.push(e),
        });
        expect(busyEvents.at(-1)).toMatchObject({ type: "error", code: "busy", retryable: true });
      } finally {
        lease0?.release();
      }

      // With 1 slot freed, turn succeeds and releases its slot cleanly in finally.
      const events: CodexBrainEvent[] = [];
      await handleAntigravityBrainTurn(ctx, req, {
        signal: new AbortController().signal,
        emit: (e) => events.push(e),
      });
      expect(events.at(-1)).toMatchObject({ type: "done" });
      expect(existsSync(path.join(slotsDir, "slot-0"))).toBe(false);

      lease1?.release();
      expect(existsSync(path.join(slotsDir, "slot-1"))).toBe(false);
    },
    20_000,
  );
});
