import { type ChildProcess, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cliSpawn, doubaoBinary } from "./executors";

/** Doubao's `rename` command takes names up to 20 characters and rejects control characters. */
export const DOUBAO_TITLE_MAX = 20;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A title Doubao's `rename` accepts: single line, no control characters, at most 20 characters. */
export function doubaoConversationTitle(text: string): string {
  const clean = text
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > DOUBAO_TITLE_MAX) break;
    out += ch;
  }
  return out.trim();
}

/** A value as stored in Doubao's local DB: JSON encoded inside a JSON string, sometimes twice. */
function decodeStored(value: unknown): unknown {
  let v = value;
  for (let i = 0; i < 3 && typeof v === "string"; i++) {
    const text = v.trim();
    if (!(text.startsWith('"') || text.startsWith("{") || text.startsWith("["))) break;
    try {
      v = JSON.parse(text);
    } catch {
      break;
    }
  }
  return v;
}

/**
 * The app's numeric conversation id for an ACP session, from Doubao CLI's `db_storage.json`: its
 * `acp:conversation:<id>` map or its `acp:session:<uuid>` record.
 */
export function doubaoConversationIdFromStorage(raw: string, sessionId: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.values)) return null;
  const values = parsed.values;
  for (const [key, stored] of Object.entries(values)) {
    if (!key.startsWith("acp:conversation:")) continue;
    const id = key.slice("acp:conversation:".length);
    if (!/^[1-9]\d*$/.test(id)) continue;
    if (decodeStored(stored) === sessionId) return id;
  }
  const session = decodeStored(values[`acp:session:${sessionId}`]);
  if (isRecord(session)) {
    const id = typeof session.conversationId === "string" ? session.conversationId : "";
    if (/^[1-9]\d*$/.test(id)) return id;
  }
  return null;
}

export interface DoubaoStorageOptions {
  /** Tests: the login folders to search, instead of the platform's default. */
  dirs?: string[];
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Where the CLI keeps `doubao-cli-pc-login/<uid>/db_storage.json`. */
export function doubaoStorageDirs(opts: DoubaoStorageOptions = {}): string[] {
  if (opts.dirs) return [...opts.dirs];
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? env.HOME ?? env.USERPROFILE ?? os.homedir();
  const base =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "doubao_cli")
      : platform === "win32"
        ? path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "doubao_cli")
        : path.join(env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "doubao_cli");
  return [path.join(base, "doubao-cli-pc-login")];
}

/** Looks for an ACP session's app conversation id in Doubao CLI's local login storage. */
export async function findDoubaoConversationId(
  sessionId: string,
  opts: DoubaoStorageOptions = {},
): Promise<string | null> {
  for (const dir of doubaoStorageDirs(opts)) {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      continue;
    }
    const files = [
      path.join(dir, "db_storage.json"),
      ...entries.map((entry) => path.join(dir, entry, "db_storage.json")),
    ];
    for (const file of files) {
      let raw: string;
      try {
        raw = await readFile(file, "utf8");
      } catch {
        continue;
      }
      const id = doubaoConversationIdFromStorage(raw, sessionId);
      if (id) return id;
    }
  }
  return null;
}

export interface DoubaoRenameOptions {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

/** Runs `doubao rename <id> <title>`; resolves true when the CLI accepted the name. */
export async function renameDoubaoConversation(
  conversationId: string,
  title: string,
  opts: DoubaoRenameOptions = {},
): Promise<boolean> {
  const name = doubaoConversationTitle(title);
  if (!/^[1-9]\d*$/.test(conversationId) || !name) return false;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const run = cliSpawn([opts.bin ?? doubaoBinary(env)], ["rename", conversationId, name], env.PATH, platform);
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    let child: ChildProcess;
    try {
      child = spawn(run.file, run.args, {
        env: run.env ? { ...env, ...run.env } : env,
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
        ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      finish(false);
    }, opts.timeoutMs ?? 30_000);
    const proc = child as unknown as EventEmitter;
    proc.once("error", () => finish(false));
    proc.once("close", (code: unknown) => finish(code === 0));
  });
}
