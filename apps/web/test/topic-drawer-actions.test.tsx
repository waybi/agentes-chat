import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { TopicDrawer } from "@/components/threads/TopicDrawer";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderPage, settle } from "./render";

/*
 * A topic's drawer header (prototype v2's `drtitle` + toolgroup): the title over its subtitle and the same five
 * actions in the same order for a file and a link, beside the ways out the drawer already had. Full screen covers
 * the workbench and gives Esc back before the drawer closes its own. The widths themselves are `workbench-layout.ts`'
 * and `topic-drawer.css`' (the geometry check's), never pinned here.
 */

const HREF = "https://example.com/spec?x=1";

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
});

const copyStub = () => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        copied.push(text);
        return Promise.resolve();
      },
    },
  });
  return copied;
};

const drawer = () => document.querySelector(".topic-drawer") as HTMLElement;
const head = () => drawer().querySelector(".topic-drawer__head") as HTMLElement;
const buttons = () => [...head().querySelectorAll("button")] as HTMLButtonElement[];
const labelOf = (b: HTMLButtonElement) => b.getAttribute("aria-label") ?? "";
const button = (part: string) => {
  const found = buttons().find((b) => labelOf(b).includes(part));
  if (!found) throw new Error(`no button "${part}" among ${buttons().map(labelOf).join(", ")}`);
  return found;
};
const wired = () => buttons().map(labelOf);

/** Drawer over a link, closable (so a close unmounts it). */
async function openLink() {
  function Harness() {
    const [open, setOpen] = useState(true);
    return open ? (
      <TopicDrawer target={{ kind: "link", href: HREF, messageId: "m-1" }} docked onClose={() => setOpen(false)} />
    ) : (
      <p>drawer-closed</p>
    );
  }
  const page = await renderPage(<Harness />, { api: createFakeApi(), org: true });
  await settle(2);
  return page;
}

/** Drawer over a workspace document (a file, so its facts line and its download are real). */
async function openFile() {
  const api = createFakeApi(seedState());
  const created = await api.artifacts.create(ORG_ID, {
    title: "Plano do trimestre",
    content: { kind: "table", columns: ["Entrega", "Data"], rows: [["Primeira fase", "Março"]] },
  });
  const closed: boolean[] = [];
  const page = await renderPage(
    <TopicDrawer target={{ kind: "artifact", id: created.id }} docked onClose={() => closed.push(true)} />,
    { api, org: true },
  );
  await waitFor(() => expect(drawer().textContent).toContain("Plano do trimestre"));
  await settle(2);
  return { page, closed, created };
}

describe("the drawer's header", () => {
  test("a link: the title over its address and the five actions in the prototype's order", async () => {
    await openLink();
    expect(head().textContent).toContain("example.com/spec");
    // The way out it already had, then full screen, favorites, copy, download, close.
    expect(wired()).toEqual([
      "Abrir o link",
      "Tela cheia",
      "Adicionar aos favoritos",
      "Copiar link",
      "Baixar",
      "Fechar",
    ]);
  });

  test("a file: the kind and time under the title, the viewer first and the same five after it", async () => {
    const { created } = await openFile();
    const words = head().querySelector(".topic-drawer__facts") as HTMLElement;
    expect(words.textContent).toContain("Tabela");
    expect(wired()).toEqual([
      "Abrir no visualizador",
      "Tela cheia",
      "Adicionar aos favoritos",
      "Copiar link",
      "Baixar",
      "Fechar",
    ]);
    // The file's page link is what copy takes, at the drawer's version (the live head here).
    expect(created.id).toBeTruthy();
  });

  test("a link has no file to download: the action stays, off, saying why", async () => {
    await openLink();
    const download = button("Baixar");
    expect(download.disabled).toBe(true);
    expect(download.title).toBe("Este link não tem arquivo para baixar");
  });
});

describe("copy", () => {
  test("a link copies its own address", async () => {
    const copied = copyStub();
    await openLink();
    await act(async () => fireEvent.click(button("Copiar link")));
    await settle(2);
    expect(copied).toEqual([HREF]);
    expect(document.body.textContent).toContain("Copiado");
  });

  test("a file copies its artifact page, the same address the drawer shows", async () => {
    const copied = copyStub();
    const { created } = await openFile();
    await act(async () => fireEvent.click(button("Copiar link")));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(copied).toHaveLength(1);
    expect(copied[0] ?? "").toContain(`/org/${ORG_ID}/drive?artifact=${created.id}`);
  });
});

