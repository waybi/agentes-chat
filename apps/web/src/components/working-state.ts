import type { LiveRun, LiveWork } from "@agenteschat/client";

/**
 * Pure three-phase mapping for an agent's live work: queued in a computer's line, working (with just the latest two
 * heartbeat steps), or interrupted by a timeout/limit/circuit breaker with a readable reason and one clear action.
 * Components in WorkingLine.tsx render these states; keeping the mapping pure makes it inexpensive to test.
 */

export const WORKING_STEP_LIMIT = 2;

export type InterruptionCode = "turn_timeout" | "turn_silence" | "plan_limit" | "stretch.limit" | "tool.loop_guard";

export type InterruptionAction = "continue" | "retry";

export type InterruptionReasonKey =
  | "workingState.interrupted.turn_timeout"
  | "workingState.interrupted.turn_silence"
  | "workingState.interrupted.plan_limit"
  | "workingState.interrupted.stretch_limit"
  | "workingState.interrupted.tool_loop_guard";

export type InterruptionActionKey = "run.continueRun" | "common.retry";

export interface InterruptedState {
  phase: "interrupted";
  code: InterruptionCode;
  /** i18n key of the explicit reason, never a generic failure. */
  reasonKey: InterruptionReasonKey;
  action: InterruptionAction;
  /** i18n key of the one-click action. */
  actionKey: InterruptionActionKey;
}

export type InterruptionSource =
  | string
  | null
  | undefined
  | {
      code?: string | null;
      reason?: string | null;
      errorCode?: string | null;
      error?: string | null;
    };

const INTERRUPTIONS: Record<
  InterruptionCode,
  { reasonKey: InterruptionReasonKey; action: InterruptionAction; actionKey: InterruptionActionKey }
> = {
  turn_timeout: {
    reasonKey: "workingState.interrupted.turn_timeout",
    action: "continue",
    actionKey: "run.continueRun",
  },
  turn_silence: {
    reasonKey: "workingState.interrupted.turn_silence",
    action: "continue",
    actionKey: "run.continueRun",
  },
  plan_limit: {
    reasonKey: "workingState.interrupted.plan_limit",
    action: "continue",
    actionKey: "run.continueRun",
  },
  "stretch.limit": {
    reasonKey: "workingState.interrupted.stretch_limit",
    action: "continue",
    actionKey: "run.continueRun",
  },
  "tool.loop_guard": {
    reasonKey: "workingState.interrupted.tool_loop_guard",
    action: "retry",
    actionKey: "common.retry",
  },
};

const sourceCode = (input: InterruptionSource): string | null => {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return null;
  for (const candidate of [input.code, input.reason, input.errorCode, input.error]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return null;
};

/** Normalize the server's aliases (`run.turn_timeout`, `stretch_limit`, `loop_guard`…) to one of the five codes. */
export function normalizeInterruptionCode(input: InterruptionSource): InterruptionCode | null {
  const raw = sourceCode(input);
  if (!raw) return null;
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/^run\./, "")
    .replace(/^error\./, "");
  if (key === "turn_timeout") return "turn_timeout";
  if (key === "turn_silence") return "turn_silence";
  if (key === "plan_limit") return "plan_limit";
  if (/^stretch[._-]limit$/.test(key)) return "stretch.limit";
  if (/^(?:tool[._-])?loop[._-]guard$/.test(key)) return "tool.loop_guard";
  return null;
}

/** Map one of the timeout/limit/circuit-breaker codes to its explicit reason and one-click action. */
export function interruptedStateOf(input: InterruptionSource): InterruptedState | null {
  const code = normalizeInterruptionCode(input);
  if (!code) return null;
  return { phase: "interrupted", code, ...INTERRUPTIONS[code] };
}

/** Alias of `interruptedStateOf`. */
export const interruptionOf = interruptedStateOf;

export interface QueueWaitSource {
  runId?: string | null;
  agentId?: string | null;
  /** 1 = next in line. */
  position?: number | null;
  /** ISO start estimate from `estimateQueue` (null when there is no honest basis). */
  estimatedStartAt?: string | null;
  after?: readonly string[] | null;
  canStop?: boolean;
}

export interface QueuedState {
  phase: "queued";
  runId: string | null;
  agentId: string | null;
  /** 1 = next in line; null when the line hasn't loaded this run yet. */
  position: number | null;
  /** Whole minutes until the estimate, at least 1; null with no estimate. */
  etaMinutes: number | null;
  estimatedStartAt: string | null;
  after: string[];
  canCancel: boolean;
}

/** Whole minutes until `iso`, at least 1; null when missing/unparseable. Matches the queue's "~N min" wording. */
export function etaMinutesOf(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return Math.max(1, Math.round((at - now) / 60_000));
}

export interface QueueStateOptions {
  runId?: string | null;
  agentId?: string | null;
  canCancel?: boolean;
}

/** Phase 1: turn a queue waiting row into its rendered place, estimate and cancel eligibility. */
export function queueStateOf(
  wait: QueueWaitSource | null | undefined,
  now: number,
  opts: QueueStateOptions = {},
): QueuedState | null {
  if (!wait && opts.runId == null && opts.agentId == null && opts.canCancel === undefined) return null;
  const position =
    wait && typeof wait.position === "number" && Number.isFinite(wait.position) && wait.position > 0
      ? Math.floor(wait.position)
      : null;
  const estimatedStartAt = typeof wait?.estimatedStartAt === "string" ? wait.estimatedStartAt : null;
  return {
    phase: "queued",
    runId: wait?.runId ?? opts.runId ?? null,
    agentId: wait?.agentId ?? opts.agentId ?? null,
    position,
    etaMinutes: etaMinutesOf(estimatedStartAt, now),
    estimatedStartAt,
    after: [...(wait?.after ?? [])],
    canCancel: opts.canCancel ?? (wait ? wait.canStop !== false : false),
  };
}

