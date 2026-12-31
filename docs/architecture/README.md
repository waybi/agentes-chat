# Architecture: where things live

An index for people and coding agents. The exhaustive, subsystem-by-subsystem map is `CLAUDE.md` § "Map"; the
decisions behind the code are in `docs/adr/`. If this page and the code disagree, the code wins: fix this page in the
same change.

## The shape in one minute

agentes.chat is a Slack/Teams-style workspace where people and AI agents work in the same rooms. One Bun process
serves the HTTP API, the WebSocket, the in-process workers and the built web app. PostgreSQL is the only required
service (ADR 0005): no Redis, no queue broker, no separate worker service. Jobs are rows in a Postgres outbox.

Agents think through a **brain**: either a model loop inside the engine, or a coding CLI (Claude Code, Codex, Cursor,
OpenCode, Grok, Antigravity, Devin, Pi, Doubao) running on a connected computer. Every brain sees the same tools, context,
approvals and accounting, because those live in the engine, not in the brain.

Around that process:

- `apps/web`: the Vite + React SPA, served by the server from `WEB_DIR`.
- `apps/mobile`: Expo/React Native, same API.
- `apps/desktop`: a Tauri shell that loads the site itself (ADR 0036), plus the menu bar and "This Mac" bridge.
- the **runner** (`apps/server/runner`): a separate program on every connected computer, talking to the server over an
  outbound WebSocket. It runs brains, the browser, desktops, terminals and commands as the agent's OS user. It is
  compiled and shipped on its own; it is not part of the HTTP server's module graph.

## Layers

| Folder | What it owns | Depends on (workspace) |
| --- | --- | --- |
| `apps/server` | Composition root: boot, HTTP, WebSocket, workers, runner host, Operator API | everything |
| `apps/web` | Screens, routes, web-only state | adapters, analytics, client, i18n, live, ui |
| `apps/mobile` | Phone screens and its own kit (`apps/mobile/src/ui`) | adapters, analytics, client, i18n, live, tokens, ui |
| `apps/desktop` | Tauri windows, menus, native bridges | adapters, client, i18n, ui |
| `packages/engine` | All product rules: runs, context, tools, approvals, memory, routines, missions, mail, wiki, Drive | adapters, db, i18n, live, providers, tokens, ui (pure subpaths only) |
| `packages/client` | Typed API client and React Query hooks shared by the apps | analytics, i18n, live, providers, tokens, ui |
| `packages/db` | Drizzle schema, migrations, query operators, PGlite test database | config |
| `packages/adapters` | The seams to the outside: storage, mail, search, pub/sub, push, crypto, redaction | db |
| `packages/providers` | Model providers, model catalog and prices, plans, embeddings | none |
| `packages/live` | The document/canvas model (Yjs encoding, block ops, Markdown) | none |
| `packages/modules` | The `AgentesModule` interface a deployment can plug into | adapters, config, db, providers |
| `packages/config` | One env schema, `loadConfig`, `bun run docs:env` | none |
| `packages/i18n` | Every user-facing string, 14 locales | none |
| `packages/tokens` | Colors, spacing, accent palette shared by web and phone | none |
| `packages/ui` | The web/desktop kit and its tokens; a few pure rules the engine reuses (`plan-state`, `markdown`, `names`) | i18n, tokens |
| `packages/analytics` | Product analytics tracker shared by the apps | none |
| `packages/setup` | The MIT self-host installer CLI | none |

Rules that keep the layers honest:

- Dependencies point one way. `engine` never imports an app; `db` never imports `engine`; `providers` and `config`
  stay leaves.
- `engine` may read pure subpath modules from `ui` (`@agenteschat/ui/plan-state`, `/markdown`, `/names`), never a React
  component. It imports `ui` for shared rules, not for rendering.
- The edition boundary is enforced: `apps/` and `packages/` never import `ee/` or a Cloud package
  (`bun run check:boundaries`, ADR 0002). Cloud-only behavior is public code switched on by env vars, or a separate
  service.
