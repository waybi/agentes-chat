import { type RefObject, useEffect } from "react";

/**
 * Overscan margin around the visible scrollport (4 full screens above & below).
 * Rows within ±3200px stay `content-visibility: visible` so Chromium pre-paints GPU tiles
 * ahead of fast trackpad flings (zero white flash), while already-measured rows beyond ±3200px
 * switch to `data-cv-far` (`content-visibility: auto` + `contain-intrinsic-block-size: auto <h>px`),
 * skipping far-offscreen Layout/Paint while preserving browser `Cmd+F` find-in-page and a11y.
 */
const OVERSCAN_ROOT_MARGIN = "3200px 0px 3200px 0px";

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
 * Attaches a zero-React-render ±3200px `IntersectionObserver` paint window for `<article>` rows:
 * - Strictly batches all DOM reads (`boundingClientRect`, `getComputedStyle`, `:focus-within`)
 *   before any DOM writes (`data-cv-far`, `containIntrinsicBlockSize`) to prevent layout thrashing.
 * - Watches scroller inline-size changes with a single `ResizeObserver` so window/split resizes
 *   invalidate cached intrinsic block sizes instead of jumping on scrollback.
 * - Does not toggle `pointer-events: none` during scroll (avoids 150ms post-scroll click lag
 *   and hover-restyle churn).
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
    if (typeof IntersectionObserver === "undefined") return;

    const observed = new WeakSet<Element>();
    const farRows = new Set<HTMLElement>();
    const boxExtras = new Map<HTMLElement, number>();

    const verticalExtras = (el: HTMLElement): number => {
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
    };

    const io = new IntersectionObserver(
      (entries) => {
        // Phase 1 (Read-only): evaluate visibility and measure box extras without dirtying styles.
        const toShow: HTMLElement[] = [];
        const toHide: Array<{ el: HTMLElement; contentH: number }> = [];

        for (const entry of entries) {
          const el = entry.target;
          if (!(el instanceof HTMLElement)) continue;
          // Only cull in real browser viewports with non-zero layout bounds (leaves happy-dom tests untouched).
          if (!entry.rootBounds || entry.rootBounds.height <= 0) continue;

          const isFar = el.dataset.cvFar !== undefined;
          if (entry.isIntersecting || shouldKeepVisible(el)) {
            if (isFar) toShow.push(el);
          } else if (!isFar) {
            const borderBoxH = entry.boundingClientRect.height;
            if (borderBoxH > 0) {
              const contentH = Math.max(1, borderBoxH - verticalExtras(el));
              toHide.push({ el, contentH });
            }
          }
        }

        // Phase 2 (Write-only): commit all attribute/style mutations in one pass.
        for (const el of toShow) {
          delete el.dataset.cvFar;
          el.style.removeProperty("contain-intrinsic-block-size");
          farRows.delete(el);
        }
        for (const { el, contentH } of toHide) {
          el.style.containIntrinsicBlockSize = `auto ${contentH}px`;
          el.dataset.cvFar = "";
          farRows.add(el);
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
        if (node instanceof HTMLElement) {
          farRows.delete(node);
          boxExtras.delete(node);
        }
      }
      if (subtree) {
        for (const art of node.querySelectorAll("article")) {
          io.unobserve(art);
          observed.delete(art);
          if (art instanceof HTMLElement) {
            farRows.delete(art);
            boxExtras.delete(art);
          }
        }
      }
    };

    const scope = base ?? root;
    if (subtree) {
      for (const art of scope.querySelectorAll("article")) watchNode(art);
    } else {
      for (const child of scope.children) watchNode(child);
    }

    const mo = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const n of m.addedNodes) if (n instanceof Element) watchNode(n);
        for (const n of m.removedNodes) if (n instanceof Element) unwatchNode(n);
      }
    });
    mo.observe(scope, { childList: true, subtree });

    // Invalidate locked intrinsic heights when the scrollport width changes (window or split-pane resize).
    let lastInlineSize = root.clientWidth;
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((entries) => {
            const entry = entries[0];
            const width = entry ? (entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width) : root.clientWidth;
            if (width <= 0 || Math.abs(width - lastInlineSize) <= 1) return;
            lastInlineSize = width;
            boxExtras.clear();
            for (const el of farRows) {
              delete el.dataset.cvFar;
              el.style.removeProperty("contain-intrinsic-block-size");
            }
            farRows.clear();
          });
    ro?.observe(root);

    return () => {
      ro?.disconnect();
      mo.disconnect();
      io.disconnect();
      boxExtras.clear();
      farRows.clear();
    };
  }, [targetRef, subtree, enabled, resolveScroller]);
}
