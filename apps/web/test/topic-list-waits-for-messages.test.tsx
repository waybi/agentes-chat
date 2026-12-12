import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Message } from "@agenteschat/client";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { STORAGE_KEYS } from "@/lib/storage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

const KEY = `${STORAGE_KEYS.conversationView}.${ENG_ID}`;

afterEach(() => {
  cleanup();
  localStorage.removeItem(KEY);
});

describe("话题列表让路", () => {
  test("消息行未画出前不请求话题列表，画出后恰好请求一次；任务标签不请求", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    // 扣住首页消息请求（照 conversation-speed.test.tsx 的可控 Promise 写法），
    // 这样能确定性地停在「消息行还没出现」这一刻观察话题列表有没有发请求。
    let release: (m: Message[]) => void = () => {};
    const realMessages = api.chat.messages;
    let first = true;
    api.chat.messages = (orgId, channelId, options) => {
      if (first && channelId === ENG_ID && !options?.threadId) {
        first = false;
        return new Promise((r) => {
          release = r;
        });
      }
      return realMessages(orgId, channelId, options);
    };
    // 假接口的列表调用不写入 state.calls（fakes/threads.ts 文件头「Lists are not logged」），自己包一层计数，不改假接口行为。
    const realList = api.threads.list;
    let listCalls = 0;
    api.threads.list = async (...args: Parameters<typeof realList>) => {
      listCalls += 1;
      return realList(...args);
    };
    // 本频道上次停在话题视图：useConversationView 首次渲染即读 localStorage，必须在 render 前写。
    localStorage.setItem(KEY, "topics");
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    // 先断言视图真的挂上：只断言「0 次」在视图没挂上时会假绿。
    await waitFor(() => expect(document.querySelector(".topic-workbench")).toBeTruthy(), { timeout: 3000 });
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(document.querySelectorAll("[data-message-id]").length).toBe(0);
    expect(listCalls).toBe(0);
    // 放行首页消息：消息行画出后，话题列表才恰好请求一次。
    await act(async () => release(await realMessages(ORG_ID, ENG_ID, { limit: 100 })));
    await waitFor(() => expect(document.querySelectorAll("[data-message-id]").length).toBeGreaterThan(0), {
      timeout: 3000,
    });
    await waitFor(() => expect(listCalls).toBe(1), { timeout: 3000 });
    // 任务标签不请求话题列表（ready && !missions）：切过去后次数不变。
    await act(async () => {
      fireEvent.click(screen().getByRole("radio", { name: "Missões" }));
    });
    await settle(4);
    expect(listCalls).toBe(1);
  });
});
