import { createRoot } from 'react-dom/client'
import InspectorPresence from '../../src/components/InspectorPresence.js'
import SkillDetailSheet from '../../src/components/SkillDetailSheet.js'
import type { ApiSkill, ApiSkillVersion } from '../../src/lib/api.js'
import type { LibraryEntrySummary } from '../../src/lib/library-sync.js'
import type { OperationJob } from '../../src/lib/operation-runner.js'
import { mergeApiSkill, mergeSkillSources } from '../../src/lib/skills.js'
import type { ServerRequest, UnifiedKeyContext } from '../../src/lib/tauri.js'
import { useUnifiedKeySubscription } from '../../src/lib/use-unified-keys.js'
import { useOperationJobPolling } from '../../src/lib/use-operation-jobs.js'
import { useStore, type LocalSkill, type Team } from '../../src/store/index.js'
import '../../src/styles/design-tokens.css'
import '../../src/styles/global.css'
import '../../src/styles/app.css'
import '../../src/styles/motion.css'
import '../../src/pages/TeamSharedPage.css'

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const params = new URLSearchParams(location.search)
const selfhost = params.has('selfhost')
const member = params.has('member')
const cloud = params.has('cloud')
const space = { spaceId: selfhost ? 'selfhost-fixture' : 'official', generation: 1 }
const user = { id: id(1), displayName: 'Fixture user', email: 'fixture@example.test' }
const author = member ? id(2) : user.id
const localId = 'local-review-guide'
const serverId = id(3)
const release: ApiSkillVersion = { id: id(4), skillId: serverId, version: '0.2.0', createdAt: '2026-12-19' }
const previous = { ...release, id: id(5), version: '0.1.0' }
const names = params.has('zh') ? ['产品设计', '研究团队', '工程团队'] : ['Product Design', 'Research', 'Engineering']
const teams: Team[] = names.map((name, index) => ({
  id: id(6 + index), membershipId: id(9 + index), name, color: 'iris', memberCount: 2,
  sharedCount: 1, credentialCount: 0, role: 'member',
}))
const currentTeam = teams[0]
const apiSkill: ApiSkill = {
  id: serverId, name: 'review-guide', displayName: params.has('zh') ? '设计评审指南' : 'Design Review Guide',
  description: params.has('zh') ? '为团队评审建立一致的记录和跟进流程。' : 'A shared checklist for design reviews and follow-up.',
  currentVersion: release.version, authorId: author, visibility: 'team', marketplaceStatus: 'none',
  labels: [], compatibleAgents: ['codex'], triggerScenarios: [], installCount: 2,
  createdAt: release.createdAt, updatedAt: release.createdAt,
  envDependencies: [{ key: 'DESIGN_API_KEY', required: true }],
}
const entryId = id(12)
const local: LocalSkill = {
  ...mergeApiSkill(apiSkill), id: localId, localPath: '/fixture/skills/review-guide',
  isOwn: !member, agents: { codex: 'on' }, acquisitionSource: member ? 'team' : 'local',
  version: member ? previous.version : release.version, sourceVersionId: member ? previous.id : undefined,
  sourceModifiedFiles: 0, sourcePackageReady: true,
  libraryAccountId: user.id, libraryEntryId: entryId,
  versionStatus: 'confirmed', versionReceiptId: id(13), formalVersionId: release.id, formalLabel: release.version,
  versions: [{ date: release.createdAt, version: release.version, isCurrent: true, gitHash: 'a'.repeat(40),
    receiptId: id(13), formalVersionId: release.id, formalLabel: release.version }],
}
const personalResponse: ApiSkill = { ...apiSkill, teamShares: [
  { teamId: currentTeam.id, versionId: previous.id, version: { version: previous.version } },
  { teamId: teams[1].id, versionId: release.id, version: { version: release.version } },
] }
// The team response exposes the pinned version and no private teamShares.
const teamResponse: ApiSkill = { ...apiSkill, currentVersion: previous.version, teamVersionId: previous.id }
const otherSameName: LocalSkill = { ...local, id: 'unrelated-copy', serverId: id(14), serverOwnerId: user.id, isOwn: true }
const owned = member ? [] : [personalResponse]
const skills = mergeSkillSources(cloud ? [otherSameName] : [local], owned, {
  accountUserId: user.id, selfhost, activeTeamId: currentTeam.id, membershipsValidated: true,
  teamSources: [{ teamId: currentTeam.id, skills: [teamResponse] }],
})
const teamSkill = mergeApiSkill(teamResponse, skills.find(skill => skill.serverId === serverId && skill.localPath),
  currentTeam.id, params.has('cached') ? undefined : user.id, selfhost)
const entry: LibraryEntrySummary = { entryId, name: local.name, displayName: local.displayName, revision: 1,
  deleted: false, sourceKind: member ? 'team' : 'local', localSkillId: localId, authorSkillId: member ? null : serverId }
const calls: Array<{ command: string; args: Record<string, unknown> }> = []
const requests: ServerRequest[] = []
const jobs: OperationJob[] = []
const keyContext: UnifiedKeyContext = { space, accountUserId: user.id, enabled: true, epoch: 1, local: false,
  instanceId: space.spaceId, migrationError: null, notices: [], keys: [{
    keyId: id(15), envName: 'DESIGN_API_KEY', note: '', revision: 1, owner: user, isOwner: true,
    sources: [{ kind: 'owner' }], grants: [{ id: id(16), user: null, team: currentTeam }],
    syncState: 'synced', valueReady: true, maskedValue: '••••',
  }] }
