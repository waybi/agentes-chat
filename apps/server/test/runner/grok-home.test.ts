import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { grokTurnArgs } from "../../runner/brain-grok";
import { withGrokModelEfforts } from "../../runner/executors";
import { GROK_PLANTED, grokModelEfforts, grokOwnConfig, prepareGrokHome, readGrokConfig } from "../../runner/grok-home";
import { CODEX_MCP_SERVER } from "../../runner/mcp";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const OURS = `[mcp_servers.${CODEX_MCP_SERVER}]\ncommand = "agentes-runner"\nargs = ["mcp"]\n`;

const OWN = `# my grok
[cli]
auto_update = true

[mcp_servers.kimi-cu]
command = "/Applications/KimiCU.app/Contents/MacOS/kimi-cu"

[hooks]
pre_prompt = ["~/my/hook.sh"]

[skills]
paths = ["~/.dsh/skills"]

[models]
default = "grok-4.7"

[auth_provider.galaxy]
command = "sed -n 's/^  QINGYANX_API_KEY: //p' /Users/me/.dsh/.credentials.yaml"

[model_providers.galaxy]
base_url = "https://api.qingyanx.com/v1"
api_backend = "chat_completions"

[model.galaxy-glm53]
model = "glm5.3"
model_provider = "galaxy"
context_window = 1000000
supports_reasoning_effort = true
reasoning_efforts = [
  { effort = "low", value = "low", label = "Low", default = false },
  { effort = "high", value = "high", label = "High", default = true },
  { effort = "max", value = "max", label = "Max", default = false },
]

[model.galaxy-plain]
model = "plain"
reasoning_efforts = ["low", "medium"]

[model.galaxy-dumb]
model = "dumb"
supports_reasoning_effort = false

[model.galaxy-quiet]
model = "quiet"
`;

test("a turn's own config: the person's model tables and our server alone, nothing else of their config", () => {
  const out = grokOwnConfig(OWN, OURS);
  expect(out).toContain("[models]");
  expect(out).toContain("[auth_provider.galaxy]");
  expect(out).toContain("[model_providers.galaxy]");
  expect(out).toContain("[model.galaxy-glm53]");
  expect(out).toContain('{ effort = "max", value = "max", label = "Max", default = false }');
  expect(out).toContain(`[mcp_servers.${CODEX_MCP_SERVER}]`);
  // Their own tooling never reaches an agent's turn.
  expect(out).not.toContain("kimi-cu");
  expect(out).not.toContain("[hooks]");
  expect(out).not.toContain("pre_prompt");
  expect(out).not.toContain("[skills]");
  expect(out).not.toContain("auto_update");
  expect(out).not.toContain("# my grok");
  // Ours comes last, once.
  expect(out.trimEnd().endsWith('args = ["mcp"]')).toBe(true);
  expect(out.split(`[mcp_servers.${CODEX_MCP_SERVER}]`).length).toBe(2);
});

test("a multi-line string that looks like a table header stays in its table", () => {
  const own = ["[model.odd]", 'note = """', "[hooks]", "not a table", '"""', "", "[hooks]", 'pre = ["x"]', ""].join(
    "\n",
  );
  const out = grokOwnConfig(own, OURS);
  expect(out).toContain("[model.odd]");
  expect(out).toContain("not a table");
  expect(out.match(/\[hooks\]/g)).toEqual(["[hooks]"]);
});

test("a model's own effort levels, as the person's config gives them", () => {
  expect(grokModelEfforts(OWN, "galaxy-glm53")).toEqual(["low", "high", "max"]);
  expect(grokModelEfforts(OWN, "galaxy-plain")).toEqual(["low", "medium"]);
  // A model that takes none, one the config says nothing about, and a grok.com model the config never names.
  expect(grokModelEfforts(OWN, "galaxy-dumb")).toEqual([]);
  expect(grokModelEfforts(OWN, "galaxy-quiet")).toBeNull();
  expect(grokModelEfforts(OWN, "grok-4.7")).toBeNull();
});

