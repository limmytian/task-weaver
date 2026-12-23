import { realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { APPLICATION_VERSION } from '@task-weaver/contracts'
import type { ExecutorFailure, ExecutorObservation, ExecutorTool } from '@task-weaver/contracts'

const reasons: Record<ExecutorFailure, string> = {
  rate_limited: 'Provider temporarily rate limited this executor.',
  quota_exhausted: 'Provider allowance is exhausted.',
  billing_blocked: 'Provider billing requires operator action.',
  auth_required: 'Executor authentication requires operator action.',
  unknown_failure: 'Executor failed without a confirmed resource signal.',
}
export function failureObservation(tool: ExecutorTool, profileId: string, failure: ExecutorFailure,
  source: ExecutorObservation['source'], now = new Date(), resetAt: string | null = null): ExecutorObservation {
  return { eventId: randomUUID(), tool, profileId, poolId: null, toolVersion: null, authenticationMode: 'unknown',
    state: failure === 'auth_required' || failure === 'billing_blocked' ? 'action_required' : failure === 'unknown_failure' ? 'unknown' : 'cooling_down',
    failure, source, confidence: source === 'structured_error' ? 'high' : source === 'text_error' ? 'low' : 'unknown',
    observedAt: now.toISOString(), staleAt: new Date(now.getTime() + 60_000).toISOString(), resetAt,
    retryAfterSeconds: null, reason: reasons[failure], windows: [] }
}
function providerReset(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 253402300799)
    return new Date(value * 1000).toISOString()
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)))
    return new Date(value).toISOString()
  return null
}

export function quotaDeadline(observation: ExecutorObservation) {
  if (observation.state !== 'cooling_down') return null
  const observed = Date.parse(observation.observedAt)
  if (observation.resetAt && Date.parse(observation.resetAt) > observed) return observation.resetAt
  const retry = observation.retryAfterSeconds
  return retry && retry > 0 ? new Date(observed + retry * 1000).toISOString() : null
}

