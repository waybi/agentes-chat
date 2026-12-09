import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/**
 * A Grok Build turn that thinks with the computer user's own `~/.grok` (ADR 0142 addendum): no connected account, the
 * providers and models that person already configured there — a BYOK provider such as the Galaxy API, whose key its
 * `[auth_provider.*]` command reads wherever it points — and their grok.com sign-in (`auth.json`).
 *
 * The turn's own home is `brain/grok-own/<agent>`, and its `config.toml` holds **the person's model tables alone** plus
 * our MCP server: nothing else of theirs is loaded (`[mcp_servers.*]` of their own, hooks, plugins, skills, rules, the
 * marketplace, their UI settings), which is what the account turns already refuse ("our bridge would have to go into
 * the person's own config"). Tables are copied as they stand, comments included; a turn's home is prepared before
 * every turn, so what an earlier turn planted is dropped (`GROK_PLANTED`).
 */

/** The tables of the person's own `config.toml` a turn keeps: the default model, the models, their providers, and how
 *  each provider's key is read. Everything else is the person's own tooling, never an agent's. */
const KEPT_TABLES = new Set(["models", "model", "model_providers", "auth_provider"]);

/**
 * What a turn could plant in a Grok home that a later turn would load as trusted, outside every tool and the chat
 * guard (Grok Build 1.0.34's docs `10-hooks.md`, `26-config-reference.md`, `05-configuration.md`, `09-plugins.md`):
 * a fleet config with hooks, MCP servers and plugins, the folder-trust store, user LSP servers and auto-trusted user
 * plugins. Removed before every turn. Its `hooks/` the sandbox itself keeps read-only, and `requirements.toml` only
 * counts signed.
 */
export const GROK_PLANTED = ["managed_config.toml", "trusted_folders.toml", "lsp.json", "plugins"] as const;

/** The most of the person's `config.toml` read for a turn (bytes). */
export const GROK_CONFIG_MAX_BYTES = 1024 * 1024;

/** A TOML table header line: `[a.b]`, `[[a.b]]`, with an optional trailing comment. */
const HEADER = /^\s*\[\[?\s*([^\]\r\n]+?)\s*\]\]?\s*(?:#.*)?$/;

/** A table's root name: `model.galaxy-glm53` → `model`, `"my table".x` → `my table`. */
const rootOf = (name: string) => (name.split(".")[0] ?? "").trim().replace(/^["']/, "").replace(/["']$/, "");

/** How often `needle` occurs in `line`. */
const count = (line: string, needle: string) => line.split(needle).length - 1;

interface Block {
  /** The root table name ("" for whatever comes before the first header). */
  root: string;
  /** The header line, when there is one. */
  header?: string;
  lines: string[];
}

/**
 * A TOML text as its blocks: one per table header, in order. Lines inside a multi-line string (`"""` / `'''`) are never
 * read as headers, so a value that looks like one stays in its block.
 */
function* blocks(text: string): Generator<Block> {
  let current: Block = { root: "", lines: [] };
  let basic = false;
  let literal = false;
  for (const line of text.split(/\r?\n/)) {
    const header = basic || literal ? null : HEADER.exec(line);
    if (header) {
      yield current;
      current = { root: rootOf(header[1] ?? ""), header: header[1] ?? "", lines: [line] };
    } else {
      current.lines.push(line);
    }
    if (count(line, '"""') % 2 === 1) basic = !basic;
    if (count(line, "'''") % 2 === 1) literal = !literal;
  }
  yield current;
}

/** The person's `config.toml` as a turn's own home gets it: their model tables, then our MCP server. */
export function grokOwnConfig(own: string, ours: string): string {
  const kept: string[] = [];
  for (const block of blocks(own)) {
    if (!KEPT_TABLES.has(block.root)) continue;
    const text = block.lines.join("\n").replace(/\s+$/, "");
    if (text.trim()) kept.push(text);
  }
  return `${[...kept, ours.replace(/\s+$/, "")].join("\n\n")}\n`;
}

/**
 * The effort levels the person's own `config.toml` gives a model (`[model.<id>]`), as its `reasoning_efforts` names
 * them; `[]` when it takes none (`supports_reasoning_effort = false`); null when the config says nothing about that
 * model (a grok.com model, or a table with no levels of its own): the CLI's own levels.
 */
export function grokModelEfforts(config: string, model: string): string[] | null {
  for (const block of blocks(config)) {
    if (block.root !== "model" || !block.header) continue;
    const id = block.header.slice("model.".length).trim().replace(/^["']/, "").replace(/["']$/, "");
    if (id !== model) continue;
    const body = block.lines.join("\n");
    if (/^\s*supports_reasoning_effort\s*=\s*false\s*(?:#.*)?$/m.test(body)) return [];
    const array = /reasoning_efforts\s*=\s*\[([\s\S]*?)\]/.exec(body)?.[1];
    if (array === undefined) return null;
    const named = [...array.matchAll(/\beffort\s*=\s*"([A-Za-z]{1,12})"/g)].map((m) => m[1] as string);
    const levels = named.length ? named : [...array.matchAll(/"([A-Za-z]{1,12})"/g)].map((m) => m[1] as string);
    return [...new Set(levels)];
  }
  return null;
}

/** The person's `config.toml` as text, when it is a file small enough to read; null otherwise. */
export function readGrokConfig(dir: string): string | null {
  const file = path.join(dir, "config.toml");
  try {
    if (!statSync(file).isFile() || statSync(file).size > GROK_CONFIG_MAX_BYTES) return null;
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Written whole, then renamed, when it isn't that already (600). */
function writeIfChanged(file: string, text: string) {
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {
    // not there yet
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The person's grok.com sign-in into the turn's home (600); the home's own stays when it is the newer one. */
function seedGrokAuth(home: string, seedFrom: string) {
  const auth = path.join(seedFrom, "auth.json");
  const mine = path.join(home, "auth.json");
  if (existsSync(auth) && (!existsSync(mine) || statSync(auth).mtimeMs > statSync(mine).mtimeMs)) {
    copyFileSync(auth, mine);
    chmodSync(mine, 0o600);
  }
}

/**
 * Before a turn that thinks with the person's own Grok: what an earlier turn planted dropped, then their model tables
 * and our server alone written (each only when it differs), and their sign-in taken when the home has none or an older
 * one. `ours` is the MCP section `grokConfig` writes for the turn.
 */
export function prepareGrokHome(home: string, ours: string, seedFrom: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const name of GROK_PLANTED) rmSync(path.join(home, name), { recursive: true, force: true });
  const own = readGrokConfig(seedFrom);
  if (own === null) throw new Error(`no ${path.join(seedFrom, "config.toml")} to think with`);
  writeIfChanged(path.join(home, "config.toml"), grokOwnConfig(own, ours));
  seedGrokAuth(home, seedFrom);
}
