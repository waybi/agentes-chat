#!/usr/bin/env bun
/**
 * Streaming PGlite -> Native PostgreSQL 16 migration tool for agentes.chat (macOS launchd).
 *
 * Completely eliminates in-memory `dumpPglite()` (which OOMs 16 GB hosts on multi-GB PGlite stores):
 *   1. Verifies/compiles pgvector for local Homebrew PostgreSQL 16.
 *   2. Initializes target Postgres schema via official `@agenteschat/db` migrations + `ensureMessagePartitions`
 *      (plus any additional historical partitions present in PGlite).
 *   3. Streams every public table (including PK-less tables via Tid Range Scan and partitioned leaves)
 *      using bounded keyset/TID batches (<= 2 MB payload & <= 20,000 bind params per INSERT), transferring
 *      all column types losslessly via PostgreSQL's own `typoutput` (`::text`) -> `typinput` (`::<format_type>`),
 *      excluding generated stored columns (`attgenerated <> ''`) so Postgres recomputes them cleanly.
 *   4. Aligns all sequences (`setval`), runs `ANALYZE`, and asserts 100% ALL-TABLE exact row count parity.
 *   5. Switches `chat.agentes.server.plist` away from `native.ts` (which forces `DATABASE_URL=pglite://`)
 *      to `bun --env-file=<nativeFiles.env> apps/server/src/main.ts` with 16 GB-safe concurrency & pool limits,
 *      preserving `FILES_DIR`, `EXTRA_TRUSTED_ORIGINS` (loopback), and leaving `<dataDir>/db` untouched for
 *      seconds-level `rollback`.
 *
 * Subcommands:
 *   prepare  - Check PG16 + pgvector, audit plist, generate validated `.pg-ready` preview (zero downtime).
 *   dry-run  - APFS CoW-clone live PGlite DB into /tmp, stream into temporary PG16 DB, verify 100% parity &
 *              peak memory, then clean up (zero impact on live 4310).
 *   cutover  - Stop 4310, stream live PGlite -> PG16, verify 100% parity, swap plist, start & health-check 4310.
 *   rollback - Stop 4310, restore previous PGlite plist backup, restart & health-check 4310.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { nativeFiles } from "../apps/server/src/native";
import type { PGlite } from "../packages/db/node_modules/@electric-sql/pglite";
import postgres from "../packages/db/node_modules/postgres";
import { createDatabase, ensureMessagePartitions, openPglite, pgliteFolder } from "../packages/db/src";

const LABEL = "chat.agentes.server";
const DEFAULT_PORT = "4310";
const DEFAULT_PG_ADMIN_URL = "postgres://waybi@127.0.0.1:5432/postgres";
const DEFAULT_PG_TARGET_DB = "agentes";
const DEFAULT_PG_TARGET_URL = `postgres://waybi@127.0.0.1:5432/${DEFAULT_PG_TARGET_DB}`;
const DEFAULT_DRYRUN_DB = "agentes_migration_dryrun";
const DEFAULT_PGVECTOR_TAG = "v0.8.1";
const REPO_ROOT = resolve(import.meta.dir, "..");

/** 16 GB host-safe Postgres server defaults (avoids PG's default 48/12/160 job burst on 16 GB RAM). */
export const PG16_SAFE_CONCURRENCY = {
  DATABASE_POOL_MAX: "16",
  OUTBOX_MAX_IN_FLIGHT: "20",
  OUTBOX_MAX_IN_FLIGHT_CEILING: "32",
  OUTBOX_QUICK_SLOTS: "5",
} as const;

/** Recommended PostgreSQL 16 memory settings for a shared 16 GB Apple Silicon host. */
export const PG16_RECOMMENDED_SETTINGS = {
  shared_buffers: "256MB",
  effective_cache_size: "2GB",
  work_mem: "8MB",
  maintenance_work_mem: "128MB",
  max_wal_size: "512MB",
  random_page_cost: "1.1",
  max_connections: "60",
} as const;

const MAX_PARAMS_PER_INSERT = 20_000;
const MAX_PAYLOAD_BYTES_PER_INSERT = 2 * 1024 * 1024;
const HEAVY_TABLE_BYTES_THRESHOLD = 32 * 1024 * 1024;
const HEAVY_FETCH_ROWS = 50;
const NORMAL_FETCH_ROWS = 400;
const NORMAL_TID_BLOCK_STRIDE = 128;
const TOAST_CHUNK_DISK_BUDGET = 4 * 1024 * 1024;

export interface LaunchdPlist {
  Label?: string;
  ProgramArguments?: string[];
  WorkingDirectory?: string;
  EnvironmentVariables?: Record<string, string>;
  [key: string]: unknown;
}

export interface ColumnSpec {
  name: string;
  pgType: string;
}

export interface TableSpec {
  schema: string;
  name: string;
  isPartition: boolean;
  parentName: string | null;
  partitionBound: string | null;
  heapBytes: number;
  tableBytes: number;
  columns: ColumnSpec[];
}

export interface MigrationTelemetry {
  tablesMigrated: number;
  totalRows: number;
  elapsedMs: number;
  baselineRssBytes: number;
  peakRssBytes: number;
  baselineHeapUsedBytes: number;
  peakHeapUsedBytes: number;
  targetDbBytes: number;
  mismatches: Array<{ table: string; source: number; target: number }>;
}

