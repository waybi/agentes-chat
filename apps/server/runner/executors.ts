import { type ChildProcess, execFile, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, win32 } from "node:path";
import {
  CLI_ERROR_MAX,
  CLI_GIT_MISSING,
  CLI_HOME_ONLY,
  CLI_NAMES,
  type CliName,
  CURSOR_MODEL_LIMITS,
  type CursorModelInfo,
  parseExecutors,
  type RunnerExecutorInfo,
  type RunnerGeminiAppInfo,
  type RunnerInfo,
} from "@agenteschat/adapters/machine-protocol";
import {
  DEVIN_FUSION_HELPER,
  DEVIN_LEVELS,
  devinVariantOf,
  isOpencodeFreeModel,
  OPENCODE_FREE_MODELS,
} from "@agenteschat/providers/plans";
import { ACP_METHOD_NOT_FOUND, ACP_PROTOCOL_VERSION, AcpConnection, AcpError } from "./acp";
import { type CodexSignIn, codexLoginStatusOf } from "./codex-sign-in";
import { consoleText } from "./console-text";
import { killTree } from "./exec";
import { grokModelEfforts, readGrokConfig } from "./grok-home";
import { readSmallJson, writeJson } from "./json-file";
import { localMcpServers } from "./local-mcp";
import { usualDirs } from "./login-path";
import type { Spawn } from "./scope-gate";
import { SHARED_BIN_ENV } from "./shared-folder";

/**
 * Which coding CLIs this machine has (protocol 7, ADR 0029): `claude` and
 * `codex` on the PATH the runner (and so its tasks) sees, with the first line
 * of `--version`. Best effort and cached: `hello` carries the last known list
 * at once, a fresh look happens in the background at most every
 * `EXECUTORS_TTL_MS`, and a list that changed goes out as `executors.changed`.
 */
export const EXECUTORS_TTL_MS = 10 * 60_000;
/** After a look that couldn't tell (a CLI timed out or failed), the next one comes this soon, then doubles up to the TTL. */
export const EXECUTORS_RETRY_MS = 30_000;
/** A CLI whose `--version` keeps failing this many looks in a row is gone (a broken shim, a launcher left behind). */
export const EXECUTORS_EXIT_STRIKES = 3;
/**
 * A listed CLI that a look doesn't find leaves the list only when a look at least this much later doesn't either. Under
 * `EXECUTORS_RETRY_MS`, so the retry settles it; two looks closer than this (a forced one, `fresh`) count as one.
 */
export const EXECUTORS_GONE_MS = 20_000;

type Executors = NonNullable<RunnerInfo["executors"]>;
/**
 * One look at every CLI. `gone`: those the last list had and this look says aren't there, each with what it read; they
 * are out of `found`, and `cachedExecutors` says whether they leave.
 */
export type ExecutorsLook = {
  found: Executors;
  unsure: boolean;
  gone?: Partial<Record<CliName, string>>;
};
export type RunResult = { status: number | null; stdout: string; stderr?: string; error?: unknown };
/** `input`: written to its stdin, which is then closed. */
export type ExecutorRun = (command: string, args: string[], input?: string) => RunResult | Promise<RunResult>;
type Run = ExecutorRun;

/** Shells' "command not found" (127), "not executable" (126) and cmd.exe's (9009). */
const NOT_FOUND_EXITS = new Set([126, 127, 9009]);
/** cmd.exe's words for a program it can't find: the CLI, or the `node` an npm launcher runs. */
const CMD_NOT_FOUND = /is not recognized as an internal or external command/i;

/**
 * Only a binary that isn't there is missing: not found, or a shell saying so (Windows runs CLIs through cmd.exe, an
 * npm shim whose `node` is gone exits 127). A timeout or a crash (a busy machine, a CLI mid-update) says nothing
 * about what is installed, so the last good look stands.
 */
const missing = (r: RunResult) =>
  (r.error as { code?: unknown } | undefined)?.code === "ENOENT" ||
  (r.status !== null && NOT_FOUND_EXITS.has(r.status)) ||
  (process.platform === "win32" && r.status !== 0 && CMD_NOT_FOUND.test(r.stderr ?? ""));

/**
 * A CLI process that ended because it isn't there: the spawn's `ENOENT` (the runner's own prefix on its stderr), or
 * cmd.exe's not found (exit 9009, its words), which a CLI started through cmd.exe on Windows ends with instead.
 */
export const endedNotFound = (stderr: string, exitCode: number | null) =>
  stderr.startsWith("ENOENT") || exitCode === 9009 || CMD_NOT_FOUND.test(stderr);

export const isExecutable = (file: string) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * `command`'s full path on the current `process.env.PATH`, or the bare name. The app mode adopts the login
 * shell's PATH after start (`adoptLoginPath`); a compiled runner still looks commands up on the PATH it
 * started with (macOS's bare one from Finder) unless told otherwise, so we resolve it ourselves.
 */
export function resolveCommand(
  command: string,
  pathList = process.env.PATH ?? "",
  sharedBin = process.env[SHARED_BIN_ENV],
  platform: NodeJS.Platform = process.platform,
): string {
  const picked = pickedCommand(command);
  if (picked) return picked;
  // On Windows a program by its full path, so a spawn never looks in the current folder first (`findOnWindowsPath`);
  // a launcher (`.cmd`) stays a bare name for `cliSpawn`'s cmd.exe.
  if (platform === "win32") return windowsExe(command, pathList) ?? command;
  if (command.includes("/")) return command;
  const dirs = pathList.split(delimiter).filter((dir) => dir && dir !== sharedBin);
  const found = onPath(command, dirs);
  if (found) return found;
  // A bare name would be looked up on the PATH again, shared `bin/` included: a path that isn't there fails the same.
  return sharedBin && dirs[0] ? join(dirs[0], command) : command;
}

const onPath = (command: string, dirs: readonly string[]) =>
  dirs.map((dir) => join(dir, command)).find((full) => isExecutable(full));

/** `command` on the PATH as the person has it, never a copy the runner picked in its place; null: not there. */
export function ownCommand(
  command: string,
  pathList = process.env.PATH ?? "",
  sharedBin = process.env[SHARED_BIN_ENV],
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    return findOnWindowsPath(command, envValue(process.env, "PATH") ?? "", envValue(process.env, "PATHEXT"));
  }
  return (
    onPath(
      command,
      pathList.split(delimiter).filter((dir) => dir && dir !== sharedBin),
    ) ?? null
  );
}

/**
 * The copies of the coding CLIs the runner fetched (`CliCopies`, ADR 0228 §6), by command (`claude`, `agent`, `agy`…),
 * where the person's own is older than the pin or missing: `resolveCommand` and `cliSpawn` start these for every look,
 * sign-in and turn, so each runs the version reported.
 */
const cliPicks = new Map<string, string>();
/** Files a pick starts with before its own arguments (Cursor's Windows `node.exe` and its `index.js`). */
const cliLaunch = new Map<string, string[]>();

export function setCliPick(command: string, file: string | undefined, launch: readonly string[] = []) {
  if (file) cliPicks.set(command, file);
  else cliPicks.delete(command);
  if (file && launch.length) cliLaunch.set(command, [...launch]);
  else cliLaunch.delete(command);
}

/** The file the runner starts for a bare `command` whatever the PATH: its own copy, or the `codex` its look chose. */
export const pickedCommand = (command: string): string | undefined =>
  command.includes("/") ? undefined : (pickedCli(command) ?? (command === "codex" ? pickedCodex() : undefined));

/** The runner's own copy of `command`, while it is the one to run and still there. */
export function pickedCli(command: string): string | undefined {
  const file = cliPicks.get(command);
  return file && isExecutable(file) ? file : undefined;
}

/** What the runner's own copy of `command` starts with before its arguments; none for most. */
export const pickedLaunch = (command: string): string[] => [...(cliLaunch.get(command) ?? [])];

/**
 * One argument on cmd.exe's command line, read back by the program as it was: in quotes, so an empty one stays an
 * argument and a space, `&` or `|` stays text; backslashes doubled only where they come before a quote; a quote
 * doubled. `%NAME%` still expands there, so what a person typed goes through its own check first.
 */
export const winQuote = (arg: string) => `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1")}"`;

/** `file` with its links followed; itself when it isn't there. */
export const realFile = (file: string) => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

