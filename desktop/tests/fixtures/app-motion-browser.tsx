/** Real pages and Inspector, deterministic read-only native/server transport. */
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useStore, type LocalSkill, type Team, type View } from '../../src/store/index.js'
import SkillsPage from '../../src/pages/SkillsPage.js'
import TeamSharedPage from '../../src/pages/TeamSharedPage.js'
import AgentsPage from '../../src/pages/AgentsPage.js'
import TeamsPage from '../../src/pages/TeamsPage.js'
import MarketplacePage from '../../src/pages/MarketplacePage.js'
import SettingsPage from '../../src/pages/SettingsPage.js'
import SkillDetailSheet from '../../src/components/SkillDetailSheet.js'
import ScrollStableWorkspace from '../../src/components/ScrollStableWorkspace.js'
import InspectorPresence from '../../src/components/InspectorPresence.js'
import UserProfileModal from '../../src/components/UserProfileModal.js'
import MotionPresence from '../../src/components/MotionPresence.js'
import { MigrationProvider } from '../../src/components/MigrationActivity.js'
import { useTabEntry } from '../../src/components/MotionPanel.js'
import type { TaxonomyDefinitionDto, SkillClassificationDto, TaxonomyPatchOperation, ClassificationPatchRequest } from '../../src/lib/taxonomy.js'
import '../../src/styles/design-tokens.css'
import '../../src/styles/global.css'
import '../../src/styles/app.css'
import '../../src/styles/motion.css'

