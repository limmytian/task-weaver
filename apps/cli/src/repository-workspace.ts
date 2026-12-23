import { reconcileLocalExecution } from './local-execution-inventory.js'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'fs/promises'
import { randomUUID } from 'crypto'
import { homedir } from 'os'
import { join, resolve, sep } from 'path'
import { workflowArtifactRoot } from './workflow-artifacts.js'
import type { Config } from './config.js'
import {
  getGitProviderAdapter,
  runTrustedGitCommand,
  type RepositoryDeliveryResult,
} from './git-provider.js'
import { throwIfCancelled } from './cancellation.js'
import { runCommand } from './async-command.js'
import {
  redactTrustedOutput,
  resolveRepositoryCredential,
  type CredentialRepository,
  type RepositoryAuthPolicy,
} from './repository-credentials.js'

export interface RequirementRepositoryLink {
  id: string
  requirementId: string
  repositoryId: string
  baseBranch: string | null
  workingBranch: string | null
  deliveryStatus: string
  manifestVersion: number | null
  retryCount: number
  headCommit?: string | null
  pushedCommit?: string | null
  pullRequestProvider?: string | null
  pullRequestExternalId?: string | null
  pullRequestUrl?: string | null
  reviewStatus?: string
  mergeStatus?: string
  mergeMode?: 'provider' | 'direct' | 'manual' | null
  manualActionUrl?: string | null
  externalState?: Record<string, unknown>
  externalStateUpdatedAt?: string | null
  externalSyncRevision?: number
  retryRole?: 'executor' | 'reviewer' | 'merger' | null
  resumeOperation?: string | null
  operationCheckpoints?: Record<string, {
    status: 'in_progress' | 'completed' | 'failed' | 'skipped'
    attempt: number
    updatedAt: string
    commit?: string
    summary?: string
  }> | null
}

export interface WorkspaceRepository extends CredentialRepository {
  displayName: string
  canonicalKey: string
  namespace: string
  name: string
  defaultBranch: string | null
  webUrl?: string | null
  authPolicy?: RepositoryAuthPolicy | null
}

export interface RequirementRepositoryEntry {
  link: RequirementRepositoryLink
  repository: WorkspaceRepository
}

export function normalizeRequirementRepositoryEntries(entries: unknown[]): RequirementRepositoryEntry[] {
  return entries.map((value) => {
    if (!value || typeof value !== 'object') {
      throw new Error('Requirement repository entry must be an object')
    }
    const entry = value as Record<string, unknown>
    if (entry.link && entry.repository) return entry as unknown as RequirementRepositoryEntry
    if (!entry.repository) throw new Error('Requirement repository entry is missing repository metadata')
    const { repository, ...link } = entry
    return {
      link: link as unknown as RequirementRepositoryLink,
      repository: repository as WorkspaceRepository,
    }
  })
}

export interface ProvisionedRepository {
  linkId: string
  repositoryId: string
  displayName: string
  canonicalKey: string
  provider: string
  relativePath: string
  basePath: string
  worktreePath: string
  baseBranch: string
  workingBranch: string
  headCommit: string | null
}

export interface CompositeWorkspace {
  rootPath: string
  manifestPath: string
  manifestVersion: number
  repositories: ProvisionedRepository[]
}

export interface WorkspaceRecoverySnapshot {
  workspaceState: 'unknown' | 'clean' | 'dirty' | 'conflicted' | 'missing'
  pendingDiffSummary: string | null
}

export type UpdateDelivery = (linkId: string, fields: Record<string, unknown>) => Promise<unknown>
export type RepositoryDeliveryPhase = 'execution' | 'review' | 'merge'

export function isTerminalRepositoryEntry(entry: RequirementRepositoryEntry) {
  return entry.link.deliveryStatus === 'merged' || entry.link.deliveryStatus === 'unchanged'
}

export function isRepositoryRelevantToPhase(
  entry: RequirementRepositoryEntry,
  phase: RepositoryDeliveryPhase,
) {
  if (isTerminalRepositoryEntry(entry)) return false
  if (entry.link.deliveryStatus === 'failed') {
    return !entry.link.retryRole || entry.link.retryRole === ({
      execution: 'executor',
      review: 'reviewer',
      merge: 'merger',
    } as const)[phase]
  }
  const statuses: Record<RepositoryDeliveryPhase, readonly string[]> = {
    execution: ['pending', 'provisioning', 'ready', 'changed', 'pushing'],
    review: ['pushed', 'in_review'],
    merge: ['ready_to_merge'],
  }
  return statuses[phase].includes(entry.link.deliveryStatus)
}

interface RepositoryLockOwner {
  token: string
  pid: number
  operation: string
  repositoryId: string
  acquiredAt: string
}

function repositoryLockPath(config: Config, repository: WorkspaceRepository) {
  return join(
    homedir(),
    '.task-weaver',
    'repository-locks',
    safeSegment(config.nodeId ?? 'local-node'),
    `${repository.id}.lock`,
  )
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Repository lock wait cancelled'))
    }, { once: true })
  })
}