const codes: Record<string, ExecutorFailure> = {
  rate_limit_exceeded: 'rate_limited', rate_limit_error: 'rate_limited', rate_limit: 'rate_limited',
  usage_limit_reached: 'quota_exhausted', usage_limit_exceeded: 'quota_exhausted', insufficient_quota: 'quota_exhausted', quota_exceeded: 'quota_exhausted',
  billing_hard_limit_reached: 'billing_blocked', billing_error: 'billing_blocked',
  authentication_error: 'auth_required', invalid_api_key: 'auth_required', unauthorized: 'auth_required',
};
/** Only top-level provider error envelopes are trusted, never model/tool message bodies. */
export function classifyExecutorLine(tool: ExecutorTool, line: string, stream: 'stdout' | 'stderr') {
  try {
    const event = JSON.parse(line)
    if (!['error', 'turn.failed', 'result'].includes(event.type)) return null
    if (event.type === 'result' && event.is_error !== true) return null
    const error = event.error
    const code = typeof error === 'object' ? error?.code ?? error?.type ?? error?.codex_error_info : event.code ?? event.subtype
    if (typeof code === 'string' && Object.hasOwn(codes, code) && codes[code]) {
      const retry = error?.retry_after ?? event.retryAfterSeconds
      return { failure: codes[code], source: 'structured_error' as const, resetAt: providerReset(error?.resets_at ?? error?.resetsAt ?? error?.reset_at ?? error?.resetAt), retryAfterSeconds: typeof retry === 'number' && retry >= 0 && retry <= 604800 ? retry : null }
    }
    // Codex exec can report only a message in a terminal error envelope.
    const message = typeof error === 'object' ? error?.message : typeof error === 'string' ? error : event.message
    if (typeof message === 'string') return classifyExecutorText(tool, message)
    return null
  } catch {
    return stream === 'stderr' ? classifyExecutorText(tool, line) : null
  }
}
function classifyExecutorText(tool: ExecutorTool, text: string) {
  // Anchored provider diagnostics only. Discussion, quoted code and HTTP 429 alone are not signals.
  if (tool === 'codex' && /^(?:error:\s*)?you(?:'|’)ve hit your usage limit\b/i.test(text)) return { failure: 'quota_exhausted' as const, source: 'text_error' as const }
  if (tool === 'claude' && /^(?:error:\s*)?you(?:'|’)ve hit your limit\b/i.test(text)) return { failure: 'quota_exhausted' as const, source: 'text_error' as const }
  if (/^(?:error:\s*)?(?:insufficient_quota|quota_exceeded):/i.test(text)) return { failure: 'quota_exhausted' as const, source: 'text_error' as const }
  if (/^(?:error:\s*)?(?:rate_limit_exceeded|rate_limit_error):/i.test(text)) return { failure: 'rate_limited' as const, source: 'text_error' as const }
  if (/^(?:error:\s*)?(?:billing_hard_limit_reached|billing_error):/i.test(text)) return { failure: 'billing_blocked' as const, source: 'text_error' as const }
  if (/^(?:error:\s*)?(?:authentication_error|invalid_api_key):/i.test(text)) return { failure: 'auth_required' as const, source: 'text_error' as const }
  return null
}
export class ExecutorSignalCollector {
  private buffers = { stdout: '', stderr: '' }
  private decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  private skipping = { stdout: false, stderr: false }
  observation: ExecutorObservation | null = null
  constructor(private tool: ExecutorTool, private profileId: string, private onBlocked?: (observation: ExecutorObservation) => void) {}
  push(stream: 'stdout' | 'stderr', chunk: Buffer) { this.consume(stream, this.decoders[stream].write(chunk)); if (!this.skipping[stream]) this.line(stream, this.buffers[stream].trim()) }
  private consume(stream: 'stdout' | 'stderr', text: string) {
    for (const part of text.split(/(?<=\n)/)) {
      if (this.skipping[stream]) { if (part.endsWith('\n')) this.skipping[stream] = false; continue }
      this.buffers[stream] += part
      if (Buffer.byteLength(this.buffers[stream]) > 64 * 1024) {
        this.buffers[stream] = ''; this.skipping[stream] = !part.endsWith('\n'); continue
      }
      if (part.endsWith('\n')) { this.line(stream, this.buffers[stream].trim()); this.buffers[stream] = '' }
    }
  }
  private line(stream: 'stdout' | 'stderr', line: string) {
    const signal = classifyExecutorLine(this.tool, line, stream)
    if (!signal || this.observation) return
    this.observation = failureObservation(this.tool, this.profileId, signal.failure, signal.source, new Date(), 'resetAt' in signal ? signal.resetAt : null)
    if ('retryAfterSeconds' in signal) this.observation.retryAfterSeconds = signal.retryAfterSeconds ?? null
    this.onBlocked?.(this.observation)
  }
  finish() { for (const stream of ['stdout','stderr'] as const) { this.consume(stream, this.decoders[stream].end()); this.line(stream,this.buffers[stream].trim()) }; return this.observation }
}

export function parseCodexQuota(result: any, profileId: string, now = new Date()): ExecutorObservation & { activeBucket: string } {
  const windows: ExecutorObservation['windows'] = []
  const buckets = { ...(result.rateLimitsByLimitId ?? {}) }
  if (result.rateLimits) buckets[result.rateLimits.limitId ?? 'codex'] ??= result.rateLimits
  for (const [bucket, value] of Object.entries(buckets).slice(0,32)) {
    for (const window of ['primary','secondary'] as const) {
      const w = (value as any)?.[window]
      if (!w) continue
      const percent = typeof w.usedPercent === 'number' && w.usedPercent >= 0 && w.usedPercent <= 100 ? w.usedPercent : null
      const resetAt = providerReset(w.resetsAt)
      windows.push({ bucket: bucket.slice(0,100), window, usedPercent: percent, remainingPercent: percent === null ? null : 100-percent,
        durationMinutes: Number.isSafeInteger(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : null, resetAt })
    }
  }
  // The default snapshot identifies the active limit. Keep other buckets for display only.
  const active = result.rateLimits?.limitId ?? 'codex'
  const applicable = windows.filter(w => w.bucket === active)
  const exhausted = applicable.filter(w => w.usedPercent === 100 && (!w.resetAt || Date.parse(w.resetAt) > now.getTime()))
  return { ...failureObservation('codex',profileId,'unknown_failure','status_query',now),
    activeBucket: active, source:'status_query', confidence:'high', authenticationMode:'subscription', failure: exhausted.length ? 'quota_exhausted' : null,
    state: exhausted.length ? 'cooling_down' : applicable.length && applicable.every(w=>w.usedPercent !== null && (!w.resetAt || Date.parse(w.resetAt) > now.getTime())) ? 'available' : 'unknown',
    resetAt: exhausted.length && exhausted.every(w=>w.resetAt) ? exhausted.map(w=>w.resetAt!).sort().at(-1)! : null,
    reason: exhausted.length ? reasons.quota_exhausted : applicable.length ? 'Provider quota windows reported.' : windows.length ? 'Applicable quota bucket is unknown.' : 'Provider returned no quota windows.', windows }
}

/** Read-only JSON-RPC. No thread, turn, model prompt, credential scraping or reset-credit redemption. */
export async function queryCodexQuota(profileId: string, env = process.env, command = 'codex', timeoutMs = 8000): Promise<ExecutorObservation> {
  const observedAt = new Date()
  const response = await readCodexStatus(env, command, timeoutMs, 'account/rateLimits/read')
  if (response?.error) {
    const error = response.error
    const signal = classifyExecutorLine('codex', JSON.stringify({ type: 'error', error: error.data?.code ? error.data : error }), 'stdout')
    if (signal) {
      const observed = failureObservation('codex', profileId, signal.failure, signal.source, observedAt, 'resetAt' in signal ? signal.resetAt : null)
      if ('retryAfterSeconds' in signal) observed.retryAfterSeconds = signal.retryAfterSeconds
      observed.resetAt = quotaDeadline(observed)
      return observed
    }
  }
  const result = response?.result
  if (!result) return { ...failureObservation('codex',profileId,'unknown_failure','unsupported'), failure:null, reason:'Quota status unavailable or unsupported by this executor version/authentication mode.' }
  return parseCodexQuota(result, profileId, observedAt)
}

export async function verifyCodexSession(env: NodeJS.ProcessEnv, threadId: string, cwd: string | null) {
  const response = await readCodexStatus(env, 'codex', 8000, 'thread/read', { threadId, includeTurns: false })
  const result = response?.result as { thread?: { id?: string; cwd?: string } } | null
  if (result?.thread?.id !== threadId) return false
  // Direct tasks have no durable working directory. Their session is bound by the private checkpoint.
  if (cwd === null) return true
  if (!result.thread.cwd) return false
  try { return await realpath(result.thread.cwd) === await realpath(cwd) }
  catch { return false }
}

type StatusResponse = { result?: unknown; error?: { code?: unknown; data?: { code?: unknown } } } | null
function readCodexStatus(env: NodeJS.ProcessEnv, command: string, timeoutMs: number, method: string, params?: object): Promise<StatusResponse> {
  return new Promise(resolve => {
    const child = spawn(command,['app-server','--stdio'],{ env, stdio:['pipe','pipe','pipe'] })
    let settled = false, pending = '', total = 0
    const finish = (value: StatusResponse) => { if (settled) return; settled=true; clearTimeout(timer); child.kill('SIGTERM'); const kill=setTimeout(()=>child.kill('SIGKILL'),1000); kill.unref(); child.once('close',()=>clearTimeout(kill)); resolve(value) }
    const timer = setTimeout(()=>finish(null),timeoutMs)
    child.on('error',()=>finish(null)); child.on('close',()=>finish(null))
    child.stdin.on('error',()=>finish(null))
    child.stderr.on('data',()=>{ /* Never retain provider diagnostics or account identifiers. */ })
    const send = (value: unknown) => child.stdin.write(JSON.stringify(value)+'\n')
    child.once('spawn',()=>send({id:1,method:'initialize',params:{clientInfo:{name:'task_weaver_quota',version:APPLICATION_VERSION}}}))
    child.stdout.on('data',(chunk: Buffer)=>{
      total += chunk.length; if (total > 512*1024) return finish(null)
      pending += chunk.toString('utf8')
      const lines=pending.split('\n'); pending=lines.pop()!
      for (const line of lines) { let value:any; try { value=JSON.parse(line) } catch { continue }
        if(value.id===1) { if(value.error) return finish(null); send({method:'initialized'}); send({id:2,method,params}) }
        if(value.id===2) return finish(value.error ? { error: value.error } : { result: value.result })
      }
    })
  })
}

export class ExecutorResourceBlocked extends Error {
  constructor(readonly observation: ExecutorObservation) { super(observation.reason); this.name = 'ExecutorResourceBlocked' }
}
