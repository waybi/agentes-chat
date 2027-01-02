import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";

/**
 * The workspace tool bridge of the Gemini App brain (ADR 0354, protocol 131).
 *
 * Gemini App reads a local connector from `~/.gemini/config/mcp_config.json` at app start and cannot take a per-run
 * tool list (RegisterDevice refuses large tool sets; the connector list is cached at app start; a synchronous tool
 * wait of 60 s hit the app's CLIENT_TIMEOUT). So the connector, `agenteschat`, exposes three fixed meta tools forever:
 *
 * - `agenteschat_find_tools`: search the current run's tools (forwards to the workbench's own `find_tools` when the
 *   run lists it, else a local search of the run's presented tools);
 * - `agenteschat_use_tool`: call any tool of the run by exact name through `agentes-runner mcp --run <engineRunId>`,
 *   waiting at most 10 s; longer work (approval waits, slow commands) returns a `job_id`;
 * - `agenteschat_result`: poll a job for up to 10 s.
 *
 * The bridge listens on loopback only, with a bearer token in a 0600 file, and acts only while a turn has written its
 * pointer (`brain/gemini-app-current-run.json`, 0600). Without a pointer every call is refused, so other Gemini
 * conversations cannot reach workspace tools. Every call goes through the same runner MCP child and Tool Gateway as
 * every other brain: scopes, schema checks, approvals and audit are the gateway's own.
 */
export const GEMINI_APP_CONNECTOR_NAME = "agenteschat";
export const GEMINI_APP_BRIDGE_PORT = 18767;
export const GEMINI_APP_BRIDGE_HOST = "127.0.0.1";
export const GEMINI_APP_BRIDGE_VERSION = "1.0.0";
export const GEMINI_APP_BRIDGE_WAIT_MAX_SEC = 10;
export const GEMINI_APP_BRIDGE_WAIT_DEFAULT_SEC = 8;
export const GEMINI_APP_BRIDGE_RESULT_CHARS = 24_000;
export const GEMINI_APP_BRIDGE_BODY_MAX = 256 * 1024;
export const GEMINI_APP_BRIDGE_RATE_PER_MIN = 120;

/** What a running turn writes for the bridge: which run it is, how to reach the runner MCP child, and its profile. */
export interface GeminiAppRunPointer {
  engineRunId: string;
  agentId: string;
  token: string;
  socketPath: string;
  mcpCommand: string[];
  runnerHome: string;
  profile: "work" | "plan";
  asks?: "always" | "never";
  branches?: string[];
  cwd: string;
  createdAt: string;
  expiresAt: string;
}

export const geminiAppBridgeDir = (runnerHome: string) => path.join(runnerHome, "brain");
export const geminiAppPointerFile = (runnerHome: string) =>
  path.join(geminiAppBridgeDir(runnerHome), "gemini-app-current-run.json");
export const geminiAppBridgeTokenFile = (runnerHome: string) => path.join(runnerHome, "gemini-app-bridge.token");

/** Writes the pointer atomically with mode 0600. */
export function writeGeminiAppPointer(runnerHome: string, pointer: GeminiAppRunPointer): void {
  const file = geminiAppPointerFile(runnerHome);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(pointer), { mode: 0o600 });
  renameSync(tmp, file);
}

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Reads the pointer; null when absent, unreadable, invalid or expired. */
export function readGeminiAppPointer(runnerHome: string, now = Date.now()): GeminiAppRunPointer | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(geminiAppPointerFile(runnerHome), "utf8")) as unknown;
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (
    !isString(p.engineRunId) ||
    !isString(p.agentId) ||
    !isString(p.token) ||
    !isString(p.socketPath) ||
    !Array.isArray(p.mcpCommand) ||
    !p.mcpCommand.every(isString) ||
    !isString(p.runnerHome) ||
    !isString(p.cwd) ||
    (p.profile !== "work" && p.profile !== "plan")
  )
    return null;
  const expiresAt = typeof p.expiresAt === "string" ? Date.parse(p.expiresAt) : Number.NaN;
  if (Number.isFinite(expiresAt) && expiresAt <= now) return null;
  return {
    engineRunId: p.engineRunId,
    agentId: p.agentId,
    token: p.token,
    socketPath: p.socketPath,
    mcpCommand: p.mcpCommand,
    runnerHome: p.runnerHome,
    profile: p.profile,
    ...(p.asks === "always" || p.asks === "never" ? { asks: p.asks } : {}),
    ...(Array.isArray(p.branches) ? { branches: p.branches.filter(isString) } : {}),
    cwd: p.cwd,
    createdAt: isString(p.createdAt) ? p.createdAt : "",
    expiresAt: isString(p.expiresAt) ? p.expiresAt : "",
  };
}

