import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError, ApiTransportError } from './client.js'
import { reconnect, reconnectDelay, transient } from './worker-reconnect.js'

test('reconnect jitter stays bounded and does not retry quota or authorization responses', () => {
  assert.equal(reconnectDelay(0, () => 0), 250)
  assert.equal(reconnectDelay(1, () => 1), 1000)
  assert.equal(reconnectDelay(200, () => 1), 30000)
  for (const status of [401, 403, 409, 429]) assert.equal(transient(new ApiError(status, 'Permanent')), false)
  for (const status of [502, 503, 504]) assert.equal(transient(new ApiError(status, 'Offline')), true)
  for (const code of ['network_tls', 'network_cancelled', 'invalid_response'] as const)
    assert.equal(transient(new ApiTransportError(code, 'POST')), false)
})

test('an exhausted attempt stops and an operator can interrupt the backoff', async () => {
  let attempts = 0, retries = 0
  const controller = new AbortController()
  const offline = async () => { attempts++; throw new ApiError(503, 'Offline') }
  await assert.rejects(reconnect(offline, controller.signal, 0, () => retries++), /Offline/)
  assert.deepEqual([attempts, retries], [1, 0])
  await assert.rejects(reconnect(offline, controller.signal, 4, () => {
    retries++
    controller.abort()
  }), { name: 'AbortError' })
  assert.deepEqual([attempts, retries], [2, 1])
})
