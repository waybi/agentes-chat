import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentScope, BrainEffort } from "@agenteschat/adapters";
import type { CommandProfile } from "@agenteschat/adapters/command-policy";
import { freshPromptOf } from "@agenteschat/adapters/machine-protocol";
import { acquireAgySlot, withFileLockSync } from "./agy-lock";
import { LIMIT_TEXT } from "./brain";
import { type HeartbeatPhase, heartbeatNote } from "./brain-antigravity";
import type { CodexBrainEvent } from "./brain-codex";
import { RunnerError } from "./errors";
import { isExecutable, resolveCommand } from "./executors";
import {
  clearGeminiAppPointer,
  ensureGeminiAppBridge,
  ensureGeminiAppBridgeToken,
  fileStatOrNull,
  GEMINI_APP_BRIDGE_PORT,
  GEMINI_APP_CONNECTOR_NAME,
  type GeminiAppRunPointer,
  geminiAppBridgeTokenFile,
  writeGeminiAppPointer,
} from "./gemini-app-bridge";
import { resolveForAgent } from "./paths";
import { resetFromWords } from "./plan-usage";
import { SHARED_BIN_ENV } from "./shared-folder";

/**
 * The Gemini App brain's runner branch (ADR 0354, protocol 131): one agent turn is one geminidock worker run of the
 * Mac's `/Applications/Gemini.app` task mode.
 *
 * - Preflight: the driver (`geminidock`) reports Accessibility permission, the app's sign-in and version, the folder
 *   mount, an idle conversation slot and the `agenteschat` MCP connector. The router writes a pointer (0600) for the
 *   bridge, the brief (0600), then `geminidock worker submit` or, for the same session and folder, `worker followup`.
 * - Monitoring: `worker status --with-events --json` every 2 s; a 3 s heartbeat note; the run's result file is tailed
 *   every second into `text_delta`s (done token and a partial token held back). The turn ceiling maps to the driver's
 *   `--timeout` minutes (default 60 min).
 * - Terminal: `succeeded` / `partial` read the final result (done token stripped) into `done`; `timed_out` is
 *   `gemini_app_timeout`; a quota refusal becomes `limit` + `plan_limit` (and forgets the conversation, as a quota
 *   refusal sticks to a Gemini conversation); a lost conversation starts a fresh one once (`session_fresh`); other
 *   failures are `gemini_app_failed`. Cancel runs `worker cancel`.
 * - One turn per Mac: a cross-process slot lock queues turns; the pointer belongs to the active run only.
 *
 * No workbench account: the app thinks with the Mac's own signed-in Google account. Gemini App reports no token usage,
 * so no `usage` event is emitted and cost stays zero.
 */
export interface GeminiAppBrainTurnRequest {
  runId: string;
  kind: "gemini_app";
  timeZone?: string;
  session: { id: string; resume: boolean };
  cwd?: string;
  system: string;
  prompt: string;
  promptFresh?: string;
  mcp?: { token: string; url?: string; tools?: string };
  agent?: AgentScope;
  effort?: BrainEffort;
  permissions?: { mode?: "plan" | "work" | "chat"; branchPrefix?: string; asks?: "always" | "never" };
  keepAlive?: boolean;
  background?: boolean;
  maxTurnMs?: number;
}

/** Minimum Gemini.app version whose task mode exposes local MCP tools when the message @-mentions the connector. */
export const GEMINI_APP_MIN_APP_VERSION = "1.159.4";
/** Default turn ceiling (ms): one hour, also the driver's `--timeout` minutes. */
export const DEFAULT_GEMINI_APP_MAX_TURN_MS = 60 * 60_000;
export const DEFAULT_GEMINI_APP_POLL_MS = 2_000;
export const DEFAULT_GEMINI_APP_HEARTBEAT_MS = 3_000;
export const DEFAULT_GEMINI_APP_QUEUE_WAIT_MS = 10 * 60_000;
/** How long the runner waits for the app to come back after setup-connector restarted it. */
export const GEMINI_APP_CONNECTOR_READY_MS = 15_000;

/** Where **gemini_app** session → worker records live in the runner home. */
export const geminiAppChatsFile = (runnerHome: string) => path.join(runnerHome, "brain", "gemini-app-chats.json");
/** Cross-process slot directory: one active Gemini App turn per Mac. */
export const geminiAppSlotsDir = (runnerHome: string) => path.join(runnerHome, "brain", "gemini-app-slots");
export const geminiAppBriefsDir = (runnerHome: string) => path.join(runnerHome, "brain", "gemini-app-briefs");

export interface GeminiAppSessionRecord {
  workerId: string;
  convId: string;
  cwd: string;
  lastRunId: string;
  updatedAt: string;
}

