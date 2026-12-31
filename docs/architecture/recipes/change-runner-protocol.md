# Runner protocol
When you change / add: a runner message or operation.
Likely starting points: packages/adapters/src/machine-protocol.ts (MACHINE_PROTOCOL_VERSION, *_PROTOCOL); apps/server/runner/handlers.ts.
Paired seams that usually also change:
- server socket apps/server/src/realtime/machines.ts; engine packages/engine/src/machine-hub.ts
- runner never imports apps/server/src or packages/engine; permissions stay in the Tool Gateway
- bump constants when breaking; gate frames for older runners
Minimum verification: bun test apps/server/test/runner/<file>.test.ts; bun run typecheck
