import { index, jsonb, uniqueIndex, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { projects } from './projects';

export const thinWorkers = pgTable('thin_workers', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  actorId: text('actor_id').notNull(),
  credentialId: uuid('credential_id').notNull(),
  nodeId: text('node_id').notNull(),
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  activity: text('activity', { enum: ['unknown', 'checking', 'preflight', 'acquiring', 'preparing', 'executing', 'publishing', 'idle', 'cooldown', 'attention'] }).notNull().default('unknown'),
  activityChangedAt: timestamp('activity_changed_at', { withTimezone: true }).notNull().defaultNow(),
  activityReason: text('activity_reason'),
  retryAt: timestamp('retry_at', { withTimezone: true }),
}, table => [index('idx_thin_workers_project_heartbeat').on(table.projectId, table.heartbeatAt)]);

export const workerQuotaSources = pgTable('worker_quota_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  actorId: text('actor_id').notNull(),
  source: text('source').notNull(),
  state: text('state', { enum: ['unknown', 'available', 'cooldown', 'auth', 'billing'] }).notNull().default('unknown'),
  observedAt: timestamp('observed_at', { withTimezone: true }),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  refreshAt: timestamp('refresh_at', { withTimezone: true }),
  probe: uuid('probe'),
  probeUntil: timestamp('probe_until', { withTimezone: true }),
  workerId: uuid('worker_id'),
  windows: jsonb('windows').$type<Array<{ minutes: number | null; remaining: number | null; resetAt: string | null }>>().notNull().default([]),
}, table => [uniqueIndex('worker_quota_scope').on(table.projectId, table.actorId, table.source)]);
