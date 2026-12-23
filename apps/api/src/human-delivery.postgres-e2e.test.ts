import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createDb, runMigrations, activityLog, requirements, requirementRepositories, reviewRuns } from "@task-weaver/db";
import { eq } from "drizzle-orm";
import { resourcePostgresFixture } from "./resource-postgres-fixture";
const databaseUrl = process.env.TW_HUMAN_DELIVERY_E2E_DATABASE_URL;
test("human PR reconciliation verifies server evidence, authority, leases, retries and completion", { skip: !databaseUrl, timeout: 120_000 }, async t => {
  const url = new URL(databaseUrl!); assert.equal(url.hostname, "127.0.0.1"); assert.equal(url.pathname, "/tw_human_delivery_e2e");
  await runMigrations(databaseUrl!); const db = createDb(databaseUrl!); t.after(() => db.$client.end());
  const f = await resourcePostgresFixture(db, databaseUrl!);
  const api = (path: string, method = "GET", body?: unknown, headers = f.owner.headers) => f.app.request(`/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = async (response: Response, status = 200): Promise<any> => { assert.equal(response.status, status, await response.clone().text()); return response.json(); };
  const repo = await json(await api("/repositories", "POST", { host: "github.com", namespace: "acme", name: "app", provider: "github", visibility: "private", ownerId: f.owner.context.actor.id, ownerType: "human", defaultBranch: "main" }), 201);
  const create = async (workflow?: unknown) => {
    const r = await json(await api(`/projects/${f.project.id}/requirements`, "POST", { title: "Human PR", status: "approved", ...(workflow ? { workflow } : {}) }), 201);
    const link = await json(await api(`/requirements/${r.id}/repositories`, "POST", { repositoryId: repo.id, baseBranch: "main", workingBranch: "feature" }), 201);
    return { r, link };
  };
  const initial = await create();
  const retryCase = await create();
  await db.update(requirementRepositories).set({ deliveryStatus: "failed", failureCode: "remote_identity_mismatch", retryPhase: "execution", retryRole: "executor", retryPolicy: "manual" }).where(eq(requirementRepositories.id, retryCase.link.id));
  const retry = (headers = f.owner.headers) => api(`/requirement-repositories/${retryCase.link.id}/retry`, "POST", { reason: "Verified repository origin" }, headers);
  assert.equal((await retry(f.outsider.headers)).status, 404);
  const limitedRetryKey = await f.identity.issueKey(f.owner.headers, f.owner.context.actor.id, { name: "Retry without project management", expiresAt: null, grants: [
    { scope: "project", projectId: f.project.id, permissions: ["resource.read", "resource.write", "repository.manage"] },
    { scope: "personal", actorId: f.owner.context.actor.id, permissions: ["resource.read"] },
  ] });
  assert.equal((await retry(new Headers({ authorization: `Bearer ${limitedRetryKey.rawKey}`, "content-type": "application/json" }))).status, 403);
  assert.equal((await json(await retry())).link.deliveryStatus, "pending");
  assert.equal((await retry()).status, 400);
  const retryAudit = await db.query.activityLog.findMany({ where: eq(activityLog.entityId, retryCase.r.id) });
  assert.equal(retryAudit.filter(a => a.action === "repository_delivery_retry_requested").length, 1);
  // A historical progress edit must leave real repository delivery unchanged.
  await db.update(requirements).set({ workflow: null, workflowSource: null }).where(eq(requirements.id, initial.r.id));
  let current = initial.link;
  let row = { number: 12, html_url: "https://github.com/acme/app/pull/12", state: "open", merged: false, merged_at: null as string | null, merge_commit_sha: null as string | null, head: { sha: "a".repeat(40), ref: "feature" }, base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/app" } } };
  const originalFetch = globalThis.fetch; let reads = 0;
  globalThis.fetch = async (path, options) => { assert.equal(String(path), "https://api.github.com/repos/acme/app/pulls/12"); assert.equal(options?.redirect, "error"); reads++; return Response.json(row); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const input = () => ({ pullRequestUrl: row.html_url, reason: "Synchronize externally delivered PR", expectedRevision: current.externalSyncRevision, expectedUpdatedAt: current.updatedAt, idempotencyKey: randomUUID() });
  const sync = (body = input(), headers = f.owner.headers) => api(`/requirement-repositories/${current.id}/human-sync`, "POST", body, headers);
  assert.equal((await sync(input(), f.outsider.headers)).status, 404); assert.equal(reads, 0);
  assert.equal((await sync({ ...input(), snapshot: row } as any)).status, 400);
  assert.equal((await sync({ ...input(), pullRequestUrl: "https://github.com/evil/app/pull/12" })).status, 400);
  assert.equal((await sync({ ...input(), expectedRevision: 99 })).status, 409);
  row.base.ref = "other"; assert.equal((await sync()).status, 400); row.base.ref = "main";
  const concurrentRequests = [input(), input()];
  const concurrent = await Promise.all(concurrentRequests.map(body => sync(body)));
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
  const successIndex = concurrent.findIndex(response => response.status === 200);
  const openRequest = concurrentRequests[successIndex]!;
  const open = await json(concurrent[successIndex]!); current = open.link;
  assert.equal(current.deliveryStatus, "in_review"); assert.equal(current.reviewStatus, "pending");
  const corrected = await json(await api(`/requirements/${initial.r.id}`, "PATCH", { status: "done" }));
  assert.equal(corrected.status, "done");
  assert.equal((await db.query.requirementRepositories.findFirst({ where: eq(requirementRepositories.id, current.id) }))!.deliveryStatus, "in_review");
  await json(await api(`/requirements/${initial.r.id}`, "PATCH", { status: "approved" }));
  const limitedKey = await f.identity.issueKey(f.owner.headers, f.owner.context.actor.id, { name: "No project management", expiresAt: null, grants: [
    { scope: "project", projectId: f.project.id, permissions: ["resource.read", "resource.write", "repository.manage"] },
    { scope: "personal", actorId: f.owner.context.actor.id, permissions: ["resource.read"] },
  ] });
  assert.equal((await sync(input(), new Headers({ authorization: `Bearer ${limitedKey.rawKey}`, "content-type": "application/json" }))).status, 403);
  const beforeRetryReads = reads; assert.equal((await json(await sync(openRequest))).idempotent, true); assert.equal(reads, beforeRetryReads);
  assert.equal((await sync({ ...openRequest, reason: "Different request" })).status, 409);
  assert.equal((await sync({ ...input(), expectedUpdatedAt: initial.link.updatedAt })).status, 409);
  row.state = "closed"; current = (await json(await sync())).link; assert.equal(current.deliveryStatus, "failed");
  row.state = "open"; current = (await json(await sync())).link; assert.equal(current.deliveryStatus, "in_review");
  row.head.sha = "d".repeat(40); assert.equal((await sync()).status, 409); row.head.sha = "a".repeat(40);
  assert.equal((await api(`/requirements/${initial.r.id}/claim`, "POST", { durationMinutes: 5 })).status, 409);
  await f.identity.setMembership(f.owner.headers, f.project.id, f.outsider.context.actor.id, { role: "maintainer", explicitPermissions: [] });
  const agent = await f.identity.createAgent(f.owner.headers, { displayName: "Worker regression" });
  await f.identity.setMembership(f.owner.headers, f.project.id, agent.id, { role: "maintainer", explicitPermissions: [] });
  const key = await f.identity.issueKey(f.owner.headers, agent.id, { name: "Fixture", expiresAt: null, grants: [{ scope: "project", projectId: f.project.id, permissions: ["resource.read", "resource.write", "execution.run", "repository.manage", "project.manage"] }, { scope: "personal", actorId: f.owner.context.actor.id, permissions: ["resource.read"] }] });
  const agentHeaders = new Headers({ authorization: `Bearer ${key.rawKey}`, "content-type": "application/json" });
  assert.equal((await sync(input(), agentHeaders)).status, 403);
  const acquireWorker = async (requirementId: string, taskId: string) => {
    const workerId = randomUUID();
    const lane = await json(await api("/thin-workers/acquire", "POST", { projectId: f.project.id, requirementId, workerId, nodeId: "human-delivery-fixture", executor: "codex", model: "fixture" }, agentHeaders));
    assert.equal(lane.task?.id, taskId);
    return { attemptId: lane.attempt.id, workerId, token: lane.token };
  };
  const interruptWorker = async (fence: Awaited<ReturnType<typeof acquireWorker>>) => {
    await json(await api("/thin-workers/release", "POST", { ...fence, resultKey: randomUUID(), reason: "Fixture worker stopped before publishing" }, agentHeaders));
  };
  const resolveWorker = async (attemptId: string) => {
    await json(await api("/thin-workers/resolve", "POST", { attemptId, disposition: "review", reason: "Inspected the stopped worker and its external effects" }));
  };
  const initialTask = await json(await api(`/projects/${f.project.id}/tasks`, "POST", { requirementId: initial.r.id, title: "Contended PR delivery" }), 201);
  const worker = await acquireWorker(initial.r.id, initialTask.id);
  assert.equal((await sync()).status, 409);
  await interruptWorker(worker);
  assert.equal((await sync()).status, 409);
  await resolveWorker(worker.attemptId);
  await json(await api(`/tasks/${initialTask.id}/status`, "PATCH", { status: "done", reason: "Inspected completed delivery evidence" }));
  row.state = "closed"; row.merged = true; row.merged_at = "2026-10-15T10:00:00Z"; row.merge_commit_sha = "c".repeat(40);
  const mergedRequest = input(); const merged = await json(await sync(mergedRequest)); current = merged.link;
  assert.equal(current.deliveryStatus, "merged"); assert.equal(current.reviewStatus, "pending"); assert.equal(current.mergerActorType, "human"); assert.equal(current.mergerDaemonId, null); assert.equal(current.externalState.mergeCommit, row.merge_commit_sha);
  assert.equal((await json(await api(`/requirements/${initial.r.id}`, "PATCH", { status: "done" }))).status, "done");
  assert.equal((await json(await sync(mergedRequest))).idempotent, true); assert.equal((await sync()).status, 400);
  const audit = await db.query.activityLog.findMany({ where: eq(activityLog.entityId, initial.r.id) });
  assert.equal(audit.filter(a => a.action === "repository_delivery_human_reconciled").length, 4);
  const workflow = await create({ delivery: { method: "git_pr" }, acceptance: { mode: "manual" }, integration: { mode: "manual", method: "git_provider" } });
  current = workflow.link; await json(await sync());
  const unchanged = await json(await api(`/requirements/${workflow.r.id}`)); assert.equal(unchanged.status, "approved"); assert.equal(unchanged.workflowState.acceptance, "pending");
  assert.equal(unchanged.workflowOutputs[0].headCommit, row.head.sha);
  const workflowProgress = await json(await api(`/requirements/${workflow.r.id}`, "PATCH", { status: "done" }));
  assert.deepEqual(workflowProgress.workflowState, unchanged.workflowState);
  const restored = await json(await api(`/requirements/${workflow.r.id}`, "PATCH", { status: "approved" }));
  let stateRevision = restored.workflowStateRevision;
  for (const stage of ["delivery", "acceptance", "integration"]) {
    const advanced = await json(await api(`/requirements/${workflow.r.id}/workflow-advance`, "POST", { stage, expectedRevision: stateRevision, reason: "Human verified configured stage" }));
    stateRevision = advanced.workflowStateRevision;
    if (stage === "integration") assert.equal(advanced.status, "done");
  }
  assert.equal((await api(`/requirement-repositories/${current.id}/forge-sync`, "POST", { snapshot: row })).status, 400);
  // An explicit current head can reconcile a pending delivery without inventing acceptance.
  const changed = await create({ delivery: { method: "git_branch" }, acceptance: { mode: "manual" }, integration: { mode: "manual", method: "git_provider" } });
  current = changed.link;
  row.state = "open"; row.merged = false; row.merged_at = null; row.merge_commit_sha = null;
  current = (await json(await sync())).link;
  row.head.sha = "d".repeat(40);
  assert.equal((await sync()).status, 409);
  assert.equal((await sync({ ...input(), expectedHeadCommit: "e".repeat(40) } as any)).status, 409);
  for (const status of ["running", "approved"] as const) {
    const [review] = await db.insert(reviewRuns).values({ requirementId: changed.r.id, requirementRepositoryId: current.id, attempt: status === "running" ? 1 : 2, headCommit: "a".repeat(40), baseCommit: "b".repeat(40), status, reviewerActorId: f.owner.context.actor.id, reviewerActorType: "human" }).returning();
    assert.equal((await sync({ ...input(), expectedHeadCommit: row.head.sha } as any)).status, 400, "Head reconciliation cannot carry active or approved review evidence");
    await db.update(reviewRuns).set({ status: "superseded" }).where(eq(reviewRuns.id, review!.id));
  }
  for (const state of ["failed", "changes_requested", "skipped"] as const) {
    await db.update(requirements).set({ workflowState: { delivery: "pending", acceptance: state, integration: "pending" } }).where(eq(requirements.id, changed.r.id));
    assert.equal((await sync({ ...input(), expectedHeadCommit: row.head.sha } as any)).status, 400, "Only pending workflows may adopt a changed head");
  }
  await db.update(requirements).set({ workflowState: { delivery: "pending", acceptance: "pending", integration: "pending" } }).where(eq(requirements.id, changed.r.id));
  const confirmedRequest = { ...input(), expectedHeadCommit: row.head.sha };
  current = (await json(await sync(confirmedRequest))).link;
  assert.equal(current.headCommit, row.head.sha); assert.equal(current.pushedCommit, row.head.sha);
  assert.equal(current.reviewStatus, "pending"); assert.equal(current.reviewerActorId, null);
  assert.equal((await json(await sync(confirmedRequest))).idempotent, true);
  assert.equal((await sync({ ...confirmedRequest, expectedHeadCommit: "e".repeat(40) } as any)).status, 409);
  const pending = await json(await api(`/requirements/${changed.r.id}`));
  assert.deepEqual(pending.workflowState, { delivery: "pending", acceptance: "pending", integration: "pending" });
  assert.ok(pending.workflowOutputs.some((output: any) => output.headCommit === row.head.sha));
  await json(await api(`/requirements/${changed.r.id}/workflow-advance`, "POST", { stage: "delivery", expectedRevision: pending.workflowStateRevision, reason: "Verified current delivery" }));
  row.head.sha = "e".repeat(40);
  assert.equal((await sync({ ...input(), expectedHeadCommit: row.head.sha } as any)).status, 400, "Completed stages cannot retain stale head acceptance");
  const mergedChanged = await create({ delivery: { method: "git_branch" }, acceptance: { mode: "manual" }, integration: { mode: "manual", method: "git_provider" } });
  current = mergedChanged.link; row.head.sha = "a".repeat(40);
  current = (await json(await sync())).link;
  row.head.sha = "f".repeat(40); row.state = "closed"; row.merged = true; row.merged_at = "2026-10-15T10:00:00Z"; row.merge_commit_sha = "c".repeat(40);
  current = (await json(await sync({ ...input(), expectedHeadCommit: row.head.sha } as any))).link;
  assert.equal(current.deliveryStatus, "merged"); assert.equal(current.reviewStatus, "pending");
  const reconciled = await json(await api(`/requirements/${mergedChanged.r.id}`));
  assert.deepEqual(reconciled.workflowState, { delivery: "pending", acceptance: "pending", integration: "pending" });
  row.head.sha = "d".repeat(40);
  assert.equal((await sync({ ...input(), expectedHeadCommit: row.head.sha } as any)).status, 400, "Terminal delivery heads cannot be replaced");
  row.head.sha = "a".repeat(40);
  // Reproduce the released defect: a legacy requirement directly integrated without a PR.
  const direct = await create();
  await db.update(requirements).set({ workflow: null, workflowSource: null }).where(eq(requirements.id, direct.r.id));
  const task = await json(await api(`/projects/${f.project.id}/tasks`, "POST", { requirementId: direct.r.id, title: "Delivered task" }), 201);
  let directLink = direct.link;
  let targetName = "main";
  const deliveredCommit = "e".repeat(40);
  globalThis.fetch = async path => {
    if (String(path).endsWith("/branches/main")) return Response.json({ name: targetName, commit: { sha: deliveredCommit } });
    assert.ok(String(path).includes("/compare/"));
    return Response.json({ status: "behind", base_commit: { sha: "f".repeat(40) }, merge_base_commit: { sha: "f".repeat(40) } });
  };
  const directInput = () => ({ commit: deliveredCommit, reason: "Owner authorized direct integration into main", expectedRevision: directLink.externalSyncRevision, expectedUpdatedAt: directLink.updatedAt, idempotencyKey: randomUUID() });
  const syncDirect = (body = directInput(), headers = f.owner.headers) => api(`/requirement-repositories/${directLink.id}/human-sync`, "POST", body, headers);
  assert.equal((await syncDirect(directInput(), agentHeaders)).status, 403);
  assert.equal((await syncDirect(directInput(), new Headers({ authorization: `Bearer ${limitedKey.rawKey}`, "content-type": "application/json" }))).status, 403);
  assert.equal((await syncDirect({ ...directInput(), pullRequestUrl: row.html_url } as any)).status, 400);
  assert.equal((await syncDirect({ ...directInput(), snapshot: { merged: true } } as any)).status, 400);
  assert.equal((await syncDirect({ ...directInput(), commit: "f".repeat(40) })).status, 400);
  targetName = "other"; assert.equal((await syncDirect()).status, 400); targetName = "main";
  const directWorker = await acquireWorker(direct.r.id, task.id);
  assert.equal((await syncDirect()).status, 409);
  await interruptWorker(directWorker);
  await resolveWorker(directWorker.attemptId);
  const directRequests = [directInput(), directInput()];
  const directResponses = await Promise.all(directRequests.map(body => syncDirect(body)));
  assert.deepEqual(directResponses.map(response => response.status).sort(), [200, 409]);
  const directSuccess = directResponses.findIndex(response => response.status === 200);
  const directRequest = directRequests[directSuccess]!;
  directLink = (await json(directResponses[directSuccess]!)).link;
  assert.equal(directLink.deliveryStatus, "merged"); assert.equal(directLink.mergeMode, "direct");
  assert.equal(directLink.reviewStatus, "pending"); assert.equal(directLink.pullRequestUrl, null);
  assert.equal(directLink.externalState.evidenceType, "direct"); assert.equal(directLink.externalState.targetCommit, deliveredCommit);
  assert.equal((await syncDirect({ ...directInput(), expectedUpdatedAt: direct.link.updatedAt })).status, 409);
  await json(await api(`/tasks/${task.id}/status`, "PATCH", { status: "done", reason: "Implementation verified" }));
  assert.equal((await json(await api(`/requirements/${direct.r.id}`, "PATCH", { status: "done" }))).status, "done");
  assert.equal((await json(await syncDirect(directRequest))).idempotent, true);
  assert.equal((await syncDirect({ ...directRequest, reason: "Different request" })).status, 409);
  assert.equal((await syncDirect()).status, 400);
  const directAudit = await db.query.activityLog.findMany({ where: eq(activityLog.entityId, direct.r.id) });
  assert.equal(directAudit.filter(entry => entry.action === "repository_delivery_human_reconciled" && (entry.metadata as Record<string, unknown> | null)?.kind === "direct").length, 1);
  const explicitPr = await create({ delivery: { method: "git_pr" }, acceptance: {}, integration: {} });
  directLink = explicitPr.link; assert.equal((await syncDirect()).status, 400);
  const branchWorkflow = await create({ delivery: { method: "git_branch" }, acceptance: { mode: "manual", minimumHumanApprovals: 1 }, integration: { mode: "manual", method: "git_direct" } });
  directLink = branchWorkflow.link; await json(await syncDirect());
  let branchState = await json(await api(`/requirements/${branchWorkflow.r.id}`));
  assert.equal(branchState.workflowState.acceptance, "pending"); assert.equal(branchState.workflowOutputs[0].type, "git_branch");
  assert.equal(branchState.workflowState.integration, "pending");
  for (const stage of ["delivery", "acceptance", "integration"]) {
    branchState = await json(await api(`/requirements/${branchWorkflow.r.id}/workflow-advance`, "POST", { stage, expectedRevision: branchState.workflowStateRevision, reason: "Owner verified configured direct integration stage" }));
  }
  assert.equal(branchState.status, "done");

});
