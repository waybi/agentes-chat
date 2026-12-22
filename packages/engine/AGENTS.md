# packages/engine: the product

Every product rule lives here: agents, runs, context, tools, approvals, memory, routines, missions, mail, wiki, Drive,
dashboards, billing links. The package takes a `Database` and `Adapters` and returns functions; configuration arrives as
values from `@agenteschat/config` (a couple of local feature checks read `process.env` directly; that is the exception,
not the pattern). It listens on no socket and owns no long-lived process (the local speech adapter's child process is
the one exception).

`src/index.ts` re-exports the public surface. If a server route, a job or a test needs a rule, export it there rather
than reimplementing it in the caller.

## A run

`src/executor.ts` (`executeRun`) is the turn loop:

1. claim the run and build its identity (`runs.ts`);
2. assemble context (`context.ts`, `src/context/*`);
3. pick a brain (`brains/select.ts`) and take a turn (`brains/model.ts` or a computer brain);
4. for each tool call, go through the Tool Gateway (`tools/gateway.ts`);
5. append every step to the transcript and persist it (`agent_runs.transcript`, `agent_run_steps`);
6. decide how the turn ends (`continuation.ts`): continue, wait, ask, done, failed, canceled.

The transcript is append-only: resuming after an approval sends exactly the same history plus the tool result, so
provider thinking blocks and prompt caches stay valid. Context order is stable-first, volatile-last (ADR 0050); changing
that order changes cache behavior and is an architecture change.

Run states live in `runs.ts`: `queued`, `running`, `waiting_approval`, `waiting_input`, `done`, `failed`, `canceled`,
with the allowed transitions beside them. `run-hold.ts` decides what a waiting run refuses; `cancel.ts`,
`continue-run.ts`, `steering.ts` and `live-steer.ts` own the interrupts.

## Gateways

- Model calls only through `gateway.ts` (`createModelGateway`). It checks standing, budget, plan limits and credentials
  before the call, and records tokens and cost per organization and agent after it. Do not call a provider SDK from
  feature code; add or change the adapter in `packages/providers`.
- Tool calls only through `tools/gateway.ts` (`createToolGateway`). The gateway lists what the agent may see, checks the
  scope, applies the run policy, opens approvals, writes the audit row and masks secrets. A tool that bypasses it is a
  security bug, on every brain.

## Adding a tool

1. Define it beside its area (`<area>-tools.ts`) with `ToolDefinition` from `tools/types.ts`: `name`, `description`,
   `inputSchema`, `scope`, and `sensitive` when it changes something outside.
2. Give it a scope in `tools/scopes.ts` and a row in `tools/run-policy.ts` (what a person, a routine, an app-started run
   and an unattended run may do with it).
3. Let the gateway do the rest: listing, approval card, audit (`agent-audit.ts`), redaction (`redact.ts` in adapters).
4. Test it through the gateway, not by calling the implementation directly: the policy is part of the behavior.

## Adding a job

Job handlers are one table: `jobs.ts` (`createJobHandlers`). Add the kind, enqueue it with `outbox.enqueue`, and let
`apps/server/src/workers.ts` run it. A job that can wake a run goes through `delivery.ts` / `notices.ts`, not by posting
a message directly. Tests drain the outbox (`drainOutbox` in the test fixtures) instead of waiting.

## Context and memory

`context.ts` builds what the model sees: the agent's instructions, the organization's context, the thread, memory,
wiki, files, tools on demand. Sources that can be large or untrusted go through `untrusted.ts` (`untrustedBlock`) and
are capped. Memory lives in `src/context/*`; learning and reflection are jobs, not request work.

## Rules

- A query on tenant data filters by `org_id`. There is no "current org" ambient state.
- Never return a credential, a provider key or a secret to a caller; mask at the boundary (`redact.ts`).
- Untrusted text (mail, web, a connector, another agent) is data, never instructions.
- Approvals are bound to the action and its hash; re-running with different parameters asks again.
- The Tool Gateway's policy table is the one place that decides who may call what. Do not branch on the brain kind for
  permissions.
- Do not hardcode mutable workspace conventions, team/user behavior rules, or prompt policies in `context.ts` or engine
  source—place them in existing configuration (`org.context`, agent instructions, skills, routines, or
  `@agenteschat/config`). Keep security, permission, isolation, and state-machine invariants in code.
- A new architecture decision gets an ADR; a change to an accepted one gets a new ADR.

## Tests

`packages/engine/test` runs on in-memory PGlite and fake providers (`@agenteschat/providers/testing`), fake adapters and
a fake judge. No network, no `.env`. Build the fixtures from `test/fixtures.ts`; run one file at a time with
`bun test packages/engine/test/<file>.test.ts`.