/** A file that is there (a folder isn't). */
export const isFile = (file: string) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** An environment variable as Windows reads it, whatever its case (`Path` is how Windows spells `PATH`); elsewhere exactly. */
export function envValue(
  env: Record<string, string | undefined>,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env[name] !== undefined || platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((k) => k.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

/** `name` on the Windows PATH when it is a program that starts by itself (`.exe`, `.com`); null: none, or a launcher. */
function windowsExe(name: string, pathList: string): string | null {
  const found = findOnWindowsPath(name, pathList, envValue(process.env, "PATHEXT", "win32"));
  return found && /\.(?:exe|com)$/i.test(found) ? found : null;
}

/** The extensions of a program the runner starts on Windows, in PATHEXT's order (never a script host's `.js` or `.vbs`). */
const RUNNABLE = [".com", ".exe", ".bat", ".cmd"];

/**
 * A program's full path on Windows: each PATH folder in order, the name with each PATHEXT extension (`claude.exe`,
 * `codex.cmd`…). Never the current folder, which cmd.exe and a bare name's spawn search before the PATH: a turn's is
 * the agent's own folder, where the agent writes, so a `claude.cmd` there would run in place of the CLI, as the person
 * and outside every policy. Nor a PATH entry that isn't a full path (it reads from the current folder too). A name
 * with a folder is checked as given. Null: not there.
 */
export function findOnWindowsPath(
  name: string,
  pathList: string,
  pathExt = "",
  exists: (file: string) => boolean = isFile,
): string | null {
  const listed = (pathExt || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim().toLowerCase());
  const exts = [...new Set(listed.filter((e) => RUNNABLE.includes(e)))];
  const own = win32.extname(name).toLowerCase();
  const candidates = (base: string) => [...(RUNNABLE.includes(own) ? [base] : []), ...exts.map((e) => base + e)];
  if (/[\\/]/.test(name)) return candidates(name).find((file) => exists(file)) ?? null;
  for (const entry of pathList.split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(dir)) continue;
    const hit = candidates(win32.join(dir, name)).find((file) => exists(file));
    if (hit) return hit;
  }
  return null;
}

/** The Windows installer provides python.exe. Skip the Store shortcuts, even if they precede it on PATH. */
export function windowsPython(
  pathList = envValue(process.env, "PATH", "win32") ?? "",
  exists: (file: string) => boolean = isFile,
) {
  const find = (name: string) =>
    findOnWindowsPath(
      name,
      pathList,
      ".exe",
      (file) => !/[\\/]WindowsApps[\\/]python3?\.exe$/i.test(file) && exists(file),
    );
  return find("python3") ?? find("python");
}

/**
 * In a Windows program's env: neither cmd.exe nor CreateProcess looks for a program in the current folder (a launcher's
 * bare `node`, npm's and Bun's alike), which they search before the PATH otherwise.
 */
export const NO_CWD_LOOKUP: Readonly<Record<string, string>> = { NoDefaultCurrentDirectoryInExePath: "1" };

/** cmd.exe by its full path (`ComSpec`, else System32's): a bare `cmd.exe` would be looked for in the current folder first. */
export function windowsShell(env: Record<string, string | undefined> = process.env): string {
  const spec = envValue(env, "ComSpec", "win32");
  if (spec && win32.isAbsolute(spec) && /^(?:[a-zA-Z]:|\\\\)/.test(spec)) return spec;
  return win32.join(envValue(env, "SystemRoot", "win32") || "C:\\Windows", "System32", "cmd.exe");
}

/**
 * `program` and `args` as one cmd.exe line (a `.cmd` or `.bat` launcher runs only there): every argument quoted
 * (`winQuote`), delayed expansion off (`/v:off`, whatever the registry says), no AutoRun (`/d`), and `NO_CWD_LOOKUP`
 * in its env.
 */
export function windowsShellLine(
  program: string,
  args: readonly string[],
): { file: string; args: string[]; windowsVerbatimArguments: true; env: Record<string, string> } {
  const line = [program, ...args].map(winQuote).join(" ");
  return {
    file: windowsShell(),
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
    env: { ...NO_CWD_LOOKUP },
  };
}

/**
 * The program npm's Windows launcher runs, when that launcher only starts a native binary in its own folder (npm writes
 * `"%dp0%\node_modules\<package>\bin\<name>.exe" %*` for a package whose `bin` is an `.exe`, as OpenCode's): started
 * directly, it takes its argv as given and dies with the tree `killTree` stops, with no cmd.exe between. Any other
 * launcher (a Node script's, one edited by hand) or a binary that isn't there: null, and it runs through cmd.exe.
 */
export function npmNativeLauncher(
  launcher: string,
  read: (file: string) => string | null = readLauncher,
  exists: (file: string) => boolean = isFile,
): string | null {
  if (win32.extname(launcher).toLowerCase() !== ".cmd") return null;
  const lines = (read(launcher) ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // npm's preamble finds its own folder (`%dp0%`); the last line runs the binary with every argument.
  if (lines[0]?.toLowerCase() !== "@echo off" || !lines.includes("SET dp0=%~dp0")) return null;
  const target = /^"%dp0%\\([^"%]+\.exe)"\s+%\*$/i.exec(lines.at(-1) ?? "")?.[1];
  if (!target || target.split("\\").includes("..")) return null;
  const exe = win32.join(win32.dirname(launcher), target);
  return exists(exe) ? exe : null;
}

