import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Default timeout waiting for a short critical-section file lock (ms). */
export const AGY_LOCK_TIMEOUT_MS = 15_000;
/** A critical-section file lock older than this (2 minutes) is treated as abandoned and reclaimed. */
export const AGY_LOCK_STALE_MS = 2 * 60_000;
/** A newly created lock directory without metadata yet is given this grace before stale checks apply. */
const UNWRITTEN_META_GRACE_MS = 2_000;
/** Reclaim guard lock stale threshold (ms). */
const RECLAIM_GUARD_STALE_MS = 5_000;

/** Default per-account concurrent `agy` CLI slots on one runner (`ANTIGRAVITY_RUNNER_SLOTS`). */
export const DEFAULT_ANTIGRAVITY_RUNNER_SLOTS = 2;
/** Default short wait window (ms) when all runner slots for an account are busy (`ANTIGRAVITY_SLOT_WAIT_MS`). */
export const DEFAULT_ANTIGRAVITY_SLOT_WAIT_MS = 500;
/** Safety upper bound (2 hours) for a live-PID slot lock before stale reclamation (`ANTIGRAVITY_SLOT_STALE_MS`). */
export const DEFAULT_ANTIGRAVITY_SLOT_STALE_MS = 2 * 60 * 60_000;

export interface FileLockMeta {
  pid: number;
  createdAt: number;
  runId?: string;
  token: string;
}

export interface FileLockOptions {
  /** Maximum time to wait for the lock (ms). Default `AGY_LOCK_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Lock age (ms) after which even a live PID's lock is considered stuck and reclaimable. Default `AGY_LOCK_STALE_MS`. */
  staleMs?: number;
  /** Initial retry delay (ms), backed off up to `maxRetryMs`. Default `10`. */
  retryMs?: number;
  /** Maximum retry interval (ms). Default `100`. */
  maxRetryMs?: number;
  /** Grace window (ms) for a brand-new lock folder whose `meta.json` is still being written. */
  unwrittenGraceMs?: number;
  /** Optional run identifier recorded in lock metadata for diagnostics. */
  runId?: string;
  /** Tests: override PID recorded in lock metadata. */
  pid?: number;
  /** Tests: override PID liveness probe. */
  isPidAlive?: (pid: number) => boolean;
  /** Tests: override clock. */
  now?: () => number;
  /** Optional abort signal to cancel waiting early. */
  signal?: AbortSignal;
}

export interface FileLockHandle {
  readonly lockDir: string;
  readonly token: string;
  readonly pid: number;
  release(): void;
}

export class AgyLockTimeoutError extends Error {
  constructor(
    readonly lockDir: string,
    readonly timeoutMs: number,
  ) {
    super(`Timed out after ${timeoutMs}ms waiting for lock ${lockDir}`);
    this.name = "AgyLockTimeoutError";
  }
}

/**
 * Checks whether an OS process is still alive via signal 0.
 * `EPERM` means the process exists under another OS user (e.g. system mode), so it counts as alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const metaFileOf = (lockDir: string) => path.join(lockDir, "meta.json");
const reclaimDirOf = (lockDir: string) => `${lockDir}.reclaim`;

export function readLockMeta(lockDir: string): FileLockMeta | null {
  try {
    const raw = JSON.parse(readFileSync(metaFileOf(lockDir), "utf8")) as Record<string, unknown>;
    if (
      typeof raw?.pid === "number" &&
      Number.isInteger(raw.pid) &&
      typeof raw.createdAt === "number" &&
      Number.isFinite(raw.createdAt) &&
      typeof raw.token === "string" &&
      raw.token.length > 0
    ) {
      return {
        pid: raw.pid,
        createdAt: raw.createdAt,
        token: raw.token,
        ...(typeof raw.runId === "string" ? { runId: raw.runId } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeLockMeta(lockDir: string, meta: FileLockMeta) {
  const tmp = path.join(lockDir, `meta.${meta.token}.tmp`);
  writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
  renameSync(tmp, metaFileOf(lockDir));
}

function isLockStale(
  lockDir: string,
  now: number,
  staleMs: number,
  unwrittenGraceMs: number,
  alive: (pid: number) => boolean,
): { stale: boolean; expectedToken?: string } {
  const meta = readLockMeta(lockDir);
  if (meta) {
    const dead = !alive(meta.pid);
    const expired = staleMs > 0 && now - meta.createdAt > staleMs;
    return { stale: dead || expired, expectedToken: meta.token };
  }
  try {
    const st = statSync(lockDir);
    const grace = Math.min(unwrittenGraceMs, Math.max(50, staleMs));
    return { stale: now - st.mtimeMs > grace };
  } catch {
    return { stale: false };
  }
}

/**
 * Atomically reclaims an abandoned lock directory using a short-lived `.reclaim` guard directory so
 * two contenders noticing a dead holder at the same instant never delete a freshly acquired lock.
 */
