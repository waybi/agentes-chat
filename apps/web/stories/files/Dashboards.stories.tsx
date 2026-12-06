import type { ApiClient } from "@agenteschat/client";
import { type ExampleWords, exampleWidgetSpec, type WidgetKind } from "@agenteschat/ui/widgets/spec";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ADA_ID, ATLAS_ID, fakeDashboardsOf, meWithRole, ORG_ID } from "../../test/fake-api";
import { dialogOpen, press } from "../plays";
import { filesScreen } from "./page";

const meta = {
  title: "Web/Files/Dashboards",
  parameters: {
    covers: {
      route: "/org/$orgId/dashboards/",
      files: ["pages/DashboardsPage.tsx", "pages/DashboardPage.tsx", "components/dashboards/parts.tsx"],
    },
  },
} satisfies Meta;
export default meta;

const WORDS: ExampleWords = {
  days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  vsYesterday: "vs. yesterday",
  goalLine: "248 of 400",
  goalNote: "On track for the month",
  lineNote: "Last 7 days",
  rows: ["Order 4371", "Order 4402", "Order 4410"],
  rowMeta: ["3 days", "2 days", "1 day"],
  items: ["Sales are up this week.", "Two orders are late."],
  stats: ["Orders", "Refunds", "Tickets"],
  rank: ["Ada", "Atlas", "Walter", "João", "Lodi"],
};

const WIDGETS: [string, WidgetKind, 1 | 2][] = [
  ["Revenue today", "kpi", 1],
  ["Monthly goal", "goal", 1],
  ["Orders by day", "bars", 2],
  ["Traffic", "line", 2],
  ["Late orders", "list", 1],
  ["Notes", "text", 1],
  ["Key numbers", "stats", 2],
  ["Top agents", "rank", 1],
];

const BOARD = "dash-team";

const withBoards = filesScreen;

/** The workspace's boards page: one for the team, one for a role, one only Walter sees, and an empty one. */
const prepareBoards = (api: ApiClient) => {
  const fake = fakeDashboardsOf.get(api);
  if (!fake) throw new Error("no dashboards fake");
  fake.addBoard({
    id: BOARD,
    title: "Acme today",
    audience: "workspace",
    owner: { kind: "person", id: "u-walter", name: "Walter" },
  });
  fake.addBoard({ id: "dash-mine", title: "My goals", audience: "private" });
  fake.addBoard({ id: "dash-empty", title: "Quarter plan", audience: "private" });
  WIDGETS.forEach(([title, kind, w], position) => {
    fake.addWidget(BOARD, {
      agentId: position % 2 ? ATLAS_ID : ADA_ID,
      title,
      layout: { position, w, h: 1 },
      spec: exampleWidgetSpec(kind, WORDS),
    });
  });
  fake.addWidget("dash-mine", {
    agentId: ATLAS_ID,
    title: "Goal",
    layout: { position: 0, w: 2, h: 1 },
    spec: exampleWidgetSpec("goal", WORDS),
  });
};

/** The list: My Home, the workspace's boards and the viewer's own. */
export const List: StoryObj = withBoards(`/org/${ORG_ID}/dashboards`, { prepare: prepareBoards });

/** Nothing but My Home: what a dashboard is, and New dashboard. */
export const ListEmpty: StoryObj = filesScreen(`/org/${ORG_ID}/dashboards`, {});

/** New dashboard, opened from the list. */
export const NewDashboard: StoryObj = withBoards(`/org/${ORG_ID}/dashboards`, {
  prepare: prepareBoards,
  play: async () => {
    await press("New dashboard");
    await dialogOpen("New dashboard");
  },
});

/** A board with one of every widget kind. */
export const Board: StoryObj = withBoards(`/org/${ORG_ID}/dashboards/${BOARD}`, { prepare: prepareBoards });

/** A board still to be filled. */
export const BoardEmpty: StoryObj = withBoards(`/org/${ORG_ID}/dashboards/dash-empty`, { prepare: prepareBoards });

/** A board where a widget is being built, one failed and one has a very long title: on a board of their own, so all three are in the window. */
export const BoardStates: StoryObj = {
  ...withBoards(`/org/${ORG_ID}/dashboards/dash-states`, {
    prepare: (api) => {
      prepareBoards(api);
      const fake = fakeDashboardsOf.get(api);
      fake?.addBoard({ id: "dash-states", title: "Renewals", audience: "private" });
      fake?.addWidget("dash-states", {
        agentId: ADA_ID,
        title: "Being built",
        layout: { position: 0, w: 1, h: 1 },
      });
      const failed = fake?.addWidget("dash-states", {
        agentId: ATLAS_ID,
        title: "Failed widget",
        layout: { position: 1, w: 1, h: 1 },
      });
      if (failed) fake?.finish(failed.id, { failure: "agent_reported", detail: "The source is not connected." });
      fake?.addWidget("dash-states", {
        agentId: ADA_ID,
        title: "Revenue from the quarterly enterprise renewals cohort compared with the previous fiscal year",
        layout: { position: 2, w: 1, h: 1 },
        spec: exampleWidgetSpec("kpi", WORDS),
      });
    },
  }),
  tags: ["long-text"],
};

/** The board's Add widget dialog. */
export const NewWidget: StoryObj = withBoards(`/org/${ORG_ID}/dashboards/${BOARD}`, {
  prepare: prepareBoards,
  play: async () => {
    await press("Add widget");
    await dialogOpen("New widget");
  },
});

/** The board's Share dialog. */
export const Share: StoryObj = withBoards(`/org/${ORG_ID}/dashboards/${BOARD}`, {
  prepare: prepareBoards,
  play: async () => {
    await press("Share");
    await dialogOpen();
  },
});

/** A member without the right to change the board sees it without Add widget and Share. */
export const BoardAsMember: StoryObj = withBoards(`/org/${ORG_ID}/dashboards/${BOARD}`, {
  prepare: (api) => {
    prepareBoards(api);
    const board = fakeDashboardsOf.get(api)?.boards.find((b) => b.id === BOARD);
    if (board)
      Object.assign(board, {
        ownerUserId: "u-joao",
        owner: { kind: "person", id: "u-joao", name: "João" },
        mine: false,
        canEdit: false,
        canManage: false,
      });
  },
  state: (s) => {
    meWithRole(s, []);
    return s;
  },
});
