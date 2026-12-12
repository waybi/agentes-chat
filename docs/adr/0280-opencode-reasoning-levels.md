# 0280. OpenCode's reasoning levels come from OpenCode itself

- Status: Proposed
- Date: 2026-12-12
- Code: `apps/server/runner/executors.ts` (`opencodeEffortLevels`, `opencodeEffort`, `opencodeModelEfforts`,
  `detectOpencode`), `apps/server/runner/brain-opencode.ts` (`OpencodeTurnInput.effort`, the `effort` session option),
  `packages/engine/src/brain-settings.ts` (`opencodeModels`), `packages/engine/src/brains/select.ts` (the level a turn
  sends), `packages/client/src/lib/brain-advanced.ts` (`effortLevelsFor`)

## Context

An agent's effort ("投入程度") is one of low, medium, high, xhigh and max. Every computer brain that takes one reads
the levels its models take from the CLI on the agent's computer (Devin: ADR 0253; Grok and Pi: ADR 0142). OpenCode
had none: the apps offered only the model's default, and the runner dropped the level the engine sent with the turn.

OpenCode does take one. A session's options (`session/new`, `session/resume` and `session/set_config_option` of its
Agent Client Protocol) hold an `effort` option beside `model`, and its values differ from model to model. On OpenCode
2.5.1 `opencode-go/muse-ember-1.1-free` takes `minimal, low, medium, high, xhigh, max, default`;
`opencode-go/deepseek-v4.1-flash` takes `low, high, max, default`; `opencode-go/kimi-k3` only `max`; and
`opencode/big-pickle` has no such option. A level a model doesn't take is refused (`-32602 effort not found`), and the
values follow the model on every switch. Nothing else states them: `~/.cache/opencode/models.json` lists
`reasoning_options` that don't match what a session accepts.

## Decision

1. **The computer's runner lists the levels with the models.** `hello.executors.opencode.models[].efforts` — the field
   Devin, Grok and Pi already use — carries the levels the apps name, least thinking first, that each model takes
   there. The runner reads them from OpenCode itself: one `opencode acp` session of its own (a temporary folder, a bare
   config, no prompt) that switches through the models `opencode models` listed, each `set_config_option model`
   answering with that model's options. It runs in the computer's own look only, once per models list and version per
   six hours (a look happens every ten minutes, and each read leaves a session in OpenCode's own data). Whatever can't
   be read is left out: a model with no levels listed is offered none, as with a runner that lists none at all. No
   protocol change: an older runner lists no levels, so the apps offer none.
2. **A turn runs at the level the apps showed.** The engine sends the agent's effort only where the computer listed
   levels for the model the turn runs. The runner sets the session's `effort` when the session isn't on it: the level
   asked for, else the nearest one under it (what the apps show for a level the model doesn't take), else the model's
   own `default` (no level asked for, or a model with no level the apps name). A session with no `effort` option is
   left alone. The session keeps its level from one turn to the next, so a later turn at another level sets it again.
3. **The apps need no change.** `effortLevelsFor` already takes a model's levels from the options it is given.

## Consequences

- An agent set to an effort thinks at that level on OpenCode wherever the model has one. Where it has none the apps
  say so (the model's default) and the model runs at its own.
- The apps never show a level the turn doesn't run at: the engine sends only what the computer listed, and the runner
  takes the nearest level the live session offers.
- A look starts one more `opencode acp` — about a second on a warm machine, 30 seconds at most — per models list and
  version per six hours, and leaves one empty session in the person's OpenCode data.
- An OpenCode whose sessions answer without options (1.x) lists no levels: its agents keep the model's default.
