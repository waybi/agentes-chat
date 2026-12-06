import { type ChildProcess, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { CommandProfile } from "@agenteschat/adapters/command-policy";
import type { AgentScope, BrainEffort } from "@agenteschat/adapters/machine-protocol";
import { isAccountId } from "@agenteschat/adapters/machine-protocol";
import {
  ACCOUNT_MISSING_MESSAGE,
  ACCOUNT_SIGNED_OUT,
  type AccountFolders,
  type AccountGrant,
  accountEnv,
  accountSignIn,
  withoutSignIns,
} from "./accounts";
import { LIMIT_TEXT } from "./brain";
import { type CodexBrainEvent, CodexThreads, chatFolder, codexProfileOf, codexThreadKey } from "./brain-codex";
import { cursorPrompt, promptMaxOn } from "./brain-cursor";
import { ConsoleDecoder } from "./console-text";
import { RunnerError } from "./errors";
import { killTree } from "./exec";
import { cliSpawn, PI_BIN } from "./executors";
import { CODEX_MCP_ENV, CODEX_MCP_SERVER, redactDeep } from "./mcp";
import { resolveForAgent } from "./paths";
import { preparePiHome } from "./pi-home";
import { resetFromWords } from "./plan-usage";
import type { Spawn } from "./scope-gate";
import { agentSecrets } from "./secrets";
import { turnZoneEnv } from "./turn-zone";

/**
 * The Pi branch of `brain.turn` (protocol 101, ADR 0269): one agent turn as one run of the Pi coding agent CLI
 * (`pi --mode json`), its JSONL session events read here: a `session` header (the session id, per folder), then
 * `message_update`s (the reply's text deltas, each with the running usage), `tool_execution_*` (each tool with its
 * call and output), and `agent_settled` closing the run. Flags and shapes as earendil-works/pi's
 * packages/coding-agent/docs (cli.md, json.md, mcp.md, settings.md) list them, read 2026-12-04.
 *
 * - Always an account: its folder is the CLI's whole `HOME`, with `PI_CODING_AGENT_DIR` at `<home>/.pi/agent`
 *   (`pi-home.ts`), prepared before every turn (settings ours, our MCP server alone in `mcp.json`; anything an
 *   earlier turn planted removed). The run and its token reach our bridge through the env the process inherits
 *   (`CODEX_MCP_ENV`, referenced by name in `mcp.json`).
 * - The session: our session → the CLI's lives in `<runner home>/brain/pi-sessions.json` (per account). A new
 *   session leads its prompt with the engine's context (`cursorPrompt`); a resume runs `pi --session <id>` in the
 *   session's own working directory (`--session-dir` beside the account's). A `--session` the CLI doesn't have
 *   starts a new one, without the context: the turn is stopped at the `session` header and started again with it.
 * - ADR 0053 §3: every turn runs with the CLI's own tools on (`read`, `bash`, `edit`, `write`), its sandbox none
 *   (the CLI has none of its own); a `plan` turn's tools are read-only (`--tools read,grep,find,ls`), `work` adds
 *   the writers back. Nothing of the user's own config: `-nc` (no `AGENTS.md`/`CLAUDE.md` discovery), no context
 *   files, `--no-extensions`-clean agent dir (only our `mcp.json`).
 * - `chat` (the team's right hand, ADR 0137 §4): `--tools read,grep,find,ls` in an empty folder with none of the
 *   agent's secrets, every tool call but our server's killed at once (`piChatBreach`).
 * - Our server's calls are not repeated as `tool_call`: the engine ran them. The CLI's own tools are, as what the
 *   turn tried. Usage is the plan's (`source: "plan"`): the last `message_update`'s cumulative usage.
 * - No live steering: `--print` takes nothing mid-turn (`brain.steer` answers `unsupported`).
 */

const KILL_GRACE_MS = 5000;

/** `brain.turn` with `kind: "pi"`. */
export interface PiBrainTurnRequest {
  runId: string;
  kind: "pi";
  /** The zone of the turn's "Now" (`turnZoneEnv`). */
  timeZone?: string;
  session: { id: string; resume: boolean };
  cwd?: string;
  model?: string;
  system: string;
  prompt: string;
  mcp: { token: string; url?: string; tools?: string };
  agent?: AgentScope;
  account?: string;
  effort?: BrainEffort;
  permissions?: { mode?: "plan" | "work" | "chat" };
  keepAlive?: boolean;
}

/** Where our session → Pi session ids live in the runner home. */
export const piSessionsFile = (runnerHome: string) => path.join(runnerHome, "brain", "pi-sessions.json");

/** The env name our bridge's run id comes through (`agentes-runner mcp` reads it, per its `mcp.json` env). */
export const PI_RUN_ENV = "AGENTES_MCP_RUN";

/**
 * A tool of our server, as the CLI names it: `mcp__agenteschat_agentes__post_message`. Anything else is the CLI's
 * own.
 */
const OURS = new RegExp(`^mcp__${CODEX_MCP_SERVER}__[\\w.-]+$`);
export const isOurPiTool = (name: unknown) => typeof name === "string" && OURS.test(name);

/** `--thinking`: the level nearest the turn's effort (Pi clamps it to the model's capabilities). */
const piThinking = (effort?: BrainEffort) =>
  effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max"
    ? effort
    : undefined;

/** The `pi` arguments for one turn. */
export function piTurnArgs(input: {
  prompt: string;
  session?: string;
  model?: string;
  effort?: BrainEffort;
  profile?: CommandProfile;
  /** The team's right hand: read-only tools, no commands. */
  locked?: boolean;
}): string[] {
  const readonly = input.locked || input.profile === "plan";
  const thinking = piThinking(input.effort);
  const model: string[] = input.model ? ["--model", input.model] : [];
  const level: string[] = thinking ? ["--thinking", thinking] : [];
  const session: string[] = input.session ? ["--session", input.session] : [];
  return [
    ...session,
    "--mode",
    "json",
    "-nc",
    "--tools",
    readonly ? "read,grep,find,ls" : "read,bash,edit,write,grep,find,ls",
    ...model,
    ...level,
    "--print",
    input.prompt,
  ];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A `chat` turn's guard (protocol 101), event by event: any tool call that isn't ours stops the turn. Null when the
 * event is fine.
 */
export function piChatBreach(ev: Record<string, unknown>): string | null {
  const name = ev.toolName;
  if ((ev.type === "tool_execution_start" || ev.type === "tool_execution_update") && !isOurPiTool(name)) {
    return `The Pi CLI used a tool of its own (${String(name ?? "unknown").slice(0, 64)}), so the turn stopped.`;
  }
  return null;
}

/** The Pi CLI's words for a sign-in that ended, a limit or anything else, as our error events. */
export function piProblem(
  problem: string,
  o: { worked?: boolean; limit?: boolean; auth?: boolean; now?: number } = {},
): CodexBrainEvent[] {
  if (o.limit || PI_LIMIT.test(problem) || LIMIT_TEXT.test(problem)) {
    const resetsAt = resetFromWords(problem, o.now);
    return [
      { type: "limit", ...(resetsAt ? { resetsAt } : {}) },
      { type: "error", code: "plan_limit", message: problem, retryable: true, worked: o.worked ?? false },
    ];
  }
  if (o.auth || PI_AUTH.test(problem))
    return [{ type: "error", code: "not_logged_in", message: problem, retryable: true }];
  return [{ type: "error", code: "pi_failed", message: problem, retryable: true }];
}

const PI_LIMIT = /quota|rate.?limit|usage limit|resource.?exhausted|out of credits|credit balance/i;
/** The CLI can't think: signed out, a refused key, no provider configured. */
export const PI_AUTH =
  /not (?:authenticated|logged in|signed in)|unauthenticated|unauthori[sz]ed|\b401\b|invalid (?:key|token|credentials)|no (?:provider|api key) configured|api key (?:is )?(?:missing|invalid)/i;

const tokens = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** One `message_update`'s cumulative usage as ours: input (cache read in it), output, cache read. */
function usageOf(u: Record<string, unknown>) {
  const input = tokens(u.input);
  const cacheRead = tokens(u.cacheRead);
  return { input, output: tokens(u.output), cacheRead };
}

/** The reply's text from an assistant `message_end`: its text blocks joined. */
function textOf(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is Record<string, unknown> => isRecord(c) && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("");
}

export interface PiTurnInput {
  runId: string;
  sessionId: string;
  cwd: string;
  model?: string;
  effort?: BrainEffort;
  system: string;
  prompt: string;
  mcp: { token: string };
  /** The account: its folder is the CLI's `HOME`, its sessions are its own. Absent: the computer user's own Pi
   *  configuration, copied into the agent's own `brain/pi-own` folder each turn (no login). */
  account: { id: string; home: string };
  /** The computer user's own agent dir (`~/.pi/agent`), when this turn thinks with it (`account.id` "own"). */
  seedFrom?: string;
  profile?: CommandProfile;
  /** The team's right hand (`cwd` its empty `chatFolder`): killed at a tool of the CLI's own. */
  chat?: boolean;
}

export interface PiTurnOptions {
  sessions: CodexThreads;
  emit: (event: CodexBrainEvent) => void;
  signal: AbortSignal;
  mcpCommand?: string[];
  socketPath?: string;
  runnerHome?: string;
  env?: Record<string, string>;
  redact?: (text: string) => string;
  /** Streamed text holds back this many characters (the longest secret − 1). */
  redactHold?: number;
  /** Tests: the executable. */
  bin?: string;
  spawn?: Spawn;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** Runs one Pi turn and emits its events; ends with exactly one `done` or `error`. Never throws. */
export async function runPiTurn(input: PiTurnInput, opts: PiTurnOptions): Promise<void> {
  const fail = (code: string, message: string, retryable?: boolean) =>
    opts.emit({ type: "error", code, message, ...(retryable ? { retryable } : {}) });
  const platform = opts.platform ?? process.platform;
  try {
    preparePiHome(input.account.home, opts.mcpCommand, input.seedFrom);
    if (input.chat) {
      for (const name of [".pi"]) rmSync(path.join(input.cwd, name), { recursive: true, force: true });
      mkdirSync(input.cwd, { recursive: true });
    }
  } catch (err) {
    return fail("pi_failed", `Couldn't set up the agent's tools for the Pi CLI: ${(err as Error).message}`, true);
  }
  const sessionKey = codexThreadKey(input.sessionId, input.account.id);
  const base: NodeJS.ProcessEnv = {
    ...(input.chat ? withoutSignIns(process.env) : process.env),
    ...(opts.env ?? {}),
    [PI_RUN_ENV]: input.runId,
    [CODEX_MCP_ENV[0]]: input.mcp.token,
    ...(opts.socketPath ? { [CODEX_MCP_ENV[1]]: opts.socketPath } : {}),
    ...(opts.runnerHome ? { [CODEX_MCP_ENV[2]]: opts.runnerHome } : {}),
  };
  const env = accountEnv("pi", input.account.home, base, platform);
  const clean = (text: string) => (opts.redact ? opts.redact(text) : text);
  const hold = opts.redact ? (opts.redactHold ?? 0) : 0;

  // One retry, as a new session, when the CLI doesn't have the one it was to resume.
  for (let attempt = 0; ; attempt++) {
    const stored = opts.sessions.get(sessionKey);
    const args = piTurnArgs({
      prompt: cursorPrompt(input.system, input.prompt, !stored, promptMaxOn(platform)),
      ...(stored ? { session: stored } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      profile: input.profile ?? "work",
      ...(input.chat ? { locked: true } : {}),
    });
    let child: ChildProcess;
    try {
      // Not its own group on Windows: there that opens a console, and `killTree` follows the tree anyway.
      const run = cliSpawn([opts.bin ?? PI_BIN], args, env.PATH, platform);
      child = (opts.spawn ?? spawn)(run.file, run.args, {
        cwd: input.cwd,
        env: run.env ? { ...env, ...run.env } : env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: platform !== "win32",
        windowsHide: true,
        ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      return fail("pi_failed", err instanceof Error ? err.message : String(err));
    }
    let stderr = "";
    const stderrText = new ConsoleDecoder();
    child.stderr?.on("data", (c: Buffer) => {
      stderr = (stderr + stderrText.write(c)).slice(-4000);
    });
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
    // The authoritative final text (an assistant `message_end`): flush any held tail, record `answered`, and emit once
    // only when nothing was streamed via `text_delta`.
    const replace = (text: string) => {
      if (tail) flush("", true);
      answered = text;
      if (!streamed && text) {
        streamed = true;
        opts.emit({ type: "text_delta", text: clean(text) });
      }
    };
    let sawHeader = false;
    let lost = false;
    let breach: string | null = null;
    let settled = false;
    let answered = "";
    let turnError: string | null = null;
    let model = input.model;
    const used = { input: 0, output: 0, cacheRead: 0 };
    const lines = createInterface({ input: child.stdout as NonNullable<ChildProcess["stdout"]> });
    (lines as unknown as EventEmitter).on("line", (line: string) => {
      if (breach || lost || settled) return;
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(ev)) return;
      if (input.chat) {
        breach = piChatBreach(ev);
        if (breach) {
          killTree(child, "SIGKILL");
          return;
        }
      }
      if (ev.type === "session") {
        sawHeader = true;
        const id = typeof ev.id === "string" ? ev.id : undefined;
        // A resume the CLI didn't have comes back as a new session, without the context.
        if (stored && id && id !== stored && attempt === 0) {
          lost = true;
          killTree(child, "SIGKILL");
          return;
        }
        if (typeof ev.cwd === "string" && id) opts.sessions.set(sessionKey, id);
        return;
      }
      if (ev.type === "message_update" && isRecord(ev.assistantMessageEvent)) {
        const inner = ev.assistantMessageEvent;
        if (inner.type === "text_delta" && typeof inner.delta === "string" && inner.delta) flush(inner.delta, false);
        if (isRecord(ev.usage)) {
          const u = usageOf(ev.usage);
          used.input = u.input;
          used.output = u.output;
          used.cacheRead = u.cacheRead;
        }
        return;
      }
      if (ev.type === "message_end" && isRecord(ev.message)) {
        if (ev.message.role === "assistant") {
          if (typeof ev.message.model === "string") model = ev.message.model;
          // The provider refused (a 429, a bad key): the CLI exits 0 all the same, its `agent_settled` still
          // comes — the turn's error is the message's own (`stopReason: "error"`), not a silent empty answer.
          if (ev.message.stopReason === "error" && typeof ev.message.errorMessage === "string") {
            turnError = ev.message.errorMessage;
            return;
          }
          // The authoritative final text: replace what was streamed.
          replace(textOf(ev.message));
        }
        return;
      }
      if (ev.type === "tool_execution_start" || ev.type === "tool_execution_end") {
        const name = typeof ev.toolName === "string" ? ev.toolName : "tool";
        const id = typeof ev.toolCallId === "string" ? ev.toolCallId : name;
        worked = true;
        // Our bridge's calls: the engine ran them.
        if (isOurPiTool(name)) return;
        if (ev.type === "tool_execution_start") return;
        const result = isRecord(ev.result) ? ev.result : {};
        const output = piToolText(result);
        const isError = ev.isError === true;
        opts.emit({
          type: "tool_call",
          id: `${sessionKey}:${id}`.slice(0, 128),
          name,
          input: redactDeep(isRecord(ev.args) ? ev.args : {}, clean),
          executed: { content: clean(output.slice(0, 20_000)), ...(isError ? { isError: true } : {}) },
        });
        return;
      }
      if (ev.type === "agent_settled") {
        settled = ev.aborted !== true;
        return;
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
      let settledExit = false;
      const proc = child as unknown as EventEmitter;
      proc.on("error", (error: Error) => {
        if (!settledExit) {
          settledExit = true;
          resolve({ code: null, error });
        }
      });
      proc.on("close", (code: number | null) => {
        if (!settledExit) {
          settledExit = true;
          resolve({ code });
        }
      });
    });
    opts.signal.removeEventListener("abort", abort);
    if (killTimer) clearTimeout(killTimer);
    lines.close();
    if (opts.signal.aborted) return fail("canceled", "The turn was canceled.");
    if (breach) return fail("tools_not_locked", breach);
    if (exit.error) {
      const missing = (exit.error as NodeJS.ErrnoException).code === "ENOENT";
      return fail(
        missing ? "pi_missing" : "pi_failed",
        missing ? "The Pi CLI, earendil-works', is not installed on this computer." : exit.error.message,
        true,
      );
    }
    if (stored && attempt === 0 && (!sawHeader || lost)) {
      opts.sessions.delete(sessionKey);
      continue;
    }
    flush("", true);
    if (used.input || used.output) {
      opts.emit({
        type: "usage",
        input: used.input,
        output: used.output,
        source: "plan",
        ...(model ? { model } : {}),
        ...(used.cacheRead ? { cacheRead: used.cacheRead } : {}),
      });
    }
    if (settled && exit.code === 0 && turnError === null) {
      opts.emit({ type: "done", text: clean(answered), session: { id: input.sessionId } });
      return;
    }
    if (turnError !== null) {
      for (const event of piProblem(clean(turnError), {
        worked: worked || streamed,
        ...(opts.now ? { now: opts.now() } : {}),
      }))
        opts.emit(event);
      return;
    }
    const why =
      exit.code === 0
        ? settled
          ? "The Pi CLI ended without finishing the turn"
          : "The Pi CLI ended before it settled"
        : `The Pi CLI exited with code ${exit.code ?? "?"}${stderr.trim() ? `: ${stderr.trim().slice(-500)}` : ""}`;
    for (const event of piProblem(clean(why), {
      worked: worked || streamed,
      ...(opts.now ? { now: opts.now() } : {}),
    }))
      opts.emit(event);
    return;
  }
}

/** A tool result's text: its text blocks joined, a plain string kept, anything else JSON. */
function piToolText(result: Record<string, unknown>): string {
  const content = result.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c): c is Record<string, unknown> => isRecord(c) && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("");
  }
  try {
    return JSON.stringify(result);
  } catch {
    return "";
  }
}

/** What the runner's `brain.turn` handler hands the Pi branch. */
export interface PiBrainContext {
  folder: string;
  exec: boolean;
  runnerHome: string;
  secretsDir?: string;
  mcp?: { socketPath: string; command: string[] };
  sessions?: CodexThreads;
  bin?: string;
  grants?: string[];
  accounts?: AccountFolders;
  /** In a worker, a sign-in root keeps for all agents (protocol 58): the copy this turn gets (`AccountManager.grant`). */
  grant?: AccountGrant;
  spawn?: Spawn;
  platform?: NodeJS.Platform;
}

const sessionStores = new Map<string, CodexThreads>();

/** `brain.turn` with `kind: "pi"`: the turn's folder in the agent's own folder, its account and secrets, the turn. */
export async function handlePiBrainTurn(
  ctx: PiBrainContext,
  req: PiBrainTurnRequest,
  scope: { signal: AbortSignal; emit: (event: CodexBrainEvent) => void },
): Promise<void> {
  if (!ctx.exec) throw new RunnerError("not_allowed", "The Pi CLI is turned off on this computer");
  if (!req.agent) throw new RunnerError("bad_request", "A brain turn belongs to an agent");
  if (typeof req.runId !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.runId)) {
    throw new RunnerError("bad_request", "runId is invalid");
  }
  if (typeof req.session?.id !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.session.id)) {
    throw new RunnerError("bad_request", "session.id is invalid");
  }
  if (typeof req.mcp?.token !== "string" || !req.mcp.token)
    throw new RunnerError("bad_request", "mcp.token is required");
  // ADR 0041: the account's folder, or the computer user's own Pi configuration copied into the agent's own folder
  // (no login: their `~/.pi/agent` providers, `models.json` and `auth.json`, are what their own `pi` already uses).
  const accountId: unknown = req.account;
  const own = accountId === undefined || accountId === null || accountId === "";
  if (!own && !isAccountId(accountId)) throw new RunnerError("bad_request", "Invalid account id");
  let signIn: Awaited<ReturnType<typeof accountSignIn>> | null = null;
  if (!own) {
    try {
      signIn = await accountSignIn(ctx.accounts, "pi", accountId, ctx.grant);
    } catch (err) {
      scope.emit({
        type: "error",
        code: "pi_failed",
        message: `This computer couldn't hand the agent its Pi sign-in (${(err as Error).message}). Try again.`,
        retryable: true,
      });
      return;
    }
    if (signIn === "signed_out") {
      scope.emit({ type: "error", code: "not_logged_in", message: ACCOUNT_SIGNED_OUT, retryable: true });
      return;
    }
    if (signIn === "missing") {
      scope.emit({
        type: "error",
        code: "account_missing",
        message: ACCOUNT_MISSING_MESSAGE.pi,
        retryable: false,
      });
      return;
    }
  }
  try {
    // A `chat` turn starts in an empty folder of its own, whatever the request names.
    const chat = req.permissions?.mode === "chat";
    const folder = chat ? chatFolder(ctx.runnerHome, String(req.agent.id)) : ctx.folder;
    let cwd = folder;
    if (!chat && typeof req.cwd === "string" && req.cwd.trim() !== "") {
      const resolved = await resolveForAgent(folder, ctx.grants, req.cwd);
      if (!resolved.exists) throw new RunnerError("not_found", `The folder ${req.cwd} doesn't exist`);
      cwd = resolved.abs;
    }
    const secrets = chat ? null : await agentSecrets(ctx.secretsDir, req.agent);
    const file = piSessionsFile(ctx.runnerHome);
    const sessions = ctx.sessions ?? sessionStores.get(file) ?? new CodexThreads(file);
    sessionStores.set(file, sessions);
    await runPiTurn(
      {
        runId: req.runId,
        sessionId: req.session.id,
        cwd,
        ...(typeof req.model === "string" && req.model ? { model: req.model } : {}),
        ...(req.effort ? { effort: req.effort } : {}),
        system: typeof req.system === "string" ? req.system : "",
        prompt: typeof req.prompt === "string" ? req.prompt : "",
        mcp: { token: req.mcp.token },
        account: own
          ? { id: "own", home: path.join(ctx.runnerHome, "brain", "pi-own", String(req.agent.id)) }
          : { id: accountId as string, home: (signIn as { home: string }).home },
        ...(own ? { seedFrom: path.join(os.homedir(), ".pi", "agent") } : {}),
        profile: codexProfileOf(req),
        ...(chat ? { chat } : {}),
      },
      {
        sessions,
        emit: scope.emit,
        signal: scope.signal,
        runnerHome: ctx.runnerHome,
        ...(ctx.mcp ? { mcpCommand: ctx.mcp.command, socketPath: ctx.mcp.socketPath } : {}),
        env: { ...secrets?.env, ...turnZoneEnv(req.timeZone) },
        ...(secrets ? { redact: secrets.redact, redactHold: secrets.hold } : {}),
        ...(ctx.bin ? { bin: ctx.bin } : {}),
        ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
        ...(ctx.platform ? { platform: ctx.platform } : {}),
      },
    );
  } finally {
    signIn?.release?.();
  }
}
