import type { Meta, StoryObj } from "@storybook/react-vite";
import { meWithRole } from "../../test/fake-api";
import { ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Work/Task page",
  parameters: {
    covers: { route: "/org/$orgId/issues/$number" },
  },
} satisfies Meta;
export default meta;

const task = (n: number) => `/org/${ORG_ID}/issues/${n}`;

/** To do, with a description, criteria, a due date and a person on it. */
export const Planned: StoryObj = screen(task(131));

/** An agent is working on it now: the work box shows its steps. */
export const AgentWorking: StoryObj = screen(task(129));

/** In review, with a pull request attached. */
export const InReview: StoryObj = screen(task(128));

export const Done: StoryObj = screen(task(126));

export const NotFound: StoryObj = screen(task(9999));

/** A member whose roles give no extra rights: no way to delete the task. */
export const MemberWithoutExtraRights: StoryObj = screen(task(131), {
  state: (s) => {
    meWithRole(s, []);
    return s;
  },
});
