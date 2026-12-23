import { setTimeout as delay } from 'node:timers/promises'
import { ApiError, ApiTransportError } from './client.js'

export function transient(error: unknown) {
  return error instanceof ApiTransportError && ['network_connection', 'network_dns', 'network_timeout', 'network_failed'].includes(error.code)
    || error instanceof ApiError && [502, 503, 504].includes(error.status)
}

export function reconnectDelay(round: number, random = Math.random) {
  return Math.floor(Math.min(30000, 500 * 2 ** Math.min(round, 6)) * (0.5 + random() / 2))
}

/** Only use for idempotent presence, lease renewal and receipt reads. */
export async function reconnect<T>(operation: () => Promise<T>, signal: AbortSignal, limit: number, retried: () => void) {
  for (let round = 0; ; round++) {
    signal.throwIfAborted()
    try { return await operation() } catch (error) {
      if (round >= limit || !transient(error)) throw error
      retried()
      await delay(reconnectDelay(round), undefined, { signal })
    }
  }
}
