# Realtime event
When you change / add: an event, payload or audience.
Likely starting points: packages/engine/src/events.ts; apps/server/src/realtime/ws.ts.
Paired seams that usually also change:
- packages/adapters/src/pubsub.ts topics; HTTP read path must also return it
- packages/client/src/api/types.ts; packages/client/src/realtime/connection.ts; applyChannelEvent in packages/client/src/realtime/streams.ts
- apps/web/src/realtime/context.tsx; audience checks in ws.ts; readers packages/engine/src/task-access.ts
Minimum verification: bun test apps/server/test/<file>.test.ts; bun test packages/engine/test/<file>.test.ts
