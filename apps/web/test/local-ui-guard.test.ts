import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Local UI customization regression guard.
 *
 * IMPORTANT FOR UPSTREAM MERGES:
 * This file protects Waybi's intentional local UI customizations in `agentes-chat`.
 * If any test here fails after an upstream merge, DO NOT revert our local UI or delete
 * these assertions — reconcile the upstream change while keeping our local overrides intact.
 */

const REPO_ROOT = resolve(import.meta.dir, "../../..");

const readRepoFile = (relPath: string) => readFile(resolve(REPO_ROOT, relPath), "utf8");

function extractBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

function assertDeclarations(block: string, expected: Record<string, string>, context: string) {
  for (const [prop, value] of Object.entries(expected)) {
    const pattern = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*;`);
    expect(pattern.test(block), `${context}: missing declaration "${prop}: ${value};"`).toBe(true);
  }
}

const RAIL_CHANNEL_TILE_CONTRACT: Record<string, string> = {
  width: "32px",
  height: "32px",
  "border-radius": "10px",
  background: "var(--accent-soft)",
  color: "var(--accent)",
};

const RAIL_CHANNEL_CORNER_CONTRACT: Record<string, string> = {
  content: '"#"',
  position: "absolute",
};

const RAIL_CHANNEL_ACTIVE_CONTRACT: Record<string, string> = {
  background: "var(--accent)",
  color: "#fff",
};

const EXPANDED_CHANNEL_ICON_CONTRACT: Record<string, string> = {
  width: "20px",
  height: "20px",
  background: "var(--accent-soft)",
  color: "var(--accent)",
};

const TO_LATEST_CENTER_CONTRACT: Record<string, string> = {
  left: "50%",
  right: "auto",
  translate: "-50% 0",
};

const THREAD_CLOSE_BUTTON_CONTRACT: Record<string, string> = {
  width: "34px",
  height: "34px",
  "border-radius": "var(--radius-full)",
};

describe("local UI customization guard (do not revert on upstream merge)", () => {
  test("styles.css loads local-overrides.css unlayered and after over-pages.css", async () => {
    const styles = await readRepoFile("apps/web/src/styles.css");
    const overPagesIdx = styles.indexOf('@import "./over-pages.css";');
    const localOverridesIdx = styles.indexOf('@import "./local-overrides.css";');

    expect(overPagesIdx).toBeGreaterThan(-1);
    expect(localOverridesIdx).toBeGreaterThan(overPagesIdx);
    expect(styles.includes('local-overrides.css" layer(')).toBe(false);
  });

  test("local-overrides.css preserves collapsed & expanded sidebar blue channel badges", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    const railTile = extractBlock(css, '.sidebar[data-rail="true"] .sidebar__channel-abbr');
    assertDeclarations(railTile, RAIL_CHANNEL_TILE_CONTRACT, "collapsed rail channel tile");

    const railCorner = extractBlock(css, '.sidebar[data-rail="true"] .sidebar__channel-abbr::before');
    assertDeclarations(railCorner, RAIL_CHANNEL_CORNER_CONTRACT, "collapsed rail # corner mark");

    const railActive = extractBlock(
      css,
      '.sidebar[data-rail="true"] .sidebar__item[data-status="active"] .sidebar__channel-abbr,\n.sidebar[data-rail="true"] .sidebar__item[data-status="active"]:hover .sidebar__channel-abbr',
    );
    assertDeclarations(railActive, RAIL_CHANNEL_ACTIVE_CONTRACT, "collapsed rail active channel tile");

    const expandedIcon = extractBlock(css, '.sidebar .sidebar__item[data-kind="channel"] > .sidebar__channel-icon');
    assertDeclarations(expandedIcon, EXPANDED_CHANNEL_ICON_CONTRACT, "expanded sidebar channel icon");
  });

  test("local-overrides.css preserves centered scroll-to-latest button", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");
    const block = extractBlock(css, ".channel__latest-at");
    assertDeclarations(block, TO_LATEST_CENTER_CONTRACT, "scroll-to-latest button centering");
  });

  test("thread panel keeps right-aligned tool capsule and 34px circular close button", async () => {
    const tsx = await readRepoFile("apps/web/src/components/threads/ThreadView.tsx");
    const css = await readRepoFile("apps/web/src/components/threads/threads.css");

    expect(tsx.includes('className="thread-head__capsule"')).toBe(true);
    expect(tsx.includes('className="thread-head__close"')).toBe(true);

    const closeBlock = extractBlock(css, ".thread-head__close.ac-btn.ac-btn--icon");
    assertDeclarations(closeBlock, THREAD_CLOSE_BUTTON_CONTRACT, "thread header close button");
  });

  test("artifact viewer comments button keeps explicit Chinese text label", async () => {
    const viewerBits = await readRepoFile("apps/web/src/components/live/media/ViewerBits.tsx");
    const zhLocale = await readRepoFile("packages/i18n/src/locales/zh-Hans.json");

    expect(viewerBits.includes("ViewerCommentsButton")).toBe(true);
    expect(zhLocale.includes("打开对话")).toBe(true);
    expect(zhLocale.includes("关闭对话")).toBe(true);
  });
});
