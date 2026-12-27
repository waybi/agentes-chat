ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "context_mode" text DEFAULT 'full' NOT NULL;
