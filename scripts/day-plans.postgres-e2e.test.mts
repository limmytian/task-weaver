import { fingerprint } from "../apps/cli/src/thin-quota";
import { randomUUID } from "node:crypto";
import { createThinWorkerService } from "../packages/core/src/services/thin-worker";
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, tasks, workerAttempts } from "../packages/db/src/index";
import { resourcePostgresFixture } from "../apps/api/src/resource-postgres-fixture";
import { runThinOnce, type ThinExecutor } from "../apps/cli/src/thin-worker";
const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { serve } = await import(requireApi.resolve("@hono/node-server"));
const { eq } = await import(requireApi.resolve("drizzle-orm"));
const url = process.env.TW_EXECUTION_RECOVERY_E2E_DATABASE_URL;

test(
  "day scope, readiness, reconnect, lost receipts, pause and late writes",
  { skip: !url, timeout: 120000 },
  async (t) => {
    assert.equal(new URL(url!).hostname, "127.0.0.1");
    assert.equal(new URL(url!).pathname, "/tw_execution_recovery_e2e");
    await runMigrations(url!);
    const db = createDb(url!);
    t.after(() => db.$client.end());
    const root = await mkdtemp(join(tmpdir(), "tw-reviews-"));
    const previous = { ...process.env };
    Object.assign(process.env, {
      HOME: root,
      TW_CONFIG_DIR: join(root, "cli"),
      TW_ATTACHMENT_STORAGE_DIR: join(root, "storage"),
    });
    t.after(async () => {
      for (const name of ["HOME", "TW_CONFIG_DIR", "TW_ATTACHMENT_STORAGE_DIR"])
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      await rm(root, { recursive: true, force: true });
    });
    const f = await resourcePostgresFixture(db, url!);
    const projectId = f.project.id,
      createdBy = f.owner.context.actor.id;
    const agent = await f.identity.createAgent(f.owner.headers, { displayName: "Acceptance worker" });
    await f.identity.setMembership(f.owner.headers, projectId, agent.id, {
      role: "maintainer",
      explicitPermissions: [],
    });
    const issue = (id: string) =>
      f.identity.issueKey(f.owner.headers, id, {
        name: "Acceptance",
        expiresAt: null,
        grants: [
          {
            scope: "project",
            projectId,
            permissions: ["resource.read", "resource.write", "execution.run", "project.manage"],
          },
        ],
      });
    const owner = await issue(createdBy),
      worker = await issue(agent.id);
    let heartbeats = 0,
      results = 0,
      receipts = 0;
    const server = serve({
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/heartbeat") && ++heartbeats === 1) return new Response("Offline", { status: 503 });
        if (path.endsWith("/receipt")) receipts++;
        const response = await f.app.fetch(request);
        if (path.endsWith("/result") && ++results === 1 && response.ok)
          return new Response("Receipt lost", { status: 502 });
        return response;
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    t.after(() => server.close());
    if (!server.listening) await once(server, "listening");
    const apiUrl = "http://127.0.0.1:" + server.address().port;
    const api = async (path: string, method = "GET", body?: unknown) => {
      const res = await fetch(apiUrl + "/api/v1/" + path, {
        method,
        headers: { authorization: "Bearer " + owner.rawKey, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.ok(res.ok, await res.clone().text());
      return res.json() as Promise<any>;
    };
    const project = "projects/" + projectId;
    const day = (action: string, input: object) => api("thin-workers/day/" + action, "POST", { projectId, ...input });
    const req = await api(project + "/requirements", "POST", { title: "Morning" });
    const other = await api(project + "/requirements", "POST", { title: "Another draft" });
    const add = (title: string, fields = {}) =>
      api(project + "/tasks", "POST", { requirementId: req.id, title, ...fields });
    const blocked = await add("Incomplete Git setup", { priority: "urgent", execution: { workspace: "git" } });
    const first = await add("First", { priority: "high" });
    const second = await add("Second");
    const manual = await add("Owner", { assigneeType: "human", assignee: createdBy });
    const omitted = await add("Omitted", { priority: "urgent" });
    const scope = { taskIds: [blocked.id, first.id, second.id, manual.id], retries: 1, repairs: 0 };
    const before = await day("preview", scope);
    assert.equal(before.rows.find((row: any) => row.id === first.id).reason, "No matching online worker");
    assert.equal((await api("requirements/" + req.id)).status, "draft");
    const auth = await f.auth.resolve(new Headers({ authorization: "Bearer " + worker.rawKey }));
    const workerService = createThinWorkerService(auth);
    const model = "fixture",
      nodeId = "day-test",
      workerId = randomUUID();
    const presence = {
      workerId,
      nodeId,
      projectId,
      capabilities: { files: true, git: false, resident: true, signoff: false },
    };
    await workerService.presence(db, presence);
    const quota = { workerId, nodeId, projectId, model, source: fingerprint(["shared", "day-fixture"]) };
    const probe = await workerService.checkQuota(db, quota);
    await workerService.checkQuota(db, {
      ...quota,
      report: { probe: probe.probe!, observation: { state: "available", retryAt: null } },
    });
    const sibling = { ...presence, workerId: randomUUID(), nodeId: "sibling" };
    await workerService.presence(db, sibling);
    await workerService.checkQuota(db, { ...quota, workerId: sibling.workerId, nodeId: sibling.nodeId });
    const check = await day("preview", scope);
    assert.equal(check.resources.length, 1);
    assert.equal(check.resources[0].workers.length, 2);
    assert.equal(check.rows.find((row: any) => row.id === first.id).reason, "Awaiting approval");
    assert.equal(check.rows.find((row: any) => row.id === manual.id).reason, "Human decision");
    await assert.rejects(day("confirm", { ...scope, fingerprint: before.fingerprint }), /changed/);
    const input = { ...scope, fingerprint: check.fingerprint };
    const forbidden = await fetch(apiUrl + "/api/v1/thin-workers/day/confirm", {
      method: "POST",
      headers: { authorization: "Bearer " + worker.rawKey, "content-type": "application/json" },
      body: JSON.stringify({ projectId, ...input }),
    });
    assert.equal(forbidden.status, 403);
    const plan = await day("confirm", input);
    await assert.rejects(day("confirm", input));
    assert.equal((await api("requirements/" + other.id)).status, "draft");
    const acquire = () =>
      workerService.acquire(db, { projectId, workerId, nodeId, model, quotaId: probe.quotaId, executor: "codex" });
    const control = (revision: number, paused: boolean) => day("control", { planId: plan.id, revision, paused });
    await control(1, true);
    await assert.rejects(control(1, false));
    assert.equal((await acquire()).attempt, null);
    await control(2, false);
    let executed = 0;
    const executor: ThinExecutor = {
      async preflight() {
        throw new Error("Cached quota must be reused");
      },
      async execute({ directOutput }) {
        executed++;
        await writeFile(directOutput!, "Verified once");
        return { ok: true, reason: "Done", quotaBlocked: false };
      },
    };
    const run = () =>
      runThinOnce({
        config: { apiUrl, apiKey: worker.rawKey, nodeId },
        projectId,
        workerId,
        model,
        effort: "low",
        timeoutMs: 10000,
        executor,
        quotaSource: "day-fixture",
      });
    // Use the runner's actual shared-source key when acquiring.
    const completed = await run();
    assert.equal(completed.state, "completed", JSON.stringify(completed));
    assert.equal(completed.taskId, first.id);
    assert.deepEqual([executed, results, receipts], [1, 1, 1]);
    const report = await day("report", { planId: plan.id });
    const answer = report.rows.find((row: any) => row.id === first.id);
    assert.equal(answer.output.result.text, "Verified once");
    assert.equal(answer.reconnects, 1);
    assert.equal(report.rows.length, 4);
    assert.equal(report.rows.filter((row: any) => row.requiresAction).length, 2);
    assert.equal((await day("report", { until: "2000-01-01T00:00:00.000Z" })).plan, null);
    await db.update(tasks).set({ description: "Changed after approval" }).where(eq(tasks.id, second.id));
    assert.equal((await acquire()).attempt, null);
    await db.update(tasks).set({ description: second.description }).where(eq(tasks.id, second.id));
    const live = await acquire();
    assert.equal(live.task?.id, second.id);
    await control(3, true);
    await control(4, false);
    const fence = { workerId, attemptId: live.attempt!.id, token: live.token! };
    await assert.rejects(workerService.heartbeat(db, fence));
    await assert.rejects(
      workerService.result(db, {
        ...fence,
        resultKey: randomUUID(),
        summary: "Late",
        outcome: "done",
        inlineResult: { text: "Late" },
      }),
    );
    assert.equal((await acquire()).attempt, null);
    assert.equal((await api("tasks/" + omitted.id)).status, "todo");
    assert.equal(
      (await db.query.workerAttempts.findFirst({ where: eq(workerAttempts.id, fence.attemptId) }))?.status,
      "attention",
    );
  },
);
