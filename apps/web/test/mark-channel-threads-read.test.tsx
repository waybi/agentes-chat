import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import {
  ApiError,
  keys,
  type Message,
  type ThreadInfo,
  type ThreadPage,
  useMarkChannelThreadsRead,
} from "@agenteschat/client";
import type { InfiniteData } from "@tanstack/react-query";
import { act, cleanup, fireEvent, renderHook, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppProviders } from "@/app/providers";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { createFakeApi, ENG_ID, GENERAL_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { makeServices, renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const THREAD_ID = "0198f000-0000-7000-8000-000000000001";
const OTHER_ID = "0198f000-0000-7000-8000-000000000002";
const UNTOUCHED_ID = "0198f000-0000-7000-8000-000000000003";

/** A row of a thread list: the two fields this hook reads of one. */
const row = (id: string, unread: number) => ({ id, unread }) as ThreadInfo;

/**
 * The hook over the fake API, with a conversation's topics cached the way its pane holds them (the Threads list, the
 * channel's own list and one topic's record). `fail` says which mark ends in an error.
 */
function marking(fail: (threadId: string) => Error | null = () => null) {
  const state = seedState();
  const api = createFakeApi(state);
  const services = makeServices({
    ...api,
    reads: {
      ...api.reads,
      markThreadRead: async (orgId, threadId) => {
        state.calls.push({ method: "reads.markThreadRead", args: [orgId, threadId] });
        const error = fail(threadId);
        if (error) throw error;
      },
    },
  } as typeof api);
  const qc = services.queryClient;
  const list = keys.threadList(ORG_ID, { tab: "all", channelId: ENG_ID });
  const inChannel = keys.channelThreads(ORG_ID, ENG_ID, "all");
  const rows = [row(THREAD_ID, 2), row(OTHER_ID, 1), row(UNTOUCHED_ID, 3)];
  qc.setQueryData<InfiniteData<ThreadPage>>(list, {
    pages: [{ threads: rows, nextCursor: null }],
    pageParams: [""],
  });
  qc.setQueryData<ThreadPage>(inChannel, { threads: rows, nextCursor: null });
  qc.setQueryData<ThreadInfo>(keys.threadInfo(ORG_ID, THREAD_ID), row(THREAD_ID, 2));
  const hook = renderHook(() => useMarkChannelThreadsRead(ORG_ID), {
    wrapper: ({ children }: { children: ReactNode }) => <AppProviders services={services}>{children}</AppProviders>,
  });
  const unreadOf = (threads: ThreadInfo[]) => Object.fromEntries(threads.map((t) => [t.id, t.unread]));
  return {
    hook,
    qc,
    list,
    inChannel,
    state,
    marked: () => state.calls.filter((c) => c.method === "reads.markThreadRead").map((c) => c.args[1]),
    inList: () => unreadOf(qc.getQueryData<InfiniteData<ThreadPage>>(list)?.pages[0]?.threads ?? []),
    inChannelList: () => unreadOf(qc.getQueryData<ThreadPage>(inChannel)?.threads ?? []),
    own: (threadId: string) => qc.getQueryData<ThreadInfo>(keys.threadInfo(ORG_ID, threadId))?.unread,
  };
}

describe('a conversation\'s "mark all as read"', () => {
  test("marks the topics it was given, and no other", async () => {
    const m = marking();
    act(() => m.hook.result.current.mutate([THREAD_ID, OTHER_ID]));
    await waitFor(() => expect(m.hook.result.current.isSuccess).toBe(true));
    expect(m.marked()).toEqual([THREAD_ID, OTHER_ID]);
    // The org-wide mark would read every thread of the workspace: a conversation must never send it.
    expect(m.state.calls.some((c) => c.method === "reads.markAllThreadsRead")).toBe(false);
    const read = { [THREAD_ID]: 0, [OTHER_ID]: 0, [UNTOUCHED_ID]: 3 };
    expect(m.inList()).toEqual(read);
    expect(m.inChannelList()).toEqual(read);
    expect(m.own(THREAD_ID)).toBe(0);
  });

  test("reads the lists again when one of its marks fails", async () => {
    const m = marking((threadId) => (threadId === OTHER_ID ? new ApiError(503, "unavailable", "Down") : null));
    act(() => m.hook.result.current.mutate([THREAD_ID, OTHER_ID]));
    await waitFor(() => expect(m.hook.result.current.isError).toBe(true));
    // The rows were cleared ahead of the answer: the lists read again for the truth, the topic's own record does not.
    // The burst throttle reads the lists again after THREAD_READ_REFRESH_MS.
    await waitFor(() => expect(m.qc.getQueryState(m.list)?.isInvalidated).toBe(true));
    await waitFor(() => expect(m.qc.getQueryState(m.inChannel)?.isInvalidated).toBe(true));
    expect(m.qc.getQueryState(keys.threadInfo(ORG_ID, THREAD_ID))?.isInvalidated).toBe(false);
  });
});

describe("the workbench's mark-all button", () => {
  test("marks only this conversation's unread topics, each once, and never the org-wide mark", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const at = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
    const ENG_A = "wb-eng-a";
    const ENG_B = "wb-eng-b";
    const GEN_A = "wb-geral-a";
    const root = (id: string, channelId: string, body: string, min: number) =>
      ({
        id,
        channelId,
        threadId: null,
        author: { type: "person", id: "u-joao" },
        body,
        mentionedAgentIds: [],
        agentRunId: null,
        createdAt: at(min),
      }) as Message;
    state.messages.push(
      root(ENG_A, ENG_ID, "Topico eng um", 50),
      root(ENG_B, ENG_ID, "Topico eng dois", 40),
      root(GEN_A, GENERAL_ID, "Topico geral", 30),
    );
    await state.openThread?.(ORG_ID, ENG_A, at(49));
    await state.openThread?.(ORG_ID, ENG_B, at(39));
    await state.openThread?.(ORG_ID, GEN_A, at(29));
    // The fake's rows carry no unread of their own (the server joins it): this table is that join, and the mark below
    // really clears it, as the server's does — otherwise the settled re-read would paint the badges back.
    const unread = new Map<string, number>([
      [ENG_A, 2],
      [ENG_B, 1],
      [GEN_A, 1],
    ]);
    const list = api.threads.list.bind(api.threads);
    api.threads.list = async (...args: Parameters<typeof list>) => {
      const r = await list(...args);
      return { ...r, threads: r.threads.map((t) => (unread.has(t.id) ? { ...t, unread: unread.get(t.id) } : t)) };
    };
    const marked: string[] = [];
    const reads = api.reads;
    if (reads)
      reads.markThreadRead = async (orgId, threadId) => {
        marked.push(threadId);
        state.calls.push({ method: "reads.markThreadRead", args: [orgId, threadId] });
        unread.set(threadId, 0);
      };
    // This browser last showed this conversation's topics: it opens on them, with no topic open by itself, so the
    // list's rows are all this test has to mark.
    storage.set(`${STORAGE_KEYS.conversationView}.${ENG_ID}`, "topics");
    const realMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as unknown as typeof realMatchMedia;
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);

    const topics = screen().getByRole("region", { name: "Threads desta conversa" });
    // The row is the article the prototype's trow draws: its title is the button inside it, its count its end.
    const rowOf = (title: string) => topics.querySelector(`.topic-row[aria-label="${title}"]`);
    const badgeOf = (title: string) => rowOf(title)?.querySelector(".sidebar__unread--quiet")?.textContent ?? null;
    expect(badgeOf("Topico eng um")).toBe("2");
    expect(badgeOf("Topico eng dois")).toBe("1");

    await act(async () => {
      fireEvent.click(within(topics).getByRole("button", { name: "Marcar tudo como lido" }));
    });
    await settle(8);

    expect(marked).toHaveLength(2);
    expect(new Set(marked)).toEqual(new Set([ENG_A, ENG_B]));
    // The org-wide mark would read every thread of the workspace: a conversation must never send it.
    expect(state.calls.some((c) => c.method === "reads.markAllThreadsRead")).toBe(false);
    expect(badgeOf("Topico eng um")).toBeNull();
    expect(badgeOf("Topico eng dois")).toBeNull();
    // The bar's button is always there (prototype v2): with nothing unread it stays, disabled.
    const markAll = within(topics).getByRole("button", { name: "Marcar tudo como lido" }) as HTMLButtonElement;
    expect(markAll.disabled).toBe(true);
    // The other conversation's unread topic was never marked and still reads as unread.
    expect(unread.get(GEN_A)).toBe(1);
    const general = await api.threads.list(ORG_ID, { channelId: GENERAL_ID });
    expect(general.threads.find((t) => t.id === GEN_A)?.unread).toBe(1);
    window.matchMedia = realMatchMedia;
  });
});
