import { CountChip, Tabs } from "@agenteschat/ui";
import { useTranslation } from "react-i18next";
import type { ConversationView } from "@/hooks/useConversationView";

/**
 * The switch between a conversation's two views, "Messages | Topics N" (prototype v2's `.vswitch`). A channel's
 * header and a DM's share it: it lives here, beside `ThreadView`, because both pages host it, and one implementation
 * keeps the tablist semantics, the words and the count chip from drifting between them. The view itself is kept per
 * conversation by `useConversationView`.
 */
export function ConversationViewSwitch({
  view,
  onView,
  topicCount,
}: {
  /** Which view is showing. */
  view: ConversationView;
  /** The other view, picked. */
  onView: (view: ConversationView) => void;
  /** How many topics the conversation has (the chip after "Topics"); nothing while the list is still unknown. */
  topicCount?: number;
}) {
  const { t } = useTranslation();
  return (
    <Tabs<ConversationView>
      value={view}
      onValueChange={onView}
      label={t("threads.workbench.viewLabel")}
      variant="segmented"
      size="xs"
      surface="glass"
      items={[
        { value: "messages", label: t("threads.workbench.messages") },
        {
          value: "topics",
          label: (
            <>
              <span>{t("threads.workbench.topics")}</span>
              {topicCount !== undefined && <CountChip size="sm">{topicCount}</CountChip>}
            </>
          ),
        },
      ]}
    />
  );
}
