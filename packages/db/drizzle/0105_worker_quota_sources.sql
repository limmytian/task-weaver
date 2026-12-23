CREATE TABLE "worker_quota_sources" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "actor_id" text NOT NULL,
  "source" text NOT NULL,
  "state" text NOT NULL DEFAULT 'unknown',
  "observed_at" timestamptz,
  "retry_at" timestamptz,
  "refresh_at" timestamptz,
  "probe" uuid,
  "probe_until" timestamptz,
  "worker_id" uuid,
  "windows" jsonb NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT "worker_quota_scope" UNIQUE ("project_id", "actor_id", "source")
);
