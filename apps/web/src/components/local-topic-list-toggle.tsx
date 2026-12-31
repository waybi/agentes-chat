import { Button } from "@agenteschat/ui";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";

export const TOPIC_LIST_HIDDEN_STORAGE_KEY = "agentes.topicListHidden";

function readSavedHidden(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(TOPIC_LIST_HIDDEN_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSavedHidden(next: boolean) {
  try {
    if (typeof window === "undefined") return;
    if (next) window.localStorage.setItem(TOPIC_LIST_HIDDEN_STORAGE_KEY, "1");
    else window.localStorage.removeItem(TOPIC_LIST_HIDDEN_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/**
 * Matches `Cmd + /` (macOS) and `Ctrl + /` (Windows/Linux), including Chinese IME where `e.key`
 * can report `"、"` or `"Process"` while `e.code` remains `"Slash"`.
 */
export function isTopicListToggleShortcut(e: ShortcutEvent): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return false;
  return e.key === "/" || e.code === "Slash";
}

export interface LocalTopicListToggleState {
  canHide: boolean;
  hidden: boolean;
  toggle: () => void;
  setHidden: (next: boolean) => void;
}

const TopicListToggleContext = createContext<LocalTopicListToggleState | null>(null);

/**
 * Local upstream-isolated controller for hiding/showing the left topic list in `TopicWorkbench` (Scheme A):
 * - Active only on desktop dual-column mode (`desktop && detailOpen`) so closing the right topic or
 *   narrowing the viewport always restores the list without leaving a blank screen.
 * - Persists the user's hide preference in `localStorage` (`agentes.topicListHidden`).
 * - Binds `Cmd + /` (and `Ctrl + /`) to toggle visibility even while focus is inside the message composer.
 *
 * Protected by `apps/web/test/local-ui-guard.test.ts` and `apps/web/test/local-topic-list-toggle.test.tsx`.
 */
export function useLocalTopicListToggle({ canHide }: { canHide: boolean }): LocalTopicListToggleState {
  const [savedHidden, setSavedHidden] = useState<boolean>(readSavedHidden);

  const setHidden = useCallback((next: boolean) => {
    setSavedHidden(next);
    writeSavedHidden(next);
  }, []);

  const toggle = useCallback(() => {
    setSavedHidden((prev) => {
      const next = !prev;
      writeSavedHidden(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!canHide || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isTopicListToggleShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canHide, toggle]);

  return {
    canHide,
    hidden: canHide && savedHidden,
    toggle,
    setHidden,
  };
}

export function LocalTopicListToggleProvider({
  value,
  children,
}: {
  value: LocalTopicListToggleState;
  children: ReactNode;
}) {
  return <TopicListToggleContext.Provider value={value}>{children}</TopicListToggleContext.Provider>;
}

export function useLocalTopicListToggleContext(): LocalTopicListToggleState | null {
  return useContext(TopicListToggleContext);
}

/** Panel-left collapse/expand icon (Plan A): rounded frame + left sidebar divider + directional chevron. */
export function TopicListToggleIcon({ action, size = 16 }: { action: "collapse" | "expand"; size?: number }) {
  return (
    <svg
      className="ac-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <line x1="9" y1="4" x2="9" y2="20" />
      <path d={action === "collapse" ? "M15.5 9.5L13 12l2.5 2.5" : "M13.5 9.5L16 12l-2.5 2.5"} />
    </svg>
  );
}

/** Collapse button shown in `TopicWorkbench` list header when a topic is open beside it. */
export function LocalTopicListCollapseButton({ toggle }: { toggle: LocalTopicListToggleState }) {
  if (!toggle.canHide || toggle.hidden) return null;
  const label = "隐藏话题列表 (⌘/)";
  return (
    <Button
      size="xs"
      variant="glass"
      iconOnly
      className="topic-list-toggle-btn"
      aria-label={label}
      title={label}
      onClick={() => toggle.setHidden(true)}
    >
      <TopicListToggleIcon action="collapse" size={16} />
    </Button>
  );
}

/** Expand button shown at the far left of `ThreadHeader` while the topic list is hidden. */
export function LocalTopicListExpandButton() {
  const ctx = useLocalTopicListToggleContext();
  if (!ctx?.canHide || !ctx.hidden) return null;
  const label = "展开话题列表 (⌘/)";
  return (
    <Button
      size="xs"
      variant="tool"
      className="thread-head__topic-list-open"
      aria-label={label}
      title={label}
      onClick={() => ctx.setHidden(false)}
    >
      <TopicListToggleIcon action="expand" size={16} />
      <span>展开话题列表</span>
    </Button>
  );
}