function runCmd(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function fmtMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function maskValue(key: string, value: string): string {
  if (/SECRET|KEY|TOKEN|PASSWORD|PASS|AUTH|CREDENTIAL/i.test(key)) {
    return value.length <= 8 ? "***" : `${value.slice(0, 4)}…(${value.length} chars)…${value.slice(-2)}`;
  }
  return value;
}

function replaceDbInUrl(url: string, dbName: string): string {
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  return u.toString();
}

function dbNameFromUrl(url: string): string {
  return new URL(url).pathname.replace(/^\/+/, "") || DEFAULT_PG_TARGET_DB;
}

function readPlistJson(plistPath: string): LaunchdPlist {
  const res = runCmd("plutil", ["-convert", "json", "-o", "-", plistPath]);
  if (res.code !== 0) {
    throw new Error(`无法读取 plist (${plistPath}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout) as LaunchdPlist;
}

function writePlistXml(plistPath: string, data: LaunchdPlist) {
  const json = JSON.stringify(data, null, 2);
  const res = runCmd("plutil", ["-convert", "xml1", "-o", plistPath, "-"], { input: json });
  if (res.code !== 0) {
    throw new Error(`写入 XML plist 失败 (${plistPath}): ${res.stderr || res.stdout}`);
  }
  chmodSync(plistPath, 0o600);
  const lint = runCmd("plutil", ["-lint", plistPath]);
  if (lint.code !== 0) {
    throw new Error(`plist 语法校验失败 (${plistPath}): ${lint.stderr || lint.stdout}`);
  }
}

function readLiveLaunchdEnv(uid: number): Record<string, string> | null {
  const res = runCmd("launchctl", ["print", `gui/${uid}/${LABEL}`]);
  if (res.code !== 0) return null;
  const lines = res.stdout.split(/\r?\n/);
  const env: Record<string, string> = {};
  let inEnv = false;
  for (const line of lines) {
    if (!inEnv) {
      if (/^\s*environment\s*=\s*\{/.test(line)) inEnv = true;
      continue;
    }
    if (/^\s*\}/.test(line)) break;
    const m = /^\s*([A-Za-z0-9_]+)\s*=>\s*(.*)$/.exec(line);
    if (m?.[1] && m[2] !== undefined) env[m[1]] = m[2].trim();
  }
  return Object.keys(env).length > 0 ? env : null;
}

function diffEnvs(live: Record<string, string>, disk: Record<string, string>) {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: Array<{ key: string; from: string; to: string }> = [];
  const keys = new Set([...Object.keys(live), ...Object.keys(disk)]);
  for (const k of [...keys].sort()) {
    const lv = live[k];
    const dv = disk[k];
    if (lv === undefined && dv !== undefined) added.push(`${k}=${maskValue(k, dv)}`);
    else if (dv === undefined && lv !== undefined) removed.push(`${k}=${maskValue(k, lv)}`);
    else if (lv !== undefined && dv !== undefined && lv !== dv) {
      changed.push({ key: k, from: maskValue(k, lv), to: maskValue(k, dv) });
    }
  }
  return { added, removed, changed };
}

function resolveDataDir(plist: LaunchdPlist, explicitPgliteDir?: string): string {
  if (explicitPgliteDir) {
    const abs = resolve(explicitPgliteDir);
    return abs.endsWith("/db") ? dirname(abs) : abs;
  }
  const args = plist.ProgramArguments ?? [];
  const dataIdx = args.indexOf("--data");
  const nextArg = dataIdx >= 0 ? args[dataIdx + 1] : undefined;
  if (nextArg) {
    return resolve(nextArg.replace(/^~(?=$|\/)/, os.homedir()));
  }
  const envFileArg = args.find((a) => a.startsWith("--env-file="));
  if (envFileArg) {
    return dirname(resolve(envFileArg.slice("--env-file=".length).replace(/^~(?=$|\/)/, os.homedir())));
  }
  return join(os.homedir(), ".agentes");
}

function resolvePgliteDir(plist: LaunchdPlist, explicitDir?: string): string {
  if (explicitDir) return resolve(explicitDir);
  const envUrl = plist.EnvironmentVariables?.DATABASE_URL;
  if (envUrl) {
    const folder = pgliteFolder(envUrl);
    if (folder) return folder;
  }
  const dir = nativeFiles(resolveDataDir(plist)).db;
  if (existsSync(dir)) return dir;
  throw new Error(`无法定位 PGlite 数据目录: ${dir}，请通过 --pglite-dir <path> 指定`);
}

function mergeOrigin(existing: string | undefined, origin: string): string {
  const entries = (existing ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.some((e) => e.replace(/\/+$/, "") === origin)) return entries.join(",");
  return [...entries, origin].join(",");
}

/**
 * Builds the PostgreSQL-backed launchd plist:
 * - Replaces `apps/server/src/native.ts --data <dir>` (which unconditionally forces DATABASE_URL=pglite://)
 *   with `bun --env-file=<nativeFiles.env> <repo>/apps/server/src/main.ts` so Bun loads secrets/PORT/PUBLIC_URL
 *   at server boot without this script ever reading secret files.
 * - Preserves `FILES_DIR`, loopback `EXTRA_TRUSTED_ORIGINS`, `HOST=127.0.0.1`, `NODE_ENV=production`,
 *   `INSTALL_MODE=native`, and applies 16 GB-safe pool & outbox concurrency caps.
 */
export function buildUpdatedPlist(
  plist: LaunchdPlist,
  targetUrl: string,
  opts: {
    dataDir?: string;
    serverMainPath?: string;
    port?: string;
  } = {},
): LaunchdPlist {
  const next: LaunchdPlist = structuredClone(plist);
  const dataDir = opts.dataDir ?? resolveDataDir(plist);
  const files = nativeFiles(dataDir);

  const origArgs = plist.ProgramArguments ?? [];
  const bunBin = origArgs[0] ?? "/Users/waybi/.bun/bin/bun";
  const inferredMain =
    opts.serverMainPath ??
    origArgs.find((a) => /apps\/server\/src\/native\.ts$/.test(a))?.replace(/native\.ts$/, "main.ts") ??
    join(REPO_ROOT, "apps/server/src/main.ts");

  const usesNativeEntry = origArgs.some((a) => /native\.(ts|js)$|agentes-server$/.test(a));
  if (usesNativeEntry || origArgs.length === 0) {
    next.ProgramArguments = [bunBin, `--env-file=${files.env}`, inferredMain];
  } else if (!origArgs.some((a) => a.startsWith("--env-file"))) {
    next.ProgramArguments = [bunBin, `--env-file=${files.env}`, ...origArgs.slice(1)];
  }

  const env: Record<string, string> = { ...(next.EnvironmentVariables ?? {}) };
  env.DATABASE_URL = targetUrl;
  env.FILES_DIR ??= files.files;
  env.HOST ??= "127.0.0.1";
  env.NODE_ENV ??= "production";
  env.INSTALL_MODE ??= "native";

  const port = opts.port ?? env.PORT ?? DEFAULT_PORT;
  env.EXTRA_TRUSTED_ORIGINS = mergeOrigin(env.EXTRA_TRUSTED_ORIGINS, `http://127.0.0.1:${port}`);

  env.DATABASE_POOL_MAX = PG16_SAFE_CONCURRENCY.DATABASE_POOL_MAX;
  env.OUTBOX_MAX_IN_FLIGHT = PG16_SAFE_CONCURRENCY.OUTBOX_MAX_IN_FLIGHT;
  env.OUTBOX_MAX_IN_FLIGHT_CEILING = PG16_SAFE_CONCURRENCY.OUTBOX_MAX_IN_FLIGHT_CEILING;
  env.OUTBOX_QUICK_SLOTS = PG16_SAFE_CONCURRENCY.OUTBOX_QUICK_SLOTS;

  next.EnvironmentVariables = env;
  return next;
}

/** Computes a safe row batch size for multi-row INSERTs respecting PostgreSQL's 65,535 param limit. */
export function resolveSafeBatchLimit(columnCount: number, isHeavyTable: boolean): number {
  const maxByParams = Math.max(1, Math.floor(MAX_PARAMS_PER_INSERT / Math.max(1, columnCount)));
  return Math.min(isHeavyTable ? HEAVY_FETCH_ROWS : NORMAL_FETCH_ROWS, maxByParams);
}

/**
 * Computes the sequential heap-block stride for PostgreSQL Tid Range Scan (`ctid >= '(b,1)' AND ctid < '(b+s,1)'`).
 * Normal tables scan 128 heap blocks (~1 MB) per sequential read; TOAST-heavy tables (e.g. `agent_runs`)
 * clamp block stride proportionally to disk bytes per heap block so each streamed chunk stays tightly memory-bounded.
 */
export function resolveTidBlockStride(heapBytes: number, tableBytes: number): number {
  const heapBlocks = Math.max(1, Math.ceil(heapBytes / 8192));
  const toastBytes = Math.max(0, tableBytes - heapBytes);
  if (toastBytes <= heapBytes * 2) return NORMAL_TID_BLOCK_STRIDE;
  const bytesPerBlock = Math.max(8192, tableBytes / heapBlocks);
  return Math.max(4, Math.min(64, Math.floor(TOAST_CHUNK_DISK_BUDGET / bytesPerBlock)));
}

/**
 * Whether a PostgreSQL `format_type` string denotes a `json`/`jsonb` scalar or their array types
 * (`json`, `jsonb`, `json[]`, `jsonb[]`).
 */
export function isJsonPgType(pgType: string): boolean {
  return /^jsonb?(?:\[\])?$/i.test(pgType.trim());
}

/** Builds a parameterized multi-row INSERT with explicit PostgreSQL type casts per column. */
export function buildBatchInsertSql(
  schema: string,
  table: string,
  columns: readonly ColumnSpec[],
  rowCount: number,
): string {
  const colList = columns.map((c) => quoteIdent(c.name)).join(", ");
  const colCount = columns.length;
  const tuples: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const base = r * colCount;
    const placeholders = columns
      .map((c, idx) => {
        const pos = `$${base + idx + 1}`;
        // Bind JSON/JSONB text output as `text` (OID 25) so postgres.js does not JSON.stringify an
        // already-serialized string; PostgreSQL then parses `text -> json(b)` natively exactly once.
        return isJsonPgType(c.pgType) ? `${pos}::text::${c.pgType}` : `${pos}::${c.pgType}`;
      })
      .join(", ");
    tuples.push(`(${placeholders})`);
  }
  return `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(table)} (${colList}) VALUES ${tuples.join(", ")}`;
}

export type JsonbCheckRow = Record<string, unknown>;
export type JsonbCheckQueryFn = (sqlText: string) => Promise<readonly JsonbCheckRow[]>;

export interface VerifyJsonbNotDoubleEncodedDeps {
  queryTarget: JsonbCheckQueryFn;
  querySource: JsonbCheckQueryFn;
}

export interface JsonbDoubleEncodingIssue {
  table: string;
  column: string;
  sourceSuspect: number;
  targetSuspect: number;
}

/**
 * Post-migration guard against double-encoded JSON/JSONB scalars (a JSON string scalar whose content is itself
 * serialized JSON starting with `{` or `[`).
 * - Probes the target with `LIMIT 1` first; clean columns never trigger a source-database count scan.
 * - Only on a target hit counts matching rows on target and source. Legitimate `{...}` / `[...]` string scalars
 *   that already existed in the source produce zero false positives; only `targetSuspect > sourceSuspect` fails.
 */
export async function verifyJsonbNotDoubleEncoded(
  deps: VerifyJsonbNotDoubleEncodedDeps,
  sourceTables: readonly TableSpec[],
): Promise<void> {
  const issues: JsonbDoubleEncodingIssue[] = [];
  for (const t of sourceTables) {
    const fullTable = `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`;
    for (const c of t.columns) {
      const pgType = c.pgType.trim().toLowerCase();
      if (pgType !== "jsonb" && pgType !== "json") continue;
      const typeOfFn = pgType === "jsonb" ? "jsonb_typeof" : "json_typeof";
      const col = quoteIdent(c.name);
      const cond = `${typeOfFn}(${col}) = 'string' AND left(btrim(${col} #>> '{}'), 1) IN ('{', '[')`;

      const probe = await deps.queryTarget(`SELECT 1 FROM ${fullTable} WHERE ${cond} LIMIT 1`);
      if (probe.length === 0) continue;

      const targetRows = await deps.queryTarget(`SELECT count(*)::bigint AS cnt FROM ${fullTable} WHERE ${cond}`);
      const sourceRows = await deps.querySource(`SELECT count(*)::bigint AS cnt FROM ${fullTable} WHERE ${cond}`);
      const targetSuspect = Number(targetRows[0]?.cnt ?? 0);
      const sourceSuspect = Number(sourceRows[0]?.cnt ?? 0);
      if (targetSuspect > sourceSuspect) {
        issues.push({ table: t.name, column: c.name, sourceSuspect, targetSuspect });
      }
    }
  }

  if (issues.length > 0) {
    const details = issues
      .map((i) => `${i.table}.${i.column} (sourceSuspect=${i.sourceSuspect}, targetSuspect=${i.targetSuspect})`)
      .join("; ");
    throw new Error(`校验失败: JSON/JSONB 列疑似迁移双重编码（targetSuspect > sourceSuspect）: ${details}`);
  }
}

async function inspectPostgres(adminUrl: string) {
  const sql = postgres(adminUrl, { connect_timeout: 5, max: 1 });
  try {
    const [ver] = await sql<{ version: string }[]>`SELECT version()`;
    const [role] = await sql<{ user: string; rolsuper: boolean }[]>`
      SELECT current_user AS user, rolsuper FROM pg_roles WHERE rolname = current_user
    `;
    const [ext] = await sql<{ name: string; default_version: string; installed_version: string | null }[]>`
      SELECT name, default_version, installed_version FROM pg_available_extensions WHERE name = 'vector'
    `;
    const settingsRows = await sql<{ name: string; setting: string; unit: string | null }[]>`
      SELECT name, setting, unit FROM pg_settings
      WHERE name IN ('shared_buffers','effective_cache_size','work_mem','maintenance_work_mem','max_wal_size','random_page_cost','max_connections')
    `;
    const settings: Record<string, string> = {};
    for (const r of settingsRows) settings[r.name] = r.unit ? `${r.setting} (${r.unit})` : r.setting;

    const binDir = ["/opt/homebrew/opt/postgresql@16/bin", "/usr/local/opt/postgresql@16/bin"].find((d) =>
      existsSync(join(d, "pg_config")),
    );
    return {
      pgVersion: ver?.version ?? "unknown",
      user: role?.user ?? "unknown",
      isSuperuser: role?.rolsuper === true,
      hasVector: Boolean(ext),
      vectorVersion: ext?.default_version ?? null,
      binDir: binDir ?? null,
      settings,
    };
  } finally {
    await sql.end();
  }
}

async function ensurePgVector(adminUrl: string) {
  let state = await inspectPostgres(adminUrl);
  console.log(`✓ PostgreSQL 已连通: ${state.pgVersion}`);
  console.log(`  当前角色: ${state.user} (superuser=${state.isSuperuser})`);
  if (!state.isSuperuser) {
    throw new Error(`目标 PostgreSQL 用户 ${state.user} 非 superuser，无法设置 session_replication_role = 'replica'`);
  }
  if (state.hasVector) {
    console.log(`✓ pgvector 扩展已就绪 (version ${state.vectorVersion})`);
    return state;
  }
  if (!state.binDir) {
    throw new Error("未找到 postgresql@16 的 pg_config，请先安装 Homebrew postgresql@16");
  }
  const pgConfigBin = join(state.binDir, "pg_config");
  const tmpBuild = mkdtempSync(join(os.tmpdir(), "pgvector-build-"));
  try {
    console.log(`→ 未检测到 pgvector，正在针对 ${pgConfigBin} 编译安装 ${DEFAULT_PGVECTOR_TAG}...`);
    const clone = runCmd("git", [
      "clone",
      "--branch",
      DEFAULT_PGVECTOR_TAG,
      "--depth",
      "1",
      "https://github.com/pgvector/pgvector.git",
      tmpBuild,
    ]);
    if (clone.code !== 0) throw new Error(`拉取 pgvector 源码失败:\n${clone.stderr || clone.stdout}`);
    const build = runCmd("make", [`PG_CONFIG=${pgConfigBin}`], { cwd: tmpBuild });
    if (build.code !== 0) throw new Error(`编译 pgvector 失败:\n${build.stderr || build.stdout}`);
    const install = runCmd("make", ["install", `PG_CONFIG=${pgConfigBin}`], { cwd: tmpBuild });
    if (install.code !== 0) throw new Error(`安装 pgvector 失败:\n${install.stderr || install.stdout}`);
  } finally {
    rmSync(tmpBuild, { recursive: true, force: true });
  }
  state = await inspectPostgres(adminUrl);
  if (!state.hasVector) throw new Error("pgvector 编译完成，但 pg_available_extensions 中仍未检测到 vector");
  console.log(`✓ pgvector (${state.vectorVersion}) 已安装到 PostgreSQL 16`);
  return state;
}

async function recreateDatabase(adminUrl: string, dbName: string, owner = "waybi") {
  const admin = postgres(adminUrl, { connect_timeout: 5, max: 1 });
  try {
    const exists = await admin`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    if (exists.length > 0) {
      await admin`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = ${dbName} AND pid <> pg_backend_pid()
      `;
      await admin.unsafe(`DROP DATABASE ${quoteIdent(dbName)}`);
    }
    await admin.unsafe(`CREATE DATABASE ${quoteIdent(dbName)} OWNER ${quoteIdent(owner)} ENCODING 'UTF8'`);
  } finally {
    await admin.end();
  }
}

async function dropDatabaseIfExists(adminUrl: string, dbName: string) {
  const admin = postgres(adminUrl, { connect_timeout: 5, max: 1 });
  try {
    const exists = await admin`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    if (exists.length > 0) {
      await admin`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = ${dbName} AND pid <> pg_backend_pid()
      `;
      await admin.unsafe(`DROP DATABASE ${quoteIdent(dbName)}`);
    }
  } finally {
    await admin.end();
  }
}

async function verifyVectorLoadable(targetUrl: string) {
  const target = postgres(targetUrl, { connect_timeout: 5, max: 1 });
  try {
    await target
      .begin(async (tx) => {
        await tx.unsafe("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public");
        const [r] = await tx<
          { dist: number }[]
        >`SELECT ('[1,2,3]'::vector(3) <-> '[4,5,6]'::vector(3))::float8 AS dist`;
        if (!r || Math.abs(r.dist - Math.sqrt(27)) > 1e-6) {
          throw new Error(`pgvector 计算异常: ${JSON.stringify(r)}`);
        }
        throw Object.assign(new Error("__rollback_probe__"), { probe: true });
      })
      .catch((err: { probe?: boolean }) => {
        if (!err?.probe) throw err;
      });
  } finally {
    await target.end();
  }
}

async function introspectSourceTables(pg: PGlite): Promise<TableSpec[]> {
  const tblRes = await pg.query<{
    oid: number;
    schema: string;
    name: string;
    is_partition: boolean;
    parent_name: string | null;
    part_bound: string | null;
    heap_bytes: string;
    table_bytes: string;
  }>(`
    SELECT
      c.oid,
      n.nspname AS schema,
      c.relname AS name,
      c.relispartition AS is_partition,
      p.relname AS parent_name,
      CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) ELSE NULL END AS part_bound,
      pg_relation_size(c.oid)::bigint AS heap_bytes,
      pg_table_size(c.oid)::bigint AS table_bytes
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_inherits inh ON inh.inhrelid = c.oid
    LEFT JOIN pg_class p ON p.oid = inh.inhparent
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY c.relname
  `);

  const colsRes = await pg.query<{
    relid: number;
    attnum: number;
    attname: string;
    pg_type: string;
  }>(`
    SELECT
      a.attrelid AS relid,
      a.attnum,
      a.attname,
      format_type(a.atttypid, a.atttypmod) AS pg_type
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attgenerated = ''
    ORDER BY a.attrelid, a.attnum
  `);

  const colsByRel = new Map<number, ColumnSpec[]>();
  for (const r of colsRes.rows) {
    let list = colsByRel.get(r.relid);
    if (!list) {
      list = [];
      colsByRel.set(r.relid, list);
    }
    list.push({ name: r.attname, pgType: r.pg_type });
  }

  return tblRes.rows.map((r) => ({
    schema: r.schema,
    name: r.name,
    isPartition: r.is_partition,
    parentName: r.parent_name,
    partitionBound: r.part_bound,
    heapBytes: Number(r.heap_bytes),
    tableBytes: Number(r.table_bytes),
    columns: colsByRel.get(r.oid) ?? [],
  }));
}

async function syncPartitionsAndSchema(targetUrl: string, sourceTables: readonly TableSpec[]) {
  const handle = createDatabase({ url: targetUrl, poolMax: 4 });
  try {
    await handle.migrate();
    await ensureMessagePartitions(handle.db);
  } finally {
    await handle.close();
  }

  const sql = postgres(targetUrl, { connect_timeout: 5, max: 1 });
  try {
    for (const t of sourceTables) {
      if (!t.isPartition || !t.parentName || !t.partitionBound) continue;
      const exists = await sql`
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${t.schema} AND c.relname = ${t.name}
      `;
      if (exists.length === 0) {
        await sql.unsafe(
          `CREATE TABLE ${quoteIdent(t.schema)}.${quoteIdent(t.name)} PARTITION OF ${quoteIdent(t.schema)}.${quoteIdent(t.parentName)} ${t.partitionBound}`,
        );
        console.log(`  + 补建历史分区: ${t.schema}.${t.name} (${t.partitionBound})`);
      }
    }

    const targetCols = await sql<{ table_name: string; attname: string }[]>`
      SELECT c.relname AS table_name, a.attname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
    `;
    const targetMap = new Map<string, Set<string>>();
    for (const r of targetCols) {
      let s = targetMap.get(r.table_name);
      if (!s) {
        s = new Set();
        targetMap.set(r.table_name, s);
      }
      s.add(r.attname);
    }
    for (const t of sourceTables) {
      const cols = targetMap.get(t.name);
      if (!cols) {
        throw new Error(`目标 PG 16 缺少源表 public.${t.name}（请检查迁移版本是否与源库一致）`);
      }
      for (const c of t.columns) {
        if (!cols.has(c.name)) {
          throw new Error(`目标 PG 16 表 public.${t.name} 缺少列 ${c.name}`);
        }
      }
    }

    const nonPartitionTables = sourceTables.filter((t) => !t.isPartition).map((t) => `public.${quoteIdent(t.name)}`);
    const partitionParents = [
      ...new Set(
        sourceTables
          .filter((t) => t.isPartition && t.parentName)
          .map((t) => `public.${quoteIdent(t.parentName ?? "")}`),
      ),
    ];
    const toTruncate = [...nonPartitionTables, ...partitionParents];
    if (toTruncate.length > 0) {
      await sql.unsafe(`TRUNCATE TABLE ${toTruncate.join(", ")} CASCADE`);
    }
  } finally {
    await sql.end();
  }
}

async function flushInsertChunks(
  tx: postgres.TransactionSql,
  table: TableSpec,
  rows: (string | null)[][],
  maxRowsPerInsert: number,
) {
  let buf: (string | null)[][] = [];
  let bufBytes = 0;

  const commitBuf = async () => {
    if (buf.length === 0) return;
    const insertSql = buildBatchInsertSql(table.schema, table.name, table.columns, buf.length);
    const params: (string | null)[] = new Array(buf.length * table.columns.length);
    let p = 0;
    for (const row of buf) {
      for (let i = 0; i < row.length; i++) params[p++] = row[i] ?? null;
    }
    await tx.unsafe(insertSql, params);
    buf = [];
    bufBytes = 0;
  };

  for (const row of rows) {
    let rowBytes = 64;
    for (let i = 0; i < row.length; i++) {
      const v = row[i];
      if (v !== null && v !== undefined) rowBytes += v.length;
    }
    if (buf.length > 0 && (buf.length >= maxRowsPerInsert || bufBytes + rowBytes > MAX_PAYLOAD_BYTES_PER_INSERT)) {
      await commitBuf();
    }
    buf.push(row);
    bufBytes += rowBytes;
  }
  await commitBuf();
}

async function streamOneTable(
  pg: PGlite,
  tx: postgres.TransactionSql,
  table: TableSpec,
  opts: { sampleLimit?: number; onMemorySample: () => void },
): Promise<number> {
  if (table.columns.length === 0 || table.heapBytes === 0) return 0;

  const selectCols = table.columns
    .map((c) => `CASE WHEN ${quoteIdent(c.name)} IS NULL THEN NULL ELSE ${quoteIdent(c.name)}::text END`)
    .join(", ");
  const isHeavy = table.tableBytes >= HEAVY_TABLE_BYTES_THRESHOLD;
  const maxRowsPerInsert = resolveSafeBatchLimit(table.columns.length, isHeavy);
  const fullTable = `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
  const totalBlocks = Math.ceil(table.heapBytes / 8192);
  const stride = resolveTidBlockStride(table.heapBytes, table.tableBytes);
  const remainingCap = () =>
    opts.sampleLimit !== undefined ? Math.max(0, opts.sampleLimit - copied) : Number.POSITIVE_INFINITY;

  let copied = 0;

  // Uniform sequential Tid Range Scan across every table (with or without PK):
  // zero B-tree random-IO seeks on UUIDv4 primary keys, zero sorts, strictly O(N) single-pass disk scan.
  for (let block = 0; block < totalBlocks && remainingCap() > 0; block += stride) {
    const endBlock = block + stride;
    const where =
      endBlock >= totalBlocks
        ? `ctid >= '(${block},1)'::tid`
        : `ctid >= '(${block},1)'::tid AND ctid < '(${endBlock},1)'::tid`;
    const limitClause = opts.sampleLimit !== undefined ? ` LIMIT ${remainingCap()}` : "";
    const res = await pg.query<(string | null)[]>(
      `SELECT ${selectCols} FROM ${fullTable} WHERE ${where}${limitClause}`,
      [],
      { rowMode: "array" },
    );
    if (res.rows.length === 0) continue;
    await flushInsertChunks(tx, table, res.rows, maxRowsPerInsert);
    copied += res.rows.length;
    opts.onMemorySample();
  }

  return copied;
}

async function alignAllSequences(sql: postgres.Sql) {
  const seqs = await sql<
    { seq_schema: string; seq_name: string; tbl_schema: string; tbl_name: string; col_name: string }[]
  >`
    SELECT
      sn.nspname AS seq_schema,
      s.relname AS seq_name,
      tn.nspname AS tbl_schema,
      t.relname AS tbl_name,
      a.attname AS col_name
    FROM pg_class s
    JOIN pg_namespace sn ON sn.oid = s.relnamespace
    JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
    JOIN pg_class t ON t.oid = d.refobjid
    JOIN pg_namespace tn ON tn.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
    WHERE s.relkind = 'S' AND sn.nspname IN ('public', 'drizzle')
  `;
  for (const s of seqs) {
    const seqFull = `${quoteIdent(s.seq_schema)}.${quoteIdent(s.seq_name)}`;
    const tblFull = `${quoteIdent(s.tbl_schema)}.${quoteIdent(s.tbl_name)}`;
    const col = quoteIdent(s.col_name);
    await sql.unsafe(
      `SELECT setval('${s.seq_schema}.${s.seq_name}', COALESCE((SELECT MAX(${col}) FROM ${tblFull}), 1), (SELECT MAX(${col}) IS NOT NULL FROM ${tblFull}))`,
    );
    console.log(`  ✓ 序列对齐: ${seqFull} <- ${tblFull}.${col}`);
  }
}

async function runStreamingMigration(
  pgliteDir: string,
  targetUrl: string,
  opts: { sampleLimit?: number; verbose?: boolean } = {},
): Promise<MigrationTelemetry> {
  const startedAt = Date.now();
  let peakRssBytes = process.memoryUsage().rss;
  let peakHeapUsedBytes = process.memoryUsage().heapUsed;
  const sampleMemory = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRssBytes) peakRssBytes = m.rss;
    if (m.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = m.heapUsed;
  };

  const { pg, ready } = openPglite(pgliteDir);
  await ready;
  sampleMemory();

  try {
    const sourceTables = await introspectSourceTables(pg);
    console.log(`→ 已扫描源库 PGlite: ${sourceTables.length} 张表（含分区叶表，自动排除 generated 存储列）`);

    console.log("→ 初始化目标 PG 16 表结构（官方 Drizzle migrations + ensureMessagePartitions）...");
    await syncPartitionsAndSchema(targetUrl, sourceTables);
    Bun.gc(true);
    const baselineMem = process.memoryUsage();
    const baselineRssBytes = baselineMem.rss;
    const baselineHeapUsedBytes = baselineMem.heapUsed;
    peakRssBytes = baselineRssBytes;
    peakHeapUsedBytes = baselineHeapUsedBytes;

    const ordered = [...sourceTables].sort((a, b) => b.tableBytes - a.tableBytes);
    const sql = postgres(targetUrl, { connect_timeout: 10, max: 1, onnotice: () => {} });
    let totalRows = 0;

    try {
      for (let idx = 0; idx < ordered.length; idx++) {
        const t = ordered[idx];
        if (!t) continue;
        let copied = 0;
        await sql.begin(async (tx) => {
          await tx.unsafe("SET LOCAL session_replication_role = 'replica'");
          await tx.unsafe("SET LOCAL synchronous_commit = off");
          copied = await streamOneTable(pg, tx, t, {
            sampleLimit: opts.sampleLimit,
            onMemorySample: sampleMemory,
          });
        });
        totalRows += copied;
        if (t.tableBytes >= 5 * 1024 * 1024 || copied >= 10_000) {
          Bun.gc(false);
          if (copied > 0) {
            const m = process.memoryUsage();
            console.log(
              `  [${idx + 1}/${ordered.length}] ${t.name.padEnd(28)} ${String(copied).padStart(8)} 行  (RSS=${fmtMb(m.rss)}, ΔRSS=${fmtMb(Math.max(0, m.rss - baselineRssBytes))}, Heap=${fmtMb(m.heapUsed)})`,
            );
          }
        } else if (copied > 0 && opts.verbose) {
          console.log(`  [${idx + 1}/${ordered.length}] ${t.name.padEnd(28)} ${String(copied).padStart(8)} 行`);
        }
      }

      console.log("→ 对齐全部序列并执行 ANALYZE...");
      await alignAllSequences(sql);
      await sql.unsafe("ANALYZE");

      console.log(`→ 执行全量 ${sourceTables.length} 表行数 1:1 校验...`);
      const mismatches: Array<{ table: string; source: number; target: number }> = [];
      for (const t of sourceTables) {
        const fullTable = `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`;
        const srcRes = await pg.query<{ cnt: string }>(`SELECT count(*)::bigint AS cnt FROM ${fullTable}`);
        const rawSrcCount = Number(srcRes.rows[0]?.cnt ?? 0);
        const expectedCount = opts.sampleLimit !== undefined ? Math.min(rawSrcCount, opts.sampleLimit) : rawSrcCount;
        const [dstRes] = await sql.unsafe<{ cnt: string }[]>(`SELECT count(*)::bigint AS cnt FROM ${fullTable}`);
        const dstCount = Number(dstRes?.cnt ?? 0);
        if (expectedCount !== dstCount) {
          mismatches.push({ table: t.name, source: expectedCount, target: dstCount });
        }
      }

      const [sizeRes] = await sql<{ bytes: string }[]>`SELECT pg_database_size(current_database())::bigint AS bytes`;
      const targetDbBytes = Number(sizeRes?.bytes ?? 0);

      const [tsvCheck] = await sql<{ total: string; non_null_tsv: string }[]>`
        SELECT count(*)::bigint AS total, count(tsv)::bigint AS non_null_tsv FROM public.search_documents
      `;
      if (tsvCheck && Number(tsvCheck.total) > 0 && Number(tsvCheck.non_null_tsv) === 0) {
        throw new Error("校验失败: search_documents.tsv generated 存储列未自动生成！");
      }

      console.log("→ 校验 JSON/JSONB 列无迁移引入的双重编码...");
      await verifyJsonbNotDoubleEncoded(
        {
          queryTarget: async (sqlText) => (await sql.unsafe(sqlText)) as unknown as Array<Record<string, unknown>>,
          querySource: async (sqlText) => (await pg.query(sqlText)).rows as Array<Record<string, unknown>>,
        },
        sourceTables,
      );

      sampleMemory();
      return {
        tablesMigrated: sourceTables.length,
        totalRows,
        elapsedMs: Date.now() - startedAt,
        baselineRssBytes,
        peakRssBytes,
        baselineHeapUsedBytes,
        peakHeapUsedBytes,
        targetDbBytes,
        mismatches,
      };
    } finally {
      await sql.end();
    }
  } finally {
    await pg.close();
  }
}

async function checkActiveRunsInPglite(pgliteDir: string) {
  const { pg, ready } = openPglite(pgliteDir);
  try {
    await ready;
    const res = await pg.query<{ status: string; cnt: string }>(
      "SELECT status, count(*)::bigint AS cnt FROM public.agent_runs WHERE status IN ('running', 'queued') GROUP BY status",
    );
    return res.rows;
  } finally {
    await pg.close();
  }
}

async function waitForHealth(port: string, timeoutMs = 45_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const body = (await res.json()) as { status?: string; database?: string };
        if (body.status === "ok" && body.database === "ok") return true;
      }
    } catch {
      // retry until timeout
    }
    await Bun.sleep(500);
  }
  return false;
}

async function cmdPrepare(plistPath: string, adminUrl: string, targetUrl: string, pgliteDirArg?: string) {
  console.log("=== [1/4] 检查本机 PostgreSQL 16 & pgvector 扩展 ===");
  const pgState = await ensurePgVector(adminUrl);
  const targetDb = dbNameFromUrl(targetUrl);
  const admin = postgres(adminUrl, { connect_timeout: 5, max: 1 });
  try {
    const exists = await admin`SELECT 1 FROM pg_database WHERE datname = ${targetDb}`;
    if (exists.length === 0) {
      await admin.unsafe(`CREATE DATABASE ${quoteIdent(targetDb)} OWNER waybi ENCODING 'UTF8'`);
      console.log(`✓ 已创建目标库 ${targetDb}`);
    }
  } finally {
    await admin.end();
  }
  await verifyVectorLoadable(targetUrl);
  console.log(`✓ 已在 ${targetDb} 事务回滚探针中实测 CREATE EXTENSION vector + L2 向量运算通过`);

  console.log("\n=== [2/4] 检查 PostgreSQL 16 内存参数（16 GB 宿主机建议） ===");
  for (const [k, rec] of Object.entries(PG16_RECOMMENDED_SETTINGS)) {
    console.log(`  ${k.padEnd(22)} 当前=${(pgState.settings[k] ?? "?").padEnd(16)} 推荐=${rec}`);
  }

  console.log("\n=== [3/4] 审计 chat.agentes.server.plist 与启动入口 ===");
  const plist = readPlistJson(plistPath);
  const uid = process.getuid?.() ?? os.userInfo().uid;
  const liveEnv = readLiveLaunchdEnv(uid);
  const diskEnv = plist.EnvironmentVariables ?? {};
  const dataDir = resolveDataDir(plist, pgliteDirArg);
  const files = nativeFiles(dataDir);
  const pgliteDir = resolvePgliteDir(plist, pgliteDirArg);

  console.log(`Plist 路径: ${plistPath}`);
  console.log(`当前命令:   ${(plist.ProgramArguments ?? []).join(" ")}`);
  console.log(`工作目录:   ${plist.WorkingDirectory ?? "(默认)"}`);
  console.log(`数据目录:   ${dataDir} (PGlite: ${pgliteDir})`);

  const usesNativeEntry = (plist.ProgramArguments ?? []).some((a) => /native\.(ts|js)$|agentes-server$/.test(a));
  if (usesNativeEntry) {
    console.log(
      "ℹ️ 检测到当前入口为 native.ts（强制覆写 DATABASE_URL=pglite://）；切库版 plist 将自动切换为 `bun --env-file=<dataDir> env + apps/server/src/main.ts` 并补齐 FILES_DIR / EXTRA_TRUSTED_ORIGINS。",
    );
  }

  if (liveEnv) {
    const diff = diffEnvs(liveEnv, diskEnv);
    if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
      console.log("✓ 磁盘 plist 与 launchd 内存运行环境完全一致");
    } else {
      console.log(`ℹ️ 磁盘与运行环境差异: +${diff.added.length} -${diff.removed.length} ~${diff.changed.length}`);
    }
  }

  if (!existsSync(files.env)) {
    throw new Error(`未找到数据目录环境配置文件: ${files.env}`);
  }
  console.log("✓ 数据目录环境配置文件存在（启动时由 bun --env-file 直接加载，不在此脚本中读取）");
  const du = runCmd("du", ["-sh", pgliteDir]);
  console.log(`✓ PGlite 源目录体积: ${du.stdout.split(/\s+/)[0] ?? "未知"}`);

  console.log("\n=== [4/4] 生成并校验 PostgreSQL 16 版 plist 预览（零影响现网 4310） ===");
  const previewPath = `${plistPath}.pg-ready`;
  const updated = buildUpdatedPlist(plist, targetUrl, { dataDir });
  writePlistXml(previewPath, updated);
  console.log(`✓ 已生成并通过 plutil -lint 校验: ${previewPath}`);
  console.log(`  新 ProgramArguments: ${(updated.ProgramArguments ?? []).join(" ")}`);
  console.log(
    `  新参数: DATABASE_URL=${targetUrl}, DATABASE_POOL_MAX=${updated.EnvironmentVariables?.DATABASE_POOL_MAX}, OUTBOX_MAX_IN_FLIGHT=${updated.EnvironmentVariables?.OUTBOX_MAX_IN_FLIGHT}, OUTBOX_MAX_IN_FLIGHT_CEILING=${updated.EnvironmentVariables?.OUTBOX_MAX_IN_FLIGHT_CEILING}, OUTBOX_QUICK_SLOTS=${updated.EnvironmentVariables?.OUTBOX_QUICK_SLOTS}, EXTRA_TRUSTED_ORIGINS=${updated.EnvironmentVariables?.EXTRA_TRUSTED_ORIGINS ?? "(none)"}`,
  );
  console.log(
    "\n下一步建议：\n  1) 无停服流式演练: bun scripts/migrate-pglite-to-pg.ts dry-run\n  2) 审批通过后正式切库: bun scripts/migrate-pglite-to-pg.ts cutover",
  );
}

async function cmdDryRun(
  plistPath: string,
  adminUrl: string,
  pgliteDirArg?: string,
  sampleLimit?: number,
  keepDb = false,
) {
  console.log("=== [Dry-Run] 零停服流式迁移全量演练（APFS CoW 克隆源库 -> 临时 PG 16 库） ===");
  await ensurePgVector(adminUrl);
  const plist = readPlistJson(plistPath);
  const sourcePgliteDir = resolvePgliteDir(plist, pgliteDirArg);
  const dryRunUrl = replaceDbInUrl(adminUrl, DEFAULT_DRYRUN_DB);

  const tmpClone = mkdtempSync(join(os.tmpdir(), "pglite-dryrun-clone-"));
  const cloneDbDir = join(tmpClone, "db");
  try {
    console.log(`→ APFS CoW 克隆源库 ${sourcePgliteDir} -> ${cloneDbDir}（零写入源库、零磁盘倍增）...`);
    const cp = runCmd("cp", ["-cR", sourcePgliteDir, cloneDbDir]);
    if (cp.code !== 0) throw new Error(`APFS CoW 克隆失败: ${cp.stderr || cp.stdout}`);
    rmSync(join(cloneDbDir, "postmaster.pid"), { force: true });
    rmSync(join(cloneDbDir, "db.lock"), { force: true });

    console.log(`→ 重建临时演练库 ${DEFAULT_DRYRUN_DB}...`);
    await recreateDatabase(adminUrl, DEFAULT_DRYRUN_DB);

    const report = await runStreamingMigration(cloneDbDir, dryRunUrl, { sampleLimit });
    console.log("\n=== Dry-Run 演练结果 ===");
    console.log(`  迁移表数:       ${report.tablesMigrated}`);
    console.log(
      `  迁移总行数:     ${report.totalRows.toLocaleString()}${sampleLimit ? ` (单表抽样上限 ${sampleLimit})` : " (100% 全量)"}`,
    );
    console.log(`  总耗时:         ${(report.elapsedMs / 1000).toFixed(2)} s`);
    console.log(`  目标 PG16 体积: ${fmtMb(report.targetDbBytes)}`);
    console.log(
      `  流式内存增量:   ΔRSS=${fmtMb(Math.max(0, report.peakRssBytes - report.baselineRssBytes))} | ΔHeap=${fmtMb(Math.max(0, report.peakHeapUsedBytes - report.baselineHeapUsedBytes))} (含 PGlite WASM 基线: RSS ${fmtMb(report.baselineRssBytes)} -> 峰值 ${fmtMb(report.peakRssBytes)})`,
    );
    console.log(`  行数不一致表数: ${report.mismatches.length}`);

    if (report.mismatches.length > 0) {
      for (const m of report.mismatches) {
        console.error(`  ✗ MISMATCH ${m.table}: source=${m.source} target=${m.target}`);
      }
      throw new Error(`Dry-Run 校验失败: ${report.mismatches.length} 张表行数不一致`);
    }
    console.log("✓ Dry-Run 全表 100% 一致，流式内存安全可控！");
  } finally {
    rmSync(tmpClone, { recursive: true, force: true });
    if (!keepDb) {
      await dropDatabaseIfExists(adminUrl, DEFAULT_DRYRUN_DB);
      console.log(`✓ 已清理临时演练库 ${DEFAULT_DRYRUN_DB} 与 CoW 临时目录`);
    }
  }
}

async function cmdCutover(
  plistPath: string,
  adminUrl: string,
  targetUrl: string,
  pgliteDirArg?: string,
  force = false,
) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const uid = process.getuid?.() ?? os.userInfo().uid;
  const serviceTarget = `gui/${uid}/${LABEL}`;
  const targetDb = dbNameFromUrl(targetUrl);

  console.log("=== [1/7] 校验 PostgreSQL 16 & pgvector ===");
  await ensurePgVector(adminUrl);

  const plist = readPlistJson(plistPath);
  const dataDir = resolveDataDir(plist, pgliteDirArg);
  const pgliteDir = resolvePgliteDir(plist, pgliteDirArg);
  const port = plist.EnvironmentVariables?.PORT ?? DEFAULT_PORT;

  console.log("\n=== [2/7] 备份现网 plist 并停服释放 PGlite 锁 ===");
  const backupPath = `${plistPath}.bak-pglite-${stamp}`;
  copyFileSync(plistPath, backupPath);
  chmodSync(backupPath, 0o600);
  console.log(`✓ 已备份原 PGlite plist -> ${backupPath}（源 PGlite 目录 ${pgliteDir} 保持原样不改动）`);

  const prePids = runCmd("lsof", ["-t", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"])
    .stdout.split(/\s+/)
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 1);

  runCmd("launchctl", ["bootout", serviceTarget]);
  let stoppedCleanly = false;
  for (let i = 0; i < 90; i++) {
    const check = runCmd("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
    const portFree = check.code !== 0 || !check.stdout.trim();
    const pidsAlive = prePids.some((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (portFree && !pidsAlive) {
      stoppedCleanly = true;
      break;
    }
    await Bun.sleep(500);
  }
  if (!stoppedCleanly) {
    throw new Error(`45 秒内 ${serviceTarget} 未完全退出（prePids=${prePids.join(",")}），中止切库并自动恢复`);
  }
  await Bun.sleep(1000);
  console.log(`✓ ${serviceTarget} 已完全退出，端口 ${port} 与文件锁已释放`);

  let switched = false;
  try {
    console.log("\n=== [3/7] 检查是否存在活跃运行任务 ===");
    if (!force) {
      const active = await checkActiveRunsInPglite(pgliteDir);
      if (active.length > 0) {
        throw new Error(
          `检测到未完成 agent_runs (${JSON.stringify(active)})；如需强制切库请加 --force，当前将自动恢复原 PGlite 服务`,
        );
      }
    }

    console.log(`\n=== [4/7] 重建目标库 ${targetDb} 并执行全量流式迁移 ===`);
    await recreateDatabase(adminUrl, targetDb);
    const report = await runStreamingMigration(pgliteDir, targetUrl);
    console.log(
      `✓ 流式搬运完成: ${report.tablesMigrated} 表 / ${report.totalRows.toLocaleString()} 行 / ${(report.elapsedMs / 1000).toFixed(2)}s / PG16=${fmtMb(report.targetDbBytes)} / PeakRSS=${fmtMb(report.peakRssBytes)}`,
    );
    if (report.mismatches.length > 0) {
      throw new Error(`全表校验失败 (${report.mismatches.length} 表不一致): ${JSON.stringify(report.mismatches)}`);
    }

    console.log("\n=== [5/7] 写入 PostgreSQL 16 版 launchd plist ===");
    const updated = buildUpdatedPlist(plist, targetUrl, { dataDir, port });
    writePlistXml(plistPath, updated);
    console.log(`✓ 已更新 ${plistPath} -> main.ts + ${targetUrl}`);

    console.log("\n=== [6/7] 拉起 chat.agentes.server 并健康检查 ===");
    const boot = runCmd("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
    if (boot.code !== 0) throw new Error(`launchctl bootstrap 失败: ${boot.stderr || boot.stdout}`);

    const healthy = await waitForHealth(port, 45_000);
    if (!healthy) throw new Error(`45 秒内 http://127.0.0.1:${port}/api/health 未返回 ok`);
    switched = true;

    console.log("\n=== [7/7] 切库成功！ ===");
    console.log(`✓ 服务已在 PostgreSQL 16 上健康运行 (http://127.0.0.1:${port}/api/health ok)`);
    console.log("✓ 秒级回滚命令（原源库目录完好保留）:");
    console.log(`  bun scripts/migrate-pglite-to-pg.ts rollback --backup "${backupPath}"`);
  } catch (err) {
    if (!switched) {
      console.error("\n⚠️ 切库中止，正在自动恢复原 PGlite 服务...");
      copyFileSync(backupPath, plistPath);
      chmodSync(plistPath, 0o600);
      runCmd("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
      console.error("✓ 已自动切回原 PGlite plist 并重新拉起服务");
    }
    throw err;
  }
}

async function cmdRollback(plistPath: string, explicitBackup?: string) {
  const uid = process.getuid?.() ?? os.userInfo().uid;
  const serviceTarget = `gui/${uid}/${LABEL}`;
  const dir = dirname(plistPath);
  const base = `${LABEL}.plist.bak-`;
  const backup =
    explicitBackup ??
    readdirSync(dir)
      .filter((f) => f.startsWith(base))
      .sort()
      .at(-1);
  if (!backup) throw new Error(`在 ${dir} 下未找到 ${base}* 备份文件`);
  const fullBackup = explicitBackup ? resolve(explicitBackup) : join(dir, backup);

  console.log(`→ 正在停止 ${serviceTarget}...`);
  runCmd("launchctl", ["bootout", serviceTarget]);
  await Bun.sleep(1500);
  copyFileSync(fullBackup, plistPath);
  chmodSync(plistPath, 0o600);
  console.log(`✓ 已恢复 plist <- ${fullBackup}`);
  const boot = runCmd("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
  if (boot.code !== 0) throw new Error(`launchctl bootstrap 失败: ${boot.stderr || boot.stdout}`);

  const plist = readPlistJson(plistPath);
  const port = plist.EnvironmentVariables?.PORT ?? DEFAULT_PORT;
  const healthy = await waitForHealth(port, 30_000);
  if (!healthy) {
    console.warn("⚠️ 已拉起原 PGlite 服务，但 30 秒内 /api/health 未就绪，请检查 launchd 日志");
  } else {
    console.log(`✓ 秒级回滚完成，原 PGlite 服务已在 http://127.0.0.1:${port}/api/health 恢复正常`);
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      plist: { type: "string" },
      "admin-url": { type: "string" },
      "target-url": { type: "string" },
      "pglite-dir": { type: "string" },
      "sample-limit": { type: "string" },
      "keep-dryrun-db": { type: "boolean" },
      backup: { type: "string" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const action = values.help ? "help" : (positionals[0] ?? "prepare");
  const plistPath = resolve(values.plist ?? join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`));
  const adminUrl = values["admin-url"] ?? DEFAULT_PG_ADMIN_URL;
  const targetUrl = values["target-url"] ?? DEFAULT_PG_TARGET_URL;
  const sampleLimit = values["sample-limit"] ? Number.parseInt(values["sample-limit"], 10) : undefined;

  if (action === "help") {
    console.log(`Usage:
  bun scripts/migrate-pglite-to-pg.ts prepare [--plist <path>] [--pglite-dir <dir>]
  bun scripts/migrate-pglite-to-pg.ts dry-run [--sample-limit <N>] [--keep-dryrun-db] [--pglite-dir <dir>]
  bun scripts/migrate-pglite-to-pg.ts cutover [--plist <path>] [--pglite-dir <dir>] [--target-url <postgres://...>] [--force]
  bun scripts/migrate-pglite-to-pg.ts rollback [--plist <path>] [--backup <plist.bak>]\n`);
    process.exit(0);
  }

  try {
    if (action === "prepare") await cmdPrepare(plistPath, adminUrl, targetUrl, values["pglite-dir"]);
    else if (action === "dry-run")
      await cmdDryRun(plistPath, adminUrl, values["pglite-dir"], sampleLimit, values["keep-dryrun-db"] === true);
    else if (action === "cutover")
      await cmdCutover(plistPath, adminUrl, targetUrl, values["pglite-dir"], values.force === true);
    else if (action === "rollback") await cmdRollback(plistPath, values.backup);
    else throw new Error(`未知子命令: ${action}（支持 prepare | dry-run | cutover | rollback）`);
  } catch (err) {
    console.error(`\n✗ 执行失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
