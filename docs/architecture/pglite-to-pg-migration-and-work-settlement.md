# PGlite-to-PostgreSQL migration JSON safety and background work settlement

Two cross-cutting invariants protect long-running work cards (`agent_works`) and every other JSON-bearing table: one
at the boundary where data is streamed from PGlite into native PostgreSQL 16, and one at the boundary where a work
card is settled back to a terminal state.

## 1. PGlite → PostgreSQL 16 streaming migration: JSON/JSONB cast chain and double-encoding verification

### Why double encoding happens

`scripts/migrate-pglite-to-pg.ts` streams rows out of PGlite using PostgreSQL's own output function (`col::text`,
i.e. `typoutput`). Every non-null column therefore arrives in JavaScript as an already-serialized `string` inside
`rowMode: "array"` tuples. Multi-row `INSERT` statements are then sent through `postgres.js` via
`tx.unsafe(sql, params)`.

PostgreSQL's extended query protocol infers each bind parameter's OID from the SQL expression around its placeholder
at Parse time, and `postgres.js` serializes parameters according to that inferred OID:

- If the placeholder is written `$n::jsonb` (or `$n::json`), PostgreSQL types `$n` as `jsonb` (OID 3802) or `json`
  (OID 114). `postgres.js` treats `json`/`jsonb` parameters as values to serialize and calls `JSON.stringify` on them
  **even when the JavaScript value is already a string**. A source value of `'{"a":1}'` is therefore sent to the server
  as `'"{\"a\":1}"'`, which `jsonb` input parses as a *string scalar containing JSON text*, not as a JSON object. That
  is double encoding: downstream code expecting an object or array (such as `jsonb_array_elements(plan)`) then fails
  or reads corrupted shapes.
- If the placeholder is written `$n::text::jsonb` (or `$n::text::<pgType>`), the outermost cast applied to the
  parameter is `text`, so PostgreSQL types `$n` as `text` (OID 25). `postgres.js` passes `text` parameters through
  verbatim with no `JSON.stringify`. PostgreSQL then executes its native `text → jsonb` cast (`typinput`) exactly
  once, parsing `'{"a":1}'` into a JSONB object `{"a":1}`. The round trip is `typoutput` → `text` → `typinput`, which
  is lossless by construction.

### The invariants

1. **Explicit text-first casts for JSON types in `buildBatchInsertSql`**:
   - `isJsonPgType(pgType)` matches `json`, `jsonb`, `json[]` and `jsonb[]` case-insensitively after trimming
     (`/^jsonb?(?:\[\])?$/i`).
   - For columns where `isJsonPgType(c.pgType)` is true, `buildBatchInsertSql` must emit
     `$${n}::text::${c.pgType}`. For `jsonb[]`/`json[]` this likewise binds the parameter as `text` (the array's
     `typoutput` text literal) and lets PostgreSQL's native array parser build the `json`/`jsonb` array once.
   - Every non-JSON column (`uuid`, `text`, `integer`, `bytea`, `timestamp with time zone`, `vector(1536)`, etc.)
     must keep `$${n}::<pgType>` unchanged.

2. **Post-migration `verifyJsonbNotDoubleEncoded` gate**:
   - After row-count parity and the `search_documents.tsv` generated-column check in `runStreamingMigration`, and
     before reporting success or switching traffic, migration must run `verifyJsonbNotDoubleEncoded`.
   - Scope: every column in `sourceTables` whose normalized `pgType` (`trim().toLowerCase()`) is `"jsonb"` or
     `"json"`. Suspect rows are string scalars whose unwrapped text begins with `{` or `[`:
     - `jsonb`: `jsonb_typeof(col) = 'string' AND left(btrim(col #>> '{}'), 1) IN ('{', '[')`
     - `json`: `json_typeof(col) = 'string' AND left(btrim(col #>> '{}'), 1) IN ('{', '[')`
   - **Probe target first (`LIMIT 1`)**: query only the target database for one suspect row per column. If no
     suspect row exists on the target, skip that column immediately with zero source-database count scans.
   - **Source-relative comparison on probe hit**: only when the target probe hits, count matching rows on both
     target (`targetSuspect`) and source (`sourceSuspect`). A column is a violation only when
     `targetSuspect > sourceSuspect`.
     - Why compare rather than fail on any suspect row: a legitimate business string scalar in the source can
       itself begin with `{` or `[` (for example, a message body containing a code snippet). Such rows exist in
       both source and target in equal numbers and must not cause a false positive. Any excess on the target,
       however, is new double encoding introduced by the migration.
   - If any violations are collected, throw an `Error` listing every offending `table.column` together with its
     `sourceSuspect` and `targetSuspect` counts, so cutover/dry-run aborts loudly instead of promoting corrupted
     JSONB into production.

