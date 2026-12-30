import { Database as SQLite } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite, type QueryOptions, type Results, type Transaction } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { unaccent } from "@electric-sql/pglite/contrib/unaccent";
import { NodeFS } from "@electric-sql/pglite/nodefs";
import { vector } from "@electric-sql/pglite-pgvector";
import { pgDump } from "@electric-sql/pglite-tools/pg_dump";
import { storeAnyText } from "./storable";

/**
 * The database built into the server (native mode, ADR 0060 §2): PGlite, Postgres compiled to
 * WebAssembly (the engine the tests run on), with pgvector, keeping its files in one folder.
 */

/** The PGlite this build runs (pinned exactly in package.json) and the Postgres major of the files it writes. */
export const PGLITE_VERSION = "0.5.8";
export const PG_MAJOR = 18;

/** Loaded by every PGlite, built-in or in tests: a data folder that has one of them created opens only with it loaded. */
export const PGLITE_EXTENSIONS = { vector, unaccent, pg_trgm };

/** `pglite:///absolute/folder`: the folder, as written (no percent-encoding); on Windows `pglite:///C:\folder`. */
const PGLITE_URL = /^pglite:\/\/(\/.*)$/;
/** A Windows folder after the URL's third slash (`/C:\…`, `/C:/…`). */
const WINDOWS_DRIVE = /^\/[A-Za-z]:[\\/]/;

/** Next to the database's own files: the PGlite and the Postgres major that wrote them. */
export const FOLDER_FILE = "agentes.json";

export interface FolderVersion {
  pglite: string;
  pgMajor: number;
}

/** The folder of a `pglite:///…` database URL; null for any other URL. */
export function pgliteFolder(url: string): string | null {
  const path = PGLITE_URL.exec(url)?.[1];
  if (!path) return null;
  return WINDOWS_DRIVE.test(path) ? path.slice(1) : path;
}

/** The database URL of a folder (an absolute path): `pglite:///home/…`, or `pglite:///C:\Users\…` on Windows. */
export const pgliteUrl = (folder: string) => `pglite://${folder.startsWith("/") ? "" : "/"}${folder}`;

/** The folder holds another Postgres major's files: it opens only after a dump and a restore. */
export class PgMajorMismatchError extends Error {
  constructor(
    readonly folder: string,
    readonly folderMajor: number,
  ) {
    super(
      `The database in ${folder} was written by Postgres ${folderMajor}, and this version runs Postgres ${PG_MAJOR}: it needs a dump with the previous version and a restore with this one.`,
    );
    this.name = "PgMajorMismatchError";
  }
}

/** What wrote the files in `folder`: its `agentes.json`, else Postgres's own `PG_VERSION`; null for a new folder. */
export function folderVersion(folder: string): FolderVersion | null {
  try {
    const v = JSON.parse(readFileSync(join(folder, FOLDER_FILE), "utf8")) as Partial<FolderVersion>;
    if (typeof v.pgMajor === "number") return { pglite: String(v.pglite ?? ""), pgMajor: v.pgMajor };
  } catch {
    // not there, or not ours: Postgres's own file says the major
  }
  try {
    const major = Number.parseInt(readFileSync(join(folder, "PG_VERSION"), "utf8"), 10);
    if (Number.isInteger(major)) return { pglite: "", pgMajor: major };
  } catch {
    // a new folder
  }
  return null;
}

/** Whether `folder` holds no database yet (missing, or empty). */
export function isEmptyFolder(folder: string): boolean {
  try {
    return readdirSync(folder).length === 0;
  } catch {
    return !existsSync(folder);
  }
}

function recordFolder(folder: string) {
  const current = folderVersion(folder);
  if (current?.pglite === PGLITE_VERSION && current.pgMajor === PG_MAJOR) return;
  const file = join(folder, FOLDER_FILE);
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ pglite: PGLITE_VERSION, pgMajor: PG_MAJOR })}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** Another process has the folder's database open: two Postgres engines writing one folder corrupt it. */
export class DatabaseInUseError extends Error {
  constructor(readonly folder: string) {
    super(`The database in ${folder} is open in another program. Stop that one first.`);
    this.name = "DatabaseInUseError";
  }
}

