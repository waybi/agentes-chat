import { keys, type Message, useConsultations, useExchangeConversation } from "@agenteschat/client";
import {
  type ConsultLineState,
  type ConsultPairItem,
  consultChoiceKey,
  consultChoiceOf,
  consultChoices,
  consultLineState,
  consultPivot,
  consultReasonText,
  openableConsultation,
} from "@agenteschat/client/lib/consult-group";
import { dayLabel, joinNames, namesText } from "@agenteschat/client/lib/format";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { buildTimeline } from "@agenteschat/client/lib/timeline";
import { AvatarStack, Button, cx, DayDivider, Dialog, DialogFooter, Icon, Segmented } from "@agenteschat/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { anchorsScroll } from "@/chat/anchor";
import { MessageBody } from "@/chat/MessageBody";
import { AgentAvatar } from "@/components/AgentAvatar";
import { consultLineLabel } from "@/components/ConsultGroup";
import { type ChannelActions, ChannelActionsContext } from "@/components/channel-actions";
import { ErrorState, LoadingConversation } from "@/components/Loading";
import { MetaLine } from "@/components/MetaLine";
import { useNow } from "@/components/missions/MissionBits";
import { useMediaQuery } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { SidePanel } from "@/components/SidePanel";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

/**
 * A question an agent asked another from this conversation ("Theo ⇄ Iris", from its line in the reply's block):
 * opens in the docked right split column on desktop (and as a dialog on narrow/phone viewports). Read only: people
 * don't write in the agents' DM; to change course they talk to the agent that asked (`onTalk` puts its handle in the
 * composer).
 */
