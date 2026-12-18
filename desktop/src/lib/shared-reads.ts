import { useStore } from '../store/index.js'
import { captureSessionScope, sessionScopeMatches, type SessionScope } from './session-scope.js'
import { createReadPool } from './read-pool.js'
import { apiGetNotifications, apiGetTeamSkills, apiGetTeams } from './api.js'
import { getSkillEnvSourcePolicy, readSkillEnvDeclaration, type SpaceHandle } from './tauri.js'

const pool = createReadPool(6)
let membershipTeams: ReturnType<typeof useStore.getState>['teams'] | undefined
let membership = ''
const membershipKey = (): string => {
  const teams = useStore.getState().teams
  if (teams !== membershipTeams) {
    membershipTeams = teams
    membership = JSON.stringify(teams.map(team => [team.id, team.role, team.memberCount]).sort())
  }
  return membership
}
let watching = false

export function sharedSessionRead<T>(key: string, load: () => Promise<T>, scope: SessionScope = captureSessionScope()): Promise<T> {
  if (!watching) {
    watching = true
    let identity = JSON.stringify([captureSessionScope(), membershipKey(), useStore.getState().spacePending])
    useStore.subscribe(() => {
      const next = JSON.stringify([captureSessionScope(), membershipKey(), useStore.getState().spacePending])
      if (next !== identity) { identity = next; pool.invalidate() }
    })
  }
  const membership = membershipKey()
  return pool.read(JSON.stringify([scope, membership, key]), load,
    () => sessionScopeMatches(scope) && membership === membershipKey())
}

export const readTeamSkills = (teamId: string, space?: SpaceHandle): ReturnType<typeof apiGetTeamSkills> =>
  sharedSessionRead(`team-skills:${teamId}`, () => apiGetTeamSkills(teamId, space), { ...captureSessionScope(), space: space ?? useStore.getState().activeSpace })
export const readTeams = (space?: SpaceHandle): ReturnType<typeof apiGetTeams> =>
  sharedSessionRead('teams', () => apiGetTeams(space), { ...captureSessionScope(), space: space ?? useStore.getState().activeSpace })
export const readNotifications = (space?: SpaceHandle): ReturnType<typeof apiGetNotifications> =>
  sharedSessionRead('notifications', () => apiGetNotifications(space), { ...captureSessionScope(), space: space ?? useStore.getState().activeSpace })

const keyRevision = (): string => JSON.stringify([useStore.getState().unifiedKeys.context?.instanceId, useStore.getState().unifiedKeys.context?.epoch])
export const readEnvDeclaration = (skillId: string, revision?: string): ReturnType<typeof readSkillEnvDeclaration> =>
  sharedSessionRead(`env-declaration:${skillId}:${revision ?? ''}:${keyRevision()}`, () => readSkillEnvDeclaration(skillId))
export const readEnvPolicy = (skillId: string, account: string | null = null, includeTeams = true, revision?: string): ReturnType<typeof getSkillEnvSourcePolicy> =>
  sharedSessionRead(`env-policy:${skillId}:${account ?? ''}:${includeTeams}:${revision ?? ''}:${keyRevision()}`, () => getSkillEnvSourcePolicy(skillId, account, includeTeams))
