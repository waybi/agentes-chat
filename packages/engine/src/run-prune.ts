import {
  and,
  asc,
  type Database,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  notInArray,
  or,
  type SQL,
  schema,
  sql,
} from "@agenteschat/db";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";

const { agentRunSteps, agentRuns, machineMcpCalls } = schema;

const DAY_MS = 86_400_000;
const STEP_CONTEXT_MIN_BYTES = 4096;
const MAX_LIGHTWEIGHT_VALUE_BYTES = 512;
const MAX_UNKNOWN_CONTEXT_VALUE_BYTES = 2048;
const MAX_CONTEXT_STRING_CHARS = 512;
const MAX_MCP_KEPT_TEXT_CHARS = 256;
const MAX_MCP_ERROR_MESSAGE_CHARS = 500;

export const DEFAULT_RUN_TRANSCRIPT_PRUNE_DAYS = 14;
export const DEFAULT_STEP_CONTEXT_PRUNE_DAYS = 30;
export const DEFAULT_MCP_CALL_PRUNE_DAYS = 7;
export const DEFAULT_RUN_PRUNE_BATCH_SIZE = 100;

export const LIGHT_VACUUM_TABLES = ["agent_runs", "agent_run_steps", "machine_mcp_calls"] as const;

const TERMINAL_RUN_STATUSES = ["done", "failed", "canceled"] as const;

export interface RunPruneResult {
  runs: number;
  steps: number;
  mcpCalls: number;
  savedBytes: number;
  estimatedSavedBytes: number;
  dryRun: boolean;
}

export interface RunPruneOptions {
  now?: Date;
  days?: number;
  stepDays?: number;
  mcpCallDays?: number;
  batchSize?: number;
  dryRun?: boolean;
}

export interface PgliteMaintenanceOptions {
  /** Must be explicitly true (embedded PGlite); external PostgreSQL always skips. */
  builtInDatabase?: boolean;
  env?: Record<string, string | undefined>;
  dryRun?: boolean;
}

export interface PgliteMaintenanceResult {
  ran: boolean;
  skippedReason?: "external_database" | "disabled" | "dry_run";
  tables: string[];
  statements: string[];
}

/** Lightweight transcript metadata kept for telemetry, diagnostics and history. */
const KEPT_TRANSCRIPT_KEYS = new Set([
  "promptKey",
  "hardPromptKey",
  "softPromptKey",
  "promptParts",
  "sessionParts",
  "toolGroups",
  "notPickedUp",
  "thinksWith",
  "notesAt",
  "foundHashes",
  "wikiPageVersions",
  "usage",
  "repo",
  "deniedRepo",
  "session",
  "sessionLost",
  "hop",
  "stretchId",
  "autoModel",
  "autoModelStandIn",
  "modelStandIn",
  "fallback",
  "postedUpTo",
  "postedCount",
  "overtaken",
  "steeredBy",
  "steeredRelayed",
  "answerOwed",
  "wrapUpNoted",
  "passed",
  "reported",
  "reacted",
  "mediaSent",
  "filesTextOnly",
  "followThroughVerdict",
  "continuation",
  "requestTriage",
  "catchUpTriage",
  "releasedAsks",
  "mootRequests",
  "requestMoot",
  "activeMs",
  "brainNotice",
  "usageGrant",
  "usageWait",
  "usagePause",
  "outage",
  "failedTries",
  "cliRetried",
  "roomWaitSince",
  "roomOrderSince",
  "standbyWaitSince",
  "roomPeople",
  "roomAsked",
  "roomAsk",
  "signInWait",
  "spill",
  "spillLookedAt",
  "spillRefused",
  "accountMove",
  "accountSwitch",
  "freshSession",
  "forceFreshSession",
  "standInRefused",
  "speedFallback",
  "catchUp",
  "takenOver",
  "readServerNotes",
  "readOutside",
  "systemChars",
  "originalMessageCount",
  "pruned",
  "prunedAt",
  "savedBytes",
]);

