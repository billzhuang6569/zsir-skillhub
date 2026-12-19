import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import TeamShareDialog from '../../src/components/TeamShareDialog.js'
import { useStore, type LocalSkill } from '../../src/store/index.js'
import type { LibraryEntrySummary } from '../../src/lib/library-sync.js'
import { useOperationJobPolling } from '../../src/lib/use-operation-jobs.js'
import '../../src/styles/design-tokens.css'
import '../../src/styles/global.css'
import '../../src/styles/app.css'

const id = (suffix: string) => `00000000-0000-4000-8000-0000000000${suffix}`
const space = { spaceId: 'fixture', generation: 1 }
const owner = id('01'), entryId = id('02'), previous = id('03'), team = id('04'), membership = id('05')
const secondTeam = id('09'), secondMembership = id('10')
const params = new URLSearchParams(location.search)
const gitHash = 'a'.repeat(40)
const personal = { id: 'fixture', name: 'same-name', displayName: 'Original title', version: '0.1.0',
  isOwn: true, acquisitionSource: 'local', localPath: '/fixture/same-name', serverId: previous, serverOwnerId: owner,
  libraryAccountId: owner, libraryEntryId: entryId, sharedTo: {},
  versions: [{ version: '0.1.0', date: '', gitHash, isCurrent: true }],
} as LocalSkill
const unbound = { ...personal, displayName: 'Local only', libraryAccountId: undefined, libraryEntryId: undefined }
const localOnly = { ...unbound, id: 'local-only', serverId: undefined, serverOwnerId: undefined }
const missingGit = { ...localOnly, id: 'no-git', displayName: 'No saved Git', versions: [] }
const formal = { version: '0.1.0', date: '', gitHash, isCurrent: true, receiptId: id('08'), formalVersionId: id('07'), formalLabel: '0.1.0' }
const bound = { ...personal, versionStatus: 'confirmed' as const, versionReceiptId: formal.receiptId,
  formalVersionId: formal.formalVersionId, formalLabel: formal.formalLabel, versions: [formal] }
const skills = params.has('bound') ? [bound] : params.has('author') || params.has('unpublished') ? [unbound]
  : params.has('join') ? [localOnly] : params.has('batch') ? [personal, missingGit] : [personal]
const entry: LibraryEntrySummary = { entryId, name: personal.name, displayName: personal.displayName, revision: 12,
  deleted: false, localSkillId: personal.id, authorSkillId: params.has('bound') ? previous : null, sourceKind: 'local' }
let inventoryReads = 0
let releaseRead: (() => void) | undefined
const enqueues: Record<string, unknown>[] = []
const durable: Record<string, unknown>[] = []
async function invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
  if (command === 'current_space') return space
  if (command === 'library_list_entries') {
    inventoryReads++
    if (params.has('slow')) await new Promise<void>(resolve => { releaseRead = resolve })
    if (params.has('refresh') && inventoryReads === 1) throw new Error('fixture unavailable')
    return { space, userId: owner, entries: params.has('missing') ? [] : [{ ...entry, displayName: useStore.getState().skills[0].displayName }] }
  }
  if (command === 'operation_share_state') {
    if (args.skillId !== previous) throw new Error('Unexpected author asset preflight')
    return { shared: params.has('shared'), shareRevision: args.teamId === secondTeam ? 13 : 9,
      membershipId: args.teamId === secondTeam ? secondMembership : membership }
  }
  if (command === 'server_request') {
    return { space, status: 200, headers: {}, body: { kind: 'json', value: params.has('unpublished') ? []
      : [{ id: id('07'), version: '0.1.0', packageSha256: 'a'.repeat(64) }] } }
  }
  if (command === 'operation_enqueue_share') {
    enqueues.push(structuredClone(args))
    if (params.has('refused') && enqueues.length === 1) throw Error('本机操作队列正忙，请稍后重试')
    const extras = args.additionalShares as Array<{ id: string; intent: unknown }>
    for (const { id, intent } of [{ id: args.clientOperationId, intent: args.intent }, ...extras]) {
      durable.push({ clientOperationId: id, intent, phase: 'pending', receipt: null })
    }
    if (params.has('lost')) throw Error('IPC reply lost')
    return {}
  }
  if (command === 'operation_jobs') return durable
  if (command === 'plugin:event|listen') return 1
  return undefined
}
Object.assign(window, {
  __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback: () => {} },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  shareFixture: {
    enqueues, releaseRead: () => releaseRead?.(),
    rename: () => useStore.setState({ skills: skills.map((skill, i) => i ? skill : { ...skill, displayName: 'Renamed title' }) }),
    offline: () => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
      window.dispatchEvent(new Event('offline'))
    },
    switchAccount: () => useStore.setState({ currentUser: { id: id('06'), displayName: 'Other', email: 'other@example.test' } }),
  },
})
useStore.setState({
  currentUser: { id: owner, displayName: 'Owner', email: 'owner@example.test' },
  authStatus: 'authenticated', authSpace: space, activeSpace: space, spacePending: false, language: 'en', skills,
  teams: [{ id: team, name: 'Fixture team', membershipId: membership, color: 'iris', memberCount: 2,
    sharedCount: 0, credentialCount: 0, role: 'owner' },
    { id: secondTeam, name: 'Other team', membershipId: secondMembership, color: 'iris', memberCount: 2,
      sharedCount: 0, credentialCount: 0, role: 'owner' }],
  serverInfo: { status: 'ok', version: 'fixture', capabilities: [
    'teams.skill-share-pinned.v1', 'operations.receipts.v1', ...(params.has('old') ? [] : ['library.prepare-personal-share.v1']),
  ] },
  libraryEntries: { userId: owner, entries: [{ ...entry, revision: 1, authorSkillId: previous }] },
})
function Fixture() {
  useOperationJobPolling()
  const [open, setOpen] = useState(false)
  const selection = useStore(state => state.skills)
  return <><button onClick={() => setOpen(true)}>Open team sharing</button>
    {open && <TeamShareDialog skills={selection} onClose={() => setOpen(false)} />}</>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
