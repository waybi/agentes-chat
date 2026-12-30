import type { ThreadActor, ThreadInfo } from "@agenteschat/client";
import { useMarkChannelThreadsRead, useThreadList, useThreadMutation } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { relativeTime } from "@agenteschat/client/lib/format";
import { previewBody } from "@agenteschat/client/lib/message-body";
import {
  isAutoMovedBoilerplate,
  isStalePlaceholderThread,
  threadMessageCount,
  threadTitle,
} from "@agenteschat/client/lib/threads";
import {
  AvatarStack,
  Button,
  Chip,
  ChipButton,
  cx,
  EmptyState,
  FilterToggle,
  GroupHeading,
  Icon,
  InlineName,
  Refreshing,
  SearchField,
  Segmented,
} from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import {
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useActors } from "@/components/actors";
import { type DrawerTarget, TopicDrawerContext } from "@/components/artifacts/viewer-context";
import { useFilterCopy } from "@/components/filters";
import { ErrorState, LoadingList } from "@/components/Loading";
import { usePageRoom } from "@/components/live/room";
import {
  LocalTopicListCollapseButton,
  LocalTopicListToggleProvider,
  useLocalTopicListToggle,
} from "@/components/local-topic-list-toggle";
import { MissionsTab } from "@/components/missions/MissionList";
import { useMediaQuery } from "@/components/NavDrawer";
import { useFastScroll } from "@/hooks/useFastScroll";
import { useOrg } from "@/components/org-context";
import { UnreadCount } from "@/components/Sidebar";
import { lazyDialog } from "@/lib/lazy-dialog";
import { useToast } from "@/lib/toast";
import { THREAD_TABS, type ThreadsTab } from "@/pages/thread-tabs";
import { ThreadStatusChip, TopicLeadMark, useThreadControls } from "./ThreadBits";
import "./topic-workbench.css";
import { NARROW_COLUMNS, type WorkbenchTier, workbenchColumns } from "./workbench-layout";

const LazyTopicDrawer = lazyDialog(() => import("./TopicDrawer").then((m) => m.TopicDrawer));

type QuickAction = "close" | "reopen" | "archive" | "unarchive";

const QUICK_ICON = {
  close: "check",
  reopen: "refresh",
  archive: "archiveBox",
  unarchive: "unarchive",
} as const;

function rowQuickActions(thread: ThreadInfo): QuickAction[] {
  if (!thread.canManage) return [];
  if (thread.state === "archived") return ["unarchive"];
  if (thread.state === "closed") return ["reopen", "archive"];
  return ["close", "archive"];
}

/**
 * A conversation's own topics as a pane of their own: the "Topics" view of a channel, beside its messages (which stay
 * mounted, out of sight). One row per topic, most recent activity first, under the day of that activity; the open one
 * beside the list on a wide window (`children`: the docked thread) or floating over it on a narrow one. Stale
 * 1-message auto-moved boilerplate stubs fold into a collapsible tray at the bottom of "All" with one-click archive,
 * and every manageable row offers hover quick actions (rename inline, close/reopen, archive/unarchive).
 */
