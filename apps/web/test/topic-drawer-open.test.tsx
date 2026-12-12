import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup, fireEvent } from "@testing-library/react";
import { LinkPreviewCard } from "@/chat/LinkPreviews";
import {
  ArtifactViewerProvider,
  type DrawerTarget,
  TopicDrawerContext,
  useArtifactViewer,
} from "@/components/artifacts/viewer-context";
import { FilePanelContext, useOpenLive } from "@/components/live/open";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

afterEach(cleanup);

const FILE = "0198f000-0000-7000-8000-000000000010";

/** Two ways a card opens a file: the viewer's, and a live file's own. */
function Openers() {
  const viewer = useArtifactViewer();
  const openLive = useOpenLive();
  return (
    <>
      <button type="button" onClick={() => viewer.open(FILE, 2)}>
        file
      </button>
      <button type="button" onClick={() => openLive(FILE, 3)}>
        live
      </button>
    </>
  );
}

test("a docked topic's files open in its drawer, whatever kind they are", async () => {
  const targets: unknown[] = [];
  await renderPage(
    <ArtifactViewerProvider>
      <TopicDrawerContext.Provider value={(target) => targets.push(target)}>
        <Openers />
      </TopicDrawerContext.Provider>
    </ArtifactViewerProvider>,
    { api: createFakeApi(), org: true },
  );
  fireEvent.click(screen().getByRole("button", { name: "file" }));
  fireEvent.click(screen().getByRole("button", { name: "live" }));
  expect(targets).toEqual([
    { kind: "artifact", id: FILE, version: 2, set: undefined },
    { kind: "artifact", id: FILE, version: 3 },
  ]);
});

const HREF = "https://example.com/article";
const LINK_MESSAGE = "0198f000-0000-7000-8000-000000000020";

/** Renders one link card as a docked topic would, with the server's read of the page faked to match. */
async function renderLinkCard() {
  const targets: DrawerTarget[] = [];
  await renderPage(
    <TopicDrawerContext.Provider value={(target) => targets.push(target)}>
      <LinkPreviewCard href={HREF} messageId={LINK_MESSAGE} />
    </TopicDrawerContext.Provider>,
    {
      api: createFakeApi(
        seedState({
          linkPreviews: {
            [HREF]: { url: HREF, title: "Example Domain", description: null, siteName: null, image: null, icon: null },
          },
        }),
      ),
      org: true,
    },
  );
  await settle();
  const card = (await screen().findByRole("link")) as HTMLAnchorElement;
  return { targets, card };
}

/** A cancelable click, so what the handler does to the default action can be read back. */
function click(card: HTMLElement, init: MouseEventInit = {}) {
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  card.dispatchEvent(e);
  return e;
}

test("a plain click on a docked topic's link card opens the link in its drawer", async () => {
  const { targets, card } = await renderLinkCard();
  const e = click(card);
  expect(targets).toEqual([{ kind: "link", href: HREF, messageId: LINK_MESSAGE }]);
  expect(e.defaultPrevented).toBe(true);
  expect(card.href).toBe(HREF);
  expect(card.target).toBe("_blank");
});

test("a modified or middle click on a link card is left to the browser", async () => {
  const { targets, card } = await renderLinkCard();
  // The middle button asserts the handler's guard only: a real middle click is an auxclick, not a click.
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const e = click(card, init);
    expect(targets).toEqual([]);
    expect(e.defaultPrevented).toBe(false);
    expect(card.href).toBe(HREF);
    expect(card.target).toBe("_blank");
  }
});

test("with no drawer a live file still opens beside the conversation", async () => {
  const beside: unknown[][] = [];
  await renderPage(
    <ArtifactViewerProvider>
      <FilePanelContext.Provider value={(fileId, version) => beside.push([fileId, version])}>
        <Openers />
      </FilePanelContext.Provider>
    </ArtifactViewerProvider>,
    { api: createFakeApi(), org: true },
  );
  fireEvent.click(screen().getByRole("button", { name: "live" }));
  expect(beside).toEqual([[FILE, 3]]);
});
