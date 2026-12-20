import type { ToolOutput } from "./types";

/** Default maximum number of deterministic failures allowed for the same (tool, canonicalParams) within one turn. */
export const DEFAULT_TOOL_LOOP_MAX = 3;

/** Maximum length of a canonicalized parameter string kept as a loop-guard key. */
const MAX_CANONICAL_CHARS = 16_384;

/** Deterministic error codes (`output.data.code`) eligible for loop-guard counting. */
const DETERMINISTIC_CODES: ReadonlySet<string> = new Set([
  "tool.invalid_input",
  "tool.unknown",
  "tool.not_allowed",
  "tool.not_found",
  "tool.surface",
  "tool.personal_lost",
  "tool.credential",
]);

/** Deterministic gateway refusal kinds (`output.data.refusal`) eligible for loop-guard counting. */
const DETERMINISTIC_REFUSALS: ReadonlySet<string> = new Set(["policy", "noAccess", "surface", "credential"]);

/** Deterministic error content prefixes eligible for loop-guard counting (matched case-insensitively). */
const DETERMINISTIC_PREFIXES: readonly (readonly [prefix: string, code: string])[] = [
  ["invalid input:", "tool.invalid_input"],
  ["unknown tool", "tool.unknown"],
  ["not allowed:", "tool.not_allowed"],
  ["not found: item_id", "tool.invalid_input"],
  ["not found or not readable", "tool.not_found"],
  ["channel ", "tool.not_found"],
  ["file not found", "tool.not_found"],
  ["this address points to an internal network", "tool.not_allowed"],
];

/**
 * Reads `ENGINE_TOOL_LOOP_GUARD` (enabled by default; `"0"` or `"false"` disables completely).
 */
export function isToolLoopGuardEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.ENGINE_TOOL_LOOP_GUARD?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

/**
 * Reads `ENGINE_TOOL_LOOP_MAX` (default `3`; positive integer).
 */
export function toolLoopGuardMax(env: Record<string, string | undefined> = process.env): number {
  const raw = env.ENGINE_TOOL_LOOP_MAX?.trim();
  if (!raw) return DEFAULT_TOOL_LOOP_MAX;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TOOL_LOOP_MAX;
}

/**
 * Deterministic, key-sorted JSON serialization for loop-guard parameter comparison.
 * - Recursively sorts object keys so `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` match.
 * - Guards against circular references and caps overly long payloads safely.
 */
export function canonicalJson(value: unknown, maxChars = MAX_CANONICAL_CHARS): string {
  const seen = new WeakSet<object>();
  const normalize = (v: unknown): unknown => {
    if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") return v;
    if (typeof v === "bigint") return v.toString();
    if (typeof v !== "object") return undefined;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
    if (seen.has(v)) return "[Circular]";
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((item) => normalize(item));
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        const next = normalize((v as Record<string, unknown>)[key]);
        if (next !== undefined) out[key] = next;
      }
      return out;
    } finally {
      seen.delete(v);
    }
  };
  try {
    const serialized = JSON.stringify(normalize(value)) ?? "null";
    if (serialized.length <= maxChars) return serialized;
    return `${serialized.slice(0, maxChars)}...[truncated:${serialized.length}]`;
  } catch {
    return "[Unserializable]";
  }
}

/**
 * Strictly classifies whether a failed `ToolOutput` is a deterministic failure eligible for loop-guard counting.
 * Unknown or transient errors (timeouts, 429, 5xx, offline machine, generic `tool.failed`, etc.) ALWAYS return `null`.
 */
export function isDeterministicToolFailure(output: ToolOutput): string | null {
  if (output.isError !== true) return null;
  const code = typeof output.data?.code === "string" ? output.data.code : null;
  if (code && DETERMINISTIC_CODES.has(code)) return code;
  const refusal = typeof output.data?.refusal === "string" ? output.data.refusal : null;
  if (refusal && DETERMINISTIC_REFUSALS.has(refusal)) return `refusal.${refusal}`;
  const content = typeof output.content === "string" ? output.content.toLowerCase() : "";
  for (const [prefix, mapped] of DETERMINISTIC_PREFIXES) {
    if (content.startsWith(prefix)) return mapped;
  }
  return null;
}

