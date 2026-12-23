import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { createDb, runMigrations, apiKeys, requirements, tasks, taskDependencies, taskStatusLog, workerAttempts, projects } from "@task-weaver/db";
import { createThinWorkerService } from "@task-weaver/core";
import { resourcePostgresFixture } from "./resource-postgres-fixture";

const url = process.env.TW_EXECUTION_RECOVERY_E2E_DATABASE_URL;
test("progress changes preserve execution, evidence, authority and child status", { skip: !url, timeout: 60000 }, async t => {
  const parsed = new URL(url!);
  assert.equal(parsed.hostname, "127.0.0.1");
  assert.equal(parsed.pathname, "/tw_execution_recovery_e2e");
  await runMigrations(url!);
  const db = createDb(url!);
  t.after(() => db.$client.end());
  const f = await resourcePostgresFixture(db, url!);
  const projectId = f.project.id, createdBy = f.owner.context.actor.id;
  const agent = await f.identity.createAgent(f.owner.headers, { displayName: "Progress collaborator" });
  await f.identity.setMembership(f.owner.headers, projectId, agent.id, { role: "maintainer", explicitPermissions: [] });
  const issue = (id: string) => f.identity.issueKey(f.owner.headers, id, { name: "Progress fixture", expiresAt: null,
    grants: [{ scope: "project", projectId, permissions: ["resource.read", "resource.write", "project.manage", "execution.run"] }] });
  const workerKey = await issue(agent.id);
  const ownerKey = await issue(createdBy);
  const revoked = await issue(createdBy);
  const headers = new Headers({ authorization: "Bearer " + workerKey.rawKey, "content-type": "application/json" });
  const api = (path: string, body?: unknown, auth = f.owner.headers, method = body ? "PATCH" : "GET") =>
    f.app.request("/api/v1" + path, { method, headers: auth, body: body ? JSON.stringify(body) : undefined });
  const json = async (response: Response, status = 200) => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json() as Promise<any>;
  };
  const server = serve({ fetch: f.app.fetch, hostname: "127.0.0.1", port: 0 });
  if (!server.listening) await once(server, "listening");
  t.after(() => { if ("closeAllConnections" in server) server.closeAllConnections(); server.close(); });
  const dir = await mkdtemp(join(tmpdir(), "tw-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url)), ...args, "--json"],
    { env: { ...process.env, TW_CONFIG_DIR: dir, TW_API_KEY: ownerKey.rawKey, TW_API_URL: "http://127.0.0.1:" + (server.address() as { port: number }).port } })).stdout);
  const [req] = await db.insert(requirements).values({ projectId, createdBy, title: "Legacy", status: "ready_to_merge" }).returning();
  const requirementId = req!.id;
  const [a, b] = await db.insert(tasks).values(["First", "Second"].map(title => ({ projectId, requirementId, createdBy, title }))).returning();
  await db.insert(taskDependencies).values({ taskId: b!.id, dependsOnTaskId: a!.id, type: "blocks" });
  const reqPath = "/requirements/" + requirementId;
  const taskPath = "/tasks/" + b!.id + "/status";
  const projectPath = "/projects/" + projectId;
  for (const status of ["in_progress", "in_review", "done", "in_progress"]) {
    const record = await json(await api(reqPath, { status }, headers));
    assert.equal(record.status, status);
    assert.deepEqual(record.workflowState, req!.workflowState);
  }
  assert.equal((await json(await api(reqPath, { status: "draft", expectedStatus: "done" }), 409)).code, "progress_changed");
  const done = await cli("task", "status", b!.id, "done");
  assert.equal(done.warnings[0].code, "unfinished_dependencies");
  assert.ok(done.completedAt);
  assert.equal((await json(await api(taskPath, { status: "done" }))).changed, false);
  assert.equal((await db.select().from(taskStatusLog).where(eq(taskStatusLog.taskId, b!.id))).length, 1);
  const race = await Promise.all(["in_progress", "in_review"].map(status => api(taskPath, { status, expectedVersion: done.version }, headers)));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const [reopened] = await json(await api("/tasks/batch", { updates: [{ id: b!.id, status: "todo" }] }, headers));
  assert.equal(reopened.completedAt, null);
  const rollback = await api("/tasks/batch", { updates: [
    { id: a!.id, status: "done" }, { id: b!.id, status: "done", expectedVersion: done.version },
  ] });
  assert.equal(rollback.status, 409);
  assert.equal((await json(await api(reqPath))).status, "in_progress");
  assert.equal((await json(await api("/tasks/" + a!.id))).status, "todo");
  const personal = await json(await api("/personal/tasks", { title: "Personal" }, f.owner.headers, "POST"), 201);
  for (const status of ["done", "todo"]) assert.equal((await json(await api("/tasks/" + personal.id + "/status", { status }))).status, status);
  assert.ok([403, 404].includes((await api("/tasks/" + personal.id + "/status", { status: "done" }, f.outsider.headers)).status));
  const worker = createThinWorkerService(await f.auth.resolve(headers));
  const acquire = () => worker.acquire(db, { projectId, workerId: randomUUID(), nodeId: "progress", executor: "codex", model: "fixture" });
  assert.equal((await cli("project", "update", projectId, "--status", "archived")).status, "archived");
  await assert.rejects(acquire());
  await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, revoked.id));
  const revokedHeaders = new Headers({ authorization: "Bearer " + revoked.rawKey, "content-type": "application/json" });
  assert.ok([401, 403].includes((await api(projectPath, { status: "active" }, revokedHeaders)).status));
  assert.equal((await json(await api(projectPath, { status: "archived" }, headers))).changed, false);
  assert.equal((await json(await api(reqPath))).status, "in_progress");
  assert.equal((await json(await api("/tasks/" + b!.id))).status, "todo");
  assert.ok([403, 404].includes((await api(taskPath, { status: "done" }, headers)).status));
  assert.ok([403, 404].includes((await api(projectPath, { status: "active", name: "Unauthorized edit" })).status));
  assert.equal((await json(await api(projectPath, { status: "active" }, headers))).status, "active");
  assert.equal((await cli("req", "update", requirementId, "--status", "done")).status, "done");
  assert.equal((await cli("req", "update", requirementId, "--status", "in_progress")).status, "in_progress");
  assert.equal((await db.query.projects.findFirst({ where: eq(projects.id, projectId) }))!.name, f.project.name);
  assert.ok([401, 403].includes((await api(projectPath, undefined, revokedHeaders)).status));
  assert.equal((await cli("project", "update", projectId, "--status", "archived")).status, "archived");
  assert.equal((await cli("project", "update", projectId, "--status", "active")).status, "active");
  const run = await acquire();
  assert.equal(run.task!.id, a!.id);
  assert.equal((await acquire()).attempt, null);
  const fence = { attemptId: run.attempt!.id, workerId: run.attempt!.workerId, token: run.token! };
  for (const path of [projectPath, reqPath, "/tasks/" + a!.id + "/status"]) {
    const failure = await json(await api(path, { status: path === projectPath ? "archived" : "done" }), 409);
    assert.equal(failure.code, "execution_pending");
  }
  await db.update(workerAttempts).set({ status: "attention", result: { outcome: "quota", resumable: true } }).where(eq(workerAttempts.id, fence.attemptId));
  const restricted = await f.identity.issueKey(f.owner.headers, createdBy, { name: "Collaborator", expiresAt: null,
    grants: [{ scope: "project", projectId, permissions: ["resource.read", "resource.write"] }] });
  const limited = new Headers({ authorization: "Bearer " + restricted.rawKey, "content-type": "application/json" });
  assert.equal((await api("/tasks/" + a!.id + "/status", { status: "cancelled" }, limited)).status, 403);
  const cancel = () => api("/tasks/" + a!.id + "/status", { status: "cancelled" });
  assert.equal((await json(await cancel())).status, "cancelled");
  assert.equal((await json(await cancel())).changed, false);
  assert.equal((await db.query.workerAttempts.findFirst({ where: eq(workerAttempts.id, fence.attemptId) }))!.status, "resolved");
  await assert.rejects(worker.heartbeat(db, { ...fence, durationSeconds: 120 }));
  await assert.rejects(worker.result(db, { ...fence, outcome: "attention", resultKey: randomUUID(), summary: "Late" }));
  assert.equal((await json(await api("/tasks/" + a!.id + "/status", { status: "todo" }), 409)).code, "cancelled_terminal");
});
