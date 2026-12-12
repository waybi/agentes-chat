import type { ThreadActor, ThreadInfo } from "@agenteschat/client";
import { useChannelThreads } from "@agenteschat/client";
import { relativeTime } from "@agenteschat/client/lib/format";
import { previewBody } from "@agenteschat/client/lib/message-body";
import { threadMessageCount, threadStatus, threadTitle } from "@agenteschat/client/lib/threads";
import { Button, cx, EmptyState, ListRow } from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useActors } from "@/components/actors";
import { LoadingList } from "@/components/Loading";
import { MissionStatusChip, missionSummaryStatusKey } from "@/components/missions/MissionBits";
import { useOrg } from "@/components/org-context";
import { UnreadCount } from "@/components/Sidebar";
import { ThreadStatusChip } from "./ThreadBits";
import "./topic-workbench.css";

/**
 * A conversation's own topics as a pane of their own: the "Topics" view of a channel, beside its messages (which stay
 * mounted, out of sight). One row per topic, most recent activity first, with the open one beside the list on a wide
 * window (`children`: the docked thread) or floating over it on a narrow one. No selection bar and no row actions
 * here: those stay on the Threads page, which is where topics are managed in bulk.
 */
export function TopicWorkbench({
  channelId,
  openId,
  onOpen,
  onNewMission,
  children,
}: {
  channelId: string;
  /** The topic open beside the list, if any. */
  openId: string | null;
  onOpen: (threadId: string) => void;
  onNewMission: () => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const list = useChannelThreads(org.id, channelId, "all");
  const threads = list.data?.threads ?? [];
  return (
    <div className="topic-workbench">
      <section className="topic-workbench__list" aria-label={t("threads.workbench.listLabel")}>
        {list.isPending ? (
          <LoadingList count={6} />
        ) : threads.length === 0 ? (
          <EmptyState size="panel" icon="thread" title={t("threads.workbench.emptyTitle")}>
            {t("threads.workbench.emptyText")}
          </EmptyState>
        ) : (
          threads.map((thread) => (
            <TopicRow key={thread.id} thread={thread} open={thread.id === openId} onOpen={() => onOpen(thread.id)} />
          ))
        )}
        <div className="topic-workbench__foot">
          <p>{t("threads.workbench.hint")}</p>
          <Button size="sm" icon="flag" onClick={onNewMission}>
            {t("missions.new.open")}
          </Button>
          {list.data?.nextCursor && (
            <Link to="/org/$orgId/threads" params={{ orgId: org.id }} search={{ channel: channelId }}>
              {t("threads.popover.seeAll")}
            </Link>
          )}
        </div>
      </section>
      {children}
    </div>
  );
}

/** An app (ADR 0251) has no face here. */
const actorOf = (a: ThreadActor) => ({
  type: a.type === "app" ? ("person" as const) : a.type,
  id: a.type === "app" ? "" : (a.id ?? ""),
});

/** Who carries the topic: the agent who spoke last, else the last agent in it, else whoever started it. */
function leadOf(thread: ThreadInfo): { type: "person" | "agent"; id: string } {
  const lastAuthor = thread.lastMessage?.author;
  if (lastAuthor?.type === "agent" && lastAuthor.id) return { type: "agent", id: lastAuthor.id };
  const agent = thread.participants
    .flatMap((p) => (p.id && p.type === "agent" ? [{ type: "agent" as const, id: p.id }] : []))
    .at(-1);
  return agent ?? actorOf(thread.rootAuthor);
}

/**
 * A topic in the kit's list row: who carries it, its title, the last line said in it, then what it waits on and how
 * many messages it holds. The whole row is one button that opens the topic.
 */
function TopicRow({ thread, open, onOpen }: { thread: ThreadInfo; open: boolean; onOpen: () => void }) {
  const { t, i18n } = useTranslation();
  const actors = useActors();
  const title = threadTitle(thread);
  const lead = leadOf(thread);
  const last = thread.lastMessage;
  const unread = thread.unread ?? 0;
  // Only what asks for something is tagged; a quiet open topic is plain.
  const tag =
    thread.mission && thread.state === "open" ? (
      <MissionStatusChip status={missionSummaryStatusKey(thread.mission, thread.working)} />
    ) : threadStatus(thread) !== "open" || thread.wait ? (
      <ThreadStatusChip thread={thread} />
    ) : null;
  return (
    <ListRow
      clamp
      className={cx("topic-row", open && "is-open")}
      lead={
        <ActorAvatar
          actor={lead}
          name={actors.name(lead)}
          size="xs"
          running={lead.type === "agent" && thread.working && thread.worker === lead.id}
        />
      }
      title={title}
      meta={
        last
          ? t("threads.lastLine", {
              name: actors.name(actorOf(last.author)),
              text: previewBody(t, last.excerpt, last.meta ?? null, last.mediaKind),
            })
          : undefined
      }
      foot={
        <>
          {tag}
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
