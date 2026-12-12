import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { ApiError, keys, type ThreadInfo, type ThreadPage, useMarkChannelThreadsRead } from "@agenteschat/client";
import type { InfiniteData } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { AppProviders } from "@/app/providers";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { makeServices } from "./render";

afterEach(cleanup);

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
    expect(m.qc.getQueryState(m.list)?.isInvalidated).toBe(true);
    expect(m.qc.getQueryState(m.inChannel)?.isInvalidated).toBe(true);
    expect(m.qc.getQueryState(keys.threadInfo(ORG_ID, THREAD_ID))?.isInvalidated).toBe(false);
  });
});
