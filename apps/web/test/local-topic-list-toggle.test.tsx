import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  isTopicListToggleShortcut,
  LocalTopicListCollapseButton,
  LocalTopicListExpandButton,
  LocalTopicListToggleProvider,
  TOPIC_LIST_HIDDEN_STORAGE_KEY,
  useLocalTopicListToggle,
} from "@/components/local-topic-list-toggle";

function Harness({ canHide }: { canHide: boolean }) {
  const toggle = useLocalTopicListToggle({ canHide });
  return (
    <div
      className="topic-workbench"
      data-list={toggle.hidden ? "hidden" : "shown"}
      data-local-list-hidden={toggle.hidden ? "true" : undefined}
    >
      <section className="topic-workbench__list">
        <LocalTopicListCollapseButton toggle={toggle} />
      </section>
      <LocalTopicListToggleProvider value={toggle}>
        <div className="topic-workbench__detail">
          <div className="thread-head__bar">
            <LocalTopicListExpandButton />
          </div>
          <textarea aria-label="composer" />
        </div>
      </LocalTopicListToggleProvider>
    </div>
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(TOPIC_LIST_HIDDEN_STORAGE_KEY);
});

describe("local-topic-list-toggle (Scheme A + Cmd+/)", () => {
  test("recognizes Cmd+/ and Ctrl+/ including Chinese IME Slash code, rejects modified or bare slash", () => {
    expect(
      isTopicListToggleShortcut({
        key: "/",
        code: "Slash",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isTopicListToggleShortcut({
        key: "/",
        code: "Slash",
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isTopicListToggleShortcut({
        key: "、",
        code: "Slash",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true);
    expect(
      isTopicListToggleShortcut({
        key: "/",
        code: "Slash",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(false);
    expect(
      isTopicListToggleShortcut({
        key: "/",
        code: "Slash",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe(false);
    expect(
      isTopicListToggleShortcut({
        key: "/",
        code: "Slash",
        metaKey: true,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe(false);
  });

  test("collapses via header button, persists to localStorage, and expands via detail header button", () => {
    const { container } = render(<Harness canHide />);
    const root = container.querySelector(".topic-workbench");
    expect(root?.getAttribute("data-list")).toBe("shown");
    expect(screen.queryByRole("button", { name: "展开话题列表 (⌘/)" })).toBeNull();

    const collapseBtn = screen.getByRole("button", { name: "隐藏话题列表 (⌘/)" });
    const collapseSvg = collapseBtn.querySelector("svg.ac-icon");
    expect(collapseSvg).not.toBeNull();
    expect(collapseSvg?.querySelector("path")?.getAttribute("d")).toBe("M15.5 9.5L13 12l2.5 2.5");

    fireEvent.click(collapseBtn);
    expect(root?.getAttribute("data-list")).toBe("hidden");
    expect(root?.getAttribute("data-local-list-hidden")).toBe("true");
    expect(window.localStorage.getItem(TOPIC_LIST_HIDDEN_STORAGE_KEY)).toBe("1");
    expect(screen.queryByRole("button", { name: "隐藏话题列表 (⌘/)" })).toBeNull();

    const expandBtn = screen.getByRole("button", { name: "展开话题列表 (⌘/)" });
    const expandSvg = expandBtn.querySelector("svg.ac-icon");
    expect(expandSvg).not.toBeNull();
    expect(expandSvg?.querySelector("path")?.getAttribute("d")).toBe("M13.5 9.5L16 12l-2.5 2.5");

    fireEvent.click(expandBtn);
    expect(root?.getAttribute("data-list")).toBe("shown");
    expect(root?.getAttribute("data-local-list-hidden")).toBeNull();
    expect(window.localStorage.getItem(TOPIC_LIST_HIDDEN_STORAGE_KEY)).toBeNull();
  });

  test("toggles via Cmd+/ even when focus is in the message composer", () => {
    const { container } = render(<Harness canHide />);
    const root = container.querySelector(".topic-workbench");
    const composer = screen.getByLabelText("composer");
    composer.focus();

    fireEvent.keyDown(composer, { key: "/", code: "Slash", metaKey: true });
    expect(root?.getAttribute("data-list")).toBe("hidden");
    expect(window.localStorage.getItem(TOPIC_LIST_HIDDEN_STORAGE_KEY)).toBe("1");

    fireEvent.keyDown(composer, { key: "、", code: "Slash", metaKey: true });
    expect(root?.getAttribute("data-list")).toBe("shown");
    expect(window.localStorage.getItem(TOPIC_LIST_HIDDEN_STORAGE_KEY)).toBeNull();
  });

  test("automatically restores list when detail closes (canHide=false) and ignores Cmd+/", () => {
    window.localStorage.setItem(TOPIC_LIST_HIDDEN_STORAGE_KEY, "1");
    const { container, rerender } = render(<Harness canHide />);
    const root = container.querySelector(".topic-workbench");
    expect(root?.getAttribute("data-list")).toBe("hidden");

    rerender(<Harness canHide={false} />);
    expect(root?.getAttribute("data-list")).toBe("shown");
    expect(screen.queryByRole("button", { name: "隐藏话题列表 (⌘/)" })).toBeNull();
    expect(screen.queryByRole("button", { name: "展开话题列表 (⌘/)" })).toBeNull();

    fireEvent.keyDown(window, { key: "/", code: "Slash", metaKey: true });
    expect(root?.getAttribute("data-list")).toBe("shown");
  });
});