export function ConsultationDialog({
  channelId,
  channelName,
  consultationId: opened,
  group,
  onClose,
  onTalk,
  onAnswer,
  renderMessage,
}: {
  /** The conversation that asked (its access opens the question). */
  channelId: string;
  /** Its name; null in a DM, where the dialog names no channel. */
  channelName: string | null;
  consultationId: string;
  /** The questions of the row that opened it, when it stands for several agents. */
  group?: readonly ConsultPairItem[];
  onClose: () => void;
  /** "Falar com o Theo": closes the pane and mentions the agent that asked. */
  onTalk: (handle: string) => void;
  /** "Responder" on a question card: closes the pane for the conversation's composer. */
  onAnswer: () => void;
  renderMessage: (message: Message, grouped: boolean) => ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const wide = useMediaQuery("(min-width: 861px)");
  // The server decides who may stop it (who asked, the agent's owner, an admin) and the toast says when it refused.
  const stop = useMutation({
    mutationFn: (runId: string) => api.agents.cancelRun(org.id, runId),
    onError: () => toast.show(t("work.stopFailed"), "error"),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.consultations(org.id, channelId) }),
  });
  // The row's questions as the conversation's list has them now: an answer arriving shows on its choice.
  const listed = useConsultations(org.id, channelId, Boolean(group && group.length > 1));
  const items = useMemo(
    () => (group ?? []).map((g) => listed.data?.find((c) => c.id === g.id) ?? g),
    [group, listed.data],
  );
  // On the opened agent's own exchange as its asker asked it, so the title and "Falar com" stay on the asker.
  const [pick, setPick] = useState(() =>
    group && group.length > 1
      ? (consultChoiceOf(consultChoices(group, Date.now(), consultPivot(group)), group, opened)?.opens ?? opened)
      : opened,
  );
  const consultationId = pick;
  // The whole exchange its row stands for: the other questions between the same two agents come in it too.
  const query = useExchangeConversation(org.id, channelId, consultationId);
  const c = query.data?.consultation;
  const list = query.data?.messages;
  const now = useNow(c?.status === "open" || items.some((i) => i.status === "open"));
  // The agent every question of the row shares: its asker, or, for a line of several asking one agent ("Theo and Iris
  // ⇄ Atlas"), the one they asked, so the dialog offers one choice per asker.
  const askerOf = consultPivot(items);
  const choices = consultChoices(items, now, askerOf).filter((ch) => openableConsultation(ch.opens));
  const several = choices.length > 1;
  const picked = consultChoiceOf(choices, items, pick) ?? choices[0];
  const timeline = useMemo(() => buildTimeline(list ?? [], [], []), [list]);
  // While a chosen exchange loads, the row's asker still names the pane; several askers name it by the one they asked.
  const asker = dir.agentById.get(c?.agentId ?? askerOf ?? "");
  const head = several ? dir.agentById.get(askerOf ?? "") : asker;
  const consulted = dir.agentById.get(
    c?.consultedAgentId ?? (items.find((i) => i.id === pick) ?? items[0])?.consultedAgentId ?? "",
  );
  const from = agentGrammar(asker?.name ?? t("channel.unknownAgent"));
  const to = agentGrammar(consulted?.name ?? t("channel.unknownAgent"));
  const label = t("chat.consultPanel.label", {
    from: from.name,
    to: to.name,
  });
  const nameOf = (id: string) => dir.agentById.get(id)?.name ?? t("channel.unknownAgent");
  const state = c ? consultLineState(c, now) : null;
  const reason = c ? consultReasonText(t, c, from.name) : null;
  // The cards keep their buttons (a question answers in its own field); nothing else acts
  // here: no reply, no thread, no quote (the messages live in the agents' DM). Stable: rows don't redraw for it.
  const latest = useRef({ onTalk, onAnswer, onClose });
  latest.current = { onTalk, onAnswer, onClose };
  const actions = useMemo<ChannelActions>(
    () => ({
      insertMention: (handle) => latest.current.onTalk(handle),
      retry: () => undefined,
      editUnsent: () => undefined,
      resend: () => undefined,
      focusComposer: () => latest.current.onAnswer(),
      channelAgents: [],
    }),
    [],
  );

  // Close the docked consultation pane on Escape or when a digest split pane opens.
  useEffect(() => {
    if (!wide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        latest.current.onClose();
      }
    };
    const onOtherPane = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id && id !== "__thread_panel__") latest.current.onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("digest-pane:open", onOtherPane);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("digest-pane:open", onOtherPane);
    };
  }, [wide]);

  // The consulted agent's own words came: its last one is the answer. Left out (its run also answers a question
  // from another conversation), the answer shows on its own.
  const said = list?.some((m) => m.author.id === c?.consultedAgentId && m.channelId !== channelId) ?? false;

  // Read only: to change course, talk to the agent that asked.
  const readOnly = (
    <span className="ac-iconline">
      <Icon name="lock" size={16} />
      <span>
        <b>{t("chat.consultPanel.readOnly")}</b>{" "}
        {t("chat.consultPanel.steer", { name: from.name, context: from.context })}
      </span>
    </span>
  );
  const rows: ReactNode[] = [];
  for (const item of timeline) {
    if (item.kind === "day") rows.push(<DayDivider key={item.key}>{dayLabel(t, i18n.language, item.iso)}</DayDivider>);
    else if (item.kind === "message")
      rows.push(<Fragment key={item.key}>{renderMessage(item.message, item.grouped)}</Fragment>);
  }

  const titleNode = (
    <span className="consult-title">
      {several ? (head?.name ?? from.name) : from.name}
      <Icon name="swap" size={16} label={t("newAgent.and")} inline />
      {several
        ? namesText(
            t,
            choices.map((ch) => nameOf(ch.agentId)),
            1,
          )
        : to.name}
    </span>
  );

  const subtitleNode = (
    <MetaLine
      where={channelName ? t("chat.consultPanel.where", { channel: channelName }) : t("chat.consultPanel.whereDm")}
      parts={list && list.length > 0 ? [t("chat.consultPanel.messages", { count: list.length })] : []}
    />
  );

  const leadingNode = c && (
    <AvatarStack>
      <AgentAvatar agentId={several ? (askerOf ?? c.agentId) : c.agentId} size="sm" name={from.name} state="idle" />
      {several ? (
        choices
          .slice(0, 3)
          .map((ch) => (
            <AgentAvatar
              key={ch.agentId}
              agentId={ch.agentId}
              size="sm"
              name={nameOf(ch.agentId)}
              state={faceState(ch.state)}
            />
          ))
      ) : (
        <AgentAvatar agentId={c.consultedAgentId} size="sm" name={to.name} state={faceState(state)} />
      )}
    </AvatarStack>
  );

  const choiceNode = several && picked && (
    <Segmented
      size="sm"
      className="consult-dialog__choice"
      label={t("chat.consultPair.labelMany", {
        from: from.name,
        to: joinNames(
          choices.map((ch) => nameOf(ch.agentId)),
          t,
        ),
      })}
      value={picked.agentId}
      onValueChange={(agentId) => setPick(choices.find((ch) => ch.agentId === agentId)?.opens ?? pick)}
      options={choices.map((ch) => ({
        value: ch.agentId,
        mark: <AgentAvatar agentId={ch.agentId} size="xs" name={nameOf(ch.agentId)} state="idle" />,
        label: nameOf(ch.agentId),
        hint: t(consultChoiceKey(ch.state, ch.item)),
      }))}
    />
  );

  const messagesNode = (
    <section
      className="channel__messages consult-dialog__list"
      // Its rows are drawn whole where the browser can't hold the place (layout.css): it never marks them sized.
      data-manual-anchor={anchorsScroll() ? undefined : ""}
      aria-label={label}
    >
      {query.isLoading && <LoadingConversation />}
      {query.isError && !query.data && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {query.isSuccess && !query.data && <p className="thread-origin">{t("chat.consultPanel.missing")}</p>}
      {rows}
      {c?.status === "answered" && c.answer && !said && (
        <div className="ac-consult__body ac-consult__body--inline consult-answer">
          <small>{t("chat.consultation.answerOf", { name: to.name, context: to.context })}</small>
          <div className="ac-consult__text">
            <MessageBody body={c.answer} resolveMention={dir.mentionName} mentionTone={dir.mentionTone} />
          </div>
        </div>
      )}
      {/* At work, the consulted agent's face over it wears its aura (ADR 0084 §26): the words alone. An answer kept
          with the agents (its run answers agents only) still says it came. */}
      {c && state && (state !== "answered" || !c.answer) && (
        <p className={cx("cn-line", state !== "working" && "ac-iconline")} aria-live="polite">
          {state !== "working" && (
            <Icon
              name={
                state === "delivered" || state === "answered"
                  ? "check"
                  : state === "waiting" || state === "offline" || state === "handedOn"
                    ? "waiting"
                    : "clock"
              }
              size={14}
            />
          )}
          <span className="cn-line__text">{consultLineLabel(t, state, c, to)}</span>
          {reason && <span className="cn-line__text">{reason}</span>}
        </p>
      )}
    </section>
  );

  const footerActions = (
    <>
      {/* The line that opened it says only who asked whom: stopping the asked agent's work happens here. */}
      {c?.status === "open" && c.consultedRunId && (
        <Button
          size="sm"
          variant="danger"
          disabled={stop.isPending || stop.isSuccess}
          onClick={() => stop.mutate(c.consultedRunId as string)}
        >
          {t("work.stop")}
        </Button>
      )}
      {asker && (
        <Button size="sm" icon="message" onClick={() => onTalk(asker.handle)}>
          {t("chat.consultPanel.talk", { name: from.name, context: from.context })}
        </Button>
      )}
    </>
  );

  if (wide) {
    return (
      <ChannelActionsContext.Provider value={actions}>
        <SidePanel docked label={label} onClose={onClose} className="consult-pane">
          <header className="consult-pane__head">
            <div className="consult-pane__who">
              {leadingNode}
              <div className="consult-pane__titles">
                <div className="consult-pane__title">{titleNode}</div>
                <div className="consult-pane__sub">{subtitleNode}</div>
              </div>
            </div>
            <div className="consult-pane__close">
              <Button size="xs" variant="tool" iconOnly icon="close" aria-label={t("common.close")} onClick={onClose} />
            </div>
          </header>
          {choiceNode}
          <div className="consult-pane__body">{messagesNode}</div>
          <footer className="consult-pane__foot">
            <div className="consult-pane__note">{readOnly}</div>
            <div className="consult-pane__acts">{footerActions}</div>
          </footer>
        </SidePanel>
      </ChannelActionsContext.Provider>
    );
  }

  return (
    <ChannelActionsContext.Provider value={actions}>
      <Dialog
        open
        onOpenChange={(open) => !open && onClose()}
        title={titleNode}
        subtitle={subtitleNode}
        leading={leadingNode}
        closeLabel={t("common.close")}
        className="consult-dialog"
      >
        {choiceNode}
        {messagesNode}
        <DialogFooter bar note={readOnly}>
          {footerActions}
        </DialogFooter>
      </Dialog>
    </ChannelActionsContext.Provider>
  );
}

/** A consulted agent's face by where its question stands: thinking at work, waiting on someone. */
const faceState = (state: ConsultLineState | null) =>
  state === "working" ? "thinking" : state === "waiting" ? "waiting" : "idle";