const response = (value: unknown, status = 200) => ({ space, status, headers: {}, body: { kind: 'json', value } })
let submission: unknown
async function invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
  calls.push({ command, args })
  if (command === 'current_space') return space
  if (command === 'plugin:event|listen') return 1
  if (command === 'library_list_entries') return { space, userId: user.id, entries: [entry] }
  if (command === 'get_installed_agents') return [{ key: 'codex', name: 'Codex', dir: '/fixture/codex', detected: true }]
  if (command === 'unified_key_ui_context') return keyContext
  if (['get_skill_env_source_policy', 'list_vault_keys', 'get_skill_versions'].includes(command)) return []
  if (command === 'read_skill_env_declaration') return { state: 'declared', entries: apiSkill.envDependencies,
    contentSha256: 'a'.repeat(64), reasonCode: null }
  if (command === 'operation_jobs') return jobs
  if (command === 'operation_enqueue_share') {
    const job: OperationJob = { clientOperationId: String(args.clientOperationId), intent: args.intent as OperationJob['intent'],
      phase: 'pending', receipt: null, sequence: jobs.length + 1, attempts: 0, nextAttemptAtMs: 0,
      firstDispatchAtMs: null, dispatchRevision: null, retryable: false }
    jobs.push(job)
    return job
  }
  if (command === 'create_skill_package') return { base64: 'Zml4dHVyZQ==', sha256: 'c'.repeat(64), contentHash: 'c'.repeat(64), executablePaths: [] }
  if (command === 'operation_share_state') return { shared: args.teamId !== teams[2].id, shareRevision: args.teamId === teams[2].id ? 0 : 1,
    membershipId: teams.find(team => team.id === args.teamId)?.membershipId }
  if (command === 'catalog_session_status') return { signedIn: true, user }
  if (command === 'catalog_submission_status') return null
  if (command === 'catalog_publish') return { id: id(17), status: 'submitted' }
  if (command === 'server_request') {
    const request = args.request as ServerRequest
    requests.push(request)
    switch (request.route) {
      case 'comments.list': return response([])
      case 'skills.shares.info': return response({
        versionId: previous.id, version: previous.version, packageSha256: 'b'.repeat(64), recipientCount: 2,
        contentIdentity: { contentHash: 'b'.repeat(64), executablePaths: [] },
      })
      case 'marketplace.mine': return response({ items: submission ? [{ skillId: serverId, latestSubmission: submission }] : [] })
      case 'skills.versions.list': return response([release, previous])
      case 'marketplace.submissions.create':
        submission = { id: id(17), status: 'submitted', version: release, submitterNote: 'Fixture review' }
        return response(submission, 201)
      default: return response([], 404)
    }
  }
  return undefined
}
Object.assign(window, {
  __TAURI_INTERNALS__: { invoke, transformCallback: () => 1, unregisterCallback: () => {} },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  inspectorFixture: { calls, requests, localId, serverId, releaseId: release.id, previousId: previous.id,
    switchAccount: () => useStore.setState({ currentUser: { ...user, id: id(18) } }) },
})
useStore.setState({ currentUser: user, activeSpace: space, authSpace: space, authStatus: 'authenticated',
  skills, teamSkills: { [currentTeam.id]: [teamSkill] }, teams, activeTeamId: currentTeam.id, spacePending: false,
  language: params.has('zh') ? 'zh-CN' : 'en',
  libraryEntries: { space, userId: user.id, entries: [entry] },
  serverInfo: { status: 'ok', version: 'fixture', capabilities: [
    'teams.management.v1', 'runtime.env.v1', 'skills.packages.v1',
    ...(selfhost ? [] : ['marketplace.public.v1', 'teams.skill-share-pinned.v1', 'operations.receipts.v1']),
  ], features: { ai: !selfhost, marketplace: !selfhost, avatars: !selfhost } },
})
const open = (view: 'skills' | 'team-skills'): void => {
  const state = useStore.getState()
  state.setView(view)
  state.openSkillSheet(view === 'skills' ? skills.find(skill => skill.serverId === serverId)!.id : teamSkill.id, 'profile')
}
open(params.has('team') || member || cloud ? 'team-skills' : 'skills')
function Fixture() {
  useUnifiedKeySubscription()
  useOperationJobPolling()
  const sheet = useStore(state => state.sheet)
  const visible = sheet?.kind === 'skill'
  return <div className="app-workspace skill-browser-open inspector-open"
    style={{ height: '100dvh', '--inspector-width': '340px' } as React.CSSProperties}>
    <main className="app-main" style={{ padding: 20 }}>
      <nav aria-label="Fixture entry" style={{ display: 'flex', gap: 7 }}>
        <button className="btn btn-white" onClick={() => open('skills')}>{params.has('zh') ? '我的 Skill' : 'My Skills'}</button>
        <button className="btn btn-white" onClick={() => open('team-skills')}>{params.has('zh') ? '团队共享' : 'Team Shared'}</button>
      </nav>
    </main>
    <InspectorPresence open={visible} resizer={null}>
      {visible && <SkillDetailSheet mode="workspace" skillId={sheet.skillId} tab={sheet.tab} />}
    </InspectorPresence>
  </div>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