export type LoopGuardCheck =
  | { blocked: false }
  | { blocked: true; attempts: number; deterministicCode: string; output: ToolOutput };

export interface TurnLoopGuardOptions {
  enabled?: boolean;
  max?: number;
}

/**
 * Per-turn / per-attempt in-memory guard against repeated identical deterministic tool failures.
 *
 * Trigger semantics (with default `max = 3`):
 * - Attempts 1..`max` execute normally.
 * - On the `max`-th (3rd) deterministic failure for the same `(toolName, canonicalJson(input))`,
 *   a warning is appended to the returned error telling the model that the next identical call will be blocked.
 * - On the `(max + 1)`-th (4th) call (`count >= max`), `check()` intercepts BEFORE tool execution or approval cards,
 *   returning `isError: true` with `data: { code: "tool.loop_guard", tool, attempts, deterministicCode }`.
 * - A non-error result (`!output.isError`) resets the failure counter for that key to 0.
 * - Transient/unknown errors are never counted; different parameters or tools are tracked independently.
 */
export class TurnLoopGuard {
  readonly enabled: boolean;
  readonly max: number;
  private readonly failures = new Map<string, { count: number; lastCode: string }>();

  constructor(options: TurnLoopGuardOptions = {}) {
    this.enabled = options.enabled ?? isToolLoopGuardEnabled();
    const configured = options.max ?? toolLoopGuardMax();
    this.max = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_TOOL_LOOP_MAX;
  }

  private keyOf(toolName: string, input: unknown): string {
    return `${toolName}\0${canonicalJson(input)}`;
  }

  /** Checks before tool execution whether this exact `(toolName, input)` call must be blocked. */
  check(toolName: string, input: unknown): LoopGuardCheck {
    if (!this.enabled) return { blocked: false };
    const entry = this.failures.get(this.keyOf(toolName, input));
    if (!entry || entry.count < this.max) return { blocked: false };
    return {
      blocked: true,
      attempts: entry.count,
      deterministicCode: entry.lastCode,
      output: {
        content: `Loop guard blocked repeated call to "${toolName}": the exact same parameters already failed deterministically ${entry.count} times (${entry.lastCode}). Stop repeating this identical call; change the parameters, use a different tool, or report the blocker to the user.`,
        isError: true,
        data: {
          code: "tool.loop_guard",
          tool: toolName,
          attempts: entry.count,
          deterministicCode: entry.lastCode,
        },
      },
    };
  }

  /**
   * Records a tool result after execution/refusal:
   * - Resets the key's counter on success (`!output.isError`).
   * - Ignores transient/unknown errors and `tool.loop_guard` itself.
   * - Increments deterministic failures and appends a warning on the `max`-th failure.
   */
  recordResult(toolName: string, input: unknown, output: ToolOutput): ToolOutput {
    if (!this.enabled) return output;
    if (output.data?.code === "tool.loop_guard") return output;
    const key = this.keyOf(toolName, input);
    if (!output.isError) {
      this.failures.delete(key);
      return output;
    }
    const deterministicCode = isDeterministicToolFailure(output);
    if (!deterministicCode) return output;
    const nextCount = (this.failures.get(key)?.count ?? 0) + 1;
    this.failures.set(key, { count: nextCount, lastCode: deterministicCode });
    if (nextCount === this.max) {
      const warning = `\n[Loop guard warning: this exact call to "${toolName}" has failed deterministically ${nextCount} times (${deterministicCode}). The next identical call in this turn will be blocked; change parameters, pick another tool, or report the blocker.]`;
      return { ...output, content: `${output.content}${warning}` };
    }
    return output;
  }

  /** Clears all in-memory counters for this turn. */
  reset(): void {
    this.failures.clear();
  }
}
