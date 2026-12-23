import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  activityLog,
  agentUsageRuns,
  dayPlans,
  projects,
  requirements,
  requirementRepositories,
  tasks,
  taskReviews,
  thinWorkers,
  thinGitDeliveries,
  workerAttempts,
  workerQuotaSources,
  workflowOutputs,
  type Database,
} from "@task-weaver/db";
import {
  AuthorizationError,
  ConflictError,
  NotFoundError,
  ValidationError,
  dayConfirmSchema,
  dayScopeSchema,
  dayReportSchema,
  dayControlSchema,
  resolveExecution,
  type VerifiedRequestContext,
} from "@task-weaver/contracts";
import type { z } from "zod";
import { getBoundCredentialAuthority } from "./api-keys";
import { lockIdentityLifecycle } from "./auth-security";
import {
  requireResource,
  resourceAuthority,
  taskResourcePredicate,
  canAccessResource,
  type ResourceAuthority,
} from "./resource-authorization";
import { requirementReviews } from "./task-reviews";
import { quotaDecision } from "./worker-quota";
import { acquisitionChecks, capabilityIssue, inlineOnlyReview, scopeSignature } from "./acquisition";
import { updateRequirement } from "./requirements";
import { emitDurable } from "./durable-events";

type Scope = z.output<typeof dayScopeSchema>;

async function pool(db: Database, projectId: string) {
  const workers = await db
    .select()
    .from(thinWorkers)
    .where(
      and(
        eq(thinWorkers.projectId, projectId),
        sql`stopped_at IS NULL AND heartbeat_at > clock_timestamp() - interval '90 seconds'`,
      ),
    )
    .orderBy(thinWorkers.id);
  const sources = await db.query.workerQuotaSources.findMany({ where: eq(workerQuotaSources.projectId, projectId) });
  return Promise.all(
    workers.map(async (worker) => {
      const live = await getBoundCredentialAuthority(db, { ...worker, credentialKind: "api_key" }).catch(() => null);
      const source = sources.find((row) => row.id === worker.quotaId && row.actorId === worker.actorId);
      return { worker, live, source };
    }),
  );
}

