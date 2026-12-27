#!/usr/bin/env node
// A fake Doubao CLI (`doubao`) for runner tests. Reads the prompt from stdin (`-p -`), writes its argv, cwd and prompt
// to $FAKE_DOUBAO_LOG (one JSON line per start/end), and prints one `stream-json` turn: a `system/init` with the
// session id (`--resume`'s, or a new one kept in $FAKE_DOUBAO_SESSIONS), an `assistant` message with the answer, and
// a `result` whose `result` is Doubao's `{ type: "text", content }` object. A `--resume` of a session it never made
// exits 1. A prompt with "SLOW" waits $FAKE_DOUBAO_DELAY_MS (default 300 ms) before answering, so a test can tell
// overlapping turns apart; every start and end is logged with its time.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const log = env.FAKE_DOUBAO_LOG;
const record = (o) => {
  if (log) appendFileSync(log, `${JSON.stringify({ ...o, t: Date.now() })}\n`);
};
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

let prompt = "";
try {
  prompt = readFileSync(0, "utf8");
} catch {
  prompt = "";
}

record({ phase: "start", argv: args, cwd: process.cwd(), prompt });

const stateFile = env.FAKE_DOUBAO_SESSIONS ?? (log ? `${log}.sessions` : null);
let sessions = [];
if (stateFile && existsSync(stateFile)) {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    if (Array.isArray(parsed)) sessions = parsed;
  } catch {
    sessions = [];
  }
}
const resume = flag("--resume");
if (resume && !sessions.includes(resume)) {
  process.stderr.write(`Error: session not found: ${resume}\n`);
  process.exit(1);
}
const session = resume ?? `db-${String(sessions.length + 1).padStart(4, "0")}`;
if (!resume && stateFile) writeFileSync(stateFile, JSON.stringify([...sessions, session]));

const delay = Number(env.FAKE_DOUBAO_DELAY_MS ?? (prompt.includes("SLOW") ? 300 : 0));
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

const answer = `Doubao says: ${prompt.replace(/\s+/g, " ").trim()}`;
out({ type: "system", subtype: "init", session_id: session, model: flag("--model") ?? "doubao-seed" });
out({
  type: "assistant",
  session_id: session,
  message: { id: "msg_fake_1", role: "assistant", content: [{ type: "text", text: answer }] },
});
out({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: session,
  result: { type: "text", content: answer },
  usage: { input_tokens: 12, output_tokens: 4 },
});
record({ phase: "end", session });
