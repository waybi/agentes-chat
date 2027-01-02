import { expect, test } from "bun:test";
import { GEMINI_APP_PROTOCOL, MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { brainOptions, defaultBrainModel, isBrainKind } from "../src/brain-settings";
import { type BrainTurnRequest, type ComputerBrainLink, GeminiAppBrain } from "../src/brains/codex";
import { computerBrainUnavailable } from "../src/brains/select";
import {
  BRAIN_NAMES,
  BRAIN_PLAN_NAMES,
  type BrainEvent,
  type BrainTurn,
  brainRunsOn,
  isComputerBrain,
} from "../src/brains/types";
import type { MachineStatus } from "../src/machine-hub";

const SESSION = "0193aaaa-0000-7000-8000-00000000f0df";

const turn = (over: Partial<BrainTurn> = {}): BrainTurn => ({
  runId: "0193aaaa-0000-7000-8000-000000000002",
  orgId: "org",
  agentId: "agent",
  channelId: "channel",
  threadRootId: null,
  system: "You are Dev.",
  messages: [{ role: "user", content: "run the tests" }],
  tools: [],
  trigger: "run the tests",
  session: { id: SESSION, resume: false, machineId: "m1", cwd: "" },
  ...over,
});

function link(opts: {
  protocol?: number;
  os?: string;
  installed?: boolean;
  tools?: { claude: boolean; codex: boolean; gemini_app?: boolean; commands: boolean };
  events?: BrainEvent[];
}): ComputerBrainLink & { sent: BrainTurnRequest[] } {
  const sent: BrainTurnRequest[] = [];
  return {
    sent,
    async status() {
      return {
        online: true,
        execAllowed: true,
        os: opts.os ?? "darwin",
        protocol: opts.protocol ?? GEMINI_APP_PROTOCOL,
        executors: opts.installed === false ? {} : { gemini_app: { version: "0.9.0" } },
        ...(opts.tools ? { access: { tools: opts.tools } } : {}),
      };
    },
    async turn(_machineId, request, { onEvent }) {
      sent.push(request);
      for (const e of opts.events ?? []) onEvent(e);
    },
  };
}

const io = () => ({
  signal: new AbortController().signal,
  executeTool: async () => {
    throw new Error("computer brains don't execute tools in the engine");
  },
});

async function collect(it: AsyncIterable<BrainEvent>) {
  const out: BrainEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const brain = (l: ComputerBrainLink, permissions?: BrainTurnRequest["permissions"]) =>
  new GeminiAppBrain({
    link: l,
    mcp: async () => ({ token: "tok" }),
    ...(permissions ? { permissions: async () => permissions } : {}),
  });

test("a Gemini App turn goes to the runner as kind gemini_app with no account, and the answer comes back", async () => {
  const l = link({
    events: [
      { type: "text_delta", text: "All good." },
      { type: "done", text: "All good.", session: { id: SESSION } },
    ],
  });
  const events = await collect(brain(l).run(turn(), io()));
  expect(l.sent[0]).toMatchObject({ kind: "gemini_app", session: { id: SESSION, resume: false } });
  expect(l.sent[0]).not.toHaveProperty("account");
  expect(events.at(-1)).toEqual({ type: "done", text: "All good.", session: { id: SESSION } });
});

test("Gemini App refuses before the runner: old runner, missing driver, tool off, other systems", async () => {
  const first = async (l: ComputerBrainLink) => (await collect(brain(l).run(turn(), io())))[0];
  expect(await first(link({ protocol: GEMINI_APP_PROTOCOL - 1 }))).toMatchObject({ code: "runner_outdated" });
  expect(await first(link({ installed: false }))).toMatchObject({ code: "gemini_app_missing" });
  expect(await first(link({ tools: { claude: true, codex: true, gemini_app: false, commands: true } }))).toMatchObject({
    code: "tool_off",
  });
  expect(await first(link({ os: "linux" }))).toMatchObject({ code: "brain_system" });
  expect(await first(link({ os: "windows" }))).toMatchObject({ code: "brain_system" });
});

test("Gemini App never serves as the team's right hand (chat mode) and refuses files mode the same way", async () => {
  const l = link({ events: [{ type: "done", text: "ok" }] });
  const events = await collect(brain(l, { mode: "chat" }).run(turn(), io()));
  expect(events[0]).toMatchObject({ type: "error", code: "gemini_app_mode_unsupported", retryable: false });
  expect(l.sent).toHaveLength(0);
});

test("the runner protocol carries the Gemini App brain (131)", () => {
  expect(MACHINE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(GEMINI_APP_PROTOCOL);
});

test("brainRunsOn: the Gemini App brain is macOS only", () => {
  expect(brainRunsOn("gemini_app", "darwin")).toBe(true);
  expect(brainRunsOn("gemini_app", "linux")).toBe(false);
  expect(brainRunsOn("gemini_app", "windows")).toBe(false);
  expect(brainRunsOn("gemini_app", null)).toBe(true);
});

test("Quem pensa: Gemini App where its driver is, no model list, and each reason right", () => {
  const machine = (over: Record<string, unknown> = {}) =>
    ({
      id: "m1",
      name: "mac",
      kind: "personal",
      execAllowed: true,
      protocol: GEMINI_APP_PROTOCOL,
      os: "darwin",
      online: true,
      lastSeenAt: new Date(),
      executors: { gemini_app: { version: "0.9.0", signedIn: true, axPermission: true } },
      ...over,
    }) as never;
  const option = (m: unknown) => brainOptions(m as never).find((o) => o.kind === "gemini_app");
  expect(option(machine())).toMatchObject({ available: true, defaultModel: null, models: [] });
  expect(option(machine({ protocol: GEMINI_APP_PROTOCOL - 1 }))).toMatchObject({ reason: "runner_old" });
  expect(option(machine({ os: "linux" }))).toMatchObject({ reason: "system" });
  expect(option(machine({ executors: { detectedAt: "x" } }))).toMatchObject({ reason: "not_installed" });
  expect(option(machine({ executors: {} }))).toMatchObject({ reason: "not_reported" });
  expect(
    option(
      machine({ access: { folders: [], tools: { claude: true, codex: true, gemini_app: false, commands: true } } }),
    ),
  ).toMatchObject({ reason: "tool_off" });
  // The team's right hand never offers it.
  expect(brainOptions(machine(), { chat: true }).find((o) => o.kind === "gemini_app")).toMatchObject({
    available: false,
    reason: "not_for_chat",
  });
  expect(defaultBrainModel("gemini_app")).toBeNull();
  expect(isBrainKind("gemini_app") && isComputerBrain("gemini_app")).toBe(true);
  expect([BRAIN_NAMES.gemini_app, BRAIN_PLAN_NAMES.gemini_app]).toEqual(["Gemini App", "Gemini App"]);
});

test("computerBrainUnavailable: gemini_app_missing, tool_off and an old runner before any turn", () => {
  const base = {
    name: "mac",
    online: true,
    execAllowed: true,
    protocol: GEMINI_APP_PROTOCOL,
    os: "darwin",
    paused: null,
    executors: { gemini_app: { version: "0.9.0" }, detectedAt: "x" },
    access: { folders: [], tools: { claude: true, codex: true, gemini_app: true, commands: true } },
  } as unknown as MachineStatus;
  expect(computerBrainUnavailable("gemini_app", "m1", base, Date.now())).toBeNull();
  expect(
    computerBrainUnavailable("gemini_app", "m1", { ...base, executors: { detectedAt: "x" } } as never, Date.now()),
  ).toMatchObject({ code: "gemini_app_missing" });
  expect(
    computerBrainUnavailable(
      "gemini_app",
      "m1",
      {
        ...base,
        access: { folders: [], tools: { claude: true, codex: true, gemini_app: false, commands: true } },
      } as never,
      Date.now(),
    ),
  ).toMatchObject({ code: "tool_off" });
  expect(
    computerBrainUnavailable("gemini_app", "m1", { ...base, protocol: GEMINI_APP_PROTOCOL - 1 } as never, Date.now()),
  ).toMatchObject({ code: "runner_outdated" });
});
