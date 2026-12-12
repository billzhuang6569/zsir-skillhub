import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { affectedKeySkills, uniqueKeys, keysForTeam, keySkillRefs, keySourceLabels, keySyncLabel, ownerActions, keyError, keyErrorNeedsSync, keyNavigation, keyRelationsRevision, LEAVE_KEY_HINT, KEY_USAGE_SCOPE } from '../src/lib/unified-keys.ts'
import type { UnifiedKey, KeyResolution, UnifiedKeyContext } from '../src/lib/tauri.ts'
import type { LocalSkill, Team } from '../src/store/index.ts'
import { serverEntry, richText, buildNotificationEntries, markLocalNotificationsRead, readLocalNotificationReads, unreadNotificationCount, runFailureAction, runFailureActionLabel, runFailureEntry } from '../src/lib/notification-center.ts'

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    for (const extension of ['.ts', '.tsx']) {
      const url = new URL(specifier.replace(/\.js$/, extension), context.parentURL)
      if (existsSync(fileURLToPath(url))) return next(url.href, context)
    }
  }
  return next(specifier, context)
}, load(url, context, next) {
  if (url.endsWith('/FocusTrapDialog.tsx')) return { format: 'module', source: 'export default function Dialog({children}) { return children }', shortCircuit: true }
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  if (url.endsWith('.tsx')) return { format: 'module', source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText, shortCircuit: true }
  return next(url, context)
} })
const { useStore } = await import('../src/store/index.ts')
const { KeyValueDialog, KeySelectionDialog, KeyProvider, openKeySkill } = await import('../src/components/UnifiedKeys.tsx')
const { default: NotificationCenter } = await import('../src/components/NotificationCenter.tsx')
const { UnifiedKeysPage } = await import('../src/pages/KeysPage.tsx')
const { subscribeUnifiedKeys } = await import('../src/lib/use-unified-keys.ts')
const { syncUnifiedKeys } = await import('../src/lib/tauri.ts')
hooks.deregister()

const key = (keyId: string, patch: Partial<UnifiedKey> = {}): UnifiedKey => ({ keyId, envName: 'API_KEY', note: keyId, revision: 1, owner: { id: 'owner', displayName: '提供者' }, isOwner: true, sources: [{ kind: 'owner' }], grants: [], syncState: 'synced', valueReady: true, ...patch })
const skill = (id: string, patch: Partial<LocalSkill> = {}): LocalSkill => ({ id, name: id, displayName: id, labels: [], version: '1.0.0', latestVersion: '1.0.0', installCount: 0, sources: [], agents: {}, installed: true, isOwn: true, acquisitionSource: 'local', envDeps: [{ key: 'API_KEY', required: true, configured: false, sharePolicy: 'none', origin: 'declared' }], sharedTo: {}, versions: [], compatibleAgents: [], localPath: `/fake/${id}`, ...patch })
const team = (id: string): Team => ({ id, name: id, color: '', role: 'member', memberCount: 1, sharedCount: 1 })
const resolution = (keyId: string, selected = true): KeyResolution => ({ envName: 'API_KEY', required: true, state: 'configured', keyId, source: 'owner', selectedKeyId: selected ? keyId : undefined, reasonCode: 'KEY_CONFIGURED', nextAction: '', appLocation: { skillId: 'a', tab: 'keys', envName: 'API_KEY' } })
const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const context = (): UnifiedKeyContext => ({ space: { spaceId: 'official', generation: 1 }, accountUserId: 'owner', enabled: true, epoch: 1, local: false, instanceId: 'instance-uuid', serverLabel: '测试服务器', migrationError: null, keys: [key('K')], notices: [] })

test('direct sharing retains the provider person chip without a team name', () => {
  const shared = key('K', { isOwner: false, sources: [{ kind: 'user', sharedBy: { id: 'owner', displayName: '提供者' } }] })
  const markup = renderToStaticMarkup(createElement(KeyProvider, { item: shared }))
  assert.match(markup, /unified-key-provider/)
  assert.match(markup, /<span>提供者<\/span>/)
  assert.doesNotMatch(markup, /团队| · /)
})

