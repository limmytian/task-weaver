import { randomUUID } from 'node:crypto';
import { and, eq, isNull, or } from 'drizzle-orm';
import { thinWorkers, workerQuotaSources as sources, type Database } from '@task-weaver/db';
import { ConflictError, type quotaCheckSchema, type quotaObservationSchema } from '@task-weaver/contracts';
import type { z } from 'zod';

type Source = typeof sources.$inferSelect;
type Observation = z.output<typeof quotaObservationSchema>;
const labels = {
  unknown: 'Quota unavailable', cooldown: 'Waiting for quota', auth: 'Authentication required',
  billing: 'Billing requires attention', offline: 'Service offline', stale: 'Quota observation expired',
  failed: 'Refresh failed', busy: 'Service busy', unsupported: 'Unsupported model or client', missing: 'Missing quota or configuration',
};

export function quotaUpdate(observation: Observation, now: Date, previous?: Source) {
  const observedAt = observation.observedAt ? new Date(observation.observedAt) : now;
  if (observedAt.getTime() > now.getTime() + 5000 || (previous?.observedAt && observedAt < previous.observedAt))
    throw new ConflictError('Outdated or invalid quota observation', 0);
  const retry = observation.retryAt && ['cooldown', 'busy', 'offline'].includes(observation.state) ? new Date(observation.retryAt) : null;
  const { state, windows } = observation;
  const entry = { state, windows, at: now.toISOString(), observedAt: observedAt.toISOString(), via: observation.via ?? 'native' };
  return { state, observedAt, checkedAt: now, windows, history: [entry, ...(previous?.history ?? [])].slice(0, 24),
    retryAt: retry && retry > now ? retry : null, probe: null, probeUntil: null, refreshAt: null };
}

/** This read-only decision is shared by operator previews and locked acquisition. */
export function quotaDecision(row: Source, now: Date) {
  const block = (reason: string, retryAt: Date | null = null) => ({ ready: false, reason, retryAt });
  if (row.paused) return block('New work paused');
  if (row.probe || row.refreshAt) return block('Quota check pending');
  if (row.state !== 'available' && row.state !== 'cooldown') return block(labels[row.state], row.retryAt);
  const limits = row.windows.filter(w => w.remaining !== null && w.remaining <= (row.reserves[String(w.minutes)] ?? 0));
  if (limits.length) {
    const deadlines = limits.map(w => w.resetAt ? Date.parse(w.resetAt) : w.remaining === 0 && row.retryAt ? row.retryAt.getTime() : NaN);
    const next = deadlines.every(Number.isFinite) ? new Date(Math.max(...deadlines, row.retryAt?.getTime() ?? 0)) : null;
    return block(limits.map(w => `${w.minutes ?? '?'} min · ${w.remaining}% remaining · ${w.remaining === 0 ? 'exhausted' : 'reserve reached'}`).join(', '), next);
  }
  if (row.state === 'cooldown') return block(labels.cooldown, row.retryAt);
  if (Object.keys(row.reserves).some(key => !row.windows.some(w => String(w.minutes) === key && w.remaining !== null)))
    return block('Reserved window missing');
  if (!row.observedAt || now.getTime() - row.observedAt.getTime() >= (row.kind === 'cockpit_local' ? 300000 : 60000)
    || row.windows.some(w => w.resetAt && Date.parse(w.resetAt) <= now.getTime())) return block(labels.stale);
  if (row.kind === 'cockpit_local' && !row.windows.length) return block(labels.missing);
  if (row.windows.some(w => w.remaining === null)) return block('Remaining allowance unknown');
  return { ready: true, reason: row.kind === 'cockpit_api' && !row.windows.length ? 'Model accessible · pool allowance unknown' : 'Ready', retryAt: null };
}

export const quotaReady = (row: Source, now: Date) => quotaDecision(row, now).ready;

