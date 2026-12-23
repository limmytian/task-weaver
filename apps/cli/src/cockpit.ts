import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { WorkerResource } from '@task-weaver/contracts'
import { runCommand } from './async-command.js'
import { fingerprint, type QuotaReport } from './thin-quota.js'

type Local = Extract<WorkerResource, { kind: 'cockpit_local' }>
type Gateway = Extract<WorkerResource, { kind: 'cockpit_api' }>
const iso = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n < 253402300799 ? new Date(n * 1000).toISOString() : null
const result = (state: QuotaReport['state'], via: QuotaReport['via'], retryAt: string | null = null): QuotaReport => ({ state, via, retryAt, windows: [] })

export async function localQuota(binding: Local, live: boolean, now = Date.now()): Promise<QuotaReport> {
  const via = live ? 'live' : 'cache'
  const command = binding.executable ?? 'cockpit-cli'
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['HOME', 'PATH', 'USER', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot'].includes(key)))
  const read = (args: string[]) => runCommand(command, [...args, '--json'], { timeoutMs: 7000, maxOutputBytes: 128 * 1024, env })
  const health = await read(['doctor'])
  if (!health.ok) return result(health.errorCode === 'ENOENT' ? 'missing' : 'offline', via)
  const response = await read(['account', 'quota', 'codex', binding.accountId, ...(live ? ['--refresh'] : [])])
  if (!response.ok || response.outputTruncated) return result(/unsupported|unrecognized/i.test(response.stderr) ? 'unsupported' : 'failed', via)
  try {
    const reply = JSON.parse(response.stdout)
    if (reply.platform !== 'codex' || reply.accountId !== binding.accountId) return result('failed', via)
    const quota = reply.quota
    if (quota?.status !== 'available') return result(quota?.status === 'stale' ? 'stale' : quota?.status === 'failed' ? 'failed' : 'missing', via)
    const observedAt = iso(quota.updatedAt)
    if (!observedAt || Date.parse(observedAt) > now + 5000 || now - Date.parse(observedAt) >= 300000) return result('stale', via)
    const windows: QuotaReport['windows'] = []
    for (const key of ['hourly', 'weekly']) {
      const window = quota.data?.[key]
      if (!window) continue
      const { remainingPercent: remaining, windowMinutes: minutes } = window
      if (typeof remaining !== 'number' || remaining < 0 || remaining > 100) return result('unknown', via)
      const resetAt = iso(window.resetAt)
      if (resetAt && Date.parse(resetAt) <= now) return result('stale', via)
      windows.push({ minutes: Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null, remaining, resetAt })
    }
    if (!windows.length) return result('missing', via)
    const empty = windows.filter(w => w.remaining === 0)
    return { via, observedAt, windows, state: empty.length ? 'cooldown' : 'available',
      retryAt: empty.length && empty.every(w => w.resetAt) ? empty.map(w => w.resetAt!).sort().at(-1)! : null }
  } catch { return result('unsupported', via) }
}

export function gatewayScope(binding: Gateway) {
  const url = new URL(binding.endpoint)
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Use a credential-free HTTPS endpoint or loopback HTTP')
  const endpoint = url.href.replace(/\/+$/, '')
  const key = process.env[binding.keyEnv]
  const source = fingerprint(['cockpit_api', endpoint, binding.pool, binding.model, key ?? binding.keyEnv])
  return { endpoint, key, source }
}

function gatewayError(status: number, error?: { code?: string; resets_at?: number; scope?: string }): QuotaReport {
  if (status === 401 || status === 403) return result('auth', 'gateway')
  if (status === 402) return result('billing', 'gateway')
  if (status === 404 || error?.code === 'model_not_found') return result('unsupported', 'gateway')
  if (error?.code === 'pool_quota_exhausted' && error.scope === 'pool') return result('cooldown', 'gateway', iso(error.resets_at))
  if (status === 429 || error?.code === 'concurrency_limit') return result('busy', 'gateway', new Date(Date.now() + 30000).toISOString())
  return result('offline', 'gateway', new Date(Date.now() + 60000).toISOString())
}

async function boundedJson(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return null
  let size = 0
  const chunks: Uint8Array[] = []
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      if ((size += part.value.length) > 524288) return null
      chunks.push(part.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch { return null } finally { await reader.cancel().catch(() => undefined) }
}

export async function gatewayQuota(binding: Gateway): Promise<QuotaReport> {
  const { endpoint, key } = gatewayScope(binding)
  if (!key) return result('missing', 'gateway')
  try {
    const response = await fetch(endpoint + '/models', { headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(7000) })
    const payload = await boundedJson(response)
    if (!response.ok) return gatewayError(response.status, payload?.error)
    const model = Array.isArray(payload?.data) && payload.data.find((entry: { id: string }) => entry?.id === binding.model)
    if (!model) return result('unsupported', 'gateway')
    if (model.pool_status?.code === 'pool_quota_exhausted') return gatewayError(429, model.pool_status)
    return result('available', 'gateway')
  } catch { return gatewayError(503) }
}

// Keep the upstream credential in the worker. Codex receives only a short-lived loopback route.
export async function startResponsesBridge(binding: Gateway, signal: AbortSignal) {
  const { endpoint, key } = gatewayScope(binding)
  if (!key) throw new Error('Missing Cockpit service key')
  const prefix = '/' + randomUUID()
  const stop = new AbortController()
  let failure: QuotaReport | undefined, streamed = false
  const server = createServer(async (req, res) => {
    if (failure || req.method !== 'POST' || req.url !== prefix + '/responses') { res.writeHead(403).end(); return }
    const upstream = new AbortController()
    res.on('close', () => upstream.abort())
    try {
      let bytes = 0
      const parts: Buffer[] = []
      for await (const part of req) {
        if ((bytes += part.length) > 32 * 1024 * 1024) { res.writeHead(413).end(); return }
        parts.push(part)
      }
      const body = Buffer.concat(parts)
      const payload = JSON.parse(body.toString('utf8'))
      if (payload.model !== binding.model || payload.stream !== true) { failure = result('unsupported', 'gateway'); res.writeHead(400).end(); return }
      const response = await fetch(endpoint + '/responses', {
        method: 'POST', redirect: 'error', body, signal: AbortSignal.any([signal, stop.signal, upstream.signal]),
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'text/event-stream' },
      })
      if (!response.ok || !response.body) {
        failure = gatewayError(response.status, (await boundedJson(response))?.error)
        res.writeHead(response.status).end(); return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      let completed = false, line = ''
      const decoder = new TextDecoder()
      for await (const chunk of response.body) {
        streamed = true
        line += decoder.decode(chunk, { stream: true })
        const lines = line.split('\n'); line = lines.pop()!
        if (line.length > 16 * 1024 * 1024) throw new Error('Stream event too large')
        for (const event of lines) {
          if (!event.startsWith('data:')) continue
          const data = event.slice(5).trim()
          if (!data || data === '[DONE]') continue
          const value = JSON.parse(data)
          if (value.type === 'response.completed') completed = true
          if (value.type === 'response.failed' || value.type === 'error') {
            failure = gatewayError(500, value.response?.error ?? value.error)
            throw new Error('Provider stream failed')
          }
        }
        if (!res.write(chunk)) await once(res, 'drain', { signal: upstream.signal })
      }
      if (!completed) throw new Error('Incomplete provider stream')
      res.end()
    } catch {
      failure ??= gatewayError(503)
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Unable to start local Responses transport')
  const base = `http://127.0.0.1:${address.port}${prefix}`
  const config = ['model_provider="tw_cockpit"', 'model_providers.tw_cockpit.name="Cockpit"',
    `model_providers.tw_cockpit.base_url="${base}"`, 'model_providers.tw_cockpit.wire_api="responses"',
    'model_providers.tw_cockpit.request_max_retries=0', 'model_providers.tw_cockpit.stream_max_retries=0',
    'model_providers.tw_cockpit.supports_websockets=false', 'model_providers.tw_cockpit.requires_openai_auth=false']
  return { args: config.flatMap(value => ['-c', value]), get failure() { return failure }, get streamed() { return streamed },
    close() { stop.abort(); server.close(); server.closeAllConnections() } }
}
