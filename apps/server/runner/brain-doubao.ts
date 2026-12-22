import { type ChildProcess, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AgentScope, BrainEffort, BrainTurnRequest } from "@agenteschat/adapters/machine-protocol";
import { withoutSignIns } from "./accounts";
import { ClaudeStreamParser, LIMIT_TEXT } from "./brain";
import { type CodexBrainEvent, CodexThreads, chatFolder } from "./brain-codex";
import { ConsoleDecoder } from "./console-text";
import { RunnerError } from "./errors";
import { killTree } from "./exec";
import { cliSpawn, doubaoBinary } from "./executors";
import { redactDeep } from "./mcp";
import { resolveForAgent } from "./paths";
import { resetFromWords } from "./plan-usage";
import type { Spawn } from "./scope-gate";
import { agentSecrets } from "./secrets";
import { turnZoneEnv } from "./turn-zone";

/**
 * The Doubao branch of `brain.turn` (protocol 114): one agent turn as one run of the Doubao CLI
 * (`doubao -C <cwd> -p - --output-format stream-json`), its stream-json events read with `ClaudeStreamParser`: a
 * `system/init` event (the session id), `stream_event` text deltas, `assistant` messages and a `result` (the answer's
 * text, as an object `{ type: "text", content }` that is flattened to a string before the parser reads it).
 *
 * - It thinks with the computer user's own Doubao sign-in (`own:doubao`, `doubao auth status --verify`); there is no
 *   per-account home to prepare, so `account` is not consulted and the CLI runs with the computer's env (minus any
 *   stray API keys) in the agent's folder, or in the empty `chatFolder` for a `chat` turn.
 * - The prompt goes in on stdin and stdin closes at once; `-p -` tells the CLI to read it there.
 * - Our session → the CLI's session id lives in `<runner home>/brain/doubao-chats.json` (`CodexThreads`); a resume
 *   passes `--resume <session id>`.
 * - The CLI holds a per-computer lock (`doubao-cli-instance.lock`): turns of every agent on this runner run one at a
 *   time through a process-wide promise queue (`serialDoubaoTurn`).
 * - Permissions: `work` -> `--permission-mode always_allow`; `plan` and `chat` -> `ask_always`.
 * - No live steering (`brain.steer` answers `unsupported`): one process per turn, its prompt already sent.
 */

const KILL_GRACE_MS = 5000;
const MODEL = /^[A-Za-z0-9._:[\]/-]{1,100}$/;

/** `brain.turn` with `kind: "doubao"`. */
export interface DoubaoBrainTurnRequest {
  runId: string;
  kind: "doubao";
  timeZone?: string;
  session: { id: string; resume: boolean };
  cwd?: string;
  model?: string;
  system: string;
  prompt: string;
  mcp?: BrainTurnRequest["mcp"];
  agent?: AgentScope;
  account?: string;
  effort?: BrainEffort;
  permissions?: { mode?: "plan" | "work" | "chat"; asks?: "always" | "never" };
  keepAlive?: boolean;
}

/** Where our session → Doubao session ids live in the runner home. */
export const doubaoChatsFile = (runnerHome: string) => path.join(runnerHome, "brain", "doubao-chats.json");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The permission mode the CLI takes: `work` may act without asking; `plan` and `chat` ask first. */
export const doubaoPermissionMode = (mode?: string): "always_allow" | "ask_always" =>
  mode === "plan" || mode === "chat" ? "ask_always" : "always_allow";

/** The `doubao` arguments for one turn: `-C <cwd> -p - --output-format stream-json`, plus its options. */
export function doubaoTurnArgs(input: {
  cwd: string;
  session?: string;
  model?: string;
  effort?: BrainEffort;
  mode?: string;
}): string[] {
  return [
    "-C",
    input.cwd,
    ...(input.session ? ["--resume", input.session] : []),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
    "--permission-mode",
    doubaoPermissionMode(input.mode),
    "-p",
    "-",
    "--output-format",
    "stream-json",
  ];
}

/**
 * A `result` line as `ClaudeStreamParser` reads it: Doubao's `result` is `{ type: "text", content: "…" }` (or text
 * blocks), not the string the parser takes; flatten it to its text. Other lines pass unchanged.
 */
export function doubaoResultLine(line: string): string {
  let ev: unknown;
  try {
    ev = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isRecord(ev) || ev.type !== "result" || typeof ev.result === "string") return line;
  const nested = isRecord(ev.result) ? ev.result : null;
  if (!nested) return line;
  let text = typeof nested.content === "string" ? nested.content : "";
  if (!text && Array.isArray(nested.content)) {
    text = nested.content
      .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("");
  }
  return JSON.stringify({ ...ev, result: text });
}

