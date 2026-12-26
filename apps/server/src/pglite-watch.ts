import type { PgliteQueueDiagnostics } from "@agenteschat/db";
import type { Logger } from "./logger";

/** How often the built-in database's watchdog looks at its queue. */
export const PGLITE_WATCH_MS = 5_000;
/** A turn running this long is reported with its queue, while nothing has exited yet. */
export const PGLITE_WARN_MS = 45_000;
/** A normal turn running this long with waiters behind it (or a blocked probe) is a wedged queue. */
export const PGLITE_STUCK_MS = 90_000;
/** A known long turn (`untimedTransaction`, `VACUUM`/`ANALYZE`) gets this much time before it counts as wedged. */
export const PGLITE_LONG_STUCK_MS = 30 * 60_000;
/** How long the liveness probe may wait before the queue is taken as blocked. */
export const PGLITE_PROBE_MS = 3_000;
/** Waiting turns whose stack is expanded in a log line; the rest keep their names and timings only. */
export const PGLITE_WAITING_STACKS = 5;

/** A positive millisecond override from the environment, else the default. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The snapshot as log fields: the turn holding the queue first, then who waits behind it. */
function fieldsOf(diagnostics: PgliteQueueDiagnostics, runningMs: number) {
  const { running, high, low } = diagnostics;
  const waiting = [...high, ...low].map((turn, index) => ({
    kind: turn.kind,
    lane: turn.lane,
    label: turn.label,
    waitedMs: turn.waitedMs,
    stack: index < PGLITE_WAITING_STACKS ? turn.stack : null,
  }));
  return {
    turnKind: running?.kind ?? null,
    turnLane: running?.lane ?? null,
    turnLabel: running?.label ?? null,
    turnLongTurn: running?.longTurn ?? false,
    turnStartedAt: running?.startedAt != null ? new Date(running.startedAt).toISOString() : null,
    turnRunningMs: Math.round(runningMs),
    turnStack: running?.stack ?? null,
    waitingHigh: high.length,
    waitingLow: low.length,
    waiting,
  };
}

/** Whether the probe stays unanswered past `ms`: a rejection is an answer, not a block. */
function probeBlocked(probe: () => Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (blocked: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(blocked);
    };
    const timer = setTimeout(() => finish(true), ms);
    timer.unref();
    Promise.resolve()
      .then(probe)
      .then(
        () => finish(false),
        () => finish(false),
      );
  });
}

/**
 * Ends the process once the built-in database's one queue is wedged behind a turn that will not end: every
 * query queues behind it, a health check's `select 1` included, and no fresh connection can be asked instead
 * (there is only the one connection, and it is the queue). A turn can wedge this way when its transaction
 * waits for work outside itself, or its statement never returns. The diagnostics name the turn (its SQL or
 * transaction, its lane, where it was asked) and the queue behind it, so the next sighting is a place to fix,
 * not a silence. A fresh process recovers what the stuck turn held (runs resume from their checkpoint), and
 * the supervisor (`KeepAlive`) starts it.
 *
 * A turn is only exited for when it has run past its limit (`stuckMs`, or `longStuckMs` for a known long turn
 * such as `untimedTransaction` or `VACUUM`/`ANALYZE`) and either at least one turn waits behind it or the
 * liveness probe stays unanswered. A long turn alone, with an empty queue and an answering probe, is warned
 * about and left alone. Timing uses a monotonic clock so wall-clock jumps or sleep don't skew it; thresholds
 * can be overridden with `PGLITE_WARN_MS`, `PGLITE_STUCK_MS`, `PGLITE_LONG_STUCK_MS`, `PGLITE_PROBE_MS` and
 * `PGLITE_WATCH_MS`.
 */
export function watchPglite(deps: {
  diagnostics: () => PgliteQueueDiagnostics | null;
  log: Pick<Logger, "warn" | "error">;
  exit: () => void;
  /** Liveness check for a stuck turn with no waiters: a probe that never settles proves the queue is blocked. */
  probe?: () => Promise<unknown>;
  everyMs?: number;
  warnMs?: number;
  stuckMs?: number;
  longStuckMs?: number;
  probeMs?: number;
  /** Monotonic milliseconds (default `performance.now()`), so wall-clock changes don't skew a turn's age. */
  now?: () => number;
}) {
  const now = deps.now ?? (() => performance.now());
  const warnMs = deps.warnMs ?? envMs("PGLITE_WARN_MS", PGLITE_WARN_MS);
  const stuckMs = deps.stuckMs ?? envMs("PGLITE_STUCK_MS", PGLITE_STUCK_MS);
  const longStuckMs = deps.longStuckMs ?? envMs("PGLITE_LONG_STUCK_MS", PGLITE_LONG_STUCK_MS);
  const probeMs = deps.probeMs ?? envMs("PGLITE_PROBE_MS", PGLITE_PROBE_MS);
  let warnedFor: number | null = null;
  let warnedEmptyFor: number | null = null;
  let tracking: { key: number; at: number; baseMs: number } | null = null;
  let probing = false;
  let exited = false;

  const elapsedOf = (key: number, snapshotMs: number) => {
    const at = now();
    if (!tracking || tracking.key !== key) {
      tracking = { key, at, baseMs: Math.max(0, snapshotMs) };
    }
    return Math.max(tracking.baseMs + Math.max(0, at - tracking.at), snapshotMs);
  };

  const exitNow = (diagnostics: PgliteQueueDiagnostics, runningMs: number, probeTimedOut = false) => {
    if (exited) return;
    exited = true;
    deps.log.error("built-in database turn stuck: exiting for a fresh process, which the supervisor will restart", {
      ...fieldsOf(diagnostics, runningMs),
      ...(probeTimedOut ? { probeTimedOut: true } : {}),
    });
    deps.exit();
  };

  const check = (): void | Promise<void> => {
    if (exited || probing) return;
    const diagnostics = deps.diagnostics();
    const running = diagnostics?.running;
    if (!diagnostics || running?.startedAt == null) {
      warnedFor = null;
      warnedEmptyFor = null;
      tracking = null;
      return;
    }
    const key = running.startedAt;
    const runningMs = elapsedOf(key, running.runningMs ?? 0);
    if (runningMs >= warnMs && warnedFor !== key) {
      warnedFor = key;
      deps.log.warn(
        "built-in database turn running long: its queue is waiting behind it",
        fieldsOf(diagnostics, runningMs),
      );
    }
    const limit = running.longTurn ? longStuckMs : stuckMs;
    if (runningMs < limit) return;
    if (diagnostics.high.length + diagnostics.low.length > 0) {
      exitNow(diagnostics, runningMs);
      return;
    }
    if (warnedEmptyFor !== key) {
      warnedEmptyFor = key;
      deps.log.warn(
        "built-in database turn running long with no queued waiters: not exiting",
        fieldsOf(diagnostics, runningMs),
      );
    }
    if (!deps.probe) return;
    probing = true;
    return probeBlocked(deps.probe, probeMs).then((blocked) => {
      probing = false;
      if (!blocked || exited) return;
      const latest = deps.diagnostics();
      if (!latest?.running || latest.running.startedAt !== key) return;
      exitNow(latest, elapsedOf(key, latest.running.runningMs ?? 0), true);
    });
  };
  const timer = setInterval(() => void check(), deps.everyMs ?? envMs("PGLITE_WATCH_MS", PGLITE_WATCH_MS));
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
