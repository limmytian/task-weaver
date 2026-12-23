import { and, eq, isNull, sql } from "drizzle-orm";
import { authActors, projectMemberships, taskDependencies, tasks, type Database, type ReviewConfig } from "@task-weaver/db";
import { grantsAreCovered, loadPrincipalGrants } from "./auth-principals";
import { ValidationError } from "@task-weaver/contracts";

export async function validateReview(db: Database, projectId: string, config: ReviewConfig, blockers: string[], tags?: string[] | null) {
  if (!blockers.length || blockers.length > 100 || new Set(blockers).size !== blockers.length ||
    config.reworkTaskIds.some(id => !blockers.includes(id)) || new Set(config.reworkTaskIds).size !== config.reworkTaskIds.length)
    throw new ValidationError("Use 1–100 distinct blocking inputs and choose rework targets from those inputs");
  if (tags?.some(tag => ["worker:integration", "worker:coordinator"].includes(tag)))
    throw new ValidationError("A coordinator or integration task cannot also review work");
  const [member] = await db.select({ id: authActors.id }).from(authActors)
    .innerJoin(projectMemberships, eq(projectMemberships.actorId, authActors.id))
    .where(and(eq(projectMemberships.projectId, projectId), isNull(projectMemberships.removedAt),
      eq(authActors.id, config.reviewerId), eq(authActors.type, config.kind), eq(authActors.status, "active")));
  if (!member) throw new ValidationError("Select an active project reviewer of the configured type");
  const grants = await loadPrincipalGrants(db, member.id);
  if (!grantsAreCovered([{ scope: "project", projectId, permissions: config.kind === "agent"
    ? ["resource.read", "resource.write", "execution.run"] : ["resource.read", "resource.write"] }], grants))
    throw new ValidationError("Select a reviewer with project write access and execution access for AI");
}

export async function reviewFields(db: Database, task: typeof tasks.$inferSelect, review: ReviewConfig, tags = task.tags) {
  if (!task.projectId || !task.requirementId || task.status !== "todo")
    throw new ValidationError("Configure a pending project task before execution");
  const inputs = await db.select({ id: tasks.id, requirementId: tasks.requirementId }).from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.type, "blocks")));
  if (inputs.some(row => row.requirementId !== task.requirementId))
    throw new ValidationError("Review inputs must belong to the same requirement");
  await validateReview(db, task.projectId, review, inputs.map(row => row.id), tags);
  return reviewerFields(review, tags);
}

export function reviewerFields(review: ReviewConfig, tags?: string[] | null) {
  const other = (tags ?? []).filter(tag => tag !== "worker:acceptance");
  return { review, assignee: review.reviewerId, assigneeType: review.kind,
    tags: review.kind === "agent" ? [...other, "worker:acceptance"] : other };
}

// Live edits must enforce the same DAG invariant as plan imports.
export async function assertAcyclicEdge(db: Database, taskId: string, blocker: string) {
  const [cycle] = await db.execute(sql`WITH RECURSIVE ancestors(id) AS (
    SELECT ${blocker}::uuid UNION SELECT d.depends_on_task_id FROM ${taskDependencies} d
    JOIN ancestors a ON d.task_id = a.id WHERE d.type = 'blocks'
  ) SELECT 1 FROM ancestors WHERE id = ${taskId}`);
  if (cycle) throw new ValidationError("Blocking dependency would create a cycle");
}
