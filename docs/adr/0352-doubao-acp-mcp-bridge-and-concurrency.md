# 0352. Doubao brain over ACP with native MCP tool bridge and concurrent turns

- Status: Accepted
- Date: 2026-12-31
- Code: `apps/server/runner/brain-doubao.ts`, `apps/server/runner/handlers.ts` (`doCodexTurn` Doubao branch),
  `packages/engine/src/context.ts` (`workerTools`), `packages/engine/src/brains/codex.ts` (`DoubaoBrain`),
  `apps/server/test/runner/brain-doubao.test.ts`, `apps/server/test/runner/fake-doubao.mjs`,
  `packages/engine/test/context.test.ts`

## Context

The initial Doubao brain integration (`brain-doubao.ts`, protocol 114) invoked the Doubao CLI as a one-shot subprocess
(`doubao -C <cwd> -p - --output-format stream-json`). That integration had two structural limitations compared with
every other computer CLI brain (Claude Code, Codex, OpenCode, Devin, Antigravity, Grok, Pi):

1. **No Agentes native tool bridge.** The `-p` mode does not attach per-session MCP servers, `handlers.ts` did not pass
   the runner's MCP bridge command/socket (`codex.mcp`) into `handleDoubaoBrainTurn`, and `packages/engine/src/context.ts`
   excluded `agent.brain === "doubao"` from `workerTools`. As a result, agents on the Doubao brain could not invoke
   Agentes workspace tools (approvals, choice cards, issues, wiki, Drive, skills, context/memory, Vault, browser,
   desktop, cross-channel messaging/collaboration, or connected MCP apps).
2. **Runner-wide 1-slot serialization.** `brain-doubao.ts` wrapped every turn in a process-wide promise queue
   (`serialDoubaoTurn`) under the assumption that the CLI's instance lock permitted only one active turn at a time.
   Multiple agents or sessions sharing a computer queued strictly behind one another.

Empirical verification against Doubao CLI `2.41.1` shows that `doubao --acp` implements ACP v1 JSON-RPC over stdio
(`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/request_permission`,
`session/set_config_option`) with:

- Full per-session **stdio `mcpServers`** support (the CLI's `rmcp` client probes `server/discover` first and falls back
  cleanly to `initialize` -> `tools/list` -> `tools/call` on JSON-RPC `-32601 Method not found`, which
  `apps/server/runner/mcp.ts` already returns while supporting string and numeric JSON-RPC ids).
- True **multi-process concurrency**: independent `doubao --acp` processes execute overlapping `session/new`,
  `session/prompt`, and MCP tool calls in parallel without lock contention.
- Cross-process session resumption via `session/load` (replaying prior history notifications before the `session/load`
  response resolves).

## Decision

1. **Switch `brain-doubao.ts` to ACP v1 (`doubao --acp`) via `acp.ts`.**
   - Each turn spawns `doubao --acp -C <cwd> [--model <id>] [--effort <level>] --permission-mode <mode>`.
   - `work` runs with `--permission-mode bypass_permissions`; `plan` and `chat` run with `--permission-mode default`,
     where `session/request_permission` is answered by the runner (`doubaoPermission`): `chat` allows only our Agentes
     MCP server tools and rejects all local CLI tools; `plan` allows our Agentes MCP server tools and read/search tools
     while rejecting writes/executions; `work` allows.
   - `handlers.ts` passes the runner's MCP bridge (`codex.mcp`) and live-call `spoken` context into
     `handleDoubaoBrainTurn`, matching Devin, OpenCode, Antigravity, Grok, and Pi.
   - Each non-spoken turn attaches our per-run stdio MCP server (`mcp --run <runId>`, carrying the per-run `serverToken`,
     daemon socket, and runner home) in `session/new` and `session/load`. Every workspace tool call therefore flows
     through the server's Tool Gateway with the same per-turn dynamic authorization and approval gates as every other
     brain.
   - Session ids remain persisted in `<runner home>/brain/doubao-chats.json`. Resumed turns call `session/load` while
     suppressing replayed `session/update` notifications until `session/load` completes; if loading fails (for example,
     legacy non-ACP session ids or evicted sessions), the turn transparently starts a fresh ACP session via
     `session/new` with the full system context and `promptFresh` (emitting `session_fresh`).
   - `DoubaoTurnReader` streams `agent_message_chunk` deltas, tracks active tool calls for the silence watchdog (so a
     turn waiting on a workspace approval card is not aborted), suppresses duplicate local `tool_call` events for our
     own Agentes MCP server calls (`agentes / ...` and Doubao's `mcp__acp_<hash>__...` wrapper updates) and empty-IO
     internal discovery hints, and enforces a `chat`-mode breach stop (`tools_not_locked`) if a local CLI tool runs.

2. **Remove `serialDoubaoTurn` completely.**
   - `brain-doubao.ts` removes the runner-wide promise queue (`turnQueue` / `serialDoubaoTurn`) so concurrent turns
     across agents and sessions run in parallel with zero artificial concurrency cap.
   - `apps/server/test/runner/brain-doubao.test.ts` asserts true overlapping execution across concurrent turns as well
     as stdio MCP bridge invocation, `session/load` replay suppression, stale-session fallback, and `chat`/`plan`
     permission isolation.

3. **Enable `workerTools` for Doubao in `packages/engine/src/context.ts`.**
   - Remove the `agent.brain !== "doubao"` exclusion so Doubao agents running in worker context mode receive full
     Agentes tool rules whenever `toolsAvailable` is true.

4. **Strict scope boundary.**
   - Only the Doubao brain path (`brain-doubao.ts`, the Doubao branch of `handlers.ts`, the `doubao` exclusion in
     `context.ts`, and Doubao-specific docs/tests) changes. Other brains (Claude Code, Codex, OpenCode, Antigravity,
     Devin, Grok, Cursor, Pi) and global runner/worker pools remain untouched.

## Consequences

- Agents on the Doubao brain gain parity with all other computer brains: full native workspace tools, per-turn dynamic
  authorization, high-risk approval cards, and unbounded multi-session parallelism.
- Legacy session ids stored in `doubao-chats.json` from the pre-ACP `-p` runner automatically fall back to fresh ACP
  sessions on their next turn without manual migration.
- No wire protocol version bump is required because `brain.turn` already delivers `mcp.token`, `promptFresh`,
  `permissions`, `model`, and `effort` to `kind: "doubao"`.