export function TopicWorkbench({
  channelId,
  channelName,
  openId,
  onOpen,
  onNewMission,
  ready = true,
  detailOpen = false,
  onBackFromDetail,
  onBackToMessages,
  children,
}: {
  channelId: string;
  /** The conversation's name for the bar's title ("Topics · eng"); none where the list stands alone. */
  channelName?: string;
  /** The topic open beside the list, if any. */
  openId: string | null;
  onOpen: (threadId: string) => void;
  onNewMission: () => void;
  /** The conversation's messages are painted: only then is the list asked for (never while they open). */
  ready?: boolean;
  /** `children` is the open topic's detail: on the phone and the tablet it replaces the list instead of standing beside it. */
  detailOpen?: boolean;
  /** The detail's way back to the list, where it replaces it (the view switcher holds that step on a wide window). */
  onBackFromDetail?: (() => void) | undefined;
  /** The phone's list: back to the conversation's messages. */
  onBackToMessages?: (() => void) | undefined;
  children?: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const copy = useFilterCopy();
  const [tab, setTab] = useState<ThreadsTab>("all");
  const [q, setQ] = useState("");
  const query = useDeferredValue(q.trim());
  const [needsYou, setNeedsYou] = useState(false);
  const [staleOpen, setStaleOpen] = useState(false);
  const missions = tab === "missions";
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<WorkbenchTier>("over");
  const [drawer, setDrawer] = useState<{ topic: string; target: DrawerTarget } | null>(null);
  const desktop = useMediaQuery("(min-width: 1280px)");
  const phone = useMediaQuery("(max-width: 760px)");
  const detailOnly = detailOpen && !desktop;
  const listToggle = useLocalTopicListToggle({ canHide: desktop && detailOpen });
  useLayoutEffect(() => {
    if (!rootEl) return;
    const read = () => setLayout(workbenchColumns(rootEl.clientWidth).tier);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(rootEl);
    return () => observer.disconnect();
  }, [rootEl]);
  const drawerShown = Boolean(drawer && drawer.topic === openId);
  usePageRoom(rootEl, drawerShown && Boolean(children), NARROW_COLUMNS);
  const openDrawer = useCallback((target: DrawerTarget) => setDrawer({ topic: openId ?? "", target }), [openId]);
  const closeDrawer = useCallback(() => setDrawer(null), []);
  const filters = {
    tab,
    channelId,
    ...(needsYou ? { needsYou: true } : {}),
    ...(query ? { q: query } : {}),
  };
  const list = useThreadList(org.id, filters, ready && !missions);
  const threads = useMemo(() => list.data?.pages.flatMap((p) => p.threads) ?? [], [list.data]);
  const markAllRead = useMarkChannelThreadsRead(org.id);
  const unreadIds = threads.filter((x) => (x.unread ?? 0) > 0).map((x) => x.id);
  const filtered = needsYou || Boolean(query);
  const foldStale = tab === "all" && !filtered;
  const { activeThreads, staleThreads } = useMemo(() => {
    if (!foldStale) return { activeThreads: threads, staleThreads: [] as ThreadInfo[] };
    const active: ThreadInfo[] = [];
    const stale: ThreadInfo[] = [];
    for (const thread of threads) {
      if (isStalePlaceholderThread(thread)) stale.push(thread);
      else active.push(thread);
    }
    return { activeThreads: active, staleThreads: stale };
  }, [foldStale, threads]);
  const manageableStale = useMemo(() => staleThreads.filter((x) => x.canManage), [staleThreads]);
  useEffect(() => {
    if (openId && staleThreads.some((x) => x.id === openId)) setStaleOpen(true);
  }, [openId, staleThreads]);
  const compactHead = phone || Boolean(children);
  const controls = useThreadControls();
  const rowsRef = useRef<HTMLDivElement>(null);
  useFastScroll(rowsRef, { subtree: true, enabled: !missions });
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const requestRef = useRef(controls.request);
  requestRef.current = controls.request;
  const handleOpenTopic = useCallback((id: string) => onOpenRef.current(id), []);
  const handleActionTopic = useCallback(
    (thread: ThreadInfo, action: QuickAction) => requestRef.current([thread], action),
    [],
  );
  const dayGroups = useMemo(
    () => (activeThreads.length > 0 ? byDay(activeThreads, i18n.language, t) : []),
    [activeThreads, i18n.language, t],
  );
  const clearFilters = () => {
    setNeedsYou(false);
    setQ("");
  };
  return (
    <div
      className="topic-workbench"
      ref={setRootEl}
      data-layout={layout}
      data-list={detailOnly || listToggle.hidden ? "hidden" : "shown"}
      data-local-list-hidden={listToggle.hidden ? "true" : undefined}
    >
      <section className="topic-workbench__list" aria-label={t("threads.workbench.listLabel")}>
        {phone && !detailOnly && onBackToMessages && (
          <div className="topic-workbench__nav">
            <Button
              size="xs"
              variant="tool"
              iconOnly
              icon="chevronLeft"
              aria-label={t("threads.workbench.backToMessages")}
              title={t("threads.workbench.backToMessages")}
              onClick={onBackToMessages}
            />
          </div>
        )}
        <div className="topic-workbench__head">
          <span className="topic-workbench__ttl">
            <span className="topic-workbench__ttl-t">{t("threads.workbench.topics")}</span>
            {channelName ? <span className="topic-workbench__ttl-s">· {channelName}</span> : null}
          </span>
          <span className="topic-workbench__sp" />
          <div className="topic-workbench__head-actions">
            <Button
              size="xs"
              variant="glass"
              icon="plus"
              iconOnly={compactHead}
              aria-label={t("missions.new.open")}
              title={t("missions.new.open")}
              className="topic-workbench__new"
              onClick={onNewMission}
            >
              {compactHead ? null : t("missions.new.open")}
            </Button>
            {/* Always here, as the prototype's own bar has it: with nothing unread it stays, disabled. */}
            <Button
              size="xs"
              variant="glass"
              disabled={unreadIds.length === 0}
              loading={markAllRead.isPending}
              aria-label={t("unreads.markAll")}
              title={t("unreads.markAll")}
              onClick={() => markAllRead.mutate(unreadIds)}
            >
              {t("unreads.markAll")}
            </Button>
            <LocalTopicListCollapseButton toggle={listToggle} />
          </div>
        </div>
        <div className="topic-workbench__tools">
          <div className="topic-workbench__tabs">
            <Segmented
              size="xs"
              label={t("threads.tabsLabel")}
              value={tab}
              onValueChange={setTab}
              options={THREAD_TABS.map((v) => ({ value: v, label: t(`threads.tabs.${v}`) }))}
            />
          </div>
          <div className="topic-workbench__find">
            <span className="topic-workbench__search">
              <SearchField
                size="xs"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onClear={() => setQ("")}
                clearLabel={copy.clearSearch}
                placeholder={tab === "archived" ? t("threads.searchArchived") : t("threads.search")}
                aria-label={t("threads.search")}
              />
            </span>
            {!missions && (
              <FilterToggle size="xs" icon="waiting" pressed={needsYou} onPressedChange={setNeedsYou}>
                {t("threads.needsYou")}
              </FilterToggle>
            )}
          </div>
        </div>
        <div ref={rowsRef} className="topic-workbench__rows" data-fast-scroll="">
          {missions ? (
            <MissionsTab scoped filters={{ q: query, channelId }} onNew={onNewMission} onClear={clearFilters} />
          ) : (
            <Refreshing busy={list.isPlaceholderData} label={t("common.loading")}>
              {list.isPending && <LoadingList count={6} />}
              {list.isError && !list.data && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
              {list.isSuccess && threads.length === 0 && (
                <TopicsEmpty tab={tab} filtered={filtered} onClear={clearFilters} onAll={() => setTab("all")} />
              )}
              {dayGroups.map((group) => (
                  <section key={group.key} aria-label={group.label}>
                    <GroupHeading
                      className="topic-workbench__day"
                      title={group.label}
                      count={group.threads.length}
                      level={3}
                      align="start"
                    />
                    {group.threads.map((thread) => (
                      <TopicRow
                        key={thread.id}
                        thread={thread}
                        open={thread.id === openId}
                        onOpenTopic={handleOpenTopic}
                        onActionTopic={handleActionTopic}
                      />
                    ))}
                  </section>
                ))}
              {staleThreads.length > 0 && (
                <section
                  className="topic-stale-tray"
                  aria-label={t("threads.staleTray.label", { count: staleThreads.length })}
                >
                  <div className="topic-stale-tray__bar">
                    <Button
                      size="xs"
                      variant="ghost"
                      className="topic-stale-tray__toggle"
                      aria-expanded={staleOpen}
                      onClick={() => setStaleOpen((prev) => !prev)}
                    >
                      <Icon name="chevronDown" size={14} className="topic-stale-tray__chev" />
                      <span>{t("threads.staleTray.label", { count: staleThreads.length })}</span>
                    </Button>
                    {manageableStale.length > 0 && (
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="archiveBox"
                        className="topic-stale-tray__archive"
                        onClick={() => controls.request(manageableStale, "archive")}
                      >
                        {t("threads.staleTray.archiveAll")}
                      </Button>
                    )}
                  </div>
                  {staleOpen && (
                    <div className="topic-stale-tray__rows">
                      {staleThreads.map((thread) => (
                        <TopicRow
                          key={thread.id}
                          thread={thread}
                          open={thread.id === openId}
                          onOpenTopic={handleOpenTopic}
                          onActionTopic={handleActionTopic}
                        />
                      ))}
                    </div>
                  )}
                </section>
              )}
              {list.hasNextPage && (
                <Button
                  className="topic-workbench__more"
                  loading={list.isFetchingNextPage}
                  onClick={() => void list.fetchNextPage()}
                >
                  {t("threads.loadMore")}
                </Button>
              )}
            </Refreshing>
          )}
        </div>
        <div className="topic-workbench__foot">
          <p className="topic-workbench__hint">{t("threads.workbench.hint")}</p>
          <Link
            className="topic-workbench__all"
            to="/org/$orgId/threads"
            params={{ orgId: org.id }}
            search={{ channel: channelId }}
          >
            {t("threads.popover.seeAll")}
          </Link>
        </div>
      </section>
      {controls.dialog}
      <TopicDrawerContext.Provider value={openDrawer}>
        <LocalTopicListToggleProvider value={listToggle}>
          {Boolean(children) && (
            <div className="topic-workbench__detail">
              {detailOnly && onBackFromDetail && (
                <div className="topic-workbench__nav">
                  <Button
                    size="xs"
                    variant="tool"
                    iconOnly
                    icon="chevronLeft"
                    aria-label={t("threads.workbench.backToList")}
                    title={t("threads.workbench.backToList")}
                    onClick={onBackFromDetail}
                  />
                </div>
              )}
              {children}
            </div>
          )}
        </LocalTopicListToggleProvider>
      </TopicDrawerContext.Provider>
      <Suspense fallback={null}>
        {drawer && drawer.topic === openId && (
          <LazyTopicDrawer
            target={drawer.target}
            docked={desktop && layout !== "over"}
            narrow={desktop && layout === "narrow"}
            phone={phone}
            onClose={closeDrawer}
          />
        )}
      </Suspense>
    </div>
  );
}

function TopicsEmpty({
  tab,
  filtered,
  onClear,
  onAll,
}: {
  tab: ThreadsTab;
  filtered: boolean;
  onClear: () => void;
  onAll: () => void;
}) {
  const { t } = useTranslation();
  if (filtered) {
    return (
      <EmptyState
        size="panel"
        title={t("threads.empty.noResults")}
        actions={<Button onClick={onClear}>{t("threads.empty.clear")}</Button>}
      >
        {t("threads.empty.noResultsText")}
      </EmptyState>
    );
  }
  if (tab === "all") {
    return (
      <EmptyState size="panel" icon="thread" title={t("threads.workbench.emptyTitle")}>
        {t("threads.workbench.emptyText")}
      </EmptyState>
    );
  }
  return (
    <EmptyState
      size="panel"
      title={t(`threads.empty.${tab}Title`)}
      actions={<Button onClick={onAll}>{t("threads.empty.seeAll")}</Button>}
    />
  );
}

/** The list's days: today, yesterday, then the date. The list's own order (most recent first) holds. */
function byDay(threads: ThreadInfo[], language: string, t: TFunction) {
  const now = new Date();
  const thisYear = now.getFullYear();
  const keyOf = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const today = keyOf(now);
  const yesterday = keyOf(new Date(thisYear, now.getMonth(), now.getDate() - 1));
  const sameYearFmt = new Intl.DateTimeFormat(language, { day: "numeric", month: "long" });
  const otherYearFmt = new Intl.DateTimeFormat(language, { day: "numeric", month: "long", year: "numeric" });
  const groups: { key: string; label: string; threads: ThreadInfo[] }[] = [];
  for (const thread of threads) {
    const at = new Date(thread.lastActivityAt);
    const key = keyOf(at);
    let group = groups.at(-1);
    if (group?.key !== key) {
      const label =
        key === today
          ? t("common.today")
          : key === yesterday
            ? t("common.yesterday")
            : (at.getFullYear() === thisYear ? sameYearFmt : otherYearFmt).format(at);
      group = { key, label, threads: [] };
      groups.push(group);
    }
    group.threads.push(thread);
  }
  return groups;
}

const actorsOf = (thread: ThreadInfo): { type: "person" | "agent"; id: string }[] =>
  thread.participants.flatMap((p) => (p.id && p.type !== "app" ? [{ type: p.type, id: p.id }] : []));

/** An app (ADR 0251) has no face here. */
const actorOf = (a: ThreadActor) => ({
  type: a.type === "app" ? ("person" as const) : a.type,
  id: a.type === "app" ? "" : (a.id ?? ""),
});

/**
 * A topic row: semantic leading icon + unread dot, title (with inline rename), timestamp & hover quick actions,
 * last message preview, and compact status/meta bar.
 */
const TopicRow = memo(function TopicRow({
  thread,
  open,
  onOpenTopic,
  onActionTopic,
}: {
  thread: ThreadInfo;
  open: boolean;
  onOpenTopic: (id: string) => void;
  onActionTopic: (thread: ThreadInfo, action: QuickAction) => void;
}) {
  const onOpen = () => onOpenTopic(thread.id);
  const onAction = (action: QuickAction) => onActionTopic(thread, action);
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const actors = useActors();
  const toast = useToast();
  const mutation = useThreadMutation(org.id);
  const [editing, setEditing] = useState(false);
  const [savingTitle, setSavingTitle] = useState<string | null>(null);
  const nameBtnRef = useRef<HTMLButtonElement>(null);
  const last = thread.lastMessage;
  const lastText = last ? previewBody(t, last.excerpt, last.meta ?? null, last.mediaKind) : "";
  const stale = isStalePlaceholderThread(thread);
  const rawTitle = threadTitle(thread);
  const titled = threadTitle(thread, actors.dir.mentionName);
  const safeLastText =
    !stale && lastText && last?.meta?.bodyCode !== "work_auto_moved" && !isAutoMovedBoilerplate(lastText)
      ? lastText
      : "";
  const title = savingTitle ?? (titled || safeLastText || t("threads.untitledBackground"));
  const unread = thread.unread ?? 0;
  const people = actorsOf(thread);
  const mission = thread.mission;
  const worker = thread.working ? (thread.worker ?? mission?.agentId ?? null) : null;
  const resolved = thread.state === "open" && thread.suggestedResolved && thread.canManage;
  const done = mission ? Math.round((mission.planDone / Math.max(1, mission.planTotal)) * 100) : 0;
  const missionNames = mission ? actors.name({ type: "agent", id: mission.agentId }) : "";
  const canRename = thread.canManage && thread.state !== "archived";
  const quick = resolved ? rowQuickActions(thread).filter((a) => a !== "close") : rowQuickActions(thread);

  const commitRename = async (typed: string) => {
    const next = typed.replace(/\s+/g, " ").trim();
    if (!next || next === rawTitle) return;
    setSavingTitle(next);
    try {
      await mutation.mutateAsync({ type: "update", thread, patch: { title: next } });
    } catch (error) {
      toast.show(errorText(t, error), "error");
      throw error;
    } finally {
      setSavingTitle(null);
    }
  };

  return (
    // biome-ignore lint/a11y: a mouse shortcut to the topic; the title button is the keyboard way
    <article
      className={cx("topic-row", open && "is-open", !titled && "topic-row--untitled", stale && "topic-row--stale")}
      aria-label={title}
      data-unread={unread > 0 || undefined}
      onClick={(e) => {
        if (editing || (e.target as HTMLElement).closest("button, a, input")) return;
        onOpen();
      }}
    >
      <TopicLeadMark thread={thread} unread={unread} resolved={Boolean(resolved)} />
      <div className="topic-row__body">
        <div className="topic-row__head">
          {editing ? (
            <InlineName
              className="topic-row__input"
              value={rawTitle}
              maxLength={200}
              aria-label={t("threads.view.titleLabel")}
              onSave={commitRename}
              onDone={() => {
                setEditing(false);
                requestAnimationFrame(() => nameBtnRef.current?.focus());
              }}
            />
          ) : (
            <Button ref={nameBtnRef} variant="link" className="topic-row__name" onClick={onOpen}>
              {title}
            </Button>
          )}
          <span className="topic-row__time">{relativeTime(t, i18n.language, thread.lastActivityAt)}</span>
          {!editing && (canRename || quick.length > 0) && (
            <span className="topic-row__quickbar">
              {canRename && (
                <Button
                  size="xs"
                  variant="ghost"
                  iconOnly
                  icon="edit"
                  aria-label={t("threads.view.rename")}
                  title={t("threads.view.rename")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditing(true);
                  }}
                />
              )}
              {quick.map((a) => (
                <Button
                  key={a}
                  size="xs"
                  variant="ghost"
                  iconOnly
                  icon={QUICK_ICON[a]}
                  aria-label={t(`threads.actions.${a}`)}
                  title={t(`threads.actions.${a}`)}
                  onClick={(e) => {
                    e.stopPropagation();
                    onAction(a);
                  }}
                />
              ))}
            </span>
          )}
        </div>
        {last && lastText && !stale ? (
          <p className="topic-row__prev">
            <b>{actors.name(actorOf(last.author))}:</b> {lastText}
          </p>
        ) : null}
        <div className="topic-row__meta">
          {resolved ? (
            <Chip size="sm" tone="orange" outline className="topic-chip topic-chip--resolve">
              {t("threads.resolvedTag")}
              <ChipButton
                className="topic-chip__x"
                aria-label={t("threads.actions.close")}
                title={t("threads.actions.close")}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onAction("close");
                }}
              >
                {t("threads.actions.close")}
              </ChipButton>
            </Chip>
          ) : (
            <ThreadStatusChip thread={thread} className="topic-chip" size="sm" system />
          )}
          {mission && (
            <span
              className="topic-row__prog"
              role="img"
              aria-label={`${t("missions.items", { done: mission.planDone, count: mission.planTotal })}${
                missionNames ? ` · ${missionNames}` : ""
              }`}
            >
              <span className="topic-row__prog-track" aria-hidden="true">
                <span className="topic-row__prog-fill" style={{ width: `${done}%` }} />
              </span>
              <span>
                {mission.planDone}/{mission.planTotal}
              </span>
            </span>
          )}
          <span>{t("threads.messages", { count: threadMessageCount(thread) })}</span>
          {people.length > 0 && (
            <AvatarStack aria-label={people.map((p) => actors.name(p)).join(", ")}>
              {people.slice(0, 3).map((p) => (
                <ActorAvatar
                  key={`${p.type}:${p.id}`}
                  actor={p}
                  name={actors.name(p)}
                  size="xs"
                  running={p.type === "agent" && p.id === worker}
                />
              ))}
            </AvatarStack>
          )}
          {people.length > 3 && <span>+{people.length - 3}</span>}
          {unread > 0 && <UnreadCount count={unread} quiet />}
        </div>
      </div>
    </article>
  );
});
