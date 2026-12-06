import type { Meta, StoryObj } from "@storybook/react-vite";
import { ORG_ID } from "../app";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Invites",
  parameters: { covers: { route: "/org/$orgId/settings/$section" } },
} satisfies Meta;
export default meta;

/** Settings › Invites, as the workspace's owner sees it. */
export const Invites: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/invites`), tags: ["long-text"] };
