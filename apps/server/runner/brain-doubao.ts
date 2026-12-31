import { type ChildProcess, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import path from "node:path";
import type { CommandProfile } from "@agenteschat/adapters/command-policy";
import type { AgentScope, BrainEffort } from "@agenteschat/adapters/machine-protocol";
import { freshPromptOf } from "@agenteschat/adapters/machine-protocol";
import { withoutSignIns } from "./accounts";
import { ACP_METHOD_NOT_FOUND, ACP_PROTOCOL_VERSION, AcpConnection, AcpError } from "./acp";
import { LIMIT_TEXT } from "./brain";
import {
  CODEX_TOOL_OUTPUT_MAX,
  type CodexBrainEvent,
  CodexThreads,
  chatFolder,
  codexProfileOf,
  SPOKEN_STOP_MS,
  type SpokenAnswer,
} from "./brain-codex";
import { type AcpMcpServer, opencodeBridge, opencodePrompt } from "./brain-opencode";
import { ConsoleDecoder } from "./console-text";
import { doubaoConversationTitle, findDoubaoConversationId, renameDoubaoConversation } from "./doubao-title";
import { RunnerError } from "./errors";
import { killTree } from "./exec";
import { cliSpawn, doubaoBinary } from "./executors";
import { CODEX_MCP_SERVER, redactDeep } from "./mcp";
import { resolveForAgent } from "./paths";
import { resetFromWords } from "./plan-usage";
import type { Spawn } from "./scope-gate";
import { agentSecrets } from "./secrets";
import { turnZoneEnv } from "./turn-zone";

/**
 * The Doubao branch of `brain.turn` (protocol 114, ADR 0352): one agent turn as one `doubao --acp` process driven
 * through `acp.ts`, with the computer user's own Doubao sign-in.
 *
 * - Our per-run stdio MCP bridge goes with each non-spoken session (`mcpServers`): `agentes-runner mcp --run <run>`
 *   with the run's token, socket and runner home in its env. Doubao CLI 2.41.1 supports stdio MCP servers only, so the
 *   bridge is stdio unless an HTTP URL was given and the CLI advertised `mcpCapabilities.http`.
 * - The model and effort ride on the command line and are synced to the session's config options when it lists a
 *   different value.
 * - Our session → Doubao's session id lives in `<runner home>/brain/doubao-chats.json` (`CodexThreads`). A stored
 *   session is loaded with `session/load`; replayed history notifications are suppressed until the load resolves. A
 *   session Doubao no longer has (or a legacy `-p` session id) starts over with `session/new` and the engine's context
 *   leading `promptFresh`, emitting `session_fresh`.
 * - Permissions: `work` runs with `--permission-mode bypass_permissions`; `plan` and `chat` run with `default`, so
 *   every local tool asks the runner (`doubaoPermission`): `chat` allows only our Agentes MCP server's tools and
 *   rejects all local tools; `plan` allows our tools and read/search tools, rejecting writes and executions; `work`
 *   allows.
 * - Events: `agent_message_chunk` streams text; a completed local tool call is an executed `tool_call` (our bridge's
 *   calls and Doubao's empty-IO discovery/memory hints are left out); the prompt's answer carries the tokens. A `chat`
 *   turn stops with `tools_not_locked` if a local tool runs anyway.
 * - Turns run concurrently with no runner-wide concurrency queue, one independent `doubao --acp` process per turn.
 * - No live steering (`brain.steer` answers `unsupported`).
 */

/** After asking the CLI to stop, how long the turn waits for it before the process is killed. */
const STOP_WAIT_MS = 8000;
/** After the turn, how long the process may take to exit by itself (its input closed) before it is killed. */
const EXIT_GRACE_MS = 3000;
/** How long a process told to end has to go before the turn stops waiting for it. */
const KILL_WAIT_MS = 2000;
/** How long each step of starting (initialize, the session, its config) may take. */
const SETUP_TIMEOUT_MS = 120_000;
/** A turn that hears nothing from the CLI this long, with no tool running, stops. */
export const DOUBAO_SILENCE_MS = 5 * 60_000;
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
  /** The task's title, to name a new Doubao app conversation at dispatch. */
  title?: string;
  /** `FRESH_PROMPT_PROTOCOL`: the turn as a new session reads it (`freshPromptOf`). */
  promptFresh?: string;
  mcp?: { token: string; url?: string; tools?: string };
  agent?: AgentScope;
  account?: string;
  effort?: BrainEffort;
  permissions?: { mode?: "plan" | "work" | "chat"; asks?: "always" | "never" };
  keepAlive?: boolean;
}

