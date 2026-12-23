import { z } from "zod";
import { router, ordinaryResourceProcedure as resourceProcedure } from "../init";
import {
  managedProjectIds, createResourceServices,
  createProjectSchema,
  updateProjectSchema,
  listProjectsSchema,
} from "@task-weaver/core";

export const projectRouter = router({
  archiveImpact: resourceProcedure.input(z.object({ id: z.string().uuid() })).query(({ ctx, input }) =>
    createResourceServices(ctx.identity).projectService.getArchiveImpact(ctx.db, input.id)),
  managedIds: resourceProcedure.query(({ ctx }) => managedProjectIds(ctx.db, ctx.identity)),
  listSummary: resourceProcedure.input(listProjectsSchema.extend({ view: z.literal("summary").default("summary") }))
    .query(async ({ ctx, input }) => {
      const result = await createResourceServices(ctx.identity).projectService.listProjects(ctx.db, input);
      return z.object({ items: z.array(z.object({ id: z.string().uuid(), name: z.string() })), pageCount: z.number(), total: z.number() }).parse(result);
    }),
  list: resourceProcedure
    .input(listProjectsSchema.optional())
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.listProjects(ctx.db, input);
    }),

  get: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.getProject(ctx.db, input.id);
    }),

  create: resourceProcedure
    .input(createProjectSchema)
    .mutation(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.createProject(ctx.db, input, ctx.actor);
    }),

  update: resourceProcedure
    .input(z.object({ id: z.string().uuid(), data: updateProjectSchema }))
    .mutation(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.updateProject(ctx.db, input.id, input.data, ctx.actor);
    }),

  delete: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.deleteProject(ctx.db, input.id, ctx.actor);
    }),

  counts: resourceProcedure
    .input(z.object({ projectIds: z.array(z.string().uuid()).min(1).max(100) }))
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.getProjectCounts(ctx.db, input.projectIds);
    }),

  stats: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.getProjectStats(ctx.db, input.id);
    }),

  health: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.getProjectHealthDashboard(ctx.db, input.id);
    }),

  knowledgeGraph: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.getKnowledgeGraph(ctx.db, input.id);
    }),

  heatmap: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).requirementService.getRequirementHeatmap(ctx.db, input.id);
    }),

  pinned: resourceProcedure
    .query(async ({ ctx }) => {
      return createResourceServices(ctx.identity).projectService.listPinnedProjects(ctx.db);
    }),

  togglePin: resourceProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      return createResourceServices(ctx.identity).projectService.togglePin(ctx.db, input.id);
    }),
});
