# 0347. An automatic move to the background does not repeat the agent's opening line

- Status: Accepted
- Date: 2026-12-29
- Supersedes part of [0121](0121-long-work-takes-itself-home.md) (addendum of 2026-12-26, "reuse existing say_now on auto move") and [0207](0207-agents-say-what-they-will-do.md) (addendum of 2026-12-26, "the line is reused as the anchor"): the work anchor no longer reuses the run's `say_now` line. The 400-character say limits and the prompt cleanup stay.
- Code: `packages/engine/src/works.ts` (`moveToBackground`), `packages/engine/test/works.test.ts`

## Context

Commit `0b461bd4b4` (#562) made an automatic background move reuse the run's latest `say_now` line as the work
anchor, so the person would not see boilerplate after the agent's own words. In practice most runs now open with a
`say_now` restatement (`复述：...`), and a task still running after four minutes is moved to the background
automatically. The anchor then copied that restatement word for word, so the same sentence appeared twice in the
conversation: once as the run's own line and again as the card's text above the work status.

## Decision

1. **The anchor says the move in its own words.** On an automatic move with no `say` (`moveToBackground`, `how ===
   "auto"`), the server no longer reads the run's earlier lines (`linesSaid`) or copies one into the anchor. It asks
   `workWords` for the title and a fresh short `say` in the same single cheap-model call as before #562, and when
   that call is unavailable or returns nothing the anchor keeps the server's `work_auto_moved` line with the next
   update in minutes. `WORK_LIMITS.sayMax` stays 400 so a fuller line still fits when a model words it.
2. **The opening line stays once.** The run's `say_now` message itself is untouched; only the automatic move's
   anchor stops repeating it.

## Consequences

- After an automatic move the person reads the restatement once, then either a fresh short line or the server's
  fallback on the work card.
- An agent's own `work_in_background` keeps using the `say` it wrote for the move; only the automatic safety-net
  path changes.
- Tests: `works.test.ts` checks that an automatic move with a `say_now` line leaves that line in the chat once and
  gives the anchor the server's line (or the fresh cheap-model line when one is available).
