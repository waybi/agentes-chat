#!/usr/bin/env bun
/**
 * Pre-upgrade reconciliation for databases that ran the local build whose
 * `0470` migration was `0470_agent_context_mode` (created_at 1798299956913).
 *
 * Upstream v0.1.41+ owns `0470_recording_started_by_agent.sql` .. `0552_thread_writer_index.sql`
 * and this branch renumbers the local `context_mode` column to the idempotent
 * `0553_agent_context_mode.sql`. Drizzle only runs migrations newer than the last recorded
 * `created_at`, and `assertMigrationsMatch` compares recorded migrations by position, so a
 * database carrying the old `0470` record cannot boot (and, past the guard, would skip the
 * 55 upstream migrations dated before it).
 *
 * This script removes ONLY that single migration bookkeeping row, inside a transaction,
 * when the last recorded migration is exactly the legacy `0470_agent_context_mode`
 * (hash === sha256 of the old SQL file and created_at === 1798299956913). The
 * `agents.context_mode` column and every row in it stay untouched. Anything else is a
 * safe no-op.
 *
 * Usage (the target database must be given explicitly; there is no default):
 *   bun scripts/reconcile-local-0470.ts --db <pglite-folder | pglite:///folder | postgres://…> --dry-run
 *   bun scripts/reconcile-local-0470.ts --db <pglite-folder | pglite:///folder | postgres://…> --apply
 *
 * Run it only during the approved maintenance window, before the new build boots.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createDatabase, type Database, pgliteFolder, pgliteUrl, rowsOf, sql } from "../packages/db/src/index";

/** The legacy local migration, byte for byte (git 68d35ab6a1:packages/db/migrations/0470_agent_context_mode.sql). */
/** The legacy file had no trailing newline (76 bytes, 68d35ab6a1:packages/db/migrations/0470_agent_context_mode.sql). */
export const LEGACY_0470_SQL = `ALTER TABLE "agents" ADD COLUMN "context_mode" text DEFAULT 'full' NOT NULL;`;
export const LEGACY_0470_HASH = createHash("sha256").update(LEGACY_0470_SQL).digest("hex");
if (LEGACY_0470_HASH !== "10fd3b511f28ea6a30081d8925a544f7aad5158fb9cf5e23f3b58f151b5b43de") {
  throw new Error("reconcile-local-0470: legacy SQL hash mismatch with the 68d35ab6a1 file");
}
export const LEGACY_0470_CREATED_AT = 1798299956913;

export interface MigrationRecord {
  id: number | string;
  hash: string;
  createdAt: number;
}

export type ReconcileDecision =
  | { action: "delete"; record: MigrationRecord }
  | { action: "noop"; reason: string; record?: MigrationRecord };

/** Decides from the last recorded migration (ordered by created_at, id) whether it is the legacy local 0470. */
export function decide(records: MigrationRecord[]): ReconcileDecision {
  if (records.length === 0) return { action: "noop", reason: "no migrations recorded in drizzle.__drizzle_migrations" };
  const last = records[records.length - 1] as MigrationRecord;
  if (last.hash === LEGACY_0470_HASH && last.createdAt === LEGACY_0470_CREATED_AT) {
    return { action: "delete", record: last };
  }
  const hashMatch = last.hash === LEGACY_0470_HASH;
  const dateMatch = last.createdAt === LEGACY_0470_CREATED_AT;
  return {
    action: "noop",
    reason: `last recorded migration is not the legacy local 0470_agent_context_mode (hash ${hashMatch ? "matches" : "differs"}, created_at ${dateMatch ? "matches" : "differs"}: found ${last.hash} @ ${last.createdAt})`,
    record: last,
  };
}

type Row = { id: number | string; hash: string; created_at: string | number };

async function readRecords(db: Database): Promise<MigrationRecord[]> {
  const exists = rowsOf<{ t: string | null }>(
    await db.execute(sql`select to_regclass('drizzle.__drizzle_migrations') as t`),
  );
  if (!exists[0]?.t) return [];
  const rows = rowsOf<Row>(
    await db.execute(sql`select id, hash, created_at from drizzle.__drizzle_migrations order by created_at, id`),
  );
  return rows.map((r) => ({ id: r.id, hash: r.hash, createdAt: Number(r.created_at) }));
}

