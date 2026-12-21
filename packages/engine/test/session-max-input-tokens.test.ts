import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SESSION_MAX_INPUT_TOKENS,
  SESSION_MAX_INPUT_TOKENS,
  sessionMaxInputTokens,
} from "../src/brains/select";

describe("SESSION_MAX_INPUT_TOKENS (#455)", () => {
  test("defaults to 240_000 when env is unset", () => {
    expect(DEFAULT_SESSION_MAX_INPUT_TOKENS).toBe(240_000);
    expect(sessionMaxInputTokens({})).toBe(240_000);
    if (!process.env.SESSION_MAX_INPUT_TOKENS) {
      expect(SESSION_MAX_INPUT_TOKENS).toBe(240_000);
    }
  });

  test("honors positive integer SESSION_MAX_INPUT_TOKENS env override", () => {
    expect(sessionMaxInputTokens({ SESSION_MAX_INPUT_TOKENS: "150000" })).toBe(150_000);
    expect(sessionMaxInputTokens({ SESSION_MAX_INPUT_TOKENS: "  300000  " })).toBe(300_000);
    expect(sessionMaxInputTokens({ SESSION_MAX_INPUT_TOKENS: "1" })).toBe(1);
  });

  test("falls back to 240_000 on invalid, zero, negative, or non-integer values", () => {
    for (const bad of ["", "   ", "0", "-100", "150.5", "abc", "150_000", "Infinity", "NaN", "1e6"]) {
      expect(sessionMaxInputTokens({ SESSION_MAX_INPUT_TOKENS: bad })).toBe(DEFAULT_SESSION_MAX_INPUT_TOKENS);
    }
  });
});
