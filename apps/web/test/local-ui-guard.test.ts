import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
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

const AGENT_MONOGRAM_BADGE_CONTRACT: Record<string, string> = {
  background: "linear-gradient(180deg, var(--av-top, #4f8ef7) 0%, var(--av-bottom, #2563eb) 100%)",
  color: "#ffffff",
  border: "none",
  "border-radius": "10px",
  contain: "layout",
};

const AGENT_MONOGRAM_TEXT_CONTRACT: Record<string, string> = {
  "font-size": "20px",
  "font-weight": "650",
};

const ORG_MONOGRAM_CONTRACT: Record<string, string> = {
  background: "var(--ink)",
  color: "var(--raised)",
  "font-weight": "700",
};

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
  width: "22px",
  height: "22px",
  margin: "0",
  "border-radius": "7px",
  background: "var(--accent-soft)",
  color: "var(--accent)",
};

const TO_LATEST_CENTER_CONTRACT: Record<string, string> = {
  left: "50%",
  right: "auto",
  translate: "-50% 0",
};

const THREAD_TOOL_BUTTON_CONTRACT: Record<string, string> = {
  width: "34px",
  height: "34px",
  "border-radius": "var(--radius-full)",
};

const THREAD_BELL_ACTIVE_CONTRACT: Record<string, string> = {
  background: "var(--accent)",
  color: "#ffffff",
};

const THREAD_CLOSE_BUTTON_CONTRACT: Record<string, string> = {
  width: "36px",
  height: "36px",
};

const CONSULT_WIDE_DIALOG_CONTRACT: Record<string, string> = {
  "--ac-dialog-width": "min(1680px, 88vw)",
  width: "min(var(--ac-dialog-width, 1680px), calc(100vw - 64px))",
  height: "calc(100dvh - 40px - var(--window-top))",
};

const CONSULT_MAXIMIZED_DIALOG_CONTRACT: Record<string, string> = {
  "--ac-dialog-width": "100vw",
  width: "calc(100vw - 16px)",
  height: "calc(100dvh - 16px - var(--window-top))",
};

const CONSULT_LIST_CANVAS_CONTRACT: Record<string, string> = {
  padding: "var(--space-4) var(--dialog-pad) var(--space-6)",
  background: "#f4f5f7",
};

const CONSULT_HEAD_BTN_CONTRACT: Record<string, string> = {
  height: "28px",
  "border-radius": "var(--radius-full)",
  "font-size": "var(--text-xs)",
};

const TOPIC_LIST_HIDDEN_CONTRACT: Record<string, string> = {
  display: "none",
};

const TOPIC_LIST_EXPAND_BTN_CONTRACT: Record<string, string> = {
  order: "0",
  flex: "none",
  "border-radius": "var(--radius-full)",
  "font-size": "var(--text-xs)",
};

const WORKBENCH_SPLIT_BOUNDS_CONTRACT: Record<string, string> = {
  "min-width": "min(420px, calc(100% - 280px))",
  "max-width": "min(78%, calc(100% - 280px))",
};

const WORKBENCH_SPLIT_RAIL_BOUNDS_CONTRACT: Record<string, string> = {
  "min-width": "min(420px, calc(100% - 322px))",
  "max-width": "min(78%, calc(100% - 322px))",
};

const OWN_BUBBLE_LIGHT_TOKEN_CONTRACT: Record<string, string> = {
  "--own-bubble": "#dfeeff",
};

const OWN_BUBBLE_DARK_TOKEN_CONTRACT: Record<string, string> = {
  "--own-bubble": "#1c3554",
};

const OWN_BUBBLE_LIGHT_TEXT_CONTRACT: Record<string, string> = {
  color: "#0b1f3a",
};

const OWN_BUBBLE_DARK_TEXT_CONTRACT: Record<string, string> = {
  color: "#edf5ff",
};

const FAST_SCROLL_SCROLLER_CONTRACT: Record<string, string> = {
  "-webkit-mask-image": "none",
  "mask-image": "none",
};

const FAST_SCROLL_ROW_CONTRACT: Record<string, string> = {
  "content-visibility": "visible",
  "contain-intrinsic-size": "none",
  contain: "style",
};

const FAST_SCROLL_FAR_CONTRACT: Record<string, string> = {
  "content-visibility": "auto",
};

const FAST_SCROLL_OFFSCREEN_COL_CONTRACT: Record<string, string> = {
  "content-visibility": "hidden",
  contain: "strict",
};

const SCROLL_COLUMN_CONTAINER_CUT_CONTRACT: Record<string, string> = {
  "container-name": "none",
};

