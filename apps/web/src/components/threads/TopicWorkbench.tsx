import type { ThreadActor, ThreadInfo } from "@agenteschat/client";
import { useMarkChannelThreadsRead, useThreadList } from "@agenteschat/client";
import { relativeTime } from "@agenteschat/client/lib/format";
import { previewBody } from "@agenteschat/client/lib/message-body";
import { threadMessageCount, threadTitle } from "@agenteschat/client/lib/threads";
import {
  AvatarStack,
  Button,
  Chip,
  ChipButton,
  cx,
  EmptyState,
  FilterToggle,
  GroupHeading,
  Refreshing,
  SearchField,
  Segmented,
} from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import type { TFunction } from "i18next";
import { type ReactNode, Suspense, useCallback, useDeferredValue, useLayoutEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useActors } from "@/components/actors";
import { type DrawerTarget, TopicDrawerContext } from "@/components/artifacts/viewer-context";
import { useFilterCopy } from "@/components/filters";
import { ErrorState, LoadingList } from "@/components/Loading";
import { usePageRoom } from "@/components/live/room";
import { MissionsTab } from "@/components/missions/MissionList";
import { useMediaQuery } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { UnreadCount } from "@/components/Sidebar";
import { lazyDialog } from "@/lib/lazy-dialog";
import { THREAD_TABS, type ThreadsTab } from "@/pages/thread-tabs";
import { ThreadStatusChip, TopicLeadMark, useThreadControls } from "./ThreadBits";
import "./topic-workbench.css";
import { NARROW_COLUMNS, type WorkbenchTier, workbenchColumns } from "./workbench-layout";

const LazyTopicDrawer = lazyDialog(() => import("./TopicDrawer").then((m) => m.TopicDrawer));

/**
 * A conversation's own topics as a pane of their own: the "Topics" view of a channel, beside its messages (which stay
 * mounted, out of sight). One row per topic, most recent activity first, under the day of that activity; the open one
 * beside the list on a wide window (`children`: the docked thread) or floating over it on a narrow one. The Threads
 * page's filters, search and "load more" narrow it; no selection bar and no row actions here: those stay on the
 * Threads page, which is where topics are managed in bulk. What the docked topic's cards open (a file, a link) opens
 * in a drawer beside it, not in the viewer over everything.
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
  const missions = tab === "missions";
  // The drawer, by the main area's width (workbench-layout.ts): beside the topic, narrowed, from 1200 (360 list +
  // at least 360 topic + the narrowed drawer), wide from 1360 as before, and over the topic under 1200. Only the
  // tier is state, so dragging the sidebar past a width does not re-render on every pixel.
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<WorkbenchTier>("over");
  const [drawer, setDrawer] = useState<{ topic: string; target: DrawerTarget } | null>(null);
  // The prototype's viewport tiers (L745): the five columns from 1280, the list-or-detail tablet (761–1279), and the
  // phone's one column under 761. The drawer's own docked/covering is the main area's width (`workbenchColumns`); these
  // two say only which of the topic's steps stand side by side. JS, not CSS: `responsive.css` keeps its own
  // breakpoints (the UI counter's list), and its tablet ends at 1199 where the prototype's runs to 1279.
  const desktop = useMediaQuery("(min-width: 1280px)");
  const phone = useMediaQuery("(max-width: 760px)");
  const detailOnly = detailOpen && !desktop;
  useLayoutEffect(() => {
    if (!rootEl) return;
    const read = () => setLayout(workbenchColumns(rootEl.clientWidth).tier);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(rootEl);
    return () => observer.disconnect();
  }, [rootEl]);
  // Under 1200 the three columns cannot stand, so the sidebar folds to its rail for the room (usePageRoom: never
  // stored, the person's hand wins, given back on close or leaving this view).
  const drawerShown = Boolean(drawer && drawer.topic === openId);
  usePageRoom(rootEl, drawerShown && Boolean(children), NARROW_COLUMNS);
  // It shows what belongs to the open topic: another topic (or none) opens without it.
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
  // Closing a suggested topic is the thread screens' own close: the same question while an agent still works there,
  // the same toast with "Desfazer".
  const controls = useThreadControls();
  const clearFilters = () => {
    setNeedsYou(false);
    setQ("");
  };
  return (
    <div className="topic-workbench" ref={setRootEl} data-layout={layout} data-list={detailOnly ? "hidden" : "shown"}>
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
        <div className="topic-workbench__rows">
          {missions ? (
            <MissionsTab scoped filters={{ q: query, channelId }} onNew={onNewMission} onClear={clearFilters} />
          ) : (
            <Refreshing busy={list.isPlaceholderData} label={t("common.loading")}>
              {list.isPending && <LoadingList count={6} />}
              {list.isError && !list.data && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
              {list.isSuccess && threads.length === 0 && (
                <TopicsEmpty tab={tab} filtered={filtered} onClear={clearFilters} onAll={() => setTab("all")} />
              )}
              {threads.length > 0 &&
                byDay(threads, i18n.language, t).map((group) => (
                  <section key={group.key} aria-label={group.label}>
                    <GroupHeading
                      className="topic-workbench__day"
                      title={group.label}
                      count={group.threads.length}
                      level={3}
                      align="center"
                    />
                    {group.threads.map((thread) => (
                      <TopicRow
                        key={thread.id}
                        thread={thread}
                        open={thread.id === openId}
                        onOpen={() => onOpen(thread.id)}
                        onClose={() => controls.request([thread], "close")}
                      />
                    ))}
                  </section>
                ))}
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
          <Button className="topic-workbench__new" block icon="plus" onClick={onNewMission}>
            {t("missions.new.open")}
          </Button>
          <p className="topic-workbench__hint">{t("threads.workbench.hint")}</p>
          {/* The page's own way to every topic, kept (quietly) beside the new-mission button. */}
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
        {/* `false` is a child React paints nothing for, so it must not hold the detail's column (the tablet's and
            the phone's list fills the width alone: the prototype has no empty column beside it). */}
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
  const keyOf = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const today = keyOf(now);
  const yesterday = keyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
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
            : new Intl.DateTimeFormat(language, {
                day: "numeric",
                month: "long",
                ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
              }).format(at);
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
 * A topic as the prototype's row (`.trow`): a dot for its unread, its title (two lines) with the time at its end, the
 * last line said in it with its author, then what it waits on, a mission's progress, how many messages it holds and
 * who is in it. The title is the keyboard's way in; the whole row is the pointer's. A "Resolved?" topic closes right
 * here, its chip's own button keeping the row from opening under it.
 */
