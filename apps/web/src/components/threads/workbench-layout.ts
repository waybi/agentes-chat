/*
 * The topics workbench's three widths, by the main area it has (`.topic-workbench`'s clientWidth).
 * This helper only decides the tier and holds the numbers for tests: the pixels themselves still come from
 * CSS, which mirrors them (`topic-workbench.css` for the list, `topic-drawer.css` for the drawer).
 * Change a number here and change it there too, or the test and the screen drift apart.
 */

/** Under this main width the drawer covers the topic instead of standing beside it. */
export const NARROW_COLUMNS = 1200;
/** From this main width the drawer keeps the wide five-column layout. */
export const FIVE_COLUMNS = 1360;
/** The topic detail never goes under this in a docked tier. */
export const DETAIL_MIN = 360;
/** The list's docked column: see `topic-workbench.css` (`clamp(300px, 34%, 360px)`); at 1200+ the 34% is already capped. */
export const LIST_MIN = 300;
export const LIST_MAX = 360;
export const LIST_RATIO = 0.34;
/** The docked drawer's width, both docked tiers, fixed: the prototype's `.drawer` (see `topic-drawer.css`). */
export const DRAWER_WIDTH = 360;

export type WorkbenchTier = "over" | "narrow" | "five";

export interface WorkbenchColumns {
  tier: WorkbenchTier;
  /** The list column's width. */
  list: number;
  /** The drawer's width (0 when it covers). */
  drawer: number;
  /** What the topic detail keeps: the main width minus the other columns. */
  detail: number;
}

const clamp = (min: number, value: number, max: number) => Math.min(max, Math.max(min, value));
const listAt = (width: number) => clamp(LIST_MIN, width * LIST_RATIO, LIST_MAX);

/**
 * The three columns at a main width: cover under 1200, a drawer beside the topic from 1200 (a narrowed list column
 * first, the wide five-column layout from 1360). In both docked tiers the drawer keeps its fixed 360 and the three sum
 * to the width (no horizontal scroll), the detail keeping DETAIL_MIN well above it: 1200 gives 360 + 480 + 360, 1280
 * gives 360 + 560 + 360, 1360 gives 360 + 640 + 360.
 */
export function workbenchColumns(width: number): WorkbenchColumns {
  if (!Number.isFinite(width) || width <= 0) return { tier: "over", list: LIST_MAX, drawer: 0, detail: 0 };
  if (width < NARROW_COLUMNS) {
    const list = listAt(width);
    return { tier: "over", list, drawer: 0, detail: width - list };
  }
  return {
    tier: width < FIVE_COLUMNS ? "narrow" : "five",
    list: LIST_MAX,
    drawer: DRAWER_WIDTH,
    detail: width - LIST_MAX - DRAWER_WIDTH,
  };
}
