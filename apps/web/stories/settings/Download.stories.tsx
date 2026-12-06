import type { Meta, StoryObj } from "@storybook/react-vite";
import { ORG_ID } from "../app";
import { settingsScreen } from "./page";

const meta = {
  title: "Web/Settings/Download",
  parameters: { covers: { route: "/org/$orgId/settings/$section" } },
} satisfies Meta;
export default meta;

/** Settings › Download, as the workspace's owner sees it. */
export const Download: StoryObj = { ...settingsScreen(`/org/${ORG_ID}/settings/download`), tags: ["long-text"] };
