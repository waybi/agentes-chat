import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { domWindow, setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Message } from "@agenteschat/client";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { STORAGE_KEYS } from "@/lib/storage";
import { ThreadPage } from "@/pages/ThreadPage";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";
import { renderApp, renderPage, screen, settle } from "./render";

/*
 * A DM's two views (prototype v2's `.vswitch`): the same "messages | topics N" switch a channel's header has, its
 * topics workbench, the messages column kept mounted out of sight, the conversation's own buttons and details gone
 * while the topics show, and "see in DM" bringing the message back. A channel's own header keeps the switch (its
 * tests are the other topic-workbench files); a thread's page and a panel have none.
 */

let wide = true;
const realMatchMedia = domWindow().matchMedia;
/** A desktop window by default: only the at-least-1200 query matches (a test may narrow it before rendering). */
const matchMediaStub = ((query: string) => ({
  matches: query === "(min-width: 1200px)" ? wide : false,
  media: query,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent: () => false,
})) as unknown as typeof realMatchMedia;

beforeAll(() => {
  domWindow().matchMedia = matchMediaStub;
  (window as unknown as { matchMedia: typeof realMatchMedia }).matchMedia = matchMediaStub;
});

afterAll(() => {
  domWindow().matchMedia = realMatchMedia;
});

