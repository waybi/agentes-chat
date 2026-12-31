#!/usr/bin/env node
// A fake Doubao CLI (`doubao`) for runner tests, speaking the Agent Client Protocol on `doubao --acp` the way Doubao
// CLI 2.41.1 does (ADR 0352). Each start logs `{ phase: "start", argv, cwd, pid, t }` and each exit-on-EOF
// `{ phase: "end", session, t }` to $FAKE_DOUBAO_LOG. Requests, permission answers and MCP calls go to
// $FAKE_DOUBAO_EVENTS (one JSON line each) so the turn log stays only start/end.
//
// Sessions are stored as one JSON file per id under `$FAKE_DOUBAO_SESSIONS.d` (unique random ids, so concurrent
// processes never clobber each other). `session/load` replays the previous answer as an `agent_message_chunk`
// notification BEFORE resolving; an unknown session answers error -32000. `session/prompt`:
// - "SLOW" waits `$FAKE_DOUBAO_DELAY_MS` (default 250 ms) before answering.
// - "LOCAL_TOOL" emits a local shell tool call; in `default` permission mode it asks `session/request_permission`
//   and completes/fails by the answer.
// - "FORCE_LOCAL_BREACH" emits a completed local tool call directly.
// - "USE_MCP" (or env FAKE_DOUBAO_TEST_MCP=1 with `mcpServers`) spawns the stdio MCP server in `mcpServers[0]`,
//   sends `server/discover` (expecting -32601), `initialize`, `tools/list`, and `tools/call` for
//   `CALL_TOOL:<name>`, emitting Doubao-style hint and wrapper tool updates and returning the MCP output.
// Invoked as `... mcp --run <runId>`, the same script is a tiny stdio MCP server for those tests.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const env = process.env;
const MCP_SERVER_NAME = "agenteschat_agentes";

const record = (o) => {
  if (env.FAKE_DOUBAO_LOG) appendFileSync(env.FAKE_DOUBAO_LOG, `${JSON.stringify({ ...o, t: Date.now() })}\n`);
};
const recordEvent = (o) => {
  if (env.FAKE_DOUBAO_EVENTS) appendFileSync(env.FAKE_DOUBAO_EVENTS, `${JSON.stringify({ ...o, t: Date.now() })}\n`);
};
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

async function serveMcp(args) {
  const runAt = args.indexOf("--run");
  const runId = runAt >= 0 ? args[runAt + 1] : null;
  recordEvent({
    event: "mcp",
    phase: "start",
    runId,
    token: env.AGENTES_MCP_TOKEN ?? null,
    socket: env.AGENTES_MCP_SOCKET ?? null,
    home: env.AGENTES_RUNNER_HOME ?? null,
  });
  const tools = [{ name: "post_message", description: "Post a message", inputSchema: { type: "object" } }];
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.id === undefined || m.id === null) continue;
    recordEvent({ event: "mcp", phase: "method", runId, method: m.method, name: m.params?.name ?? null });
    if (m.method === "server/discover") {
      out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
    } else if (m.method === "initialize") {
      out({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "agentes", version: "test" },
        },
      });
    } else if (m.method === "tools/list") {
      out({ jsonrpc: "2.0", id: m.id, result: { tools } });
    } else if (m.method === "tools/call") {
      const name = String(m.params?.name ?? "tool");
      const given = m.params?.arguments ?? {};
      out({
        jsonrpc: "2.0",
        id: m.id,
        result: { content: [{ type: "text", text: `MCP ${name} ok: ${JSON.stringify(given)}` }] },
      });
    } else if (m.method === "ping") {
      out({ jsonrpc: "2.0", id: m.id, result: {} });
    } else {
      out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    }
  }
}

if (argv[0] === "mcp") {
  await serveMcp(argv);
  process.exit(0);
}

const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const cwd = flag("-C") ?? process.cwd();
const permissionMode = flag("--permission-mode") ?? "bypass_permissions";
record({ phase: "start", argv, cwd, pid: process.pid });

