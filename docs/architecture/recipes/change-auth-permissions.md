# Auth, roles or permissions
When you change / add: session, permission key/area or role hierarchy.
Likely starting points: apps/server/src/auth.ts; packages/engine/src/{organizations,permissions,roles}.ts.
Paired seams that usually also change:
- agent rights packages/engine/src/audience.ts (keysReach, managesAgent)
- routes apps/server/src/routes/app/{roles,management}.ts; org_id; packages/engine/src/standing.ts
- client packages/client/src/lib/{permissions,roles,audience}.ts; web apps/web/src/components/roles/RolesSection.tsx; phone apps/mobile/src/features/roles/
Minimum verification: bun test apps/server/test/<file>.test.ts; bun test packages/engine/test/<file>.test.ts