beforeEach(() => {
  wide = true;
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const click = async (el: Element, rounds = 6) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};

/** Radix's tabs pick their tab on the press. */
const pickTab = async (tab: HTMLElement, rounds = 8) => {
  await act(async () => fireEvent.mouseDown(tab, { button: 0 }));
  await settle(rounds);
};

const openMenu = async (trigger: HTMLElement) => {
  trigger.focus();
  await act(async () => {
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter" });
  });
  await act(() => new Promise((r) => setTimeout(r, 0)));
  return screen().getByRole("menu");
};

/** A DM of Ada's with one topic: a first message and a reply in its thread (as a reply opens one). */
async function dmWithTopic() {
  const state = seedState();
  const dm = seedDm(state, { type: "agent", id: ADA_ID }, { body: "olá, preciso de ajuda" });
  const rootId = `m-${dm}`;
  const reply: Message = {
    id: "m-dm-topic-reply",
    channelId: dm,
    threadId: rootId,
    author: { type: "agent", id: ADA_ID },
    body: "já estou vendo",
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date().toISOString(),
  };
  state.messages.push(reply);
  const api = createFakeApi(state);
  // The server lists a thread once a reply opened it (`openByReply`); the fake's threads store starts empty.
  await state.openThread?.(ORG_ID, rootId, new Date().toISOString());
  return { state, dm, rootId, api };
}

const openDm = async (api: ReturnType<typeof createFakeApi>, path = `dm/agent/${ADA_ID}`) => {
  await renderApp(`/org/${ORG_ID}/${path}`, { api });
  await settle(10);
  return document.querySelector(".channel__header") as HTMLElement;
};

const viewSwitch = (header: HTMLElement) => within(header).getByRole("tablist", { name: "Visão da conversa" });
const tab = (header: HTMLElement, name: RegExp) => within(viewSwitch(header)).getByRole("tab", { name });
const topicsShown = () => document.querySelector(".topic-workbench") !== null;

/** The first topic's row in the workbench: its root's words name it. */
const firstTopic = async (title: string) => {
  const rows = document.querySelector(".topic-workbench__rows") as HTMLElement;
  const row = (await within(rows).findByRole("button", { name: new RegExp(title) })) as HTMLElement;
  return row;
};

describe("the switch in a DM's header", () => {
  test("an agent's: Messages | Topics N, a tablist, on Messages by default", async () => {
    const { api } = await dmWithTopic();
    const header = await openDm(api);
    const switchEl = viewSwitch(header);
    expect(switchEl.getAttribute("role")).toBe("tablist");
    expect(tab(header, /^Mensagens$/).getAttribute("aria-selected")).toBe("true");
    const topics = tab(header, /^Threads/);
    expect(topics.getAttribute("aria-selected")).toBe("false");
    expect(topics.textContent).toContain("1");
  });

  test("a person's: the same switch, on Messages by default", async () => {
    const state = seedState();
    seedDm(state, { type: "person", id: "u-joao" });
    const header = await openDm(createFakeApi(state), "dm/person/u-joao");
    expect(tab(header, /^Mensagens$/).getAttribute("aria-selected")).toBe("true");
    expect(tab(header, /^Threads/)).toBeTruthy();
  });

  test("a read-only DM (an agent that doesn't answer me) gets it too", async () => {
    const state = seedState();
    const ada = state.agents.find((a) => a.id === ADA_ID);
    // Ada answers João alone: my owner view reads the history but can't write.
    if (ada) ada.audience = { mode: "people", userIds: ["u-joao"] };
    seedDm(state, { type: "agent", id: ADA_ID });
    const header = await openDm(createFakeApi(state));
    expect(tab(header, /^Mensagens$/).getAttribute("aria-selected")).toBe("true");
    expect(tab(header, /^Threads/)).toBeTruthy();
  });

  test("it stands beside the name, before the glyphs, so the tools coming and going never move it", async () => {
    const { api } = await dmWithTopic();
    const header = await openDm(api);
    const line = header.querySelector(".channel__line") as HTMLElement;
    const who = line.querySelector(".dm-who") as HTMLElement;
    const views = line.querySelector(".channel__views") as HTMLElement;
    const acts = line.querySelector(".channel__acts") as HTMLElement;
    // Who, then the switch, then the glyphs: as the prototype's header (`cheadHTML`).
    expect(views.previousElementSibling).toBe(who);
    expect(views.nextElementSibling).toBe(acts);
    expect(within(views).getByRole("tablist", { name: "Visão da conversa" })).toBeTruthy();
    expect(within(acts).queryByRole("tablist")).toBeNull();

    // The topics view drops the conversation's own buttons; the switch keeps its place in the line.
    await pickTab(tab(header, /^Threads/));
    expect(views.previousElementSibling).toBe(who);
    expect(views.nextElementSibling).toBe(acts);
    expect(within(views).getByRole("tab", { name: /^Mensagens$/ })).toBeTruthy();
  });
});

describe("the topics view", () => {
  test("the messages stay mounted out of sight with their draft, the workbench shows, and the way back restores them", async () => {
    const { api } = await dmWithTopic();
    const header = await openDm(api);
    const column = document.querySelector(".channel__col") as HTMLElement;
    const box = column.querySelector("textarea") as HTMLTextAreaElement;
    expect(box).toBeTruthy();
    await act(async () => fireEvent.change(box, { target: { value: "rascunho da DM" } }));

    await pickTab(tab(header, /^Threads/));
    expect(topicsShown()).toBe(true);
    expect(column.getAttribute("data-offscreen")).toBe("true");
    // Still mounted, same box, its text whole.
    expect(document.querySelector(".channel__col textarea")).toBe(box);
    expect(box.isConnected).toBe(true);
    expect(box.value).toBe("rascunho da DM");

    // The topic opens beside the list on a wide window.
    await click(await firstTopic("preciso de ajuda"));
    const panel = screen().getByRole("complementary", { name: "Thread" }) as HTMLElement;
    expect(panel.classList.contains("thread-panel--docked")).toBe(true);
    expect(panel.closest(".topic-workbench")).toBeTruthy();

    await pickTab(tab(header, /^Mensagens$/));
    expect(topicsShown()).toBe(false);
    expect(column.getAttribute("data-offscreen")).toBeNull();
    expect(document.querySelector(".channel__col textarea")).toBe(box);
    expect(box.value).toBe("rascunho da DM");
  });

  test("under 1200 the topic takes the list's place, docked as on the channel's tablet", async () => {
    wide = false;
    const { api } = await dmWithTopic();
    const header = await openDm(api);
    await pickTab(tab(header, /^Threads/));
    await click(await firstTopic("preciso de ajuda"));
    const panel = screen().getByRole("complementary", { name: "Thread" }) as HTMLElement;
    // The tablet (761–1279) hands the topic the list's place, the workbench's own step; never a list with a panel over it.
    expect(panel.classList.contains("thread-panel--docked")).toBe(true);
    expect(document.querySelector(".topic-workbench")?.getAttribute("data-list")).toBe("hidden");
  });

  test("the conversation's own buttons and details go; the search and ⋯ stay; back on Messages they return", async () => {
    const { api } = await dmWithTopic();
    const header = await openDm(api);
    const acts = header.querySelector(".channel__acts") as HTMLElement;
    const views = header.querySelector(".channel__views") as HTMLElement;
    expect(within(acts).getByRole("button", { name: "Detalhes" })).toBeTruthy();
    expect(acts.querySelector(".channel__brain")).toBeTruthy();

    await pickTab(tab(header, /^Threads/));
    expect(within(acts).queryByRole("button", { name: "Detalhes" })).toBeNull();
    expect(acts.querySelector(".channel__brain")).toBeNull();
    expect(acts.querySelector(".dm-side-toggle")).toBeNull();
    expect(document.querySelector(".dm-side")).toBeNull();
    // The prototype's DM tools, and the switch beside the name, alone.
    expect(within(acts).getByRole("button", { name: "Buscar" })).toBeTruthy();
    expect(within(acts).getByRole("button", { name: "Mais opções" })).toBeTruthy();
    expect(within(views).getByRole("tab", { name: /^Mensagens$/ })).toBeTruthy();
    expect(within(acts).queryByRole("button", { name: "Detalhes" })).toBeNull();

    await pickTab(tab(header, /^Mensagens$/));
    expect(within(acts).getByRole("button", { name: "Detalhes" })).toBeTruthy();
    expect(acts.querySelector(".channel__brain")).toBeTruthy();
  });
});

describe("the view is the conversation's own", () => {
  test("Topics stays for that DM after a reload; another DM still opens on Messages", async () => {
    const { state, dm, api } = await dmWithTopic();
    seedDm(state, { type: "person", id: "u-joao" });
    const header = await openDm(api);
    await pickTab(tab(header, /^Threads/));
    expect(window.localStorage.getItem(`${STORAGE_KEYS.conversationView}.${dm}`)).toBe("topics");

    cleanup();
    const reloaded = await openDm(api);
    expect(topicsShown()).toBe(true);
    expect(tab(reloaded, /^Threads/).getAttribute("aria-selected")).toBe("true");

    cleanup();
    const personHeader = await openDm(api, "dm/person/u-joao");
    expect(topicsShown()).toBe(false);
    expect(tab(personHeader, /^Mensagens$/).getAttribute("aria-selected")).toBe("true");
  });
});

describe("seeing the topic's message in the DM", () => {
  test("the open topic says Ver nas mensagens, and it brings the message back in the messages view", async () => {
    const { api, rootId } = await dmWithTopic();
    const header = await openDm(api);
    await pickTab(tab(header, /^Threads/));
    await click(await firstTopic("preciso de ajuda"));
    const panel = screen().getByRole("complementary", { name: "Thread" }) as HTMLElement;

    const menu = await openMenu(within(panel).getByRole("button", { name: "Mais ações da thread" }));
    expect(within(menu).queryByRole("menuitem", { name: /Ver em #/ })).toBeNull();
    await click(within(menu).getByRole("menuitem", { name: "Ver nas mensagens" }), 10);

    expect(topicsShown()).toBe(false);
    expect(tab(header, /^Mensagens$/).getAttribute("aria-selected")).toBe("true");
    const root = document.querySelector(`article[data-message-id="${rootId}"]`) as HTMLElement;
    expect(root.classList.contains("ac-msg--focus")).toBe(true);
  });
});

describe("conversations without the two views", () => {
  test("a thread's own page has no switch", async () => {
    const { api, rootId } = await dmWithTopic();
    // The page itself, as a mission's, a task's or a file's thread keeps it (a channel's or a DM's opens in the
    // conversation, where its own header's switch is the conversation's).
    await renderPage(<ThreadPage threadId={rootId} />, { api, org: true });
    await waitFor(() => expect(document.querySelector(".thread-head")).toBeTruthy());
    expect(screen().queryByRole("tablist", { name: "Visão da conversa" })).toBeNull();
  });

  test("a thread in the panel has none: only the DM's header switch is on screen", async () => {
    const { api } = await dmWithTopic();
    const header = await openDm(api);
    await pickTab(tab(header, /^Threads/));
    await click(await firstTopic("preciso de ajuda"));
    const panel = screen().getByRole("complementary", { name: "Thread" }) as HTMLElement;
    expect(within(panel).queryByRole("tablist", { name: "Visão da conversa" })).toBeNull();
    expect(screen().getAllByRole("tablist", { name: "Visão da conversa" })).toHaveLength(1);
  });
});
