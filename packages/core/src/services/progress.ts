import { and, eq, inArray, sql } from "drizzle-orm";
import { type Database, activityLog, workerAttempts, taskClaims, tasks, requirements, tiAgentRuns, requirementClaims } from "@task-weaver/db";
import { type Actor, ProgressConflictError } from "@task-weaver/contracts";

type Target = { projectId: string } | { requirementId: string } | { taskId: string };

// Resource mutations and acquisition share the identity lifecycle lock.
export async function guardProgress(db: Database, target: Target, actor: Actor, status: string, version = 0) {
  const scope = "taskId" in target ? eq(tasks.id, target.taskId)
    : "requirementId" in target ? eq(tasks.requirementId, target.requirementId) : eq(tasks.projectId, target.projectId);
  const ids = db.select({ id: tasks.id }).from(tasks).where(scope);
  const conflict = () => new ProgressConflictError("execution_pending", version);
  const attempts = await db.select().from(workerAttempts).where(and(inArray(workerAttempts.taskId, ids),
    inArray(workerAttempts.status, ["running", "attention"]))).for("update");
  for (const attempt of attempts) {
    if (attempt.status === "attention" && attempt.result?.outcome === "quota") {
      if ("projectId" in target) continue;
      if (status === "cancelled") {
        await db.update(workerAttempts).set({ status: "resolved", result: { ...attempt.result, paused: true, resumable: false, decision: "cancel" } })
          .where(eq(workerAttempts.id, attempt.id));
        await db.insert(activityLog).values({ entityType: "project", entityId: attempt.projectId, actorId: actor.id,
          actorType: actor.type, action: "worker_quota_cancel", metadata: { attemptId: attempt.id, action: "cancel" } });
        continue;
      }
    }
    throw conflict();
  }
  const claim = await db.select().from(taskClaims).where(and(inArray(taskClaims.taskId, ids),
    sql`${taskClaims.expiresAt} > clock_timestamp()`));
  if (claim.some(c => !("taskId" in target) || c.claimedBy !== actor.id || c.claimedByType !== actor.type)) throw conflict();
  if ("projectId" in target && await db.query.requirementClaims.findFirst({ where: and(inArray(requirementClaims.requirementId, db.select({ id: requirements.id }).from(requirements).where(eq(requirements.projectId, target.projectId))),
    sql`${requirementClaims.expiresAt} > clock_timestamp()`) })) throw conflict();
  if (await db.query.tiAgentRuns.findFirst({ where: and(inArray(tiAgentRuns.taskId, ids), inArray(tiAgentRuns.status, ["running", "in_review"])) })) throw conflict();
}