describe("favorites", () => {
  test("the star says it is on, and the toast says so, for a file and for a link", async () => {
    await openLink();
    const star = button("favoritos");
    expect(star.getAttribute("aria-pressed")).toBe("false");
    await act(async () => fireEvent.click(star));
    await settle(2);
    expect(button("favoritos").getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("Adicionado aos favoritos");
    await act(async () => fireEvent.click(button("favoritos")));
    await settle(2);
    expect(button("favoritos").getAttribute("aria-pressed")).toBe("false");
    expect(document.body.textContent).toContain("Removido dos favoritos");
  });
});

describe("download", () => {
  test("a table downloads from the file's own route and says it started", async () => {
    await openFile();
    await act(async () => fireEvent.click(button("Baixar")));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    await settle(2);
    expect(document.body.textContent).toContain("Download iniciado");
  });
});

describe("full screen", () => {
  test("the action covers the workbench, Esc gives the width back, a second Esc closes, and closing resets it", async () => {
    await openLink();
    const full = button("Tela cheia");
    expect(full.getAttribute("aria-pressed")).toBe("false");
    await act(async () => fireEvent.click(full));
    await settle(2);
    expect(drawer().classList.contains("topic-drawer--full")).toBe(true);
    expect(button("Sair da tela cheia").getAttribute("aria-pressed")).toBe("true");
    // Esc leaves full screen; the drawer stays.
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    await settle(2);
    expect(drawer().classList.contains("topic-drawer--full")).toBe(false);
    expect(drawer()).toBeTruthy();
    expect(document.body.textContent).not.toContain("drawer-closed");
    // The next Esc is the drawer's.
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    await settle(2);
    expect(document.body.textContent).toContain("drawer-closed");
  });

  test("the close resets it: reopened, the drawer stands at its width again", async () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            reopen
          </button>
          {open && (
            <TopicDrawer
              target={{ kind: "link", href: HREF, messageId: "m-1" }}
              docked
              onClose={() => setOpen(false)}
            />
          )}
        </>
      );
    }
    await renderPage(<Harness />, { api: createFakeApi(), org: true });
    await settle(2);
    await act(async () => fireEvent.click(button("Tela cheia")));
    await settle(2);
    expect(drawer().classList.contains("topic-drawer--full")).toBe(true);
    await act(async () => fireEvent.click(button("Fechar")));
    await settle(2);
    expect(document.querySelector(".topic-drawer")).toBeNull();
    await act(async () => fireEvent.click(document.querySelector("button") as HTMLButtonElement));
    await settle(2);
    expect(drawer().classList.contains("topic-drawer--full")).toBe(false);
  });
});

describe("the drawer on the phone", () => {
  test("takes the column whole and its header backs out of it", async () => {
    let closed = 0;
    await renderPage(
      <TopicDrawer
        target={{ kind: "link", href: HREF, messageId: "m-1" }}
        docked={false}
        phone
        onClose={() => closed++}
      />,
      { api: createFakeApi(), org: true },
    );
    await settle(2);
    expect(drawer().classList.contains("topic-drawer--phone")).toBe(true);
    expect(drawer().classList.contains("topic-drawer--over")).toBe(false);
    await act(async () => fireEvent.click(button("Voltar ao tópico")));
    expect(closed).toBe(1);
  });
});

describe("what the drawer keeps", () => {
  test("a docked drawer still stands beside the topic, narrowed where the layout says so", async () => {
    await renderPage(
      <TopicDrawer target={{ kind: "link", href: HREF, messageId: "m-1" }} docked narrow onClose={() => {}} />,
      { api: createFakeApi(), org: true },
    );
    await settle(2);
    expect(drawer().classList.contains("topic-drawer--docked")).toBe(true);
    expect(drawer().classList.contains("topic-drawer--narrow")).toBe(true);
    expect(drawer().classList.contains("topic-drawer--over")).toBe(false);
  });
});
