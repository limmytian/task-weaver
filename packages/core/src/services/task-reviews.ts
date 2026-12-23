import { createHash } from "node:crypto";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { dayPlans, activityLog, projects, requirements, tasks, taskComments, taskReviews,
  taskStatusLog, type Database, type ReviewInput } from "@task-weaver/db";
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, reviewDecisionSchema,
  type VerifiedRequestContext } from "@task-weaver/contracts";
import { canAccessResource, requireResource, resourceAuthority } from "./resource-authorization";
import { lockIdentityLifecycle } from "./auth-security";
import { guardProgress } from "./progress";
import { emitDurable } from "./durable-events";
import { validateReview } from "./review-plan";

type Task = typeof tasks.$inferSelect;
type Authority = Awaited<ReturnType<typeof resourceAuthority>>;

// The same correlated expression is used at queue selection and at decision time.
// A new output, file replacement, delivery or progress correction changes the input.
function snapshot(id: SQL) {
  return sql`(SELECT coalesce(jsonb_agg(jsonb_build_object(
    'taskId', b.id, 'version', b.version, 'status', b.status, 'outputId', o.id,
    'documentId', doc.id, 'fileId', o.attachment_file_version_id, 'currentFileId', doc.current_file_version_id,
    'availability', o.availability, 'commit', o.head_commit,
    'deliveries', (SELECT jsonb_agg(g.proposed_head ORDER BY g.repository_id) FROM thin_git_deliveries g
      WHERE g.attempt_id = o.worker_attempt_id AND g.state = 'confirmed')
    ) ORDER BY b.id), '[]'::jsonb)
    FROM task_dependencies d JOIN tasks b ON b.id = d.depends_on_task_id
    LEFT JOIN LATERAL (SELECT * FROM workflow_outputs w WHERE w.task_id = b.id
      ORDER BY w.created_at DESC, w.id DESC LIMIT 1) o ON true
    LEFT JOIN documents doc ON o.type = 'attachment' AND doc.id = o.reference_id
    WHERE d.task_id = ${id} AND d.type = 'blocks')`;
}

// Walk through ordinary tasks as well: correcting an intermediate status cannot
// bypass a decision. UNION terminates even on a malformed historical graph.
export function reviewsSatisfied(id: SQL) {
  return sql`NOT EXISTS (WITH RECURSIVE upstream(id) AS (
    SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ${id} AND type = 'blocks'
    UNION SELECT d.depends_on_task_id FROM task_dependencies d JOIN upstream u ON d.task_id = u.id WHERE d.type = 'blocks'
  ) SELECT 1 FROM upstream u JOIN tasks n ON n.id = u.id
    WHERE (n.review IS NULL AND 'worker:acceptance' = ANY(n.tags) AND
      (n.status <> 'done' OR NOT EXISTS (
        SELECT 1 FROM worker_attempts a JOIN requirements r ON r.id = n.requirement_id
        WHERE a.task_id = n.id AND a.plan_revision = r.plan_revision AND a.status = 'completed'
          AND a.result->>'outcome' = 'done' AND a.result->>'acceptanceDecision' = 'accept')))
    OR n.review IS NOT NULL AND (n.status <> 'done' OR NOT EXISTS (
      SELECT 1 FROM task_reviews v WHERE v.task_id = n.id AND v.task_version = n.version
        AND v.decision = 'accept' AND v.config = n.review AND v.inputs = ${snapshot(sql`n.id`)})))`;
}

// Only requirement-wide operations inspect all configured gates. A normal
// task or version-integration task checks its own ancestors instead.
export async function requirementReviews(db: Database, requirementId: string) {
  return db.select({ taskId: tasks.id, config: taskReviews.config, inputs: taskReviews.inputs,
    current: sql<boolean>`(${tasks.status} = 'done' AND ${taskReviews.decision} = 'accept'
      AND ${taskReviews.config} = ${tasks.review} AND ${taskReviews.inputs} = ${snapshot(sql`"tasks"."id"`)}) IS TRUE`,
  }).from(tasks).leftJoin(taskReviews, and(eq(tasks.id, taskReviews.taskId), eq(tasks.version, taskReviews.taskVersion)))
    .where(and(eq(tasks.requirementId, requirementId), sql`${tasks.review} IS NOT NULL`));
}

