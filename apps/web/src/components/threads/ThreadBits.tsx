import type { ThreadAction, ThreadInfo } from "@agenteschat/client";
import { keys, liveThreadWorker, useFollowThread, useThreadMutation } from "@agenteschat/client";
import { type ThreadWorkState, threadWorkState, threadWorkWord } from "@agenteschat/client/lib/agent-work";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  hasThreadWork,
  isStalePlaceholderThread,
  stopThreadWork,
  type ThreadStatus,
  threadDisplayTitle,
  threadStatus,
  threadTitle,
} from "@agenteschat/client/lib/threads";
import { Button, Chip, cx, Dialog, DialogFooter, type IconName } from "@agenteschat/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { WorkingFace } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useStreams } from "@/realtime/context";

/**
 * Pieces every thread screen shares: the
 * state chip, and closing / archiving with a toast and "Desfazer" (plus the
 * question when an agent is still working there).
 */

/** A thread's own work, including a run heard before its list refreshes. The same worker lights every view of it. */
export function useThreadWork(thread?: ThreadInfo) {
  const live = useStreams((s) => (thread?.state === "open" ? liveThreadWorker(s, thread.channelId, thread.id) : null));
  if (thread?.state !== "open") return null;
  const state = threadWorkState(thread, Boolean(live));
  if (!state) return null;
  // While the list still shows a wait, its worker and time belong to that wait.
  const listed = thread.working && !thread.wait;
  const worker = (listed ? thread.worker : null) ?? live ?? thread.mission?.agentId ?? null;
  return {
    state,
    agentId: state === "working" ? worker : null,
    since: state === "later" || (state === "working" && !listed) ? null : (thread.since ?? null),
    laterAt: thread.laterAt ?? null,
  };
}

/** At work, no icon: its agent's face says it (ADR 0084 §26), beside the chip or leading it (`face`). */
const STATUS_ICON: Record<Exclude<ThreadStatus, "working">, IconName> = {
  needsYou: "waiting",
  open: "thread",
  closed: "check",
  archived: "archiveBox",
};

/** A neutral wait's icon (ADR 0084 addendum): the clock. */
const WAIT_ICON: Partial<Record<ThreadWorkState, IconName>> = {
  approval: "clock",
  input: "clock",
  computer: "clock",
  queued: "clock",
  later: "clock",
};

/**
 * "Esperando você", "Trabalhando", what its work waits on ("Esperando aprovação", "Na fila"), "Aberta", "Fechada",
 * "Arquivada": an icon and a word, never a dot. "Trabalhando" is the word alone where the face of the agent at it is
 * beside the chip; `face` where none is: its small face at work leads it.
 */
/** The topics pane's palette for a topic's state: the system's, by the kit's chip tones. */
const SYSTEM_TONE = { you: "accent", work: "purple", go: "green", wait: "orange", closed: "quiet" } as const;

type ThreadStatusThread = Pick<ThreadInfo, "state" | "working" | "needsYou" | "wait" | "laterAt" | "worker">;

