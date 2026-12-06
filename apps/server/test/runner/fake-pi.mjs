// A fake Pi coding agent CLI (`pi`) for runner tests, speaking the JSONL event stream of `pi --mode json --print`
// the way earendil-works/pi 1.8.0 does (ADR 0269). `--version` prints that version; `auth login --no-browser`
// prints its link and waits; `auth check --json` says `{"status":"ready"}` where its agent dir has an `auth.json`
// (else `not_ready`, exit 1); `auth logout` removes it; `--list-models --json` one JSON object per line. Each start
// appends its argv, cwd, home, any `PI_CODING_AGENT_*` env and its settings/mcp.json to $FAKE_PI_LOG (one JSON
// line), and so does each prompt.
//
// The prompt decides the turn, by word: by default a text reply with usage, one call to our bridge
// (`mcp__agenteschat_agentes__post_message`) and one `bash` tool of its own. "SILENT": no answer at all. "LIMIT":
// the plan's quota; "AUTH": a refused sign-in; "FAIL": exit 3 with stderr.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const env = process.env;
const log = (entry) => {
  if (env.FAKE_PI_LOG) appendFileSync(env.FAKE_PI_LOG, `${JSON.stringify(entry)}\n`);
};
const agentDir = path.join(env.PI_CODING_AGENT_DIR ?? path.join(env.HOME ?? ".", ".pi", "agent"));
const authFile = path.join(agentDir, "auth.json");

if (argv[0] === "--version") {
  process.stdout.write("pi 1.8.0\n");
  process.exit(0);
}
if (argv[0] === "--list-models") {
  log({ models: true, argv });
  if (!existsSync(authFile)) {
    process.stderr.write("Error: not authenticated\n");
    process.exit(1);
  }
  // The CLI 1.8.0's table: `provider model context max-out thinking images`.
  process.stdout.write(
    "provider           model                                         context  max-out  thinking  images\n" +
      "deepseek-official  deepseek-flash                                1.0M     65.5K    yes       yes\n" +
      "galaxy             glm-5.3                                       1.0M     131.1K   yes       yes\n" +
      "opencode-go        kimi-k3.1-pro                                 200K     65.5K    yes       no\n",
  );
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "logout") {
  rmSync(authFile, { force: true });
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "login") {
  // The sign-in's link, then it waits for the pasted code on stdin.
  process.stdout.write("Sign in at https://pi.dev/auth/activate\n\nEnter code: ");
  let code = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    code += chunk;
    if (code.includes("\n")) {
      if (/^\s*CODE-OK\b/.test(code)) {
        writeFileSync(authFile, `${JSON.stringify({ provider: "pi", saved: true })}\n`, { mode: 0o600 });
        process.stdout.write("\nSigned in.\n");
        process.exit(0);
      }
      process.stderr.write("\nThat code didn't work.\n");
      process.exit(1);
    }
  });
  setTimeout(() => {
    process.stderr.write("\nTimed out.\n");
    process.exit(1);
  }, 30_000).unref?.();
  // Keep waiting while the runner watches for the link.
  process.stdin.resume();
  await new Promise(() => {});
}

if (!argv.includes("--print")) {
  process.stderr.write(`unknown command ${argv.join(" ")}\n`);
  process.exit(1);
}
const prompt = argv[argv.indexOf("--print") + 1] ?? "";
log({
  start: true,
  pid: process.pid,
  argv,
  cwd: process.cwd(),
  home: env.HOME ?? null,
  agentDir: env.PI_CODING_AGENT_DIR ?? null,
  sessionDir: env.PI_CODING_AGENT_SESSION_DIR ?? null,
  piEnv: Object.keys(env).filter((k) => /^PI_/.test(k)),
  mcp: existsSync(path.join(agentDir, "mcp.json"))
    ? JSON.parse(readFileSync(path.join(agentDir, "mcp.json"), "utf8"))
    : null,
  settings: existsSync(path.join(agentDir, "settings.json"))
    ? JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8"))
    : null,
  prompt,
});

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const sessionDir = env.PI_CODING_AGENT_SESSION_DIR ?? path.join(env.HOME ?? ".", ".pi", "sessions");
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "glm-5.3";

// Its sessions are kept in its session dir, as the CLI's are: one it doesn't have never says its header, and the
// runner starts over (a new session, with the context). "NEW_SESSION" simulates a CLI that silently starts a fresh
// session id instead of resuming `askedSession`.
const haveSession = (id) => existsSync(path.join(sessionDir, id));
const askedSession = argv.includes("--session") ? argv[argv.indexOf("--session") + 1] : undefined;
const forceNewSession = prompt.includes("NEW_SESSION");
if (argv.includes("--session") && askedSession && !haveSession(askedSession) && !forceNewSession) {
  log({ lostSession: askedSession });
  process.exit(0);
}
const sessionId =
  askedSession && haveSession(askedSession) && !forceNewSession
    ? askedSession
    : `sess-${Math.random().toString(36).slice(2, 10)}`;

const reply = "All done. The file says hello.";
if (prompt.includes("SILENT")) process.exit(0);
if (prompt.includes("LIMIT")) {
  process.stderr.write("Error: usage limit reached. Your plan resets in 5 hours.\n");
  process.exit(2);
}
if (prompt.includes("AUTH")) {
  process.stderr.write("Error: not authenticated. Run `pi auth login`.\n");
  process.exit(4);
}
if (prompt.includes("FAIL")) {
  process.stderr.write("Error: something broke\n");
  process.exit(3);
}
mkdirSync(sessionDir, { recursive: true });
writeFileSync(path.join(sessionDir, sessionId), "{}\n");
send({ type: "session", id: sessionId, cwd: process.cwd(), model });
if (prompt.includes("NO_DELTA")) {
  send({
    type: "message_end",
    message: { role: "assistant", model, content: [{ type: "text", text: reply }] },
  });
} else {
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Working. " } });
  // Our bridge's call: the engine ran it (not repeated as a tool_call).
  send({ type: "tool_execution_start", toolCallId: "call_ours", toolName: "mcp__agenteschat_agentes__post_message" });
  send({
    type: "tool_execution_end",
    toolCallId: "call_ours",
    toolName: "mcp__agenteschat_agentes__post_message",
    result: {},
  });
  // A tool of its own.
  send({ type: "tool_execution_start", toolCallId: "call_bash", toolName: "bash" });
  send({
    type: "tool_execution_end",
    toolCallId: "call_bash",
    toolName: "bash",
    args: { command: "cat hello.txt" },
    result: { content: [{ type: "text", text: "hello" }] },
  });
  if (prompt.includes("TOOLERR")) {
    send({
      type: "tool_execution_end",
      toolCallId: "call_bash",
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text: "cat: no such file" }] },
    });
  }
  send({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: reply },
    usage: { input: 500, output: 20, cacheRead: 100 },
  });
  send({
    type: "message_end",
    message: { role: "assistant", model, content: [{ type: "text", text: `Working. ${reply}` }] },
  });
}
send({ type: "agent_settled" });
process.exit(0);