/** Raw conversation/text fields: never kept in a slimmed transcript. */
const RAW_TRANSCRIPT_KEYS = new Set([
  "system",
  "messages",
  "sessionLostHistory",
  "interruptedTurn",
  "turnPrompt",
  "continued",
  "pending",
  "cutReply",
  "lastPosted",
  "held",
  "heldWording",
  "request",
  "decided",
  "routineRecord",
]);

const SYSTEM_RAW_KEYS = new Set(["system", "systemPrompt", "systemText", "systemBlocks", "systemRaw", "rawSystem"]);

const MESSAGE_RAW_KEYS = new Set([
  "messages",
  "history",
  "historyItems",
  "historyRaw",
  "messagesRaw",
  "contextMessages",
  "conversationMessages",
]);

const CONTEXT_RAW_TEXT_KEYS = new Set([
  "prompt",
  "promptText",
  "promptRaw",
  "raw",
  "rawText",
  "contextText",
  "transcript",
  "text",
  "content",
  "body",
  "output",
  "result",
  "input",
  "response",
  "request",
  "blocks",
  "conversation",
]);

/** Fields perf-summary reads or that are aggregate/lightweight metadata: kept exactly. */
const PROTECTED_CONTEXT_KEYS = new Set([
  "systemChars",
  "historyMessages",
  "historyCount",
  "truncated",
  "wikiPages",
  "memoryItems",
  "memoryCount",
  "tools",
  "toolCount",
  "toolGroups",
  "source",
  "fallback",
  "model",
  "memoryArm",
  "heldBack",
  "passed",
  "continuation",
]);

function parseDays(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.trunc(value);
}

/** `DB_TRANSCRIPT_PRUNE_DAYS`: days after a run ended before its transcript is slimmed; `0` turns the prune off. */
export function runTranscriptPruneDays(env: Record<string, string | undefined> = process.env): number {
  return parseDays(env.DB_TRANSCRIPT_PRUNE_DAYS, DEFAULT_RUN_TRANSCRIPT_PRUNE_DAYS);
}

/** `DB_STEP_CONTEXT_PRUNE_DAYS`: days after a run ended before its large context steps are slimmed; `0` turns it off. */
export function stepContextPruneDays(env: Record<string, string | undefined> = process.env): number {
  return parseDays(env.DB_STEP_CONTEXT_PRUNE_DAYS, DEFAULT_STEP_CONTEXT_PRUNE_DAYS);
}

/** `DB_MCP_CALL_PRUNE_DAYS`: days before `machine_mcp_calls.result` large payloads are slimmed; `0` turns it off. */
export function mcpCallPruneDays(env: Record<string, string | undefined> = process.env): number {
  return parseDays(env.DB_MCP_CALL_PRUNE_DAYS, DEFAULT_MCP_CALL_PRUNE_DAYS);
}

/** `DB_LIGHT_VACUUM`: enables low-impact `VACUUM (ANALYZE)` on embedded single-node PGlite; `0`/`false`/`off` disables it. */
export function pgliteLightVacuumEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.DB_LIGHT_VACUUM;
  if (raw === undefined || raw.trim() === "") return true;
  const normalized = raw.trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(normalized);
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "");
}

function textLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => {
      if (typeof item === "string") return sum + item.length;
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        return sum + (item as { text: string }).text.length;
      }
      return sum + textLength(item);
    }, 0);
  }
  if (value && typeof value === "object") {
    const text = (value as { text?: unknown }).text;
    if (typeof text === "string") return text.length;
  }
  return 0;
}

/** Strips large raw strings and oversized unknown nested values from a context step. */
function sanitizeContextValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_CONTEXT_STRING_CHARS ? undefined : value;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeContextValue(item)).filter((item) => item !== undefined);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const slim = sanitizeContextValue(item);
    if (slim !== undefined) out[key] = slim;
  }
  return out;
}