test('structured key errors have actionable copy; only revision conflict requests a sync', () => {
  const cases = { KEY_DELETED: /has been deleted/, KEY_REVOKED: /no longer shared/, KEY_TEAM_MEMBERSHIP_REQUIRED: /no longer on this team/, KEY_RECIPIENT_UNAVAILABLE: /recipient is unavailable/, KEY_ACCESS_DENIED: /no longer have access/, KEY_SERVICE_UNAVAILABLE: /service is unavailable/, KEY_RUN_CONFLICT: /authorization context has changed/, KEY_REVISION_CONFLICT: /input is preserved/, KEY_OPERATION_CONFLICT: /already have been saved/ }
  for (const [code, expected] of Object.entries(cases)) {
    const error = `409 ${code}`
    assert.match(keyError(error), expected)
    assert.doesNotMatch(keyError(new Error(error)), /KEY_|409/)
    assert.equal(keyErrorNeedsSync(error), code === 'KEY_REVISION_CONFLICT')
  }
  assert.equal(keyErrorNeedsSync('409 KEY_UNKNOWN_CONFLICT'), false)
  assert.doesNotMatch(keyError('403 KEY_UNRECOGNIZED'), /KEY_|403/)
  for (const [error, expected] of [
    ['KEY_NETWORK_ERROR: 无法连接钥匙服务', '无法连接钥匙服务'],
    ['KEY_REVISION_ROLLBACK: 实例修订已回退，请确认重置本地 cloud 缓存', '实例修订已回退，请确认重置本地 cloud 缓存'],
    ['VAULT_UNREADABLE: 本机钥匙库无法读取', '本机钥匙库无法读取'],
    ['VAULT_KEY_MISSING: 原数据密钥不可用', '原数据密钥不可用'],
  ]) assert.equal(keyError(new Error(error)), expected)
})

test('deleted dialog targets remain visible and disabled; choice defaults to selection without consent', () => {
  const noop = (): void => {}
  const markup = renderToStaticMarkup(createElement(KeyValueDialog, { context: context(), current: key('K'), unavailable: true, onClose: noop, onDone: noop, onRefresh: noop }))
  assert.match(markup, /Update API_KEY value/)
  assert.match(markup, /This key has been deleted/)
  assert.match(markup, /form="unified-key-value"[^>]*disabled=""/)
  assert.match(markup, /maxLength="500"/)
  const choice = renderToStaticMarkup(createElement(KeySelectionDialog, { context: context(), skillId: 'A', row: resolution('K'), onClose: noop, onDone: noop }))
  assert.match(choice, /value="select" selected=""/)
  assert.doesNotMatch(choice, /value="always" selected=""/)
})

test('installed team copy wins over a newer remote row and opens its local keys sheet', () => {
  const installed = skill('local', { serverId: 'S', teamSharedFrom: 'T', sourceVersionId: 'old', teamVersionId: 'new' })
  const published = skill('S', { serverId: 'S', teamSharedFrom: 'T', teamVersionId: 'new', localPath: undefined, installed: false })
  const refs = keySkillRefs(key('K'), [installed], [team('T')], { T: [published] }, {})
  assert.equal(refs.length, 1)
  assert.equal(refs[0].localId, 'local')
  assert.equal(refs[0].versionId, 'old')
  assert.deepEqual(keyNavigation(refs[0], [installed], [team('T')]), { kind: 'local', skillId: 'local' })
  const previous = useStore.getState()
  try {
    useStore.setState({ skills: [installed], teamSkills: { T: [published] }, teams: [team('T')], view: 'keys' })
    openKeySkill(refs[0])
    assert.equal(useStore.getState().view, 'skills')
    assert.deepEqual(useStore.getState().sheet, { kind: 'skill', skillId: 'local', tab: 'environment', focus: 'env' })
    const remote = keySkillRefs(key('K'), [], [team('T')], { T: [published] }, {})[0]
    openKeySkill(remote)
    assert.equal(useStore.getState().view, 'team-skills')
    assert.equal(useStore.getState().pendingCommentNavigation?.teamVersionId, 'new')
    assert.equal(keyNavigation(remote, [], []).kind, 'error')
  } finally { useStore.setState(previous) }
})

