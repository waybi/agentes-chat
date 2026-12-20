import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { agyHomeLockDir } from "./agy-home";
import { withFileLockSync } from "./agy-lock";
import { antigravityChatsLockDir } from "./brain-antigravity";

const DAY_MS = 86_400_000;

/** Idle days before Antigravity conversation cache entries are moved to `.trash` (`RUNNER_SESSION_GC_DAYS`). */
export const DEFAULT_ANTIGRAVITY_SESSION_GC_DAYS = 7;
/** Days entries kept in `.trash` are finally deleted. */
export const DEFAULT_ANTIGRAVITY_TRASH_RETAIN_DAYS = 3;
/** Only these subfolders under `<home>/.gemini/antigravity` may be scanned or moved. */
export const ANTIGRAVITY_SESSION_CACHE_SUBDIRS = ["conversations", "brain", "implicit"] as const;
/** Only these subfolders under `<home>/.gemini/antigravity-cli` may be scanned or moved. */
export const ANTIGRAVITY_CLI_SESSION_CACHE_SUBDIRS = ["brain", "conversations"] as const;
/** First low-frequency runner maintenance check (5 minutes after startup). */
export const ANTIGRAVITY_SESSION_GC_FIRST_MS = 5 * 60_000;
/** How often the runner checks its Antigravity account folders. */
export const ANTIGRAVITY_SESSION_GC_INTERVAL_MS = 24 * 60 * 60_000;

/** `RUNNER_SESSION_GC_DAYS`: idle days before local Antigravity sessions are trashed (default 7). `0` disables. */
export function antigravitySessionGcDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RUNNER_SESSION_GC_DAYS?.trim();
  if (!raw) return DEFAULT_ANTIGRAVITY_SESSION_GC_DAYS;
  if (raw === "0") return 0;
  const days = Number.parseInt(raw, 10);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_ANTIGRAVITY_SESSION_GC_DAYS;
}

/** Where an Antigravity account's session cache lives. */
export const antigravitySessionDir = (home: string, subdir: (typeof ANTIGRAVITY_SESSION_CACHE_SUBDIRS)[number]) =>
  path.join(home, ".gemini", "antigravity", subdir);
/** Where an Antigravity CLI account's session cache lives. */
export const antigravityCliSessionDir = (
  home: string,
  subdir: (typeof ANTIGRAVITY_CLI_SESSION_CACHE_SUBDIRS)[number],
) => path.join(home, ".gemini", "antigravity-cli", subdir);
/** All strictly whitelisted Antigravity session cache directories scanned by GC. */
export const antigravitySessionCacheDirs = (home: string): string[] => [
  ...ANTIGRAVITY_CLI_SESSION_CACHE_SUBDIRS.map((subdir) => antigravityCliSessionDir(home, subdir)),
  ...ANTIGRAVITY_SESSION_CACHE_SUBDIRS.map((subdir) => antigravitySessionDir(home, subdir)),
];
/** Where expired session cache entries are parked before their final delete. */
export const antigravityTrashDir = (home: string) => path.join(home, ".trash");

export interface AntigravitySessionGcEntry {
  /** Path relative to the account home. */
  path: string;
  bytes: number;
  mtimeMs: number;
  /** Where the entry was moved, relative to the account home (omitted on a dry run). */
  trashedTo?: string;
}

export interface AntigravitySessionGcResult {
  home: string;
  dryRun: boolean;
  maxAgeDays: number;
  trashRetainDays: number;
  scannedEntries: number;
  /** Stale, unreferenced entries eligible for `.trash` (both dry-run and real runs). */
  eligibleEntries: number;
  eligibleBytes: number;
  movedEntries: number;
  movedBytes: number;
  keptActive: number;
  keptReferenced: number;
  keptFresh: number;
  /** Old `.trash` entries past retention (both dry-run and real runs). */
  eligibleTrashEntries: number;
  eligibleTrashBytes: number;
  purgedTrashEntries: number;
  purgedTrashBytes: number;
  cleanedMappings: number;
  failures: number;
  entries: AntigravitySessionGcEntry[];
}

interface MeasuredEntry {
  bytes: number;
  mtimeMs: number;
}

interface TrashEntry extends MeasuredEntry {
  name: string;
  path: string;
}

