import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { trimming } from "@/pages/ChannelPage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  trimming.afterMs = 10_000;
});

/** Sixty short messages: the latest page (30) cannot fill a 500px screen, the one older page can only with all 30. */
const shortHistory = () => {
  const base = seedState().messages[0];
  if (!base) throw new Error("seed has no message");
  const now = Date.now();
  return Array.from({ length: 60 }, (_, i) => ({
    ...base,
    id: `m-${i}`,
    body: `nota ${i}`,
    mentionedAgentIds: [],
    agentRunId: null,
    threadId: null,
    meta: undefined,
    createdAt: new Date(now - (60 - i) * 60_000).toISOString(),
  }));
};

const openShort = async (failOlder = false) => {
  const state = seedState({ messages: shortHistory() });
  const api = createFakeApi(state);
  const original = api.chat.messages;
  let olderCalls = 0;
  api.chat.messages = (async (...args: Parameters<typeof original>) => {
    const options = args[2] ?? {};
    if (options.before) {
      olderCalls += 1;
      if (failOlder) throw new Error("older page failed");
    }
    return original(...args);
  }) as typeof api.chat.messages;
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(6);
  const log = screen().getByRole("region", { name: "Mensagens" });
  Object.defineProperty(log, "clientHeight", { configurable: true, value: 500 });
  // The rows only take a tenth of a screen each: thirty leave it short, sixty scroll.
  Object.defineProperty(log, "scrollHeight", {
    configurable: true,
    get: () => document.querySelectorAll(".ac-msg").length * 10,
  });
  return { ...r, state, log, olderCalls: () => olderCalls };
};

describe("a first page shorter than the list", () => {
  test("reads the older page and mounts its rows", async () => {
    const { olderCalls } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(document.querySelector('[data-message-id="m-0"]')).not.toBeNull(), {
      timeout: 3000,
    });
  });

  test("a failed older read backs off: it does not ask again on every frame", async () => {
    const { olderCalls } = await openShort(true);
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(olderCalls()).toBe(1);
    // The retry is a second away, not a frame: after it, one more ask, then it backs off again.
    await waitFor(() => expect(olderCalls()).toBe(2), { timeout: 1600 });
  });

  test("trimming keeps the older pages the first screen needs: no ten-second reread loop", async () => {
    trimming.afterMs = 100;
    const { olderCalls } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(document.querySelector('[data-message-id="m-0"]')).not.toBeNull(), {
      timeout: 3000,
    });
    // The list scrolls now (sixty rows × 10px), so a scroll-only guard would let the trim clear them and ask again.
    await act(() => new Promise((r) => setTimeout(r, 500)));
    expect(olderCalls()).toBe(1);
    expect(document.querySelector('[data-message-id="m-0"]')).not.toBeNull();
  });

  test("a first screen that keeps failing gives up: three asks, then it says so and waits for the person", async () => {
    const { olderCalls } = await openShort(true);
    await waitFor(() => expect(olderCalls()).toBe(3), { timeout: 6000 });
    // It stopped asking on its own: no fourth ask a second later, nor two.
    await act(() => new Promise((r) => setTimeout(r, 2500)));
    expect(olderCalls()).toBe(3);
    const retry = screen().getByRole("button", { name: "Carregar mensagens anteriores" });
    await act(async () => {
      retry.click();
    });
    await waitFor(() => expect(olderCalls()).toBe(4), { timeout: 3000 });
  });

  /** The person scrolled up (the first screen's fill lets go) and came back down to the end. */
  const scrolledBackToEnd = (log: HTMLElement) => {
    fireEvent.wheel(log, { deltaY: -120 });
    log.scrollTop = 0;
    fireEvent.scroll(log);
    log.scrollTop = log.scrollHeight - log.clientHeight;
    fireEvent.scroll(log);
  };

  test("trimming drops the older pages once the person scrolled and the list scrolls", async () => {
    trimming.afterMs = 100;
    const { olderCalls, log } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(document.querySelector('[data-message-id="m-0"]')).not.toBeNull(), {
      timeout: 3000,
    });
    scrolledBackToEnd(log);
    // Sixty rows scroll, and the fill no longer protects them: the trim clears them, and only the short list that
    // leaves behind asks for them again (the scroll itself asks nothing: the older page was read whole).
    await waitFor(() => expect(olderCalls()).toBe(2), { timeout: 3000 });
  });

  test("trimming keeps the older pages while the list cannot scroll, even after the person scrolled", async () => {
    trimming.afterMs = 100;
    const { olderCalls, log } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(document.querySelector('[data-message-id="m-0"]')).not.toBeNull(), {
      timeout: 3000,
    });
    scrolledBackToEnd(log);
    // The person scrolled, so the fill's guard is gone; the list still cannot scroll, and clearing the pages would
    // only leave a short first screen that asks for them again.
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 100 });
    await act(() => new Promise((r) => setTimeout(r, 500)));
    expect(olderCalls()).toBe(1);
    expect(document.querySelector('[data-message-id="m-0"]')).not.toBeNull();
  });
});
