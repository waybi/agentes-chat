import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { keys } from "@agenteschat/client";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { JUMP_TO_MESSAGE } from "@/components/NotificationOpen";
import { olderPagesMayGo, trimming } from "@/pages/ChannelPage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  trimming.afterMs = 10_000;
  restoreListSize?.();
  restoreListSize = null;
});

/**
 * Counts, never nodes: a failing `expect` on a node prints the whole list, and printing a list that keeps drawing
 * never comes back. These two answer the same questions without ever handing a node to the matcher.
 */
const rowsOf = (id: string) => document.querySelectorAll(`[data-message-id="${id}"]`).length;
const pills = () => document.querySelectorAll(".channel__older").length;

/**
 * The list's size from its first frame, for the tests that need the fill to stop asking on its own: the fill reads
 * the size before the list is on screen, and a list it cannot measure asks until the history ends.
 */
let restoreListSize: (() => void) | null = null;
/** Latest page (MESSAGES_PAGE = 100) rows at 10px fill 1000px: 1100px leaves it short, one older page makes 1300+. */
const LIST_HEIGHT = 1100;
const listSizeFromTheStart = () => {
  if (restoreListSize) return;
  const real = {
    clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
    scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
  };
  const isList = (el: HTMLElement) => el.classList.contains("channel__messages");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isList(this) ? LIST_HEIGHT : (real.clientHeight?.get?.call(this) ?? 0);
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isList(this)
        ? document.querySelectorAll(".ac-msg").length * 10
        : (real.scrollHeight?.get?.call(this) ?? 0);
    },
  });
  restoreListSize = () => {
    if (real.clientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", real.clientHeight);
    if (real.scrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", real.scrollHeight);
  };
};

/** 130 short messages: the latest page (100) cannot fill an 1100px screen, the 30 older ones make it scroll. */
const shortHistory = () => {
  const base = seedState().messages[0];
  if (!base) throw new Error("seed has no message");
  const now = Date.now();
  return Array.from({ length: 130 }, (_, i) => ({
    ...base,
    id: `m-${i}`,
    body: `nota ${i}`,
    mentionedAgentIds: [],
    agentRunId: null,
    threadId: null,
    meta: undefined,
    createdAt: new Date(now - (130 - i) * 60_000).toISOString(),
  }));
};

/** 190 short messages: after the latest page (100) and one older page (50) there is still history to read. */
const longHistory = () => {
  const base = seedState().messages[0];
  if (!base) throw new Error("seed has no message");
  const now = Date.now();
  return Array.from({ length: 190 }, (_, i) => ({
    ...base,
    id: `m-${i}`,
    body: `nota ${i}`,
    mentionedAgentIds: [],
    agentRunId: null,
    threadId: null,
    meta: undefined,
    createdAt: new Date(now - (190 - i) * 60_000).toISOString(),
  }));
};

const openWith = async (history: ReturnType<typeof shortHistory>, failOlder = false) => {
  const state = seedState({ messages: history });
  const api = createFakeApi(state);
  const original = api.chat.messages;
  let olderCalls = 0;
  let failing = failOlder;
  api.chat.messages = (async (...args: Parameters<typeof original>) => {
    const options = args[2] ?? {};
    if (options.before) {
      olderCalls += 1;
      if (failing) throw new Error("older page failed");
    }
    return original(...args);
  }) as typeof api.chat.messages;
  // From the first frame the list has a readable height: the first screen's fill runs as it does in the browser.
  listSizeFromTheStart();
  const r = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(6);
  const log = screen().getByRole("region", { name: "Mensagens" });
  Object.defineProperty(log, "clientHeight", { configurable: true, value: LIST_HEIGHT });
  // The rows only take a tenth of a screen each: the latest 100 leave it short, with the older page it scrolls.
  Object.defineProperty(log, "scrollHeight", {
    configurable: true,
    get: () => document.querySelectorAll(".ac-msg").length * 10,
  });
  return {
    ...r,
    state,
    log,
    olderCalls: () => olderCalls,
    failOlderFrom: (on: boolean) => {
      failing = on;
    },
  };
};

const openShort = (failOlder = false) => openWith(shortHistory(), failOlder);
const openLong = (failOlder = false) => openWith(longHistory(), failOlder);

/** The person scrolled up (the first screen's fill lets go) and came back down to the end. */
const scrolledBackToEnd = (log: HTMLElement) => {
  fireEvent.wheel(log, { deltaY: -120 });
  log.scrollTop = 0;
  fireEvent.scroll(log);
  log.scrollTop = log.scrollHeight - log.clientHeight;
  fireEvent.scroll(log);
};

describe("whether a trim may clear the older pages", () => {
  test("with no list on screen there is nothing to protect", () => {
    expect(olderPagesMayGo(false, null)).toBe(true);
    expect(olderPagesMayGo(true, null)).toBe(false);
  });

  test("the fill's own asking and a list that cannot scroll keep them", () => {
    expect(olderPagesMayGo(true, { scrollHeight: 600, clientHeight: 500 })).toBe(false);
    expect(olderPagesMayGo(false, { scrollHeight: 500, clientHeight: 500 })).toBe(false);
    expect(olderPagesMayGo(false, { scrollHeight: 600, clientHeight: 500 })).toBe(true);
  });
});

describe("a first page shorter than the list", () => {
  test("reads the older page and mounts its rows", async () => {
    const { olderCalls } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(rowsOf("m-0")).toBeGreaterThan(0), {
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
    await waitFor(() => expect(rowsOf("m-0")).toBeGreaterThan(0), {
      timeout: 3000,
    });
    // The list scrolls now (130 rows × 10px > 1100px), so a scroll-only guard would let the trim clear them and ask again.
    await act(() => new Promise((r) => setTimeout(r, 500)));
    expect(olderCalls()).toBe(1);
    expect(rowsOf("m-0")).toBeGreaterThan(0);
  });

  test("a first screen that keeps failing gives up: three asks, then it says so and waits for the person", async () => {
    const { olderCalls } = await openShort(true);
    await waitFor(() => expect(olderCalls()).toBe(3), { timeout: 6000 });
    // It stopped asking on its own: no fourth ask a second later, nor two.
    await act(() => new Promise((r) => setTimeout(r, 2500)));
    expect(olderCalls()).toBe(3);
    const retry = screen().getByRole("button", { name: "Tentar de novo" });
    await act(async () => {
      retry.click();
    });
    await waitFor(() => expect(olderCalls()).toBe(4), { timeout: 3000 });
  });

  test("a list read that comes back gives the first screen another few tries", async () => {
    const { olderCalls, services } = await openShort(true);
    await waitFor(() => expect(olderCalls()).toBe(3), { timeout: 6000 });
    expect(screen().getByRole("button", { name: "Tentar de novo" })).toBeTruthy();
    // The connection came back: the list reads again, and nothing else would have started the asking.
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey: keys.messages(ORG_ID, ENG_ID) });
    });
    await waitFor(() => expect(olderCalls()).toBeGreaterThan(3), { timeout: 3000 });
  });

  test("trimming drops the older pages once the person scrolled and the list scrolls", async () => {
    trimming.afterMs = 100;
    const { olderCalls, log } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(rowsOf("m-0")).toBeGreaterThan(0), {
      timeout: 3000,
    });
    scrolledBackToEnd(log);
    // 130 rows scroll, and the fill no longer protects them: the trim clears them, and only the short 100-row list that
    // leaves behind asks for them again (the scroll itself asks nothing: the older page was read whole).
    await waitFor(() => expect(olderCalls()).toBe(2), { timeout: 3000 });
  });

  test("trimming keeps the older pages while the list cannot scroll, even after the person scrolled", async () => {
    trimming.afterMs = 100;
    const { olderCalls, log } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(rowsOf("m-0")).toBeGreaterThan(0), {
      timeout: 3000,
    });
    scrolledBackToEnd(log);
    // The person scrolled, so the fill's guard is gone; the list still cannot scroll, and clearing the pages would
    // only leave a short first screen that asks for them again.
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 100 });
    await act(() => new Promise((r) => setTimeout(r, 500)));
    expect(olderCalls()).toBe(1);
    expect(rowsOf("m-0")).toBeGreaterThan(0);
  });

  test("a jump away from the end lets the trim drop the pages the fill asked for", async () => {
    trimming.afterMs = 100;
    const { olderCalls, log } = await openShort();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(rowsOf("m-0")).toBeGreaterThan(0), {
      timeout: 3000,
    });
    // From here the rows are tall: the list scrolls a long way, and reaching its end asks for nothing.
    Object.defineProperty(log, "scrollHeight", {
      configurable: true,
      get: () => document.querySelectorAll(".ac-msg").length * 40,
    });
    await act(async () => {
      fireEvent.wheel(log, { deltaY: 120 });
      log.scrollTop = 0;
      fireEvent.scroll(log);
    });
    // A notification's jump to a message on screen: the person left the end, and the fill's guard goes with them.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(JUMP_TO_MESSAGE, { detail: "m-40" }));
    });
    // Back at the end by scrolling down: no scroll up, so `letGo` is not what drops the guard.
    await act(async () => {
      fireEvent.wheel(log, { deltaY: 120 });
      log.scrollTop = log.scrollHeight - log.clientHeight;
      fireEvent.scroll(log);
    });
    // The pages the fill asked for are gone; nothing asked for them again (the list still scrolls). Waited out
    // plainly: `waitFor` watches the list for changes, and this state keeps drawing it.
    await act(() => new Promise((r) => setTimeout(r, 800)));
    expect(rowsOf("m-0")).toBe(0);
    expect(olderCalls()).toBe(1);
  });
});