async function preview(db: Database, authority: ResourceAuthority, scope: Scope) {
  const { projectId, taskIds } = scope;
  const project = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
  if (!project || project.status !== "active" || project.workerMode !== "thin")
    throw new ValidationError("An active worker project is required");
  const selected = await db.query.tasks.findMany({
    where: and(eq(tasks.projectId, projectId), inArray(tasks.id, taskIds)),
    with: {
      requirement: { with: { dependencies: { with: { dependsOn: true } } } },
      dependencies: { with: { dependsOn: true } },
    },
    orderBy: tasks.id,
  });
  if (selected.length !== taskIds.length) throw new NotFoundError("Select distinct tasks from this project");
  const workers = await pool(db, projectId);
  const signatures = await db.execute(sql`SELECT t.id, ${scopeSignature} AS signature FROM tasks t
    JOIN requirements r ON r.id = t.requirement_id WHERE ${inArray(sql`t.id`, taskIds)}`);
  const rows = [];
  const now = new Date();
  const decisions = new Map<string, ReturnType<typeof quotaDecision>>();
  for (const { source } of workers)
    if (source && !decisions.has(source.id)) decisions.set(source.id, quotaDecision(source, now));
  for (const task of selected) {
    await requireResource(db, authority, "task", task.id);
    const req = task.requirement;
    if (!req || req.projectId !== projectId || !["draft", "approved", "in_progress"].includes(req.status))
      throw new ValidationError("Choose tasks from draft, approved or active requirements");
    const links = await db.query.requirementRepositories.findMany({
      where: eq(requirementRepositories.requirementId, req.id),
    });
    const inline = task.tags?.includes("worker:acceptance") && (await inlineOnlyReview(db, task.id));
    const execution = resolveExecution(task, req, inline ? [] : links);
    const blockers = task.dependencies.filter((d) => d.type === "blocks" && d.dependsOn.status !== "done");
    const waits = [];
    for (const edge of blockers) {
      await requireResource(db, authority, "task", edge.dependsOnTaskId);
      waits.push({
        id: edge.dependsOnTaskId,
        title: edge.dependsOn.title,
        selected: taskIds.includes(edge.dependsOnTaskId),
        human: edge.dependsOn.assigneeType === "human" || edge.dependsOn.review?.kind === "human",
      });
    }
    for (const edge of req.dependencies) {
      if (edge.type !== "blocks" || ["done", "cancelled"].includes(edge.dependsOn.status)) continue;
      await requireResource(db, authority, "requirement", edge.dependsOnRequirementId);
      waits.push({
        id: edge.dependsOnRequirementId,
        title: edge.dependsOn.title,
        selected: selected.some((item) => item.requirementId === edge.dependsOnRequirementId),
        human: false,
      });
    }
    const candidates = [];
    const invalid = blockers.some((edge) => edge.dependsOn.status === "cancelled");
    const rules = new Map<string, string | undefined>();
    const disclose = authority.actor.type === "human" && canAccessResource(authority, scope, "project.manage");
    for (const { worker, live, source } of workers) {
      if (
        (task.assignee && worker.actorId !== task.assignee) ||
        (worker.capabilities?.requirementId && worker.capabilities.requirementId !== req.id)
      )
        continue;
      const decision = source && decisions.get(source.id);
      let issue = live ? await capabilityIssue(db, live, worker, task, execution, links) : "Worker permission missing";
      if (
        !live ||
        !canAccessResource(live, scope, "resource.read") ||
        !canAccessResource(live, scope, "execution.run") ||
        !canAccessResource(live, scope, "resource.write")
      )
        issue = "Worker permission missing";
      else if (!worker.capabilities?.resident) issue ??= "No persistent worker";
      else if (task.requestedModel && task.requestedModel !== worker.model) issue = "Model mismatch";
      else if (!worker.canExecute) issue ??= "Observation only or capability unknown";
      const key = JSON.stringify([worker.actorId, worker.model]);
      if (!rules.has(key)) {
        const checks = acquisitionChecks(worker.actorId, worker.model ?? undefined, false, true);
        const [state] = await db.execute(sql`SELECT CASE ${sql.join(
          checks.map(([condition, reason]) => sql`WHEN (${condition}) IS NOT TRUE THEN ${reason}::text`),
          sql` `,
        )} END AS reason
        FROM tasks t JOIN requirements r ON t.requirement_id = r.id WHERE t.id = ${task.id}`);
        rules.set(key, state?.reason as string | undefined);
      }
      issue ??= rules.get(key);
      const visible = disclose || authority.actor.id === worker.actorId;
      candidates.push({
        node: visible ? worker.nodeId : "Project worker",
        issue: issue || null,
        quotaId: visible ? source?.id : undefined,
        quota: visible ? (decision?.reason ?? "Quota unknown") : decision?.ready ? "Ready" : "Resource unavailable",
        ready: !issue && !!decision?.ready,
        retryAt: visible ? (decision?.retryAt ?? null) : null,
      });
    }
    const active = await db.query.workerAttempts.findFirst({
      where: and(eq(workerAttempts.taskId, task.id), inArray(workerAttempts.status, ["running", "attention"])),
    });
    const ready = candidates.some((item) => item.ready);
    const reason =
      task.status === "done" || task.status === "cancelled"
        ? task.status
        : active
          ? active.result?.outcome === "quota"
            ? "Quota wait"
            : active.status === "running" && active.expiresAt > new Date()
              ? "Running"
              : "Inspect interrupted attempt"
          : task.assigneeType === "human" || task.review?.kind === "human"
            ? "Human decision"
            : (execution.blocker ??
              (invalid
                ? "Cancelled dependency"
                : waits.some((item) => item.human)
                  ? "Waiting for human"
                  : waits.length
                    ? "Waiting for dependencies"
                    : ready
                      ? req.status === "draft"
                        ? "Awaiting approval"
                        : "Ready"
                      : (candidates.find((item) => !item.issue)?.quota ??
                        candidates[0]?.issue ??
                        "No matching online worker")));
    const retryAt = ready
      ? null
      : (candidates
          .filter((c) => !c.issue && c.retryAt)
          .map((c) => c.retryAt!)
          .sort((a, b) => a.getTime() - b.getTime())[0] ?? null);
    rows.push({
      signature: String(signatures.find((item) => item.id === task.id)!.signature),
      retryAt,
      settings: task.execution,
      status: task.status,
      id: task.id,
      title: task.title,
      requirementId: req.id,
      requirement: req.title,
      draft: req.status === "draft",
      revision: req.planRevision,
      previous: req.dayPlanId,
      version: task.version,
      execution,
      waits,
      reason,
      candidates,
    });
  }
  const bindings = rows.flatMap((row) => row.candidates);
  const resources = [...new Set(bindings.map((c) => c.quotaId))].filter(Boolean).map((id) => {
    const bound = bindings.filter((c) => c.quotaId === id);
    return { id, workers: [...new Set(bound.map((c) => c.node))], reason: bound[0]!.quota, retryAt: bound[0]!.retryAt };
  });
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([scope, rows]))
    .digest("hex");
  return { rows, fingerprint, resources };
}