/** The Doubao CLI's words as our events (`plan_limit`, `not_logged_in`, `doubao_failed`). */
export function doubaoProblem(
  problem: string,
  o: { worked?: boolean; limit?: boolean; auth?: boolean; now?: number } = {},
): CodexBrainEvent[] {
  if (o.limit || LIMIT_TEXT.test(problem)) {
    const resetsAt = resetFromWords(problem, o.now);
    return [
      { type: "limit", ...(resetsAt ? { resetsAt } : {}) },
      { type: "error", code: "plan_limit", message: problem, retryable: true, worked: o.worked ?? false },
    ];
  }
  if (o.auth || DOUBAO_AUTH.test(problem))
    return [{ type: "error", code: "not_logged_in", message: problem, retryable: true }];
  return [{ type: "error", code: "doubao_failed", message: problem, retryable: true }];
}

/** The CLI says it has no sign-in (Chinese or English words). */
const DOUBAO_AUTH =
  /未登录|请先登录|登录已过期|not (?:authenticated|logged in|signed in)|unauthenticated|unauthori[sz]ed|\b401\b|invalid (?:token|credentials)/i;

/** Turns of every agent on this runner, one after another: the CLI's `doubao-cli-instance.lock` allows one process. */
let turnQueue: Promise<void> = Promise.resolve();
function serialDoubaoTurn<T>(fn: () => Promise<T>): Promise<T> {
  const run = turnQueue.then(fn, fn);
  turnQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export interface DoubaoTurnInput {
  runId: string;
  sessionId: string;
  resume: boolean;
  cwd: string;
  model?: string;
  effort?: BrainEffort;
  system?: string;
  prompt: string;
  mode?: string;
  chat?: boolean;
}

export interface DoubaoTurnOptions {
  chats: CodexThreads;
  emit: (event: CodexBrainEvent) => void;
  signal: AbortSignal;
  env?: Record<string, string>;
  redact?: (text: string) => string;
  redactHold?: number;
  /** Tests: the executable. */
  bin?: string;
  spawn?: Spawn;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** Runs one Doubao turn and emits its events; ends with exactly one `done` or `error`. Never throws. */
export async function runDoubaoTurn(input: DoubaoTurnInput, opts: DoubaoTurnOptions): Promise<void> {
  const fail = (code: string, message: string, retryable?: boolean) =>
    opts.emit({ type: "error", code, message, ...(retryable ? { retryable } : {}) });
  const platform = opts.platform ?? process.platform;
  const windows = platform === "win32";
  const key = input.sessionId;
  // Like Codex and Cursor, trust the runner's persisted session map directly: the server's `session.resume`
  // is only a hint based on recorded plan usage, which may be absent if the CLI omits usage fields.
  const resume = opts.chats.get(key);
  const system = !resume ? input.system?.trim() : "";
  const fullPrompt = system ? `${system}\n\n${input.prompt}` : input.prompt;
  const base: NodeJS.ProcessEnv = {
    ...(input.chat ? withoutSignIns(process.env) : process.env),
    ...(opts.env ?? {}),
  };
  const clean = (text: string) => (opts.redact ? opts.redact(text) : text);
  const hold = opts.redact ? (opts.redactHold ?? 0) : 0;
  const args = doubaoTurnArgs({
    cwd: input.cwd,
    ...(resume ? { session: resume } : {}),
    ...(input.model && MODEL.test(input.model) ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
  });
  const parser = new ClaudeStreamParser();
  parser.beginTurn();
  let child: ChildProcess;
  try {
    const run = cliSpawn([opts.bin ?? doubaoBinary()], args, base.PATH, platform);
    child = (opts.spawn ?? spawn)(run.file, run.args, {
      cwd: input.cwd,
      env: run.env ? { ...base, ...run.env } : base,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group (posix). On Windows that would open a console window of its own.
      detached: !windows,
      windowsHide: true,
      ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (err) {
    return fail("doubao_failed", err instanceof Error ? err.message : String(err));
  }
  let stderr = "";
  const stderrText = new ConsoleDecoder();
  child.stderr?.on("data", (c: Buffer) => {
    stderr = (stderr + stderrText.write(c)).slice(-2000);
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(fullPrompt);
  let tail = "";
  let streamed = false;
  let worked = false;
  const flush = (text: string, whole: boolean) => {
    const out = clean(tail + text);
    const at = whole ? out.length : Math.max(0, out.length - hold);
    tail = out.slice(at);
    if (at > 0) {
      streamed = true;
      opts.emit({ type: "text_delta", text: out.slice(0, at) });
    }
  };
  let final: CodexBrainEvent | undefined;
  const lines = createInterface({ input: child.stdout as NonNullable<ChildProcess["stdout"]> });
  (lines as unknown as EventEmitter).on("line", (line: string) => {
    if (final) return;
    const normalized = doubaoResultLine(line);
    const parsed = parser.push(normalized);
    if (parser.session) opts.chats.set(key, parser.session);
    for (const event of parsed.events as CodexBrainEvent[]) {
      if (event.type === "text_delta") {
        flush(event.text, false);
        continue;
      }
      if (event.type === "tool_started" || event.type === "tool_call") worked = true;
      flush("", true);
      opts.emit(
        event.type === "tool_call"
          ? {
              ...event,
              input: redactDeep(event.input, clean),
              ...(event.executed ? { executed: { ...event.executed, content: clean(event.executed.content) } } : {}),
            }
          : event,
      );
    }
    if (parsed.final) {
      const end = parsed.final as CodexBrainEvent;
      final = end.type === "error" && end.code === "claude_failed" ? { ...end, code: "doubao_failed" } : end;
    }
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    killTree(child, "SIGTERM");
    killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
  };
  if (opts.signal.aborted) abort();
  else opts.signal.addEventListener("abort", abort, { once: true });
  const exit = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
    let settled = false;
    const proc = child as unknown as EventEmitter;
    proc.on("error", (error: Error) => {
      if (!settled) {
        settled = true;
        resolve({ code: null, error });
      }
    });
    proc.on("close", (code: number | null) => {
      if (!settled) {
        settled = true;
        resolve({ code });
      }
    });
  });
  opts.signal.removeEventListener("abort", abort);
  if (killTimer) clearTimeout(killTimer);
  lines.close();
  flush("", true);
  if (opts.signal.aborted) return fail("canceled", "The turn was canceled.");
  if (exit.error) {
    const missing = (exit.error as NodeJS.ErrnoException).code === "ENOENT";
    return fail(
      missing ? "doubao_missing" : "doubao_failed",
      missing ? "The Doubao CLI is not installed on this computer." : exit.error.message,
      true,
    );
  }
  if (final) {
    if (final.type === "error" && !final.message) final = { ...final, message: "Doubao ended without an answer." };
    opts.emit(final);
    return;
  }
  const why =
    exit.code === 0
      ? "The Doubao CLI ended without finishing the turn"
      : `The Doubao CLI exited with code ${exit.code ?? "?"}${stderr.trim() ? `: ${stderr.trim().slice(-500)}` : ""}`;
  for (const event of doubaoProblem(clean(why), {
    worked: worked || streamed,
    ...(opts.now ? { now: opts.now() } : {}),
  }))
    opts.emit(event);
}

/** What the runner's `brain.turn` handler hands the Doubao branch. */
export interface DoubaoBrainContext {
  folder: string;
  exec: boolean;
  runnerHome: string;
  secretsDir?: string;
  sessions?: CodexThreads;
  bin?: string;
  grants?: string[];
  spawn?: Spawn;
  platform?: NodeJS.Platform;
}

const sessionStores = new Map<string, CodexThreads>();

/** `brain.turn` with `kind: "doubao"`: the turn's folder, the computer's own sign-in and one serialized process. */
export async function handleDoubaoBrainTurn(
  ctx: DoubaoBrainContext,
  req: DoubaoBrainTurnRequest,
  scope: { signal: AbortSignal; emit: (event: CodexBrainEvent) => void },
): Promise<void> {
  if (!ctx.exec) throw new RunnerError("not_allowed", "The Doubao CLI is turned off on this computer");
  if (!req.agent) throw new RunnerError("bad_request", "A brain turn belongs to an agent");
  if (typeof req.runId !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.runId)) {
    throw new RunnerError("bad_request", "runId is invalid");
  }
  if (typeof req.session?.id !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.session.id)) {
    throw new RunnerError("bad_request", "session.id is invalid");
  }
  const chat = req.permissions?.mode === "chat";
  const folder = chat ? chatFolder(ctx.runnerHome, String(req.agent.id)) : ctx.folder;
  let cwd = folder;
  if (!chat && typeof req.cwd === "string" && req.cwd.trim() !== "") {
    const resolved = await resolveForAgent(folder, ctx.grants, req.cwd);
    if (!resolved.exists) throw new RunnerError("not_found", `The folder ${req.cwd} doesn't exist`);
    cwd = resolved.abs;
  }
  const secrets = chat ? null : await agentSecrets(ctx.secretsDir, req.agent);
  const file = doubaoChatsFile(ctx.runnerHome);
  const chats = ctx.sessions ?? sessionStores.get(file) ?? new CodexThreads(file);
  sessionStores.set(file, chats);
  const env = { ...secrets?.env, ...turnZoneEnv(req.timeZone) };
  await serialDoubaoTurn(async () => {
    if (scope.signal.aborted) {
      scope.emit({ type: "error", code: "canceled", message: "The turn was canceled." });
      return;
    }
    await runDoubaoTurn(
      {
        runId: req.runId,
        sessionId: req.session.id,
        resume: req.session.resume === true,
        cwd,
        ...(typeof req.model === "string" && req.model ? { model: req.model } : {}),
        ...(req.effort ? { effort: req.effort } : {}),
        ...(typeof req.system === "string" && req.system ? { system: req.system } : {}),
        prompt: typeof req.prompt === "string" ? req.prompt : "",
        mode: req.permissions?.mode ?? "work",
        ...(chat ? { chat } : {}),
      },
      {
        chats,
        emit: scope.emit,
        signal: scope.signal,
        env,
        ...(secrets ? { redact: secrets.redact, redactHold: secrets.hold } : {}),
        ...(ctx.bin ? { bin: ctx.bin } : {}),
        ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
        ...(ctx.platform ? { platform: ctx.platform } : {}),
      },
    );
  });
}