/** Per-session worker records, written atomically under a file lock (a runner restart keeps resuming conversations). */
export class GeminiAppSessions {
  constructor(private readonly file: string) {}

  private readDisk(): Record<string, GeminiAppSessionRecord> {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out: Record<string, GeminiAppSessionRecord> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const v = value as Record<string, unknown>;
        if (typeof v.workerId !== "string" || typeof v.cwd !== "string") continue;
        out[key] = {
          workerId: v.workerId,
          convId: typeof v.convId === "string" ? v.convId : "",
          cwd: v.cwd,
          lastRunId: typeof v.lastRunId === "string" ? v.lastRunId : "",
          updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : "",
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeDisk(map: Record<string, GeminiAppSessionRecord>): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const text = JSON.stringify(map);
      const tmp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // best effort: the next turn starts a fresh conversation
    }
  }

  get(sessionId: string): GeminiAppSessionRecord | undefined {
    return withFileLockSync(`${this.file}.lock`, () => this.readDisk()[sessionId]);
  }

  set(sessionId: string, record: GeminiAppSessionRecord): void {
    withFileLockSync(`${this.file}.lock`, () => {
      const map = this.readDisk();
      delete map[sessionId];
      map[sessionId] = record;
      const keys = Object.keys(map);
      for (const key of keys.slice(0, Math.max(0, keys.length - 100))) delete map[key];
      this.writeDisk(map);
    });
  }

  delete(sessionId: string): void {
    withFileLockSync(`${this.file}.lock`, () => {
      const map = this.readDisk();
      if (!(sessionId in map)) return;
      delete map[sessionId];
      this.writeDisk(map);
    });
  }
}

/** `GEMINIDOCK_BIN` or `~/.local/bin/geminidock`, else the command on PATH. */
export function geminiDockCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const fromEnv = env.GEMINIDOCK_BIN?.trim();
  if (fromEnv) out.push(fromEnv);
  const local = path.join(homedir(), ".local", "bin", "geminidock");
  if (isExecutable(local)) out.push(local);
  out.push("geminidock");
  return [...new Set(out)];
}

export function geminiDockBinary(env: NodeJS.ProcessEnv = process.env): string {
  for (const candidate of geminiDockCandidates(env)) {
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (isExecutable(candidate)) return candidate;
    } else {
      const resolved = resolveCommand(candidate, env.PATH ?? "", env[SHARED_BIN_ENV]);
      if (resolved !== candidate || isExecutable(candidate)) return resolved;
    }
  }
  return "geminidock";
}

interface DockResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** One `geminidock` invocation, bounded by a timeout and the turn's abort signal. */
function runGeminiDock(
  bin: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<DockResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
      resolve({ status, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    };
    const abort = () => {
      try {
        child?.kill("SIGTERM");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
      // Do not wait for a driver that ignores SIGTERM: the caller gets the timeout at once.
      setTimeout(() => finish(null), 250).unref?.();
    }, opts.timeoutMs);
    timer.unref?.();
    try {
      child = spawn(bin, args, {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      finish(null);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-4 * 1024 * 1024);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-64 * 1024);
    });
    const events = child as unknown as EventEmitter;
    events.on("error", (err: Error) => {
      stderr = `${stderr}${err.message}`;
      finish(null);
    });
    events.on("close", (code: number | null) => finish(code));
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener("abort", abort, { once: true });
  });
}

/** The first JSON object in a CLI's output (drivers may print a log line before their JSON). */
export function parseDockJson(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const tryParse = (raw: string): Record<string, unknown> | null => {
    try {
      const value = JSON.parse(raw) as unknown;
      return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(trimmed);
  if (whole) return whole;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  return start >= 0 && end > start ? tryParse(trimmed.slice(start, end + 1)) : null;
}

const numeric = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v));

/** Parses `1.159.4.1815` / `1.159.4` into comparable parts. */
export function versionParts(version: string): number[] {
  return version
    .split(/[^\d]+/)
    .filter((p) => p.length > 0)
    .map((p) => Number.parseInt(p, 10))
    .filter((n) => Number.isFinite(n));
}

