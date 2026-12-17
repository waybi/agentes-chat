import { type RefObject, useEffect, useState } from "react";
import { queryVisible } from "@/lib/activity-dom";

/** The opener of a sheet that just went, for one taking its place in the same commit (opened from inside it). */
let handedOver: HTMLElement | null = null;

/** What floats over every sheet, in <body>, and stays in reach while one is open: the toasts and the notices' island. */
const OVER_SHEETS = ".ac-toasts, .ni-wrap";

/**
 * A sheet over the page: while it is mounted, focus is inside it and everything behind it is inert, except the elements
 * matching `keep` (its scrim, which closes it) and what floats over every sheet (`OVER_SHEETS`). When it goes, focus
 * returns to what had it before, unless something else already took it (a panel the sheet opened). A sheet that
 * replaced another (Ver perfil from a thread) was opened from inside it, gone by then: the focus goes back to what
 * opened the first. Nothing left of either (a popover's row): the conversation's composer, as Esc does (`useEscClose`).
 *
 * `modal: false` is the desktop's reading pane: only the work area goes inert, so the sidebar keeps taking clicks (a
 * conversation opens on the first one instead of the scrim swallowing it), and the focus is left where it was — Esc and
 * the panel's own buttons close it, as any other pane. The phone keeps the full-screen sheet.
 */
export function useModalSheet(
  sheet: RefObject<HTMLElement | null>,
  keep?: string,
  options?: { modal?: boolean; enabled?: boolean },
) {
  const modal = options?.modal ?? true;
  const enabled = options?.enabled ?? true;
  // Read on the first render, before a field inside takes the focus (`autoFocus`). The page itself (a sheet the URL
  // opened, after a menu let the focus go) is no opener: the one it replaced, or the composer, is.
  const [opener] = useState(() => {
    const now = document.activeElement;
    return now instanceof HTMLElement && now !== document.body ? now : null;
  });
  useEffect(() => {
    if (!enabled) return;
    const el = sheet.current;
    if (!el) return;
    if (!modal) {
      // Just what the pane covers: the work area, never the sidebar. No work area (a test's DOM): nothing goes
      // inert—never the whole app, which would leave every click unanswered.
      const work = document.querySelector<HTMLElement>(".shell__work");
      const was = work?.inert ?? false;
      if (work) work.inert = true;
      // The pane still takes the focus when it opens (its caller may hand it back on close): the sidebar stays
      // clickable, so a click there moves focus out and closing then leaves it where the person put it.
      if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
      return () => {
        if (work) work.inert = was;
        // Closing it (its scrim, its own close button) must not leave focus on <body> or inside the gone pane.
        const now = document.activeElement;
        const lost =
          !now ||
          now === document.body ||
          !now.isConnected ||
          el.contains(now) ||
          Boolean(keep && now instanceof Element && now.closest(keep));
        if (lost) {
          const back = opener?.isConnected ? opener : document.querySelector<HTMLElement>('[id^="composer-"]');
          back?.focus({ preventScroll: true });
        }
      };
    }
    const replaced = handedOver;
    const behind: HTMLElement[] = [];
    for (let node: HTMLElement | null = el; node && node !== document.body; node = node.parentElement) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const sib of Array.from(parent.children))
        if (
          sib !== node &&
          sib instanceof HTMLElement &&
          !sib.inert &&
          !sib.matches(OVER_SHEETS) &&
          !(keep && sib.matches(keep))
        )
          behind.push(sib);
    }
    for (const b of behind) b.inert = true;
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return () => {
      for (const b of behind) b.inert = false;
      const now = document.activeElement;
      const lost = !now || now === document.body || el.contains(now);
      const back = opener?.isConnected ? opener : replaced?.isConnected ? replaced : null;
      if (lost) (back ?? queryVisible<HTMLElement>('[id^="composer-"]'))?.focus({ preventScroll: true });
      handedOver = back;
      queueMicrotask(() => {
        if (handedOver === back) handedOver = null;
      });
    };
  }, [sheet, keep, opener, modal, enabled]);
}
