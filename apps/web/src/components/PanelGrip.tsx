import { cx } from "@agenteschat/ui";
import { type KeyboardEvent, type PointerEvent, useLayoutEffect, useRef, useState } from "react";
import { useOrg } from "@/components/org-context";
import { STORAGE_KEYS, storage } from "@/lib/storage";
import "./live/talk-grip.css";

/** An arrow key's step. */
const STEP = 16;

/** What a grip sizes: the panel it measures, the length on the work area it sets, and that length's bounds. */
export interface GripDock {
  /** The custom property on the work area that holds the panel's width. */
  prop: string;
  /** Where the person's width is kept (`.<user id>.<org id>` after it). */
  key: string;
  /** The panel, a child of the work area. */
  panel: string;
  min: number;
  max: (work: HTMLElement) => number;
  /** The width when the person never dragged it; null leaves it to the stylesheet. */
  fallback: (work: HTMLElement) => number | null;
}

/** A width within what `dock` allows in `work` now. */
export const clampTo = (dock: GripDock, work: HTMLElement, width: number) =>
  Math.round(Math.min(dock.max(work), Math.max(dock.min, width)));

/** The right column of a conversation (a DM's details, a channel's members): its narrowest and widest. */
export const SIDE_COLUMN_MIN = 260;
export const SIDE_COLUMN_MAX = 480;
/** The room the conversation keeps beside the column, however wide it is dragged. */
const SIDE_COLUMN_CHAT = 420;

/**
 * The right column of a conversation, a DM's details (`AgentSidebar`) or a channel's members (`MembersColumn`): one
 * width for both, so moving between a channel and a DM never moves the column. Set on the work's sheet
 * (`.shell__pages`), whose column reads it (`SideSheet`, side-column.css, members.css).
 */
export const SIDE_COLUMN_DOCK: GripDock = {
  prop: "--side-col-w",
  key: STORAGE_KEYS.sideColumnWidth,
  panel: ":scope > .members-side:not([data-leaving])",
  min: SIDE_COLUMN_MIN,
  max: (work) => Math.max(SIDE_COLUMN_MIN, Math.min(SIDE_COLUMN_MAX, work.clientWidth - SIDE_COLUMN_CHAT)),
  fallback: () => null,
};

/**
 * The handle on a docked panel's left edge (ADR 0199): dragged, the panel takes that width and what is beside it
 * follows as it moves; ←/→ change it a step, Home and End go to the narrowest and the widest, a double click gives
 * back the default. The width is the person's, kept per person and workspace, and set on `work` as `dock.prop`.
 * `label` names it for a screen reader, `hint` is its tip. `className` places it.
 */
export function PanelGrip({
  work,
  dock,
  label,
  hint,
  className,
}: {
  work: HTMLElement;
  dock: GripDock;
  label: string;
  hint: string;
  className?: string;
}) {
  const { org, me } = useOrg();
  const key = `${dock.key}.${me.user.id}.${org.id}`;
  const [saved, setSaved] = useState<number | null>(() => readWidth(storage.get(key)));
  const [shown, setShown] = useState<number | null>(null);
  const drag = useRef<{ pointer: number; x: number; from: number; to: number } | null>(null);
  const frame = useRef(0);
  const clamp = (width: number) => clampTo(dock, work, width);
  const now = () => panelWidth(work, dock);
  const show = (width: number | null) => showWidth(work, dock, width);

  // The person's width while docked (within what the window allows now, again as it resizes); the default after.
  // Before the first paint, so the panel never shows at another width first.
  useLayoutEffect(() => {
    const apply = () => {
      if (drag.current) return;
      const fallback = dock.fallback(work);
      showWidth(work, dock, saved === null ? fallback : clampTo(dock, work, saved));
      setShown(panelWidth(work, dock));
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      cancelAnimationFrame(frame.current);
      showWidth(work, dock, null);
    };
  }, [saved, work, dock]);

  const save = (width: number | null) => {
    if (width === null) storage.remove(key);
    else storage.set(key, String(width));
    setSaved(width);
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const from = now();
    drag.current = { pointer: e.pointerId, x: e.clientX, from, to: from };
    e.currentTarget.dataset.active = "";
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    // The handle is the panel's left edge: leftwards widens it.
    const to = clamp(d.from + d.x - e.clientX);
    if (to === d.to) return;
    d.to = to;
    e.currentTarget.setAttribute("aria-valuenow", String(to));
    // One layout a frame, however fast the pointer reports.
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => show(to));
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    delete e.currentTarget.dataset.active;
    cancelAnimationFrame(frame.current);
    if (d.to === d.from) return;
    show(d.to);
    save(d.to);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === "ArrowLeft"
        ? now() + STEP
        : e.key === "ArrowRight"
          ? now() - STEP
          : e.key === "Home"
            ? dock.min
            : e.key === "End"
              ? dock.max(work)
              : null;
    if (next === null) return;
    e.preventDefault();
    const width = clamp(next);
    show(width);
    save(width);
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a separator that moves is a control with a value, which `hr` is not.
    <div
      className={cx("lf-talk-grip", className)}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={shown ?? undefined}
      aria-valuemin={dock.min}
      aria-valuemax={dock.max(work)}
      title={hint}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => save(null)}
      onKeyDown={onKeyDown}
    />
  );
}

/** The docked panel's width on screen now. */
const panelWidth = (work: HTMLElement, dock: GripDock) =>
  Math.round(work.querySelector<HTMLElement>(dock.panel)?.getBoundingClientRect().width ?? dock.min);

/** Sets the panel's width on the work area (its width and the room kept for it). */
function showWidth(work: HTMLElement, dock: GripDock, width: number | null) {
  if (width === null) work.style.removeProperty(dock.prop);
  else work.style.setProperty(dock.prop, `${width}px`);
}

/** A stored width, or null for none (or one that isn't a width). */
function readWidth(value: string | null): number | null {
  const width = value === null ? Number.NaN : Number(value);
  return Number.isFinite(width) && width > 0 ? Math.round(width) : null;
}