/** Removes the pointer when it belongs to `engineRunId` (or always with no id). Compare-and-delete, never a take-over. */
export function clearGeminiAppPointer(runnerHome: string, engineRunId?: string): void {
  const file = geminiAppPointerFile(runnerHome);
  try {
    if (engineRunId) {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { engineRunId?: unknown };
      if (raw.engineRunId !== engineRunId) return;
    }
    rmSync(file, { force: true });
  } catch {
    // best effort: the file is gone, unreadable or never written
  }
}

/** The bridge's bearer token: 32 random bytes in hex, 0600, created on first use. */
export function ensureGeminiAppBridgeToken(runnerHome: string): string {
  const file = geminiAppBridgeTokenFile(runnerHome);
  try {
    const kept = readFileSync(file, "utf8").trim();
    if (kept.length >= 32) {
      chmodSync(file, 0o600);
      return kept;
    }
  } catch {
    // generate below
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex");
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [k: string]: unknown;
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

const textResult = (text: string, isError = false): ToolResult => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: "text", text }],
});

const capText = (text: string): string =>
  text.length <= GEMINI_APP_BRIDGE_RESULT_CHARS
    ? text
    : `${text.slice(0, GEMINI_APP_BRIDGE_RESULT_CHARS)}\n… (truncated to ${GEMINI_APP_BRIDGE_RESULT_CHARS} characters)`;

