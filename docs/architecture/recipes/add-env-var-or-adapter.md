# Env var or adapter
When you change / add: a config variable or service adapter.
Likely starting points: packages/config/src/schema.ts (envVars, configSchema); packages/adapters/src/<name>.ts, exported in packages/adapters/src/index.ts.
Paired seams that usually also change:
- bun run docs:env (.env.example); test packages/config/src/index.test.ts
- packages/modules/src/index.ts (AdapterOverrides); wiring apps/server/src/{start,engine}.ts
- fake packages/adapters/src/*-fake.ts + apps/server/test/harness.ts; no process.env in engine
Minimum verification: bun run docs:env; bun run typecheck
