import { describe, expect, test } from "bun:test";
import type { LiveWork } from "@agenteschat/client";
import {
  interruptedStateOf,
  interruptionOf,
  mapWorkingState,
  normalizeInterruptionCode,
  queuedStateFromQueue,
  queueStateOf,
  recentSteps,
  WORKING_STEP_LIMIT,
  workingStateOf,
} from "@/components/working-state";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();

type Call = Extract<LiveWork, { kind: "call" }>;
const call = (over: Partial<Call> = {}): Call => ({
  kind: "call",
  id: "c1",
  tool: "read_file",
  connector: null,
  detail: null,
  code: null,
  output: [],
  running: true,
  ...over,
});

describe("phase 1: queued in a computer's line", () => {
  test("maps place, estimate from estimateQueue, after names and cancel eligibility", () => {
    const state = queueStateOf(
      {
        runId: "r-atlas",
        agentId: "a-atlas",
        position: 2,
        estimatedStartAt: at(4.2 * 60_000),
        after: ["a-ada"],
        canStop: true,
      },
      NOW,
    );
    expect(state).toEqual({
      phase: "queued",
      runId: "r-atlas",
      agentId: "a-atlas",
      position: 2,
      etaMinutes: 4,
      estimatedStartAt: at(4.2 * 60_000),
      after: ["a-ada"],
      canCancel: true,
    });
  });

  test("no estimate means no fake ETA; canStop false hides cancel; opts can override", () => {
    const state = queueStateOf(
      { runId: "r-rio", agentId: "a-rio", position: 1, estimatedStartAt: null, canStop: false },
      NOW,
    );
    expect(state).toMatchObject({ phase: "queued", position: 1, etaMinutes: null, canCancel: false });
    expect(queueStateOf({ runId: "r", position: 1 }, NOW, { canCancel: true })?.canCancel).toBe(true);
    expect(queueStateOf(null, NOW)).toBeNull();
  });

  test("finds a waiting row by run id (or agent id fallback) in a computer's queue", () => {
    const queue = {
      waiting: [
        {
          runId: "r-1",
          agentId: "a-1",
          position: 1,
          estimatedStartAt: at(60_000),
          after: [],
          canStop: true,
        },
      ],
    };
    expect(queuedStateFromQueue(queue, { runId: "r-1" }, NOW)).toMatchObject({ position: 1, etaMinutes: 1 });
    expect(queuedStateFromQueue(queue, { agentId: "a-1" }, NOW)).toMatchObject({ runId: "r-1" });
    expect(queuedStateFromQueue(queue, { runId: "missing" }, NOW)).toBeNull();
    expect(mapWorkingState({ queue: queue.waiting[0], now: NOW })).toMatchObject({
      phase: "queued",
      position: 1,
    });
  });

  test("a run whose live status is queued maps to phase 1 even before its queue row arrives", () => {
    const state = mapWorkingState({
      run: {
        runId: "r-q",
        agentId: "a-q",
        status: "queued",
        startedAt: NOW,
      },
      now: NOW,
    });
    expect(state).toEqual({
      phase: "queued",
      runId: "r-q",
      agentId: "a-q",
      position: null,
      etaMinutes: null,
      estimatedStartAt: null,
      after: [],
      canCancel: false,
    });
  });
});