export function ThreadStatusChip({
  thread,
  className,
  face = false,
  size,
  system = false,
}: {
  thread: ThreadStatusThread &
    Partial<Pick<ThreadInfo, "title" | "rootText" | "replyCount" | "lastMessage" | "mission">>;
  className?: string;
  face?: boolean;
  /** `sm`: the compact chip of a list's row. */
  size?: "md" | "sm";
  /** The system's palette (the topics pane's: yours, working, in progress, waiting, closed) in place of the kit's. */
  system?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const status = threadStatus(thread);
  // One state with the chip under its root (`threadWorkState`): a run in line counts as at work but reads "Na fila".
  const wait = status === "open" || status === "working" ? threadWorkState(thread) : null;
  const icon = wait ? WAIT_ICON[wait] : undefined;
  const stale = status === "open" && !wait && isStalePlaceholderThread(thread);
  // The state as a class of its own, so a list can give the chips its own palette (the topics workbench's dots and
  // bars, a conversation's own colors): what it says stays the same everywhere.
  const state =
    wait && icon
      ? "wait"
      : status === "needsYou"
        ? "you"
        : status === "working"
          ? "work"
          : stale
            ? "closed"
            : status === "open"
              ? "go"
              : "closed";
  const stateClass = system ? undefined : `thread-chip--${state}`;
  const tone = system ? SYSTEM_TONE[state] : status === "needsYou" ? "waiting" : "neutral";
  if (wait && icon) {
    return (
      <Chip icon={icon} tone={tone} size={size} className={cx("thread-chip", stateClass, className)}>
        {threadWorkWord(t, wait, { at: thread.laterAt, locale: i18n.language })}
      </Chip>
    );
  }
  if (stale) {
    return (
      <Chip icon="clock" tone={tone} size={size} className={cx("thread-chip", stateClass, className)}>
        {t("threads.status.stale")}
      </Chip>
    );
  }
  return (
    <Chip
      icon={status === "working" ? undefined : STATUS_ICON[status]}
      lead={status === "working" && face ? <WorkingFace agentId={thread.worker} /> : undefined}
      tone={tone}
      size={size}
      className={cx("thread-chip", stateClass, className)}
    >
      {t(`threads.status.${status}`)}
    </Chip>
  );
}

export type TopicLeadTone = "mission" | "resolve" | "you" | "wait" | "work" | "go" | "stale" | "done";

/**
 * The semantic leading tile (28×28 in a topic row, 20×20 compact in the docked topic header) beside a topic's title:
 * soft-tinted background + high-contrast status glyph, with the unread badge dot anchored at the top-right corner.
 */
type TopicLeadThread = Pick<
  ThreadInfo,
  "state" | "working" | "needsYou" | "wait" | "laterAt" | "worker" | "mission" | "suggestedResolved" | "canManage"
>;

export function TopicLeadMark({
  thread,
  unread = 0,
  resolved,
  compact = false,
}: {
  thread: TopicLeadThread & Partial<Pick<ThreadInfo, "title" | "rootText" | "replyCount" | "lastMessage">>;
  unread?: number;
  resolved?: boolean;
  compact?: boolean;
}) {
  const status = threadStatus(thread);
  const wait = status === "open" || status === "working" ? threadWorkState(thread) : null;
  const isResolved = resolved ?? Boolean(thread.state === "open" && thread.suggestedResolved && thread.canManage);
  const stale = status === "open" && !wait && !isResolved && isStalePlaceholderThread(thread);
  const tone: TopicLeadTone = thread.mission
    ? "mission"
    : isResolved
      ? "resolve"
      : status === "needsYou"
        ? "you"
        : wait
          ? "wait"
          : status === "working"
            ? "work"
            : stale
              ? "stale"
              : status === "open"
                ? "go"
                : "done";
  const archived = status === "archived";

  return (
    <span className={cx("topic-lead", `topic-lead--${tone}`, compact && "topic-lead--compact")} aria-hidden="true">
      <svg
        className="topic-lead__svg"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {tone === "mission" ? (
          <>
            <path d="M10 2.5 17.5 10 10 17.5 2.5 10Z" />
            <circle cx="10" cy="10" r="2.3" fill="currentColor" stroke="none" />
          </>
        ) : tone === "resolve" ? (
          <>
            <circle cx="10" cy="10" r="7" strokeDasharray="2.8 2.4" />
            <path d="m7.2 10.2 1.9 1.9 3.8-3.9" />
          </>
        ) : tone === "you" ? (
          <>
            <circle cx="10" cy="10" r="7" />
            <path d="M10 6.4v4.1" />
            <circle cx="10" cy="13.5" r="0.95" fill="currentColor" stroke="none" />
          </>
        ) : tone === "wait" ? (
          <>
            <circle cx="10" cy="10" r="7" />
            <path d="M10 6.2V10l2.6 1.6" />
          </>
        ) : tone === "work" ? (
          <>
            <circle cx="10" cy="10" r="6.8" strokeOpacity="0.32" />
            <path d="M10 3.2A6.8 6.8 0 0 1 16.8 10" />
            <circle cx="10" cy="10" r="2.2" fill="currentColor" stroke="none" />
          </>
        ) : tone === "stale" ? (
          <>
            <circle cx="10" cy="10" r="6.8" strokeDasharray="3 2.5" />
            <path d="M7.6 10h4.8" />
          </>
        ) : tone === "go" ? (
          <>
            <circle cx="10" cy="10" r="6.8" />
            <circle cx="10" cy="10" r="2.5" fill="currentColor" stroke="none" />
          </>
        ) : archived ? (
          <>
            <rect x="3.2" y="4.2" width="13.6" height="3.2" rx="1" />
            <path d="M4.5 7.4v7.2a1.4 1.4 0 0 0 1.4 1.4h8.2a1.4 1.4 0 0 0 1.4-1.4V7.4" />
            <path d="M8.3 10.8h3.4" />
          </>
        ) : (
          <>
            <circle cx="10" cy="10" r="7" />
            <path d="m7.1 10.2 2 2 3.9-4" />
          </>
        )}
      </svg>
      {!compact && <i className="topic-row__dot" aria-hidden="true" data-on={unread > 0 || undefined} />}
    </span>
  );
}

/** The action that undoes another (archive → unarchive goes back to open or closed on the server). */
const UNDO: Partial<Record<ThreadAction, ThreadAction>> = {
  close: "reopen",
  reopen: "close",
  archive: "unarchive",
  unarchive: "archive",
  move: "return",
  return: "move",
};

/** Follow or unfollow a thread (the header's bell, its root's menu), said in a toast; a refused one is put back. */
export function useFollowToggle() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const follow = useFollowThread(org.id);
  return (threadId: string, following: boolean) =>
    follow.mutate(
      { threadId, following },
      { onSuccess: () => toast.show(t(following ? "threads.actions.followed" : "threads.actions.unfollowed")) },
    );
}

/**
 * Fechar / Reabrir / Arquivar / Desarquivar (and Tirar do canal / Devolver)
 * on one or more threads: the request, a glass toast with "Desfazer", and,
 * when an agent is still working in one of them, the question "Parar e
 * fechar / Deixar terminar e fechar depois / Cancelar" (`dialog`).
 *
 * "Deixar terminar" closes now: the run keeps going and its reply lands in
 * the closed thread without reopening it (only a person's reply reopens one).
 * The server has no "close when done" yet (ADR 0029, "Not yet").
 */