function slimContextStepData(data: unknown, prunedAt: string): { data: Record<string, unknown>; changed: boolean } {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { data: { pruned: true, prunedAt }, changed: true };
  }
  const source = data as Record<string, unknown>;
  if (source.pruned === true) return { data: source, changed: false };

  let rawSystemChars: number | undefined;
  let rawMessageCount: number | undefined;
  for (const [key, value] of Object.entries(source)) {
    if (SYSTEM_RAW_KEYS.has(key)) {
      rawSystemChars = (rawSystemChars ?? 0) + textLength(value);
    } else if (MESSAGE_RAW_KEYS.has(key)) {
      if (Array.isArray(value)) rawMessageCount = (rawMessageCount ?? 0) + value.length;
      else if (typeof value === "string" && value.length > 0) rawMessageCount = (rawMessageCount ?? 0) + 1;
      else if (typeof value === "number") rawMessageCount = (rawMessageCount ?? 0) + value;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (SYSTEM_RAW_KEYS.has(key) || MESSAGE_RAW_KEYS.has(key) || CONTEXT_RAW_TEXT_KEYS.has(key)) continue;
    if (key === "pruned" || key === "prunedAt") continue;
    if (PROTECTED_CONTEXT_KEYS.has(key)) {
      out[key] = value;
      continue;
    }
    const slim = sanitizeContextValue(value);
    if (slim === undefined) continue;
    if (jsonBytes(slim) > MAX_UNKNOWN_CONTEXT_VALUE_BYTES) continue;
    out[key] = slim;
  }

  if (rawSystemChars !== undefined && typeof out.systemChars !== "number") out.systemChars = rawSystemChars;
  if (rawMessageCount !== undefined) {
    if (typeof out.historyMessages !== "number") {
      out.historyMessages = typeof out.historyCount === "number" ? out.historyCount : rawMessageCount;
    }
    if (typeof out.historyCount !== "number") out.historyCount = out.historyMessages;
  }
  out.pruned = true;
  out.prunedAt = prunedAt;
  return { data: out, changed: true };
}

/**
 * Slims a finished run's transcript: drops the full system prompt and conversation messages (the large text), keeps the
 * lightweight metadata that telemetry and diagnostics read, and marks it pruned. Idempotent: a null or already pruned
 * transcript comes back untouched.
 */
export function slimRunTranscript(
  transcript: unknown,
  prunedAt: string = new Date().toISOString(),
): { slimmed: Record<string, unknown> | null; savedBytes: number; changed: boolean } {
  if (transcript === null || transcript === undefined) return { slimmed: null, savedBytes: 0, changed: false };
  if (typeof transcript !== "object" || Array.isArray(transcript)) {
    return { slimmed: null, savedBytes: 0, changed: false };
  }
  const source = transcript as Record<string, unknown>;
  if (source.pruned === true) return { slimmed: null, savedBytes: 0, changed: false };

  const beforeBytes = jsonBytes(source);
  const slimmed: Record<string, unknown> = {};

  const system = source.system;
  if (system !== undefined) {
    slimmed.systemChars = textLength(system);
  } else if (typeof source.systemChars === "number") {
    slimmed.systemChars = source.systemChars;
  }
  const originalMessageCount = Array.isArray(source.messages)
    ? source.messages.length
    : typeof source.originalMessageCount === "number"
      ? source.originalMessageCount
      : 0;

  for (const [key, value] of Object.entries(source)) {
    if (key === "system" || key === "messages") continue;
    if (RAW_TRANSCRIPT_KEYS.has(key)) continue;
    if (value === undefined) continue;
    if (KEPT_TRANSCRIPT_KEYS.has(key)) {
      slimmed[key] = value;
      continue;
    }
    if (jsonBytes(value) <= MAX_LIGHTWEIGHT_VALUE_BYTES) slimmed[key] = value;
  }

  slimmed.pruned = true;
  slimmed.prunedAt = prunedAt;
  slimmed.originalMessageCount = originalMessageCount;

  // The saved count lives inside the slimmed transcript, so solve its fixed point for an exact byte difference.
  let savedBytes = 0;
  slimmed.savedBytes = savedBytes;
  for (let i = 0; i < 8; i += 1) {
    const next = Math.max(0, beforeBytes - jsonBytes(slimmed));
    if (next === savedBytes) break;
    savedBytes = next;
    slimmed.savedBytes = savedBytes;
  }

  return { slimmed, savedBytes, changed: true };
}

