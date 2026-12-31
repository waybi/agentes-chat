# App HTTP route
When you change / add: an /api/app/* route.
Likely starting points: apps/server/src/routes/app/<area>.ts (createAppRouter, routes/app/context.ts); apps/server/src/app.ts.
Paired seams that usually also change:
- apps/server/src/http/{errors,body-limit}.ts; requireSession
- packages/engine/src/<area>.ts + packages/engine/src/index.ts; enqueue (packages/engine/src/outbox.ts) + wakeWorkers
- packages/client/src/api/{client,types}.ts; hook api/<area>.ts; web apps/web/src/pages, phone apps/mobile/src/features
Minimum verification: bun test apps/server/test/<file>.test.ts; bun run typecheck
