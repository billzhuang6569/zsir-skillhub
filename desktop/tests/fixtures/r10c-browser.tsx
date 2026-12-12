/** Browser-only fixture. Real components/CSS; the runner replaces read-only I/O with an offline cache. */
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useStore, type LocalSkill, type Team } from '../../src/store/index.js'
import TeamSharedPage from '../../src/pages/TeamSharedPage.js'
import SkillLibraryList from '../../src/components/SkillLibraryList.js'
import ScrollStableWorkspace from '../../src/components/ScrollStableWorkspace.js'
import InspectorPresence from '../../src/components/InspectorPresence.js'
import UserProfileModal from '../../src/components/UserProfileModal.js'
import VersionChip from '../../src/components/VersionChip.js'
import { SkillAvatarIcon } from '../../src/components/SkillAvatarIcon.js'
import '../../src/styles/design-tokens.css'
import '../../src/styles/global.css'
import '../../src/styles/app.css'
import '../../src/styles/motion.css'
import '../../src/components/SkillDetailSheet.css'

export const fixtureTeams: Team[] = Array.from({ length: 8 }, (_, index) => ({ id: `team-${index}`, name: index ? `Team ${index} with a long name` : 'Design Ops', color: '', role: index ? 'member' : 'owner', memberCount: 4, sharedCount: 40, credentialCount: 3 }))
export const fixtureSkills: LocalSkill[] = Array.from({ length: 40 }, (_, index) => ({
  id: `skill-${index}`, serverId: `server-${index}`, serverOwnerId: 'author', name: `skill-${String(index).padStart(2, '0')}`, displayName: `Team Skill ${index}`, description: `A real component fixture for writing and design ${index}`, category: index % 2 ? 'Design' : 'Writing', labels: ['Workflow'],
  version: '0.4.0', latestVersion: index % 3 === 0 ? '0.5.0' : '0.4.0', acquisitionVersion: '0.4.0', teamUpdateStatus: index % 3 === 0 ? 'update_available' : 'up_to_date', installCount: 100 - index, sources: [], agents: {}, installed: index % 2 === 0, isOwn: false, acquisitionSource: 'team', acquiredByUserId: 'fixture-user', teamSharedFrom: 'team-0', envDeps: [], sharedTo: {}, versions: [], compatibleAgents: [], localPath: index % 2 === 0 ? `/fixture/skill-${index}` : '', authorName: index % 2 ? 'Ada' : 'Bill', updatedAt: new Date(Date.UTC(2026, 11, 11 - index % 10)).toISOString(),
}))
useStore.setState({ currentUser: { id: 'fixture-user', email: 'fixture@example.test', displayName: 'Bill Zhuang' }, authStatus: 'authenticated', activeSpace: { spaceId: 'official', generation: 1 }, authSpace: { spaceId: 'official', generation: 1 }, spacePending: false, teams: fixtureTeams, teamsLoaded: true, activeTeamId: 'team-0', teamSkills: Object.fromEntries(fixtureTeams.map(team => [team.id, fixtureSkills])), skills: fixtureSkills, language: 'en', sheet: null })

function Fixture() {
  const sheet = useStore(state => state.sheet)
  const [profile, setProfile] = useState(false)
  const [personal, setPersonal] = useState(false)
  const open = sheet?.kind === 'skill'
  return <div className="app-shell">
    <aside style={{ width: 214, flex: 'none', padding: 18 }}>
      <b>SkillHub</b>
      <button type="button" data-test="profile" onClick={() => setProfile(true)}>Account</button>
      <button type="button" data-test="guest" onClick={() => { useStore.setState({ currentUser: null }); setProfile(true) }}>Guest</button>
      <button type="button" data-test="personal" onClick={() => { useStore.getState().closeSheet(); setPersonal(value => !value) }}>My Skills</button>
    </aside>
    <ScrollStableWorkspace layoutKey={String(open)} selectedSkillId={open ? sheet.skillId : undefined} className={`app-workspace skill-browser-open${open ? ' inspector-open' : ''}`}>
      <main className="app-main" id="main-content" tabIndex={-1}>
        {personal ? <div className="v2-page"><h1>My Skills</h1><div className="list-scroll" style={{ flex: 1, minHeight: 0 }}><SkillLibraryList skills={fixtureSkills} /></div></div> : <TeamSharedPage />}
      </main>
      <InspectorPresence open={open} resizer={null}>
        <div className="inspector" style={{ flex: 1, background: 'var(--color-surface)', padding: 16 }}>
          <button type="button" data-test="close-inspector" onClick={() => useStore.getState().closeSheet()}>Close Inspector</button>
          <SkillAvatarIcon hasUpdate size={32} /><VersionChip current="0.4.0" next="0.5.0" />
        </div>
      </InspectorPresence>
    </ScrollStableWorkspace>
    {profile && <UserProfileModal onClose={() => setProfile(false)} />}
  </div>
}

Object.assign(window, { fixtureStore: useStore })
createRoot(document.getElementById('root')!).render(<Fixture />)
