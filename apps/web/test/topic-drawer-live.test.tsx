import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { closeAllLiveRooms } from "@agenteschat/client";
import { getCell, sheetIds } from "@agenteschat/live/spreadsheet";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import type { DrawerTarget } from "@/components/artifacts/topic-drawer-context";
import { TopicDrawer } from "@/components/threads/TopicDrawer";
import { useEscClose } from "@/hooks/useEscClose";
import { createFakeApi, fakeLiveOf, ORG_ID, seedState } from "./fake-api";
import { renderApp, renderPage, screen, settle } from "./render";

/**
 * A live file in a topic's drawer (the drawer edits it in place, ADR 0196 addendum of 2026-12-12): the page's own
 * editor and room, none of the page's chrome (no share, present, versions, conversation or delete, and no
 * subscription to the file's conversation), the version read-only, an uncommitted draft kept across a close or
 * a file switch, and Esc layered between the editor and the drawer.
 */

// happy-dom lays nothing out: the grid's scroller gets a size, alone; canvases draw nothing.
const realSize = ["clientWidth", "clientHeight"].map(
  (k) => [k, Object.getOwnPropertyDescriptor(HTMLElement.prototype, k)] as const,
);
let canvasProto: HTMLCanvasElement | null = null;
let realGetContext: HTMLCanvasElement["getContext"] | null = null;
beforeAll(() => {
  canvasProto = Object.getPrototypeOf(document.createElement("canvas")) as HTMLCanvasElement;
  realGetContext = canvasProto.getContext;
  for (const [k, d] of realSize) {
    const size = k === "clientWidth" ? 1000 : 600;
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("sheet-grid__scroller") ? size : (d?.get?.call(this) ?? 0);
      },
    });
  }
  canvasProto.getContext = (() => null) as unknown as HTMLCanvasElement["getContext"];
});
afterAll(() => {
  for (const [k, d] of realSize) if (d) Object.defineProperty(HTMLElement.prototype, k, d);
  if (canvasProto && realGetContext) canvasProto.getContext = realGetContext;
});
afterEach(() => {
  cleanup();
  closeAllLiveRooms();
});

const field = () => document.querySelector<HTMLTextAreaElement>(".sheet-editor__input") as HTMLTextAreaElement;
const drawerEl = () => document.querySelector(".topic-drawer") as HTMLElement;
const type = (text: string) =>
  act(() => {
    field().focus();
    fireEvent.change(field(), { target: { value: text } });
  });
const editing = () => document.querySelector(".sheet-grid__editor")?.getAttribute("data-editing") === "true";

async function setup() {
  const state = seedState();
  const api = createFakeApi(state);
  const live = fakeLiveOf.get(api);
  if (!live) throw new Error("the fake API has no live fake");
  const file = await live.addFile(ORG_ID, { kind: "spreadsheet", title: "Orçamento" });
  return { api, state, live, file };
}

/** The drawer over a file, closed by recording into `closed`. */
async function openDrawer(api: ReturnType<typeof createFakeApi>, fileId: string, version?: number) {
  const closed: boolean[] = [];
  const page = await renderPage(
    <TopicDrawer target={{ kind: "artifact", id: fileId, version }} docked onClose={() => closed.push(true)} />,
    { api, org: true },
  );
  await waitFor(() => expect(field()).toBeTruthy());
  return { page, closed };
}