/** A launcher's text, when it is small enough to be one; null otherwise or unreadable. */
function readLauncher(file: string): string | null {
  try {
    return statSync(file).size < 4096 ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * A Node script's launcher (npm's and pnpm's `claude.cmd`) runs the `node.exe` in its own folder, else a bare `node`
 * from the PATH: true when it names that `node.exe` and neither is there.
 */
export function launcherNodeMissing(
  launcher: string,
  pathList: string,
  pathExt: string | undefined,
  read: (file: string) => string | null = readLauncher,
  exists: (file: string) => boolean = isFile,
): boolean {
  if (!/%~?dp0%?\\node\.exe/i.test(read(launcher) ?? "")) return false;
  return (
    !exists(win32.join(win32.dirname(launcher), "node.exe")) && !findOnWindowsPath("node", pathList, pathExt, exists)
  );
}

/**
 * cmd.exe ending at once with its own code for a program it can't find (9009), and no words: its "not recognized"
 * is in the system's language and comes with exit 1, so only this code reads as not installed everywhere.
 */
const notFoundRun = (): CliRun => ({
  file: windowsShell(),
  args: ["/d", "/c", "exit", "9009"],
  env: { ...NO_CWD_LOOKUP },
});

/** How a CLI starts: the file, its argv, and what to add to its env (Windows: `windowsShellLine`'s). */
export interface CliRun {
  file: string;
  args: string[];
  windowsVerbatimArguments?: true;
  env?: Record<string, string>;
}

/**
 * How a CLI (`command`: a bare name, or a launcher and what it runs) starts with `args`. On Windows a bare name is
 * found on the PATH (`findOnWindowsPath`, never the current folder): an `.exe` starts as it is, with its argv (and
 * `NO_CWD_LOOKUP`: it may be a launcher too, as Bun's are); a
 * `.cmd` launcher (npm's `claude.cmd`) through cmd.exe with every argument quoted (`windowsShellLine`), since Node's own
 * `shell: true` joins them as they are, so an empty one (`--setting-sources ""`) vanished and the next flag became its
 * value, and a path with a space split in two; unless the launcher only starts a native binary (`npmNativeLauncher`),
 * which then starts as an `.exe`. One not found, or a Node script's launcher with no `node` to run
 * (`launcherNodeMissing`), ends as cmd.exe's not found (`notFoundRun`).
 * Elsewhere, and for a launcher: the file and its argv, no shell.
 */
export function cliSpawn(
  command: readonly string[],
  args: readonly string[],
  pathList?: string,
  platform: NodeJS.Platform = process.platform,
  lookup: {
    pathExt?: string;
    exists?: (file: string) => boolean;
    read?: (file: string) => string | null;
  } = {},
): CliRun {
  const [file = "", ...pre] = command;
  const own = command.length === 1 ? pickedCli(file) : undefined;
  // The runner's own copy (ADR 0228 §6), with what it starts with first: never a `.cmd` (cmd.exe's line is too short
  // for a prompt), so it starts as it is.
  if (own) {
    const launch = pickedLaunch(file);
    return platform === "win32"
      ? { file: own, args: [...launch, ...args], env: { ...NO_CWD_LOOKUP } }
      : { file: own, args: [...launch, ...args] };
  }
  if (platform === "win32" && command.length === 1) {
    const path = pathList ?? envValue(process.env, "PATH", platform) ?? "";
    const pathExt = lookup.pathExt ?? envValue(process.env, "PATHEXT", platform);
    const found = findOnWindowsPath(file, path, pathExt, lookup.exists);
    const exe = !found
      ? null
      : /\.(?:exe|com)$/i.test(found)
        ? found
        : npmNativeLauncher(found, lookup.read, lookup.exists);
    if (exe) return { file: exe, args: [...args], env: { ...NO_CWD_LOOKUP } };
    if (!found || launcherNodeMissing(found, path, pathExt, lookup.read, lookup.exists)) return notFoundRun();
    return windowsShellLine(found, args);
  }
  return { file: resolveCommand(file, pathList), args: [...pre, ...args] };
}

/** A command run to its end within `timeout` ms, the way a look reads it. */
const runFor =
  (timeout: number): Run =>
  (command, args, input) =>
    new Promise((resolve) => {
      const run = cliSpawn([command], args);
      const child = execFile(
        run.file,
        run.args,
        {
          encoding: "buffer",
          timeout,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          env: run.env ? { ...process.env, ...run.env } : process.env,
          windowsVerbatimArguments: run.windowsVerbatimArguments,
        },
        (err, stdout, stderr) => resolve(execResult(err, consoleText(stdout), consoleText(stderr))),
      );
      if (input !== undefined) child.stdin?.end(input);
    });

const defaultRun: Run = runFor(8000);

/**
 * The same, for a CLI whose `models` reads the network: Grok Build's takes ~15 s (its own catalog, then each provider
 * of the config), which the 8 s of a look would kill every time, leaving its models whatever an earlier look kept.
 */
const slowRun: Run = runFor(40_000);

/**
 * `execFile`'s answer as a look reads it. One killed past its time limit couldn't tell: on Windows the runtime reports
 * the killed process's exit code (1, from `TerminateProcess`) where elsewhere there is none, which read as a CLI that
 * can't start, when it was only slow (a large binary's first start under the antivirus' scan).
 */
export function execResult(err: unknown, stdout: unknown, stderr: unknown): RunResult {
  const e = err as { code?: unknown; killed?: unknown } | null;
  const out = `${stdout ?? ""}`;
  if (e && typeof e.code === "number" && e.killed !== true)
    return { status: e.code, stdout: out, stderr: `${stderr ?? ""}` };
  return e ? { status: null, stdout: out, error: e } : { status: 0, stdout: out };
}

const word = (v: unknown) => (typeof v === "string" && /^[\w.-]{1,40}$/.test(v) ? v : undefined);

/**
 * The rate-limit tier of the plan Anthropic sold as Max 20x, called Ultra since 2026-10-30 (claude.com/pricing);
 * the old Max 5x, now Max, is `default_claude_max_5x`.
 */
const ULTRA_TIER = "default_claude_max_20x";
/** `.claude.json` also holds the CLI's projects: one larger than this isn't read. */
const CLAUDE_CONFIG_MAX_BYTES = 4 * 1024 * 1024;
/** Claude Code's `subscriptionType` for each organization type, as the CLI maps them. */
const CLAUDE_ORG_PLANS = new Map([
  ["claude_pro", "pro"],
  ["claude_max", "max"],
  ["claude_team", "team"],
  ["claude_enterprise", "enterprise"],
]);

/**
 * Claude's plan as Anthropic names it (`pro`, `max`, `ultra`, `team`, `enterprise`): Claude Code's
 * `subscriptionType`, which says `max` for both Max and Ultra, told apart by the organization's rate-limit tier
 * (`tier`, read only for a `max`). A `max` whose tier is unknown stays `max`.
 */
export function claudePlan(subscriptionType: unknown, tier: () => unknown): string | undefined {
  const plan = word(subscriptionType);
  return plan === "max" && tier() === ULTRA_TIER ? "ultra" : plan;
}

/**
 * The organization Claude Code is signed in to, as the CLI keeps it in its config folder's `.claude.json`
 * (`oauthAccount`): its type and rate-limit tier, which `auth status` doesn't say. Its sign-in writes both, and they
 * are missing only where its bootstrap call there failed or was skipped (offline, nonessential traffic off, another
 * provider). `own`: the computer's own config, read through a link as Claude Code reads it; an account folder's never
 * is.
 */
function claudeOrganization(configDir: string, own = false) {
  const config = readSmallJson(join(configDir, ".claude.json"), CLAUDE_CONFIG_MAX_BYTES, own) as {
    oauthAccount?: { organizationType?: unknown; organizationRateLimitTier?: unknown };
  } | null;
  return config?.oauthAccount;
}

/** The rate-limit tier of the organization Claude Code is signed in to (`claudeOrganization`). */
export const claudeTier = (configDir: string, own = false): unknown =>
  claudeOrganization(configDir, own)?.organizationRateLimitTier;

/** The plan as `claudePlan` names it from `.claude.json` alone, for a folder where no CLI may run. */
export function claudeKeptPlan(configDir: string): string | undefined {
  const org = claudeOrganization(configDir);
  const type = typeof org?.organizationType === "string" ? CLAUDE_ORG_PLANS.get(org.organizationType) : undefined;
  return claudePlan(type, () => org?.organizationRateLimitTier);
}

/**
 * Protocol 8: whether Claude Code is logged in (`claude auth status --json`:
 * `loggedIn`, `authMethod`, `subscriptionType`, the plan as `claudePlan` names
 * it). Only these three leave the machine (never the email or the
 * organization). Unknown on any failure; null when the CLI couldn't answer (timed out, failed to start).
 */
export async function claudeAuth(
  run: Run = defaultRun,
  tier: () => unknown = () => claudeTier(process.env.CLAUDE_CONFIG_DIR || homedir(), true),
): Promise<{ loggedIn?: boolean; authMethod?: string; plan?: string } | null> {
  try {
    const r = await run("claude", ["auth", "status", "--json"]);
    if (r.error) return missing(r) ? {} : null;
    const json = JSON.parse(r.stdout.trim() || "null") as Record<string, unknown> | null;
    if (!json || typeof json !== "object") return r.status !== 0 ? { loggedIn: false } : {};
    const authMethod = word(json.authMethod);
    const plan = claudePlan(json.subscriptionType, tier);
    return {
      ...(typeof json.loggedIn === "boolean" ? { loggedIn: json.loggedIn } : {}),
      ...(authMethod ? { authMethod } : {}),
      ...(plan ? { plan } : {}),
    };
  } catch {
    return {};
  }
}

/** Cursor's CLI, named `agent` since it was renamed from `cursor-agent`. */
export const CURSOR_BIN = "agent";

/**
 * `agent models` → the models its sign-in lists. One per line, `<id> - <label>` (or the id alone); a line that says
 * the plan includes it (`included`) marks it `inPlan`. Headers and anything that isn't a model id are skipped.
 */
export function parseCursorModels(output: string): CursorModelInfo[] {
  const out: CursorModelInfo[] = [];
  const clean = output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
  for (const raw of clean.split("\n")) {
    const line = raw.replace(/^[\s*•>-]+/, "").trim();
    const m = /^([a-z0-9][\w.:/-]{0,79})(?:\s+[-–—:]\s+(.+))?$/i.exec(line);
    if (!m?.[1] || !/[\d-]/.test(m[1]) || out.some((x) => x.id === m[1])) continue;
    const rest = m[2]?.trim() ?? "";
    const inPlan = /\bincluded\b/i.test(rest);
    const label = rest
      .replace(/\(?\s*(?:current|default|included(?: in (?:your )?plan)?)\s*\)?/gi, "")
      .trim()
      .slice(0, 80);
    out.push({ id: m[1], ...(label ? { label } : {}), ...(inPlan ? { inPlan: true } : {}) });
    if (out.length >= 60) break;
  }
  return out;
}

/** Cursor's CLI versions are dated (`2026.10.28-1a2b3c4`): an `agent` on the PATH that isn't Cursor's is skipped. */
const CURSOR_VERSION = /^\d{4}\.\d{1,2}\.\d{1,2}\b/;

/**
 * Protocol 36 (ADR 0114): Cursor's CLI (`agent`) and the models its sign-in lists (`agent models`, which asks
 * Cursor: none when signed out or offline).
 */
function detectCursor(run: Run): Promise<Probe> {
  return detectWithModels(run, CURSOR_BIN, CURSOR_VERSION, parseCursorModels);
}

/** OpenCode's CLI (`opencode-ai` on npm). */
export const OPENCODE_BIN = "opencode";

/**
 * `opencode models` → the models it can run: one `provider/model` per line (its own sort, OpenCode's first). With no
 * key that is OpenCode's free tier and whatever providers the computer's own config signs in; `free` marks the free
 * tier's. Anything that isn't a `provider/model` id is skipped.
 */
export function parseOpencodeModels(output: string): CursorModelInfo[] {
  const out: CursorModelInfo[] = [];
  for (const raw of output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "").split("\n")) {
    const id = raw.trim();
    if (!/^[\w.-]{1,40}\/[\w.:-]{1,79}$/.test(id) || id.length > 80 || out.some((x) => x.id === id)) continue;
    const label = OPENCODE_FREE_MODELS.find((m) => m.id === id)?.label;
    out.push({ id, ...(label ? { label } : {}), ...(isOpencodeFreeModel(id) ? { free: true } : {}) });
    if (out.length >= 60) break;
  }
  return out;
}

/**
 * OpenCode's versions are plain semver (`1.19.5`), behind its name since 2.2 (`opencode v2.2.7`): an `opencode` on the
 * PATH that says anything else is skipped.
 */
const OPENCODE_VERSION = /^(?:opencode\s+)?v?\d+\.\d+\.\d+\b/;

/**
 * `opencode models`' argv for a version line: OpenCode 2 answers on a private server of its own (`--standalone`), as
 * it otherwise starts the person's background service and leaves it running; 1.x has no such flag (nor service).
 */
export const opencodeModelsArgs = (version: string) =>
  Number(/^(?:opencode\s+)?v?(\d+)\./.exec(version)?.[1] ?? 0) >= 2 ? ["models", "--standalone"] : ["models"];

/** The reasoning levels the apps name (least thinking first). OpenCode's own `minimal`, `none`, `thinking` and `default` are none. */
export const OPENCODE_EFFORT_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The reasoning levels a session's options offer, as the apps name them (least thinking first): the values of its
 * `effort` option (`session/new`, `session/resume` and `session/set_config_option` each answer with the options).
 * Empty: the model has no level to choose, or none the apps name.
 */
export function opencodeEffortLevels(configOptions: unknown): string[] {
  if (!Array.isArray(configOptions)) return [];
  const option = configOptions.find((o) => isRecord(o) && o.id === "effort");
  const values = isRecord(option) && Array.isArray(option.options) ? option.options : [];
  const offered = new Set(values.filter(isRecord).map((o) => (typeof o.value === "string" ? o.value : "")));
  return OPENCODE_EFFORT_LEVELS.filter((level) => offered.has(level));
}

/**
 * The `effort` a turn runs at, among what the session's option offers: the level asked for, else the nearest one
 * under it (what the apps show for a level the model doesn't take), else the model's own `default` — a turn that
 * asks for none, or a model with no level the apps name. `undefined`: nothing to set (the session has no such option).
 */
export function opencodeEffort(effort: string | undefined, configOptions: unknown): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  const option = configOptions.find((o) => isRecord(o) && o.id === "effort");
  if (!isRecord(option)) return undefined;
  const values = Array.isArray(option.options) ? option.options.filter(isRecord).map((o) => o.value) : [];
  const levels = opencodeEffortLevels(configOptions);
  const under = effort
    ? levels.filter((l) => OPENCODE_EFFORT_LEVELS.indexOf(l) <= OPENCODE_EFFORT_LEVELS.indexOf(effort))
    : [];
  const value = !effort ? "default" : levels.includes(effort) ? effort : (under.at(-1) ?? levels[0] ?? "default");
  return values.includes(value) ? value : undefined;
}

/** Reading the levels leaves a session in OpenCode's own data: the same models and version are read again this later. */
const OPENCODE_EFFORTS_TTL_MS = 6 * 60 * 60_000;
/** How long reading them all may take: starting OpenCode, and switching through every model. */
const OPENCODE_EFFORTS_TIMEOUT_MS = 30_000;
let keptOpencodeEfforts: { key: string; at: number; levels: Map<string, string[]> } | undefined;

/**
 * What reasoning levels each model takes, read from OpenCode itself: one `opencode acp` session that switches through
 * the models, each `session/set_config_option` `model` answering with the session's options, whose `effort` option
 * lists that model's levels. OpenCode says so nowhere else: its `models.json` catalog lists options a model doesn't
 * take, and a level it doesn't take is refused. The session is one of its own — a temporary folder, a bare config, no
 * prompt — and uses the runner's own OpenCode data, where the sign-in lives (a data folder of its own wouldn't offer
 * the models the account has). What can't be read is left out, and so is every level the apps don't name.
 */