export function useThreadControls() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const mutation = useThreadMutation(org.id);
  const dir = useDirectory(org.id);
  const [asking, setAsking] = useState<{ threads: ThreadInfo[]; action: "close" | "archive" } | null>(null);

  const run = async (threads: ThreadInfo[], action: ThreadAction, options: { undo?: boolean } = {}) => {
    // All at once: each thread shows its change as it is asked, not after the one before it answered.
    const answers = await Promise.all(
      threads.map((thread) =>
        mutation.mutateAsync({ type: "action", thread, action }).then(
          (saved) => saved ?? thread,
          (error: unknown) => {
            toast.show(errorText(t, error), "error");
            return null;
          },
        ),
      ),
    );
    const done = answers.filter((x): x is ThreadInfo => x !== null);
    if (done.length === 0 || options.undo === false) return done;
    const one = done.length === 1 ? done[0] : undefined;
    const back = UNDO[action];
    toast.show(
      one
        ? t(`threads.toast.${action}`, {
            title: threadTitle(one, dir.mentionName, t("channel.deleted")),
            channel: one.channelName,
          })
        : t(`threads.toast.${action}Many`, { count: done.length }),
      "info",
      back ? { label: t("threads.undo"), run: () => void run(done, back, { undo: false }) } : undefined,
    );
    return done;
  };

  const stopAndRun = async (threads: ThreadInfo[], action: "close" | "archive") => {
    const stopped = await stopThreadWork(api, org.id, threads);
    void qc.invalidateQueries({ queryKey: keys.threads(org.id) });
    if (!stopped) return toast.show(t("agentComputer.kept.stopFailed"), "error");
    await run(threads, action);
  };

  /** Asks first when someone is still working in a thread that would close or be archived. */
  const request = (threads: ThreadInfo[], action: ThreadAction) => {
    if ((action === "close" || action === "archive") && threads.some(hasThreadWork)) {
      setAsking({ threads, action });
      return;
    }
    void run(threads, action);
  };

  const working = asking?.threads.filter(hasThreadWork) ?? [];
  const dialog = (
    <Dialog
      open={Boolean(asking)}
      onOpenChange={(o) => !o && setAsking(null)}
      title={
        working.length === 1 && working[0]
          ? t("threads.work.titleOne", {
              title: threadDisplayTitle(working[0], t("threads.untitledBackground"), dir.mentionName),
            })
          : t("threads.work.titleMany", { count: working.length })
      }
      closeLabel={t("common.close")}
    >
      <DialogFooter>
        <Button onClick={() => setAsking(null)}>{t("common.cancel")}</Button>
        <Button
          icon="stop"
          onClick={() => {
            const a = asking;
            setAsking(null);
            if (a) void stopAndRun(a.threads, a.action);
          }}
        >
          {t(`threads.work.stop.${asking?.action ?? "close"}`)}
        </Button>
        <Button
          variant="primary"
          icon="clock"
          onClick={() => {
            const a = asking;
            setAsking(null);
            if (a) void run(a.threads, a.action);
          }}
        >
          {t(`threads.work.later.${asking?.action ?? "close"}`)}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  return { request, run, dialog, pending: mutation.isPending };
}

/**
 * After "Criar thread a partir daqui": open the thread and say so, with
 * "Ajustar" (the selection on the channel) and "Desfazer" (deletes it while
 * nobody replied). Built on the router, the API and the cache directly so the
 * toast still works after the channel it came from is gone.
 */
export function useThreadFlows() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const router = useRouter();
  const toast = useToast();
  const orgId = org.id;

  const openThread = (threadId: string) =>
    void router.navigate({ to: "/org/$orgId/threads/$threadId", params: { orgId, threadId } });
  const adjust = (thread: ThreadInfo) =>
    void router.navigate({
      to: "/org/$orgId/c/$channelId",
      params: { orgId, channelId: thread.context?.channelId ?? thread.channelId },
      search: { adjust: thread.id },
    });
  const undoCreate = async (thread: ThreadInfo) => {
    try {
      await api.threads.remove(orgId, thread.id);
    } catch (error) {
      toast.show(errorText(t, error), "error");
      return;
    }
    qc.removeQueries({ queryKey: keys.threadInfo(orgId, thread.id) });
    void qc.invalidateQueries({ queryKey: keys.threads(orgId) });
    void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", thread.channelId] });
    if (router.state.location.pathname.includes(thread.id)) {
      void router.navigate({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId: thread.channelId } });
    }
    toast.show(t("threads.toast.undone"));
  };
  const created = (thread: ThreadInfo) => {
    openThread(thread.id);
    toast.show(t("threads.toast.created", { count: thread.context?.count ?? 0 }), "info", [
      { label: t("threads.adjustAction"), run: () => adjust(thread) },
      { label: t("threads.undo"), run: () => void undoCreate(thread) },
    ]);
  };
  return { openThread, adjust, undoCreate, created };
}
