# apps/server: the composition root

The Bun process: HTTP, WebSocket, in-process workers, the machine hub and the Operator API. It wires things together.
Product rules live in `packages/engine`; a route that decides something the engine could decide is in the wrong place.

## Boot

`src/start.ts` (`startServer`) does it in this order: config → database → migrations → adapters and module overrides →
HTTP + WebSocket → workers. `src/main.ts` is the entrypoint and also carries the one-shot subcommands: `migrate`,
`setup`, `telemetry`, `password-link`.

- Startup work belongs in `start.ts`, not in module top-level side effects: tests import the app without booting a
  server.
- `src/engine.ts` (`buildEngine`) is where `EngineDeps` is assembled and the computer brains are registered. A new
  engine dependency is wired there, not constructed inside a route.
- Shutdown is wired in `start.ts` too: workers, sockets and the database close in order.

## HTTP

`src/app.ts` (`createApp`) mounts the app API, Better Auth (`/api/auth/*`), the public webhooks and the built SPA from
`WEB_DIR`. The Operator API is a second listener of its own (`src/operator/app.ts`, `serveOperatorApi`), never a route
on the public port.

Route files live in `src/routes/app/<area>.ts`. Follow the shape of an existing file:

- `createAppRouter(deps)` from `src/routes/app/context.ts` gives the CSRF check (state-changing requests must come from
  our origin and be JSON) and the shared validation hook.
- `createRoute` from `@hono/zod-openapi`: a zod request schema and a zod response schema, a `tags` entry and a
  one-line `summary`. The OpenAPI document at `/api/openapi.json` is generated from these.
- `requireSession(deps.auth)` on the router, then `OrgParams` for `{orgId}`. Authorization is the engine's
  (`getMembership`, `can`, `requirePermission`); a route does not invent its own rule.
- Errors through `apiError` and the domain-error mapping in `http/errors.ts`, never a bare `c.json({error})`.
- A new route file is registered in `app.ts` with `api.route("/app", …)`; a route that is not registered does not exist.

Body limits: `http/body-limit.ts` caps every `/api/*` body at 8 MiB. A route that takes more (uploads, imports,
webhooks, the git proxy) gets its own line in `LIMITS` or `OWN_LIMIT` there, before the route reads the body.

Long work never runs inside the request. Enqueue an outbox job (`wakeWorkers` for latency) and answer with the id.

## Realtime

`src/realtime/ws.ts`: `/api/ws?orgId=`, one subscription per channel, events from `packages/engine/src/events.ts`.
`src/realtime/` also holds the machine sockets, the browser frame sockets, the live-document sockets and the desktop
streams. Cross-replica fan-out goes through the `PubSub` adapter, never through process memory alone.

## Workers

`src/workers.ts` (`startWorkers`) owns the outbox pump, the lanes, the periodic sweeps and the lease recovery. Job
handlers are `createJobHandlers` in `packages/engine/src/jobs.ts`; the server only supplies the runtime (database,
adapters, gateway). A new recurring sweep is registered here and gets a test that runs it once.

## Runner

`runner/` is a separate program (`runner/main.ts`, compiled with `bun build --compile`), shipped inside the desktop app
and as a download. It talks to the server over an outbound WebSocket using the protocol in
`packages/adapters/src/machine-protocol.ts`.

- It must not import `apps/server/src` or `packages/engine`. It speaks the protocol, nothing else.
- It runs as the agent's OS user and never decides permissions: the Tool Gateway lists and allows; the runner executes.
- A new machine operation means a protocol version bump, a handler in `runner/handlers.ts`, and the server side in
  `packages/engine` (or `src/`), with a test on both ends.

## Operator API

`src/operator/*`, served by `serveOperatorApi` on its own listener (`OPERATOR_API_PORT`), only with
`OPERATOR_API_TOKEN`. Three tokens: full, read-only (`OPERATOR_API_READ_TOKEN`, GET/HEAD outside `/review/`) and reveal
(`OPERATOR_API_REVEAL_TOKEN`, POST under `/reveal/` only). Reads are facts, never content or secrets; content reads are
recorded before they are returned. The committed OpenAPI document is compared by a test.

## Tests

`test/harness.ts` builds the app on in-memory PGlite with fake adapters and providers; drive routes with
`app.request(...)`, never a listening socket. No Docker, no `.env`, no network. Run one file at a time:
`bun test apps/server/test/<file>.test.ts`.

## Checks

`bun run typecheck`, `bun run lint`, `bun run check:boundaries`, and the tests you touched. `bun run ci:local` runs most
of CI on this machine.