/** Where our session → Doubao session ids live in the runner home. */
export const doubaoChatsFile = (runnerHome: string) => path.join(runnerHome, "brain", "doubao-chats.json");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
const cut = (text: string) =>
  text.length > CODEX_TOOL_OUTPUT_MAX ? `${text.slice(0, CODEX_TOOL_OUTPUT_MAX)}\n…` : text;

/** The permission mode the CLI takes: `work` acts without asking; `plan` and `chat` use the default asking mode. */
export const doubaoPermissionMode = (mode?: string): "bypass_permissions" | "default" =>
  mode === "plan" || mode === "chat" ? "default" : "bypass_permissions";

/** The `doubao` arguments for one turn: `--acp -C <cwd>`, plus its model, effort and permission mode. */
export function doubaoTurnArgs(input: { cwd: string; model?: string; effort?: BrainEffort; mode?: string }): string[] {
  return [
    "--acp",
    "-C",
    input.cwd,
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
    "--permission-mode",
    doubaoPermissionMode(input.mode),
  ];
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

/** A tool of our Agentes MCP server, as Doubao names it in tool updates or locations. */
export function isOurDoubaoTool(title: string, locations?: unknown): boolean {
  if (
    title.startsWith(`${CODEX_MCP_SERVER} / `) ||
    title.startsWith(`mcp__${CODEX_MCP_SERVER}__`) ||
    /mcp__acp_[0-9a-f]+__/i.test(title)
  )
    return true;
  const list = Array.isArray(locations) ? locations : [];
  return list.some((loc) => isRecord(loc) && /^mcp__acp_[0-9a-f]+__/i.test(str(loc.path)));
}

/** Doubao's purely UI/discovery meta events: hint titles with no input, output or content at all. */
const DOUBAO_HINT_TITLES = new Set(["查找合适的工具", "正在新增记忆", "已新增记忆", "继续处理任务中"]);

/** Whether a tool-call entry is only Doubao's internal discovery/memory hint (no input, output or content). */
export function isDoubaoInternalHint(entry: {
  title?: string;
  input?: unknown;
  output?: string;
  hasIo?: boolean;
}): boolean {
  if (entry.hasIo) return false;
  if (entry.output?.trim()) return false;
  const input = entry.input;
  if (input !== undefined && input !== null && (!isRecord(input) || Object.keys(input).length > 0)) return false;
  const title = (entry.title ?? "").trim();
  return !title || DOUBAO_HINT_TITLES.has(title);
}

/** The runner's answer to Doubao's `session/request_permission`: `allow` or `reject`. */
export function doubaoPermission(
  call: { title?: string; kind?: string; locations?: unknown },
  o: { profile: CommandProfile; chat: boolean },
): "allow" | "reject" {
  const title = call.title ?? "";
  if (isOurDoubaoTool(title, call.locations)) return "allow";
  if (o.chat) return "reject";
  if (o.profile === "plan") return call.kind === "read" || call.kind === "search" ? "allow" : "reject";
  return o.profile === "work" ? "allow" : "reject";
}

/** What a `chat` turn's context adds: its own local tools are off, so use our MCP server's tools. */
export const DOUBAO_CHAT_NOTE = `Your own tools (files, shell and commands) are turned off here. Use the ${CODEX_MCP_SERVER} MCP server's tools instead for everything else.`;

/** The same for an answer in a live call, which has no tool at all. */
export const DOUBAO_SPOKEN_NOTE =
  "You have no tools here: every one the CLI offers is turned off. Answer in words alone.";

/** A `chat` turn's guard: a local CLI tool that ran stops the turn. */
export function doubaoChatBreach(name: string, bridge = true): string {
  return `The Doubao CLI used a tool${bridge ? " of its own" : ""} (${name.slice(0, 64)}), so the turn stopped.`;
}

/** An ACP error's words without JSON-RPC's prefix, with its data when it says more. */
function problemOf(err: unknown): string {
  if (!(err instanceof AcpError)) return err instanceof Error ? err.message : String(err);
  const data = typeof err.data === "string" ? err.data : isRecord(err.data) ? str(err.data.message) : "";
  const message = err.message.replace(/^(?:Internal error|Invalid params):\s*/i, "") || "The Doubao CLI refused";
  return data && !message.includes(data) ? `${message}: ${data}` : message;
}

const hasValue = (v: unknown): boolean =>
  v !== undefined && v !== null && (!isRecord(v) || Object.keys(v).length > 0) && !(Array.isArray(v) && v.length === 0);
const hasBlocks = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** The text of a tool call's ACP content, else its raw output. */
function toolText(update: Record<string, unknown>, failed: boolean): string {
  const blocks = Array.isArray(update.content) ? update.content : [];
  const text = blocks
    .map((b) => (isRecord(b) && isRecord(b.content) && b.content.type === "text" ? str(b.content.text) : ""))
    .filter(Boolean)
    .join("\n");
  if (text) return text;
  if (typeof update.rawOutput === "string" && update.rawOutput) return update.rawOutput;
  const raw = isRecord(update.rawOutput) ? update.rawOutput : {};
  return (failed ? str(raw.error) : str(raw.output)) || (failed ? "The tool failed." : "");
}

/** One turn's `session/update`s → brain events, plus what the turn's end needs. */
export class DoubaoTurnReader {
  streamed = "";
  /** The text after the turn's last tool call: its answer (what came before was narration). */
  answer = "";
  worked = false;
  /** Tool calls started and not ended (the silence check waits while one runs). */
  readonly running = new Set<string>();
  /** A tool of the CLI's own in a `chat` turn: why the turn stops. */
  breach?: string;
  private readonly tools = new Map<
    string,
    { title: string; kind: string; input: unknown; output: string; locations: unknown; hasIo: boolean }
  >();
  private afterTool = false;

  constructor(private readonly opts: { chat?: boolean; bridge?: boolean; redact?: (text: string) => string } = {}) {}

  private clean(text: string) {
    return this.opts.redact ? this.opts.redact(text) : text;
  }

  update(update: unknown): CodexBrainEvent[] {
    if (!isRecord(update)) return [];
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = isRecord(update.content) ? update.content : {};
        if (content.type !== "text") return [];
        const said = this.clean(str(content.text));
        if (!said) return [];
        const lead = this.afterTool && this.streamed && !this.streamed.endsWith("\n") ? "\n\n" : "";
        this.afterTool = false;
        this.streamed += lead + said;
        this.answer += said;
        return [{ type: "text_delta", text: lead + said }];
      }
      case "tool_call": {
        const id = str(update.toolCallId);
        if (!id) return [];
        const hasIo = hasValue(update.rawInput) || hasBlocks(update.content) || hasValue(update.rawOutput);
        const entry = {
          title: str(update.title).slice(0, 128),
          kind: str(update.kind),
          input: update.rawInput ?? {},
          output: "",
          locations: update.locations,
          hasIo,
        };
        this.tools.set(id, entry);
        this.running.add(id);
        if (!isDoubaoInternalHint(entry)) {
          this.answer = "";
          this.afterTool = true;
        }
        const status = str(update.status);
        return status === "completed" || status === "failed" ? this.finish(id, update, status) : [];
      }
      case "tool_call_update": {
        const id = str(update.toolCallId);
        const tool = this.tools.get(id);
        if (!tool) return [];
        if (typeof update.title === "string" && update.title) tool.title = update.title.slice(0, 128);
        if (typeof update.kind === "string" && update.kind) tool.kind = update.kind;
        if (update.rawInput !== undefined) tool.input = update.rawInput;
        if (update.locations !== undefined) tool.locations = update.locations;
        if (hasValue(update.rawInput) || hasBlocks(update.content) || hasValue(update.rawOutput)) tool.hasIo = true;
        if (!isDoubaoInternalHint(tool)) {
          this.answer = "";
          this.afterTool = true;
        }
        const said = toolText(update, false);
        if (said) tool.output = said;
        const status = str(update.status);
        if (status === "pending" || status === "in_progress") this.running.add(id);
        if (status !== "completed" && status !== "failed") return [];
        return this.finish(id, update, status);
      }
      default:
        return [];
    }
  }

  private finish(id: string, update: Record<string, unknown>, status: string): CodexBrainEvent[] {
    const tool = this.tools.get(id);
    if (!tool) return [];
    this.tools.delete(id);
    this.running.delete(id);
    const failed = status === "failed";
    this.worked = true;
    // Our bridge's tools: the engine records its own calls.
    if (this.opts.bridge !== false && isOurDoubaoTool(tool.title, tool.locations)) return [];
    if (isDoubaoInternalHint(tool)) return [];
    if (this.opts.chat) {
      if (!failed && !this.breach)
        this.breach = doubaoChatBreach(tool.title || tool.kind || "tool", this.opts.bridge !== false);
      return [];
    }
    const name = (tool.title || tool.kind || "tool").slice(0, 128);
    const content = failed ? toolText(update, true) || tool.output : tool.output;
    return [
      {
        type: "tool_call",
        id,
        name,
        input: redactDeep(isRecord(tool.input) ? tool.input : {}, (t) => this.clean(t)),
        executed: {
          content: cut(this.clean(content)),
          ...(failed ? { isError: true } : {}),
        },
      },
    ];
  }

  /** The prompt's `usage` as our event (every input token, cache included; thinking counts as output). */
  usage(usage: unknown, model?: string): CodexBrainEvent[] {
    if (!isRecord(usage)) return [];
    const cacheRead = num(usage.cachedReadTokens);
    const cacheWrite = num(usage.cachedWriteTokens);
    const input = num(usage.inputTokens) + cacheRead + cacheWrite;
    const output = num(usage.outputTokens) + num(usage.thoughtTokens);
    if (!input && !output) return [];
    return [
      {
        type: "usage",
        input,
        output,
        source: "plan",
        ...(model ? { model } : {}),
        ...(cacheRead ? { cacheRead } : {}),
        ...(cacheWrite ? { cacheWrite } : {}),
      },
    ];
  }
}

