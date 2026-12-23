import { dayService } from '../packages/core/src/services/day-plans';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createDb, runMigrations, requirements, tasks, taskDependencies, workerAttempts } from '../packages/db/src/index';

import { createServer } from 'node:http';
import { createThinWorkerService } from '../packages/core/src/services/thin-worker';
import { resourcePostgresFixture } from '../apps/api/src/resource-postgres-fixture';
import { runThinOnce } from '../apps/cli/src/thin-worker';
const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url));

const { serve } = await import(apiRequire.resolve('@hono/node-server'));
const { eq } = await import(apiRequire.resolve('drizzle-orm'));
const url = process.env.TW_EXECUTION_RECOVERY_E2E_DATABASE_URL ?? process.env.TW_AUTH_E2E_DATABASE_URL;

test('shared reserves, observation-only workers and isolated gateway execution', { skip: !url, timeout: 120000 }, async t => {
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
  const model = 'gpt-5.4';
  const worker = (nodeId: string, source: string) => ({ nodeId, projectId, model, workerId: randomUUID(), source: source.repeat(64) });
  const a = worker('A', 'a'), b = worker('B', 'a'), c = worker('C', 'c');
  const check = (input: typeof a) => service.checkQuota(db, input);
  const primary = '2026-12-23T16:30:00.000Z', weekly = '2026-12-26T08:00:00.000Z';
  const available = { state: 'available' as const, retryAt: null, windows: [
    { minutes: 300, remaining: 10, resetAt: primary }, { minutes: 10080, remaining: 20, resetAt: weekly },
  ] };
  const report = (input: typeof a, probe: string, observation = available) => service.checkQuota(db, { ...input, report: { probe, observation } });
  const shared = await check(a);
  await report(a, shared.probe!);
  assert.equal((await check(b)).quotaId, shared.quotaId);
  const independent = await check(c);
  await report(c, independent.probe!);
  const reserve = (minutes: number, percent: number | null) => owner.quotaAction(db, { action: 'reserve', quotaId: shared.quotaId, minutes, percent });
  await reserve(300, 9);
  assert.equal((await check(a)).ready, true);
  await reserve(300, 10);
  assert.equal((await check(b)).retryAt?.toISOString(), primary);
  await reserve(10080, 20);
  assert.equal((await check(a)).retryAt?.toISOString(), weekly);
  const add = async (title: string, tags: string[] = []) => (await db.insert(tasks).values({ projectId, requirementId: req!.id, title, tags, createdBy: f.owner.context.actor.id }).returning())[0]!;
  const task = await add('Independent work');
  const acquire = ({ workerId, nodeId }: typeof a, quotaId?: string) => service.acquire(db, { workerId, nodeId, projectId, model, quotaId, executor: 'codex' });
  for (const input of [a, b]) {
    assert.equal((await acquire(input, shared.quotaId)).attempt, null);
    assert.equal((await acquire(input, independent.quotaId)).attempt, null);
    assert.equal((await acquire(input)).attempt, null);
  }
  const observer = { ...worker('observer', 'a'), canExecute: false };
  assert.equal((await check(observer)).ready, false);
  assert.equal((await acquire(c, independent.quotaId)).task?.id, task.id);
  const overview = await owner.quotaOverview(db, projectId);
  assert.equal(overview.length, 2);
  assert.equal(overview.find(s => s.id === shared.quotaId)?.bindings.length, 3);
  await assert.rejects(createThinWorkerService(f.outsider.context).quotaOverview(db, projectId));
  await assert.rejects(service.quotaAction(db, { action: 'setPaused', paused: true, quotaId: shared.quotaId }));
  const earlier = '2026-12-23T15:30:00.000Z';
  const due = await service.checkQuota(db, { ...c, refresh: true });
  await service.checkQuota(db, { ...c, report: { probe: due.probe!, observation: { state: 'cooldown', retryAt: earlier } } });
  assert.equal((await check(c)).retryAt?.toISOString(), earlier);
  assert.equal((await check(a)).retryAt?.toISOString(), weekly);
  now = new Date(earlier);
  const firstWake = await check(c);
  assert.ok(firstWake.probe);
  assert.equal((await check(a)).probe, null);
  await service.checkQuota(db, { ...c, report: { probe: firstWake.probe!, observation: { state: 'cooldown', retryAt: null } } });
  assert.equal((await check(c)).probe, null);
  now = new Date(primary);
  assert.equal((await check(a)).probe, null);
  const pause = (paused: boolean) => owner.quotaAction(db, { action: 'setPaused', paused, quotaId: shared.quotaId });
  await pause(true);
  now = new Date(weekly);
  assert.equal((await check(b)).probe, null);
  await pause(false);
  const claims = await Promise.all([check(a), check(b)]);
  assert.equal(claims.filter(value => value.probe).length, 1);
  const index = claims.findIndex(value => value.probe);
  await report([a, b][index]!, claims[index]!.probe!, { ...available, windows: available.windows.map(w => ({ ...w, remaining: 80, resetAt: '2027-01-01T00:00:00.000Z' })) });
  assert.equal((await check(a)).ready, true);
  assert.equal((await check(observer)).ready, false);
  assert.equal((await owner.quotaOverview(db, projectId)).find(s => s.id === shared.quotaId)?.history.length, 2);

  await assert.rejects(check({ ...a, source: c.source }), /binding changed/);
  const local = { ...worker('Local', 'd'), kind: 'cockpit_local' as const, alias: 'Local', canExecute: true };
  const cached = await check(local);
  assert.equal(cached.live, false);
  await service.checkQuota(db, { ...local, report: { probe: cached.probe!, observation: { state: 'stale', via: 'cache', retryAt: null } } });
  assert.equal((await check(local)).probe, null);
  const refresh = () => owner.quotaAction(db, { action: 'refresh', quotaId: cached.quotaId });
  assert.equal((await refresh()).changed, true);
  assert.equal((await refresh()).changed, false);
  const live = await check(local);
  assert.equal(live.live, true);
  await service.checkQuota(db, { ...local, report: { probe: live.probe!, observation: { state: 'offline', via: 'live', retryAt: null } } });
  assert.equal((await check(local)).ready, false);
  await refresh();
  const recovered = await check(local);
  await report(local, recovered.probe!, { ...available, windows: [{ minutes: 300, remaining: 50, resetAt: '2027-01-01T00:00:00.000Z' }] });
  assert.equal((await check(local)).ready, true);
  const old = await service.checkQuota(db, { ...local, refresh: true });
  const kept = await service.checkQuota(db, { ...local, report: { probe: old.probe!, observation: { state: 'cooldown', observedAt: primary, retryAt: null } } });
  assert.equal(kept.ready, true);
  const pool = { ...worker('Pool', 'e'), kind: 'cockpit_api' as const, alias: 'Pool', canExecute: true };
  const peer = { ...pool, workerId: randomUUID(), nodeId: 'Peer' };
  const poolCheck = await check(pool);
  const reset = new Date(now.getTime() + 60000);
  await service.checkQuota(db, { ...pool, report: { probe: poolCheck.probe!, observation: { state: 'cooldown', via: 'gateway', retryAt: reset.toISOString() } } });
  assert.equal((await check(peer)).probe, null);
  now = reset;
  assert.equal((await Promise.all([check(pool), check(peer)])).filter(r => r.probe).length, 1);

  if (process.env.TW_TEST_CODEX_GATEWAY !== '1') return;
  const secret = randomUUID();
  process.env.TW_COCKPIT_KEY_FIXTURE = secret;
  t.after(() => { delete process.env.TW_COCKPIT_KEY_FIXTURE; });
  let checks = 0, calls = 0, toolResults = 0, interrupt = false;
  const members = [{ available: false }, { available: true }];
  const gateway = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + secret);
    if (request.url === '/v1/models') {
      checks++;
      response.end(JSON.stringify({ data: [{ id: model, ...(!members.some(m => m.available) ? { pool_status: { code: 'pool_quota_exhausted', scope: 'pool', resets_at: Math.floor(Date.now() / 1000) + 3600 } } : {}) }] }));
      return;
    }
    assert.equal(request.url, '/v1/responses');
    calls++;
    let body = '';
    for await (const part of request) body += part;
    assert.equal(body.includes(secret), false);
    assert.equal(body.includes(key.rawKey), false);
    const payload = JSON.parse(body);
    assert.equal(payload.model, model);
    assert.equal(payload.stream, true);
    const tool = payload.input.find((item: any) => item.type === 'function_call_output');
    const acceptance = body.includes('This is an acceptance task');
    if (tool) { toolResults++; assert.match(JSON.stringify(tool), /exit code 0|exited with code 0/i); }
    const cmd = acceptance
      ? 'test -s inputs/manifest.json && echo reviewed > result.md && echo \'{"decision":"accept","summary":"Verified"}\' > decision.json'
      : 'echo verified > result.md';
    const item = tool ? { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done' }] }
      : { type: 'function_call', name: 'exec_command', call_id: 'call_1', id: 'fc_1', arguments: JSON.stringify({ cmd }) };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type: string, extra: object) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...extra }) + '\n\n');
    send('response.created', { response: { id: 'resp_1', status: 'in_progress' } });
    if (interrupt && tool) { response.end(); return; }
    send('response.output_item.done', { output_index: 0, item });
    send('response.completed', { response: { id: 'resp_1', status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } });
    response.end();
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const addr = gateway.address(); assert.ok(addr && typeof addr !== 'string');
  const resource = { kind: 'cockpit_api' as const, alias: 'Fixture gateway', pool: 'test', keyEnv: 'TW_COCKPIT_KEY_FIXTURE', model, endpoint: 'http://127.0.0.1:' + addr.port + '/v1' };
  const run = (nodeId: string, refreshQuota = false) => runThinOnce({ config: { apiUrl, nodeId, apiKey: key.rawKey, workerResources: { test: resource } }, resource: 'test', model, projectId, effort: 'low', timeoutMs: 20000, refreshQuota });
  const [gatewayRequirement] = await db.insert(requirements).values({ projectId, title: 'Pool', createdBy: f.owner.context.actor.id }).returning();
  const addGateway = async (title: string, tags: string[] = []) => (await db.insert(tasks).values({ projectId, requirementId: gatewayRequirement!.id, title, tags, createdBy: f.owner.context.actor.id }).returning())[0]!;
  const work = await addGateway('Gateway delivery'), review = await addGateway('Review the result', ['worker:acceptance']);
  await db.insert(taskDependencies).values({ taskId: review.id, dependsOnTaskId: work.id, type: 'blocks' });
  const interruptedTask = await addGateway('Interrupted stream');
  await db.insert(taskDependencies).values({ taskId: interruptedTask.id, dependsOnTaskId: review.id, type: 'blocks' });
  const day = dayService(f.owner.context);
  const selection = { projectId, taskIds: [work.id, review.id, interruptedTask.id] };
  const view = await day.preview(db, selection);
  const plan = await day.confirm(db, { ...selection, fingerprint: view.fingerprint });
  for (const [node, expected] of [['node-g1', work.id], ['node-g2', review.id]] as const) {
    const outcome = await run(node);
    assert.equal(outcome.taskId, expected);
    assert.equal(outcome.state, 'completed', JSON.stringify(outcome));
    assert.ok((await db.query.workerAttempts.findFirst({ where: eq(workerAttempts.id, outcome.attemptId!) }))?.result?.outputId);
  }
  assert.deepEqual([checks, calls, toolResults], [1, 4, 2]);
  members[1]!.available = false;
  assert.equal((await run('node-g1', true)).state, 'cooldown');
  assert.equal((await run('node-g2')).state, 'cooldown');
  assert.equal(checks, 2);
  members[1]!.available = true;

  interrupt = true;
  const interrupted = await run('node-g2', true);
  assert.equal(interrupted.state, 'cooldown', JSON.stringify(interrupted));
  assert.equal(calls, 6);
  const evening = await day.report(db, { projectId, planId: plan.id });
  assert.equal(evening.rows.filter(row => row.output).length, 2);
  assert.equal(evening.rows.find(row => row.id === interruptedTask.id)?.requiresAction, true);
  const final = await owner.quotaOverview(db, projectId);
  assert.equal(final.find(s => s.alias === 'Fixture gateway')?.waiting[0]?.resumable, false);
  assert.equal(JSON.stringify(final).includes(secret), false);
});