export async function opencodeModelEfforts(
  models: readonly CursorModelInfo[],
  spawnProcess: Spawn = spawn,
  options: { version?: string; bin?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; now?: number } = {},
): Promise<Map<string, string[]>> {
  const levels = new Map<string, string[]>();
  const key = `${options.version ?? ""}\n${models.map((m) => m.id).join("\n")}`;
  const now = options.now ?? Date.now();
  const kept = keptOpencodeEfforts;
  if (kept && kept.key === key && now - kept.at < OPENCODE_EFFORTS_TTL_MS) return kept.levels;
  if (!models.length) return levels;

  const root = mkdtempSync(join(tmpdir(), "agentes-opencode-"));
  const cwd = join(root, "work");
  const configDir = join(root, "config");
  mkdirSync(cwd);
  mkdirSync(configDir);
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  // The runner's own `opencode acp` settings (a turn's config, an agent's folder) mean nothing here.
  for (const name of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION"]) {
    delete env[name];
  }
  const platform = process.platform;
  const run = cliSpawn([options.bin ?? OPENCODE_BIN], ["acp"], envValue(env, "PATH", platform), platform);
  const done = () => rmSync(root, { recursive: true, force: true });
  let child: ChildProcess;
  try {
    child = spawnProcess(run.file, run.args, {
      cwd,
      env: {
        ...env,
        XDG_CONFIG_HOME: configDir,
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: { "*": "allow" }, share: "disabled", autoupdate: false }),
        ...run.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so what it started goes with it (as a turn's OpenCode); not on Windows.
      detached: platform !== "win32",
      windowsHide: true,
      ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch {
    done();
    return levels;
  }
  const stop = () => {
    killTree(child, "SIGTERM");
    // What SIGTERM didn't take goes with it a moment later; the timer never holds the runner up.
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) killTree(child, "SIGKILL");
    }, 2000).unref();
  };
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout) {
    stop();
    done();
    return levels;
  }
  stderr?.resume();
  // Nothing here thinks or asks: a request of OpenCode's own (a permission) is refused.
  const conn = new AcpConnection(stdin, stdout, {
    onRequest: () => {
      throw new AcpError(ACP_METHOD_NOT_FOUND, "Method not found");
    },
  });
  const proc = child as unknown as EventEmitter;
  proc.on("error", (err: Error) => conn.close(err));
  proc.on("close", () => conn.close());
  const timer = setTimeout(() => {
    conn.close(new Error("OpenCode took too long to list its reasoning levels"));
    stop();
  }, options.timeoutMs ?? OPENCODE_EFFORTS_TIMEOUT_MS);
  let complete = false;
  try {
    await conn.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agentes-runner", version: "1" },
    });
    const opened = await conn.request<Record<string, unknown> | null>("session/new", { cwd, mcpServers: [] });
    const sessionId = isRecord(opened) && typeof opened.sessionId === "string" ? opened.sessionId : "";
    // An OpenCode whose sessions answer without options (1.x) has no level to list: read once, not asked every look.
    const options = isRecord(opened) && Array.isArray(opened.configOptions) ? opened.configOptions : [];
    complete = !!sessionId;
    for (const model of sessionId && options.some((o) => isRecord(o) && o.id === "model") ? models : []) {
      const answered = await conn
        .request<Record<string, unknown> | null>("session/set_config_option", {
          sessionId,
          configId: "model",
          value: model.id,
        })
        .catch(() => null);
      if (!answered) {
        complete = false;
        continue;
      }
      const found = opencodeEffortLevels(answered.configOptions);
      if (found.length) levels.set(model.id, found);
    }
  } catch {
    // What was read stands; the rest is left to the next look.
  } finally {
    clearTimeout(timer);
    conn.close();
    stop();
    done();
  }
  if (complete) keptOpencodeEfforts = { key, at: now, levels };
  return levels;
}

/** The models with the levels each takes; a model OpenCode couldn't say about keeps none. */
async function withOpencodeModelEfforts(models: CursorModelInfo[], version: string): Promise<CursorModelInfo[]> {
  const levels = await opencodeModelEfforts(models, spawn, { version }).catch(() => null);
  if (!levels?.size) return models;
  return models.map((m) => {
    const efforts = levels.get(m.id);
    return efforts?.length ? { ...m, efforts } : m;
  });
}

/**
 * Protocol 39 (ADR 0132): OpenCode's CLI and the models it lists (`opencode models`: the free tier with no key). Its
 * version is kept without the name. The computer's own OpenCode also lists what reasoning levels each model takes
 * (ADR 0280): the apps offer none without them.
 */
async function detectOpencode(run: Run): Promise<Probe> {
  const probe = await detectWithModels(run, OPENCODE_BIN, OPENCODE_VERSION, parseOpencodeModels, opencodeModelsArgs);
  if (!probe.entry) return probe;
  const entry = { ...probe.entry, version: probe.entry.version.replace(/^opencode\s+/, "") };
  const models =
    run === defaultRun && entry.models?.length
      ? await withOpencodeModelEfforts(entry.models, entry.version)
      : entry.models;
  return { ...probe, entry: { ...entry, ...(models ? { models } : {}) } };
}

/** xAI's Grok Build CLI. Always `grok`: its installer also makes `~/.local/bin/agent`, which is Cursor's name. */
export const GROK_BIN = "grok";

/**
 * `grok models` → the models it lists: `  * grok-4.6 (default)` and `  - grok-4.5` under "Available models" (Grok Build
 * 1.0.34). Anything else (its "Default model:" line, a sign-in notice) is skipped.
 */
export function parseGrokModels(output: string): CursorModelInfo[] {
  const out: CursorModelInfo[] = [];
  for (const raw of output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "").split("\n")) {
    const id = /^\s*[*-]\s+([a-z0-9][\w.:/-]{0,79})(?:\s|$)/i.exec(raw)?.[1];
    if (!id || out.some((x) => x.id === id)) continue;
    out.push({ id });
    if (out.length >= 60) break;
  }
  return out;
}

/**
 * The Pi coding agent CLI's models (`pi --list-models`, a table): `provider model …` a line, its columns spaced
 * apart (the CLI 1.8.0's own words; `provider/model` as one id, the way its `--model` takes them). Anything that
 * doesn't read as a row — its headers, its error when signed out — lists nothing.
 */
export function parsePiModels(output: string): CursorModelInfo[] {
  const out: CursorModelInfo[] = [];
  for (const raw of output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "").split("\n")) {
    const line = raw.trim();
    // A row: a provider word, then the model's id (spaces inside neither).
    // A row: a provider word, the model's id, then its numbers (context, max-out; `1.0M`, `65.5K`). Its header
    // and its error words ("Error: not authenticated") have no number third.
    const row = /^(\S+)\s+([\w.:/-]{1,80})\s+\d[\d.]*[KM]?\s/i.exec(line);
    if (!row) continue;
    const id = `${row[1]}/${row[2]}`;
    if (!out.some((x) => x.id === id)) out.push({ id });
    if (out.length >= 60) break;
  }
  return out;
}

/** Grok Build's version line: `grok 1.0.34 (3736acbc8658) [stable]`; a `grok` that says anything else is skipped. */
const GROK_VERSION = /^grok \d+\.\d+\.\d+\b/;

/**
 * Attaches per-model `efforts` read from the computer user's own `~/.grok/config.toml` (`[model.<id>]`'s
 * `reasoning_efforts`; none kept when `supports_reasoning_effort = false`), so the apps offer the levels that model
 * really takes there — a BYOK model's `max` or `xhigh` — as Pi's are read from its `models.json` (ADR 0142 addendum).
 * A model the config says nothing about keeps the CLI's own levels.
 */
export function withGrokModelEfforts(models: CursorModelInfo[], grokHome: string): CursorModelInfo[] {
  if (!models.length) return models;
  const config = readGrokConfig(grokHome);
  if (config === null) return models;
  return models.map((m) => {
    const efforts = grokModelEfforts(config, m.id);
    return efforts?.length ? { ...m, efforts } : m;
  });
}

/** Protocol 43 (ADR 0142): Grok Build and the models it lists (`grok models`, which reads the network: `slowRun`). */
async function detectGrok(run: Run): Promise<Probe> {
  const own = run === defaultRun;
  const probe = await detectWithModels(own ? slowRun : run, GROK_BIN, GROK_VERSION, parseGrokModels);
  if (!probe.entry) return probe;
  const models =
    own && probe.entry.models?.length
      ? withGrokModelEfforts(probe.entry.models, join(homedir(), ".grok"))
      : probe.entry.models;
  // The computer's own Grok can think when `grok models` lists any model: its grok.com sign-in, or a provider of its
  // own `config.toml` (a BYOK key, which needs no sign-in). An empty list is its "not signed in", never unsure.
  return {
    ...probe,
    entry: { ...probe.entry, ...(models ? { models } : {}), loggedIn: (models?.length ?? 0) > 0 },
  };
}

/** Google's Antigravity CLI (ADR 0143). */
export const AGY_BIN = "agy";

/**
 * `agy models` → its slugs and names, one per line, split by a tab in 1.5.0 (`gemini-4-argon-high\tGemini 4 Argon
 * (High)`) or by spaces. A line without a slug and a name (a sign-in notice, `...`) is skipped.
 */
export function parseAgyModels(output: string): CursorModelInfo[] {
  const out: CursorModelInfo[] = [];
  for (const raw of output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "").split("\n")) {
    const m = /^\s*([a-z0-9][\w.:/-]{0,79})(?:\t\s*| {2,})(\S.{0,79}?)\s*$/i.exec(raw);
    if (!m?.[1] || !m[2] || out.some((x) => x.id === m[1])) continue;
    out.push({ id: m[1], label: m[2] });
    if (out.length >= 60) break;
  }
  return out;
}

/** The Antigravity CLI's version line has its version in it (`agy 1.4.12`, `1.4.12`); anything else is skipped. */
const AGY_VERSION = /^(?:agy|antigravity(?: cli)?)?[\s:v]*\d+\.\d+\.\d+\b/i;

/** Protocol 44 (ADR 0143): the Antigravity CLI and the models it lists (`agy models`). */
function detectAntigravity(run: Run): Promise<Probe> {
  return detectWithModels(run, AGY_BIN, AGY_VERSION, parseAgyModels);
}

/** The Doubao CLI (protocol 114). */
export const DOUBAO_BIN = "doubao";
/** Where the Doubao CLI is installed on this computer when not on the PATH: the computer user's `~/.local/bin`. */
export const DOUBAO_LOCAL_BIN = "/Users/waybi/.local/bin/doubao";
const DOUBAO_VERSION = /^doubao \d+\.\d+\.\d+\b/;

/** The binaries a Doubao probe tries, in order: `~/.local/bin/doubao`, `DOUBAO_BIN`, then `doubao` on the PATH. */
export function doubaoBinCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (isExecutable(DOUBAO_LOCAL_BIN)) out.push(DOUBAO_LOCAL_BIN);
  const fromEnv = env.DOUBAO_BIN?.trim();
  if (fromEnv) out.push(fromEnv);
  out.push(DOUBAO_BIN);
  return [...new Set(out)];
}