export interface DoubaoTurnInput {
  runId: string;
  sessionId: string;
  cwd: string;
  model?: string;
  effort?: BrainEffort;
  system?: string;
  prompt: string;
  /** The task's title, to name a new Doubao app conversation at dispatch. */
  title?: string;
  /** The whole conversation (`freshPromptOf`): what a new session reads instead of `prompt`, when resume was asked. */
  promptFresh?: string;
  mcp?: { token: string; url?: string };
  profile?: CommandProfile;
  /** The team's right hand: local tools off, stopped at the first one that runs anyway. */
  chat?: boolean;
  /** Said in a live call: no bridge, any tool at all stops it. */
  spoken?: SpokenAnswer;
}

export interface DoubaoTurnOptions {
  sessions: CodexThreads;
  emit: (event: CodexBrainEvent) => void;
  signal: AbortSignal;
  mcpCommand?: string[];
  socketPath?: string;
  runnerHome: string;
  env?: Record<string, string>;
  redact?: (text: string) => string;
  /** Tests: the executable, how it starts, the silence limit, the exit grace and the clock. */
  bin?: string;
  spawn?: Spawn;
  platform?: NodeJS.Platform;
  silenceMs?: number;
  exitGraceMs?: number;
  now?: () => number;
  /** Tests: resolve a new ACP session's app conversation id and rename it, instead of reading Doubao's local storage. */
  conversationIdFor?: (sessionId: string) => Promise<string | null> | string | null;
  renameConversation?: (conversationId: string, title: string) => Promise<unknown> | unknown;
  titleWaitMs?: number;
  titlePollMs?: number;
}