const FAST_SCROLL_HEADER_NO_BLUR_CONTRACT: Record<string, string> = {
  "-webkit-backdrop-filter": "none",
  "backdrop-filter": "none",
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

  test("agents use solid vertical gradient white monograms and circular presence badges", async () => {
    const avatarTsx = await readRepoFile("packages/ui/src/components/Avatar.tsx");
    const presenceTsx = await readRepoFile("packages/ui/src/components/PresenceBadge.tsx");
    const profileTsx = await readRepoFile("apps/web/src/components/ProfilePhoto.tsx");
    const sidebarTsx = await readRepoFile("apps/web/src/components/Sidebar.tsx");
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    expect(avatarTsx.includes("function agentMonogram(")).toBe(true);
    expect(avatarTsx.includes('className="ac-avatar__monogram"')).toBe(true);
    expect(avatarTsx.includes("ac-avatar__canvas")).toBe(false);

    expect(presenceTsx.includes('className="ac-presence__base"')).toBe(true);
    expect(presenceTsx.includes("ac-presence__outline")).toBe(true);

    expect(profileTsx.includes("org-mark--mono")).toBe(true);
    expect(profileTsx.includes("<LogoMark")).toBe(false);
    expect(sidebarTsx.includes("<OrgMark logo={org.logo} name={org.name}")).toBe(true);

    const agentBadge = extractBlock(css, ".ac-avatar--agent,\n.ac-avatar.ac-avatar--framed.ac-avatar--agent");
    assertDeclarations(agentBadge, AGENT_MONOGRAM_BADGE_CONTRACT, "solid gradient agent monogram badge");

    const agentText = extractBlock(css, ".ac-avatar__monogram");
    assertDeclarations(agentText, AGENT_MONOGRAM_TEXT_CONTRACT, "enlarged agent monogram text");

    const orgMono = extractBlock(css, ".org-mark--mono");
    assertDeclarations(orgMono, ORG_MONOGRAM_CONTRACT, "workspace org monogram");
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
    assertDeclarations(expandedIcon, EXPANDED_CHANNEL_ICON_CONTRACT, "expanded sidebar 22x22 channel icon");

    // Spacious left sidebar list rhythm (34px faces in detailed expanded mode, 12px icon-text gap, 35px single/channel rows, compact & rail isolation, 16px AA red face count badge)
    const sidebarTokens = extractBlock(css, 'html .sidebar:not([data-rail="true"]):not([data-list="compact"])');
    assertDeclarations(
      sidebarTokens,
      {
        "--sidebar-agent-face": "34px",
        "--sidebar-agent-gap": "var(--space-3)",
        "--sidebar-face-py": "calc(var(--space-2) - var(--space-1) * 0.125)",
        "--sb-person-fs": "var(--text-sm)",
        "--sb-avatar-r": "9.5px",
        "--sb-aura-r": "12px",
        "--sb-mono-1": "calc(var(--text-lg) + 1px)",
        "--sb-mono-2": "calc(var(--text-xs) + 1px)",
      },
      "spacious sidebar 34px agent/person face, 12px gap, 9.5px radius, 12px aura & 16px/12px monogram tokens scoped to detailed expanded mode",
    );

    const railTokens = extractBlock(css, '.sidebar[data-rail="true"]');
    assertDeclarations(
      railTokens,
      { "--sidebar-agent-face": "var(--sidebar-rail-face)" },
      "collapsed rail keeps 28px rail face token",
    );
    expect(railTokens.includes("--sb-avatar-r")).toBe(false);
    expect(railTokens.includes("--sb-aura-r")).toBe(false);
    expect(railTokens.includes("--sb-mono-1")).toBe(false);

    // Collapsed rail & outside-sidebar fallback guarantees (7px avatar radius, 9.5px aura radius, 14px/11px monograms, no unlayered rail leakage)
    assertDeclarations(
      extractBlock(css, ".ac-avatar--sm.ac-avatar--agent,\n.ac-avatar--sm.ac-avatar--framed.ac-avatar--agent"),
      { "border-radius": "var(--sb-avatar-r, 7px)" },
      "sm agent avatar 7px fallback outside detailed expanded sidebar",
    );
    assertDeclarations(
      extractBlock(css, ".ac-avatar--sm > .ac-aura"),
      { "border-radius": "var(--sb-aura-r, 9.5px)" },
      "sm aura 9.5px fallback outside detailed expanded sidebar",
    );
    assertDeclarations(
      extractBlock(css, ".ac-avatar--sm .ac-avatar__monogram"),
      { "font-size": "var(--sb-mono-1, 14px)" },
      "sm 1-char monogram 14px fallback",
    );
    assertDeclarations(
      extractBlock(css, '.ac-avatar--sm .ac-avatar__monogram[data-len="2"]'),
      { "font-size": "var(--sb-mono-2, 11px)" },
      "sm 2-char monogram 11px fallback",
    );
    assertDeclarations(
      extractBlock(css, 'html .sidebar:not([data-rail="true"]) .sidebar__main'),
      { padding: "calc(var(--space-2) + var(--space-1) * 0.5)" },
      "sidebar__main 10px padding scoped away from collapsed rail",
    );

    const compactTokens = extractBlock(css, '.sidebar[data-list="compact"]:not([data-rail="true"])');
    assertDeclarations(
      compactTokens,
      {
        "--sidebar-agent-face": "var(--space-6)",
        "--sidebar-agent-gap": "var(--space-2)",
        "--sidebar-face-py": "var(--space-1)",
        "--sb-person-fs": "var(--text-xs)",
      },
      "compact mode keeps 24px face, 8px gap and 4px vertical padding",
    );

    const compactRow = extractBlock(css, '.sidebar[data-list="compact"]:not([data-rail="true"]) .sidebar__item');
    assertDeclarations(
      compactRow,
      {
        "--item-r": "var(--radius-row)",
        "min-height": "var(--space-8)",
        "padding-block": "var(--space-1)",
        gap: "var(--space-2)",
      },
      "compact mode keeps 32px row height and 8px non-face row gap",
    );

    const interRowGap = extractBlock(
      css,
      '.sidebar:not([data-rail="true"])\n:is(.sidebar__group:not(.sidebar__section), .sidebar__section-body, .sidebar__agents-plain)',
    );
    assertDeclarations(
      interRowGap,
      { gap: "calc(var(--space-1) * 0.75)" },
      "3px inter-row gap scoped to row list bodies without inflating section-head margin",
    );

    const sidebarRow = extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__item');
    assertDeclarations(
      sidebarRow,
      {
        "--item-r": "10px",
        "min-height": "35px",
        padding: "calc(var(--space-1) * 1.5) calc(var(--space-2) + var(--space-1) * 0.5)",
        gap: "calc(var(--space-3) - var(--space-1) * 0.25)",
        "line-height": "20px",
      },
      "spacious sidebar 35px row height & 11px icon-text gap",
    );

    const actsRoom = extractBlock(
      css,
      '.sidebar:not([data-rail="true"])\n  .sidebar__row[data-acts]:is(:hover, :focus-within, :has([data-state="open"]), :has(> [data-status="active"]))\n  > .sidebar__item:not(.sidebar__item--line, .sidebar__item--lines)',
    );
    assertDeclarations(
      actsRoom,
      { "padding-right": "var(--acts-room, var(--space-8))" },
      "channel hover/active action buttons room without shifting agent/person lines",
    );

    const singleIcon = extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__item > .ac-icon');
    assertDeclarations(
      singleIcon,
      {
        width: "17px",
        height: "17px",
        margin: "0 0 0 calc(var(--space-1) * 0.625)",
      },
      "single-line 17x17 icon centered on 22px # axis with zero right margin (exact 11px visual gap)",
    );

    const directAvatar = extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__item > .ac-avatar--sm');
    assertDeclarations(
      directAvatar,
      {
        width: "var(--sidebar-agent-face)",
        height: "var(--sidebar-agent-face)",
        "border-radius": "var(--sb-avatar-r, 7px)",
        "font-size": "var(--sb-person-fs, var(--text-xs))",
      },
      "all direct expanded sidebar avatars (agent and non-agent human) share 34px size and 9.5px radius",
    );

    const faceRows = extractBlock(
      css,
      '.sidebar:not([data-rail="true"])\n  :is(\n    .sidebar__item:has(> .ac-avatar),\n    .sidebar__item.sidebar__item--lines,\n    .sidebar__item.sidebar__new-agent,\n    .sidebar__item.sidebar__group-row\n  )',
    );
    assertDeclarations(
      faceRows,
      {
        gap: "var(--sidebar-agent-gap)",
        "padding-block": "var(--sidebar-face-py, calc(var(--space-2) - var(--space-1) * 0.125))",
      },
      "agent, detailed, new-agent and personal group rows share 12px gap and 7.5px vertical padding",
    );

    assertDeclarations(
      extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__new-agent-face'),
      { "border-radius": "var(--sb-avatar-r, 7px)" },
      "new-agent/invite plus tile matches 9.5px detailed / 7px compact radius",
    );

    assertDeclarations(
      extractBlock(css, ':root:root .sidebar:not([data-rail="true"]) :is(.group-face__picture, .group-face--empty)'),
      { "border-radius": "var(--sb-avatar-r, 7px)" },
      "personal group conversation face outranks lazy group-conversation.css with 9.5px detailed / 7px compact radius",
    );

    assertDeclarations(
      extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__section-head'),
      { display: "flex", "margin-bottom": "var(--space-1)" },
      "section header 4px bottom margin scoped away from collapsed rail",
    );

    assertDeclarations(
      extractBlock(css, ':root:root .sidebar:not([data-rail="true"]) .sidebar__block + .sidebar__block'),
      {
        "margin-top": "calc(var(--space-2) + var(--space-1) * 0.5)",
        "padding-top": "calc(var(--space-2) + var(--space-1) * 0.5)",
      },
      "10px + 10px section divider spacing",
    );

    assertDeclarations(
      extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__lines'),
      { display: "flex", gap: "calc(var(--space-1) * 0.625)" },
      "2.5px title-to-preview vertical gap scoped away from collapsed rail",
    );
    assertDeclarations(extractBlock(css, ".sidebar__lines-top"), { "line-height": "19px" }, "19px title line-height");
    assertDeclarations(
      extractBlock(css, ".sidebar__preview"),
      { "font-size": "var(--text-xs)", "line-height": "17px" },
      "17px preview subtitle line-height",
    );

    const faceCount = extractBlock(css, ".sidebar__face-count");
    assertDeclarations(
      faceCount,
      {
        "--count-h": "16px",
        background: "#dc2626",
        color: "#ffffff",
      },
      "sidebar 16px AA-contrast red corner face count badge",
    );
    const expandedFaceCount = extractBlock(css, '.sidebar:not([data-rail="true"]) .sidebar__face-count');
    assertDeclarations(
      expandedFaceCount,
      {
        "box-shadow": "0 0 0 2px var(--presence-ring, var(--pane))",
      },
      "expanded sidebar face count 2px cutout ring",
    );
  });

  test("local-overrides.css preserves centered scroll-to-latest button", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");
    const block = extractBlock(css, ".channel__latest-at");
    assertDeclarations(block, TO_LATEST_CENTER_CONTRACT, "scroll-to-latest button centering");
  });

  test("thread panel keeps flat circular glass tool buttons (Plan B, no capsule/divider) and 36px close button", async () => {
    const tsx = await readRepoFile("apps/web/src/components/threads/ThreadView.tsx");
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    expect(tsx.includes('className="thread-head__capsule"')).toBe(false);
    expect(tsx.includes('className="thread-head__divider"')).toBe(false);
    expect(tsx.includes('className="thread-head__close"')).toBe(true);

    const toolBlock = extractBlock(css, ".thread-panel .thread-head__tools > .ac-btn.ac-btn--icon");
    assertDeclarations(toolBlock, THREAD_TOOL_BUTTON_CONTRACT, "thread header circular glass tool button");

    const activeBellBlock = extractBlock(
      css,
      '.thread-panel .thread-head__tools > .ac-btn.ac-btn--icon[aria-pressed="true"]',
    );
    assertDeclarations(activeBellBlock, THREAD_BELL_ACTIVE_CONTRACT, "thread header active bell button");

    const closeBlock = extractBlock(css, ".thread-panel .thread-head__tools > .thread-head__close.ac-btn.ac-btn--icon");
    assertDeclarations(closeBlock, THREAD_CLOSE_BUTTON_CONTRACT, "thread header close button");
  });

  test("artifact viewer comments button keeps explicit Chinese text label", async () => {
    const viewerBits = await readRepoFile("apps/web/src/components/live/media/ViewerBits.tsx");
    const zhLocale = await readRepoFile("packages/i18n/src/locales/zh-Hans.json");

    expect(viewerBits.includes("ViewerCommentsButton")).toBe(true);
    expect(zhLocale.includes("打开对话")).toBe(true);
    expect(zhLocale.includes("关闭对话")).toBe(true);
  });

  test("channel members column stays dockable in topicsView when no topic detail is docked", async () => {
    const channelPage = await readRepoFile("apps/web/src/pages/ChannelPage.tsx");

    expect(channelPage.includes("const columnDocked = !filePlace && !topicsView && (dmDocked || membersDocked);")).toBe(
      false,
    );
    expect(channelPage.includes("membersDocked && !docked")).toBe(true);
  });

  test("consultation dialog keeps wide 980px reading modal + maximize + right split-pane dock (Scheme C)", async () => {
    const consultTsx = await readRepoFile("apps/web/src/components/ConsultationDialog.tsx");
    const layoutTsx = await readRepoFile("apps/web/src/components/local-consult-layout.tsx");
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    expect(consultTsx.includes("useLocalConsultLayout")).toBe(true);
    expect(consultTsx.includes("LocalConsultSplitPane")).toBe(true);
    expect(consultTsx.includes("layout.dialogActions")).toBe(true);
    expect(consultTsx.includes("layout.dialogClassName")).toBe(true);

    expect(layoutTsx.includes("consult-dialog--maximized")).toBe(true);
    expect(layoutTsx.includes("agentes.consultPanePct")).toBe(true);
    expect(layoutTsx.includes("停靠右侧")).toBe(true);
    expect(layoutTsx.includes("切回弹窗")).toBe(true);
    expect(layoutTsx.includes("全屏阅读")).toBe(true);

    const wideBlock = extractBlock(css, ".consult-dialog");
    assertDeclarations(wideBlock, CONSULT_WIDE_DIALOG_CONTRACT, "consultation wide reading modal");

    const maxBlock = extractBlock(css, ".consult-dialog.consult-dialog--maximized");
    assertDeclarations(maxBlock, CONSULT_MAXIMIZED_DIALOG_CONTRACT, "consultation maximized modal");

    const listBlock = extractBlock(css, ".consult-dialog .consult-dialog__list");
    assertDeclarations(listBlock, CONSULT_LIST_CANVAS_CONTRACT, "consultation reading canvas");

    const headBtnBlock = extractBlock(css, ".consult-dialog .consult-head-acts__btn");
    assertDeclarations(headBtnBlock, CONSULT_HEAD_BTN_CONTRACT, "consultation header mode button");
  });

  test("topic workbench keeps collapsible left topic list (Scheme A) with Cmd+/ shortcut", async () => {
    const workbenchTsx = await readRepoFile("apps/web/src/components/threads/TopicWorkbench.tsx");
    const threadViewTsx = await readRepoFile("apps/web/src/components/threads/ThreadView.tsx");
    const toggleTsx = await readRepoFile("apps/web/src/components/local-topic-list-toggle.tsx");
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    expect(workbenchTsx.includes("useLocalTopicListToggle")).toBe(true);
    expect(workbenchTsx.includes("LocalTopicListCollapseButton")).toBe(true);
    expect(workbenchTsx.includes("LocalTopicListToggleProvider")).toBe(true);
    expect(workbenchTsx.includes("data-local-list-hidden")).toBe(true);

    expect(threadViewTsx.includes("LocalTopicListExpandButton")).toBe(true);

    expect(toggleTsx.includes("agentes.topicListHidden")).toBe(true);
    expect(toggleTsx.includes("isTopicListToggleShortcut")).toBe(true);
    expect(toggleTsx.includes("TopicListToggleIcon")).toBe(true);
    expect(toggleTsx.includes("M15.5 9.5L13 12l2.5 2.5")).toBe(true);
    expect(toggleTsx.includes("M13.5 9.5L16 12l-2.5 2.5")).toBe(true);
    expect(toggleTsx.includes("展开话题列表")).toBe(true);
    expect(toggleTsx.includes("隐藏话题列表")).toBe(true);

    const xsIconBtnBlock = extractBlock(css, ".ac-btn--xs.ac-btn--icon");
    assertDeclarations(
      xsIconBtnBlock,
      { width: "var(--control-h-xs)", padding: "0" },
      "xs iconOnly button zero horizontal padding (prevents 4px SVG squish)",
    );

    const hiddenBlock = extractBlock(css, '.topic-workbench[data-local-list-hidden="true"] .topic-workbench__list');
    assertDeclarations(hiddenBlock, TOPIC_LIST_HIDDEN_CONTRACT, "topic workbench hidden list");

    const expandBtnBlock = extractBlock(css, ".topic-workbench .thread-head__bar > .thread-head__topic-list-open");
    assertDeclarations(expandBtnBlock, TOPIC_LIST_EXPAND_BTN_CONTRACT, "topic detail expand list button");

    const overPagesCss = await readRepoFile("apps/web/src/over-pages.css");
    expect(overPagesCss.includes(".thread-panel.thread-panel--workbench .channel__messages > article")).toBe(false);
    expect(overPagesCss.includes(".thread-panel.thread-panel--workbench .channel__composer > *")).toBe(false);
    expect(css.includes(".thread-panel.thread-panel--workbench .channel__composer > *")).toBe(false);

    const workbenchSplitBlock = extractBlock(overPagesCss, ".thread-panel.thread-panel--split.thread-panel--workbench");
    assertDeclarations(
      workbenchSplitBlock,
      WORKBENCH_SPLIT_BOUNDS_CONTRACT,
      "global threads workbench overflow-safe split bounds",
    );

    const workbenchRailBlock = extractBlock(
      overPagesCss,
      '.shell__pages:has(> .split-rail:not(.split-rail--main))\n  > .thread-panel.thread-panel--split.thread-panel--workbench:not([data-main-collapsed="true"]):not(.split-rail):not(\n    [data-collapsed="true"]\n  )',
    );
    assertDeclarations(
      workbenchRailBlock,
      WORKBENCH_SPLIT_RAIL_BOUNDS_CONTRACT,
      "global threads workbench split bounds with sibling collapsed rail (excluding self)",
    );
  });

  test("local-overrides.css preserves Scheme A soft-blue user own message bubble", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    const lightToken = extractBlock(css, ':root,\n[data-theme="light"]');
    assertDeclarations(lightToken, OWN_BUBBLE_LIGHT_TOKEN_CONTRACT, "own bubble light background token");

    const darkToken = extractBlock(css, '[data-theme="dark"]');
    assertDeclarations(darkToken, OWN_BUBBLE_DARK_TOKEN_CONTRACT, "own bubble dark background token");

    const lightText = extractBlock(css, 'article[class*="--own"]:not([data-look="bubbles"]) [class*="__text"]');
    assertDeclarations(lightText, OWN_BUBBLE_LIGHT_TEXT_CONTRACT, "own bubble light text color");

    const darkText = extractBlock(
      css,
      '[data-theme="dark"] article[class*="--own"]:not([data-look="bubbles"]) [class*="__text"]',
    );
    assertDeclarations(darkText, OWN_BUBBLE_DARK_TEXT_CONTRACT, "own bubble dark text color");
  });

  test("left tool column keeps Scheme A modern labeled tiles, soft-blue active pill, corner Agora badge, and personal-mode isolation", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");
    const sidebarTsx = await readRepoFile("apps/web/src/components/Sidebar.tsx");
    const agoraTsx = await readRepoFile("apps/web/src/components/Agora.tsx");

    // Every `.sidebar__tile` selector in local-overrides.css MUST be scoped under `.sidebar__col` (no personal-mode leakage).
    const tileSelectorLines = css
      .split("\n")
      .filter(
        (line) => line.includes(".sidebar__tile") && !line.trim().startsWith("/*") && !line.trim().startsWith("*"),
      );
    expect(tileSelectorLines.length).toBeGreaterThan(0);
    for (const line of tileSelectorLines) {
      expect(line.includes(".sidebar__col"), `unscoped .sidebar__tile selector: ${line}`).toBe(true);
    }

    expect(css.includes("--sidebar-tool-width: 68px;")).toBe(true);

    const tileBlock = extractBlock(css, ".sidebar__col .sidebar__tile");
    assertDeclarations(
      tileBlock,
      {
        "flex-direction": "column",
        width: "56px",
        height: "44px",
        "--tile-mark-x": "calc(50% + 10px)",
        "--tile-mark-y": "5.5px",
        "--drop-inset": "8px",
      },
      "Scheme A scoped tool tile geometry",
    );

    const moreInactive = extractBlock(css, '.sidebar__col .sidebar__more-active > :not([data-status="active"])');
    assertDeclarations(
      moreInactive,
      { display: "none" },
      "tools kept in More stay hidden in the tool column until active",
    );

    const activeLight = extractBlock(css, '.sidebar__col .sidebar__tile[data-status="active"]');
    assertDeclarations(
      activeLight,
      {
        background: "#e6f0ff",
        color: "#1d4ed8",
        "font-weight": "600",
      },
      "Scheme A active tile light soft-blue pill",
    );

    const activeDark = extractBlock(css, '[data-theme="dark"] .sidebar__col .sidebar__tile[data-status="active"]');
    assertDeclarations(
      activeDark,
      {
        background: "rgba(59, 130, 246, 0.18)",
        color: "#60a5fa",
      },
      "Scheme A active tile dark soft-blue pill",
    );

    const countBadge = extractBlock(css, ".sidebar__col .sidebar__tile > .sidebar__tile-count");
    assertDeclarations(
      countBadge,
      {
        "min-width": "16px",
        height: "16px",
        "line-height": "1",
        "box-shadow": "none",
      },
      "Scheme A 16px halo-free count badge aligned to radial cutout",
    );

    const agoraCount = extractBlock(css, ".sidebar__col .sidebar__tile.sidebar__agora > .agora-btn__count");
    assertDeclarations(
      agoraCount,
      {
        position: "absolute",
        top: "calc(var(--tile-mark-y) - 8px)",
        left: "calc(var(--tile-mark-x) - 8px)",
        "min-width": "16px",
        height: "16px",
        background: "#047857",
        "box-shadow": "none",
      },
      "Scheme A Agora AA-contrast corner count badge",
    );

    const agoraYouCount = extractBlock(
      css,
      '.sidebar__col .sidebar__tile.sidebar__agora[data-mark="you"] > .agora-btn__count',
    );
    assertDeclarations(agoraYouCount, { background: "#b45309", color: "#ffffff" }, "Scheme A Agora waiting AA badge");

    // Desktop top spacing override keeps Search chip breathing below macOS titlebar.
    expect(css.includes('html[data-desktop] .shell .sidebar[data-layout="column"] > .sidebar__col')).toBe(true);

    // Chinese short labels cover every tool + fixed column item & preserve full-name tooltips on Home / AppStore / More.
    for (const key of [
      "search",
      "home",
      "approvals",
      "threads",
      "issues",
      "wiki",
      "drive",
      "routines",
      "calendar",
      "team",
      "skills",
      "dashboards",
      "taskManager",
      "sourcing",
      "code",
      "appStore",
      "more",
    ]) {
      expect(sidebarTsx.includes(`${key}: "`), `missing ZH_COLUMN_SHORT_LABELS entry for ${key}`).toBe(true);
    }
    expect(sidebarTsx.includes('title={t("shell.home")}')).toBe(true);
    expect(sidebarTsx.includes('title={t("shell.appStore")}')).toBe(true);
    expect(sidebarTsx.includes('title={t("shell.more")}')).toBe(true);
    expect(agoraTsx.includes('className="sidebar__tile-icon"')).toBe(true);
    expect(agoraTsx.includes('i18n.language.toLowerCase().startsWith("zh") ? "运行" : t("agora.label")')).toBe(true);
  });

  test("120Hz zero-jank scroll pipeline cuts scroll-column style queries, removes blur/data-scrolling, and keeps Cmd+F-safe culling", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");
    const channelPage = await readRepoFile("apps/web/src/pages/ChannelPage.tsx");
    const workbenchTsx = await readRepoFile("apps/web/src/components/threads/TopicWorkbench.tsx");
    const threadsPageTsx = await readRepoFile("apps/web/src/pages/ThreadsPage.tsx");
    const fastScrollTs = await readRepoFile("apps/web/src/hooks/useFastScroll.ts");
    const codeBlockTsx = await readRepoFile("apps/web/src/components/CodeBlock.tsx");
    const agentAvatarTsx = await readRepoFile("apps/web/src/components/AgentAvatar.tsx");
    const mainTsx = await readRepoFile("apps/web/src/main.tsx");

    expect(channelPage.includes("useFastScroll(")).toBe(true);
    expect(workbenchTsx.includes("useFastScroll(")).toBe(true);
    expect(threadsPageTsx.includes("useFastScroll(groupsRef,")).toBe(true);
    expect(threadsPageTsx.includes("useFastScroll(pageRef,")).toBe(false);

    // No data-scrolling pointer-events freeze (avoids 150ms post-scroll click lag & hover churn).
    expect(css.includes("[data-fast-scroll][data-scrolling]")).toBe(false);
    expect(fastScrollTs.includes("data-scrolling")).toBe(false);
    expect(fastScrollTs.includes("dataset.scrolling")).toBe(false);

    // Cut Blink @container scroll-column full-subtree restyle across all 12 scroll containers.
    const containerCutMatch = css.match(/:root:root\s+:is\([\s\S]*?\.onb\s*\)\s*\{([^}]*)\}/);
    assertDeclarations(
      containerCutMatch?.[1] ?? "",
      SCROLL_COLUMN_CONTAINER_CUT_CONTRACT,
      "12 scroll containers container-name: none override",
    );
    for (const cls of [
      ".sidebar__scroll",
      ".shell__main:not(.shell__main--chat)",
      ".channel__messages",
      ".shell__main .page-split > *",
      ".issues-col > .issues-col__cards",
      ".side-col__scroll",
      ".thread-panel__page",
      ".wiki-nav",
      ".wiki__center",
      ".cal-list",
      ".cal-week__scroll",
      ".onb",
    ]) {
      expect(containerCutMatch?.[0].includes(cls), `missing scroll container ${cls}`).toBe(true);
    }

    const scrollerBlock = extractBlock(css, "[data-fast-scroll]");
    assertDeclarations(scrollerBlock, FAST_SCROLL_SCROLLER_CONTRACT, "fast-scroll scroller mask removal");

    const rowBlock = extractBlock(
      css,
      "section[data-fast-scroll] > article:not([data-cv-far]),\n.topic-workbench__rows article:not([data-cv-far]),\n.threads-groups article:not([data-cv-far])",
    );
    assertDeclarations(rowBlock, FAST_SCROLL_ROW_CONTRACT, "fast-scroll row containment (safe style-only)");

    const farBlock = extractBlock(css, "[data-fast-scroll] [data-cv-far]");
    assertDeclarations(farBlock, FAST_SCROLL_FAR_CONTRACT, "fast-scroll far-offscreen Cmd+F-safe auto culling");

    const offscreenColBlock = extractBlock(css, ".channel__col[data-offscreen]");
    assertDeclarations(offscreenColBlock, FAST_SCROLL_OFFSCREEN_COL_CONTRACT, "hidden main conversation freeze");

    // High-specificity backdrop-filter: none covers channel header, search, thread tools, split toggle, workbench, digest, consult, thread-row actions.
    const blurMatch = css.match(
      /:root:root\s+\.shell__main--chat\.shell__main--chat\s+\.channel__header[\s\S]*?\.thread-row__actions\s*\{([^}]*)\}/,
    );
    assertDeclarations(blurMatch?.[1] ?? "", FAST_SCROLL_HEADER_NO_BLUR_CONTRACT, "floating blur removal");
    for (const part of [
      ".channel__search .search-box__field",
      ".thread-head__split-toggle",
      ".consult-pane__who",
      ".consult-pane__collapse",
      ".consult-pane__close > *",
      ".thread-row__actions",
    ]) {
      expect(blurMatch?.[0].includes(part), `missing backdrop-filter override for ${part}`).toBe(true);
    }

    // CodeBlock defers full highlighting without onWheel misfire; AgentWho defaults idle; Web snapshot tuned to 60s / 8 chats.
    expect(codeBlockTsx.includes("onWheel={")).toBe(false);
    expect(codeBlockTsx.includes("splitFirstLines(")).toBe(true);
    expect(agentAvatarTsx.includes('state={working ? "thinking" : (state ?? "idle")}')).toBe(true);
    expect(mainTsx.includes("saveAfterMs: 60_000, maxChats: 8")).toBe(true);
  });

  test("every var(--x) without a fallback in app/kit CSS resolves (dangling local tokens were the merge bug)", () => {
    const walk = (dir: string, ext: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(resolve(REPO_ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (rel.includes("src-tauri/native/web")) continue;
        if (entry.isDirectory()) out.push(...walk(rel, ext));
        else if (entry.name.endsWith(ext)) out.push(rel);
      }
      return out;
    };
    const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
    // Each surface is checked against the variables its own stylesheets define (plus any TS/TSX sets inline), so a
    // desktop-only token cannot hide a dangling web variable. Upstream's pre-existing dead file (`background-work.css`
    // is imported by nothing) defines nothing for the live UI.
    const deadFiles = new Set(["apps/web/src/components/background-work.css"]);
    const sharedCss = walk("packages/ui/src", ".css");
    const webCss = [...walk("apps/web/src", ".css"), ...sharedCss];
    const desktopCss = [...walk("apps/desktop/src", ".css"), ...sharedCss, ...webCss];
    // Web sheets may not lean on a desktop-only token; the desktop shell may (it embeds the web app and kit).
    const groups = [
      { check: webCss, defineFrom: webCss },
      { check: [...walk("apps/desktop/src", ".css"), ...sharedCss], defineFrom: desktopCss },
    ];
    const sheetsByPath = new Map(
      [...new Set([...webCss, ...desktopCss])].map(
        (path) => [path, readFileSync(resolve(REPO_ROOT, path), "utf8")] as const,
      ),
    );
    // Variables a TS/TSX file sets inline (style objects, setProperty); Radix sets its own --radix-*.
    const inlineDefined = new Set<string>();
    for (const path of [
      ...walk("apps/web/src", ".ts"),
      ...walk("apps/web/src", ".tsx"),
      ...walk("packages/ui/src", ".ts"),
      ...walk("packages/ui/src", ".tsx"),
      ...walk("apps/desktop/src", ".ts"),
      ...walk("apps/desktop/src", ".tsx"),
    ]) {
      const code = readFileSync(resolve(REPO_ROOT, path), "utf8");
      for (const m of code.matchAll(/["'](--[A-Za-z0-9_-]+)["']/g)) inlineDefined.add(m[1] ?? "");
    }
    // Upstream's pre-existing dead rules: `.cal-chip*` is no longer rendered by WeekView, `background-work.css`
    // is imported by nothing. Neither is part of the live UI.
    const dead: Record<string, string[]> = {
      "--cols": ["apps/web/src/pages/calendar.css"],
      "--col": ["apps/web/src/pages/calendar.css"],
      "--cal-light": ["apps/web/src/pages/calendar.css"],
      "--msg-ask-w": ["apps/web/src/components/background-work.css"],
      "--msg-ask-bubble-w": ["apps/web/src/components/background-work.css"],
    };
    const dangling: string[] = [];
    for (const { check, defineFrom } of groups) {
      const defined = new Set<string>(inlineDefined);
      for (const path of defineFrom) {
        if (deadFiles.has(path)) continue;
        const css = stripComments(sheetsByPath.get(path) ?? "");
        for (const m of css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) defined.add(m[1] ?? "");
      }
      for (const path of check) {
        const text = stripComments(sheetsByPath.get(path) ?? "");
        for (const m of text.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)\s*\)/g)) {
          const name = m[1] ?? "";
          if (defined.has(name) || name.startsWith("--radix-") || name.startsWith("--col-")) continue;
          if (dead[name]?.includes(path)) continue;
          dangling.push(`${path}: ${name}`);
        }
      }
    }
    expect([...new Set(dangling)]).toEqual([]);
  });

  test("local-overrides.css restores the merge-dropped tokens, kit variants, canvas stage and sidebar styles", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");
    for (const token of [
      "--accent: #007aff;",
      "--accent-soft: rgba(0, 122, 255, 0.14);",
      "--glass-ctl:",
      "--glass-float-bg:",
      "--glass-float-shadow:",
      "--glass-float-shadow-hover:",
      "--radius-row: 8px;",
      "--control-h-xs: 28px;",
      "--name-face: 36px;",
      "--msg-head-text: calc(var(--msg-text) - 1px);",
    ]) {
      expect(css, `missing local token ${token}`).toContain(token);
    }
    for (const selector of [
      ".ac-btn--tool",
      '.ac-btn--tool[aria-pressed="true"]',
      ".ac-btn--glass",
      ".ac-toolgroup > .ac-btn.ac-btn--icon",
      ".ac-btn--xs",
      ".ac-btn--xs.ac-btn--icon",
      ".ac-seg--xs",
      ".ac-seg--glass",
      ".ac-searchfield--xs",
      ".ac-filtertoggle--xs",
      ".ac-chip--accent",
      ".ac-chip--purple",
      ".ac-chip--orange",
      ".ac-chip--green",
      ".ac-chip--quiet",
      ".ac-chip--outline",
      ".ac-grouphead--center",
      ".ac-row--clamp > .ac-row__text > .ac-row__title",
      ".ac-row__foot",
      ".ac-details--full",
      ".diagram-canvas",
      ".diagram-canvas__stage",
      ".diagram-canvas__img",
      ".diagram-canvas__controls",
      ".code-viewer--diagram",
      ".code-viewer__body--canvas.ac-dialog__body",
      ".code-viewer__seg",
      ".code-card__preview--clickable",
      ".code-card__preview-hint",
      ".artifact-page__frame",
      ".artifact-zoom__level",
      ".sidebar__tile-label",
      ".agp-addacct__provider",
    ]) {
      expect(css.includes(selector), `missing restored rule ${selector}`).toBe(true);
    }
    assertDeclarations(extractBlock(css, ".diagram-canvas__stage"), { "touch-action": "none" }, "diagram drag stage");
    assertDeclarations(extractBlock(css, ".diagram-canvas__img"), { "transform-origin": "0 0" }, "diagram pan image");
    assertDeclarations(
      extractBlock(css, ".artifact-page__frame"),
      { "transform-origin": "0 0" },
      "html page zoom frame",
    );
    expect(extractBlock(css, ".ac-btn--tool"), "tool button keeps its round transparent base").toContain(
      "border-radius: var(--radius-full)",
    );
    expect(css, "own bubble tokens remain in the single local light/dark token blocks").toContain(
      "--own-bubble: #dfeeff;",
    );
    const sourcing = await readRepoFile("apps/web/src/pages/sourcing/sourcing.css");
    expect(sourcing.includes("var(--border)")).toBe(false);
  });

  test("homepage 3-zone white architectural workbench outranks lazy-route CSS, preserves white panes/soft-blue rows/porcelain canvas, and keeps upstream native .ac-composer untouched", async () => {
    const css = await readRepoFile("apps/web/src/local-overrides.css");

    const lightTokens = extractBlock(css, ':root,\n[data-theme="light"]');
    assertDeclarations(
      lightTokens,
      {
        "--side": "#ffffff",
        "--side-hover": "#f4f6fa",
        "--side-chosen": "#eff4fb",
        "--workbench-well": "#f8f9fb",
        "--topic-open-bg": "#f0f6ff",
        "--glass-float-bg": "#ffffff",
      },
      "Zone 1-3 light theme architectural surface tokens",
    );

    const darkTokens = extractBlock(css, '[data-theme="dark"]');
    assertDeclarations(
      darkTokens,
      {
        "--side": "var(--pane)",
        "--workbench-well": "var(--bg)",
      },
      "Zone 1-3 dark theme architectural surface tokens",
    );

    const sidebarPane = extractBlock(css, ":root:root .sidebar,\n:root:root .sidebar__main");
    assertDeclarations(sidebarPane, { background: "var(--pane)" }, "Zone 1 pure-white sidebar pane");

    const colDivider = extractBlock(
      css,
      ':root:root .shell .sidebar[data-layout="column"]:not([data-rail="true"]) > .sidebar__col',
    );
    assertDeclarations(
      colDivider,
      { "border-right": "1px solid var(--line)" },
      "Zone 1 outer icon rail vertical divider",
    );

    const topHeader = extractBlock(
      css,
      ":root:root .shell__main--chat > .channel__header:not(.thread-head),\n:root:root\n  .shell__main--chat:has(> .channel__body > .channel__col:not([data-offscreen]))\n  > .channel__header:not(.thread-head)",
    );
    assertDeclarations(
      topHeader,
      {
        background: "var(--pane)",
        "box-shadow": "inset 0 -1px 0 var(--line)",
      },
      "Zone 2A solid pure-white conversation header across Topics and Messages views",
    );

    const topicList = extractBlock(css, ":root:root .topic-workbench > .topic-workbench__list");
    assertDeclarations(topicList, { background: "var(--pane)" }, "Zone 2B pure-white topic list column");

    const openTopicRow = extractBlock(
      css,
      ":root:root .topic-workbench .topic-row.is-open,\n:root:root .topic-workbench .topic-row.is-open:hover",
    );
    assertDeclarations(
      openTopicRow,
      {
        background: "var(--topic-open-bg)",
        color: "var(--ink)",
      },
      "Zone 2B soft cool-blue selected topic row outranking lazy ChannelPage-*.css",
    );

    const openTopicBar = extractBlock(css, ":root:root .topic-workbench .topic-row.is-open::before");
    assertDeclarations(
      openTopicBar,
      {
        width: "3px",
        background: "var(--accent)",
      },
      "Zone 2B selected topic left accent bar",
    );

    const detailHeaders = extractBlock(
      css,
      ":root:root .topic-workbench .channel__header.thread-head--rows,\n:root:root .thread-panel .thread-head--panel,\n:root:root .thread-panel.thread-panel--split .thread-head--panel,\n:root:root .side-col__head.channel__header,\n:root:root .digest-pane__head,\n:root:root .consult-pane__head",
    );
    assertDeclarations(
      detailHeaders,
      {
        background: "var(--pane)",
        "box-shadow": "inset 0 -1px 0 var(--line)",
      },
      "Zone 3 solid pure-white detail, side-column and split headers",
    );

    const membersSide = extractBlock(
      css,
      ":root:root .shell__work > .shell__pages > .members-side,\n  :root:root .shell__work > .shell__pages[data-side-column] > .members-side.members-side",
    );
    assertDeclarations(
      membersSide,
      {
        background: "var(--pane)",
        "border-left": "1px solid var(--line)",
        "box-shadow": "none",
      },
      "Zone 3 pure-white right details column outranking over-pages.css (0,7,0)",
    );

    const readingCanvas = extractBlock(
      css,
      ":root:root .shell__main--chat:has(> .channel__body > .channel__col),\n:root:root .digest-pane,\n:root:root .thread-panel.thread-panel--split",
    );
    assertDeclarations(
      readingCanvas,
      {
        "--chat-canvas": "var(--workbench-well)",
        background: "var(--chat-canvas)",
      },
      "Zone 3 high-key porcelain reading canvas",
    );

    // Message composer (.ac-composer / .ac-composer__*) must strictly use upstream's native @agenteschat/ui capsule
    // styles from packages/ui/src/styles/components.css with zero local overrides in local-overrides.css.
    const uncommentedCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(uncommentedCss.includes(".ac-composer")).toBe(false);
    expect(uncommentedCss.includes("--composer-shadow:")).toBe(false);
    expect(uncommentedCss.includes("--radius-composer")).toBe(false);

    // Every style selector in the HOMEPAGE 3-ZONE section must carry `:root:root` so entry-bundle CSS beats lazy route chunks.
    const workbenchSection = css
      .slice(css.indexOf("HOMEPAGE 3-ZONE WHITE ARCHITECTURAL WORKBENCH"))
      .replace(/^[\s\S]*?\*\//, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const ruleHeaders = [...workbenchSection.matchAll(/([^{};]+)\{/g)]
      .map((m) => (m[1] ?? "").trim())
      .filter((h) => !h.startsWith("@"));
    expect(ruleHeaders.length).toBeGreaterThan(20);
    for (const header of ruleHeaders) {
      for (const sel of header.split(/,(?![^()]*\))/)) {
        expect(sel.trim().startsWith(":root:root"), `missing :root:root lazy-chunk specificity guard on: ${sel}`).toBe(
          true,
        );
      }
    }
  });
});