export async function withRepositoryWorkspaceLock<T>(options: {
  config: Config
  repository: WorkspaceRepository
  operation: string
  signal?: AbortSignal
  timeoutMs?: number
  staleAfterMs?: number
}, action: () => Promise<T>): Promise<T> {
  const lockPath = repositoryLockPath(options.config, options.repository)
  const ownerPath = join(lockPath, 'owner.json')
  const timeoutMs = options.timeoutMs ?? 30_000
  const staleAfterMs = options.staleAfterMs ?? 10 * 60_000
  const startedAt = Date.now()
  const owner: RepositoryLockOwner = {
    token: randomUUID(),
    pid: process.pid,
    operation: options.operation,
    repositoryId: options.repository.id,
    acquiredAt: new Date().toISOString(),
  }
  await mkdir(join(lockPath, '..'), { recursive: true })

  while (true) {
    if (options.signal) throwIfCancelled(options.signal)
    try {
      await mkdir(lockPath)
      await writeFile(ownerPath, JSON.stringify(owner, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let currentOwner: RepositoryLockOwner | null = null
      try {
        currentOwner = JSON.parse(await readFile(ownerPath, 'utf8')) as RepositoryLockOwner
      } catch {
        currentOwner = null
      }
      const acquiredAt = currentOwner ? Date.parse(currentOwner.acquiredAt) : Number.NaN
      const stale = currentOwner !== null
        && ((!processIsAlive(currentOwner.pid)) || (Number.isFinite(acquiredAt) && Date.now() - acquiredAt > staleAfterMs))
      if (stale) {
        await rm(lockPath, { recursive: true, force: true })
        continue
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Timed out waiting for repository lock ${lockPath}; owner=${JSON.stringify(currentOwner)}`)
      }
      await delay(100, options.signal)
    }
  }

  try {
    return await action()
  } finally {
    try {
      const currentOwner = JSON.parse(await readFile(ownerPath, 'utf8')) as RepositoryLockOwner
      if (currentOwner.token === owner.token) await rm(lockPath, { recursive: true, force: true })
    } catch {
      // A stale-lock recovery may already have removed this owner's lock.
    }
  }
}

function cancellableAdapter(provider: string, signal?: AbortSignal, assertAuthority?: () => Promise<void>) {
  return getGitProviderAdapter(provider, async (command, args, cwd, environment) => {
    if (assertAuthority && (command !== 'git' || ['clone', 'fetch', 'push'].includes(args[0] ?? ''))) await assertAuthority()
    return runTrustedGitCommand(command, args, cwd, environment, signal)
  })
}

function safeSegment(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'repository'
}

function baseCheckoutPath(config: Config, repository: WorkspaceRepository) {
  return join(
    homedir(),
    '.task-weaver',
    'repository-checkouts',
    safeSegment(config.nodeId ?? 'local-node'),
    repository.id,
    'base',
  )
}

function compositeRoot(requirementId: string, sliceId?: string | null) {
  return join(
    homedir(),
    '.task-weaver',
    'requirement-workspaces',
    requirementId,
    sliceId ? `slice-${safeSegment(sliceId)}` : 'unplanned-slice',
  )
}

function remoteFor(repository: WorkspaceRepository, transport: 'ssh' | 'https') {
  return transport === 'ssh' ? repository.sshCloneUrl : repository.httpsCloneUrl
}

export async function inspectCompositeWorkspace(
  workspace: CompositeWorkspace,
  options: {
    config?: Config
    entries?: RequirementRepositoryEntry[]
    signal?: AbortSignal
  } = {},
): Promise<WorkspaceRecoverySnapshot> {
  const signal = options.signal
  const entriesByLinkId = new Map((options.entries ?? []).map((entry) => [entry.link.id, entry]))
  const conflictCodes = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])
  const results = await Promise.all(workspace.repositories.map(async (repository) => {
    if (signal) throwIfCancelled(signal)
    if (!existsSync(repository.worktreePath)) {
      return {
        state: 'missing' as const,
        summary: `${repository.canonicalKey}: worktree is missing`,
      }
    }
    const entry = entriesByLinkId.get(repository.linkId)
    const credential = options.config && entry
      ? resolveRepositoryCredential(options.config, entry.repository, 'read')
      : null
    const gitArgs = credential?.state === 'available'
      ? [...(credential.trustedGitConfig ?? []), '--no-pager', 'status', '--porcelain=v1', '--untracked-files=all']
      : ['--no-pager', 'status', '--porcelain=v1', '--untracked-files=all']
    const status = await runCommand(
      'git',
      gitArgs,
      {
        cwd: repository.worktreePath,
        env: credential?.state === 'available' && credential.trustedEnvironment
          ? credential.trustedEnvironment
          : process.env,
        timeoutMs: 1_000,
        killGraceMs: 500,
        maxOutputBytes: 256 * 1024,
        signal,
        redact: redactTrustedOutput,
      },
    )
    if (!status.ok) {
      return {
        state: 'unknown' as const,
        summary: `${repository.canonicalKey}: git status failed (${status.status ?? 'unknown'})`,
      }
    }
    const lines = status.stdout.split(/\r?\n/).filter(Boolean)
    if (lines.some((line) => conflictCodes.has(line.slice(0, 2)))) {
      return {
        state: 'conflicted' as const,
        summary: `${repository.canonicalKey}:\n${lines.join('\n')}`,
      }
    }
    if (lines.length > 0) {
      return {
        state: 'dirty' as const,
        summary: `${repository.canonicalKey}:\n${lines.join('\n')}`,
      }
    }
    return { state: 'clean' as const, summary: null }
  }))

  const precedence: WorkspaceRecoverySnapshot['workspaceState'][] = [
    'conflicted',
    'missing',
    'unknown',
    'dirty',
    'clean',
  ]
  const workspaceState = precedence.find((candidate) =>
    results.some((result) => result.state === candidate),
  ) ?? 'clean'
  const summaries = results
    .map((result) => result.summary)
    .filter((summary): summary is string => summary !== null)
  const pendingDiffSummary = summaries.length > 0
    ? summaries.join('\n\n').slice(0, 10_000)
    : null
  return { workspaceState, pendingDiffSummary }
}

async function configureSecretFreeWorktree(adapter: ReturnType<typeof getGitProviderAdapter>, credential: ReturnType<typeof resolveRepositoryCredential>, path: string) {
  const commands = [
    ['config', '--local', '--replace-all', 'credential.helper', ''],
    ['config', '--local', '--replace-all', 'core.hooksPath', '/dev/null'],
    ['config', '--local', '--replace-all', 'core.sshCommand', '/usr/bin/false'],
  ]
  for (const args of commands) {
    const result = await adapter.git(credential, args, path)
    if (!result.ok) throw new Error(`worktree_security_config_failed: ${result.stderr || result.stdout}`)
  }
}

async function existingOrigin(adapter: ReturnType<typeof getGitProviderAdapter>, credential: ReturnType<typeof resolveRepositoryCredential>, path: string) {
  const result = await adapter.git(credential, ['remote', 'get-url', 'origin'], path)
  return result.ok ? result.stdout.trim() : null
}

async function existingBranchWorktree(
  adapter: ReturnType<typeof getGitProviderAdapter>,
  credential: ReturnType<typeof resolveRepositoryCredential>,
  basePath: string,
  branchName: string,
) {
  const result = await adapter.git(credential, ['worktree', 'list', '--porcelain'], basePath)
  if (!result.ok) return null
  for (const block of result.stdout.split(/\n(?=worktree )/)) {
    const lines = block.split('\n')
    const pathLine = lines.find((line) => line.startsWith('worktree '))
    const branchLine = lines.find((line) => line === `branch refs/heads/${branchName}`)
    if (pathLine && branchLine) return pathLine.slice('worktree '.length).trim()
  }
  return null
}

export async function provisionCompositeWorkspace(options: {
  config: Config
  requirement: { id: string; title: string; branchName?: string | null; planRevision?: number }
  executionSlice?: { id: string; orderIndex?: number } | null
  entries: RequirementRepositoryEntry[]
  updateDelivery: UpdateDelivery
  preserveDeliveryStatus?: boolean
  deliveryPhase?: RepositoryDeliveryPhase
  includeDeliveredRepositories?: boolean
  executionRunId?: string
  assertAuthority?: () => Promise<void>
  signal?: AbortSignal
}): Promise<CompositeWorkspace> {
  const { config, requirement, executionSlice, updateDelivery } = options
  if (options.executionRunId && options.assertAuthority) {
    await options.assertAuthority()
    // A current exclusive run fence establishes that a different local run no longer owns this workspace.
    await reconcileLocalExecution(requirement.id, options.executionRunId, async () => false)
  }
  const deliveryPhase = options.deliveryPhase ?? 'execution'
  const entries = options.entries
    .filter((entry) => options.includeDeliveredRepositories ? !isTerminalRepositoryEntry(entry) : isRepositoryRelevantToPhase(entry, deliveryPhase))
    .sort((a, b) => a.repository.canonicalKey.localeCompare(b.repository.canonicalKey))
  const manifestVersion = (executionSlice?.orderIndex ?? 0) + 1
  const rootPath = compositeRoot(requirement.id, executionSlice?.id)
  mkdirSync(rootPath, { recursive: true })
  const provisioned: ProvisionedRepository[] = []

  for (const entry of entries) {
    if (options.signal) throwIfCancelled(options.signal)
    const { link, repository } = entry
    await withRepositoryWorkspaceLock({
      config,
      repository,
      operation: `${deliveryPhase}-workspace`,
      signal: options.signal,
    }, async () => {
    const preserveDeliveryStatus = options.preserveDeliveryStatus || link.deliveryStatus !== 'pending'
    const checkpoint = (
      operation: 'clone' | 'fetch',
      status: 'in_progress' | 'completed' | 'failed' | 'skipped',
      summary?: string,
    ) => updateDelivery(link.id, {
      operationCheckpoint: { operation, status, ...(summary ? { summary } : {}) },
    })
    const operationOrder = ['clone', 'fetch', 'commit', 'push', 'pull_request', 'review', 'merge']
    const canSkipCompletedOperation = (operation: 'clone' | 'fetch') => {
      const checkpointStatus = link.operationCheckpoints?.[operation]?.status
      if (checkpointStatus !== 'completed' && checkpointStatus !== 'skipped') return false
      const resumeIndex = link.resumeOperation ? operationOrder.indexOf(link.resumeOperation) : -1
      return resumeIndex > operationOrder.indexOf(operation)
    }
    await updateDelivery(link.id, {
      ...(!preserveDeliveryStatus ? { deliveryStatus: 'provisioning' } : {}),
      manifestVersion,
      lastAttemptAt: new Date().toISOString(),
      failureCode: null,
      failureSummary: null,
    })
    const credential = resolveRepositoryCredential(config, repository, 'read')
    if (credential.state !== 'available') {
      await updateDelivery(link.id, {
        deliveryStatus: 'failed',
        failureCode: credential.reasonCode,
        failureSummary: `Repository provisioning is unavailable: ${credential.reasonCode}`,
      })
      throw new Error(`Repository ${repository.canonicalKey} is not ready: ${credential.reasonCode}`)
    }
    const adapter = cancellableAdapter(repository.provider, options.signal, options.assertAuthority)
    const remote = remoteFor(repository, credential.transport)
    if (!remote) throw new Error(`Repository ${repository.canonicalKey} has no ${credential.transport} clone endpoint`)
    const basePath = baseCheckoutPath(config, repository)
    mkdirSync(join(basePath, '..'), { recursive: true })
    if (!existsSync(basePath)) {
      await checkpoint('clone', 'in_progress')
      const clone = await adapter.git(credential, ['clone', '--no-checkout', '--', remote, basePath], rootPath)
      if (!clone.ok) {
        await updateDelivery(link.id, {
          deliveryStatus: 'failed', failureCode: 'git_clone_failed',
          failureSummary: `Repository clone failed: ${clone.stderr || clone.stdout}`,
          operationCheckpoint: {
            operation: 'clone', status: 'failed', summary: clone.stderr || clone.stdout || 'Clone failed',
          },
        })
        throw new Error(`Repository clone failed for ${repository.canonicalKey}`)
      }
      await checkpoint('clone', 'completed')
    } else {
      const origin = await existingOrigin(adapter, credential, basePath)
      if (origin !== remote) {
        await updateDelivery(link.id, {
          deliveryStatus: 'failed', failureCode: 'remote_identity_mismatch',
          failureSummary: 'Existing base checkout remote does not match the frozen repository endpoint.',
        })
        throw new Error(`Repository remote identity mismatch for ${repository.canonicalKey}`)
      }
      if (!canSkipCompletedOperation('clone')) await checkpoint('clone', 'skipped', 'Existing checkout verified')
    }
    {
      await checkpoint('fetch', 'in_progress')
      const fetch = await adapter.git(credential, ['fetch', '--prune', 'origin'], basePath)
      if (!fetch.ok) {
        await updateDelivery(link.id, {
          deliveryStatus: 'failed', failureCode: 'git_fetch_failed',
          failureSummary: `Repository fetch failed: ${fetch.stderr || fetch.stdout}`,
          operationCheckpoint: {
            operation: 'fetch', status: 'failed', summary: fetch.stderr || fetch.stdout || 'Fetch failed',
          },
        })
        throw new Error(`Repository fetch failed for ${repository.canonicalKey}`)
      }
      await checkpoint('fetch', 'completed')
    }

    const baseBranch = link.baseBranch ?? repository.defaultBranch ?? 'main'
    const workingBranch = link.workingBranch
      ?? requirement.branchName
      ?? `req/${requirement.id.slice(0, 8)}-${repository.id.slice(0, 8)}`
    const relativePath = `${safeSegment(repository.name)}-${repository.id.slice(0, 8)}`
    const worktreePath = join(rootPath, relativePath)
    if (!existsSync(worktreePath)) {
      const priorWorktree = await existingBranchWorktree(adapter, credential, basePath, workingBranch)
      if (priorWorktree) {
        const move = await adapter.git(credential, ['worktree', 'move', priorWorktree, worktreePath], basePath)
        if (!move.ok) {
          await updateDelivery(link.id, {
            deliveryStatus: 'failed', failureCode: 'git_worktree_move_failed',
            failureSummary: `Repository worktree rollover failed: ${move.stderr || move.stdout}`,
          })
          throw new Error(`Repository worktree rollover failed for ${repository.canonicalKey}`)
        }
      } else {
        const remoteBranch = await adapter.git(credential, ['rev-parse', '--verify', '--quiet', `origin/${workingBranch}`], basePath)
        const startRef = remoteBranch.ok ? `origin/${workingBranch}` : `origin/${baseBranch}`
        const localBranch = await adapter.git(credential, ['rev-parse', '--verify', '--quiet', `refs/heads/${workingBranch}`], basePath)
        const add = await adapter.git(credential, localBranch.ok
          ? ['worktree', 'add', worktreePath, workingBranch]
          : ['worktree', 'add', '-b', workingBranch, worktreePath, startRef], basePath)
        if (!add.ok) {
          await updateDelivery(link.id, {
            deliveryStatus: 'failed', failureCode: 'git_worktree_failed',
            failureSummary: `Repository worktree provisioning failed: ${add.stderr || add.stdout}`,
          })
          throw new Error(`Repository worktree failed for ${repository.canonicalKey}`)
        }
      }
    }
    await configureSecretFreeWorktree(adapter, credential, worktreePath)
    const head = await adapter.git(credential, ['rev-parse', 'HEAD'], worktreePath)
    if (deliveryPhase !== 'execution') {
      const remoteTip = await adapter.git(credential, ['rev-parse', '--verify', `refs/remotes/origin/${workingBranch}`], worktreePath)
      if (remoteTip.ok) {
        const included = await adapter.git(credential, ['merge-base', '--is-ancestor', remoteTip.stdout.trim(), 'HEAD'], worktreePath)
        if (!included.ok) throw new Error('Workspace synchronization required before review/integration: the agent must reconcile the latest target branch and validate')
      }
    }
    const workspaceKey = `${config.nodeId ?? 'local-node'}:${requirement.id}:${repository.id}`
    await updateDelivery(link.id, {
      workspaceKey,
      manifestVersion,
      provisionedAt: new Date().toISOString(),
      headCommit: head.ok ? head.stdout.trim() : null,
      deliveryStatus: preserveDeliveryStatus ? link.deliveryStatus : 'ready',
    })
    provisioned.push({
      linkId: link.id,
      repositoryId: repository.id,
      displayName: repository.displayName,
      canonicalKey: repository.canonicalKey,
      provider: repository.provider,
      relativePath,
      basePath,
      worktreePath,
      baseBranch,
      workingBranch,
      headCommit: head.ok ? head.stdout.trim() : null,
    })
    })
  }

  const manifestPath = join(rootPath, 'repository-manifest.json')
  if (options.executionRunId && existsSync(manifestPath)) {
    const previous = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (previous.executionRunId !== options.executionRunId) {
      writeFileSync(join(rootPath, 'previous-execution-provenance.json'), JSON.stringify(previous, null, 2) + '\n', { mode: 0o600 })
    }
  }
  writeFileSync(manifestPath, JSON.stringify({
    version: manifestVersion,
    executionRunId: options.executionRunId ?? null,
    planRevision: requirement.planRevision ?? null,
    requirementId: requirement.id,
    executionSliceId: executionSlice?.id ?? null,
    frozenAt: new Date().toISOString(),
    repositories: provisioned.map((repository) => ({
      repositoryId: repository.repositoryId,
      canonicalKey: repository.canonicalKey,
      displayName: repository.displayName,
      provider: repository.provider,
      relativePath: repository.relativePath,
      baseBranch: repository.baseBranch,
      workingBranch: repository.workingBranch,
      headCommit: repository.headCommit,
    })),
  }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return { rootPath, manifestPath, manifestVersion, repositories: provisioned }
}

export async function finalizeCompositeWorkspace(options: {
  config: Config
  workspace: CompositeWorkspace
  entries: RequirementRepositoryEntry[]
  requirement: { title: string }
  updateDelivery: UpdateDelivery
  signal?: AbortSignal
  createPullRequest?: boolean
  assertAuthority?: () => Promise<void>
}): Promise<Array<{ linkId: string; result: RepositoryDeliveryResult }>> {
  const entryByLink = new Map(options.entries.map((entry) => [entry.link.id, entry]))
  const results: Array<{ linkId: string; result: RepositoryDeliveryResult }> = []
  for (const provisioned of options.workspace.repositories) {
    if (options.signal) throwIfCancelled(options.signal)
    const entry = entryByLink.get(provisioned.linkId)
    if (!entry) continue
    const credential = resolveRepositoryCredential(options.config, entry.repository, 'push')
    const adapter = cancellableAdapter(entry.repository.provider, options.signal, options.assertAuthority)
    const forgeCredential = adapter.capabilities.pullRequest
      ? resolveRepositoryCredential(options.config, entry.repository, 'forge')
      : undefined
    const checkpointStatus = (operation: string) => entry.link.operationCheckpoints?.[operation]?.status
    const checkpointCompleted = (operation: string) => {
      const status = checkpointStatus(operation)
      return status === 'completed' || status === 'skipped'
    }
    // A completed fetch/push from an older run says nothing about the branch today.
    const refreshed = await adapter.git(credential, ['fetch', '--prune', 'origin'], provisioned.worktreePath)
    const remote = refreshed.ok ? await adapter.git(credential, ['rev-parse', '--verify', `refs/remotes/origin/${provisioned.workingBranch}`], provisioned.worktreePath) : null
    const included = remote?.ok ? await adapter.git(credential, ['merge-base', '--is-ancestor', remote.stdout.trim(), 'HEAD'], provisioned.worktreePath) : null
    if (!refreshed.ok || (included && !included.ok)) {
      const result: RepositoryDeliveryResult = { deliveryStatus: 'failed', pushStatus: 'failed', reviewStatus: 'pending', mergeStatus: 'pending',
        failureCode: refreshed.ok ? 'branch_synchronization_required' : 'git_fetch_failed',
        failureSummary: refreshed.ok ? 'Target branch advanced; agent must reconcile and validate before delivery' : 'Target branch fetch failed; repository delivery is blocked' }
      await options.updateDelivery(provisioned.linkId, { ...result, lastAttemptAt: new Date().toISOString() })
      results.push({ linkId: provisioned.linkId, result })
      continue
    }
    await options.updateDelivery(provisioned.linkId, {
      deliveryStatus: 'pushing',
      pushStatus: checkpointCompleted('push') ? 'pushed' : 'pushing',
      lastAttemptAt: new Date().toISOString(),
      operationCheckpoint: { operation: 'commit', status: 'in_progress' },
    })
    const result = await adapter.finalize({
      worktreePath: provisioned.worktreePath,
      branchName: provisioned.workingBranch,
      baseBranch: provisioned.baseBranch,
      title: options.requirement.title,
      body: `Automated delivery for ${options.requirement.title}.`,
      credential,
      forgeCredential,
      skipPush: false,
      createPullRequest: options.createPullRequest,
      repository: {
        host: entry.repository.host,
        namespace: entry.repository.namespace,
        name: entry.repository.name,
      },
    })
    await options.updateDelivery(provisioned.linkId, {
      ...result,
      pushedAt: result.pushStatus === 'pushed' ? new Date().toISOString() : null,
      lastAttemptAt: new Date().toISOString(),
    })
    const commitFailed = ['git_status_failed', 'git_stage_failed', 'git_commit_failed', 'git_head_failed']
      .includes(result.failureCode ?? '')
    await options.updateDelivery(provisioned.linkId, {
      operationCheckpoint: {
        operation: 'commit',
        status: commitFailed ? 'failed' : 'completed',
        ...(result.headCommit ? { commit: result.headCommit } : {}),
        ...(commitFailed && result.failureSummary ? { summary: result.failureSummary } : {}),
      },
    })
    await options.updateDelivery(provisioned.linkId, {
      operationCheckpoint: {
        operation: 'push',
        status: result.pushStatus === 'pushed'
          ? 'completed'
          : result.pushStatus === 'not_needed'
            ? 'skipped'
            : 'failed',
        ...(result.pushedCommit ? { commit: result.pushedCommit } : {}),
        ...(result.pushStatus === 'failed' && result.failureSummary ? { summary: result.failureSummary } : {}),
      },
    })
    await options.updateDelivery(provisioned.linkId, {
      operationCheckpoint: {
        operation: 'pull_request',
        status: result.deliveryStatus === 'in_review'
          ? 'completed'
          : result.deliveryStatus === 'failed' && result.pushStatus === 'pushed'
            ? 'failed'
            : 'skipped',
        ...(result.failureSummary ? { summary: result.failureSummary } : {}),
      },
    })
    results.push({ linkId: provisioned.linkId, result })
  }
  return results
}

/** Explicit cleanup removes only clean registered worktrees; ordinary files and artifact roots are retained. */
export async function cleanupRequirementWorktrees(config: Config, requirementId: string, entries: RequirementRepositoryEntry[]) {
  if (!/^[0-9a-f-]{36}$/i.test(requirementId)) throw new Error('Invalid requirement ID')
  const root = join(homedir(), '.task-weaver', 'requirement-workspaces', requirementId)
  if (!existsSync(root)) return { removed: [] as string[], retained: [] as string[] }
  const canonicalRoot = await realpath(root)
  const removed: string[] = [], retained: string[] = []
  for (const directory of await readdir(root, { withFileTypes: true })) {
    if (!directory.isDirectory() || directory.isSymbolicLink()) continue
    const manifestPath = join(root, directory.name, 'repository-manifest.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (manifest.requirementId !== requirementId || !Array.isArray(manifest.repositories)) throw new Error('Workspace manifest identity mismatch')
    for (const item of manifest.repositories) {
      const entry = entries.find((candidate) => candidate.repository.id === item.repositoryId)
      if (!entry || typeof item.relativePath !== 'string') throw new Error('Workspace repository is no longer registered')
      const path = resolve(root, directory.name, item.relativePath)
      if (!path.startsWith(`${canonicalRoot}${sep}`) || !existsSync(path)) continue
      if (await realpath(path) !== path) throw new Error('Workspace path contains a symbolic link')
      const artifactRoot = workflowArtifactRoot()
      if (artifactRoot === path || artifactRoot.startsWith(`${path}${sep}`)) { retained.push(path); continue }
      await withRepositoryWorkspaceLock({ config, repository: entry.repository, operation: 'cleanup' }, async () => {
        const adapter = getGitProviderAdapter(entry.repository.provider)
        const credential = resolveRepositoryCredential(config, entry.repository, 'read')
        const top = await adapter.git(credential, ['rev-parse', '--show-toplevel'], path)
        const status = await adapter.git(credential, ['status', '--porcelain', '--ignored'], path)
        if (!top.ok || top.stdout.trim() !== path || !status.ok || status.stdout.trim()) { retained.push(path); return }
        const result = await adapter.git(credential, ['worktree', 'remove', path], baseCheckoutPath(config, entry.repository))
        if (!result.ok) { retained.push(path); return }
        removed.push(path)
      })
    }
  }
  return { removed, retained }
}

/** Each attempt gets a fresh branch and directory; existing worktrees are never moved or reset. */
export async function provisionThinWorkspace(options: {
  config: Config
  projectId: string
  requirementId: string
  taskId: string
  attemptId: string
  planRevision: number
  entries: RequirementRepositoryEntry[]
  assertAuthority: () => Promise<void>
  signal?: AbortSignal
}): Promise<CompositeWorkspace> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  for (const value of [options.projectId, options.requirementId, options.taskId, options.attemptId]) {
    if (!uuid.test(value)) throw new Error('Invalid workspace identity')
  }
  await options.assertAuthority()
  const parent = join(homedir(), '.task-weaver', 'task-workspaces', options.projectId, options.taskId)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const rootPath = join(parent, options.attemptId)
  await mkdir(rootPath, { mode: 0o700 })
  const repositories: ProvisionedRepository[] = []
  for (const { link, repository } of [...options.entries].sort((a, b) => a.repository.canonicalKey.localeCompare(b.repository.canonicalKey))) {
    if (link.requirementId !== options.requirementId || link.repositoryId !== repository.id) throw new Error('Workspace repository scope mismatch')
    if (!uuid.test(repository.id)) throw new Error('Invalid repository identity')
    await withRepositoryWorkspaceLock({ config: options.config, repository, operation: 'task-attempt-workspace', signal: options.signal }, async () => {
      await options.assertAuthority()
      const credential = resolveRepositoryCredential(options.config, repository, 'read')
      if (credential.state !== 'available') throw new Error(`Repository ${repository.canonicalKey} is not ready: ${credential.reasonCode}`)
      const adapter = cancellableAdapter(repository.provider, options.signal, options.assertAuthority)
      const remote = remoteFor(repository, credential.transport)
      if (!remote) throw new Error(`Repository ${repository.canonicalKey} has no clone endpoint`)
      const basePath = baseCheckoutPath(options.config, repository)
      await mkdir(join(basePath, '..'), { recursive: true })
      if (!existsSync(basePath)) {
        const clone = await adapter.git(credential, ['clone', '--no-checkout', '--', remote, basePath], rootPath)
        if (!clone.ok) throw new Error(`Repository clone failed for ${repository.canonicalKey}`)
      } else if (await existingOrigin(adapter, credential, basePath) !== remote) {
        throw new Error(`Repository remote identity mismatch for ${repository.canonicalKey}`)
      }
      const fetched = await adapter.git(credential, ['fetch', '--prune', 'origin'], basePath)
      if (!fetched.ok) throw new Error(`Repository fetch failed for ${repository.canonicalKey}`)
      const baseBranch = link.workingBranch ?? link.baseBranch ?? repository.defaultBranch ?? 'main'
      const valid = await adapter.git(credential, ['check-ref-format', '--branch', baseBranch], basePath)
      if (!valid.ok) throw new Error('Invalid workspace base branch')
      const base = await adapter.git(credential, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}^{commit}`], basePath)
      if (!base.ok || !/^[a-f0-9]{40,64}$/i.test(base.stdout.trim())) throw new Error(`Workspace base branch is unavailable: ${baseBranch}`)
      const baseCommit = base.stdout.trim()
      const workingBranch = `tw/task/${options.taskId}/${options.attemptId}`
      const relativePath = `${safeSegment(repository.name)}-${repository.id.slice(0, 8)}`
      const worktreePath = join(rootPath, relativePath)
      await options.assertAuthority()
      const added = await adapter.git(credential, ['worktree', 'add', '-b', workingBranch, worktreePath, baseCommit], basePath)
      if (!added.ok) throw new Error(`Task worktree creation failed for ${repository.canonicalKey}`)
      await configureSecretFreeWorktree(adapter, credential, worktreePath)
      repositories.push({ linkId: link.id, repositoryId: repository.id, displayName: repository.displayName, canonicalKey: repository.canonicalKey, provider: repository.provider, relativePath, basePath, worktreePath, baseBranch, workingBranch, headCommit: baseCommit })
    })
  }
  await options.assertAuthority()
  const manifestPath = join(rootPath, 'repository-manifest.json')
  await writeFile(manifestPath, JSON.stringify({ version: 1, projectId: options.projectId, requirementId: options.requirementId, taskId: options.taskId, attemptId: options.attemptId, planRevision: options.planRevision, repositories: repositories.map(({ repositoryId, canonicalKey, relativePath, baseBranch, workingBranch, headCommit }) => ({ repositoryId, canonicalKey, relativePath, baseBranch, workingBranch, baseCommit: headCommit })) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  return { rootPath, manifestPath, manifestVersion: 1, repositories }
}

/** Recheck the remote integration baseline under the repository workspace lock. */
export async function verifyThinWorkspaceBaselines(options: {
  config: Config
  workspace: CompositeWorkspace
  entries: RequirementRepositoryEntry[]
  assertAuthority: () => Promise<void>
  signal?: AbortSignal
}) {
  for (const repository of options.workspace.repositories) {
    const entry = options.entries.find(value => value.repository.id === repository.repositoryId && value.link.id === repository.linkId)
    if (!entry || !repository.headCommit) throw new Error('Workspace manifest no longer matches repository scope')
    await withRepositoryWorkspaceLock({ config: options.config, repository: entry.repository, operation: 'task-baseline-check', signal: options.signal }, async () => {
      await options.assertAuthority()
      const credential = resolveRepositoryCredential(options.config, entry.repository, 'read')
      if (credential.state !== 'available') throw new Error(`Repository ${entry.repository.canonicalKey} is not ready: ${credential.reasonCode}`)
      const adapter = cancellableAdapter(entry.repository.provider, options.signal, options.assertAuthority)
      const remote = remoteFor(entry.repository, credential.transport)
      if (!remote || await existingOrigin(adapter, credential, repository.basePath) !== remote) throw new Error('Workspace remote identity changed')
      const fetch = await adapter.git(credential, ['fetch', '--prune', 'origin'], repository.basePath)
      if (!fetch.ok) throw new Error('Unable to fetch the current integration baseline')
      const tip = await adapter.git(credential, ['rev-parse', '--verify', `refs/remotes/origin/${repository.baseBranch}^{commit}`], repository.basePath)
      if (!tip.ok || tip.stdout.trim() !== repository.headCommit) throw new Error('Integration baseline changed; rebase and revalidate before integration')
    })
  }
  await options.assertAuthority()
}

/** Fetch the current requirement branch without modifying the task worktree. */
export async function fetchThinIntegrationTarget(options: {
  config: Config
  workspace: CompositeWorkspace
  entries: RequirementRepositoryEntry[]
  repositoryId: string
  assertAuthority: () => Promise<void>
  signal?: AbortSignal
}) {
  const repository = options.workspace.repositories.find(item => item.repositoryId === options.repositoryId)
  const entry = options.entries.find(item => item.repository.id === options.repositoryId && item.link.id === repository?.linkId)
  if (!repository || !entry || !repository.headCommit || !entry.link.workingBranch || entry.link.workingBranch !== repository.baseBranch) throw new Error('A configured requirement branch is required for Git delivery')
  return withRepositoryWorkspaceLock({ config: options.config, repository: entry.repository, operation: 'task-integration-target', signal: options.signal }, async () => {
    await options.assertAuthority()
    const credential = resolveRepositoryCredential(options.config, entry.repository, 'read')
    if (credential.state !== 'available') throw new Error(`Repository ${entry.repository.canonicalKey} is not ready: ${credential.reasonCode}`)
    const adapter = cancellableAdapter(entry.repository.provider, options.signal, options.assertAuthority)
    const remote = remoteFor(entry.repository, credential.transport)
    if (!remote || await existingOrigin(adapter, credential, repository.basePath) !== remote) throw new Error('Workspace remote identity changed')
    const valid = await adapter.git(credential, ['check-ref-format', '--branch', entry.link.workingBranch!], repository.basePath)
    if (!valid.ok) throw new Error('Invalid requirement branch')
    const fetched = await adapter.git(credential, ['fetch', '--prune', 'origin'], repository.basePath)
    if (!fetched.ok) throw new Error('Unable to fetch the requirement branch')
    const target = await adapter.git(credential, ['rev-parse', '--verify', `refs/remotes/origin/${entry.link.workingBranch}^{commit}`], repository.basePath)
    if (!target.ok || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.stdout.trim())) throw new Error('Requirement branch is unavailable')
    await options.assertAuthority()
    return target.stdout.trim()
  })
}

/** Bind a push to configured repository metadata and worker-owned bare Git configuration. */
export function createThinPushRunner(options: {
  config: Config
  entry: RequirementRepositoryEntry
  gitDir: string
  signal?: AbortSignal
}) {
  const credential = resolveRepositoryCredential(options.config, options.entry.repository, 'push')
  if (credential.state !== 'available' || !credential.trustedEnvironment) throw new Error(`Repository ${options.entry.repository.canonicalKey} is not ready for push: ${credential.reasonCode}`)
  const remote = remoteFor(options.entry.repository, credential.transport)
  if (!remote || !options.gitDir.startsWith('/') || remote.startsWith('-') || /[\x00-\x1f]/.test(remote)) throw new Error('Invalid trusted Git push destination')
  const environment: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(credential.trustedEnvironment)) {
    if (!key.startsWith('GIT_') || key === 'GIT_SSH_COMMAND') environment[key] = value
  }
  Object.assign(environment, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false' })
  const config = credential.trustedGitConfig ?? []
  return {
    remote,
    git: (args: string[]) => runTrustedGitCommand('git', [...config, '-c', 'core.hooksPath=/dev/null', '--git-dir', options.gitDir, ...args], options.gitDir, environment, options.signal),
  }
}

/** Fetch a configured version target into the shared object store without changing the attempt worktree. */
export async function fetchThinVersionTarget(options: {
  config: Config
  workspace: CompositeWorkspace
  entries: RequirementRepositoryEntry[]
  repositoryId: string
  sourceBranch: string
  targetBranch: string
  assertAuthority: () => Promise<void>
  signal?: AbortSignal
}) {
  const repository = options.workspace.repositories.find(item => item.repositoryId === options.repositoryId)
  const entry = options.entries.find(item => item.repository.id === options.repositoryId && item.link.id === repository?.linkId)
  if (!repository || !entry || entry.link.workingBranch !== options.sourceBranch || entry.link.baseBranch !== options.targetBranch || options.sourceBranch === options.targetBranch || repository.baseBranch !== options.sourceBranch) throw new Error('Version integration branch configuration changed')
  return fetchThinIntegrationTarget({
    ...options,
    workspace: { ...options.workspace, repositories: options.workspace.repositories.map(item => item.repositoryId === options.repositoryId ? { ...item, baseBranch: options.targetBranch } : item) },
    entries: options.entries.map(item => item.repository.id === options.repositoryId ? { ...item, link: { ...item.link, workingBranch: options.targetBranch } } : item),
  })
}

/** Only discard this attempt's known files and clean, verified worktrees. */
export async function cleanupThinWorkspace(config: Config, workspace: CompositeWorkspace, entries: RequirementRepositoryEntry[],
  projectId: string, taskId: string, attemptId: string, confirmed: Map<string, string>) {
  const root = join(homedir(), '.task-weaver', 'task-workspaces', projectId, taskId, attemptId)
  if (workspace.rootPath !== root || await realpath(root) !== join(await realpath(homedir()), '.task-weaver', 'task-workspaces', projectId, taskId, attemptId)) return false
  const allowed = new Set(['repository-manifest.json', 'result.md', 'decision.json', 'plan.json', 'artifacts', ...workspace.repositories.map(repo => repo.relativePath)])
  for (const file of await readdir(root, { withFileTypes: true })) {
    if (file.isSymbolicLink() || !allowed.has(file.name)) return false
    if (file.name === 'artifacts') {
      const artifacts = new Set(['task-delivery.json', ...workspace.repositories.map(repo => repo.repositoryId + '.patch')])
      for (const item of await readdir(join(root, file.name), { withFileTypes: true })) if (!item.isFile() || !artifacts.has(item.name)) return false
    } else if (!file.isFile() && !workspace.repositories.some(repo => repo.relativePath === file.name)) return false
  }
  for (const repo of workspace.repositories) {
    const entry = entries.find(item => item.repository.id === repo.repositoryId)
    if (!entry || repo.workingBranch !== `tw/task/${taskId}/${attemptId}` || repo.worktreePath !== join(root, repo.relativePath)) return false
    const removed = await withRepositoryWorkspaceLock({ config, repository: entry.repository, operation: 'cleanup' }, async () => {
      const credential = resolveRepositoryCredential(config, entry.repository, 'read')
      const adapter = getGitProviderAdapter(entry.repository.provider)
      const git = (args: string[]) => adapter.git(credential, args, repo.worktreePath)
      const status = await git(['status', '--porcelain', '--ignored'])
      const head = await git(['rev-parse', 'HEAD'])
      const branch = await git(['symbolic-ref', '--short', 'HEAD'])
      if (!status.ok || status.stdout.trim() || !head.ok || head.stdout.trim() !== (confirmed.get(repo.repositoryId) ?? repo.headCommit) ||
          !branch.ok || branch.stdout.trim() !== repo.workingBranch) return false
      const base = baseCheckoutPath(config, entry.repository)
      if (!(await adapter.git(credential, ['worktree', 'remove', repo.worktreePath], base)).ok) return false
      return (await adapter.git(credential, ['update-ref', '-d', 'refs/heads/' + repo.workingBranch, head.stdout.trim()], base)).ok
    })
    if (!removed) return false
  }
  await rm(root, { recursive: true })
  return true
}
