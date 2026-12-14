import type { ApiClient } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { userEvent, within } from "storybook/test";
import type { FakeState } from "../../test/fake-api";
import { ADA_ID, ENG_ID, ORG_ID, screen } from "../app";
import { onPage, press } from "../plays";
import { said } from "./said";

const meta = {
  title: "Web/Chat/TopicWorkbench",
  parameters: {
    covers: {
      route: "/org/$orgId/c/$channelId",
      files: [
        "components/threads/TopicWorkbench.tsx",
        "components/threads/TopicDrawer.tsx",
        "components/threads/topic-workbench.css",
        "components/threads/topic-drawer.css",
      ],
    },
  },
} satisfies Meta;
export default meta;

/** João's first message in #eng with two replies: the topic the workbench opens. */
const replied = (s: FakeState) => {
  s.messages.push(
    said("t-1", { type: "agent", id: ADA_ID }, "The token expires in 15 minutes.", 30, { threadId: "m-1" }),
    said("t-2", { type: "person", id: "u-joao" }, "And the refresh?", 29, { threadId: "m-1" }),
  );
  return s;
};

/** The conversation's topics: the open one, and two more rows under the day headings. */
const withTopics = async (api: ApiClient) => {
  const make = (id: string, title: string) =>
    api.threads.create(ORG_ID, {
      id,
      channelId: ENG_ID,
      firstMessageId: "m-1",
      lastMessageId: "m-1",
      title,
    } as Parameters<typeof api.threads.create>[1]);
  await make("th-budget", "Budget for next year");
  await make("th-login", "Login answers 401 after the deploy");
  await make("th-copy", "Onboarding copy");
};

/** The open topic (m-1) with a file card in it, the one the drawer opens. */
const withFile = async (api: ApiClient) => {
  const file = await api.artifacts.create(ORG_ID, {
    title: "Budget 2027",
    content: {
      kind: "table",
      columns: ["Item", "Q1", "Q2"],
      rows: [
        ["Ads", "12000", "15000"],
        ["Events", "4000", "0"],
      ],
    },
  });
  await api.chat.post(ORG_ID, ENG_ID, {
    body: "The budget, as a table.",
    attachments: [file.id],
    threadId: "m-1",
    openThread: true,
  });
};

/** The list's rows and the open topic (m-1) among them. */
const withRows = async (api: ApiClient) => {
  await withTopics(api);
  await api.chat.post(ORG_ID, ENG_ID, { body: "The token, refreshed.", threadId: "m-1", openThread: true });
};

const path = `/org/${ORG_ID}/c/${ENG_ID}?thread=m-1`;

const toTopics = async () => {
  await userEvent.click(await within(document.body).findByRole("radio", { name: /^Topics/ }, { timeout: 5000 }));
  await onPage(".topic-workbench");
};

/** The topics view's list: the conversation's topics, the filters and the search. */
export const List: StoryObj = {
  tags: ["mid-width"],
  ...screen(path, {
    state: replied,
    prepare: withTopics,
    play: toTopics,
  }),
};

/** The list alone: no topic open, the filters, the search and the rows (and the phone's way back to the messages). */
export const ListAlone: StoryObj = {
  tags: ["mid-width"],
  ...screen(`/org/${ORG_ID}/c/${ENG_ID}`, {
    state: replied,
    prepare: withRows,
    play: toTopics,
  }),
};

/** A topic open: beside the list on a desktop, in its place on a tablet or a phone. */
export const Detail: StoryObj = {
  tags: ["mid-width"],
  ...screen(path, {
    state: replied,
    prepare: withRows,
    play: toTopics,
  }),
};

/** A card of the open topic, in the drawer: docked, over the topic, or the phone's own column. */
export const Drawer: StoryObj = {
  tags: ["mid-width"],
  ...screen(path, {
    state: replied,
    prepare: async (api) => {
      await withRows(api);
      await withFile(api);
    },
    play: async () => {
      await toTopics();
      await press(/Budget 2027/);
      await onPage(".topic-drawer");
    },
  }),
};

/** The drawer full screen: it covers the workbench, the list and the topic under it. */
export const DrawerFull: StoryObj = {
  ...screen(path, {
    state: replied,
    prepare: async (api) => {
      await withRows(api);
      await withFile(api);
    },
    play: async () => {
      await toTopics();
      await press(/Budget 2027/);
      await onPage(".topic-drawer");
      await press("Full screen");
      await onPage(".topic-drawer--full");
    },
  }),
};
