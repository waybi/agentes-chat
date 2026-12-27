import { ApiError, NetworkError } from "../api/http";

/** Tries of a read an overloaded server turned away (503 `server_busy`), each after the wait it asked for. */
export const BUSY_RETRIES = 6;
/**
 * Tries of a read that got no answer, or a proxy's 502, 503 or 504: with `busyRetryDelay`'s doubling, about two
 * minutes, as long as a restart of the server (a deploy) takes. Meanwhile the page keeps what it shows.
 */
export const RESTART_RETRIES = 8;

/** The server turned the read away because it is overloaded: it says itself when to come back. */
export const serverBusy = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 503 && error.code === "server_busy";

// Only a proxy's own answer (no code of ours): our routes' 502 and 503 (a provider down, storage) say so at once.
const restarting = (error: unknown) =>
  error instanceof NetworkError ||
  (error instanceof ApiError && [502, 503, 504].includes(error.status) && error.code === `http_${error.status}`);

/**
 * A query's `retry`: a read the server was too busy for is tried again up to `BUSY_RETRIES` times, one the server
 * didn't answer (restarting) up to `RESTART_RETRIES`, anything else as `otherwise` says. With `busyRetryDelay`, the
 * web and phone apps come back when the server said, not all at once.
 */
export const retryBusy =
  (otherwise: (failureCount: number, error: unknown) => boolean) => (failureCount: number, error: unknown) =>
    serverBusy(error)
      ? failureCount < BUSY_RETRIES
      : restarting(error)
        ? failureCount < RESTART_RETRIES
        : otherwise(failureCount, error);

/** A query's `retryDelay`: the server's `Retry-After` when it gave one, else React Query's own doubling. */
export const busyRetryDelay = (failureCount: number, error: unknown) =>
  serverBusy(error) && error.retryAfterMs ? error.retryAfterMs : Math.min(1000 * 2 ** failureCount, 30_000);

/**
 * A conversation opening is a read the person is waiting on with a blank screen: one more try, not six. Six tries of a
 * server that asked for 5–15 s each is a minute of nothing happening, which reads as a click that did not work; failing
 * in a couple of seconds shows the error, and its button, instead.
 */
export const retryOpening = (failureCount: number, error: unknown) => {
  if (serverBusy(error)) return failureCount < 1;
  if (restarting(error)) return failureCount < 2;
  return !(error instanceof ApiError && error.status < 500) && failureCount < 2;
};

/** `retryOpening`'s wait: short, whatever the busy server asked for (its `Retry-After` is for the background). */
export const openingRetryDelay = (failureCount: number, error: unknown) =>
  serverBusy(error) ? Math.min(error.retryAfterMs ?? 800, 1500) : Math.min(1000 * 2 ** failureCount, 4000);
