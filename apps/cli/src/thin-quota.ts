import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ExecutorObservation, WorkerResource } from '@task-weaver/contracts'
import { ApiError, request } from './client.js'
import type { CompositeWorkspace } from './repository-workspace.js'
import type { ThinExecutor } from './thin-worker.js'

export type QuotaReport = {
  state: 'available' | 'unknown' | 'cooldown' | 'auth' | 'billing' | 'stale' | 'offline' | 'failed' | 'busy' | 'unsupported' | 'missing'
  via?: 'native' | 'live' | 'cache' | 'gateway' | 'execution'
  observedAt?: string
  retryAt: string | null
  windows: { minutes: number | null; remaining: number | null; resetAt: string | null }[]
}

export function quotaReport(observation: ExecutorObservation & { activeBucket?: string }, retryAt: string | null): QuotaReport {
  const state = observation.failure === 'auth_required' ? 'auth' : observation.failure === 'billing_blocked' ? 'billing'
    : observation.state === 'available' ? 'available' : observation.state === 'cooling_down' ? 'cooldown' : 'unknown'
  return { state, retryAt, windows: observation.windows.filter(w => !observation.activeBucket || w.bucket === observation.activeBucket).map(w => ({ minutes: w.durationMinutes, remaining: w.remainingPercent, resetAt: w.resetAt })) }
}

type Check = { known: boolean; reason: string; live: boolean; quotaId: string; state: QuotaReport['state']; retryAt: string | null; ready: boolean; checking: boolean; probe: string | null }
export async function sharedPreflight(input: {
  projectId: string; workerId: string; nodeId: string; source: string; refresh?: boolean; alias?: string; kind?: WorkerResource['kind']; canExecute?: boolean; model?: string
}, credential: { apiUrl: string; apiKey: string }, executor: ThinExecutor, environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  const check = (report?: { probe: string; observation: QuotaReport }) => request<Check>('POST', '/api/v1/thin-workers/quota/check',
    { ...input, report }, { credential, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) })
  let status = await check()
  if (status.probe) {
    const result = await executor.preflight(environment, status.live)
    const observation = result.observation ?? { state: result.blocked ? 'cooldown' : 'available', retryAt: result.retryAt, windows: [] }
    try {
      status = await check({ probe: status.probe, observation })
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error
      return { ...status, blocked: true, reason: 'Quota observation superseded. Rechecking shared state.', usage: 'unknown' as const }
    }
  }
  const reason = status.reason
  return { ...status, reason, blocked: !status.ready, usage: !status.known ? 'unknown' as const : 'known' as const }
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const directory = () => join(homedir(), '.task-weaver', 'quota-sessions')
export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Checkpoint = { sessionId: string; workspace: CompositeWorkspace | null; scope: string; inputs?: string }

export async function saveCheckpoint(id: string, checkpoint: Checkpoint) {
  if (!uuid.test(id) || !uuid.test(checkpoint.sessionId)) throw new Error('Invalid recovery identity')
  await mkdir(directory(), { mode: 0o700, recursive: true })
  await writeFile(join(directory(), id + '.json'), JSON.stringify(checkpoint), { flag: 'wx', mode: 0o600 })
}

export async function readCheckpoint(id: string, scope: string, projectId: string, taskId: string) {
  if (!uuid.test(id) || !uuid.test(projectId) || !uuid.test(taskId)) throw new Error('Invalid recovery identity')
  const handle = await open(join(directory(), id + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 1048576 || (stat.mode & 0o077)) throw new Error('Unsafe checkpoint')
    const saved = JSON.parse(await handle.readFile('utf8')) as Checkpoint
    const workspace = saved.workspace
    if (!uuid.test(saved.sessionId) || saved.scope !== scope) throw new Error('Recovery scope changed')
    if (workspace === null) return saved
    const parent = join(homedir(), '.task-weaver', 'task-workspaces', projectId, taskId)
    const original = workspace.rootPath.split('/').at(-1)!
    if (!uuid.test(original) || workspace.rootPath !== join(parent, original)
      || await realpath(workspace.rootPath) !== join(await realpath(parent), original)
      || workspace.manifestPath !== join(workspace.rootPath, 'repository-manifest.json')) throw new Error('Recovery scope changed')
    for (const repo of workspace.repositories) {
      if (await realpath(repo.worktreePath) !== join(await realpath(workspace.rootPath), repo.relativePath)) throw new Error('Worktree changed')
    }
    return saved
  } finally { await handle.close() }
}
