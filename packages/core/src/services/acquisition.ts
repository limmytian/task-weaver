import { and, eq, inArray, sql } from "drizzle-orm";
import { repositories, type Database, type thinWorkers, type tasks } from "@task-weaver/db";
import { repositoryPredicate } from "./repository-authorization";
import type { ResourceAuthority } from "./resource-authorization";
import type { resolveExecution } from "@task-weaver/contracts";
import { reviewsSatisfied } from "./task-reviews";

// Status and timestamps change during normal work. Changes to the instructions,
// routing or prerequisite graph require a new confirmation for this task.
export const scopeSignature = sql`encode(sha256(convert_to(jsonb_build_array(
  t.title, t.description, t.execution, t.assignee, t.assignee_type, t.tags, t.review,
  t.requested_model, t.requested_provider, r.id, r.title, r.description, r.execution,
  r.execution_defaults, r.workflow_revision,
  (SELECT jsonb_agg(d.depends_on_requirement_id ORDER BY d.depends_on_requirement_id)
    FROM requirement_dependencies d WHERE d.requirement_id = r.id AND d.type = 'blocks'),
  (SELECT jsonb_agg(d.depends_on_task_id ORDER BY d.depends_on_task_id)
    FROM task_dependencies d WHERE d.task_id = t.id AND d.type = 'blocks')
)::text || coalesce((SELECT jsonb_agg(jsonb_build_array(l.repository_id, l.working_branch, l.base_branch) ORDER BY l.repository_id)
    FROM requirement_repositories l WHERE l.requirement_id = r.id
    AND NOT (l.repository_id::text IS NOT DISTINCT FROM r.execution_defaults->>'repositoryId'
      AND l.working_branch IS NOT DISTINCT FROM r.execution_defaults->>'branch'
      AND l.base_branch IS NOT DISTINCT FROM l.working_branch))::text, ''), 'UTF8')), 'hex')`;

// Review of inline-only inputs has no checkout, even if other tasks use Git.
export async function inlineOnlyReview(db: Database, taskId: string) {
  const [row] = await db.execute(sql`SELECT bool_and(coalesce(o.availability = 'available' AND
    o.inline_result IS NOT NULL AND o.attachment_file_version_id IS NULL, false)) AS inline
    FROM task_dependencies d LEFT JOIN LATERAL (SELECT * FROM workflow_outputs w
      WHERE w.task_id = d.depends_on_task_id ORDER BY w.created_at DESC, w.id DESC LIMIT 1) o ON true
    WHERE d.task_id = ${taskId} AND d.type = 'blocks'`);
  return row?.inline === true;
}

export async function capabilityIssue(
  db: Database,
  authority: ResourceAuthority,
  worker: typeof thinWorkers.$inferSelect,
  task: typeof tasks.$inferSelect,
  execution: ReturnType<typeof resolveExecution>,
  links: { repositoryId: string }[],
) {
  const caps = worker.capabilities;
  if (!caps) return "Worker capabilities unknown";
  if (caps.requirementId && caps.requirementId !== task.requirementId) return "Outside worker scope";
  if (execution.mode !== "direct" && !caps.files) return "File workspace unavailable";
  if (execution.mode !== "git") return;
  if (!caps.git) return "Git unavailable";
  if (execution.submission === "push" && !caps.signoff) return "Configure Git signoff";
  const ids = execution.repositoryId ? [execution.repositoryId] : links.map((item) => item.repositoryId);
  const visible = ids.length
    ? await db
        .select()
        .from(repositories)
        .where(and(inArray(repositories.id, ids), repositoryPredicate(authority), eq(repositories.status, "active")))
    : [];
  if (!ids.length || visible.length !== ids.length) return "Check repository access";
  for (const repo of visible) {
    const policy = repo.authPolicy;
    const transport = policy.preferredTransport ?? (repo.sshCloneUrl ? "ssh" : "https");
    if (!(transport === "ssh" ? repo.sshCloneUrl : repo.httpsCloneUrl) || policy.credentialProfileRef)
      return "Check repository endpoint and credential profile";
    if (
      (policy.allowedTransports && !policy.allowedTransports.includes(transport)) ||
      (policy.allowedOperations &&
        (!policy.allowedOperations.includes("read") ||
          (execution.submission === "push" && !policy.allowedOperations.includes("push"))))
    )
      return "Check repository delivery policy";
  }
}

