import { cx, type IconName } from "@agenteschat/ui";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@/components/NavDrawer";
import { type GripDock, PanelGrip } from "@/components/PanelGrip";
import {
  CollapsedPaneRail,
  registerDockedPane,
  setDockedPaneCollapsed,
  setMainPaneCollapsed,
  toggleDockedPaneCollapsed,
  toggleMainPaneCollapsed,
  unregisterDockedPane,
  updateDockedPaneLabel,
  useSplitDockState,
} from "@/components/split-pane-dock";
import { useModalSheet } from "@/hooks/useModalSheet";
import { endLanding, leaveAnimated, takeOverLeaving } from "@/lib/leave";
import { STORAGE_KEYS } from "@/lib/storage";

export interface SplitPaneControl {
  /** True when the panel is docked as a desktop split column beside `.shell__main`. */
  split: boolean;
  /** True when `.shell__main` (left messages pane) is collapsed into its narrow rail. */
  mainCollapsed: boolean;
  toggleMainCollapsed: () => void;
  setMainCollapsed: (collapsed: boolean) => void;
  /** True when this docked split pane itself is collapsed into a 42px vertical rail. */
  collapsed: boolean;
  /** True when collapsing this pane is currently allowed (at least one other column remains expanded). */
  canCollapse: boolean;
  toggleCollapsed: () => void;
  /** Number of currently docked split panes in `.shell__pages`. */
  paneCount: number;
}

const SplitPaneContext = createContext<SplitPaneControl | null>(null);

/** Read the enclosing split `SidePanel`'s collapse control (null outside a docked split panel). */
export function useSplitPane(): SplitPaneControl | null {
  return useContext(SplitPaneContext);
}

/** How long rows arriving in a pane that just opened still rise in turn (a thread's replies loading after it lands). */
const LANDING_MS = 1200;
const THREAD_PANE_STORAGE_KEY = "agentes.threadPanePct";
const DEFAULT_THREAD_PANE_PCT = 48;
const MIN_THREAD_PANE_PCT = 32;
const MAX_THREAD_PANE_PCT = 68;

function clampThreadPct(v: number, minPct = MIN_THREAD_PANE_PCT, maxPct = MAX_THREAD_PANE_PCT): number {
  return Math.min(maxPct, Math.max(minPct, Math.round(v * 10) / 10));
}

function readSavedThreadPct(storageKey: string, defaultPct: number, minPct: number, maxPct: number): number {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return defaultPct;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? clampThreadPct(parsed, minPct, maxPct) : defaultPct;
  } catch {
    return defaultPct;
  }
}

/** The width a pane opens at, 560 in a window of 1100 or less (threads.css). */
const openWidth = () => (window.innerWidth <= 1100 ? 560 : 640);
/** Its narrowest, and what it leaves of the page right of the sidebar. */
const WIDTH_MIN = 360;
const PAGE_LEFT = 200;
/** The pane's gap from the window's right edge. */
const GAP = 8;

/** A pane the person sizes, floating over the window from <body>. Never dragged, its width is the stylesheet's. */
const PANE_DOCK: GripDock = {
  prop: "--thread-w",
  key: STORAGE_KEYS.threadWidth,
  panel: ":scope > .thread-panel--sized:not([data-leaving])",
  min: WIDTH_MIN,
  // Never under the width it opens at: on a small window its first drag would jump.
  max: () => {
    const sidebar = document.querySelector(".sidebar")?.getBoundingClientRect().right ?? 0;
    return Math.max(openWidth(), Math.round(window.innerWidth - GAP - Math.max(0, sidebar) - PAGE_LEFT));
  },
  fallback: () => null,
};

/**
 * Every side pane (a thread, search's results, an agent's page, a task's conversation or steps, Auditoria's details, a
 * DM's side on a narrow window): a card floating 8px in from the window's right and bottom, its top on the sheet's,
 * over a scrim that dims the whole window, the sidebar included (`.thread-panel` in threads.css; the geometry guard's
 * `floating` rule). A click on the scrim closes it; everything behind is inert while it is open and the focus comes
 * back when it goes. Esc is the pane's own (`useEscClose`): a pane with steps inside (search, then a thread) goes back a
 * step first. It slides in from the right and out again; a pane replacing another in the same commit just swaps.
 * `className` sizes it (`thread-panel--wide`, `tm-panel`, `dm-side--float`). `resizable`: the person does, by its left
 * edge (`PanelGrip`), one width for every such pane; it floats, so nothing behind it moves. `inAddress`: the URL holds
 * it open (a thread's `?thread=`, an agent's `?agent=`), so a history Back closes it by moving the URL
 * (`useBackCloses`). When `docked` is true on a desktop viewport, it mounts directly inside `.shell__pages` as a
 * resizable split column beside `.shell__main` with no overlay scrim (matching `.digest-pane`).
 * `container`: what it floats over when that is not the window, a dialog it opens from (a file over the viewer): it
 * hangs inside it, which keeps it in the dialog's focus and clicks, and its scrim dims only the dialog.
 */
