import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  clearGeminiAppPointer,
  ensureGeminiAppBridgeToken,
  GEMINI_APP_BRIDGE_TOOLS,
  GeminiAppBridge,
  type GeminiAppRunPointer,
  geminiAppPointerFile,
  readGeminiAppPointer,
  resetGeminiAppBridgesForTests,
  writeGeminiAppPointer,
} from "../../runner/gemini-app-bridge";
import { removeDirs, tempDir } from "./helpers";

const FAKE_MCP = path.join(import.meta.dir, "fake-agentes-mcp.mjs");
const RUN = "run-1234567890ab";
const RUN2 = "run-bbbbbbbbbbbb";

const dirs: string[] = [];
const bridges: GeminiAppBridge[] = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.stop();
  resetGeminiAppBridgesForTests();
  delete process.env.FAKE_MCP_LOG;
  removeDirs(dirs);
});

function temp(prefix = "gemini-bridge-"): string {
  const dir = tempDir(prefix);
  dirs.push(dir);
  return dir;
}

function pointer(runnerHome: string, over: Partial<GeminiAppRunPointer> = {}): GeminiAppRunPointer {
  const now = Date.now();
  return {
    engineRunId: RUN,
    agentId: "agent-1",
    token: "mcp-token-1",
    socketPath: path.join(runnerHome, "mcp.sock"),
    mcpCommand: [process.execPath, FAKE_MCP],
    runnerHome,
    profile: "work",
    cwd: runnerHome,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 10 * 60_000).toISOString(),
    ...over,
  };
}

async function setup(opts: { writePointer?: boolean } = {}) {
  const runnerHome = temp();
  const log = path.join(runnerHome, "mcp.log");
  process.env.FAKE_MCP_LOG = log;
  if (opts.writePointer !== false) writeGeminiAppPointer(runnerHome, pointer(runnerHome));
  const token = ensureGeminiAppBridgeToken(runnerHome);
  const bridge = new GeminiAppBridge({ runnerHome, port: 0 });
  bridges.push(bridge);
  await bridge.start();
  return { runnerHome, log, token, bridge };
}

