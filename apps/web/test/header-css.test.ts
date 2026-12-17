import { expect, test } from "bun:test";
import { atRule, builtCss, declarations, topLevel } from "./built-css";

test("the channel header's tools are 32px floating glass controls with centered model picker and circular avatar fusion, and a phone keeps the search as an icon", async () => {
  const css = await builtCss(
    "src/styles.css",
    "src/components/channel-header.css",
    "src/components/stretch-status-pill.css",
    "src/components/search/search.css",
  );
  const shipped = topLevel(css);
  const phone = atRule(css, "@media (max-width: 760px)");
  const last = (sheet: string, selector: string, property: string) =>
    declarations(sheet, selector)
      .filter(([p]) => p === property)
      .at(-1)?.[1];

  // The tools are independent 32px floating frosted-glass circular buttons spaced 6px apart.
  expect(last(shipped, ".channel__acts", "gap")).toBe("6px");
  expect(last(shipped, ".channel__acts", "padding")).toBe("0");
  expect(last(shipped, ".channel__acts", "border-radius")).toBe("0");
  expect(last(shipped, ".channel__acts", "background")).toBe("0 0");
  expect(last(shipped, ".channel__acts>.ac-btn", "height")).toBe("var(--control-h-sm)");
  expect(last(shipped, ".channel__acts>.ac-btn", "border-radius")).toBe("var(--radius-full)");
  expect(last(shipped, ".channel__acts>.ac-btn", "background")).toBe("var(--glass-float-bg)");
  expect(last(shipped, ".channel__acts>.ac-btn.ac-btn--icon", "width")).toBe("var(--control-h-sm)");
  // Stretch status pill: unified 32px floating glass pill.
  expect(last(shipped, ".stretch-pill", "height")).toBe("var(--control-h-sm)");
  expect(last(shipped, ".stretch-pill", "background")).toBe("var(--glass-float-bg)");
  // Model picker pill: 32px height, vertically centered, child vertical translate reset, and collapses to a 32px circle when busy.
  expect(last(shipped, ".channel__acts>.mp-trigger.channel__brain", "height")).toBe("var(--control-h-sm)");
  expect(last(shipped, ".channel__acts>.mp-trigger.channel__brain", "align-items")).toBe("center");
  expect(last(shipped, ".channel__acts>.mp-trigger.channel__brain>:not(.mp-label__text)", "translate")).toBe("none");
  expect(
    last(shipped, ".channel__acts:has(>.stretch-pill,>.tm-pill)>.mp-trigger.channel__brain", "width"),
  ).toBe("var(--control-h-sm)");
  expect(
    last(shipped, ".channel__acts:has(>.stretch-pill,>.tm-pill)>.mp-trigger.channel__brain", "padding"),
  ).toBe("0");
  // DM who pill: 32px height, concentric 24px circular avatar, locked title, and single-line ellipsis topic without overlap.
  expect(last(shipped, ".channel__line:has(>.channel__views)>.dm-who", "height")).toBe("var(--control-h-sm)");
  expect(last(shipped, ".channel__line:has(>.channel__views)>.dm-who", "overflow")).toBe("hidden");
  expect(last(shipped, ".channel__line:has(>.channel__views)>.dm-who>.dm-who__text>.channel__title", "flex")).toBe(
    "none",
  );
  expect(
    last(shipped, ".channel__line:has(>.channel__views)>.dm-who>.dm-who__text>.channel__topic", "text-overflow"),
  ).toBe("ellipsis");
  expect(last(shipped, ".channel__line:has(>.channel__views)>.dm-who>.dm-who__text>:first-child", "width")).toBe("24px");
  expect(last(shipped, ".channel__line:has(>.channel__views)>.dm-who>.dm-who__text>:first-child", "height")).toBe("24px");
  expect(
    last(shipped, ".channel__line:has(>.channel__views)>.dm-who>.dm-who__text>:first-child", "border-radius"),
  ).toBe("var(--radius-full)");
  // At rest no plate and quiet words; hover shows the plate every icon button shows; held on, the system's accent.
  expect(last(shipped, ".ac-btn--tool", "background")).toBe("0 0");
  expect(last(shipped, ".ac-btn--tool", "color")).toBe("var(--muted)");
  expect(last(shipped, ".ac-btn--tool:hover", "background")).toBe("var(--plate)");
  expect(last(shipped, ".ac-btn--tool:hover", "color")).toBe("var(--ink)");
  expect(last(shipped, ".ac-btn--tool[aria-pressed=true]", "background")).toBe("var(--accent-soft)");
  expect(last(shipped, ".ac-btn--tool[aria-pressed=true]", "color")).toBe("var(--accent)");
  // A 28 box, round, never squeezed.
  expect(last(shipped, ".ac-btn--xs", "height")).toBe("var(--control-h-xs)");
  expect(last(shipped, ".ac-btn--xs.ac-btn--icon", "width")).toBe("var(--control-h-xs)");
  expect(last(shipped, ".ac-btn--tool", "border-radius")).toBe("var(--radius-full)");

  // The threads count: an ink pill in either theme (the page's color on the ink), never the header's own gray; the
  // kit's counter badge at the header's size.
  expect(last(shipped, ".channel__icon-count.ac-count", "background")).toBe("var(--ink)");
  expect(last(shipped, ".channel__icon-count.ac-count", "color")).toBe("var(--bg)");
  expect(last(shipped, ".channel__icon-count.ac-count", "font-weight")).toBe("700");
  expect(last(shipped, ".channel__icon-count.ac-count", "--count-fs")).toBe("var(--text-2xs)");
  expect(last(shipped, ".channel__icon-count.ac-count", "box-shadow")).toBe("0 0 0 2px var(--glass-ctl)");

  // The name and the glyphs are an action line: the glyphs go under a name that can't keep its row beside them, and
  // the name wraps whole, never cut. The topic beside it never widens the line: the name alone sets where they go.
  // The minifier writes `1 1 0%` as `1`.
  expect(last(shipped, ".channel__line", "flex")).toBe("1");
  // On a phone the nav toggle stays on the name's first row.
  expect(last(phone, ".channel__header:has(>.channel__line)", "align-items")).toBe("flex-start");
  expect(last(phone, ".channel__head-text", "padding-block")).toContain("var(--control-h-md)");
  const name = ".channel__head-text .channel__title>span";
  expect(last(shipped, name, "text-overflow")).toBeUndefined();
  expect(last(shipped, name, "white-space")).toBeUndefined();
  expect(last(shipped, name, "overflow-wrap")).toBe("anywhere");
  expect(last(shipped, ".channel__head-text", "height")).toBeUndefined();
  expect(last(shipped, ".channel__head-text .channel__topic", "contain")).toBe("inline-size");
  expect(last(shipped, ".channel__head-text .channel__topic", "overflow")).toBe("hidden");
  // Its one line decides whether it fits; on the hidden line it shrinks to the box, cut there out of sight.
  expect(last(shipped, ".channel__head-text .channel__topic>span", "flex")).toBe("0 auto");
  expect(last(shipped, ".channel__head-text .channel__topic>span", "min-width")).toBe("0");
  expect(last(shipped, ".channel__head-text .channel__topic>span", "white-space")).toBe("nowrap");
  expect(last(shipped, ".channel__head-text .channel__topic>span", "text-overflow")).toBe("ellipsis");

  // The field: a soft floating glass plate with no line at rest, and it grows while it is used.
  expect(last(shipped, ".channel__search.search-box", "width")).toBe("220px");
  expect(last(shipped, ".channel__search.search-box:focus-within", "width")).toBe("300px");
  // Short of room the open field gives way, never the model's chip beside it (its words would wrap).
  expect(last(shipped, ".channel__acts>.channel__search.search-box", "min-width")).toBe("120px");
  expect(last(shipped, ".channel__acts:has(>.channel__search)>:not(.channel__search)", "flex-shrink")).toBe("0");
  expect(last(shipped, ".channel__search .search-box__field", "background")).toBe("var(--glass-float-bg)");
  // The minifier writes `transparent` as `#0000`.
  expect(last(shipped, ".channel__search .search-box__field", "border-color")).toBe("#0000");
  // The topic follows the title with no line between them.
  expect(last(shipped, ".channel__head-text .channel__topic", "border-left")).toBeUndefined();
  expect(last(shipped, ".channel__head-text .channel__topic>span", "border-left")).toBeUndefined();
  expect(last(shipped, ".channel__head-text .channel__topic>span", "color")).toBe("var(--muted)");

  // A phone: the topic, pins, settings and the field go; the search is an icon that opens a sheet.
  expect(last(phone, ".channel__head-text .channel__topic", "display")).toBe("none");
  expect(last(phone, ".channel__acts>.channel__search", "display")).toBe("none");
  // The cog stays when there is no members sheet to move it into.
  expect(last(phone, ".channel__acts:has(.channel__members-toggle)>.channel__cog", "display")).toBe("none");
  // The icon shows at every width (the field opens in its place): nothing hides it.
  expect(last(shipped, ".channel__search-icon.ac-btn", "display")).toBeUndefined();
  expect(last(phone, ".channel__search-icon.ac-btn", "display")).toBeUndefined();

  // A search hit has its own cool mark, from the info color, never a mention's tan.
  expect(last(shipped, "[data-theme=light]", "--search-hit")).toContain("var(--info)");
  expect(last(shipped, "[data-theme=dark]", "--search-hit")).toContain("var(--info)");
  expect(last(shipped, ".search-hit__mark", "background")).toBe("var(--search-hit)");
});
