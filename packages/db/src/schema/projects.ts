import type { Execution } from "@task-weaver/contracts";
import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  description: text("description"),
    execution: jsonb("execution").$type<Execution>(),
  status: text("status", { enum: ["active", "archived"] })
    .default("active")
    .notNull(),
  workerMode: text("worker_mode", { enum: ["legacy", "thin"] }).default("thin").notNull(),
  executorFallbackPolicy: jsonb("executor_fallback_policy").$type<{ allowedTools: string[]; authenticationMode: "subscription"; allowPaidApi: false }>(),
  defaultWorkflow: jsonb("default_workflow").$type<Record<string, unknown>>(),
  pinnedAt: timestamp("pinned_at", { withTimezone: true }),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