function TopicRow({
  thread,
  open,
  onOpen,
  onClose,
}: {
  thread: ThreadInfo;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const actors = useActors();
  const last = thread.lastMessage;
  // One whose first message has no words at all (a join notice, a card) is named by its last line.
  const lastText = last ? previewBody(t, last.excerpt, last.meta ?? null, last.mediaKind) : "";
  const titled = threadTitle(thread);
  const title = titled || lastText;
  const unread = thread.unread ?? 0;
  const people = actorsOf(thread);
  const mission = thread.mission;
  const worker = thread.working ? (thread.worker ?? mission?.agentId ?? null) : null;
  // The agent offers the close on an open topic it judged settled; closing asks first when someone still works there.
  const resolved = thread.state === "open" && thread.suggestedResolved && thread.canManage;
  const done = mission ? Math.round((mission.planDone / Math.max(1, mission.planTotal)) * 100) : 0;
  const missionNames = mission ? actors.name({ type: "agent", id: mission.agentId }) : "";
  return (
    // biome-ignore lint/a11y: a mouse shortcut to the topic; the title button is the keyboard way
    <article
      className={cx("topic-row", open && "is-open", !titled && "topic-row--untitled")}
      aria-label={title}
      data-unread={unread > 0 || undefined}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button, a")) return;
        onOpen();
      }}
    >
      <TopicLeadMark thread={thread} unread={unread} resolved={Boolean(resolved)} />
      <div className="topic-row__body">
        <div className="topic-row__head">
          <Button variant="link" className="topic-row__name" onClick={onOpen}>
            {title}
          </Button>
          <span className="topic-row__time">{relativeTime(t, i18n.language, thread.lastActivityAt)}</span>
        </div>
        {last && lastText ? (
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
                  onClose();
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
}
