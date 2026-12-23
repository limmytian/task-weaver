import { executionSchema } from "./execution";
import { z } from "zod";
import { requirementLeaseFenceFields } from "./common";

export const taskStatusSchema = z.enum([
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
]);

export const taskPrioritySchema = z.enum(["low", "medium", "high", "urgent"]);

export const taskScopeSchema = z.enum(["project", "personal"]);

const baseCreateTaskSchema = z.object({
  scope: taskScopeSchema.default("project"),
  projectId: z.string().uuid().optional(),
  requirementId: z.string().uuid().optional(),
  executionSliceId: z.string().uuid().optional().refine(value => value === undefined, "Execution slices are retired; use task dependencies"),
  personalOwnerId: z.string().optional(),
  personalOwnerType: z.enum(["human", "agent"]).optional(),
  title: z.string().min(1).max(500),
  description: z.string().optional(),
  execution: executionSchema.optional(),
  status: taskStatusSchema.default("todo"),
  priority: taskPrioritySchema.default("medium"),
  assignee: z.string().optional(),
  assigneeType: z.enum(["human", "agent"]).optional(),
  requestedProvider: z.string().optional(),
  requestedModel: z.string().optional(),
  tags: z.array(z.string()).optional(),
  branchName: z.string().optional(),
  expectedAt: z.coerce.date<Date>().optional(),
  ...requirementLeaseFenceFields,
});

export const createTaskSchema = baseCreateTaskSchema.superRefine((data, ctx) => {
  if (data.scope === "project") {
    if (!data.projectId) {
      ctx.addIssue({ code: "custom", path: ["projectId"], message: "Project tasks require projectId" });
    }
    if (!data.requirementId) {
      ctx.addIssue({ code: "custom", path: ["requirementId"], message: "Project tasks require requirementId" });
    }
    if (data.personalOwnerId || data.personalOwnerType) {
      ctx.addIssue({ code: "custom", path: ["personalOwnerId"], message: "Project tasks cannot set personal owner" });
    }
  } else {
    if (data.projectId || data.requirementId || data.executionSliceId) {
      ctx.addIssue({ code: "custom", path: ["scope"], message: "Personal tasks cannot belong to a project, requirement, or execution slice" });
    }
    if ((data.personalOwnerId && !data.personalOwnerType) || (!data.personalOwnerId && data.personalOwnerType)) {
      ctx.addIssue({ code: "custom", path: ["personalOwnerId"], message: "Personal owner id and type must be provided together" });
    }
  }
});

export const createPersonalTaskSchema = baseCreateTaskSchema
  .omit({
    scope: true,
    projectId: true,
    requirementId: true,
    executionSliceId: true,
    daemonId: true,
    leaseGeneration: true,
  })
  .extend({
    personalOwnerId: z.string().optional(),
    personalOwnerType: z.enum(["human", "agent"]).optional(),
  });

export const reviewConfigSchema = z.object({
  kind: z.enum(["human", "agent"]),
  reviewerId: z.string().uuid(),
  criteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
  reworkTaskIds: z.array(z.string().uuid()).max(100),
  maxRounds: z.number().int().min(0).max(10).default(2),
}).strict();