export async function requireCurrentReviews(db: Database, requirementId: string) {
  const rows = await requirementReviews(db, requirementId);
  if (rows.some(row => !row.current)) throw new ValidationError("Complete pending or stale review nodes before delivery");
  return rows;
}

export async function assertReviews(db: Database, id: string) {
  const [row] = await db.execute(sql`SELECT ${reviewsSatisfied(sql`${id}::uuid`)} AS ready`);
  if (!row?.ready) throw new ConflictError("An upstream review is pending or its inputs changed", 0);
}

export async function reviewState(db: Database, task: Task, authority: Authority) {
  const [row] = await db.execute(sql`SELECT ${snapshot(sql`${task.id}::uuid`)} AS inputs,
    ${reviewsSatisfied(sql`${task.id}::uuid`)} AS upstream`);
  const inputs = row!.inputs as ReviewInput[];
  for (const item of inputs) {
    await requireResource(db, authority, "task", item.taskId);
    if (item.documentId) await requireResource(db, authority, "document", item.documentId);
  }
  const history = await db.select().from(taskReviews).where(eq(taskReviews.taskId, task.id)).orderBy(desc(taskReviews.round));
  const last = history[0];
  const fingerprint = createHash("sha256").update(JSON.stringify([task.id, task.version, task.review, inputs])).digest("hex");
  const accepted = task.status === "done" && last?.decision === "accept" && last.taskVersion === task.version &&
    JSON.stringify(last.inputs) === JSON.stringify(inputs) && !!row!.upstream;
  const ready = !!row!.upstream && inputs.length > 0 && inputs.every(item => item.status === "done" &&
    (!item.outputId || item.availability === "available") && (!item.fileId || item.currentFileId === item.fileId) &&
    !(last?.targets.includes(item.taskId) && last.inputs.some(old => old.taskId === item.taskId && old.outputId && old.outputId === item.outputId)));
  const state = accepted ? "accepted" : task.status === "cancelled" ? "cancelled" :
    last?.escalated && last.taskVersion === task.version ? "escalated" :
    task.status === "in_progress" ? "reviewing" : task.status === "in_review" ? "execution_attention" :
    last?.decision === "changes_requested" && !ready ? "changes_requested" :
    last?.decision === "accept" && task.status === "done" ? "stale" : ready ? "pending" : "waiting";
  const canDecide = authority.actor.type === "human" && task.review?.kind === "human" &&
    authority.actor.id === task.review.reviewerId && canAccessResource(authority, { projectId: task.projectId }, "resource.write");
  return { inputs, history, fingerprint, state, ready, canDecide, version: task.version, config: task.review };
}

