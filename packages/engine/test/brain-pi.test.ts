import { expect, test } from "bun:test";
import { PI_PROTOCOL } from "@agenteschat/adapters";
import { piModels } from "../src/brain-settings";
import { type BrainTurnRequest, type ComputerBrainLink, PiBrain } from "../src/brains/codex";
import { brainFor, computerBrainUnavailable, NO_AI_CODES, UNAVAILABLE_CODES } from "../src/brains/select";
import type { BrainEvent, BrainTurn } from "../src/brains/types";
import { CLI_OF_KIND } from "../src/cli-fetch";
import { storedExecutors } from "../src/machine-access";
import type { MachineStatus } from "../src/machine-hub";

const SESSION = "0193aaaa-0000-7000-8000-00000000f0e1";
const ACCOUNT = { id: "0193eeee-0000-7000-8000-000000000004", label: "Pi", status: "active" as const };

const turn = (): BrainTurn => ({
  runId: "0193aaaa-0000-7000-8000-000000000004",
  orgId: "org",
  agentId: "agent",
  channelId: "channel",
  threadRootId: null,
  system: "You are Dev.",
  messages: [{ role: "user", content: "run the tests" }],
  tools: [],
  trigger: "run the tests",
  session: { id: SESSION, resume: false, machineId: "m1", cwd: "" },
  account: ACCOUNT,
});

function link(os = "linux"): ComputerBrainLink & { sent: BrainTurnRequest[] } {
  const sent: BrainTurnRequest[] = [];
  return {
    sent,
    async status() {
      return {
        online: true,
        execAllowed: true,
        os,
        protocol: PI_PROTOCOL,
        executors: { pi: { version: "0.9.0", loggedIn: true } },
      };
    },
    async turn(_machineId, request, { onEvent }) {
      sent.push(request);
      onEvent({ type: "done", text: "ok" });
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

test("brainFor keeps pi and falls back to model on unknown values; PiBrain sends kind pi", async () => {
  const run = { id: "r" };
  expect(brainFor({ brain: "pi" }, run)).toBe("pi");
  expect(brainFor({ brain: "codex" }, run, { brain: "pi" })).toBe("pi");
  expect(brainFor({ brain: "unknown_brain" }, run)).toBe("model");
  expect(brainFor({ brain: "toString" }, run)).toBe("model");

  const l = link();
  const events = await collect(new PiBrain({ link: l, mcp: async () => ({ token: "tok" }) }).run(turn(), io()));
  expect(events.at(-1)).toMatchObject({ type: "done", text: "ok" });
  expect(l.sent[0]).toMatchObject({ kind: "pi", account: ACCOUNT.id });
});

test("computerBrainUnavailable handles pi protocol, tool switch, missing CLI and signed-out account", () => {
  const status = {
    id: "m1",
    orgId: "org",
    name: "Box",
    online: true,
    execAllowed: true,
    os: "linux",
    protocol: PI_PROTOCOL,
    pairedByUserId: "u1",
    executors: { pi: { version: "0.9.0", loggedIn: true }, detectedAt: new Date().toISOString() },
  } as unknown as MachineStatus;

  expect(computerBrainUnavailable("pi", "m1", status, Date.now(), ACCOUNT)).toBeNull();
  expect(
    computerBrainUnavailable("pi", "m1", { ...status, protocol: PI_PROTOCOL - 1 }, Date.now(), ACCOUNT),
  ).toMatchObject({
    code: "runner_outdated",
  });
  expect(
    computerBrainUnavailable(
      "pi",
      "m1",
      { ...status, access: { folders: [], tools: { claude: true, codex: true, pi: false, commands: true } } },
      Date.now(),
      ACCOUNT,
    ),
  ).toMatchObject({ code: "tool_off" });
  expect(
    computerBrainUnavailable("pi", "m1", { ...status, executors: { detectedAt: new Date().toISOString() } } as never),
  ).toMatchObject({ code: "pi_missing" });
  expect(computerBrainUnavailable("pi", "m1", status, Date.now(), { ...ACCOUNT, status: "signed_out" })).toMatchObject({
    code: "not_logged_in",
  });
  expect(UNAVAILABLE_CODES.has("pi_missing")).toBe(true);
  expect(NO_AI_CODES.has("pi_missing")).toBe(true);
});

test("CLI_OF_KIND and storedExecutors include pi", () => {
  expect(CLI_OF_KIND.pi).toBe("pi");
  expect(
    storedExecutors({
      pi: { version: "0.9.0", loggedIn: true },
      detectedAt: "2026-12-06T00:00:00.000Z",
      extra: { ignored: true },
    } as never),
  ).toEqual({
    pi: { version: "0.9.0", loggedIn: true },
    detectedAt: "2026-12-06T00:00:00.000Z",
  });
});

test("piModels keeps valid BrainEffort entries and omits efforts when empty", () => {
  expect(
    piModels([
      { id: "galaxy/zai-org/glm-5.3", efforts: ["low", "high", "max", "bogus", ""] },
      { id: "galaxy/no-valid", efforts: ["invalid", "none"] },
      { id: "galaxy/plain" },
    ]),
  ).toEqual([
    { value: "galaxy/zai-org/glm-5.3", label: "galaxy/zai-org/glm-5.3", efforts: ["low", "high", "max"] },
    { value: "galaxy/no-valid", label: "galaxy/no-valid" },
    { value: "galaxy/plain", label: "galaxy/plain" },
  ]);
});