const isRealDirectory = (target: string): boolean => {
  try {
    const st = lstatSync(target);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

const stripExtension = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
};

/** Whether a cache entry name belongs to `chatId` (exact id, `<id>.json`, or another single extension). */
function entryIsChat(name: string, chatId: string): boolean {
  if (!chatId) return false;
  if (name === chatId) return true;
  if (stripExtension(name) === stripExtension(chatId)) return true;
  return name.startsWith(`${chatId}.`) || stripExtension(name).startsWith(`${chatId}.`);
}

/** Whether a `.trash/<ts>-<name>` entry was produced from `chatId`. */
function trashIsChat(trashName: string, chatId: string): boolean {
  if (!chatId) return false;
  const match = /^\d+-(.+)$/.exec(trashName);
  const raw = match?.[1] ?? trashName;
  return entryIsChat(raw, chatId);
}

/** Bytes and newest modification time of one entry, without following symbolic links. */
function measureEntry(target: string): MeasuredEntry | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(target);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return { bytes: 0, mtimeMs: st.mtimeMs };
  if (!st.isDirectory()) return { bytes: st.isFile() ? st.size : 0, mtimeMs: st.mtimeMs };
  let bytes = 0;
  let mtimeMs = st.mtimeMs;
  let children: string[];
  try {
    children = readdirSync(target);
  } catch {
    return { bytes, mtimeMs };
  }
  for (const child of children) {
    const measured = measureEntry(path.join(target, child));
    if (!measured) continue;
    bytes += measured.bytes;
    if (measured.mtimeMs > mtimeMs) mtimeMs = measured.mtimeMs;
  }
  return { bytes, mtimeMs };
}

