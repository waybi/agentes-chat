# DB table or column
When you change / add: a table, column, enum or index.
Likely starting points: packages/db/src/schema/<area>.ts, re-exported in packages/db/src/schema/index.ts.
Paired seams that usually also change:
- org_id on tenant tables (packages/db/test/schema.test.ts); packages/db/AGENTS.md
- bun run db:generate <name>; never edit packages/db/migrations/*.sql; bun run check:migrations
- engine queries packages/engine/src/<area>.ts; surface: routes/app + packages/client/src/api/types.ts
Minimum verification: bun test packages/db/test/schema.test.ts; bun run check:migrations