async function rpc(
  bridge: GeminiAppBridge,
  token: string | null,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(bridge.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function callTool(
  bridge: GeminiAppBridge,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; content: { type: string; text: string }[] }> {
  const res = await rpc(bridge, token, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  return (res.json?.result ?? {}) as { isError?: boolean; content: { type: string; text: string }[] };
}

const textOf = (result: { content?: { type: string; text: string }[] }) =>
  (result.content ?? []).map((c) => c.text).join("\n");

test("the bridge authenticates, initializes and lists its three fixed tools", async () => {
  const { bridge, token, runnerHome } = await setup({ writePointer: false });
  const mode = statSync(path.join(runnerHome, "gemini-app-bridge.token")).mode & 0o777;
  expect(mode).toBe(0o600);

  const init = await rpc(bridge, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  expect(init.status).toBe(200);
  expect(init.json?.result).toMatchObject({
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "agenteschat-gemini-app" },
  });

  const list = await rpc(bridge, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (list.json?.result as { tools?: { name: string }[] } | undefined)?.tools ?? [];
  expect(tools.map((t) => t.name)).toEqual(["agenteschat_find_tools", "agenteschat_use_tool", "agenteschat_result"]);
  expect(GEMINI_APP_BRIDGE_TOOLS).toHaveLength(3);

  // Notifications are acknowledged with 202 and no body.
  const note = await fetch(bridge.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  expect(note.status).toBe(202);

  expect((await rpc(bridge, null, { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(401);
  expect((await rpc(bridge, "wrong", { jsonrpc: "2.0", id: 3, method: "ping" })).status).toBe(401);
  // A foreign Origin is refused even with the right token.
  expect(
    (await rpc(bridge, token, { jsonrpc: "2.0", id: 3, method: "ping" }, { Origin: "https://evil.example" })).status,
  ).toBe(403);
  // A wrong method is still a JSON answer.
  const bad = await rpc(bridge, token, { jsonrpc: "2.0", id: 4, method: "nope" });
  expect(bad.status).toBe(200);
  expect((bad.json?.error as { code?: number } | undefined)?.code).toBe(-32601);
});

test("without a pointer every tool call is refused; an expired pointer counts as absent", async () => {
  const { bridge, token, runnerHome } = await setup({ writePointer: false });
  const refused = await callTool(bridge, token, "agenteschat_use_tool", { tool: "echo", arguments: { text: "x" } });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain("No agenteschat turn is active");

  writeGeminiAppPointer(runnerHome, pointer(runnerHome, { expiresAt: new Date(Date.now() - 1000).toISOString() }));
  expect(readGeminiAppPointer(runnerHome)).toBeNull();
  const expired = await callTool(bridge, token, "agenteschat_find_tools", { query: "echo" });
  expect(expired.isError).toBe(true);
});

test("find forwards to the run's own find_tools; use_tool runs by name; the child gets the run id and env", async () => {
  const { bridge, token, log } = await setup();
  const found = await callTool(bridge, token, "agenteschat_find_tools", { query: "echo" });
  expect(found.isError).toBeUndefined();
  expect(textOf(found)).toContain('matches for "echo"');

  const echoed = await callTool(bridge, token, "agenteschat_use_tool", { tool: "echo", arguments: { text: "hi" } });
  expect(echoed.isError).toBeUndefined();
  expect(textOf(echoed)).toBe("echo:hi");

  const denied = await callTool(bridge, token, "agenteschat_use_tool", { tool: "nope", arguments: {} });
  expect(denied.isError).toBe(true);
  expect(textOf(denied)).toContain("No tool named nope");

  const lines = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { argv?: string[]; method?: string; params?: Record<string, unknown> });
  const start = lines.find((l) => l.argv);
  expect(start?.argv).toEqual(["mcp", "--run", RUN]);
  expect(lines.some((l) => l.method === "tools/call" && l.params?.name === "find_tools")).toBe(true);
  expect(lines.some((l) => l.method === "tools/call" && l.params?.name === "echo")).toBe(true);
});

test("a slow tool returns running + job_id, then result reports completed with the content", async () => {
  const { bridge, token } = await setup();
  const started = await callTool(bridge, token, "agenteschat_use_tool", {
    tool: "slow",
    arguments: {},
    wait_seconds: 0.05,
  });
  const running = JSON.parse(textOf(started)) as { status: string; job_id: string };
  expect(running.status).toBe("running");
  expect(running.job_id).toMatch(/^job_/);

  const waited = await callTool(bridge, token, "agenteschat_result", { job_id: running.job_id, wait_seconds: 2 });
  const done = JSON.parse(textOf(waited)) as { status: string; content: string };
  expect(done.status).toBe("completed");
  expect(done.content).toBe("slow done");

  const unknown = await callTool(bridge, token, "agenteschat_result", { job_id: "job_missing", wait_seconds: 0 });
  expect(unknown.isError).toBe(true);
});

test("results are capped at 24 KB", async () => {
  const { bridge, token } = await setup();
  const big = await callTool(bridge, token, "agenteschat_use_tool", { tool: "big", arguments: {}, wait_seconds: 2 });
  expect(textOf(big).length).toBeLessThan(24_100);
  expect(textOf(big)).toContain("truncated to 24000 characters");
});

test("a new pointer restarts the child for the new run and forgets old jobs; clearing refuses tools", async () => {
  const { bridge, token, runnerHome, log } = await setup();
  const started = await callTool(bridge, token, "agenteschat_use_tool", {
    tool: "slow",
    arguments: {},
    wait_seconds: 0.05,
  });
  const job = (JSON.parse(textOf(started)) as { job_id: string }).job_id;

  writeGeminiAppPointer(runnerHome, pointer(runnerHome, { engineRunId: RUN2 }));
  const forgotten = await callTool(bridge, token, "agenteschat_result", { job_id: job, wait_seconds: 0 });
  expect(forgotten.isError).toBe(true);
  expect(textOf(forgotten)).toContain("No job");

  const echoed = await callTool(bridge, token, "agenteschat_use_tool", { tool: "echo", arguments: { text: "2" } });
  expect(textOf(echoed)).toBe("echo:2");
  const starts = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { argv?: string[] })
    .filter((l) => l.argv);
  expect(starts.map((s) => s.argv)).toEqual([
    ["mcp", "--run", RUN],
    ["mcp", "--run", RUN2],
  ]);

  clearGeminiAppPointer(runnerHome, RUN);
  // A stale run id doesn't remove the pointer of another run.
  expect(readGeminiAppPointer(runnerHome)?.engineRunId).toBe(RUN2);
  clearGeminiAppPointer(runnerHome, RUN2);
  expect(readGeminiAppPointer(runnerHome)).toBeNull();
  const refused = await callTool(bridge, token, "agenteschat_use_tool", { tool: "echo", arguments: { text: "3" } });
  expect(refused.isError).toBe(true);
});

test("the child environment carries the pointer's token, socket, runner home and plan profile", async () => {
  // A tiny child that prints its env as the first tools/list answer; reuse the fake with a pointer profile plan.
  const runnerHome = temp();
  const log = path.join(runnerHome, "mcp.log");
  process.env.FAKE_MCP_LOG = log;
  const p = pointer(runnerHome, { profile: "plan", asks: "always", branches: ["agentes/x/"] });
  writeGeminiAppPointer(runnerHome, p);
  const token = ensureGeminiAppBridgeToken(runnerHome);
  const bridge = new GeminiAppBridge({ runnerHome, port: 0 });
  bridges.push(bridge);
  await bridge.start();
  const result = await callTool(bridge, token, "agenteschat_use_tool", { tool: "echo", arguments: { text: "env" } });
  expect(textOf(result)).toBe("echo:env");
  expect(existsSync(geminiAppPointerFile(runnerHome))).toBe(true);
  const start = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0] as string) as {
    argv: string[];
    env: Record<string, string>;
  };
  expect(start.argv).toEqual(["mcp", "--run", RUN]);
  expect(start.env).toMatchObject({
    AGENTES_MCP_TOKEN: "mcp-token-1",
    AGENTES_MCP_SOCKET: p.socketPath,
    AGENTES_RUNNER_HOME: runnerHome,
    AGENTES_MCP_PROFILE: "plan",
    AGENTES_MCP_ASKS: "always",
    AGENTES_MCP_BRANCHES: "agentes/x/",
  });
});