/** The file beside a database folder whose lock says a process has that database open. */
export const folderLockFile = (folder: string) => `${folder}.lock`;

/**
 * Every lock this process holds. Bun closes a SQLite handle the garbage collector reclaims, and the system
 * drops its lock with it: a database dropped without being closed would let another process open its folder.
 */
const heldLocks = new Set<SQLite>();

/**
 * Locks `folder` for this process until the returned function runs, or the process ends however it ends:
 * the lock is the system's own file lock, which SQLite takes on an empty file for an open write transaction.
 * The file sits beside the folder, never in it: Postgres opens every file of its folder when it recovers, and
 * closing any descriptor of a file drops this process's lock on it.
 */
function lockFolder(folder: string): () => void {
  const lock = new SQLite(folderLockFile(folder), { create: true });
  try {
    // Nothing is ever written: a journal on disk would only be a file a crash leaves behind.
    lock.exec("PRAGMA journal_mode = MEMORY");
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") throw new DatabaseInUseError(folder);
    throw error;
  }
  heldLocks.add(lock);
  return () => {
    heldLocks.delete(lock);
    lock.close();
  };
}

/**
 * PGlite starts Postgres with fsync off (`-F`), and its Node filesystem has no fsync, so a commit reached the
 * system's cache with no promise of reaching the disk: a power cut could lose it or leave the folder unopenable.
 * Here Postgres syncs, through fsync() (PGlite's fdatasync does nothing), and each sync reaches the disk.
 */
const DURABLE_START = [...PGlite.defaultStartParams.filter((p) => p !== "-F"), "-c", "wal_sync_method=fsync"];

/**
 * PGlite is one Postgres process with no checkpointer beside it: neither `checkpoint_timeout` nor `max_wal_size`
 * starts a checkpoint, so the write-ahead log of a server that stays up would grow until the disk is full
 * (ADR 0060 §2). The adapter asks for one once this much log was written since the last.
 */
export const CHECKPOINT_AFTER_BYTES = 128 * 1024 * 1024;
/** How often, at most, the log written since the last checkpoint is measured. */
export const CHECKPOINT_LOOK_MS = 1_000;
/** After a checkpoint fails, how long until it's tried again. */
const CHECKPOINT_RETRY_MS = 60_000;
const CHECKPOINT_DUE = `SELECT pg_current_wal_insert_lsn() - redo_lsn >= ${CHECKPOINT_AFTER_BYTES} AS due FROM pg_control_checkpoint()`;
/** The most log a checkpoint keeps to write over again (Postgres's own default is 1 GB). */
const LOG_KEPT = ["-c", "max_wal_size=256MB"];

type EmscriptenOptions = Parameters<NodeFS["init"]>[1];
type PostgresModule = Parameters<NonNullable<EmscriptenOptions["preRun"]>[number]>[0];

interface NodeStream {
  nfd?: number;
  node: unknown;
}

/** What a system says when it can't sync a folder: the answers Postgres lets pass for one (`fsync_fname_ext`), and EPERM. */
const FOLDER_SYNC_REFUSED = new Set(["EISDIR", "EPERM", "EACCES", "EBADF", "EINVAL"]);
const refused = (error: unknown) => FOLDER_SYNC_REFUSED.has((error as { code?: string } | null)?.code ?? "");

/**
 * Syncs a folder's list of files, after Postgres created or renamed one in it. Windows can't open a folder to read it
 * (`openSync(folder, "r")` fails there), so it skips; a system that refuses is let through, as Postgres does. Thrown,
 * either one became an error inside Postgres's fsync, which aborted the database ("Aborted()") as soon as an existing
 * folder was opened on Windows. `io`: the filesystem calls (tests replace them).
 */
export function syncFolder(
  path: string,
  platform: string = process.platform,
  io: Pick<typeof fs, "openSync" | "fsyncSync" | "closeSync"> = fs,
): void {
  if (platform === "win32") return;
  let fd: number;
  try {
    fd = io.openSync(path, "r");
  } catch (error) {
    if (refused(error)) return;
    throw error;
  }
  try {
    io.fsyncSync(fd);
  } catch (error) {
    if (!refused(error)) throw error;
  } finally {
    io.closeSync(fd);
  }
}