describe("phase 2: working with the latest two heartbeat steps", () => {
  test("keeps only the last two call steps, oldest first, with status icons", () => {
    expect(WORKING_STEP_LIMIT).toBe(2);
    const work: LiveWork[] = [
      call({ id: "c1", tool: "search_context", running: false }),
      call({ id: "c2", tool: "read_file", running: false, failed: true }),
      {
        kind: "steer",
        messageId: "m1",
      },
      call({ id: "c3", tool: "run_command", running: true, cli: { verb: "run", target: "bun test" } }),
    ];
    expect(recentSteps(work)).toEqual([
      {
        id: "c2",
        tool: "read_file",
        phase: "tool",
        status: "failed",
        detail: null,
      },
      {
        id: "c3",
        tool: "run_command",
        phase: "code",
        status: "running",
        detail: null,
      },
    ]);
    expect(recentSteps(work, 1).map((s) => s.id)).toEqual(["c3"]);
    expect(recentSteps(work).map((s) => s.status)).toEqual(["failed", "running"]);
  });

  test("falls back to the current tool/step when work has no calls yet, and marks finished calls done", () => {
    expect(recentSteps({ tool: "write_file", toolDetail: "a.ts" })).toEqual([
      {
        id: "current:write_file",
        tool: "write_file",
        phase: "tool",
        status: "running",
        detail: "a.ts",
      },
    ]);
    expect(recentSteps([call({ id: "done", tool: "list_files", running: false })])).toEqual([
      { id: "done", tool: "list_files", phase: "tool", status: "done", detail: null },
    ]);
    expect(recentSteps({ work: [] })).toEqual([]);
  });

  test("workingStateOf carries elapsed time and mapWorkingState returns phase 2 for an active run", () => {
    const run = {
      runId: "r-live",
      agentId: "a-ada",
      status: "running" as const,
      startedAt: NOW - 125_000,
      workingSince: NOW - 65_000,
      work: [call({ id: "c1" }), call({ id: "c2", tool: "apply_patch", running: false })],
    };
    const state = workingStateOf(run, NOW);
    expect(state).toMatchObject({
      phase: "working",
      runId: "r-live",
      agentId: "a-ada",
      elapsedMs: 65_000,
      elapsedSeconds: 65,
    });
    expect(state?.steps.map((s) => s.tool)).toEqual(["read_file", "apply_patch"]);
    expect(mapWorkingState({ run, now: NOW })).toEqual(state);
  });
});

describe("phase 3: interruption codes map to explicit reasons and actions", () => {
  test("normalizes aliases for all five timeout/limit/circuit-breaker codes", () => {
    expect(normalizeInterruptionCode("run.turn_timeout")).toBe("turn_timeout");
    expect(normalizeInterruptionCode("turn_silence")).toBe("turn_silence");
    expect(normalizeInterruptionCode("run.plan_limit")).toBe("plan_limit");
    expect(normalizeInterruptionCode("stretch_limit")).toBe("stretch.limit");
    expect(normalizeInterruptionCode("tool.loop_guard")).toBe("tool.loop_guard");
    expect(normalizeInterruptionCode("loop_guard")).toBe("tool.loop_guard");
    expect(normalizeInterruptionCode("run.failed")).toBeNull();
    expect(normalizeInterruptionCode(null)).toBeNull();
  });

  test("each code has a readable reason and one-click continue/retry action", () => {
    expect(interruptedStateOf("turn_timeout")).toEqual({
      phase: "interrupted",
      code: "turn_timeout",
      reasonKey: "workingState.interrupted.turn_timeout",
      action: "continue",
      actionKey: "run.continueRun",
    });
    expect(interruptedStateOf("run.turn_silence")).toMatchObject({
      code: "turn_silence",
      reasonKey: "workingState.interrupted.turn_silence",
      action: "continue",
    });
    expect(interruptionOf("plan_limit")).toMatchObject({
      code: "plan_limit",
      reasonKey: "workingState.interrupted.plan_limit",
      action: "continue",
    });
    expect(interruptedStateOf("stretch.limit")).toMatchObject({
      code: "stretch.limit",
      reasonKey: "workingState.interrupted.stretch_limit",
      action: "continue",
    });
    expect(interruptedStateOf("tool.loop_guard")).toEqual({
      phase: "interrupted",
      code: "tool.loop_guard",
      reasonKey: "workingState.interrupted.tool_loop_guard",
      action: "retry",
      actionKey: "common.retry",
    });
    expect(interruptedStateOf("run.failed")).toBeNull();
  });

  test("mapWorkingState accepts code objects and gives an interruption precedence", () => {
    expect(
      mapWorkingState({
        now: NOW,
        run: { runId: "r", agentId: "a", status: "failed", startedAt: NOW, errorCode: "run.turn_timeout" },
      }),
    ).toMatchObject({ phase: "interrupted", code: "turn_timeout", action: "continue" });
    expect(
      mapWorkingState({
        now: NOW,
        code: { reason: "stretch.limit" },
        queue: { runId: "r", agentId: "a", position: 1, estimatedStartAt: at(60_000) },
      }),
    ).toMatchObject({ phase: "interrupted", code: "stretch.limit" });
    expect(mapWorkingState({ now: NOW, code: "run.failed" })).toBeNull();
  });
});
