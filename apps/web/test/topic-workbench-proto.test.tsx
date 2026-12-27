import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { ThreadInfo } from "@agenteschat/client";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { DESKTOP_QUERY } from "@/components/NavDrawer";
import { TopicWorkbench } from "@/components/threads/TopicWorkbench";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import { createFakeApi, ENG_ID, NOW, ORG_ID, seedState } from "./fake-api";
import { renderApp, renderPage, screen, settle } from "./render";

/*
 * The topics workbench against prototype v2, the one authority for its bar, its rows, its chips and its foot: the
 * "Topics · conversation" bar with "Mark all as read" always there, a state chip on every row (the eleven the product
 * has), the one-click close on "Resolved?", the row's own shape; a conversation's topics open only when the person
 * picks one (no topic opens itself).
 */

const AT = new Date(NOW.getTime() - 5 * 60_000).toISOString();
const LATER = new Date(NOW.getTime() + 60 * 60_000).toISOString();

/** A row as the server sends it; each test says what makes it that state. */
function topic(id: string, over: Partial<ThreadInfo> = {}): ThreadInfo {
  return {
    id,
    channelId: ENG_ID,
    channelName: "eng",
    channelKind: "channel",
    title: `Topico ${id}`,
    rootText: "A raiz do topico",
    rootAuthor: { type: "person", id: "u-joao" },
    state: "open",
    createdBy: "u-joao",
    closedBy: null,
    closedAt: null,
    archivedBy: null,
    archivedAt: null,
    context: null,
    replyCount: 1,
    lastActivityAt: AT,
    lastMessage: {
      author: { type: "person", id: "u-joao" },
      excerpt: `A ultima linha de ${id}`,
      meta: null,
      createdAt: AT,
    },
    participants: [
      { type: "person", id: "u-joao" },
      { type: "agent", id: "a-ada" },
    ],
    working: false,
    needsYou: false,
    wait: null,
    suggestedResolved: false,
    canManage: true,
    following: true,
    unread: 0,
    openedByReplyAt: null,
    createdAt: AT,
    ...over,
  };
}

/** The workbench over a list a test controls, with its calls recorded and its rows changed by what the server does. */
function workbench(rows: ThreadInfo[]) {
  const api = createFakeApi(seedState());
  const marked: string[] = [];
  const acted: { id: string; action: string }[] = [];
  const list = rows;
  const reads = api.reads;
  if (reads)
    reads.markThreadRead = async (_orgId, threadId) => {
      marked.push(threadId);
      const row = list.find((t) => t.id === threadId);
      if (row) row.unread = 0;
    };
  api.threads.list = async () => ({ threads: list, nextCursor: null });
  api.threads.act = async (_orgId, threadId, action) => {
    acted.push({ id: threadId, action });
    const row = list.find((t) => t.id === threadId);
    if (!row) throw new Error(`no thread ${threadId}`);
    if (action === "close") {
      row.state = "closed";
      row.suggestedResolved = false;
    }
    return { ...row };
  };
  return { api, marked, acted };
}

const renderWorkbench = async (
  api: ReturnType<typeof workbench>["api"],
  options: { openId?: string | null; onOpen?: (id: string) => void } = {},
) =>
  renderPage(
    <TopicWorkbench
      channelId={ENG_ID}
      channelName="eng"
      openId={options.openId ?? null}
      onOpen={options.onOpen ?? (() => {})}
      onNewMission={() => {}}
    />,
    { api, org: true },
  );

