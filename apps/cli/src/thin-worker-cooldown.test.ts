import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readThinCooldown, writeThinCooldown } from './thin-worker-cooldown.js'

test('quota cooldown survives restart and is scoped to node and profile', async () => {
  const home = await mkdtemp(join(tmpdir(), 'tw-thin-cooldown-')), previous = process.env.HOME
  process.env.HOME = home
  try {
    const now = Date.parse('2026-12-23T23:59:59Z')
    const until = new Date(now + 1500).toISOString()
    assert.equal(await writeThinCooldown('node-a', '/profile-a', until, now), until)
    assert.equal(await readThinCooldown('node-a', '/profile-a', now), until)
    assert.equal(await readThinCooldown('node-b', '/profile-a', now), null)
    assert.equal(await readThinCooldown('node-a', '/profile-b', now), null)
    assert.equal(await readThinCooldown('node-a', '/profile-a', Date.parse(until)), null)
    const later = new Date(now + 6 * 86400000).toISOString()
    assert.equal(await writeThinCooldown('node-a', '/profile-a', later, now), later)
    assert.equal(await readThinCooldown('node-a', '/profile-a', now + 5 * 86400000), later)
    assert.equal(await writeThinCooldown('node-a', '/profile-a', null, now), later)
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; await rm(home, { recursive: true, force: true }) }
})

test('unknown and obsolete deadlines require an explicit check across worker restarts', async () => {
  const { runThinOnce } = await import('./thin-worker.js')
  const home = await mkdtemp(join(tmpdir(), 'tw-manual-')), previous = process.env.HOME
  process.env.HOME = home
  try {
    let calls = 0
    const next = new Date(Date.now() + 3600000).toISOString()
    const options = {
      config: { nodeId: 'fixture', apiKey: 'fixture', apiUrl: 'http://localhost.invalid' },
      projectId: 'fixture', model: 'fixture', effort: 'low', timeoutMs: 1000,
      executor: {
        async preflight() { return { blocked: true, reason: 'Quota exhausted', retryAt: ++calls === 1 ? '2000-01-01T00:00:00Z' : next } },
        async execute(): Promise<never> { throw new Error('Unexpected execution') },
      },
    }
    assert.equal((await runThinOnce(options)).retryAt, null)
    assert.equal((await runThinOnce(options)).state, 'cooldown')
    assert.equal(calls, 1)
    assert.equal((await runThinOnce({ ...options, refreshQuota: true })).retryAt, next)
    assert.equal((await runThinOnce(options)).retryAt, next)
    assert.equal(calls, 2)
  } finally {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