export function SidePanel({
  label,
  railLabel,
  railIcon = "thread",
  onClose,
  className,
  panelRef,
  inAddress,
  resizable = false,
  container,
  docked = false,
  defaultPct = DEFAULT_THREAD_PANE_PCT,
  minPct = MIN_THREAD_PANE_PCT,
  maxPct = MAX_THREAD_PANE_PCT,
  storageKey = THREAD_PANE_STORAGE_KEY,
  children,
}: {
  label: string;
  /** Short vertical title shown when this docked split pane is collapsed into a 42px rail. */
  railLabel?: string;
  /** Icon shown in the collapsed 42px rail. */
  railIcon?: IconName;
  onClose: () => void;
  className?: string;
  panelRef?: RefObject<HTMLElement | null>;
  inAddress?: boolean;
  resizable?: boolean;
  container?: Element | undefined;
  docked?: boolean;
  defaultPct?: number;
  minPct?: number;
  maxPct?: number;
  storageKey?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const paneId = useId();
  const own = useRef<HTMLElement>(null);
  const ref = panelRef ?? own;
  const scrim = useRef<HTMLButtonElement>(null);
  const [panePct, setPanePct] = useState<number>(() => readSavedThreadPct(storageKey, defaultPct, minPct, maxPct));
  const [dragging, setDragging] = useState(false);
  const dock = useSplitDockState();
  // The desktop's reading pane: the sidebar keeps working beside it, so a conversation opens on the first click there
  // instead of the scrim eating it. The phone keeps the full-screen sheet (a dialog over the app).
  const wide = useMediaQuery("(min-width: 861px)");
  const wantsSplit = docked && wide && !container;
  const [pagesState, setPagesState] = useState<{ resolved: boolean; el: HTMLElement | null }>(() => {
    if (!wantsSplit || typeof document === "undefined") return { resolved: true, el: null };
    const found = document.querySelector<HTMLElement>(".shell__pages");
    return found ? { resolved: true, el: found } : { resolved: false, el: null };
  });
  useLayoutEffect(() => {
    if (!wantsSplit) {
      setPagesState((prev) => (prev.resolved && prev.el === null ? prev : { resolved: true, el: null }));
      return;
    }
    const found = document.querySelector<HTMLElement>(".shell__pages");
    setPagesState((prev) => (prev.resolved && prev.el === found ? prev : { resolved: true, el: found }));
  }, [wantsSplit]);
  const pagesEl = wantsSplit ? pagesState.el : null;
  const awaitingPages = wantsSplit && !pagesState.resolved;
  const isSplitDocked = Boolean(pagesEl);
  const effectiveRailLabel = railLabel || label;

  useLayoutEffect(() => {
    if (!isSplitDocked) return;
    registerDockedPane(paneId, effectiveRailLabel, railIcon);
    return () => {
      unregisterDockedPane(paneId);
    };
  }, [isSplitDocked, paneId, effectiveRailLabel, railIcon]);

  useLayoutEffect(() => {
    if (!isSplitDocked) return;
    updateDockedPaneLabel(paneId, effectiveRailLabel, railIcon);
  }, [isSplitDocked, paneId, effectiveRailLabel, railIcon]);

  const paneEntry = dock.panes.find((p) => p.id === paneId);
  const paneCollapsed = Boolean(isSplitDocked && paneEntry?.collapsed);
  const mainCollapsed = Boolean(isSplitDocked && dock.mainCollapsed);
  const canCollapseSelf = Boolean(isSplitDocked && dock.canCollapsePane(paneId));
  const isFirstDockedPane = dock.panes[0]?.id === paneId;

  const splitControl = useMemo<SplitPaneControl>(
    () => ({
      split: isSplitDocked,
      mainCollapsed,
      toggleMainCollapsed: toggleMainPaneCollapsed,
      setMainCollapsed: setMainPaneCollapsed,
      collapsed: paneCollapsed,
      canCollapse: canCollapseSelf,
      toggleCollapsed: () => toggleDockedPaneCollapsed(paneId),
      paneCount: dock.panes.length,
    }),
    [isSplitDocked, mainCollapsed, paneCollapsed, canCollapseSelf, paneId, dock.panes.length],
  );
  const modal = !isSplitDocked && (!wide || Boolean(container));
  useModalSheet(ref, ".thread-panel__scrim", { modal, enabled: !isSplitDocked && !awaitingPages });
  useLayoutEffect(() => {
    if (awaitingPages) return;
    if (isSplitDocked) {
      // Close any open digest split pane so the two docked columns never stack side-by-side.
      window.dispatchEvent(new CustomEvent("digest-pane:open", { detail: "__thread_panel__" }));
      return;
    }
    const panel = ref.current;
    const dim = scrim.current;
    if (takeOverLeaving([panel, dim])) for (const el of [panel, dim]) el?.setAttribute("data-swap", "");
    return () => {
      // The grip takes the person's width with it: the copy that plays the exit keeps the one it closed at.
      if (resizable && panel) panel.style.width = `${panel.offsetWidth}px`;
      leaveAnimated([dim, panel]);
      if (resizable && panel) panel.style.width = "";
    };
  }, [ref, resizable, isSplitDocked, awaitingPages]);
  // A non-modal pane dims the work area only: the scrim starts at the sidebar's right edge and follows its width.
  useLayoutEffect(() => {
    const dim = scrim.current;
    const nav = document.querySelector<HTMLElement>(".sidebar");
    if (isSplitDocked || modal || !dim || !nav) {
      if (dim) dim.style.removeProperty("left");
      return;
    }
    const place = () => {
      dim.style.left = `${Math.max(0, Math.round(nav.getBoundingClientRect().right))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(nav);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      dim.style.removeProperty("left");
    };
  }, [modal, isSplitDocked]);
  // Landing: what is inside rises in turn (threads.css), replies that load meanwhile too; after it, rows just appear.
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel || isSplitDocked || panel.hasAttribute("data-swap")) return;
    panel.setAttribute("data-landing", "");
    let stop = () => {};
    const timer = setTimeout(() => {
      stop = endLanding(panel);
    }, LANDING_MS);
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [ref, isSplitDocked]);

  const onGripDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pagesEl) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onGripMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging || !pagesEl) return;
    const rect = pagesEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    setPanePct(clampThreadPct(((rect.right - e.clientX) / rect.width) * 100, minPct, maxPct));
  };
  const onGripUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    try {
      window.localStorage.setItem(storageKey, String(panePct));
    } catch {
      // Ignore storage failures.
    }
  };

  if (awaitingPages) return null;

  if (isSplitDocked && pagesEl) {
    const showGrip = !mainCollapsed && dock.expandedPaneCount === 1;
    const mainRailNode =
      isFirstDockedPane && mainCollapsed ? (
        <CollapsedPaneRail
          side="left"
          label={dock.mainMeta?.label ?? t("threads.side.showMessagesShort")}
          icon={dock.mainMeta?.kind === "dm" ? "message" : "channel"}
          agentId={dock.mainMeta?.agentId}
          avatarName={dock.mainMeta?.avatarName}
          autoCollapsed={dock.mainAutoCollapsed}
          onExpand={() => setMainPaneCollapsed(false)}
        />
      ) : null;

    if (paneCollapsed) {
      return createPortal(
        <>
          {mainRailNode}
          <CollapsedPaneRail
            side="right"
            label={effectiveRailLabel}
            icon={railIcon}
            className={cx("thread-panel thread-panel--split", className)}
            onExpand={() => setDockedPaneCollapsed(paneId, false)}
            onClose={onClose}
          />
        </>,
        pagesEl,
      );
    }

    return createPortal(
      <>
        {mainRailNode}
        <aside
          ref={ref}
          tabIndex={-1}
          className={cx("thread-panel thread-panel--split", className)}
          aria-label={label}
          data-in-address={inAddress ? "" : undefined}
          data-dragging={dragging || undefined}
          data-main-collapsed={mainCollapsed ? "true" : undefined}
          data-multi-split={dock.panes.length >= 2 ? "true" : undefined}
          style={{ "--thread-pane-w": `${panePct}%` } as CSSProperties}
        >
          {showGrip && (
            <div
              className="digest-pane__grip thread-panel__grip"
              aria-hidden="true"
              onPointerDown={onGripDown}
              onPointerMove={onGripMove}
              onPointerUp={onGripUp}
              onPointerCancel={onGripUp}
            />
          )}
          <SplitPaneContext.Provider value={splitControl}>{children}</SplitPaneContext.Provider>
        </aside>
      </>,
      pagesEl,
    );
  }

  // In <body>: `fixed` is the window's whatever the page does (a page's entrance holds a transform that would keep the
  // scrim off the sidebar), and everything else, #root, goes inert under it.
  return createPortal(
    <>
      <button
        ref={scrim}
        type="button"
        className="thread-panel__scrim"
        tabIndex={-1}
        aria-label={t("common.close")}
        data-scoped={modal ? undefined : ""}
        onClick={onClose}
      />
      <aside
        ref={ref}
        tabIndex={-1}
        className={cx("thread-panel", resizable && "thread-panel--sized", className)}
        aria-label={label}
        data-in-address={inAddress ? "" : undefined}
      >
        {children}
        {resizable && (
          <PanelGrip
            work={document.body}
            dock={PANE_DOCK}
            label={t("sideColumn.resize")}
            hint={t("live.conversation.resizeHint")}
            className="thread-panel__grip"
          />
        )}
      </aside>
    </>,
    container ?? document.body,
  );
}