/** The Doubao CLI's binary the runner starts: the first candidate that is there, else `doubao` on the PATH. */
export function doubaoBinary(env: NodeJS.ProcessEnv = process.env): string {
  const found = doubaoBinCandidates(env).find((c) => (c.includes("/") || c.includes("\\") ? isExecutable(c) : true));
  return resolveCommand(found ?? DOUBAO_BIN, env.PATH ?? "", env[SHARED_BIN_ENV]);
}

/** The models in `doubao model list --json`: a `result` line whose `models` (or top-level `models`) arrays carry each
 *  model's `id`, `name`, `efforts` and `is_default`. Noise lines before and after it (`[cli-chat] …`) are skipped. */
export function parseDoubaoModels(output: string): CursorModelInfo[] {
  const clean = output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
  for (const raw of clean.split(/\r?\n/)) {
    const at = raw.indexOf("{");
    if (at < 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(at));
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const inner = isRecord(parsed.result) ? parsed.result : parsed;
    const list = Array.isArray(inner.models) ? inner.models : Array.isArray(parsed.models) ? parsed.models : null;
    if (!list) continue;
    const out: CursorModelInfo[] = [];
    for (const m of list) {
      if (!isRecord(m) || typeof m.id !== "string" || !/^[\w.:/-]{1,80}$/.test(m.id)) continue;
      if (out.some((x) => x.id === m.id)) continue;
      const label = typeof m.name === "string" ? m.name.replace(/\s+/g, " ").trim().slice(0, 80) : "";
      const efforts = Array.isArray(m.efforts)
        ? [...new Set(m.efforts.filter((e): e is string => typeof e === "string" && /^[a-z]{1,12}$/.test(e)))].slice(
            0,
            10,
          )
        : [];
      // `is_default` is read off the CLI's own listing; the picker's order stays the CLI's (its Auto model is first).
      void m.is_default;
      out.push({ id: m.id, ...(label ? { label } : {}), ...(efforts.length ? { efforts } : {}) });
      if (out.length >= CURSOR_MODEL_LIMITS.models) break;
    }
    return out;
  }
  return [];
}

/** `doubao auth status --verify`: signed in when it exits 0 and says it is logged in (not merely "请先登录"). */
export function parseDoubaoAuth(status: number | null, output: string): { loggedIn: boolean } {
  const text = output.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
  if (status !== 0) return { loggedIn: false };
  if (/未登录|未登录成功|not (?:logged in|authenticated|signed in)/i.test(text)) return { loggedIn: false };
  return { loggedIn: /登录成功|已通过验证|已登录|logged in|authenticated/i.test(text) };
}

/**
 * Protocol 114: the Doubao CLI, its version (`doubao --version`), its own sign-in (`doubao auth status --verify`) and
 * the models `doubao model list --json` lists (`id`, `name`, `efforts`, `is_default`). The binary is probed in order:
 * `~/.local/bin/doubao`, `DOUBAO_BIN`, then `doubao` on the PATH.
 */
export async function detectDoubao(run: Run): Promise<Probe> {
  let chosen: string | null = null;
  let version = "";
  let last: RunResult | null = null;
  for (const bin of doubaoBinCandidates()) {
    const r = await run(bin, ["--version"]);
    if (!r.error && r.status === 0) {
      const line = firstLine(r);
      if (DOUBAO_VERSION.test(line)) {
        chosen = bin;
        version = line;
        break;
      }
    }
    last = r;
  }
  if (!chosen) return last ? versionFailed(last) : {};
  const auth = await run(chosen, ["auth", "status", "--verify"]);
  const authText = `${auth.stdout}\n${auth.stderr ?? ""}`;
  const loggedIn = !auth.error && parseDoubaoAuth(auth.status, authText).loggedIn;
  const listed = await run(chosen, ["model", "list", "--json"]);
  const models =
    !listed.error && listed.status === 0 ? parseDoubaoModels(`${listed.stdout}\n${listed.stderr ?? ""}`) : [];
  return {
    entry: { version, loggedIn, ...(models.length ? { models } : {}) },
    ...(!auth.error && auth.status !== 0 && !missing(auth) ? { unsure: true } : {}),
  };
}

/**
 * The Gemini App brain's local driver (ADR 0354, protocol 131). Not a coding CLI the pin list serves: the Mac's
 * `geminidock` drives `/Applications/Gemini.app`. Probed with `check --json`, which reports the app, the Accessibility
 * permission, the sign-in, connected folders, idle slots and the tool connector.
 */
export const GEMINIDOCK_BIN = "geminidock";

/** The driver's binary: `GEMINIDOCK_BIN`, `~/.local/bin/geminidock`, else the command on PATH. */
export function geminiDockCandidate(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.GEMINIDOCK_BIN?.trim();
  if (fromEnv) return fromEnv;
  const local = join(homedir(), ".local", "bin", "geminidock");
  if (isExecutable(local)) return local;
  return GEMINIDOCK_BIN;
}