test('acknowledgement does not mark a key notice read; local read persists per account and space', () => {
  const values = new Map<string,string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem:(key:string):string|null => values.get(key) ?? null, setItem:(key:string,value:string):void => { values.set(key,value) } } })
  try {
    const sources = { notifications: [{ id:'notice',type:'key_access_changed',payload:{keyId:'K',reason:'KEY_REVOKED'},read:true,createdAt:'2026-11-01T00:00:00Z' }], runFailures:[],consentRequests:[],skillName:(id:string):string => id, now:Date.parse('2026-11-02') }
    const entries = buildNotificationEntries({ ...sources, localRead:readLocalNotificationReads('official','owner') })
    assert.equal(unreadNotificationCount(entries),1)
    assert.equal(markLocalNotificationsRead('official','owner',entries),true)
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, localRead:readLocalNotificationReads('official','owner') })),0)
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, localRead:readLocalNotificationReads('official','other') })),1)
    assert.equal(unreadNotificationCount(buildNotificationEntries({ ...sources, localRead:readLocalNotificationReads('different','owner') })),1)
  } finally { if(previous) Object.defineProperty(globalThis,'localStorage',previous); else Reflect.deleteProperty(globalThis,'localStorage') }
})

test('online and syncing failures render accurate actions and retain the keys destination', () => {
  const now = Date.now()
  const records = (['needs_online','syncing'] as const).map(reasonCode => ({ version:1,skillId:reasonCode,at:now,outcome:'failed' as const,reasonCode,keys:['API_KEY'],exitCode:null,agent:null,message:null }))
  assert.deepEqual(records.map(runFailureActionLabel),['Sign in and retry','View key status'])
  assert.deepEqual(records.map(runFailureAction),['fill-keys','fill-keys'])
  const markup = renderToStaticMarkup(createElement(NotificationCenter, { entries:records.map(r=>runFailureEntry(r,r.skillId)),onClose:():void=>{} }))
  assert.match(markup,/Sign in and retry/)
  assert.match(markup,/View key status/)
  assert.doesNotMatch(markup,/Fill in/)
})

test('relation revision ignores metadata-object identity and changes for epoch, instance or key ids', () => {
  const initial = context()
  assert.equal(keyRelationsRevision(initial),keyRelationsRevision(structuredClone(initial)))
  assert.notEqual(keyRelationsRevision(initial),keyRelationsRevision({...initial,epoch:2}))
  assert.notEqual(keyRelationsRevision(initial),keyRelationsRevision({...initial,instanceId:'other'}))
  assert.notEqual(keyRelationsRevision(initial),keyRelationsRevision({...initial,keys:[key('other')]}))
})

test('one subscription coalesces focus reads, retains context on error and discards old-identity replies', async (): Promise<void> => {
  const previous = useStore.getState()
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis,'window')
  let calls = 0
  let resolve: (value:UnifiedKeyContext)=>void = ():void => {}
  let reject: (error:Error)=>void = ():void => {}
  const windowMock = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: { invoke: (command:string):Promise<UnifiedKeyContext> => { assert.equal(command,'unified_key_ui_context'); calls++; return new Promise((res,rej)=>{ resolve=res; reject=rej }) } } })
  Object.defineProperty(globalThis,'window',{configurable:true,value:windowMock})
  const flush = async ():Promise<void> => { await new Promise<void>(done=>setImmediate(done)) }
  let stop = ():void => {}
  try {
    useStore.setState({activeSpace:context().space,spacePending:false,currentUser:null,authStatus:'guest'})
    stop = subscribeUnifiedKeys()
    windowMock.dispatchEvent(new Event('focus')); windowMock.dispatchEvent(new Event('focus'))
    assert.equal(calls,1)
    resolve(context()); await flush()
    const cached = useStore.getState().unifiedKeys.context
    assert.ok(cached)
    windowMock.dispatchEvent(new Event('focus'))
    reject(new Error('503 KEY_SERVICE_UNAVAILABLE')); await flush()
    assert.equal(useStore.getState().unifiedKeys.context,cached)
    assert.match(useStore.getState().unifiedKeys.error ?? '',/service is unavailable/)
    windowMock.dispatchEvent(new Event('focus'))
    const changed = {...context(),epoch:2}
    resolve(changed); await flush()
    assert.equal(calls,3)
    assert.equal(useStore.getState().unifiedKeys.context?.epoch,2)
    windowMock.dispatchEvent(new Event('focus'))
    useStore.setState({activeSpace:{spaceId:'official',generation:2}})
    resolve({...context(),epoch:99}); await flush()
    assert.equal(useStore.getState().unifiedKeys.context?.epoch,2)
  } finally { stop(); useStore.setState(previous); if(previousWindow) Object.defineProperty(globalThis,'window',previousWindow); else Reflect.deleteProperty(globalThis,'window') }
})

