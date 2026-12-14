import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { domWindow, setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { TopicDrawerContext } from "@/components/artifacts/viewer-context";
import { useSidebarCollapsed } from "@/components/sidebar-state";
import { TopicWorkbench } from "@/components/threads/TopicWorkbench";
import { workbenchColumns } from "@/components/threads/workbench-layout";
import { STORAGE_KEYS } from "@/lib/storage";
import { createFakeApi } from "./fake-api";
import { renderPage, screen, settle } from "./render";

/*
 * The topics workbench at a narrow main area: the drawer stands beside the topic, narrowed, from 1200, and under
 * 1200 the sidebar folds to its rail for the room. Widths are stubbed (clientWidth, the page's rect, ResizeObserver
 * callbacks fired by hand); the pixels themselves are the geometry check's, not this test's.
 */
let width = 1280;

class StubResizeObserver {
  target: Element | null = null;
  constructor(private cb: ResizeObserverCallback) {
    observers.push(this);
  }
  observe(target: Element) {
    this.target = target;
  }
  unobserve() {}
  disconnect() {
    observers = observers.filter((o) => o !== this);
  }
  fire() {
    const w = width;
    this.cb(
      [
        {
          target: this.target,
          contentRect: {
            width: w,
            height: 800,
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: w,
            bottom: 800,
            toJSON: () => ({}),
          },
        },
      ] as ResizeObserverEntry[],
      this as unknown as ResizeObserver,
    );
  }
}
let observers: StubResizeObserver[] = [];
const fireResize = () =>
  act(async () => {
    for (const o of [...observers]) o.fire();
  });

const realRect = Element.prototype.getBoundingClientRect;
const realClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const realResizeObserver = globalThis.ResizeObserver;
const realMatchMedia = domWindow().matchMedia;
/** The prototype's viewport tiers (L745): the five columns from 1280, the list-or-detail tablet, the phone's column. */
let viewport: "desktop" | "tablet" | "phone" = "desktop";
/** A desktop window: the at-least-1200 queries match too (the sidebar's), never the phone's. */
const matchMediaStub = ((query: string) => ({
  matches:
    query === "(min-width: 1280px)"
      ? viewport === "desktop"
      : query === "(max-width: 760px)"
        ? viewport === "phone"
        : query === "(min-width: 1200px)",
  media: query,
  onchange: null,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
  dispatchEvent: () => false,
})) as unknown as typeof realMatchMedia;

beforeAll(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    let w: number | null = null;
    if (this.classList?.contains("topic-workbench")) w = width;
    else if (this.classList?.contains("sidebar")) w = this.getAttribute("data-rail") === "true" ? 68 : 272;
    if (w === null) return realRect.call(this);
    const r = { x: 0, y: 0, left: 0, top: 0, width: w, height: 800, right: w, bottom: 800 };
    return { ...r, toJSON: () => r } as DOMRect;
  };
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("topic-workbench") ? width : (realClientWidth?.get?.call(this) ?? 0);
    },
  });
  domWindow().matchMedia = matchMediaStub;
  (window as unknown as { matchMedia: typeof realMatchMedia }).matchMedia = matchMediaStub;
});

