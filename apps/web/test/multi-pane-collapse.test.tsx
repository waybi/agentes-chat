import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import {
  registerDockedPane,
  resetSplitDockForTest,
  setDockedPaneCollapsed,
  setMainPaneCollapsed,
  setMainPaneMeta,
  unregisterDockedPane,
  useSplitDockState,
} from "@/components/split-pane-dock";
import { builtCss, declarations } from "./built-css";

afterEach(() => {
  cleanup();
  resetSplitDockForTest();
});

function DockProbe() {
  const dock = useSplitDockState();
  return (
    <div
      data-testid="probe"
      data-main-collapsed={String(dock.mainCollapsed)}
      data-main-auto={String(dock.mainAutoCollapsed)}
      data-can-collapse-main={String(dock.canCollapseMain)}
      data-expanded-count={String(dock.expandedCount)}
      data-pane-count={String(dock.panes.length)}
      data-main-label={dock.mainMeta?.label ?? ""}
      data-panes={dock.panes
        .map((p) => `${p.id}:${p.collapsed ? "collapsed" : "open"}:${dock.canCollapsePane(p.id)}`)
        .join("|")}
    />
  );
}

describe("multi-pane split dock collapse & overflow prevention", () => {
  test("auto-collapses main when a second docked pane opens and restores main when it closes", () => {
    const { getByTestId } = render(<DockProbe />);
    act(() => {
      setMainPaneMeta({ label: "执行助手", kind: "dm", agentId: "ag-1", avatarName: "执行助手" });
      registerDockedPane("thread", "话题", "thread");
    });

    const probe = getByTestId("probe");
    expect(probe.getAttribute("data-main-label")).toBe("执行助手");
    expect(probe.getAttribute("data-main-collapsed")).toBe("false");
    expect(probe.getAttribute("data-can-collapse-main")).toBe("true");
    expect(probe.getAttribute("data-expanded-count")).toBe("2");

    // Opening a second docked pane (consultation) auto-collapses the left main column.
    act(() => {
      registerDockedPane("consult", "门店值班总控 ⇄ 执行助手", "swap");
    });
    expect(probe.getAttribute("data-main-collapsed")).toBe("true");
    expect(probe.getAttribute("data-main-auto")).toBe("true");
    expect(probe.getAttribute("data-expanded-count")).toBe("2");

    // Closing the second pane automatically restores the auto-collapsed main column.
    act(() => {
      unregisterDockedPane("consult");
    });
    expect(probe.getAttribute("data-main-collapsed")).toBe("false");
    expect(probe.getAttribute("data-main-auto")).toBe("false");
    expect(probe.getAttribute("data-expanded-count")).toBe("2");
  });

  test("each column can independently collapse while guarding against collapsing the last open column", () => {
    const { getByTestId } = render(<DockProbe />);
    act(() => {
      registerDockedPane("thread", "话题", "thread");
      registerDockedPane("consult", "协作", "swap");
    });
    const probe = getByTestId("probe");

    // Manually expand main while both split panes are open -> 3 expanded columns.
    act(() => {
      setMainPaneCollapsed(false);
    });
    expect(probe.getAttribute("data-main-collapsed")).toBe("false");
    expect(probe.getAttribute("data-main-auto")).toBe("false");
    expect(probe.getAttribute("data-expanded-count")).toBe("3");

    // Collapse thread pane and consultation pane -> only main remains open.
    act(() => {
      setDockedPaneCollapsed("thread", true);
      setDockedPaneCollapsed("consult", true);
    });
    expect(probe.getAttribute("data-expanded-count")).toBe("1");
    expect(probe.getAttribute("data-can-collapse-main")).toBe("false");

    // Attempting to collapse the last remaining expanded column (main) is ignored.
    act(() => {
      setMainPaneCollapsed(true);
    });
    expect(probe.getAttribute("data-main-collapsed")).toBe("false");

    // Re-expand consultation, then collapse main -> only consultation remains open and cannot collapse.
    act(() => {
      setDockedPaneCollapsed("consult", false);
      setMainPaneCollapsed(true);
    });
    expect(probe.getAttribute("data-main-collapsed")).toBe("true");
    expect(probe.getAttribute("data-panes")).toBe("thread:collapsed:false|consult:open:false");
    act(() => {
      setDockedPaneCollapsed("consult", true);
    });
    expect(probe.getAttribute("data-expanded-count")).toBe("1");

    // Closing the only expanded pane auto-expands the remaining collapsed pane so screen is never empty.
    act(() => {
      unregisterDockedPane("consult");
    });
    expect(probe.getAttribute("data-panes")).toBe("thread:open:false");
    expect(probe.getAttribute("data-expanded-count")).toBe("1");
  });

  test("CSS enforces elastic multi-split sizing, 42px collapsed rails, and single-scroll consult body", async () => {
    const css = await builtCss("src/over-pages.css");
    expect(declarations(css, ".consult-pane__body")).toContainEqual(["overflow", "hidden"]);
    expect(css).toContain(".split-rail");
    expect(css).toContain("flex:0 0 42px");
    expect(css).toContain("flex:1 1 0");
  });
});