export function dayService(context: VerifiedRequestContext) {
  function run<T>(
    db: Database,
    projectId: string,
    write: boolean,
    fn: (tx: Database, authority: ResourceAuthority) => Promise<T>,
  ) {
    return db.transaction(async (transaction) => {
      await lockIdentityLifecycle(transaction);
      const tx = transaction as unknown as Database;
      const authority = await resourceAuthority(tx, context);
      if (authority.bounds || (write && authority.actor.type !== "human")) throw new AuthorizationError();
      await requireResource(tx, authority, "project", projectId, "resource.read");
      if (write) {
        await requireResource(tx, authority, "project", projectId, "project.manage");
        await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for("update");
        await requireResource(tx, authority, "project", projectId, "resource.write");
      }
      return fn(tx, authority);
    });
  }
  return {
    preview(db: Database, input: z.input<typeof dayScopeSchema>) {
      const scope = dayScopeSchema.parse(input);
      return run(db, scope.projectId, false, (tx, authority) => preview(tx, authority, scope));
    },
    control(db: Database, raw: z.input<typeof dayControlSchema>) {
      const input = dayControlSchema.parse(raw);
      return run(db, input.projectId, true, async (tx, authority) => {
        const [plan] = await tx
          .update(dayPlans)
          .set({ paused: input.paused, revision: input.revision + 1, updatedAt: new Date() })
          .where(
            and(
              eq(dayPlans.id, input.planId),
              eq(dayPlans.projectId, input.projectId),
              eq(dayPlans.revision, input.revision),
            ),
          )
          .returning();
        if (!plan) throw new ConflictError("Refresh this plan before changing it", input.revision);
        if (input.paused) {
          await tx
            .update(workerAttempts)
            .set({
              status: "attention",
              expiresAt: new Date(),
              completedAt: new Date(),
              result: { outcome: "interrupted", summary: "Paused by owner. Inspect external effects before retry." },
            })
            .where(and(eq(workerAttempts.dayPlanId, plan.id), eq(workerAttempts.status, "running")));
        }
        await tx
          .insert(activityLog)
          .values({
            entityType: "project",
            entityId: input.projectId,
            actorId: authority.actor.id,
            actorType: "human",
            action: input.paused ? "day_paused" : "day_resumed",
            metadata: input,
          });
        await emitDurable(tx, { type: "task_updated", projectId: input.projectId, taskId: plan.taskIds[0]! });
        return plan;
      });
    },
    report(db: Database, raw: z.input<typeof dayReportSchema>) {
      const input = dayReportSchema.parse(raw);
      return run(db, input.projectId, false, async (tx, authority) => {
        const history = await tx
          .select()
          .from(dayPlans)
          .where(
            and(
              eq(dayPlans.projectId, input.projectId),
              input.since ? sql`${dayPlans.createdAt} >= ${input.since.toISOString()}` : undefined,
              input.until ? sql`${dayPlans.createdAt} < ${input.until.toISOString()}` : undefined,
            ),
          )
          .orderBy(desc(dayPlans.createdAt))
          .limit(100);
        const plan = input.planId
          ? (history.find((item) => item.id === input.planId) ??
            (await tx.query.dayPlans.findFirst({
              where: and(
                eq(dayPlans.id, input.planId),
                eq(dayPlans.projectId, input.projectId),
                input.since ? sql`${dayPlans.createdAt} >= ${input.since.toISOString()}` : undefined,
                input.until ? sql`${dayPlans.createdAt} < ${input.until.toISOString()}` : undefined,
              ),
            })))
          : history[0];
        const canManage =
          authority.actor.type === "human" &&
          canAccessResource(authority, input, "project.manage") &&
          canAccessResource(authority, input, "resource.write");
        const choices = await tx
          .select({
            id: tasks.id,
            title: tasks.title,
            requirement: requirements.title,
            requirementId: requirements.id,
            status: requirements.status,
          })
          .from(tasks)
          .innerJoin(requirements, eq(tasks.requirementId, requirements.id))
          .where(
            and(
              eq(tasks.projectId, input.projectId),
              taskResourcePredicate(authority),
              eq(requirements.projectId, input.projectId),
              inArray(requirements.status, ["draft", "approved", "in_progress"]),
              eq(tasks.status, "todo"),
            ),
          )
          .orderBy(desc(tasks.createdAt))
          .limit(500);
        const rows = [];
        if (plan) {
          const selected = await tx.query.tasks.findMany({
            where: and(eq(tasks.projectId, plan.projectId), inArray(tasks.id, plan.taskIds)),
            with: { requirement: true },
            orderBy: [tasks.createdAt, tasks.id],
          });
          const project = await tx.query.projects.findFirst({ where: eq(projects.id, input.projectId) });
          const pending = selected
            .filter(
              (task) =>
                task.status === "todo" &&
                task.requirement?.dayPlanId === plan.id &&
                ["approved", "in_progress"].includes(task.requirement.status),
            )
            .map((task) => task.id);
          const readiness =
            pending.length && project?.status === "active" && project.workerMode === "thin"
              ? (
                  await preview(tx, authority, {
                    projectId: plan.projectId,
                    taskIds: pending,
                    repairs: plan.repairs,
                    retries: plan.retries,
                  })
                ).rows
              : [];
          const gates = (
            await Promise.all(Object.keys(plan.requirements).map((id) => requirementReviews(tx, id)))
          ).flat();
          const attempts = await tx
            .select()
            .from(workerAttempts)
            .where(eq(workerAttempts.dayPlanId, plan.id))
            .orderBy(desc(workerAttempts.createdAt));
          const ids = attempts.map((item) => item.id);
          const commits = ids.length
            ? await tx.query.thinGitDeliveries.findMany({ where: inArray(thinGitDeliveries.attemptId, ids) })
            : [];
          const usage =
            ids.length && canAccessResource(authority, input, "audit.read")
              ? await tx.query.agentUsageRuns.findMany({ where: inArray(agentUsageRuns.leaseRunId, ids) })
              : [];
          const outputs = await tx.query.workflowOutputs.findMany({
            where: and(
              inArray(workflowOutputs.taskId, plan.taskIds),
              sql`${workflowOutputs.createdAt} >= ${plan.createdAt.toISOString()}`,
            ),
            orderBy: desc(workflowOutputs.createdAt),
          });
          const reviews = await tx.query.taskReviews.findMany({
            where: and(
              inArray(taskReviews.taskId, plan.taskIds),
              sql`${taskReviews.createdAt} >= ${plan.createdAt.toISOString()}`,
            ),
            orderBy: desc(taskReviews.createdAt),
          });
          const sources = await tx.query.workerQuotaSources.findMany({
            where: eq(workerQuotaSources.projectId, plan.projectId),
          });
          for (const task of selected) {
            if (!task.requirement || !(task.requirement.id in plan.requirements)) continue;
            await requireResource(tx, authority, "task", task.id);
            const runs = attempts.filter((item) => item.taskId === task.id);
            const latest = runs[0];
            const current = task.requirement.dayPlanId === plan.id;
            const output = outputs.find(
              (item) =>
                item.taskId === task.id &&
                (item.workerAttemptId ? runs.some((run) => run.id === item.workerAttemptId) : current),
            );
            if (output?.attachmentFileVersionId && output.referenceId)
              await requireResource(tx, authority, "document", output.referenceId);
            const feedback = reviews.filter(
              (item) =>
                item.taskId === task.id && (item.attemptId ? runs.some((run) => run.id === item.attemptId) : current),
            );
            const git = commits.filter((item) => runs.some((run) => run.id === item.attemptId));
            const uncertain = git.some((item) => ["prepared", "pushing", "uncertain"].includes(item.state));
            const waiting =
              latest?.status === "attention" &&
              latest.result?.outcome === "quota" &&
              !latest.result.paused &&
              latest.result.resumable;
            const source = sources.find((item) => item.id === latest?.result?.quotaId);
            const decision = source && quotaDecision(source, new Date());
            const initial = plan.snapshots[task.id];
            const automatic = decision?.retryAt || decision?.ready || decision?.reason === "Quota check pending";
            const ready = readiness.find((item) => item.id === task.id);
            const changed =
              !current ||
              plan.requirements[task.requirement.id] !== task.requirement.planRevision ||
              !!(initial && ready && initial.signature !== ready.signature);
            const review = gates.find((item) => item.taskId === task.id);
            const human = task.assigneeType === "human" || task.review?.kind === "human";
            const evidence = output?.availability === "available";
            function classify() {
              if (!current && !latest) return "Superseded";
              if (uncertain) return "Verify external result";
              if (waiting) {
                if (plan?.paused) return "Paused";
                return decision?.ready ? "Awaiting continuation" : (decision?.reason ?? "Quota wait");
              }
              if (latest?.status === "running")
                return latest.expiresAt <= new Date() ? "Inspect expired lease" : "Running";
              if (
                latest?.status === "attention" ||
                (feedback[0]?.escalated && feedback[0].taskVersion === task.version)
              )
                return "Needs inspection";
              if (task.status === "done") {
                if (review)
                  return review.current && feedback[0]?.decision === "accept"
                    ? "Review recorded"
                    : "Check review evidence";
                return evidence ? "Delivered" : "Missing evidence";
              }
              if (changed) return "Scope changed";
              if (task.status === "cancelled") return "Cancelled";
              if (plan?.paused) return "Paused";
              if (task.status === "in_review") return "Needs inspection";
              if (ready?.waits.length && ready.reason !== "Cancelled dependency") return "Waiting for dependencies";
              if (human) return "Human decision";
              return ready?.reason === "Ready" ? "Not started" : (ready?.reason ?? "Not started");
            }
            const state = classify();
            const requiresAction =
              [
                "Verify external result",
                "Inspect expired lease",
                "Needs inspection",
                "Missing evidence",
                "Human decision",
                "Scope changed",
                "Check review evidence",
              ].includes(state) ||
              !!(
                !plan.paused &&
                (waiting
                  ? !automatic
                  : ready &&
                    !ready.retryAt &&
                    !["Not started", "Waiting for dependencies", "Quota check pending"].includes(state))
              );
            const next =
              state === "Verify external result"
                ? "Reconcile the delivery before retrying"
                : state === "Human decision"
                  ? "Inspect inputs and record a decision"
                  : state === "Scope changed"
                    ? "Review and confirm the new scope"
                    : state === "Missing evidence"
                      ? "Attach a result for review"
                      : requiresAction
                        ? "Inspect the task and execution resources"
                        : null;
            rows.push({
              id: task.id,
              title: task.title,
              requirementId: task.requirementId,
              state,
              requiresAction,
              next,
              waits: ready?.waits ?? [],
              retryAt: ready?.retryAt ?? (waiting ? decision?.retryAt : null),
              initialWait:
                initial && initial.reason !== "Ready" && initial.reason !== "Awaiting approval"
                  ? {
                      reason: initial.reason,
                      since: plan.createdAt,
                      retryAt: initial.retryAt,
                      started: runs.at(-1)?.createdAt,
                    }
                  : null,
              updatedAt: latest?.completedAt ?? latest?.heartbeatAt ?? task.updatedAt,
              summary: latest?.result?.summary as string | undefined,
              output:
                evidence && output
                  ? {
                      id: output.id,
                      summary: output.summary,
                      result: output.inlineResult,
                      availability: output.availability,
                      documentId: output.attachmentFileVersionId ? output.referenceId : null,
                      fileVersion: output.attachmentFileVersionId,
                    }
                  : null,
              commits: git.map((item) => ({ target: item.targetBranch, commit: item.proposedHead, state: item.state })),
              feedback: feedback.map((item) => ({
                round: item.round,
                checks: item.checks,
                decision: item.decision,
                feedback: item.feedback,
              })),
              usage: usage.filter((item) => item.taskId === task.id).map((item) => item.summary),
              reconnects: runs.reduce((total, item) => total + item.reconnects, 0),
              quota: runs
                .filter((item) => item.result?.outcome === "quota")
                .map((item) => ({
                  since: item.completedAt,
                  resumedAt: runs[runs.indexOf(item) - 1]?.createdAt,
                  retryAt: item === latest ? decision?.retryAt : null,
                })),
            });
          }
        }
        const summary = ({ snapshots: _snapshots, ...item }: typeof dayPlans.$inferSelect) => item;
        return { history: history.map(summary), plan: plan ? summary(plan) : null, choices, rows, canManage };
      });
    },
    confirm(db: Database, input: z.input<typeof dayConfirmSchema>) {
      const { fingerprint, ...scope } = dayConfirmSchema.parse(input);
      return run(db, scope.projectId, true, async (tx, authority) => {
        await tx.execute(sql`SELECT t.id FROM tasks t JOIN requirements r ON r.id = t.requirement_id
          WHERE t.project_id = ${scope.projectId} AND ${inArray(sql`t.id`, scope.taskIds)} ORDER BY t.id FOR UPDATE OF r, t`);
        const view = await preview(tx, authority, scope);
        if (view.fingerprint !== fingerprint) throw new ConflictError("Plan or readiness changed. Preview again.", 0);
        const revisions = Object.fromEntries(view.rows.map((row) => [row.requirementId, row.revision]));
        if (view.rows.some((row) => row.status !== "todo"))
          throw new ValidationError("Only unstarted tasks can be confirmed");
        const snapshots = Object.fromEntries(
          view.rows.map((row) => [
            row.id,
            { signature: row.signature, reason: row.reason, retryAt: row.retryAt?.toISOString() ?? null },
          ]),
        );
        const [plan] = await tx
          .insert(dayPlans)
          .values({ ...scope, snapshots, requirements: revisions, createdBy: authority.actor.id })
          .returning();
        for (const id of Object.keys(revisions)) {
          const row = view.rows.find((item) => item.requirementId === id)!;
          const active = await tx.query.workerAttempts.findFirst({
            where: and(eq(workerAttempts.requirementId, id), inArray(workerAttempts.status, ["running", "attention"])),
          });
          if (active)
            throw new ConflictError("Resolve active or interrupted work before replacing its scope", row.revision);
          if (row.previous) {
            const prior = await tx.query.dayPlans.findFirst({ where: eq(dayPlans.id, row.previous) });
            if (prior && !prior.paused) {
              const open = await tx.query.tasks.findFirst({
                where: and(
                  eq(tasks.requirementId, id),
                  inArray(tasks.id, prior.taskIds),
                  sql`status NOT IN ('done','cancelled')`,
                ),
              });
              if (open)
                throw new ConflictError("Pause the previous plan before replacing its unfinished scope", row.revision);
            }
          }
          if (row.draft)
            await updateRequirement(
              tx,
              id,
              { status: "approved", expectedStatus: "draft", reason: "Confirmed day plan" },
              authority.actor,
            );
          await tx.update(requirements).set({ dayPlanId: plan!.id }).where(eq(requirements.id, id));
          await emitDurable(tx, { type: "requirement_updated", projectId: scope.projectId, requirementId: id });
        }
        await tx
          .insert(activityLog)
          .values({
            entityType: "project",
            entityId: scope.projectId,
            action: "day_confirmed",
            actorId: authority.actor.id,
            actorType: "human",
            metadata: { planId: plan!.id, ...scope },
          });
        return plan!;
      });
    },
  };
}
