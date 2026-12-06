import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { ADA_ID, ENG_ID, ORG_ID, screen } from "../app";
import { said } from "./said";

const meta = {
  title: "Web/Chat/Threads",
  parameters: {
    covers: {
      route: "/org/$orgId/threads/",
      files: ["pages/ThreadsPage.tsx", "pages/ThreadPage.tsx", "components/threads"],
    },
  },
} satisfies Meta;
export default meta;

/** The threads page of a workspace with none. */
export const ListEmpty: StoryObj = screen(`/org/${ORG_ID}/threads`);

/** João's first message with its replies, in the panel beside #eng. */
export const ThreadPanel: StoryObj = screen(`/org/${ORG_ID}/c/${ENG_ID}?thread=m-1`, {
  state: (s) => {
    s.messages.push(
      said("t-1", { type: "agent", id: ADA_ID }, "The token expires in 15 minutes.", 30, { threadId: "m-1" }),
      said("t-2", { type: "person", id: "u-joao" }, "And the refresh?", 29, { threadId: "m-1" }),
    );
    return s;
  },
  play: async () => {
    await expect(
      await within(document.body).findByRole("complementary", { name: "Thread" }, { timeout: 5000 }),
    ).toBeVisible();
  },
});
