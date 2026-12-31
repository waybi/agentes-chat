# Chat message shape/render
When you change / add: a message field or renderer.
Likely starting points: messages in packages/db/src/schema/chat.ts; MessageView/postPersonMessage in packages/engine/src/messages.ts.
Paired seams that usually also change:
- bun run db:generate <name>; packages/db/migrations; bun run check:migrations
- message.created publish in packages/engine/src/events.ts; route apps/server/src/routes/app/chat.ts; packages/client/src/api/types.ts
- apps/web/src/components/{MessageMore,ChatCards}.tsx; phone apps/mobile/src/features/chat/
Minimum verification: bun test packages/engine/test/<file>.test.ts; bun test apps/server/test/<file>.test.ts