/** The first JSON object in a driver's output (a log line may come before it). */
function firstJsonObject(text: string): Record<string, unknown> | null {
  const tryParse = (raw: string): Record<string, unknown> | null => {
    try {
      const v = JSON.parse(raw) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(text.trim());
  if (whole) return whole;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? tryParse(text.slice(start, end + 1)) : null;
}

type GeminiAppProbe = { entry?: RunnerGeminiAppInfo; unsure?: boolean };

/** Protocol 131 (ADR 0354): the Gemini App brain's driver, as `geminidock check --json` reads the app. */
export async function detectGeminiApp(run: Run): Promise<GeminiAppProbe> {
  const r = await run(geminiDockCandidate(), ["check", "--json", "--connector", "agenteschat"]);
  const answer = firstJsonObject(`${r.stdout}\n${r.stderr ?? ""}`);
  if (!answer) {
    if (missing(r)) return {};
    return { unsure: true };
  }
  const text = (v: unknown, max: number) =>
    typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, max) : undefined;
  const count = (v: unknown, max: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(Math.min(v, max)) : undefined;
  const version = text(answer.version, 80) ?? text(answer.helperVersion, 80) ?? "unknown";
  const appVersion = text(answer.appVersion, 40);
  const account = text(answer.activeUser, 80) ?? text(answer.account, 80);
  const signedIn =
    typeof answer.signedIn === "boolean"
      ? answer.signedIn
      : typeof answer.activeUser === "string" && answer.activeUser.trim()
        ? true
        : undefined;
  const connectedFolders = count(answer.connectedFolders, 1000);
  const slotsFree = count(answer.slotsFree, 1000);
  const connector =
    answer.connector === "ready" || answer.connector === "missing" || answer.connector === "stale"
      ? answer.connector
      : undefined;
  const entry: RunnerGeminiAppInfo = {
    version,
    ...(appVersion ? { appVersion } : {}),
    ...(signedIn !== undefined ? { signedIn } : {}),
    ...(account ? { account } : {}),
    ...(connectedFolders !== undefined ? { connectedFolders } : {}),
    ...(slotsFree !== undefined ? { slotsFree } : {}),
    ...(connector ? { connector } : {}),
    ...(typeof answer.axPermission === "boolean" ? { axPermission: answer.axPermission } : {}),
  };
  return { entry };
}

/** Cognition's Devin CLI (ADR 0253). */
export const DEVIN_BIN = "devin";

/** The Devin CLI's version line (`devin 3000.14.30821 (a09cd7f323ee)`); anything else is skipped. */
const DEVIN_VERSION = /^devin \d+\.\d+\.\d+\b/;

/**
 * Protocol 89 (ADR 0253): the Devin CLI, by its version alone. Its models are what the accounts signed in here list
 * (`AccountManager.listedModels`): the computer's own CLI thinks for no agent.
 */
async function detectDevin(run: Run): Promise<Probe> {
  const r = await run(DEVIN_BIN, ["--version"]);
  if (r.error || r.status !== 0) return versionFailed(r);
  const version = firstLine(r);
  return DEVIN_VERSION.test(version) ? { entry: { version } } : { gone: answerOf(r) };
}

/** The most model families kept from one `devin models list` (its Fusion pairs counted as one per main model). */
const DEVIN_MAX_FAMILIES = CURSOR_MODEL_LIMITS.models;
/** The most variants kept for one family. */
const DEVIN_MAX_VARIANTS = 24;

/** The Pi coding agent CLI (ADR 0269). */
export const PI_BIN = "pi";

/** The Pi coding agent CLI's version line (`pi 1.2.3` or `1.2.3`); anything else is skipped. */
const PI_VERSION = /^(?:pi\s+)?\d+\.\d+\.\d+\b/;

/**
 * Protocol 101 (ADR 0269): the Pi coding agent CLI, its version and the models it lists on the computer's own
 * config (`~/.pi/agent`): its providers (`models.json`) or sign-ins (`auth.json`), which the apps offer as the
 * computer's own Pi. Accounts' models are listed per account (`AccountManager.listedModels`).
 */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Effort levels a Pi model entry or `modelOverrides` entry exposes via its `thinkingLevelMap` (ADR 0269).
 * Reads only `reasoning` and `thinkingLevelMap`; skips when `reasoning === false` or `thinkingLevelMap` is not a
 * plain object. Keeps `low`/`medium`/`high` unless mapped to `null` or an empty string; adds `xhigh`/`max` only when
 * mapped to a non-empty trimmed string. When several levels map to the same provider word (`medium: "high"`), keeps
 * one — the level that names it (`high`) — so the picker never offers two choices that run the same effort.
 */
function piEffortsOf(cfg: Record<string, unknown>): string[] | null {
  if (cfg.reasoning === false) return null;
  const map = cfg.thinkingLevelMap;
  if (!isRecord(map)) return null;
  // Pi maps each of its thinking levels to the provider's own word for it: `medium: "high"` means picking
  // Médio sends `reasoning_effort: "high"`. Keep one level per provider word, preferring the level that
  // names it (`high` over `medium`), so the picker never shows two choices that run the same thing.
  const byTarget = new Map<string, string>();
  for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
    const v = map[level];
    // Pi always accepts low/medium/high unless the map turns one off; xhigh/max exist only when it names one.
    if (level === "low" || level === "medium" || level === "high") {
      if (v === null || (typeof v === "string" && v.trim() === "")) continue;
    } else if (typeof v !== "string" || v.trim() === "") {
      continue;
    }
    const target = typeof v === "string" ? v.trim() : level;
    if (!byTarget.has(target) || level === target) byTarget.set(target, level);
  }
  const kept = new Set(byTarget.values());
  return ["low", "medium", "high", "xhigh", "max"].filter((level) => kept.has(level));
}

/**
 * Attaches per-model `efforts` read from `<agentDir>/models.json` (`providers[p].models[]` and
 * `providers[p].modelOverrides[id]`, reading only `reasoning` and `thinkingLevelMap`). Missing or malformed JSON is
 * ignored.
 */
export function withPiModelEfforts(models: CursorModelInfo[], agentDir: string): CursorModelInfo[] {
  if (!models.length) return models;
  const raw = readSmallJson(join(agentDir, "models.json"), 1024 * 1024);
  if (!isRecord(raw) || !isRecord(raw.providers)) return models;
  const byId = new Map<string, string[]>();
  for (const [provider, providerCfg] of Object.entries(raw.providers)) {
    if (!provider || !isRecord(providerCfg)) continue;
    if (Array.isArray(providerCfg.models)) {
      for (const item of providerCfg.models) {
        if (!isRecord(item) || typeof item.id !== "string" || !item.id) continue;
        const key = `${provider}/${item.id}`;
        if (item.reasoning === false) {
          byId.delete(key);
          continue;
        }
        const efforts = piEffortsOf(item);
        if (efforts === null) continue;
        if (efforts.length) byId.set(key, efforts);
        else byId.delete(key);
      }
    }
    if (isRecord(providerCfg.modelOverrides)) {
      for (const [id, override] of Object.entries(providerCfg.modelOverrides)) {
        if (!id || !isRecord(override)) continue;
        const key = `${provider}/${id}`;
        if (override.reasoning === false) {
          byId.delete(key);
          continue;
        }
        const efforts = piEffortsOf(override);
        if (efforts === null) continue;
        if (efforts.length) byId.set(key, efforts);
        else byId.delete(key);
      }
    }
  }
  if (!byId.size) return models;
  return models.map((m) => {
    const efforts = byId.get(m.id);
    return efforts?.length ? { ...m, efforts } : m;
  });
}

async function detectPi(run: Run): Promise<Probe> {
  const probe = await detectWithModels(run, PI_BIN, PI_VERSION, parsePiModels, () => ["--list-models"]);
  if (!probe.entry) return probe;
  const models =
    run === defaultRun && probe.entry.models?.length
      ? withPiModelEfforts(probe.entry.models, join(homedir(), ".pi", "agent"))
      : probe.entry.models;
  // The computer's own Pi is signed in when `--list-models` lists any model: its `models.json` providers (a key of
  // its own) or its `auth.json` sign-ins. An empty list is its "not authenticated" (CLI 1.8.0), never unsure.
  return {
    ...probe,
    entry: { ...probe.entry, ...(models ? { models } : {}), loggedIn: (models?.length ?? 0) > 0 },
  };
}

/**
 * `devin models list --format json` (`{ families: [{ family_uid, family_label, variants: [{ model_uid, label,
 * max_context_tokens, cost_tier, … }] }] }`, CLI 3000.14) → one model per family: its levels, whether it has a faster
 * variant, its window, its variants (kept on the runner) and `free` when every standard variant is "Free" on the plan.
 * Fusion becomes one model per main family, each with SWE-2 Medium as its helper (`DEVIN_FUSION_HELPER`). Anything
 * that doesn't read as that shape lists nothing.
 */
export function parseDevinModels(output: string): CursorModelInfo[] {
  let o: unknown;
  try {
    o = JSON.parse(output);
  } catch {
    return [];
  }
  const families = (o as { families?: unknown } | null)?.families;
  if (!Array.isArray(families)) return [];
  type Variant = { uid: string; label: string; window: number; free: boolean };
  type Family = { id: string; label: string; variants: Variant[] };
  const word = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const read: Family[] = [];
  for (const f of families) {
    const r = f as Record<string, unknown> | null;
    const id = word(r?.family_uid, 80);
    if (!id || !/^[\w.:-]{1,80}$/.test(id) || !Array.isArray(r?.variants)) continue;
    const variants: Variant[] = [];
    for (const v of r.variants as unknown[]) {
      const x = v as Record<string, unknown> | null;
      const uid = word(x?.model_uid, 120);
      if (!uid || !/^[\w.:-]{1,120}$/.test(uid)) continue;
      const window = typeof x?.max_context_tokens === "number" ? Math.round(x.max_context_tokens) : 0;
      variants.push({ uid, label: word(x?.label, 80), window, free: x?.cost_tier === "Free" });
    }
    if (variants.length) read.push({ id, label: word(r.family_label, 80) || id, variants });
  }
  // Fusion: one model per main family, with the free helper.
  const familyOfUid = new Map<string, Family>();
  for (const f of read) if (f.id !== "fusion") for (const v of f.variants) familyOfUid.set(v.uid, f);
  const fused = new Map<string, Family>();
  for (const v of read.find((f) => f.id === "fusion")?.variants ?? []) {
    if (!v.uid.endsWith(DEVIN_FUSION_HELPER)) continue;
    const main = familyOfUid.get(v.uid.slice("fusion-".length, -DEVIN_FUSION_HELPER.length));
    if (!main) continue;
    const id = `fusion-${main.id}`.slice(0, 80);
    const f = fused.get(id) ?? { id, label: `Fusion · ${main.label}`, variants: [] };
    f.variants.push({ ...v, free: false });
    fused.set(id, f);
  }
  const all = [...read.filter((f) => f.id !== "fusion"), ...fused.values()];
  const out: CursorModelInfo[] = [];
  for (const f of all) {
    const variants = f.variants.slice(0, DEVIN_MAX_VARIANTS);
    const kinds = variants.map((v) => devinVariantOf(v.uid));
    const standard = variants.filter((_, i) => !kinds[i]?.fast);
    const efforts = DEVIN_LEVELS.filter((l) => kinds.some((k) => !k.fast && k.level === l));
    const window = Math.max(0, ...variants.map((v) => v.window));
    out.push({
      id: f.id,
      label: f.label.slice(0, CURSOR_MODEL_LIMITS.label),
      ...(standard.length > 0 && standard.every((v) => v.free) ? { free: true } : {}),
      ...(efforts.length ? { efforts: [...efforts] } : {}),
      ...(kinds.some((k) => k.fast) ? { fast: true } : {}),
      ...(window > 0 ? { contextWindow: window } : {}),
      variants: variants.map((v) => v.uid),
    });
    if (out.length >= DEVIN_MAX_FAMILIES) break;
  }
  return out;
}

/**
 * One CLI's look: what it found, and whether it couldn't tell (then the last good look stands). `exited`: unsure
 * because `--version` failed with an exit code, counted toward `EXECUTORS_EXIT_STRIKES`. `gone`: it isn't there, by
 * what the look read.
 */
type Probe = { entry?: RunnerExecutorInfo; unsure?: boolean; exited?: boolean; said?: string; gone?: string };

/** The last line a failing CLI wrote (its error), else its exit code. */
const errorLine = (r: RunResult) =>
  `${r.stderr ?? ""}\n${r.stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1)
    ?.slice(0, CLI_ERROR_MAX) || `exit code ${r.status}`;

const firstLine = (r: RunResult) => r.stdout.trim().split("\n")[0]?.trim().slice(0, 80) ?? "";

/** What a run answered, in one line for the log: its error, or its exit code and words. */
export function answerOf(r: RunResult): string {
  if (r.error) return (r.error instanceof Error ? r.error.message : String(r.error)).slice(0, CLI_ERROR_MAX);
  const words = r.status === 0 ? firstLine(r) : errorLine(r);
  return `exit ${r.status}, ${words && words !== `exit code ${r.status}` ? JSON.stringify(words) : "no words"}`;
}

const versionFailed = (r: RunResult): Probe =>
  missing(r) ? { gone: answerOf(r) } : r.error ? { unsure: true } : { unsure: true, exited: true, said: errorLine(r) };

/** A version anywhere in a `--version` output: a warning may come first, or the CLI may write it to stderr. */
const VERSION = /\d+\.\d+\.\d+[\w.+-]*/;

/** The `--version` line that holds a version, else its first line; "unknown" when it printed nothing. */
export function versionLine(r: Pick<RunResult, "stdout" | "stderr">): string {
  const lines = `${r.stdout}\n${r.stderr ?? ""}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines.find((l) => VERSION.test(l)) ?? lines[0] ?? "unknown").slice(0, 80);
}

