import { createRoot } from 'react-dom/client'
import SkillDetailSheet from '../../src/components/SkillDetailSheet.js'
import SkillLibraryList from '../../src/components/SkillLibraryList.js'
import SkillCard from '../../src/components/SkillCard.js'
import SidebarQuickAccess from '../../src/components/SidebarQuickAccess.js'
import InspectorPresence from '../../src/components/InspectorPresence.js'
import { MigrationProvider } from '../../src/components/MigrationActivity.js'
import { useStore, type LocalSkill } from '../../src/store/index.js'
import { setMediaContext } from '../../src/lib/media.js'
import { useSkillAvatarOperations } from '../../src/lib/skill-avatar-operations.js'
import { refreshOperationJobs, useOperationJobPolling } from '../../src/lib/use-operation-jobs.js'
import type { OperationIntent, OperationJob, OperationPayload } from '../../src/lib/operation-runner.js'
import type { SpaceHandle } from '../../src/lib/tauri.js'
import { emptyOrganizerState } from '../../src/lib/skill-organizer.js'
import { operationNotificationEntries } from '../../src/lib/notification-center.js'
import '../../src/styles/design-tokens.css'
import '../../src/styles/global.css'
import '../../src/styles/app.css'
import '../../src/styles/motion.css'

const space = { spaceId: 'selfhost-fixture', generation: 1 }
const user = { id: 'fixture-owner', email: 'owner@example.test', displayName: 'Owner' }
const params = new URLSearchParams(location.search)
const surfaces = params.has('surfaces')
const imported = params.has('imported')
const localAvatarId = '00000000-0000-4000-8000-000000000864'
const entryId = '00000000-0000-4000-8000-000000000865'
const serverBase = 'https://fixture.example.test/skillhub'
const cacheKey = `fixture-avatar:${space.spaceId}:${user.id}`
const setMediaSpace = (instanceSpace: SpaceHandle): void => setMediaContext({ spaceId: instanceSpace.spaceId,
  serverBase, allowedImageHosts: ['images.example.test'], instanceSpace })
const avatar = (name: string) => name === 'a' || name === 'b'
  ? `/media/${name.repeat(2)}/${name.repeat(64)}.png`
  : `https://images.example.test/${name}.png`
const item = (index: number, name: string | null) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  url: name === null ? null : avatar(name), current: index === 1,
})
const a = item(1, 'a'), b = item(2, 'b')
const initialItems = [a, b, item(3, 'c'), item(4, 'd'), item(5, 'e'), item(6, null)]
let items = initialItems
let selectionRevision = 4
const skill = {
  id: 'fixture-skill', name: 'history-fixture', displayName: 'Avatar history fixture',
  serverId: imported ? undefined : 'fixture-author', serverOwnerId: user.id, serverAccessValidatedForUserId: user.id,
  isOwn: true, acquisitionSource: 'local', avatarAccountUserId: imported ? undefined : user.id,
  avatarUrl: imported ? null : params.has('restart') ? sessionStorage.getItem(cacheKey) : a.url,
  avatarSelectionRevision: imported ? undefined : 4, avatarSource: 'custom', avatarStatus: imported ? 'none' : 'ready',
  localPath: surfaces || imported ? '/fixture/history-fixture' : '', addedByAccountId: user.id,
  avatarLocalId: imported ? localAvatarId : undefined,
  version: '1.0.0', latestVersion: '1.0.0', installCount: 0, installed: false,
  description: 'Deterministic avatar fixture.', sources: [], agents: {},
  envDeps: [], versions: [], triggerScenarios: [], sharedTo: {}, labels: [], compatibleAgents: [],
} as LocalSkill
const storeSkill: LocalSkill = { ...skill, id: 'market:fixture-author', acquisitionSource: 'marketplace',
  displayName: 'Catalog fixture', avatarUrl: b.url, catalogOrigin: 'https://catalog.example.test' }
