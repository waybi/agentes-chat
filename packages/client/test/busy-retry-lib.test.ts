import { expect, test } from "bun:test";
import { ApiError, createRequester, NetworkError } from "../src/api/http";
import {
  BUSY_RETRIES,
  busyRetryDelay,
  openingRetryDelay,
  RESTART_RETRIES,
  retryBusy,
  retryOpening,
} from "../src/lib/busy-retry";

const busy = new ApiError(503, "server_busy", "busy", undefined, 7_000);

test("a read the server was too busy for is tried again after the wait it asked for, the rest as before", () => {
  const retry = retryBusy((count) => count < 1);
  expect(retry(BUSY_RETRIES - 1, busy)).toBe(true);
  expect(retry(BUSY_RETRIES, busy)).toBe(false);
  expect(retry(0, new ApiError(500, "internal_error", "x"))).toBe(true);
  expect(retry(1, new ApiError(500, "internal_error", "x"))).toBe(false);
  expect(busyRetryDelay(0, busy)).toBe(7_000);
  expect(busyRetryDelay(2, new ApiError(503, "http_503", "proxy"))).toBe(4_000);
  expect(busyRetryDelay(9, new Error("x"))).toBe(30_000);
});

test("a read the server didn't answer (restarting) is tried again for about two minutes, so the page shows no error", () => {
  const retry = retryBusy((count) => count < 1);
  for (const error of [new NetworkError(new Error("cut")), new ApiError(502, "http_502", "proxy")]) {
    expect(retry(RESTART_RETRIES - 1, error)).toBe(true);
    expect(retry(RESTART_RETRIES, error)).toBe(false);
  }
  const waited = Array.from({ length: RESTART_RETRIES }, (_, i) => busyRetryDelay(i, new NetworkError("cut")));
  expect(waited.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(120_000);
  expect(retry(1, new ApiError(500, "internal_error", "x"))).toBe(false);
  // Our own route's 502 or 503 is its answer, not a restart: shown at once.
  expect(retry(1, new ApiError(502, "gifs.unavailable", "x"))).toBe(false);
  expect(retry(1, new ApiError(503, "storage.unavailable", "x"))).toBe(false);
});

test("a busy server's Retry-After reaches the ApiError", async () => {
  const fetch = (async () =>
    Response.json(
      { error: { code: "server_busy", message: "busy" } },
      { status: 503, headers: { "retry-after": "9" } },
    )) as unknown as typeof globalThis.fetch;
  const error = await createRequester({ fetch })("/a").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).retryAfterMs).toBe(9_000);
});

test("a conversation opening tries once for a busy server and twice for a restart, never a minute of blank screen", () => {
  const busy = new ApiError(503, "server_busy", "busy", undefined, 7_000);
  expect(retryOpening(0, busy)).toBe(true);
  expect(retryOpening(1, busy)).toBe(false);
  const restart = new NetworkError(new Error("cut"));
  expect(retryOpening(0, restart)).toBe(true);
  expect(retryOpening(1, restart)).toBe(true);
  expect(retryOpening(2, restart)).toBe(false);
  // Anything the route answered for itself is shown at once.
  expect(retryOpening(0, new ApiError(404, "not_found", "x"))).toBe(false);
  // The opening's wait is short, whatever the busy server asked for.
  expect(openingRetryDelay(0, busy)).toBe(1_500);
  expect(openingRetryDelay(0, new ApiError(503, "server_busy", "busy"))).toBe(800);
  expect(openingRetryDelay(2, restart)).toBe(4_000);
});
