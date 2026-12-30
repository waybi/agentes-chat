import { type RefObject, useEffect } from "react";

/**
 * Overscan margin around the visible scrollport (4 full screens above & below).
 * Rows within ±3200px stay `content-visibility: visible` so Chromium pre-paints GPU tiles
 * thousands of pixels ahead of fast trackpad flings (zero white flash), while already-measured
 * rows beyond ±3200px lock their exact sub-pixel content height and switch to `data-cv-far`
 * (`content-visibility: hidden`), dropping 100% of far-offscreen DOM out of Layout/Paint/Raster.
 */
const OVERSCAN_ROOT_MARGIN = "3200px 0px 3200px 0px";
const SCROLL_IDLE_MS = 150;

const boxExtras = new WeakMap<Element, number>();

function verticalExtras(el: HTMLElement): number {
  const cached = boxExtras.get(el);
  if (cached !== undefined) return cached;
  const cs = getComputedStyle(el);
  const sum =
    (Number.parseFloat(cs.paddingTop) || 0) +
    (Number.parseFloat(cs.paddingBottom) || 0) +
    (Number.parseFloat(cs.borderTopWidth) || 0) +
    (Number.parseFloat(cs.borderBottomWidth) || 0);
  boxExtras.set(el, sum);
  return sum;
}

/** Clears `data-cv-far` synchronously before programmatic scroll/jump measurements. */
export function unhideForJump(el: HTMLElement | null | undefined) {
  if (!el) return;
  if (el.dataset.cvFar !== undefined) {
    delete el.dataset.cvFar;
    el.style.removeProperty("contain-intrinsic-block-size");
  }
}

function shouldKeepVisible(el: HTMLElement): boolean {
  return (
    el.hasAttribute("data-newest") ||
    el.hasAttribute("data-message-focus") ||
    el.classList.contains("is-open") ||
    el.matches(":focus-within")
  );
}

export interface FastScrollOptions {
  /** Observe nested `<article>` elements (grouped topic/thread lists) vs direct `<article>` children (chat messages). */
  subtree?: boolean;
  /** Re-bind when readiness or member state mounts the scroller. */
  enabled?: boolean;
}

/**
 * Attaches two zero-React-render 120Hz scroll accelerators to a scroll container:
 * 1. Single-timer self-extending `data-scrolling` toggle (`pointer-events: none` in CSS freezes
 *    all `:hover` / `:has(:hover)` / action-toolbar style recalculations while scrolling).
 * 2. ±3200px `IntersectionObserver` exact-height paint windowing for `<article>` rows using the
 *    browser's own `entry.boundingClientRect.height` (zero extra `ResizeObserver` instances, active
 *    only in real viewports with `rootBounds.height > 0`).
 */
export function useFastScroll(
  targetRef: RefObject<HTMLElement | null>,
  { subtree = false, enabled = true }: FastScrollOptions = {},
  resolveScroller?: (el: HTMLElement) => HTMLElement | null,
) {
  useEffect(() => {
    if (!enabled) return;
    const base = targetRef.current;
    const root = base ? (resolveScroller ? resolveScroller(base) : base) : null;
    if (!root) return;

    root.dataset.fastScroll = "";

    let lastScrollAt = 0;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const checkIdle = () => {
      const elapsed = performance.now() - lastScrollAt;
      if (elapsed >= SCROLL_IDLE_MS) {
        idleTimer = undefined;
        delete root.dataset.scrolling;
      } else {
        idleTimer = setTimeout(checkIdle, SCROLL_IDLE_MS - elapsed + 8);
      }
    };

    const onScroll = () => {
      lastScrollAt = performance.now();
      if (root.dataset.scrolling === undefined) root.dataset.scrolling = "";
      if (idleTimer === undefined) {
        idleTimer = setTimeout(checkIdle, SCROLL_IDLE_MS);
      }
    };

    root.addEventListener("scroll", onScroll, { passive: true });

    if (typeof IntersectionObserver === "undefined") {
      return () => {
        root.removeEventListener("scroll", onScroll);
        clearTimeout(idleTimer);
        delete root.dataset.scrolling;
      };
    }

    const observed = new WeakSet<Element>();

    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target;
          if (!(el instanceof HTMLElement)) continue;
          // Only cull in real browser viewports with non-zero layout bounds (leaves happy-dom tests untouched).
          if (!entry.rootBounds || entry.rootBounds.height <= 0) continue;

          if (entry.isIntersecting || shouldKeepVisible(el)) {
            if (el.dataset.cvFar !== undefined) {
              delete el.dataset.cvFar;
              el.style.removeProperty("contain-intrinsic-block-size");
            }
          } else if (el.dataset.cvFar === undefined) {
            const borderBoxH = entry.boundingClientRect.height;
            if (borderBoxH > 0) {
              const contentH = Math.max(1, borderBoxH - verticalExtras(el));
              el.style.containIntrinsicBlockSize = `${contentH}px`;
              el.dataset.cvFar = "";
            }
          }
        }
      },
      { root, rootMargin: OVERSCAN_ROOT_MARGIN, threshold: 0 },
    );

    const watchNode = (node: Element) => {
      if (node.tagName === "ARTICLE" && !observed.has(node)) {
        observed.add(node);
        io.observe(node);
      }
      if (subtree) {
        for (const art of node.querySelectorAll("article")) {
          if (!observed.has(art)) {
            observed.add(art);
            io.observe(art);
          }
        }
      }
    };

    const unwatchNode = (node: Element) => {
      if (node.tagName === "ARTICLE") {
        io.unobserve(node);
        observed.delete(node);
      }
      if (subtree) {
        for (const art of node.querySelectorAll("article")) {
          io.unobserve(art);
          observed.delete(art);
        }
      }
    };

    const scope = base ?? root;
    if (subtree) {
      for (const art of scope.querySelectorAll("article")) watchNode(art);
    } else {
      for (let child = scope.firstElementChild; child; child = child.nextElementSibling) {
        if (child.tagName === "ARTICLE") watchNode(child);
      }
    }

    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            for (const rec of records) {
              for (const added of rec.addedNodes) {
                if (added instanceof Element) watchNode(added);
              }
              for (const removed of rec.removedNodes) {
                if (removed instanceof Element) unwatchNode(removed);
              }
            }
          });
    mo?.observe(scope, { childList: true, subtree });

    return () => {
      root.removeEventListener("scroll", onScroll);
      clearTimeout(idleTimer);
      delete root.dataset.scrolling;
      mo?.disconnect();
      io.disconnect();
    };
  }, [targetRef, subtree, enabled, resolveScroller]);
}