const region = () => screen().getByRole("region", { name: "Threads desta conversa" });
const rowOf = (title: string) => region().querySelector<HTMLElement>(`.topic-row[aria-label="${title}"]`);
const chipText = (title: string) => rowOf(title)?.querySelector(".topic-chip")?.textContent ?? null;

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("the bar (G2 + G6)", () => {
  test("shows Topics · the conversation, and Mark all as read is there even with nothing unread", async () => {
    const { api } = workbench([topic("t-one"), topic("t-two")]);
    await renderWorkbench(api);
    const head = region().querySelector(".topic-workbench__head");
    expect(head?.textContent).toContain("Threads");
    expect(head?.textContent).toContain("· eng");
    const markAll = within(region()).getByRole("button", { name: "Marcar tudo como lido" }) as HTMLButtonElement;
    expect(markAll.disabled).toBe(true);
  });

  test("marks every unread topic of the conversation, clears the badges, and then stays disabled", async () => {
    const { api, marked } = workbench([topic("t-one", { unread: 2 }), topic("t-two", { unread: 1 }), topic("t-three")]);
    await renderWorkbench(api);
    expect(rowOf("Topico t-one")?.querySelector(".sidebar__unread--quiet")?.textContent).toBe("2");

    const markAll = within(region()).getByRole("button", { name: "Marcar tudo como lido" }) as HTMLButtonElement;
    expect(markAll.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(markAll);
    });
    await settle(8);

    expect(new Set(marked)).toEqual(new Set(["t-one", "t-two"]));
    expect(rowOf("Topico t-one")?.querySelector(".sidebar__unread--quiet")).toBeNull();
    expect(rowOf("Topico t-two")?.querySelector(".sidebar__unread--quiet")).toBeNull();
    expect(
      (within(region()).getByRole("button", { name: "Marcar tudo como lido" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("the state chips (G3)", () => {
  test("every row says its state, the product's eleven", async () => {
    const { api } = workbench([
      topic("needs", { needsYou: true }),
      topic("working", { working: true }),
      topic("approval", { working: true, wait: "approval" }),
      topic("input", { working: true, wait: "input" }),
      topic("computer", { working: true, wait: "computer" }),
      topic("queued", { working: true, wait: "queued" }),
      topic("later", { laterAt: LATER }),
      topic("open"),
      topic("closed", { state: "closed" }),
      topic("archived", { state: "archived" }),
      topic("resolved", { suggestedResolved: true }),
    ]);
    await renderWorkbench(api);

    expect(chipText("Topico needs")).toBe("Esperando você");
    expect(chipText("Topico working")).toBe("Trabalhando");
    expect(chipText("Topico approval")).toBe("Esperando aprovação");
    expect(chipText("Topico input")).toBe("Esperando uma resposta");
    expect(chipText("Topico computer")).toBe("Esperando o computador");
    expect(chipText("Topico queued")).toBe("Na fila");
    expect(chipText("Topico later")).toContain("Retorno");
    expect(chipText("Topico open")).toBe("Aberta");
    expect(chipText("Topico closed")).toBe("Fechada");
    expect(chipText("Topico archived")).toBe("Arquivada");
    expect(chipText("Topico resolved")).toContain("Resolvida?");

    // Each chip takes the kit's tone for its state (the system's palette), so the pane's rows say them apart.
    expect(rowOf("Topico needs")?.querySelector(".thread-chip")?.classList.contains("ac-chip--accent")).toBe(true);
    expect(rowOf("Topico working")?.querySelector(".thread-chip")?.classList.contains("ac-chip--purple")).toBe(true);
    expect(rowOf("Topico approval")?.querySelector(".thread-chip")?.classList.contains("ac-chip--orange")).toBe(true);
    expect(rowOf("Topico open")?.querySelector(".thread-chip")?.classList.contains("ac-chip--green")).toBe(true);
    expect(rowOf("Topico closed")?.querySelector(".thread-chip")?.classList.contains("ac-chip--quiet")).toBe(true);
    expect(rowOf("Topico resolved")?.querySelector(".topic-chip--resolve")).toBeTruthy();
    // The quiet, open topic is never left without a chip.
    expect(rowOf("Topico open")?.querySelector(".thread-chip")).toBeTruthy();
  });
});

describe("closing a resolved topic in its row (G3)", () => {
  test("does not open the row, closes the topic and the chip turns to closed", async () => {
    const { api, acted } = workbench([topic("t-resolved", { suggestedResolved: true })]);
    const opened: string[] = [];
    await renderWorkbench(api, { onOpen: (id) => opened.push(id) });

    const close = within(rowOf("Topico t-resolved") as HTMLElement).getByRole("button", { name: "Fechar" });
    await act(async () => {
      fireEvent.click(close);
    });
    await settle(8);

    expect(opened).toEqual([]);
    expect(acted).toEqual([{ id: "t-resolved", action: "close" }]);
    expect(chipText("Topico t-resolved")).toBe("Fechada");
  });

  test("an agent still working there: the thread screens' own question comes first", async () => {
    const { api, acted } = workbench([topic("t-working", { suggestedResolved: true, working: true })]);
    await renderWorkbench(api);

    await act(async () => {
      fireEvent.click(within(rowOf("Topico t-working") as HTMLElement).getByRole("button", { name: "Fechar" }));
    });
    const dialog = await screen().findByRole("dialog");
    expect(within(dialog).getByText("Tem um agente trabalhando em “Topico t-working”")).toBeTruthy();
    // Nothing was closed yet: the question offers stopping the work, letting it end, or canceling.
    expect(acted).toEqual([]);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Deixar terminar e fechar" }));
    });
    await settle(8);
    expect(acted).toEqual([{ id: "t-working", action: "close" }]);
  });
});

describe("the row and the foot (G7 + G8)", () => {
  test("the row is the prototype's trow, the open one lifted", async () => {
    const { api } = workbench([
      topic("t-row", {
        unread: 3,
        mission: {
          id: "m-1",
          agentId: "a-ada",
          status: "active",
          planDone: 2,
          planTotal: 4,
          waitingYou: 0,
        },
        participants: [
          { type: "person", id: "u-joao" },
          { type: "person", id: "u-walter" },
          { type: "agent", id: "a-ada" },
          { type: "agent", id: "a-atlas" },
        ],
      }),
    ]);
    await renderWorkbench(api, { openId: "t-row" });

    const row = rowOf("Topico t-row") as HTMLElement;
    expect(row.classList.contains("is-open")).toBe(true);
    expect(row.querySelector(".topic-row__dot[data-on]")).toBeTruthy();
    expect(row.querySelector(".topic-row__name")?.textContent).toBe("Topico t-row");
    expect(row.querySelector(".topic-row__time")?.textContent).toBeTruthy();
    expect(row.querySelector(".topic-row__prev b")?.textContent).toBe("João:");
    expect(row.querySelector(".topic-row__prev")?.textContent).toContain("A ultima linha de t-row");
    expect(row.querySelector(".topic-row__prog")?.textContent).toContain("2/4");
    expect(row.querySelector(".topic-row__meta")?.textContent).toContain("2 mensagens");
    expect(row.querySelector(".topic-row__meta")?.textContent).toContain("+1");
    expect(row.querySelector(".sidebar__unread--quiet")?.textContent).toBe("3");
    // Inside a conversation the list has no "see it in #channel" line: that belongs to the cross-conversation page.
    expect(row.querySelector(".thread-row__src")).toBeNull();
  });

  test("the header holds new mission and the foot stays compact with hint and see-all link", async () => {
    const { api } = workbench([topic("t-one")]);
    await renderWorkbench(api);
    const head = region().querySelector(".topic-workbench__head") as HTMLElement;
    expect(within(head).getByRole("button", { name: "Nova missão" })).toBeTruthy();
    const foot = region().querySelector(".topic-workbench__foot") as HTMLElement;
    expect(within(foot).getByText("Responda a qualquer mensagem para abrir uma thread.")).toBeTruthy();
    const all = within(foot).getByRole("link", { name: "Ver todas em Threads" });
    const href = all.getAttribute("href") ?? "";
    expect(href).toContain("/threads");
    expect(href).toContain(`channel=${ENG_ID}`);
  });

  test("stale auto-moved stubs fold into a collapsible tray with one-click archive", async () => {
    const boilerplate = "这需要一些时间，所以我会在后台继续。我会在这里发布进展。";
    const { api, acted } = workbench([
      topic("t-real"),
      topic("t-stale-1", {
        title: null,
        rootText: boilerplate,
        replyCount: 0,
        lastMessage: {
          author: { type: "agent", id: "a-ada" },
          excerpt: boilerplate,
          meta: { bodyCode: "work_auto_moved" },
          createdAt: AT,
        },
      }),
    ]);
    await renderWorkbench(api);
    expect(rowOf("Topico t-real")).toBeTruthy();
    const tray = region().querySelector(".topic-stale-tray") as HTMLElement;
    expect(tray).toBeTruthy();
    expect(tray.querySelectorAll(".topic-row")).toHaveLength(0);
    await act(async () => {
      fireEvent.click(within(tray).getByRole("button", { name: /recolhido/ }));
    });
    expect(tray.querySelectorAll(".topic-row")).toHaveLength(1);
    expect(tray.textContent).toContain("Sem novidades");
    await act(async () => {
      fireEvent.click(within(tray).getByRole("button", { name: "Arquivar tudo" }));
    });
    await settle(8);
    expect(acted).toEqual([{ id: "t-stale-1", action: "archive" }]);
  });

  test("stale tray auto-expands when openId points to a folded stale thread", async () => {
    const boilerplate = "这需要一些时间，所以我会在后台继续。我会在这里发布进展。";
    const { api } = workbench([
      topic("t-real"),
      topic("t-stale-open", {
        title: null,
        rootText: boilerplate,
        replyCount: 0,
        lastMessage: {
          author: { type: "agent", id: "a-ada" },
          excerpt: boilerplate,
          meta: { bodyCode: "work_auto_moved" },
          createdAt: AT,
        },
      }),
    ]);
    await renderWorkbench(api, { openId: "t-stale-open" });
    const tray = region().querySelector(".topic-stale-tray") as HTMLElement;
    expect(tray).toBeTruthy();
    await waitFor(() => expect(tray.querySelectorAll(".topic-row")).toHaveLength(1));
    expect(tray.querySelector(".topic-row.is-open")).toBeTruthy();
  });
});

describe("the topics view opens on no topic by itself", () => {
  const desktop = (on: boolean) => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: on && query === DESKTOP_QUERY,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as unknown as typeof real;
    return () => {
      window.matchMedia = real;
    };
  };

  const conversation = async () => {
    const api = createFakeApi(seedState());
    await api.threads.create(ORG_ID, {
      channelId: ENG_ID,
      title: "Topico recente",
      firstMessageId: "m-2",
      lastMessageId: "m-2",
    });
    await api.threads.create(ORG_ID, {
      channelId: ENG_ID,
      title: "Topico antigo",
      firstMessageId: "m-1",
      lastMessageId: "m-1",
    });
    const first = (await api.threads.inChannel(ORG_ID, ENG_ID)).threads[0];
    if (!first) throw new Error("no topics in the fake channel");
    return { api, first };
  };

  test("a wide window: no topic opens by itself, and the switcher stays", async () => {
    const restore = desktop(true);
    try {
      const { api } = await conversation();
      storage.set(`${STORAGE_KEYS.conversationView}.${ENG_ID}`, "topics");
      const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
      await waitFor(() => expect(document.querySelector(".topic-workbench")).not.toBeNull(), { timeout: 5000 });
      await settle(8);
      // The person's own pick opens a topic; switching views never does (the 5.4 decision: no auto-open).
      expect((router.state.location.search as { thread?: string }).thread).toBeUndefined();
      expect(document.querySelector(".thread-panel--docked")).toBeNull();
      // The conversation's own header keeps both ways: no topic's bar hides the switch back to the messages.
      expect(screen().getByRole("tab", { name: /^Threads/ })).toBeTruthy();
      expect(screen().getByRole("tab", { name: /^Mensagens/ })).toBeTruthy();
    } finally {
      restore();
    }
  });

  test("a narrow window: the list stays whole, no panel opens over it", async () => {
    const restore = desktop(false);
    try {
      const { api } = await conversation();
      storage.set(`${STORAGE_KEYS.conversationView}.${ENG_ID}`, "topics");
      const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
      await waitFor(() => expect(document.querySelector(".topic-workbench")).not.toBeNull(), { timeout: 5000 });
      await settle(8);
      expect((router.state.location.search as { thread?: string }).thread).toBeUndefined();
      expect(document.querySelector(".thread-panel--docked")).toBeNull();
      expect(document.querySelector(".thread-panel")).toBeNull();
    } finally {
      restore();
    }
  });

  test("closed by hand once: it does not open itself again in this conversation", async () => {
    const restore = desktop(true);
    try {
      const { api, first } = await conversation();
      storage.set(`${STORAGE_KEYS.conversationView}.${ENG_ID}`, "topics");
      const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?thread=${first.id}`, { api });
      const panel = await waitFor(() => {
        const el = document.querySelector(".thread-panel--docked");
        if (!el) throw new Error("the docked panel did not open");
        return el as HTMLElement;
      });
      await act(async () => {
        fireEvent.click(within(panel).getByRole("button", { name: "Fechar painel" }));
      });
      await waitFor(() => expect((router.state.location.search as { thread?: string }).thread).toBeUndefined());
      await settle(8);
      // The list may not pull the panel back up by itself after the person closed it.
      expect(document.querySelector(".thread-panel")).toBeNull();
      expect((router.state.location.search as { thread?: string }).thread).toBeUndefined();
      expect(document.querySelector(".topic-workbench")).not.toBeNull();
    } finally {
      restore();
    }
  });
});
