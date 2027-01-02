# 0354. The Gemini App brain: geminidock worker turns, a stable MCP meta-tool bridge, and full workspace tools

- Status: Proposed
- Date: 2027-01-02
- Extends: ADR 0032 (agent engine brains), ADR 0043 (tools and context on demand), ADR 0053 §3 (permission profiles),
  ADR 0137 §4 (the team's right hand), ADR 0143 (the Antigravity brain and its Google plan warning)
- Code (planned): `packages/adapters/src/machine-protocol.ts`, `packages/engine/src/brains/{types,codex,select}.ts`,
  `packages/engine/src/brain-settings.ts`, `apps/server/runner/brain-gemini-app.ts` (new),
  `apps/server/runner/gemini-app-bridge.ts` (new), `apps/server/runner/handlers.ts`,
  `apps/server/runner/executors.ts`, `packages/client/src/lib/{brain-picker,no-ai,ai-choice,brain-advanced,machines}.ts`,
  `apps/web/src/pages/agent/brain/*`, `apps/mobile/src/features/ai/*`, `packages/i18n/src/locales/*`

## Context

The workbench's main computer brain for Google accounts is the Antigravity CLI (ADR 0143), thinking with a Google AI
Pro, Ultra or Gemini Enterprise plan. That plan is finite: its five-hour and weekly windows run out. The same Google
account also holds a Gemini app (the macOS `/Applications/Gemini.app`), whose usage quota is a separate, usually much
larger pool. The official Gemini API is billed separately and is not the Gemini app quota: Google's AI plans page says
subscription benefits for developers apply inside Google AI Studio only, and direct API use with an API key or an
external application is billed and managed separately. There is no official API for the Gemini app's quota.

The owner asked for a complete Gemini App brain that uses that separate quota **and** keeps every workbench capability
(workspace tools, approvals, streaming text, sessions, cancellation, quota recognition, UI), not a reduced first slice.

What exists on the Mac today (an external local driver, `geminidock`, not shipped in this repository):

- It drives `/Applications/Gemini.app` task mode in the background through macOS Accessibility, and exposes an
  asynchronous **worker protocol**: `worker submit` / `followup` / `status` / `events` / `cancel` / `list`, with
  `run.created` → `run.queued` → `run.dispatch_started` → `run.running` → terminal states
  `succeeded | partial | failed | cancelled | timed_out`. A worker keeps a Gemini conversation (`conv_id`) across runs;
  each run belongs to a project folder mounted in Gemini.app and hands work back through
  `<cwd>/.gemini-task/<task>/result.md`, ending with a unique done token (`<<GEMINIDOCK_DONE:<run_id>>>`).
- It manages a pool of idle Gemini conversations per connected folder (`pool-free`, `ensure-pool`), verifies folder
  mounts (`resolve-mount`), installs background confirmation-card approval (`--auto-approve wide|strict|off`), and
  reports readiness (`check`), including Accessibility permission, the signed-in account and connected folders.
- Gemini App 1.159.4.1815 reads MCP servers from `~/.gemini/config/mcp_config.json`. Entries in that file can be
  Streamable HTTP (`url` + `headers`, as a working local connector already uses) or stdio (`command` + `args`).
  In task mode the model receives a local connector's tool table only when the message @-mentions that connector
  (proven: a local connector is invoked through `@<connector>`; plain text did not reliably attach its tools).
  On Gemini App 1.153.4 some accounts kept the server-side experiment flag `user1_enableLocalMcpDirectTools` off and
  task mode did not inject local MCP tools at all; the 1.159.4.1815 mention behaviour supersedes that observation.
- Two hard limits seen in real runs: (a) tool registration fails with `RegisterDevice code=13` when a connector
  exposes many large tools (25 tools, ~55 KB of definitions failed; a cleaned 17-tool, ~9.6 KB set registered);
  (b) the Gemini App MCP client timed out on a synchronous 60-second tool wait (`CLIENT_TIMEOUT`), while a 12-second
  wait returned `running` and polling later worked.
- Gemini App task-mode subagents do not inherit the parent's local MCP tools or client-connected folders
  (recorded failure in a previous history audit). Tool work must stay in the main agent.

What exists in the workbench:

- `brain.turn` (protocol 8) streams `brain.event` frames (`text_delta`, `note`, `done`, `error`, …) and ends with
  `brain.done`. Computer brains are selected by `BrainKind`, gated on runner protocol numbers, reported in
  `hello.executors`, and toggled in `RunnerTools`.
- Every CLI brain receives our per-run MCP server as `agentes-runner mcp --run <runId>` (token from the turn request,
  socket from the runner). Tool calls pass through the runner daemon to the server's Tool Gateway, which applies
  scopes, schema validation, checks, approvals and run steps. ADR 0043 presents large tool sets as a directory:
  the run's tool list carries `find_tools` / `use_tool`, and the gateway `resolveCall` accepts **any granted tool by
  its exact name**, even when the tool is not listed.
- Existing brains combine these pieces without needing a new gateway path: Antigravity receives our MCP server through
  its own config file; Codex/OpenCode/Cursor/Grok/Doubao receive stdio or HTTP bridge entries.
- Anthropic's harness drops tools whose definitions exceed its budget; the Antigravity runner marks at most 52 KB of
  our tool definitions because a larger list (about 12,000 tokens, 62 KB) lost tools. A Gemini App connector cannot
  take the full per-run list directly.

The Google consumer terms warning applies exactly as for Antigravity (ADR 0143 §7): Google says wrapping a personal
plan in third-party agents is not supported under consumer plans and can lead to suspension. The owner accepted that
warning for Antigravity with a plain note at the point of connection; the same note applies here, in all 14 languages.

## Decision

### 1. A new computer brain, `gemini_app`, protocol 131

- Add `GEMINI_APP_PROTOCOL = 131` (the next free number; the highest is Doubao's 130) and `"gemini_app"` to
  `BrainTurnRequest.kind`. `BrainKind`/`ComputerBrainKind`, `BRAIN_NAMES` ("Gemini App"), `BRAIN_PLAN_NAMES`
  ("Gemini App"), `isComputerBrain` and `brainRunsOn` (macOS only) learn the kind.
- **No AccountKind.** The Gemini app uses the Mac's own signed-in Google account; the workbench cannot switch it per
  agent. `account` is never sent; the UI groups the brain under the existing Gemini plan choice. No per-account quota
  meter and no account rotation (Google's FAQ forbids rotating Gemini accounts; ADR 0143 consequences already say so).
- `hello.executors.gemini_app` reports `RunnerExecutorInfo` plus `{ appVersion, signedIn, account, connectedFolders,
  slotsFree, connector: "ready" | "missing" | "stale", axPermission }`. Detection runs `geminidock check --json`
  cached for 30 seconds. `RunnerTools` gains `gemini_app?: boolean`; the computer's tool switch can turn it off.
- Availability reasons: `runner_old` (protocol < 131), `system` (not macOS), `gemini_app_missing` (driver or app
  absent), `gemini_app_not_ready` (Accessibility denied, not signed in, or a version below the pinned floor),
  `tool_off`; in `chat` mode the option is unavailable (see §8). An agent stores the brain kind as its usual text
  column; no database migration.
- `brain.steer` answers `unsupported` (the Gemini app cannot take mid-turn steering). `effort` and `model` are
  meaningless and ignored.
- Engine and runner gate every turn: `GEMINI_APP_PROTOCOL` in `select.ts`/`brain-settings.ts`, `cliOption`-style
  availability with the `gemini_app` executor check, protocol mapping in the runner's `doCodexTurn` dispatch.
- Client: add a second option under the Gemini plan choice, "Gemini App (this Mac)", without an account picker; the
  existing `MachineAccountKind` stays unchanged (it describes login accounts). Where plan-level warnings are shown for
  Antigravity (ADR 0143 §7), show the same warning for Gemini App. Web and phone both change; all 14 locales get the
  strings. The computer page shows the executor state and the tool switch.

### 2. One turn is one geminidock run

`apps/server/runner/brain-gemini-app.ts` (new) implements the turn:

| Step | Action | Limit / failure |
| --- | --- | --- |
| Preflight | cached `geminidock check --json`: Accessibility, app version, signed in, connector state | `gemini_app_not_ready` |
| Mount | `geminidock resolve-mount --dir <cwd> --json`; accept `folder_mode` `exact` or `parent` | `gemini_app_unmounted` with the connect-folder instruction |
| Slot | `geminidock pool-free --dir <cwd> --json` (files only, milliseconds); when zero, `geminidock ensure-pool --dir <cwd> --min-idle 1 --max-create 1 --json` (never `--allow-folder-menu`, so no focus-stealing dialog) | `gemini_app_no_slot`, retryable |
| Connector | when `connector != ready`: `geminidock setup-connector agenteschat --url http://127.0.0.1:18767/mcp` (idempotent config merge, backup, app restart); wait ready ≤10 s | `gemini_app_connector_restarting`, retryable |
| Lease | per-Mac FIFO lock at `<runner home>/brain/gemini-app.lock`, one active turn; wait up to 10 minutes | `gemini_app_busy`, retryable |
| Pointer | write `<runner home>/brain/gemini-app-current-run.json` (0600) with `{ engineRunId, agentId, token, socketPath, runnerHome, profile, asks, branches, cwd, expiresAt }` | — |
| Brief | `<runner home>/brain/gemini-app-briefs/<engineRunId>.md` (0600): fixed instruction header + `req.system` on a fresh conversation + `req.prompt` (or `promptFresh`) | — |
| Submit | fresh conversation: `geminidock worker submit --dir <cwd> --brief <brief> --conv-title <title ≤28 chars> --timeout <minutes> --poll 2 --auto-approve strict --mention agenteschat --idempotency-key gemini-app-<engineRunId> --json`; continuation: `geminidock worker followup --dir <cwd> --worker-id <w> --brief <brief> --timeout <minutes> --poll 2 --auto-approve strict --mention agenteschat --json` | 10 s; a lost conversation forgets the mapping, opens a new worker with the system context, emits `session_fresh` |
| Monitor | every 2 s `geminidock worker status --run-id <r> --with-events --json`; emit a heartbeat `note` at most every 3 s (`thinking`, `tool` while awaiting approval/host execution, `writing` while result.md grows); tail the run's `result_path` every 1 s and emit `text_delta` (≤8 KB each, holding back a partial done token across reads) | turn ceiling `req.maxTurnMs` (default 60 min) mapped to `--timeout` minutes, minimum 1 |
| Finish | read `run.result_text` / result.md, strip the done token, emit `done { text, session, timings }`; empty result is `gemini_app_empty_result` | 2 s |
| Cleanup | delete the pointer only if its run id matches, kill the bridge child, release the lock and the pool slot, append metrics, save `sessionId → { workerId, convId, cwd, lastRunId }` atomically to `<runner home>/brain/gemini-app-chats.json` (0600) | — |
| Cancel | on `AbortSignal`: `geminidock worker cancel --run-id <r>`, wait for terminal ≤10 s, then clean up; report `cancelled` as Antigravity does | best effort |

Brief header rules: the final reply goes into `.gemini-task/<task>/result.md` and ends with the given done token; all
workspace actions go through `agenteschat_find_tools` / `agenteschat_use_tool` / `agenteschat_result`; do not use
subagents for tool work (they lack the connector's tools). The runner never puts agent secrets in the brief. It also
ensures `<cwd>/.gitignore` ignores `.gemini-task/` when the folder is a git repository and the line is missing.

Session recovery: the session key is the workbench `sessionId`. A changed `cwd` starts a new worker. Before a turn,
a mapped `lastRunId` that is not terminal is cancelled or waited for (≤5 min) before continuing; this covers a runner
restart while geminidock's supervisor kept the run alive.

State to brain event mapping:

| geminidock `run.status` | brain outcome |
| --- | --- |
| `queued`, `running`, `awaiting_approval`, `host_executing`, `quality_checking` | keep polling + heartbeat |
| `succeeded` | `done`, text from result.md without the done token |
| `partial` | `done` with a `partial` note |
| `timed_out` | `error gemini_app_timeout`, retryable |
| `failed` | by `error_code` / error words: quota → `plan_limit`; lost conversation → rebuild once; driver/app → `gemini_app_not_ready`; otherwise `gemini_app_failed` |
| `cancelled` | `error code:"cancelled"` as other brains |
| stuck in `awaiting_approval` >2 min on a Gemini-side card | `gemini_app_blocked`, retryable, message says where to click |

Metrics go to `<runner home>/brain/gemini-app-metrics.jsonl` with per-turn timings, counts and error codes (no
content): this is the evidence for the budgets in §10.

### 3. Workspace tools through a stable MCP meta-tool bridge

A bridge inside the runner daemon exposes **three fixed tools** to Gemini App through a local Streamable HTTP MCP
server (`127.0.0.1:18767/mcp`, loopback only, Host/Origin allow-list, Bearer token from
`<runner home>/gemini-app-bridge.token` 0600, 256 KB request cap, 120 req/min). The connector is registered once in
`~/.gemini/config/mcp_config.json` as `agenteschat` (`url` + `Authorization: Bearer …`, the same shape as the working
local connector). Fixed 3 tools forever:

| Tool | Input | Behaviour |
| --- | --- | --- |
| `agenteschat_find_tools` | `{ query, limit? }` | Search the current run's tools: if the run's presented list contains the workbench's own `find_tools`, forward the query to it (it searches tools folded behind the directory too); otherwise BM25 over the presented list. Returns name, description (cut 300 chars) and a compact schema (≤1,500 chars; best match up to 9,000, like ADR 0043). |
| `agenteschat_use_tool` | `{ tool, arguments, wait_seconds? }` | Send `tools/call` to the run's `agentes-runner mcp --run <engineRunId>` child process; wait `wait_seconds` (default 8, max 10); return the result text/isError when done, else `{ status: "running", job_id }`. |
| `agenteschat_result` | `{ job_id, wait_seconds? }` | Wait ≤10 s for the job: `running`, `completed` with the result, or `failed` with the error. |

Why a fixed meta-tool surface rather than listing the run's tools natively:

1. **Registration budget.** Gemini App rejected 25 large tools (~55 KB) with `RegisterDevice code=13`; 17 cleaned tools
   (~9.6 KB) registered. A workbench run's tool list can reach ~52 KB (ADR 0143's addendum measured this on
   Antigravity). Three small fixed schemas always fit.
2. **Tool-table lifetime.** Gemini App reads the connector list at app start; it cannot see a per-turn tool list change.
   A fixed list is identical for every agent and every run.
3. **No capability loss.** The server gateway resolves any granted tool by exact name (`resolveCall`: `all.has(name)`),
   and the workbench's `find_tools` / `use_tool` pair already covers tools hidden by ADR 0043's on-demand directory. The
   bridge's find forwards to that pair and its use calls the gateway directly, so permissions, schema validation,
   approvals and run steps are exactly the same as a native call. Unauthorised names get the gateway's own refusal.
4. **Client timeout.** A synchronous 60 s tool wait hit Gemini App's `CLIENT_TIMEOUT`; 12 s returned `running` and
   polling worked. The 10 s server-side wait plus `agenteschat_result` polling fits the observed client behaviour, and
   approval waits (minutes) become job polling.

Bridge mechanics:

- Always the same three tools; with no active turn or an expired pointer every call returns a clear error text
  ("No agenteschat turn is active on this computer"), so other Gemini conversations cannot use workspace tools.
- Each request reads the pointer file (0600). It lazily spawns or reuses one child
  `[...runner mcp command, "mcp", "--run", engineRunId]` with env `AGENTES_MCP_TOKEN`, `AGENTES_MCP_SOCKET`,
  `AGENTES_RUNNER_HOME`, `AGENTES_MCP_PROFILE`, `AGENTES_MCP_ASKS`, `AGENTES_MCP_BRANCHES` from the pointer; a pointer
  whose run id changes restarts the child; a missing pointer kills it.
- Jobs live in memory keyed by a ULID: tool, arguments, started time, status, result; kept 10 minutes or until the turn
  ends. After a bridge restart a poll answers with an explicit unknown-job error (read tools are safe to retry).
- Tool results returned to Gemini App are capped at 24 KB of text with a truncation note. Bridge logs hold tool names,
  durations and states only — never arguments or results.
- Bridge `find_tools` forwards to the server `find_tools` when present because that is the only path that lists tools
  hidden behind the on-demand directory; the gateway accepts the hidden tool name on the next call.

Connector setup and confirmation cards:

- A new geminidock subcommand `setup-connector <name> --url <url>` merges the entry into
  `~/.gemini/config/mcp_config.json` idempotently: backup `.bak`, keep every existing server, force file mode 0600,
  restart Gemini.app in the background when the file changed and the app is running, wait ready. `--remove` restores
  the previous file. The runner invokes it in preflight when the connector is missing or stale.
- The first local MCP tool call in Gemini App raises a confirmation card. The `strict` auto-approve table learns the
  local-MCP card's "Always allow" / "Allow" buttons. If the card cannot be auto-clicked, the run emits note
  `awaiting_approval` and after 2 minutes ends `gemini_app_blocked`; it never silently hangs. The setup probe may also
  click "Always allow" once by hand.

### 4. `@agenteschat` mention automation (geminidock change)

Task mode only reliably attaches a local connector's tool table when the message contains an `@connector` mention
(proven on 1.159.4.1815). geminidock's prompt sender writes composer text with `AXValue`, which does not trigger the
mention suggestion list. Changes:

1. `ax_helper.swift` and `gemini-app-run` add `--mention <name>` to `dispatch` and `continue-conv`: focus the composer,
   type `@agenteschat` with keyboard events, poll the accessibility tree ≤3 s for the suggestion row, select it,
   verify the composer contains the mention, paste the remaining prompt through the clipboard (preserving the mention
   token), verify, press Send. On failure return `mention_unavailable`; the runner maps it to
   `gemini_app_mention_failed` — never send without the mention silently.
2. Every prompt sent by the brain carries the mention (both submit and followup).
3. The connector name is the fixed `agenteschat`.

### 5. Streaming, quota and usage

- **Streaming.** While the run is active, tail `result_path` every second; emit `text_delta` for appended bytes with a
  small hold-back buffer for a partially written done token; stop tailing if the file shrinks or rotates. The final
  `done` text is re-read from the file and is authoritative.
- **Heartbeats.** The existing 3 s throttler emits `note` lines with the ADR 0143 format
  (`heartbeat phase=… elapsed=…s`): `thinking` while queued/running, `tool` while awaiting approval or host execution,
  `writing` while result.md grows.
- **Usage.** Gemini App does not report tokens. Emit no `usage` event; cost stays zero; the UI says Gemini App usage is
  not readable here.
- **Quota detection.** geminidock gains a `limit-check` accessibility probe over Gemini window text with a configurable
  phrase list (`You've reached your limit`, `limit resets`, `usage limit`, `已达上限`, `额度已用完`, `限额`). It runs
  when dispatch fails, when a run ends without a done token, and at most every 60 s while a run makes no progress. On a
  match the run ends with `error_code: "plan_limit"`, `error` holding the app's words; reset time is only included when
  the words give one. The runner maps it to `error { code: "plan_limit", cause: "quota", retryable: true }`.
  When a run fails for an unknown reason the visible window text (redacted, ≤2 KB) is attached to the error so a new
  quota wording is actionable and the phrase list can be extended.

### 6. Permissions and modes

- `work`: the bridge child runs with `AGENTES_MCP_PROFILE=work`; the app's own file tools work in the mounted folder;
  `--auto-approve strict`.
- `plan`: the bridge child runs with `AGENTES_MCP_PROFILE=plan`, so the gateway refuses writes and approvals are read
  only. Gemini App's own file tools cannot be hard-locked; the brief instructs read-only, and the UI notes that plan is
  advisory for the app's own commands (unlike a CLI's `--mode plan`).
- `chat` (the team's right hand, ADR 0137 §4) and `files`: **not offered**. The right hand's invariant is that the
  brain only reaches our server's tools; Gemini App always keeps its own built-in tools, so the invariant cannot be
  guaranteed. The engine hides the option in `chat` mode and the runner refuses `gemini_app_mode_unsupported`.
- Approval and scope behaviour for workspace tools is the Tool Gateway's own — nothing bypasses it.

### 7. Security and data

- Pointer, briefs, tokens, session map and connector config are 0600. The bridge listens on loopback with a Bearer
  token and Host/Origin checks; no LAN or public listener is added; no new LaunchAgent (the bridge runs inside the
  existing runner daemon).
- One active `gemini_app` turn per Mac (file lock + pointer), so a tool call can only ever act for the current run;
  pointer clearing is compare-and-delete on the run id.
- Briefs do not include agent secrets; `.gemini-task/` is ignored in git; the connector config is backed up and
  removable; the bridge does not log arguments or results.
- The Google consumer-plan warning is shown wherever the brain or the connection is chosen (same copy as ADR 0143 §7,
  14 locales).

### 8. geminidock changes

| Change | Where | Verification |
| --- | --- | --- |
| `--mention <name>` on `dispatch`/`continue-conv` | `ax_helper.swift`, `gemini-app-run` | real app: mention typed, selected, read back; failure returns `mention_unavailable` |
| `check --json` | helper check output | unit + real app |
| `setup-connector` (merge, backup, 0600, `--remove`, app restart) | `gemini-app-run` | unit tests for merge/idempotency/mode/backup |
| `limit-check` probe and `run.plan_limit` event | `ax_helper.swift`, `worker_protocol.py` | phrase fixtures + real exhausted account or injected phrase |
| `worker submit/followup --mention` passthrough | `gemini-app-run` | worker JSON assertions |
| Docs (`docs/network-mcp.md` status note, new brain page) | geminidock docs | — |

### 9. UI and status

- Under the Gemini plan choice, "Gemini App (this Mac)" with its mark; no account picker; the warning note; a note
  that usage is not readable and that `plan` is advisory for the app's own commands.
- Unavailability reasons surface like other brains (`runner_old`, `system`, `gemini_app_missing`,
  `gemini_app_not_ready`, `tool_off`); the computer page shows `appVersion`, signed-in state, connected folders,
  `slotsFree` and connector state.
- All strings in the 14 locales; web and phone change together (repo rule). No DB migration.

### 10. Performance budgets (gates, measured from `gemini-app-metrics.jsonl`)

| Measure | Target |
| --- | --- |
| cached hello probe (`check`) | ≤50 ms; uncached ≤2 s (30 s TTL) |
| preflight (`resolve-mount` + `pool-free`) | p95 ≤1.5 s |
| `ensure-pool` when no free slot | p95 ≤8 s |
| `worker submit` returning a run id | p95 ≤1.5 s |
| terminal state → `done` event | ≤3 s (2 s poll + 1 s buffer) |
| result.md append → `text_delta` | ≤1.5 s |
| heartbeat | one `note` every 3 s |
| bridge first use (child spawn + `tools/list`) | ≤800 ms; later calls ≤300 ms overhead |
| bridge synchronous wait cap | 10 s (about one fifth of the observed ~60 s client timeout) |
| concurrency | one turn per Mac; queue wait cap 10 min; then `gemini_app_busy` |
| runner memory | ≤2 MB stream buffer, ≤200 jobs, ≤24 KB per tool result returned |

### 11. Test matrix

Unit and integration (Bun, fake geminidock and fake MCP child, no real app):

- Protocol: 131 gate, request kind, executor fields, `RunnerTools.gemini_app`, old runner `runner_outdated`.
- Engine selection: availability (`system`, `gemini_app_missing`, `tool_off`, `runner_old`), `chat` hidden,
  names/plan labels, empty model list.
- `brain-gemini-app` with a fake geminidock script: submit/followup arguments (include `--mention` and the idempotency
  key), all state transitions, heartbeat cadence, delta streaming (including a split done token), done text, session
  map/expiry/cwd change/`session_fresh`, cancel, queue and lock, pointer write/clear, `plan_limit`, `gemini_app_blocked`,
  recovery after a stale run.
- Bridge: MCP over HTTP auth, Host/Origin refusal, no-pointer refusal, pointer switch restarts child, all three tool
  semantics, wait cap, job polling, unknown/unauthorised tool pass-through, 24 KB truncation, concurrent calls, child
  environment assertions.
- geminidock (Python/Swift): `--mention` passthrough, `setup-connector` merge/idempotency/0600/backup, limit phrases,
  `check --json` shape.

Real-Mac end-to-end gate (must all pass):

1. setup-connector writes the config, restarts the app, helper inserts and selects `@agenteschat` (AX assertion), the
   confirmation card is approved.
2. Task mode calls `agenteschat_find_tools` and gets the tool list.
3. A fast tool (`run_code` echo) returns directly within 10 s through `agenteschat_use_tool`.
4. A slow tool (≥60 s or approval-gated): `running` → approval card appears → a person approves → `agenteschat_result`
   returns the result.
5. A denied approval returns the gateway's refusal text; the model continues.
6. Real calls for `create_issue`, a spreadsheet tool and a browser tool succeed and appear in run steps and audit.
7. An agent with many tools reaches a hidden tool through `find_tools` / `use_tool`.
8. Simulated or real quota exhaustion yields `plan_limit`; no reset time is invented.
9. A second turn queues; while one run is active another Gemini conversation calling the bridge is refused (no
   cross-run leak).
10. App restart, runner restart, network drop, and cancel each reach a defined terminal state with lock and pointer
    cleaned.
11. Streamed deltas match the final `done` text after normalisation (10 samples).
12. File modes are 0600, `.gemini-task` is ignored, briefs hold no secrets, the bridge refuses requests without a token.

Quality commands: `bun run typecheck`, `bun run lint`, `bun run check:boundaries`, targeted `bun test` files, and
`bun run ci:local`.

### 12. Rollout and rollback

- Pilot on one Mac, then metrics gates (20 turns: failure rate ≤5 %, tool-call success ≥99 %, no
  `gemini_app_mention_failed`, no cross-run access) before other Macs.
- Observability: `gemini-app-metrics.jsonl`, bridge call metadata, `executors.gemini_app` in hello, UIs read hello.
- Rollback: turn off the computer's `gemini_app` tool switch (option disappears), move agents to another brain,
  `geminidock setup-connector agenteschat --remove` restores the MCP config and restarts the app, and an engine/runner
  rollback simply hits `runner_outdated`. No schema changes, no migrations.

### 13. Phase 0 probe gates (before code)

1. **Mention (P1):** helper types `@agenteschat` → suggestion row appears and is selectable → composer read-back →
   send → the bridge logs `tools/list`. Fallback if key events fail but writing `@agenteschat` with `AXValue` and
   sending resolves the mention in 5 of 5 runs: use literal insertion. If both fail: enable the file-queue fallback —
   `<cwd>/.agentes/queue/<id>.json` requests and `<cwd>/.agentes/out/<id>.json` replies polled by the runner every
   100 ms, driven by a CLI helper in the brief (`python3 .agentes/bin/agenteschat-tool use …`), with the same three
   operations and gateway permissions and no MCP/mention dependency.
2. **Bridge (P2):** `tools/list` and a real `find` / `use` / `result` round trip work from task mode; the confirmation
   card is auto-approved.
3. **Approval round trip (P3):** a 60 s-plus tool with a workbench approval card completes through polling.
4. **Quota wording (P4):** capture the exhausted-account window text once and finalise the `limit-check` phrase list.
5. **Versions (P5):** record Gemini.app, geminidock and helper versions; pin the minimum supported app version
   constant used by `gemini_app_not_ready`.

## Consequences

- An agent can think with the Mac's Gemini app quota while keeping every workbench capability: workspace tools through
  the Tool Gateway (scopes, approvals, audit, run steps), streaming text, sessions, cancellation, queueing, quota
  recognition and the usual UI states. Other brains are untouched; no migrations; the bridge adds no listening surface
  beyond loopback.
- Limits that stay, stated in the UI and here: `plan` is advisory for Gemini App's own file tools (hard only for the
  gateway tools); `chat` and `files` modes are not available; token usage is unknown and there is no usage meter;
  group/platform is macOS only; personal Google plans carry Google's own warning (same as Antigravity).
- Build order: protocol and runner executor, bridge and geminidock changes, engine selection and client UI, tests and
  the real-Mac gate. Phase 0 runs first and chooses the mention path (or its file-queue fallback) with evidence.

## Rejected alternatives

- **Expose the run's tools natively to Gemini App.** Fails the registration budget (`code=13` at 25 tools/~55 KB) and
  the connector list is read at app start, while the run's list changes per agent and per turn.
- **Use the workbench's remote MCP `/mcp` front door for workspace tools.** That server's tools are the six
  `send_to_agent`/`wait_for_reply` family, not the run's gateway tools; it is the wrong surface.
- **Give Gemini App an API key instead.** That is the separately billed Gemini API, not the Gemini app quota; the
  owner's constraint is the app quota.
- **Drive gemini.google.com through a browser.** The consumer web app disallows automated access (robots and terms)
  and the Antigravity terms warn about account challenges; the desktop app on the Mac with the owner's signed-in
  session is the same class of tenant risk, disclosed with the same warning as ADR 0143 §7.
- **Text-only relay through result.md without a tool bridge.** It works but each tool call costs an extra
  conversation round trip (minutes); kept only as the Phase 0 fallback (file queue), not the design.
- **Per-agent Gemini accounts / rotation.** No workbench account kind; Google forbids Gemini account rotation on
  consumer plans (ADR 0143 consequences).

## Addendum (2027-01-02): implementation landed

Built in this repository: protocol 131 (`GEMINI_APP_PROTOCOL`, brain kind, executor info, tool switch, error parsing),
`apps/server/runner/brain-gemini-app.ts` (preflight, lock and pointer, submit/followup, heartbeat, result tailing,
cancel, conversation recovery, quota mapping), `apps/server/runner/gemini-app-bridge.ts` (the loopback three-tool MCP
bridge with the `agentes-runner mcp --run` child and async jobs), engine selection and availability (`gemini_app` on
macOS, no account, `not_for_chat` in chat mode), the executor probe, the web row under the Gemini plan group, i18n in
all locales, and tests (`apps/server/test/runner/brain-gemini-app.test.ts`,
`apps/server/test/runner/gemini-app-bridge.test.ts`, `packages/engine/test/brain-gemini-app.test.ts`).

Built in the local geminidock companion (a separate repository): `check --json` (app version, sign-in, Accessibility,
connected folders, idle slots, connector and token state), `setup-connector` (idempotent merge of the `agenteschat`
connector into `~/.gemini/config/mcp_config.json`, backup, 0600, app restart), `--mention` plumbing for worker runs
and dispatch/continue-conv (typed `@agenteschat` + suggestion selection + clipboard prompt paste), and `limit-check`
(window text probe for the usage-limit notice).

The real-Mac end-to-end gate of §11 (a live task-mode turn calling the bridge tools and an approval round trip)
remains the smoke check on the owner's Mac; all unit and integration tests are green.
