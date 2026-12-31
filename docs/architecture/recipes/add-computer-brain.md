# Computer brain (CLI)
When you change / add: a CLI brain.
Likely starting points: packages/engine/src/brains/types.ts (BrainKind, BRAIN_NAMES); brains/select.ts; apps/server/runner/brain-*.ts.
Paired seams that usually also change:
- apps/server/src/engine.ts brains map; pins packages/providers/src/cli-pins.ts
- protocol packages/adapters/src/machine-protocol.ts; apps/server/runner/handlers.ts
- marks packages/ui/src/brand/marks.ts, apps/mobile/src/ui/ProviderLogo.tsx; i18n packages/i18n/src/en.ts
Minimum verification: bun test packages/engine/test/<file>.test.ts; bun test apps/server/test/runner/<file>.test.ts
