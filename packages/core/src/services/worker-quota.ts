import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { workerQuotaSources as sources, type Database } from '@task-weaver/db';
import { ConflictError, type quotaCheckSchema, type quotaObservationSchema } from '@task-weaver/contracts';
import type { z } from 'zod';

type Source = typeof sources.$inferSelect;
export function quotaUpdate(observation: z.output<typeof quotaObservationSchema>, now: Date) {
  const retry = observation.retryAt && observation.state === 'cooldown' ? new Date(observation.retryAt) : null;
  return {
    state: observation.state, observedAt: now, windows: observation.windows,
    retryAt: retry && retry > now ? retry : null, probe: null, probeUntil: null, refreshAt: null,
  };
}

export function quotaReady(row: Source, now: Date) {
  return row.state === 'available' && row.observedAt && now.getTime() - row.observedAt.getTime() < 60000 && !row.probe && !row.refreshAt;
}

// The caller holds the project lock. No transaction remains open during provider I/O.
export async function coordinateQuota(tx: Database, actorId: string, input: z.output<typeof quotaCheckSchema>, now: Date) {
  const { projectId, source, workerId, report } = input;
  await tx.insert(sources).values({ projectId, actorId, source }).onConflictDoNothing();
  const [row] = await tx.select().from(sources).where(and(eq(sources.projectId, projectId), eq(sources.actorId, actorId), eq(sources.source, source))).for('update');
  if (!row) throw new ConflictError('Quota source unavailable', 0);
  const view = (current: Source, probe: string | null = null) => ({
    quotaId: current.id, state: current.state, retryAt: current.retryAt, probe,
    checking: !!current.probe, ready: Boolean(quotaReady(current, now)),
  });
  if (report) {
    if (report.probe !== row.probe || row.workerId !== workerId || !row.probeUntil || row.probeUntil <= now)
      throw new ConflictError('Quota check expired or superseded', 0);
    const update = quotaUpdate(report.observation, now);
    // A failed early refresh cannot erase a reliable upcoming reset.
    if (update.state === 'unknown' && row.retryAt && row.retryAt > now) update.retryAt = row.retryAt;
    const [saved] = await tx.update(sources).set(update).where(eq(sources.id, row.id)).returning();
    return view(saved!);
  }
  if (row.probe && row.probeUntil && row.probeUntil > now) return view(row);
  const manual = input.refresh || row.refreshAt;
  if (!manual && row.observedAt && (quotaReady(row, now) || (row.state !== 'available' && (!row.retryAt || row.retryAt > now)))) return view(row);
  const probe = randomUUID();
  const [leased] = await tx.update(sources).set({ probe, workerId, probeUntil: new Date(now.getTime() + 30000) }).where(eq(sources.id, row.id)).returning();
  return view(leased!, probe);
}
