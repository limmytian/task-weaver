import { workerReceiptSchema } from '@task-weaver/contracts';
import { acquisitionChecks, capabilityIssue, inlineOnlyReview } from './acquisition';
import { dayPlans } from '@task-weaver/db';
import { resolveExecution } from '@task-weaver/contracts';
import { assertReviews, recordReview, reviewState } from './task-reviews';
import { taskReviews } from '@task-weaver/db';
import { workerQuotaSources } from '@task-weaver/db';
import { quotaActionSchema, quotaCheckSchema, quotaSuspendSchema } from '@task-weaver/contracts';
import { coordinateQuota, quotaDecision, quotaReady, quotaUpdate } from './worker-quota';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { activityLog, documentFileVersions, documents, executionControls, executionDelegations, planDrafts, projects, requirementClaims, requirementRepositories, repositories, requirements, taskClaims, taskDependencies, taskStatusLog, tasks, thinGitDeliveries, thinWorkers, tiAgentRuns, tiSandboxWorkspaces, workerAttempts, workerPlanReceipts, workerAcceptanceSnapshots, workflowOutputs, type Database } from '@task-weaver/db';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, redactObservabilityText, workerUsageSchema, claimTaskByIdSchema, workerModeSchema, workerAcquireSchema, workerFenceSchema, workerAcceptanceSnapshotSchema, workerIntegrationPrepareSchema, workerGitPrepareSchema, workerGitTransitionSchema, workerGitConfirmSchema, workerGitAbandonPreparedSchema, workerGitReconcileSchema, workerHeartbeatSchema, workerOutputSchema, workerPlanSchema, workerPresenceSchema, workerResolveSchema, workerResultSchema, type VerifiedRequestContext } from '@task-weaver/contracts';
import { persistWorkerUsage } from './agent-usage';
import { lockIdentityLifecycle } from './auth-security';
import { resourceAuthority, requireResource, taskResourcePredicate, canAccessResource } from './resource-authorization';
import { attachmentStorage } from './attachment-storage';
import { emit } from '@task-weaver/realtime';
import { createResourceServices } from './resource-services';
import { reconcileCompletedRequirement } from './requirements';
import { createPlanDraft, validatePlanDraft, applyPlanDraft } from './plans';
import { advanceGitDelivery } from './thin-git-delivery-policy';
import { repositoryPredicate } from './repository-authorization';
import { gitRepositoryIdentity, readTrustedBranchHead, readTrustedDirectMerge, verifyTrustedGitAncestry } from './trusted-forge';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const safeText = (value: string, limit: number) => redactObservabilityText(value, limit).value.replace(/\b(?:tw|twd|twb|twa)_[0-9a-f]{64}\b/gi, '[redacted]');
const publicAttempt = ({ tokenHash: _tokenHash, credentialId: _credentialId, ...attempt }: typeof workerAttempts.$inferSelect) => attempt;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}

// Legacy integration covered the entire requirement. Explicit gates instead
// cover the requested path, including all deliveries on the shared Git source.
async function integrationBlocked(tx: Database, taskId: string, requirementId: string) {
  await assertReviews(tx, taskId);
  const [unfinished] = await tx.select({ id: tasks.id }).from(tasks).where(and(
    eq(tasks.requirementId, requirementId), sql`${tasks.id} <> ${taskId}`,
    sql`${tasks.status} NOT IN ('done', 'cancelled')`,
    sql`(NOT EXISTS (SELECT 1 FROM tasks n JOIN task_dependencies e ON e.depends_on_task_id = n.id
      WHERE e.task_id = ${taskId} AND e.type = 'blocks' AND n.review->>'kind' = 'agent')
      OR EXISTS (SELECT 1 FROM task_dependencies d WHERE d.task_id = ${taskId}
        AND d.type = 'blocks' AND d.depends_on_task_id = ${tasks.id}))`,
  )).limit(1);
  return !!unfinished;
}