/** Find the waiting row for `{ runId, agentId }` in a computer's line and map it (null when not in line). */
type QueueRows = { waiting?: readonly QueueWaitSource[] | null };

export function queuedStateFromQueue(
  queue: QueueRows | null | undefined,
  target: { runId?: string | null; agentId?: string | null },
  now: number,
  opts: Omit<QueueStateOptions, "runId" | "agentId" | "canCancel"> & { canCancel?: boolean } = {},
): QueuedState | null {
  const rows = queue?.waiting ?? [];
  const row =
    (target.runId ? rows.find((w) => w.runId === target.runId) : undefined) ??
    (target.agentId ? rows.find((w) => w.agentId === target.agentId) : undefined);
  if (!row) return null;
  return queueStateOf(row, now, {
    runId: row.runId,
    agentId: row.agentId,
    canCancel: opts.canCancel ?? row.canStop !== false,
  });
}

export type WorkingStepStatus = "running" | "done" | "failed";

export interface WorkingStep {
  id: string;
  tool: string;
  /** Where the step runs: a bridge/own tool call or code execution. */
  phase: "tool" | "code";
  status: WorkingStepStatus;
  detail: string | null;
}

export interface WorkingState {
  phase: "working";
  runId: string;
  agentId: string;
  elapsedMs: number;
  elapsedSeconds: number;
  /** At most the latest `WORKING_STEP_LIMIT` (2) calls, oldest first. */
  steps: WorkingStep[];
}

type LiveRunSource = Pick<LiveRun, "runId" | "agentId" | "status" | "startedAt" | "workingSince"> &
  Partial<Pick<LiveRun, "work" | "tool" | "step" | "toolDetail">>;

type WorkSource =
  | readonly LiveWork[]
  | Partial<Pick<LiveRun, "work" | "tool" | "step" | "toolDetail">>
  | null
  | undefined;

const isWorkArray = (source: WorkSource): source is readonly LiveWork[] => Array.isArray(source);

/** The latest N (default 2) call steps of a run, mapping each to a status for its icon. */
export function recentSteps(source: WorkSource, limit: number = WORKING_STEP_LIMIT): WorkingStep[] {
  if (!source || limit <= 0) return [];
  const work: readonly LiveWork[] = isWorkArray(source) ? source : (source.work ?? []);
  const calls = work.filter((w): w is Extract<LiveWork, { kind: "call" }> => w.kind === "call");
  const picked = calls.slice(-Math.floor(limit));
  if (picked.length > 0) {
    return picked.map((w) => ({
      id: w.id,
      tool: w.tool,
      phase: w.cli ? "code" : "tool",
      status: w.running ? "running" : w.failed ? "failed" : "done",
      detail: w.detail ?? null,
    }));
  }
  if (isWorkArray(source)) return [];
  const tool = source.tool ?? source.step?.tool;
  if (!tool) return [];
  return [
    {
      id: `current:${tool}`,
      tool,
      phase: "tool",
      status: "running",
      detail: source.toolDetail ?? null,
    },
  ];
}

/** Phase 2: elapsed time and the latest two heartbeat steps of an active run. */
export function workingStateOf(
  run: LiveRunSource | null | undefined,
  now: number,
  opts: { limit?: number } = {},
): WorkingState | null {
  if (!run || run.status === "failed") return null;
  const start = run.workingSince ?? run.startedAt ?? now;
  const elapsedMs = Math.max(0, now - start);
  return {
    phase: "working",
    runId: run.runId,
    agentId: run.agentId,
    elapsedMs,
    elapsedSeconds: Math.floor(elapsedMs / 1000),
    steps: recentSteps(run, opts.limit ?? WORKING_STEP_LIMIT),
  };
}

export type WorkingStateValue = QueuedState | WorkingState | InterruptedState;

export interface WorkingStateInput {
  run?: (LiveRunSource & { errorCode?: string | null; error?: string | null }) | null;
  /** Waiting row from ComputerQueue (alias `wait` is accepted too). */
  queue?: QueueWaitSource | null;
  wait?: QueueWaitSource | null;
  now: number;
  /** Explicit interruption source from an error code, `meta.stepLimit.reason`, or similar. */
  code?: InterruptionSource;
  errorCode?: string | null;
  canCancel?: boolean;
}

/**
 * Map a live run / queue wait / interruption source to one phase. Precedence: a recognized interruption code wins
 * (even on a failed run), then a queue wait or queued run, then an active run.
 */
export function mapWorkingState(input: WorkingStateInput): WorkingStateValue | null {
  const { run, now } = input;
  const wait = input.queue ?? input.wait ?? null;
  const code = input.code ?? input.errorCode ?? (run?.status === "failed" ? (run.errorCode ?? run.error) : null);
  const interrupted = interruptedStateOf(code);
  if (interrupted) return interrupted;
  if (wait || run?.status === "queued") {
    return queueStateOf(wait, now, {
      ...(run?.runId ? { runId: run.runId } : {}),
      ...(run?.agentId ? { agentId: run.agentId } : {}),
      ...(input.canCancel !== undefined ? { canCancel: input.canCancel } : {}),
    });
  }
  return run && run.status !== "failed" ? workingStateOf(run, now) : null;
}