function tryReclaimStaleLock(
  lockDir: string,
  now: number,
  staleMs: number,
  unwrittenGraceMs: number,
  alive: (pid: number) => boolean,
): boolean {
  const first = isLockStale(lockDir, now, staleMs, unwrittenGraceMs, alive);
  if (!first.stale) return false;
  const guard = reclaimDirOf(lockDir);
  try {
    mkdirSync(guard, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        if (now - statSync(guard).mtimeMs > RECLAIM_GUARD_STALE_MS) {
          rmSync(guard, { recursive: true, force: true });
        }
      } catch {
        // another process already cleaned up the guard
      }
    }
    return false;
  }
  try {
    const again = isLockStale(lockDir, now, staleMs, unwrittenGraceMs, alive);
    if (!again.stale) return false;
    if (first.expectedToken !== undefined && again.expectedToken !== first.expectedToken) return false;
    rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(guard, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

function makeRelease(lockDir: string, pid: number, token: string, onRelease?: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const current = readLockMeta(lockDir);
      if (current && current.token === token && current.pid === pid) {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors if parent directory was removed externally
    } finally {
      onRelease?.();
    }
  };
}

function sleepSync(ms: number) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin if SharedArrayBuffer wait is unavailable
    }
  }
}

/** Active synchronous lock depth per resolved lock path in this thread (allows safe nested sync calls). */
const syncHeldDepth = new Map<string, number>();

/**
 * Synchronously acquires a cross-process directory lock with retry/backoff, zombie PID detection,
 * and stale lock reclamation. Only use for sub-millisecond local metadata critical sections.
 */
export function acquireFileLockSync(lockDir: string, opts: FileLockOptions = {}): FileLockHandle {
  const now = opts.now ?? Date.now;
  const timeoutMs = Math.max(0, opts.timeoutMs ?? AGY_LOCK_TIMEOUT_MS);
  const staleMs = opts.staleMs ?? AGY_LOCK_STALE_MS;
  const unwrittenGraceMs = opts.unwrittenGraceMs ?? UNWRITTEN_META_GRACE_MS;
  const maxRetryMs = Math.max(2, opts.maxRetryMs ?? 100);
  let delay = Math.max(1, opts.retryMs ?? 5);
  const pid = opts.pid ?? process.pid;
  const alive = opts.isPidAlive ?? isProcessAlive;
  const startedAt = now();

  mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });

  for (;;) {
    if (opts.signal?.aborted) throw new AgyLockTimeoutError(lockDir, timeoutMs);
    const token = randomUUID();
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      try {
        writeLockMeta(lockDir, {
          pid,
          createdAt: now(),
          token,
          ...(opts.runId ? { runId: opts.runId } : {}),
        });
      } catch (writeErr) {
        rmSync(lockDir, { recursive: true, force: true });
        throw writeErr;
      }
      return { lockDir, token, pid, release: makeRelease(lockDir, pid, token) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    const currentNow = now();
    if (tryReclaimStaleLock(lockDir, currentNow, staleMs, unwrittenGraceMs, alive)) continue;

    const elapsed = currentNow - startedAt;
    if (elapsed >= timeoutMs) throw new AgyLockTimeoutError(lockDir, timeoutMs);
    const wait = Math.min(delay, maxRetryMs, Math.max(1, timeoutMs - elapsed));
    sleepSync(wait);
    delay = Math.min(maxRetryMs, Math.ceil(delay * 1.6));
  }
}

