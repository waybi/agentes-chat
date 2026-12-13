import type { ThreadInfo } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ADA_ID, ENG_ID, NOW, ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Chat/Channel",
  parameters: { covers: { route: "/org/$orgId/c/$channelId", files: ["pages/ChannelPage.tsx"] } },
} satisfies Meta;
export default meta;

/** #eng as Walter sees it: João asks Ada, Ada answers and asks to merge the fix. Also at the tablet widths. */
export const Messages: StoryObj = {
  ...screen(`/org/${ORG_ID}/c/${ENG_ID}`, {
    play: async () => {
      const [answer] = await within(document.body).findAllByText(/^Found it:/);
      await expect(answer).toBeVisible();
    },
  }),
  tags: ["mid-width"],
};

/** The line under each topic's title in the pictures below. */
const LINES: Record<string, string> = {
  "th-you": "the token refresh still compares seconds with milliseconds.",
  "th-working": "the queue is drained and the deploy is going out.",
  "th-resolved": "the refund now takes two days, not six.",
  "th-open": "booking times out at peak, every day around 10.",
  "th-mission": "the plan's second step is done, the third is running.",
  "th-later": "back tomorrow with the numbers.",
  "th-closed": "the onboarding copy is shipped.",
  "th-approval": "waiting for your approval to merge.",
};

/** A row with its own state, its last line and its faces: the fake's `create` makes plain open rows. */
function dressed(row: ThreadInfo): ThreadInfo {
  const base: ThreadInfo = {
    ...row,
    participants: [
      { type: "person", id: "u-joao" },
      { type: "person", id: "u-walter" },
      { type: "agent", id: ADA_ID },
    ],
    replyCount: 3,
    lastMessage: {
      author: { type: "person", id: "u-joao" },
      excerpt: LINES[row.id] ?? "…",
      meta: null,
      createdAt: row.lastActivityAt,
    },
  };
  if (row.id === "th-you") return { ...base, needsYou: true, unread: 2 };
  if (row.id === "th-working") return { ...base, working: true, worker: ADA_ID };
  if (row.id === "th-approval") return { ...base, working: true, wait: "approval" };
  if (row.id === "th-later") return { ...base, laterAt: new Date(NOW.getTime() + 60 * 60_000).toISOString() };
  if (row.id === "th-resolved") return { ...base, suggestedResolved: true };
  if (row.id === "th-closed") return { ...base, state: "closed" };
  return base;
}

/** The workbench's own list, where its rows are: the docked topic repeats a row's title in its head, so a query by
 *  words alone would find both. */
const topicList = () =>
  waitFor(() => {
    const list = document.querySelector(".topic-workbench__list");
    if (!list) throw new Error("the topics workbench's list did not open");
    return list as HTMLElement;
  });

/** #eng's topics: the bar, every state on a row, a mission's progress and the foot; the wide window opens its first. */
const topicStory = (unread: boolean): StoryObj => ({
  ...screen(`/org/${ORG_ID}/c/${ENG_ID}`, {
    prepare: async (api) => {
      const make = (id: string, title: string, extra: Record<string, unknown> = {}) =>
        api.threads.create(ORG_ID, {
          id,
          channelId: ENG_ID,
          firstMessageId: "m-1",
          lastMessageId: "m-1",
          title,
          ...extra,
        } as Parameters<typeof api.threads.create>[1]);
      await make("th-you", "The login still answers 401");
      await make("th-working", "Drain the retry queue");
      await make("th-resolved", "Refunds take six days");
      await make("th-open", "Booking times out at peak");
      await make("th-mission", "Split the billing page", {
        mission: { id: "mis-1", agentId: ADA_ID, status: "active", planDone: 2, planTotal: 4, waitingYou: 0 },
      });
      await make("th-later", "The numbers for last week");
      await make("th-closed", "Onboarding copy");
      await make("th-approval", "Merge the retry queue's fix", { wait: "approval" });
      await api.threads.act(ORG_ID, "th-closed", "close");
      // The rows' own state, line and faces, in both lists the page reads (the pane's and the panel's).
      const dress = (row: ThreadInfo) => (unread ? dressed(row) : { ...dressed(row), unread: 0 });
      const list = api.threads.list;
      api.threads.list = async (...args) => {
        const page = await list(...args);
        return { ...page, threads: page.threads.map(dress) };
      };
      const inChannel = api.threads.inChannel;
      api.threads.inChannel = async (...args) => {
        const page = await inChannel(...args);
        return { ...page, threads: page.threads.map(dress) };
      };
    },
    play: async () => {
      await userEvent.click(await within(document.body).findByRole("radio", { name: /^Topics/ }, { timeout: 5000 }));
      const list = await topicList();
      await expect(await within(list).findByText("The login still answers 401", {}, { timeout: 5000 })).toBeVisible();
    },
  }),
  parameters: {
    covers: {
      route: "/org/$orgId/c/$channelId",
      files: ["pages/ChannelPage.tsx", "components/threads/TopicWorkbench.tsx", "components/threads/ThreadBits.tsx"],
    },
  },
});
export const Topics: StoryObj = topicStory(true);

/** The same list with nothing unread: "Mark all as read" is still there, disabled. */
export const TopicsAllRead: StoryObj = topicStory(false);

/** The row's own "Resolved? Close": the chip turns to closed and the toast offers Undo. */
export const TopicResolvedClosed: StoryObj = {
  ...topicStory(true),
  play: async () => {
    await userEvent.click(await within(document.body).findByRole("radio", { name: /^Topics/ }, { timeout: 5000 }));
    const list = await topicList();
    const title = await within(list).findByText("Refunds take six days", {}, { timeout: 5000 });
    const row = title.closest(".topic-row") as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "Close" }));
    // The toast rises in: its words are there at once, its box drawn a frame later.
    const closed = await within(document.body).findByText(/^Thread closed/, {}, { timeout: 5000 });
    await waitFor(() => expect(closed).toBeVisible());
  },
};