// The caller holds the project lock. No transaction remains open during provider I/O.
export async function coordinateQuota(tx: Database, actorId: string, credentialId: string, input: z.output<typeof quotaCheckSchema>, now: Date) {
  const { projectId, source, workerId, report, kind, nodeId, alias } = input;
  const model = kind === 'cockpit_api' ? input.model : undefined;
  if (kind !== 'native' && (!alias || !input.model)) throw new ConflictError('Incomplete resource binding', 0);
  await tx.insert(sources).values({ projectId, actorId, source, kind, alias, model }).onConflictDoNothing();
  const [row] = await tx.select().from(sources).where(and(eq(sources.projectId, projectId), eq(sources.actorId, actorId), eq(sources.source, source))).for('update');
  if (!row || row.kind !== kind || row.model !== (model ?? null)) throw new ConflictError('Conflicting resource binding', 0);
  const canExecute = input.canExecute ?? kind === 'native';
  const binding = { quotaId: row.id, model: input.model ?? null, canExecute };
  const [worker] = await tx.insert(thinWorkers).values({ id: workerId, projectId, actorId, credentialId, nodeId, ...binding })
    .onConflictDoUpdate({ target: thinWorkers.id, set: binding, setWhere: and(eq(thinWorkers.projectId, projectId), eq(thinWorkers.actorId, actorId),
      eq(thinWorkers.credentialId, credentialId), eq(thinWorkers.nodeId, nodeId), or(isNull(thinWorkers.quotaId), and(eq(thinWorkers.quotaId, row.id),
        eq(thinWorkers.canExecute, canExecute), binding.model ? eq(thinWorkers.model, binding.model) : isNull(thinWorkers.model)))) }).returning();
  if (!worker) throw new ConflictError('Worker binding changed', 0);
  const view = (current: Source, probe: string | null = null, live = false) => {
    const decision = quotaDecision(current, now);
    return { known: current.windows.length > 0 && current.windows.every(w => w.remaining !== null), quotaId: current.id, state: current.state, probe, live, checking: !!current.probe, ...decision,
      ready: decision.ready && canExecute, reason: canExecute ? decision.reason : 'Observation only' };
  };
  if (report) {
    if (report.probe !== row.probe || row.workerId !== workerId || !row.probeUntil || row.probeUntil <= now)
      throw new ConflictError('Quota check expired or superseded', 0);
    const previousDeadline = quotaDecision({ ...row, paused: false, probe: null, refreshAt: null }, now).retryAt;
    // An old desktop cache must never replace a newer observation or kill a resident worker.
    if (row.observedAt && report.observation.observedAt && new Date(report.observation.observedAt) < row.observedAt) {
      const [unchanged] = await tx.update(sources).set({ probe: null, probeUntil: null, refreshAt: null, checkedAt: now })
        .where(eq(sources.id, row.id)).returning();
      return view(unchanged!);
    }
    const update = quotaUpdate(report.observation, now, row);
    if (['unknown', 'failed', 'offline', 'stale', 'missing'].includes(update.state) && previousDeadline && previousDeadline > now) update.retryAt = previousDeadline;
    const [saved] = await tx.update(sources).set(update).where(eq(sources.id, row.id)).returning();
    return view(saved!);
  }
  if (row.probe && row.probeUntil && row.probeUntil > now) return view(row);
  const manual = Boolean(input.refresh || row.refreshAt);
  const decision = quotaDecision(row, now);
  if (!manual && !row.probe && (row.paused || (row.observedAt && (decision.ready ||
    ((row.state !== 'available' || decision.reason !== labels.stale) && (!decision.retryAt || decision.retryAt > now)))))) return view(row);
  const probe = randomUUID();
  const [leased] = await tx.update(sources).set({ probe, workerId, probeUntil: new Date(now.getTime() + 30000) }).where(eq(sources.id, row.id)).returning();
  return view(leased!, probe, manual || !!row.probe || !!decision.retryAt || row.state === 'cooldown' || row.state === 'available');
}
