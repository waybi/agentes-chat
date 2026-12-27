import { type MessagePin, usePinMessage, usePins } from "@agenteschat/client";
import { clockAt } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import { pinPreview, pinsIn } from "@agenteschat/client/lib/pins";
import { appAuthor } from "@agenteschat/client/lib/via";
import { AppMark, Button, CloseButton, CountChip, Icon } from "@agenteschat/ui";
import { type ReactElement, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useChannelActions } from "@/components/channel-actions";
import { HeaderList } from "@/components/HeaderList";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import "./threads/threads.css";
import { ErrorState, LoadingList } from "@/components/Loading";

/**
 * The pinned bar under a conversation's header (channel, DM or thread), only while something is pinned there: the
 * latest pin (who wrote it, its first line) and how many there are. A click opens every pin (`PinsPopover`).
 */
export function ChannelPinnedBar(props: {
  channelId: string;
  channelName?: string;
  threadId?: string;
  /** The conversation's rows are on screen: the bar is not what the opening waits for. */
  enabled?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const pins = pinsIn(usePins(org.id, props.channelId, props.enabled !== false).data ?? [], props.threadId);
  const [index, setIndex] = useState(0);
  if (pins.length === 0) return null;
  const activeIndex = index < pins.length ? index : 0;
  const current = pins[activeIndex] ?? pins[0];
  if (!current) return null;
  const multi = pins.length > 1;
  const railCount = Math.min(pins.length, 4);
  const activeRail =
    pins.length <= 4 ? activeIndex : Math.min(railCount - 1, Math.floor((activeIndex / pins.length) * railCount));
  return (
    <div className="pinbar-wrap" data-multi={multi ? "true" : undefined}>
      <div className="pinbar-shell">
        <div className="pinbar-card">
          {multi && (
            <span className="pinbar__rails" aria-hidden="true">
              {Array.from({ length: railCount }, (_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed visual step segments
                <span key={i} className="pinbar__rail" data-active={i === activeRail || undefined} />
              ))}
            </span>
          )}
          <PinsPopover {...props} align="start">
            <button type="button" className="pinbar" aria-label={t("channel.pins.button", { count: pins.length })}>
              <Icon name="pin" size={14} />
              <span className="pinbar__text">
                <b>{dir.authorName(current.message.author, current.message.meta)}</b> {pinPreview(t, current)}
              </span>
              {multi && (
                <CountChip>
                  {activeIndex + 1}/{pins.length}
                </CountChip>
              )}
            </button>
          </PinsPopover>
          {multi && (
            <div className="pinbar__nav">
              <Button
                variant="tool"
                size="xs"
                iconOnly
                icon="chevronLeft"
                className="pinbar__step"
                aria-label={t("common.previous", "上一条置顶")}
                onClick={() => setIndex((i) => (i - 1 + pins.length) % pins.length)}
              />
              <Button
                variant="tool"
                size="xs"
                iconOnly
                icon="chevronRight"
                className="pinbar__step"
                aria-label={t("common.next", "下一条置顶")}
                onClick={() => setIndex((i) => (i + 1) % pins.length)}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The channel header's pin: every pin of the channel, or that there are none yet. `sheet`: on the members sheet. */
export function ChannelPinsButton({
  channelId,
  channelName,
  sheet,
  open,
  onOpenChange,
  hideTrigger,
}: {
  channelId: string;
  channelName: string;
  sheet?: boolean;
  /** Controlled from a compact header's overflow menu: the popover opens without a button of its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <PinsPopover
      channelId={channelId}
      channelName={channelName}
      align="end"
      sheet={sheet}
      open={open}
      onOpenChange={onOpenChange}
    >
      {hideTrigger ? null : (
        <button
          type="button"
          className="ac-btn ac-btn--ghost ac-btn--tool ac-btn--icon channel__icon channel__pin"
          aria-label={t("channel.header.pins")}
          title={t("channel.header.pins")}
        >
          <Icon name="pin" />
        </button>
      )}
    </PinsPopover>
  );
}

/**
 * Every pin here, the latest first, from its trigger (`children`): a row goes to the message (paged in and
 * highlighted; a thread's opens its thread at it), "Desafixar" for whoever may post. Live through `message.pinned` /
 * `message.unpinned`, which refresh the pins query.
 */
function PinsPopover({
  channelId,
  channelName,
  threadId,
  align,
  sheet,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  children,
}: {
  channelId: string;
  /** A channel's name (`#name` in the list's title); none in a DM or a thread. */
  channelName?: string;
  threadId?: string;
  align: "start" | "end";
  sheet?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactElement<{ onClick?: () => void }> | null;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const actions = useChannelActions();
  const pin = usePinMessage(org.id);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = controlledOnOpenChange ?? setUncontrolledOpen;
  const read = usePins(org.id, channelId);
  const pins = pinsIn(read.data ?? [], threadId);
  const mayUnpin = can(org, "post");
  const go = (p: MessagePin) => {
    setOpen(false);
    if (!threadId && p.threadId && actions?.openThread) actions.openThread(p.threadId, p.messageId);
    else actions?.jumpTo?.(p.messageId);
  };
  const title = channelName ? t("channel.pins.in", { channel: channelName }) : t("channel.pins.title");
  return (
    <HeaderList
      sheet={sheet}
      open={open}
      onOpenChange={setOpen}
      align={align}
      className="thread-pop pins-pop"
      label={channelName ? t("channel.pins.label", { channel: channelName }) : t("channel.pins.title")}
      title={title}
      head={
        <div className="thread-pop__head">
          <b>{title}</b>
          <small>{pins.length}</small>
        </div>
      }
      trigger={children}
    >
      {read.isLoading && <LoadingList count={3} />}
      {read.isError && !read.data && <ErrorState error={read.error} onRetry={() => void read.refetch()} />}
      {read.isSuccess && pins.length === 0 && <p className="thread-pop__empty">{t("channel.pins.empty")}</p>}
      <ul className="thread-pop__list">
        {pins.map((p) => {
          const author = p.message.author;
          const name = dir.authorName(author, p.message.meta);
          return (
            <li key={p.messageId} className="pins-pop__item">
              <button type="button" className="thread-pop__row ac-mediarow ac-mediarow--beside" onClick={() => go(p)}>
                <span className="ac-mediarow__face">
                  {author.type === "app" ? (
                    <AppMark color={appAuthor(p.message.meta)?.color ?? "graphite"} name={name} size={24} />
                  ) : author.id ? (
                    <ActorAvatar actor={{ type: author.type, id: author.id }} name={name} />
                  ) : (
                    <span />
                  )}
                </span>
                <span className="ac-mediarow__head thread-pop__name ac-captop ac-tailrow">
                  <b>{name}</b>
                  <small className="pins-pop__time ac-tail">{clockAt(i18n.language, p.message.createdAt)}</small>
                </span>
                <small className="ac-mediarow__body thread-pop__sub">{pinPreview(t, p)}</small>
              </button>
              {mayUnpin && (
                <CloseButton
                  label={t("channel.pins.unpin", { name })}
                  title={t("contextMenu.unpin")}
                  onClick={() => pin.mutate({ channelId, messageId: p.messageId, pinned: false })}
                />
              )}
            </li>
          );
        })}
      </ul>
    </HeaderList>
  );
}
