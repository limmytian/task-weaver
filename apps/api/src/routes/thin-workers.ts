import { Hono } from 'hono';
import { workerReceiptSchema, dayService, dayReportSchema, dayScopeSchema, dayConfirmSchema, dayControlSchema, quotaCheckSchema, quotaSuspendSchema, ConflictError, ValidationError, authenticationFailure, createAuthorizedEventStream, createThinWorkerService, workerUsageSchema, workerAcquireSchema, workerFenceSchema, workerAcceptanceSnapshotSchema, workerIntegrationPrepareSchema, workerGitPrepareSchema, workerGitTransitionSchema, workerGitConfirmSchema, workerGitAbandonPreparedSchema, workerGitReconcileSchema, workerHeartbeatSchema, workerOutputSchema, workerPlanSchema, workerPresenceSchema, workerReleaseSchema, workerResolveSchema, workerResultSchema } from '@task-weaver/core';
import { z } from 'zod';
import type { Env } from '../middleware/actor.js';

const routes = new Hono<Env>();
routes.onError((error, c) => {
  if (error instanceof ConflictError) return c.json({ error: error.message, code: 'conflict', currentVersion: error.currentVersion }, 409);
  if (error instanceof ValidationError) return c.json({ error: error.message, code: 'validation_failed' }, 400);
  const failure = authenticationFailure(error);
  return c.json({ error: failure.error, code: failure.code }, failure.status);
});
routes.post('/day/preview', async c => {
  const input = dayScopeSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid plan request' }, 400);
  return c.json(await dayService(c.get('identity')).preview(c.get('db'), input.data));
});
routes.post('/day/confirm', async c => {
  const input = dayConfirmSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid plan request' }, 400);
  return c.json(await dayService(c.get('identity')).confirm(c.get('db'), input.data));
});
routes.post('/day/report', async c => {
  const input = dayReportSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid plan request' }, 400);
  return c.json(await dayService(c.get('identity')).report(c.get('db'), input.data));
});
routes.post('/day/control', async c => {
  const input = dayControlSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid plan request' }, 400);
  return c.json(await dayService(c.get('identity')).control(c.get('db'), input.data));
});
routes.get('/events', async c => {
  const project = z.string().uuid().safeParse(c.req.query('projectId'));
  if (!project.success) return c.json({ error: 'Invalid project' }, 400);
  return createAuthorizedEventStream(c.get('db'), c.get('identity'), c.req.raw, { projectId: project.data });
});
routes.get('/attempts', async c => {
  const project = z.string().uuid().safeParse(c.req.query('projectId'));
  if (!project.success) return c.json({ error: 'Invalid project' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).list(c.get('db'), project.data));
});
routes.get('/presence', async c => {
  const project = z.string().uuid().safeParse(c.req.query('projectId'));
  if (!project.success) return c.json({ error: 'Invalid project' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).listWorkers(c.get('db'), project.data));
});
routes.post('/presence', async c => {
  const input = workerPresenceSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker presence' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).presence(c.get('db'), input.data));
});
routes.post('/presence/stop', async c => {
  const input = workerPresenceSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker presence' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).stopPresence(c.get('db'), input.data));
});
routes.post('/quota/check', async c => {
  const input = quotaCheckSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid quota check' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).checkQuota(c.get('db'), input.data));
});
routes.post('/quota/suspend', async c => {
  const input = quotaSuspendSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid quota suspend' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).suspendQuota(c.get('db'), input.data));
});
routes.post('/receipt', async c => {
  const input = workerReceiptSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid receipt request' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).receipt(c.get('db'), input.data));
});
routes.post('/acquire', async c => {
  const input = workerAcquireSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker acquisition' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).acquire(c.get('db'), input.data));
});
routes.get('/git/deliveries', async c => {
  const project = z.string().uuid().safeParse(c.req.query('projectId'));
  if (!project.success) return c.json({ error: 'Invalid project' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).listGitDeliveries(c.get('db'), project.data));
});
routes.post('/integration/prepare', async c => {
  const input = workerIntegrationPrepareSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid integration delivery preparation' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).prepareIntegrationDelivery(c.get('db'), input.data));
});
routes.post('/integration/authorize', async c => {
  const input = workerGitConfirmSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid integration push authorization' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).authorizeIntegrationPush(c.get('db'), input.data));
});
routes.post('/integration/inputs', async c => {
  const input = workerFenceSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid integration input request' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).integrationInputs(c.get('db'), input.data));
});
routes.post('/acceptance/snapshot', async c => {
  const input = workerAcceptanceSnapshotSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid acceptance snapshot' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).snapshotAcceptanceRepository(c.get('db'), input.data));
});
routes.post('/git/prepare', async c => {
  const input = workerGitPrepareSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid Git delivery preparation' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).prepareGitDelivery(c.get('db'), input.data));
});
routes.post('/git/transition', async c => {
  const input = workerGitTransitionSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid Git delivery transition' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).transitionGitDelivery(c.get('db'), input.data));
});
routes.post('/git/confirm', async c => {
  const input = workerGitConfirmSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid Git delivery confirmation' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).confirmGitDelivery(c.get('db'), input.data));
});
routes.post('/git/abandon-prepared', async c => {
  const input = workerGitAbandonPreparedSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid Git preparation recovery' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).abandonPreparedGitDelivery(c.get('db'), input.data));
});
routes.post('/git/reconcile', async c => {
  const input = workerGitReconcileSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid Git delivery reconciliation' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).reconcileGitDelivery(c.get('db'), input.data));
});
routes.post('/heartbeat', async c => {
  const input = workerHeartbeatSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker heartbeat' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).heartbeat(c.get('db'), input.data));
});
routes.post('/output', async c => {
  const input = workerOutputSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker output' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).registerOutput(c.get('db'), input.data));
});
routes.post('/inputs', async c => {
  const input = workerFenceSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid acceptance input request' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).inputs(c.get('db'), input.data));
});
routes.post('/plan', async c => {
  const input = workerPlanSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid coordinator plan' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).applyPlan(c.get('db'), input.data));
});
routes.post('/usage', async c => {
  const input = workerUsageSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker usage' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).reportUsage(c.get('db'), input.data));
});
routes.post('/result', async c => {
  const input = workerResultSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker result' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).result(c.get('db'), input.data));
});
routes.post('/release', async c => {
  const input = workerReleaseSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker release' }, 400);
  const { reason, ...fence } = input.data;
  return c.json(await createThinWorkerService(c.get('identity')).result(c.get('db'), { ...fence, outcome: 'attention', summary: reason }));
});
routes.post('/resolve', async c => {
  const input = workerResolveSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: 'Invalid worker resolution' }, 400);
  return c.json(await createThinWorkerService(c.get('identity')).resolve(c.get('db'), input.data));
});
export default routes;
