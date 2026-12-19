import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from './helpers/english-ui-source.ts'
import { createRequire } from 'node:module'
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import ts from 'typescript'
import { canConnectKey, canEditKey, graphConnectionKeyId, graphKeys, graphHasMissing, maskedValueLabel } from '../src/lib/key-graph.ts'
import * as graphHelpers from '../src/lib/key-graph.ts'
import * as holdTiming from '../src/lib/category-order.ts'
import { canReadKeyRelations, declaredGraphVariables, emptyKeyRelationError, eligibleKeyTarget, graphConnections, groupKeyValues, keySkillSlotHeight, keySkillLayout, graphSkillRef, missingKeyTargets, graphPurpose, canManageKeyPurpose } from '../src/lib/key-graph.ts'
import { matchesKeyFilter } from '../src/lib/unified-keys.ts'
import * as keyHelpers from '../src/lib/unified-keys.ts'
import type { UnifiedKey, KeyResolution, UnifiedKeyContext } from '../src/lib/tauri.ts'
import type { LocalSkill } from '../src/store/index.ts'

const key = (id: string, envName = 'API_KEY', isOwner = true): UnifiedKey => ({ keyId: id, envName, isOwner, note: id, revision: 1, owner: { id: 'owner', displayName: '提供者' }, sources: [{ kind: 'owner' }], grants: [], syncState: 'synced', valueReady: true, tags: ['新值'] })
const row = (envName: string, keyId: string): KeyResolution => ({ envName, state: 'configured', keyId, selectedKeyId: keyId, source: 'owner', required: true, reasonCode: '', nextAction: '', appLocation: { skillId: 'skill', tab: 'keys', envName } })
const context = (): UnifiedKeyContext => ({ space: { spaceId: 'local', generation: 1 }, accountUserId: 'owner', enabled: true, epoch: 1, local: true, instanceId: null, migrationError: null, keys: [key('a'), key('b'), key('c', 'OTHER_KEY')], notices: [] })
const props = () => ({ context: context(), skill: { id: 'skill', name: 'skill', localPath: '/fake', envDeps: [{ key: 'API_KEY' }, { key: 'OTHER_KEY' }] } as LocalSkill, rows: [row('API_KEY', 'a')], declarationStale: false, snapshot: { entries: [{ key: 'API_KEY', required: true, description: '生成视频' }, { key: 'OTHER_KEY', required: false }], contentSha256: 'hash' }, canManage: true, loading: false, reload: async () => true, replaceSkill: () => undefined, error: null })
test('filters distinguish all, owner, shared, team and local; labels are searchable', () => {
  const mine = key('mine'), shared = { ...key('team', 'API_KEY', false), sources: [{ kind: 'team' as const, teamId: 'T', teamName: '设计组', sharedBy: mine.owner }] }, local = { ...mine, syncState: 'pending_upload' as const }
  for (const [item, filter, expected] of [[mine, 'all', true], [mine, 'owner', true], [mine, 'shared', false], [shared, 'shared', true], [shared, 'team', true], [mine, 'team', false], [local, 'local', true], [mine, 'local', false]] as const) assert.equal(matchesKeyFilter(item, '', filter), expected)
  assert.equal(matchesKeyFilter(mine, '新值', 'all'), true)
})
test('connections require an existing key and exact declared variable; legacy values are never editable', () => {
  assert.equal(canConnectKey('a', 'API_KEY', [key('a')], ['API_KEY']), true)
  for (const [source, target] of [['a', 'OTHER_KEY'], ['a', 'api_key'], ['a', 'skill'], ['draft:API_KEY', 'API_KEY'], [null, 'API_KEY'], ['a', null]]) assert.equal(canConnectKey(source, target, [key('a')], ['API_KEY']), false)
  assert.equal(canConnectKey('a', 'API_KEY', [key('a')], []), false)
  assert.equal(canEditKey(key('a')), true)
  assert.equal(canEditKey(key('a', 'API_KEY', false)), false)
  assert.equal(canEditKey(key('legacy-team:old')), false)
  assert.equal(canEditKey(undefined), false)
})
test('mask fallback never derives a preview in JavaScript', () => {
  for (const maskedValue of [undefined, null, '']) assert.equal(maskedValueLabel({ maskedValue }), '••••••••••••••••')
  assert.equal(maskedValueLabel({ maskedValue: 'fake••••••••tail' }), 'fake••••••••tail')
})
test('missing and consent helpers retain legacy candidates and deduplicate keys', () => {
  const legacy = { keyId: 'legacy-team:old', envName: 'API_KEY', revision: 1, valueReady: true, teamId: 'T', teamName: '原团队', providerName: '张三' }
  const permission = { ...row('API_KEY', legacy.keyId), state: 'needs_consent', availableCandidates: [legacy] } as KeyResolution
  const keys = graphKeys([key('a')], [permission])
  assert.equal(keys.length, 2)
  assert.equal(keys[1].isOwner, false)
  assert.equal(keys[1].owner.displayName, '张三')
  assert.equal(graphKeys(keys, [permission]).length, 2)
  assert.equal(graphConnectionKeyId(permission), legacy.keyId)
  assert.equal(graphHasMissing(['API_KEY'], [permission], keys), false)
  assert.equal(graphHasMissing(['API_KEY'], [permission], []), true)
  assert.equal(graphHasMissing(['API_KEY', 'OTHER_KEY'], [row('API_KEY', 'a')]), true)
  assert.equal(graphConnectionKeyId(undefined), undefined)
})
test('page groups the union of keys and declarations; filters hide rows without inventing missing values', () => {
  const keys = [key('a'), key('b'), key('c', 'OTHER_KEY', false)]
  assert.deepEqual(groupKeyValues(keys, ['API_KEY', 'MISSING']).map(group => [group.envName, group.values.length]), [['API_KEY', 2], ['OTHER_KEY', 1], ['MISSING', 0]])
  assert.deepEqual(groupKeyValues(keys, ['MISSING'], 'b').map(group => group.values.map(key => key.keyId)), [['b']])
  assert.deepEqual(groupKeyValues(keys, ['MISSING'], '', 'shared').map(group => group.envName), ['OTHER_KEY'])
  assert.deepEqual(groupKeyValues(keys, ['MISSING'], 'missing').map(group => group.envName), ['MISSING'])
})
test('page targets require exact declared variables and a ready local Skill; slots spread or retain a 12px gap', () => {
  const target = { skill: props().skill, envNames: ['API_KEY'], rows: [row('API_KEY', 'a')] }
  assert.equal(eligibleKeyTarget('b', target, context().keys), true)
  for (const changed of [{ envNames: ['api_key'] }, { loading: true }, { error: '读取失败' }, { skill: { ...target.skill, localPath: undefined } }, { rows: [{ ...row('API_KEY', 'a'), state: 'syncing' } as KeyResolution] }]) assert.equal(eligibleKeyTarget('a', { ...target, ...changed }, context().keys), false)
  assert.equal(eligibleKeyTarget('unknown', target, context().keys), false)
  assert.equal(keySkillSlotHeight([60, 60], 400), 200)
  assert.equal(keySkillSlotHeight([60, 72, 60], 200), 84)
  assert.equal(keySkillSlotHeight([], 400), 0)
})
test('an editable undeclared Skill accepts a value by declaring it; authors and unready Skills do not', () => {
  const own = { ...props().skill, isOwn: true }
  const undeclared = { skill: own, envNames: [] as string[], rows: [] as KeyResolution[] }
  assert.equal(graphHelpers.declarableKeyTarget('c', undeclared, context().keys), true)
  assert.equal(graphHelpers.acceptsKeyTarget('c', undeclared, context().keys), true)
  assert.equal(graphHelpers.declarableKeyTarget('a', { ...undeclared, envNames: ['API_KEY'] }, context().keys), false)
  for (const changed of [{ skill: { ...own, isOwn: false, acquisitionSource: 'team' } }, { skill: { ...own, localPath: undefined } }, { skill: { ...own, isSystem: true } }, { loading: true }, { error: '读取失败' }]) assert.equal(graphHelpers.declarableKeyTarget('c', { ...undeclared, ...changed } as typeof undeclared, context().keys), false)
  assert.equal(graphHelpers.declarableKeyTarget('unknown', undeclared, context().keys), false)
  assert.equal(graphHelpers.declarableKeyTarget('legacy-team:old', undeclared, [key('legacy-team:old', 'OTHER_KEY', false)]), false)
})
test('keys page search narrows only Skills by name or friendly name', () => {
  const skill = (id: string, name: string, displayName = ''): LocalSkill => ({ ...props().skill, id, name, displayName })
  const targets = [{ skill: skill('bill', 'bill-api-toolbox', 'Bill媒体工具箱'), envNames: ['BILL_API_KEY'], rows: [] }, { skill: skill('doubao', '豆包编导'), envNames: ['DOUBAO_KEY'], rows: [] }, { skill: skill('empty', '客户证言导演'), envNames: [], rows: [] }]
  const ids = (search: string): string[] => graphHelpers.searchKeyTargets(targets, search).map(target => target.skill.id)
  assert.deepEqual(ids(''), ['bill', 'doubao', 'empty'])
  assert.deepEqual(ids(' BILL '), ['bill'])
  assert.deepEqual(ids('媒体'), ['bill'])
  assert.deepEqual(ids('客户'), ['empty'])
  // Variable names are not searched any more.
  assert.deepEqual(ids('doubao_key'), [])
})
test('removals hide a connection at once and drop once the declaration no longer has it', () => {
  const loaded = [{ skill: { ...props().skill, id: 'own' }, envNames: ['API_KEY', 'OTHER_KEY'], rows: [row('API_KEY', 'a'), row('OTHER_KEY', 'c')] }]
  const removal = { targetId: 'own', envName: 'API_KEY' }
  const hidden = graphHelpers.withRemovals(loaded, [removal])[0]
  assert.deepEqual([hidden.envNames, hidden.rows.map(item => item.envName)], [['OTHER_KEY'], ['OTHER_KEY']])
  assert.deepEqual(graphHelpers.pendingRemovals([removal], loaded), [removal])
  assert.deepEqual(graphHelpers.pendingRemovals([removal], [{ ...loaded[0], envNames: ['OTHER_KEY'] }]), [])
})
test('placements draw a connection at once and drop once the loaded relation matches', () => {
  const own = { ...props().skill, id: 'fresh' }
  const loaded = [{ skill: own, envNames: [] as string[], rows: [] as KeyResolution[] }]
  const placed = graphHelpers.withPlacements(loaded, [{ targetId: 'fresh', envName: 'API_KEY', keyId: 'a' }])
  assert.deepEqual(placed[0].envNames, ['API_KEY'])
  assert.equal(graphConnectionKeyId(placed[0].rows[0]), 'a')
  assert.deepEqual(graphConnections(placed, context().keys).map(line => [line.targetId, line.keyId]), [['fresh', 'a']])
  assert.equal(graphHelpers.withPlacements(loaded, [])[0], loaded[0])
  const placement = { targetId: 'fresh', envName: 'API_KEY', keyId: 'a' }
  assert.deepEqual(graphHelpers.pendingPlacements([placement], loaded), [placement])
  assert.deepEqual(graphHelpers.pendingPlacements([placement], [{ ...loaded[0], envNames: ['API_KEY'], rows: [row('API_KEY', 'a')] }]), [])
  assert.deepEqual(graphHelpers.pendingPlacements([placement], [{ ...loaded[0], envNames: ['API_KEY'], rows: [row('API_KEY', 'b')] }]), [placement])
})
test('page connections cover every Skill declaration and distinguish consent, missing and unavailable selections', () => {
  const target = { skill: props().skill, envNames: ['API_KEY', 'OTHER_KEY', 'MISSING'], rows: [{ ...row('API_KEY', 'a'), state: 'needs_consent' } as KeyResolution, row('OTHER_KEY', 'gone')] }
  const lines = graphConnections([target, { ...target, skill: { ...target.skill, id: 'second' }, envNames: ['API_KEY'], rows: [row('API_KEY', 'a')] }], context().keys)
  assert.deepEqual(lines.map(line => [line.targetId, line.envName, line.keyId, line.state]), [['skill', 'API_KEY', 'a', 'consent'], ['skill', 'OTHER_KEY', undefined, 'warning'], ['skill', 'MISSING', undefined, 'warning'], ['second', 'API_KEY', 'a', 'flow']])
  assert.equal(graphConnections([{ ...target, error: '读取失败' }], context().keys).length, 0)
})
test('highlight layout centres only matching Skills and retains the minimum gap on overflow', () => {
  assert.deepEqual(keySkillLayout([{ id: 'a', height: 60, visible: true }, { id: 'b', height: 40, visible: false }, { id: 'c', height: 80, visible: true }], 300), { height: 300, positions: { a: 45, c: 185 } })
  assert.deepEqual(keySkillLayout(['a', 'b', 'c'].map(id => ({ id, height: 80, visible: true })), 200), { height: 276, positions: { a: 6, b: 98, c: 190 } })
  assert.deepEqual(keySkillLayout([{ id: 'a', height: 60, visible: false }], 300), { height: 300, positions: {} })
})
test('relation preflight excludes system, remote and other-account Skills and only known empty-relation errors', () => {
  const skill = props().skill
  assert.equal(canReadKeyRelations(skill, 'owner'), true)
  assert.equal(canReadKeyRelations({ ...skill, isSystem: true, sourceVersionId: 'runtime-version' }, 'owner'), true)
  for (const changed of [{ isSystem: true }, { localPath: undefined }, { libraryAccountId: 'other' }]) assert.equal(canReadKeyRelations({ ...skill, ...changed }, 'owner'), false)
  assert.deepEqual(declaredGraphVariables({ ...skill, envDeps: [{ key: 'A', origin: 'declared' }, { key: 'B', origin: 'detected' }, { key: 'C', pending: true }] as LocalSkill['envDeps'] }), ['A'])
  for (const message of ['ENV_DECLARATION_INVALID: invalid declaration', 'ENV_UNDECLARED', '此 Skill 属于其他空间或账号，请创建本机副本后再操作']) assert.equal(emptyKeyRelationError(new Error(message)), true)
  for (const message of ['KEY_SKILL_SYNC_REQUIRED', 'SOURCE_AMBIGUOUS', 'SOURCE_BASELINE_UNVERIFIED', '读取失败']) assert.equal(emptyKeyRelationError(message), false)
})
test('batch missing targets exclude configured/consent, syncing, failed and unavailable Skills', () => {
  const base = { skill: props().skill, envNames: ['API_KEY'], rows: [] as KeyResolution[] }
  const targets = [base, { ...base, rows: [row('API_KEY', 'a')] }, { ...base, rows: [{ ...row('API_KEY', 'b'), state: 'needs_consent' } as KeyResolution] }, { ...base, rows: [{ ...row('API_KEY', 'a'), state: 'syncing' } as KeyResolution] }, { ...base, error: 'failed' }, { ...base, loading: true }, { ...base, envNames: ['OTHER_KEY'] }, { ...base, skill: { ...base.skill, localPath: undefined } }]
  assert.deepEqual(missingKeyTargets('API_KEY', targets, context().keys), [base])
})
test('purpose summary picks the first non-empty declaration and exposes conflicting descriptions', () => {
  const targets = pageProps().targets
  targets[0].skill = { ...targets[0].skill, isOwn: true, envDeps: [{ key: 'API_KEY', description: '  ' }] as LocalSkill['envDeps'] }
  targets[1].skill = { ...targets[1].skill, envDeps: [{ key: 'API_KEY', description: 'first purpose' }] as LocalSkill['envDeps'] }
  targets[2] = { ...targets[2], envNames: ['API_KEY'], skill: { ...targets[2].skill, envDeps: [{ key: 'API_KEY', description: 'other purpose' }] as LocalSkill['envDeps'] } }
  const summary = graphPurpose('API_KEY', targets)
  assert.equal(summary.text, 'first purpose')
  assert.match(summary.others, /other: other purpose/)
  assert.match(summary.others, /skill: Not provided/)
  assert.equal(canManageKeyPurpose(targets[0].skill), true)
  assert.equal(canManageKeyPurpose({ ...targets[0].skill, isOwn: false, acquisitionSource: 'local' }), true)
  assert.equal(canManageKeyPurpose({ ...targets[0].skill, isSystem: true }), false)
  assert.deepEqual(graphPurpose('NO_DECLARATION', targets).declaring, [])
})

