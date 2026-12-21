import { Button, cx, Icon, type IconName } from "@agenteschat/ui";
import { useEffect, useSyncExternalStore } from "react";
import { AgentAvatar } from "@/components/AgentAvatar";

export interface DockedPaneEntry {
  id: string;
  label: string;
  icon?: IconName;
  collapsed: boolean;
}

export interface MainPaneMeta {
  label: string;
  kind: "channel" | "dm" | "other";
  agentId?: string;
  avatarName?: string;
}

export interface SplitDockSnapshot {
  panes: readonly DockedPaneEntry[];
  mainCollapsed: boolean;
  mainAutoCollapsed: boolean;
  mainMeta: MainPaneMeta | null;
}

let state: SplitDockSnapshot = {
  panes: [],
  mainCollapsed: false,
  mainAutoCollapsed: false,
  mainMeta: null,
};

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setState(next: SplitDockSnapshot) {
  state = next;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): SplitDockSnapshot {
  return state;
}

export function registerDockedPane(id: string, label: string, icon?: IconName) {
  const existing = state.panes.find((p) => p.id === id);
  if (existing) {
    if (existing.label === label && existing.icon === icon) return;
    setState({
      ...state,
      panes: state.panes.map((p) => (p.id === id ? { ...p, label, icon } : p)),
    });
    return;
  }
  const prevCount = state.panes.length;
  const panes = [...state.panes, { id, label, icon, collapsed: false }];
  // Opening a second docked split pane (e.g. consultation beside thread) auto-collapses the left main column so
  // both split panes share full width cleanly without clipping the rightmost column or its scrollbar.
  const shouldAutoCollapseMain = prevCount < 2 && panes.length >= 2 && !state.mainCollapsed;
  setState({
    ...state,
    panes,
    mainCollapsed: shouldAutoCollapseMain ? true : state.mainCollapsed,
    mainAutoCollapsed: shouldAutoCollapseMain ? true : state.mainAutoCollapsed,
  });
}

export function updateDockedPaneLabel(id: string, label: string, icon?: IconName) {
  const existing = state.panes.find((p) => p.id === id);
  if (!existing || (existing.label === label && existing.icon === icon)) return;
  setState({
    ...state,
    panes: state.panes.map((p) => (p.id === id ? { ...p, label, icon } : p)),
  });
}

export function unregisterDockedPane(id: string) {
  if (!state.panes.some((p) => p.id === id)) return;
  const panes = state.panes.filter((p) => p.id !== id);
  if (panes.length === 0) {
    setState({
      ...state,
      panes,
      mainCollapsed: false,
      mainAutoCollapsed: false,
    });
    return;
  }
  let mainCollapsed = state.mainCollapsed;
  let mainAutoCollapsed = state.mainAutoCollapsed;
  // Restore auto-collapsed main column once we drop back from 3 columns to 2 columns.
  if (panes.length < 2 && mainAutoCollapsed) {
    mainCollapsed = false;
    mainAutoCollapsed = false;
  }
  // Never leave the workspace completely blank if the only expanded pane was closed.
  const anyExpanded = !mainCollapsed || panes.some((p) => !p.collapsed);
  const nextPanes = anyExpanded
    ? panes
    : panes.map((p, idx) => (idx === panes.length - 1 ? { ...p, collapsed: false } : p));
  setState({
    ...state,
    panes: nextPanes,
    mainCollapsed,
    mainAutoCollapsed,
  });
}

export function setMainPaneCollapsed(collapsed: boolean) {
  if (collapsed) {
    // Allow collapsing main only when at least one docked split pane is expanded.
    if (!state.panes.some((p) => !p.collapsed)) return;
    if (state.mainCollapsed && !state.mainAutoCollapsed) return;
    setState({
      ...state,
      mainCollapsed: true,
      mainAutoCollapsed: false,
    });
    return;
  }
  if (!state.mainCollapsed && !state.mainAutoCollapsed) return;
  setState({
    ...state,
    mainCollapsed: false,
    mainAutoCollapsed: false,
  });
}

export function toggleMainPaneCollapsed() {
  setMainPaneCollapsed(!state.mainCollapsed);
}

export function setDockedPaneCollapsed(id: string, collapsed: boolean) {
  const target = state.panes.find((p) => p.id === id);
  if (!target || target.collapsed === collapsed) return;
  if (collapsed) {
    // Keep at least one column expanded across main + docked panes.
    const expandedOther =
      (!state.mainCollapsed ? 1 : 0) + state.panes.filter((p) => p.id !== id && !p.collapsed).length;
    if (expandedOther < 1) return;
  }
  setState({
    ...state,
    panes: state.panes.map((p) => (p.id === id ? { ...p, collapsed } : p)),
  });
}

