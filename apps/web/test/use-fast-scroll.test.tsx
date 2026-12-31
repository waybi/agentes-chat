import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { useFastScroll } from "@/hooks/useFastScroll";

afterEach(() => cleanup());

const ROW_IDS = ["row-0", "row-1", "row-2"] as const;

function Harness() {
  const ref = useRef<HTMLElement>(null);
  useFastScroll(ref);
  return (
    <section ref={ref} data-testid="scroller">
      {ROW_IDS.map((id) => (
        <article key={id} data-testid={id}>
          {id}
        </article>
      ))}
    </section>
  );
}

describe("useFastScroll", () => {
  test("batches all reads before DOM writes, uses auto intrinsic sizing, never toggles data-scrolling, and clears on resize", () => {
    const origIO = globalThis.IntersectionObserver;
    const origRO = globalThis.ResizeObserver;
    const origGetCS = globalThis.getComputedStyle;

    let ioCallback: IntersectionObserverCallback | null = null;
    let roCallback: ResizeObserverCallback | null = null;
    const ops: string[] = [];

    class FakeIO {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "";
      thresholds = [];
    }

    class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    globalThis.getComputedStyle = ((el: Element) => {
      if (el.tagName === "ARTICLE") ops.push(`read:${el.getAttribute("data-testid")}`);
      return {
        paddingTop: "8px",
        paddingBottom: "8px",
        borderTopWidth: "0px",
        borderBottomWidth: "0px",
      } as CSSStyleDeclaration;
    }) as typeof getComputedStyle;

    try {
      const { getByTestId } = render(<Harness />);
      const scroller = getByTestId("scroller");
      const rows = ROW_IDS.map((id) => getByTestId(id));

      expect(scroller.dataset.fastScroll).toBe("");
      scroller.dispatchEvent(new Event("scroll"));
      expect(scroller.dataset.scrolling).toBeUndefined();

      for (const r of rows) {
        const origSetAttr = r.setAttribute.bind(r);
        r.setAttribute = (name: string, val: string) => {
          if (name === "data-cv-far") ops.push(`write:${r.getAttribute("data-testid")}`);
          return origSetAttr(name, val);
        };
      }

      expect(ioCallback).not.toBeNull();
      (ioCallback as IntersectionObserverCallback | null)?.(
        rows.map((r) => ({
          target: r,
          isIntersecting: false,
          boundingClientRect: { height: 116 } as DOMRectReadOnly,
          rootBounds: { height: 800 } as DOMRectReadOnly,
        })) as unknown as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      );

      const firstWrite = ops.findIndex((x) => x.startsWith("write:"));
      const lastRead = ops.findLastIndex((x) => x.startsWith("read:"));
      expect(firstWrite).toBeGreaterThan(-1);
      expect(lastRead).toBeLessThan(firstWrite);

      for (const r of rows) {
        expect(r.dataset.cvFar).toBe("");
        expect(r.style.containIntrinsicBlockSize).toBe("auto 100px");
      }

      expect(roCallback).not.toBeNull();
      (roCallback as ResizeObserverCallback | null)?.(
        [
          { borderBoxSize: [{ inlineSize: 960, blockSize: 800 }], contentRect: { width: 960 } },
        ] as unknown as ResizeObserverEntry[],
        {} as ResizeObserver,
      );
      for (const r of rows) {
        expect(r.dataset.cvFar).toBeUndefined();
        expect(r.style.containIntrinsicBlockSize).toBe("");
      }
    } finally {
      globalThis.IntersectionObserver = origIO;
      globalThis.ResizeObserver = origRO;
      globalThis.getComputedStyle = origGetCS;
    }
  });
});
