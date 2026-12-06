# 0269. The Pi brain: agents think with a person's Pi account through earendil-works' Pi CLI

- Status: Accepted (2026-12-04; built: runner, engine, server, the shared client, the web, the phone app and the desktop app's Tools. The flags, files and events in §2–§4 are as earendil-works/pi's packages/coding-agent/docs (cli.md, json.md, mcp.md, settings.md, configuration.md) list them, read 2026-12-04; the pin's tarball hash is the registry's own, downloaded and hashed 2026-12-04.)
- Date: 2026-12-04
- Extends: ADR 0032 (computer brains), ADR 0041 (accounts per agent), ADR 0053 §3 (permission profiles), ADR 0059 (AI accounts belong to people), ADR 0114 (Cursor's CLI per turn on the runner, whose flow this follows), ADR 0137 §4 (the team's right hand on a plan), ADR 0228 §6 (the runner's own CLI copies)

## Context

earendil-works' Pi coding agent CLI (`pi`, npm `@earendil-works/pi-coding-agent`, pi.dev) is a local coding agent that thinks with whatever sign-in its person gave it: a Pi subscription or a provider's API key. What it does, read off its docs and its `--help`:

- Install: `npm install -g @earendil-works/pi-coding-agent` (Node 22.19+; `pi.dev/install.sh` wraps it), the binary at `dist/bundle/cli.js` with an `#!/usr/bin/env node` shebang. One build for every system.
- Everything under `~/.pi/agent` (`PI_CODING_AGENT_DIR`): its settings in `settings.json`, our MCP servers in `mcp.json`, its sign-in in `auth.json`, and, with `--session-dir` pointed beside it, its sessions. With `HOME` in a folder of its own it reads nothing of the computer user's.
- Sign-in: `pi auth login --no-browser` prints a link (a provider's, or a device-code page's) and reads the code from its terminal; `pi auth check --json` says `{"status":"ready"}` or `not_ready`; `pi auth logout` signs out. A sign-in in one folder leaves another's as it was.
- Models: `pi --list-models --json` prints one JSON object per line (`id`, `label`), the providers the sign-in serves. Signed out it exits 1.
- A turn: `pi [--session <id>] --mode json -nc --tools <list> [--model <id>] [--thinking low|medium|high] --print <prompt>` runs one turn and prints its events as JSONL: a `session` header (the session id, per folder), `message_update`s (text deltas, each with the running usage), `tool_execution_*` (each tool with its call and output), `message_end` (the authoritative reply), `agent_settled`. `-nc` skips `AGENTS.md`/`CLAUDE.md` discovery. No sandbox of its own.

## Decision

1. **A ninth computer brain** (`BrainKind` and `AccountKind` `pi`, `BRAIN_NAMES` "Pi CLI", `BRAIN_PLAN_NAMES` "Pi", plan choice `pi`, after Devin in every picker), the same `brain.turn` as Codex's (`PiBrain`, `PI_CLI`). Runner protocol 101 (`PI_PROTOCOL`): `brain.turn` `kind: "pi"`, `account` `kind: "pi"`, `hello.executors.pi` (its version line, and the models its accounts listed), `access.tools.pi` (absent: follows Codex's). Missing CLI: `pi_missing`; a failed turn `pi_failed`. No live steering. Usage is the plan's (`source: "plan"`, the last `message_update`'s cumulative usage). On every system, Windows included.
2. **One `pi --print` per turn** (`brain-pi.ts`). Our session → Pi's in `brain/pi-sessions.json` (per account, `CodexThreads`): a new session leads its prompt with the engine's context (`cursorPrompt`); a resume runs `--session <id>` in the session's own working directory. A `--session` the CLI doesn't have starts a new one without the context: the turn is stopped at the missing `session` header and started again with it. The reply is the `message_end`'s text, replacing what was streamed.
3. **Always an account** (as Devin's, ADR 0253 §3). Its folder is the CLI's whole `HOME`, with `PI_CODING_AGENT_DIR` at `<home>/.pi/agent` and its sessions beside it (`accountEnv`); every `PI_` variable of the runner's env or the agent's secrets stays out (those names are reserved secret names). Before every turn (`preparePiHome`, `pi-home.ts`): what a turn could plant for a later one is removed (`AGENTS.md`, `CLAUDE.md`, extensions, skills, prompts, themes, `models.json`), the settings are ours (no analytics, no skill commands, no packages, our tools the default), and `mcp.json` holds our server alone — the run and its token read from the env the process inherits. The sign-in (`auth.json`) is the account's: it stays.
4. **Accounts** (ADR 0041, 0059): `pi auth login --no-browser` in a terminal of its own (`spawnInTerminal`), its link opened in the person's browser and the code pasted back, sealed to the computer's key. Its look is `pi auth check --json`: `ready` when signed in. Its models: `pi --list-models --json` in its folder, kept per account (`pi-models.json`, `AccountManager.listedModels`), as Grok's and Gemini's are. `pi auth logout` before the folder goes. Where each agent is its own OS user a Pi sign-in is one per agent (`sharesSignIns` false), as Cursor's.
5. **Tools** (ADR 0053 §3): a `work` turn runs the CLI's own tools on (`--tools read,bash,edit,write,grep,find,ls`), a `plan` turn's read-only (`read,grep,find,ls`), as flags at each run. Our server's calls are not repeated as `tool_call`s (the engine ran them); the CLI's own are, with their output. A model at one level is `--thinking` (low, medium, high; the CLI clamps it to the model's).
6. **The team's right hand** (ADR 0137 §4) on a Pi account: an empty folder of its own, none of the agent's secrets, read-only tools, and any tool call that isn't our server's kills the turn (`piChatBreach`): `tools_not_locked`.
7. **Errors**: the plan's quota in the CLI's words is `plan_limit` with the reset its words give, "not authenticated" `not_logged_in`, anything else `pi_failed`. A turn that never settles, or exits nonzero, says so with its stderr.
8. **Install**: one more pinned CLI (ADR 0228 §6): `CLI_PINS.pi` is the version and the npm registry's tarball for it — one build for every system (`dist/bundle/cli.js`, unpacked from `package/`), its hash the tarball's own sha256 (the registry's `shasum` is sha1, which we don't check; hashed when pinned, as Cursor's and Grok's builds are). The runner's Node 22 serves the shebang. A runner fetches it where no copy at that version or newer is there, before a Pi sign-in or turn. Self-hosters may still `npm install -g` (SELF_HOSTING.md); the apps show that line where the CLI is missing.

## Not done

- The plan's usage: the CLI has no usage command, so Configurações › Uso shows the tokens only.
- A provider's API key as a workspace key (the CLI's key is its sign-in's; a key account of its own would follow OpenCode's `zen`).
- Sessions resumed on another computer (the CLI keeps them per folder; the runner's map is its own).
- The CLI's own telemetry: no setting it checks turns it off.

## Consequences

- A Pi account thinks for its owner's agents on any computer whose runner is 99 or newer with the Pi CLI installed, at the effort each agent has, and for Lodi locked to our server's tools.
- Everything Pi-specific is behind runner protocol 101 and `kind: "pi"`: older runners and servers never see it.
- A run at a Pi plan's limit waits for it, as every plan's but Claude's and ChatGPT's does.

## Addendum (2026-12-06): the computer's own Pi, no sign-in

A person's own `~/.pi/agent` is often a working Pi already: third-party providers in `models.json` (an API key
inline, a local server) and `auth.json` keys, which their terminal `pi` uses without any `pi auth login`. Pi is
therefore no longer account-only (`ACCOUNT_ONLY_BRAINS` loses `pi`): with no account, a turn copies the computer
user's agent dir into `<runner home>/brain/pi-own/<agentId>` before every turn — `models.json`, its
`defaultModel`/`defaultProvider` in our settings, and `auth.json` where the agent has none — then writes our
`settings.json` and `mcp.json` there and runs the turn with that folder as its `HOME`. The person's providers and
our tools, none of their extensions, skills or context files.

`hello.executors.pi.loggedIn` says the computer's own `pi --list-models` listed any model (its providers or keys);
the apps offer it as "this computer's Pi" (`own.pi`), with the models that list names. Accounts (§3–§4) stay for
people who sign in to a provider through the app.
