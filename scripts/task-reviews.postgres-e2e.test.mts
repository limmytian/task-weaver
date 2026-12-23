import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, requirements, tasks, taskDependencies } from "../packages/db/src/index";
import { resourcePostgresFixture } from "../apps/api/src/resource-postgres-fixture";
import { runThinOnce, type ThinExecutor } from "../apps/cli/src/thin-worker";
import { requireCurrentReviews } from "../packages/core/src/services/task-reviews";
import { createResourceServices, requirementWorkflowSchema } from "../packages/core/src/index";
const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { serve } = await import(requireApi.resolve("@hono/node-server"));
const { eq } = await import(requireApi.resolve("drizzle-orm"));
const url = process.env.TW_EXECUTION_RECOVERY_E2E_DATABASE_URL;

test("human design, parallel delivery, bounded AI repair and final signoff", { skip: !url, timeout: 120000 }, async t => {
  assert.equal(new URL(url!).hostname, "127.0.0.1");
  assert.equal(new URL(url!).pathname, "/tw_execution_recovery_e2e");
  await runMigrations(url!);
  const db = createDb(url!);
  t.after(() => db.$client.end());
  const root = await mkdtemp(join(tmpdir(), "tw-reviews-"));
  const previous = { ...process.env };
  Object.assign(process.env, { HOME: root, TW_CONFIG_DIR: join(root, "cli"), TW_ATTACHMENT_STORAGE_DIR: join(root, "storage") });
  t.after(async () => {
    for (const name of ["HOME", "TW_CONFIG_DIR", "TW_ATTACHMENT_STORAGE_DIR"])
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    await rm(root, { recursive: true, force: true });
  });
  const f = await resourcePostgresFixture(db, url!);
  const projectId = f.project.id, createdBy = f.owner.context.actor.id;
  const agent = await f.identity.createAgent(f.owner.headers, { displayName: "Acceptance worker" });
  await f.identity.setMembership(f.owner.headers, projectId, agent.id, { role: "maintainer", explicitPermissions: [] });
  const issue = (id: string) => f.identity.issueKey(f.owner.headers, id, { name: "Acceptance", expiresAt: null,
    grants: [{ scope: "project", projectId, permissions: ["resource.read", "resource.write", "execution.run", "project.manage"] }] });
  const owner = await issue(createdBy), worker = await issue(agent.id);
  const server = serve({ fetch: f.app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  if (!server.listening) await once(server, "listening");
  const apiUrl = "http://127.0.0.1:" + server.address().port;
  const [req] = await db.insert(requirements).values({ projectId, createdBy, title: "Review graph", status: "approved" }).returning();
  const [design, sign, left, right, verify, deploy, final, independent] = await db.insert(tasks).values(
    ["Design", "Design signoff", "Left", "Right", "Verify", "Simulated deployment", "Final", "Research"].map(title =>
      ({ projectId, createdBy, requirementId: req!.id, title, priority: title === "Design" ? "high" as const : "medium" as const }))).returning();
  const edges = [[sign, design], [left, sign], [right, sign], [verify, left], [verify, right], [deploy, verify], [final, deploy]];
  await db.insert(taskDependencies).values(edges.map(([a,b]) => ({ taskId: a!.id, dependsOnTaskId: b!.id })));
  const request = (path: string, method = "GET", body?: unknown, key = owner.rawKey) =>
    fetch(apiUrl + "/api/v1/tasks/" + path, { method, headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(body) });
  const ok = async (response: Promise<Response>) => {
    const r = await response;
    assert.equal(r.status, 200, await r.clone().text());
    return r.json() as Promise<any>;
  };
  const get = (id: string) => ok(request(id));
  const review = (id: string) => get(id + "/review");
  const configure = (id: string, kind: string, targets: string[]) => request(id, "PATCH", { expectedVersion: 1,
    review: { kind, reviewerId: kind === "human" ? createdBy : agent.id, criteria: ["Evidence is complete"], reworkTaskIds: targets, maxRounds: 2 } });
  assert.equal((await configure(sign!.id, "human", [right!.id])).status, 400);
  await ok(configure(sign!.id, "human", [design!.id]));
  await ok(configure(verify!.id, "agent", [left!.id, right!.id]));
  await ok(configure(final!.id, "human", [deploy!.id]));
  assert.equal((await request(design!.id + "/dependencies", "POST", { dependsOnTaskId: final!.id, type: "blocks" })).status, 400);
  let rounds = 0, repaired = false;
  const executor: ThinExecutor = {
    async preflight() { return { blocked: false, retryAt: null, reason: "Fixture" }; },
    async execute({ cwd, prompt }) {
      if (prompt.includes("Review findings and recheck criteria")) {
        assert.match(prompt, /Missing left test/);
        repaired = true;
      }
      await writeFile(join(cwd, "result.md"), "Reproducible fixture evidence");
      if (prompt.includes("Review configuration")) {
        ++rounds;
        await writeFile(join(cwd, "decision.json"), JSON.stringify(rounds === 1
          ? { decision: "changes_requested", checks: [false], targets: [left!.id], summary: "Missing left test" }
          : { decision: "accept", checks: [true], targets: [], summary: "Both tests passed" }));
      }
      return { ok: true, reason: "Fixture", quotaBlocked: false };
    },
  };
  const run = () => runThinOnce({ config: { apiUrl, apiKey: worker.rawKey, nodeId: "review-fixture" },
    projectId, requirementId: req!.id, model: "fixture", effort: "low", timeoutMs: 10000, executor });
  const first = await run();
  assert.equal(first.state, "completed", JSON.stringify(first));
  assert.equal(first.taskId, design!.id);
  await ok(request(sign!.id + "/status", "PATCH", { status: "done" }));
  assert.equal((await run()).taskId, independent!.id);
  assert.equal((await run()).state, "empty");
  const decide = (id: string, state: any, key = owner.rawKey) => request(id + "/review", "POST", {
    expectedVersion: state.version, fingerprint: state.fingerprint, checks: [true], feedback: "Inspected evidence", decision: "accept" }, key);
  const initial = await review(sign!.id);
  assert.equal((await decide(sign!.id, initial, worker.rawKey)).status, 403);
  const concurrent = await Promise.all([decide(sign!.id, initial), decide(sign!.id, initial)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409]);
  const parallel = await Promise.all([run(), run()]);
  assert.deepEqual(new Set(parallel.map(r => r.taskId)), new Set([left!.id, right!.id]));
  assert.ok(parallel.every(r => r.state === "completed"), JSON.stringify(parallel));
  const rejection = await run();
  assert.equal(rejection.taskId, verify!.id);
  const rejected = await review(verify!.id);
  assert.equal(rejected.state, "changes_requested", JSON.stringify({ rejected, rejection }));
  assert.equal((await get(left!.id)).status, "todo");
  const untouched = await get(right!.id);
  assert.equal(untouched.status, "done");
  assert.equal((await run()).taskId, left!.id);
  assert.ok(repaired);
  const repeated = await run();
  assert.equal(repeated.state, "completed", JSON.stringify(repeated));
  const verified = await review(verify!.id);
  assert.equal(verified.state, "accepted");
  assert.equal(verified.history.length, 2);
  assert.equal((await get(right!.id)).version, untouched.version);
  assert.equal((await run()).taskId, deploy!.id);
  assert.equal((await run()).state, "empty");
  const pending = await review(final!.id);
  assert.equal((await ok(decide(final!.id, pending))).state, "accepted");
  assert.equal((await requireCurrentReviews(db, req!.id)).length, 3);
  await db.update(tasks).set({ version: untouched.version + 1 }).where(eq(tasks.id, right!.id));
  await assert.rejects(requireCurrentReviews(db, req!.id), /stale/);
  assert.notEqual((await review(verify!.id)).state, "accepted");
  assert.notEqual((await review(final!.id)).state, "accepted");
  assert.equal((await review(sign!.id)).state, "accepted");
  assert.equal((await decide(final!.id, pending)).status, 409);
  assert.equal((await db.select().from(taskDependencies).where(eq(taskDependencies.taskId, verify!.id))).length, 2);

  // A repeated failure and a zero budget both stop without reopening the source again.
  for (const maxRounds of [0, 2]) {
    const [input, gate] = await db.insert(tasks).values(["Input", "Repeat review"].map(title =>
      ({ title, projectId, createdBy, requirementId: req!.id }))).returning();
    await db.insert(taskDependencies).values({ taskId: gate!.id, dependsOnTaskId: input!.id });
    await ok(request(gate!.id, "PATCH", { expectedVersion: 1, review: {
      kind: "agent", reviewerId: agent.id, criteria: ["Coverage"], reworkTaskIds: [input!.id], maxRounds,
    } }));
    const rejecting: ThinExecutor = { ...executor, async execute({ cwd }) {
      await writeFile(join(cwd, "result.md"), "Missing tests");
      await writeFile(join(cwd, "decision.json"), JSON.stringify({
        decision: "changes_requested", checks: [false], targets: [input!.id], summary: "Missing test evidence",
      }));
      return { ok: true, reason: "Fixture", quotaBlocked: false };
    } };
    for (let n = 0; n < (maxRounds ? 2 : 1); n++) {
      const source = await runThinOnce({ projectId, requirementId: req!.id, config: { apiUrl, apiKey: worker.rawKey, nodeId: "bound" },
        model: "fixture", effort: "low", timeoutMs: 10000, executor: { ...executor, async execute({ cwd }) {
          await writeFile(join(cwd, "result.md"), "Test submission");
          return { ok: true, reason: "Fixture", quotaBlocked: false };
        } } });
      assert.equal(source.taskId, input!.id);
      const result = await runThinOnce({ projectId, requirementId: req!.id, config: { apiUrl, apiKey: worker.rawKey, nodeId: "bound" },
        model: "fixture", effort: "low", timeoutMs: 10000, executor: rejecting });
      assert.equal(result.taskId, gate!.id);
    }
    const view = await review(gate!.id);
    assert.equal(view.state, "escalated", JSON.stringify(view));
    assert.equal(view.history.length, maxRounds ? 2 : 1);
    assert.equal((await get(input!.id)).status, "done");
    assert.equal((await run()).state, "empty");
  }

  const [simple] = await db.insert(requirements).values({ projectId, createdBy, title: "Research only", status: "approved" }).returning();
  await db.insert(tasks).values({ projectId, createdBy, requirementId: simple!.id, title: "Plan research", tags: ["worker:coordinator"] });
  const runSimple = (executor: ThinExecutor) => runThinOnce({ projectId, requirementId: simple!.id,
    config: { apiUrl, apiKey: worker.rawKey, nodeId: "research" }, model: "fixture", effort: "low", timeoutMs: 10000, executor });
  const planned = await runSimple({ ...executor, async execute({ cwd }) {
    await writeFile(join(cwd, "result.md"), "One report, no acceptance required.");
    await writeFile(join(cwd, "plan.json"), JSON.stringify({ projectId, requirements: [{ key: "research", existingId: simple!.id,
      tasks: [{ key: "report", title: "Research report" }] }] }));
    return { ok: true, reason: "Fixture", quotaBlocked: false };
  } });
  assert.equal(planned.state, "completed", JSON.stringify(planned));
  assert.equal((await runSimple(executor)).state, "completed");
  assert.equal((await runSimple(executor)).state, "empty");
  assert.equal((await requireCurrentReviews(db, simple!.id)).length, 0);

  const workflow = requirementWorkflowSchema.parse({ delivery: {}, acceptance: { mode: "manual",
    requiredChecks: ["Evidence is complete"], minimumHumanApprovals: 1 }, integration: {} });
  const [legacy] = await db.insert(requirements).values({ projectId, createdBy, title: "Manual compatibility", status: "approved", workflow }).returning();
  const [report, approval] = await db.insert(tasks).values(["Report", "Approval"].map(title =>
    ({ title, projectId, createdBy, requirementId: legacy!.id }))).returning();
  await db.insert(taskDependencies).values({ taskId: approval!.id, dependsOnTaskId: report!.id });
  await ok(configure(approval!.id, "human", [report!.id]));
  await ok(request(report!.id + "/status", "PATCH", { status: "done" }));
  await ok(decide(approval!.id, await review(approval!.id)));
  const advanced = await createResourceServices(f.owner.context).requirementService.advanceWorkflowStage(db, legacy!.id, {
    stage: "delivery", decision: "complete", expectedRevision: legacy!.workflowStateRevision, checks: [], reason: "Reuse exact human review",
  }, f.owner.context.actor);
  assert.equal(advanced.workflowState?.acceptance, "complete");
  assert.equal(advanced.status, "done");
});