const installedStoreSkill: LocalSkill = { ...storeSkill, id: 'installed-store', displayName: 'Installed Store fixture' }
const abilities = ['skills.avatars.v1', 'media.picem.v1', 'skills.avatar-selection.v1', 'operations.receipts.v1']
const historyCapability = 'skills.avatar-history.v1'
const requests: Array<{ route: string; params: Record<string, string> }> = []
const enqueues: Array<{ intent: OperationIntent; clientOperationId: string; payload?: OperationPayload }> = []
const jobs: OperationJob[] = []
const draftKey = 'qa-local-avatar-draft'
if (imported && params.has('draftRestart')) {
  const remembered = sessionStorage.getItem(draftKey)
  if (remembered) jobs.push(JSON.parse(remembered))
}
const bindImport = (publishList: boolean, authorSkillId: string | null = null): void => {
  const state = useStore.getState()
  state.setSkills(state.skills.map(item => item.id === skill.id ? {
    ...item, libraryEntryId: entryId, libraryAccountId: user.id, serverId: authorSkillId ?? undefined,
  } : item))
  if (!publishList) return
  state.setLibraryEntries({ userId: user.id, space, entries: [{
    entryId, name: skill.name, displayName: skill.displayName, revision: authorSkillId ? 2 : 1,
    deleted: false, localSkillId: skill.id, sourceKind: 'local', serverSkillId: authorSkillId, authorSkillId,
  }] })
  const draft = jobs.find(job => job.attentionReason === 'avatarBindingRequired')
  if (draft) {
    draft.phase = 'pending'
    draft.attentionReason = null
    draft.boundAvatarTarget = { type: 'libraryEntry', entryId, entryRevision: 1, authorSkillId }
    refreshOperationJobs()
  }
}
let releaseJobs: (() => void) | undefined
const bootJobs = params.has('cold')
  ? new Promise<void>(resolve => {
    releaseJobs = resolve
    jobs.push({ clientOperationId: '00000000-0000-4000-8000-000000000100',
      intent: { type: 'selectAvatarHistory', target: { type: 'author', skillId: 'fixture-author' }, expectedRevision: 4, historyId: b.id },
      phase: 'pending', receipt: null, sequence: 0, attempts: 0, nextAttemptAtMs: 0, firstDispatchAtMs: null,
      dispatchRevision: null, retryable: false })
  })
  : Promise.resolve()