describe("a person reading further up", () => {
  test("two asks in one frame read one page", async () => {
    listSizeFromTheStart();
    const { olderCalls, log } = await openLong();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    // Everything the fill loaded is mounted by now: two scroll events in one frame both see `olderState` as the
    // first one left it, and both would ask.
    await act(async () => {
      fireEvent.wheel(log, { deltaY: -120 });
      log.scrollTop = 0;
      fireEvent.scroll(log);
      fireEvent.scroll(log);
    });
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(olderCalls()).toBe(2);
  });

  test("a person whose reads keep failing is not shown the give-up pill", async () => {
    listSizeFromTheStart();
    const { olderCalls, log, failOlderFrom } = await openLong();
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    failOlderFrom(true);
    // Five asks by scrolling, each in its own frame: more than the three the first screen gives itself, and the
    // person asks again by scrolling, so nothing gives up on them.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        fireEvent.wheel(log, { deltaY: -120 });
        fireEvent.scroll(log);
      });
      await act(() => new Promise((r) => setTimeout(r, 80)));
      expect(pills()).toBe(0);
    }
    expect(olderCalls()).toBe(6);
  });

  test("a person's failed asks do not count toward giving up: the first screen still gives itself its three", async () => {
    // What an earlier test left about this conversation (where it was last read) would open it away from its end,
    // and a conversation that opens away from its end never fills its first screen.
    localStorage.clear();
    listSizeFromTheStart();
    const { olderCalls, log } = await openShort(true);
    // Everything the latest page holds is mounted, so a scroll asks for the older page.
    await waitFor(() => expect(document.querySelectorAll(".ac-msg").length).toBeGreaterThanOrEqual(30), {
      timeout: 3000,
    });
    await waitFor(() => expect(olderCalls()).toBe(1), { timeout: 3000 });
    // While the first screen waits its second, the person scrolls up twice: both asks fail too. Three failures so
    // far, and it has not given up: only the first screen's own asking counts toward the three.
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        fireEvent.wheel(log, { deltaY: -120 });
        fireEvent.scroll(log);
      });
      await act(() => new Promise((r) => setTimeout(r, 60)));
    }
    expect(olderCalls()).toBe(3);
    expect(pills()).toBe(0);
    // And it gives up after its own three.
    await waitFor(() => expect(pills()).toBe(1), { timeout: 8000 });
    expect(olderCalls()).toBe(5);
  });

  test("Ajustar trecho: the range's own paging gives up after three tries and stops", async () => {
    listSizeFromTheStart();
    const state = seedState({ messages: longHistory() });
    const api = createFakeApi(state);
    const thread = await api.threads.create(ORG_ID, {
      channelId: ENG_ID,
      title: "Trecho antigo",
      firstMessageId: "m-0",
      lastMessageId: "m-5",
    });
    const original = api.chat.messages;
    let olderCalls = 0;
    const askedAt: number[] = [];
    api.chat.messages = (async (...args: Parameters<typeof original>) => {
      const options = args[2] ?? {};
      if (options.before) {
        olderCalls += 1;
        askedAt.push(Date.now());
        throw new Error("older page failed");
      }
      return original(...args);
    }) as typeof api.chat.messages;
    // `m=` opens the conversation at a message, not at its end: the first screen's fill has nothing to do here (it
    // only fills a list that opened at its end and shows no scrollbar), so every ask below is the range's own — and
    // its own backoff is what asks again, a second apart.
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?adjust=${thread.id}&m=m-100`, { api });
    await settle(6);
    // The pill that waits for the person, not the one that says a page is on its way.
    const gaveUp = () => document.querySelectorAll(".channel__older button").length;
    await waitFor(() => expect(gaveUp()).toBe(1), { timeout: 8000 });
    expect(olderCalls).toBe(3);
    // It waited its turn between the asks (a second apart), instead of asking as fast as the network answers.
    expect((askedAt.at(-1) ?? 0) - (askedAt[0] ?? 0)).toBeGreaterThan(500);
    // It gave up: only the pill's button asks again.
    await act(() => new Promise((r) => setTimeout(r, 2500)));
    expect(olderCalls).toBe(3);
  });

  test("the cursor's premise: a page read around a message stays out of the list's key (ADR 0279)", async () => {
    listSizeFromTheStart();
    const { services } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?m=m-10`, {
      api: createFakeApi(seedState({ messages: longHistory() })),
    });
    await settle(6);
    // A confirmation's cursor stands for the list that holds the newest message being the newest page, whole. The
    // page around `m-10` goes to `older` (and under the older-pages key), never here: a list that held the newest
    // message without being the latest page would make a confirmation skip the read it still needs.
    const list = services.queryClient.getQueryData<{ id: string }[]>(keys.messages(ORG_ID, ENG_ID));
    expect(list).toHaveLength(100);
    expect(list?.at(-1)?.id).toBe("m-189");
    expect(list?.some((m) => m.id === "m-10")).toBe(false);
    // And it was read: the page around the message is on screen.
    expect(rowsOf("m-10")).toBe(1);
  });

  test("the cursor's premise: an older page read on scroll-up stays out of the list's key (ADR 0279)", async () => {
    listSizeFromTheStart();
    const { services } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, {
      api: createFakeApi(seedState({ messages: longHistory() })),
    });
    // The first screen cannot scroll, so the fill reads older pages until it can.
    await waitFor(
      () =>
        expect(
          services.queryClient.getQueryData<{ pages: unknown[] }>(keys.olderPages(ORG_ID, ENG_ID))?.pages.length,
        ).toBeGreaterThan(0),
      { timeout: 8000 },
    );
    // The list the cursor's hit stands for is still the newest page: what the fill read went beside it.
    const list = services.queryClient.getQueryData<{ id: string }[]>(keys.messages(ORG_ID, ENG_ID));
    expect(list).toHaveLength(100);
    expect(list?.at(-1)?.id).toBe("m-189");
  });
});
