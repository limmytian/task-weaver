import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { codexThinExecutor } from './thin-worker.js'

test('Codex adapter enforces a timeout and detects bounded provider quota failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tw-thin-codex-'))
  try {
    const bin = join(root, 'bin'); await mkdir(bin)
    const command = join(bin, 'codex')
    await writeFile(command, `#!/usr/bin/env node\nif (process.argv.includes('app-server')) process.exit(0); else if (process.env.THIN_FIXTURE_MODE === 'quota') console.log(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } })); else if (process.env.THIN_FIXTURE_MODE === 'success') console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 20 } })); else setInterval(() => {}, 1000)\n`)
    await chmod(command, 0o700)
    const adapter = codexThinExecutor()
    const input = { prompt: 'fixture', cwd: root, environment: { PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, THIN_FIXTURE_MODE: 'timeout' }, model: 'fixture', effort: 'low', signal: new AbortController().signal, timeoutMs: 100 }
    const timeout = await adapter.execute(input)
    assert.equal(timeout.ok, false); assert.match(timeout.reason, /timed out/)
    const quota = await adapter.execute({ ...input, timeoutMs: 2000, environment: { ...input.environment, THIN_FIXTURE_MODE: 'quota' } })
    assert.equal(quota.ok, false); assert.equal(quota.quotaBlocked, true)
    assert.equal(quota.tokenUsage?.completeness, 'unknown')
    const success = await adapter.execute({ ...input, timeoutMs: 2000, environment: { ...input.environment, THIN_FIXTURE_MODE: 'success' } })
    assert.equal(success.ok, true); assert.equal(success.tokenUsage?.inputTokens, 100); assert.equal(success.tokenUsage?.cacheReadTokens, 80); assert.equal(success.tokenUsage?.outputTokens, 20)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('execution uses structured deadlines and requests status only for missing quota hints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tw-quota-hints-'))
  try {
    const reset = Math.floor(Date.now() / 1000) + 3600
    const marker = join(root, 'queries')
    await writeFile(join(root, 'codex'), `#!/usr/bin/env node
if (process.argv.includes('app-server')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id } = JSON.parse(line)
    if (id === 1) console.log(JSON.stringify({ id, result: {} }))
    if (id === 2) {
      require('node:fs').appendFileSync(process.env.MARKER, 'q')
      console.log(JSON.stringify({ id, result: { rateLimits: { primary: { usedPercent: 100, resetsAt: ${reset} } } } }))
    }
  })
} else console.log(JSON.stringify({ type: 'turn.failed', error: JSON.parse(process.env.FAILURE) }))
`, { mode: 0o700 })
    const adapter = codexThinExecutor()
    const execute = (failure: object) => adapter.execute({
      prompt: 'fixture', cwd: root, model: 'fixture', effort: 'low', timeoutMs: 3000,
      signal: new AbortController().signal,
      environment: { PATH: `${root}:${process.env.PATH}`, MARKER: marker, FAILURE: JSON.stringify(failure) },
    })
    const code = 'usage_limit_reached'
    assert.equal((await execute({ code, resets_at: reset })).retryAt, new Date(reset * 1000).toISOString())
    const start = Date.now()
    const retry = await execute({ code, retry_after: 10 })
    assert.ok(Date.parse(retry.retryAt!) >= start + 10000 && Date.parse(retry.retryAt!) <= Date.now() + 10000)
    assert.equal((await execute({ code: 'billing_error' })).retryAt, null)
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
    assert.equal((await execute({ code })).retryAt, new Date(reset * 1000).toISOString())
    assert.equal(await readFile(marker, 'utf8'), 'q')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Codex continuation verifies the exact session and workspace before executing resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tw-session-check-'))
  try {
    const sessionId = '12345678-0000-4000-8000-123456789abc'
    const marker = join(root, 'resume')
    await writeFile(join(root, 'codex'), `#!/usr/bin/env node
if (process.argv.includes('app-server')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line)
    if (id === 1) console.log(JSON.stringify({ id, result: {} }))
    if (id === 2 && method === 'thread/read' && params.includeTurns === false)
      console.log(JSON.stringify({ id, result: { thread: { id: params.threadId, cwd: process.env.SAVED_CWD } } }))
  })
} else {
  const index = process.argv.indexOf('resume')
  if (index < 0) process.exit(1)
  const thread_id = process.argv[index + 1]
  require('node:fs').appendFileSync(process.env.MARKER, thread_id)
  console.log(JSON.stringify({ type: 'thread.started', thread_id }))
}
`, { mode: 0o700 })
    const execute = (cwd: string) => codexThinExecutor().execute({
      sessionId, prompt: 'Do not restart', cwd: root, model: 'fixture', effort: 'low', timeoutMs: 3000,
      signal: new AbortController().signal,
      environment: { PATH: `${root}:${process.env.PATH}`, MARKER: marker, SAVED_CWD: cwd },
    })
    assert.equal((await execute('/wrong')).ok, false)
    await assert.rejects(readFile(marker), { code: 'ENOENT' })
    assert.equal((await execute(root)).ok, true)
    assert.equal(await readFile(marker, 'utf8'), sessionId)
  } finally { await rm(root, { recursive: true, force: true }) }
})
