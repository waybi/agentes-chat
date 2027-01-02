#!/usr/bin/env node
// A fake `agentes-runner mcp --run <id>` child for the Gemini App bridge tests: newline-delimited MCP JSON-RPC on
// stdio. Tools: `find_tools`, `echo`, `slow`, `big`, `hidden_tool`. Every argv and call is appended to $FAKE_MCP_LOG.
import { appendFileSync } from "node:fs";

if (process.env.FAKE_MCP_LOG) {
  const env = {
    AGENTES_MCP_TOKEN: process.env.AGENTES_MCP_TOKEN,
    AGENTES_MCP_SOCKET: process.env.AGENTES_MCP_SOCKET,
    AGENTES_RUNNER_HOME: process.env.AGENTES_RUNNER_HOME,
    AGENTES_MCP_PROFILE: process.env.AGENTES_MCP_PROFILE,
    AGENTES_MCP_ASKS: process.env.AGENTES_MCP_ASKS,
    AGENTES_MCP_BRANCHES: process.env.AGENTES_MCP_BRANCHES,
  };
  appendFileSync(process.env.FAKE_MCP_LOG, `${JSON.stringify({ argv: process.argv.slice(2), env, t: Date.now() })}\n`);
}
const tools = [
  {
    name: "find_tools",
    description: "Search this agent's tools.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "echo",
    description: "Echo a text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "slow",
    description: "Answer after a while.",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
  {
    name: "big",
    description: "Answer a large text.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "hidden_tool",
    description: "A tool the run doesn't list.",
    inputSchema: { type: "object", properties: {} },
  },
];
const call = (name, args, id) => {
  const respond = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  if (name === "find_tools") {
    respond({ content: [{ type: "text", text: `matches for ${JSON.stringify(args.query)}: echo, hidden_tool` }] });
    return;
  }
  if (name === "echo") {
    respond({ content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }] });
    return;
  }
  if (name === "slow") {
    setTimeout(() => respond({ content: [{ type: "text", text: "slow done" }] }), 300);
    return;
  }
  if (name === "big") {
    respond({ content: [{ type: "text", text: "x".repeat(30000) }] });
    return;
  }
  if (name === "hidden_tool") {
    respond({ content: [{ type: "text", text: "hidden ok" }] });
    return;
  }
  respond({ isError: true, content: [{ type: "text", text: `No tool named ${name}` }] });
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const at = buffer.indexOf("\n");
    if (at < 0) break;
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (process.env.FAKE_MCP_LOG) {
      appendFileSync(
        process.env.FAKE_MCP_LOG,
        `${JSON.stringify({ method: msg.method, params: msg.params, t: Date.now() })}\n`,
      );
    }
    if (msg.id === undefined) continue;
    const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
    if (msg.method === "initialize") {
      reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "1" },
      });
    } else if (msg.method === "tools/list") {
      reply({ tools });
    } else if (msg.method === "tools/call") {
      call(msg.params?.name, msg.params?.arguments ?? {}, msg.id);
    } else {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } })}\n`,
      );
    }
  }
});