- A new cross-package dependency is an architecture change: check whether the rule belongs in `engine` instead.

## The two paths

### A person's message

| Step | Where | What happens |
| --- | --- | --- |
| 1 | `apps/server/src/routes/app/chat.ts` | `POST /api/app/organizations/{orgId}/channels/{channelId}/messages`: session, CSRF, validation |
| 2 | `packages/engine/src/messages.ts` (`postPersonMessage`, `insertMessageWithRuns`) | message, parts, mentions and the runs they start in **one SQL statement** |
| 3 | `packages/engine/src/dispatch.ts` | who is woken: mentions, DM, channel lead, router; `agent_runs` rows |
| 4 | `packages/engine/src/outbox.ts` → `apps/server/src/workers.ts` | the job is claimed with a lease (2 min, renewed; 6 h max) and handled |
| 5 | `packages/engine/src/executor.ts` (`executeRun`) | the turn loop: context → brain → tools → transcript, persisted every turn |
| 6 | `packages/engine/src/gateway.ts`, `packages/engine/src/tools/gateway.ts` | every model call and every tool call passes its gate |
| 7 | `packages/engine/src/runs.ts`, `events.ts`, `notices.ts` | state, events over the WebSocket, notices to people |

The run state machine (`agent_runs.status`, transitions in `packages/engine/src/runs.ts`) is
`queued → running → ((waiting_approval | waiting_input) → running)* → done | failed | canceled`. A run in a waiting
state takes no new messages: they get a run of their own (`run-hold.ts`).

### A job

Everything asynchronous is an `outbox` row: routines, pushes, emails, memory consolidation, deletions, widget refreshes,
`thread.compact`. `packages/engine/src/jobs.ts` (`createJobHandlers`) is the table; `apps/server/src/workers.ts` owns the
lanes, the pump and the shutdown. A new job means an entry there, an enqueue call, and a test that drains the outbox.

## The two gateways

**Model Gateway** (`packages/engine/src/gateway.ts`). The only way to a model. Before the call: organization standing,
budget, plan limits, credentials. After it: tokens and cost recorded with `org_id` and `agent_id`. Provider adapters live
in `packages/providers`; keys are encrypted per organization and never reach a client (ADR 0007).

**Tool Gateway** (`packages/engine/src/tools/gateway.ts`). The only way to a tool, on every brain. The listed tools are
the permission: scope, run policy by who is behind the run
(`packages/engine/src/tools/run-policy.ts`), approvals, SQL read-only checks, audit, redaction. A computer brain reaches
the same gateway through the runner's MCP bridge; the runner never decides what a tool may do.

## Where to change what

| You want to… | Start at | Also |
| --- | --- | --- |
| Add or change an app API route | `apps/server/src/routes/app/<area>.ts` | register it in `apps/server/src/app.ts`; add the client call and hook in `packages/client/src/api` |
| Add a job kind | `packages/engine/src/jobs.ts` | enqueue with `outbox.enqueue`; a lane in `apps/server/src/workers.ts`; drain it in a test |
| Add an agent tool | `packages/engine/src/<area>-tools.ts` | `packages/engine/src/tools/run-policy.ts` (who may call it), `packages/engine/src/tools/scopes.ts` (scope), `ToolDefinition` in `packages/engine/src/tools/types.ts`, a gateway test |
| Add a table or column | `packages/db/src/schema/<area>.ts` | `bun run db:generate <name>`; never edit a committed migration |
| Add a screen | `apps/web/src/pages` + `apps/web/src/routes` | a hook in `packages/client`; the phone twin; `apps/web/AGENTS.md` |
| Add a brain | `packages/engine/src/brains` + `apps/server/runner/brain-*.ts` | `BrainKind`, `BRAIN_NAMES`, `CLI_PINS`, protocol version, the runner's handler |
| Add an external service | an interface in `packages/adapters/src` | its env vars in `packages/config/src/schema.ts`, `bun run docs:env`, a module override |
| Change what an agent sees | `packages/engine/src/context.ts` and `packages/engine/src/context/*` | keep the stable prefix first; the prompt cache depends on it (ADR 0050) |
| Change an approval rule | `packages/engine/src/tools/run-policy.ts` | `packages/engine/src/approvals.ts`, `packages/engine/src/approval-rules.ts`, the card in the chat |
| Change a schema decision | `docs/adr/` | a new ADR; never rewrite an accepted one |

