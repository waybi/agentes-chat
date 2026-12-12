import { renameSheet, SYSTEM, setValues, sheetIds, sheetLocale } from "@agenteschat/live";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { PHONE_QUERY } from "@/components/NavDrawer";
import type { FakeState } from "../../test/fake-api";
import { fakeLiveOf } from "../../test/fake-api";
import { ADA_ID, ENG_ID, ORG_ID, screen } from "../app";
import { plateGone, press } from "../plays";
import { said } from "./said";

const meta = {
  title: "Web/Chat/Threads",
  parameters: {
    covers: {
      route: "/org/$orgId/threads/",
      files: [
        "pages/ThreadsPage.tsx",
        "pages/ThreadPage.tsx",
        "components/threads/ThreadView.tsx",
        "components/threads/ThreadBits.tsx",
        "components/threads/ThreadLines.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const page = () => within(document.body);

/** João's first message in #eng, with two replies under it. */
const replied = (s: FakeState) => {
  s.messages.push(
    said("t-1", { type: "agent", id: ADA_ID }, "The token expires in 15 minutes.", 30, { threadId: "m-1" }),
    said("t-2", { type: "person", id: "u-joao" }, "And the refresh?", 29, { threadId: "m-1" }),
  );
  return s;
};

/** The threads page of a workspace with none. */
export const ListEmpty: StoryObj = screen(`/org/${ORG_ID}/threads`);

/** João's first message with its replies, in the panel beside #eng. */
export const ThreadPanel: StoryObj = screen(`/org/${ORG_ID}/c/${ENG_ID}?thread=m-1`, {
  state: replied,
  play: async () => {
    await expect(
      await within(document.body).findByRole("complementary", { name: "Thread" }, { timeout: 5000 }),
    ).toBeVisible();
  },
});

const threadLink = {
  layout: "fullscreen",
  covers: { route: "/org/$orgId/threads/$threadId" },
};

/** A channel thread's own link opens it in the panel beside #eng, at its first message. */
export const ThreadLink: StoryObj = {
  ...screen(`/org/${ORG_ID}/threads/m-1`, {
    state: replied,
    play: async () => {
      await expect(
        await within(document.body).findByRole("complementary", { name: "Thread" }, { timeout: 5000 }),
      ).toBeVisible();
      await plateGone();
    },
  }),
  parameters: threadLink,
};

/** A mission's thread keeps its own page, with the mission on top. */
export const MissionThread: StoryObj = {
  ...screen(`/org/${ORG_ID}/threads/m-1`, {
    prepare: async (api) => {
      await api.missions.create(ORG_ID, {
        agentId: ADA_ID,
        threadId: "m-1",
        title: "Fix the login refresh",
        goal: "Find why login answers 401 after the deploy and fix the token refresh.",
      });
    },
  }),
  parameters: threadLink,
};

/** A link to a thread that is gone, or not this person's to read. */
export const ThreadGone: StoryObj = {
  ...screen(`/org/${ORG_ID}/threads/thread-gone`, {
    play: async () => {
      await within(document.body).findByText("Thread not found", {}, { timeout: 5000 });
    },
  }),
  parameters: threadLink,
};

/** The thread's own page, its ⋯ open: see it in the channel, copy its link, close or archive it. */
export const ThreadMenu: StoryObj = screen(`/org/${ORG_ID}/threads/m-1`, {
  state: replied,
  play: async () => {
    await plateGone();
    await userEvent.click(await page().findByRole("button", { name: "More thread actions" }, { timeout: 5000 }));
    await expect(await page().findByRole("menu", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** Closing a thread an agent still works in asks what happens to the work first. */
export const CloseWhileAgentWorks: StoryObj = screen(`/org/${ORG_ID}/threads/m-1`, {
  state: replied,
  prepare: (api) => {
    const get = api.threads.get;
    api.threads.get = async (orgId, threadId) => ({ ...(await get(orgId, threadId)), working: true });
  },
  play: async () => {
    await plateGone();
    await userEvent.click(await page().findByRole("button", { name: "More thread actions" }, { timeout: 5000 }));
    await userEvent.click(await page().findByRole("menuitem", { name: /^Close/ }, { timeout: 5000 }));
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** #eng's header button with its threads in a popover: open, closed, and one long title. */
export const ChannelThreadsPopover: StoryObj = screen(`/org/${ORG_ID}/c/${ENG_ID}`, {
  prepare: async (api) => {
    const make = (id: string, title: string) =>
      api.threads.create(ORG_ID, {
        id,
        channelId: ENG_ID,
        firstMessageId: "m-1",
        lastMessageId: "m-1",
        title,
      } as Parameters<typeof api.threads.create>[1]);
    await make("th-login", "Login answers 401 after the deploy");
    await make("th-peak", "Booking times out at peak hours, and the retry queue grows until the next morning");
    await make("th-copy", "Onboarding copy");
    await api.threads.act(ORG_ID, "th-copy", "close");
  },
  play: async () => {
    // A phone has the button in the members sheet's head, from the header's members button.
    if (window.matchMedia(PHONE_QUERY).matches)
      await userEvent.click(await page().findByRole("button", { name: /^Channel members/ }, { timeout: 5000 }));
    const [threads] = await page().findAllByRole("button", { name: /^Threads: / }, { timeout: 5000 });
    await userEvent.click(threads as HTMLElement);
    await expect(await page().findByRole("dialog", { name: "Threads in #eng" }, { timeout: 5000 })).toBeVisible();
  },
});

/**
 * A live file attached in a topic, opened in the topic's drawer: the page's editor, editable in place. The drawer
 * exists only beside a docked topic on a wide window (on a phone the attachment opens the file's page), so this
 * story is pictured at desktop width only.
 */
export const TopicDrawerLiveFile: StoryObj = {
  tags: ["fixed-size"],
  ...screen(`/org/${ORG_ID}/c/${ENG_ID}?thread=m-1`, {
    state: replied,
    prepare: async (api) => {
      const live = fakeLiveOf.get(api);
      if (!live) throw new Error("no live fake");
      const file = await live.addFile(ORG_ID, {
        kind: "spreadsheet",
        title: "Budget 2027",
        init: (doc) => {
          const sheet = sheetIds(doc)[0] as string;
          renameSheet(doc, sheet, "Sheet 1", SYSTEM);
          setValues(
            doc,
            { sheet, row: 0, col: 0 },
            [
              ["Item", "Q1", "Q2"],
              ["Ads", "12000", "15000"],
              ["Events", "4000", "0"],
            ],
            sheetLocale("en-US"),
            SYSTEM,
          );
        },
      });
      await api.chat.post(ORG_ID, ENG_ID, {
        body: "The budget, as a sheet.",
        attachments: [file.id],
        threadId: "m-1",
      });
    },
    play: async () => {
      // The drawer's context is the topics view's docked topic: switch the channel to it first.
      await userEvent.click(await within(document.body).findByRole("radio", { name: /^Topics/ }, { timeout: 5000 }));
      await within(document.body).findByRole("complementary", { name: "Thread" }, { timeout: 5000 });
      await press(/Budget 2027/);
      await waitFor(() => expect(document.querySelector(".topic-drawer .lf-editor")).toBeTruthy(), {
        timeout: 10000,
      });
    },
  }),
  parameters: {
    covers: {
      route: "/org/$orgId/c/$channelId",
      files: ["components/threads/TopicDrawer.tsx", "components/threads/topic-drawer.css"],
    },
  },
};
