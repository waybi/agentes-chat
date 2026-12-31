# 0353. Concurrency realignment: Antigravity 6-slot default, OpenCode upstream revert, and server pool tuning

- Status: Accepted
- Date: 2026-12-31
- Issue: #825 (supersedes #673)
- Code: `packages/engine/src/computer-queue.ts`, `apps/server/runner/agy-lock.ts`,
  `apps/server/runner/brain-antigravity.ts`, `apps/server/runner/brain-opencode.ts`,
  `packages/engine/src/brains/codex.ts`, `packages/engine/src/run-tools.ts`,
  `packages/engine/src/executor.ts`, `apps/server/src/engine.ts`,
  `apps/server/test/runner/agy-lock.test.ts`, `packages/engine/test/antigravity-pool-queue.test.ts`,
  `apps/server/test/runner/brain-opencode.test.ts`, `apps/server/test/runner/fake-opencode.mjs`,
  `packages/engine/test/brain-opencode.test.ts`

## Context

After the Doubao ACP concurrency work (#823) and the JSONB / orphan-work hardening (#812), the next concurrency review
found four mismatches between the running defaults and the way people and agents actually use the computers:

1. **Antigravity ran at 2 slots on both ends.** The engine's per-sign-in cap (`DEFAULT_ANTIGRAVITY_SIGN_IN_CAP = 2`) and
   the runner's cross-process slot pool (`DEFAULT_ANTIGRAVITY_RUNNER_SLOTS = 2`) kept a signed-in Google account almost
   serial, while the account could safely run several `agy` turns at once.
2. **OpenCode carried local single-run guardrails from #673.** The runner enforced an 80-step, 120-tool-call and 50M
   estimated raw-input ceiling plus a wall-clock timeout (20 minutes interactive, 30 minutes background); the engine
   mirrored them with its own tool-call counter (`observeBridgeToolCalls`), a wall-clock watchdog and `maxTurnMs` /
   `background` request fields. Long but legitimate OpenCode turns were being cut off, and the extra fields diverged from
   upstream behavior.
3. **Background concurrency in `works.ts` / `schema.ts`** (3 per agent / 10 org-wide) was reviewed and judged already
   right; it stays as it is.
4. **The 4310 server's outbox job pool** (`OUTBOX_MAX_IN_FLIGHT=20`, `OUTBOX_QUICK_SLOTS=5`, `OUTBOX_MAX_IN_FLIGHT_CEILING=32`)
   was under-provisioned for the new concurrency; its plist was tuned separately in operations to 48/12/64 with
   `DATABASE_POOL_MAX=16`, which already satisfies `>= 12 (48/4)`, while keeping the 1.5 GB memory floor, same-thread
   serialization and the runner plist unchanged.

## Decision

1. **Antigravity defaults to 6 slots on both ends.**
   - `packages/engine/src/computer-queue.ts`: `DEFAULT_ANTIGRAVITY_SIGN_IN_CAP = 6` (was 2).
   - `apps/server/runner/agy-lock.ts`: `DEFAULT_ANTIGRAVITY_RUNNER_SLOTS = 6` (was 2), with comments in
     `brain-antigravity.ts` updated to match. `withFileLockSync`, the slot lock protocol and account fallback
     (`fullSignIns`) are unchanged.
   - The human VIP fast lane is kept: when `cap >= 2`, non-VIP runs (`rank >= 1`) are capped at `cap - 1` so one slot
     stays reserved for a person (`rank === 0`) or a 30-minute anti-starvation promoted run; account switching still
     happens when a sign-in is full.

2. **OpenCode (runner and engine) returns to upstream behavior; #673 is withdrawn.**
   - Runner `apps/server/runner/brain-opencode.ts`: remove all #673 and later local limit/timeout hooks —
     `DEFAULT_OPENCODE_MAX_*`, `parseLimitInt`, `opencodeSilenceMs`, `opencodeMax*`, `OpencodeRunLimits`,
     `OpencodeLimitBreach`, the reader's step/tool-call/raw-input counters and `limits` option, `background` /
     `maxTurnMs` fields on request/input/options, `maxTurnTimer`, the `timeout` and `run_limit` stop reasons, and the
     `opencode_run_limit` / `turn_timeout` error paths.
   - Restore the upstream native silence handling: `OPENCODE_SILENCE_MS = 5 * 60_000`, `OPENCODE2_SILENCE_MS` stays
     `20 * 60_000` (no-output silence timeout), `silenceFor(opencode2)` and the always-on silence interval.
   - Keep ADR 0345 reasoning levels (`opencodeEffort`), the OpenCode 2.x isolation work (`8c10c6fdcb`), and the read-only
     `usage_update` context reporter (`this.lastContext = used`, no interception).
   - Engine: revert #673 in `packages/engine/src/brains/codex.ts` (remove `observeBridgeToolCalls`,
     `DEFAULT_OPENCODE_ENGINE_MAX_*`, `opencodeEngineMax*`, `opencodeLimits`, `isOpencode` forwards of
     `background` / `maxTurnMs`, and the engine-side stop watchdog; restore
     `...(this.deps.keepAlive === false ? { keepAlive: false } : {})`), `packages/engine/src/run-tools.ts` (remove the
     bridge tool observer map/hook) and `apps/server/src/engine.ts` (remove `keepAlive: !run.background` from the
     OpenCode branch).
   - `packages/engine/src/executor.ts` keeps `turn_timeout` and `turn_silence` in `limitStopped` (Antigravity still uses
     them) and drops only `opencode_run_limit`.

3. **Background concurrency 3/10 stays untouched.** `packages/engine/src/works.ts` and `packages/config/src/schema.ts`
   are not modified by this decision.

4. **4310 server outbox job pool tuning (48/12/64) is an operational setting, not a code change.**
   - The 4310 plist is tuned to 48/12/64 with `DATABASE_POOL_MAX=16` (>= 12), without lowering the 1.5 GB memory floor,
     without changing same-thread serialization and without touching the runner plist.
   - The legacy runner plist entry `OPENCODE_MAX_TURN_MS=0` remains until Waybi rebuilds and restarts after merging
     #823 + #825, then it is removed.

## Consequences

- Six Antigravity turns can run concurrently per account on the runner, with one reserved slot for people; tests assert
  the default, 5 non-VIP admitted / 6th non-VIP rejected with `sign_in`, rank-0 human admitted into slot 6, and the 7th
  VIP rejected.
- OpenCode turns longer than 80 steps, 120 tool calls, 50M estimated raw input, or 20/30 minutes are no longer halted by
  local guardrails; the runner's own `OPENCODE_SILENCE_MS` / `OPENCODE2_SILENCE_MS` silence handling is the only local
  inactivity guard. The old `opencode_run_limit` error code no longer exists on the OpenCode path.
- `turn_timeout` / `turn_silence` remain for Antigravity, and `forceFreshSession` handling in the executor is unchanged
  for those codes.
- No database migration is required; the changes are defaults, dead-code removal and tests.