function printSummary(label: string, records: MigrationRecord[]) {
  console.log(`${label}: ${records.length} recorded migrations`);
  const last = records[records.length - 1];
  if (last) console.log(`  last: id=${last.id} created_at=${last.createdAt} hash=${last.hash}`);
  else console.log("  last: (none)");
}

interface Args {
  db: string;
  mode: "dry-run" | "apply";
}

function parseArgs(argv: string[]): Args {
  let db: string | undefined;
  let mode: "dry-run" | "apply" | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--dry-run" || arg === "--apply") {
      const next = arg === "--apply" ? "apply" : "dry-run";
      if (mode && mode !== next) throw new Error("pass only one of --dry-run / --apply");
      mode = next;
    } else if (arg === "--db") {
      db = argv[++i];
    } else if (arg.startsWith("--db=")) {
      db = arg.slice("--db=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/reconcile-local-0470.ts --db <pglite-folder | pglite:///folder | postgres://…> (--dry-run | --apply)",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!db || db.trim() === "") throw new Error("--db <path-or-url> is required (there is no default database)");
  if (!mode) throw new Error("pass --dry-run or --apply");
  return { db, mode };
}

/** Plain folder paths are taken as a PGlite data folder; URLs are passed through. */
function databaseUrl(db: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(db)) return db;
  return pgliteUrl(resolve(db));
}

async function main() {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`reconcile-local-0470: ${(error as Error).message}`);
    console.error("Usage: bun scripts/reconcile-local-0470.ts --db <path-or-url> (--dry-run | --apply)");
    process.exit(2);
  }
  const url = databaseUrl(args.db);
  const folder = pgliteFolder(url);
  if (folder && !existsSync(folder)) {
    console.error(`reconcile-local-0470: PGlite folder does not exist: ${folder}`);
    process.exit(1);
  }
  console.log(
    `reconcile-local-0470: mode=${args.mode} target=${folder ? `PGlite ${folder}` : "Postgres (URL hidden)"}`,
  );
  console.log(`legacy 0470 hash expected: ${LEGACY_0470_HASH} @ ${LEGACY_0470_CREATED_AT}`);

  const handle = createDatabase({ url, poolMax: 1, applicationName: "reconcile-local-0470" });
  try {
    const before = await readRecords(handle.db);
    printSummary("before", before);
    const decision = decide(before);
    if (decision.action === "noop") {
      console.log(`noop: ${decision.reason}`);
      return;
    }
    if (args.mode === "dry-run") {
      console.log(
        `dry-run: would delete legacy 0470 record id=${decision.record.id} only (agents.context_mode untouched)`,
      );
      return;
    }
    const target = decision.record;
    const deleted = await handle.db.transaction(async (tx) => {
      // Re-read inside the transaction so a concurrent migration cannot slip between check and delete.
      const current = rowsOf<Row>(
        await tx.execute(sql`select id, hash, created_at from drizzle.__drizzle_migrations order by created_at, id`),
      );
      const last = current[current.length - 1];
      if (!last || Number(last.created_at) !== LEGACY_0470_CREATED_AT || last.hash !== LEGACY_0470_HASH) {
        return 0;
      }
      const result = rowsOf<{ id: number | string }>(
        await tx.execute(
          sql`delete from drizzle.__drizzle_migrations where id = ${last.id} and hash = ${LEGACY_0470_HASH} and created_at = ${LEGACY_0470_CREATED_AT} returning id`,
        ),
      );
      return result.length;
    });
    if (deleted !== 1) {
      console.log(`noop: legacy 0470 record changed before delete (deleted ${deleted})`);
      return;
    }
    console.log(`deleted legacy 0470 record id=${target.id} hash=${target.hash} created_at=${target.createdAt}`);
    const after = await readRecords(handle.db);
    printSummary("after", after);
    if (after.length !== before.length - 1) {
      throw new Error(`unexpected record count after delete: ${after.length} vs ${before.length - 1}`);
    }
    console.log("apply: done — agents.context_mode column and data were not touched");
  } finally {
    await handle.close();
  }
}

if (import.meta.main) {
  await main();
}
