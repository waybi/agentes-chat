import { cx } from "@agenteschat/ui";
import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@/components/NavDrawer";
import { useModalSheet } from "@/hooks/useModalSheet";
import { endLanding, leaveAnimated, takeOverLeaving } from "@/lib/leave";

/** How long rows arriving in a pane that just opened still rise in turn (a thread's replies loading after it lands). */
const LANDING_MS = 1200;

/**
 * Every side pane (a thread, search's results, an agent's page, a task's conversation or steps, Auditoria's details, a
 * DM's side on a narrow window): a card floating 8px in from the window's right and bottom, its top on the sheet's,
 * over a scrim that dims the work area (`.thread-panel` in threads.css; the geometry guard's `floating` rule). On the
 * phone the scrim covers the whole window and everything behind is inert; on a wide window the sidebar stays live and
 * a click there opens its conversation at once — the scrim starts at the sidebar's right edge and the pane does not
 * take the focus. A click on the scrim closes it; Esc is the pane's own (`useEscClose`): a pane with steps inside
 * (search, then a thread) goes back a step first. It slides in from the right and out again; a pane replacing another
 * in the same commit just swaps.
 * `className` sizes it (`thread-panel--wide`, `tm-panel`, `dm-side--float`). `inAddress`: the URL holds it open (a
 * thread's `?thread=`, an agent's `?agent=`), so a history Back closes it by moving the URL (`useBackCloses`).
 * `container`: what it floats over when that is not the window, a dialog it opens from (a file over the viewer): it
 * hangs inside it, which keeps it in the dialog's focus and clicks, and its scrim dims only the dialog.
 */
export function SidePanel({
  label,
  onClose,
  className,
  panelRef,
  inAddress,
  container,
  children,
}: {
  label: string;
  onClose: () => void;
  className?: string;
  panelRef?: RefObject<HTMLElement | null>;
  inAddress?: boolean;
  container?: Element | undefined;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const own = useRef<HTMLElement>(null);
  const ref = panelRef ?? own;
  const scrim = useRef<HTMLButtonElement>(null);
  // The desktop's reading pane: the sidebar keeps working beside it, so a conversation opens on the first click there
  // instead of the scrim eating it. The phone keeps the full-screen sheet (a dialog over the app).
  const wide = useMediaQuery("(min-width: 861px)");
  const modal = !wide || Boolean(container);
  useModalSheet(ref, ".thread-panel__scrim", { modal });
  useLayoutEffect(() => {
    const panel = ref.current;
    const dim = scrim.current;
    if (takeOverLeaving([panel, dim])) for (const el of [panel, dim]) el?.setAttribute("data-swap", "");
    return () => leaveAnimated([dim, panel]);
  }, [ref]);
  // A non-modal pane dims the work area only: the scrim starts at the sidebar's right edge and follows its width.
  useLayoutEffect(() => {
    const dim = scrim.current;
    const nav = document.querySelector<HTMLElement>(".sidebar");
    if (modal || !dim || !nav) {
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
  }, [modal]);
  // Landing: what is inside rises in turn (threads.css), replies that load meanwhile too; after it, rows just appear.
  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel || panel.hasAttribute("data-swap")) return;
    panel.setAttribute("data-landing", "");
    let stop = () => {};
    const timer = setTimeout(() => {
      stop = endLanding(panel);
    }, LANDING_MS);
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [ref]);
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
        className={cx("thread-panel", className)}
        aria-label={label}
        data-in-address={inAddress ? "" : undefined}
      >
        {children}
      </aside>
    </>,
    container ?? document.body,
  );
}