/** One `agentes-runner mcp --run <runId>` child, spoken to over newline-delimited JSON-RPC on stdio. */
class McpChild {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: RpcMessage) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private tools: McpToolDef[] | null = null;
  private initialized: Promise<void> | null = null;
  private closed = false;
  private stderr = "";

  constructor(
    private readonly command: string[],
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /** Whether the process is alive (not closed by us and not exited). */
  get alive(): boolean {
    return !this.closed && this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  start(): void {
    if (this.proc) return;
    const [bin, ...args] = this.command;
    const proc = spawn(bin as string, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
      windowsHide: true,
    });
    this.proc = proc;
    proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-2000);
    });
    const procEvents = proc as unknown as EventEmitter;
    procEvents.on("error", (err: Error) => this.fail(new Error(`couldn't start agentes-runner mcp: ${err.message}`)));
    procEvents.on("close", (code: number | null) =>
      this.fail(
        new Error(
          `agentes-runner mcp exited (${code ?? "?"})${this.stderr ? `: ${this.stderr.trim().slice(-300)}` : ""}`,
        ),
      ),
    );
    const lines = createInterface({
      input: proc.stdout as NonNullable<ChildProcess["stdout"]>,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    const lineEvents = lines as unknown as EventEmitter;
    lineEvents.on("line", (line: string) => {
      if (!line.trim()) return;
      let msg: RpcMessage;
      try {
        msg = JSON.parse(line) as RpcMessage;
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.id !== null) {
        const at = typeof msg.id === "number" ? msg.id : Number(msg.id);
        const waiting = Number.isFinite(at) ? this.pending.get(at) : undefined;
        if (!waiting) return;
        this.pending.delete(at);
        clearTimeout(waiting.timer);
        waiting.resolve(msg);
        return;
      }
      if (msg.method === "notifications/tools/list_changed") this.tools = null;
    });
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, w] of this.pending) {
      clearTimeout(w.timer);
      w.reject(error);
    }
    this.pending.clear();
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<RpcMessage> {
    if (!this.proc || this.closed) return Promise.reject(new Error("agentes-runner mcp isn't running"));
    const id = this.nextId++;
    return new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`agentes-runner mcp didn't answer ${method} in ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    try {
      this.proc?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    } catch {
      // the close handler reports the process as gone
    }
  }

  private async ensureInitialized(): Promise<void> {
    this.start();
    this.initialized ??= (async () => {
      const answer = await this.request(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "agenteschat-gemini-app", version: GEMINI_APP_BRIDGE_VERSION },
        },
        15_000,
      ).catch((err: Error) => {
        // A minimal server that doesn't know initialize is fine: its tools/list and tools/call still answer.
        if (!/method not found|-32601/i.test(err.message)) throw err;
      });
      if (answer?.error && !/method not found|-32601/i.test(answer.error.message ?? ""))
        throw new Error(answer.error.message ?? "agentes-runner mcp refused initialize");
      this.notify("notifications/initialized");
    })();
    return this.initialized;
  }

  async toolsList(): Promise<McpToolDef[]> {
    await this.ensureInitialized();
    if (this.tools) return this.tools;
    const answer = await this.request("tools/list", {}, 20_000);
    if (answer.error) throw new Error(answer.error.message ?? "tools/list failed");
    const result = answer.result as { tools?: unknown } | undefined;
    const list = Array.isArray(result?.tools) ? (result.tools as McpToolDef[]) : [];
    this.tools = list.filter((t) => typeof t?.name === "string");
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    await this.ensureInitialized();
    const answer = await this.request("tools/call", { name, arguments: args }, 24 * 60 * 60_000);
    if (answer.error) return textResult(answer.error.message ?? `Tool ${name} failed`, true);
    const result = answer.result as Partial<ToolResult> | undefined;
    const content = Array.isArray(result?.content) ? result.content : [];
    return { ...(result?.isError ? { isError: true } : {}), content };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, w] of this.pending) {
      clearTimeout(w.timer);
      w.reject(new Error("agentes-runner mcp closed"));
    }
    this.pending.clear();
    try {
      this.proc?.stdin?.end();
    } catch {
      // already gone
    }
    try {
      this.proc?.kill("SIGTERM");
    } catch {
      // already gone
    }
    this.proc = null;
  }
}

interface ToolJob {
  id: string;
  runId: string;
  name: string;
  startedAt: number;
  done: boolean;
  result?: ToolResult;
  error?: string;
  wake: (() => void) | null;
  promise: Promise<void>;
}

export interface GeminiAppBridgeOptions {
  runnerHome: string;
  port?: number;
  host?: string;
  log?: (line: string) => void;
  now?: () => number;
}

/**
 * The loopback MCP server. One bridge per runner process; `ensureGeminiAppBridge` starts it once and keeps it alive
 * for the life of the process (an app restarted later finds it at the same address).
 */
export class GeminiAppBridge {
  readonly runnerHome: string;
  readonly host: string;
  readonly port: number;
  /** The port the server actually bound (tests pass 0). */
  private boundPort = 0;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private server: Server | null = null;
  private token = "";
  private child: McpChild | null = null;
  private childRunId = "";
  private readonly jobs = new Map<string, ToolJob>();
  private readonly rate = new Map<string, number[]>();

  constructor(options: GeminiAppBridgeOptions) {
    this.runnerHome = options.runnerHome;
    this.host = options.host ?? GEMINI_APP_BRIDGE_HOST;
    this.port =
      options.port ??
      (process.env.AGENTES_GEMINI_APP_BRIDGE_PORT
        ? Number.parseInt(process.env.AGENTES_GEMINI_APP_BRIDGE_PORT, 10)
        : GEMINI_APP_BRIDGE_PORT);
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  get url(): string {
    const port = this.boundPort || this.port;
    return `http://${this.host === "127.0.0.1" ? "127.0.0.1" : this.host}:${port}/mcp`;
  }

  /** Starts listening; rejects when the address is taken or invalid. */
  async start(): Promise<void> {
    if (this.server) return;
    this.token = ensureGeminiAppBridgeToken(this.runnerHome);
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        this.log(`gemini-app bridge error: ${(err as Error).message}`);
        if (!res.headersSent) this.send(res, 500, { error: { code: "INTERNAL_ERROR", message: "Bridge error" } });
        else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        const address = server.address();
        this.boundPort = typeof address === "object" && address ? address.port : this.port;
        resolve();
      });
    });
    this.server = server;
    this.log(`gemini-app bridge listening on ${this.url}`);
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    this.server = null;
    this.dropChild();
  }

  private send(res: ServerResponse, status: number, value: unknown, extra?: Record<string, string>): void {
    const body = value === undefined ? "" : JSON.stringify(value);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": String(Buffer.byteLength(body)),
      ...extra,
    });
    res.end(body);
  }

  private hostAllowed(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? "").trim().toLowerCase();
    if (!host) return false;
    const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
    if (name !== "127.0.0.1" && name !== "localhost" && name !== "[::1]") return false;
    const origin = (req.headers.origin ?? "").trim();
    if (origin) {
      try {
        const u = new URL(origin);
        if (
          (u.protocol !== "http:" && u.protocol !== "https:") ||
          (u.hostname !== "127.0.0.1" && u.hostname !== "localhost" && u.hostname !== "::1")
        )
          return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private authed(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return false;
    const got = Buffer.from(header.slice(7).trim());
    const want = Buffer.from(this.token);
    return got.length === want.length && got.length > 0 && got.equals(want);
  }

  private limited(): boolean {
    const now = this.now();
    const at = (this.rate.get("all") ?? []).filter((t) => now - t < 60_000);
    if (at.length >= GEMINI_APP_BRIDGE_RATE_PER_MIN) return true;
    at.push(now);
    this.rate.set("all", at);
    return false;
  }

  private async readBody(req: IncomingMessage): Promise<string | null> {
    const declared = Number(req.headers["content-length"] ?? "");
    if (Number.isFinite(declared) && declared > GEMINI_APP_BRIDGE_BODY_MAX) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > GEMINI_APP_BRIDGE_BODY_MAX) return null;
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.hostAllowed(req)) {
      this.send(res, 403, { error: { code: "FORBIDDEN_ORIGIN", message: "Host or Origin isn't loopback" } });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${this.host}`);
    if (url.pathname === "/healthz" && req.method === "GET") {
      this.send(res, 200, { ok: true, name: "agenteschat-gemini-app", version: GEMINI_APP_BRIDGE_VERSION });
      return;
    }
    if (url.pathname !== "/mcp") {
      this.send(res, 404, { error: { code: "NOT_FOUND", message: "Unknown path" } });
      return;
    }
    if (req.method === "GET") {
      this.send(res, 405, undefined, { Allow: "POST" });
      return;
    }
    if (req.method !== "POST") {
      this.send(res, 405, undefined, { Allow: "POST" });
      return;
    }
    if (!this.authed(req)) {
      this.send(res, 401, { error: { code: "UNAUTHORIZED", message: "Missing or invalid bearer token" } });
      return;
    }
    if (this.limited()) {
      this.send(res, 429, { error: { code: "RATE_LIMITED", message: "Too many bridge requests" } });
      return;
    }
    const raw = await this.readBody(req);
    if (raw === null) {
      this.send(res, 413, { error: { code: "TOO_LARGE", message: "Request body too large" } });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      this.send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (Array.isArray(body)) {
      this.send(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "JSON-RPC batches are not supported" },
      });
      return;
    }
    if (typeof body !== "object" || body === null) {
      this.send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const msg = body as RpcMessage;
    const id = msg.id;
    // Notifications (id absent: notifications/initialized and the like) are acknowledged with 202 and no body.
    if (id === undefined || id === null) {
      res.writeHead(202, { "Content-Length": "0", "Cache-Control": "no-store" });
      res.end();
      return;
    }
    if (typeof msg.method !== "string" || !msg.method) {
      this.send(res, 200, { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: missing method" } });
      return;
    }
    const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};
    try {
      const result = await this.rpc(msg.method, params);
      this.send(res, 200, { jsonrpc: "2.0", id, result });
    } catch (err) {
      const code = (err as { rpcCode?: number }).rpcCode ?? -32603;
      this.send(res, 200, { jsonrpc: "2.0", id, error: { code, message: (err as Error).message.slice(0, 500) } });
    }
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> | unknown {
    if (method === "initialize") {
      const requested = params.protocolVersion;
      const supported = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
      return {
        protocolVersion: typeof requested === "string" && supported.includes(requested) ? requested : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "agenteschat-gemini-app", version: GEMINI_APP_BRIDGE_VERSION },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: GEMINI_APP_BRIDGE_TOOLS };
    if (method === "tools/call") return this.toolsCall(params);
    return Promise.reject(Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 }));
  }

  private async toolsCall(params: Record<string, unknown>): Promise<ToolResult> {
    const name = params.name;
    const args = params.arguments;
    if (typeof name !== "string" || !name) throw Object.assign(new Error("Missing tool name"), { rpcCode: -32602 });
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args)))
      throw Object.assign(new Error("arguments must be an object"), { rpcCode: -32602 });
    const input = (args ?? {}) as Record<string, unknown>;
    if (name === "agenteschat_find_tools") return this.findTools(input);
    if (name === "agenteschat_use_tool") return this.useTool(input);
    if (name === "agenteschat_result") return this.resultTool(input);
    return textResult(
      `Unknown tool "${name}". Use agenteschat_find_tools, agenteschat_use_tool or agenteschat_result.`,
      true,
    );
  }

  /** The pointer of the active turn, syncing the child and job table when the run changes. */
  private pointer(): GeminiAppRunPointer | null {
    const pointer = readGeminiAppPointer(this.runnerHome, this.now());
    if (!pointer) {
      if (this.childRunId) this.dropChild();
      return null;
    }
    if (pointer.engineRunId !== this.childRunId) {
      this.dropChild();
      this.childRunId = pointer.engineRunId;
    }
    return pointer;
  }

  private dropChild(): void {
    this.child?.close();
    this.child = null;
    this.childRunId = "";
    this.jobs.clear();
  }

  private childFor(pointer: GeminiAppRunPointer): McpChild {
    if (this.child?.alive && this.childRunId === pointer.engineRunId) return this.child;
    this.child?.close();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AGENTES_MCP_TOKEN: pointer.token,
      AGENTES_MCP_SOCKET: pointer.socketPath,
      AGENTES_RUNNER_HOME: pointer.runnerHome,
      ...(pointer.profile === "plan" ? { AGENTES_MCP_PROFILE: "plan" } : {}),
      ...(pointer.asks ? { AGENTES_MCP_ASKS: pointer.asks } : {}),
      ...(pointer.branches?.length ? { AGENTES_MCP_BRANCHES: pointer.branches.join(",") } : {}),
    };
    const child = new McpChild([...pointer.mcpCommand, "mcp", "--run", pointer.engineRunId], env);
    child.start();
    this.child = child;
    this.childRunId = pointer.engineRunId;
    this.jobs.clear();
    return child;
  }

  private noTurn(): ToolResult {
    return textResult(
      "No agenteschat turn is active on this computer. Workspace tools only work while an agentes.chat agent is mid-turn with the Gemini App brain.",
      true,
    );
  }

  private wait(input: unknown): number {
    const n = typeof input === "number" && Number.isFinite(input) ? input : GEMINI_APP_BRIDGE_WAIT_DEFAULT_SEC;
    return Math.max(0, Math.min(GEMINI_APP_BRIDGE_WAIT_MAX_SEC, n));
  }

  private async findTools(input: Record<string, unknown>): Promise<ToolResult> {
    const pointer = this.pointer();
    if (!pointer) return this.noTurn();
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query)
      return textResult('Give a query: what you need to do (for example "run a command" or "create an issue").', true);
    const limitRaw = typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.floor(input.limit) : 8;
    const limit = Math.max(1, Math.min(20, limitRaw));
    const child = this.childFor(pointer);
    let list: McpToolDef[];
    try {
      list = await child.toolsList();
    } catch (err) {
      return textResult(`Couldn't list the run's tools: ${(err as Error).message}`, true);
    }
    const serverFind = list.find((t) => t.name === "find_tools" || t.name.endsWith("_find_tools"));
    if (serverFind) {
      try {
        const answer = await child.callTool(serverFind.name, { query });
        return { ...answer, content: answer.content.map((c) => ({ ...c, text: capText(c.text) })) };
      } catch {
        // fall through to the local search of the presented list
      }
    }
    const words = query
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((w) => w.length > 1);
    const scored = list
      .map((tool) => {
        const name = tool.name.toLowerCase();
        const desc = (tool.description ?? "").toLowerCase();
        const schema = JSON.stringify(tool.inputSchema ?? {}).toLowerCase();
        let score = 0;
        for (const w of words) {
          if (!w) continue;
          if (name.includes(w)) score += 5;
          if (desc.includes(w)) score += 2;
          if (schema.includes(w)) score += 1;
        }
        return { tool, score };
      })
      .filter((x) => words.length === 0 || x.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, limit);
    if (scored.length === 0) return textResult(`No tools matched "${query}". Try another query.`);
    const lines = scored.map(({ tool }) => {
      const schema = JSON.stringify(tool.inputSchema ?? {}).slice(0, 1500);
      return `- ${tool.name}: ${(tool.description ?? "").slice(0, 300)}\n  input: ${schema}`;
    });
    return textResult(
      capText(`${lines.join("\n")}\n\nRun one with agenteschat_use_tool({tool: "<exact name>", arguments: {…}}).`),
    );
  }

  private async useTool(input: Record<string, unknown>): Promise<ToolResult> {
    const pointer = this.pointer();
    if (!pointer) return this.noTurn();
    const tool = typeof input.tool === "string" ? input.tool.trim() : "";
    if (!tool)
      return textResult('Give the tool\'s exact name in "tool". Use agenteschat_find_tools to find one.', true);
    const args = input.arguments;
    if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args)))
      return textResult('"arguments" must be an object (use {} when the tool takes none).', true);
    const waitSec = this.wait(input.wait_seconds);
    const child = this.childFor(pointer);
    const job = this.startJob(child, pointer.engineRunId, tool, (args ?? {}) as Record<string, unknown>);
    return this.waitJobText(job, waitSec, false);
  }

  private async resultTool(input: Record<string, unknown>): Promise<ToolResult> {
    const pointer = this.pointer();
    if (!pointer) return this.noTurn();
    const id = typeof input.job_id === "string" ? input.job_id.trim() : "";
    if (!id) return textResult("Give the job_id that agenteschat_use_tool returned.", true);
    const job = this.jobs.get(id);
    if (!job) {
      return textResult(
        `No job "${id}" in this turn (it may have finished long ago, or the turn restarted). Use agenteschat_find_tools and call the tool again, starting with read-only tools.`,
        true,
      );
    }
    return this.waitJobText(job, this.wait(input.wait_seconds), true);
  }

  private startJob(child: McpChild, runId: string, name: string, args: Record<string, unknown>): ToolJob {
    const id = `job_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const job: ToolJob = {
      id,
      runId,
      name,
      startedAt: this.now(),
      done: false,
      wake: null,
      promise: Promise.resolve(),
    };
    job.promise = child
      .callTool(name, args)
      .then((result) => {
        job.result = result;
      })
      .catch((err: unknown) => {
        job.error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        job.done = true;
        job.wake?.();
      });
    this.jobs.set(id, job);
    // Keep the table bounded; old completed jobs leave after 10 minutes.
    if (this.jobs.size > 200) {
      for (const [key, old] of this.jobs) {
        if (this.jobs.size <= 200) break;
        if (old.done) this.jobs.delete(key);
      }
    }
    const timer = setTimeout(() => {
      if (job.done) this.jobs.delete(id);
    }, 10 * 60_000);
    timer.unref?.();
    return job;
  }

  private async waitJobText(job: ToolJob, waitSec: number, asStatus: boolean): Promise<ToolResult> {
    if (!job.done && waitSec > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          job.wake = null;
          resolve();
        }, waitSec * 1000);
        timer.unref?.();
        const finish = () => {
          clearTimeout(timer);
          job.wake = null;
          resolve();
        };
        job.wake = finish;
        void job.promise.then(() => {
          if (job.wake === finish) finish();
        });
      });
    }
    const running = () => {
      const elapsed = Math.max(0, Math.round((this.now() - job.startedAt) / 1000));
      return textResult(
        JSON.stringify({
          status: "running",
          job_id: job.id,
          tool: job.name,
          elapsed_seconds: elapsed,
          note: `Still running (a person's approval or a slow command may hold it). Call agenteschat_result({job_id: "${job.id}", wait_seconds: 8}) until it says completed.`,
        }),
      );
    };
    if (!job.done) return running();
    const failed = job.error
      ? `Tool ${job.name} failed before the gateway answered: ${job.error}`
      : job.result
        ? job.result.content
            .filter((c) => c.type === "text")
            .map((c) => (c as { text: string }).text)
            .join("\n")
        : "The tool returned no result.";
    const isError = Boolean(job.error) || Boolean(job.result?.isError) || !job.result;
    const content = capText(failed);
    if (asStatus) {
      return textResult(
        capText(
          JSON.stringify({
            status: "completed",
            tool: job.name,
            job_id: job.id,
            ...(isError ? { is_error: true } : {}),
            content,
          }),
        ),
        isError,
      );
    }
    if (isError) return textResult(content, true);
    return job.result
      ? { content: job.result.content.map((c) => (c.type === "text" ? { ...c, text: capText(c.text) } : c)) }
      : textResult(content, true);
  }
}