export function acquisitionChecks(actorId: string, model?: string, continuing = false, preview = false) {
  const fresh = [
    [
      sql`NOT EXISTS (SELECT 1 FROM worker_attempts wa WHERE wa.task_id = t.id AND wa.status IN ('running', 'attention'))`,
      "Task already has an active or unresolved worker attempt",
    ],
    [sql`t.status = 'todo'`, "Task must be in To Do to acquire"],
  ] as const;
  return [
    ...(continuing ? [] : fresh),
    ...(preview
      ? []
      : [
          [
            sql`(r.day_plan_id IS NULL OR EXISTS (SELECT 1 FROM day_plans p WHERE p.id = r.day_plan_id AND p.project_id = t.project_id AND NOT p.paused AND t.id = ANY(p.task_ids) AND p.snapshots->(t.id::text)->>'signature' = ${scopeSignature} AND (p.requirements->>r.id::text)::int = r.plan_revision))`,
            "Outside the confirmed plan or paused",
          ] as const,
        ]),
    ...(preview
      ? []
      : [[sql`r.status IN ('approved', 'in_progress')`, "Requirement must be approved or in progress"] as const]),
    [reviewsSatisfied(sql`t.id`), "Upstream acceptance is missing or stale"],
    [
      sql`(t.review IS NULL OR (t.review->>'kind' = 'agent' AND t.review->>'reviewerId' = ${actorId}
      AND 'worker:acceptance' = ANY(t.tags)))`,
      "Only the configured reviewer can execute this task",
    ],
    [
      sql`(t.assignee IS NULL OR (t.assignee_type = 'agent' AND t.assignee = ${actorId}))`,
      "Task is assigned to another actor",
    ],
    [
      sql`NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id = d.depends_on_task_id WHERE d.task_id = t.id AND d.type = 'blocks' AND b.status <> 'done')`,
      "Task has unfinished blocking dependencies",
    ],
    [
      sql`NOT EXISTS (SELECT 1 FROM requirement_dependencies d JOIN requirements b ON b.id = d.depends_on_requirement_id WHERE d.requirement_id = r.id AND d.type = 'blocks' AND b.status NOT IN ('done', 'cancelled'))`,
      "Requirement has unfinished blocking dependencies",
    ],
    [
      sql`NOT EXISTS (SELECT 1 FROM execution_controls ec WHERE ec.id = (SELECT latest.id FROM execution_controls latest WHERE latest.requirement_id = r.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1) AND ec.phase <> 'resumed')`,
      "Requirement execution requires review or recovery",
    ],
    [sql`(t.requested_provider IS NULL OR t.requested_provider = 'codex')`, "Task requires a different executor"],
    [sql`(t.requested_model IS NULL OR t.requested_model = ${model ?? null})`, "Task requires a matching model"],
    [
      sql`NOT EXISTS (SELECT 1 FROM unnest(COALESCE(t.tags, ARRAY[]::text[])) tag WHERE tag LIKE 'capability:%' OR tag LIKE 'capability-any:%')`,
      "Task requires capabilities this worker cannot provide",
    ],
    [
      sql`(NOT EXISTS (SELECT 1 FROM unnest(COALESCE(t.tags, ARRAY[]::text[])) tag WHERE tag LIKE 'executor:%' OR tag LIKE 'tool:%') OR 'executor:codex' = ANY(COALESCE(t.tags, ARRAY[]::text[])) OR 'tool:codex' = ANY(COALESCE(t.tags, ARRAY[]::text[])))`,
      "Task requires different executor or tool tags",
    ],
    [
      sql`NOT EXISTS (SELECT 1 FROM requirement_claims rc WHERE rc.requirement_id = r.id)`,
      "Requirement has a legacy claim that requires inspection",
    ],
    [
      sql`NOT EXISTS (SELECT 1 FROM task_claims tc WHERE tc.task_id = t.id)`,
      "Task has a legacy claim that requires inspection",
    ],
    [
      sql`NOT EXISTS (SELECT 1 FROM ti_agent_runs tr WHERE tr.task_id = t.id AND tr.status IN ('queued', 'running', 'in_review'))`,
      "Task has queued or unresolved Ti execution",
    ],
  ] as const;
}