/** `a` is a newer version than `b`; a line with no version in it is older than any. */
export function newerVersion(a: string, b: string): boolean {
  const parts = (s: string) => VERSION.exec(s)?.[0].split(/\D+/).slice(0, 3).map(Number) ?? [-1];
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/**
 * The line of a Codex that refused its command line (a flag or subcommand it doesn't have yet, in clap's words), as it
 * said it; null for any other failure.
 */
export function codexRefusal(stderr: string): string | null {
  const line = /^error: (?:unexpected argument|unrecognized subcommand|invalid value)\b.*$/m.exec(stderr)?.[0];
  return line ? line.trim().slice(0, 300) : null;
}

/**
 * Every `codex` this runner could start, each once: the PATH in order, then the usual install folders. Never one in
 * the shared `bin/` (the agents write there) or in a folder that isn't a full path.
 */
export function codexCandidates(
  pathList = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
  sharedBin = process.env[SHARED_BIN_ENV],
  ownHome: string | null = codexForAgents ? homedir() : null,
): string[] {
  if (platform === "win32") return [];
  const dirs = [...pathList.split(delimiter), ...usualDirs()].filter(
    (d) => isAbsolute(d) && d !== sharedBin && !(ownHome && d.startsWith(`${ownHome}/`)),
  );
  // The runner's own copy (`setCliPick`) too: it is there because the person's is older, so the newest wins it.
  const copy = cliPicks.get("codex");
  return [...new Set([...dirs.map((d) => join(d, "codex")), ...(copy ? [copy] : [])])].filter(
    (f) => isFile(f) && isExecutable(f),
  );
}

/**
 * System mode: agents' users start the `codex` the look chooses (`resolveCommand`), so one in the runner's own home,
 * which they can't enter, is never a candidate; it is `CLI_HOME_ONLY` instead.
 */
let codexForAgents = false;
export function setCodexForAgents(system: boolean) {
  codexForAgents = system;
}

/**
 * The `codex` the last look chose (`detectCodex`): `resolveCommand` starts this one, so a turn runs the Codex whose
 * version was reported, never an older copy earlier on the PATH.
 */
let codexPick: { path: string; first: string | undefined } | undefined;

/** The program the PATH's first `codex` leads to. */
const firstCodex = () => {
  const file = ownCommand("codex");
  return file ? realFile(file) : undefined;
};

/**
 * The `codex` the last look chose, while it is still there and the PATH's first one leads where it did: root puts the
 * agents' link to another copy ahead of all others while their workers run (`CliCopies.linkForAgents`), and what
 * starts before the next look starts that one.
 */
export function pickedCodex(): string | undefined {
  if (!codexPick || !isExecutable(codexPick.path)) return undefined;
  const first = firstCodex();
  return first && first !== codexPick.first ? undefined : codexPick.path;
}

/** Each copy's `--version`; the newest that answers wins (the first on the PATH among equals), with its path. */
async function detectCodex(run: Run, bins: string[]): Promise<Probe> {
  const first = firstCodex();
  const looks = await Promise.all(bins.map(async (path) => ({ path, r: await run(path, ["--version"]) })));
  const ok = looks
    .filter(({ r }) => !r.error && r.status === 0)
    .map(({ path, r }) => ({ path, version: versionLine(r) }));
  const best = ok.reduce<(typeof ok)[number] | undefined>(
    (a, b) => (!a || newerVersion(b.version, a.version) ? b : a),
    undefined,
  );
  codexPick = best && { path: best.path, first };
  if (best) return { entry: best };
  return looks[0] ? versionFailed(looks[0].r) : detectVersion(run, "codex");
}

/**
 * How the computer's own Codex is signed in, asked of its app-server (`readCodexAccount`, given by the daemon: this
 * module can't import the app-server's client); null when it couldn't tell.
 */
export type CodexSignInProbe = (
  bin: string,
  version: string,
) => Promise<(CodexSignIn & { models?: CursorModelInfo[] }) | null>;

/**
 * The computer's own Codex with how it is signed in (`loggedIn`, `authMethod`, `plan`), so the apps offer it as a sign-in
 * of the computer's own the way they offer Claude Code's: by its app-server when it answers (an API key and a model
 * provider of the person's own count), else by `codex login status`. Only the app-server is believed on "signed out":
 * `codex login status` says that of a model provider that needs no sign-in, and Codex turns never waited on it.
 */
async function withCodexSignIn(run: Run, probe: Probe, ask: CodexSignInProbe): Promise<Probe> {
  const entry = probe.entry;
  if (!entry) return probe;
  const bin = entry.path ?? "codex";
  const read = await ask(bin, entry.version).catch(() => null);
  const said =
    read ??
    (await Promise.resolve(run(bin, ["login", "status"]))
      .then((r) => (r.error ? null : codexLoginStatusOf(r.status, `${r.stdout}\n${r.stderr ?? ""}`)))
      .catch(() => null));
  // Its own list (`CLI_MODEL_LISTS_PROTOCOL`), signed in or not: a signed-out Codex lists the models it ships with.
  const models = read?.models?.length ? { models: read.models } : {};
  if (!said || (!said.loggedIn && !read)) return { ...probe, entry: { ...entry, ...models } };
  return {
    ...probe,
    entry: {
      ...entry,
      loggedIn: said.loggedIn,
      ...(said.authMethod ? { authMethod: said.authMethod } : {}),
      ...(said.plan ? { plan: said.plan } : {}),
      ...models,
    },
  };
}

/** `<bin> --version` checked against `shape`, then `<bin> models` (none when signed out or offline). */
async function detectWithModels(
  run: Run,
  bin: string,
  shape: RegExp,
  parse: (output: string) => CursorModelInfo[],
  modelsArgs: (version: string) => string[] = () => ["models"],
): Promise<Probe> {
  const r = await run(bin, ["--version"]);
  if (r.error || r.status !== 0) return versionFailed(r);
  const version = firstLine(r);
  if (!shape.test(version)) return { gone: answerOf(r) };
  const m = await run(bin, modelsArgs(version));
  const models = !m.error && m.status === 0 ? parse(m.stdout) : [];
  return {
    entry: { version, ...(models.length ? { models } : {}) },
    ...(m.error && !missing(m) ? { unsure: true } : {}),
  };
}

async function detectVersion(run: Run, name: "claude" | "codex"): Promise<Probe> {
  const r = await run(name, ["--version"]);
  if (r.error || r.status !== 0) return versionFailed(r);
  const version = versionLine(r);
  if (name !== "claude") return { entry: { version } };
  const auth = await claudeAuth(run);
  // The owner's own MCP servers, names only (`LOCAL_MCP_PROTOCOL`); a test's `run` reads none of this computer's.
  const servers = run === defaultRun ? localMcpServers() : [];
  const mcp = servers.length ? { mcpServers: servers } : {};
  const listed = await claudeModels(run, version, JSON.stringify(auth));
  const models = listed.length ? { models: listed } : {};
  return auth
    ? { entry: { version, ...auth, ...mcp, ...models } }
    : { entry: { version, ...mcp, ...models }, unsure: true };
}

/**
 * Claude Code's models as it lists them (`CLI_MODEL_LISTS_PROTOCOL`): its stream-json `initialize` answers with its
 * `/model` choices. No turn starts (stdin closes after the request), no settings file loads, so none of the owner's
 * hooks run, and `--strict-mcp-config` with no `--mcp-config` starts none of their MCP servers (leaving out the
 * settings files alone still starts them). `--setting-sources=` is the empty value in one argument, so no shell or
 * launcher on the way can drop it.
 */
export const CLAUDE_MODELS_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--setting-sources=",
];
const CLAUDE_MODELS_REQUEST = `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`;
/** Its list changes with its version or sign-in, and now and then with what Anthropic rolls out: asked again this often. */
const CLAUDE_MODELS_TTL_MS = 60 * 60_000;
let claudeListed: { key: string; version: string; at: number; models: CursorModelInfo[] } | undefined;

async function claudeModels(run: Run, version: string, auth: string): Promise<CursorModelInfo[]> {
  const cache = run === defaultRun;
  const key = `${version} ${auth}`;
  if (cache && claudeListed?.key === key && Date.now() - claudeListed.at < CLAUDE_MODELS_TTL_MS)
    return claudeListed.models;
  const r = await Promise.resolve(run("claude", CLAUDE_MODELS_ARGS, CLAUDE_MODELS_REQUEST)).catch(() => null);
  const models = r && !r.error ? parseClaudeModels(r.stdout) : [];
  // A failed ask is asked again at the next look.
  if (cache && models.length) claudeListed = { key, version, at: Date.now(), models };
  // Only its own version's: an update moves what the aliases run, and the server then goes by the version.
  return models.length || !cache ? models : claudeListed?.version === version ? claudeListed.models : [];
}

/**
 * The models in Claude Code's answer to `initialize` (`value`, `displayName`, `resolvedModel` when an alias, `overflow`
 * for its older ones, `supportedEffortLevels` where it says them), `default` left out: an agent with no model already
 * runs the brain's default.
 */
export function parseClaudeModels(output: string): CursorModelInfo[] {
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes('"control_response"')) continue;
    let models: unknown;
    try {
      models = JSON.parse(line)?.response?.response?.models;
    } catch {
      continue;
    }
    if (!Array.isArray(models)) continue;
    return models
      .filter(
        (
          m,
        ): m is {
          value: string;
          displayName?: unknown;
          resolvedModel?: unknown;
          overflow?: unknown;
          supportedEffortLevels?: unknown;
        } => typeof m?.value === "string" && m.value !== "default",
      )
      .slice(0, CURSOR_MODEL_LIMITS.models)
      .map((m) => ({
        id: m.value,
        ...(typeof m.displayName === "string" ? { label: m.displayName } : {}),
        ...(typeof m.resolvedModel === "string" && m.resolvedModel !== m.value ? { resolved: m.resolvedModel } : {}),
        ...(m.overflow === true ? { overflow: true } : {}),
        ...(Array.isArray(m.supportedEffortLevels) && m.supportedEffortLevels.length
          ? { efforts: m.supportedEffortLevels.filter((e): e is string => typeof e === "string") }
          : {}),
      }));
  }
  return [];
}

/** Each CLI by its command: any of them may be in the home's own install folders (`~/.local/bin`…) only. */
const HOME_INSTALLED = {
  claude: "claude",
  codex: "codex",
  cursor: CURSOR_BIN,
  opencode: OPENCODE_BIN,
  grok: GROK_BIN,
  antigravity: AGY_BIN,
  devin: DEVIN_BIN,
  pi: PI_BIN,
  doubao: DOUBAO_BIN,
} as const;

/** `bin` in the install folders under `home` (`~/.local/bin`…), which other users can't reach; null: none there. */
export function inHomeDirs(bin: string, home = homedir(), isExe: (file: string) => boolean = isExecutable) {
  return (
    usualDirs(home)
      .filter((dir) => dir.startsWith(`${home}/`))
      .map((dir) => join(dir, bin))
      .find(isExe) ?? null
  );
}

/**
 * Every CLI looked up at once. One that couldn't tell keeps its entry from `prev` (the last good look), and the
 * whole look is `unsure`, so it is retried soon instead of cached. `strikes` counts each CLI's failing exits in a
 * row across looks (the caller keeps it). A CLI whose `--version` fails with no good look to keep, or past its
 * strikes, is `broken` with its error line: it is there and can't start, which is not missing. Claude Code on Windows
 * says why only through `gitMissing`: without Git for Windows it can't start at all. `homeOnly`: a CLI of
 * `HOME_INSTALLED` not found is in the runner's own home only (system mode), `CLI_HOME_ONLY`. `codexSignIn`: how the
 * computer's own Codex is signed in is asked too (`withCodexSignIn`); left out, only its version. One of `prev` that
 * isn't there is out of `found` and in `gone`, with the file its command leads to.
 */