const r13Fixture = new URLSearchParams(location.search).has('r13')
const user = { id: 'fixture-user', email: 'fixture@example.test', displayName: 'Bill Zhuang' }
const space = { spaceId: 'official', generation: 1 }
const teams: Team[] = Array.from({ length: 3 }, (_, index) => ({ id: `team-${index}`, name: `Motion Team ${index}`, color: '#5558C6', role: index ? 'member' : 'owner', memberCount: 3, sharedCount: 40, credentialCount: 0 }))
const skills: LocalSkill[] = Array.from({ length: 40 }, (_, index) => ({
  id: `skill-${index}`, libraryEntryId: `skill-${index}`, libraryAccountId: user.id, serverId: `server-${index}`, serverOwnerId: 'author', name: `skill-${String(index).padStart(2, '0')}`, displayName: `Skill ${index}`, description: `Writing and design workflow ${index}`, category: ['AI', 'Development', 'Writing', 'Other'][index % 4], labels: ['Workflow'], triggerScenarios: [],
  version: '0.4.0', latestVersion: index % 3 === 0 ? '0.5.0' : '0.4.0', acquisitionVersion: '0.4.0', teamUpdateStatus: index % 3 === 0 ? 'update_available' : 'up_to_date', installCount: 100 - index, sources: [], agents: { claude: 'on' }, installed: index % 2 === 0, isOwn: false, acquisitionSource: 'team', acquiredByUserId: user.id, teamSharedFrom: 'team-0', envDeps: [], sharedTo: {}, versions: [], compatibleAgents: [], localPath: index % 2 === 0 ? `/fixture/skill-${index}` : '', authorName: index % 2 ? 'Ada' : 'Bill', updatedAt: '2026-12-11T00:00:00Z',
}))
if (r13Fixture) {
  for (const skill of skills.slice(0, 2)) Object.assign(skill, { isOwn: true, serverOwnerId: user.id, acquisitionSource: 'own', teamSharedFrom: undefined })
  skills[0].envDeps = [{ key: 'FAL_KEY', description: 'Image generation', required: true }]
}
const agents = (r13Fixture ? ['claude', 'codex', 'cursor', 'gemini'] : ['claude', 'codex']).map(key => ({ key, name: ({ claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini CLI' } as Record<string, string>)[key], installed: true, detected: key !== 'gemini', detectionState: key === 'gemini' ? 'missing' : 'detected', skillsStatus: 'ready', dir: `/fixture/${key}`, skillRootConfirmed: true, detectionStatus: 'installed', skillCount: 40 }))
const deployments = { generation: 1, devicePolicy: { autoEnableMode: 'library_only', defaultAgents: [] }, rows: agents.flatMap(agent => skills.map(skill => ({ assetKey: `${agent.key}:${skill.id}`, skillId: skill.id, agentKey: agent.key, slot: skill.name, intent: 'enabled', state: 'active', error: null }))) }
const entries = { userId: user.id, space, entries: skills.map(skill => ({ entryId: skill.id, name: skill.name, displayName: skill.displayName, revision: 1, deleted: false, localSkillId: skill.id, serverSkillId: skill.serverId, sourceKind: skill.isOwn ? 'own' : 'team' })) }
const apiSkills = skills.map(skill => ({ ...skill, id: skill.serverId, authorId: skill.serverOwnerId, author: { id: skill.serverOwnerId, displayName: skill.authorName }, currentVersion: skill.latestVersion, envDependencies: skill.envDeps, visibility: skill.isOwn ? 'private' : 'team', marketplaceStatus: 'none', createdAt: skill.updatedAt, teamShares: teams.map(team => ({ teamId: team.id, version: { version: skill.latestVersion } })) }))
const storeSkills = apiSkills.map(skill => ({ ...skill, slug: skill.name, author: { id: 'author', displayName: 'Ada' }, version: { id: skill.id, version: skill.currentVersion, publishedAt: skill.createdAt, packageSha256: 'fixture' }, downloadCount: 100, badges: ['featured'], publishedAt: skill.createdAt }))

const taxonomyFixture = new URLSearchParams(location.search).has('taxonomy') || r13Fixture
const makeTaxonomy = (teamId?: string): TaxonomyDefinitionDto => ({ scopeId: teamId ?? 'personal', ownerType: teamId ? 'team' : 'user', ownerId: teamId ?? user.id, taxonomyVersion: 1, catalogRevision: 1, allowAiNewTags: true, aiConfigured: false, updatedAt: '2026-12-12T00:00:00Z', categories: ['Development', 'Writing', 'Other'].map((name, index) => ({ id: `category-${index}`, name, position: index, presetKey: null, origin: 'manual' })), tags: [{ id: 'tag-0', name: 'Workflow', position: 0, presetKey: null, origin: 'manual' }] })
const taxonomies: Record<string, TaxonomyDefinitionDto> = { personal: makeTaxonomy(), ...Object.fromEntries(teams.map(team => [team.id, makeTaxonomy(team.id)])) }
const classify = (index: number, teamId?: string): SkillClassificationDto => ({ scopeId: teamId ?? 'personal', ownerType: teamId ? 'team' : 'user', ...(teamId ? { teamId, skillId: `server-${index}` } : { entryId: `skill-${index}` }), category: { id: `category-${index % 3}`, name: ['Development', 'Writing', 'Other'][index % 3], retired: false, presetKey: null }, tags: [{ id: 'tag-0', name: 'Workflow', presetKey: null }], categorySource: 'ai', tagsSource: 'ai', status: 'ready', appliedTaxonomyVersion: 1, targetTaxonomyVersion: 1, manualRevision: 0, resultRevision: 1, lastError: null, updatedAt: '2026-12-12T00:00:00Z' })
const classifications: Record<string, Record<string, SkillClassificationDto>> = Object.fromEntries(['personal', ...teams.map(team => team.id)].map(key => [key, Object.fromEntries(skills.map((_, index) => [key === 'personal' ? `skill-${index}` : `server-${index}`, classify(index, key === 'personal' ? undefined : key)]))]))
const requests: Array<{ path: string; method: string; body: unknown }> = []
const fixtureApi = (path: string, options: { method?: string; body?: unknown } = {}): unknown => {
  requests.push({ path, method: options.method ?? 'GET', body: options.body })
  const teamMatch = path.match(/\/teams\/([^/]+)/), scope = teamMatch?.[1] ?? 'personal'
  const applyTaxonomy = (operations: TaxonomyPatchOperation[]): void => {
    const definition = taxonomies[scope]
    for (const operation of operations) {
      if (operation.type === 'createCategory') definition.categories.push({ id: operation.id!, name: operation.name, origin: 'manual', position: definition.categories.length, presetKey: null })
      if (operation.type === 'renameCategory') definition.categories = definition.categories.map(item => item.id === operation.id ? { ...item, name: operation.name } : item)
      if (operation.type === 'retireCategory') definition.categories = definition.categories.filter(item => item.id !== operation.id)
      if (operation.type === 'reorderCategories') definition.categories = operation.orderedIds.map(id => definition.categories.find(item => item.id === id)!)
      if (operation.type === 'createTag') definition.tags.push({ id: operation.id!, name: operation.name, origin: 'manual', position: definition.tags.length, presetKey: null })
      if (operation.type === 'retireTag') definition.tags = definition.tags.filter(item => item.id !== operation.id)
      if (operation.type === 'renameTag') definition.tags = definition.tags.map(item => item.id === operation.id ? { ...item, name: operation.name } : item)
      if (operation.type === 'setAllowAiNewTags') definition.allowAiNewTags = operation.value
    }
    definition.catalogRevision++
  }
  if (path.includes('/taxonomy')) { if (options.method === 'PATCH') applyTaxonomy((options.body as { operations: TaxonomyPatchOperation[] }).operations); return { taxonomy: taxonomies[scope], canEdit: scope === 'personal' || scope === 'team-0' } }
  if (path.includes('/classifications?')) return { taxonomyVersion: 1, catalogRevision: taxonomies.personal.catalogRevision, items: Object.values(classifications.personal), nextCursor: null }
  if (path.endsWith('/classification')) {
    const id = path.split('/').at(-2)!, item = classifications[scope][id]
    if (options.method === 'PATCH') {
      const patch = options.body as ClassificationPatchRequest
      if (patch.category?.mode === 'manual') { const category = taxonomies[scope].categories.find(item => item.id === (patch.category as { id: string }).id)!; item.category = { id: category.id, name: category.name, retired: false, presetKey: null }; item.categorySource = 'manual' }
      if (patch.tags?.mode === 'manual') { item.tags = taxonomies[scope].tags.filter(tag => (patch.tags as { ids: string[] }).ids.includes(tag.id)).map(tag => ({ id: tag.id, name: tag.name, presetKey: null })); item.tagsSource = 'manual' }
      item.manualRevision++
    }
    return { classification: item, canEdit: scope === 'personal' || scope === 'team-0' }
  }
  if (path.endsWith('/management')) { const body = options.body as { profile: Partial<Team>; taxonomy?: { operations: TaxonomyPatchOperation[] } }; Object.assign(teams.find(team => team.id === scope)!, body.profile); if (body.taxonomy) applyTaxonomy(body.taxonomy.operations); return { team: teams.find(team => team.id === scope), taxonomy: taxonomies[scope] } }
  if (path === '/api/teams') return teams
  if (/\/teams\/[^/]+$/.test(path)) { const team = teams.find(team => path.endsWith(team.id)) ?? teams[0]; return { ...team, updatedAt: '2026-12-12T00:00:00Z', ownerId: user.id, owner: user, members: [{ userId: user.id, role: 'owner', user }] } }
  if (r13Fixture && path.match(/\/skills\/[^/]+\/versions$/)) return [{ id: 'release-1', version: '0.4.0', changelog: 'Current release', createdAt: '2026-12-12T00:00:00Z' }, { id: 'release-0', version: '0.3.0', changelog: 'Previous stable release', createdAt: '2026-11-11T00:00:00Z' }]
  if (r13Fixture && path.endsWith('/submissions') && options.method === 'POST') return { id: 'submission-1', status: 'submitted', version: { id: 'release-1', version: '0.4.0' } }
  if (path.startsWith('/api/skills')) return path.includes('scope=team') ? apiSkills.filter(skill => !r13Fixture || !skill.isOwn).map(skill => taxonomyFixture ? { ...skill, teamClassification: classifications[new URL(path, location.origin).searchParams.get('teamId') ?? 'team-0'][skill.id] } : skill) : r13Fixture ? apiSkills.filter(skill => skill.isOwn) : []
  if (path.includes('/marketplace/home')) return { total: 40, categories: [{ id: 'ai', slug: 'ai', name: 'AI' }], topics: [], popularKind: 'recommended', popular: storeSkills.slice(0, 5), latest: storeSkills.slice(0, 5) }
  if (path.includes('/marketplace/categories')) return { items: [{ id: 'ai', slug: 'ai', name: 'AI' }] }
  if (path.includes('/marketplace/trending')) return { range: 'week', items: storeSkills.slice(0, 5) }
  if (path.includes('/marketplace/stats')) return { totalSkills: 40, totalInstalls: 100, totalAuthors: 3 }
  if (path.includes('/marketplace/mine')) return { items: storeSkills.slice(0, 2).map(skill => ({ skillId: skill.id, skill, listing: null, latestSubmission: null })) }
  if (/\/marketplace\??/.test(path)) return { items: storeSkills, categories: ['AI', 'Writing'], total: 40, page: 1, pageSize: 40 }
  return []
}
const commands: string[] = []
const commandArgs: { command: string; args: Record<string, unknown> }[] = []
const config = { failKeySharing: false, noPersonalKeys: false }
const fixtureInvoke = async (command: string, args: Record<string, unknown> = {}): Promise<unknown> => {
  commands.push(command)
  commandArgs.push({ command, args })
  if (r13Fixture && command === 'plugin:app|version') return '0.36.0'
  if (r13Fixture && command === 'get_skill_env_source_policy') return args.skillId === 'skill-0' && !config.noPersonalKeys ? [{ key: 'FAL_KEY', valid: true, required: true, resolution: { state: 'configured', keyId: 'personal-fal', source: 'owner' }, effective: { kind: 'personal' }, source: 'vault', options: [] }] : []
  if (r13Fixture && command === 'list_vault_keys') return [{ keyId: 'personal-fal', key: 'FAL_KEY', aliases: [], usedBySkills: [{ id: 'skill-0', name: 'skill-00', inUse: true }], allowedSkills: ['skill-0'], overrideSkills: [], variant: null }]
  if (r13Fixture && command === 'put_team_key') { if (config.failKeySharing) throw new Error('Team permission denied'); return { key: 'FAL_KEY' } }
  if (r13Fixture && command === 'deployment_set_policy') { deployments.devicePolicy = args.policy as typeof deployments.devicePolicy; return args.policy }

  if (command === 'current_space') return space
  if (command === 'pick_and_upload_avatar') return { url: 'https://fixture.invalid/staged-avatar.jpg' }
  if (command === 'get_local_skills') return skills
  if (command === 'get_local_skill') return skills.find(skill => skill.id === args.skillId) ?? null
  if (command === 'get_installed_agents') return agents
  if (command === 'get_unmanaged_agent_skills') return skills.slice(0, 4).map((skill, index) => ({ ...skill, libraryEntryId: undefined, libraryAccountId: undefined, id: `unmanaged-${skill.id}`, name: `unmanaged-${skill.name}`, sources: [{ agentKey: 'claude', agentName: 'Claude Code', entryName: `unmanaged-${skill.name}` }], localPath: `/fixture/unmanaged/${index === 3 ? 'very-long-group-folder/'.repeat(12) : ''}${skill.name}` }))
  if (command === 'deployment_snapshot' || command === 'deployment_reconcile') return deployments
  if (command === 'library_list_entries') return entries
  if (command === 'library_sync_status') return { userId: user.id, lastRun: null }
  if (command === 'read_skill_md') return '# Fixture Skill\nA deterministic read-only fixture.'
  if (command === 'get_skill_version_state') return { highWater: 4, pending: false, versions: [] }
  if (command === 'get_key_vault_settings') return { autoAllowOwnSkills: false }
  if (command === 'list_env_backups') return { count: 0, bytes: 0, path: '/fixture/backups' }
  if (command === 'get_runtime_cli_status') return { managed: r13Fixture, ready: true, commandPath: '/fixture/skillhub', ...(r13Fixture ? { pathGuidance: { message: 'Add ~/.local/bin to PATH to invoke skillhub directly from any terminal', command: 'export PATH="$HOME/.local/bin:$PATH"' } } : {}) }
  if (command === 'get_runtime_cli_storage') return { currentBytes: 36700160, reclaimableBytes: 0, reclaimableCount: 0, totalBytes: 36700160, copies: [], warnings: [] }
  if (command === 'check_shell_integration') return false
  if (command === 'current_media_space') return { space, serverBase: 'https://fixture.invalid', mediaKey: 'fixture' }
  if (command === 'catalog_session_status') return { authenticated: true, user, state: 'authenticated' }
  if (command === 'local_storage_overview') return { generation: 1, total: 0, verifiedCleanable: 0, quarantined: 0, sizes: { sources: 0, projections: 0, trash: 0, backups: 0, other: 0 }, accounts: [], quarantines: [] }
  if (command === 'auth_state') return { user, space, authenticated: true }
  return []
}
Object.assign(window, { fixtureApi, fixtureInvoke, fixtureCommands: commands, fixtureCommandArgs: commandArgs, fixtureConfig: config, fixtureRequests: requests, fixtureSkills: skills, fixtureStore: useStore, fixtureTaxonomies: taxonomies, fixtureClassifications: classifications })
useStore.setState({ currentUser: user, authStatus: 'authenticated', activeSpace: space, authSpace: space, spacePending: false, serverInfo: { status: 'ok', version: 'fixture', capabilities: ['teams.management.v1', 'skills.library-sync.v1', 'marketplace.public.v1', 'runtime.env.v1'], features: { marketplace: true, ai: false, avatars: false } }, teams, teamsLoaded: true, activeTeamId: teams[0].id, teamSkills: Object.fromEntries(teams.map(team => [team.id, r13Fixture ? skills.filter(skill => !skill.isOwn) : skills])), skills, language: 'en', sheet: null, agentCapabilities: agents, agentDetectionStatus: 'success', deployments, libraryEntries: entries, isLoadingSkills: false })
if (taxonomyFixture) useStore.setState(state => ({ organizerAccount: 'fixture-user', serverInfo: { ...state.serverInfo!, capabilities: [...state.serverInfo!.capabilities!, 'skills.scoped-taxonomy.v1'] } }))
const views: View[] = ['skills', 'team-skills', 'agents', 'teams', 'marketplace', 'settings']
function Fixture() {
  const view = useStore(state => state.view)
  const sheet = useStore(state => state.sheet)
  const [profile, setProfile] = useState(false)
  const entry = useTabEntry(views.indexOf(view))
  const open = sheet?.kind === 'skill'
  return <div className="app-shell"><aside style={{ width: 190, flex: 'none', padding: 16 }}>
    {views.map(next => <button type="button" data-nav={next} key={next} onClick={() => useStore.getState().setView(next)}>{next}</button>)}
    <button type="button" data-test="account" onClick={() => setProfile(true)}>Account</button>
  </aside><ScrollStableWorkspace layoutKey={`${view}:${open}`} selectedSkillId={open ? sheet.skillId : undefined} className={`app-workspace skill-browser-open${open ? ' inspector-open' : ''}`}>
    <main className={`app-main ${entry.className}`} data-motion-phase={entry.phase} id="main-content" tabIndex={-1}>
      {view === 'skills' && <SkillsPage />}{view === 'team-skills' && <TeamSharedPage />}{view === 'agents' && <AgentsPage />}{view === 'teams' && <TeamsPage />}{view === 'marketplace' && <MarketplacePage />}{view === 'settings' && <SettingsPage />}
    </main>
    <InspectorPresence open={open} resizer={null}>{open && <SkillDetailSheet skillId={sheet.skillId} tab={sheet.tab} mode="workspace" />}</InspectorPresence>
  </ScrollStableWorkspace><MotionPresence>{profile && <UserProfileModal onClose={() => setProfile(false)} />}</MotionPresence></div>
}
declare const __REACT300_REPRO__: boolean
if (__REACT300_REPRO__) useStore.setState({ view: 'team-skills' })
createRoot(document.getElementById('root')!).render(<MigrationProvider>{__REACT300_REPRO__ ? <SkillDetailSheet skillId="skill-0" tab="profile" mode="workspace" /> : <Fixture />}</MigrationProvider>)