class DurableNodeFS extends NodeFS {
  override async init(pg: PGlite, opts: EmscriptenOptions) {
    const { emscriptenOpts } = await super.init(pg, opts);
    const addSync = (mod: PostgresModule) => {
      const nodefs = mod.FS.filesystems.NODEFS as unknown as {
        stream_ops: { fsync?: (stream: NodeStream) => number };
        realPath(node: unknown): string;
        tryFSOperation<T>(run: () => T): T;
      };
      nodefs.stream_ops.fsync = (stream) =>
        nodefs.tryFSOperation(() => {
          if (stream.nfd !== undefined) {
            fs.fsyncSync(stream.nfd);
            return 0;
          }
          // A folder (Postgres syncs one after creating or renaming a file in it).
          syncFolder(nodefs.realPath(stream.node));
          return 0;
        });
    };
    return { emscriptenOpts: { ...emscriptenOpts, preRun: [...(emscriptenOpts.preRun ?? []), addSync] } };
  }
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A low turn waiting this long goes before the high queue once: a busy screen never starves a worker. */
const LOW_PROMOTES_AFTER_MS = 200;

/**
 * Which queue a statement joins: `high` is a request someone is waiting on (the app's own HTTP reads), `low` is
 * background work (agents, workers). Outside `dbLane.run` it is low, as every caller was before the two queues.
 */
export type DbLane = "high" | "low";
export const dbLane = new AsyncLocalStorage<DbLane>();

/**
 * Marks work that may rightly run long (`untimedTransaction`, workspace deletes, backfills): the queue's
 * diagnostics flag its turn as long, so the server's watchdog gives it a higher limit instead of ending the
 * process at the normal stuck-turn limit.
 */
export const longTurn = new AsyncLocalStorage<boolean>();

/** What kind of work a turn is, as the stuck-turn diagnostics name it. */
export type PgliteTurnKind = "query" | "exec" | "transaction";

/** One turn of the serial queue, as the diagnostics snapshot it: enough to name the work that is stuck. */
export interface PgliteTurnDiagnostics {
  kind: PgliteTurnKind;
  lane: DbLane;
  /** The SQL, shortened to one line, or `transaction` for a transaction (whose statements run inside it). */
  label: string;
  /** When the turn joined its queue (epoch ms). */
  enqueuedAt: number;
  /** When the turn started running (epoch ms); null while it still waits. */
  startedAt: number | null;
  /** How long it has been waiting or running, at the snapshot (ms). */
  waitedMs: number;
  /** How long it has been running, at the snapshot (ms); null while it still waits. */
  runningMs: number | null;
  /** Whether this is a known long turn (`untimedTransaction`, `VACUUM`/`ANALYZE`), given a higher watchdog limit. */
  longTurn: boolean;
  /** Where the turn was asked for, captured as it queued: the caller to fix when a turn never ends. */
  stack: string;
}

/** The serial queue at one moment: the turn holding it, and who waits behind it in each lane. */
export interface PgliteQueueDiagnostics {
  running: PgliteTurnDiagnostics | null;
  high: PgliteTurnDiagnostics[];
  low: PgliteTurnDiagnostics[];
}

/** A turn still running this long is reported once (see `openPglite`'s `onStuckTurn`): it may be stuck for good. */
export const PGLITE_STUCK_TURN_MS = 15_000;

type Turn<T> = {
  work: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  /** When it started waiting: a low turn this old goes before a high one, so a busy page never starves the rest. */
  at: number;
  /** Monotonic milliseconds when it started waiting, immune to wall-clock changes. */
  atMono: number;
  lane: DbLane;
  kind: PgliteTurnKind;
  label: string;
  longTurn: boolean;
  /** Captured at enqueue and formatted lazily, only when diagnostics or a refusal need the stack. */
  stackError: Error;
  startedAt: number | null;
  /** Monotonic milliseconds when it started running; null while it waits. */
  startedMono: number | null;
  warned: boolean;
  /** The one-shot stuck report for this turn, while it runs; cleared when it ends. */
  timer: ReturnType<typeof setTimeout> | null;
};

/** The SQL as one short line, for a turn's label: a statement can be a page long. */
const turnLabel = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 200);