/** Whether `version` is at least `min` (missing pieces count as 0). */
export function versionAtLeast(version: string, min: string): boolean {
  const a = versionParts(version);
  const b = versionParts(min);
  if (a.length === 0) return true;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** The terminal states of a geminidock worker run (`worker_protocol.TERMINAL_STATUSES`). */
const TERMINAL_STATUSES = new Set(["succeeded", "partial", "failed", "cancelled", "timed_out"]);

/** Strips every done token (`<<GEMINIDOCK_DONE:r_…>>`) and trailing whitespace from a result. */
export function stripDoneToken(text: string, doneToken: string): string {
  let out = text;
  if (doneToken) out = out.split(doneToken).join("");
  out = out.replace(/<<GEMINIDOCK_DONE:[^>\n]*>>/g, "");
  return out.trim();
}

/** The brief handed to the model: the engine's context on a fresh conversation, the request, and the tool rules. */
export function buildGeminiAppBrief(input: {
  fresh: boolean;
  system: string;
  prompt: string;
  promptFresh?: string;
}): string {
  const request = input.fresh ? (input.promptFresh ?? input.prompt) : input.prompt;
  return [
    "# agentes.chat turn",
    "",
    "You are the brain of an agentes.chat agent, working in the project folder of this task.",
    "Workspace actions (run commands and code, read or write files, the browser, tables, issues, connected apps) go through the `@agenteschat` tools of this conversation: call `agenteschat_find_tools` to find a tool, `agenteschat_use_tool` to run it, and `agenteschat_result` to wait for a call that returned `status: running`. Do not hand tool work to subagents: they do not get these tools.",
    "Write only your final answer into the result file this task's instructions name (the last line is the completion marker given there). Do not put progress notes or tool output in it.",
    "",
    ...(input.fresh && input.system.trim() ? ["# Your context", "", input.system.trim(), ""] : []),
    "# The request",
    "",
    request,
    "",
  ].join("\n");
}

/** Streams the growing `result.md` into `text_delta`s, holding back a partial done token. */
class ResultTailer {
  private offset = 0;
  private carry = "";
  private stopped = false;
  private readonly token: string;

  constructor(
    private readonly file: () => string,
    doneToken: string,
    private readonly emit: (event: CodexBrainEvent) => void,
  ) {
    this.token = doneToken;
  }

  /** Reads newly appended bytes, emits complete text (done token removed). Returns true when the file grew. */
  poll(): boolean {
    if (this.stopped) return false;
    const file = this.file();
    if (!file) return false;
    const stat = fileStatOrNull(file);
    if (!stat) return false;
    if (stat.size < this.offset) {
      // The file was rewritten (shouldn't happen with the quality gate off): the final result is authoritative.
      this.stopped = true;
      return false;
    }
    if (stat.size === this.offset) return false;
    let chunk: string;
    try {
      const raw = readFileSync(file);
      chunk = raw.subarray(this.offset, stat.size).toString("utf8");
      this.offset = stat.size;
    } catch {
      return false;
    }
    this.carry += chunk;
    const tokenAt = this.token ? this.carry.indexOf(this.token) : -1;
    if (tokenAt >= 0) {
      this.carry = this.carry.slice(0, tokenAt);
      const text = this.carry;
      this.carry = "";
      this.stopped = true;
      if (text) this.emit({ type: "text_delta", text });
      return true;
    }
    // Hold back a suffix that may be the start of the done token.
    const hold = this.token ? Math.min(this.carry.length, this.token.length - 1) : 0;
    const safe = this.carry.slice(0, this.carry.length - hold);
    if (!safe) return true;
    // Also hold a trailing run that could still become a done token (a partial marker): keep from the last '<'.
    const lastOpen = safe.lastIndexOf("<<");
    let cut = safe.length;
    if (lastOpen >= 0 && this.token.startsWith(safe.slice(lastOpen))) cut = lastOpen;
    const text = safe.slice(0, cut);
    this.carry = this.carry.slice(cut);
    if (text) this.emit({ type: "text_delta", text });
    return true;
  }

  stop(): void {
    this.stopped = true;
  }
}

export interface GeminiAppTurnInput {
  runId: string;
  sessionId: string;
  cwd: string;
  system: string;
  prompt: string;
  promptFresh?: string;
  profile: CommandProfile;
  asks?: "always" | "never";
  branches?: string[];
  agentId: string;
  token: string;
  socketPath: string;
  mcpCommand: string[];
  maxTurnMs?: number;
}

export interface GeminiAppTurnOptions {
  runnerHome: string;
  emit: (event: CodexBrainEvent) => void;
  signal: AbortSignal;
  bin?: string;
  log?: (line: string) => void;
  now?: () => number;
  pollMs?: number;
  heartbeatMs?: number;
  queueWaitMs?: number;
  maxTurnMs?: number;
  /** Tests: replace the driver command entirely (args, timeout, env). */
  dock?: (
    args: string[],
    opts: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> },
  ) => Promise<DockResult>;
  sessions?: GeminiAppSessions;
  /** Tests: skip starting the local tool bridge (a real listener is not needed for a driver-only test). */
  bridge?: boolean;
}

