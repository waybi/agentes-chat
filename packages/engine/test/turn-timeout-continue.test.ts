import { describe, expect, test } from "bun:test";
import { resolveContinuedBrainSession } from "../src/continue-run";
import { continuedTranscript, isContinuableTurnTimeoutCode, type Transcript } from "../src/executor";
import { continuableEnd } from "../src/runs";

describe("turn_timeout / turn_silence continuable relay contract", () => {
  test("recognizes turn_timeout and turn_silence as continuable timeout codes only", () => {
    expect(isContinuableTurnTimeoutCode("turn_timeout")).toBe(true);
    expect(isContinuableTurnTimeoutCode("turn_silence")).toBe(true);
    expect(isContinuableTurnTimeoutCode("antigravity_failed")).toBe(false);
    expect(isContinuableTurnTimeoutCode("canceled")).toBe(false);
    expect(isContinuableTurnTimeoutCode("plan_limit")).toBe(false);
  });

  test("marks done runs with stepLimit timeout metadata as continuable via continuableEnd", () => {
    const baseRun = {
      status: "done" as const,
      error: null,
      workId: null,
      transcript: { system: [], messages: [], postedUpTo: 1, postedCount: 1, forceFreshSession: true },
    };
    expect(continuableEnd(baseRun, { meta: { stepLimit: { reason: "turn_timeout", freshSession: true } } })).toBe(true);
    expect(continuableEnd(baseRun, { meta: { stepLimit: { reason: "turn_silence", freshSession: true } } })).toBe(true);
    expect(continuableEnd(baseRun, { meta: { brainInterrupted: { code: "antigravity_failed" } } })).toBe(false);
  });

  test("resolveContinuedBrainSession forces a fresh session when freshSession or forceFreshSession is set", () => {
    const oldId = "01950000-0000-7000-8000-000000000001";
    const freshId = "01950000-0000-7000-8000-000000000099";

    // Normal continuation (e.g. step limit without timeout): reuses existing brainSessionId
    const normal = resolveContinuedBrainSession(oldId, {}, {}, () => freshId);
    expect(normal).toEqual({ brainSessionId: oldId });

    // Timeout continuation via reply meta.stepLimit.freshSession
    const fromMeta = resolveContinuedBrainSession(oldId, { freshSession: true }, {}, () => freshId);
    expect(fromMeta).toEqual({ brainSessionId: freshId, freshSession: freshId });
    expect(fromMeta.brainSessionId).not.toBe(oldId);

    // Timeout continuation via transcript.forceFreshSession
    const fromTranscript = resolveContinuedBrainSession(oldId, {}, { forceFreshSession: true }, () => freshId);
    expect(fromTranscript).toEqual({ brainSessionId: freshId, freshSession: freshId });
    expect(fromTranscript.brainSessionId).not.toBe(oldId);
  });

  test("continuedTranscript carries preserved partial assistant output into the continued run", () => {
    const stopped: Transcript = {
      system: [{ text: "sys" }],
      messages: [
        { role: "user", content: "Analyze the repository" },
        { role: "assistant", content: [{ type: "text", text: "Step 1 complete, checking Step 2..." }] },
      ],
      postedUpTo: 2,
      postedCount: 1,
      forceFreshSession: true,
    };
    const next = continuedTranscript(stopped, "[Alice asked you to continue from where you stopped.]");
    expect(next.messages).toHaveLength(3);
    expect(next.messages[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Step 1 complete, checking Step 2..." }],
    });
    expect(next.messages[2]).toEqual({
      role: "user",
      content: [{ type: "text", text: "[Alice asked you to continue from where you stopped.]" }],
    });
  });
});