/** Names a newly created Doubao app conversation as soon as the CLI creates its cloud id for this ACP session. */
function renameDoubaoWhenReady(
  sessionId: string,
  title: string,
  opts: {
    conversationIdFor: (sessionId: string) => Promise<string | null> | string | null;
    renameConversation: (conversationId: string, title: string) => Promise<unknown> | unknown;
    waitMs: number;
    pollMs: number;
    stop: { stopped: boolean };
  },
): Promise<void> {
  const deadline = Date.now() + opts.waitMs;
  return (async () => {
    while (!opts.stop.stopped && Date.now() <= deadline) {
      let conversationId: string | null = null;
      try {
        conversationId = await opts.conversationIdFor(sessionId);
      } catch {
        conversationId = null;
      }
      if (opts.stop.stopped) return;
      if (conversationId) {
        try {
          await opts.renameConversation(conversationId, title);
        } catch {
          // A title is cosmetic: never fail or delay the task for it.
        }
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs));
    }
  })().catch(() => undefined);
}

/** `p`, or a rejection after `ms` (the timer cleared either way). */
function inTime<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Whether the process has exited within `ms`. */
const goneWithin = (exited: Promise<unknown>, ms: number) =>
  inTime(
    exited.then(() => true),
    ms,
    "",
  ).catch(() => false);