/** Lightweight audit fields kept when slimming a `machine_mcp_calls.result` JSONB payload. */
const KEPT_MCP_CALL_KEYS = new Set([
  "ok",
  "tool",
  "toolName",
  "name",
  "status",
  "durationMs",
  "pruned",
  "prunedAt",
  "savedBytes",
]);

/**
 * Slims a `machine_mcp_calls.result` payload: drops large `text`, `images` and `arguments` payloads while keeping
 * lightweight audit fields (`ok`, `error.code`, truncated `error.message`, tool/status/duration metadata if present).
 * Idempotent: returns `changed: false` if already pruned or non-object.
 */
export function slimMcpCallResult(
  result: unknown,
  prunedAt: string = new Date().toISOString(),
): { slimmed: Record<string, unknown> | null; savedBytes: number; changed: boolean } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { slimmed: null, savedBytes: 0, changed: false };
  }
  const source = result as Record<string, unknown>;
  if (source.pruned === true) return { slimmed: null, savedBytes: 0, changed: false };

  const beforeBytes = jsonBytes(source);
  const slimmed: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key === "text" || key === "images" || key === "arguments") continue;
    if (key === "error") {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const err = value as Record<string, unknown>;
        const keptErr: Record<string, unknown> = {};
        if (typeof err.code === "string") keptErr.code = err.code;
        if (typeof err.message === "string") keptErr.message = err.message.slice(0, MAX_MCP_ERROR_MESSAGE_CHARS);
        slimmed.error = keptErr;
      } else if (typeof value === "string") {
        slimmed.error = value.slice(0, MAX_MCP_ERROR_MESSAGE_CHARS);
      }
      continue;
    }
    if (KEPT_MCP_CALL_KEYS.has(key)) {
      slimmed[key] = value;
      continue;
    }
    if (jsonBytes(value) <= MAX_LIGHTWEIGHT_VALUE_BYTES) slimmed[key] = value;
  }

  if (typeof source.text === "string") {
    if (source.text.length <= MAX_MCP_KEPT_TEXT_CHARS) {
      slimmed.text = source.text;
    } else {
      slimmed.textChars = source.text.length;
    }
  }
  if (Array.isArray(source.images)) {
    slimmed.imageCount = source.images.length;
  }
  if (source.arguments !== undefined) {
    slimmed.argumentsChars =
      typeof source.arguments === "string" ? source.arguments.length : jsonBytes(source.arguments);
  }

  slimmed.pruned = true;
  slimmed.prunedAt = prunedAt;

  let savedBytes = 0;
  slimmed.savedBytes = savedBytes;
  for (let i = 0; i < 8; i += 1) {
    const next = Math.max(0, beforeBytes - jsonBytes(slimmed));
    if (next === savedBytes) break;
    savedBytes = next;
    slimmed.savedBytes = savedBytes;
  }

  return { slimmed, savedBytes, changed: true };
}

/**
 * Daily retention sweep (no rows deleted): old terminal runs lose the large text of their transcript, old context
 * steps lose oversized raw text, and old `machine_mcp_calls` rows lose large `result` payloads while keeping audit
 * metadata and primary keys intact. Active runs are never touched, and every update is idempotent and batched.
 */
