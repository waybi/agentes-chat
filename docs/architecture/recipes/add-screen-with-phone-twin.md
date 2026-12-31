# Screen or kit part
When you change / add: a screen, dialog or kit component.
Likely starting points: apps/web/src/pages/<Screen>.tsx, route apps/web/src/routes/; kit packages/ui/src.
Paired seams that usually also change:
- phone twin apps/mobile/src/features/<area>/ using apps/mobile/src/ui
- hook packages/client/src/api/<area>.ts; words packages/i18n/src/{en,pt-BR}.ts + apps/mobile/src/i18n/keys.{en,pt-BR}.ts
- story apps/web/stories/<area>/<Screen>.stories.tsx; desktop apps/desktop/src
Minimum verification: bun test apps/web/test/<file>; bun test ./apps/mobile/test/features/<file>; bun run check:catalog