let readBarrier: (() => void) | undefined
let delayHistory = false
function settle(nextId = b.id, phase: 'complete' | 'needsAttention' = 'complete'): void {
  const picked = items.find(row => row.id === nextId)
  if (!picked) throw new Error('Unknown fixture avatar')
  const last = jobs.at(-1)
  if (!last) throw new Error('No operation to settle')
  selectionRevision++
  items = [picked, ...items.filter(row => row.id !== nextId)].map((row, index) => ({ ...row, current: index === 0 }))
  jobs[jobs.length - 1] = { ...last, phase, attentionReason: phase === 'needsAttention' ? 'conflict' : null, receipt: {
    clientOperationId: last.clientOperationId,
    result: { current: { avatarUrl: picked.url, avatarStatus: picked.url === null ? 'none' : 'ready',
      avatarSource: picked.url === null ? 'generated' : 'custom', selectionRevision, restorePending: false } },
  } }
  refreshOperationJobs()
}
const switchAccount = (id: string): void => useStore.setState({ currentUser: { ...user, id } })
const setServer = (supportsHistory: boolean, queued = true): void => useStore.setState({
  serverInfo: { status: 'ok', version: 'fixture', capabilities: [...(queued ? abilities : abilities.slice(0, 2)), ...(supportsHistory ? [historyCapability] : [])] },
})
async function invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
  if (command === 'current_space') return space
  if (command === 'current_media_space') return { space, serverBase, mediaKey: space.spaceId }
  if (command === 'cache_skill_avatar') {
    if (args.accountUserId === user.id && typeof args.avatarUrl === 'string' && args.avatarUrl.startsWith(`${serverBase}/media/`)) {
      sessionStorage.setItem(cacheKey, args.avatarUrl)
    }
    return
  }
  if (command === 'operation_jobs') { await bootJobs; return [...jobs] }
  if (command === 'operation_avatar_identity') return localAvatarId
  if (command === 'operation_avatar_preview') {
    const data = sessionStorage.getItem(`${draftKey}:${args.clientOperationId}`)
    return data ? { mimeType: 'image/jpeg', imageBase64: data } : null
  }
  if (command === 'operation_enqueue') {
    const queued = args as (typeof enqueues)[number]
    enqueues.push(queued)
    const job: OperationJob = { clientOperationId: queued.clientOperationId, intent: queued.intent,
      phase: 'pending', receipt: null, sequence: enqueues.length, attempts: 0, nextAttemptAtMs: 0,
      firstDispatchAtMs: null, dispatchRevision: null, retryable: false }
    if (job.intent.type === 'setAvatar' && job.intent.target.type === 'local' && queued.payload?.type === 'avatar') {
      job.phase = 'needsAttention'
      job.attentionReason = 'avatarBindingRequired'
      sessionStorage.setItem(draftKey, JSON.stringify(job))
      sessionStorage.setItem(`${draftKey}:${job.clientOperationId}`, queued.payload.imageBase64)
    }
    jobs.push(job)
    return job
  }
  if (command === 'pick_avatar_source') {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 256
    const context = canvas.getContext('2d')!
    context.fillStyle = '#366f9b'
    context.fillRect(0, 0, 256, 256)
    return { mimeType: 'image/png', dataBase64: canvas.toDataURL().split(',')[1], width: 256, height: 256 }
  }
  if (command === 'server_request') {
    const request = args.request as (typeof requests)[number]
    requests.push(request)
    if (request.route === 'skill-avatars.history.get') {
      const value = { selectionRevision, items }
      if (delayHistory) await new Promise<void>(resolve => { readBarrier = resolve })
      return { space, status: 200, headers: {}, body: { kind: 'json', value } }
    }
    return { space, status: 200, headers: {}, body: { kind: 'json', value: [] } }
  }
  if (command === 'plugin:event|listen') return 1
  return []
}
Object.assign(window, {
  __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback: () => {},
    convertFileSrc: (path: string) => `/fixture-images/${path.split('/').at(-1)?.replace(/^([ab])\1{63}\.png$/, '$1.png')}` },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  historyQA: { requests, enqueues, settle, switchAccount, setServer, setMediaSpace, space, a, b, initialItems,
    bindImport, jobs, refreshOperationJobs,
    noticeIds: () => operationNotificationEntries(jobs, true, () => ({ skill: skill.name })).map(notice => notice.id),
    replaceLocalIdentity: () => useStore.getState().setSkills(useStore.getState().skills.map(item => ({ ...item,
      avatarLocalId: '00000000-0000-4000-8000-000000000866' }))),
    releaseJobs,
    setEmpty: () => { items = [] }, setDelay: () => { delayHistory = true },
    releaseRead: () => { delayHistory = false; readBarrier?.() },
    setLanguage: (language: 'en' | 'zh-CN') => useStore.getState().setLanguage(language),
  },
})
setMediaSpace(space)
const organizer = emptyOrganizerState()
organizer.quickAccess.items = [skill, installedStoreSkill].map(({ id }) => ({ kind: 'skill', ref: `local:${id}` }))
useStore.setState({ currentUser: user, authStatus: 'authenticated', activeSpace: space, authSpace: space, spacePending: false,
  ...(imported ? { libraryEntries: { space, userId: user.id, entries: [] } } : {}),
  skills: surfaces ? [skill, installedStoreSkill] : [skill], organizer, organizerAccount: user.id,
  language: 'en', view: 'skills', isLoadingSkills: false })
setServer(true)
function Fixture() {
  useOperationJobPolling()
  useSkillAvatarOperations(true)
  const skills = useStore(state => state.skills)
  return <MigrationProvider><div className="app-shell">{surfaces && <section className="fixture-surfaces">
    <SidebarQuickAccess />
    <SkillLibraryList skills={skills} />
    <SkillCard skill={skills[0]} />
    <SkillCard skill={storeSkill} context="marketplace" />
  </section>}<InspectorPresence open resizer={null}>
    <SkillDetailSheet skillId={skill.id} tab="profile" mode="workspace" />
  </InspectorPresence></div></MigrationProvider>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
