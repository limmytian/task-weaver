import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gatewayQuota, gatewayScope, localQuota } from './cockpit.js'
import { parseCodexQuota } from './executor-availability.js'
import { quotaReport } from './thin-quota.js'

test('native reserves use the active limit only', () => {
  const observation = parseCodexQuota({
    rateLimits: { limitId: 'current', primary: { usedPercent: 90, windowDurationMins: 300 } },
    rateLimitsByLimitId: { other: { primary: { usedPercent: 100, windowDurationMins: 300 } } },
  }, 'fixture')
  assert.equal(observation.windows.length, 2)
  assert.deepEqual(quotaReport(observation, null).windows, [{ minutes: 300, remaining: 10, resetAt: null }])
})

test('local adapter reads one account, requests live data explicitly and redacts responses', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tw-cockpit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, 'cockpit-cli')
  const binding = { kind: 'cockpit_local' as const, executable, source: 'shared', alias: 'Office', accountId: 'private-id', executeWithNative: false }
  const now = 1800000000
  const read = (live = false) => localQuota(binding, live, now * 1000)
  assert.equal((await read()).state, 'missing')
  await writeFile(executable, `#!/bin/sh
echo "$*" >> "$0.log"
if [ -f "$0.offline" ]; then exit 1; fi
if [ "$1" = doctor ]; then echo '{}'; else cat "$0.json"; fi
`, { mode: 0o700 })
  const mock = (status: string, updatedAt = now) => writeFile(executable + '.json', JSON.stringify({
    accountId: binding.accountId, platform: 'codex', otherAccounts: ['sensitive'], quota: { status, updatedAt, data: {
      hourly: { windowMinutes: 300, remainingPercent: 10, resetAt: now + 300 },
      weekly: { windowMinutes: 10080, remainingPercent: 0, resetAt: now + 500 },
    } },
  }))
  await mock('available')
  const cached = await read()
  assert.equal(cached.via, 'cache')
  assert.equal(cached.state, 'cooldown')
  assert.equal(cached.retryAt, new Date((now + 500) * 1000).toISOString())
  assert.doesNotMatch(JSON.stringify(cached), /private-id|sensitive/)
  assert.equal((await read(true)).via, 'live')
  assert.deepEqual((await readFile(executable + '.log', 'utf8')).trim().split('\n'), [
    'doctor --json', 'account quota codex private-id --json', 'doctor --json', 'account quota codex private-id --refresh --json',
  ])
  await mock('available', now - 300)
  assert.equal((await read()).state, 'stale')
  await mock('failed')
  assert.equal((await read(true)).state, 'failed')
  await writeFile(executable + '.offline', '')
  assert.equal((await read()).state, 'offline')
  await rm(executable + '.offline')
  await mock('available')
  assert.equal((await read(true)).state, 'cooldown')
})

test('gateway isolates authorization, pool and model and distinguishes temporary errors', async t => {
  let status = 200
  const server = createServer((_req, res) => {
    res.writeHead(status)
    res.end(JSON.stringify({ data: [{ id: 'model' }], error: { code: 'quota_exhausted', scope: 'member' } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const binding = { kind: 'cockpit_api' as const, keyEnv: 'TW_COCKPIT_KEY_UNIT', pool: 'team', alias: 'Test', model: 'model', endpoint: 'http://127.0.0.1:' + address.port + '/v1' }
  const prior = process.env[binding.keyEnv]
  t.after(() => {
    server.close()
    if (prior === undefined) delete process.env[binding.keyEnv]
    else process.env[binding.keyEnv] = prior
  })
  process.env[binding.keyEnv] = 'fixture-one'
  const { source } = gatewayScope(binding)
  assert.notEqual(gatewayScope({ ...binding, pool: 'other' }).source, source)
  assert.notEqual(gatewayScope({ ...binding, model: 'other' }).source, source)
  assert.throws(() => gatewayScope({ ...binding, endpoint: 'http://example.org/v1' }))
  process.env[binding.keyEnv] = 'fixture-two'
  assert.notEqual(gatewayScope(binding).source, source)
  assert.equal((await gatewayQuota(binding)).state, 'available')
  assert.equal((await gatewayQuota({ ...binding, model: 'other' })).state, 'unsupported')
  for (const [code, reason] of [[401, 'auth'], [403, 'auth'], [402, 'billing'], [404, 'unsupported'], [429, 'busy'], [503, 'offline']] as const) {
    status = code
    assert.equal((await gatewayQuota(binding)).state, reason)
  }
  server.close()
  server.closeAllConnections()
  assert.equal((await gatewayQuota(binding)).state, 'offline')
})
