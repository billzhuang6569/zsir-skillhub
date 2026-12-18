import assert from 'node:assert/strict'
import test, { beforeEach, afterEach } from 'node:test'
import {
  ApiError, apiGetMe, apiLogout, apiHealth, apiGetSkill, apiGetTeams, apiGetMarketplace,
  apiDeleteSkill, apiDownloadSkillPackage, apiDownloadMarketplacePackage, apiLogin, apiChangePassword,
  apiGetSkillAvatars, onApiUnauthorized, apiAnalyzeSkill, apiGetInstanceBaseUrls,
  apiGetTaxonomy, apiPatchTaxonomy, apiGetClassifications, apiGetClassification,
  apiPatchClassification, apiRetryClassification, apiManageTeam,
  apiGetSkillVersionLimits, apiGetMarketplaceCategoryCounts, apiSyncMarketplacePresence,
  apiCreateMarketplaceInstallIntent, apiFinishMarketplaceInstallIntent, prepareCatalogMedia,
} from '../src/lib/api.ts'
import { mediaUrl, setMediaContext } from '../src/lib/media.ts'
import { readFileSync } from 'node:fs'
import type { ServerRequest, ServerResponse } from '../src/lib/tauri.ts'

let originalWindow: PropertyDescriptor | undefined
let generation = 1
let spaceId = 'official'
let signedIn = true
let clears = 0
const space = { spaceId: 'official', generation: 1 }
let calls: ServerRequest[] = []
let cancelled: unknown[] = []
let respond: (request: ServerRequest) => Promise<ServerResponse>
const json = (status: number, value: unknown, headers = {}): ServerResponse => ({ status, headers, body: { kind: 'json', value } })
const errorKind = (kind: string) => (error: unknown): boolean => error instanceof ApiError && error.kind === kind

test('version limits accept new envelopes, old arrays and rejected optional queries', async () => {
  const versions = [{ id: 'v1', version: '0.1.0' }]
  respond = async () => json(200, { versions, maxFormalVersions: 50 })
  assert.deepEqual(await apiGetSkillVersionLimits('skill'), { versions, maxFormalVersions: 50 })
  assert.equal(calls[0].query?.includeLimits, 'true')
  respond = async () => json(200, versions)
  assert.deepEqual(await apiGetSkillVersionLimits('skill'), { versions })
  let count = 0
  respond = async () => ++count === 1 ? json(400, { error: 'unknown query' }) : json(200, versions)
  assert.deepEqual(await apiGetSkillVersionLimits('skill'), { versions })
  assert.equal(calls.at(-1)?.query?.includeLimits, undefined)
})

test('aggregate category counts and delta presence use the fixed-route bridge contract', async () => {
  const counts = { total: 12, categories: [{ name: 'Code', count: 7 }] }
  respond = async () => json(200, counts)
  assert.deepEqual(await apiGetMarketplaceCategoryCounts(), counts)
  assert.equal(calls[0].route, 'marketplace.category-counts')
  respond = async () => json(200, { activeListingIds: ['a'], syncedAt: '' })
  await apiSyncMarketplacePresence('device', ['a'], { space, mode: 'delta', removedListingIds: ['b'] })
  assert.deepEqual(calls.at(-1)?.body, { kind: 'json', value: { deviceId: 'device', activeListingIds: ['a'], mode: 'delta', removedListingIds: ['b'] } })
  assert.deepEqual(calls.at(-1)?.space, space)
})