describe("a live file in a topic's drawer", () => {
  test("AC1/AC4: the page's editor, editable, with no page chrome and no note telling the person to go elsewhere", async () => {
    const { api, live, file } = await setup();
    const { closed } = await openDrawer(api, file.id);
    await settle(4);
    // The same editor as the page, in a stage (no .lf-page shell, no header).
    expect(document.querySelector(".topic-drawer .lf-editor")).toBeTruthy();
    expect(document.querySelector(".topic-drawer .lf-page")).toBeNull();
    expect(document.querySelector(".topic-drawer .lf-head")).toBeNull();
    expect(field().readOnly).toBe(false);
    // The header is the title and facts, open-the-page, the drawer's five actions and close: nothing else presses there.
    const head = drawerEl().querySelector(".topic-drawer__head") as HTMLElement;
    const headButtons = [...head.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(headButtons).toHaveLength(6);
    expect(headButtons[0]).toContain("página");
    // Full screen, favorites, copy the link, download, close.
    expect(headButtons[1]).toBe("Tela cheia");
    expect(headButtons[2]).toBe("Adicionar aos favoritos");
    expect(headButtons[3]).toBe("Copiar link");
    expect(headButtons[4]).toBe("Baixar");
    expect(headButtons[5]).toBe("Fechar");
    expect(head.textContent).toContain("Orçamento");
    // Nowhere in the drawer: share, present, versions, the file's conversation, delete.
    for (const name of [/Compartilhar/, /Apresentar/, /Versões/, /^Conversa/, /Excluir/]) {
      expect(screen().queryByRole("button", { name })).toBeNull();
    }
    expect(screen().queryByRole("complementary", { name: "Versões" })).toBeNull();
    // ⌘S and ? are the page's: no save-version or shortcuts dialog opens from the drawer.
    await act(async () => fireEvent.keyDown(window, { key: "s", metaKey: true }));
    await settle(2);
    expect(screen().queryByRole("dialog", { name: "Salvar uma versão" })).toBeNull();
    await act(async () => fireEvent.keyDown(document.body, { key: "?" }));
    await settle(2);
    expect(screen().queryByRole("dialog", { name: /atalho/i })).toBeNull();
    // No liveNote: the file is edited here, not described.
    expect(document.body.textContent).not.toContain("editado na própria página");
    // It types: Enter commits to the shared document.
    await type("777");
    expect(editing()).toBe(true);
    await act(async () => fireEvent.keyDown(field(), { key: "Enter" }));
    // The change goes out after the connection's send delay (LIVE_TIMING.sendDelayMs, 20ms): wait for the server.
    await waitFor(async () => {
      await live.server.settle();
      const served = live.server.file(file.id).doc;
      expect(getCell(served, sheetIds(served)[0] as string, 0, 0)?.v).toBe(777);
    });
    expect(closed).toEqual([]);
  });

  test("AC2: opened on its page from the drawer, the change is there with no saving in between", async () => {
    const { api, live, file } = await setup();
    const { page } = await openDrawer(api, file.id);
    await type("42");
    await act(async () => fireEvent.keyDown(field(), { key: "Enter" }));
    // The change goes out after the connection's send delay (LIVE_TIMING.sendDelayMs, 20ms): wait for the server.
    await waitFor(async () => {
      await live.server.settle();
      const served = live.server.file(file.id).doc;
      expect(getCell(served, sheetIds(served)[0] as string, 0, 0)?.v).toBe(42);
    });
    // The header action opens the file's page, at the live head (no v).
    const head = drawerEl().querySelector(".topic-drawer__head") as HTMLElement;
    await act(async () => fireEvent.click([...head.querySelectorAll("button")][0] as HTMLElement));
    await settle(4);
    // The minimal router has no Drive route: the location is the assertion, the page below is the content.
    expect(page.router.state.location.pathname).toBe(`/org/${ORG_ID}/drive/${file.id}`);
    expect((page.router.state.location.search as { v?: number }).v).toBeUndefined();
    cleanup();
    closeAllLiveRooms();
    // Mounted as its page, the same file shows the drawer's words in the formula bar.
    await renderApp(`/org/${ORG_ID}/drive/${file.id}`, { api });
    await act(async () => live.server.settle());
    await settle(6);
    await waitFor(() => expect(field()).toBeTruthy());
    const nameBox = document.querySelector<HTMLInputElement>(".sheet-bar__name") as HTMLInputElement;
    await act(async () => {
      fireEvent.focus(nameBox);
      fireEvent.change(nameBox, { target: { value: "A1" } });
      fireEvent.keyDown(nameBox, { key: "Enter" });
    });
    await settle(4);
    const bar = document.querySelector<HTMLTextAreaElement>(".sheet-bar__input") as HTMLTextAreaElement;
    expect(bar.value).toBe("42");
  });

  test("AC3: at a saved version the editor is read-only, writes nothing, and the page opens at that version", async () => {
    const { api, live, file } = await setup();
    // A saved version: change the file on the server, then save it as the next version.
    await act(async () => {
      live.server.edit(file.id, (doc) => doc.getMap("meta").set("touched", 1));
      await live.server.settle();
    });
    const saved = await api.live.saveVersion(ORG_ID, file.id, "Antes");
    const version = saved.version as number;
    expect(version).toBeGreaterThan(1);
    const { page } = await openDrawer(api, file.id, version);
    await settle(4);
    // The facts line names the version (why it won't type), and the editor is read-only.
    expect(
      (drawerEl().querySelector(".topic-drawer__head") as HTMLElement).textContent?.replace(/\u00a0/g, " "),
    ).toContain(`Versão ${version}`);
    expect(field().readOnly).toBe(true);
    const before = live.server.file(file.id).doc;
    const sheet = sheetIds(before)[0] as string;
    await type("999");
    await act(async () => fireEvent.keyDown(field(), { key: "Enter" }));
    await settle(4);
    await act(async () => live.server.settle());
    expect(getCell(before, sheet, 0, 0)).toBeUndefined();
    // Open-the-page carries the same v.
    const head = drawerEl().querySelector(".topic-drawer__head") as HTMLElement;
    await act(async () => fireEvent.click([...head.querySelectorAll("button")][0] as HTMLElement));
    await settle(4);
    expect(page.router.state.location.pathname).toBe(`/org/${ORG_ID}/drive/${file.id}`);
    expect(Number((page.router.state.location.search as { v?: number }).v)).toBe(version);
  });

  test("AC5: typed and neither Entered nor blurred, closing the drawer (and switching files) keeps the words", async () => {
    const { api, live, file } = await setup();
    const other = await live.addFile(ORG_ID, { kind: "spreadsheet", title: "Outro" });
    const closed: boolean[] = [];
    function Harness() {
      const [target, setTarget] = useState<DrawerTarget>({ kind: "artifact", id: file.id });
      const [isClosed, setIsClosed] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setTarget({ kind: "artifact", id: other.id })}>
            file-b
          </button>
          <button type="button" onClick={() => setTarget({ kind: "artifact", id: file.id })}>
            file-a
          </button>
          {!isClosed && (
            <TopicDrawer
              target={target}
              docked
              onClose={() => {
                closed.push(true);
                setIsClosed(true);
              }}
            />
          )}
          {isClosed && (
            <button type="button" onClick={() => setIsClosed(false)}>
              reopen
            </button>
          )}
        </>
      );
    }
    await renderPage(<Harness />, { api, org: true });
    await waitFor(() => expect(field()).toBeTruthy());
    // A file switch with an uncommitted draft: the words land in the first file, not the second.
    await type("111");
    expect(editing()).toBe(true);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "file-b" })));
    await settle(6);
    await waitFor(() => expect(field()).toBeTruthy());
    const docB = live.server.file(other.id).doc;
    expect(getCell(docB, sheetIds(docB)[0] as string, 0, 0)).toBeUndefined();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "file-a" })));
    await settle(6);
    await waitFor(() => expect(field()).toBeTruthy());
    const nameBox = document.querySelector<HTMLInputElement>(".sheet-bar__name") as HTMLInputElement;
    await act(async () => {
      fireEvent.focus(nameBox);
      fireEvent.change(nameBox, { target: { value: "A1" } });
      fireEvent.keyDown(nameBox, { key: "Enter" });
    });
    await settle(4);
    const bar = document.querySelector<HTMLTextAreaElement>(".sheet-bar__input") as HTMLTextAreaElement;
    expect(bar.value).toBe("111");
    // Now close without Enter or blur, and reopen: still there.
    await type("222");
    expect(editing()).toBe(true);
    const head = drawerEl().querySelector(".topic-drawer__head") as HTMLElement;
    const closeBtn = [...head.querySelectorAll("button")].at(-1) as HTMLElement;
    await act(async () => fireEvent.click(closeBtn));
    await settle(6);
    expect(closed).toEqual([true]);
    expect(document.querySelector(".topic-drawer")).toBeNull();
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "reopen" })));
    await settle(6);
    await waitFor(() => expect(field()).toBeTruthy());
    await act(async () => {
      fireEvent.focus(nameBox);
      fireEvent.change(nameBox, { target: { value: "A1" } });
      fireEvent.keyDown(nameBox, { key: "Enter" });
    });
    await settle(4);
    expect(bar.value).toBe("222");
  });

  test("AC6: Esc while editing stays the editor's; idle, it closes only the drawer (not the panel under it)", async () => {
    const { api, file } = await setup();
    const outerClosed: boolean[] = [];
    function Harness() {
      const [outer, setOuter] = useState(true);
      const [drawerOpen, setDrawerOpen] = useState(false);
      useEscClose(
        outer
          ? () => {
              outerClosed.push(true);
              setOuter(false);
            }
          : undefined,
      );
      return (
        <>
          <button type="button" onClick={() => setDrawerOpen(true)}>
            open-drawer
          </button>
          {outer && <p>outer-open</p>}
          {drawerOpen && (
            <TopicDrawer target={{ kind: "artifact", id: file.id }} docked onClose={() => setDrawerOpen(false)} />
          )}
        </>
      );
    }
    await renderPage(<Harness />, { api, org: true });
    await act(async () => fireEvent.click(screen().getByRole("button", { name: "open-drawer" })));
    await settle(4);
    await waitFor(() => expect(field()).toBeTruthy());
    await type("5");
    expect(editing()).toBe(true);
    await act(async () => fireEvent.keyDown(field(), { key: "Escape" }));
    await settle(4);
    // The cell's Esc left the edit; the drawer (and the panel under it) stayed.
    expect(editing()).toBe(false);
    expect(document.querySelector(".topic-drawer")).toBeTruthy();
    expect(screen().getByText("outer-open")).toBeTruthy();
    // Commit a value, then Esc again with the idle editor still focused (its field holds only the zero-width
    // sentinel while idle, which must not read as typed text): this Esc closes the drawer alone.
    await type("5");
    await act(async () => fireEvent.keyDown(field(), { key: "Enter" }));
    await settle(4);
    expect(editing()).toBe(false);
    await act(async () => fireEvent.keyDown(field(), { key: "Escape" }));
    await settle(4);
    expect(document.querySelector(".topic-drawer")).toBeNull();
    expect(screen().getByText("outer-open")).toBeTruthy();
    expect(outerClosed).toEqual([]);
    // The next idle Esc is the outer panel's.
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    await settle(4);
    expect(outerClosed).toEqual([true]);
  });
});