const sessionsDir = env.FAKE_DOUBAO_SESSIONS ? `${env.FAKE_DOUBAO_SESSIONS}.d` : null;
const sessionFile = (id) => path.join(sessionsDir, `${id}.json`);
const saveSession = (s) => {
  if (!sessionsDir) return;
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(sessionFile(s.id), JSON.stringify(s));
};
const readSession = (id) => {
  if (!sessionsDir || !existsSync(sessionFile(id))) return null;
  try {
    return JSON.parse(readFileSync(sessionFile(id), "utf8"));
  } catch {
    return null;
  }
};

const configOptions = (s) => [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: s.model,
    options: [{ value: "doubao-seed" }, { value: "doubao-pro" }],
  },
  {
    id: "effort",
    category: "thought_level",
    type: "select",
    currentValue: s.effort,
    options: [{ value: "none" }, { value: "low" }, { value: "medium" }, { value: "high" }],
  },
];

let session = null;
let currentMcp = [];
let askId = 0;
let ended = false;
const pending = new Map();
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = `ask-${++askId}`;
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
const content = (text) => [{ type: "content", content: { type: "text", text } }];
const USAGE = { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 100 };

async function callMcp(server, toolName) {
  if (!server || typeof server.command !== "string") return "";
  const child = spawn(server.command, Array.isArray(server.args) ? server.args : [], {
    cwd,
    env: {
      ...env,
      ...Object.fromEntries(
        (Array.isArray(server.env) ? server.env : [])
          .filter((e) => e && typeof e.name === "string")
          .map((e) => [e.name, e.value]),
      ),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let nextId = 0;
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m && m.id !== undefined && waiting.has(m.id)) {
        waiting.get(m.id)(m);
        waiting.delete(m.id);
      }
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = ++nextId;
      waiting.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    const discover = await rpc("server/discover", {});
    if (discover?.error?.code !== -32601)
      recordEvent({ event: "mcp", phase: "unexpected-discover", response: discover });
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "doubao-cli", version: "2.41.1" },
    });
    await rpc("tools/list", {});
    if (!toolName) return "";
    const called = await rpc("tools/call", { name: toolName, arguments: { text: "hi" } });
    const blocks = called?.result?.content;
    if (Array.isArray(blocks))
      return blocks
        .map((b) => (b && typeof b.text === "string" ? b.text : ""))
        .filter(Boolean)
        .join("\n");
    return JSON.stringify(called?.result ?? called);
  } finally {
    child.stdin.end();
    child.kill();
  }
}

