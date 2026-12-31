# Agent tool
When you change / add: an agent tool, scope or approval.
Likely starting points: packages/engine/src/chat-tools.ts; ToolDefinition/ToolSource in packages/engine/src/tools/types.ts.
Paired seams that usually also change:
- packages/engine/src/tools/{scopes,run-policy,directory}.ts
- apps/server/src/engine.ts (createToolGateway); packages/engine/src/index.ts
- packages/engine/src/tools/confidential-lock.ts (new tools refused); tools/gateway.ts lists/approves/audits
Minimum verification: bun test packages/engine/test/<file>.test.ts; bun run typecheck
