import type { PgliteQueueDiagnostics } from "@agenteschat/db";
import type { Logger } from "./logger";

/** How often the built-in database's watchdog looks at its queue. */
export const PGLITE_WATCH_MS = 5_000;
/** A turn running this long is reported with its queue, while nothing has exited yet. */
export const PGLITE_WARN_MS = 45_000;
/** A turn running this long has not ended: its queue is wedged behind it, `select 1` included. */
export const PGLITE_STUCK_MS = 90_000;

/** The snapshot as log fields: the turn holding the queue first, then who waits behind it. */
function fieldsOf(diagnostics: PgliteQueueDiagnostics, runningMs: number) {
  const { running, high, low } = diagnostics;
  const waiting = [...high, ...low].map((turn) => ({
    kind: turn.kind,
    lane: turn.lane,
    label: turn.label,
    waitedMs: turn.waitedMs,
    stack: turn.stack,
  }));
  return {
    turnKind: running?.kind ?? null,
    turnLane: running?.lane ?? null,
    turnLabel: running?.label ?? null,
    turnStartedAt: running?.startedAt != null ? new Date(running.startedAt).toISOString() : null,
    turnRunningMs: Math.round(runningMs),
    turnStack: running?.stack ?? null,
    waitingHigh: high.length,
    waitingLow: low.length,
    waiting,
  };
}

/**
 * Ends the process once the built-in database's one queue is wedged behind a turn that will not end: every
 * query queues behind it, a health check's `select 1` included, and no fresh connection can be asked instead
 * (there is only the one connection, and it is the queue). A turn can wedge this way when its transaction
 * waits for work outside itself, or its statement never returns. The diagnostics name the turn (its SQL or
 * transaction, its lane, where it was asked) and the queue behind it, so the next sighting is a place to fix,
 * not a silence. A fresh process recovers what the stuck turn held (runs resume from their checkpoint), and
 * the supervisor (`KeepAlive`) starts it. A turn merely running long — a big delete, a migration — is left
 * alone until `stuckMs`, warned about at `warnMs`.
 */
export function watchPglite(deps: {
  diagnostics: () => PgliteQueueDiagnostics | null;
  log: Pick<Logger, "warn" | "error">;
  exit: () => void;
  everyMs?: number;
  warnMs?: number;
  stuckMs?: number;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const warnMs = deps.warnMs ?? PGLITE_WARN_MS;
  const stuckMs = deps.stuckMs ?? PGLITE_STUCK_MS;
  let warnedFor: number | null = null;
  let exited = false;
  const check = () => {
    if (exited) return;
    const diagnostics = deps.diagnostics();
    const running = diagnostics?.running;
    if (!diagnostics || running?.startedAt == null) {
      warnedFor = null;
      return;
    }
    const runningMs = now() - running.startedAt;
    if (runningMs >= warnMs && warnedFor !== running.startedAt) {
      warnedFor = running.startedAt;
      deps.log.warn(
        "built-in database turn running long: its queue is waiting behind it",
        fieldsOf(diagnostics, runningMs),
      );
    }
    if (runningMs < stuckMs) return;
    exited = true;
    deps.log.error(
      "built-in database turn stuck: exiting for a fresh process, which the supervisor will restart",
      fieldsOf(diagnostics, runningMs),
    );
    deps.exit();
  };
  const timer = setInterval(check, deps.everyMs ?? PGLITE_WATCH_MS);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