/**
 * Runs a synchronous critical section under a cross-process lock, supporting safe nested synchronous
 * re-entry on the same lock path within the current process call stack.
 */
export function withFileLockSync<T>(lockDir: string, fn: () => T, opts: FileLockOptions = {}): T {
  const key = path.resolve(lockDir);
  const depth = syncHeldDepth.get(key) ?? 0;
  if (depth > 0) {
    syncHeldDepth.set(key, depth + 1);
    try {
      return fn();
    } finally {
      syncHeldDepth.set(key, depth);
    }
  }
  const handle = acquireFileLockSync(key, opts);
  syncHeldDepth.set(key, 1);
  try {
    return fn();
  } finally {
    syncHeldDepth.delete(key);
    handle.release();
  }
}

/**
 * Asynchronously acquires a cross-process directory lock with non-blocking retry/backoff,
 * zombie PID detection, and stale lock reclamation.
 */
export async function acquireFileLock(lockDir: string, opts: FileLockOptions = {}): Promise<FileLockHandle> {
  const now = opts.now ?? Date.now;
  const timeoutMs = Math.max(0, opts.timeoutMs ?? AGY_LOCK_TIMEOUT_MS);
  const staleMs = opts.staleMs ?? AGY_LOCK_STALE_MS;
  const unwrittenGraceMs = opts.unwrittenGraceMs ?? UNWRITTEN_META_GRACE_MS;
  const maxRetryMs = Math.max(5, opts.maxRetryMs ?? 100);
  let delay = Math.max(2, opts.retryMs ?? 10);
  const pid = opts.pid ?? process.pid;
  const alive = opts.isPidAlive ?? isProcessAlive;
  const startedAt = now();

  await mkdir(path.dirname(lockDir), { recursive: true, mode: 0o700 });

  for (;;) {
    if (opts.signal?.aborted) throw new AgyLockTimeoutError(lockDir, timeoutMs);
    const token = randomUUID();
    try {
      await mkdir(lockDir, { mode: 0o700 });
      try {
        writeLockMeta(lockDir, {
          pid,
          createdAt: now(),
          token,
          ...(opts.runId ? { runId: opts.runId } : {}),
        });
      } catch (writeErr) {
        rmSync(lockDir, { recursive: true, force: true });
        throw writeErr;
      }
      return { lockDir, token, pid, release: makeRelease(lockDir, pid, token) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    const currentNow = now();
    if (tryReclaimStaleLock(lockDir, currentNow, staleMs, unwrittenGraceMs, alive)) continue;

    const elapsed = currentNow - startedAt;
    if (elapsed >= timeoutMs) throw new AgyLockTimeoutError(lockDir, timeoutMs);
    const jitter = Math.floor(Math.random() * 4);
    const wait = Math.min(delay + jitter, maxRetryMs, Math.max(1, timeoutMs - elapsed));
    await sleep(wait);
    delay = Math.min(maxRetryMs, Math.ceil(delay * 1.6));
  }
}

/** Runs an async critical section under a cross-process file lock and always releases in `finally`. */
export async function withFileLock<T>(
  lockDir: string,
  fn: () => Promise<T> | T,
  opts: FileLockOptions = {},
): Promise<T> {
  const handle = await acquireFileLock(lockDir, opts);
  try {
    return await fn();
  } finally {
    handle.release();
  }
}

function parseEnvInt(raw: string | undefined, fallback: number, min: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

/** Configured per-account `agy` CLI runner slots (`ANTIGRAVITY_RUNNER_SLOTS`, default `2`, minimum `1`). */
export function antigravityRunnerSlots(env: NodeJS.ProcessEnv = process.env): number {
  return parseEnvInt(env.ANTIGRAVITY_RUNNER_SLOTS, DEFAULT_ANTIGRAVITY_RUNNER_SLOTS, 1);
}

/** Short wait window (ms) when all runner slots are occupied (`ANTIGRAVITY_SLOT_WAIT_MS`, default `500`). */
export function antigravitySlotWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseEnvInt(env.ANTIGRAVITY_SLOT_WAIT_MS, DEFAULT_ANTIGRAVITY_SLOT_WAIT_MS, 0);
}

/** Stale age (ms) for a live-PID runner slot lock (`ANTIGRAVITY_SLOT_STALE_MS`, default 2 hours). */
export function antigravitySlotStaleMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseEnvInt(env.ANTIGRAVITY_SLOT_STALE_MS, DEFAULT_ANTIGRAVITY_SLOT_STALE_MS, 1_000);
}

export interface AgySlotOptions {
  /** Number of concurrent slots (`slot-0`..`slot-(N-1)`). Default from `ANTIGRAVITY_RUNNER_SLOTS` (`2`, min `1`). */
  slots?: number;
  /** Maximum time to wait for a free slot before returning `null` (ms). Default `ANTIGRAVITY_SLOT_WAIT_MS` (`500`). */
  waitMs?: number;
  /** Age (ms) after which even a live PID's slot lock is reclaimed. Default `ANTIGRAVITY_SLOT_STALE_MS`. */
  staleMs?: number;
  /** Poll interval while waiting for a free slot (ms). Default `20`. */
  retryMs?: number;
  /** Grace window (ms) for an unwritten `meta.json`. */
  unwrittenGraceMs?: number;
  runId?: string;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface AgySlotLease extends FileLockHandle {
  readonly slot: number;
}

/** Where per-account cross-process slot lock directories (`slot-0`..`slot-(N-1)`) live under an account home. */
export const agySlotsDir = (accountHome: string) => path.join(accountHome, ".run", "agy-slots");

/**
 * Acquires one cross-process execution slot (`slot-0`..`slot-(N-1)`) inside `slotsDir`.
 * Reclaims slots left behind by dead PIDs or exceeding `staleMs`. Returns `null` if all slots remain
 * occupied after `waitMs` (or if `signal` aborts), so the caller can return `busy` for engine queueing.
 */
export async function acquireAgySlot(slotsDir: string, opts: AgySlotOptions = {}): Promise<AgySlotLease | null> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const slots = Math.max(1, Math.floor(opts.slots ?? antigravityRunnerSlots(env)));
  const waitMs = Math.max(0, opts.waitMs ?? antigravitySlotWaitMs(env));
  const staleMs = opts.staleMs ?? antigravitySlotStaleMs(env);
  const unwrittenGraceMs = opts.unwrittenGraceMs ?? UNWRITTEN_META_GRACE_MS;
  const retryMs = Math.max(2, opts.retryMs ?? 20);
  const pid = opts.pid ?? process.pid;
  const alive = opts.isPidAlive ?? isProcessAlive;
  const startedAt = now();

  await mkdir(slotsDir, { recursive: true, mode: 0o700 });

  for (;;) {
    if (opts.signal?.aborted) return null;
    const attemptNow = now();

    for (let slot = 0; slot < slots; slot++) {
      const lockDir = path.join(slotsDir, `slot-${slot}`);
      const token = randomUUID();
      const tryClaim = (): AgySlotLease | null => {
        try {
          mkdirSync(lockDir, { mode: 0o700 });
          try {
            writeLockMeta(lockDir, {
              pid,
              createdAt: now(),
              token,
              ...(opts.runId ? { runId: opts.runId } : {}),
            });
          } catch (writeErr) {
            rmSync(lockDir, { recursive: true, force: true });
            throw writeErr;
          }
          return { slot, lockDir, token, pid, release: makeRelease(lockDir, pid, token) };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
          throw err;
        }
      };

      const direct = tryClaim();
      if (direct) return direct;

      if (tryReclaimStaleLock(lockDir, attemptNow, staleMs, unwrittenGraceMs, alive)) {
        const reclaimed = tryClaim();
        if (reclaimed) return reclaimed;
      }
    }

    const elapsed = now() - startedAt;
    if (elapsed >= waitMs || existsSync(slotsDir) === false) return null;
    await sleep(Math.min(retryMs, Math.max(1, waitMs - elapsed)));
  }
}