/** The call stack as a few lines: where a turn was asked for, without a whole report's worth of frames. */
const formatTurnStack = (error: Error) => error.stack?.split("\n").slice(0, 12).join("\n") ?? "";

/** Captures a stack without formatting it: the split/join runs only when diagnostics or a refusal need it. */
const captureTurnStack = () => new Error("pglite turn");

/** `VACUUM` and `ANALYZE` maintenance statements, with optional leading SQL comments, as known long turns. */
const MAINTENANCE_SQL = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:vacuum|analyze)\b/i;
export const isPgliteMaintenanceSql = (sql: string) => MAINTENANCE_SQL.test(sql);

/**
 * The database of one folder. PGlite answers within the same turn of the event loop, and hands its next
 * waiter the turn at once, so queries queued together (a page's requests, a migration, a busy worker) would
 * hold timers and sockets back until they all end: each query and transaction starts a turn after the one
 * before it, and so does each query inside a transaction. It also checkpoints the database while it's used.
 * Closing it lets another process open the folder.
 *
 * Two queues: a person's request goes before a worker's, so the rows they are opening do not wait behind a
 * page's ten other reads (or an agent's). A low turn waiting `LOW_PROMOTES_AFTER_MS` goes first once, so no
 * worker starves. A transaction holds the lane it started in for its whole length (`#inTurn`).
 *
 * The one queue is also the one way this database wedges for good: a turn that never ends (a transaction whose
 * callback waits for work outside it — on this database, a query on the outer handle, which queues behind the
 * very turn waiting for it) blocks every later turn, `select 1` included, so nothing answers again. Two guards:
 * a call made from inside a running turn is refused at once instead of queueing behind itself (`#turnScope`),
 * and a turn running past `PGLITE_STUCK_TURN_MS` is reported with where it was asked (`#diagnose`), so the next
 * sighting names the statement or transaction instead of only the silence behind it. `queueDiagnostics` exposes
 * the same snapshot to the server's watchdog, which ends the process for a fresh one when a turn will not end.
 */
class FolderPGlite extends PGlite {
  #high: Turn<unknown>[] = [];
  #low: Turn<unknown>[] = [];
  #running = false;
  #runningTurn: Turn<unknown> | null = null;
  #started = false;
  /** A low turn just went first: the next turn is high, so a queue of old low work can't keep the page behind it. */
  #lowGoesFirst = false;
  /** The turn running in this async context, while it runs: a query asked from inside it would queue behind it. */
  #turnScope = new AsyncLocalStorage<{ kind: PgliteTurnKind; label: string; active: boolean }>();
  #closing = false;
  #lookAt = performance.now() + CHECKPOINT_LOOK_MS;

  constructor(
    folder: string,
    private readonly unlock: () => void,
    private readonly stuckWarnMs: number = PGLITE_STUCK_TURN_MS,
    private readonly onStuckTurn: (diagnostics: PgliteQueueDiagnostics) => void = (diagnostics) =>
      console.warn(JSON.stringify({ event: "pglite-turn-stuck", folder, ...diagnostics })),
  ) {
    super({
      fs: new DurableNodeFS(folder),
      extensions: PGLITE_EXTENSIONS,
      startParams: [...DURABLE_START, ...LOG_KEPT],
    });
    storeAnyText(this.serializers);
    this.waitReady.then(
      () => {
        this.#started = true;
        this.#pump();
      },
      () => undefined,
    );
    // No standing timer for the stuck report: one held for every turn's lifetime would keep a dropped
    // database reachable for good (its folder lock is released by the garbage collector, see `lockFolder`).
    // Each running turn arms its own instead (`#pump`), cleared when the turn ends.
  }

