import type { Agent, Channel, Member } from "@agenteschat/client";
import { isPersonal } from "@agenteschat/client/lib/workspace-mode";
import { Button, Icon } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import { CallButton } from "@/calls/CallButton";
import { ChannelPinsButton } from "@/components/ChannelPins";
import { QueueButton } from "@/components/ComputerQueue";
import {
  ConversationMoreMenu,
  ConversationNameMenu,
  useConversationWallpaperMenu,
} from "@/components/ConversationMenu";
import { useChannelMenu } from "@/components/entity-menus";
import { groupWho } from "@/components/GroupCover";
import { GroupFace } from "@/components/GroupFace";
import { NavToggle } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { StretchStatusPill } from "@/components/StretchStatusPill";
import { HeaderSearch } from "@/components/search/HeaderSearch";
import { ConversationViewSwitch } from "@/components/threads/ConversationViewSwitch";
import { ChannelThreadsButton } from "@/components/threads/ThreadLines";
import type { ConversationView } from "@/hooks/useConversationView";
import { entityMenu } from "@/lib/entity-menu";
import "./channel-header.css";

/**
 * A channel's header: `#` and the name, which opens the channel's own list (as its right click, with this
 * conversation's background and the way to its settings), the topic beside it while it fits whole, then the search's
 * icon and the right column's toggle, whose sections hold the threads, the pins, the files and the members. A personal
 * workspace's group conversation (ADR 0159) heads as a DM does: its face (its agents, `GroupFace`), its name as written
 * and who is in it under it, its list behind a ⋯.
 */
export function ChannelHeader({
  channel,
  isMember,
  queueMachine,
  people,
  agents,
  onDetails,
  onSearch,
  searching,
  membersOpen,
  onMembers,
  view,
  onView,
  topicCount,
  columnOpen,
  onColumn,
}: {
  channel: Channel;
  isMember: boolean;
  /** The computer the channel's agents share: who waits in line for it shows first. */
  queueMachine: string | null;
  people: Member[];
  agents: Agent[];
  /** The cog: the channel's details dialog (description, members, archive…). */
  onDetails: () => void;
  /** Enter in the search: its results in the panel. */
  onSearch: () => void;
  /** Its results are showing: the search stays open. */
  searching: boolean;
  /** The members column (a sheet on a phone) is showing. */
  membersOpen: boolean;
  onMembers: () => void;
  /** Which of the conversation's two views is showing: its messages or its topics. */
  view: ConversationView;
  /** The switch between the two; without it the conversation has only its messages (a page of its own). */
  onView?: (view: ConversationView) => void;
  /** How many topics the conversation has (shown on the switch). */
  topicCount?: number;
  /** The right column (a sheet on a phone) is showing. */
  columnOpen: boolean;
  onColumn: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const personal = isPersonal(org);
  const channelEntries = useChannelMenu();
  const wallpaper = useConversationWallpaperMenu({
    channelId: channel.id,
    dm: false,
    name: personal ? channel.name : `#${channel.name}`,
  });
  const entries = () => channelEntries(channel, [wallpaper.entry]);
  const settings = t("shell.sidebarMenu.channelSettings");
  const total = people.length + agents.length;
  return (
    <header className="channel__header">
      <NavToggle />
      <div className="ac-actline channel__line">
        {personal ? (
          <div className="dm-who" {...entityMenu(entries)}>
            <div className="dm-who__text">
              <GroupFace agentIds={agents.map((a) => a.id)} size={36} />
              <h1 className="channel__title ac-captop">
                <span className="channel__name">{channel.name}</span>
              </h1>
              <span className="channel__topic channel__topic--line">{groupWho(t, me.user.id, people, agents)}</span>
            </div>
          </div>
        ) : (
          <div className="channel__head-text" {...entityMenu(entries)}>
            <h1 className="channel__title">
              <ConversationNameMenu build={entries}>
                <Icon name={channel.visibility === "private" ? "lock" : "channel"} className="channel__title-hash" />
                <span>{channel.name}</span>
              </ConversationNameMenu>
            </h1>
            {channel.topic && (
              <span className="channel__topic">
                <span>{channel.topic}</span>
              </span>
            )}
          </div>
        )}
        {/* Beside the name, as a DM's header has it (who, the switch, a spring, then the tools): the switch keeps its
            place and its whole width when the view's own buttons come and go or the column narrows beside a panel. */}
        {onView && (
          <div className="channel__views">
            <ConversationViewSwitch view={view} onView={onView} topicCount={topicCount} />
          </div>
        )}
        <div className="channel__acts">
          {isMember && <StretchStatusPill orgId={org.id} channelId={channel.id} />}
          <QueueButton machineId={queueMachine} />
          {isMember && <CallButton channelId={channel.id} />}
          {isMember && view === "messages" && (
            <ChannelThreadsButton channelId={channel.id} channelName={channel.name} />
          )}
          {isMember && <ChannelPinsButton channelId={channel.id} channelName={channel.name} />}
          <Button
            variant="tool"
            size="xs"
            iconOnly
            icon="cog"
            className="channel__icon channel__cog"
            aria-label={settings}
            title={settings}
            onClick={onDetails}
          />
          {total > 0 && (
            <Button
              variant="tool"
              size="xs"
              iconOnly
              icon="members"
              className="channel__icon channel__members-toggle"
              aria-label={t("channel.settingsNav.members")}
              aria-pressed={membersOpen}
              title={t("channel.settingsNav.members")}
              onClick={onMembers}
            />
          )}
          {isMember && <HeaderSearch channelId={channel.id} onOpen={onSearch} searching={searching} />}
          {personal && <ConversationMoreMenu build={entries} />}
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="sidebar"
            className="channel__icon channel__side-toggle"
            aria-label={t("sideColumn.title")}
            aria-pressed={columnOpen}
            title={t(columnOpen ? "channel.header.hideDetails" : "channel.header.showDetails")}
            onClick={onColumn}
          />
        </div>
      </div>
      {wallpaper.dialog}
    </header>
  );
}
