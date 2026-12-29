import { Button, CloseButton, cx } from "@agenteschat/ui";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { useMediaQuery } from "@/components/NavDrawer";
import { SidePanel, useSplitPane } from "@/components/SidePanel";
import { SplitPanelIcon } from "@/components/split-pane-dock";

export const CONSULT_MAXIMIZED_STORAGE_KEY = "agentes.consultMaximized";

function readSavedMaximized(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(CONSULT_MAXIMIZED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSavedMaximized(next: boolean) {
  try {
    if (typeof window === "undefined") return;
    if (next) window.localStorage.setItem(CONSULT_MAXIMIZED_STORAGE_KEY, "1");
    else window.localStorage.removeItem(CONSULT_MAXIMIZED_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Local upstream-isolated layout controller for `ConsultationDialog` (Scheme C):
 * 1. Opens by default as an extra-wide reading modal (`min(1680px, 88vw)`, `.consult-dialog`)
 *    so multi-column pages such as `TopicWorkbench` are never squeezed into 3 narrow columns
 *    while high-resolution desktop monitors use ~85% of available horizontal space.
 * 2. Offers one-click header controls to expand to edge-to-edge full-screen (`consult-dialog--maximized`,
 *    persisted across opens in `localStorage`) or dock to the right split column (`SidePanel docked` +
 *    `.consult-pane`) so the user can read agent handoffs on the right while typing on the left.
 *
 * Protected by `apps/web/test/local-ui-guard.test.ts` and `apps/web/test/local-consult-layout.test.tsx`.
 */
export function useLocalConsultLayout() {
  const [maximized, setMaximized] = useState<boolean>(readSavedMaximized);
  const [docked, setDocked] = useState(false);
  const wide = useMediaQuery("(min-width: 861px)");
  const [hasShellPages, setHasShellPages] = useState(
    () => typeof document !== "undefined" && Boolean(document.querySelector(".shell__pages")),
  );

  useLayoutEffect(() => {
    setHasShellPages(wide && typeof document !== "undefined" && Boolean(document.querySelector(".shell__pages")));
  }, [wide]);

  const canDock = wide && hasShellPages;
  const isSplitActive = docked && canDock;

  const toggleMaximized = () => {
    setMaximized((prev) => {
      const next = !prev;
      writeSavedMaximized(next);
      return next;
    });
  };

  const dialogActions = (
    <ConsultDialogHeadActions
      canDock={canDock}
      maximized={maximized}
      onDock={() => setDocked(true)}
      onToggleMaximize={toggleMaximized}
    />
  );

  return {
    maximized,
    isSplitActive,
    dialogClassName: cx("consult-dialog", maximized && "consult-dialog--maximized"),
    dialogActions,
    undock: () => setDocked(false),
  };
}

function ConsultDialogHeadActions({
  canDock,
  maximized,
  onDock,
  onToggleMaximize,
}: {
  canDock: boolean;
  maximized: boolean;
  onDock: () => void;
  onToggleMaximize: () => void;
}) {
  return (
    <span className="consult-head-acts">
      {canDock && (
        <Button
          size="xs"
          variant="ghost"
          className="consult-head-acts__btn consult-head-acts__dock"
          title="停靠到右侧分栏，边看边在左侧输入指令"
          aria-label="停靠右侧"
          onClick={onDock}
        >
          <SplitPanelIcon side="right" size={14} />
          <span>停靠右侧</span>
        </Button>
      )}
      <Button
        size="xs"
        variant="ghost"
        icon={maximized ? "fullscreenExit" : "fullscreen"}
        className="consult-head-acts__btn consult-head-acts__max"
        aria-pressed={maximized}
        title={maximized ? "还原为宽屏阅读弹窗" : "展开为全屏阅读视图（自动记住偏好）"}
        aria-label={maximized ? "还原宽度" : "全屏阅读"}
        onClick={onToggleMaximize}
      >
        {maximized ? "还原宽度" : "全屏阅读"}
      </Button>
    </span>
  );
}

export function LocalConsultSplitPane({
  label,
  railLabel,
  titleNode,
  subtitleText,
  closeLabel,
  choiceNode,
  messagesNode,
  note,
  footerActions,
  onUndock,
  onClose,
}: {
  label: string;
  railLabel: string;
  titleNode: ReactNode;
  subtitleText?: string | null;
  closeLabel: string;
  choiceNode?: ReactNode;
  messagesNode: ReactNode;
  note?: ReactNode;
  footerActions?: ReactNode;
  onUndock: () => void;
  onClose: () => void;
}) {
  return (
    <SidePanel
      docked
      label={label}
      railLabel={railLabel}
      railIcon="swap"
      storageKey="agentes.consultPanePct"
      defaultPct={56}
      minPct={36}
      maxPct={76}
      onClose={onClose}
      className="consult-pane"
    >
      <ConsultSplitPaneInner
        railLabel={railLabel}
        titleNode={titleNode}
        subtitleText={subtitleText}
        closeLabel={closeLabel}
        choiceNode={choiceNode}
        messagesNode={messagesNode}
        note={note}
        footerActions={footerActions}
        onUndock={onUndock}
        onClose={onClose}
      />
    </SidePanel>
  );
}

function ConsultSplitPaneInner({
  railLabel,
  titleNode,
  subtitleText,
  closeLabel,
  choiceNode,
  messagesNode,
  note,
  footerActions,
  onUndock,
  onClose,
}: {
  railLabel: string;
  titleNode: ReactNode;
  subtitleText?: string | null;
  closeLabel: string;
  choiceNode?: ReactNode;
  messagesNode: ReactNode;
  note?: ReactNode;
  footerActions?: ReactNode;
  onUndock: () => void;
  onClose: () => void;
}) {
  const split = useSplitPane();
  const collapseTip = `折叠「${railLabel}」栏`;

  return (
    <>
      <header className="consult-pane__head">
        <div className="consult-pane__lead">
          {split?.canCollapse && (
            <Button
              size="xs"
              variant="tool"
              iconOnly
              className="consult-pane__collapse"
              aria-label={collapseTip}
              title={collapseTip}
              onClick={split.toggleCollapsed}
            >
              <SplitPanelIcon side="right" />
            </Button>
          )}
          <div className="consult-pane__who">
            <div className="consult-pane__titles">
              <span className="consult-pane__title">{titleNode}</span>
              {subtitleText && <span className="consult-pane__sub">{subtitleText}</span>}
            </div>
          </div>
        </div>
        <div className="consult-pane__close">
          <Button
            size="xs"
            variant="glass"
            icon="fullscreen"
            className="thread-head__split-toggle consult-pane__undock"
            title="切回居中宽屏阅读弹窗"
            aria-label="切回弹窗"
            onClick={onUndock}
          >
            切回弹窗
          </Button>
          <CloseButton label={closeLabel} onClick={onClose} />
        </div>
      </header>
      {choiceNode}
      <div className="consult-pane__body">{messagesNode}</div>
      {(note || footerActions) && (
        <footer className="consult-pane__foot">
          {note ? <div className="consult-pane__note">{note}</div> : <span />}
          {footerActions && <div className="consult-pane__acts">{footerActions}</div>}
        </footer>
      )}
    </>
  );
}
