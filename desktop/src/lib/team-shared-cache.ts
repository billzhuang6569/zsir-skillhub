import type { ApiSkill, ApiTeam } from './api.ts'
import { displayClassification, isClassification } from './taxonomy.ts'

/**
 * Last team list and team Skill responses per space + account (#629), shown
 * while the next refresh runs. Display only: rows rebuilt from it carry no
 * server-access validation, so every action still waits for a fresh grant.
 */
export const TEAM_SHARED_CACHE_VERSION = 1
const KEY_PREFIX = `yitan-skillhub.team-shared-cache.v${TEAM_SHARED_CACHE_VERSION}:`

export type TeamSharedCache = {
  version: typeof TEAM_SHARED_CACHE_VERSION
  /** Time of the last refresh in which every list loaded. */
  savedAt: number
  teams: ApiTeam[]
  teamSkills: Record<string, ApiSkill[]>
}

export type CacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function browserCacheStorage(): CacheStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function teamSharedCacheKey(spaceId: string, userId: string): string {
  return `${KEY_PREFIX}${JSON.stringify([spaceId, userId])}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasStringId(value: unknown): boolean {
  return isRecord(value) && typeof value.id === 'string'
}

function isTeam(value: unknown): value is ApiTeam {
  return hasStringId(value) && isRecord(value) && typeof value.name === 'string' && (value.role === 'owner' || value.role === 'member')
}

function isSkill(value: unknown): value is ApiSkill {
  return hasStringId(value) && isRecord(value) && typeof value.name === 'string' && typeof value.currentVersion === 'string'
    && Array.isArray(value.labels)
    && (value.teamClassification === undefined || value.teamClassification === null || isClassification(value.teamClassification))
}

export function readTeamSharedCache(storage: CacheStorage | null, spaceId: string, userId: string): TeamSharedCache | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(teamSharedCacheKey(spaceId, userId))
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || value.version !== TEAM_SHARED_CACHE_VERSION || typeof value.savedAt !== 'number'
      || !Array.isArray(value.teams) || !value.teams.every(isTeam) || !isRecord(value.teamSkills)) return null
    const teamSkills: Record<string, ApiSkill[]> = {}
    for (const team of value.teams) {
      const skills = value.teamSkills[team.id]
      if (skills === undefined) continue
      if (!Array.isArray(skills) || !skills.every(isSkill)) return null
      teamSkills[team.id] = skills
    }
    return { version: TEAM_SHARED_CACHE_VERSION, savedAt: value.savedAt, teams: value.teams, teamSkills }
  } catch {
    return null
  }
}

/** Display fields only; anything else the Server adds (e.g. an author's email) is never written. */
function displayTeam(team: ApiTeam): ApiTeam {
  return { id: team.id, name: team.name, description: team.description, color: team.color, avatarUrl: team.avatarUrl,
    role: team.role, memberCount: team.memberCount, sharedCount: team.sharedCount, credentialCount: team.credentialCount }
}

function displaySkill(skill: ApiSkill): ApiSkill {
  return {
    analysisStatus: skill.analysisStatus, enrichmentPending: skill.enrichmentPending, id: skill.id, name: skill.name,
    displayName: skill.displayName, avatarUrl: skill.avatarUrl, avatarStatus: skill.avatarStatus, description: skill.description,
    sourceUrl: skill.sourceUrl, category: skill.category, labels: skill.labels, triggerScenarios: skill.triggerScenarios,
    teamClassification: skill.teamClassification ? displayClassification(skill.teamClassification) : skill.teamClassification,
    compatibleAgents: skill.compatibleAgents, envDependencies: skill.envDependencies, currentVersion: skill.currentVersion,
    teamVersionId: skill.teamVersionId, changelog: skill.changelog, installCount: skill.installCount, authorId: skill.authorId,
    visibility: skill.visibility, marketplaceStatus: skill.marketplaceStatus, createdAt: skill.createdAt, updatedAt: skill.updatedAt,
    author: skill.author ? { id: skill.author.id, displayName: skill.author.displayName, avatarUrl: skill.author.avatarUrl } : undefined,
    teamShares: skill.teamShares, sharedBy: skill.sharedBy, sharedAt: skill.sharedAt,
  }
}

export function writeTeamSharedCache(storage: CacheStorage | null, spaceId: string, userId: string, cache: Omit<TeamSharedCache, 'version'>): void {
  if (!storage) return
  const teamSkills = Object.fromEntries(cache.teams.flatMap(team => cache.teamSkills[team.id] ? [[team.id, cache.teamSkills[team.id].map(displaySkill)]] : []))
  const key = teamSharedCacheKey(spaceId, userId)
  try {
    storage.setItem(key, JSON.stringify({ version: TEAM_SHARED_CACHE_VERSION, savedAt: cache.savedAt, teams: cache.teams.map(displayTeam), teamSkills }))
  } catch {
    // Never leave an older list behind (it could still show a revoked Skill); losing the instant first paint is fine.
    clearTeamSharedCache(storage, spaceId, userId)
  }
}

export function clearTeamSharedCache(storage: CacheStorage | null, spaceId: string, userId: string): void {
  try {
    storage?.removeItem(teamSharedCacheKey(spaceId, userId))
  } catch {
    // Nothing to clean up when storage is unavailable.
  }
}

/**
 * Next cache after a refresh: fresh lists replace their team, revoked teams
 * become empty, unreachable teams keep what was shown before.
 */
export function nextTeamSharedCache(
  previous: TeamSharedCache | null,
  teams: ApiTeam[],
  results: Record<string, ApiSkill[] | 'revoked' | 'failed'>,
  now: number,
): Omit<TeamSharedCache, 'version'> {
  const teamSkills: Record<string, ApiSkill[]> = {}
  for (const team of teams) {
    const result = results[team.id]
    if (result === 'revoked') teamSkills[team.id] = []
    else if (Array.isArray(result)) teamSkills[team.id] = result
    else if (previous?.teamSkills[team.id]) teamSkills[team.id] = previous.teamSkills[team.id]
  }
  const complete = teams.every(team => results[team.id] !== 'failed' && results[team.id] !== undefined)
  return { savedAt: complete ? now : previous?.savedAt ?? 0, teams, teamSkills }
}

export function cacheUpdatedLabel(savedAt: number, now: number): string {
  const saved = new Date(savedAt)
  const today = new Date(now)
  const time = `${String(saved.getHours()).padStart(2, '0')}:${String(saved.getMinutes()).padStart(2, '0')}`
  return saved.toDateString() === today.toDateString() ? time : `${saved.getMonth() + 1}/${saved.getDate()} ${time}`
}
