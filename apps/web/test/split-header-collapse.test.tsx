import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { builtCss, declarations } from "./built-css";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

type ResizeCb = (entries: ResizeObserverEntry[]) => void;

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly cb: ResizeCb) {
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  static trigger(target: Element, width: number) {
    for (const inst of MockResizeObserver.instances) {
      if (!inst.targets.has(target)) continue;
      inst.cb([
        {
          target,
          contentRect: {
            width,
            height: 52,
            top: 0,
            left: 0,
            right: width,
            bottom: 52,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          },
        } as unknown as ResizeObserverEntry,
      ]);
    }
  }
}

let originalResizeObserver: typeof ResizeObserver | undefined;
let originalMatchMedia: typeof window.matchMedia | undefined;

afterEach(() => {
  cleanup();
  MockResizeObserver.instances = [];
  if (originalResizeObserver !== undefined) {
    globalThis.ResizeObserver = originalResizeObserver;
    originalResizeObserver = undefined;
  }
  if (originalMatchMedia !== undefined) {
    window.matchMedia = originalMatchMedia;
    originalMatchMedia = undefined;
  }
});

function installDesktopMedia() {
  originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 861px"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

describe("compact channel header & collapsible split messages pane", () => {
  test("narrow channel header folds secondary icons into an overflow menu and restores on widen", async () => {
    originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const api = createFakeApi(seedState());
    api.pins = { list: async () => [], pin: async () => ({}) as never, unpin: async () => {} };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);

    const header = document.querySelector(".channel__header") as HTMLElement;
    expect(header).toBeTruthy();
    // Wide / unmeasured default keeps all direct icons visible and no overflow menu.
    expect(header.getAttribute("data-compact")).toBeNull();
    expect(within(header).queryByRole("button", { name: "Mais ações do canal" })).toBeNull();

    // Narrow to split-pane width (540px): secondary icons fold into the overflow menu while Search stays direct.
    await act(async () => {
      MockResizeObserver.trigger(header, 540);
    });
    await settle(2);
    expect(header.getAttribute("data-compact")).toBe("true");
    expect(within(header).getByRole("button", { name: "Buscar" })).toBeTruthy();
    const overflowBtn = within(header).getByRole("button", { name: "Mais ações do canal" });
    expect(overflowBtn).toBeTruthy();
    expect(header.querySelector(".channel__cog")).toBeNull();
    expect(header.querySelector(".channel__side-toggle")).toBeNull();

    // Opening the overflow menu exposes Threads, Pins, Channel Settings, Members, and Details.
    overflowBtn.focus();
    await act(async () => fireEvent.keyDown(overflowBtn, { key: "Enter" }));
    await settle(3);
    const menu = screen().getByRole("menu", { name: "Mais ações do canal" });
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent);
    expect(labels).toContain("Mensagens fixadas");
    expect(labels).toContain("Configurações do canal");
    expect(labels).toContain("Membros");
    expect(labels.some((l) => l?.includes("detalhes"))).toBe(true);

    // Selecting "Configurações do canal" opens the channel settings dialog.
    await act(async () => fireEvent.click(within(menu).getByRole("menuitem", { name: "Configurações do canal" })));
    await settle(4);
    expect(screen().getByRole("dialog", { name: /eng/ })).toBeTruthy();

    // Widening back to 960px restores all direct icon buttons.
    await act(async () => {
      MockResizeObserver.trigger(header, 960);
    });
    await settle(2);
    expect(header.getAttribute("data-compact")).toBeNull();
    expect(within(header).queryByRole("button", { name: "Mais ações do canal" })).toBeNull();
    expect(header.querySelector(".channel__cog")).toBeTruthy();
    expect(header.querySelector(".channel__side-toggle")).toBeTruthy();
  });

  test("docked split thread pane toggles hiding and restoring the left messages pane, resetting on close", async () => {
    installDesktopMedia();
    const state = seedState();
    const rootMsg = state.messages.find((m) => m.channelId === ENG_ID && !m.threadId);
    expect(rootMsg).toBeTruthy();
    if (!rootMsg || !state.me) throw new Error("Expected a seed channel message and signed-in user");
    const rootId = rootMsg.id;
    state.messages.push({
      id: "019a0000-0000-7000-8000-000000009999",
      channelId: ENG_ID,
      threadId: rootId,
      author: { type: "person", id: state.me.user.id },
      body: "Thread reply for split pane test",
      mentionedAgentIds: [],
      agentRunId: null,
      createdAt: new Date().toISOString(),
    });
    const api = createFakeApi(state);
    api.pins = { list: async () => [], pin: async () => ({}) as never, unpin: async () => {} };
    await state.openThread?.(ORG_ID, rootId, new Date().toISOString());

    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}?thread=${rootId}`, { api });
    await settle(10);

    const aside = document.querySelector("aside.thread-panel.thread-panel--split") as HTMLElement;
    expect(aside).toBeTruthy();
    expect(aside.getAttribute("data-main-collapsed")).toBeNull();
    expect(aside.querySelector(".digest-pane__grip")).toBeTruthy();

    // Click collapse button in the left channel header to fold left messages pane into its 42px rail.
    const hideBtn = document.querySelector("button.split-col-collapse-btn") as HTMLButtonElement;
    expect(hideBtn).toBeTruthy();
    await act(async () => fireEvent.click(hideBtn));
    await settle(2);

    expect(aside.getAttribute("data-main-collapsed")).toBe("true");
    expect(aside.querySelector(".digest-pane__grip")).toBeNull();
    const mainRailBtn = document.querySelector("aside.split-rail--main button.split-rail__hit") as HTMLButtonElement;
    expect(mainRailBtn).toBeTruthy();

    // Click the collapsed rail to restore left messages pane.
    await act(async () => fireEvent.click(mainRailBtn));
    await settle(2);
    expect(aside.getAttribute("data-main-collapsed")).toBeNull();
    expect(aside.querySelector(".digest-pane__grip")).toBeTruthy();

    // Collapse again, close thread panel, and verify left pane is no longer hidden.
    const hideBtnAgain = document.querySelector("button.split-col-collapse-btn") as HTMLButtonElement;
    await act(async () => fireEvent.click(hideBtnAgain));
    await settle(2);
    expect(aside.getAttribute("data-main-collapsed")).toBe("true");
    const closeBtn = within(aside).getByRole("button", { name: "Fechar painel" });
    await act(async () => fireEvent.click(closeBtn));
    await settle(4);
    expect(document.querySelector("aside.thread-panel.thread-panel--split")).toBeNull();
  });

  test("CSS rules lock single-line pill channel names, compact narrow pills, and full-width collapsed split thread", async () => {
    const css = await builtCss(
      "src/components/channel-header.css",
      "src/components/computer-queue.css",
      "src/components/stretch-status-pill.css",
      "src/over-pages.css",
    );
    // Single-line ellipsis inside 32px glass pill channel header.
    const pillNameDecls = declarations(
      css,
      ".channel__line:has(>.channel__views)>.channel__head-text .channel__name-menu>span",
    );
    expect(pillNameDecls).toContainEqual(["white-space", "nowrap"]);
    expect(pillNameDecls).toContainEqual(["text-overflow", "ellipsis"]);
    expect(pillNameDecls).toContainEqual(["overflow", "hidden"]);

    // QueueButton and StretchStatusPill compact cleanly inside narrow @container ch-head.
    expect(css).toMatch(/@container ch-head \((?:max-width:820px|width<=820px)\)/);
    expect(css).toMatch(/@container ch-head \((?:max-width:680px|width<=680px)\)/);
    expect(declarations(css, ".stretch-pill")).toContainEqual(["overflow", "hidden"]);
    expect(declarations(css, ".stretch-pill")).toContainEqual(["flex-shrink", "0"]);

    // Collapsed left messages pane hides .shell__main and expands the split thread pane to 100%.
    expect(css).toContain(".shell__pages:has(>.thread-panel--split[data-main-collapsed=true])>.shell__main");
    expect(
      declarations(css, ".shell__pages:has(>.thread-panel--split[data-main-collapsed=true])>.shell__main"),
    ).toContainEqual(["display", "none"]);
    expect(css).toContain(".thread-panel.thread-panel--split[data-main-collapsed=true]");
  });
});