export async function detectExecutors(
  run: Run = defaultRun,
  prev: Executors = {},
  strikes: Partial<Record<string, number>> = {},
  gitMissing: () => boolean = () => false,
  codexBins: () => string[] = run === defaultRun ? codexCandidates : () => [],
  homeOnly: (bin: string) => boolean = () => false,
  codexSignIn?: CodexSignInProbe,
): Promise<ExecutorsLook> {
  const safe = (p: () => Promise<Probe>) => p().catch((): Probe => ({ unsure: true }));
  const names = ["claude", "codex", "cursor", "opencode", "grok", "antigravity", "devin", "pi", "doubao"] as const;
  const codex = async () => {
    const probe = await detectCodex(run, codexBins());
    return codexSignIn ? withCodexSignIn(run, probe, codexSignIn) : probe;
  };
  const probes = await Promise.all([
    safe(() => detectVersion(run, "claude")),
    safe(codex),
    safe(() => detectCursor(run)),
    safe(() => detectOpencode(run)),
    safe(() => detectGrok(run)),
    safe(() => detectAntigravity(run)),
    safe(() => detectDevin(run)),
    safe(() => detectPi(run)),
    safe(() => detectDoubao(run)),
  ]);
  const geminiApp = await detectGeminiApp(run).catch((): GeminiAppProbe => ({ unsure: true }));
  const found: Executors = {};
  const broken: NonNullable<Executors["broken"]> = {};
  const gone: NonNullable<ExecutorsLook["gone"]> = {};
  let unsure = false;
  if (geminiApp.entry) found.gemini_app = geminiApp.entry;
  else if (geminiApp.unsure) {
    if (prev.gemini_app) found.gemini_app = prev.gemini_app;
    unsure = true;
  }
  names.forEach((name, i) => {
    let p = probes[i] ?? {};
    strikes[name] = p.exited ? (strikes[name] ?? 0) + 1 : 0;
    const struck = (strikes[name] ?? 0) >= EXECUTORS_EXIT_STRIKES;
    if (p.said && (struck || !prev[name])) broken[name] = name === "claude" && gitMissing() ? CLI_GIT_MISSING : p.said;
    if (struck) p = {};
    const entry = p.unsure ? (prev[name] ?? p.entry) : p.entry;
    if (entry) found[name] = entry;
    if (p.unsure) unsure = true;
    if (p.gone && prev[name]) {
      const bin = HOME_INSTALLED[name];
      const file = pickedCommand(bin) ?? ownCommand(bin) ?? "no file on the PATH";
      gone[name] = `the computer's look: ${p.gone}, at ${file}`;
    }
  });
  for (const [name, bin] of Object.entries(HOME_INSTALLED) as [keyof typeof HOME_INSTALLED, string][]) {
    if (!found[name] && !broken[name] && homeOnly(bin)) broken[name] = CLI_HOME_ONLY;
  }
  if (Object.keys(broken).length) found.broken = broken;
  return { found, unsure, ...(Object.keys(gone).length ? { gone } : {}) };
}

/** The last list kept on disk, believed only as far as `hello` would carry it; null when there is none. */
function keptExecutors(file: string): Executors | null {
  const kept = readSmallJson(file, 1024 * 1024);
  return kept && typeof kept === "object" && !Array.isArray(kept)
    ? parseExecutors(kept as Record<string, unknown>)
    : null;
}

export interface ExecutorsCache {
  /** The last known list, at once; a look starts in the background when it is due. */
  (): Executors;
  /** False until a list is known (kept on disk or looked up): an empty list then means "not looked yet", not "none". */
  readonly known: boolean;
  /** The list, waiting for the first look when none is known yet. */
  ready(): Promise<Executors>;
  /** A look now, whatever the TTL says (the app's "Check again" after an install). */
  fresh(): Promise<Executors>;
}

/**
 * `detectExecutors` in the background, looked up again only after the TTL (sooner after an unsure look). `file`
 * keeps the last list across restarts, so the first `hello` after one already has it; `onChange` hears of a list
 * that changed. One "not there" is no proof (a computer just woken, its disk busy): a listed CLI stays until a later
 * look says so too (`EXECUTORS_GONE_MS`), and `log` hears what each of them read.
 */
export function cachedExecutors(
  opts: {
    now?: () => number;
    run?: Run;
    file?: string;
    onChange?: (found: Executors) => void;
    /** Before each look (Windows: the PATH read again, so a CLI installed since is found). */
    before?: () => void;
    gitMissing?: () => boolean;
    /** System mode: a CLI found only in root's own install folders (`CLI_HOME_ONLY`). */
    homeOnly?: (bin: string) => boolean;
    /** How the computer's own Codex is signed in (`readCodexAccount`); left out, only its version. */
    codexSignIn?: CodexSignInProbe;
    /** System mode: each look as the agents reach it (`agentsReach`), never what root alone can start; `prev`: the last. */
    reach?: (found: Executors, prev: Executors) => Promise<ExecutorsLook>;
    /** Why a listed CLI wasn't found, whether it stays or leaves. */
    log?: (line: string) => void;
  } = {},
): ExecutorsCache {
  const now = opts.now ?? Date.now;
  const kept = opts.file ? keptExecutors(opts.file) : null;
  let value: Executors = kept ?? {};
  let known = kept !== null;
  let at = Number.NEGATIVE_INFINITY;
  let wait = EXECUTORS_TTL_MS;
  let retry = 0;
  let running: Promise<Executors> | null = null;
  let again = false;
  const strikes: Partial<Record<string, number>> = {};
  /** When a listed CLI was first not there, while every look since says the same. */
  const missed: Partial<Record<CliName, number>> = {};
  const settle = ({ found, unsure, gone = {} }: ExecutorsLook, took: number): ExecutorsLook => {
    const { broken: said, ...rest } = found;
    const broken = { ...said };
    const out: Executors = {};
    let waits = unsure;
    for (const cli of CLI_NAMES) {
      const entry = rest[cli];
      const last = value[cli];
      const read = gone[cli];
      const first = missed[cli];
      delete missed[cli];
      if (entry) {
        out[cli] = entry;
      } else if (last && read && (first === undefined || Math.abs(now() - first) < EXECUTORS_GONE_MS)) {
        missed[cli] = first ?? now();
        out[cli] = last;
        delete broken[cli];
        waits = true;
        opts.log?.(`${cli} wasn't found, and stays until a later look says so too (${read}; look of ${took} ms)`);
      } else if (last) {
        opts.log?.(`${cli} left the programs here (${read ?? broken[cli] ?? "no answer"}; look of ${took} ms)`);
      }
    }
    // The Gemini App brain is no coding CLI on the PATH: it stays while `geminidock check` reports it.
    if (rest.gemini_app) out.gemini_app = rest.gemini_app;
    else if (value.gemini_app && unsure) out.gemini_app = value.gemini_app;
    if (Object.keys(broken).length) out.broken = broken;
    return { found: out, unsure: waits };
  };
  let started = 0;
  const look = (force = false): Promise<Executors> => {
    // A forced look (a CLI copy just became ready) asked for while one is in flight must not be folded into the older
    // look: remember it and run once more when this one ends. A plain TTL check during a look just shares it.
    if (running) {
      if (force) again = true;
      return running;
    }
    running = Promise.resolve()
      .then(() => opts.before?.())
      .catch(() => undefined)
      .then(() => {
        started = now();
        return detectExecutors(opts.run, value, strikes, opts.gitMissing, undefined, opts.homeOnly, opts.codexSignIn);
      })
      .then(async (look) => {
        if (!opts.reach) return look;
        const theirs = await opts.reach(look.found, value);
        return {
          found: theirs.found,
          unsure: look.unsure || theirs.unsure,
          gone: { ...look.gone, ...theirs.gone },
        };
      })
      .then((look) => settle(look, now() - started))
      .then(({ found, unsure }) => {
        at = now();
        retry = unsure ? Math.min(retry ? retry * 2 : EXECUTORS_RETRY_MS, EXECUTORS_TTL_MS) : 0;
        wait = retry || EXECUTORS_TTL_MS;
        if (unsure) setTimeout(() => void look(), wait).unref?.();
        const changed = !known || JSON.stringify(found) !== JSON.stringify(value);
        value = found;
        known = true;
        if (changed) {
          if (opts.file) {
            try {
              writeJson(opts.file, found);
            } catch {}
          }
          try {
            opts.onChange?.(found);
          } catch {}
        }
        return value;
      })
      .finally(() => {
        running = null;
        if (again) {
          again = false;
          void look();
        }
      });
    return running;
  };
  const get = (() => {
    if (now() - at >= wait) void look();
    return value;
  }) as ExecutorsCache;
  get.ready = () => (known ? Promise.resolve(get()) : look());
  // A look already running may have missed a CLI that just arrived. Requests made during that look
  // share the next one, which starts after the last copy was picked.
  get.fresh = async () => {
    if (running) await running;
    return look(true);
  };
  Object.defineProperty(get, "known", { get: () => known });
  return get;
}

/**
 * `codex --version` alone, for a Codex turn: a good answer is kept for the TTL; null when it couldn't tell (timed
 * out, failed), never cached.
 */
export function cachedCodexVersion(
  run: Run = defaultRun,
  now: () => number = Date.now,
  codexBins: () => string[] = run === defaultRun ? codexCandidates : () => [],
) {
  let kept: { version?: string; at: number; files: string } | undefined;
  return async (): Promise<string | undefined | null> => {
    const bins = codexBins();
    // What each leads to: root moves an agents' link to another copy, or takes it away, while their worker runs.
    const files = bins.map(realFile).join("\n");
    if (kept && kept.files === files && now() - kept.at < EXECUTORS_TTL_MS) return kept.version;
    const p = await detectCodex(run, bins).catch((): Probe => ({ unsure: true }));
    if (p.unsure) return null;
    kept = { ...(p.entry ? { version: p.entry.version } : {}), at: now(), files };
    return kept.version;
  };
}
