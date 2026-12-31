# User-facing copy (i18n)
When you change / add: a visible string, error, label, placeholder or aria-label.
Likely starting points: packages/i18n/src/{en,pt-BR}.ts; locales packages/i18n/src/locales/.
Paired seams that usually also change:
- phone apps/mobile/src/i18n/keys.{en,pt-BR}.ts; desktop apps/desktop/src/i18n/keys.{en,pt-BR}.ts
- t()/errorText(t, error), no literal text or error.message; apps/web/src/i18n
- style packages/i18n/test/{plain-marks,no-ellipsis-labels}.test.ts; parity packages/i18n/test/locales.test.ts
Minimum verification: bun run i18n:missing <code>; bun run typecheck
