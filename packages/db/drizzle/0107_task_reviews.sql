ALTER TABLE tasks ADD COLUMN review jsonb;
--> statement-breakpoint
CREATE TABLE task_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  round integer NOT NULL,
  actor_id uuid NOT NULL,
  actor_type actor_type NOT NULL,
  attempt_id uuid REFERENCES worker_attempts(id),
  config jsonb NOT NULL,
  inputs jsonb NOT NULL,
  task_version integer NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accept','changes_requested')),
  feedback text NOT NULL,
  checks jsonb NOT NULL,
  targets uuid[] NOT NULL,
  escalated boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(task_id, round),
  UNIQUE(task_id, task_version)
);
--> statement-breakpoint
CREATE INDEX idx_review_output ON workflow_outputs(task_id, created_at DESC, id DESC);