export async function pruneOldRunTranscripts(db: Database, opts: RunPruneOptions = {}): Promise<RunPruneResult> {
  const now = opts.now ?? new Date();
  const days = opts.days ?? runTranscriptPruneDays();
  const stepDays = opts.stepDays ?? stepContextPruneDays();
  const mcpCallDays = opts.mcpCallDays ?? mcpCallPruneDays();
  const batchSize = Math.max(1, Math.trunc(opts.batchSize ?? DEFAULT_RUN_PRUNE_BATCH_SIZE));
  const dryRun = opts.dryRun === true;
  const prunedAt = now.toISOString();

  const result: RunPruneResult = {
    runs: 0,
    steps: 0,
    mcpCalls: 0,
    savedBytes: 0,
    estimatedSavedBytes: 0,
    dryRun,
  };

  // `DB_TRANSCRIPT_PRUNE_DAYS=0` disables transcript & context step pruning (existing contract).
  if (days > 0) {
    const terminal = and(
      inArray(agentRuns.status, [...TERMINAL_RUN_STATUSES]),
      notInArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
    );
    const transcriptCutoff = new Date(now.getTime() - days * DAY_MS);
    const dueRun = and(
      terminal,
      sql`coalesce(${agentRuns.finishedAt}, ${agentRuns.updatedAt}) < ${transcriptCutoff}`,
      isNotNull(agentRuns.transcript),
      sql`not (${agentRuns.transcript} ? 'pruned')`,
    );

    let lastRunId: string | null = null;
    while (true) {
      const rows = await db
        .select({ id: agentRuns.id, transcript: agentRuns.transcript })
        .from(agentRuns)
        .where(and(dueRun, lastRunId === null ? undefined : gt(agentRuns.id, lastRunId)))
        .orderBy(asc(agentRuns.id))
        .limit(batchSize);
      if (rows.length === 0) break;
      for (const row of rows) {
        const slim = slimRunTranscript(row.transcript, prunedAt);
        if (!slim.slimmed) continue;
        if (dryRun) {
          result.runs += 1;
          result.estimatedSavedBytes += slim.savedBytes;
          continue;
        }
        const updated = await db
          .update(agentRuns)
          .set({ transcript: slim.slimmed })
          .where(
            and(
              eq(agentRuns.id, row.id),
              inArray(agentRuns.status, [...TERMINAL_RUN_STATUSES]),
              notInArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
              sql`not (${agentRuns.transcript} ? 'pruned')`,
            ),
          )
          .returning({ id: agentRuns.id });
        if (updated.length > 0) {
          result.runs += 1;
          result.savedBytes += slim.savedBytes;
        }
      }
      lastRunId = rows[rows.length - 1]?.id ?? null;
      if (rows.length < batchSize) break;
    }

    if (stepDays > 0) {
      const stepCutoff = new Date(now.getTime() - stepDays * DAY_MS);
      const dueStep = and(
        eq(agentRunSteps.kind, "context"),
        sql`not (${agentRunSteps.data} ? 'pruned')`,
        sql`octet_length(${agentRunSteps.data}::text) > ${STEP_CONTEXT_MIN_BYTES}`,
        inArray(agentRuns.status, [...TERMINAL_RUN_STATUSES]),
        notInArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
        sql`coalesce(${agentRuns.finishedAt}, ${agentRuns.updatedAt}) < ${stepCutoff}`,
      );

      let lastStepId: string | null = null;
      while (true) {
        const rows = await db
          .select({ id: agentRunSteps.id, data: agentRunSteps.data })
          .from(agentRunSteps)
          .innerJoin(agentRuns, eq(agentRunSteps.runId, agentRuns.id))
          .where(and(dueStep, lastStepId === null ? undefined : gt(agentRunSteps.id, lastStepId)))
          .orderBy(asc(agentRunSteps.id))
          .limit(batchSize);
        if (rows.length === 0) break;
        for (const row of rows) {
          const beforeBytes = jsonBytes(row.data);
          const slim = slimContextStepData(row.data, prunedAt);
          if (!slim.changed) continue;
          const afterBytes = jsonBytes(slim.data);
          const saved = Math.max(0, beforeBytes - afterBytes);
          if (dryRun) {
            result.steps += 1;
            result.estimatedSavedBytes += saved;
            continue;
          }
          const updated = await db
            .update(agentRunSteps)
            .set({ data: slim.data })
            .where(and(eq(agentRunSteps.id, row.id), sql`not (${agentRunSteps.data} ? 'pruned')`))
            .returning({ id: agentRunSteps.id });
          if (updated.length > 0) {
            result.steps += 1;
            result.savedBytes += saved;
          }
        }
        lastStepId = rows[rows.length - 1]?.id ?? null;
        if (rows.length < batchSize) break;
      }
    }
  }

  if (mcpCallDays > 0) {
    const mcpCutoff = new Date(now.getTime() - mcpCallDays * DAY_MS);
    const dueMcp = and(lt(machineMcpCalls.createdAt, mcpCutoff), sql`not (${machineMcpCalls.result} ? 'pruned')`);

    let lastKey: { machineId: string; callId: string } | null = null;
    while (true) {
      const afterCursor: SQL | undefined = lastKey
        ? or(
            gt(machineMcpCalls.machineId, lastKey.machineId),
            and(eq(machineMcpCalls.machineId, lastKey.machineId), gt(machineMcpCalls.callId, lastKey.callId)),
          )
        : undefined;
      const rows: { machineId: string; callId: string; result: Record<string, unknown> | null }[] = await db
        .select({
          machineId: machineMcpCalls.machineId,
          callId: machineMcpCalls.callId,
          result: machineMcpCalls.result,
        })
        .from(machineMcpCalls)
        .where(and(dueMcp, afterCursor))
        .orderBy(asc(machineMcpCalls.machineId), asc(machineMcpCalls.callId))
        .limit(batchSize);
      if (rows.length === 0) break;
      for (const row of rows) {
        const slim = slimMcpCallResult(row.result, prunedAt);
        if (!slim.slimmed) continue;
        if (dryRun) {
          result.mcpCalls += 1;
          result.estimatedSavedBytes += slim.savedBytes;
          continue;
        }
        const updated = await db
          .update(machineMcpCalls)
          .set({ result: slim.slimmed })
          .where(
            and(
              eq(machineMcpCalls.machineId, row.machineId),
              eq(machineMcpCalls.callId, row.callId),
              sql`not (${machineMcpCalls.result} ? 'pruned')`,
            ),
          )
          .returning({ callId: machineMcpCalls.callId });
        if (updated.length > 0) {
          result.mcpCalls += 1;
          result.savedBytes += slim.savedBytes;
        }
      }
      const tail = rows[rows.length - 1];
      lastKey = tail ? { machineId: tail.machineId, callId: tail.callId } : null;
      if (rows.length < batchSize) break;
    }
  }

  return result;
}

/**
 * Low-impact periodic maintenance for embedded single-node PGlite (`VACUUM (ANALYZE)` on high-churn tables).
 * Safety guards:
 * - Never runs unless `builtInDatabase === true` (external PostgreSQL is untouched).
 * - Never uses `VACUUM FULL`.
 * - Never runs inside a transaction (`db.execute` directly).
 * - Can be disabled immediately via `DB_LIGHT_VACUUM=0`.
 */
export async function runPgliteLightMaintenance(
  db: { execute(query: SQL): Promise<unknown> },
  opts: PgliteMaintenanceOptions = {},
): Promise<PgliteMaintenanceResult> {
  if (opts.builtInDatabase !== true) {
    return { ran: false, skippedReason: "external_database", tables: [], statements: [] };
  }
  if (!pgliteLightVacuumEnabled(opts.env)) {
    return { ran: false, skippedReason: "disabled", tables: [], statements: [] };
  }
  const tables = [...LIGHT_VACUUM_TABLES];
  const statements = tables.map((table) => `VACUUM (ANALYZE) ${table}`);
  if (opts.dryRun) {
    return { ran: false, skippedReason: "dry_run", tables, statements };
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
  return { ran: true, tables, statements };
}