## 2. Long-running background work (`agent_works`) settlement tolerance and observability

### Why settlement must tolerate non-array `plan`

`agent_works.plan` is declared as `WorkPlanItem[]` in TypeScript, but PostgreSQL's column type is `jsonb`. Historical
rows, external writes, or a prior double-encoded migration can leave a non-array JSONB value in `plan` — for example
a double-encoded string scalar `'"[{\"id\":\"s1\",...}]"'::jsonb` or an object `'{"broken":true}'::jsonb`.

Calling `jsonb_array_elements(plan)` on such a value raises `cannot call jsonb_array_elements on a non-array`. Before
this invariant was enforced, that error aborted `endWork`'s transaction: the run finished (`done`/`failed`/`canceled`)
but its work card stayed `live` forever (`finishedAt` null). In `reconcileWorks`, a non-fatal catch swallowed the
same error on every tick, turning a plan-shape defect into permanently stranded orphan work cards.

### The invariants

1. **SQL guard first, lazy branch only (`settledPlanSql` in `packages/engine/src/works.ts`)**:
   - `settledPlanSql` must check `jsonb_typeof(agentWorks.plan) = 'array'` in a `case ... when ... then ... else
     '[]'::jsonb end` expression before invoking `jsonb_array_elements(plan)`.
   - PostgreSQL evaluates `CASE` branches lazily: when the guard is false, `jsonb_array_elements` is never executed
     on the non-array value. Non-array plans deterministically degrade to `'[]'::jsonb`, allowing `endWork` and
     `reconcileWorks` to close the work card (`status` terminal, `finishedAt` set, `plan = []`). Normal arrays keep
     the existing behavior: `doing` steps become `todo` in original ordinality order, and an empty array stays `[]`
     via `coalesce(..., '[]'::jsonb)`.

2. **Runtime array guard in `settledPlan()`**:
   - `settledPlan(plan)` in `packages/engine/src/works.ts` must begin with
     `if (!Array.isArray(plan)) return [];`. TypeScript types do not prove runtime JSONB shape; the guard prevents
     `plan.some is not a function` on any read or settlement path handed a malformed value.

3. **Non-fatal degradation with structured warning logs (never silent swallowing)**:
   - Keeping a failed work timer pause, work end, or sweep row from crashing the run loop or aborting the remaining
     sweep items is intentional: one bad row must not block unrelated works or runs.
   - However, empty `catch {}` blocks in `reconcileWorks` (`packages/engine/src/works.ts`) and empty
     `.catch(() => {})` handlers on `pauseWorkTimer` / `endWork` in `packages/engine/src/executor.ts` are forbidden.
   - Every such handler must emit `console.warn` with structured context identifying what failed and why:
     - `reconcileWorks` per-work catch: `{ workId, orgId, error }`.
     - `reconcileWorks` per-organization queue-release catch: `{ workId: null, orgId, error }` (or the affected
       work IDs when known) plus the scope, so the failure is attributable to its `orgId`.
     - `executor.ts` `pauseWorkTimer` and `endWork` catches: `{ runId, workId, orgId, status, error }`.
     - In all cases `error` is normalized as `err instanceof Error ? err.message : String(err)`.
   - With these logs, malformed `plan` shapes or settlement regressions surface immediately with the exact
     `workId` / `runId` / `orgId` needed to investigate, while runs and sweeps continue to make progress.
