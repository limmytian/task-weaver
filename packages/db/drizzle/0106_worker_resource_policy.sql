ALTER TABLE "worker_quota_sources"
  ADD COLUMN "kind" text NOT NULL DEFAULT 'native',
  ADD COLUMN "alias" text,
  ADD COLUMN "model" text,
  ADD COLUMN "paused" boolean NOT NULL DEFAULT false,
  ADD COLUMN "reserves" jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN "history" jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN "checked_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "thin_workers"
  ADD COLUMN "quota_id" uuid REFERENCES "worker_quota_sources"("id") ON DELETE SET NULL,
  ADD COLUMN "model" text,
  ADD COLUMN "can_execute" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE INDEX "thin_worker_quota" ON "thin_workers" ("quota_id");
