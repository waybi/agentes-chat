import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isObject } from "@agenteschat/adapters/machine-protocol";
import { CODEX_MCP_SERVER } from "./mcp";

/**
 * A Pi CLI account's home (ADR 0269). The CLI keeps everything under `~/.pi/agent` (its `PI_CODING_AGENT_DIR`):
 * settings, `mcp.json`, its sign-in in `auth.json`, and, with `--session-dir` pointed beside it, its sessions. With
 * the account's folder as the CLI's whole `HOME`, each account is signed in to its own agent directory and reads
 * nothing of the computer user's (earendil-works/pi's packages/coding-agent/docs/configuration.md, read 2026-12-04).
 */

const agentDir = (home: string) => path.join(home, ".pi", "agent");

/** Written whole, then renamed, when it isn't that already (600). */
function writeIfChanged(file: string, text: string) {
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {
    // not there yet
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
}

/** `mcp.json` with our server alone: `agentes-runner mcp`, the run and its token from the env it inherits (the
 *  config's `env` references are read from the process env, per mcp.md). */
export function piMcpConfig(command: string[] | undefined): string {
  const [bin, ...args] = command ?? [];
  const server = {
    command: bin ?? "agentes-runner",
    args: [...args, "mcp"],
    env: { AGENTES_MCP_RUN: "${AGENTES_MCP_RUN}", AGENTES_MCP_TOKEN: "${AGENTES_MCP_TOKEN}" },
    timeout: 360,
  };
  return `${JSON.stringify({ mcpServers: { [CODEX_MCP_SERVER]: server } }, null, 2)}\n`;
}

/** The account's `settings.json`, the same for every turn: no extensions, no context files, our tools the default. */
function writePiSettings(home: string) {
  const settings = {
    defaultTools: ["read", "bash", "edit", "write"],
    enableAnalytics: false,
    enableSkillCommands: false,
    packages: [],
    extensions: [],
    skills: [],
    prompts: [],
  };
  writeIfChanged(path.join(agentDir(home), "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
}

/**
 * What a turn could leave in the account's agent dir that a later turn (another agent's, or the chat's) would load
 * as its own, outside every tool and the chat guard: user instructions, extensions, skills, prompt templates,
 * themes, model overrides and the packages list. Removed before every turn; a turn's commands run in the agent's
 * own folder, never this home.
 */
export const PI_PLANTED = [
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
  "AGENTS.override.md",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "models.json",
] as const;

/**
 * Before a turn: what an earlier turn planted dropped, then our settings and our server alone written (each only
 * when it differs). The sign-in (`auth.json`) stays: it is the account's.
 */
export function preparePiHome(home: string, command: string[] | undefined) {
  const dir = agentDir(home);
  for (const rel of PI_PLANTED) rmSync(path.join(dir, rel), { recursive: true, force: true });
  writePiSettings(home);
  writeIfChanged(path.join(dir, "mcp.json"), piMcpConfig(command));
}

/** Where the account's sessions live (beside its agent dir, per account). */
export const piSessionDir = (home: string) => path.join(home, ".pi", "sessions");

/** `auth.json`, the CLI's saved keys and OAuth credentials; null when it has none (yet). */
export function piAuthOf(home: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path.join(agentDir(home), "auth.json"), "utf8"));
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** What the account's agent dir holds, as `list` says an account is there: its `auth.json`. */
export function piSignedIn(home: string): boolean {
  return piAuthOf(home) !== null && Object.keys(piAuthOf(home) ?? {}).length > 0;
}
