# Outbox job
When you change / add: an async outbox job.
Likely starting points: createJobHandlers in packages/engine/src/jobs.ts; enqueue in packages/engine/src/outbox.ts.
Paired seams that usually also change:
- apps/server/src/engine.ts handlers; apps/server/src/workers.ts (pump, lanes, sweeps)
- LONG_JOB_KINDS, APP_JOB_KINDS in packages/engine/src/outbox.ts
- producer in engine, not a request; routes call wakeWorkers; state needs schema + db:generate
Minimum verification: bun test packages/engine/test/<file>.test.ts; drain via drainOutbox; bun test apps/server/test/<file>.test.ts