/** Runs one Gemini App turn and emits its events; ends with exactly one `done` or `error`. Never throws. */
export async function runGeminiAppTurn(input: GeminiAppTurnInput, opts: GeminiAppTurnOptions): Promise<void> {
  const emit = opts.emit;
  const clock = opts.now ?? Date.now;
  const fail = (code: string, message: string, retryable?: boolean, extra?: Record<string, unknown>) =>
    emit({ type: "error", code, message, ...(retryable ? { retryable } : {}), ...extra });

  const bin = opts.bin ?? geminiDockBinary();
  const dock =
    opts.dock ??
    ((args: string[], o: { timeoutMs: number; signal?: AbortSignal }) =>
      runGeminiDock(bin, args, { ...o, cwd: undefined }));
  const call = (args: string[], timeoutMs: number, env?: Record<string, string>) =>
    dock(args, { timeoutMs, signal: opts.signal, ...(env ? { env } : {}) });

  // One turn per Mac: a cross-process slot (reused from the Antigravity lock: FIFO, stale reclaim, abort).
  let lease: Awaited<ReturnType<typeof acquireAgySlot>>;
  try {
    lease = await acquireAgySlot(geminiAppSlotsDir(opts.runnerHome), {
      slots: 1,
      waitMs: opts.queueWaitMs ?? DEFAULT_GEMINI_APP_QUEUE_WAIT_MS,
      runId: input.runId,
      signal: opts.signal,
    });
  } catch (err) {
    fail("gemini_app_failed", `Couldn't acquire the Gemini App turn slot: ${(err as Error).message}`, true);
    return;
  }
  if (!lease) {
    if (opts.signal.aborted) fail("canceled", "The turn was canceled.");
    else fail("gemini_app_busy", "Another Gemini App turn is still running on this Mac. Try again when it ends.", true);
    return;
  }

  const sessions = opts.sessions ?? new GeminiAppSessions(geminiAppChatsFile(opts.runnerHome));
  const maxTurnMs = Math.max(60_000, opts.maxTurnMs ?? input.maxTurnMs ?? DEFAULT_GEMINI_APP_MAX_TURN_MS);
  const timeoutMin = Math.max(1, Math.ceil(maxTurnMs / 60_000));
  const startedAt = clock();
  let pointerWritten = false;
  let tailer: ResultTailer | null = null;
  let runId = "";
  let firstEventMs: number | undefined;

  const pointer: GeminiAppRunPointer = {
    engineRunId: input.runId,
    agentId: input.agentId,
    token: input.token,
    socketPath: input.socketPath,
    mcpCommand: input.mcpCommand,
    runnerHome: opts.runnerHome,
    profile: input.profile === "plan" ? "plan" : "work",
    ...(input.asks ? { asks: input.asks } : {}),
    ...(input.branches?.length ? { branches: input.branches } : {}),
    cwd: input.cwd,
    createdAt: new Date(clock()).toISOString(),
    expiresAt: new Date(clock() + maxTurnMs + 10 * 60_000).toISOString(),
  };

  try {
    // The local tool bridge must be listening before the app may call it.
    let bridgeUrl = `http://127.0.0.1:${GEMINI_APP_BRIDGE_PORT}/mcp`;
    if (opts.bridge !== false) {
      try {
        const bridge = await ensureGeminiAppBridge({ runnerHome: opts.runnerHome, log: opts.log });
        bridgeUrl = bridge.url;
        ensureGeminiAppBridgeToken(opts.runnerHome);
      } catch (err) {
        fail(
          "gemini_app_not_ready",
          `The local workspace bridge couldn't listen on 127.0.0.1:${GEMINI_APP_BRIDGE_PORT}: ${(err as Error).message}`,
          true,
        );
        return;
      }
    }
    writeGeminiAppPointer(opts.runnerHome, pointer);
    pointerWritten = true;

    // ── Preflight ──────────────────────────────────────────────────────────────
    const tokenFile = geminiAppBridgeTokenFile(opts.runnerHome);
    const checkArgs = ["check", "--json", "--connector", GEMINI_APP_CONNECTOR_NAME, "--token-file", tokenFile];
    const pre = await call(checkArgs, 10_000);
    if (opts.signal.aborted) {
      fail("canceled", "The turn was canceled.");
      return;
    }
    const check = parseDockJson(pre.stdout);
    if (!check) {
      fail(
        "gemini_app_missing",
        "The Gemini App brain's local driver (geminidock) isn't installed or didn't answer. Install it on this Mac.",
        false,
      );
      return;
    }
    if (check.ok === false) {
      fail("gemini_app_not_ready", String(check.error ?? "Gemini App isn't ready on this Mac."), true);
      return;
    }
    if (check.axPermission === false) {
      fail(
        "gemini_app_not_ready",
        "Gemini App's Accessibility permission isn't granted to the local driver (System Settings › Privacy & Security › Accessibility).",
        false,
      );
      return;
    }
    if (check.signedIn === false) {
      fail(
        "gemini_app_not_ready",
        "Gemini App isn't signed in on this Mac. Sign in to the app, then try again.",
        false,
      );
      return;
    }
    if (typeof check.appVersion === "string" && check.appVersion.trim()) {
      if (!versionAtLeast(check.appVersion, GEMINI_APP_MIN_APP_VERSION)) {
        fail(
          "gemini_app_not_ready",
          `Gemini App ${check.appVersion} is older than ${GEMINI_APP_MIN_APP_VERSION}, the oldest version this brain supports. Update the app.`,
          false,
        );
        return;
      }
    }

    const mountResult = await call(["resolve-mount", "--dir", input.cwd, "--json"], 8000);
    const mount = parseDockJson(mountResult.stdout);
    const mode = mount?.folder_mode;
    if (!mount?.ok || (mode !== "exact" && mode !== "parent")) {
      fail(
        "gemini_app_unmounted",
        `The folder ${input.cwd} isn't connected to Gemini App. Connect it there (or its parent folder), then try again.`,
        false,
      );
      return;
    }

    const free = parseDockJson((await call(["pool-free", "--dir", input.cwd, "--json"], 8000)).stdout);
    if (!free || numeric(free.free_count) < 1) {
      await call(["ensure-pool", "--dir", input.cwd, "--min-idle", "1", "--max-create", "1", "--json"], 20_000);
      const again = parseDockJson((await call(["pool-free", "--dir", input.cwd, "--json"], 8000)).stdout);
      if (!again || numeric(again.free_count) < 1) {
        fail(
          "gemini_app_no_slot",
          "No idle Gemini App conversation is available for this folder. Close one in the app, or let the driver prepare a slot, then try again.",
          true,
        );
        return;
      }
    }

    if (check.connector !== "ready") {
      const setup = await call(
        [
          "setup-connector",
          GEMINI_APP_CONNECTOR_NAME,
          "--url",
          bridgeUrl,
          "--token-file",
          geminiAppBridgeTokenFile(opts.runnerHome),
          "--json",
        ],
        30_000,
      );
      const setupAnswer = parseDockJson(setup.stdout);
      if (!setupAnswer || setupAnswer.ok === false) {
        fail(
          "gemini_app_connector_restarting",
          `Couldn't install the workspace tool connector into Gemini App: ${String(setupAnswer?.error ?? setup.stderr.slice(-300) ?? "unknown error")}`,
          true,
        );
        return;
      }
      // setup-connector restarts Gemini.app when the config changed; wait for it to answer again.
      let ready = false;
      const readyUntil = clock() + GEMINI_APP_CONNECTOR_READY_MS;
      while (clock() < readyUntil && !opts.signal.aborted) {
        await sleep(500, undefined, { signal: opts.signal }).catch(() => undefined);
        const answer = parseDockJson(
          (await call(["check", "--json", "--connector", GEMINI_APP_CONNECTOR_NAME], 6000)).stdout,
        );
        if (answer?.ok !== false && answer?.connector === "ready") {
          ready = true;
          break;
        }
      }
      if (!ready) {
        fail(
          "gemini_app_connector_restarting",
          "Gemini App is restarting to load the workspace tool connector. Try again in a moment.",
          true,
        );
        return;
      }
    }

    // ── Brief ─────────────────────────────────────────────────────────────────
    const mapped = sessions.get(input.sessionId);
    const canFollow = Boolean(mapped && mapped.cwd === input.cwd && mapped.workerId && mapped.convId);
    const briefsDir = geminiAppBriefsDir(opts.runnerHome);
    mkdirSync(briefsDir, { recursive: true, mode: 0o700 });
    const writeBrief = (fresh: boolean): string => {
      const file = path.join(briefsDir, `${input.runId}-${fresh ? "fresh" : "resume"}.md`);
      writeFileSync(
        file,
        buildGeminiAppBrief({
          fresh,
          system: input.system,
          prompt: input.prompt,
          ...(input.promptFresh !== undefined ? { promptFresh: input.promptFresh } : {}),
        }),
        {
          mode: 0o600,
        },
      );
      return file;
    };

    interface SubmittedRun {
      run_id: string;
      worker_id: string;
      conv_id?: string;
      done_token?: string;
      result_path?: string;
      [k: string]: unknown;
    }
    let lastSubmitError = "";
    // One key per request: the same run id is retried as a new turn (after a server backoff), and a lost
    // conversation falls back to a fresh submit; either would collide on the driver's idempotency table with the
    // previous attempt's key and be refused as "a different request".
    const submitNonce = `${clock().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let submitSeq = 0;
    const submit = async (fresh: boolean): Promise<SubmittedRun | null> => {
      const brief = writeBrief(fresh);
      const common = [
        "--dir",
        input.cwd,
        "--brief",
        brief,
        "--timeout",
        String(timeoutMin),
        "--poll",
        "2",
        "--auto-approve",
        "strict",
        "--mention",
        GEMINI_APP_CONNECTOR_NAME,
        "--idempotency-key",
        `gemini-app-${input.runId}-${submitNonce}-${++submitSeq}${fresh ? "f" : "r"}`,
        "--json",
      ];
      const args =
        !fresh && mapped?.workerId
          ? ["worker", "followup", "--worker-id", mapped.workerId, ...common]
          : ["worker", "submit", ...common];
      // When the pool's hot slot can't be reached (right after the app restarts for a new connector), the driver's
      // own fallback opens a new conversation through the folder menu (`--allow-folder-menu` via the child's env).
      const result = await call(args, 20_000, { GEMINI_APP_RUN_ALLOW_FOLDER_MENU: "1" });
      const answer = parseDockJson(result.stdout);
      const run = answer?.run as SubmittedRun | undefined;
      if (answer?.ok === false || !run?.run_id) {
        lastSubmitError = String(answer?.error ?? result.stderr.slice(-500)).trim();
        if (opts.log) {
          opts.log(`gemini-app submit failed (${fresh ? "fresh" : "followup"}): ${lastSubmitError}`);
        }
        return null;
      }
      return run;
    };

    let run = await submit(!canFollow);
    if (!run && canFollow) {
      // A conversation the app lost (app restart, cleaned history): forget it and start a fresh one with the context.
      sessions.delete(input.sessionId);
      emit({ type: "session_fresh" });
      run = await submit(true);
    }
    if (!run) {
      if (opts.signal.aborted) {
        fail("canceled", "The turn was canceled.");
        return;
      }
      if (/mention_unavailable|mention/i.test(lastSubmitError)) {
        fail(
          "gemini_app_mention_failed",
          `Couldn't attach the agenteschat connector to the Gemini App message: ${lastSubmitError}`,
          false,
        );
        return;
      }
      fail(
        "gemini_app_failed",
        `The Gemini App driver didn't accept the turn (worker submit failed).${lastSubmitError ? ` ${lastSubmitError}` : ""}`,
        true,
      );
      return;
    }
    runId = run.run_id;
    // A run whose dispatch failed never reached a conversation: don't remember it as one to follow up.
    const convId = run.conv_id ?? mapped?.convId ?? "";
    if (convId) {
      sessions.set(input.sessionId, {
        workerId: run.worker_id,
        convId,
        cwd: input.cwd,
        lastRunId: runId,
        updatedAt: new Date(clock()).toISOString(),
      });
    }

    const doneToken = typeof run.done_token === "string" ? run.done_token : "";
    let resultPath = typeof run.result_path === "string" ? run.result_path : "";
    tailer = new ResultTailer(() => resultPath, doneToken, emit);

    // ── Poll / heartbeat / stream ─────────────────────────────────────────────
    const pollMs = opts.pollMs ?? DEFAULT_GEMINI_APP_POLL_MS;
    const heartbeatMs = opts.heartbeatMs ?? DEFAULT_GEMINI_APP_HEARTBEAT_MS;
    let lastBeat = startedAt;
    let lastGrowthAt = startedAt;
    let lastSize = 0;
    let terminal: Record<string, unknown> | null = null;
    let failures = 0;
    let cancelSent = false;
    const sendCancel = async () => {
      if (cancelSent || !runId) return;
      cancelSent = true;
      // The turn's signal is already aborted here: the cancel must still reach the driver.
      await dock(["worker", "cancel", "--run-id", runId, "--json"], { timeoutMs: 10_000 }).catch(() => undefined);
    };

    while (!terminal) {
      if (opts.signal.aborted) {
        await sendCancel();
        fail("canceled", "The turn was canceled.");
        return;
      }
      const statusResult = await call(["worker", "status", "--run-id", runId, "--with-events", "--json"], 12_000);
      const statusAnswer = parseDockJson(statusResult.stdout);
      const state = statusAnswer?.run as Record<string, unknown> | undefined;
      if (!state) {
        failures++;
        if (failures >= 5) {
          fail("gemini_app_failed", "The Gemini App driver stopped answering worker status.", true);
          return;
        }
      } else {
        failures = 0;
        if (typeof state.result_path === "string" && state.result_path) resultPath = state.result_path;
        if (resultPath) {
          const before = lastSize;
          tailer.poll();
          const stat = fileStatOrNull(resultPath);
          lastSize = stat?.size ?? lastSize;
          if (lastSize > before) lastGrowthAt = clock();
          if (firstEventMs === undefined && lastSize > 0) firstEventMs = clock() - startedAt;
        }
        const status = typeof state.status === "string" ? state.status : "";
        if (TERMINAL_STATUSES.has(status)) {
          terminal = state;
          break;
        }
        const nowMs = clock();
        if (nowMs - lastBeat >= heartbeatMs) {
          lastBeat = nowMs;
          const phase: HeartbeatPhase =
            state.substate === "awaiting_approval" || state.substate === "host_executing"
              ? "tool"
              : nowMs - lastGrowthAt < 8000
                ? "writing"
                : "thinking";
          emit({
            type: "note",
            text: heartbeatNote({ phase, elapsedMs: nowMs - startedAt, at: nowMs }),
          });
        }
        if (clock() - startedAt >= maxTurnMs) {
          await sendCancel();
          terminal = {
            status: "timed_out",
            error: `The turn reached its ${Math.round(maxTurnMs / 60_000)} minute ceiling.`,
          };
          break;
        }
      }
      try {
        await sleep(pollMs, undefined, { signal: opts.signal });
      } catch {
        // aborted: the next loop's first check cancels the run
      }
    }

    tailer.poll();
    tailer.stop();
    const status = typeof terminal.status === "string" ? terminal.status : "failed";
    const errText = `${String(terminal.error ?? "")} ${String(terminal.error_code ?? "")}`.trim();

    if (status === "succeeded" || status === "partial") {
      let text = typeof terminal.result_text === "string" ? terminal.result_text : "";
      if (!text && resultPath) {
        try {
          text = readFileSync(resultPath, "utf8");
        } catch {
          text = "";
        }
      }
      const answer = stripDoneToken(text, doneToken);
      if (!answer) {
        fail("gemini_app_empty_result", "Gemini App finished the turn without writing an answer.", true, {
          cause: "empty_answer",
        });
        return;
      }
      if (status === "partial") emit({ type: "note", text: "partial result" });
      emit({
        type: "done",
        text: answer,
        session: { id: input.sessionId },
        timings: { warm: false, ...(firstEventMs === undefined ? {} : { firstEventMs }) },
      });
      return;
    }

    if (status === "cancelled") {
      fail("canceled", "The turn was canceled.");
      return;
    }
    // A failed or timed-out turn may be the app showing its usage-limit notice: ask the driver what the window says.
    let quotaText = "";
    if (status === "failed" || status === "timed_out") {
      const probe = await call(["limit-check", "--json"], 8_000);
      const answer = parseDockJson(probe.stdout);
      if (answer?.limit === true)
        quotaText = String(answer.text ?? "")
          .slice(0, 500)
          .trim();
    }
    if (terminal.error_code === "plan_limit" || LIMIT_TEXT.test(errText) || quotaText) {
      const message = quotaText || String(terminal.error ?? errText ?? "Gemini App reached its usage limit.");
      const resetsAt = resetFromWords(message, clock());
      // A quota refusal sticks to the Gemini conversation: the next turn opens a fresh one.
      sessions.delete(input.sessionId);
      emit({ type: "limit", ...(resetsAt ? { resetsAt } : {}) });
      emit({
        type: "error",
        code: "plan_limit",
        message,
        retryable: true,
        cause: "quota",
        ...(firstEventMs !== undefined || lastSize > 0 ? { worked: true } : {}),
      });
      return;
    }
    if (status === "timed_out") {
      fail(
        "gemini_app_timeout",
        errText ||
          `The Gemini App turn reached its ${Math.round(maxTurnMs / 60_000)} minute time limit and was stopped.`,
        true,
      );
      return;
    }
    if (terminal.error_code === "needs_attention" || /confirmation card|awaiting_approval|需要确认/i.test(errText)) {
      fail(
        "gemini_app_blocked",
        errText || "Gemini App is waiting on a confirmation card. Open the app, confirm it, then try again.",
        true,
      );
      return;
    }
    fail(
      "gemini_app_failed",
      String(terminal.error ?? "").trim() ||
        `Gemini App ended the turn without an answer (${status}).${errText ? ` ${errText.slice(0, 500)}` : ""}`,
      true,
    );
  } catch (err) {
    fail("gemini_app_failed", `The Gemini App turn failed: ${(err as Error).message}`, true);
  } finally {
    tailer?.stop();
    if (pointerWritten) clearGeminiAppPointer(opts.runnerHome, input.runId);
    lease.release();
  }
}