function readChatsMap(chatsFile: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(chatsFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

function writeChatsMap(chatsFile: string, map: Record<string, string>) {
  const text = JSON.stringify(map);
  try {
    mkdirSync(path.dirname(chatsFile), { recursive: true });
    const tmp = `${chatsFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, chatsFile);
  } catch {
    try {
      writeFileSync(chatsFile, text, { mode: 0o600 });
    } catch {
      // best effort when the filesystem refuses the write
    }
  }
}

function listTrashEntries(trashDir: string): TrashEntry[] {
  if (!isRealDirectory(trashDir)) return [];
  let names: string[];
  try {
    names = readdirSync(trashDir).sort();
  } catch {
    return [];
  }
  const out: TrashEntry[] = [];
  for (const name of names) {
    const entryPath = path.join(trashDir, name);
    const measured = measureEntry(entryPath);
    if (!measured) continue;
    out.push({ name, path: entryPath, ...measured });
  }
  return out;
}

/** When an entry was put in `.trash`: the timestamp prefix when it is epoch ms, else its mtime. */
function trashEntryTime(name: string, mtimeMs: number): number {
  const match = /^(\d+)-/.exec(name);
  if (match?.[1]) {
    const stamp = Number(match[1]);
    if (Number.isFinite(stamp) && stamp >= 1_000_000_000_000) return stamp;
  }
  return mtimeMs;
}

function ensureTrashDir(trashDir: string) {
  if (!existsSync(trashDir)) {
    mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    return;
  }
  const st = lstatSync(trashDir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${trashDir} isn't a plain directory`);
}

/**
 * Moves expired Antigravity session cache entries into `<home>/.trash` and deletes trash past its retention. The whole
 * run holds the account home's cross-process lock (`agyHomeLockDir`) and never touches config, sign-in or agent files:
 * only direct children of `.gemini/antigravity-cli/{brain,conversations}` and
 * `.gemini/antigravity/{conversations,brain,implicit}` are candidates, and `.trash` is the
 * only destination for a rename. With `dryRun: true` nothing is written to disk.
 */
export function gcAntigravitySessions(opts: {
  home: string;
  chatsFile?: string;
  activeChatIds?: ReadonlySet<string>;
  maxAgeDays?: number;
  trashRetainDays?: number;
  dryRun?: boolean;
  now?: () => number;
}): AntigravitySessionGcResult {
  const home = path.resolve(opts.home);
  const dryRun = opts.dryRun === true;
  const maxAgeDays = Number.isFinite(opts.maxAgeDays)
    ? Math.max(0, Math.floor(opts.maxAgeDays as number))
    : DEFAULT_ANTIGRAVITY_SESSION_GC_DAYS;
  const trashRetainDays = Number.isFinite(opts.trashRetainDays)
    ? Math.max(0, Math.floor(opts.trashRetainDays as number))
    : DEFAULT_ANTIGRAVITY_TRASH_RETAIN_DAYS;
  const nowMs = (opts.now ?? Date.now)();
  const result: AntigravitySessionGcResult = {
    home,
    dryRun,
    maxAgeDays,
    trashRetainDays,
    scannedEntries: 0,
    eligibleEntries: 0,
    eligibleBytes: 0,
    movedEntries: 0,
    movedBytes: 0,
    keptActive: 0,
    keptReferenced: 0,
    keptFresh: 0,
    eligibleTrashEntries: 0,
    eligibleTrashBytes: 0,
    purgedTrashEntries: 0,
    purgedTrashBytes: 0,
    cleanedMappings: 0,
    failures: 0,
    entries: [],
  };
  if (!isRealDirectory(home)) return result;

  const runtimeDir = path.dirname(agyHomeLockDir(home));
  const runtimeExisted = existsSync(runtimeDir);
  try {
    return withFileLockSync(agyHomeLockDir(home), () => {
      const runWithChats = (): AntigravitySessionGcResult => {
        const chatsFile = opts.chatsFile;
        const map = chatsFile && existsSync(chatsFile) ? readChatsMap(chatsFile) : {};
        const trashDir = antigravityTrashDir(home);
        const trashBefore = listTrashEntries(trashDir);
        const trashNamesBefore = trashBefore.map((entry) => entry.name);
        const deadKeys = new Set<string>();
        const referenced = new Set<string>();
        for (const [key, chatId] of Object.entries(map)) {
          if (trashNamesBefore.some((name) => trashIsChat(name, chatId))) deadKeys.add(key);
          else referenced.add(chatId);
        }

        // Old trash past its retention is removed (or only counted on a dry run).
        const trashCutoff = nowMs - trashRetainDays * DAY_MS;
        const expiredTrash = trashBefore.filter((entry) => trashEntryTime(entry.name, entry.mtimeMs) < trashCutoff);
        result.eligibleTrashEntries = expiredTrash.length;
        result.eligibleTrashBytes = expiredTrash.reduce((sum, entry) => sum + entry.bytes, 0);
        if (!dryRun) {
          for (const entry of expiredTrash) {
            try {
              rmSync(entry.path, { recursive: true, force: true });
              result.purgedTrashEntries++;
              result.purgedTrashBytes += entry.bytes;
            } catch {
              result.failures++;
            }
          }
        }

        const active = opts.activeChatIds ?? new Set<string>();
        const cutoff = nowMs - maxAgeDays * DAY_MS;
        const eligible: { source: string; name: string; relative: string; bytes: number; mtimeMs: number }[] = [];
        for (const dir of antigravitySessionCacheDirs(home)) {
          if (!isRealDirectory(dir)) continue;
          let names: string[];
          try {
            names = readdirSync(dir).sort();
          } catch {
            continue;
          }
          for (const name of names) {
            if (path.basename(name) !== name) continue;
            const source = path.join(dir, name);
            let st: ReturnType<typeof lstatSync>;
            try {
              st = lstatSync(source);
            } catch {
              continue;
            }
            if (st.isSymbolicLink()) continue;
            const measured = measureEntry(source);
            if (!measured) continue;
            result.scannedEntries++;
            if ([...active].some((chatId) => entryIsChat(name, chatId))) {
              result.keptActive++;
              continue;
            }
            if ([...referenced].some((chatId) => entryIsChat(name, chatId))) {
              result.keptReferenced++;
              continue;
            }
            const stale = maxAgeDays > 0 && measured.mtimeMs < cutoff;
            if (!stale) {
              result.keptFresh++;
              continue;
            }
            const relative = path.relative(home, source);
            result.eligibleEntries++;
            result.eligibleBytes += measured.bytes;
            eligible.push({ source, name, relative, bytes: measured.bytes, mtimeMs: measured.mtimeMs });
            result.entries.push({ path: relative, bytes: measured.bytes, mtimeMs: measured.mtimeMs });
          }
        }

        if (!dryRun && eligible.length > 0) {
          try {
            ensureTrashDir(trashDir);
          } catch {
            result.failures += eligible.length;
            eligible.length = 0;
          }
          for (const item of eligible) {
            let stamp = nowMs;
            let target = path.join(trashDir, `${stamp}-${item.name}`);
            while (existsSync(target)) {
              stamp++;
              target = path.join(trashDir, `${stamp}-${item.name}`);
            }
            try {
              renameSync(item.source, target);
              // The moved entry carries the trash time so retention counts from the move, not its old mtime.
              try {
                utimesSync(target, new Date(nowMs), new Date(nowMs));
              } catch {
                // best effort metadata update; the timestamped name still anchors retention
              }
              result.movedEntries++;
              result.movedBytes += item.bytes;
              const entry = result.entries.find((candidate) => candidate.path === item.relative);
              if (entry) entry.trashedTo = path.relative(home, target);
            } catch {
              result.failures++;
            }
          }
        }

        if (chatsFile && existsSync(chatsFile)) {
          const trashNamesAfter = dryRun ? trashNamesBefore : listTrashEntries(trashDir).map((entry) => entry.name);
          for (const [key, chatId] of Object.entries(map)) {
            if (deadKeys.has(key)) continue;
            if (trashNamesAfter.some((name) => trashIsChat(name, chatId))) deadKeys.add(key);
          }
          result.cleanedMappings = deadKeys.size;
          if (!dryRun && deadKeys.size > 0) {
            const kept: Record<string, string> = {};
            for (const [key, value] of Object.entries(map)) if (!deadKeys.has(key)) kept[key] = value;
            writeChatsMap(chatsFile, kept);
          }
        }
        return result;
      };

      const chatsFile = opts.chatsFile;
      if (chatsFile && existsSync(path.dirname(chatsFile))) {
        return withFileLockSync(antigravityChatsLockDir(chatsFile), runWithChats);
      }
      return runWithChats();
    });
  } finally {
    if (!runtimeExisted) {
      try {
        // Only the empty `.run` folder was made for our lock.
        rmdirSync(runtimeDir);
      } catch {
        // another process made something there meanwhile
      }
    }
  }
}
