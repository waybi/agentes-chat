import type { EndedTask, ManagedTask, TaskManagerView, TaskSteps } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ADA_ID, ATLAS_ID, ENG_ID, NOW, ORG_ID, screen } from "../app";

const meta = {
  title: "Web/Work/Task manager",
  parameters: {
    covers: {
      route: "/org/$orgId/task-manager",
      files: ["components/tasks/TaskPanel.tsx"],
    },
  },
} satisfies Meta;
export default meta;

const path = `/org/${ORG_ID}/task-manager`;
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const using = (tool: string, detail: string, connector: string | null = null, service: string | null = null) => ({
  tool,
  detail,
  connector,
  service,
  serviceIcon: null,
  at: ago(0),
});

const task = (over: Partial<ManagedTask> & Pick<ManagedTask, "runId" | "agentId">): ManagedTask => ({
  channelId: ENG_ID,
  channelKind: "channel",
  channelName: "eng",
  threadId: null,
  status: "running",
  startedAt: ago(5),
  createdAt: ago(5),
  label: null,
  background: false,
  routine: null,
  plan: null,
  requester: { userId: "u-walter", name: "Walter" },
  brain: "model",
  machine: null,
  now: null,
  steps: 1,
  pendingMessageIds: [],
  canStop: true,
  ...over,
});

const ended = (over: Partial<EndedTask> & Pick<EndedTask, "runId" | "agentId" | "status">): EndedTask => ({
  channelId: ENG_ID,
  channelKind: "channel",
  channelName: "eng",
  threadId: null,
  label: null,
  background: false,
  routine: null,
  startedAt: ago(90),
  finishedAt: ago(84),
  stoppedBy: null,
  ...over,
});

const line = (peak: number) => Array.from({ length: 60 }, (_, i) => (i % 7 === 0 ? peak : 1));

/** Ada fixes a link and waits for an approval on a PR while a routine of hers runs; Atlas looks into a slow API. */
const busy = (): TaskManagerView => ({
  tasks: [
    task({
      runId: "r-link",
      agentId: ADA_ID,
      label: "Fix the cancel link",
      now: using("browser_do", "cancel page"),
      startedAt: ago(6),
      createdAt: ago(6),
    }),
    task({
      runId: "r-pr",
      agentId: ADA_ID,
      status: "waiting_approval",
      label: "Review PR #231",
      requester: { userId: "u-joao", name: "João" },
      now: using("github_merge_pull_request", "PR #231", "github", "GitHub"),
      startedAt: ago(18),
      createdAt: ago(18),
    }),
    task({
      runId: "r-api",
      agentId: ATLAS_ID,
      label: "Look into the slow API",
      now: using("run_code", "slow queries"),
      startedAt: ago(41),
      createdAt: ago(41),
    }),
    task({
      runId: "r-backup",
      agentId: ADA_ID,
      background: true,
      routine: { id: "rt-backup", name: "Backups" },
      channelName: null,
      requester: null,
      now: using("run_code", "checking files"),
      startedAt: ago(10),
      createdAt: ago(10),
    }),
  ],
  ended: [
    ended({ runId: "r-week", agentId: ATLAS_ID, status: "done", label: "Weekly summary" }),
    ended({
      runId: "r-tickets",
      agentId: ADA_ID,
      status: "canceled",
      label: "Answer the tickets",
      stoppedBy: { userId: "u-joao", name: "João" },
      startedAt: ago(91),
      finishedAt: ago(85),
    }),
  ],
  activity: { [ADA_ID]: line(4), [ATLAS_ID]: line(2) },
});

const linkSteps = (): TaskSteps => ({
  run: { createdAt: ago(6), finishedAt: null },
  steps: [
    {
      seq: 1,
      kind: "tool_call",
      data: { name: "browser_do", toolUseId: "u1", detail: "cancel page" },
      createdAt: ago(5),
    },
    { seq: 2, kind: "tool_result", data: { toolUseId: "u1", content: "Opened the page." }, createdAt: ago(4) },
    { seq: 3, kind: "tool_call", data: { name: "list_issues", toolUseId: "u2" }, createdAt: ago(3) },
  ],
});

export const Overview: StoryObj = screen(path, { state: { taskManager: busy() } });

/** Ada's card chosen as the page opens (`?agent=`): her tasks alone. */
export const OneAgent: StoryObj = screen(`${path}?agent=${ADA_ID}`, { state: { taskManager: busy() } });

/** A task's steps open beside the list (`?task=`). */
export const StepsOpen: StoryObj = screen(`${path}?task=r-link`, {
  state: { taskManager: busy(), taskSteps: { "r-link": linkSteps() } },
});

export const NothingRunning: StoryObj = screen(path, {
  state: { taskManager: { tasks: [], ended: [], activity: {} } },
});
