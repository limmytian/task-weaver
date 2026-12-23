import { integer, boolean, index, jsonb, uniqueIndex, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { projects } from './projects';

type Window = { minutes: number | null; remaining: number | null; resetAt: string | null };
export type QuotaHistoryEntry = { at: string; observedAt: string; state: string; via: string; windows: Window[] };

export const workerQuotaSources = pgTable('worker_quota_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  actorId: text('actor_id').notNull(),
  source: text('source').notNull(),
  kind: text('kind', { enum: ['native', 'cockpit_local', 'cockpit_api'] }).notNull().default('native'),
  alias: text('alias'),
  model: text('model'),
  paused: boolean('paused').notNull().default(false),
  reserves: jsonb('reserves').$type<Record<string, number>>().notNull().default({}),
  history: jsonb('history').$type<QuotaHistoryEntry[]>().notNull().default([]),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  state: text('state', { enum: ['unknown', 'available', 'cooldown', 'auth', 'billing', 'stale', 'offline', 'failed', 'busy', 'unsupported', 'missing'] }).notNull().default('unknown'),
  observedAt: timestamp('observed_at', { withTimezone: true }),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  refreshAt: timestamp('refresh_at', { withTimezone: true }),
  probe: uuid('probe'),
  probeUntil: timestamp('probe_until', { withTimezone: true }),
  workerId: uuid('worker_id'),
  windows: jsonb('windows').$type<Window[]>().notNull().default([]),
}, table => [uniqueIndex('worker_quota_scope').on(table.projectId, table.actorId, table.source)]);

export const thinWorkers = pgTable('thin_workers', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  actorId: text('actor_id').notNull(),
  credentialId: uuid('credential_id').notNull(),
  nodeId: text('node_id').notNull(),
  quotaId: uuid('quota_id').references(() => workerQuotaSources.id, { onDelete: 'set null' }),
  model: text('model'),
  capabilities: jsonb('capabilities').$type<{ resident: boolean; signoff: boolean; git: boolean; files: boolean; requirementId?: string }>(),
  canExecute: boolean('can_execute').notNull().default(false),
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  activity: text('activity', { enum: ['unknown', 'checking', 'preflight', 'acquiring', 'preparing', 'executing', 'publishing', 'idle', 'cooldown', 'attention'] }).notNull().default('unknown'),
  activityChangedAt: timestamp('activity_changed_at', { withTimezone: true }).notNull().defaultNow(),
  activityReason: text('activity_reason'),
  retryAt: timestamp('retry_at', { withTimezone: true }),
}, table => [index('thin_worker_quota').on(table.quotaId), index('idx_thin_workers_project_heartbeat').on(table.projectId, table.heartbeatAt)]);

export const dayPlans = pgTable('day_plans', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  paused: boolean('paused').notNull().default(false),
  revision: integer('revision').notNull().default(1),
  taskIds: uuid('task_ids').array().notNull(),
  requirements: jsonb('requirements').$type<Record<string, number>>().notNull(),
  snapshots: jsonb('snapshots').$type<Record<string, { signature: string; reason: string; retryAt: string | null }>>().notNull(),
  retries: integer('retries').notNull(),
  repairs: integer('repairs').notNull(),
}, table => [index('day_plans_project').on(table.projectId, table.createdAt)]);