/** What the runner's `brain.turn` handler hands the Gemini App branch. */
export interface GeminiAppBrainContext {
  folder: string;
  exec: boolean;
  runnerHome: string;
  secretsDir?: string;
  mcp?: { socketPath: string; command: string[] };
  grants?: string[];
  /** Reused, as other brains reuse their session store. */
  sessions?: GeminiAppSessions;
  bin?: string;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
  /** Tests: poll / heartbeat / queue / turn-ceiling overrides. */
  pollMs?: number;
  heartbeatMs?: number;
  queueWaitMs?: number;
  maxTurnMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}

/** `brain.turn` with `kind: "gemini_app"`: the turn's folder, the Mac's own Gemini app, and the driver run. */
export async function handleGeminiAppBrainTurn(
  ctx: GeminiAppBrainContext,
  req: GeminiAppBrainTurnRequest,
  scope: { signal: AbortSignal; emit: (event: CodexBrainEvent) => void },
): Promise<void> {
  if (!ctx.exec) throw new RunnerError("not_allowed", "The Gemini App brain is turned off on this computer");
  if (!req.agent) throw new RunnerError("bad_request", "A brain turn belongs to an agent");
  if (typeof req.runId !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.runId))
    throw new RunnerError("bad_request", "runId is invalid");
  if (typeof req.session?.id !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.session.id))
    throw new RunnerError("bad_request", "session.id is invalid");
  if (typeof req.mcp?.token !== "string" || !req.mcp.token)
    throw new RunnerError("bad_request", "mcp.token is required");
  if ((ctx.platform ?? process.platform) !== "darwin") {
    scope.emit({
      type: "error",
      code: "brain_system",
      message: "The Gemini App brain runs on macOS only.",
      retryable: false,
    });
    return;
  }
  // ADR 0354 §6: the app can't be locked to our tools alone, so chat (the team's right hand) and files never run here.
  const mode = req.permissions?.mode ?? "work";
  if (mode === "chat") {
    scope.emit({
      type: "error",
      code: "gemini_app_mode_unsupported",
      message: "The Gemini App brain can't run a locked-down (chat or files) turn: the app keeps tools of its own.",
      retryable: false,
    });
    return;
  }
  const profile: CommandProfile = mode === "plan" ? "plan" : "work";
  let cwd = ctx.folder;
  if (typeof req.cwd === "string" && req.cwd.trim() !== "") {
    const resolved = await resolveForAgent(ctx.folder, ctx.grants, req.cwd);
    if (!resolved.exists) throw new RunnerError("not_found", `The folder ${req.cwd} doesn't exist`);
    cwd = resolved.abs;
  }
  const branches =
    typeof req.permissions?.branchPrefix === "string" && req.permissions.branchPrefix
      ? [req.permissions.branchPrefix]
      : undefined;
  try {
    await runGeminiAppTurn(
      {
        runId: req.runId,
        sessionId: req.session.id,
        cwd,
        system: typeof req.system === "string" ? req.system : "",
        prompt: typeof req.prompt === "string" ? req.prompt : "",
        ...(freshPromptOf(req) !== undefined ? { promptFresh: freshPromptOf(req) } : {}),
        profile,
        ...(req.permissions?.asks ? { asks: req.permissions.asks } : {}),
        ...(branches ? { branches } : {}),
        agentId: String(req.agent.id),
        token: req.mcp.token,
        socketPath: ctx.mcp?.socketPath ?? "",
        mcpCommand: ctx.mcp?.command ?? [],
        ...(req.maxTurnMs !== undefined ? { maxTurnMs: req.maxTurnMs } : {}),
      },
      {
        runnerHome: ctx.runnerHome,
        emit: scope.emit,
        signal: scope.signal,
        ...(ctx.bin ? { bin: ctx.bin } : {}),
        ...(ctx.log ? { log: ctx.log } : {}),
        ...(ctx.now ? { now: ctx.now } : {}),
        ...(ctx.pollMs !== undefined ? { pollMs: ctx.pollMs } : {}),
        ...(ctx.heartbeatMs !== undefined ? { heartbeatMs: ctx.heartbeatMs } : {}),
        ...(ctx.queueWaitMs !== undefined ? { queueWaitMs: ctx.queueWaitMs } : {}),
        ...(ctx.maxTurnMs !== undefined ? { maxTurnMs: ctx.maxTurnMs } : {}),
        ...(ctx.sessions ? { sessions: ctx.sessions } : {}),
      },
    );
  } catch (err) {
    scope.emit({ type: "error", code: "gemini_app_failed", message: (err as Error).message, retryable: true });
  }
}
