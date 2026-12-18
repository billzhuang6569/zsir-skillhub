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
    return { shared: params.has('shared'), shareRevision: 9, membershipId: membership }
  }
  if (command === 'server_request') {
    return { space, status: 200, headers: {}, body: { kind: 'json', value: params.has('unpublished') ? []
      : [{ id: id('07'), version: '0.1.0', packageSha256: 'a'.repeat(64) }] } }
  }
  if (command === 'operation_enqueue') { enqueues.push(structuredClone(args)); return {} }
  if (command === 'operation_jobs') return []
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
