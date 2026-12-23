import { z } from 'zod';
import { stagedPlanSchema } from './plans';
import { agentUsageSummarySchema, usageOutcomeSchema, validateUsageTimes } from './agent-usage';
import { claimTaskSchema } from './tasks';

export const workerModeSchema = z.object({ projectId: z.string().uuid(), mode: z.enum(['legacy', 'thin']), inspection: z.string().trim().min(10).max(2000) }).strict();
export const workerAcquireSchema = z.object({ projectId: z.string().uuid(), requirementId: z.string().uuid().optional(), workerId: z.string().uuid(), nodeId: z.string().regex(/^[a-zA-Z0-9._-]{1,120}$/), quotaId: z.string().uuid().optional(), executor: z.literal('codex'), model: z.string().trim().min(1).max(200), durationSeconds: z.number().int().min(30).max(900).default(120) }).strict();
export const claimTaskByIdSchema = claimTaskSchema.extend({
  durationMinutes: claimTaskSchema.shape.durationMinutes.removeDefault().optional(),
  nodeId: workerAcquireSchema.shape.nodeId.optional(),
  model: workerAcquireSchema.shape.model.optional(),
});
export const workerPresenceSchema = z.object({
  capabilities: z.object({ resident: z.boolean(), signoff: z.boolean(), git: z.boolean(), files: z.boolean(), requirementId: z.string().uuid().optional() }).strict().optional(), projectId: z.string().uuid(), workerId: z.string().uuid(), nodeId: z.string().regex(/^[a-zA-Z0-9._-]{1,120}$/), activity: z.enum(['unknown', 'checking', 'preflight', 'acquiring', 'preparing', 'executing', 'publishing', 'idle', 'cooldown', 'attention']).optional(), reason: z.string().trim().max(1000).optional(), retryAt: z.string().datetime({ offset: true }).nullable().optional() }).strict();
export const workerFenceSchema = z.object({ attemptId: z.string().uuid(), workerId: z.string().uuid(), token: z.string().regex(/^twa_[0-9a-f]{64}$/) }).strict();
export const workerUsageSchema = workerFenceSchema.extend({ processId: z.string().uuid(), startedAt: z.string().datetime(), endedAt: z.string().datetime().nullable(), revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), summary: agentUsageSummarySchema, outcome: usageOutcomeSchema }).strict().superRefine(validateUsageTimes);
export const workerAcceptanceSnapshotSchema = workerFenceSchema.extend({ repositoryId: z.string().uuid(), expectedHead: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }).strict();
export const workerIntegrationPrepareSchema = workerFenceSchema.extend({ operationKey: z.string().uuid(), repositoryId: z.string().uuid(), expectedHead: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/), proposedHead: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) }).strict();
export const workerGitPrepareSchema = workerFenceSchema.extend({ operationKey: z.string().uuid(), repositoryId: z.string().uuid(), targetBranch: z.string().min(1).max(255), expectedHead: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/), proposedHead: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/) }).strict();
export const workerGitReconcileSchema = z.object({ deliveryId: z.string().uuid(), reason: z.string().trim().min(10).max(2000) }).strict();
export const workerGitAbandonPreparedSchema = z.object({ deliveryId: z.string().uuid(), reason: z.string().trim().min(10).max(2000) }).strict();
export const workerGitConfirmSchema = workerFenceSchema.extend({ deliveryId: z.string().uuid() }).strict();
export const workerGitTransitionSchema = workerFenceSchema.extend({ deliveryId: z.string().uuid(), event: z.enum(['start_push', 'response_lost', 'definitely_not_started']) }).strict();
export const workerReceiptSchema = workerFenceSchema.extend({ resultKey: z.string().uuid() }).strict();
export const workerHeartbeatSchema = workerFenceSchema.extend({ reconnects: z.number().int().min(0).max(20).optional(), durationSeconds: z.number().int().min(30).max(900).default(120) }).strict();
export const workerOutputSchema = workerFenceSchema.extend({ documentId: z.string().uuid(), summary: z.string().trim().min(1).max(1000) }).strict();
export const workerPlanSchema = workerFenceSchema.extend({ operationKey: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), plan: stagedPlanSchema }).strict();
const reviewFields = {
  checks: z.array(z.boolean()).min(1).max(20).optional(),
  targets: z.array(z.string().uuid()).max(100).optional(),
};
export const workerAcceptanceDecisionSchema = z.object({ ...reviewFields, decision: z.enum(['accept', 'changes_requested']), summary: z.string().trim().min(1).max(2000) }).strict();
export const workerReleaseSchema = workerFenceSchema.extend({ resultKey: z.string().uuid(), reason: z.string().trim().min(1).max(4000) }).strict();
export const workerResolveSchema = z.object({ attemptId: z.string().uuid(), disposition: z.enum(['retry', 'review']), reason: z.string().trim().min(10).max(2000), retrySafe: z.boolean().default(false) }).strict().refine(value => value.disposition !== 'retry' || value.retrySafe, 'Explicit retry safety assessment is required');
export const workerResultSchema = workerFenceSchema.extend({ ...reviewFields, inlineResult: z.object({
  text: z.string().trim().min(1).max(65536),
  url: z.url({ protocol: /^https?$/ }).max(2048).optional(),
  data: z.json().optional().refine(value => value === undefined || JSON.stringify(value).length <= 32768),
}).strict().optional(), resultKey: z.string().uuid(), outcome: z.enum(['done', 'attention']), summary: z.string().trim().min(1).max(4000), outputId: z.string().uuid().optional(), acceptanceDecision: z.enum(['accept', 'changes_requested']).optional() }).strict().refine(value => value.inlineResult ? !value.outputId && value.outcome === 'done' && !value.acceptanceDecision : value.outcome !== 'done' || value.outputId, 'A verified output is required').refine(value => value.acceptanceDecision !== 'changes_requested' || value.outcome === 'attention', 'Requested changes require review');