  /** Reports a turn still running when its stuck timer fires: the queue behind it is not moving either. */
  #diagnose(turn: Turn<unknown>) {
    if (turn.warned || this.#runningTurn !== turn) return;
    turn.warned = true;
    this.onStuckTurn(this.queueDiagnostics());
  }

  /** The queue now: the turn holding it and who waits behind it, each named by its SQL and where it was asked. */
  queueDiagnostics(): PgliteQueueDiagnostics {
    const now = performance.now();
    const snapshot = (turn: Turn<unknown>): PgliteTurnDiagnostics => {
      let formattedStack: string | undefined;
      return {
        kind: turn.kind,
        lane: turn.lane,
        label: turn.label,
        enqueuedAt: turn.at,
        startedAt: turn.startedAt,
        waitedMs: Math.max(0, now - turn.atMono),
        runningMs: turn.startedMono === null ? null : Math.max(0, now - turn.startedMono),
        longTurn: turn.longTurn,
        get stack() {
          if (formattedStack === undefined) formattedStack = formatTurnStack(turn.stackError);
          return formattedStack;
        },
      };
    };
    return {
      running: this.#runningTurn ? snapshot(this.#runningTurn) : null,
      high: this.#high.map(snapshot),
      low: this.#low.map(snapshot),
    };
  }