/** An error that carries how the process ended (it closed the connection). */
type ExitError = Error & { exit?: { code: number | null; error?: Error } };

/** Runs one Doubao turn and emits its events; ends with exactly one `done` or `error`. Never throws. */
export async function runDoubaoTurn(input: DoubaoTurnInput, opts: DoubaoTurnOptions): Promise<void> {
  let ended = false;
  const emit = (event: CodexBrainEvent) => {
    if (ended) return;
    if (event.type === "done" || event.type === "error") ended = true;
    opts.emit(event);
  };
  const fail = (code: string, message: string, retryable?: boolean) =>
    emit({ type: "error", code, message, ...(retryable ? { retryable } : {}) });
  const chat = input.chat === true || Boolean(input.spoken);
  const profile = input.profile ?? "work";
  const platform = opts.platform ?? process.platform;
  const windows = platform === "win32";
  const base: NodeJS.ProcessEnv = {
    ...(chat ? withoutSignIns(process.env) : process.env),
    ...(opts.env ?? {}),
  };
  const redact = opts.redact;
  const clean = (text: string) => (redact ? redact(text) : text);
  const args = doubaoTurnArgs({
    cwd: input.cwd,
    ...(input.model && MODEL.test(input.model) ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    mode: chat ? "chat" : profile,
  });
  let child: ChildProcess;
  try {
    const run = cliSpawn([opts.bin ?? doubaoBinary()], args, base.PATH, platform);
    child = (opts.spawn ?? spawn)(run.file, run.args, {
      cwd: input.cwd,
      env: run.env ? { ...base, ...run.env } : base,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !windows,
      windowsHide: true,
      ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    return fail(
      missing ? "doubao_missing" : "doubao_failed",
      missing ? "The Doubao CLI is not installed on this computer." : String(err),
      true,
    );
  }

  let titleTask: Promise<void> | undefined;
  const titleStop = { stopped: false };
  let stderr = "";
  const stderrText = new ConsoleDecoder();
  child.stderr?.on("data", (c: Buffer) => {
    stderr = (stderr + stderrText.write(c)).slice(-2000);
  });
  const reader = new DoubaoTurnReader({
    ...(chat ? { chat: true } : {}),
    bridge: !input.spoken,
    ...(redact ? { redact } : {}),
  });
  const s = {
    sessionId: null as string | null,
    loading: false,
    admitted: false,
    refused: null as string | null,
    stopping: null as "canceled" | "silence" | "breach" | null,
    killTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  };
  const admit = () => {
    if (s.admitted || !s.sessionId) return;
    s.admitted = true;
    opts.sessions.set(input.sessionId, s.sessionId);
  };

  const conn = new AcpConnection(
    child.stdin as NonNullable<ChildProcess["stdin"]>,
    child.stdout as NonNullable<ChildProcess["stdout"]>,
    {
      onNotification(method, params) {
        if (method !== "session/update" || !isRecord(params)) return;
        // Replayed history during `session/load` is not this turn's output.
        if (s.loading) return;
        if (params.sessionId !== s.sessionId) return;
        if (s.stopping === "breach") return;
        admit();
        const events = reader.update(params.update);
        if (reader.breach) return stop("breach");
        for (const event of events) emit(event);
      },
      onRequest(method, params) {
        if (method !== "session/request_permission") {
          throw new AcpError(ACP_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
        const p = isRecord(params) ? params : {};
        const call = isRecord(p.toolCall) ? p.toolCall : {};
        const title = str(call.title) || str(call.name) || "tool";
        const kind = str(call.kind);
        const options = Array.isArray(p.options) ? p.options.filter(isRecord) : [];
        const answer = doubaoPermission(
          { title, kind, ...(call.locations !== undefined ? { locations: call.locations } : {}) },
          { profile, chat },
        );
        const pick =
          answer === "allow"
            ? (options.find((o) => o.kind === "allow_once") ??
              options.find((o) => o.kind === "allow_always") ??
              options.find((o) => str(o.kind).startsWith("allow")))
            : (options.find((o) => o.kind === "reject_once") ?? options.find((o) => str(o.kind).startsWith("reject")));
        if (answer === "reject") s.refused ??= title;
        return pick
          ? { outcome: { outcome: "selected", optionId: str(pick.optionId) } }
          : { outcome: { outcome: "cancelled" } };
      },
    },
  );

  const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    const proc = child as unknown as EventEmitter;
    proc.on("error", (error: Error) => resolve({ code: null, error }));
    proc.on("close", (code: number | null) => resolve({ code }));
  });
  void exited.then(({ code, error }) => {
    const why =
      error?.message ?? `The Doubao CLI exited with code ${code ?? "?"}${stderr.trim() ? `: ${stderr.trim()}` : ""}`;
    const closed: ExitError = new Error(clean(why));
    closed.exit = { code, ...(error ? { error } : {}) };
    conn.close(closed);
  });

  /** Asks Doubao to stop the turn, then kills it if it doesn't. */
  function stop(why: "canceled" | "silence" | "breach") {
    if (s.stopping) return;
    s.stopping = why;
    if (s.sessionId) conn.notify("session/cancel", { sessionId: s.sessionId });
    s.killTimer = setTimeout(
      () => killTree(child, "SIGKILL"),
      why === "breach" ? 0 : input.spoken ? SPOKEN_STOP_MS : STOP_WAIT_MS,
    );
  }
  const onAbort = () => stop("canceled");
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener("abort", onAbort, { once: true });
  const silenceMs = opts.silenceMs ?? DOUBAO_SILENCE_MS;
  const silence = setInterval(
    () => {
      if (s.sessionId && reader.running.size === 0 && Date.now() - conn.lastHeard > silenceMs) stop("silence");
    },
    Math.min(15_000, Math.max(50, silenceMs / 4)),
  );
  const setup = <T>(p: Promise<T>) => inTime(p, SETUP_TIMEOUT_MS, "The Doubao CLI took too long to start");
  const stopped = () => {
    if (s.stopping === "canceled") fail("canceled", "The turn was canceled.");
    else if (s.stopping === "breach") {
      fail("tools_not_locked", reader.breach ?? "The Doubao CLI used a tool of its own, so the turn stopped.");
    } else if (s.stopping === "silence") {
      fail(
        "doubao_failed",
        `The Doubao CLI said nothing for ${Math.round(silenceMs / 60_000) || 1} minutes with no tool running, so the turn stopped.`,
        true,
      );
    }
    return s.stopping !== null;
  };

  try {
    const init = await setup(
      conn.request<Record<string, unknown> | null>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "agentes-runner", version: "1" },
      }),
    );
    const caps = isRecord(init?.agentCapabilities) ? init.agentCapabilities : {};
    const mcpCaps = isRecord(caps.mcpCapabilities) ? caps.mcpCapabilities : {};
    const mcpServers: AcpMcpServer[] = [];
    if (!input.spoken && input.mcp?.token) {
      // Doubao CLI 2.41.1 lists stdio MCP servers only (`mcpCapabilities: {}`); HTTP only when it says it takes it.
      const http = Boolean(input.mcp.url) && !opts.mcpCommand && !opts.socketPath && mcpCaps.http === true;
      mcpServers.push(
        opencodeBridge({
          runId: input.runId,
          token: input.mcp.token,
          name: CODEX_MCP_SERVER,
          ...(http ? { url: input.mcp.url } : {}),
          ...(opts.mcpCommand ? { command: opts.mcpCommand } : {}),
          ...(opts.socketPath ? { socketPath: opts.socketPath } : {}),
          runnerHome: opts.runnerHome,
        }),
      );
    }

    const stored = opts.sessions.get(input.sessionId);
    let opened: Record<string, unknown> | null = null;
    let fresh = true;
    if (stored && caps.loadSession === true && !s.stopping) {
      // The load replays the history as updates: none of them is this turn's.
      s.loading = true;
      try {
        opened = await setup(
          conn.request<Record<string, unknown> | null>("session/load", {
            sessionId: stored,
            cwd: input.cwd,
            mcpServers,
          }),
        ).then(
          (r) => r ?? {},
          () => null,
        );
      } finally {
        s.loading = false;
      }
      if (opened) {
        s.sessionId = stored;
        s.admitted = true;
        fresh = false;
      } else {
        opts.sessions.delete(input.sessionId);
        opened = null;
      }
    }
    if (!opened && !s.stopping) {
      opened = await setup(conn.request<Record<string, unknown> | null>("session/new", { cwd: input.cwd, mcpServers }));
      const sessionId = str(opened?.sessionId);
      if (!sessionId) throw new Error("The Doubao CLI didn't start a session");
      s.sessionId = sessionId;
      fresh = true;
      admit();
    }
    if (s.sessionId && !s.stopping) {
      const options = Array.isArray(opened?.configOptions) ? opened.configOptions.filter(isRecord) : [];
      if (input.model) {
        const current = options.find((o) => o.id === "model");
        if (current && str(current.currentValue) !== input.model) {
          await setup(
            conn.request("session/set_config_option", {
              sessionId: s.sessionId,
              configId: "model",
              value: input.model,
            }),
          ).catch(() => undefined);
        }
      }
      if (input.effort) {
        const current = options.find((o) => o.id === "effort");
        if (current && str(current.currentValue) !== input.effort) {
          await setup(
            conn.request("session/set_config_option", {
              sessionId: s.sessionId,
              configId: "effort",
              value: input.effort,
            }),
          ).catch(() => undefined);
        }
      }
    }

    if (stopped()) return;
    if (fresh && input.title && s.sessionId) {
      const title = doubaoConversationTitle(input.title);
      if (title) {
        const sessionId = s.sessionId;
        const conversationIdFor =
          opts.conversationIdFor ?? ((id: string) => findDoubaoConversationId(id, { env: base, platform }));
        const renameConversation =
          opts.renameConversation ??
          ((id: string, name: string) => renameDoubaoConversation(id, name, { bin: opts.bin, env: base, platform }));
        titleTask = renameDoubaoWhenReady(sessionId, title, {
          conversationIdFor,
          renameConversation,
          waitMs: opts.titleWaitMs ?? 30_000,
          pollMs: opts.titlePollMs ?? 150,
          stop: titleStop,
        });
      }
    }
    if (fresh && input.promptFresh) emit({ type: "session_fresh" });
    const turnText = opencodePrompt(
      input.system ?? "",
      fresh && input.promptFresh ? input.promptFresh : input.prompt,
      fresh,
    );
    const note = chat ? (input.spoken ? DOUBAO_SPOKEN_NOTE : DOUBAO_CHAT_NOTE) : "";
    const answer = await conn
      .request<Record<string, unknown> | null>("session/prompt", {
        sessionId: s.sessionId,
        prompt: [{ type: "text", text: note ? `${note}\n\n${turnText}` : turnText }],
      })
      .then(
        (result) => ({ ok: true as const, result }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    if (answer.ok) {
      admit();
      for (const event of reader.usage(answer.result?.usage, input.model)) emit(event);
    }
    if (stopped()) return;
    if (!answer.ok) {
      if ((answer.error as ExitError).exit) throw answer.error;
      const said = problemOf(answer.error);
      for (const event of doubaoProblem(clean(said), {
        worked: reader.worked,
        ...(opts.now ? { now: opts.now() } : {}),
      }))
        emit(event);
      return;
    }
    const stopReason = str(answer.result?.stopReason);
    const text = reader.answer || reader.streamed;
    if (stopReason === "cancelled") {
      const asked = s.refused ? clean(s.refused).slice(0, 120) : "";
      return fail(
        "doubao_failed",
        asked
          ? `The Doubao CLI asked for permission (${asked}), which this agent may not do here, so the turn stopped.`
          : "The Doubao CLI stopped the turn by itself.",
        true,
      );
    }
    if (stopReason === "refusal" && !text.trim()) return fail("model_refused", "The model refused to answer.");
    emit({ type: "done", text, session: { id: input.sessionId } });
  } catch (err) {
    if (stopped()) return;
    const exit = (err as ExitError).exit;
    const missing =
      (exit?.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" || (windows && exit?.code === 9009);
    if (missing) return fail("doubao_missing", "The Doubao CLI is not installed on this computer.", true);
    const said = problemOf(err);
    for (const event of doubaoProblem(clean(said), {
      worked: reader.worked,
      ...(opts.now ? { now: opts.now() } : {}),
    }))
      emit(event);
  } finally {
    if (titleTask) {
      await Promise.race([titleTask, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
      titleStop.stopped = true;
    }
    clearInterval(silence);
    clearTimeout(s.killTimer);
    opts.signal.removeEventListener("abort", onAbort);
    conn.close();
    if (!ended) fail("doubao_failed", "The Doubao CLI ended without an answer.", true);
    child.stdin?.end();
    if (!(await goneWithin(exited, s.stopping === "breach" ? 0 : (opts.exitGraceMs ?? EXIT_GRACE_MS)))) {
      killTree(child, "SIGTERM");
      if (!(await goneWithin(exited, KILL_WAIT_MS))) {
        killTree(child, "SIGKILL");
        await goneWithin(exited, KILL_WAIT_MS);
      }
    }
  }
}

/** What the runner's `brain.turn` handler hands the Doubao branch. */
export interface DoubaoBrainContext {
  folder: string;
  exec: boolean;
  runnerHome: string;
  secretsDir?: string;
  mcp?: { socketPath: string; command: string[] };
  sessions?: CodexThreads;
  bin?: string;
  grants?: string[];
  spawn?: Spawn;
  platform?: NodeJS.Platform;
  /** One answer in a live call: a `chat` turn in this folder, with no bridge. */
  spoken?: SpokenAnswer;
  silenceMs?: number;
}

const sessionStores = new Map<string, CodexThreads>();

/** `brain.turn` with `kind: "doubao"`: the turn's folder, the computer's own sign-in and one ACP process. */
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
  if (!ctx.spoken && (typeof req.mcp?.token !== "string" || !req.mcp.token))
    throw new RunnerError("bad_request", "mcp.token is required");
  const chat = req.permissions?.mode === "chat" || Boolean(ctx.spoken);
  const folder = ctx.spoken ? ctx.spoken.cwd : chat ? chatFolder(ctx.runnerHome, String(req.agent.id)) : ctx.folder;
  let cwd = folder;
  if (!chat && !ctx.spoken && typeof req.cwd === "string" && req.cwd.trim() !== "") {
    const resolved = await resolveForAgent(folder, ctx.grants, req.cwd);
    if (!resolved.exists) throw new RunnerError("not_found", `The folder ${req.cwd} doesn't exist`);
    cwd = resolved.abs;
  }
  const secrets = chat ? null : await agentSecrets(ctx.secretsDir, req.agent);
  const file = doubaoChatsFile(ctx.runnerHome);
  const sessions = ctx.sessions ?? sessionStores.get(file) ?? new CodexThreads(file);
  sessionStores.set(file, sessions);
  const env = { ...secrets?.env, ...turnZoneEnv(req.timeZone) };
  const model = typeof req.model === "string" && req.model ? req.model : undefined;
  await runDoubaoTurn(
    {
      runId: req.runId,
      sessionId: req.session.id,
      cwd,
      ...(model ? { model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      system: typeof req.system === "string" ? req.system : "",
      prompt: typeof req.prompt === "string" ? req.prompt : "",
      ...(typeof req.title === "string" && req.title.trim() ? { title: req.title } : {}),
      promptFresh: freshPromptOf(req),
      ...(ctx.spoken || !req.mcp?.token
        ? {}
        : {
            mcp: {
              token: req.mcp.token,
              ...(typeof req.mcp.url === "string" && req.mcp.url ? { url: req.mcp.url } : {}),
            },
          }),
      profile: codexProfileOf(req),
      ...(chat ? { chat: true } : {}),
      ...(ctx.spoken ? { spoken: ctx.spoken } : {}),
    },
    {
      sessions,
      emit: scope.emit,
      signal: scope.signal,
      runnerHome: ctx.runnerHome,
      ...(ctx.mcp ? { mcpCommand: ctx.mcp.command, socketPath: ctx.mcp.socketPath } : {}),
      env,
      ...(secrets ? { redact: secrets.redact } : {}),
      ...(ctx.bin ? { bin: ctx.bin } : {}),
      ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
      ...(ctx.platform ? { platform: ctx.platform } : {}),
      ...(ctx.silenceMs !== undefined ? { silenceMs: ctx.silenceMs } : {}),
    },
  );
}
