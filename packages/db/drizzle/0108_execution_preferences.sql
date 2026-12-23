ALTER TABLE projects ADD COLUMN execution jsonb;
--> statement-breakpoint
ALTER TABLE requirements ADD COLUMN execution jsonb, ADD COLUMN execution_defaults jsonb;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN execution jsonb;
--> statement-breakpoint
ALTER TABLE workflow_outputs ADD COLUMN inline_result jsonb;