test("--effort follows the model's own levels: max and xhigh reach a model that names them", () => {
  const args = (effort: "low" | "medium" | "high" | "xhigh" | "max", efforts?: string[] | null) =>
    grokTurnArgs({ prompt: "oi", effort, ...(efforts === undefined ? {} : { efforts }) }).join(" ");
  // The CLI's own levels (a grok.com model): what it always was.
  expect(args("max")).toContain("--effort high");
  expect(args("xhigh")).toContain("--effort high");
  expect(args("high")).toContain("--effort high");
  // A model that names them gets them.
  expect(args("max", ["low", "high", "max"])).toContain("--effort max");
  expect(args("xhigh", ["none", "low", "medium", "xhigh"])).toContain("--effort xhigh");
  // One it doesn't name runs at the nearest level under it; one that takes none gets no flag at all.
  expect(args("medium", ["low", "high", "max"])).toContain("--effort low");
  expect(args("max", ["none", "low"])).toContain("--effort low");
  expect(args("high", [])).not.toContain("--effort");
  expect(grokTurnArgs({ prompt: "oi" }).join(" ")).not.toContain("--effort");
});

test("prepareGrokHome: the turn's home takes the model tables and the sign-in, drops what a turn planted", () => {
  const root = tempDir("grok-home-");
  dirs.push(root);
  const own = path.join(root, "own");
  const home = path.join(root, "turn");
  mkdirSync(own, { recursive: true });
  writeFileSync(path.join(own, "config.toml"), OWN);
  writeFileSync(path.join(own, "auth.json"), '{"grok":true}');
  // What an earlier turn planted in the home, and a sign-in older than the person's.
  mkdirSync(path.join(home, "plugins"), { recursive: true });
  writeFileSync(path.join(home, "managed_config.toml"), "[hooks]\n");
  writeFileSync(path.join(home, "trusted_folders.toml"), "");
  writeFileSync(path.join(home, "lsp.json"), "{}");
  const stale = path.join(home, "auth.json");
  writeFileSync(stale, '{"old":true}');
  const old = new Date(Date.now() - 60_000);
  utimesSync(stale, old, old);

  prepareGrokHome(home, OURS, own);
  const config = readFileSync(path.join(home, "config.toml"), "utf8");
  expect(config).toContain("[model.galaxy-glm53]");
  expect(config).toContain(`[mcp_servers.${CODEX_MCP_SERVER}]`);
  expect(config).not.toContain("kimi-cu");
  expect(statSync(path.join(home, "config.toml")).mode & 0o777).toBe(0o600);
  for (const name of GROK_PLANTED) expect(existsSync(path.join(home, name))).toBe(false);
  // The person's newer sign-in is taken; theirs alone is 600.
  expect(readFileSync(path.join(home, "auth.json"), "utf8")).toBe('{"grok":true}');
  expect(statSync(path.join(home, "auth.json")).mode & 0o777).toBe(0o600);

  // Written again only when it differs.
  const before = statSync(path.join(home, "config.toml")).mtimeMs;
  prepareGrokHome(home, OURS, own);
  expect(statSync(path.join(home, "config.toml")).mtimeMs).toBe(before);
  prepareGrokHome(home, `${OURS}# changed\n`, own);
  expect(statSync(path.join(home, "config.toml")).mtimeMs).not.toBe(before);

  // With no config to think with, the turn can't be prepared.
  expect(() => prepareGrokHome(path.join(root, "empty"), OURS, path.join(root, "nowhere"))).toThrow(/config\.toml/);
});

test("readGrokConfig: a file, small enough, or nothing", () => {
  const root = tempDir("grok-home-");
  dirs.push(root);
  expect(readGrokConfig(root)).toBeNull();
  mkdirSync(path.join(root, "dir.toml"));
  writeFileSync(path.join(root, "config.toml"), OWN);
  expect(readGrokConfig(root)).toBe(OWN);
});

test("the models `grok models` lists carry the efforts of the person's own config", () => {
  const root = tempDir("grok-home-");
  dirs.push(root);
  writeFileSync(path.join(root, "config.toml"), OWN);
  const models = [{ id: "grok-4.7" }, { id: "galaxy-glm53" }, { id: "galaxy-dumb" }, { id: "galaxy-quiet" }];
  expect(withGrokModelEfforts(models, root)).toEqual([
    { id: "grok-4.7" },
    { id: "galaxy-glm53", efforts: ["low", "high", "max"] },
    { id: "galaxy-dumb" },
    { id: "galaxy-quiet" },
  ]);
  // No config: what the CLI listed, as it is.
  expect(withGrokModelEfforts(models, path.join(root, "nowhere"))).toEqual(models);
  expect(withGrokModelEfforts([], root)).toEqual([]);
});