afterAll(() => {
  Element.prototype.getBoundingClientRect = realRect;
  if (realClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", realClientWidth);
  // The global `window` may already be detached by setupDom's own afterAll; domWindow() is the same object.
  domWindow().matchMedia = realMatchMedia;
  globalThis.ResizeObserver = realResizeObserver;
});

beforeEach(() => {
  width = 1280;
  viewport = "desktop";
  observers = [];
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  window.localStorage.removeItem(STORAGE_KEYS.sidebarCollapsed);
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = realResizeObserver;
  observers = [];
  window.localStorage.removeItem(STORAGE_KEYS.sidebarCollapsed);
});

/** The sidebar as its real host draws it: the shared collapsed state on `data-rail`, the shared toggle beside it. */
function SidebarFixture() {
  const [collapsed, toggle] = useSidebarCollapsed();
  return (
    <nav className="sidebar" data-rail={collapsed ? "true" : "false"}>
      <button type="button" onClick={toggle}>
        toggle sidebar
      </button>
    </nav>
  );
}

const rail = () => document.querySelector(".sidebar")?.getAttribute("data-rail");
const storedCollapsed = () => window.localStorage.getItem(STORAGE_KEYS.sidebarCollapsed);

/** A button inside the docked topic, opening a link in the workbench's drawer as a card does. */
function DrawerOpener() {
  const open = useContext(TopicDrawerContext);
  return (
    <button type="button" onClick={() => open?.({ kind: "link", href: "https://example.com/spec", messageId: "m-1" })}>
      open drawer
    </button>
  );
}

const renderWorkbench = async (
  opts: { detail?: boolean; onBackFromDetail?: () => void; onBackToMessages?: () => void } = {},
) => {
  const side = render(<SidebarFixture />);
  const page = await renderPage(
    <TopicWorkbench
      channelId="c-1"
      openId="t-1"
      onOpen={() => {}}
      onNewMission={() => {}}
      detailOpen={Boolean(opts.detail)}
      onBackFromDetail={opts.onBackFromDetail}
      onBackToMessages={opts.onBackToMessages}
    >
      {opts.detail ? (
        <>
          <p>the open topic</p>
          <DrawerOpener />
        </>
      ) : (
        <DrawerOpener />
      )}
    </TopicWorkbench>,
    { api: createFakeApi(), org: true },
  );
  return { ...page, side };
};

const openDrawer = async () => {
  fireEvent.click(screen().getByRole("button", { name: "open drawer" }));
  await waitFor(() => expect(document.querySelector(".topic-drawer")).not.toBeNull());
  await settle(2);
  return document.querySelector(".topic-drawer") as HTMLElement;
};

describe("the three widths", () => {
  for (const [w, drawerW, detail] of [
    [1200, 360, 480],
    [1280, 360, 560],
    [1327, 360, 607],
  ] as const) {
    test(`${w}: list 360, detail ${detail}, a narrowed drawer beside the topic, no overflow`, () => {
      const c = workbenchColumns(w);
      expect(c.tier).toBe("narrow");
      expect(c.list).toBe(360);
      expect(c.drawer).toBe(drawerW);
      expect(c.detail).toBe(detail);
      expect(c.detail).toBeGreaterThanOrEqual(360);
      expect(c.list + c.drawer + c.detail).toBe(w);
    });
  }

  test("under 1200 it covers, at 1360 the wide five columns return, and docked widths always fit", () => {
    expect(workbenchColumns(1199).tier).toBe("over");
    expect(workbenchColumns(1199).drawer).toBe(0);
    expect(workbenchColumns(1359).tier).toBe("narrow");
    const five = workbenchColumns(1360);
    expect(five.tier).toBe("five");
    expect(five.drawer).toBe(360);
    expect(five.detail).toBe(640);
    expect(workbenchColumns(0)).toEqual({ tier: "over", list: 360, drawer: 0, detail: 0 });
    for (const w of [1200, 1250, 1300, 1359, 1360, 1500, 2000]) {
      const c = workbenchColumns(w);
      expect(c.tier).not.toBe("over");
      expect(c.detail).toBeGreaterThanOrEqual(360);
      expect(c.list + c.drawer + c.detail).toBeCloseTo(w);
    }
  });
});

describe("the drawer at a stubbed main width", () => {
  for (const w of [1200, 1280, 1327]) {
    test(`${w}: docked and narrowed, never covering`, async () => {
      width = w;
      await renderWorkbench();
      const drawerEl = await openDrawer();
      expect(document.querySelector(".topic-workbench")?.getAttribute("data-layout")).toBe("narrow");
      expect(drawerEl.classList.contains("topic-drawer--docked")).toBe(true);
      expect(drawerEl.classList.contains("topic-drawer--narrow")).toBe(true);
      expect(drawerEl.classList.contains("topic-drawer--over")).toBe(false);
    });
  }

  test("1199: still covering, with no docked drawer", async () => {
    width = 1199;
    await renderWorkbench();
    const drawerEl = await openDrawer();
    expect(document.querySelector(".topic-workbench")?.getAttribute("data-layout")).toBe("over");
    expect(drawerEl.classList.contains("topic-drawer--over")).toBe(true);
    expect(drawerEl.classList.contains("topic-drawer--docked")).toBe(false);
    expect(drawerEl.classList.contains("topic-drawer--narrow")).toBe(false);
  });

  test("1360: docked wide, with no narrow drawer", async () => {
    width = 1360;
    await renderWorkbench();
    const drawerEl = await openDrawer();
    expect(document.querySelector(".topic-workbench")?.getAttribute("data-layout")).toBe("five");
    expect(drawerEl.classList.contains("topic-drawer--docked")).toBe(true);
    expect(drawerEl.classList.contains("topic-drawer--narrow")).toBe(false);
    expect(drawerEl.classList.contains("topic-drawer--over")).toBe(false);
  });

  test("the tier follows the main width when it moves", async () => {
    width = 1280;
    await renderWorkbench();
    const drawerEl = await openDrawer();
    expect(drawerEl.classList.contains("topic-drawer--narrow")).toBe(true);
    width = 1199;
    await fireResize();
    await waitFor(() => expect(document.querySelector(".topic-workbench")?.getAttribute("data-layout")).toBe("over"));
    expect(document.querySelector(".topic-drawer")?.classList.contains("topic-drawer--over")).toBe(true);
  });
});

describe("the tablet and the phone", () => {
  test("tablet: the open topic takes the list's place, with the way back to it", async () => {
    viewport = "tablet";
    width = 1000;
    const back: number[] = [];
    await renderWorkbench({ detail: true, onBackFromDetail: () => back.push(1) });
    expect(document.querySelector(".topic-workbench")?.getAttribute("data-list")).toBe("hidden");
    expect(screen().getByText("the open topic")).toBeTruthy();
    fireEvent.click(screen().getByRole("button", { name: "Voltar às threads" }));
    expect(back).toEqual([1]);
  });

  test("tablet: the drawer covers, never standing narrowed beside the topic", async () => {
    viewport = "tablet";
    width = 1200;
    await renderWorkbench();
    const drawerEl = await openDrawer();
    expect(drawerEl.classList.contains("topic-drawer--over")).toBe(true);
    expect(drawerEl.classList.contains("topic-drawer--docked")).toBe(false);
    expect(drawerEl.classList.contains("topic-drawer--phone")).toBe(false);
  });

  test("phone: the list is the step after the messages, with the way back and its switcher reachable", async () => {
    viewport = "phone";
    width = 400;
    const back: number[] = [];
    await renderWorkbench({ onBackToMessages: () => back.push(1) });
    expect(document.querySelector(".topic-workbench")?.getAttribute("data-list")).toBe("shown");
    fireEvent.click(screen().getByRole("button", { name: "Voltar às mensagens" }));
    expect(back).toEqual([1]);
    // The topics' own filters and search stay in the list's head: the column is not a dead end.
    expect(screen().getByRole("searchbox", { name: "Buscar threads" })).toBeTruthy();
  });

  test("no open topic: the list alone holds the width on the tablet and the phone, with no empty detail column", async () => {
    for (const [tier, w] of [
      ["tablet", 1000],
      ["phone", 400],
    ] as const) {
      viewport = tier;
      width = w;
      const page = await renderPage(
        <TopicWorkbench channelId="c-1" openId={null} onOpen={() => {}} onNewMission={() => {}}>
          {false}
        </TopicWorkbench>,
        { api: createFakeApi(), org: true },
      );
      expect(document.querySelector(".topic-workbench")?.getAttribute("data-list")).toBe("shown");
      // The page hands `false` with no open topic: React paints nothing for it, so no column may stand beside the list.
      expect(document.querySelector(".topic-workbench__detail")).toBeNull();
      await act(async () => page.unmount());
      cleanup();
    }
  });

  test("phone: the open topic is the column whole, with its own way back to the list", async () => {
    viewport = "phone";
    width = 400;
    const back: number[] = [];
    await renderWorkbench({ detail: true, onBackFromDetail: () => back.push(1) });
    expect(document.querySelector(".topic-workbench")?.getAttribute("data-list")).toBe("hidden");
    fireEvent.click(screen().getByRole("button", { name: "Voltar às threads" }));
    expect(back).toEqual([1]);
  });

  test("phone: the drawer is the next step and takes the column", async () => {
    viewport = "phone";
    width = 400;
    await renderWorkbench({ detail: true });
    const drawerEl = await openDrawer();
    expect(drawerEl.classList.contains("topic-drawer--phone")).toBe(true);
    expect(drawerEl.classList.contains("topic-drawer--over")).toBe(false);
    expect(drawerEl.classList.contains("topic-drawer--docked")).toBe(false);
  });
});

describe("the sidebar gives its room", () => {
  test("under 1200 with the drawer open it folds to the rail, hysteresis brings it back, and leaving restores it", async () => {
    width = 1190;
    const before = storedCollapsed();
    const { unmount } = await renderWorkbench();
    expect(rail()).toBe("false");
    await openDrawer();
    await settle(2);
    expect(rail()).toBe("true");
    expect(storedCollapsed()).toBe(before);

    // The 48px hysteresis: back only once the width with the sidebar open again reaches 1200 + 48 (1452 here).
    width = 1451;
    await fireResize();
    await settle(2);
    expect(rail()).toBe("true");
    width = 1452;
    await fireResize();
    await settle(2);
    expect(rail()).toBe("false");

    // Squeezed again it asks again; leaving the view (this workbench unmounts) gives the sidebar back at once.
    width = 1190;
    await fireResize();
    await settle(2);
    expect(rail()).toBe("true");
    await act(async () => unmount());
    await settle(2);
    expect(rail()).toBe("false");
    expect(storedCollapsed()).toBe(before);
  });

  test("the person's hand on the toggle ends the asking in this view, and nothing is stored", async () => {
    width = 1190;
    const before = storedCollapsed();
    await renderWorkbench();
    await openDrawer();
    await settle(2);
    expect(rail()).toBe("true");

    fireEvent.click(screen().getByRole("button", { name: "toggle sidebar" }));
    await settle(2);
    expect(rail()).toBe("false");

    width = 900;
    await fireResize();
    await settle(2);
    expect(rail()).toBe("false");
    expect(storedCollapsed()).toBe(before);
  });
});