## Reading order

1. `README.md`, `CONTRIBUTING.md`: what the product is, how to run it, the checks.
2. This page: the shape.
3. `apps/server/src/start.ts` and `app.ts`: what boots, what is mounted.
4. `packages/engine/src/messages.ts` → `dispatch.ts` → `executor.ts`: one message, one run.
5. `packages/engine/src/gateway.ts` and `packages/engine/src/tools/gateway.ts`: the two gates.
6. `CLAUDE.md` § "Map", the line for the subsystem you are touching, then its ADR.

## Invariants an agent must not break

- PostgreSQL is the only required dependency; jobs are the outbox, not Redis (ADR 0005).
- Every tenant-owned table has `org_id`; a test enforces it (`packages/db/test/schema.test.ts`).
- Model calls go only through the Model Gateway; keys never reach a client.
- Tool calls go only through the Tool Gateway; a tool that is not listed is not allowed.
- Committed migrations are immutable; a fix is a new migration.
- Env vars only in `packages/config/src/schema.ts`, then `bun run docs:env`.
- The edition boundary: no `ee/` or Cloud import under `apps/` or `packages/` (ADR 0002).
- Every file is public: no internal planning ids, private docs or real people's data.
- A new architecture decision gets an ADR.
- Tests run on in-memory PGlite and fakes: no Docker, no local Postgres, no `.env`, no network.

## Verify before you call it done

```sh
bun test path/to/the.test.ts     # one file at a time; CI runs the whole suite
bun run typecheck
bun run lint
bun run check:boundaries
bun run ci:local                 # most of CI, on this machine
```

`bun run smoke` checks a real environment; `bun run eval:*` are the model-behavior evals, not unit tests.

## Where the detail is

- `glossary.md`: product/UI words (English and pt-BR) mapped to the code domains they mean, and the tempting wrong ones.
- `recipes/`: checklists for changes that cross packages or apps (starting points, paired seams, verification commands).
- `multi-agent-collaboration.md`: how agents wake each other, ask, hand off, and stay bounded, with the sequence diagram
  (`multi-agent-sequence.svg`).
- `CLAUDE.md` § "Map": the exhaustive file-level map, subsystem by subsystem.
- `docs/adr/README.md`: all decisions, numbered, with a one-line summary each.
- `apps/<name>/AGENTS.md` and `packages/ui/AGENTS.md`: the rules for those folders, each naming its check.
- `apps/server/AGENTS.md`, `packages/engine/AGENTS.md`, `packages/db/AGENTS.md`: the three backend folders that had no
  local guide.
- `docs/design/`: the design system and its parts.
- `pglite-to-pg-migration-and-work-settlement.md`: PGlite → PostgreSQL JSON/JSONB cast rules and double-encoding
  verification (`scripts/migrate-pglite-to-pg.ts`), and `agent_works` plan settlement guards and failure logging
  (`packages/engine/src/works.ts`, `packages/engine/src/executor.ts`).
- `docs/adr/0352-doubao-acp-mcp-bridge-and-concurrency.md`: Doubao CLI ACP v1 native MCP tool bridge, `workerTools` parity, and removal of the runner-wide `serialDoubaoTurn` concurrency queue.
- `docs/adr/0353-concurrency-and-opencode-upstream-realignment.md`: Antigravity 6-slot defaults (engine sign-in cap and runner slot pool) with the human VIP reservation, OpenCode runner/engine revert of #673 single-run limits to upstream (ADR 0345 effort and `OPENCODE2_SILENCE_MS` kept), unchanged background 3/10 concurrency (`works.ts`/`schema.ts`), and operational 4310 pool tuning.