test('install handoff preserves the web key and binds completion to its listing', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mac' } })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => 'browser-device' } })
  try {
    respond = async () => json(200, { id: 'intent' })
    await apiCreateMarketplaceInstallIntent('listing', 'web:lost-response-1234', 'web', 'join')
    assert.equal(calls.at(-1)?.route, 'marketplace.install-intents.create')
    assert.deepEqual(calls.at(-1)?.body, { kind: 'json', value: { idempotencyKey: 'web:lost-response-1234', clientId: 'browser-device', source: 'web', operationKind: 'join', platform: 'macos' } })
    await apiFinishMarketplaceInstallIntent('intent', 'completed', 'listing')
    assert.deepEqual(calls.at(-1)?.body, { kind: 'json', value: { status: 'completed', listingSkillId: 'listing' } })
    for (const status of [403, 404, 409]) {
      respond = async () => json(status, { message: 'handoff rejected' })
      await assert.rejects(apiFinishMarketplaceInstallIntent('intent', 'completed', 'other'), (error: unknown) => error instanceof ApiError && error.status === status)
    }
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

beforeEach(() => {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  generation = 1
  spaceId = 'official'
  calls = []
  cancelled = []
  respond = async () => json(200, { ok: true })
  signedIn = true
  clears = 0
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { convertFileSrc: (path: string, protocol: string) => `${protocol}://localhost/${path}`,
      invoke: async (command: string, args: Record<string, unknown>): Promise<unknown> => {
      if (command === 'current_space') return { spaceId, generation }
      if (command === 'current_media_space') return { space: { spaceId, generation }, serverBase: 'https://fixture.invalid',
        mediaKey: `${args.catalog ? 'catalog_' : ''}${spaceId}_fixture_${generation}` }
      if (command === 'clear_auth_session') {
        if ((args.space as { generation: number }).generation !== generation) return null
        clears++; signedIn = false; generation++
        return { spaceId: 'official', generation }
      }
      if (command === 'cancel_server_request') { cancelled.push(args); return true }
      assert.equal(command, 'server_request')
      const request = args.request as ServerRequest
      calls.push(request)
      return respond(request)
    } },
  } })
})
afterEach(() => {
  setMediaContext(null)
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

test('legacy health uses the native selfhost scope for relative media and the official catalog disables it', async () => {
  const path = `/media/ab/ab${'0'.repeat(62)}.png`
  respond = async () => json(200, { profile: 'selfhost', version: '0.31.0' })
  await apiHealth()
  assert.equal(mediaUrl(path, undefined, { spaceId, generation }), null)

  spaceId = 'selfhost-fixture'
  generation++
  await apiHealth()
  assert.equal(mediaUrl(path, undefined, { spaceId, generation }), `skillhub-media://localhost/${spaceId}_fixture_${generation}/m/${path.slice('/media/'.length)}`)

  await prepareCatalogMedia()
  assert.equal(mediaUrl(path, undefined, { spaceId, generation }), null)
})

test('JSON, 204, health and explicit space use the fixed IPC contract', async () => {
  assert.deepEqual(await apiGetSkill('../a /?#', space), { ok: true })
  assert.equal(calls[0].route, 'skills.get')
  assert.deepEqual(calls[0].params, { skillId: '../a /?#' })
  assert.equal('bearer' in calls[0], false)
  assert.equal(calls[0].timeoutMs, 0)
  assert.deepEqual(calls[0].space, { spaceId: 'official', generation: 1 })
  assert.equal('url' in calls[0], false)
  assert.equal('path' in calls[0], false)
  await apiHealth()
  assert.equal(calls.at(-1)?.route, 'health')
  assert.equal('bearer' in calls.at(-1)!, false)
  respond = async () => ({ status: 204, headers: {}, body: { kind: 'empty' } })
  assert.equal(await apiLogout(), undefined)
  await apiAnalyzeSkill('skill', '# Skill')
  assert.equal(calls.at(-1)?.timeoutMs, 150_000)
})

test('instance bases use the authenticated route in the explicit current space', async () => {
  const result = { baseUrls: ['https://fixture.invalid'] }
  respond = async () => json(200, result)
  assert.deepEqual(await apiGetInstanceBaseUrls(space), result)
  assert.equal(calls[0].route, 'instance.base-urls')
  assert.deepEqual(calls[0].space, space)
  const routes = JSON.parse(readFileSync(new URL('../src/lib/server-routes.json', import.meta.url), 'utf8'))
  assert.equal(routes['instance.base-urls'].auth, true)
})

test('structured HTTP errors retain Retry-After; delete 404 is idempotent', async () => {
  respond = async () => json(429, { message: 'Slow down', code: 'BUSY' }, { 'retry-after': '7' })
  await assert.rejects(apiGetMe(), (error: unknown) => error instanceof ApiError
    && error.kind === 'http' && error.status === 429 && error.code === 'BUSY'
    && error.retryAfterSeconds === 7 && error.message === 'Slow down')
  respond = async () => json(404, { error: 'missing' })
  assert.equal(await apiDeleteSkill('gone'), undefined)
  await assert.rejects(apiGetSkill('gone'), (error: unknown) => error instanceof ApiError && error.status === 404)
})

test('binary private/public downloads preserve every byte and both metadata headers', async () => {
  const bytes = new Uint8Array([0, 255, 128, 10, 13])
  respond = async () => ({ status: 200, headers: { 'x-checksum-sha256': 'hash', 'x-skill-version': '1.2.3' }, body: { kind: 'bytes', value: bytes } })
  for (const download of [apiDownloadSkillPackage, apiDownloadMarketplacePackage]) {
    const payload = await download('pkg')
    assert.deepEqual(Uint8Array.from(atob(payload.base64), value => value.charCodeAt(0)), bytes)
    assert.equal(payload.sha256, 'hash')
    assert.equal(payload.version, '1.2.3')
  }
  assert.equal('bearer' in calls[0], false)
  assert.equal('bearer' in calls[1], false)
})

test('401 preserves login, change-password and anonymous catalog; ordinary requests notify', async () => {
  respond = async () => json(401, { error: 'expired' })
  let notifications = 0
  const unsubscribe = onApiUnauthorized(() => { notifications++ })
  try {
    await assert.rejects(apiLogin({ email: 'test@example.com', password: 'fixture' }))
    await assert.rejects(apiChangePassword({ currentPassword: 'old', newPassword: 'new' }))
    await assert.rejects(apiGetMarketplace())
    assert.equal(notifications, 0)
    assert.equal(signedIn, true)
    assert.equal(clears, 0)
    await assert.rejects(apiGetTeams())
    assert.equal(notifications, 1)
    assert.equal(signedIn, false)
  } finally { unsubscribe() }
})

test('native timeout, cancellation, stale handle and network errors keep their kinds', async () => {
  for (const [message, kind] of [
    ['SkillHub 请求超时，请重试', 'timeout'], ['SkillHub 请求已取消', 'aborted'],
    ['SkillHub 空间或账号已切换，本次请求结果已丢弃', 'aborted'],
    ['SkillHub APP 正在同步账号，请稍后重试', 'aborted'], ['无法连接 SkillHub，请检查网络与 HTTPS 配置', 'network'],
  ]) {
    respond = async () => { throw message }
    await assert.rejects(apiGetMe(), errorKind(kind))
  }
})

test('stale success and stale 401 are discarded before session notification', async () => {
  for (const status of [200, 401]) {
    respond = async () => { generation++; return json(status, { error: 'expired' }) }
    await assert.rejects(apiGetMe(), errorKind('aborted'))
    assert.equal(signedIn, true)
  }
})

test('caller abort and timeout cancel the same native request; pre-abort never submits', async () => {
  respond = async () => new Promise<ServerResponse>(() => {})
  const controller = new AbortController()
  const request = apiGetSkillAvatars(space, controller.signal)
  await new Promise<void>(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(request, errorKind('aborted'))
  assert.deepEqual(cancelled[0], { space: calls[0].space, requestId: calls[0].requestId })
  await assert.rejects(apiGetMe({ timeoutMs: 5 }), errorKind('timeout'))
  assert.equal(cancelled.length, 2)
  const before = calls.length
  await assert.rejects(apiGetSkillAvatars(space, controller.signal), errorKind('aborted'))
  assert.equal(calls.length, before)
})

test('native error strings mapped by the frontend remain pinned', () => {
  const rust = readFileSync('src-tauri/crates/skillhub-core/src/server_request.rs', 'utf8')
  const frontend = readFileSync('src/lib/api.ts', 'utf8').replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  for (const text of ['SkillHub 请求超时，请重试', 'SkillHub 请求已取消', 'SkillHub 空间或账号已切换，本次请求结果已丢弃', 'SkillHub APP 正在同步账号，请稍后重试', '请先在 SkillHub APP 登录']) {
    assert.ok(rust.includes(text), text)
    assert.ok(frontend.includes(text), text)
  }
})

test('scoped taxonomy uses all frozen routes, exact CAS bodies and no WebView credentials', async () => {
  const taxonomy = { baseCatalogRevision: 7, mutationId: 'mutation', operations: [{ type: 'setAllowAiNewTags' as const, value: false }] }
  const classification = { baseManualRevision: 2, baseResultRevision: 3, category: { mode: 'manual' as const, id: 'category' }, tags: { mode: 'manual' as const, ids: ['tag'] } }
  await apiGetTaxonomy(); await apiGetTaxonomy('team')
  await apiPatchTaxonomy(taxonomy); await apiGetClassifications('entry /')
  await apiGetClassification('entry'); await apiGetClassification('skill', 'team')
  await apiPatchClassification('entry', classification); await apiPatchClassification('skill', classification, 'team')
  await apiRetryClassification('entry'); await apiRetryClassification('skill', 'team')
  const management = { baseTeamUpdatedAt: '2026-12-12', profile: { name: 'Team', avatarUrl: null }, taxonomy }
  await apiManageTeam('team', management)
  assert.deepEqual(calls.map(call => call.route), ['library.taxonomy.get', 'teams.taxonomy.get', 'library.taxonomy.patch', 'library.classifications.list', 'library.classification.get', 'teams.classification.get', 'library.classification.patch', 'teams.classification.patch', 'library.classification.retry', 'teams.classification.retry', 'teams.management.patch'])
  assert.deepEqual(calls[3].query, { limit: '200', cursor: 'entry /' })
  assert.deepEqual(calls[6].body, { kind: 'json', value: classification })
  assert.deepEqual(calls[7].params, { teamId: 'team', skillId: 'skill' })
  assert.deepEqual(calls[10].body, { kind: 'json', value: management })
  assert.ok(calls.every(call => !('bearer' in call) && !('url' in call)))
})

test('taxonomy and classification 409 retain the server snapshot for review instead of overwriting it', async () => {
  for (const code of ['TAXONOMY_CONFLICT', 'TAXONOMY_NAME_CONFLICT', 'CLASSIFICATION_CONFLICT', 'LAST_CATEGORY_REQUIRED']) {
    const payload = { code, taxonomy: { catalogRevision: 9 }, classification: { manualRevision: 8, resultRevision: 4 } }
    respond = async () => json(code === 'LAST_CATEGORY_REQUIRED' ? 400 : 409, payload)
    await assert.rejects(apiGetTaxonomy(), (error: unknown) => error instanceof ApiError && error.code === code && JSON.stringify(error.payload) === JSON.stringify(payload))
  }
})
