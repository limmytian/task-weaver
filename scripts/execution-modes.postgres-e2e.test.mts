import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, requirements, tasks, taskDependencies } from "../packages/db/src/index";
import { resourcePostgresFixture } from "../apps/api/src/resource-postgres-fixture";
import { runThinOnce, type ThinExecutor } from "../apps/cli/src/thin-worker";
const requireApi = createRequire(new URL("../apps/api/package.json", import.meta.url));
const { serve } = await import(requireApi.resolve("@hono/node-server"));
const { eq } = await import(requireApi.resolve("drizzle-orm"));
const url = process.env.TW_EXECUTION_RECOVERY_E2E_DATABASE_URL;

test("inline, file, review and manual submission on a mixed plan", { skip: !url, timeout: 120000 }, async t => {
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
  const api = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(apiUrl + "/api/v1/" + path, { method, headers: { authorization: "Bearer " + owner.rawKey, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(res.ok, await res.clone().text());
    return res.json() as Promise<any>;
  };
  const project = "projects/" + projectId;
  const plan = { projectId, requirements: [{ key: "req", title: "Plan", tasks: [{ key: "plain", title: "Plain" },
    { key: "file", title: "Report", execution: { workspace: "files" } }] }] };
  const dry = await api("plans/apply", "POST", { plan, dryRun: true });
  assert.deepEqual(dry.execution.map((item: any) => item.preview.mode), ["direct", "files"]);
  const applied = await api("plans/apply", "POST", { plan });
  for (const item of applied.refs.tasks) {
    const task = await api("tasks/" + item.id);
    assert.equal(task.expectedAt, null);
    assert.equal(task.preview.mode, item.key === "plain" ? "direct" : "files");
  }
  const requirement = await api(project + "/requirements", "POST", { title: "Mixed" });
  assert.equal(requirement.expectedAt, null);
  const requirementId = requirement.id;
  const create = (title: string, fields = {}) => api(project + "/tasks", "POST", { requirementId, title, ...fields });
  const direct = await create("Summary", { description: "\u6c47\u603b\u4eca\u5929\u5df2\u5b8c\u6210\u7684\u4efb\u52a1\uff0c\u76f4\u63a5\u628a\u7ed3\u8bba\u5199\u56de\u4efb\u52a1" });
  const collect = await create("Collect", { tags: ["worker:collect"] });
  const review = await create("Verify", { tags: ["worker:acceptance"] });
  const files = await create("File work", { description: "Upload a report without Git" });
  const humanReview = await create("Manual signoff");
  const integration = await create("Human integration", { tags: ["worker:integration"], assignee: createdBy, assigneeType: "human" });
  const manual = await create("Human", { assignee: createdBy, assigneeType: "human" });
  assert.equal(collect.expectedAt, null);
  const detail = (id: string) => api("tasks/" + id);
  assert.equal((await detail(collect.id)).preview.mode, "direct");
  await api("tasks/" + collect.id, "PATCH", { execution: { workspace: "files" } });
  assert.equal((await detail(collect.id)).preview.mode, "files");
  await api("tasks/" + collect.id, "PATCH", { execution: {} });
  await db.insert(taskDependencies).values([ [collect, direct], [review, collect], [files, review], [humanReview, manual], [integration, humanReview] ].map(([a,b]) => ({ taskId: a.id, dependsOnTaskId: b.id })));
  await api("tasks/" + humanReview.id, "PATCH", { expectedVersion: humanReview.version,
    review: { kind: "human", reviewerId: createdBy, criteria: ["Verify link"], reworkTaskIds: [manual.id] } });
  await api("requirements/" + requirementId, "PATCH", { status: "approved" });
  let count = 0;
  const executor: ThinExecutor = {
    async preflight() { return { blocked: false, retryAt: null, reason: "Fixture" }; },
    async execute({ cwd, directOutput, prompt }) {
      count++;
      if (directOutput) {
        if (count === 2) assert.match(prompt, /First conclusion/);
        await writeFile(directOutput, count === 1 ? "First conclusion" : "Collected conclusion");
      } else {
        if (count === 3) {
          assert.match(await readFile(join(cwd, "inputs/manifest.json"), "utf8"), /Collected conclusion/);
          await writeFile(join(cwd, "decision.json"), JSON.stringify({ decision: "accept", summary: "Verified" }));
        }
        await writeFile(join(cwd, "result.md"), "File evidence");
      }
      return { ok: true, reason: "Done", quotaBlocked: false };
    },
  };
  const run = () => runThinOnce({ config: { apiUrl, apiKey: worker.rawKey, nodeId: "mode-fixture" },
    projectId, requirementId, model: "fixture", effort: "low", timeoutMs: 10000, executor });
  let lost = false;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (request, init) => {
    const response = await originalFetch(request, init);
    if (!lost && String(request).endsWith("/thin-workers/result") && response.ok) {
      lost = true;
      throw new TypeError("Fixture dropped the first successful result response");
    }
    return response;
  };
  for (const task of [direct, collect, review, files]) {
    const outcome = await run();
    assert.equal(outcome.state, "completed", JSON.stringify(outcome));
    assert.equal(outcome.taskId, task.id);
    if (task === direct || task === collect) {
      await assert.rejects(stat(join(root, ".task-weaver", "task-workspaces", projectId, task.id)), { code: "ENOENT" });
      const result = await detail(task.id);
      assert.equal(result.submissions.length, 1);
      assert.equal(result.submissions[0].workerAttemptId, outcome.attemptId);
      assert.equal(result.submissions[0].attachmentFileVersionId, null);
    }
    if (task === files) assert.equal(outcome.workspacePath, undefined);
  }
  assert.deepEqual((await detail(collect.id)).submissions[0].inlineResult.inputs, [(await detail(direct.id)).submissions[0].id]);
  await api("tasks/" + manual.id, "PATCH", { expectedVersion: manual.version, submit: { text: "Manual result", url: "https://example.test/pr/1" } });
  assert.equal((await detail(manual.id)).submissions[0].inlineResult.text, "Manual result");
  assert.equal((await detail(manual.id)).status, "done");
  assert.equal(lost, true);
  const submit = () => api("tasks/" + integration.id, "PATCH", { expectedVersion: integration.version, submit: { url: "https://example.test/pr/2" } });
  await assert.rejects(submit());
  const state = await api("tasks/" + humanReview.id + "/review");
  await api("tasks/" + humanReview.id + "/review", "POST", { expectedVersion: state.version, fingerprint: state.fingerprint,
    checks: [true], feedback: "Verified", decision: "accept" });
  assert.equal((await submit()).status, "done");
});
