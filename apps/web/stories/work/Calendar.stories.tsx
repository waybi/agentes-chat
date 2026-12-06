import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Work/Calendar",
  parameters: {
    covers: { route: "/org/$orgId/calendar", files: ["pages/CalendarPage.tsx", "components/calendar/EventDialog.tsx"] },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/calendar`;
const page = () => within(document.body);

/** The week: events, and the due dates of tasks. */
export const Week: StoryObj = screen(path);

/** A day with nothing on it. */
export const QuietDay: StoryObj = screen(`${path}?day=2027-03-03`);

/** The side panel opened: an agent's event proposal above the month, on its day (a phone shows one day). */
export const PanelWithProposal: StoryObj = screen(`${path}?day=2026-10-15`, {
  play: async () => {
    const [toggle] = await page().findAllByRole("button", { name: "Show panel" }, { timeout: 5000 });
    await userEvent.click(toggle as HTMLElement);
    await expect(await page().findByLabelText("Event proposal", {}, { timeout: 5000 })).toBeVisible();
  },
});

export const NewEventDialog: StoryObj = screen(path, {
  play: async () => {
    const [button] = await page().findAllByRole("button", { name: "New event" }, { timeout: 5000 });
    await userEvent.click(button as HTMLElement);
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});

/** Monday's standup opened (`?day=` puts a phone's day view on Monday). */
export const EventDialog: StoryObj = screen(`${path}?day=2026-10-12`, {
  play: async () => {
    const [event] = await page().findAllByText("Product standup", {}, { timeout: 5000 });
    await userEvent.click(event as HTMLElement);
    await expect(await page().findByRole("dialog", {}, { timeout: 5000 })).toBeVisible();
  },
});