type Element = ReactElement<Record<string, unknown>>
type Component = (props: Record<string, unknown>) => ReactNode
function elements(node: ReactNode): Element[] { return Children.toArray(node).flatMap(child => {
  if (!isValidElement<Record<string, unknown>>(child)) return []
  if (child.type === Symbol.for('react.fragment')) return elements(child.props.children as ReactNode)
  const stateless = typeof child.type === 'function' && ['KeyVariableCard', 'KeyHandleHint', 'KeySkillCard'].includes(child.type.name)
  return [child, ...elements(stateless ? (child.type as Component)(child.props) : child.props.children as ReactNode)]
}) }
function invoke(element: Element, prop: string, ...args: unknown[]): unknown { return (element.props[prop] as (...args: unknown[]) => unknown)(...args) }
function named(tree: Element[], name: string): Element { return tree.find(node => typeof node.type === 'function' && node.type.name === name)! }
function refOf(element: Element): { current: unknown } { return (element as unknown as { ref: { current: unknown } }).ref }
const tick = async (): Promise<void> => { await new Promise(resolve => setImmediate(resolve)) }
const enter = { key: 'Enter', preventDefault: () => undefined, stopPropagation: () => undefined }
function harness() {
  const states: unknown[] = [], effects = new Map<number, { deps?: unknown[]; cleanup?: () => void }>()
  const pending: Array<() => void> = [], calls: Array<{ method: string; args: unknown[] }> = []
  const listeners = new Map<string, Set<(event: unknown) => void>>(), frames = new Map<number, () => void>()
  const timers = new Map<number, { at: number; run: () => void }>()
  let timerId = 0, time = 0
  let cursor = 0, frameId = 0, rejectUpdate = false, needsConsent = false, switchOnDeclare = false, rejectDeclare = false, reduced = false
  let focused = true
  let createError = false, tagsError = false, syncError = false
  let createFailure = 'fake create failure'
  let suggestions: unknown[] = []
  let declarationGate: Promise<void> | null = null, declarationError = false
  let declarationReply: unknown = { entries: [], contentSha256: 'hash', state: 'declared_empty' }
  const declarationReads: Array<Promise<unknown>> = []
  const declarationsById = new Map<string, unknown>(), failedDeclarations = new Set<string>()
  let updateGate: Promise<void> | null = null
  const failedSelections = new Set<string>()
  let policyError = false
  let policyRows = [row('API_KEY', 'a')]
  let hit: unknown = null
  const require = createRequire(import.meta.url)
  const store = { currentUser: { id: 'owner' }, teams: [], teamSkills: {}, activeSpace: undefined as UnifiedKeyContext['space'] | undefined, unifiedKeys: { context: undefined as UnifiedKeyContext | undefined }, skills: [] as LocalSkill[], setSkills: (skills: LocalSkill[]): void => { store.skills = skills }, replaceSkill: (id: string, skill: LocalSkill): void => { calls.push({ method: 'replaceSkill', args: [id, skill] }); store.skills = store.skills.map(item => item.id === id ? skill : item) }, openSkillSheet: (...args: unknown[]): void => { calls.push({ method: 'openSkillSheet', args }) } }
  const dom = {
    body: {},
    hasFocus: () => focused,
    contains: (node: unknown) => node instanceof FakeNode,
    activeElement: null as unknown,
    addEventListener: (name: string, cb: (event: unknown) => void): void => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(cb) },
    removeEventListener: (name: string, cb: (event: unknown) => void): void => { listeners.get(name)?.delete(cb) },
    elementFromPoint: () => hit,
  }
  class FakeNode {}
  let observed = 0, disconnected = 0
  class Observer { observe(): void { observed++ } disconnect(): void { disconnected++ } }
  const mocks: Record<string, unknown> = {
    '../lib/shared-reads.js': {
      readTeamSkills: async () => [],
      readEnvDeclaration: (...args: unknown[]) => (mocks['../lib/tauri.js'] as Record<string, Function>).readSkillEnvDeclaration(...args),
      readEnvPolicy: (...args: unknown[]) => (mocks['../lib/tauri.js'] as Record<string, Function>).getSkillEnvSourcePolicy(...args),
    },
    'react-dom': { createPortal: (children: unknown, container: unknown): unknown => { assert.equal(container, dom.body); return children } },
    react: { Children, isValidElement,
      useCallback: (fn: unknown, deps: unknown[]) => { const i = cursor++; const previous = states[i] as { deps: unknown[]; value: unknown } | undefined; if (!previous || deps.some((value, index) => !Object.is(value, previous.deps[index]))) states[i] = { deps, value: fn }; return (states[i] as { value: unknown }).value },
      useState: (initial: unknown) => { const i = cursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], (value: unknown) => { states[i] = typeof value === 'function' ? value(states[i]) : value }] },
      useRef: (initial: unknown) => { const i = cursor++; return states[i] ??= { current: initial } },
      useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
        const i = cursor++, previous = effects.get(i)
        if (!previous || !deps || !previous.deps || deps.some((value, index) => !Object.is(value, previous.deps![index]))) pending.push(() => { previous?.cleanup?.(); effects.set(i, { deps, cleanup: effect() || undefined }) })
      }, useMemo: (fn: () => unknown, deps: unknown[]) => { const i = cursor++; const previous = states[i] as { deps: unknown[]; value: unknown } | undefined; if (!previous || deps.some((value, index) => !Object.is(value, previous.deps[index]))) states[i] = { deps, value: fn() }; return (states[i] as { value: unknown }).value },
    },
    '../lib/key-graph.js': graphHelpers,
    '../lib/category-order.js': holdTiming,
    '../lib/unified-keys.js': { ...keyHelpers, keyError: (e: unknown) => String(e), RESOLUTION_LABELS: { missing: '未配置', configured: '已配置', needs_consent: '待允许' } },
    '../lib/env-readiness.js': { notifyEnvReadinessChanged: () => undefined, envReadinessSignature: () => '' },
    '../store/index.js': { useStore: Object.assign((selector?: (state: typeof store) => unknown) => selector ? selector(store) : store, { getState: () => store }) },
    'zustand/react/shallow': { useShallow: (selector: unknown) => selector },
    './Icon.js': { Icon: 'icon' }, './SkillAvatarIcon.js': { SkillAvatarIcon: 'skill-avatar' },
    './AnchoredPopover.js': { default: 'anchored-popover' }, './TeamSwitcher.js': { TeamAvatar: 'team-avatar' },
    './FocusTrapDialog.js': { default: ({ children, ...rest }: { children?: unknown }) => ({ type: 'focus-trap-dialog', props: { ...rest, children } }) },
    './Toast.js': { toast: (...args: unknown[]): void => { calls.push({ method: 'toast', args }) } },
    './UnifiedKeys.js': { KeyProvider: 'key-provider', KeyDialog: 'key-dialog', KeySelectionDialog: 'key-selection-dialog', KeyTagsDialog: 'key-tags-dialog', KeyShareDialog: 'key-share-dialog', KeyDeleteDialog: 'key-delete-dialog', KeyValueDialog: 'key-value-dialog', openKeySkill: (ref: unknown): void => { calls.push({ method: 'openKeySkill', args: [ref] }) } },
    '../lib/tauri.js': Object.fromEntries(['createUnifiedKey', 'createUnifiedKeyFromExisting', 'updateUnifiedKey', 'selectSkillKey', 'syncUnifiedKeys', 'setUnifiedKeyTags', 'readSkillEnvDeclaration', 'getSkillEnvSourcePolicy', 'detectEnvVarSuggestions', 'declareSkillEnv', 'shareUnifiedKey', 'unshareUnifiedKey'].map(method => [method, async (...args: unknown[]): Promise<unknown> => {
      calls.push({ method, args })
      if (method === 'shareUnifiedKey') return { id: 'new-grant' }
      if (method === 'getSkillEnvSourcePolicy') { if (policyError) throw new Error('fake policy failure'); return policyRows.map(resolution => ({ resolution })) }
      if (method === 'selectSkillKey' && failedSelections.has(String(args[2]))) throw new Error('KEY_REVISION_CONFLICT')
      if (method === 'readSkillEnvDeclaration') { if (declarationReads.length) return await declarationReads.shift(); if (declarationGate) await declarationGate; if (declarationError) throw new Error('fake declaration read failure'); return declarationsById.get(String(args[0])) ?? declarationReply }
      if (method === 'detectEnvVarSuggestions') return suggestions
      if (method === 'setUnifiedKeyTags') { if (tagsError) throw new Error('fake tag failure'); return }
      if (method === 'createUnifiedKey') { if (createError) throw new Error(createFailure); const request = args[2] as { envName: string; note: string }; return { ...key('created', request.envName), note: request.note } }
      if (method === 'createUnifiedKeyFromExisting') { if (createError) throw new Error(createFailure); const request = args[2] as { envName: string; note: string }; return { ...key('copied-created', request.envName), note: request.note } }
      if (method === 'syncUnifiedKeys' && syncError) throw new Error('fake sync failure')
      if (method === 'declareSkillEnv') {
        if (rejectDeclare || failedDeclarations.has(String(args[0]))) throw new Error('CONTENT_CONFLICT')
        if (switchOnDeclare) store.unifiedKeys.context = { ...store.unifiedKeys.context!, accountUserId: 'another-account' }
        const original = store.skills.find(skill => (skill.marketplaceLocalId ?? skill.id) === args[0])
        return original && !args[3] ? { ...original, envDeps: args[1], workingCopyHash: 'updated' } : { id: 'copy', marketplaceLocalId: 'copy-native' }
      }
      if (method === 'updateUnifiedKey' && updateGate) await updateGate
      if (method === 'updateUnifiedKey' && rejectUpdate) throw new Error('KEY_REVISION_CONFLICT')
      return needsConsent ? [{ ...row('API_KEY', 'created'), state: 'needs_consent' }] : [row('API_KEY', 'a')]
    }])),
  }
  const load = (file: string): Record<string, Component> => {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const exports: Record<string, Component> = {}
    new Function('require', 'exports', 'document', 'window', 'Node', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', compiled)(
    (id: string): unknown => id in mocks ? mocks[id] : id === 'react/jsx-runtime' ? require(id) : {},
    exports, dom, { ...dom, innerWidth: 1000, innerHeight: 800, matchMedia: () => ({ matches: reduced }), setTimeout: (run: () => void, delay: number) => { timers.set(++timerId, { at: time + delay, run }); return timerId }, clearTimeout: (id: number) => timers.delete(id) }, FakeNode, Observer,
      (cb: () => void) => { frames.set(++frameId, cb); return frameId }, (id: number) => frames.delete(id))
    return exports
  }
  const share = load('components/KeyTeamShare.tsx')
  mocks['./KeyTeamShare.js'] = share
  mocks['./KeyValuePanel.js'] = load('components/KeyValuePanel.tsx')
  const exports = load('components/SkillKeyGraph.tsx')
  const page = load('components/KeysGraph.tsx')
  mocks['../components/KeysGraph.js'] = page
  mocks['../components/KeysVault.js'] = { KeysVault: function KeysVault(props: Record<string, unknown>) { return { type: 'KeysVault', props } } }
  mocks['../components/UnifiedKeys.js'] = mocks['./UnifiedKeys.js']
  for (const [file, names] of Object.entries({ PageHeading: ['PageHeading'], SegmentedControl: ['SegmentedControl'], StateViews: ['EmptyState', 'LoadError', 'SkeletonBlock'], WindowDragRegion: ['BlankDragSpacer'], Icon: ['Icon'] })) mocks[`../components/${file}.js`] = Object.fromEntries(names.map(name => [name, name]))
  const parent = load('pages/KeysPage.tsx')
  const environment = (): Component => {
    const sheet = ts.createSourceFile('sheet.tsx', readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const component = sheet.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'EnvironmentTab')!
    const globals: Record<string, unknown> = {
      ...mocks.react as Record<string, unknown>, SkillKeyGraph: exports.SkillKeyGraph,
      useUnifiedKeys: () => ({ context: context(), loading: false, error: null, reload: () => undefined }),
      useSkillKeyPolicy: () => ({ rows: [], loading: false, error: null, reload: () => undefined }),
      useStore: (selector: (state: typeof store) => unknown) => selector(store), canManageSkillAsset: () => true,
      localManagedSkillId: (skill: LocalSkill) => skill.marketplaceLocalId ?? skill.id,
      keyViewerRole: () => 'owner', keySectionElements: () => ({}), useSpaceCapabilities: () => ({}),
      useCatalogOffline: () => false, useEnvDeclarationReview: () => ({}),
      envDependenciesForSnapshot: () => [], envDeclarationsFromDependencies: () => [], envDeclarationsChanged: () => false,
      readSkillEnvDeclaration: (mocks['../lib/tauri.js'] as Record<string, unknown>).readSkillEnvDeclaration,
      messageOf: String,
    }
    const output = ts.transpileModule(`export ${component.getText(sheet)}`, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const result: { EnvironmentTab?: Component } = {}
    new Function('require', 'exports', ...Object.keys(globals), output)(require, result, ...Object.values(globals))
    return result.EnvironmentTab!
  }
  return {
    calls, store, FakeNode, Graph: exports.SkillKeyGraph!, Page: page.KeysGraph!, Parent: parent.UnifiedKeysPage!, Share: share.default, environment,
    render: (component: Component, input: Record<string, unknown>): Element[] => { cursor = 0; pending.length = 0; const context = input.context as UnifiedKeyContext | undefined; if (context) { store.activeSpace ??= context.space; store.unifiedKeys.context ??= context }; return elements(component(input)) },
    flush: () => pending.splice(0).forEach(effect => effect()),
    reset: () => { effects.forEach(effect => effect.cleanup?.()); effects.clear(); states.length = 0 },
    emit: (name: string, event: unknown): void => { Array.from(listeners.get(name) ?? []).forEach(cb => cb(event)) },
    frames: (): void => { const queue = [...frames.values()]; frames.clear(); queue.forEach(cb => cb()) },
    frameCount: () => frames.size, observations: () => [observed, disconnected],
    advance: (ms: number): void => { time += ms; for (const [id, timer] of timers) if (timer.at <= time) { timers.delete(id); timer.run() } }, timerCount: () => timers.size,
    hit: (value: unknown): void => { hit = value }, reduced: () => { reduced = true }, focus: (value: boolean): void => { focused = value }, active: (value: unknown): void => { dom.activeElement = value },
    conflict: (enabled = true) => { rejectUpdate = enabled }, requireConsent: () => { needsConsent = true },
    failCreate: (enabled = true, message = 'fake create failure'): void => { createError = enabled; createFailure = message }, failSync: (): void => { syncError = true }, failTags: (enabled = true): void => { tagsError = enabled }, suggestions: (items: unknown[]): void => { suggestions = items },
    failSelect: (id: string, fail = true): void => { if (fail) failedSelections.add(id); else failedSelections.delete(id) }, policyFailure: (): void => { policyError = true },
    policyRows: (rows: KeyResolution[]): void => { policyRows = rows },
    switchOnDeclare: () => { switchOnDeclare = true }, declarationConflict: () => { rejectDeclare = true },
    pauseUpdate: (): (() => void) => { let resume: () => void = () => undefined; updateGate = new Promise<void>(resolve => { resume = resolve }); return resume },
    declarationReply: (reply: unknown): void => { declarationReply = reply }, declarationFailure: (): void => { declarationError = true },
    declarationFor: (id: string, snapshot: unknown): void => { declarationsById.set(id, snapshot) }, failDeclare: (id: string, fail = true): void => { if (fail) failedDeclarations.add(id); else failedDeclarations.delete(id) },
    deferRead: (): { resolve: (snapshot: unknown) => void; reject: (error: Error) => void } => { let resolve: (snapshot: unknown) => void = () => undefined, reject: (error: Error) => void = () => undefined; declarationReads.push(new Promise((done, fail) => { resolve = done; reject = fail })); return { resolve, reject } },
    pauseDeclarationRead: (): (() => void) => { let resume: () => void = () => undefined; declarationGate = new Promise<void>(resolve => { resume = resolve }); return resume },
  }
}
function valueComponent(h: ReturnType<typeof harness>, overrides: Record<string, unknown> = {}): { component: Component; data: Record<string, unknown> } {
  const node = named(h.render(h.Graph, props()), 'KeyValueRow')
  const data = { ...node.props, inspector: undefined, onDone: () => undefined, onRefresh: () => undefined, ...overrides }
  h.reset()
  return { component: node.type as Component, data }
}
function valueRowDom(h: ReturnType<typeof harness>, tree: Element[]) {
  const inside = new h.FakeNode(), outside = new h.FakeNode()
  const row = { contains: (node: unknown) => node === inside, scrollIntoView: () => undefined }
  refOf(tree[0]).current = row
  return { inside, outside, blur: (current: Element[], relatedTarget: unknown = outside): void => { invoke(current[0], 'onBlur', { currentTarget: row, relatedTarget }) } }
}
function newCardComponent(h: ReturnType<typeof harness>, overrides: Record<string, unknown> = {}): { component: Component; data: Record<string, unknown> } {
  let tree = h.render(h.Graph, props()); invoke(tree.find(node => node.props.className === 'key-add-card')!, 'onClick')
  const node = named(h.render(h.Graph, props()), 'KeyNewVariableCard')
  const data = { ...node.props, onDone: () => undefined, onCancel: () => undefined, ...overrides }
  h.reset(); return { component: node.type as Component, data }
}
function newCardDom(h: ReturnType<typeof harness>, tree: Element[]) {
  const inside = new h.FakeNode(), outside = new h.FakeNode()
  let reports = 0
  const form = { contains: (node: unknown) => node === inside, scrollIntoView: () => undefined, reportValidity: () => { reports++; return false } }
  refOf(tree.find(node => node.type === 'form')!).current = form
  return { inside, outside, reports: () => reports, blur: (current: Element[], relatedTarget: unknown = outside): void => { invoke(current.find(node => node.type === 'form')!, 'onBlur', { currentTarget: form, relatedTarget }) } }
}
const pageProps = () => ({ context: context(), targets: [
  { skill: props().skill, envNames: ['API_KEY'], rows: [row('API_KEY', 'a')] },
  { skill: { ...props().skill, id: 'second', name: 'second' }, envNames: ['API_KEY'], rows: [row('API_KEY', 'b')] },
  { skill: { ...props().skill, id: 'other', name: 'other' }, envNames: ['OTHER_KEY'], rows: [] },
], search: '', source: 'all', disabled: false, onRefresh: () => undefined, onRetry: () => undefined, onAdd: () => undefined, onAction: () => undefined })
function cardEvent(tree: Element[], envName: string, event: string, data?: unknown): void {
  const card = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyVariableCard' && node.props.envName === envName)!
  const events = card.props.events as Record<string, (data?: unknown) => void>
  events[event](data)
}
test('highlight has a 250ms leave grace, stays over the right column, and follows keyboard focus', () => {
  const h = harness(), input = pageProps(), read = (): Element[] => h.render(h.Page, input)
  const focused = (): unknown => named(read(), 'KeyLines').props.focusedEnv
  let tree = read(); h.flush()
  cardEvent(tree, 'API_KEY', 'onPointerEnter')
  tree = read()
  assert.equal(focused(), 'API_KEY')
  assert.equal(tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyVariableCard' && node.props.envName === 'OTHER_KEY')!.props.dimmed, true)
  cardEvent(tree, 'API_KEY', 'onPointerLeave'); h.advance(249)
  assert.equal(focused(), 'API_KEY')
  const rightEvents = named(tree, 'KeySkillColumn').props.events as Record<string, () => void>
  rightEvents.onPointerEnter(); h.advance(1000)
  assert.equal(focused(), 'API_KEY')
  rightEvents.onPointerLeave(); h.advance(250)
  assert.equal(focused(), null)
  // Pointer-driven focus (drag start, refocus after a pick) is not focus-visible and must not pin the highlight.
  cardEvent(read(), 'OTHER_KEY', 'onFocusCapture', { target: { matches: () => false } })
  assert.equal(focused(), null)
  cardEvent(read(), 'OTHER_KEY', 'onFocusCapture', { target: { matches: (selector: string) => selector === ':focus-visible' } })
  assert.equal(focused(), 'OTHER_KEY')
  cardEvent(read(), 'OTHER_KEY', 'onBlurCapture', { currentTarget: { contains: () => true }, relatedTarget: {} })
  assert.equal(focused(), 'OTHER_KEY')
  cardEvent(read(), 'OTHER_KEY', 'onBlurCapture', { currentTarget: { contains: () => false }, relatedTarget: {} })
  assert.equal(focused(), null)
  cardEvent(read(), 'API_KEY', 'onPointerLeave'); h.reset()
  assert.equal(h.timerCount(), 0)
})
test('editing, drafts, picked and dragged handles pin their variable through leave and unrelated hover', () => {
  for (const mode of ['editing', 'draft', 'picked', 'dragged']) {
    const h = harness(), input = pageProps(), read = (): Element[] => h.render(h.Page, input)
    let tree = read(); h.flush()
    const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (mode === 'draft' ? !node.props.item : (node.props.item as UnifiedKey | undefined)?.keyId === 'c'))!
    if (mode === 'editing' || mode === 'draft') invoke(value, 'onEditingChange', true)
    else if (mode === 'picked') invoke(value, 'onSelect', true)
    else invoke(value, 'onDrag', { button: 0, pointerId: 1, clientX: 10, clientY: 20, preventDefault: () => undefined, currentTarget: { focus: () => undefined, setPointerCapture: () => undefined } })
    tree = read(); h.flush()
    cardEvent(tree, 'API_KEY', 'onPointerEnter')
    assert.equal(named(read(), 'KeyLines').props.focusedEnv, 'OTHER_KEY')
    cardEvent(read(), 'API_KEY', 'onPointerLeave'); h.advance(1000)
    assert.equal(named(read(), 'KeyLines').props.focusedEnv, 'OTHER_KEY')
    if (mode === 'editing' || mode === 'draft') invoke(value, 'onEditingChange', false)
    else if (mode === 'picked') h.emit('keydown', { key: 'Escape', preventDefault: () => undefined, stopPropagation: () => undefined })
    else h.emit('pointercancel', {})
    assert.equal(named(read(), 'KeyLines').props.focusedEnv, null)
    h.reset()
  }
})
test('rows report active edits and drafts without pinning untouched missing inputs, and release on unmount', () => {
  for (const mode of ['existing', 'draft', 'missing']) {
    const h = harness(), edits: boolean[] = []
    const { component, data } = valueComponent(h, { ...(mode === 'existing' ? {} : { item: undefined, draft: mode === 'draft' }), onEditingChange: (editing: boolean) => edits.push(editing) })
    let tree = h.render(component, data); h.flush()
    assert.equal(edits.at(-1), mode === 'draft')
    if (mode === 'existing') invoke(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!, 'onClick')
    tree = h.render(component, data)
    invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-edit' } })
    h.render(component, data); h.flush()
    assert.equal(edits.at(-1), true)
    h.reset(); assert.equal(edits.at(-1), false)
  }
})
test('all page shares value rows, marks every used value and missing input, and opens Skill keys', () => {
  const h = harness(), input = pageProps(), tree = h.render(h.Page, input)
  const values = tree.filter(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow')
  assert.deepEqual(values.filter(node => node.props.active).map(node => (node.props.item as UnifiedKey).keyId), ['a', 'b'])
  assert.equal(values.some(node => !node.props.item && node.props.envName === 'OTHER_KEY' && node.props.missing), true)
  const card = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeySkillCard')!
  invoke(card, 'onOpen')
  assert.deepEqual(h.calls.at(-1), { method: 'openKeySkill', args: [graphSkillRef(input.targets[0].skill)] })
  assert.equal(named(tree, 'KeySkillColumn').props.spread, true)
})
test('page purpose saves each manageable declaration with its own fresh hash, skips authors, and retries only failures', async () => {
  const h = harness(), input = pageProps(); let refreshed = 0
  input.onRefresh = () => { refreshed++ }
  for (const target of input.targets.slice(0, 2)) target.skill = { ...target.skill, isOwn: true, envDeps: [{ key: 'API_KEY', required: true, description: target.skill.id === 'skill' ? 'first' : 'second' }] as LocalSkill['envDeps'] }
  Object.assign(input.targets[1].skill, { marketplaceLocalId: 'second-native' })
  input.targets[2] = { ...input.targets[2], envNames: ['API_KEY'], skill: { ...input.targets[2].skill, isOwn: false, acquisitionSource: 'team', envDeps: [{ key: 'API_KEY', required: true, description: 'author purpose' }] as LocalSkill['envDeps'] } }
  h.store.skills = input.targets.map(target => target.skill)
  const first = { state: 'declared', contentSha256: 'first-hash', entries: [{ key: 'API_KEY', required: true, description: 'first' }, { key: 'KEEP', required: false, description: 'keep this' }] }
  const second = { state: 'declared', contentSha256: 'second-hash', entries: [{ key: 'API_KEY', required: true, description: 'second' }] }
  h.declarationFor('skill', first); h.declarationFor('second-native', second); h.failDeclare('second-native')
  const purpose = named(h.render(h.Page, input), 'KeyPurpose')
  assert.equal(purpose.props.purpose, 'first')
  assert.match(String(purpose.props.title), /second: second/)
  const leaf = harness(), component = named(leaf.render(leaf.Graph, props()), 'KeyPurpose').type as Component
  leaf.reset()
  let tree = leaf.render(component, purpose.props)
  invoke(tree[0], 'onDoubleClick'); tree = leaf.render(component, purpose.props)
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'new purpose' } })
  tree = leaf.render(component, purpose.props); invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', enter); await tick()
  tree = leaf.render(component, purpose.props)
  assert.equal(tree.find(node => node.type === 'input')!.props.value, 'new purpose')
  assert.ok(tree.some(node => node.props.role === 'alert'))
  assert.equal(refreshed, 1)
  input.targets[0].skill = h.store.skills.find(skill => skill.id === 'skill')!
  const retryPurpose = named(h.render(h.Page, input), 'KeyPurpose')
  assert.equal(retryPurpose.props.purpose, 'new purpose')
  assert.equal(retryPurpose.props.note, '1 Skills are maintained by their authors and were not changed')
  h.failDeclare('second-native', false); h.declarationFor('second-native', { ...second, contentSha256: 'retry-hash' })
  tree = leaf.render(component, retryPurpose.props); invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', enter); await tick()
  tree = leaf.render(component, retryPurpose.props)
  assert.equal(tree.some(node => node.type === 'input'), false)
  assert.ok(tree.some(node => node.props.children === '1 Skills are maintained by their authors and were not changed'))
  const writes = h.calls.filter(call => call.method === 'declareSkillEnv')
  assert.deepEqual(writes.map(call => [call.args[0], call.args[2]]), [['skill', 'first-hash'], ['second-native', 'second-hash'], ['second-native', 'retry-hash']])
  assert.deepEqual(writes[0].args[1], [{ ...first.entries[0], description: 'new purpose' }, first.entries[1]])
  assert.equal(h.calls.some(call => call.method === 'readSkillEnvDeclaration' && call.args[0] === 'other'), false)
  assert.equal(refreshed, 2)
  assert.equal(h.render(h.Page, input).some(node => node.props.role === 'alert'), false, 'purpose errors stay inline')
})
test('page purposes are read-only for authors and absent for variables without a declaring Skill', () => {
  const h = harness(), input = pageProps()
  input.targets = [input.targets[0]]
  input.targets[0].skill = { ...input.targets[0].skill, isOwn: false, acquisitionSource: 'team', envDeps: [{ key: 'API_KEY', description: 'maintained purpose' }] as LocalSkill['envDeps'] }
  const tree = h.render(h.Page, input), purpose = named(tree, 'KeyPurpose')
  assert.equal(purpose.props.disabled, true)
  assert.match(String(purpose.props.title), /Maintained by the author/)
    const unbound = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyVariableCard' && node.props.envName === 'OTHER_KEY')!
  assert.ok(elements(unbound).some(node => node.props.className === 'key-purpose key-purpose-readonly' && node.props.title === 'c'))
})
test('page purpose stops before writing when its account or space changes during the declaration read', async () => {
  const h = harness(), input = pageProps()
  input.targets[0].skill = { ...input.targets[0].skill, isOwn: true }
  h.render(h.Page, input)
  const read = h.deferRead(), purpose = named(h.render(h.Page, input), 'KeyPurpose')
  const saving = Promise.resolve(invoke(purpose, 'onSave', 'new')).then(() => null, (error: unknown) => error)
  h.store.unifiedKeys.context = { ...context(), accountUserId: 'another' }
  read.resolve({ state: 'declared', contentSha256: 'hash', entries: [{ key: 'API_KEY', required: true }] })
  assert.match(String(await saving), /Account or workspace changed/)
  assert.equal(h.calls.some(call => call.method === 'declareSkillEnv'), false)
})
test('purpose text and input share the variable header line and truncate before count/actions', () => {
  const css = readFileSync(new URL('../src/components/KeyValuePanel.css', import.meta.url), 'utf8')
  assert.match(css, /\.key-variable-title \{ display: flex; align-items: flex-start;/)
  assert.doesNotMatch(css, /\.key-variable-title \{[^}]*flex-direction: column/)
  assert.match(css, /\.key-purpose > span \{[^}]*text-overflow: ellipsis; white-space: nowrap;/)
  assert.match(css, /\.key-purpose-input, \.keys-page-graph \.key-purpose-input \{[^}]*height: var\(--space-5\)/)
})
test('team Skill open uses its team source/version and clears any picked value', () => {
  const h = harness(), input = pageProps()
  Object.assign(input.targets[0].skill, { teamSharedFrom: 'T', serverId: 'server-skill', marketplaceLocalId: 'installed-native', sourceVersionId: 'version' })
  let tree = h.render(h.Page, input)
  const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  invoke(value, 'onSelect', true); tree = h.render(h.Page, input)
  invoke(named(tree, 'KeySkillCard'), 'onOpen')
  const ref = h.calls.at(-1)!.args[0] as keyHelpers.KeySkillRef
  assert.deepEqual(keyHelpers.keyNavigation(ref, [], [{ id: 'T' } as never]), { kind: 'team', teamId: 'T', serverId: 'server-skill', versionId: 'version' })
  assert.equal(named(h.render(h.Page, input), 'KeyLines').props.picked, null)
})
test('orange missing input assigns every missing Skill by native id, queues consent, then reloads', async () => {
  const h = harness(), input = pageProps(); let refreshed = 0
  input.onRefresh = () => { refreshed++ }
  input.targets[0].rows = []; input.targets[1].rows = []
  Object.assign(input.targets[1].skill, { marketplaceLocalId: 'second-native' })
  input.targets.push({ ...input.targets[0], skill: { ...input.targets[0].skill, id: 'already', name: 'already' }, rows: [row('API_KEY', 'a')] })
  h.requireConsent()
  let tree = h.render(h.Page, input)
  const missing = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && !node.props.item && node.props.envName === 'API_KEY')!
  await invoke(missing, 'onCreated', key('created'))
  assert.deepEqual(h.calls.filter(call => call.method === 'selectSkillKey').map(call => call.args.slice(2)), [['skill', 'API_KEY', 'created'], ['second-native', 'API_KEY', 'created']])
  tree = h.render(h.Page, input)
  const first = tree.find(node => node.type === 'key-selection-dialog')!
  assert.equal(first.props.skillId, 'skill'); assert.equal(refreshed, 0)
  assert.ok((first.props.context as UnifiedKeyContext).keys.some(key => key.keyId === 'created'), 'newly saved key is available to the consent UI before reloading relations')
  invoke(first, 'onDone'); tree = h.render(h.Page, input)
  const second = tree.find(node => node.type === 'key-selection-dialog')!
  assert.equal(second.props.skillId, 'second-native'); assert.notEqual(first.key, second.key)
  invoke(second, 'onClose'); tree = h.render(h.Page, input)
  assert.equal(tree.some(node => node.type === 'key-selection-dialog'), false)
  assert.equal(refreshed, 1)
})
test('missing-row assignment continues after a failure and retries only failed Skills; errors can be dismissed', async () => {
  const h = harness(), input = pageProps()
  input.targets[0].rows = []; input.targets[1].rows = []
  h.failSelect('skill')
  let tree = h.render(h.Page, input)
  const missing = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && !node.props.item && node.props.envName === 'API_KEY')!
  await invoke(missing, 'onCreated', key('created'))
  tree = h.render(h.Page, input)
  assert.equal(h.calls.filter(call => call.method === 'selectSkillKey').length, 2)
  assert.ok(tree.some(node => node.props.role === 'alert'))
  h.failSelect('skill', false)
  invoke(tree.find(node => node.props.children === 'Retry')!, 'onClick'); await tick()
  assert.deepEqual(h.calls.filter(call => call.method === 'selectSkillKey').map(call => call.args[2]), ['skill', 'second', 'skill'])
  h.failSelect('skill'); await invoke(missing, 'onCreated', key('created'))
  tree = h.render(h.Page, input); invoke(tree.find(node => node.props.children === 'Close')!, 'onClick')
  assert.equal(h.render(h.Page, input).some(node => node.props.role === 'alert'), false)
})
test('new value row awaits page assignments once and retains the create operation across retries', async () => {
  const h = harness(); let created = 0, done = 0, fail = true
  const { component, data } = valueComponent(h, { item: undefined, draft: true, skillId: undefined, onCreated: async (): Promise<void> => { created++; if (fail) throw new Error('fake assignment failure') }, onDone: () => { done++ } })
  let tree = h.render(component, data), dom = valueRowDom(h, tree); h.flush()
  assert.equal(tree.find(node => node.type === 'input')!.props.placeholder, 'Paste a value and press Enter to save')
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-value' } })
  tree = h.render(component, data); h.emit('pointerdown', { target: dom.outside }); dom.blur(tree); await tick()
  assert.equal(done, 0); assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
  tree = h.render(component, data)
  assert.equal(tree.find(node => node.type === 'input')!.props.value, 'fake-value')
  assert.equal(tree.find(node => node.props.role === 'alert')!.props.className, 'key-value-error')
  fail = false; dom.blur(tree); await tick()
  assert.equal(done, 1); assert.equal(created, 2); assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
})
test('keyboard pick announces and focuses the first eligible stable card; success and failure return to the handle', async () => {
  for (const fail of [false, true]) {
    const h = harness(), input = pageProps(), focused: string[] = []
    if (fail) h.failSelect('skill')
    let tree = h.render(h.Page, input); h.flush()
    refOf(tree.find(node => node.props.className === 'key-value-column')!).current = { querySelectorAll: () => [{ dataset: { keyId: 'b' }, focus: () => focused.push('handle') }] }
    ;(named(tree, 'KeySkillColumn').props.column as { current: unknown }).current = { querySelectorAll: () => [{ dataset: { keySkillId: 'skill' }, querySelector: () => ({ focus: () => focused.push('skill') }) }] }
    const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
    assert.equal(value.props.handleLabel, 'Select this value, then choose a Skill')
    invoke(value, 'onSelect', true); tree = h.render(h.Page, input); h.frames()
    assert.equal(focused.at(-1), 'skill')
    assert.ok(tree.some(node => node.props['aria-live'] === 'polite' && node.props.children === 'Value selected. Choose a Skill to finish switching'))
    const card = named(tree, 'KeySkillCard'), component = card.type as Component
    const before = elements(component(card.props)), after = elements(component({ ...card.props, onPick: undefined }))
    assert.equal(before[0].type, after[0].type)
    assert.equal(before.find(node => node.props.className === 'key-skill-pick')!.type, 'button')
    assert.equal(after.find(node => node.props.className === 'key-skill-pick')!.props['aria-disabled'], true)
    invoke(card, 'onPick'); await tick(); h.render(h.Page, input); h.frames()
    assert.equal(focused.at(-1), 'handle')
  }
})
test('line connection memo and DOM signature ignore hover, pick, drag and unrelated Skill metadata', () => {
  const h = harness(), input = pageProps()
  let tree = h.render(h.Page, input), line = named(tree, 'KeyLines')
  const connections = line.props.connections, signature = line.props.signature
  cardEvent(tree, 'API_KEY', 'onPointerEnter'); tree = h.render(h.Page, input)
  assert.equal(named(tree, 'KeyLines').props.connections, connections)
  assert.equal(named(tree, 'KeyLines').props.signature, signature)
  invoke(named(tree, 'KeyValueRow'), 'onSelect', true); tree = h.render(h.Page, input)
  Object.assign(input.targets[0].skill, { displayName: 'changed title', unusedPayload: { self: input.targets[0].skill } })
  tree = h.render(h.Page, input); line = named(tree, 'KeyLines')
  assert.equal(line.props.connections, connections); assert.equal(line.props.signature, signature)
  invoke(named(tree, 'KeyValueRow'), 'onDrag', { button: 0, pointerId: 1, clientX: 10, clientY: 20, preventDefault: () => undefined, currentTarget: { focus: () => undefined, setPointerCapture: () => undefined } })
  assert.equal(named(h.render(h.Page, input), 'KeyLines').props.signature, signature)
})
test('keyboard choice clears the preceding drag flag so the next mouse choice works', () => {
  const h = harness(), input = pageProps()
  let tree = h.render(h.Page, input); h.flush()
  invoke(named(tree, 'KeyValueRow'), 'onDrag', { button: 0, pointerId: 1, clientX: 10, clientY: 20, preventDefault: () => undefined, currentTarget: { focus: () => undefined, setPointerCapture: () => undefined } })
  tree = h.render(h.Page, input); h.flush()
  h.emit('pointermove', { clientX: 50, clientY: 60 }); h.frames(); h.hit(null); h.emit('pointerup', { clientX: 50, clientY: 60 })
  tree = h.render(h.Page, input)
  const b = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  invoke(b, 'onSelect', true); tree = h.render(h.Page, input)
  invoke(named(tree, 'KeyValueRow'), 'onSelect', false)
  assert.equal(named(h.render(h.Page, input), 'KeyLines').props.picked, 'a')
})
test('highlight keeps departing cards mounted and inert, retains their Y, and glides remaining cards by transform', () => {
  const h = harness(), node = named(h.render(h.Page, pageProps()), 'KeySkillColumn'), component = node.type as Component
  h.reset()
  const events: string[] = []
  const cards = ['skill', 'second', 'other'].map(id => ({ dataset: { keySkillId: id }, offsetHeight: 60 }))
  const root = { clientHeight: 300, scrollTop: 100, querySelectorAll: () => cards, dispatchEvent: (event: Event) => { events.push(event.type) } }
  const input = { ...node.props, column: { current: root } }
  h.render(component, input); h.flush(); h.frames()
  let tree = h.render(component, input); h.flush()
  const slots = (tree: Element[]): Element[] => tree.filter(node => String(node.props.className).startsWith('key-skill-slot'))
  assert.deepEqual(slots(tree).map(node => (node.props.style as { transform: string }).transform), ['translateY(20px)', 'translateY(120px)', 'translateY(220px)'])
  assert.equal(root.scrollTop, 0)
  assert.ok(events.includes('key-graph-layout'))
  Object.assign(input, { focusedEnv: 'API_KEY' })
  h.render(component, input); h.flush(); h.frames()
  tree = h.render(component, input); h.flush()
  assert.deepEqual(slots(tree).map(node => (node.props.style as { transform: string }).transform), ['translateY(45px)', 'translateY(195px)', 'translateY(220px)'])
  const hidden = slots(tree)[2]
  assert.equal(hidden.props.className, 'key-skill-slot hidden')
  assert.equal(hidden.props['aria-hidden'], true)
  const element = { inert: false }
  const ref = (hidden as unknown as { ref: (element: { inert: boolean }) => void }).ref
  ref(element); assert.equal(element.inert, true)
  assert.equal(slots(tree).length, 3)
  assert.equal(Object.keys(hidden.props.style as object).some(key => key === 'top' || key === 'left'), false)
  h.reset()
})
test('all-page click picks a value, cancels by click or Escape, and assigns only an eligible Skill', async () => {
  const h = harness(), input = pageProps()
  const value = (tree: Element[]): Element => tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  const card = (tree: Element[], id: string): Element => tree.find(node => typeof node.type === 'function' && node.type.name === 'KeySkillCard' && (node.props.target as { skill: LocalSkill }).skill.id === id)!
  let tree = h.render(h.Page, input); h.flush()
  invoke(value(tree), 'onSelect', true)
  tree = h.render(h.Page, input)
  assert.equal(named(tree, 'KeyLines').props.picked, 'b')
  assert.equal(typeof card(tree, 'skill').props.onPick, 'function')
  assert.equal(card(tree, 'other').props.onPick, undefined)
  assert.equal(h.calls.length, 0)
  invoke(value(tree), 'onSelect', true)
  assert.equal(named(h.render(h.Page, input), 'KeyLines').props.picked, null)
  invoke(value(tree), 'onSelect', true); h.render(h.Page, input)
  h.emit('keydown', { key: 'Escape', preventDefault: () => undefined, stopPropagation: () => undefined })
  assert.equal(named(h.render(h.Page, input), 'KeyLines').props.picked, null)
  invoke(value(tree), 'onSelect', true); tree = h.render(h.Page, input)
  invoke(card(tree, 'skill'), 'onPick'); await tick()
  assert.deepEqual(h.calls.find(call => call.method === 'selectSkillKey')!.args.slice(2), ['skill', 'API_KEY', 'b'])
})
test('all-page picks keep every Skill, declare on an editable undeclared Skill, and explain author-maintained ones', async () => {
  const h = harness(), input = pageProps()
  const fresh = { skill: { ...props().skill, id: 'fresh', name: 'fresh', isOwn: true }, envNames: [] as string[], rows: [] as KeyResolution[] }
  const team = { skill: { ...props().skill, id: 'team', name: 'team', isOwn: false, acquisitionSource: 'team' }, envNames: [] as string[], rows: [] as KeyResolution[] }
  input.targets.push(fresh, team as typeof fresh)
  h.store.skills = input.targets.map(target => target.skill)
  h.declarationFor('fresh', { state: 'undeclared', contentSha256: 'fresh-hash', entries: [] })
  const card = (tree: Element[], id: string): Element => tree.find(node => typeof node.type === 'function' && node.type.name === 'KeySkillCard' && (node.props.target as graphHelpers.KeyGraphTarget).skill.id === id)!
  let tree = h.render(h.Page, input)
  assert.equal(card(tree, 'fresh').props.hint, undefined)
  const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  invoke(value, 'onSelect', true); tree = h.render(h.Page, input)
  assert.equal(named(tree, 'KeySkillColumn').props.showAll, true)
  assert.equal(card(tree, 'fresh').props.hint, 'Click to declare API_KEY and switch to this value')
  assert.deepEqual([card(tree, 'team').props.blocked, card(tree, 'team').props.hint, card(tree, 'team').props.onPick], [true, 'Maintained by the author; key declaration cannot be added', undefined])
  invoke(card(tree, 'fresh'), 'onPick')
  // The line is drawn before the declaration write and selection finish.
  const pending = named(h.render(h.Page, input), 'KeyLines').props.connections as graphHelpers.KeyGraphConnection[]
  assert.ok(pending.some(line => line.targetId === 'fresh' && line.keyId === 'b'))
  await tick(); await tick()
  const order = h.calls.filter(call => ['readSkillEnvDeclaration', 'declareSkillEnv', 'selectSkillKey', 'toast'].includes(call.method))
  assert.deepEqual(order.map(call => call.method), ['readSkillEnvDeclaration', 'declareSkillEnv', 'selectSkillKey', 'toast'])
  assert.deepEqual(order[1].args, ['fresh', [{ key: 'API_KEY', required: true }], 'fresh-hash'])
  assert.deepEqual(order[2].args.slice(2), ['fresh', 'API_KEY', 'b'])
  assert.equal(order[3].args[0], 'Declared API_KEY in fresh’s SKILL.md and switched to this value')
})
test('a selected line is removed with Delete from the Skill declaration, with undo; author Skills refuse', async () => {
  const h = harness(), input = pageProps()
  input.targets[0].skill = { ...input.targets[0].skill, isOwn: true }
  h.store.skills = input.targets.map(target => target.skill)
  h.declarationFor('skill', { state: 'declared', contentSha256: 'own-hash', entries: [{ key: 'API_KEY', required: true, description: '生成视频' }, { key: 'KEEP', required: false }] })
  const lines = (): { selectedLine: string | null; onSelectLine?: (id: string) => void; connections: graphHelpers.KeyGraphConnection[] } => named(h.render(h.Page, input), 'KeyLines').props as never
  const line = lines().connections.find(item => item.targetId === 'skill')!
  lines().onSelectLine!(line.id)
  assert.equal(lines().selectedLine, line.id); h.flush()
  h.emit('keydown', { key: 'Delete', preventDefault: () => undefined })
  // Gone at once, before the declaration write resolves.
  assert.equal(lines().connections.some(item => item.targetId === 'skill'), false)
  await tick(); await tick()
  const write = h.calls.find(call => call.method === 'declareSkillEnv')!
  assert.deepEqual(write.args, ['skill', [{ key: 'KEEP', required: false }], 'own-hash'])
  const toastCall = h.calls.find(call => call.method === 'toast')!
  assert.equal(toastCall.args[0], 'Removed API_KEY from skill’s SKILL.md')
  assert.equal(typeof toastCall.args[2], 'function')
  // Author-maintained Skill: nothing is written.
  const before = h.calls.length
  const other = lines().connections.find(item => item.targetId === 'second')!
  lines().onSelectLine!(other.id); lines(); h.flush()
  h.emit('keydown', { key: 'Backspace', preventDefault: () => undefined }); await tick()
  const later = h.calls.slice(before)
  assert.equal(later.some(call => call.method === 'declareSkillEnv'), false)
  assert.deepEqual(later.find(call => call.method === 'toast')!.args.slice(0, 2), ['Maintained by the author; declaration cannot be removed', 'error'])
})
test('all-page drag accepts only matching local targets, including a value unused by any Skill', async () => {
  for (const destination of ['other', 'skill', null]) {
    const h = harness(), input = pageProps()
    let tree = h.render(h.Page, input)
    const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'c')!
    invoke(value, 'onDrag', { button: 0, pointerId: 1, clientX: 10, clientY: 20, preventDefault: () => undefined, currentTarget: { focus: () => undefined, setPointerCapture: () => undefined } })
    tree = h.render(h.Page, input); h.flush()
    h.emit('pointermove', { clientX: 200, clientY: 200 }); h.frames()
    h.hit(destination ? { closest: () => ({ dataset: { keySkillId: destination } }) } : null)
    h.emit('pointerup', { clientX: 200, clientY: 200 }); await tick()
    assert.equal(h.calls.some(call => call.method === 'selectSkillKey'), destination === 'other')
    assert.equal(named(h.render(h.Page, input), 'KeyLines').props.drag, null)
  }
})
test('all-page consent is per Skill, filters drop rows, and actions delegate instead of deleting directly', async () => {
  const h = harness(), input = pageProps(), actions: unknown[] = []
  input.targets[1].rows = [{ ...row('API_KEY', 'b'), state: 'needs_consent' } as KeyResolution]
  Object.assign(input, { onAction: (...args: unknown[]) => actions.push(args) })
  let tree = h.render(h.Page, input)
  const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  assert.equal(value.props.awaitingConsent, true)
  invoke(value, 'onAllow')
  assert.equal(h.render(h.Page, input).find(node => node.type === 'key-selection-dialog')!.props.skillId, 'second')
  invoke(value, 'onAction', 'delete', key('b'))
  assert.deepEqual(actions, [['delete', key('b')]])
  assert.equal(h.calls.some(call => call.method === 'deleteUnifiedKey'), false)
  const shown = (): string[] => tree.filter(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && node.props.item).map(node => (node.props.item as UnifiedKey).keyId)
  const skills = (): string[] => tree.filter(node => typeof node.type === 'function' && node.type.name === 'KeySkillCard').map(node => (node.props.target as graphHelpers.KeyGraphTarget).skill.id)
  // Search narrows only the Skill column; every value stays available to drag onto the hits.
  input.search = 'second'; tree = h.render(h.Page, input)
  assert.deepEqual([shown(), skills()], [['a', 'b', 'c'], ['second']])
  // While searching, hovering a variable does not hide the found Skills.
  cardEvent(tree, 'OTHER_KEY', 'onPointerEnter'); tree = h.render(h.Page, input)
  assert.equal(named(tree, 'KeySkillColumn').props.focusedEnv, null)
  input.search = 'zzz'; tree = h.render(h.Page, input)
  assert.deepEqual([shown(), skills()], [['a', 'b', 'c'], []])
  assert.ok(tree.some(node => node.props.className === 'key-skill-empty'))
})
test('all-page genuine failures remain on their own Skill card with retry and no selectable target', () => {
  const h = harness(), input = pageProps(); let retried = 0
  Object.assign(input.targets[0], { error: 'fake source failure' }); input.onRetry = () => { retried++ }
  const tree = h.render(h.Page, input)
  assert.equal(tree.filter(node => node.props.children === 'Failed to load key connections').length, 1)
  invoke(tree.find(node => node.props.children === 'Retry')!, 'onClick')
  assert.equal(retried, 1)
  assert.equal(tree.some(node => node.props.role === 'alert'), false)
})
test('page value actions open the existing confirmation and share dialogs with affected Skill refs', async () => {
  for (const action of ['delete', 'share']) {
    const h = harness(), input = { context: context(), refresh: () => undefined, contextError: null }
    h.store.skills = [props().skill]
    let tree = h.render(h.Parent, input); h.flush(); await tick()
    tree = h.render(h.Parent, input)
    invoke(named(tree, 'KeysVault'), 'onAction', action, key('a'))
    tree = h.render(h.Parent, input)
    const dialog = tree.find(node => node.type === `key-${action === 'delete' ? 'delete' : action === 'share' ? 'share' : 'tags'}-dialog`)!
    assert.ok(dialog)
    assert.equal((dialog.props.item as UnifiedKey).keyId, 'a')
    if (action === 'delete') assert.equal((dialog.props.refs as Array<{ localId: string }>)[0].localId, 'skill')
    assert.equal(h.calls.some(call => call.method === 'deleteUnifiedKey'), false)
  }
})
test('team view reports incomplete relations with non-blocking retry and always releases loading after failure', async () => {
  for (const failure of ['policy', 'refresh']) {
    const h = harness()
    h.store.skills = [props().skill]
    Object.assign(h.store, { keysPageIntent: { tab: 'team' }, setKeysPageIntent: () => undefined })
    h.declarationReply({ state: 'declared', entries: [{ key: 'API_KEY', required: true }] })
    if (failure === 'policy') h.policyFailure()
    else h.policyRows([{ ...row('API_KEY', 'a'), state: 'selection_invalid', previousKeyId: 'a', causeCode: 'KEY_DELETED' } as KeyResolution])
    const input = { context: context(), contextError: null, refresh: () => { if (failure === 'refresh') throw new Error('fake refresh failure') } }
    h.render(h.Parent, input); h.flush(); await tick()
    const tree = h.render(h.Parent, input)
    const header = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeysVault')!.props.headerSlot as ReactNode
    const notice = elements(header).find(node => node.props.role === 'status' && Children.toArray(node.props.children as ReactNode).some(child => typeof child === 'string' && child.includes('Some skill key relations could not be loaded')))!
    assert.ok(notice)
    const retry = elements(notice).find(node => node.type === 'button')!
    assert.equal(retry.props.disabled, false)
    invoke(retry, 'onClick'); h.render(h.Parent, input); h.flush(); await tick()
    assert.equal(h.calls.filter(call => call.method === 'getSkillEnvSourcePolicy').length, 2)
  }
})
test('selection refresh errors are caught in the sync-error branch and focus is still restored', async () => {
  const h = harness(), input = pageProps(); let refreshed = 0
  h.failSelect('skill'); input.onRefresh = () => { refreshed++; throw new Error('fake refresh failure') }
  let tree = h.render(h.Page, input)
  const value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  invoke(value, 'onSelect', true); tree = h.render(h.Page, input)
  invoke(named(tree, 'KeySkillCard'), 'onPick'); await tick()
  tree = h.render(h.Page, input)
  assert.ok(tree.some(node => node.props.role === 'alert' && Children.toArray(node.props.children as ReactNode).some(child => typeof child === 'string' && child.includes('fake refresh failure'))))
  assert.equal(refreshed, 1)
})
test('page declaration preflight avoids resolver calls for normal no-relations cases and localizes genuine errors', async () => {
  const source = ts.createSourceFile('page.tsx', readFileSync(new URL('../src/pages/KeysPage.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const loader = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'loadKeyGraphTarget')!
  const output = ts.transpileModule(loader.getText(source), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  let declaration: unknown = { state: 'undeclared', entries: [] }, failure: string | null = null, reads = 0, policies = 0
  const exported: { loadKeyGraphTarget?: (skill: LocalSkill, account: string) => Promise<graphHelpers.KeyGraphTarget | null> } = {}
  const globals = { ...graphHelpers, keyError: String, keyErrorCode: keyHelpers.keyErrorCode, readSkillEnvDeclaration: async () => { reads++; if (failure === 'scope') throw new Error('此 Skill 属于其他空间或账号，请创建本机副本后再操作'); return declaration }, getSkillEnvSourcePolicy: async () => { policies++; if (failure) throw new Error(failure); return [{ resolution: row('API_KEY', 'a') }] } }
  new Function('exports', ...Object.keys(globals), output)(exported, ...Object.values(globals))
  const load = exported.loadKeyGraphTarget!
  assert.equal(await load({ ...props().skill, isSystem: true }, 'owner'), null)
  assert.equal(reads, 0)
  // Undeclared Skills still list (so a value can be wired to them); invalid declarations stay out.
  for (const state of ['undeclared', 'declared_empty']) { declaration = { state, entries: [] }; assert.deepEqual(await load(props().skill, 'owner'), { skill: props().skill, envNames: [], rows: [] }) }
  declaration = { state: 'invalid', entries: [] }; assert.equal(await load(props().skill, 'owner'), null)
  assert.equal(policies, 0)
  declaration = { state: 'declared', entries: [{ key: 'API_KEY', required: true }] }
  failure = 'ENV_UNDECLARED'; assert.deepEqual(await load(props().skill, 'owner'), { skill: props().skill, envNames: [], rows: [] })
  declaration = { state: 'declared', entries: [{ key: 'API_KEY', required: true }] }
  failure = 'scope'; assert.equal(await load(props().skill, 'owner'), null)
  failure = 'SOURCE_BASELINE_UNVERIFIED'
  const failed = await load(props().skill, 'owner')
  assert.deepEqual(failed?.envNames, ['API_KEY']); assert.match(failed!.error!, /SOURCE_BASELINE_UNVERIFIED/)
  failure = null; const ready = await load(props().skill, 'owner')
  assert.deepEqual(ready?.rows, [row('API_KEY', 'a')])
})
test('existing key choices are unique names minus declarations, filtered by name, without legacy entries', () => {
  const keys = [key('a', 'FAL_KEY'), key('b', 'FAL_KEY'), key('c', 'BILL_API_KEY'), key('legacy-team:x', 'OLD_KEY'), key('d', 'API_KEY')]
  assert.deepEqual(graphHelpers.existingKeyChoices(keys, ['API_KEY']), ['BILL_API_KEY', 'FAL_KEY'])
  assert.deepEqual(graphHelpers.existingKeyChoices(keys, ['API_KEY'], ' fal'), ['FAL_KEY'])
  assert.deepEqual(graphHelpers.existingKeyChoices(keys, ['API_KEY', 'FAL_KEY', 'BILL_API_KEY']), [])
})
test('choosing an existing key declares it, connects a single value, and leaves several values to the user', async () => {
  const h = harness(), input = props()
  input.context = { ...context(), keys: [...context().keys, key('d', 'NEW_KEY'), key('e', 'MULTI_KEY'), key('f', 'MULTI_KEY')] }
  h.store.skills = [input.skill]
  h.declarationFor('skill', { state: 'declared', contentSha256: 'fresh-hash', entries: input.snapshot.entries })
  const trigger = (tree: Element[]): Element => tree.find(node => node.props['aria-haspopup'] === 'menu')!
  let tree = h.render(h.Graph, input)
  assert.equal(trigger(tree).props['aria-expanded'], false)
  invoke(trigger(tree), 'onClick'); tree = h.render(h.Graph, input)
  const items = (): string[] => tree.filter(node => node.props.role === 'menuitem').map(node => String((node.props.children as ReactNode[])[1] && ((node.props.children as ReactElement[])[1].props as { children: string }).children))
  assert.deepEqual(items(), ['MULTI_KEY', 'NEW_KEY'])
  invoke(tree.find(node => node.props['aria-label'] === 'Search variable names')!, 'onChange', { target: { value: 'new' } }); tree = h.render(h.Graph, input)
  assert.deepEqual(items(), ['NEW_KEY'])
  // Enter in the search box picks the first match.
  invoke(tree.find(node => node.props['aria-label'] === 'Search variable names')!, 'onKeyDown', { key: 'Enter', nativeEvent: {}, keyCode: 13, preventDefault: () => undefined }); await tick(); await tick()
  const steps = h.calls.filter(call => ['readSkillEnvDeclaration', 'declareSkillEnv', 'selectSkillKey', 'toast'].includes(call.method))
  assert.deepEqual(steps.map(call => call.method), ['readSkillEnvDeclaration', 'declareSkillEnv', 'selectSkillKey', 'toast'])
  assert.deepEqual(steps[1].args, ['skill', [...input.snapshot.entries, { key: 'NEW_KEY', required: true }], 'fresh-hash'])
  assert.deepEqual(steps[2].args.slice(2), ['skill', 'NEW_KEY', 'd'])
  assert.equal(steps[3].args[0], 'Declared NEW_KEY and connected the only value')
  h.reset(); tree = h.render(h.Graph, input)
  invoke(trigger(tree), 'onClick'); tree = h.render(h.Graph, input)
  const before = h.calls.length
  invoke(tree.find(node => node.props.role === 'menuitem')!, 'onClick'); await tick(); await tick()
  const later = h.calls.slice(before)
  assert.equal(later.some(call => call.method === 'selectSkillKey'), false)
  assert.equal(later.find(call => call.method === 'toast')!.args[0], 'Declared MULTI_KEY. Choose from 2 values')
  invoke(trigger(h.render(h.Graph, input)), 'onClick'); h.render(h.Graph, input)
  const authored = { ...input, canManage: false }; h.render(h.Graph, authored); h.flush(); tree = h.render(h.Graph, authored)
  assert.deepEqual([trigger(tree).props.disabled, trigger(tree).props.title, trigger(tree).props['aria-expanded']], [true, 'Maintained by the author', false])
})
test('two columns retain every candidate, inline missing rows, and the dashed add card', () => {
  const h = harness(), tree = h.render(h.Graph, props())
  assert.equal(tree.filter(node => typeof node.props['data-variable'] === 'string').length, 2)
  assert.equal(tree.filter(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow').length, 4)
  assert.ok(tree.some(node => node.props.className === 'key-skill-card missing'))
  assert.ok(tree.some(node => node.props.className === 'key-add-card'))
  assert.equal(named(tree, 'KeyValueRow').props.active, true)
  invoke(tree.find(node => node.props['aria-label'] === 'Add a value for API_KEY')!, 'onClick')
  assert.equal(h.render(h.Graph, props()).filter(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow').length, 5)
})
test('inactive handle uses a separate dot and routes mouse and keyboard hint positions', () => {
  const h = harness(), hints: unknown[] = []
  const { component, data } = valueComponent(h, { active: false, onHint: (point: unknown) => hints.push(point) })
  const tree = h.render(component, data), handle = tree.find(node => String(node.props.className).startsWith('key-row-handle'))!
  assert.equal(handle.props['aria-label'], 'Switch to this value')
  assert.equal(handle.props.title, undefined)
  assert.ok(elements(handle).some(node => node.props.className === 'key-row-dot' && node.props['aria-hidden'] === 'true'))
  invoke(handle, 'onMouseMove', { buttons: 0, clientX: 120, clientY: 80 })
  invoke(handle, 'onMouseMove', { buttons: 1, clientX: 140, clientY: 90 })
  invoke(handle, 'onMouseLeave')
  const focused = { matches: () => true, getBoundingClientRect: () => ({ left: 100, top: 60, width: 36, height: 36 }) }
  invoke(handle, 'onFocus', { currentTarget: focused })
  invoke(handle, 'onBlur')
  invoke(handle, 'onFocus', { currentTarget: { ...focused, matches: () => false } })
  assert.deepEqual(hints, [{ x: 120, y: 80 }, null, null, { x: 126, y: 78 }, null])
  assert.notEqual(h.render(component, { ...data, active: true }).find(node => String(node.props.className).startsWith('key-row-handle'))!.props['aria-label'], 'Switch to this value')
})
test('Inspector value click selects, partial hold does not select, and a full hold organizes', () => {
  const h = harness()
  let selections = 0
  let organizes = 0
  const inspector = { organizing: false, startOrganizing: () => organizes++ }
  const { component, data } = valueComponent(h, { inspector, onSelect: () => selections++ })
  const value = named(h.render(component, data), 'InspectorValueButton')
  h.reset()
  const read = (): Element => h.render(value.type as Component, value.props)[0]
  let button = read(); h.flush()
  const pointer = { button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: 10, currentTarget: { focus: () => undefined } }
  invoke(button, 'onPointerDown', pointer)
  h.advance(299)
  assert.doesNotMatch(String(read().props.className), /holding/)
  invoke(button, 'onPointerUp')
  invoke(button, 'onClick', { detail: 1 })
  assert.equal(selections, 1)
  invoke(button, 'onPointerDown', pointer)
  h.advance(300)
  button = read()
  assert.match(String(button.props.className), /holding/)
  invoke(button, 'onPointerUp')
  invoke(button, 'onClick', { detail: 1 })
  h.advance(500)
  assert.equal(selections, 1)
  assert.equal(organizes, 0)
  invoke(button, 'onPointerDown', pointer)
  h.advance(800)
  button = read()
  invoke(button, 'onClick', { detail: 1 })
  assert.equal(selections, 1)
  assert.equal(organizes, 1)
  invoke(button, 'onKeyDown', { ...enter, key: 'F2' })
  assert.equal(organizes, 2)
})

test('Inspector team sharing stages additions and revocations without touching direct grants', async () => {
  const h = harness()
  const teamA = { id: 'a', name: 'Startup' }, teamB = { id: 'b', name: 'Editorial' }, teamC = { id: 'c', name: 'Studio' }
  const teams = h.store.teams as Array<typeof teamA>
  teams.push(teamA, teamB, teamC)
  const item = { ...key('mine'), grants: [{ id: 'old-grant', team: teamA, user: null }, { id: 'direct-grant', team: null, user: { id: 'direct', displayName: 'Direct' } }] }
  let current = true
  let closed = 0
  let refreshed = 0
  const input = { anchor: { current: null }, item, isCurrent: () => current, saveContext: context(), onClose: () => closed++, onRefresh: () => refreshed++, onManagePeople: () => undefined }
  const read = (): Element[] => h.render(h.Share, input)
  let tree = read()
  const checkbox = (index: number): Element => tree.filter(node => node.props.type === 'checkbox')[index]
  invoke(checkbox(0), 'onChange', { currentTarget: { checked: false } })
  invoke(tree.find(node => node.props.type === 'search')!, 'onChange', { target: { value: 'editorial' } })
  tree = read()
  assert.equal(tree.filter(node => node.props.type === 'checkbox').length, 1)
  invoke(checkbox(0), 'onChange', { currentTarget: { checked: true } })
  invoke(tree.find(node => node.props.type === 'search')!, 'onChange', { target: { value: 'studio' } })
  tree = read()
  invoke(checkbox(0), 'onChange', { currentTarget: { checked: true } })
  tree = read()
  const save = tree.find(node => node.props.children === 'Save')!
  assert.equal(h.calls.length, 0)
  current = false
  invoke(save, 'onClick'); await tick()
  assert.equal(h.calls.length, 0)
  current = true
  invoke(save, 'onClick'); await tick()
  assert.deepEqual(h.calls.map(({ method, args }) => [method, ...args.slice(2)]), [
    ['unshareUnifiedKey', 'mine', 'old-grant'],
    ['shareUnifiedKey', 'mine', { teamId: 'b' }],
    ['shareUnifiedKey', 'mine', { teamId: 'c' }],
  ])
  assert.equal(refreshed, 1)
  assert.equal(closed, 1)
})

test('hint follows the cursor with the confirmed offset and hides on leave, active selection, scroll and drag', () => {
  const h = harness(), input = props()
  const read = (): Element[] => h.render(h.Graph, input)
  const candidate = (tree: Element[]): Element => tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
  let tree = read(); h.flush()
  refOf(tree.find(node => node.props.className === 'key-graph-columns')!).current = { getBoundingClientRect: () => ({ left: 10, top: 20 }) }
  invoke(candidate(tree), 'onHint', { x: 100, y: 200 })
  tree = read()
  assert.equal((tree.find(node => node.props.role === 'tooltip')!.props.style as { left: number }).left, 114)
  assert.equal((tree.find(node => node.props.role === 'tooltip')!.props.style as { top: number }).top, 214)
  assert.equal((tree.find(node => node.props.role === 'tooltip')!.props.style as { position: string }).position, 'fixed')
  assert.equal(tree.find(node => node.props.role === 'tooltip')!.type, 'div')
  assert.equal(tree.some(node => node.type === 'foreignObject'), false)
  assert.equal(tree.find(node => node.props.role === 'tooltip')!.props.children, 'Switch to this value')
  invoke(candidate(tree), 'onHint', { x: 110, y: 210 })
  tree = read()
  assert.equal((tree.find(node => node.props.role === 'tooltip')!.props.style as { left: number }).left, 124)
  assert.equal((tree.find(node => node.props.role === 'tooltip')!.props.style as { top: number }).top, 224)
  h.emit('resize', {})
  assert.equal(read().some(node => node.props.role === 'tooltip'), false)
  invoke(candidate(tree), 'onHint', { x: 110, y: 210 })
  invoke(candidate(read()), 'onHint', null)
  assert.equal(read().some(node => node.props.role === 'tooltip'), false)
  invoke(candidate(read()), 'onHint', { x: 100, y: 200 })
  invoke(read().find(node => node.props.className === 'key-value-column')!, 'onScroll')
  assert.equal(read().some(node => node.props.role === 'tooltip'), false)
  invoke(candidate(read()), 'onHint', { x: 100, y: 200 })
  input.rows = [row('API_KEY', 'b')]
  assert.equal(read().some(node => node.props.role === 'tooltip'), false)
  invoke(candidate(read()), 'onHint', { x: 100, y: 200 })
  assert.equal(read().some(node => node.props.role === 'tooltip'), false)
  input.rows = [row('API_KEY', 'a')]
  tree = read()
  invoke(candidate(tree), 'onHint', { x: 100, y: 200 })
  invoke(named(tree, 'KeyValueRow'), 'onDrag', { button: 0, pointerId: 1, clientX: 10, clientY: 20, preventDefault: () => undefined, currentTarget: { focus: () => undefined, setPointerCapture: () => undefined } })
  tree = read()
  assert.equal(tree.some(node => node.props.role === 'tooltip'), false)
  invoke(candidate(tree), 'onHint', { x: 100, y: 200 })
  assert.equal(read().some(node => node.props.role === 'tooltip'), false)
})
test('click selection preserves native consent and rejects syncing, loading and unavailable Skills', async () => {
  for (const mode of ['ready', 'loading', 'syncing', 'unavailable']) {
    const h = harness(), input = props(); h.requireConsent()
    if (mode === 'loading') input.loading = true
    if (mode === 'syncing') input.rows = [{ ...row('API_KEY', 'a'), state: 'syncing' } as KeyResolution]
    if (mode === 'unavailable') input.skill.localPath = undefined
    const tree = h.render(h.Graph, input), value = tree.find(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow' && (node.props.item as UnifiedKey | undefined)?.keyId === 'b')!
    invoke(value, 'onSelect'); await tick()
    assert.equal(h.calls.some(call => call.method === 'selectSkillKey'), mode === 'ready')
    if (mode === 'ready') assert.equal(h.render(h.Graph, input).find(node => node.type === 'key-selection-dialog')!.props.initialKeyId, 'b')
    else assert.equal(value.props.chooseDisabled, true)
  }
})
test('active handles do not select again; consent chip and active handle open permission directly', async () => {
  for (const state of ['configured', 'needs_consent'] as const) {
    const h = harness(), input = props()
    input.rows = [{ ...row('API_KEY', 'a'), state } as KeyResolution]
    const value = named(h.render(h.Graph, input), 'KeyValueRow')
    invoke(value, 'onSelect', true); await tick()
    assert.equal(h.calls.some(call => call.method === 'selectSkillKey'), false)
    assert.equal(h.render(h.Graph, input).some(node => node.type === 'key-selection-dialog'), state === 'needs_consent')
  }
  const h = harness(); let approved = false
  const { component, data } = valueComponent(h, { awaitingConsent: true, onSelect: (keyboard: boolean) => { approved = keyboard } })
  const chip = h.render(component, data).find(node => node.props['aria-label'] === 'Allow use of this value')!
  assert.equal(chip.type, 'button')
  invoke(chip, 'onClick', { stopPropagation: () => undefined })
  assert.equal(approved, true)
})
test('new value drafts and missing rows save once on outside pointer or app focus leave through the existing consent/assignment paths', async () => {
  for (const page of [false, true]) for (const missing of [false, true]) for (const focus of [false, true]) {
    const h = harness(); let done = 0, consent = 0, assigned = 0
    h.requireConsent()
    const { component, data } = valueComponent(h, { item: undefined, draft: !missing, missing, skillId: page ? undefined : 'skill', onDone: () => done++, onConsent: () => consent++, onCreated: page && missing ? async (): Promise<void> => { assigned++ } : undefined })
    let tree = h.render(component, data), dom = valueRowDom(h, tree); h.flush()
    invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-draft' } })
    tree = h.render(component, data)
    dom.blur(tree, dom.inside); h.emit('pointerdown', { target: dom.inside }); assert.equal(h.calls.length, 0)
    if (focus) dom.blur(tree); else h.emit('pointerdown', { target: dom.outside })
    dom.blur(tree); invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', enter)
    await tick(); dom.blur(tree)
    assert.equal(done, 1); assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
    assert.equal(consent, page ? 0 : 1); assert.equal(assigned, page && missing ? 1 : 0)
    assert.equal(h.calls.filter(call => call.method === 'selectSkillKey').length, page ? 0 : 1)
    assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, '')
    h.reset(); h.emit('pointerdown', { target: dom.outside }); assert.equal(done, 1)
  }
})
test('empty + drafts leave silently once; empty missing rows stay available', () => {
  for (const missing of [false, true]) for (const focus of [false, true]) for (const disabled of [false, true]) {
    const h = harness(); let cancelled = 0
    const { component, data } = valueComponent(h, { item: undefined, draft: true, missing, disabled, onCancel: () => cancelled++ })
    const tree = h.render(component, data), dom = valueRowDom(h, tree); h.flush()
    h.focus(false); dom.blur(tree); h.focus(true); assert.equal(cancelled, 0)
    if (focus) dom.blur(tree); else h.emit('pointerdown', { target: dom.outside })
    dom.blur(tree)
    assert.equal(cancelled, missing ? 0 : 1); assert.equal(h.calls.length, 0)
    assert.equal(h.render(component, data).some(node => node.props.role === 'alert'), false)
  }
})
test('value drafts keep input on window blur, composition and disabled leave; ordinary app leave later saves', async () => {
  const h = harness(), { component, data } = valueComponent(h, { item: undefined, draft: true, missing: false })
  let tree = h.render(component, data), dom = valueRowDom(h, tree); h.flush()
  invoke(tree.find(node => node.type === 'input')!, 'onCompositionStart')
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-draft' } })
  tree = h.render(component, data); dom.blur(tree); h.emit('pointerdown', { target: dom.outside })
  for (const event of [{ ...enter, nativeEvent: { isComposing: true } }, { ...enter, nativeEvent: { keyCode: 229 } }, enter]) invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', event)
  assert.equal(h.calls.length, 0)
  invoke(tree.find(node => node.type === 'input')!, 'onCompositionEnd')
  for (const event of [{ ...enter, nativeEvent: { isComposing: true } }, { ...enter, nativeEvent: { keyCode: 229 } }]) invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', event)
  h.focus(false); dom.blur(tree); h.focus(true); dom.blur(tree, null)
  tree = h.render(component, { ...data, disabled: true }); dom.blur(tree); h.emit('pointerdown', { target: dom.outside })
  assert.equal(h.calls.length, 0); assert.equal(tree.find(node => node.type === 'input')!.props.value, 'fake-draft')
  tree = h.render(component, data); invoke(tree[0], 'onFocusCapture'); dom.blur(tree); await tick()
  assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
})
test('new value creation failure stays a draft with a compact error and retries without losing the value', async () => {
  const h = harness(); h.failCreate()
  const { component, data } = valueComponent(h, { item: undefined, draft: true, missing: false })
  let tree = h.render(component, data), dom = valueRowDom(h, tree); h.flush()
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-secret' } })
  tree = h.render(component, data); h.emit('pointerdown', { target: dom.outside }); await tick()
  tree = h.render(component, data)
  assert.equal(tree.find(node => node.type === 'input')!.props.value, 'fake-secret')
  const errors = tree.filter(node => node.props.role === 'alert'); assert.equal(errors.length, 1); assert.equal(errors[0].props.className, 'key-value-error')
  dom.blur(tree); await tick(); assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1, 'the same click must not retry an immediately failed save on blur')
  invoke(tree[0], 'onFocusCapture'); h.failCreate(false); dom.blur(tree); await tick()
  const calls = h.calls.filter(call => call.method === 'createUnifiedKey'); assert.deepEqual(calls[0].args, calls[1].args)
  assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, '')
})
test('repeated + focuses the existing draft', () => {
  const graph = harness(), input = props(); let focused = 0
  const tree = graph.render(graph.Graph, input)
  const draftInput = { focus: () => focused++, scrollIntoView: () => undefined }
  refOf(tree.find(node => node.props.className === 'key-value-column')!).current = { querySelectorAll: () => [{ dataset: { newKeyRow: 'API_KEY' }, querySelector: () => draftInput }] }
  const add = tree.find(node => node.props['aria-label'] === 'Add a value for API_KEY')!
  invoke(add, 'onClick'); invoke(add, 'onClick')
  assert.equal(focused, 2)
  assert.equal(graph.render(graph.Graph, input).filter(node => typeof node.type === 'function' && node.type.name === 'KeyValueRow').length, 4)
})
test('existing edit cancels only when focus leaves its row and clears the typed secret', () => {
  const h = harness(), { component, data } = valueComponent(h)
  let tree = h.render(component, data)
  invoke(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!, 'onClick')
  tree = h.render(component, data)
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-typed-secret' } })
  tree = h.render(component, data)
  h.focus(false)
  invoke(tree[0], 'onBlur', { currentTarget: { contains: () => false }, relatedTarget: null })
  assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, 'fake-typed-secret')
  h.focus(true)
  invoke(tree[0], 'onBlur', { currentTarget: { contains: () => true }, relatedTarget: {} })
  assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, 'fake-typed-secret')
  invoke(tree[0], 'onBlur', { currentTarget: { contains: () => false }, relatedTarget: {} })
  tree = h.render(component, data)
  assert.equal(tree.some(node => node.type === 'input'), false)
  invoke(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!, 'onClick')
  assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, '')
})
test('an in-flight update cannot be cancelled by blur or outside click; conflicts retain the input', async () => {
  const h = harness(), resume = h.pauseUpdate(), { component, data } = valueComponent(h)
  let tree = h.render(component, data)
  invoke(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!, 'onClick')
  tree = h.render(component, data)
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-in-flight' } })
  tree = h.render(component, data); invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', enter)
  tree = h.render(component, data)
  assert.equal(tree.find(node => node.type === 'input')!.props.readOnly, true)
  assert.equal(tree.find(node => node.type === 'input')!.props.disabled, false)
  invoke(tree[0], 'onBlur', { currentTarget: { contains: () => false }, relatedTarget: {} })
  refOf(tree[0]).current = { contains: () => false }
  h.flush(); h.emit('pointerdown', { target: new h.FakeNode() })
  assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, 'fake-in-flight')
  h.conflict(); resume(); await tick()
  const revised = { ...data, item: { ...(data.item as UnifiedKey), revision: 2 } }
  tree = h.render(component, revised)
  assert.equal(tree.find(node => node.type === 'input')!.props.value, 'fake-in-flight')
  assert.ok(tree.some(node => node.props.children === 'Use the latest revision and keep my input'))
})
test('non-owner mask is neutral text; own values retain all local and upload error signals', () => {
  const h = harness(), { component, data } = valueComponent(h, { item: key('shared', 'API_KEY', false) })
  const tree = h.render(component, data), mask = tree.find(node => node.props.className === 'key-value-mask')!
  assert.equal(mask.type, 'span')
  assert.equal(mask.props.role, 'img')
  assert.equal(mask.props['aria-label'], 'API_KEY masked value')
  assert.equal(tree.some(node => String(node.props['aria-label']).startsWith('Edit')), false)
  for (const syncState of ['local_only', 'pending_upload', 'server_upgrade_required', 'synced'] as const) {
    const own = harness(), { component, data } = valueComponent(own, { item: { ...key('a'), syncState, uploadError: 'KEY_REVISION_CONFLICT' } })
    const result = own.render(component, data)
    assert.equal(result.some(node => node.props.children === 'Local only'), syncState !== 'synced')
    assert.ok(result.some(node => node.props.children === 'Upload failed'))
  }
})
test('purpose failure and disabled early return keep user text and show an error', async () => {
  for (const mode of ['false', 'throw', 'disabled']) {
    const h = harness(), purpose = named(h.render(h.Graph, props()), 'KeyPurpose'), component = purpose.type as Component
    h.reset()
    const input = { ...purpose.props, onSave: async (): Promise<boolean> => { if (mode === 'throw') throw new Error('fake conflict'); return false } }
    let tree = h.render(component, input); invoke(tree[0], 'onDoubleClick')
    tree = h.render(component, input); invoke(tree[0], 'onChange', { target: { value: '保留这段用途' } })
    if (mode === 'disabled') input.disabled = true
    tree = h.render(component, input); invoke(tree[0], 'onKeyDown', enter); await tick()
    tree = h.render(component, input)
    assert.equal(tree.find(node => node.type === 'input')!.props.value, '保留这段用途')
    assert.equal(tree.filter(node => node.props.role === 'alert').length, 1)
  }
})
test('declaration reload retains the same snapshot and card identity while only purposes are stale', async () => {
  const h = harness(), Environment = h.environment(), input = { skill: { ...props().skill, versions: [] }, replaceSkill: () => undefined }
  const original = { entries: [{ key: 'DECLARED_ONLY', required: true }], state: 'declared', contentSha256: 'original' }
  h.declarationReply(original)
  h.render(Environment, input); h.flush(); await tick()
  let graph = named(h.render(Environment, input), 'SkillKeyGraph')
  assert.equal(graph.props.snapshot, original)
  assert.equal(graph.props.declarationStale, false)
  const key = graph.key, resume = h.pauseDeclarationRead()
  const reloading = invoke(graph, 'reload')
  graph = named(h.render(Environment, input), 'SkillKeyGraph')
  assert.equal(graph.props.snapshot, original)
  assert.equal(graph.key, key)
  assert.equal(graph.props.declarationStale, true)
  assert.equal(graph.props.loading, false)
  const updated = { ...original, contentSha256: 'updated' }
  h.declarationReply(updated); resume(); assert.equal(await reloading, true)
  graph = named(h.render(Environment, input), 'SkillKeyGraph')
  assert.equal(graph.props.snapshot, updated)
  assert.equal(graph.props.declarationStale, false)
  h.declarationFailure(); assert.equal(await invoke(graph, 'reload'), false)
  graph = named(h.render(Environment, input), 'SkillKeyGraph')
  assert.equal(graph.props.snapshot, updated)
  assert.equal(graph.props.declarationStale, true)
})
test('successful purpose save adopts the newer declaration read triggered by replaceSkill metadata', async () => {
  for (const mode of ['success', 'old-error', 'latest-error']) {
    const h = harness(), Environment = h.environment()
    const input = { skill: { ...props().skill, versions: [], workingCopyHash: 'before', version: '1' }, replaceSkill: () => undefined }
    const original = { entries: [{ key: 'API_KEY', required: true, description: 'old' }], state: 'declared', contentSha256: 'before' }
    h.declarationReply(original); h.render(Environment, input); h.flush(); await tick()
    const graph = named(h.render(Environment, input), 'SkillKeyGraph')
    const older = h.deferRead(), newer = h.deferRead()
    const writer = harness(), writeInput = { ...props(), skill: input.skill, snapshot: original, reload: graph.props.reload, replaceSkill: (updated: LocalSkill) => { input.skill = { ...input.skill, workingCopyHash: updated.workingCopyHash ?? 'after', version: '2' } } }
    writer.store.skills = [input.skill]
    let settled = false
    const saving = Promise.resolve(invoke(named(writer.render(writer.Graph, writeInput), 'KeyPurpose'), 'onSave', 'new')).then(value => { settled = true; return { value, error: null } }, (error: unknown) => { settled = true; return { value: false, error } })
    await tick()
    assert.equal(writer.calls.filter(call => call.method === 'declareSkillEnv').length, 1)
    h.render(Environment, input); h.flush()
    assert.equal(h.calls.filter(call => call.method === 'readSkillEnvDeclaration').length, 3)
    if (mode === 'old-error') older.reject(new Error('superseded read failed'))
    else older.resolve({ ...original, contentSha256: 'superseded' })
    await tick()
    let current = named(h.render(Environment, input), 'SkillKeyGraph')
    assert.equal(settled, false, 'explicit reload waits for the newer read')
    assert.equal(current.props.declarationStale, true)
    assert.equal(current.props.snapshot, original)
    const latest = { ...original, contentSha256: 'after', entries: [{ ...original.entries[0], description: 'new' }] }
    if (mode === 'latest-error') newer.reject(new Error('latest declaration read failed'))
    else newer.resolve(latest)
    const outcome = await saving
    current = named(h.render(Environment, input), 'SkillKeyGraph')
    assert.equal(outcome.value, mode !== 'latest-error')
    assert.equal(Boolean(outcome.error), mode === 'latest-error')
    assert.equal(current.props.declarationStale, mode === 'latest-error')
    if (mode !== 'latest-error') { assert.equal(current.props.snapshot, latest); assert.equal(current.props.error, null) }
  }
})
test('purpose remains disabled until reload finishes and next edit uses the refreshed hash', async () => {
  const h = harness(), input = props()
  let finishReload: () => void = () => undefined
  input.reload = () => new Promise<boolean>(resolve => { finishReload = () => resolve(true) })
  const saving = invoke(named(h.render(h.Graph, input), 'KeyPurpose'), 'onSave', '新用途')
  await tick()
  let tree = h.render(h.Graph, input)
  assert.equal(named(tree, 'KeyPurpose').props.disabled, true)
  await assert.rejects(async () => invoke(named(tree, 'KeyPurpose'), 'onSave', '并发用途'))
  assert.equal(Boolean(tree.find(node => node.props.className === 'key-add-card')!.props.disabled), false)
  assert.equal(h.calls.filter(call => call.method === 'declareSkillEnv').length, 1)
  finishReload(); assert.equal(await saving, true)
  input.snapshot = { ...input.snapshot, contentSha256: 'fresh-hash' }
  input.reload = async () => true
  tree = h.render(h.Graph, input)
  assert.equal(named(tree, 'KeyPurpose').props.disabled, false)
  assert.equal(await invoke(named(tree, 'KeyPurpose'), 'onSave', '再次修改'), true)
  assert.equal(h.calls.filter(call => call.method === 'declareSkillEnv').at(-1)!.args[2], 'fresh-hash')
  await assert.rejects(async () => invoke(named(h.render(h.Graph, { ...input, declarationStale: true }), 'KeyPurpose'), 'onSave', '未读取'))
})
test('declaration reload failure reports failure after writing and keeps the next edit blocked', async () => {
  for (const mode of ['false', 'throw']) {
    const h = harness(), input = props()
    input.reload = async () => { if (mode === 'throw') throw new Error('fake read failure'); return false }
    await assert.rejects(async () => invoke(named(h.render(h.Graph, input), 'KeyPurpose'), 'onSave', '新用途'))
    assert.ok(h.calls.some(call => call.method === 'declareSkillEnv'))
    assert.equal(h.render(h.Graph, input).some(node => node.props.role === 'alert'), false)
    assert.equal(named(h.render(h.Graph, { ...input, snapshot: null }), 'KeyPurpose').props.disabled, true)
  }
})
test('purpose titles distinguish author, installation and declaration loading', () => {
  for (const mode of ['author', 'uninstalled', 'loading']) {
    const h = harness(), input = props()
    const changes = mode === 'author' ? { canManage: false } : mode === 'uninstalled' ? { skill: { ...input.skill, localPath: undefined } } : { snapshot: null }
    const purpose = named(h.render(h.Graph, { ...input, ...changes }), 'KeyPurpose')
    assert.equal(purpose.props.title, mode === 'author' ? 'Maintained by the author' : mode === 'uninstalled' ? 'Install locally to edit' : 'Loading purpose…')
  }
})
test('pending scroll intent does not survive unmount', () => {
  const h = harness(), input = props()
  let tree = h.render(h.Graph, input); h.flush()
  invoke(tree.find(node => node.props.className === 'key-add-card')!, 'onClick')
  tree = h.render(h.Graph, input); h.flush()
  invoke(named(tree, 'KeyNewVariableCard'), 'onDone', key('created'))
  h.reset()
  tree = h.render(h.Graph, input)
  let scrolled = false
  refOf(tree.find(node => node.props.className === 'key-value-column')!).current = { querySelectorAll: () => [{ dataset: { variable: 'API_KEY' }, scrollIntoView: () => { scrolled = true } }] }
  h.flush()
  assert.equal(scrolled, false)
})
test('owner pill single-click edits; Enter preserves conflicted input and revision until explicit acknowledgement', async () => {
  const h = harness(), { component, data } = valueComponent(h)
  let tree = h.render(component, data)
  invoke(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!, 'onClick')
  let input = h.render(component, data).find(node => node.type === 'input')!
  assert.equal(input.props.placeholder, 'Enter a new value to replace the old one, or discard your input to keep it')
  invoke(input, 'onChange', { target: { value: 'fake-new-value' } })
  h.conflict(); input = h.render(component, data).find(node => node.type === 'input')!
  invoke(input, 'onKeyDown', enter); await tick()
  assert.equal(h.render(component, data).find(node => node.type === 'input')!.props.value, 'fake-new-value')
  assert.ok(h.calls.some(call => call.method === 'syncUnifiedKeys'))
  const revised = { ...data, item: { ...(data.item as UnifiedKey), revision: 2 } }
  tree = h.render(component, revised)
  invoke(tree.find(node => node.props.children === 'Use the latest revision and keep my input')!, 'onClick')
  h.conflict(false); input = h.render(component, revised).find(node => node.type === 'input')!
  invoke(input, 'onKeyDown', enter); await tick()
  assert.deepEqual(h.calls.filter(call => call.method === 'updateUnifiedKey').map(call => call.args[3]), [{ expectedRevision: 1, value: 'fake-new-value' }, { expectedRevision: 2, value: 'fake-new-value' }])
  assert.equal(h.render(component, revised).some(node => node.type === 'input'), false)
})
test('Esc and outside pointerdown discard edits without updating; inside pointerdown keeps them', () => {
  for (const cancel of ['escape', 'outside']) {
    const h = harness(), { component, data } = valueComponent(h)
    let tree = h.render(component, data); invoke(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!, 'onClick')
    tree = h.render(component, data)
    const inside = new h.FakeNode()
    refOf(tree[0]).current = { contains: (target: unknown) => target === inside }
    h.flush(); h.emit('pointerdown', { target: inside })
    assert.ok(h.render(component, data).some(node => node.type === 'input'))
    if (cancel === 'escape') invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', { key: 'Escape', stopPropagation: () => undefined })
    else h.emit('pointerdown', { target: new h.FakeNode() })
    assert.equal(h.render(component, data).some(node => node.type === 'input'), false)
    assert.equal(h.calls.length, 0)
  }
})
test('shared and legacy rows are read-only, retain provider and consent, and reserve action width', () => {
  for (const id of ['shared', 'legacy-team:old']) {
    const shared = { ...key(id, 'API_KEY', false), sources: [{ kind: 'team' as const, teamId: 'T', teamName: '设计组', sharedBy: key('a').owner }] }
    const h = harness(), { component, data } = valueComponent(h, { item: shared, awaitingConsent: true })
    let tree = h.render(component, data)
    assert.equal(tree.find(node => String(node.props.className).startsWith('key-value-pill'))!.props.onClick, undefined)
    tree = h.render(component, data)
    assert.equal(tree.some(node => node.type === 'input'), false)
    assert.ok(tree.some(node => node.props.className === 'key-value-pill team-shared'))
    assert.ok(tree.some(node => node.type === 'key-provider'))
    assert.ok(tree.some(node => node.props.children === 'Permission needed'))
    assert.equal(tree.filter(node => node.props.className === 'ico-btn' || node.props.className === 'ico-btn key-row-delete' || node.props.className === 'key-add-tag').length, 0)
    const handle = tree.find(node => String(node.props.className).startsWith('key-row-handle'))!
    assert.equal(handle.type, 'button')
    assert.equal(handle.props['data-line-state'], 'consent')
  }
})
test('own values expose tag/delete and share only in synced account context', () => {
  for (const mode of ['local', 'synced', 'pending']) {
    const h = harness(), { component, data } = valueComponent(h, { context: { ...context(), local: mode === 'local' }, item: { ...key('a'), syncState: mode === 'pending' ? 'pending_upload' : 'synced', maskedValue: 'fake••••••••tail' } })
    const tree = h.render(component, data)
    assert.ok(tree.some(node => node.props.children === '+ Tag'))
    assert.ok(tree.some(node => node.props.title === 'Delete this value'))
    assert.equal(tree.some(node => node.props.title === 'Share this value'), mode === 'synced')
    assert.ok(tree.some(node => node.props.children === 'fake••••••••tail'))
  }
})
test('custom tags edit in place, remove on empty Enter, add inline, and never open the old dialog', async () => {
  const h = harness(), actions: unknown[] = []
  const { component, data } = valueComponent(h, { item: { ...key('a'), tags: ['old', 'keep'] }, onAction: (...args: unknown[]) => actions.push(args) })
  let tree = h.render(component, data); h.flush()
  invoke(tree.find(node => node.props['aria-label'] === 'Edit tag old')!, 'onClick', { stopPropagation: () => undefined })
  tree = h.render(component, data)
  let input = tree.find(node => node.props['aria-label'] === 'Tags')!
  assert.equal(input.props.maxLength, undefined); assert.equal(input.props.value, 'old')
  invoke(input, 'onChange', { target: { value: 'new' } })
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  tree = h.render(component, data)
  assert.ok(tree.some(node => node.props['aria-label'] === 'Edit tag new'))
  invoke(tree.find(node => node.props['aria-label'] === 'Edit tag keep')!, 'onClick', { stopPropagation: () => undefined })
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onChange', { target: { value: '' } })
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  tree = h.render(component, data); invoke(tree.find(node => node.props.className === 'key-add-tag')!, 'onClick', { stopPropagation: () => undefined })
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onChange', { target: { value: 'added' } })
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  assert.deepEqual(h.calls.filter(call => call.method === 'setUnifiedKeyTags').map(call => call.args.slice(2)), [['a', ['new', 'keep']], ['a', ['new']], ['a', ['new', 'added']]])
  assert.equal(actions.length, 0)
  assert.equal(h.calls.some(call => call.method === 'updateUnifiedKey'), false)
})
test('inline tags cancel on Esc/blur, validate duplicates/length/count, and retain input on native failure', async () => {
  const h = harness(), { component, data } = valueComponent(h, { item: { ...key('a'), tags: ['one', 'two', 'three'] } })
  let tree = h.render(component, data); h.flush()
  assert.equal(tree.find(node => node.props.className === 'key-add-tag')!.props.disabled, true)
  for (const cancel of ['Escape', 'blur']) {
    tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Edit tag one')!, 'onClick', { stopPropagation: () => undefined })
    tree = h.render(component, data)
    if (cancel === 'blur') invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onBlur')
    else invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', { key: 'Escape', stopPropagation: () => undefined })
    assert.equal(h.render(component, data).some(node => node.props['aria-label'] === 'Tags'), false)
  }
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Edit tag one')!, 'onClick', { stopPropagation: () => undefined })
  for (const invalid of ['two']) {
    tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onChange', { target: { value: invalid } })
    tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
    assert.equal(h.calls.some(call => call.method === 'setUnifiedKeyTags'), false)
  }
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onChange', { target: { value: '😀😃😄😁😆😅😂' } })
  assert.equal([...String(h.render(component, data).find(node => node.props['aria-label'] === 'Tags')!.props.value)].length, 7)
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  assert.equal(h.calls.some(call => call.method === 'setUnifiedKeyTags'), false, 'length is validated only when saving')
  h.failTags(); tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onChange', { target: { value: 'valid' } })
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  assert.equal(h.render(component, data).find(node => node.props['aria-label'] === 'Tags')!.props.value, 'valid')
  h.failTags(false); tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  assert.equal(h.render(component, data).some(node => node.props['aria-label'] === 'Tags'), false)
})
test('new inline cards centre and focus the name, and empty Esc removes once without saving', () => {
  for (const reduced of [false, true]) {
    const h = harness(); let cancelled = 0
    if (reduced) h.reduced()
    const { component, data } = newCardComponent(h, { skill: undefined, onCancel: () => { cancelled++ } })
    const scroll: unknown[] = [], focus: unknown[] = []
    let tree = h.render(component, data)
    refOf(tree.find(node => node.type === 'form')!).current = { scrollIntoView: (options: unknown) => scroll.push(options) }
    refOf(tree.find(node => node.props['aria-label'] === 'Variable name')!).current = { focus: (options: unknown) => focus.push(options) }
    h.flush()
    assert.deepEqual(scroll, [{ block: 'center', behavior: reduced ? 'auto' : 'smooth' }]); assert.deepEqual(focus, [{ preventScroll: true }])
    assert.equal(tree.find(node => node.props['aria-label'] === 'Variable name')!.props.placeholder, 'Variable name, e.g. FAL_API_KEY')
    assert.equal(tree.find(node => node.props['aria-label'] === 'Purpose')!.props.placeholder, 'Enter a purpose')
    assert.equal(tree.some(node => node.type === 'button' && ['Save', 'Cancel'].includes(String(node.props.children))), false)
    invoke(tree.find(node => node.type === 'form')!, 'onKeyDown', { ...enter, key: 'Escape' }); assert.equal(cancelled, 1)
    invoke(tree.find(node => node.type === 'form')!, 'onKeyDown', { ...enter, key: 'Escape' }); assert.equal(cancelled, 1)
    assert.equal(h.calls.some(call => call.method === 'createUnifiedKey'), false)
  }
})
test('Keys header and bottom append inline cards; save creates only a key and immediately shows its note as read-only purpose', async () => {
  const parent = harness(), parentProps = { context: context(), refresh: () => undefined, contextError: null }
  let tree = parent.render(parent.Parent, parentProps); parent.flush(); await tick()
  const vault = named(tree, 'KeysVault')
  const heading = elements(vault.props.headerSlot as ReactNode).find(node => node.type === 'PageHeading')!
  invoke(elements(heading.props.actions as ReactNode).find(node => node.props.id === 'unified-add-key')!, 'onClick')
  tree = parent.render(parent.Parent, parentProps)
  let graph = named(tree, 'KeysVault')
  assert.equal((graph.props.newVariables as string[]).length, 1)
  assert.equal(tree.some(node => node.type === 'key-value-dialog'), false)
  const page = harness()
  let pageTree = page.render(page.Page, graph.props)
  invoke(pageTree.find(node => node.props.className === 'key-add-card')!, 'onClick')
  graph = named(parent.render(parent.Parent, parentProps), 'KeysVault')
  pageTree = page.render(page.Page, graph.props)
  assert.equal(pageTree.filter(node => typeof node.type === 'function' && node.type.name === 'KeyNewVariableCard').length, 2)
  const card = named(pageTree, 'KeyNewVariableCard'), leaf = harness(), { component } = newCardComponent(leaf, { skill: undefined })
  let form = leaf.render(component, card.props); leaf.flush()
  invoke(form.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'NEW_KEY' } })
  invoke(form.find(node => node.props['aria-label'] === 'Purpose')!, 'onChange', { target: { value: 'saved purpose' } })
  invoke(form.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
  form = leaf.render(component, card.props); invoke(form.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter); await tick()
  assert.deepEqual(leaf.calls.filter(call => call.method !== 'openSkillSheet').map(call => call.method), ['createUnifiedKey'])
  assert.equal((leaf.calls[0].args[2] as { note: string }).note, 'saved purpose')
  graph = named(parent.render(parent.Parent, parentProps), 'KeysVault')
  assert.equal((graph.props.newVariables as string[]).length, 1)
  pageTree = page.render(page.Page, graph.props)
  assert.ok(pageTree.some(node => node.props.className === 'key-purpose key-purpose-readonly' && node.props.title === 'saved purpose'))
  assert.ok(pageTree.some(node => node.props['data-variable'] === 'NEW_KEY'))
})
test('inline creation keeps consent separate and stops finishing after a space switch', async () => {
  for (const mode of ['consent', 'switch']) {
    const h = harness(); let done = 0
    if (mode === 'consent') { h.requireConsent(); h.store.skills = [props().skill] }
    const { component, data } = newCardComponent(h, { ...(mode === 'switch' ? { skill: undefined } : {}), onDone: () => { done++ } })
    h.render(component, data); h.flush(); await tick()
    let tree = h.render(component, data)
    invoke(tree.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'API_KEY' } })
    invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-secret' } })
    tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter)
    if (mode === 'switch') h.store.activeSpace = { spaceId: 'another', generation: 2 }
    await tick(); tree = h.render(component, data)
    assert.equal(done, 0)
    if (mode === 'consent') { const dialog = tree.find(node => node.type === 'key-selection-dialog')!; assert.equal(dialog.props.skillId, 'skill'); invoke(dialog, 'onDone'); assert.equal(done, 1) }
    else { assert.ok(tree.some(node => node.props.role === 'alert')); assert.equal(tree.find(node => node.props['aria-label'] === 'New key value')!.props.value, 'fake-secret') }
  }
})
test('pill, purpose and name inputs leave room for the caret and edit pills never clip overflow', () => {
  const css = readFileSync(new URL('../src/components/KeyValuePanel.css', import.meta.url), 'utf8')
  assert.match(css, /\.key-value-pill\.editing \{[^}]*overflow: visible;/)
  assert.match(css, /\.key-value-pill input, \.keys-page-graph \.key-value-pill input \{[^}]*padding: 0 var\(--space-4\)/)
  assert.match(css, /\.key-name-input, \.keys-page-graph \.key-name-input \{[^}]*padding: var\(--space-1\) var\(--space-4\)/)
  assert.match(css, /\.key-purpose-input, \.keys-page-graph \.key-purpose-input \{[^}]*padding: var\(--space-1\) var\(--space-4\)/)
})
test('inline Skill card suggests names, preserves a typed purpose, declares before creating, and retries idempotently', async () => {
  const h = harness(), input = props(); let done = 0
  input.skill.envDeps = [{ key: 'API_KEY', pending: true, description: 'AI purpose' }, { key: 'OTHER_KEY', pending: true, description: 'another purpose' }] as LocalSkill['envDeps']
  h.store.skills = [input.skill]
  const { component, data } = newCardComponent(h, { skill: input.skill, onDone: () => { done++ } })
  h.render(component, data); h.flush(); await tick()
  let tree = h.render(component, data)
  invoke(tree.find(node => node.type === 'button' && node.props.children === 'API_KEY')!, 'onClick')
  assert.equal(h.render(component, data).find(node => node.props['aria-label'] === 'Purpose')!.props.value, 'AI purpose')
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'Purpose')!, 'onChange', { target: { value: 'typed purpose' } })
  tree = h.render(component, data); invoke(tree.find(node => node.type === 'button' && node.props.children === 'OTHER_KEY')!, 'onClick')
  assert.equal(h.render(component, data).find(node => node.props['aria-label'] === 'Purpose')!.props.value, 'typed purpose')
  tree = h.render(component, data); invoke(tree.find(node => node.type === 'button' && node.props.children === 'API_KEY')!, 'onClick')
  tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
  h.failCreate(); tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter); await tick()
  tree = h.render(component, data); assert.equal(tree.find(node => node.props['aria-label'] === 'New key value')!.props.value, 'fake-value')
  h.failCreate(false); h.failSelect('skill'); invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter); await tick()
  h.failSelect('skill', false); tree = h.render(component, data); invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter); await tick()
  assert.equal(done, 1)
  const writes = h.calls.filter(call => ['declareSkillEnv', 'createUnifiedKey', 'selectSkillKey'].includes(call.method))
  assert.deepEqual(writes.map(call => call.method), ['declareSkillEnv', 'createUnifiedKey', 'createUnifiedKey', 'selectSkillKey', 'selectSkillKey'])
  assert.equal((writes[0].args[1] as Array<{ description: string }>)[0].description, 'typed purpose')
  const creates = h.calls.filter(call => call.method === 'createUnifiedKey')
  assert.deepEqual(creates[0].args, creates[1].args)
})
test('new-card values for an already-declared name never rewrite declarations or require a personal copy', async () => {
  for (const canManage of [true, false]) {
    const h = harness(); let done = 0
    const declared = { state: 'declared', contentSha256: 'author-hash', entries: [{ key: 'API_KEY', required: true, description: 'author purpose' }] }
    h.declarationReply(declared)
    const skill = { ...props().skill, marketplaceLocalId: 'original-native' }
    const { component, data } = newCardComponent(h, { skill, canManage, onDone: () => { done++ } })
    h.render(component, data); h.flush(); await tick()
    let tree = h.render(component, data)
    invoke(tree.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'API_KEY' } })
    invoke(tree.find(node => node.props['aria-label'] === 'Purpose')!, 'onChange', { target: { value: 'key note only' } })
    invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
    tree = h.render(component, data)
    assert.equal(tree.some(node => node.props.children === 'Create personal copy and save'), false)
    invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter); await tick()
    assert.equal(done, 1)
    assert.equal(h.calls.some(call => call.method === 'declareSkillEnv'), false)
    assert.deepEqual(h.calls.find(call => call.method === 'selectSkillKey')!.args.slice(2), ['original-native', 'API_KEY', 'created'])
    assert.equal((h.calls.find(call => call.method === 'createUnifiedKey')!.args[2] as { note: string }).note, 'key note only')
    assert.equal(declared.entries[0].description, 'author purpose')
  }
})
test('valid cards save once on outside pointer or app focus leave, preserving the in-flight guard', async () => {
  for (const mode of ['pointer', 'focus']) {
    const h = harness(); let done = 0
    const { component, data } = newCardComponent(h, { skill: undefined, onDone: () => { done++ } })
    let tree = h.render(component, data), dom = newCardDom(h, tree); h.flush()
    for (const [label, value] of [['Variable name', 'VALID_KEY'], ['New key value', 'fake-value']]) invoke(tree.find(node => node.props['aria-label'] === label)!, 'onChange', { target: { value } })
    tree = h.render(component, data)
    dom.blur(tree, dom.inside); h.emit('pointerdown', { target: dom.inside })
    assert.equal(h.calls.length, 0)
    h.focus(false); dom.blur(tree); dom.blur(tree, null); h.focus(true)
    assert.equal(h.calls.length, 0)
    if (mode === 'pointer') h.emit('pointerdown', { target: dom.outside })
    else dom.blur(tree)
    dom.blur(tree)
    tree = h.render(component, data)
    assert.equal(tree.find(node => node.type === 'form')!.props['aria-busy'], true)
    assert.equal(tree.find(node => node.props['aria-label'] === 'New key value')!.props.readOnly, true)
    invoke(tree.find(node => node.type === 'form')!, 'onKeyDown', { ...enter, key: 'Escape' })
    await tick(); assert.equal(done, 1)
    assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
    h.reset(); h.emit('pointerdown', { target: dom.outside }); assert.equal(done, 1)
  }
})
test('empty leave removes silently; partial drafts only mark invalid fields, Enter uses English native bubbles', async () => {
  for (const mode of ['empty', 'name', 'purpose', 'value', 'invalid']) {
    const h = harness(); let cancelled = 0
    const { component, data } = newCardComponent(h, { skill: undefined, onCancel: () => { cancelled++ } })
    let tree = h.render(component, data), dom = newCardDom(h, tree); h.flush()
    if (mode !== 'empty') invoke(tree.find(node => node.props['aria-label'] === (mode === 'purpose' ? 'Purpose' : mode === 'value' ? 'New key value' : 'Variable name'))!, 'onChange', { target: { value: mode === 'invalid' ? 'bad-name' : 'VALID_KEY' } })
    if (mode === 'invalid') invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
    tree = h.render(component, data); h.emit('pointerdown', { target: dom.outside }); dom.blur(tree); await tick()
    tree = h.render(component, data)
    assert.equal(cancelled, mode === 'empty' ? 1 : 0)
    assert.equal(h.calls.length, 0); assert.equal(dom.reports(), 0)
    assert.equal(tree.some(node => node.props.role === 'alert'), false)
    if (mode === 'empty') continue
    const name = tree.find(node => node.props['aria-label'] === 'Variable name')!, value = tree.find(node => node.props['aria-label'] === 'New key value')!
    assert.equal(Boolean(name.props['aria-invalid']), mode !== 'name')
    assert.equal(Boolean(value.props['aria-invalid']), !['value', 'invalid'].includes(mode))
    invoke(value, 'onKeyDown', enter); assert.equal(dom.reports(), 1)
    let message = ''
    const input = { validity: { valueMissing: true }, setCustomValidity: (text: string) => { message = text } }
    invoke(value, 'onInvalid', { currentTarget: input }); assert.equal(message, 'Please fill out this field')
    input.validity.valueMissing = false; invoke(name, 'onInvalid', { currentTarget: input }); assert.match(message, /Start with an uppercase letter/)
    invoke(name, 'onInput', { currentTarget: input }); assert.equal(message, '')
  }
})
test('Esc blurs a filled new card without saving or removing its draft', async () => {
  const h = harness(); let done = 0
  const { component, data } = newCardComponent(h, { skill: undefined, onDone: () => { done++ } })
  let tree = h.render(component, data), dom = newCardDom(h, tree); h.flush(); let blurred = 0
  invoke(tree.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'VALID_KEY' } })
  invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
  tree = h.render(component, data)
  h.active(Object.assign(dom.inside, { blur: () => { blurred++; dom.blur(tree) } }))
  invoke(tree.find(node => node.type === 'form')!, 'onKeyDown', { ...enter, key: 'Escape' }); await tick()
  assert.equal(blurred, 1); assert.equal(done, 0); assert.equal(h.calls.length, 0)
  assert.equal(h.render(component, data).find(node => node.props['aria-label'] === 'New key value')!.props.value, 'fake-value')
  invoke(tree.find(node => node.type === 'form')!, 'onFocusCapture'); dom.blur(h.render(component, data)); await tick(); assert.equal(done, 1)
})
test('copy-required outside leave never creates a copy; Enter points to explicit confirmation', async () => {
  const copy = harness(), card = newCardComponent(copy, { canManage: false })
  let tree = copy.render(card.component, card.data), dom = newCardDom(copy, tree); copy.flush(); await tick()
  tree = copy.render(card.component, card.data)
  invoke(tree.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'UNDECLARED_KEY' } })
  invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
  tree = copy.render(card.component, card.data); copy.emit('pointerdown', { target: dom.outside }); dom.blur(tree); await tick()
  tree = copy.render(card.component, card.data)
  assert.equal(tree.some(node => node.props.role === 'status'), false)
  assert.equal(copy.calls.some(call => call.method === 'declareSkillEnv' || call.method === 'createUnifiedKey'), false)
  invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter)
  tree = copy.render(card.component, card.data)
  assert.ok(tree.some(node => node.props.role === 'status' && String(node.props.children).includes('Click “Create personal copy and save”')))
  assert.equal(copy.calls.some(call => call.method === 'declareSkillEnv' || call.method === 'createUnifiedKey'), false)
  invoke(tree.find(node => node.props.children === 'Create personal copy and save')!, 'onClick'); await tick()
  assert.equal(copy.calls.filter(call => call.method === 'declareSkillEnv').length, 1)
})
test('IME candidate Enter never saves tags, purposes or any new-card input, including WebKit keyCode 229', async () => {
  const imeEvents = [{ ...enter, nativeEvent: { isComposing: true } }, { ...enter, nativeEvent: { isComposing: false, keyCode: 229 } }, { ...enter, keyCode: 229 }]
  const tags = harness(), tag = valueComponent(tags)
  let tree = tags.render(tag.component, tag.data); tags.flush()
  invoke(tree.find(node => node.props.className === 'key-add-tag')!, 'onClick', { stopPropagation: () => undefined })
  tree = tags.render(tag.component, tag.data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onChange', { target: { value: '中文' } })
  for (const event of imeEvents) invoke(tags.render(tag.component, tag.data).find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', event)
  await tick(); assert.equal(tags.calls.some(call => call.method === 'setUnifiedKeyTags'), false)
  tree = tags.render(tag.component, tag.data); invoke(tree.find(node => node.props['aria-label'] === 'Tags')!, 'onKeyDown', enter); await tick()
  assert.equal(tags.calls.filter(call => call.method === 'setUnifiedKeyTags').length, 1)
  const purpose = harness(), node = named(purpose.render(purpose.Graph, props()), 'KeyPurpose'), purposeComponent = node.type as Component
  purpose.reset(); let saved = 0
  const purposeData = { ...node.props, onSave: async (): Promise<boolean> => { saved++; return true } }
  tree = purpose.render(purposeComponent, purposeData); invoke(tree[0], 'onDoubleClick')
  tree = purpose.render(purposeComponent, purposeData); invoke(tree[0], 'onChange', { target: { value: '中文用途' } })
  for (const event of imeEvents) invoke(purpose.render(purposeComponent, purposeData)[0], 'onKeyDown', event)
  await tick(); assert.equal(saved, 0)
  invoke(purpose.render(purposeComponent, purposeData)[0], 'onKeyDown', enter); await tick(); assert.equal(saved, 1)
  const card = harness(), fresh = newCardComponent(card, { skill: undefined })
  tree = card.render(fresh.component, fresh.data); card.flush()
  invoke(tree.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'API_KEY' } })
  invoke(tree.find(node => node.props['aria-label'] === 'Purpose')!, 'onChange', { target: { value: '中文用途' } })
  invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-value' } })
  tree = card.render(fresh.component, fresh.data)
  for (const label of ['Variable name', 'Purpose', 'New key value']) for (const event of imeEvents) {
    invoke(tree.find(node => node.props['aria-label'] === label)!, 'onKeyDown', event)
    invoke(tree.find(node => node.type === 'form')!, 'onSubmit', { preventDefault: () => undefined })
  }
  await tick(); assert.equal(card.calls.some(call => call.method === 'createUnifiedKey'), false)
  invoke(tree.find(node => node.props['aria-label'] === 'New key value')!, 'onKeyDown', enter); await tick()
  assert.equal(card.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
})
test('Keys page inline errors synchronize only when needed and preserve all typed values even if sync fails', async () => {
  for (const mode of ['sync', 'sync-error', 'unrelated']) {
    const h = harness(), { component, data } = newCardComponent(h, { skill: undefined })
    h.failCreate(true, mode === 'unrelated' ? 'fake create failure' : 'KEY_REVISION_CONFLICT')
    if (mode === 'sync-error') h.failSync()
    let tree = h.render(component, data); h.flush()
    for (const [label, value] of [['Variable name', 'API_KEY'], ['Purpose', 'typed purpose'], ['New key value', 'fake-value']]) invoke(tree.find(node => node.props['aria-label'] === label)!, 'onChange', { target: { value } })
    tree = h.render(component, data); const dom = newCardDom(h, tree); h.emit('pointerdown', { target: dom.outside }); await tick()
    tree = h.render(component, data)
    assert.equal(h.calls.filter(call => call.method === 'syncUnifiedKeys').length, mode === 'unrelated' ? 0 : 1)
    for (const [label, value] of [['Variable name', 'API_KEY'], ['Purpose', 'typed purpose'], ['New key value', 'fake-value']]) assert.equal(tree.find(node => node.props['aria-label'] === label)!.props.value, value)
    assert.equal(tree.find(node => node.type === 'form')!.props['aria-busy'], false)
    const errors = tree.filter(node => node.props.role === 'alert')
    assert.equal(errors.length, 1); assert.equal(errors[0].props.className, 'key-new-error')
  }
})
test('new inline value creates once and selects through consent; extra draft adds no second variable line', async () => {
  const h = harness(); let cancelled = 0
  const { component, data } = valueComponent(h, { item: undefined, draft: true, missing: false, active: false, onCancel: () => cancelled++ })
  h.requireConsent()
  let tree = h.render(component, data)
  assert.equal(tree.find(node => node.type === 'input')!.props.placeholder, 'Paste a value and press Enter to save')
  assert.equal(tree.find(node => String(node.props.className).startsWith('key-row-handle'))!.props['data-line-env'], undefined)
  invoke(tree.find(node => node.type === 'input')!, 'onChange', { target: { value: 'fake-new-value' } })
  tree = h.render(component, data); invoke(tree.find(node => node.type === 'input')!, 'onKeyDown', enter); await tick()
  assert.equal(h.calls.filter(call => call.method === 'createUnifiedKey').length, 1)
  assert.deepEqual(h.calls.find(call => call.method === 'selectSkillKey')!.args.slice(2), ['skill', 'API_KEY', 'created'])
  assert.doesNotThrow(() => h.render(component, data))
  invoke(h.render(component, data).find(node => node.type === 'input')!, 'onKeyDown', { key: 'Escape', stopPropagation: () => undefined })
  assert.equal(cancelled, 1)
})
test('purpose saves just that description with the snapshot hash, and reloads on conflict', async () => {
  for (const conflict of [false, true]) {
    const h = harness(), input = props(); let reloaded = 0
    input.reload = async () => { reloaded++; return true }
    if (conflict) h.declarationConflict()
    const purpose = named(h.render(h.Graph, input), 'KeyPurpose')
    if (conflict) await assert.rejects(async () => invoke(purpose, 'onSave', '新的用途'))
    else assert.equal(await invoke(purpose, 'onSave', '新的用途'), true)
    const call = h.calls.find(call => call.method === 'declareSkillEnv')!
    assert.deepEqual(call.args, ['skill', [{ key: 'API_KEY', required: true, description: '新的用途' }, { key: 'OTHER_KEY', required: false }], 'hash'])
    assert.equal(reloaded, 1)
    if (conflict) assert.equal(h.render(h.Graph, input).some(node => node.props.role === 'alert'), false)
  }
})
test('purpose double-click edits, Enter/blur saves once, Esc cancels and readonly says author maintained', async () => {
  const h = harness(), purpose = named(h.render(h.Graph, props()), 'KeyPurpose'), component = purpose.type as Component
  h.reset(); let saved = ''
  const input = { ...purpose.props, onSave: async (value: string): Promise<boolean> => { saved = value; return true } }
  let tree = h.render(component, input); invoke(tree[0], 'onDoubleClick')
  tree = h.render(component, input); invoke(tree[0], 'onChange', { target: { value: 'new purpose' } })
  tree = h.render(component, input); invoke(tree[0], 'onKeyDown', enter); invoke(tree[0], 'onBlur'); await tick()
  assert.equal(saved, 'new purpose')
  tree = h.render(component, input); invoke(tree[0], 'onDoubleClick')
  tree = h.render(component, input); invoke(tree[0], 'onChange', { target: { value: 'discard' } })
  tree = h.render(component, input); invoke(tree[0], 'onKeyDown', { key: 'Escape', stopPropagation: () => undefined }); invoke(tree[0], 'onBlur'); await tick()
  assert.equal(saved, 'new purpose')
  h.reset(); tree = h.render(component, { ...input, disabled: true, title: '由作者维护' })
  assert.equal(tree[0].props.title, '由作者维护')
  invoke(tree[0], 'onDoubleClick'); assert.equal(h.render(component, { ...input, disabled: true, title: '由作者维护' })[0].type, 'button')
})
test('pointer drag selects only same-variable handles and snaps back elsewhere', async () => {
  for (const destination of ['a', 'b', 'c', null]) {
    const h = harness(), input = props()
    let tree = h.render(h.Graph, input)
    invoke(named(tree, 'KeyValueRow'), 'onDrag', { button: 0, pointerId: 1, clientX: 10, clientY: 20, preventDefault: () => undefined, currentTarget: { focus: () => undefined, setPointerCapture: () => undefined } })
    tree = h.render(h.Graph, input); h.flush()
    h.emit('pointermove', { clientX: 50, clientY: 60 }); h.frames()
    h.hit(destination ? { closest: () => ({ dataset: { keyId: destination }, disabled: false }) } : null)
    h.emit('pointerup', { clientX: 50, clientY: 60 }); await tick()
    assert.equal(h.calls.some(call => call.method === 'selectSkillKey'), destination === 'b')
    assert.equal(named(h.render(h.Graph, input), 'KeyLines').props.drag, null)
  }
})
test('SVG measures handles, coalesces scroll frames, and cleans up observers', () => {
  const h = harness(), node = named(h.render(h.Graph, props()), 'KeyLines'), component = node.type as Component
  h.reset()
  let y = 80
  const handle = { dataset: { keyId: 'a' }, getBoundingClientRect: () => ({ left: 90, top: y - 10, width: 36, height: 36 }) }
  let scroll = (): void => undefined, endY = 200
  const rightListeners = new Map<string, (event?: unknown) => void>()
  const animations: Array<{ playState: string }> = []
  const target = { dataset: { keySkillId: 'skill' }, querySelector: () => ({ getBoundingClientRect: () => ({ left: 500, top: endY, width: 16, height: 16 }) }) }
  const input = { ...node.props, area: { current: { getBoundingClientRect: () => ({ left: 10, top: 20 }) } }, column: { current: { getBoundingClientRect: () => ({ top: 40, bottom: 300 }), querySelectorAll: () => [handle], children: [], addEventListener: (name: string, cb: () => void) => { scroll = cb }, removeEventListener: () => undefined } }, skillColumn: { current: { getBoundingClientRect: () => ({ top: 40, bottom: 300 }), querySelectorAll: () => [target], getAnimations: () => animations, addEventListener: (name: string, cb: (event?: unknown) => void) => { rightListeners.set(name, cb) }, removeEventListener: () => undefined } } }
  h.render(component, input); h.flush(); h.frames()
  assert.equal(h.render(component, input).filter(node => node.type === 'path' && node.props.className !== 'key-edge-hit').length, 1, 'connections without a visible value handle draw no line')
  let path = h.render(component, input).find(node => node.type === 'path')!
  assert.match(String(path.props.d), /^M 98 68 C/)
  const rerender = { ...input, picked: 'a', drag: { keyId: 'a', envName: 'API_KEY', x: 250, y: 200 } }
  h.render(component, rerender); h.flush(); h.frames()
  assert.deepEqual(h.observations(), [4, 0], 'pick/drag renders keep the observer connected')
  const changed = { ...input, connections: (input.connections as graphHelpers.KeyGraphConnection[]).map(line => ({ ...line, state: 'consent' as const })) }
  h.render(component, changed); h.flush(); h.frames()
  assert.deepEqual(h.observations(), [4, 0], 'resolution changes remeasure through refs without rebuilding observers')
  assert.match(String(h.render(component, changed).find(node => node.type === 'path')!.props.className), /consent/)
  h.render(component, input); h.flush(); h.frames()
  y = 40; scroll(); scroll(); assert.equal(h.frameCount(), 1); h.frames()
  path = h.render(component, input).find(node => node.type === 'path')!
  assert.match(String(path.props.d), /^M 98 28 C/)
  y = -100; scroll(); h.frames()
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.d), /^M 98 20 C/)
  y = 500; scroll(); h.frames()
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.d), /^M 98 280 C/)
  endY = -100; rightListeners.get('scroll')!(); h.frames()
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.d), /498 20$/)
  rightListeners.get('transitionrun')!({ type: 'transitionrun', propertyName: 'transform', target })
  endY = 140; h.frames()
  assert.equal(h.frameCount(), 1, 'transform animation keeps measuring each frame')
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.d), /498 128$/)
  endY = 170; h.frames()
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.d), /498 158$/)
  rightListeners.get('transitionend')!({ type: 'transitionend', propertyName: 'transform', target }); h.frames()
  assert.equal(h.frameCount(), 0)
  endY = 160; rightListeners.get('key-graph-layout')!(); h.frames()
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.d), /498 148$/)
  animations.push({ playState: 'running' }); rightListeners.get('key-graph-layout')!(); h.frames()
  assert.equal(h.frameCount(), 1, 'already-running transitions are tracked even if transitionrun preceded the listener')
  animations.length = 0; h.frames(); assert.equal(h.frameCount(), 0)
  rightListeners.get('transitionrun')!({ type: 'transitionrun', propertyName: 'transform', target }); h.frames()
  rightListeners.get('transitioncancel')!({ type: 'transitioncancel', propertyName: 'transform', target }); h.frames()
  assert.equal(h.frameCount(), 0)
  Object.assign(input, { focusedEnv: 'API_KEY' })
  h.render(component, input); h.flush()
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.className), /hidden/)
  h.advance(119)
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.className), /hidden/)
  h.advance(1)
  assert.doesNotMatch(String(h.render(component, input).find(node => node.type === 'path')!.props.className), /hidden/)
  Object.assign(input, { focusedEnv: 'OTHER_KEY' }); h.render(component, input); h.flush(); h.advance(120)
  assert.match(String(h.render(component, input).find(node => node.type === 'path')!.props.className), /hidden/)
  h.reduced(); Object.assign(input, { focusedEnv: 'API_KEY' }); h.render(component, input); h.flush()
  assert.doesNotMatch(String(h.render(component, input).find(node => node.type === 'path')!.props.className), /hidden/)
  assert.equal(h.timerCount(), 0)
  h.reset(); assert.deepEqual(h.observations(), [4, 1])
})
test('highlight motion uses transform and opacity tokens and turns transitions off under reduced motion', () => {
  const css = readFileSync(new URL('../src/components/KeyValuePanel.css', import.meta.url), 'utf8')
  assert.match(css, /transition: transform var\(--dur-drawer\) var\(--ease-out\), opacity var\(--dur-glider\)/)
  assert.match(css, /translateX\(var\(--space-4\)\) scale\(\.96\)/)
  assert.match(css, /\.key-variable-card\.dimmed \{ opacity: \.4;/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.key-skill-slot[^}]+transition: none;/)
  assert.doesNotMatch(css, /transition:\s*(?:top|left)/)
})
test('finished inline card centres the variable across copy navigation and reduced motion; inline + scrolls into view', () => {
  for (const mode of ['normal', 'reduced', 'copy']) {
    const reduced = mode === 'reduced'
    const h = harness(), input = props(); if (reduced) h.reduced()
    let tree = h.render(h.Graph, input); h.flush(); invoke(tree.find(node => node.props.className === 'key-add-card')!, 'onClick')
    tree = h.render(h.Graph, input); h.flush()
    invoke(named(tree, 'KeyNewVariableCard'), 'onDone', key('created'), mode === 'copy' ? { id: 'copy', marketplaceLocalId: 'copy-native' } : undefined)
    if (mode === 'copy') { h.reset(); Object.assign(input, { focusEnvName: 'API_KEY' }); input.skill = { ...input.skill, id: 'copy', marketplaceLocalId: 'copy-native' }; tree = h.render(h.Graph, input) }
    const scrolls: unknown[] = []
    const column = tree.find(node => node.props.className === 'key-value-column')!
    refOf(column).current = { querySelectorAll: () => [{ dataset: { variable: 'API_KEY' }, scrollIntoView: (options: unknown) => scrolls.push(options) }] }
    h.render(h.Graph, input); h.flush()
    assert.deepEqual(scrolls, [{ block: 'center', behavior: reduced ? 'auto' : 'smooth' }])
    const { component, data } = valueComponent(h, { item: undefined, draft: true })
    tree = h.render(component, data); refOf(tree[0]).current = { scrollIntoView: (options: unknown) => scrolls.push(options) }; h.flush()
    assert.deepEqual(scrolls[1], { block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
  }
})
test('read-only undeclared Skill confirms a copy and stops after account switch', async () => {
  for (const switched of [false, true]) {
    const h = harness(), input = props(); input.canManage = false
    if (switched) h.switchOnDeclare()
    let tree = h.render(h.Graph, input); invoke(tree.find(node => node.props.className === 'key-add-card')!, 'onClick')
    const dialog = named(h.render(h.Graph, input), 'KeyNewVariableCard')
    h.reset(); const component = dialog.type as Component
    h.render(component, dialog.props); h.flush(); await tick()
    tree = h.render(component, dialog.props)
    const inputs = tree.filter(node => node.type === 'input')
    invoke(inputs.find(node => node.props['aria-label'] === 'Variable name')!, 'onChange', { target: { value: 'API_KEY' } }); invoke(inputs.find(node => node.props['aria-label'] === 'New key value')!, 'onChange', { target: { value: 'fake-copy-secret' } })
    tree = h.render(component, dialog.props); invoke(tree.find(node => node.type === 'form')!, 'onSubmit', { preventDefault: () => undefined }); await tick()
    assert.equal(h.calls.some(call => call.method === 'declareSkillEnv'), false, 'Enter does not implicitly authorize a personal copy')
    invoke(tree.find(node => node.props.children === 'Create personal copy and save')!, 'onClick'); await tick()
    const declaration = h.calls.find(call => call.method === 'declareSkillEnv')!
    assert.equal(declaration.args[3], true)
    assert.equal(JSON.stringify(declaration.args).includes('fake-copy-secret'), false)
    if (switched) { assert.equal(h.store.skills.length, 0); assert.equal(h.calls.some(call => ['createUnifiedKey', 'selectSkillKey', 'openSkillSheet'].includes(call.method)), false); continue }
    assert.deepEqual(h.calls.find(call => call.method === 'selectSkillKey')!.args.slice(2), ['copy-native', 'API_KEY', 'created'])
    assert.deepEqual(h.calls.find(call => call.method === 'openSkillSheet')!.args, ['copy', 'environment', 'env:API_KEY'])
  }
})

test('#663 copyableExistingKeyChoices filters owner-ready keys and supports cross-env search & same-name disambiguation', () => {
  const keys: UnifiedKey[] = [
    { ...key('k-prod', 'OPENAI_API_KEY'), maskedValue: 'sk-•••1111', tags: ['prod'], note: 'Main OpenAI' },
    { ...key('k-dev', 'OPENAI_API_KEY'), maskedValue: 'sk-•••2222', tags: ['dev'], note: 'Sandbox OpenAI' },
    { ...key('k-anthropic', 'ANTHROPIC_API_KEY'), maskedValue: 'sk-ant-•••9999', tags: ['claude'], note: 'Claude key' },
    { ...key('k-team', 'SHARED_KEY'), isOwner: false, maskedValue: 'sh-•••0000', note: 'Team shared read-only' },
    { ...key('k-unready', 'PENDING_KEY'), valueReady: false, maskedValue: 'pe-•••0000' },
    { ...key('legacy-team:t1:OLD_KEY', 'OLD_KEY'), isOwner: true, valueReady: true },
  ]
  const all = graphHelpers.copyableExistingKeyChoices(keys)
  assert.deepEqual(all.map(item => item.keyId), ['k-anthropic', 'k-dev', 'k-prod'])
  // Search across envName, tag, note, and maskedValue:
  assert.deepEqual(graphHelpers.copyableExistingKeyChoices(keys, 'anthropic').map(item => item.keyId), ['k-anthropic'])
  assert.deepEqual(graphHelpers.copyableExistingKeyChoices(keys, 'sandbox').map(item => item.keyId), ['k-dev'])
  assert.deepEqual(graphHelpers.copyableExistingKeyChoices(keys, '1111').map(item => item.keyId), ['k-prod'])
  assert.deepEqual(graphHelpers.copyableExistingKeyChoices(keys, 'team'), [])
})

test('#663 missing key row supports Use Existing Key Value flow without modifying SKILL.md', async () => {
  const h = harness()
  const sourceOwned: UnifiedKey = { ...key('src-owned', 'OPENAI_API_KEY'), maskedValue: 'sk-•••4242', tags: ['prod'], note: 'Shared across LLM skills' }
  const sourceTeam: UnifiedKey = { ...key('src-team', 'TEAM_SECRET'), isOwner: false, maskedValue: 'tm-•••9999' }
  const ctx = { ...context(), keys: [sourceOwned, sourceTeam] }
  const doneCalls: number[] = []
  const { component, data } = valueComponent(h, {
    context: ctx,
    item: undefined,
    envName: 'FAL_API_KEY',
    missing: true,
    draft: false,
    skillId: 'skill-1',
    onDone: () => { doneCalls.push(1) },
  })
  let tree = h.render(component, data)
  // Manual password input remains available alongside the reuse button.
  assert.ok(tree.find(node => node.type === 'input' && node.props.type === 'password'))
  const trigger = tree.find(node => node.type === 'button' && node.props.className === 'key-reuse-trigger')!
  assert.ok(trigger)
  invoke(trigger, 'onClick')
  tree = h.render(component, data)
  // Only the owned key appears in the picker (team-shared key excluded).
  const options = tree.filter(node => node.type === 'button' && node.props.className === 'key-reuse-option')
  assert.deepEqual(options.map(opt => opt.props['data-source-key-id']), ['src-owned'])
  // Clicking the candidate opens the confirmation dialog instead of copying immediately.
  invoke(options[0], 'onClick')
  tree = h.render(component, data)
  assert.equal(h.calls.some(call => call.method === 'createUnifiedKeyFromExisting'), false)
  const confirmBtn = tree.find(node => node.type === 'button' && node.props.className === 'btn btn-primary')!
  assert.ok(confirmBtn)
  // Confirm invokes native copy + selectSkillKey, never declareSkillEnv.
  invoke(confirmBtn, 'onClick')
  await tick()
  const copyCall = h.calls.find(call => call.method === 'createUnifiedKeyFromExisting')
  assert.ok(copyCall)
  assert.equal((copyCall.args[2] as { sourceKeyId: string; envName: string }).sourceKeyId, 'src-owned')
  assert.equal((copyCall.args[2] as { sourceKeyId: string; envName: string }).envName, 'FAL_API_KEY')
  const selectCall = h.calls.find(call => call.method === 'selectSkillKey')
  assert.ok(selectCall)
  assert.deepEqual(selectCall.args.slice(2), ['skill-1', 'FAL_API_KEY', 'copied-created'])
  assert.equal(h.calls.some(call => call.method === 'declareSkillEnv'), false, '#663 copy must never modify SKILL.md')
  assert.equal(doneCalls.length, 1)
})
