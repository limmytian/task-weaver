CREATE TABLE day_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  paused boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1,
  task_ids uuid[] NOT NULL,
  requirements jsonb NOT NULL,
  snapshots jsonb NOT NULL,
  retries integer NOT NULL,
  repairs integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX day_plans_project ON day_plans(project_id, created_at);
--> statement-breakpoint
ALTER TABLE requirements ADD COLUMN day_plan_id uuid REFERENCES day_plans(id);
--> statement-breakpoint
ALTER TABLE thin_workers ADD COLUMN capabilities jsonb;
--> statement-breakpoint
ALTER TABLE worker_attempts ADD COLUMN day_plan_id uuid REFERENCES day_plans(id), ADD COLUMN reconnects integer NOT NULL DEFAULT 0;