  #inTurn<T>(kind: PgliteTurnKind, label: string, work: () => Promise<T>, sql?: string): Promise<T> {
    // Inside a running turn, a query on this handle (not the transaction's) can only wait for the turn that is
    // waiting for it: refuse it here, where the stack names the caller, instead of wedging the queue for good.
    // The transaction's own queries never come this way (they run on its handle), and neither do its nested
    // savepoints, so the refusal names exactly the calls that would deadlock. A turn already ended asks under
    // a scope since marked inactive (work it started without awaiting), and queues as usual.
    const scope = this.#turnScope.getStore();
    if (scope?.active) {
      const stack = formatTurnStack(captureTurnStack());
      console.warn(
        JSON.stringify({
          event: "pglite-reentrant-turn",
          refused: `${kind} (${label})`,
          inside: `${scope.kind} (${scope.label})`,
          stack,
        }),
      );
      return Promise.reject(
        new Error(
          `A ${kind} on the built-in database was asked from inside a running ${scope.kind} (${scope.label}), where it would wait behind that turn for ever: use the transaction it was given (tx) instead. Asked at:\n${stack}`,
        ),
      );
    }
    // While PGlite starts, its own queries (its types) and any made meanwhile run as they come: queued,
    // an early one would wait for a start that waits for the queries behind it. PGlite holds them all
    // until it has started.
    if (!this.#started) return work();
    const isLongTurn = longTurn.getStore() === true || (sql !== undefined && isPgliteMaintenanceSql(sql));
    return new Promise<T>((resolve, reject) => {
      const lane: DbLane = dbLane.getStore() === "high" ? "high" : "low";
      const turn: Turn<unknown> = {
        work: work as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        at: Date.now(),
        atMono: performance.now(),
        lane,
        kind,
        label,
        longTurn: isLongTurn,
        stackError: captureTurnStack(),
        startedAt: null,
        startedMono: null,
        warned: false,
        timer: null,
      };
      (lane === "high" ? this.#high : this.#low).push(turn);
      this.#pump();
      this.#checkpointWhenDue();
    });
  }

  #pump() {
    if (this.#running || !this.#started) return;
    const now = performance.now();
    const waitingLow = this.#low[0];
    const lowFirst = Boolean(waitingLow && !this.#lowGoesFirst && now - waitingLow.atMono >= LOW_PROMOTES_AFTER_MS);
    const turn = lowFirst ? this.#low.shift() : (this.#high.shift() ?? this.#low.shift());
    this.#lowGoesFirst = lowFirst;
    if (!turn) return;
    this.#running = true;
    turn.startedAt = Date.now();
    turn.startedMono = performance.now();
    this.#runningTurn = turn;
    turn.timer = setTimeout(() => this.#diagnose(turn), this.stuckWarnMs);
    turn.timer.unref();
    const scope = { kind: turn.kind, label: turn.label, active: true };
    nextTurn()
      .then(() => this.#turnScope.run(scope, turn.work))
      .then(turn.resolve, turn.reject)
      .finally(() => {
        scope.active = false;
        if (turn.timer) clearTimeout(turn.timer);
        turn.timer = null;
        if (this.#runningTurn === turn) this.#runningTurn = null;
        this.#running = false;
        this.#pump();
      });
  }

  /**
   * Queued behind the work that was just asked for, so it runs between transactions, never inside one. The looks
   * are spaced by `performance.now()`: by the computer's clock, one set back would stop them until it caught up.
   */
  #checkpointWhenDue() {
    if (this.#closing || performance.now() < this.#lookAt) return;
    this.#lookAt = performance.now() + CHECKPOINT_LOOK_MS;
    void dbLane.run("low", () =>
      this.#inTurn(
        "exec",
        "CHECKPOINT",
        async () => {
          try {
            if (this.#closing) return;
            const { rows } = await super.query<{ due: boolean }>(CHECKPOINT_DUE);
            if (rows[0]?.due && !this.#closing) await super.exec("CHECKPOINT");
          } catch (error) {
            if (this.#closing) return;
            this.#lookAt = performance.now() + CHECKPOINT_RETRY_MS;
            console.warn("The database could not be checkpointed, so its log keeps growing:", error);
          }
        },
        "CHECKPOINT",
      ),
    );
  }

  override query<T>(query: string, params?: unknown[], options?: QueryOptions): Promise<Results<T>> {
    return this.#inTurn("query", turnLabel(query), () => super.query<T>(query, params, options), query);
  }

  override exec(query: string, options?: QueryOptions): Promise<Results[]> {
    return this.#inTurn("exec", turnLabel(query), () => super.exec(query, options), query);
  }

  override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
    // The transaction's other members (rollback, closed) stay its own, through the prototype.
    return this.#inTurn("transaction", "transaction", () =>
      super.transaction((tx) =>
        callback(
          Object.create(tx, {
            query: {
              value: <R>(q: string, p?: unknown[], o?: QueryOptions) => nextTurn().then(() => tx.query<R>(q, p, o)),
            },
            exec: { value: (q: string, o?: QueryOptions) => nextTurn().then(() => tx.exec(q, o)) },
          }) as Transaction,
        ),
      ),
    );
  }

  override async close() {
    if (this.#runningTurn?.timer) clearTimeout(this.#runningTurn.timer);
    // Closing checkpoints by itself; one still queued has nothing to do.
    this.#closing = true;
    try {
      await super.close();
    } finally {
      this.unlock();
    }
  }
}

/** The built-in database opened from a folder, with its queue's diagnostics (see `PgliteQueueDiagnostics`). */
export type FolderDatabase = PGlite & { queueDiagnostics: () => PgliteQueueDiagnostics };

export interface OpenPgliteOptions {
  /** A turn running this long is reported as stuck, once per turn. Default `PGLITE_STUCK_TURN_MS`. */
  stuckWarnMs?: number;
  /** Where a stuck turn is reported. Default: one structured JSON line on `console.warn`. */
  onStuckTurn?: (diagnostics: PgliteQueueDiagnostics) => void;
}

/**
 * Opens the database in `folder`, creating it when the folder is new. Throws `PgMajorMismatchError`
 * before touching anything when the folder holds another Postgres major's files, and `DatabaseInUseError`
 * when another process has it open. `ready` resolves once PGlite has started and the folder records what
 * wrote it.
 */
export function openPglite(
  folder: string,
  options: OpenPgliteOptions = {},
): { pg: FolderDatabase; ready: Promise<void> } {
  const found = folderVersion(folder);
  if (found && found.pgMajor !== PG_MAJOR) throw new PgMajorMismatchError(folder, found.pgMajor);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const unlock = lockFolder(folder);
  try {
    const pg = new FolderPGlite(folder, unlock, options.stuckWarnMs, options.onStuckTurn);
    return { pg, ready: pg.waitReady.then(() => recordFolder(folder)) };
  } catch (error) {
    unlock();
    throw error;
  }
}

/**
 * Whether `bytes` end where a message of PostgreSQL's protocol does. Each is a byte for its kind, then its length, which
 * counts itself; the first of a connection has no kind, and its length begins with a zero, which is no kind's.
 */
function endsWhole(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.length) {
    const length = bytes[at] === 0 ? at : at + 1;
    if (length + 4 > bytes.length) return false;
    at = length + Math.max(4, view.getUint32(length));
  }
  return at === bytes.length;
}

/**
 * What `pgDump` asks of a PGlite, a message at a time. `pgDump` sends its write in 8 KiB pieces, and PGlite answers
 * nothing to a part of a message, so a longer one, as the LOCK of some 300 tables is, was waited for without end.
 */
function inWholeMessages(pg: PGlite): PGlite {
  let held = new Uint8Array(0);
  const asked: Pick<PGlite, "query" | "exec" | "execProtocolRawStream"> = {
    query: pg.query.bind(pg),
    exec: pg.exec.bind(pg),
    execProtocolRawStream(part, options) {
      const bytes = new Uint8Array(held.length + part.length);
      bytes.set(held);
      bytes.set(part, held.length);
      if (!endsWhole(bytes)) {
        held = bytes;
        return Promise.resolve();
      }
      held = new Uint8Array(0);
      return pg.execProtocolRawStream(bytes, options);
    },
  };
  return asked as PGlite;
}

/**
 * The whole database as plain SQL, with INSERTs instead of COPY: `restorePglite` and `psql` both run it,
 * so it also moves the data to a Postgres server (the Docker install's). No owners or grants, which name
 * roles that only exist where the dump was made.
 */
export async function dumpPglite(folder: string): Promise<string> {
  const { pg, ready } = openPglite(folder);
  try {
    await ready;
    const file = await pgDump({
      pg: inWholeMessages(pg),
      args: ["--rows-per-insert=100", "--no-owner", "--no-privileges"],
    });
    return await file.text();
  } finally {
    await pg.close();
  }
}

/** `pg_dump`'s archives, which only `pg_restore` reads, by how they begin: `-Fc`, and the first file of a `-Ft`. */
const ARCHIVE = /^(?:PGDMP|toc\.dat\0)/;
/**
 * The line that opens a block of COPY rows, or what may hold one that isn't: a quoted text, a name, a comment, a
 * function's body. A doubled quote reads as two quoted texts side by side, which skips the same characters.
 */
const COPY_OR_QUOTED = /'[^']*'|"[^"]*"|--[^\n]*|(\$\w*\$)[\s\S]*?\1|^COPY .+ FROM stdin;\r?$/gm;

function holdsCopy(dump: string): boolean {
  for (const [piece] of dump.matchAll(COPY_OR_QUOTED)) if (piece.startsWith("COPY ")) return true;
  return false;
}

/** The dump isn't SQL PGlite can run: `pg_dump` writes one only when asked to. */
export class DumpFormatError extends Error {
  constructor(found: string) {
    super(
      `This dump ${found}, which can't be restored here. Make it again with: pg_dump --inserts --no-owner --no-privileges`,
    );
    this.name = "DumpFormatError";
  }
}

/**
 * Runs a dump (`dumpPglite`, or `pg_dump --inserts --no-owner --no-privileges` of a Postgres server) into a new
 * database in `folder`. One with COPY blocks, or an archive, is refused with a `DumpFormatError` before it is created.
 */
export async function restorePglite(folder: string, dump: string): Promise<void> {
  if (!isEmptyFolder(folder)) throw new Error(`${folder} already holds a database`);
  if (ARCHIVE.test(dump)) throw new DumpFormatError("is a pg_dump archive (-Fc or -Ft)");
  if (holdsCopy(dump)) throw new DumpFormatError("has its rows in COPY blocks");
  const { pg, ready } = openPglite(folder);
  try {
    await ready;
    // The \restrict and \unrestrict lines a Postgres server's pg_dump writes are psql's, not SQL.
    await pg.exec(dump.replace(/^\\(?:un)?restrict [A-Za-z0-9]+$/gm, ""));
  } finally {
    await pg.close();
  }
}