export async function recordReview(db: Database, task: Task, authority: Authority, raw: unknown, attemptId?: string) {
  const config = task.review;
  const actor = authority.actor;
  if (!config || !task.projectId || !task.requirementId || actor.id !== config.reviewerId ||
      actor.type !== config.kind || (actor.type === "agent") !== !!attemptId) throw new AuthorizationError();
  const input = reviewDecisionSchema.parse(raw);
  const view = await reviewState(db, task, authority);
  if (!attemptId && !view.canDecide) throw new AuthorizationError();
  if (!view.ready || task.status === "cancelled" || view.state === "accepted" || view.state === "escalated" ||
    task.version !== input.expectedVersion || input.fingerprint !== view.fingerprint)
    throw new ConflictError("Refresh the review and inspect the current inputs before deciding", task.version);
  await validateReview(db, task.projectId, config, view.inputs.map(i => i.taskId), task.tags);
  const accept = input.decision === "accept";
  if (input.checks.length !== config.criteria.length || accept !== input.checks.every(Boolean) ||
    (accept && input.targets.length) || new Set(input.targets).size !== input.targets.length ||
    input.targets.some(id => !config.reworkTaskIds.includes(id)))
    throw new ValidationError("Report every check and select only configured rework targets for failed checks");
  const rejected = view.history.filter(r => r.decision === "changes_requested");
  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
  const parent = await db.query.requirements.findFirst({ where: eq(requirements.id, task.requirementId) });
  const plan = parent?.dayPlanId ? await db.query.dayPlans.findFirst({ where: eq(dayPlans.id, parent.dayPlanId) }) : null;
  const limit = Math.min(plan?.repairs ?? config.maxRounds, config.maxRounds);
  const escalated = !accept && (!input.targets.length || (actor.type === "agent" &&
    (rejected.length >= limit || (plan && input.targets.some(id => !plan.taskIds.includes(id))) || rejected.some(r => normalize(r.feedback) === normalize(input.feedback)))));
  const round = (view.history[0]?.round ?? 0) + 1;
  const [decision] = await db.insert(taskReviews).values({
    taskId: task.id, round, actorId: actor.id, actorType: actor.type, config, inputs: view.inputs,
    taskVersion: task.version + 1, decision: input.decision, feedback: input.feedback, checks: input.checks,
    targets: input.targets, escalated, attemptId,
  }).returning();
  const change = async (id: string, fromStatus: Task["status"], status: Task["status"]) => {
    const [updated] = await db.update(tasks).set({ status, version: sql`${tasks.version} + 1`,
      updatedAt: new Date(), completedAt: status === "done" ? new Date() : null }).where(eq(tasks.id, id)).returning();
    await db.insert(taskStatusLog).values({ taskId: id, fromStatus, toStatus: status, changedBy: actor.id,
      changedByType: actor.type, reason: input.feedback });
    await emitDurable(db, { type: "task_updated", projectId: task.projectId, taskId: id });
    return updated!;
  };
  if (!escalated) for (const id of input.targets) {
    await requireResource(db, authority, "task", id, "resource.write");
    await guardProgress(db, { taskId: id }, actor, "todo");
    const [target] = await db.select().from(tasks).where(eq(tasks.id, id)).for("update");
    if (target?.requirementId !== task.requirementId || target.status !== "done" ||
        target.tags?.some(tag => ["worker:integration", "worker:coordinator"].includes(tag)))
      throw new ValidationError("Rework requires a completed, local, non-protected input");
    await change(id, "done", "todo");
    await db.insert(taskComments).values({ taskId: id, authorId: actor.id, authorType: actor.type,
      content: `Review ${task.id}, round ${round}\n${input.feedback}\nRecheck: ${config.criteria.filter((_, i) => !input.checks[i]).join("; ")}\nEvidence: ${attemptId ?? decision!.id}` });
  }
  await db.insert(activityLog).values({ entityType: "task", entityId: task.id, action: "review_decided",
    actorId: actor.id, actorType: actor.type, metadata: { round, decision: input.decision, escalated, targets: input.targets } });
  return change(task.id, task.status, accept ? "done" : escalated ? "in_review" : "todo");
}

export function taskReview(db: Database, context: VerifiedRequestContext, id: string, raw?: unknown) {
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Database;
    await lockIdentityLifecycle(tx);
    const authority = await resourceAuthority(tx, context);
    if (authority.bounds) throw new AuthorizationError();
    await requireResource(tx, authority, "task", id, raw === undefined ? "resource.read" : "resource.write");
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, id)).for("update");
    if (!task?.review || !task.requirementId || !task.projectId) throw new NotFoundError("Review not found");
    if (raw !== undefined) {
      const [active] = await tx.select({ id: projects.id }).from(projects).innerJoin(requirements, eq(requirements.projectId, projects.id))
        .where(and(eq(projects.id, task.projectId), eq(projects.status, "active"), eq(requirements.id, task.requirementId),
          sql`${requirements.status} in ('approved','in_progress')`));
      if (!active) throw new ConflictError("Activate the project and approve the requirement before deciding", task.version);
      await guardProgress(tx, { taskId: id }, authority.actor, "done");
      const updated = await recordReview(tx, task, authority, raw);
      return reviewState(tx, updated, authority);
    }
    return reviewState(tx, task, authority);
  });
}