/** The bridge's fixed tool surface: the connector's `tools/list` never changes (safe to cache at app start). */
export const GEMINI_APP_BRIDGE_TOOLS = [
  {
    name: "agenteschat_find_tools",
    description:
      "Find the workspace tools of the agentes.chat turn running now (run commands and code, read and write files, the browser, tables, issues, connected apps). Returns exact tool names and their input. Then call agenteschat_use_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'What you need to do, in a few words (for example "run a command" or "create an issue").',
        },
        limit: { type: "number", description: "At most how many tools to return (1-20, default 8)." },
      },
      required: ["query"],
    },
  },
  {
    name: "agenteschat_use_tool",
    description:
      'Run one workspace tool by its exact name, with its input in arguments. Returns the result, or a JSON {status:"running", job_id} when it takes longer than wait_seconds (a person\'s approval, a slow command); then call agenteschat_result with that job_id.',
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "The tool's exact name, as agenteschat_find_tools gave it." },
        arguments: { type: "object", description: "The tool's input, as its schema says ({} when it takes none)." },
        wait_seconds: { type: "number", description: "How long to wait before returning running (0-10, default 8)." },
      },
      required: ["tool", "arguments"],
    },
  },
  {
    name: "agenteschat_result",
    description:
      "Wait for a workspace tool call that returned status running. Returns status running again, or completed with the tool's result, or failed with the error. Wait at most 10 seconds per call.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "The job_id from agenteschat_use_tool or agenteschat_result." },
        wait_seconds: { type: "number", description: "How long to wait for the result (0-10, default 8)." },
      },
      required: ["job_id"],
    },
  },
] as const;

/** One bridge per runner home in this process: a later turn reuses it; a stopped bridge starts again. */
const bridgeByHome = new Map<string, Promise<GeminiAppBridge>>();

export function ensureGeminiAppBridge(options: GeminiAppBridgeOptions): Promise<GeminiAppBridge> {
  const key = options.runnerHome;
  const existing = bridgeByHome.get(key);
  if (existing) return existing;
  const bridge = new GeminiAppBridge(options);
  const promise = bridge.start().then(() => bridge);
  bridgeByHome.set(key, promise);
  promise.catch(() => bridgeByHome.delete(key));
  return promise;
}

/** Tests: forget the process-wide bridge map (the servers themselves are closed by their owners). */
export function resetGeminiAppBridgesForTests(): void {
  bridgeByHome.clear();
}

/** `stat` of a file without throwing: size and mtime (ms), null when missing. */
export function fileStatOrNull(file: string): { size: number; mtimeMs: number } | null {
  try {
    const s = statSync(file);
    return { size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}
