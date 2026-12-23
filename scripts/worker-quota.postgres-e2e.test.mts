import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createDb, runMigrations, requirements, tasks, workerAttempts } from '../packages/db/src/index';

import { BASIC_WORKFLOW } from '../packages/contracts/src/index';
import { createThinWorkerService } from '../packages/core/src/services/thin-worker';
import { resourcePostgresFixture } from '../apps/api/src/resource-postgres-fixture';
import { runThinOnce, type ThinExecutor } from '../apps/cli/src/thin-worker';
const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));

const { serve } = await import(apiRequire.resolve('@hono/node-server'));
const { eq } = await import(apiRequire.resolve('drizzle-orm'));
const url = process.env.TW_EXECUTION_RECOVERY_E2E_DATABASE_URL ?? process.env.TW_AUTH_E2E_DATABASE_URL;

test('quota waits survive restart and share a single fenced check and continuation', { skip: !url, timeout: 120000 }, async t => {
  const parsed = new URL(url!); assert.equal(parsed.hostname, '127.0.0.1'); assert.ok(['/tw_execution_recovery_e2e', '/tw_auth_e2e'].includes(parsed.pathname));
  await runMigrations(url!); const db = createDb(url!); t.after(() => db.$client.end());
  const root = await mkdtemp(join(tmpdir(), 'tw-thin-runner-')), oldHome = process.env.HOME, oldStorage = process.env.TW_ATTACHMENT_STORAGE_DIR, oldConfig = process.env.TW_CONFIG_DIR, oldGitGlobal = process.env.GIT_CONFIG_GLOBAL, oldGitSystem = process.env.GIT_CONFIG_SYSTEM;
  process.env.HOME = root; process.env.TW_CONFIG_DIR = join(root, 'cli'); process.env.TW_ATTACHMENT_STORAGE_DIR = join(root, 'storage');
  process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig'); process.env.GIT_CONFIG_SYSTEM = '/dev/null';
  await writeFile(process.env.GIT_CONFIG_GLOBAL, '[credential]\n\thelper = store --file /dev/null\n', { mode: 0o600 });
  t.after(async () => { for (const [key, value] of [['HOME', oldHome], ['TW_ATTACHMENT_STORAGE_DIR', oldStorage], ['TW_CONFIG_DIR', oldConfig], ['GIT_CONFIG_GLOBAL', oldGitGlobal], ['GIT_CONFIG_SYSTEM', oldGitSystem]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } await rm(root, { recursive: true, force: true }); });
  const f = await resourcePostgresFixture(db, url!);
  const agent = await f.identity.createAgent(f.owner.headers, { displayName: 'Deterministic executor' });
  await f.identity.setMembership(f.owner.headers, f.project.id, agent.id, { role: 'maintainer', explicitPermissions: [] });
  const issue = (id: string, manage: boolean) => f.identity.issueKey(f.owner.headers, id, { name: 'Runner fixture', expiresAt: null, grants: [{ scope: 'project', projectId: f.project.id, permissions: ['resource.read', 'resource.write', 'execution.run', ...(manage ? ['project.manage' as const] : [])] }, { scope: 'global', permissions: ['resource.read'] }] });
  const key = await issue(agent.id, false);
  const server = serve({ fetch: f.app.fetch, hostname: '127.0.0.1', port: 0 }); t.after(() => server.close()); if (!server.listening) await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string'); const apiUrl = `http://127.0.0.1:${address.port}`;
  const [req] = await db.insert(requirements).values({ projectId: f.project.id, title: 'Runner fixture', status: 'approved', createdBy: f.owner.context.actor.id }).returning();
  const projectId = f.project.id;
  const auth = await f.auth.resolve(new Headers({ authorization: 'Bearer ' + key.rawKey }));
  let now = new Date('2026-12-23T14:00:00Z');
  const service = createThinWorkerService(auth, { clock: () => now });
  const owner = createThinWorkerService(f.owner.context, { clock: () => now });
  const scope = { projectId, nodeId: 'node-a', workerId: randomUUID(), source: 'a'.repeat(64) };
  const first = await service.checkQuota(db, scope);
  const retryAt = '2026-12-23T16:30:00.000Z';
  await service.checkQuota(db, { ...scope, report: { probe: first.probe!, observation: { state: 'cooldown', retryAt } } });
  now = new Date('2026-12-23T16:29:59.999Z');
  const check = () => service.checkQuota(db, { ...scope, nodeId: 'node-b', workerId: randomUUID() });
  for (const before of await Promise.all([check(), check(), check()])) assert.equal(before.probe, null);
  await owner.quotaAction(db, { action: 'refresh', quotaId: first.quotaId });
  const early = await service.checkQuota(db, scope);
  assert.ok(early.probe);
  const failed = await service.checkQuota(db, { ...scope, report: { probe: early.probe, observation: { state: 'unknown', retryAt: null } } });
  assert.equal(failed.retryAt?.toISOString(), retryAt);
  assert.equal((await check()).probe, null);
  now = new Date(retryAt);
  const clients = Array.from({ length: 5 }, () => ({ ...scope, workerId: randomUUID() }));
  const racing = await Promise.all(clients.map(value => service.checkQuota(db, value)));
  assert.equal(racing.filter(row => row.probe).length, 1);
  const winner = racing.findIndex(row => row.probe);
  const report = { probe: racing[winner]!.probe!, observation: { state: 'available' as const, retryAt: null } };
  await service.checkQuota(db, { ...clients[winner]!, report });
  await assert.rejects(service.checkQuota(db, { ...clients[winner]!, report }));
  assert.equal((await check()).ready, true);
  const other = { ...scope, workerId: randomUUID(), source: 'b'.repeat(64) };
  const isolated = await service.checkQuota(db, other);
  assert.ok(isolated.probe);
  const nextReset = '2026-12-25T00:00:00.000Z';
  await service.checkQuota(db, { ...other, report: { probe: isolated.probe, observation: { state: 'cooldown', retryAt: nextReset } } });
  assert.equal((await service.checkQuota(db, other)).retryAt?.toISOString(), nextReset);
  assert.equal((await check()).ready, true);
  const [task] = await db.insert(tasks).values({ projectId, requirementId: req!.id, title: 'Continue my work', createdBy: f.owner.context.actor.id }).returning();
  let calls = 0, executions = 0;
  const sessionId = randomUUID();
  const executor: ThinExecutor = {
    async preflight() { calls++; return { blocked: false, reason: 'Ready', retryAt: null, usage: 'known' }; },
    async execute(input) {
      executions++;
      if (!input.sessionId) {
        await writeFile(join(input.cwd, 'progress'), 'saved');
        return { ok: false, reason: 'Quota exhausted', quotaBlocked: true, sessionId, retryAt: new Date(Date.now() + 3600000).toISOString() };
      }
      assert.equal(input.sessionId, sessionId);
      assert.equal(await readFile(join(input.cwd, 'progress'), 'utf8'), 'saved');
      await writeFile(join(input.cwd, 'result.md'), 'Resumed and verified');
      return { ok: true, reason: 'Done', quotaBlocked: false };
    },
  };
  const opts = { config: { apiUrl, apiKey: key.rawKey, nodeId: 'fixture-node' }, projectId, model: 'fixture', effort: 'low', timeoutMs: 10000, executor, quotaSource: 'fixture' };
  const interrupted = await runThinOnce(opts);
  assert.equal(interrupted.state, 'cooldown');
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, task!.id)))[0]!.status, 'in_progress');
  assert.equal((await runThinOnce(opts)).state, 'cooldown');
  assert.equal(calls, 1);
  const source = (await owner.quotaOverview(db, projectId)).find(row => row.waiting.length)!;
  assert.equal(source.waiting[0]!.resumable, true);
  const attemptId = interrupted.attemptId!;
  await assert.rejects(service.quotaAction(db, { action: 'resume', attemptId }));
  await owner.quotaAction(db, { action: 'pause', attemptId });
  const refresh = () => owner.quotaAction(db, { action: 'refresh', quotaId: source.id });
  assert.equal((await Promise.all([refresh(), refresh()])).filter(x => x.changed).length, 1);
  assert.equal((await runThinOnce(opts)).state, 'empty');
  assert.equal(executions, 1);
  await owner.quotaAction(db, { action: 'resume', attemptId });
  const results = await Promise.all([runThinOnce(opts), runThinOnce(opts)]);
  assert.equal(results.filter(r => r.state === 'completed').length, 1, JSON.stringify(results));
  assert.equal(calls, 2);
  assert.equal(executions, 2);
  assert.equal((await db.select().from(workerAttempts).where(eq(workerAttempts.id, attemptId)))[0]!.status, 'resolved');
  assert.equal((await db.select().from(tasks).where(eq(tasks.id, task!.id)))[0]!.status, 'done');
  await assert.rejects(owner.quotaAction(db, { action: 'cancel', attemptId }));
  const addTask = async (title: string) => (await db.insert(tasks).values({ projectId, requirementId: req!.id, title, createdBy: f.owner.context.actor.id }).returning())[0]!;
  const missing = await addTask('Missing workspace');
  const lost = await runThinOnce(opts);
  assert.equal(lost.taskId, missing.id);
  await rm(lost.workspacePath!, { recursive: true });
  await refresh();
  const recovery = await runThinOnce(opts);
  assert.equal(recovery.state, 'attention');
  assert.match(recovery.reason!, /missing or changed/);
  assert.equal(executions, 3);
  assert.equal((await db.query.tasks.findFirst({ where: eq(tasks.id, missing.id) }))!.status, 'in_progress');

  const changed = await addTask('Changed plan');
  const blocked = await runThinOnce(opts);
  assert.equal(blocked.taskId, changed.id);
  await db.update(requirements).set({ planRevision: req!.planRevision + 1 }).where(eq(requirements.id, req!.id));
  await refresh();
  assert.equal((await runThinOnce(opts)).state, 'empty');
  const changedWait = (await owner.quotaOverview(db, projectId)).flatMap(row => row.waiting).find(wait => wait.id === blocked.attemptId);
  assert.equal(changedWait?.resumable, false);
  await owner.quotaAction(db, { action: 'takeover', attemptId: blocked.attemptId! });
  assert.equal((await db.query.tasks.findFirst({ where: eq(tasks.id, changed.id) }))!.assignee, f.owner.context.actor.id);

  const conflict = await addTask('Interrupted conflict resolution');
  const workerId = randomUUID();
  await service.checkQuota(db, { ...scope, workerId });
  const lane = await service.acquire(db, { projectId, workerId, nodeId: scope.nodeId, model: 'fixture', executor: 'codex', quotaId: first.quotaId });
  assert.equal(lane.task?.id, conflict.id);
  const fence = { attemptId: lane.attempt!.id, workerId, token: lane.token! };
  const stopped = await service.suspendQuota(db, { ...fence, quotaId: first.quotaId, model: 'fixture', phase: 'conflict', resumable: true, observation: { state: 'cooldown', retryAt: null } });
  assert.equal(stopped.resumable, false);
  await assert.rejects(service.heartbeat(db, { ...fence, durationSeconds: 120 }));
  await assert.rejects(service.result(db, { ...fence, resultKey: randomUUID(), outcome: 'attention', summary: 'Late write' }));
  await assert.rejects(owner.quotaAction(db, { action: 'resume', attemptId: fence.attemptId }));
  now = new Date('2026-12-31T12:00:00Z');
  assert.equal((await check()).probe, null);
  await owner.quotaAction(db, { action: 'cancel', attemptId: fence.attemptId });
  assert.equal((await check()).probe, null);

  // Exercise the production adapter and real subprocess boundaries with a local provider.
  const nativeTask = await addTask('Resume a native Codex session');
  const originalPath = process.env.PATH;
  const log = join(root, 'provider.log');
  const command = join(root, 'codex');
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs')
const log = ${JSON.stringify(log)}
const id = ${JSON.stringify(sessionId)}
if (process.argv.includes('--version')) console.log('fixture')
else if (process.argv.includes('app-server')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, params } = JSON.parse(line)
    if (method === 'initialize') console.log(JSON.stringify({ id: 1, result: {} }))
    if (method === 'account/rateLimits/read') {
      fs.appendFileSync(log, 'Q')
      console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } } }))
    }
    if (method === 'thread/read' && params.threadId === id)
      console.log(JSON.stringify({ id: 2, result: { thread: { id, cwd: fs.readFileSync(log + '.cwd', 'utf8') } } }))
  })
} else {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: id }))
  if (process.argv.includes('resume')) {
    fs.appendFileSync(log, 'R')
    const output = process.argv.indexOf('--output-last-message')
    if (output > 0 && (!process.argv.includes('read-only') || fs.existsSync(fs.readFileSync(log + '.cwd', 'utf8')))) process.exit(1)
    fs.writeFileSync(output > 0 ? process.argv[output + 1] : 'result.md', 'Verified native continuation')
  } else {
    fs.appendFileSync(log, 'E')
    fs.writeFileSync(log + '.cwd', process.cwd())
    console.log(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', retry_after: 2 } }))
  }
}
`, { mode: 0o700 });
  process.env.PATH = root + ':' + originalPath;
  try {
    const native = { ...opts, quotaSource: 'native', executor: undefined };
    const stopped = await runThinOnce(native);
    assert.equal(stopped.state, 'cooldown', JSON.stringify(stopped));
    assert.equal(stopped.taskId, nativeTask.id);
    assert.equal((await runThinOnce(native)).state, 'cooldown');
    assert.equal(await readFile(log, 'utf8'), 'QE');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(stopped.retryAt!) - Date.now()) + 20));
    const continued = await runThinOnce(native);
    assert.equal(continued.state, 'completed', JSON.stringify(continued));
    assert.equal(continued.workspacePath, stopped.workspacePath);
    assert.equal(await readFile(log, 'utf8'), 'QEQR');

    await db.update(requirements).set({ workflow: { ...BASIC_WORKFLOW, worktreeMode: 'none' } }).where(eq(requirements.id, req!.id));
    const direct = await addTask('Return a direct answer without a persistent workspace');
    const directOptions = { ...native, quotaSource: 'direct' };
    const paused = await runThinOnce(directOptions);
    assert.equal(paused.state, 'cooldown', JSON.stringify(paused));
    assert.equal(paused.taskId, direct.id);
    assert.equal(paused.workspacePath, undefined);
    await assert.rejects(readFile(join(root, '.task-weaver', 'task-workspaces', projectId, direct.id)), { code: 'ENOENT' });
    assert.equal((await runThinOnce(directOptions)).state, 'cooldown');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(paused.retryAt!) - Date.now()) + 20));
    const answer = await runThinOnce(directOptions);
    assert.equal(answer.state, 'completed', JSON.stringify(answer));
    assert.equal(answer.workspacePath, undefined);
    const delivered = await db.query.workerAttempts.findFirst({ where: eq(workerAttempts.id, answer.attemptId!) });
    assert.ok(delivered?.result?.outputId);
    assert.equal(await readFile(log, 'utf8'), 'QEQRQEQR');
  } finally { process.env.PATH = originalPath; }
});