const resourceAlias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/);
export const workerResourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('native'), alias: resourceAlias, source: resourceAlias }).strict(),
  z.object({ kind: z.literal('cockpit_local'), alias: resourceAlias, source: resourceAlias, accountId: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,199}$/),
    executable: z.string().min(1).optional(), executeWithNative: z.boolean().default(false) }).strict(),
  z.object({ kind: z.literal('cockpit_api'), alias: resourceAlias, pool: resourceAlias, model: workerAcquireSchema.shape.model,
    endpoint: z.string().url(), keyEnv: z.string().regex(/^TW_COCKPIT_KEY_[A-Z0-9_]+$/) }).strict(),
]);
export type WorkerResource = z.output<typeof workerResourceSchema>;

export const quotaObservationSchema = z.object({
  state: z.enum(['available', 'unknown', 'cooldown', 'auth', 'billing', 'stale', 'offline', 'failed', 'busy', 'unsupported', 'missing']),
  observedAt: z.string().datetime().optional(),
  via: z.enum(['native', 'cache', 'live', 'gateway', 'execution']).optional(),
  retryAt: z.string().datetime().nullable(),
  windows: z.array(z.object({
    minutes: z.number().int().positive().nullable(), remaining: z.number().min(0).max(100).nullable(),
    resetAt: z.string().datetime().nullable(),
  }).strict()).max(64).default([]),
}).strict();
export const quotaCheckSchema = workerPresenceSchema.pick({ projectId: true, workerId: true, nodeId: true }).extend({
  kind: z.enum(['native', 'cockpit_local', 'cockpit_api']).default('native'),
  alias: resourceAlias.optional(), model: workerAcquireSchema.shape.model.optional(),
  canExecute: z.boolean().optional(),
  source: z.string().regex(/^[a-f0-9]{64}$/), refresh: z.boolean().optional(),
  report: z.object({ probe: z.string().uuid(), observation: quotaObservationSchema }).strict().optional(),
}).strict();
export const quotaSuspendSchema = workerFenceSchema.extend({
  quotaId: z.string().uuid(), observation: quotaObservationSchema,
  phase: z.enum(['execution', 'acceptance', 'conflict']), resumable: z.boolean(),
  model: workerAcquireSchema.shape.model,
}).strict();
export const quotaActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('reserve'), quotaId: z.string().uuid(), minutes: z.number().int().positive(), percent: z.number().min(0).max(100).nullable() }).strict(),
  z.object({ action: z.literal('setPaused'), quotaId: z.string().uuid(), paused: z.boolean() }).strict(),
  z.object({ action: z.literal('refresh'), quotaId: z.string().uuid() }).strict(),
  z.object({ action: z.enum(['pause', 'resume', 'takeover', 'cancel']), attemptId: z.string().uuid() }).strict(),
]);

export const dayScopeSchema = z.object({
  projectId: z.string().uuid(),
  taskIds: z.array(z.string().uuid()).min(1).max(200).refine(ids => ids.length === new Set(ids).size, "Select each task once"),
  retries: z.number().int().min(0).max(5).default(3),
  repairs: z.number().int().min(0).max(10).default(2),
}).strict();
export const dayConfirmSchema = dayScopeSchema.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
export const dayReportSchema = z.object({ projectId: z.string().uuid(), planId: z.string().uuid().optional(),
  since: z.coerce.date().optional(), until: z.coerce.date().optional() }).strict();
export const dayControlSchema = z.object({ projectId: z.string().uuid(), planId: z.string().uuid(),
  revision: z.number().int().positive(), paused: z.boolean() }).strict();
