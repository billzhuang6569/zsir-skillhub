import { serverFixture } from './helpers/server-ipc.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError, apiGetSkillAvatars } from '../src/lib/api.ts'
import { userMessage } from '../src/lib/user-message.ts'

async function failureFor(response: Response | Error): Promise<unknown> {
  const original = serverFixture.fetch
  serverFixture.fetch = (() => response instanceof Error ? Promise.reject(response) : Promise.resolve(response)) as typeof fetch
  try {
    await apiGetSkillAvatars(serverFixture.space, new AbortController().signal)
  } catch (error: unknown) {
    return error
  } finally { serverFixture.fetch = original }
  throw new Error('expected a failure')
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

test('the gateway rate limit reads as "too frequent" with its Retry-After, not as a network failure', async () => {
  const error = await failureFor(json(429, { error: 'Too many requests', code: 'GATEWAY_RATE_LIMITED' }, { 'Retry-After': '2' }))
  assert.ok(error instanceof ApiError)
  assert.equal(userMessage(error), 'Too many requests. Try again in 2s.')
})

test('the gateway connection limit reads as "busy"; plain 503/502/504 status lines are translated', async () => {
  assert.equal(userMessage(await failureFor(json(503, { error: 'Service busy', code: 'GATEWAY_BUSY' }))), 'Service temporarily busy. Try again shortly.')
  assert.equal(userMessage(await failureFor(new Response('<html>503</html>', { status: 503, statusText: 'Service Unavailable' }))), 'Service temporarily busy. Try again shortly.')
  assert.equal(userMessage(await failureFor(new Response('', { status: 502, statusText: 'Bad Gateway' }))), 'Unable to reach server. Try again shortly.')
})

test('readable Server messages for 429/503 stay as written (e.g. avatar quota or disabled service)', async () => {
  assert.equal(userMessage(await failureFor(json(429, { error: 'Avatar quota reached', code: 'AVATAR_DAILY_QUOTA' }, { 'Retry-After': '3600' }))), 'Avatar quota reached')
  assert.equal(userMessage(await failureFor(json(503, { error: 'Avatar generation disabled', code: 'AVATAR_GENERATION_DISABLED' }))), 'Avatar generation disabled')
  // An English default without a code is still translated.
  assert.equal(userMessage(await failureFor(json(429, { error: 'Too many package downloads. Try again later.' }))), 'Too many requests. Try again shortly.')
})

test('real offline, an opaque WebView failure and timeouts keep their own wording; 401 stays a login problem', async () => {
  assert.equal(userMessage(await failureFor(new TypeError('Load failed'))), 'Connection failed. Check your network and try again.')
  assert.equal(userMessage(new ApiError('timeout', 'Request timed out')), 'Request timed out. Try again.')
  assert.equal(userMessage(new ApiError('http', 'Unauthorized', { status: 401 })), 'Session expired. Sign in again.')
  assert.equal(userMessage(new Error('Load failed')), 'Connection failed. Check your network and try again.')
})
