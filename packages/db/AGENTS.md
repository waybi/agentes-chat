# packages/db: schema, migrations, query access

Drizzle schema and migrations for the one PostgreSQL database, plus the query operators every other package imports.

## Layout

- `src/schema/<area>.ts`: one module per area (`agents`, `chat`, `context`, `live`, `machines`, `wiki`, …).
  `src/schema/index.ts` re-exports the modules; `src/index.ts` exposes the whole set as `schema`.
- `src/client.ts`: `createDatabase`, migration running (`migrateInSteps`) and the pool.
- `src/migration-guard.ts`: compares the database's applied migrations with this build and refuses a mismatch.
- `src/pglite.ts` and the `./testing` export: the in-memory database used by every test.
- `src/trace.ts`: per-query tracing for a run's profile.
- `migrations/`: the drizzle journal and generated SQL. `0000` is hand-edited for `messages` partitioning (ADR 0009).

## Import rules

- Query operators (`eq`, `and`, `sql`, `inArray`, …) come from `@agenteschat/db`, never from `drizzle-orm` directly:
  two copies of drizzle in `node_modules` break its types.
- Other packages import the schema as `schema` and the handle as `Database`/`Executor`. They do not reach into
  `src/schema/*` files directly.
- `db` depends on `config` only. It never imports `engine`, an app, or an adapter.

## Schema rules

- Every tenant-owned table has `org_id`; `test/schema.test.ts` fails when one does not.
- Timestamps are `timestamp({ withTimezone: true })`; money and durations carry their unit in the column name or a
  comment.
- A JSON column is for a record the server reads and writes whole; anything filtered or joined gets a column.
- An index on a hot table (`outbox`, `agent_run_steps`) is declared `.concurrently()`, in a migration of its own, with a
  `-- deploy-safe:` line and `IF NOT EXISTS` guards (see `CONTRIBUTING.md`). `messages` is partitioned: Postgres builds
  no concurrent index there.

## Migrations

Committed migrations are immutable. Change `src/schema`, then:

```sh
bun run db:generate <name>
```

A fix is a new migration, never an edit. `bun run check:migrations` verifies the journal's order and the deploy-safe
markers. `migration-guard.ts` refuses to boot a build whose migration files do not match what the database applied.

## Tests

`test/schema.test.ts` creates a real schema on PGlite and checks the tenant rule and the hot paths. Use
`createTestDatabase` from `@agenteschat/db/testing`; no Docker, no local Postgres, no `.env`.

```sh
bun test packages/db/test/schema.test.ts
```