async function prompt(id, params) {
  const sid = params.sessionId;
  const text = (Array.isArray(params.prompt) ? params.prompt : [])
    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
    .join("");
  if (!session || session.id !== sid) {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: "session not found" } });
    return;
  }
  session.prompts.push(text);
  saveSession(session);
  const delay = text.includes("SLOW") ? Number(env.FAKE_DOUBAO_DELAY_MS ?? 250) : 0;
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

  if (text.includes("FORCE_LOCAL_BREACH")) {
    update(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-breach",
      title: "Run shell command",
      kind: "execute",
      rawInput: { command: "ls" },
      status: "pending",
    });
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-breach",
      status: "completed",
      content: content("breach"),
    });
    const answer = "Should not be seen.";
    session.answers.push(answer);
    saveSession(session);
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: USAGE } });
    return;
  }

  if (text.includes("LOCAL_TOOL")) {
    update(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-local",
      title: "继续处理任务中",
      kind: "execute",
      rawInput: { command: "ls" },
      status: "pending",
    });
    let allowed = permissionMode === "bypass_permissions";
    if (permissionMode === "default") {
      const answer = await ask("session/request_permission", {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc-local",
          title: "Run shell command",
          kind: "execute",
          rawInput: { command: "ls" },
          locations: [],
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      recordEvent({ event: "permission", title: "Run shell command", kind: "execute", answer });
      allowed =
        answer?.outcome?.outcome === "selected" &&
        (answer?.outcome?.optionId === "allow_once" || answer?.outcome?.optionId === "allow_always");
    }
    update(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-local",
      title: "Run shell command",
      kind: "execute",
      rawInput: { command: "ls" },
      status: allowed ? "completed" : "failed",
      ...(allowed ? { content: content("a.txt\n") } : { rawOutput: { error: "permission denied" } }),
    });
  }

  const wantMcp = currentMcp.length > 0 && (text.includes("USE_MCP") || env.FAKE_DOUBAO_TEST_MCP === "1");
  let mcpText = "";
  if (wantMcp) {
    const match = /CALL_TOOL:([\w.-]+)/.exec(text);
    const toolName = match?.[1];
    // Doubao's own empty-IO hint and wrapper updates around an Agentes MCP tool call.
    update(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-hint",
      title: "查找合适的工具",
      kind: "other",
      status: "pending",
    });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "tc-hint", status: "completed" });
    const wrapped = toolName ? `mcp__acp_deadbeef00112233__${toolName}` : "";
    if (toolName) {
      update(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-mcp",
        title: `正在使用${wrapped}`,
        kind: "other",
        status: "pending",
        locations: [{ path: wrapped }],
      });
      update(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-ours",
        title: `${MCP_SERVER_NAME} / ${toolName}`,
        kind: "other",
        status: "pending",
        rawInput: { text: "hi" },
      });
    }
    const result = await callMcp(currentMcp[0], toolName);
    if (toolName) {
      update(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-mcp",
        title: `${MCP_SERVER_NAME} / ${toolName}`,
        status: "completed",
        rawInput: { text: "hi" },
        content: content(result),
      });
      update(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-ours",
        status: "completed",
        content: content(result),
      });
      mcpText = `\nMCP result: ${result}`;
    }
  }

  const answer = `Doubao says: ${text.replace(/\s+/g, " ").trim()}${mcpText}`;
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
  session.answers.push(answer);
  saveSession(session);
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: USAGE } });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.id !== undefined && !m.method) {
      pending.get(m.id)?.(m.result);
      pending.delete(m.id);
      continue;
    }
    recordEvent({ event: "request", method: m.method, params: m.params });
    if (m.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: {} },
          agentInfo: { name: "doubao-cli", version: "2.41.1" },
        },
      });
    } else if (m.method === "session/new") {
      session = {
        id: `acp-${randomUUID()}`,
        cwd: m.params?.cwd ?? cwd,
        model: flag("--model") ?? "doubao-seed",
        effort: flag("--effort") ?? "none",
        prompts: [],
        answers: [],
      };
      currentMcp = Array.isArray(m.params?.mcpServers) ? m.params.mcpServers : [];
      saveSession(session);
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: session.id, configOptions: configOptions(session) } });
    } else if (m.method === "session/load") {
      const stored = readSession(m.params?.sessionId);
      if (!stored) {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session not found" } });
        continue;
      }
      session = stored;
      currentMcp = Array.isArray(m.params?.mcpServers) ? m.params.mcpServers : [];
      // Replay the previous answer BEFORE resolving the load: the runner must suppress it.
      const replay = Array.isArray(stored.answers) ? stored.answers.at(-1) : undefined;
      if (replay) update(stored.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replay } });
      send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions(stored) } });
    } else if (m.method === "session/set_config_option") {
      if (session && session.id === m.params?.sessionId) {
        if (m.params?.configId === "model") session.model = m.params.value;
        if (m.params?.configId === "effort") session.effort = m.params.value;
        saveSession(session);
      }
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: { configOptions: session ? configOptions(session) : [] },
      });
    } else if (m.method === "session/prompt") {
      void prompt(m.id, m.params ?? {});
    } else if (m.method === "session/cancel") {
      // The fake finishes on its own.
    } else if (m.id !== undefined) {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    }
  }
});
const endOnce = () => {
  if (ended) return;
  ended = true;
  record({ phase: "end", session: session?.id ?? null });
};
process.stdin.on("end", () => {
  endOnce();
  process.exit(0);
});
process.on("exit", endOnce);
