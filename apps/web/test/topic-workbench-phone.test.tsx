import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { domWindow, setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Message } from "@agenteschat/client";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { STORAGE_KEYS } from "@/lib/storage";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * The conversation's topics on the phone (prototype v2's one column, L753–758): the list, then the open topic in its
 * place, then the topic's drawer over both, each with its own way back — the topic's back to the list, the list's to
 * the messages, and Esc following the same steps. The tablet's list-or-detail verdict is `TopicWorkbench`'s own
 * (`topic-workbench-degrade.test.tsx`); this one is the page that stands the steps up.
 */

const KEY = `${STORAGE_KEYS.conversationView}.${ENG_ID}`;
const realMatchMedia = domWindow().matchMedia;

beforeEach(() => {
  const stub = ((query: string) => ({
    matches: query === "(max-width: 760px)",
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof realMatchMedia;
  domWindow().matchMedia = stub;
  (window as unknown as { matchMedia: typeof realMatchMedia }).matchMedia = stub;
});

afterEach(() => {
  cleanup();
  domWindow().matchMedia = realMatchMedia;
  localStorage.removeItem(KEY);
});

const workbench = () => document.querySelector(".topic-workbench");
const layout = () => workbench()?.getAttribute("data-list");

/** The conversation's topics, on a phone, with one topic in it. */
async function openTopics() {
  const state = seedState();
  const api = createFakeApi(state);
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const message: Message = {
    id: "wb-phone-1",
    channelId: ENG_ID,
    threadId: null,
    author: { type: "person", id: "u-joao" },
    body: "Topico do telefone",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: at(10),
  };
  state.messages.push(message);
  await state.openThread?.(ORG_ID, message.id, at(9));
  localStorage.setItem(KEY, "topics");
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await waitFor(() => expect(workbench()).toBeTruthy(), { timeout: 5000 });
  await settle(8);
  return state;
}

const openTopic = async () => {
  await waitFor(() => expect(document.querySelectorAll(".topic-row").length).toBeGreaterThan(0), { timeout: 5000 });
  const row = document.querySelector(".topic-row") as HTMLElement;
  expect(row.textContent).toContain("Topico do telefone");
  await act(async () => fireEvent.click(row));
  await waitFor(() => expect(layout()).toBe("hidden"), { timeout: 5000 });
  await settle(4);
};

describe("the phone's topics", () => {
  test("the list is the messages' next step, the topic takes its place, and each back button steps back", async () => {
    await openTopics();
    expect(layout()).toBe("shown");
    // The list alone holds the column: no open topic leaves no empty detail beside it (the page passes `false`).
    expect(document.querySelector(".topic-workbench__detail")).toBeNull();
    // The way back to the conversation's messages, beside the list.
    expect(screen().getByRole("button", { name: "Voltar às mensagens" })).toBeTruthy();

    await openTopic();
    // The topic stands in the list's place, with its own way back to it.
    expect(document.querySelector(".topic-workbench__detail")).not.toBeNull();
    expect(screen().queryByRole("button", { name: "Voltar às mensagens" })).toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Voltar às threads" })));
    await waitFor(() => expect(layout()).toBe("shown"), { timeout: 5000 });

    // The second step back leaves the topics for the messages, where the conversation's rows are.
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "Voltar às mensagens" })));
    await waitFor(() => expect(workbench()).toBeNull(), { timeout: 5000 });
  });

  test("Esc follows the same steps: the topic first, then the list, then the messages", async () => {
    await openTopics();
    await openTopic();
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    await waitFor(() => expect(layout()).toBe("shown"), { timeout: 5000 });
    expect(document.querySelector(".topic-row")?.textContent).toContain("Topico do telefone");
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    await waitFor(() => expect(workbench()).toBeNull(), { timeout: 5000 });
  });

  test("the switcher stays on the phone's list: the messages are one press away", async () => {
    await openTopics();
    // The header's conversation view switcher is not hidden at this width.
    const topics = screen().getByRole("tab", { name: /^Threads/ });
    expect(topics.getAttribute("aria-selected")).toBe("true");
    await act(async () =>
      fireEvent.mouseDown(screen().getByRole("tab", { name: "Mensagens" }), { button: 0 }),
    );
    await waitFor(() => expect(workbench()).toBeNull(), { timeout: 5000 });
  });
});
