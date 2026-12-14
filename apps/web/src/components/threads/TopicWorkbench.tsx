import type { ThreadActor, ThreadInfo } from "@agenteschat/client";
import { useMarkChannelThreadsRead, useThreadList } from "@agenteschat/client";
import { relativeTime } from "@agenteschat/client/lib/format";
import { previewBody } from "@agenteschat/client/lib/message-body";
import { threadMessageCount, threadStatus, threadTitle } from "@agenteschat/client/lib/threads";
import {
  AvatarStack,
  Button,
  cx,
  EmptyState,
  FilterToggle,
  GroupHeading,
  Icon,
  ListRow,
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
import { MissionStatusChip, missionSummaryStatusKey } from "@/components/missions/MissionBits";
import { MissionsTab } from "@/components/missions/MissionList";
import { useMediaQuery } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { UnreadCount } from "@/components/Sidebar";
import { lazyDialog } from "@/lib/lazy-dialog";
import { THREAD_TABS, type ThreadsTab } from "@/pages/thread-tabs";
import { ThreadStatusChip } from "./ThreadBits";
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
              size="sm"
              variant="ghost"
              iconOnly
              icon="chevronLeft"
              aria-label={t("threads.workbench.backToMessages")}
              title={t("threads.workbench.backToMessages")}
              onClick={onBackToMessages}
            />
          </div>
        )}
        <div className="topic-workbench__tools">
          <div className="topic-workbench__tabs">
            <Segmented
              size="sm"
              label={t("threads.tabsLabel")}
              value={tab}
              onValueChange={setTab}
              options={THREAD_TABS.map((v) => ({ value: v, label: t(`threads.tabs.${v}`) }))}
            />
          </div>
          <div className="topic-workbench__find">
            <span className="topic-workbench__search">
              <SearchField
                size="sm"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onClear={() => setQ("")}
                clearLabel={copy.clearSearch}
                placeholder={tab === "archived" ? t("threads.searchArchived") : t("threads.search")}
                aria-label={t("threads.search")}
              />
            </span>
            {!missions && (
              <FilterToggle icon="waiting" pressed={needsYou} onPressedChange={setNeedsYou}>
                {t("threads.needsYou")}
              </FilterToggle>
            )}
            {!missions && unreadIds.length > 0 && (
              <Button
                size="sm"
                variant="ghost"
                iconOnly
                icon="checks"
                loading={markAllRead.isPending}
                aria-label={t("unreads.markAll")}
                title={t("unreads.markAll")}
                onClick={() => markAllRead.mutate(unreadIds)}
              />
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
                    />
                    {group.threads.map((thread) => (
                      <TopicRow
                        key={thread.id}
                        thread={thread}
                        open={thread.id === openId}
                        onOpen={() => onOpen(thread.id)}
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
          <p>{t("threads.workbench.hint")}</p>
          <Button size="sm" icon="flag" onClick={onNewMission}>
            {t("missions.new.open")}
          </Button>
          <Link to="/org/$orgId/threads" params={{ orgId: org.id }} search={{ channel: channelId }}>
            {t("threads.popover.seeAll")}
          </Link>
        </div>
      </section>
      <TopicDrawerContext.Provider value={openDrawer}>
        {/* `false` is a child React paints nothing for, so it must not hold the detail's column (the tablet's and
            the phone's list fills the width alone: the prototype has no empty column beside it). */}
        {Boolean(children) && (
          <div className="topic-workbench__detail">
            {detailOnly && onBackFromDetail && (
              <div className="topic-workbench__nav">
                <Button
                  size="sm"
                  variant="ghost"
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

/** Who carries the topic: the mission's agent, else the agent who spoke last, else the last agent in it, else whoever started it. */
function leadOf(thread: ThreadInfo): { type: "person" | "agent"; id: string } {
  if (thread.mission) return { type: "agent", id: thread.mission.agentId };
  const lastAuthor = thread.lastMessage?.author;
  if (lastAuthor?.type === "agent" && lastAuthor.id) return { type: "agent", id: lastAuthor.id };
  const agent = actorsOf(thread)
    .filter((p) => p.type === "agent")
    .at(-1);
  return agent ?? actorOf(thread.rootAuthor);
}

/**
 * A topic in the kit's list row: who carries it, its title, the last line said in it, then what it waits on, who is
 * in it and how many messages it holds. The whole row is one button that opens the topic.
 */
function TopicRow({ thread, open, onOpen }: { thread: ThreadInfo; open: boolean; onOpen: () => void }) {
  const { t, i18n } = useTranslation();
  const actors = useActors();
  const lead = leadOf(thread);
  const last = thread.lastMessage;
  // A topic with nothing but its first message says it once: its last line would repeat the title. One whose first
  // message has no words at all (a join notice, a card) is named by its last line.
  const lastText = last ? previewBody(t, last.excerpt, last.meta ?? null, last.mediaKind) : "";
  const title = threadTitle(thread) || lastText;
  const unread = thread.unread ?? 0;
  const people = actorsOf(thread);
  const missionAgent = thread.mission ? actors.name({ type: "agent", id: thread.mission.agentId }) : "";
  const worker = thread.working ? (thread.worker ?? thread.mission?.agentId ?? null) : null;
  // Only what asks for something is tagged; a quiet open topic is plain.
  const tag =
    thread.mission && thread.state === "open" ? (
      <MissionStatusChip status={missionSummaryStatusKey(thread.mission, thread.working)} />
    ) : threadStatus(thread) !== "open" || thread.wait ? (
      <ThreadStatusChip thread={thread} />
    ) : thread.suggestedResolved && thread.canManage ? (
      // On the Threads page this is the one-click close ("Resolved? Close"); here the row is one button, so it only
      // says that the agent thinks it is settled (the open topic's ⋯ menu closes it).
      <span className="topic-row__resolved">
        <Icon name="check" size={14} />
        {t("threads.resolvedTag")}
      </span>
    ) : null;
  const meta = thread.mission ? (
    <>
      <b>{t("missions.pinned.lab")}</b> ·{" "}
      {t("missions.items", { done: thread.mission.planDone, count: thread.mission.planTotal })}
      {missionAgent ? ` · ${missionAgent}` : ""}
    </>
  ) : last && lastText !== title ? (
    t("threads.lastLine", { name: actors.name(actorOf(last.author)), text: lastText })
  ) : undefined;
  return (
    <ListRow
      clamp
      className={cx("topic-row", open && "is-open")}
      lead={
        <ActorAvatar
          actor={lead}
          name={actors.name(lead)}
          size="xs"
          running={lead.type === "agent" && lead.id === worker}
        />
      }
      title={title}
      meta={meta}
      foot={
        <>
          {tag}
          {people.length > 1 && (
            <AvatarStack aria-label={people.map((p) => actors.name(p)).join(", ")}>
              {people.slice(0, 3).map((p) => (
                <ActorAvatar key={`${p.type}:${p.id}`} actor={p} name={actors.name(p)} size="xs" />
              ))}
            </AvatarStack>
          )}
          {people.length > 3 && <span>+{people.length - 3}</span>}
          <span>
            {t("threads.messages", { count: threadMessageCount(thread) })} ·{" "}
            {relativeTime(t, i18n.language, thread.lastActivityAt)}
          </span>
        </>
      }
      trailing={unread > 0 ? <UnreadCount count={unread} quiet /> : undefined}
      aria-label={title}
      aria-current={open ? "true" : undefined}
      onClick={onOpen}
    />
  );
}
