import { dayScopeSchema, dayConfirmSchema, dayControlSchema, dayReportSchema } from '@task-weaver/contracts'
import { access, constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { runCommand } from '../async-command.js'
import { transient, reconnectDelay } from '../worker-reconnect.js'

import { Command } from 'commander'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig } from '../config.js'
import { runThinOnce, type ThinWorkerPhase } from '../thin-worker.js'
import { printJson } from '../output.js'
import { ApiError, get, post, request } from '../client.js'
import { startThinWake } from '../thin-worker-wake.js'

export function registerThinWorker(program: Command) {
  const worker = program.command('worker').description('run a task worker')
  const day = worker.command('day').description('preview, confirm or inspect scoped unattended work')
  for (const action of ['preview', 'confirm']) {
    const cmd = day.command(action).option('--json', 'print JSON').requiredOption('--project <id>').requiredOption('--tasks <ids>', 'comma-separated task UUIDs')
      .option('--retries <count>', 'transient connection retries', Number, 3).option('--repairs <count>', 'automatic review repairs', Number, 2)
    if (action === 'confirm') cmd.requiredOption('--fingerprint <hash>', 'digest of the reviewed preview')
    cmd.action(async options => {
      const scope = { projectId: options.project, taskIds: options.tasks.split(','), retries: options.retries, repairs: options.repairs }
      const input = action === 'confirm' ? dayConfirmSchema.parse({ ...scope, fingerprint: options.fingerprint }) : dayScopeSchema.parse(scope)
      printJson(await post('/api/v1/thin-workers/day/' + action, input))
    })
  }
  day.command('report').option('--json', 'print JSON').requiredOption('--project <id>').option('--plan <id>').option('--since <date>').option('--until <date>').action(async options => {
    printJson(await post('/api/v1/thin-workers/day/report', dayReportSchema.parse({
      projectId: options.project, planId: options.plan, since: options.since, until: options.until,
    })))
  })
  for (const action of ['pause', 'resume']) {
    day.command(action).option('--json', 'print JSON').requiredOption('--project <id>').requiredOption('--plan <id>').requiredOption('--revision <number>').action(async options => {
      printJson(await post('/api/v1/thin-workers/day/control', dayControlSchema.parse({
        projectId: options.project, planId: options.plan, revision: Number(options.revision), paused: action === 'pause',
      })))
    })
  }
  worker.command('attempts').description('inspect recent task attempts and lease state')
    .requiredOption('--project <id>', 'project scope').action(async options => {
      printJson(await get(`/api/v1/thin-workers/attempts?${new URLSearchParams({ projectId: options.project })}`))
    })
  worker.command('presence').description('inspect recent worker liveness')
    .requiredOption('--project <id>', 'project scope').action(async options => {
      printJson(await get(`/api/v1/thin-workers/presence?${new URLSearchParams({ projectId: options.project })}`))
    })
  worker.command('resolve <attempt-id>').description('record a human decision for interrupted work')
    .requiredOption('--disposition <value>', 'review or retry').requiredOption('--reason <text>', 'inspection and decision')
    .option('--retry-safe', 'confirm that repeating the work is safe').action(async (attemptId, options) => {
      printJson(await post('/api/v1/thin-workers/resolve', { attemptId, disposition: options.disposition, reason: options.reason, retrySafe: Boolean(options.retrySafe) }))
    })
  worker.command('git-deliveries').description('inspect Git delivery recovery state as a project manager')
    .requiredOption('--project <id>', 'project scope').action(async options => {
      printJson(await get(`/api/v1/thin-workers/git/deliveries?${new URLSearchParams({ projectId: options.project })}`))
    })
  worker.command('git-reconcile <delivery-id>').description('verify a submitted delivery on the trusted Git service')
    .requiredOption('--reason <text>', 'inspection and recovery reason').action(async (deliveryId, options) => {
      printJson(await post('/api/v1/thin-workers/git/reconcile', { deliveryId, reason: options.reason }))
    })
  worker.command('git-abandon-prepared <delivery-id>').description('release an expired or finished unstarted Git preparation')
    .requiredOption('--reason <text>', 'inspection and recovery reason').action(async (deliveryId, options) => {
      printJson(await post('/api/v1/thin-workers/git/abandon-prepared', { deliveryId, reason: options.reason }))
    })
  worker.command('start').description('pull one task or remain available for scoped work')
    .requiredOption('--project <id>', 'project to serve')
    .option('--requirement <id>', 'restrict acquisition to one requirement')
    .requiredOption('--model <model>', 'Codex model')
    .option('--think <effort>', 'Codex reasoning effort', 'low')
    .option('--resource <name>', 'use a named local worker resource binding')
    .option('--refresh-quota', 'request one fresh quota observation at startup')
    .option('--once', 'process at most one task')
    .option('--git-name <name>', 'signoff name for task Git delivery')
    .option('--git-email <email>', 'signoff email for task Git delivery')
    .option('--poll-seconds <seconds>', 'idle polling interval', '30')
    .option('--timeout-minutes <minutes>', 'maximum executor duration', '60')
    .action(async options => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.project)) throw new Error('A project UUID is required')
      if (options.requirement && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(options.requirement)) throw new Error('A requirement UUID is required')
      if (Boolean(options.gitName) !== Boolean(options.gitEmail)) throw new Error('Git delivery requires both --git-name and --git-email')
      if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(options.think)) throw new Error('Invalid Codex reasoning effort')
      const poll = Number(options.pollSeconds), timeout = Number(options.timeoutMinutes)
      if (!Number.isFinite(poll) || poll < 5 || poll > 3600 || !Number.isFinite(timeout) || timeout < 1 || timeout > 1440) throw new Error('Invalid worker polling or timeout interval')
      const controller = new AbortController()
      const stop = () => controller.abort(new Error('Worker interrupted'))
      process.once('SIGINT', stop); process.once('SIGTERM', stop)
      const config = loadConfig()
      if (!config.apiKey || !config.nodeId) throw new Error('Thin worker requires an API key and node identity')
      const capabilities = { resident: !options.once, requirementId: options.requirement, signoff: !!options.gitName && !!options.gitEmail,
        files: await access(homedir(), constants.W_OK).then(() => true, () => false),
        git: await runCommand('git', ['--version'], { timeoutMs: 3000 }).then(result => result.ok, () => false) }
      const workerId = randomUUID(), presence = { projectId: options.project, workerId, nodeId: config.nodeId, capabilities }
      const credential = { apiUrl: config.apiUrl, apiKey: config.apiKey }
      let activity: { activity: 'checking' | 'idle' | 'cooldown' | 'attention' | ThinWorkerPhase; reason?: string; retryAt?: string | null } = { activity: 'checking' }
      const reportPresence = () => request('POST', '/api/v1/thin-workers/presence', { ...presence, ...activity }, { credential, signal: AbortSignal.timeout(10000) })
      let offline = 0
      let reporting: Promise<unknown> | undefined
      const presenceTimer = setInterval(() => {
        if (!reporting) reporting = reportPresence().catch(() => { console.warn('Worker presence heartbeat failed; current attempt lease is managed separately') }).finally(() => { reporting = undefined })
      }, 30000)
      const wake = options.once ? undefined : startThinWake({ apiUrl: config.apiUrl, apiKey: config.apiKey, projectId: options.project })
      try {
        do {
          activity = { activity: 'checking' }
          let outcome
          try {
            await reportPresence()
            outcome = await runThinOnce({ config, resource: options.resource, refreshQuota: options.refreshQuota, projectId: options.project, requirementId: options.requirement, model: options.model, effort: options.think, timeoutMs: timeout * 60000, signal: controller.signal, workerId, ...(options.gitName && options.gitEmail ? { gitIdentity: { name: options.gitName, email: options.gitEmail } } : {}), onPhase: async phase => { activity = { activity: phase }; await reporting; await reportPresence().catch(() => { console.warn('Worker phase update failed; current attempt lease is managed separately') }) } })
            offline = 0
          } catch (error) {
            if (controller.signal.aborted) break
            const occupied = error instanceof ApiError && error.status === 409 && error.message.includes('unresolved attempt')
            if (options.once || (!transient(error) && !occupied)) throw error
            // A lost acquire may have created a lease. The server fences this worker until expiry.
            console.warn('Worker disconnected or lease outstanding. Checking the server again after backoff.')
            await delay(reconnectDelay(offline++), undefined, { signal: controller.signal }).catch(() => undefined)
            continue
          } finally { options.refreshQuota = false }
          printJson(outcome)
          activity = outcome.state === 'cooldown' || outcome.state === 'attention' ? { activity: outcome.state, reason: outcome.reason, retryAt: outcome.retryAt } : { activity: 'idle' }
          await reporting
          await reportPresence().catch(() => { console.warn('Worker presence update failed; current attempt lease is managed separately') })
          if (options.once && ['attention', 'cooldown'].includes(outcome.state)) process.exitCode = 1
          if (options.once || controller.signal.aborted) break
          if (outcome.state === 'cooldown') {
            // Check for manual requests without contacting the provider before reset.
            const wait = outcome.retryAt ? Math.max(0, Date.parse(outcome.retryAt) - Date.now()) : poll * 1000
            await delay(Math.min(10000, wait), undefined, { signal: controller.signal }).catch(() => undefined)
          } else if (outcome.state === 'empty') await wake!.wait(poll * 1000, controller.signal)
        } while (!controller.signal.aborted)
      } finally {
        clearInterval(presenceTimer)
        await reporting
        await wake?.close()
        await request('POST', '/api/v1/thin-workers/presence/stop', presence, { credential, signal: AbortSignal.timeout(3000) }).catch(() => undefined)
        process.off('SIGINT', stop); process.off('SIGTERM', stop)
      }
    })
}