test('cloud sync failure survives successful metadata reads, preserves cache and clears on retry only for the same identity', async () => {
  const previous = useStore.getState(), previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let fail = true
  const windowMock = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: { invoke: async (command: string) => {
    if (command === 'unified_key_ui_context') return context()
    assert.equal(command, 'sync_unified_keys')
    if (fail) throw new Error('503 KEY_SERVICE_UNAVAILABLE')
    return context().keys
  } } })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: windowMock })
  let stop = (): void => {}
  const tick = async (): Promise<void> => { await new Promise<void>(done => setImmediate(done)) }
  try {
    useStore.setState({ activeSpace: context().space, spacePending: false, currentUser: { id: 'owner', displayName: 'Owner', email: 'owner@example.invalid' }, authStatus: 'authenticated' })
    stop = subscribeUnifiedKeys(); await tick()
    await assert.rejects(syncUnifiedKeys(context().space, 'owner'))
    await tick()
    assert.equal(useStore.getState().unifiedKeys.context?.keys.length, 1)
    assert.equal(useStore.getState().unifiedKeys.error, null)
    assert.match(useStore.getState().unifiedKeys.syncError ?? '', /service is unavailable/)
    assert.equal(useStore.getState().unifiedKeys.syncing, false)
    fail = false
    await syncUnifiedKeys(context().space, 'owner'); await tick()
    assert.equal(useStore.getState().unifiedKeys.syncError, null)
    assert.ok(useStore.getState().unifiedKeys.lastSyncedAt)
    useStore.setState({ activeSpace: { ...context().space, generation: 2 } })
    fail = true
    await assert.rejects(syncUnifiedKeys(context().space, 'owner')); await tick()
    assert.equal(useStore.getState().unifiedKeys.syncError, null)
  } finally {
    stop(); useStore.setState(previous)
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('recovery warnings survive the unified empty page and unavailable capability does not invite creation', () => {
  const value = {...context(),keys:[],migrationError:'游客旧钥匙尚未恢复：旧文件损坏'}
    const markup = renderToStaticMarkup(createElement(UnifiedKeysPage,{ context:value,contextError:'暂未刷新',refresh:():void=>{} }))
    assert.match(markup,/游客旧钥匙尚未恢复/)
    assert.match(markup,/暂未刷新/)
    assert.match(markup,/Sign in or upgrade the server to manage account keys/)
    assert.doesNotMatch(markup,/添加第一把/)
})

test('same-name keys stay independent; multiple paths and team groups never copy an asset', () => {
  const a = key('A', { sources: [{ kind: 'user', sharedBy: { id: 'owner', displayName: '提供者' } }, { kind: 'team', teamId: 'T', teamName: 'T', sharedBy: { id: 'owner', displayName: '提供者' } }, { kind: 'team', teamId: 'U', teamName: 'U', sharedBy: { id: 'owner', displayName: '提供者' } }] })
  const all = uniqueKeys([a, key('B'), a])
  assert.deepEqual(all.map(k => k.keyId), ['A', 'B'])
  assert.equal(keysForTeam(all, 'T')[0], a)
  assert.equal(keysForTeam(all, 'U')[0], a)
  assert.equal(keysForTeam(all, 'absent').length, 0)
})

test('adding/selecting B does not change A; a first automatic match is only usable, not already selected', () => {
  const a = skill('A'); const b = skill('B')
  const selected = { A: [resolution('key-A')], B: [resolution('key-B')] }
  assert.deepEqual(keySkillRefs(key('key-A'), [a, b], [], {}, selected).map(r => [r.name, r.selected]), [['A', true], ['B', false]])
  assert.deepEqual(keySkillRefs(key('key-B'), [a, b], [], {}, selected).map(r => [r.name, r.selected]), [['A', false], ['B', true]])
  assert.equal(keySkillRefs(key('key-A'), [a], [], {}, { A: [resolution('key-A', false)] })[0].selected, false)
})

test('tags retain stable identity, exact declaration, team and version; never match by name', () => {
  const sameName = skill('uuid-one', { displayName: 'same', serverId: 'S', teamSharedFrom: 'T', teamVersionId: 'version-T' })
  const another = skill('uuid-two', { displayName: 'same', serverId: 'S', teamSharedFrom: 'U', teamVersionId: 'version-U' })
  const refs = keySkillRefs(key('K'), [], [team('T'), team('U')], { T: [sameName], U: [another] }, {})
  assert.equal(refs.length, 2)
  assert.deepEqual(refs.map(r => [r.localId, r.serverId, r.teamId, r.versionId]), [['uuid-one', 'S', 'T', 'version-T'], ['uuid-two', 'S', 'U', 'version-U']])
  assert.equal(keySkillRefs(key('K', { envName: 'api_key' }), [sameName], [], {}, {}).length, 0)
  assert.equal(keySkillRefs(key('K'), [skill('pending', { envDeps: [{ ...sameName.envDeps[0], pending: true }] })], [], {}, {}).length, 0)
})

test('fresh resolver state replaces old selection markers after remote change without requiring a run', () => {
  const a = skill('A')
  assert.equal(keySkillRefs(key('K'), [a], [], {}, { A: [resolution('K')] })[0].selected, true)
  const invalid: KeyResolution = { ...resolution('K'), state: 'selection_invalid', previousKeyId: 'K', reason: '已失权' }
  assert.equal(keySkillRefs(key('different'), [a], [], {}, { A: [invalid] })[0].selected, false)
  assert.equal(keySkillRefs(key('K'), [a], [], {}, { A: [resolution('different')] })[0].selected, false)
})

test('recipient sees own paths and no owner actions; owner groups use grants', () => {
  const owner = key('K', { grants: [{ id: 'grant', user: null, team: { id: 'T', name: '团队' } }] })
  assert.equal(keysForTeam([owner], 'T').length, 1)
  assert.deepEqual(ownerActions(owner), ['update', 'share', 'usage', 'delete'])
  const recipient = key('K', { isOwner: false, sources: [{ kind: 'user', sharedBy: owner.owner }] })
  assert.deepEqual(ownerActions(recipient), [])
  assert.deepEqual(keySourceLabels(recipient), ['Shared directly by 提供者'])
  assert.equal(keysForTeam([recipient], 'T').length, 0)
})

test('editable published library selection uses native null version and lost-key navigation keeps the actual scope', () => {
  const working = skill('local', { libraryEntryId: 'entry', formalVersionId: 'old-published', teamSharedFrom: 'stale-team' })
  const row: KeyResolution = { ...resolution('K'), appLocation: { skillId: 'local', tab: 'keys', envName: 'API_KEY', teamId: null, versionId: null } }
  const refs = keySkillRefs(key('K'), [working], [], {}, { local: [row] })
  assert.equal(refs[0].selected, true)
  assert.equal(refs[0].versionId, undefined)
  assert.equal(refs[0].teamId, undefined)
  const invalid: KeyResolution = { ...row, state: 'selection_invalid', previousKeyId: 'K', reason: 'lost' }
  const lost = affectedKeySkills('K', [working, working], { local: [invalid] })
  assert.equal(lost.length, 1)
  assert.equal(lost[0].libraryEntryId, 'entry')
  assert.equal(lost[0].versionId, undefined)
  assert.equal(lost[0].teamId, undefined)
})

test('sync and conflict wording never claims pending values synced or a supplier execution succeeded', () => {
  assert.equal(keySyncLabel(key('K', { syncState: 'pending_upload' }), 'instance'), 'Local only · Pending sync')
  assert.equal(keySyncLabel(key('K', { syncState: 'server_upgrade_required' }), 'instance'), 'Local only · Server upgrade required')
  assert.equal(keySyncLabel(key('K', { syncState: 'local_only' }), 'instance'), 'Local only')
  assert.equal(keySyncLabel(key('K', { valueReady: false }), 'instance'), 'Syncing · instance')
  assert.match(keyError('409 KEY_REVISION_CONFLICT'), /input is preserved/)
  assert.match(KEY_USAGE_SCOPE, /not successful execution by the program or provider/)
})

test('leave confirmation fetches the owner impact list and blocks confirmation on incomplete/error responses', () => {
  const source = read('components/TeamDetailSheet.tsx')
  assert.match(source, /unifiedKeyLeaveImpact\(space, teamId\)/)
  assert.match(source, /confirmDisabled=\{keyCapability && \(leaveKeys === null \|\| Boolean\(leaveError\)\)\}/)
  assert.match(source, /leaveKeys\.map\(k =>/)
  assert.match(source, /await syncUnifiedKeys\(space, currentUser\.id\)/)
  assert.match(LEAVE_KEY_HINT, /ask a remaining member to create and share a replacement first/)
})

test('dialogs use one submit path and stable creation operation; metadata preview never fetches values', () => {
  const source = read('components/UnifiedKeys.tsx')
  assert.match(source, /FocusTrapDialog/)
  assert.match(source, /escapeDisabled=\{busy\}/)
  assert.match(source, /form="unified-key-value"/)
  assert.match(source, /else if \(!key\).*createUnifiedKey/)
  assert.match(source, /if \(key && skillId\) await selectSkillKey/)
  assert.match(source, /const \[id, setId\] = useState\(initialKeyId\)/)
  assert.doesNotMatch(source, /\/api\/keys\/values|authorize-run/)
  assert.match(read('pages/TeamSharedPage.tsx'), /pendingCommentNavigation\.tab \?\? 'profile'/)
})

test('team loss, deletion and owner departure notices preserve their different consequences', () => {
  const entry = (reason: string) => serverEntry({ id: 'notice', type: 'key_access_changed', payload: { envName: 'API_KEY', note: 'company', reason }, createdAt: '2026-11-01T00:00:00Z', read: true })
  assert.match(richText(entry('TEAM_MEMBER_LEFT').title), /no longer shared with the team/)
  assert.match(richText(entry('KEY_DELETED').title), /was deleted/)
  assert.match(richText(entry('OWNER_TEAM_SHARE_REMOVED').description), /You still own the key/)
  assert.match(read('components/NotificationCenter.tsx'), /entry\.type === 'key_access_changed' \|\| entry\.unread/)
})

test('notification focus reveals an existing key before using DOM presence, and preview pages never bind', () => {
  const page = read('pages/KeysPage.tsx')
  assert.match(page, /intent\.key && all\.some\(k => k\.keyId === intent\.key\)/)
  assert.match(page, /setSearch\(''\); setSource\('all'\); setFocusKeyId/)
  assert.match(page, /affectedKeySkills\(unavailableKey/)
  assert.match(page, /state\.serverInfo && !capable/)
  assert.doesNotMatch(page, /listTeamKeys|legacyTeams|By Team/)
  assert.match(read('components/KeyInstallGuide.tsx'), /envDeps: skill\.envDeps\.slice\(page \* 2, page \* 2 \+ 2\)/)
  assert.match(read('pages/TeamSharedPage.tsx'), /pendingCommentNavigation\.tab === 'environment'/)
})