/** The credential is held by the worker; executors never receive it. */
export function createThinWorkerService(context: VerifiedRequestContext, options: { forgeFetch?: typeof fetch; clock?: () => Date } = {}) {
  const clock = options.clock ?? (() => new Date());
  type Authority = Awaited<ReturnType<typeof resourceAuthority>>;
  type Operation<T> = (tx: Database, authority: Authority) => Promise<T>;
  const withAuthority = <T>(db: Database, run: Operation<T>) => db.transaction(async transaction => {
    await lockIdentityLifecycle(transaction);
    const tx = transaction as unknown as Database;
    const authority = await resourceAuthority(tx, context);
    return run(tx, authority);
  });
  const transact = <T>(db: Database, run: Operation<T>) => withAuthority(db, (tx, authority) => {
    if (authority.bounds) throw new AuthorizationError();
    return run(tx, authority);
  });
  const requireWorker = (authority: Authority) => {
    if (authority.bounds || authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
  };
  const lockProject = async (tx: Database, id: string) => {
    const [project] = await tx.select().from(projects).where(eq(projects.id, id)).for('update');
    if (!project || project.status !== 'active') throw new NotFoundError('Project not found');
    return project;
  };
  async function executionContext(tx: Database, authority: Authority, task: typeof tasks.$inferSelect) {
    const requirement = await tx.query.requirements.findFirst({ where: eq(requirements.id, task.requirementId!) });
    if (!requirement) throw new NotFoundError('Requirement not found');
    const inputs = [];
    const dependencies = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.type, 'blocks')));
    for (const edge of dependencies) {
      await requireResource(tx, authority, 'task', edge.dependsOnTaskId);
      const output = await tx.query.workflowOutputs.findFirst({ where: eq(workflowOutputs.taskId, edge.dependsOnTaskId),
        orderBy: (o, { desc }) => [desc(o.createdAt), desc(o.id)] });
      if (!output || output.availability !== 'available') continue;
      if (output.attachmentFileVersionId && output.referenceId) await requireResource(tx, authority, 'document', output.referenceId);
      inputs.push({ taskId: edge.dependsOnTaskId, outputId: output.id, inlineResult: output.inlineResult, summary: output.summary,
        attemptId: output.workerAttemptId, fileVersionId: output.attachmentFileVersionId, commit: output.headCommit });
    }
    const inlineReview = task.tags?.includes('worker:acceptance') && inputs.length && inputs.length === dependencies.length &&
      inputs.every(item => item.inlineResult && !item.fileVersionId);
    const initial = resolveExecution(task, requirement);
    const needLinks = !inlineReview && (initial.mode === 'git' || task.tags?.includes('worker:acceptance') || requirement.executionDefaults == null);
    const links = needLinks ? await tx.query.requirementRepositories.findMany({ where: eq(requirementRepositories.requirementId, requirement.id) }) : [];
    const preview = resolveExecution(task, requirement, links);
    if (preview.blocker) return { preview, inputs, requirement: { title: requirement.title, description: requirement.description } };
    if (preview.mode === 'git' && preview.repositoryId && !links.some(link => link.repositoryId === preview.repositoryId)) {
      const [repo] = await tx.select().from(repositories).where(and(eq(repositories.id, preview.repositoryId), repositoryPredicate(authority))).for('share');
      if (!repo || repo.status !== 'active' || !preview.branch || requirement.executionDefaults?.repositoryId !== repo.id ||
          requirement.executionDefaults.branch !== preview.branch) throw new AuthorizationError();
      await tx.insert(requirementRepositories).values({ requirementId: requirement.id, repositoryId: repo.id,
        workingBranch: preview.branch, baseBranch: preview.branch }).onConflictDoNothing();
      await tx.insert(activityLog).values({ entityType: 'requirement', entityId: requirement.id, action: 'repository_linked',
        actorId: authority.actor.id, actorType: authority.actor.type, metadata: { repositoryId: repo.id, branch: preview.branch, source: 'project' } });
    }
    return { preview, inputs, requirement: { title: requirement.title, description: requirement.description } };
  }
  async function bindInputs(tx: Database, authority: Authority, task: typeof tasks.$inferSelect, attempt: typeof workerAttempts.$inferSelect) {
    const context = await executionContext(tx, authority, task);
    if (context.inputs.length) {
      const inputIds = context.inputs.map(item => item.outputId).sort();
      await tx.update(workerAttempts).set({ result: { ...attempt.result, inputIds } }).where(eq(workerAttempts.id, attempt.id));
    }
    const parent = await tx.query.requirements.findFirst({ where: eq(requirements.id, attempt.requirementId) });
    const plan = parent?.dayPlanId ? await tx.query.dayPlans.findFirst({ where: eq(dayPlans.id, parent.dayPlanId) }) : null;
    if (plan) await tx.update(workerAttempts).set({ dayPlanId: plan.id }).where(eq(workerAttempts.id, attempt.id));
    return { ...context, retries: plan?.retries ?? 3 };
  }
  const acquireTask = async (
    tx: Database,
    authority: Authority,
    input: Omit<z.output<typeof workerAcquireSchema>, 'executor' | 'model'> & { taskId?: string; model?: string },
  ) => {
    await tx.update(workerAttempts).set({ status: 'attention', completedAt: sql`clock_timestamp()`,
      result: { outcome: 'interrupted', summary: 'Lost worker lease. Inspect the workspace and any external effects.' } })
      .where(and(eq(workerAttempts.workerId, input.workerId), eq(workerAttempts.credentialId, context.credential.id),
        eq(workerAttempts.projectId, input.projectId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} <= clock_timestamp()`));
    const [running] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.workerId, input.workerId), eq(workerAttempts.status, 'running')));
    if (running) throw new ConflictError('Worker already has an unresolved attempt', 0);

    const checks = acquisitionChecks(authority.actor.id, input.model);
    const [binding] = await tx.select().from(thinWorkers).where(eq(thinWorkers.id, input.workerId));
    if (binding?.quotaId || input.quotaId) {
      if (!binding || !input.quotaId || binding.quotaId !== input.quotaId || !binding.canExecute || binding.stoppedAt
        || binding.credentialId !== context.credential.id || binding.nodeId !== input.nodeId || binding.actorId !== authority.actor.id
        || (binding.model && binding.model !== input.model)) return { attempt: null, task: null, token: undefined };
      const [source] = await tx.select().from(workerQuotaSources).where(and(eq(workerQuotaSources.id, input.quotaId), eq(workerQuotaSources.projectId, input.projectId), eq(workerQuotaSources.actorId, authority.actor.id))).for('update');
      if (!source || !quotaReady(source, clock())) return { attempt: null, task: null, token: undefined };
      const waits = await tx.select().from(workerAttempts).where(and(
        eq(workerAttempts.projectId, input.projectId), eq(workerAttempts.actorId, authority.actor.id), eq(workerAttempts.nodeId, input.nodeId),
        eq(workerAttempts.status, 'attention'), input.requirementId ? eq(workerAttempts.requirementId, input.requirementId) : undefined,
        sql`${workerAttempts.result}->>'quotaId' = ${source.id} AND ${workerAttempts.result}->>'outcome' = 'quota' AND ${workerAttempts.result}->>'paused' = 'false'`
      )).orderBy(workerAttempts.createdAt).for('update');
      for (const wait of waits) {
        if (wait.dayPlanId) {
          const plan = await tx.query.dayPlans.findFirst({ where: eq(dayPlans.id, wait.dayPlanId) });
          if (!plan || plan.paused) continue;
        }
        if (!wait.result || wait.result.model !== input.model || !wait.result.resumable) continue;
        await requireResource(tx, authority, 'task', wait.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', wait.taskId, 'resource.write');
        const [eligible] = await tx.execute(sql`
          SELECT t.id FROM ${tasks} t JOIN ${requirements} r ON r.id = t.requirement_id
          WHERE t.id = ${wait.taskId} AND t.project_id = ${input.projectId} AND r.project_id = t.project_id
            AND r.id = ${wait.requirementId} AND r.plan_revision = ${wait.planRevision} AND t.version = ${wait.result.taskVersion}
            AND t.status = 'in_progress' AND ${sql.join(acquisitionChecks(authority.actor.id, input.model, true).map(([condition]) => condition), sql` AND `)}
            AND NOT EXISTS (SELECT 1 FROM ${thinGitDeliveries} d WHERE d.attempt_id = ${wait.id})
          FOR UPDATE OF r,t
        `);
        if (!eligible) {
          await tx.update(workerAttempts).set({ result: { ...wait.result, paused: true, resumable: false, summary: 'Task, plan, prerequisites or delivery changed. Inspect before recovery.' } }).where(eq(workerAttempts.id, wait.id));
          continue;
        }
        await tx.update(workerAttempts).set({ status: 'resolved' }).where(eq(workerAttempts.id, wait.id));
        const token = `twa_${randomBytes(32).toString('hex')}`;
        const [attempt] = await tx.insert(workerAttempts).values({ projectId: input.projectId, requirementId: wait.requirementId, taskId: wait.taskId, actorId: authority.actor.id, credentialId: context.credential.id, workerId: input.workerId, nodeId: input.nodeId, tokenHash: digest(token), planRevision: wait.planRevision, result: { quotaId: source.id, resumedFrom: wait.id }, expiresAt: sql`clock_timestamp() + ${input.durationSeconds} * interval '1 second'` }).returning();
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, wait.taskId));
        return { ...await bindInputs(tx, authority, task!, attempt!), attempt: publicAttempt(attempt!), task, token, resumedFrom: wait.id };
      }
    }
    const candidates = await tx.execute(sql`
      SELECT t.id AS task_id, r.plan_revision FROM ${tasks} t JOIN ${requirements} r ON r.id = t.requirement_id
      WHERE t.project_id = ${input.projectId} AND t.scope = 'project' AND r.project_id = ${input.projectId}
        ${input.requirementId ? sql`AND r.id = ${input.requirementId}` : sql``}
        ${input.taskId ? sql`AND t.id = ${input.taskId}` : sql`AND ${sql.join(checks.map(([condition]) => condition), sql` AND `)}`}
      ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, t.created_at, t.id
      ${binding?.capabilities && !input.taskId ? sql`` : sql`LIMIT 1`}
    `) as unknown as Array<{ task_id: string; plan_revision: number }>;
    let candidate: (typeof candidates)[number] | undefined = candidates[0];
    if (!input.taskId && binding?.capabilities) {
      candidate = undefined;
      for (const item of candidates) {
        const task = await tx.query.tasks.findFirst({ where: eq(tasks.id, item.task_id), with: { requirement: true } });
        if (!task?.requirement) continue;
        const links = await tx.query.requirementRepositories.findMany({ where: eq(requirementRepositories.requirementId, task.requirement.id) });
        const inline = task.tags?.includes('worker:acceptance') && await inlineOnlyReview(tx, task.id);
        const plan = resolveExecution(task, task.requirement, inline ? [] : links);
        if (plan.blocker || await capabilityIssue(tx, authority, binding, task, plan, links)) continue;
        candidate = item;
        break;
      }
    }
    if (!candidate) {
      if (input.taskId) throw new NotFoundError('Resource not found');
      return { attempt: null, task: null, token: undefined };
    }
    await tx.execute(sql`SELECT t.id FROM tasks t JOIN requirements r ON r.id = t.requirement_id
      WHERE t.id = ${candidate.task_id} AND t.project_id = ${input.projectId} FOR UPDATE OF r, t`);
    await requireResource(tx, authority, 'task', candidate.task_id, 'execution.run');
    await requireResource(tx, authority, 'task', candidate.task_id, 'resource.write');
    // Recheck under the requirement and task locks with a fresh snapshot of blockers and attempts.
    const [eligibility] = await tx.execute(sql`
      SELECT r.id AS requirement_id, r.plan_revision,
        CASE ${sql.join(checks.map(([condition, reason]) => sql`WHEN (${condition}) IS NOT TRUE THEN ${reason}::text`), sql` `)} END AS reason
      FROM ${tasks} t JOIN ${requirements} r ON r.id = t.requirement_id
      WHERE t.id = ${candidate.task_id}
    `) as unknown as Array<{ requirement_id: string; plan_revision: number; reason: string | null }>;
    if (!eligibility || eligibility.reason) {
      if (input.taskId) throw new ConflictError(eligibility?.reason ?? 'Task is no longer eligible', candidate.plan_revision);
      return { attempt: null, task: null, token: undefined };
    }
    const token = `twa_${randomBytes(32).toString('hex')}`;
    const [attempt] = await tx.insert(workerAttempts).values({ projectId: input.projectId, requirementId: eligibility.requirement_id, taskId: candidate.task_id, actorId: authority.actor.id, credentialId: context.credential.id, workerId: input.workerId, nodeId: input.nodeId, tokenHash: digest(token), planRevision: eligibility.plan_revision, result: input.quotaId ? { quotaId: input.quotaId } : null, expiresAt: sql`clock_timestamp() + ${input.durationSeconds} * interval '1 second'` }).returning();
    const [task] = await tx.update(tasks).set({ status: 'in_progress', version: sql`${tasks.version} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(tasks.id, candidate.task_id)).returning();
    await tx.insert(taskStatusLog).values({ taskId: candidate.task_id, fromStatus: 'todo', toStatus: 'in_progress', changedBy: authority.actor.id, changedByType: authority.actor.type, reason: 'Acquired by thin worker' });
    const [repair] = await tx.select().from(taskReviews).where(and(
      sql`${candidate.task_id}::uuid = ANY(${taskReviews.targets})`, eq(taskReviews.escalated, false),
      sql`NOT EXISTS (SELECT 1 FROM worker_attempts a WHERE a.task_id = ${candidate.task_id} AND a.status = 'completed' AND a.completed_at > ${taskReviews.createdAt})`
    )).orderBy(desc(taskReviews.createdAt)).limit(1);
    const rework = repair ? { feedback: repair.feedback, criteria: repair.config.criteria, checks: repair.checks,
      reviewId: repair.taskId, round: repair.round, evidence: repair.attemptId } : undefined;
    return { ...await bindInputs(tx, authority, task!, attempt!), attempt: publicAttempt(attempt!), task, token, rework };
  };
  const acceptanceInputs = async (tx: Database, authority: Awaited<ReturnType<typeof resourceAuthority>>, taskId: string, revision: number) => {
    const dependencies = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, taskId), eq(taskDependencies.type, 'blocks')));
    if (!dependencies.length || dependencies.length > 100) throw new ValidationError('Acceptance requires bounded blocking dependencies');
    const inputs: Array<{ taskId: string; outputId: string; inlineResult: NonNullable<typeof workflowOutputs.$inferSelect.inlineResult>; attemptId: string | null; gitDeliveries: Array<{ repositoryId: string; commit: string }> } | { taskId: string; outputId: string; documentId: string; fileVersion: number; sha256: string; sizeBytes: number; mimeType: string; originalFilename: string; kind: 'worker' | 'human'; attemptId: string | null; gitDeliveries: Array<{ repositoryId: string; commit: string }> }> = [];
    for (const dependency of dependencies) {
      await requireResource(tx, authority, 'task', dependency.dependsOnTaskId);
      const [blocker] = await tx.select().from(tasks).where(eq(tasks.id, dependency.dependsOnTaskId)).for('share');
      if (!blocker || blocker.status !== 'done') throw new ConflictError('Acceptance dependency is incomplete', revision);
      const [completed] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.taskId, blocker.id), eq(workerAttempts.status, 'completed'), eq(workerAttempts.planRevision, revision))).orderBy(desc(workerAttempts.completedAt)).limit(1);
      const outputId = typeof completed?.result?.outputId === 'string' ? completed.result.outputId : null;
      const [output] = outputId
        ? await tx.select().from(workflowOutputs).where(and(eq(workflowOutputs.id, outputId), eq(workflowOutputs.workerAttemptId, completed!.id))).for('share')
        : await tx.select().from(workflowOutputs).where(and(eq(workflowOutputs.taskId, blocker.id), eq(workflowOutputs.createdByType, 'human'), eq(workflowOutputs.planRevision, revision))).orderBy(desc(workflowOutputs.createdAt)).limit(1).for('share');
      if (output?.inlineResult && output.type === 'comment' && output.taskId === blocker.id && output.planRevision === revision && output.availability === 'available') {
        inputs.push({ taskId: blocker.id, outputId: output.id, inlineResult: output.inlineResult, attemptId: output.workerAttemptId, gitDeliveries: [] });
        continue;
      }
      if (!output || output.taskId !== blocker.id || output.planRevision !== revision || output.availability !== 'available' || output.type !== 'attachment' || !output.referenceId || !output.attachmentFileVersionId) throw new ConflictError('Acceptance dependency evidence is unavailable', revision);
      await requireResource(tx, authority, 'document', output.referenceId);
      const [document] = await tx.select().from(documents).where(eq(documents.id, output.referenceId)).for('share');
      const [file] = await tx.select().from(documentFileVersions).where(and(eq(documentFileVersions.id, output.attachmentFileVersionId), eq(documentFileVersions.documentId, output.referenceId))).for('share');
      if (!document || !file || document.currentFileVersionId !== file.id || file.storageBackend !== 'local' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new ConflictError('Acceptance dependency evidence changed', revision);
      try { const verified = await attachmentStorage().getVerifiedObject(file.objectKey, { sha256: file.sha256, sizeBytes: file.sizeBytes }); verified.body.destroy(); }
      catch { throw new ConflictError('Acceptance dependency evidence cannot be verified', revision); }
      const deliveries = output.workerAttemptId ? await tx.select({ repositoryId: thinGitDeliveries.repositoryId, commit: thinGitDeliveries.proposedHead }).from(thinGitDeliveries).where(and(eq(thinGitDeliveries.attemptId, output.workerAttemptId), eq(thinGitDeliveries.state, 'confirmed'))) : [];
      for (const delivery of deliveries) {
        const [repository] = await tx.select({ id: repositories.id }).from(repositories).where(and(eq(repositories.id, delivery.repositoryId), repositoryPredicate(authority))).for('share');
        if (!repository) throw new NotFoundError('Resource not found');
      }
      inputs.push({ taskId: blocker.id, outputId: output.id, documentId: document.id, fileVersion: file.version, sha256: file.sha256, sizeBytes: file.sizeBytes, mimeType: file.mimeType, originalFilename: file.originalFilename, kind: output.workerAttemptId ? 'worker' : 'human', attemptId: output.workerAttemptId ?? null, gitDeliveries: deliveries });
    }
    return inputs;
  };
  async function verifyCollection(tx: Database, authority: Authority, task: typeof tasks.$inferSelect, attempt: typeof workerAttempts.$inferSelect) {
    const inputs = await acceptanceInputs(tx, authority, task.id, attempt.planRevision);
    if (canonical(attempt.result?.inputIds) !== canonical(inputs.map(item => item.outputId).sort()))
      throw new ConflictError('Collection inputs changed. Inspect the source versions.', task.version);
    return inputs;
  }
  return {
    async checkQuota(db: Database, raw: z.input<typeof quotaCheckSchema>) {
      const input = quotaCheckSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        requireWorker(authority);
        await requireResource(tx, authority, 'project', input.projectId, 'execution.run');
        await requireResource(tx, authority, 'project', input.projectId, 'resource.write');
        if ((await lockProject(tx, input.projectId)).workerMode !== 'thin') throw new ValidationError('Thin worker mode is not enabled');
        return coordinateQuota(tx, authority.actor.id, context.credential.id, input, clock());
      });
    },
    async suspendQuota(db: Database, raw: z.input<typeof quotaSuspendSchema>) {
      const input = quotaSuspendSchema.parse(raw);
      if (input.observation.state === 'available') throw new ValidationError('Expected a blocking observation');
      return transact(db, async (tx, authority) => {
        requireWorker(authority);
        const [initial] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!initial) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', initial.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', initial.taskId, 'resource.write');
        if ((await lockProject(tx, initial.projectId)).workerMode !== 'thin') throw new AuthorizationError();
        const [req] = await tx.select().from(requirements).where(eq(requirements.id, initial.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, initial.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, initial.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (!attempt || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id || attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token)) throw new AuthorizationError();
        if (!req || req.planRevision !== attempt.planRevision || !task || task.status !== 'in_progress' || task.requirementId !== req.id || attempt.result?.quotaId !== input.quotaId) throw new ConflictError('Attempt scope changed', 0);
        const [prior] = await tx.select().from(workerQuotaSources).where(eq(workerQuotaSources.id, input.quotaId)).for('update');
        const update = quotaUpdate({ ...input.observation, via: 'execution' }, clock(), prior);
        const [source] = await tx.update(workerQuotaSources).set({ ...update,
          // A terminal error can omit window details. Never display old percentages as fresh.
          windows: update.windows,
          retryAt: update.state === 'cooldown' && update.retryAt ? sql`greatest(${workerQuotaSources.retryAt}, ${update.retryAt.toISOString()}::timestamptz)` : update.retryAt,
        }).where(and(eq(workerQuotaSources.id, input.quotaId), eq(workerQuotaSources.projectId, task.projectId!), eq(workerQuotaSources.actorId, authority.actor.id))).returning();
        if (!source) throw new AuthorizationError();
        const [delivery] = await tx.select().from(thinGitDeliveries).where(eq(thinGitDeliveries.attemptId, attempt.id)).limit(1);
        const resumable = input.resumable && input.phase !== 'conflict' && !task.tags?.includes('worker:integration') && !delivery;
        const result = { outcome: 'quota', quotaId: source.id, phase: input.phase, taskVersion: task.version, model: input.model, resumable, paused: !resumable,
          summary: resumable ? 'Waiting for quota' : 'Inspect the preserved session, workspace and delivery before recovery.' };
        const [stopped] = await tx.update(workerAttempts).set({ status: 'attention', result, completedAt: sql`clock_timestamp()`, expiresAt: sql`clock_timestamp()` })
          .where(and(eq(workerAttempts.id, attempt.id), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).returning();
        if (!stopped) throw new ConflictError('Attempt expired before suspension', req.planRevision);
        return { suspended: true, resumable, retryAt: source.retryAt };
      });
    },
    async quotaOverview(db: Database, projectId: string) {
      return transact(db, async (tx, authority) => {
        await requireResource(tx, authority, 'project', projectId);
        const canManage = authority.actor.type === 'human' && canAccessResource(authority, { projectId }, 'project.manage');
        const sources = await tx.select().from(workerQuotaSources).where(and(eq(workerQuotaSources.projectId, projectId), authority.actor.type === 'human' ? undefined : eq(workerQuotaSources.actorId, authority.actor.id)));
        const waiting = await tx.select({ id: workerAttempts.id, taskId: tasks.id, title: tasks.title, nodeId: workerAttempts.nodeId, result: workerAttempts.result, requirementId: workerAttempts.requirementId })
          .from(workerAttempts).innerJoin(tasks, eq(workerAttempts.taskId, tasks.id)).where(and(eq(workerAttempts.projectId, projectId), eq(workerAttempts.status, 'attention'), sql`${workerAttempts.result}->>'outcome' = 'quota'`, taskResourcePredicate(authority)));
        const workers = await tx.select().from(thinWorkers).where(eq(thinWorkers.projectId, projectId)).orderBy(desc(thinWorkers.heartbeatAt));
        const active = await tx.select({ taskId: tasks.id, title: tasks.title, workerId: workerAttempts.workerId, requirementId: tasks.requirementId })
          .from(workerAttempts).innerJoin(tasks, eq(workerAttempts.taskId, tasks.id)).where(and(eq(workerAttempts.projectId, projectId), eq(workerAttempts.status, 'running'), taskResourcePredicate(authority)));
        return sources.filter(row => canManage || row.actorId === authority.actor.id || waiting.some(item => item.result?.quotaId === row.id)).map(row => ({
          id: row.id, canManage, kind: row.kind, alias: row.alias, model: row.model, paused: row.paused, reserves: row.reserves,
          ...quotaDecision(row, clock()), history: canManage || row.actorId === authority.actor.id ? row.history : [],
          bindings: workers.filter(worker => worker.quotaId === row.id && worker.actorId === row.actorId && (canManage || worker.actorId === authority.actor.id))
            .slice(0, 100).map(worker => ({ id: worker.id, nodeId: worker.nodeId, model: worker.model, canExecute: worker.canExecute,
              online: !worker.stoppedAt && clock().getTime() - worker.heartbeatAt.getTime() <= 90000,
              tasks: active.filter(task => task.workerId === worker.id) })),
          state: row.state, observedAt: row.observedAt, checkedAt: row.checkedAt, windows: row.windows, workerId: row.workerId,
          pending: !!row.refreshAt || Boolean(row.probeUntil && row.probeUntil > clock()),
          waiting: waiting.filter(item => item.result?.quotaId === row.id).map(({ result, ...item }) => ({ ...item, paused: !!result?.paused, resumable: !!result?.resumable, phase: String(result?.phase), summary: String(result?.summary) })) }));
      });
    },
    async quotaAction(db: Database, raw: z.input<typeof quotaActionSchema>) {
      const input = quotaActionSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'human') throw new AuthorizationError();
        const [initial] = 'quotaId' in input ? await tx.select().from(workerQuotaSources).where(eq(workerQuotaSources.id, input.quotaId)) : await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!initial) throw new NotFoundError('Quota record not found');
        await requireResource(tx, authority, 'project', initial.projectId, 'project.manage');
        await lockProject(tx, initial.projectId);
        if ('quotaId' in input) {
          const [source] = await tx.select().from(workerQuotaSources).where(eq(workerQuotaSources.id, initial.id)).for('update');
          if (!source) throw new NotFoundError('Quota source not found');
          if (input.action === 'refresh') {
            if (source.refreshAt || (source.probeUntil && source.probeUntil > clock())) return { changed: false };
            await tx.update(workerQuotaSources).set({ refreshAt: clock() }).where(eq(workerQuotaSources.id, source.id));
          } else if (input.action === 'setPaused') {
            await tx.update(workerQuotaSources).set({ paused: input.paused }).where(eq(workerQuotaSources.id, source.id));
          } else {
            const reserves = { ...source.reserves };
            if (input.percent === null) delete reserves[input.minutes];
            else {
              if (source.kind === 'cockpit_api' || !source.windows.some(w => w.minutes === input.minutes && w.remaining !== null))
                throw new ValidationError('A verified allowance window is required');
              reserves[input.minutes] = input.percent;
            }
            await tx.update(workerQuotaSources).set({ reserves }).where(eq(workerQuotaSources.id, source.id));
          }
        } else {
          const [attempt] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId)).for('update');
          if (attempt?.status !== 'attention' || attempt.result?.outcome !== 'quota') throw new ConflictError('Quota wait already ended', 0);
          await requireResource(tx, authority, 'task', attempt.taskId, 'resource.write');
          if (input.action === 'resume' && !attempt.result.resumable) throw new ConflictError('Inspect interrupted execution first', 0);
          const stop = input.action === 'cancel' || input.action === 'takeover';
          await tx.update(workerAttempts).set({ status: stop ? 'resolved' : 'attention', result: { ...attempt.result, paused: input.action !== 'resume', decision: input.action } }).where(eq(workerAttempts.id, attempt.id));
          if (input.action === 'takeover') {
            const [updated] = await tx.update(tasks).set({ assigneeType: 'human', assignee: authority.actor.id, version: sql`${tasks.version} + 1`, updatedAt: clock() }).where(and(eq(tasks.id, attempt.taskId), eq(tasks.status, 'in_progress'))).returning();
            if (!updated) throw new ConflictError('Task changed', 0);
          }
        }
        await tx.insert(activityLog).values({ entityType: 'project', entityId: initial.projectId, actorId: authority.actor.id, actorType: authority.actor.type, action: 'worker_quota_' + input.action, metadata: input });
        return { changed: true };
      });
    },
    async listGitDeliveries(db: Database, projectId: string, attemptId?: string) {
      z.string().uuid().parse(projectId);
      if (attemptId) z.string().uuid().parse(attemptId);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'human') throw new AuthorizationError();
        await requireResource(tx, authority, 'project', projectId, 'project.manage');
        return tx.select({ delivery: thinGitDeliveries }).from(thinGitDeliveries)
          .innerJoin(repositories, eq(repositories.id, thinGitDeliveries.repositoryId))
          .where(and(eq(thinGitDeliveries.projectId, projectId), attemptId ? eq(thinGitDeliveries.attemptId, attemptId) : undefined, repositoryPredicate(authority)))
          .orderBy(desc(thinGitDeliveries.updatedAt)).limit(100).then(rows => rows.map(row => row.delivery));
      });
    },
    async reconcileGitDelivery(db: Database, raw: z.input<typeof workerGitReconcileSchema>) {
      const input = workerGitReconcileSchema.parse(raw);
      const inspect = (before?: { delivery: typeof thinGitDeliveries.$inferSelect; repository: typeof repositories.$inferSelect; attemptId: string }) => transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'human') throw new AuthorizationError();
        const [existing] = await tx.select().from(thinGitDeliveries).where(eq(thinGitDeliveries.id, input.deliveryId));
        if (!existing) throw new NotFoundError('Delivery not found');
        await requireResource(tx, authority, 'project', existing.projectId, 'project.manage');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin') throw new ValidationError('Thin worker mode is not enabled');
        const [initialAttempt] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, existing.attemptId));
        if (!initialAttempt) throw new NotFoundError('Attempt not found');
        await tx.select().from(requirements).where(eq(requirements.id, initialAttempt.requirementId)).for('update');
        await tx.select().from(tasks).where(eq(tasks.id, initialAttempt.taskId)).for('update');
        const [attempt] = await tx.select({ id: workerAttempts.id, live: sql<boolean>`${workerAttempts.status} = 'running' AND ${workerAttempts.expiresAt} > clock_timestamp()` }).from(workerAttempts).where(eq(workerAttempts.id, existing.attemptId)).for('update');
        const [delivery] = await tx.select().from(thinGitDeliveries).where(eq(thinGitDeliveries.id, existing.id)).for('update');
        if (!attempt || attempt.live || !delivery || !['pushing', 'uncertain', 'confirmed'].includes(delivery.state)) throw new ConflictError('Only an expired or finished submitted delivery can be reconciled', 0);
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, delivery.repositoryId), repositoryPredicate(authority))).for('share');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, initialAttempt.requirementId), eq(requirementRepositories.repositoryId, delivery.repositoryId))).for('share');
        if (!repository || repository.status !== 'active' || (delivery.purpose === 'integration' ? link?.baseBranch : link?.workingBranch) !== delivery.targetBranch) throw new ConflictError('Repository or target changed', 0);
        if (delivery.purpose === 'integration') {
          const [accepted] = delivery.acceptanceAttemptId ? await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, delivery.acceptanceAttemptId), eq(workerAttempts.status, 'completed'))).for('share') : [];
          const [snapshot] = accepted ? await tx.select().from(workerAcceptanceSnapshots).where(and(eq(workerAcceptanceSnapshots.attemptId, accepted.id), eq(workerAcceptanceSnapshots.repositoryId, delivery.repositoryId))).for('share') : [];
          if (!accepted || accepted.result?.acceptanceDecision !== 'accept' || accepted.result.outcome !== 'done' || !snapshot || snapshot.commit !== delivery.acceptedCommit || snapshot.branch !== delivery.sourceBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository) || link?.workingBranch !== delivery.sourceBranch) throw new ConflictError('Accepted integration provenance changed', 0);
        }
        if (before && (attempt.id !== before.attemptId || delivery.repositoryId !== before.delivery.repositoryId || delivery.targetBranch !== before.delivery.targetBranch || delivery.expectedHead !== before.delivery.expectedHead || delivery.proposedHead !== before.delivery.proposedHead || delivery.purpose !== before.delivery.purpose || delivery.acceptedCommit !== before.delivery.acceptedCommit || delivery.acceptanceAttemptId !== before.delivery.acceptanceAttemptId || delivery.sourceBranch !== before.delivery.sourceBranch || gitRepositoryIdentity(repository) !== gitRepositoryIdentity(before.repository))) throw new ConflictError('Delivery evidence changed', 0);
        if (before && delivery.state !== 'confirmed') {
          const [updated] = await tx.update(thinGitDeliveries).set({ state: 'confirmed', updatedAt: sql`clock_timestamp()` }).where(eq(thinGitDeliveries.id, delivery.id)).returning();
          await tx.insert(activityLog).values({ entityType: 'task', entityId: initialAttempt.taskId, action: 'worker_git_delivery_reconciled', actorId: authority.actor.id, actorType: authority.actor.type, metadata: { deliveryId: delivery.id, attemptId: attempt.id, reason: safeText(input.reason, 2000) } });
          return { delivery: updated!, repository, attemptId: attempt.id };
        }
        return { delivery, repository, attemptId: attempt.id };
      });
      const before = await inspect();
      if (before.delivery.state === 'confirmed') return before.delivery;
      await verifyTrustedGitAncestry(before.repository, before.delivery.expectedHead, before.delivery.proposedHead, { fetch: options.forgeFetch });
      if (before.delivery.purpose === 'integration') {
        if (!before.delivery.acceptedCommit) throw new ValidationError('Accepted commit is unavailable');
        await verifyTrustedGitAncestry(before.repository, before.delivery.acceptedCommit, before.delivery.proposedHead, { fetch: options.forgeFetch });
      }
      await readTrustedDirectMerge(before.repository, before.delivery.targetBranch, before.delivery.proposedHead, { fetch: options.forgeFetch });
      return (await inspect(before)).delivery;
    },
    async abandonPreparedGitDelivery(db: Database, raw: z.input<typeof workerGitAbandonPreparedSchema>) {
      const input = workerGitAbandonPreparedSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'human') throw new AuthorizationError();
        const [existing] = await tx.select().from(thinGitDeliveries).where(eq(thinGitDeliveries.id, input.deliveryId));
        if (!existing) throw new NotFoundError('Delivery not found');
        await requireResource(tx, authority, 'project', existing.projectId, 'project.manage');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin') throw new ValidationError('Thin worker mode is not enabled');
        const [initialAttempt] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, existing.attemptId));
        if (!initialAttempt) throw new NotFoundError('Attempt not found');
        await tx.select().from(requirements).where(eq(requirements.id, initialAttempt.requirementId)).for('update');
        await tx.select().from(tasks).where(eq(tasks.id, initialAttempt.taskId)).for('update');
        const [attempt] = await tx.select({ id: workerAttempts.id, live: sql<boolean>`${workerAttempts.status} = 'running' AND ${workerAttempts.expiresAt} > clock_timestamp()` }).from(workerAttempts).where(eq(workerAttempts.id, existing.attemptId)).for('update');
        const [delivery] = await tx.select().from(thinGitDeliveries).where(eq(thinGitDeliveries.id, existing.id)).for('update');
        if (!attempt || attempt.live || !delivery || delivery.state !== 'prepared') throw new ConflictError('Only a stopped attempt with an unstarted push can release this delivery', 0);
        const [updated] = await tx.update(thinGitDeliveries).set({ state: 'abandoned', updatedAt: sql`clock_timestamp()` }).where(eq(thinGitDeliveries.id, delivery.id)).returning();
        await tx.insert(activityLog).values({ entityType: 'task', entityId: initialAttempt.taskId, action: 'worker_git_preparation_abandoned', actorId: authority.actor.id, actorType: authority.actor.type, metadata: { deliveryId: delivery.id, attemptId: attempt.id, reason: safeText(input.reason, 2000) } });
        return updated!;
      });
    },
    async confirmGitDelivery(db: Database, raw: z.input<typeof workerGitConfirmSchema>) {
      const input = workerGitConfirmSchema.parse(raw);
      const [initialDelivery] = await db.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.id, input.deliveryId), eq(thinGitDeliveries.attemptId, input.attemptId)));
      const verifyIntegration = async () => {
        if (initialDelivery?.purpose !== 'integration') return;
        const inputs = await createThinWorkerService(context, options).integrationInputs(db, { attemptId: input.attemptId, workerId: input.workerId, token: input.token });
        const source = inputs.sources.find(item => item.repositoryId === initialDelivery.repositoryId);
        if (!source || inputs.acceptanceAttemptId !== initialDelivery.acceptanceAttemptId || source.sourceCommit !== initialDelivery.acceptedCommit || source.sourceBranch !== initialDelivery.sourceBranch || source.targetBranch !== initialDelivery.targetBranch) throw new ConflictError('Accepted integration inputs changed', inputs.planRevision);
      };
      await verifyIntegration();
      const inspect = () => transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, existing.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        if (!attempt || !requirement || !task || task.status !== 'in_progress' || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Attempt or plan is no longer current', requirement?.planRevision ?? 0);
        const [delivery] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.id, input.deliveryId), eq(thinGitDeliveries.attemptId, attempt.id))).for('update');
        if (!delivery) throw new NotFoundError('Delivery not found');
        if (!['pushing', 'uncertain', 'confirmed'].includes(delivery.state)) throw new ConflictError('Delivery has not been submitted', requirement.planRevision);
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, delivery.repositoryId), repositoryPredicate(authority))).for('share');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, requirement.id), eq(requirementRepositories.repositoryId, delivery.repositoryId))).for('share');
        if (!repository || repository.status !== 'active' || (delivery.purpose === 'integration' ? link?.baseBranch : link?.workingBranch) !== delivery.targetBranch) throw new ConflictError('Repository or target changed', requirement.planRevision);
        return { delivery, repository, taskId: attempt.taskId, requirementId: attempt.requirementId, revision: requirement.planRevision };
      });
      const before = await inspect();
      if (before.delivery.state === 'confirmed') return before.delivery;
      await verifyTrustedGitAncestry(before.repository, before.delivery.expectedHead, before.delivery.proposedHead, { fetch: options.forgeFetch });
      if (before.delivery.purpose === 'integration') {
        if (!before.delivery.acceptedCommit) throw new ValidationError('Accepted commit is unavailable');
        await verifyTrustedGitAncestry(before.repository, before.delivery.acceptedCommit, before.delivery.proposedHead, { fetch: options.forgeFetch });
      }
      await readTrustedDirectMerge(before.repository, before.delivery.targetBranch, before.delivery.proposedHead, { fetch: options.forgeFetch });
      await verifyIntegration();
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        await requireResource(tx, authority, 'task', before.taskId, 'execution.run');
        const project = await lockProject(tx, before.delivery.projectId);
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, before.requirementId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (!attempt || project.workerMode !== 'thin' || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id || attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token) || attempt.taskId !== before.taskId || attempt.requirementId !== before.requirementId) throw new AuthorizationError();
        await requireResource(tx, authority, 'task', attempt.taskId, 'resource.write');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, attempt.taskId)).for('update');
        const [delivery] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.id, input.deliveryId), eq(thinGitDeliveries.attemptId, attempt.id))).for('update');
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, before.repository.id), repositoryPredicate(authority))).for('share');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, attempt.requirementId), eq(requirementRepositories.repositoryId, before.repository.id))).for('share');
        if (!requirement || !task || task.status !== 'in_progress' || requirement.planRevision !== attempt.planRevision || requirement.planRevision !== before.revision || !['approved', 'in_progress'].includes(requirement.status) || !repository || repository.status !== 'active' || gitRepositoryIdentity(repository) !== gitRepositoryIdentity(before.repository) || (before.delivery.purpose === 'integration' ? link?.baseBranch : link?.workingBranch) !== before.delivery.targetBranch || !delivery || delivery.expectedHead !== before.delivery.expectedHead || delivery.proposedHead !== before.delivery.proposedHead || delivery.targetBranch !== before.delivery.targetBranch || delivery.purpose !== before.delivery.purpose || delivery.acceptedCommit !== before.delivery.acceptedCommit || delivery.acceptanceAttemptId !== before.delivery.acceptanceAttemptId || delivery.sourceBranch !== before.delivery.sourceBranch || !['pushing', 'uncertain', 'confirmed'].includes(delivery.state)) throw new ConflictError('Delivery authority or evidence changed', requirement?.planRevision ?? 0);
        if (delivery.purpose === 'integration') {
          const unfinished = await integrationBlocked(tx, task.id, requirement.id);
          const [accepted] = delivery.acceptanceAttemptId ? await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, delivery.acceptanceAttemptId), eq(workerAttempts.status, 'completed'), eq(workerAttempts.planRevision, requirement.planRevision))).for('share') : [];
          const [acceptedTask] = accepted ? await tx.select().from(tasks).where(eq(tasks.id, accepted.taskId)).for('share') : [];
          const [dependency] = accepted ? await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, accepted.taskId), eq(taskDependencies.type, 'blocks'))).for('share') : [];
          const [snapshot] = accepted ? await tx.select().from(workerAcceptanceSnapshots).where(and(eq(workerAcceptanceSnapshots.attemptId, accepted.id), eq(workerAcceptanceSnapshots.repositoryId, delivery.repositoryId))).for('share') : [];
          if (unfinished || !task.tags?.includes('worker:integration') || !acceptedTask || acceptedTask.status !== 'done' || acceptedTask.requirementId !== requirement.id || !acceptedTask.tags?.includes('worker:acceptance') || !accepted || accepted.result?.acceptanceDecision !== 'accept' || accepted.result.outcome !== 'done' || !dependency || !snapshot || snapshot.commit !== delivery.acceptedCommit || snapshot.branch !== delivery.sourceBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository) || link?.workingBranch !== delivery.sourceBranch) throw new ConflictError('Accepted integration inputs changed', requirement.planRevision);
        }
        if (delivery.state === 'confirmed') return delivery;
        const [updated] = await tx.update(thinGitDeliveries).set({ state: 'confirmed', updatedAt: sql`clock_timestamp()` }).where(eq(thinGitDeliveries.id, delivery.id)).returning();
        return updated!;
      });
    },
    async transitionGitDelivery(db: Database, raw: z.input<typeof workerGitTransitionSchema>) {
      const input = workerGitTransitionSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, existing.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        if (!attempt || !requirement || !task || task.status !== 'in_progress' || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Attempt or plan is no longer current', requirement?.planRevision ?? 0);
        const [delivery] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.id, input.deliveryId), eq(thinGitDeliveries.attemptId, attempt.id))).for('update');
        if (!delivery) throw new NotFoundError('Delivery not found');
        if (input.event === 'start_push') await assertReviews(tx, task.id);
        if (delivery.purpose === 'integration' && input.event === 'start_push') throw new ValidationError('Version branch push authorization is not yet available');
        // A replayed start response cannot authorize another external push: the first response may have been lost after the caller proceeded.
        if ((input.event === 'start_push' && delivery.state === 'pushing') || (input.event === 'response_lost' && delivery.state === 'uncertain')) return { delivery, shouldPush: false };
        let state: ReturnType<typeof advanceGitDelivery>;
        try { state = advanceGitDelivery(delivery.state, input.event); }
        catch { throw new ConflictError('Delivery state changed', requirement.planRevision); }
        const [updated] = await tx.update(thinGitDeliveries).set({ state, updatedAt: sql`clock_timestamp()` }).where(eq(thinGitDeliveries.id, delivery.id)).returning();
        return { delivery: updated!, shouldPush: input.event === 'start_push' };
      });
    },
    async authorizeIntegrationPush(db: Database, raw: z.input<typeof workerGitConfirmSchema>) {
      const input = workerGitConfirmSchema.parse(raw);
      const [existing] = await db.select().from(thinGitDeliveries).where(eq(thinGitDeliveries.id, input.deliveryId));
      if (!existing || existing.attemptId !== input.attemptId || existing.purpose !== 'integration') throw new NotFoundError('Delivery not found');
      await createThinWorkerService(context, options).prepareIntegrationDelivery(db, { attemptId: input.attemptId, workerId: input.workerId, token: input.token, operationKey: existing.operationKey, repositoryId: existing.repositoryId, expectedHead: existing.expectedHead, proposedHead: existing.proposedHead });
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [original] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!original) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', original.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', original.taskId, 'resource.write');
        const project = await lockProject(tx, original.projectId);
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, original.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, original.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, original.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        const [delivery] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.id, input.deliveryId), eq(thinGitDeliveries.attemptId, original.id))).for('update');
        if (project.workerMode !== 'thin' || !attempt || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id || attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token)) throw new AuthorizationError();
        if (!requirement || !task || task.status !== 'in_progress' || !task.tags?.includes('worker:integration') || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status) || !delivery || delivery.purpose !== 'integration' || delivery.operationKey !== existing.operationKey || delivery.acceptanceAttemptId !== existing.acceptanceAttemptId || delivery.acceptedCommit !== existing.acceptedCommit || delivery.sourceBranch !== existing.sourceBranch || delivery.targetBranch !== existing.targetBranch || delivery.expectedHead !== existing.expectedHead || delivery.proposedHead !== existing.proposedHead) throw new ConflictError('Integration delivery changed', requirement?.planRevision ?? 0);
        const unfinished = await integrationBlocked(tx, task.id, requirement.id);
        const [accepted] = delivery.acceptanceAttemptId ? await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, delivery.acceptanceAttemptId), eq(workerAttempts.status, 'completed'), eq(workerAttempts.planRevision, requirement.planRevision))).for('share') : [];
        const [acceptedTask] = accepted ? await tx.select().from(tasks).where(eq(tasks.id, accepted.taskId)).for('share') : [];
        const [dependency] = accepted ? await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, accepted.taskId), eq(taskDependencies.type, 'blocks'))).for('share') : [];
        const [snapshot] = accepted ? await tx.select().from(workerAcceptanceSnapshots).where(and(eq(workerAcceptanceSnapshots.attemptId, accepted.id), eq(workerAcceptanceSnapshots.repositoryId, delivery.repositoryId))).for('share') : [];
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, delivery.repositoryId), repositoryPredicate(authority))).for('share');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, requirement.id), eq(requirementRepositories.repositoryId, delivery.repositoryId))).for('share');
        if (unfinished || !acceptedTask || acceptedTask.status !== 'done' || acceptedTask.requirementId !== requirement.id || !acceptedTask.tags?.includes('worker:acceptance') || !accepted || accepted.result?.acceptanceDecision !== 'accept' || accepted.result.outcome !== 'done' || !dependency || !snapshot || !repository || repository.status !== 'active' || snapshot.commit !== delivery.acceptedCommit || snapshot.branch !== delivery.sourceBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository) || link?.workingBranch !== delivery.sourceBranch || link.baseBranch !== delivery.targetBranch) throw new ConflictError('Accepted integration inputs changed', requirement.planRevision);
        if (delivery.state === 'pushing') return { delivery, shouldPush: false };
        if (delivery.state !== 'prepared') throw new ConflictError('Integration delivery state changed', requirement.planRevision);
        const [updated] = await tx.update(thinGitDeliveries).set({ state: 'pushing', updatedAt: sql`clock_timestamp()` }).where(eq(thinGitDeliveries.id, delivery.id)).returning();
        const [live] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!live) throw new ConflictError('Integration attempt expired before push authorization', requirement.planRevision);
        return { delivery: updated!, shouldPush: true };
      });
    },
    async prepareIntegrationDelivery(db: Database, raw: z.input<typeof workerIntegrationPrepareSchema>) {
      const input = workerIntegrationPrepareSchema.parse(raw);
      const verified = await createThinWorkerService(context, options).integrationInputs(db, { attemptId: input.attemptId, workerId: input.workerId, token: input.token });
      const source = verified.sources.find(item => item.repositoryId === input.repositoryId);
      if (!source) throw new ValidationError('Repository is not part of accepted integration');
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (project.workerMode !== 'thin' || !attempt || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id || attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token)) throw new AuthorizationError();
        if (!requirement || !task || task.status !== 'in_progress' || !task.tags?.includes('worker:integration') || requirement.planRevision !== attempt.planRevision || requirement.planRevision !== verified.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Integration attempt or plan changed', requirement?.planRevision ?? 0);
        const unfinished = await integrationBlocked(tx, task.id, requirement.id);
        const [dependency] = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, verified.acceptanceTaskId), eq(taskDependencies.type, 'blocks'))).for('share');
        const [accepted] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, verified.acceptanceAttemptId), eq(workerAttempts.status, 'completed'), eq(workerAttempts.planRevision, requirement.planRevision))).for('share');
        const [acceptedTask] = await tx.select().from(tasks).where(eq(tasks.id, verified.acceptanceTaskId)).for('share');
        const [snapshot] = await tx.select().from(workerAcceptanceSnapshots).where(and(eq(workerAcceptanceSnapshots.attemptId, verified.acceptanceAttemptId), eq(workerAcceptanceSnapshots.repositoryId, input.repositoryId))).for('share');
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, input.repositoryId), repositoryPredicate(authority))).for('share');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, requirement.id), eq(requirementRepositories.repositoryId, input.repositoryId))).for('share');
        if (unfinished || !dependency || !acceptedTask || acceptedTask.status !== 'done' || acceptedTask.requirementId !== requirement.id || !acceptedTask.tags?.includes('worker:acceptance') || !accepted || accepted.taskId !== acceptedTask.id || accepted.result?.acceptanceDecision !== 'accept' || accepted.result.outcome !== 'done' || !snapshot || !repository || repository.status !== 'active' || snapshot.commit !== source.sourceCommit || snapshot.branch !== source.sourceBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository) || link?.workingBranch !== source.sourceBranch || link.baseBranch !== source.targetBranch) throw new ConflictError('Accepted integration inputs changed', requirement.planRevision);
        const [prior] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.projectId, project.id), eq(thinGitDeliveries.operationKey, input.operationKey)));
        if (prior) {
          if (prior.purpose !== 'integration' || prior.attemptId !== attempt.id || prior.repositoryId !== input.repositoryId || prior.targetBranch !== source.targetBranch || prior.expectedHead !== input.expectedHead || prior.proposedHead !== input.proposedHead || prior.acceptedCommit !== source.sourceCommit || prior.acceptanceAttemptId !== verified.acceptanceAttemptId) throw new ConflictError('Delivery operation key was already used', requirement.planRevision);
          return prior;
        }
        if (source.confirmed) throw new ConflictError('This accepted version is already integrated', requirement.planRevision);
        const [active] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.repositoryId, input.repositoryId), eq(thinGitDeliveries.targetBranch, source.targetBranch), sql`${thinGitDeliveries.state} IN ('prepared', 'pushing', 'uncertain')`));
        if (active) throw new ConflictError('Branch delivery is occupied or requires inspection', requirement.planRevision);
        const [delivery] = await tx.insert(thinGitDeliveries).values({ projectId: project.id, repositoryId: input.repositoryId, attemptId: attempt.id, operationKey: input.operationKey, targetBranch: source.targetBranch, expectedHead: input.expectedHead, proposedHead: input.proposedHead, purpose: 'integration', acceptanceAttemptId: verified.acceptanceAttemptId, acceptedCommit: source.sourceCommit, sourceBranch: source.sourceBranch, state: 'prepared' }).returning();
        const [live] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!live) throw new ConflictError('Integration attempt expired before preparation', requirement.planRevision);
        return delivery!;
      });
    },
    async prepareGitDelivery(db: Database, raw: z.input<typeof workerGitPrepareSchema>) {
      const input = workerGitPrepareSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, existing.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        if (!attempt || !requirement || !task || task.status !== 'in_progress' || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Attempt or plan is no longer current', requirement?.planRevision ?? 0);
        await assertReviews(tx, task.id);
        if (task.review || task.tags?.includes('worker:acceptance')) throw new ValidationError('Reviewers cannot publish implementation changes');
        if (task.tags?.includes('worker:collect')) await verifyCollection(tx, authority, task, attempt);
        if (task.tags?.includes('worker:integration')) throw new ValidationError('Integration tasks cannot prepare task-branch deliveries');
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, input.repositoryId), repositoryPredicate(authority))).for('share');
        if (!repository) throw new NotFoundError('Resource not found');
        if (repository.status !== 'active') throw new ValidationError('Repository is archived');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, requirement.id), eq(requirementRepositories.repositoryId, input.repositoryId))).for('share');
        const preview = resolveExecution(task, requirement, link ? [link] : []);
        if (preview.mode !== 'git' || preview.submission !== 'push' || preview.blocker || (preview.repositoryId && preview.repositoryId !== input.repositoryId))
          throw new ValidationError('Execution settings do not authorize this Git delivery');
        if (!link?.workingBranch || link.workingBranch !== input.targetBranch) throw new ValidationError('Target must be the configured requirement branch');
        const [prior] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.projectId, project.id), eq(thinGitDeliveries.operationKey, input.operationKey)));
        if (prior) {
          if (prior.attemptId !== attempt.id || prior.repositoryId !== input.repositoryId || prior.targetBranch !== input.targetBranch || prior.expectedHead !== input.expectedHead || prior.proposedHead !== input.proposedHead) throw new ConflictError('Delivery operation key was already used', requirement.planRevision);
          return prior;
        }
        const [active] = await tx.select().from(thinGitDeliveries).where(and(eq(thinGitDeliveries.repositoryId, input.repositoryId), eq(thinGitDeliveries.targetBranch, input.targetBranch), sql`${thinGitDeliveries.state} IN ('prepared', 'pushing', 'uncertain')`));
        if (active) throw new ConflictError('Branch delivery is occupied or requires inspection', requirement.planRevision);
        const [delivery] = await tx.insert(thinGitDeliveries).values({ projectId: project.id, repositoryId: input.repositoryId, attemptId: attempt.id, operationKey: input.operationKey, targetBranch: input.targetBranch, expectedHead: input.expectedHead, proposedHead: input.proposedHead, state: 'prepared' }).returning();
        return delivery!;
      });
    },
    async presence(db: Database, raw: z.input<typeof workerPresenceSchema>) {
      const input = workerPresenceSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        await requireResource(tx, authority, 'project', input.projectId, 'execution.run');
        const project = await lockProject(tx, input.projectId);
        if (project.workerMode !== 'thin') throw new ValidationError('Thin worker mode is not enabled');
        const activity = input.activity ?? 'unknown';
        const activityReason = input.reason ? safeText(input.reason, 1000) : null;
        const retryAt = input.retryAt ? new Date(input.retryAt) : null;
        const [row] = await tx.insert(thinWorkers).values({ id: input.workerId, projectId: input.projectId, actorId: authority.actor.id, credentialId: context.credential.id, nodeId: input.nodeId, capabilities: input.capabilities, activity, activityReason, retryAt }).onConflictDoUpdate({ target: thinWorkers.id, set: { heartbeatAt: sql`clock_timestamp()`, stoppedAt: null, capabilities: input.capabilities, activity, activityChangedAt: sql`CASE WHEN ${thinWorkers.activity} IS DISTINCT FROM ${activity} THEN clock_timestamp() ELSE ${thinWorkers.activityChangedAt} END`, activityReason, retryAt }, setWhere: and(eq(thinWorkers.projectId, input.projectId), eq(thinWorkers.actorId, authority.actor.id), eq(thinWorkers.credentialId, context.credential.id), eq(thinWorkers.nodeId, input.nodeId)) }).returning();
        if (!row) throw new ConflictError('Worker identity belongs to another registration', 0);
        return { workerId: row.id, nodeId: row.nodeId, heartbeatAt: row.heartbeatAt };
      });
    },
    async stopPresence(db: Database, raw: z.input<typeof workerPresenceSchema>) {
      const input = workerPresenceSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        await requireResource(tx, authority, 'project', input.projectId, 'execution.run');
        const [row] = await tx.update(thinWorkers).set({ stoppedAt: sql`clock_timestamp()` }).where(and(eq(thinWorkers.id, input.workerId), eq(thinWorkers.projectId, input.projectId), eq(thinWorkers.nodeId, input.nodeId), eq(thinWorkers.actorId, authority.actor.id), eq(thinWorkers.credentialId, context.credential.id))).returning();
        if (!row) throw new NotFoundError('Worker not found');
        return { stopped: true };
      });
    },
    async listWorkers(db: Database, projectId: string) {
      z.string().uuid().parse(projectId);
      return transact(db, async (tx, authority) => {
        await requireResource(tx, authority, 'project', projectId);
        const rows = await tx.select().from(thinWorkers).where(eq(thinWorkers.projectId, projectId)).orderBy(sql`${thinWorkers.heartbeatAt} DESC`).limit(100);
        return rows.map(row => ({ workerId: row.id, nodeId: row.nodeId, heartbeatAt: row.heartbeatAt, activity: row.activity, activityChangedAt: row.activityChangedAt, reason: row.activityReason, retryAt: row.retryAt, status: !row.stoppedAt && Date.now() - row.heartbeatAt.getTime() <= 90000 ? 'online' : 'offline' }));
      });
    },
    async list(db: Database, projectId: string, requirementId?: string) {
      z.string().uuid().parse(projectId);
      if (requirementId) z.string().uuid().parse(requirementId);
      return transact(db, async (tx, authority) => {
        await requireResource(tx, authority, 'project', projectId);
        const rows = await tx.select({ attempt: workerAttempts, taskTitle: tasks.title }).from(workerAttempts).innerJoin(tasks, eq(tasks.id, workerAttempts.taskId)).where(and(eq(workerAttempts.projectId, projectId), eq(tasks.projectId, projectId), requirementId ? eq(workerAttempts.requirementId, requirementId) : undefined, taskResourcePredicate(authority))).orderBy(sql`${workerAttempts.createdAt} DESC`).limit(100);
        return rows.map(({ attempt: row, taskTitle }) => ({ ...publicAttempt(row), taskTitle,
          canResolve: authority.actor.type === 'human' && canAccessResource(authority, { projectId }, 'project.manage'),
          effectiveStatus: row.status === 'attention' && row.result?.outcome === 'quota' ? 'waiting_quota' : row.status === 'running' && row.expiresAt <= new Date() ? 'expired' : row.status }));
      });
    },
    async setMode(db: Database, raw: z.input<typeof workerModeSchema>) {
      const input = workerModeSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'human') throw new AuthorizationError();
        await requireResource(tx, authority, 'project', input.projectId, 'project.manage');
        const project = await lockProject(tx, input.projectId);
        if (project.workerMode === input.mode) return { mode: project.workerMode };
        const [busy] = await tx.execute(sql`SELECT 1 AS busy WHERE
          EXISTS (SELECT 1 FROM ${requirementClaims} rc JOIN ${requirements} r ON r.id = rc.requirement_id WHERE r.project_id = ${input.projectId}) OR
          EXISTS (SELECT 1 FROM ${taskClaims} tc JOIN ${tasks} t ON t.id = tc.task_id WHERE t.project_id = ${input.projectId}) OR
          EXISTS (SELECT 1 FROM ${tasks} t WHERE t.project_id = ${input.projectId} AND t.status = 'in_progress') OR
          EXISTS (SELECT 1 FROM ${executionControls} ec JOIN ${requirements} r ON r.id = ec.requirement_id WHERE ec.project_id = ${input.projectId} AND ec.phase NOT IN ('resumed', 'manual') AND NOT (ec.phase = 'blocked' AND r.status = 'draft')) OR
          EXISTS (SELECT 1 FROM ${thinGitDeliveries} gd WHERE gd.project_id = ${input.projectId} AND gd.state IN ('prepared', 'pushing', 'uncertain')) OR
          EXISTS (SELECT 1 FROM ${workerAttempts} wa WHERE wa.project_id = ${input.projectId} AND wa.status IN ('running', 'attention'))`) as unknown as Array<{ busy: number }>;
        if (busy) throw new ValidationError('Drain claims and resolve interrupted or uncertain work before changing worker mode');
        await tx.update(projects).set({ workerMode: input.mode }).where(eq(projects.id, input.projectId));
        await tx.insert(activityLog).values({ entityType: 'project', entityId: input.projectId, action: 'worker_mode_changed', actorId: authority.actor.id, actorType: authority.actor.type, metadata: { from: project.workerMode, to: input.mode, inspection: safeText(input.inspection, 2000) } });
        return { mode: input.mode };
      });
    },
    async acquire(db: Database, raw: z.input<typeof workerAcquireSchema>) {
      const input = workerAcquireSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        requireWorker(authority);
        await requireResource(tx, authority, 'project', input.projectId, 'execution.run');
        await requireResource(tx, authority, 'project', input.projectId, 'resource.write');
        const project = await lockProject(tx, input.projectId);
        if (project.workerMode !== 'thin') throw new ValidationError('Thin worker mode is not enabled');
        return acquireTask(tx, authority, input);
      });
    },
    async claimTaskById(db: Database, taskId: string, raw: z.input<typeof claimTaskByIdSchema>) {
      const input = claimTaskByIdSchema.parse(raw);
      return withAuthority(db, async (tx, authority) => {
        const scope = await requireResource(tx, authority, 'task', taskId, 'resource.write');
        const project = scope.projectId ? await lockProject(tx, scope.projectId) : null;
        if (!project || project.workerMode !== 'thin') {
          const actor = { id: authority.actor.id, type: authority.actor.type };
          return createResourceServices(context).claimService.claimTask(tx, taskId, actor, input.durationMinutes);
        }
        requireWorker(authority);
        await requireResource(tx, authority, 'project', project.id, 'execution.run');
        await requireResource(tx, authority, 'project', project.id, 'resource.write');
        return acquireTask(tx, authority, {
          projectId: project.id,
          taskId,
          workerId: randomUUID(),
          nodeId: input.nodeId ?? 'external-agent',
          model: input.model,
          durationSeconds: input.durationMinutes === undefined ? 120 : Math.min(input.durationMinutes * 60, 900),
        });
      });
    },
    async reportUsage(db: Database, raw: z.input<typeof workerUsageSchema>) {
      const input = workerUsageSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, existing.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (!attempt || !task || !requirement || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Usage attempt expired or plan changed', requirement?.planRevision ?? 0);
        const report = await persistWorkerUsage(tx, { ...input, projectId: attempt.projectId, requirementId: attempt.requirementId, taskId: attempt.taskId, actorId: authority.actor.id, planRevision: attempt.planRevision, phase: task.tags?.includes('worker:acceptance') ? 'review' : task.tags?.includes('worker:integration') ? 'integration' : 'execution' });
        const [live] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!live) throw new ConflictError('Usage attempt expired before persistence', requirement.planRevision);
        return report;
      });
    },
    async receipt(db: Database, raw: z.input<typeof workerReceiptSchema>) {
      const input = workerReceiptSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        requireWorker(authority);
        const attempt = await tx.query.workerAttempts.findFirst({ where: eq(workerAttempts.id, input.attemptId) });
        if (!attempt || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id ||
            attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token)) throw new AuthorizationError();
        await requireResource(tx, authority, 'task', attempt.taskId, 'execution.run');
        if (attempt.resultKey === input.resultKey) {
          const task = await tx.query.tasks.findFirst({ where: eq(tasks.id, attempt.taskId), columns: { status: true } });
          return { committed: true, task };
        }
        if (attempt.status !== 'running' || attempt.expiresAt <= clock()) throw new ConflictError('Lease no longer current', attempt.planRevision);
        return { committed: false };
      });
    },
    async heartbeat(db: Database, raw: z.input<typeof workerHeartbeatSchema>) {
      const input = workerHeartbeatSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin') throw new AuthorizationError();
        const [updated] = await tx.update(workerAttempts).set({ reconnects: sql`greatest(${workerAttempts.reconnects}, ${input.reconnects ?? 0})`, heartbeatAt: sql`clock_timestamp()`, expiresAt: sql`clock_timestamp() + ${input.durationSeconds} * interval '1 second'` }).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.workerId, input.workerId), eq(workerAttempts.tokenHash, digest(input.token)), eq(workerAttempts.actorId, authority.actor.id), eq(workerAttempts.credentialId, context.credential.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`, sql`EXISTS (SELECT 1 FROM requirements r WHERE r.id = ${workerAttempts.requirementId} AND r.plan_revision = ${workerAttempts.planRevision} AND r.status IN ('approved', 'in_progress'))`)).returning();
        if (!updated) throw new ConflictError('Attempt expired or authority changed', 0);
        return publicAttempt(updated);
      });
    },
    async integrationInputs(db: Database, raw: z.input<typeof workerFenceSchema>) {
      const input = workerFenceSchema.parse(raw);
      const inspect = () => transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        const project = await lockProject(tx, existing.projectId);
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (project.workerMode !== 'thin' || !attempt || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id || attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token)) throw new AuthorizationError();
        if (!requirement || !task || task.status !== 'in_progress' || !task.tags?.includes('worker:integration') || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Integration attempt or plan changed', requirement?.planRevision ?? 0);
        const unfinished = await integrationBlocked(tx, task.id, requirement.id);
        if (unfinished) throw new ConflictError('Requirement still has unfinished tasks', requirement.planRevision);
        const dependencies = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.type, 'blocks')));
        const candidates: Array<typeof workerAttempts.$inferSelect> = [];
        for (const dependency of dependencies) {
          await requireResource(tx, authority, 'task', dependency.dependsOnTaskId);
          const [dependencyTask] = await tx.select().from(tasks).where(eq(tasks.id, dependency.dependsOnTaskId)).for('share');
          if (!dependencyTask || dependencyTask.requirementId !== requirement.id || dependencyTask.status !== 'done') throw new ConflictError('Integration dependency is incomplete', requirement.planRevision);
          if (!dependencyTask.tags?.includes('worker:acceptance')) continue;
          const [accepted] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.taskId, dependencyTask.id), eq(workerAttempts.status, 'completed'), eq(workerAttempts.planRevision, requirement.planRevision))).orderBy(desc(workerAttempts.completedAt)).limit(1);
          if (accepted?.result?.acceptanceDecision !== 'accept' || accepted.result.outcome !== 'done')
            throw new ConflictError('Each acceptance dependency needs a current verified decision', requirement.planRevision);
          candidates.push(accepted);
        }
        if (!candidates.length) throw new ValidationError('Integration requires an accepted task dependency for the current plan');
        candidates.sort((a, b) => a.id.localeCompare(b.id));
        const acceptance = candidates[0]!;
        const requirementTasks = await tx.select().from(tasks).where(eq(tasks.requirementId, requirement.id)).for('share');
        const required = requirementTasks.filter(item => item.id !== task.id && item.id !== acceptance.taskId && item.status === 'done' && !item.tags?.includes('worker:coordinator') && !item.tags?.includes('worker:integration'));
        const acceptedDependencies = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, acceptance.taskId), eq(taskDependencies.type, 'blocks'))).for('share');
        const configured = requirementTasks.some(item => item.review && candidates.some(candidate => candidate.taskId === item.id));
        if (configured || candidates.length > 1) {
          const covered = new Set<string>();
          for (const candidate of candidates) {
            const edges = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, candidate.taskId), eq(taskDependencies.type, 'blocks')));
            for (const edge of edges) covered.add(edge.dependsOnTaskId);
          }
          if (!configured && required.some(item => !covered.has(item.id) && !candidates.some(candidate => candidate.taskId === item.id)))
            throw new ConflictError('Acceptance does not cover every completed requirement task', requirement.planRevision);
          const delivered = await tx.select({ id: workerAttempts.taskId }).from(workerAttempts)
            .innerJoin(thinGitDeliveries, eq(thinGitDeliveries.attemptId, workerAttempts.id))
            .where(and(eq(workerAttempts.requirementId, requirement.id), eq(thinGitDeliveries.purpose, 'task'), eq(thinGitDeliveries.state, 'confirmed')));
          if (delivered.some(item => !covered.has(item.id))) throw new ConflictError('Review does not cover all Git deliveries', requirement.planRevision);
        } else if (required.some(item => !acceptedDependencies.some(edge => edge.dependsOnTaskId === item.id))) throw new ConflictError('Acceptance does not cover every completed requirement task', requirement.planRevision);
        const links = await tx.select().from(requirementRepositories).where(eq(requirementRepositories.requirementId, requirement.id)).for('share');
        const preview = resolveExecution(task, requirement, links);
        if (preview.blocker || preview.submission !== 'push') throw new ConflictError(preview.blocker ?? 'Integration requires push authorization', requirement.planRevision);
        const snapshots = await tx.select().from(workerAcceptanceSnapshots).where(eq(workerAcceptanceSnapshots.attemptId, acceptance.id)).for('share');
        if (!links.length || links.length !== snapshots.length) throw new ConflictError('Accepted repository snapshots are incomplete', requirement.planRevision);
        for (const candidate of candidates.slice(1)) {
          const other = await tx.select().from(workerAcceptanceSnapshots).where(eq(workerAcceptanceSnapshots.attemptId, candidate.id)).for('share');
          if (other.length !== snapshots.length || snapshots.some(snapshot => !other.some(item => item.repositoryId === snapshot.repositoryId &&
            item.commit === snapshot.commit && item.branch === snapshot.branch && item.repositoryIdentity === snapshot.repositoryIdentity)))
            throw new ConflictError('Review snapshots disagree', requirement.planRevision);
        }
        const sources = [];
        for (const link of links) {
          const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, link.repositoryId), repositoryPredicate(authority))).for('share');
          const snapshot = snapshots.find(item => item.repositoryId === link.repositoryId);
          if (!repository || repository.status !== 'active' || !link.workingBranch || !link.baseBranch || link.workingBranch === link.baseBranch || !snapshot || snapshot.branch !== link.workingBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository)) throw new ConflictError('Accepted repository or branch configuration changed', requirement.planRevision);
          const [prior] = await tx.select({ id: thinGitDeliveries.id, commit: thinGitDeliveries.proposedHead })
            .from(thinGitDeliveries).innerJoin(workerAttempts, eq(workerAttempts.id, thinGitDeliveries.attemptId))
            .where(and(eq(workerAttempts.taskId, task.id), eq(thinGitDeliveries.purpose, 'integration'),
              eq(thinGitDeliveries.repositoryId, repository.id), eq(thinGitDeliveries.acceptanceAttemptId, acceptance.id),
              eq(thinGitDeliveries.sourceBranch, snapshot.branch), eq(thinGitDeliveries.acceptedCommit, snapshot.commit),
              eq(thinGitDeliveries.targetBranch, link.baseBranch), eq(thinGitDeliveries.state, 'confirmed')))
            .orderBy(desc(thinGitDeliveries.updatedAt)).limit(1);
          sources.push({ confirmed: prior ?? null, repositoryId: repository.id, sourceBranch: snapshot.branch, sourceCommit: snapshot.commit, targetBranch: link.baseBranch, repository });
        }
        const [live] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!live) throw new ConflictError('Integration attempt expired', requirement.planRevision);
        return { acceptanceTaskId: acceptance.taskId, acceptanceAttemptId: acceptance.id, planRevision: requirement.planRevision, sources };
      });
      const before = await inspect();
      for (const source of before.sources) {
        const head = await readTrustedBranchHead(source.repository, source.sourceBranch, { fetch: options.forgeFetch });
        if (head.commit !== source.sourceCommit) throw new ConflictError('Requirement branch changed after acceptance', before.planRevision);
        if (source.confirmed) {
          await verifyTrustedGitAncestry(source.repository, source.sourceCommit, source.confirmed.commit, { fetch: options.forgeFetch });
          await readTrustedDirectMerge(source.repository, source.targetBranch, source.confirmed.commit, { fetch: options.forgeFetch });
        }
      }
      const after = await inspect();
      const fingerprint = (value: typeof before) => canonical({ acceptanceTaskId: value.acceptanceTaskId, acceptanceAttemptId: value.acceptanceAttemptId, planRevision: value.planRevision, sources: value.sources.map(source => ({ confirmed: source.confirmed, repositoryId: source.repositoryId, sourceBranch: source.sourceBranch, sourceCommit: source.sourceCommit, targetBranch: source.targetBranch, repositoryIdentity: gitRepositoryIdentity(source.repository) })).sort((a, b) => a.repositoryId.localeCompare(b.repositoryId)) });
      if (fingerprint(before) !== fingerprint(after)) throw new ConflictError('Integration inputs changed during verification', after.planRevision);
      return { ...after, sources: after.sources.map(({ repository: _repository, ...source }) => source) };
    },
    async snapshotAcceptanceRepository(db: Database, raw: z.input<typeof workerAcceptanceSnapshotSchema>) {
      const input = workerAcceptanceSnapshotSchema.parse(raw);
      const inspect = (observed?: { repositoryIdentity: string; branch: string }) => transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (project.workerMode !== 'thin' || !attempt || attempt.actorId !== authority.actor.id || attempt.credentialId !== context.credential.id || attempt.workerId !== input.workerId || attempt.tokenHash !== digest(input.token)) throw new AuthorizationError();
        if (!requirement || !task || task.status !== 'in_progress' || !task.tags?.includes('worker:acceptance') || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Acceptance attempt or plan changed', requirement?.planRevision ?? 0);
        const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, input.repositoryId), repositoryPredicate(authority))).for('share');
        const [link] = await tx.select().from(requirementRepositories).where(and(eq(requirementRepositories.requirementId, requirement.id), eq(requirementRepositories.repositoryId, input.repositoryId))).for('share');
        if (!repository || repository.status !== 'active' || !link?.workingBranch) throw new ValidationError('Configured requirement branch is unavailable');
        const identity = gitRepositoryIdentity(repository);
        if (observed && (observed.repositoryIdentity !== identity || observed.branch !== link.workingBranch)) throw new ConflictError('Acceptance repository changed', requirement.planRevision);
        const [prior] = await tx.select().from(workerAcceptanceSnapshots).where(and(eq(workerAcceptanceSnapshots.attemptId, attempt.id), eq(workerAcceptanceSnapshots.repositoryId, repository.id)));
        if (prior && (prior.branch !== link.workingBranch || prior.commit !== input.expectedHead || prior.repositoryIdentity !== identity)) throw new ConflictError('Acceptance snapshot already fixed to another commit', requirement.planRevision);
        if (!observed || prior) return { repository, branch: link.workingBranch, snapshot: prior };
        const [snapshot] = await tx.insert(workerAcceptanceSnapshots).values({ attemptId: attempt.id, repositoryId: repository.id, branch: link.workingBranch, commit: input.expectedHead, repositoryIdentity: identity }).returning();
        const [live] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!live) throw new ConflictError('Acceptance attempt expired before snapshot commit', requirement.planRevision);
        return { repository, branch: link.workingBranch, snapshot };
      });
      const before = await inspect();
      if (before.snapshot) return before.snapshot;
      const trusted = await readTrustedBranchHead(before.repository, before.branch, { fetch: options.forgeFetch });
      if (trusted.commit !== input.expectedHead) throw new ConflictError('Acceptance workspace does not match the trusted requirement branch', 0);
      return (await inspect({ repositoryIdentity: gitRepositoryIdentity(before.repository), branch: before.branch })).snapshot!;
    },
    async inputs(db: Database, raw: z.input<typeof workerFenceSchema>) {
      const input = workerFenceSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, existing.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (!attempt || !requirement || !task || task.status !== 'in_progress' || !task.tags?.some(tag => ['worker:acceptance', 'worker:collect'].includes(tag)) || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Acceptance attempt or plan changed', requirement?.planRevision ?? 0);
        const inputs = task.tags?.includes('worker:collect') ? await verifyCollection(tx, authority, task, attempt) : await acceptanceInputs(tx, authority, task.id, attempt.planRevision);
        if (task.review) {
          const state = await reviewState(tx, task, authority);
          if (!state.ready || state.inputs.some(item => !inputs.some(i => i.taskId === item.taskId && i.outputId === item.outputId)))
            throw new ConflictError('Review evidence changed or needs resubmission', task.version);
          if (attempt.result?.reviewFingerprint && attempt.result.reviewFingerprint !== state.fingerprint)
            throw new ConflictError('Review changed during execution', task.version);
          await tx.update(workerAttempts).set({ result: { ...attempt.result, reviewFingerprint: state.fingerprint } }).where(eq(workerAttempts.id, attempt.id));
        }
        const [live] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!live) throw new ConflictError('Acceptance attempt expired', requirement.planRevision);
        return { inputs };
      });
    },
    async registerOutput(db: Database, raw: z.input<typeof workerOutputSchema>) {
      const input = workerOutputSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        await requireResource(tx, authority, 'document', input.documentId);
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (!attempt || !requirement || !task || task.status !== 'in_progress' || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Attempt or plan changed', requirement?.planRevision ?? 0);
        const [document] = await tx.select().from(documents).where(eq(documents.id, input.documentId)).for('share');
        if (!document || document.projectId !== project.id || document.form !== 'attachment' || document.createdBy !== authority.actor.id || document.createdAt < attempt.createdAt || !document.currentFileVersionId) throw new ValidationError('An attachment created by this attempt holder is required');
        const [file] = await tx.select().from(documentFileVersions).where(and(eq(documentFileVersions.id, document.currentFileVersionId), eq(documentFileVersions.documentId, document.id))).for('share');
        if (!file || file.storageBackend !== 'local' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new ValidationError('Attachment is unavailable');
        try {
          const verified = await attachmentStorage().getVerifiedObject(file.objectKey, { sha256: file.sha256, sizeBytes: file.sizeBytes });
          verified.body.destroy();
        } catch { throw new ValidationError('Attachment could not be verified'); }
        const [stillLive] = await tx.select({ id: workerAttempts.id }).from(workerAttempts).where(and(eq(workerAttempts.id, attempt.id), sql`${workerAttempts.expiresAt} > clock_timestamp()`));
        if (!stillLive) throw new ConflictError('Attempt expired', requirement.planRevision);
        const summary = safeText(input.summary, 1000);
        const [prior] = await tx.select().from(workflowOutputs).where(and(eq(workflowOutputs.workerAttemptId, attempt.id), eq(workflowOutputs.referenceId, document.id), eq(workflowOutputs.attachmentFileVersionId, file.id), eq(workflowOutputs.summary, summary)));
        if (prior) return prior;
        await tx.update(requirements).set({ workflowStateRevision: sql`${requirements.workflowStateRevision} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(requirements.id, requirement.id));
        const [output] = await tx.insert(workflowOutputs).values({ requirementId: requirement.id, taskId: task.id, workerAttemptId: attempt.id, workflowRevision: requirement.workflowRevision, planRevision: attempt.planRevision, type: 'attachment', referenceId: document.id, attachmentFileVersionId: file.id, summary, createdBy: authority.actor.id, createdByType: authority.actor.type }).returning();
        await tx.insert(activityLog).values({ entityType: 'requirement', entityId: requirement.id, action: 'workflow_output_registered', actorId: authority.actor.id, actorType: authority.actor.type, metadata: { outputId: output!.id, type: 'attachment', attemptId: attempt.id } });
        return output!;
      });
    },
    async applyPlan(db: Database, raw: z.input<typeof workerPlanSchema>) {
      const input = workerPlanSchema.parse(raw);
      return transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'project', existing.projectId, 'project.manage');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, input.attemptId), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).for('update');
        if (!attempt || !requirement || !task || task.status !== 'in_progress' || !task.tags?.includes('worker:coordinator') || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Coordinator attempt is no longer authorized', requirement?.planRevision ?? 0);
        const plan = input.plan, selected = plan.requirements[0];
        if (plan.projectId !== project.id || plan.requirements.length !== 1 || selected?.existingId !== requirement.id || plan.documents.length || plan.requirementDependencies.length || plan.documentLinks.length || plan.documentTaskLinks.length || plan.documentRequirementLinks.length || selected.dependsOn.length || selected.dependencies.length || selected.documents.length || selected.slices.length || selected.tasks.length < 1 || selected.tasks.length > 20) throw new ValidationError('Coordinator plan must contain only new tasks in its current requirement');
        const keys = new Set(selected.tasks.map(item => item.key));
        if (keys.size !== selected.tasks.length || selected.tasks.some(item => item.existingId || item.assignee || item.assigneeType || item.slice || item.branchName || item.documents.length || item.comments.length || item.notes.length)) throw new ValidationError('Coordinator plan contains unsupported task operations');
        const references = selected.tasks.flatMap(item => [...item.dependsOn, ...item.dependencies].map(dep => typeof dep === 'string' ? dep : dep.task));
        if (references.some(ref => !keys.has(ref)) || plan.taskDependencies.some(edge => !keys.has(edge.task) || !keys.has(edge.dependsOn))) throw new ValidationError('Coordinator task dependencies must stay within the new plan');
        const blockersOf = (item: typeof selected.tasks[number]) => {
          const ids = new Set([...item.dependsOn, ...item.dependencies].flatMap(dep => typeof dep === 'string' ? [dep] : dep.type === 'blocks' ? [dep.task] : []));
          for (const edge of plan.taskDependencies) if (edge.task === item.key && edge.type === 'blocks') ids.add(edge.dependsOn);
          return ids;
        };
        const acceptance = selected.tasks.filter(item => item.review?.kind === 'agent' || (!item.review && item.tags?.includes('worker:acceptance')));
        if (acceptance.some(item => !blockersOf(item).size)) throw new ValidationError('Acceptance requires blocking inputs');
        const integrations = selected.tasks.filter(item => item.tags?.includes('worker:integration'));
        const linkedRepositories = await tx.select().from(requirementRepositories).where(eq(requirementRepositories.requirementId, requirement.id));
        if (integrations.length > 1 || (integrations.length && (!linkedRepositories.length || linkedRepositories.some(link => !link.workingBranch || !link.baseBranch || link.workingBranch === link.baseBranch))))
          throw new ValidationError('Optional integration requires distinct configured source and target branches');
        const integration = integrations[0];
        if (integration) {
          const reviews = acceptance.filter(item => blockersOf(integration).has(item.key));
          if (!reviews.length) throw new ValidationError('Version integration must depend on acceptance');
          if (reviews.some(item => blockersOf(item).has(integration.key))) throw new ValidationError('Version integration must follow acceptance');
        }
        const planDigest = digest(canonical(JSON.parse(JSON.stringify({ plan, expectedRevision: input.expectedRevision }))));
        const [prior] = await tx.select().from(workerPlanReceipts).where(and(eq(workerPlanReceipts.projectId, project.id), eq(workerPlanReceipts.operationKey, input.operationKey))).for('update');
        if (prior) {
          if (prior.attemptId !== attempt.id || prior.planDigest !== planDigest) throw new ConflictError('Plan operation key was already used', requirement.planRevision);
          const [draft] = await tx.select().from(planDrafts).where(eq(planDrafts.id, prior.draftId));
          if (!draft?.receipt) throw new ConflictError('Plan receipt is unavailable', requirement.planRevision);
          return { result: draft.receipt, planRevision: prior.resultingRevision, replayed: true };
        }
        if (requirement.planRevision !== input.expectedRevision || attempt.planRevision !== input.expectedRevision) throw new ConflictError('Plan changed; inspect and replan', requirement.planRevision);
        const actor = { id: authority.actor.id, type: authority.actor.type };
        const services = createResourceServices(context);
        const draft = await createPlanDraft(tx, { plan, source: 'assistant' }, actor);
        await validatePlanDraft(tx, project.id, draft.id, actor, services);
        const applied = await applyPlanDraft(tx, project.id, draft.id, draft.revision, input.operationKey, actor, services);
        const [current] = await tx.select().from(requirements).where(eq(requirements.id, requirement.id));
        const [live] = await tx.update(workerAttempts).set({ planRevision: current!.planRevision }).where(and(eq(workerAttempts.id, attempt.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).returning();
        if (!live) throw new ConflictError('Coordinator attempt expired before plan commit', current!.planRevision);
        await tx.insert(workerPlanReceipts).values({ projectId: project.id, attemptId: attempt.id, operationKey: input.operationKey, draftId: draft.id, planDigest, resultingRevision: current!.planRevision });
        return { result: applied.result, planRevision: current!.planRevision, replayed: false };
      });
    },
    async result(db: Database, raw: z.input<typeof workerResultSchema>) {
      const input = workerResultSchema.parse(raw);
      const [preAttempt] = await db.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
      const [preTask] = preAttempt ? await db.select().from(tasks).where(eq(tasks.id, preAttempt.taskId)) : [];
      const integration = input.outcome === 'done' && preAttempt?.status === 'running' && preTask?.tags?.includes('worker:integration')
        ? await createThinWorkerService(context, options).integrationInputs(db, { attemptId: input.attemptId, workerId: input.workerId, token: input.token }) : null;
      const result = await transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'agent' || context.credential.kind !== 'api_key') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'task', existing.taskId, 'execution.run');
        await requireResource(tx, authority, 'task', existing.taskId, 'resource.write');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin' || existing.actorId !== authority.actor.id || existing.credentialId !== context.credential.id || existing.workerId !== input.workerId || existing.tokenHash !== digest(input.token)) throw new AuthorizationError();
        const [requirement] = await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId)).for('update');
        const inlineDigest = input.inlineResult ? digest(canonical(input.inlineResult)) : null;
        const result = { inputIds: attempt?.result?.inputIds, inlineDigest, checks: input.checks, targets: input.targets, outcome: input.outcome, summary: safeText(input.summary, 4000), outputId: input.outputId ?? null, acceptanceDecision: input.acceptanceDecision ?? null };
        if (attempt?.status !== 'running') {
          if ((attempt?.status !== 'resolved' || attempt.result?.acceptanceDecision === 'changes_requested') && attempt?.resultKey === input.resultKey && canonical(attempt.result?.checks) === canonical(input.checks) && canonical(attempt.result?.targets) === canonical(input.targets) && attempt.result?.outcome === result.outcome && attempt.result?.summary === result.summary && (inlineDigest ? attempt.result?.inlineDigest === inlineDigest : attempt.result?.outputId === result.outputId) && (attempt.result?.acceptanceDecision ?? null) === result.acceptanceDecision) return { attempt: publicAttempt(attempt), task };
          throw new ConflictError('Attempt already has a different result', 0);
        }
        if (!requirement || !task || task.status !== 'in_progress' || task.requirementId !== requirement.id || requirement.planRevision !== attempt.planRevision || !['approved', 'in_progress'].includes(requirement.status)) throw new ConflictError('Task or plan changed', requirement?.planRevision ?? 0);
        if (input.outcome === 'done' || input.acceptanceDecision) await assertReviews(tx, task.id);
        if (task.review && input.acceptanceDecision && (!input.outputId || !input.checks || !attempt.result?.reviewFingerprint ||
          (input.acceptanceDecision === 'accept') !== (input.outcome === 'done')))
          throw new ValidationError('Submit verified review inputs, output, checks and a consistent decision');
        if (input.outcome === 'done' && task.tags?.includes('worker:integration')) {
          if (!integration || integration.planRevision !== requirement.planRevision) throw new ConflictError('Integration evidence is unavailable', requirement.planRevision);
          const unfinished = await integrationBlocked(tx, task.id, requirement.id);
          const [accepted] = await tx.select().from(workerAttempts).where(and(eq(workerAttempts.id, integration.acceptanceAttemptId), eq(workerAttempts.status, 'completed'), eq(workerAttempts.planRevision, requirement.planRevision))).for('share');
          const [dependency] = await tx.select().from(taskDependencies).where(and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, integration.acceptanceTaskId), eq(taskDependencies.type, 'blocks'))).for('share');
          const [acceptedTask] = await tx.select().from(tasks).where(eq(tasks.id, integration.acceptanceTaskId)).for('share');
          if (unfinished || !acceptedTask || acceptedTask.status !== 'done' || acceptedTask.requirementId !== requirement.id || !acceptedTask.tags?.includes('worker:acceptance') || !accepted || accepted.taskId !== integration.acceptanceTaskId || accepted.result?.acceptanceDecision !== 'accept' || accepted.result.outcome !== 'done' || !dependency) throw new ConflictError('Accepted integration inputs changed', requirement.planRevision);
          const links = await tx.select().from(requirementRepositories).where(eq(requirementRepositories.requirementId, requirement.id)).for('share');
          const snapshots = await tx.select().from(workerAcceptanceSnapshots).where(eq(workerAcceptanceSnapshots.attemptId, accepted.id)).for('share');
          for (const source of integration.sources) {
            const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, source.repositoryId), repositoryPredicate(authority))).for('share');
            const snapshot = snapshots.find(item => item.repositoryId === source.repositoryId);
            if (!repository || repository.status !== 'active' || !snapshot || snapshot.commit !== source.sourceCommit || snapshot.branch !== source.sourceBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository)) throw new ConflictError('Accepted repository snapshot changed', requirement.planRevision);
          }
          if (links.length !== integration.sources.length || links.some(link => {
            const source = integration.sources.find(item => item.repositoryId === link.repositoryId);
            return !source || link.workingBranch !== source.sourceBranch || link.baseBranch !== source.targetBranch || !source.confirmed;
          })) throw new ConflictError('Every accepted repository requires a confirmed version delivery', requirement.planRevision);
        }
        if (input.outcome === 'done') {
          const [unresolvedDelivery] = await tx.select({ id: thinGitDeliveries.id }).from(thinGitDeliveries).where(and(eq(thinGitDeliveries.attemptId, attempt.id), sql`${thinGitDeliveries.state} IN ('prepared', 'pushing', 'uncertain')`)).limit(1);
          if (unresolvedDelivery) throw new ConflictError('Git delivery must be resolved before task completion', requirement.planRevision);
        }
        const [blocked] = await tx.execute(sql`SELECT 1 AS blocked WHERE EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id = d.depends_on_task_id WHERE d.task_id = ${task.id} AND d.type = 'blocks' AND b.status <> 'done') OR EXISTS (SELECT 1 FROM requirement_dependencies d JOIN requirements b ON b.id = d.depends_on_requirement_id WHERE d.requirement_id = ${requirement.id} AND d.type = 'blocks' AND b.status NOT IN ('done', 'cancelled'))`) as unknown as Array<{ blocked: number }>;
        if (blocked) throw new ConflictError('Task dependencies changed', requirement.planRevision);
        if ((input.outcome === 'done' || (task.review && input.acceptanceDecision)) && task.tags?.includes('worker:acceptance')) {
          if (input.outcome === 'done' && input.acceptanceDecision !== 'accept') throw new ValidationError('Acceptance requires an explicit decision');
          const evidence = await acceptanceInputs(tx, authority, task.id, attempt.planRevision);
          if (attempt.result?.inputIds && canonical(attempt.result.inputIds) !== canonical(evidence.map(item => item.outputId).sort()))
            throw new ConflictError('Acceptance inputs changed after acquisition', requirement.planRevision);
          const links = evidence.every(item => 'inlineResult' in item) ? [] : await tx.select().from(requirementRepositories).where(eq(requirementRepositories.requirementId, requirement.id)).for('share');
          const snapshots = await tx.select().from(workerAcceptanceSnapshots).where(eq(workerAcceptanceSnapshots.attemptId, attempt.id)).for('share');
          if (links.length !== snapshots.length) throw new ConflictError('Acceptance requires a snapshot of every linked repository', requirement.planRevision);
          for (const link of links) {
            const [repository] = await tx.select().from(repositories).where(and(eq(repositories.id, link.repositoryId), repositoryPredicate(authority))).for('share');
            const snapshot = snapshots.find(item => item.repositoryId === link.repositoryId);
            if (!repository || repository.status !== 'active' || !link.workingBranch || !snapshot || snapshot.branch !== link.workingBranch || snapshot.repositoryIdentity !== gitRepositoryIdentity(repository)) throw new ConflictError('Acceptance repository snapshot changed', requirement.planRevision);
          }
        }
        if (input.outcome === 'done' && task.tags?.includes('worker:collect')) await verifyCollection(tx, authority, task, attempt);
        if (input.outputId) {
          const [output] = await tx.select().from(workflowOutputs).where(and(eq(workflowOutputs.id, input.outputId!), eq(workflowOutputs.taskId, task.id), eq(workflowOutputs.requirementId, requirement.id))).for('share');
          if (!output || output.workerAttemptId !== attempt.id || output.planRevision !== attempt.planRevision || output.createdAt < attempt.createdAt || output.availability !== 'available' || output.type !== 'attachment' || !output.referenceId || !output.attachmentFileVersionId) throw new ValidationError('A current, available attempt attachment is required');
          await requireResource(tx, authority, 'document', output.referenceId);
          const [document] = await tx.select().from(documents).where(eq(documents.id, output.referenceId)).for('share');
          const [file] = await tx.select().from(documentFileVersions).where(and(eq(documentFileVersions.id, output.attachmentFileVersionId), eq(documentFileVersions.documentId, output.referenceId))).for('share');
          if (!document || document.currentFileVersionId !== file?.id || file.storageBackend !== 'local' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new ValidationError('Output attachment is unavailable or changed');
          try {
            const verified = await attachmentStorage().getVerifiedObject(file.objectKey, { sha256: file.sha256, sizeBytes: file.sizeBytes });
            verified.body.destroy();
          } catch { throw new ValidationError('Output attachment could not be verified'); }
        }
        if (input.inlineResult) {
          const context = await executionContext(tx, authority, task);
          if (canonical(attempt.result?.inputIds ?? []) !== canonical(context.inputs.map(item => item.outputId).sort()))
            throw new ConflictError('Upstream submissions changed during execution', task.version);
          if (context.preview.blocker || context.preview.mode !== 'direct' || task.review) throw new ValidationError('Direct result requires a direct task');
          const [output] = await tx.insert(workflowOutputs).values({ taskId: task.id, requirementId: requirement.id, workerAttemptId: attempt.id,
            type: 'comment', workflowRevision: requirement.workflowRevision, planRevision: attempt.planRevision,
            inlineResult: { ...input.inlineResult, inputs: context.inputs.map(item => item.outputId) },
            summary: result.summary, createdBy: authority.actor.id, createdByType: authority.actor.type }).returning();
          result.outputId = output!.id;
          await tx.insert(activityLog).values({ entityType: 'task', entityId: task.id, action: 'submitted', actorId: authority.actor.id,
            actorType: authority.actor.type, metadata: { outputId: output!.id, attemptId: attempt.id, version: task.version } });
        }
        const [completed] = await tx.update(workerAttempts).set({ status: input.outcome === 'done' ? 'completed' : 'attention', resultKey: input.resultKey, result, completedAt: sql`clock_timestamp()` }).where(and(eq(workerAttempts.id, attempt.id), eq(workerAttempts.status, 'running'), sql`${workerAttempts.expiresAt} > clock_timestamp()`)).returning();
        if (!completed) throw new ConflictError('Attempt expired', requirement.planRevision);
        if (task.review && input.acceptanceDecision) {
          const updated = await recordReview(tx, task, authority, {
            expectedVersion: task.version, fingerprint: attempt.result?.reviewFingerprint, checks: input.checks,
            targets: input.targets, feedback: result.summary, decision: input.acceptanceDecision,
          }, attempt.id);
          if (updated.status === 'todo') {
            const [resolved] = await tx.update(workerAttempts).set({ status: 'resolved' }).where(eq(workerAttempts.id, attempt.id)).returning();
            return { attempt: publicAttempt(resolved!), task: updated };
          }
          return { attempt: publicAttempt(completed), task: updated };
        }
        if (attempt.result?.resumedFrom && input.outcome === 'attention' && !input.acceptanceDecision)
          return { attempt: publicAttempt(completed), task };
        const nextStatus = input.outcome === 'done' ? 'done' : 'in_review';
        const [updated] = await tx.update(tasks).set({ status: nextStatus, completedAt: nextStatus === 'done' ? sql`clock_timestamp()` : null, version: sql`${tasks.version} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(tasks.id, task.id)).returning();
        await tx.insert(taskStatusLog).values({ taskId: task.id, fromStatus: 'in_progress', toStatus: nextStatus, changedBy: authority.actor.id, changedByType: authority.actor.type, reason: result.summary });
        if (nextStatus === 'done' && task.tags?.includes('worker:integration')) await reconcileCompletedRequirement(tx, requirement.id, { id: authority.actor.id, type: authority.actor.type });
        return { attempt: publicAttempt(completed), task: updated };
      });
      if (result.task?.projectId) emit({ type: 'task_updated', projectId: result.task.projectId, taskId: result.task.id });
      return result;
    },
    async resolve(db: Database, raw: z.input<typeof workerResolveSchema>) {
      const input = workerResolveSchema.parse(raw);
      const result = await transact(db, async (tx, authority) => {
        if (authority.actor.type !== 'human') throw new AuthorizationError();
        const [existing] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId));
        if (!existing) throw new NotFoundError('Attempt not found');
        await requireResource(tx, authority, 'project', existing.projectId, 'project.manage');
        const project = await lockProject(tx, existing.projectId);
        if (project.workerMode !== 'thin') throw new ValidationError('Thin worker mode is not enabled');
        await tx.select().from(requirements).where(eq(requirements.id, existing.requirementId)).for('update');
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, existing.taskId)).for('update');
        const [attempt] = await tx.select().from(workerAttempts).where(eq(workerAttempts.id, input.attemptId)).for('update');
        if (!task || !attempt || !['in_progress', 'in_review'].includes(task.status)) throw new ConflictError('Task changed; inspect it before resolving the attempt', 0);
        if (input.disposition === 'retry') {
          const [unresolvedDelivery] = await tx.select({ id: thinGitDeliveries.id }).from(thinGitDeliveries).where(and(eq(thinGitDeliveries.attemptId, attempt.id), sql`${thinGitDeliveries.state} IN ('prepared', 'pushing', 'uncertain')`)).limit(1);
          if (unresolvedDelivery) throw new ConflictError('Resolve the Git delivery outcome before retrying', 0);
        }
        const [resolved] = await tx.update(workerAttempts).set({ status: 'resolved', completedAt: sql`COALESCE(${workerAttempts.completedAt}, clock_timestamp())` }).where(and(eq(workerAttempts.id, attempt.id), sql`(${workerAttempts.status} = 'attention' OR (${workerAttempts.status} = 'running' AND ${workerAttempts.expiresAt} <= clock_timestamp()))`)).returning();
        if (!resolved) throw new ConflictError('Attempt is still live or already resolved', 0);
        if (attempt.nodeId.startsWith('ti:')) {
          const [run] = await tx.update(tiAgentRuns).set({ status: 'cancelled', leaseExpiresAt: new Date(), completedAt: new Date(), updatedAt: new Date(), errorMessage: 'Worker attempt resolved after inspection' }).where(and(eq(tiAgentRuns.taskId, task.id), sql`${tiAgentRuns.authorization}->>'attemptId' = ${attempt.id}`, sql`${tiAgentRuns.status} IN ('queued', 'running', 'in_review')`)).returning();
          if (run) {
            await tx.update(executionDelegations).set({ revokedAt: new Date() }).where(and(eq(executionDelegations.tiRunId, run.id), sql`${executionDelegations.revokedAt} IS NULL`));
            await tx.update(tiSandboxWorkspaces).set({ state: 'cleanup_pending', cancelRequestedAt: new Date(), cleanupRequestedAt: new Date(), nextCleanupAt: new Date(), updatedAt: new Date() }).where(and(eq(tiSandboxWorkspaces.runId, run.id), sql`${tiSandboxWorkspaces.state} <> 'deleted'`));
          }
        }
        const nextStatus = input.disposition === 'retry' ? 'todo' : 'in_review';
        const [updated] = await tx.update(tasks).set({ status: nextStatus, version: sql`${tasks.version} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(tasks.id, task.id)).returning();
        const reason = safeText(input.reason, 2000);
        await tx.insert(taskStatusLog).values({ taskId: task.id, fromStatus: task.status, toStatus: nextStatus, changedBy: authority.actor.id, changedByType: authority.actor.type, reason });
        await tx.insert(activityLog).values({ entityType: 'task', entityId: task.id, action: 'worker_attempt_resolved', actorId: authority.actor.id, actorType: authority.actor.type, metadata: { attemptId: attempt.id, disposition: input.disposition, retrySafe: input.retrySafe, reason } });
        return { attempt: publicAttempt(resolved), task: updated };
      });
      if (result.task?.projectId) emit({ type: 'task_updated', projectId: result.task.projectId, taskId: result.task.id });
      return result;
    },
  };
}
