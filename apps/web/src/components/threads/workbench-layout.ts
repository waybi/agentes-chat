/*
 * The topics workbench's three widths, by the main area it has (`.topic-workbench`'s clientWidth).
 * This helper only decides the tier and holds the numbers for tests: the pixels themselves still come from
 * CSS, which mirrors them (`topic-workbench.css` for the list, `topic-drawer.css` for the drawer).
 * Change a number here and change it there too, or the test and the screen drift apart.
 */

/** Under this main width the drawer covers the topic instead of standing beside it. */
export const NARROW_COLUMNS = 1200;
/** From this main width the drawer keeps the wide five-column clamp. */
export const FIVE_COLUMNS = 1360;
/** The topic detail never goes under this in a docked tier. */
export const DETAIL_MIN = 360;
/** The list's docked column: see `topic-workbench.css` (`clamp(300px, 34%, 360px)`); at 1200+ the 34% is already capped. */
export const LIST_MIN = 300;
export const LIST_MAX = 360;
export const LIST_RATIO = 0.34;
/** The narrow drawer's clamp: see `topic-drawer.css` (`.topic-drawer--narrow`). */
export const NARROW_DRAWER_MIN = 360;
export const NARROW_DRAWER_RATIO = 0.4;
export const NARROW_DRAWER_MAX = 520;
/** The five-column drawer's clamp: see `topic-drawer.css` (`.topic-drawer--docked`). */
export const FIVE_DRAWER_MIN = 440;
export const FIVE_DRAWER_RATIO = 0.46;
export const FIVE_DRAWER_MAX = 820;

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
 * The three columns at a main width: cover under 1200, a narrowed drawer beside the topic from 1200, and the
 * wide five-column drawer from 1360. In the docked tiers the three sum to the width (no horizontal scroll) and
 * the detail keeps DETAIL_MIN: 1200 gives 360 + 480 + 360, 1280 gives 360 + 512 + 408, 1327 gives 360 + 520 + 447.
 */
export function workbenchColumns(width: number): WorkbenchColumns {
  if (!Number.isFinite(width) || width <= 0) return { tier: "over", list: LIST_MAX, drawer: 0, detail: 0 };
  if (width < NARROW_COLUMNS) {
    const list = listAt(width);
    return { tier: "over", list, drawer: 0, detail: width - list };
  }
  const list = LIST_MAX;
  const drawer =
    width < FIVE_COLUMNS
      ? clamp(NARROW_DRAWER_MIN, width * NARROW_DRAWER_RATIO, NARROW_DRAWER_MAX)
      : clamp(FIVE_DRAWER_MIN, width * FIVE_DRAWER_RATIO, FIVE_DRAWER_MAX);
  return {
    tier: width < FIVE_COLUMNS ? "narrow" : "five",
    list,
    drawer,
    detail: width - list - drawer,
  };
}