export function toggleDockedPaneCollapsed(id: string) {
  const target = state.panes.find((p) => p.id === id);
  if (!target) return;
  setDockedPaneCollapsed(id, !target.collapsed);
}

export function setMainPaneMeta(meta: MainPaneMeta | null) {
  const cur = state.mainMeta;
  if (
    cur?.label === meta?.label &&
    cur?.kind === meta?.kind &&
    cur?.agentId === meta?.agentId &&
    cur?.avatarName === meta?.avatarName
  ) {
    return;
  }
  setState({ ...state, mainMeta: meta });
}

export function resetSplitDockForTest() {
  state = {
    panes: [],
    mainCollapsed: false,
    mainAutoCollapsed: false,
    mainMeta: null,
  };
  emit();
}

export function useSplitDockState() {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const expandedPaneCount = snap.panes.filter((p) => !p.collapsed).length;
  const expandedCount = (snap.mainCollapsed ? 0 : 1) + expandedPaneCount;
  const canCollapseMain = snap.panes.length > 0 && !snap.mainCollapsed && expandedCount >= 2;
  return {
    ...snap,
    expandedPaneCount,
    expandedCount,
    canCollapseMain,
    canCollapsePane: (id: string) => {
      const pane = snap.panes.find((p) => p.id === id);
      return Boolean(pane && !pane.collapsed && expandedCount >= 2);
    },
  };
}

/** Register the current channel or DM main column metadata so its collapsed 42px rail shows its name/avatar. */
export function useRegisterMainPane(meta: MainPaneMeta | null) {
  const label = meta?.label;
  const kind = meta?.kind;
  const agentId = meta?.agentId;
  const avatarName = meta?.avatarName;
  useEffect(() => {
    if (!label || !kind) return;
    setMainPaneMeta({ label, kind, agentId, avatarName });
    return () => {
      setMainPaneMeta(null);
    };
  }, [label, kind, agentId, avatarName]);
}

/** Rounded-rectangle split-panel icon: divider on left for left-column collapse, on right for right-column collapse. */
export function SplitPanelIcon({ side, size = 16 }: { side: "left" | "right"; size?: number }) {
  const dividerX = side === "left" ? 9 : 15;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="3.5" />
      <line x1={dividerX} y1="4" x2={dividerX} y2="20" />
    </svg>
  );
}

/**
 * Circular glass collapse button placed inside the main column header (both ChannelHeader and DmPage header)
 * whenever a docked split pane is open beside it.
 */
export function MainPaneCollapseButton({ label }: { label?: string }) {
  const { canCollapseMain } = useSplitDockState();
  if (!canCollapseMain) return null;
  const tip = label ? `折叠「${label}」栏` : "折叠当前栏";
  return (
    <Button
      size="xs"
      variant="tool"
      iconOnly
      className="channel__icon split-col-collapse-btn"
      aria-label={tip}
      title={tip}
      onClick={() => setMainPaneCollapsed(true)}
    >
      <SplitPanelIcon side="left" />
    </Button>
  );
}

/** Compact 42px vertical rail shown when a column (main chat, thread, or consultation) is collapsed. */
export function CollapsedPaneRail({
  side,
  label,
  icon = "channel",
  agentId,
  avatarName,
  autoCollapsed,
  onExpand,
  onClose,
  className,
}: {
  side: "left" | "right";
  label: string;
  icon?: IconName;
  agentId?: string;
  avatarName?: string;
  autoCollapsed?: boolean;
  onExpand: () => void;
  onClose?: () => void;
  className?: string;
}) {
  const expandLabel = `展开「${label}」`;
  return (
    <aside
      className={cx("split-rail", side === "left" ? "split-rail--main" : "split-rail--pane", className)}
      data-collapsed="true"
      aria-label={expandLabel}
    >
      <button type="button" className="split-rail__hit" title={expandLabel} aria-label={expandLabel} onClick={onExpand}>
        <span className="split-rail__top">
          <span className="split-rail__arrow" aria-hidden="true">
            <SplitPanelIcon side={side} size={15} />
          </span>
          {autoCollapsed && <span className="split-rail__badge">自动</span>}
        </span>
        <span className="split-rail__mid">
          <span className="split-rail__mark" aria-hidden="true">
            {agentId && avatarName ? (
              <AgentAvatar agentId={agentId} size="xs" name={avatarName} state="idle" />
            ) : (
              <Icon name={icon} size={16} />
            )}
          </span>
          <span className="split-rail__label">{label}</span>
        </span>
      </button>
      {onClose && (
        <div className="split-rail__bot">
          <Button
            size="xs"
            variant="tool"
            iconOnly
            icon="close"
            className="split-rail__close"
            aria-label={`关闭「${label}」`}
            title={`关闭「${label}」`}
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
          />
        </div>
      )}
    </aside>
  );
}