export const reviewDecisionSchema = z.object({
  expectedVersion: z.number().int().positive(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(["accept", "changes_requested"]),
  feedback: z.string().trim().min(1).max(2000),
  checks: z.array(z.boolean()).min(1).max(20),
  targets: z.array(z.string().uuid()).max(100).default([]),
}).strict();

export const submissionSchema = z.object({
  text: z.string().trim().min(1).max(65536).optional(),
  url: z.url({ protocol: /^https?$/ }).max(2048).optional(),
  documentId: z.string().uuid().optional(),
  fileVersionId: z.string().uuid().optional(),
}).strict();

export const updateTaskSchema = z.object({
  submit: submissionSchema.optional(),
  review: reviewConfigSchema.optional(),
  title: z.string().min(1).max(500).optional(),
  reason: z.string().trim().min(1).max(2000).optional().describe("Audit reason for this update; not an entity field or execution input"),
  description: z.string().optional(),
  execution: executionSchema.optional(),
  requirementId: z.string().uuid().optional(),
  executionSliceId: z.string().uuid().nullable().optional().refine(value => value == null, "Execution slices are retired; use task dependencies"),
  priority: taskPrioritySchema.optional(),
  assignee: z.string().nullable().optional(),
  assigneeType: z.enum(["human", "agent"]).nullable().optional(),
  requestedProvider: z.string().nullable().optional(),
  requestedModel: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  branchName: z.string().nullable().optional(),
  expectedAt: z.coerce.date<Date>().nullable().optional(),
  expectedVersion: z.number().int().positive().optional().describe(
    "Optimistic concurrency: update only if current version matches. Returns 409 on mismatch.",
  ),
});

export const updateTaskStatusSchema = z.object({
  expectedVersion: z.number().int().nonnegative().optional(),
  status: taskStatusSchema,
  reason: z.string().optional(),
  force: z.boolean().default(false).describe(
    "Deprecated. Progress edits report blockers and never override execution checks.",
  ),
  ...requirementLeaseFenceFields,
});

export const claimTaskSchema = z.object({
  durationMinutes: z.number().int().min(1).max(1440).default(30).describe(
    "Lease duration in minutes (1–1440). Claim expires after this unless heartbeat refreshes it.",
  ),
});

export const releaseTaskSchema = z.object({
  reason: z.string().max(500).optional(),
});

export const batchClaimTasksSchema = z.object({
  taskIds: z.array(z.string().uuid()).min(1).max(20).describe(
    "Task IDs to claim. Atomic: all succeed or all fail — no partial claims.",
  ),
  durationMinutes: z.number().int().min(1).max(1440).default(30).describe(
    "Lease duration in minutes, applied uniformly to all claims.",
  ),
});

export const listTasksSchema = z.object({
  scope: taskScopeSchema.default("project"),
  projectId: z.string().uuid().optional(),
  personalOwnerId: z.string().optional(),
  personalOwnerType: z.enum(["human", "agent"]).optional(),
  requirementId: z.string().uuid().optional(),
  status: taskStatusSchema.optional(),
  assignee: z.string().optional(),
  priority: taskPrioritySchema.optional(),
  tag: z.string().optional(),
  query: z.string().trim().min(1).max(500).optional(),
  view: z.enum(["summary", "full"]).optional(),
  page: z.coerce.number<number>().int().min(1).optional(),
  pageSize: z.coerce.number<number>().int().min(1).max(50).optional(),
  completedWithinDays: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "For terminal-status tasks (done/cancelled), only return those completed within this many days. Default 14. Set 0 to return all.",
    ),
}).superRefine((data, ctx) => {
  if (data.scope === "project" && !data.projectId) {
    ctx.addIssue({ code: "custom", path: ["projectId"], message: "Project task listing requires projectId" });
  }
  if (data.scope === "personal" && ((data.personalOwnerId && !data.personalOwnerType) || (!data.personalOwnerId && data.personalOwnerType))) {
    ctx.addIssue({ code: "custom", path: ["personalOwnerId"], message: "Personal owner id and type must be provided together" });
  }
});



/** Explicit bounded Board contract; the legacy full Board remains compatible. */
export const boardPageSchema = z.object({
  projectId: z.string().uuid(),
  requirementId: z.string().uuid().optional(),
  includeTerminal: z.boolean().default(false),
  completedWithinDays: z.coerce.number<number>().int().min(0).default(14),
  page: z.coerce.number<number>().int().min(1).default(1),
  pageSize: z.coerce.number<number>().int().min(1).max(50).default(50),
});
export type BoardPageInput = z.input<typeof boardPageSchema>;

export const boardColumnsSchema = boardPageSchema.omit({ page: true, pageSize: true }).extend({
  groupBy: z.enum(["status", "priority", "assignee"]).default("status"),
});
export const boardColumnSchema = boardColumnsSchema.extend({
  value: z.string().max(500).nullable(),
  pageSize: z.number().int().min(1).max(50).default(20),
  cursor: z.object({ createdAt: z.string().datetime(), id: z.string().uuid() }).nullish(),
});

export const createTaskCommentSchema = z.object({
  content: z.string().min(1),
});

export const createTaskNoteSchema = z.object({
  content: z.string().min(1),
  pinned: z.boolean().default(false),
});

export const createTaskDependencySchema = z.object({
  dependsOnTaskId: z.string().uuid(),
  type: z.enum(["blocks", "related"]).default("blocks"),
  description: z.string().max(500).optional(),
});

export const batchCreateTasksSchema = z.object({
  tasks: z.array(createTaskSchema).min(1).max(50),
});

export const batchUpdateTasksSchema = z.object({
  updates: z
    .array(
      z.object({
        id: z.string().uuid(),
        status: taskStatusSchema.optional(),
        expectedVersion: z.number().int().nonnegative().optional(),
        reason: z.string().optional(),
        title: z.string().min(1).max(500).optional(),
        description: z.string().optional(),
        priority: taskPrioritySchema.optional(),
        assignee: z.string().nullable().optional(),
        requestedPiProvider: z.string().nullable().optional(),
        requestedPiModel: z.string().nullable().optional(),
        tags: z.array(z.string()).optional(),
      }),
    )
    .min(1)
    .max(50),
});

export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type TaskPriority = z.infer<typeof taskPrioritySchema>;
export type TaskScope = z.infer<typeof taskScopeSchema>;
export type CreateTaskInput = z.input<typeof createTaskSchema>;
export type CreatePersonalTaskInput = z.input<typeof createPersonalTaskSchema>;
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;
export type UpdateTaskStatusInput = z.infer<typeof updateTaskStatusSchema>;
export type ListTasksInput = z.input<typeof listTasksSchema>;
export type BatchCreateTasksInput = z.infer<typeof batchCreateTasksSchema>;
export type BatchUpdateTasksInput = z.infer<typeof batchUpdateTasksSchema>;
export type ClaimTaskInput = z.infer<typeof claimTaskSchema>;
export type ReleaseTaskInput = z.infer<typeof releaseTaskSchema>;
export type BatchClaimTasksInput = z.infer<typeof batchClaimTasksSchema>;
