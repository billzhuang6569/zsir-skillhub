import type { SpaceHandle } from './tauri.js'
/**
 * Background 「AI 分析」 jobs (#181). A click starts the job immediately; the
 * job lives in the store, not in the detail sheet, so it keeps running when the
 * user switches Skills or pages. Every job is bound to the account and space
 * that started it, to one stable author Skill (its server id) and to its own
 * job id; late results never reach another account, a deleted entry or a
 * profile the user edited in the meantime.
 *
 * Runtime dependencies are injected so the lifecycle can be tested with
 * controllable promises; the APP wires the real API, native bridge and store.
 */
import type { LocalSkill } from '../store/index.js'

export type AiAnalysisJob = {
  id: string
  /** `${accountUserId}:${serverId}` — one running analysis per account Skill. */
  key: string
  serverId: string
  accountUserId: string
  skillName: string
  startedAt: number
}

export type SkillProfileSnapshot = {
  displayName: string
  description: string
  category: string
  labels: string[]
  fitScenarios: string[]
}

/** The stored server profile the analysis expects to replace. */
export type ServerProfileSnapshot = {
  displayName: string
  description: string | null
  category: string | null
  labels: string[]
  triggerScenarios: string[]
}

export type AiAnalysisResult = {
  skill: {
    displayName: string
    description?: string | null
    category?: string | null
    labels: string[]
    triggerScenarios: string[]
  }
  analysis: { status: 'completed' | 'fallback' | 'recovered' | 'unanalysed' }
}

export type AiAnalysisNoticeKind = 'default' | 'warn' | 'error'

export function importAnalysisMessage(analysis: AiAnalysisResult['analysis'] & { queued?: boolean }): string {
  if (analysis.status === 'completed') return 'Details updated'
  if (analysis.status === 'recovered') return 'Cloud link restored'
  return analysis.queued ? 'Analyzing in the background' : 'Existing details preserved. Try analysis again later.'
}

export type AiAnalysisEnvironment = {
  currentUserId: () => string | null
  readSpace: () => SpaceHandle | null
  /** The current list entry of this account's author Skill, if it still exists. */
  findSkill: (serverId: string, accountUserId: string) => LocalSkill | undefined
  /** Registers the job; false when the same account Skill already has one. */
  beginJob: (job: AiAnalysisJob) => boolean
  endJob: (key: string, jobId: string) => void
  readLocalSkillMd: (skill: LocalSkill) => Promise<string>
  fetchSource: (serverId: string, space: SpaceHandle) => Promise<string>
  fetchServerProfile: (serverId: string, space: SpaceHandle) => Promise<ServerProfileSnapshot>
  analyze: (serverId: string, skillMd: string, expectedProfile: ServerProfileSnapshot, space: SpaceHandle) => Promise<AiAnalysisResult>
  /** Writes only the profile fields to the managed folder. */
  writeLocalProfile: (skill: LocalSkill, profile: SkillProfileSnapshot, space: SpaceHandle) => Promise<void>
  replaceSkill: (currentId: string, updated: LocalSkill) => void
  notify: (message: string, kind: AiAnalysisNoticeKind) => void
  /** Existing account read-back pass; never re-runs AI. */
  requestReadback: () => void
  isOnline: () => boolean
  newJobId: () => string
  now: () => number
}

export type AiAnalysisOutcome =
  | 'duplicate'
  | 'unavailable'
  | 'applied'
  | 'fallback'
  | 'conflict'
  | 'discarded'
  | 'missing'
  | 'partial'
  | 'failed'

export function aiAnalysisJobKey(accountUserId: string, serverId: string): string {
  return `${accountUserId}:${serverId}`
}

export function startAiAnalysisJobEntry(
  jobs: Readonly<Record<string, AiAnalysisJob>>,
  job: AiAnalysisJob,
): Record<string, AiAnalysisJob> {
  if (jobs[job.key]) return jobs as Record<string, AiAnalysisJob>
  return { ...jobs, [job.key]: job }
}

export function finishAiAnalysisJobEntry(
  jobs: Readonly<Record<string, AiAnalysisJob>>,
  key: string,
  jobId: string,
): Record<string, AiAnalysisJob> {
  if (jobs[key]?.id !== jobId) return jobs as Record<string, AiAnalysisJob>
  const next = { ...jobs }
  delete next[key]
  return next
}

export function skillProfileSnapshot(skill: Pick<LocalSkill, 'displayName' | 'description' | 'category' | 'labels' | 'fitScenarios'>): SkillProfileSnapshot {
  return {
    displayName: skill.displayName,
    description: skill.description ?? '',
    category: skill.category ?? '',
    labels: [...skill.labels],
    fitScenarios: [...(skill.fitScenarios ?? [])],
  }
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

export function sameSkillProfile(left: SkillProfileSnapshot, right: SkillProfileSnapshot): boolean {
  return left.displayName === right.displayName
    && left.description === right.description
    && left.category === right.category
    && sameList(left.labels, right.labels)
    && sameList(left.fitScenarios, right.fitScenarios)
}

/** Only the fields an analysis produces; everything else stays as the current entry has it. */
export function withAnalyzedProfile(skill: LocalSkill, profile: SkillProfileSnapshot): LocalSkill {
  return {
    ...skill,
    serverAnalysisStatus: 'completed',
    displayName: profile.displayName,
    description: profile.description,
    category: profile.category,
    labels: profile.labels,
    trigger: profile.fitScenarios.join(', '),
    fitScenarios: profile.fitScenarios,
  }
}

type TransportFailure = { kind?: unknown; status?: unknown; retryAfterSeconds?: unknown; message?: unknown }

function transportFailure(error: unknown): TransportFailure {
  return typeof error === 'object' && error !== null ? error as TransportFailure : {}
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return typeof error === 'string' && error ? error : 'Unknown error'
}

export type AiAnalysisFailure = {
  message: string
  kind: AiAnalysisNoticeKind
  /** The server may or may not have stored a result; read it back instead of re-running AI. */
  readback: boolean
  outcome: 'conflict' | 'failed'
}

export function describeAiAnalysisFailure(skillName: string, error: unknown, online: boolean): AiAnalysisFailure {
  const failure = transportFailure(error)
  const label = `“${skillName}”: `
  if (failure.kind === 'http') {
    switch (failure.status) {
      case 401: return { message: `${label}AI analysis failed. Your session expired; sign in and try again.`, kind: 'error', readback: false, outcome: 'failed' }
      case 403: return { message: `${label}AI analysis failed. Only the author can analyze this Skill.`, kind: 'error', readback: false, outcome: 'failed' }
      case 404: return { message: `${label}AI analysis failed. This Skill was not found in the cloud.`, kind: 'error', readback: true, outcome: 'failed' }
      case 409: return { message: `${label}Details have changed. Run analysis again.`, kind: 'warn', readback: true, outcome: 'conflict' }
      case 429: {
        const seconds = typeof failure.retryAfterSeconds === 'number' && failure.retryAfterSeconds > 0 ? failure.retryAfterSeconds : null
        return { message: `${label}Too many AI analysis requests. Try again ${seconds ? `in ${seconds} seconds` : 'later'}.`, kind: 'warn', readback: false, outcome: 'failed' }
      }
      default: return { message: `${label}AI analysis failed: ${errorText(error)}`, kind: 'error', readback: false, outcome: 'failed' }
    }
  }
  if (failure.kind === 'timeout') {
    return { message: `${label}AI analysis timed out. The cloud result is unconfirmed; a sync check is scheduled.`, kind: 'warn', readback: true, outcome: 'failed' }
  }
  if (failure.kind === 'network') {
    return online
      ? { message: `${label}The AI analysis connection was interrupted. The cloud result is unconfirmed; a sync check is scheduled.`, kind: 'warn', readback: true, outcome: 'failed' }
      : { message: `${label}AI analysis failed. You are offline; reconnect and try again.`, kind: 'error', readback: false, outcome: 'failed' }
  }
  return { message: `${label}AI analysis failed: ${errorText(error)}`, kind: 'error', readback: false, outcome: 'failed' }
}

function isUnauthorized(error: unknown): boolean {
  const failure = transportFailure(error)
  return failure.kind === 'http' && failure.status === 401
}

/**
 * Starts one analysis for an author Skill and resolves when it settled. The
 * caller does not need to stay mounted: all writes go through `env`.
 */
export async function runSkillAiAnalysis(
  env: AiAnalysisEnvironment,
  input: { skill: LocalSkill; serverId: string },
): Promise<AiAnalysisOutcome> {
  const accountUserId = env.currentUserId()
  const space = env.readSpace()
  const skillName = input.skill.displayName || input.skill.name
  if (!accountUserId || !space) {
    env.notify(`“${skillName}”: Sign in again to use AI analysis.`, 'error')
    return 'unavailable'
  }
  const job: AiAnalysisJob = {
    id: env.newJobId(),
    key: aiAnalysisJobKey(accountUserId, input.serverId),
    serverId: input.serverId,
    accountUserId,
    skillName,
    startedAt: env.now(),
  }
  if (!env.beginJob(job)) return 'duplicate'
  const sessionMatches = (): boolean => env.currentUserId() === accountUserId && env.readSpace() === space
  const startSkill = env.findSkill(input.serverId, accountUserId) ?? input.skill
  const startProfile = skillProfileSnapshot(startSkill)
  try {
    const [skillMd, expectedProfile] = await Promise.all([
      startSkill.localPath ? env.readLocalSkillMd(startSkill) : env.fetchSource(input.serverId, space),
      env.fetchServerProfile(input.serverId, space),
    ])
    if (!sessionMatches()) return 'discarded'
    const result = await env.analyze(input.serverId, skillMd, expectedProfile, space)
    if (!sessionMatches()) return 'discarded'
    if (result.analysis.status !== 'completed') {
      env.notify(`“${skillName}”: AI did not return valid details. Existing content was preserved; try again later.`, 'warn')
      return 'fallback'
    }
    const analyzed: SkillProfileSnapshot = {
      displayName: result.skill.displayName,
      description: result.skill.description ?? '',
      category: result.skill.category ?? '',
      labels: [...result.skill.labels],
      fitScenarios: [...result.skill.triggerScenarios],
    }
    const current = env.findSkill(input.serverId, accountUserId)
    if (!current) {
      // Removed from this list meanwhile: never resurrect it locally.
      env.notify(`“${skillName}” is no longer in the list. AI analysis results are saved only in the cloud.`, 'warn')
      return 'missing'
    }
    if (!sameSkillProfile(skillProfileSnapshot(current), startProfile)) {
      env.notify(`“${skillName}”: Details have changed. Run analysis again.`, 'warn')
      env.requestReadback()
      return 'conflict'
    }
    if (current.localPath) {
      try {
        await env.writeLocalProfile(current, analyzed, space)
      } catch (error: unknown) {
        if (!sessionMatches()) return 'discarded'
        env.notify(`“${skillName}”: Cloud updated, but local sync failed: ${errorText(error)}. Reloading.`, 'warn')
        env.requestReadback()
        return 'partial'
      }
      if (!sessionMatches()) return 'discarded'
    }
    const latest = env.findSkill(input.serverId, accountUserId)
    if (!latest) return 'missing'
    env.replaceSkill(latest.id, withAnalyzedProfile(latest, analyzed))
    env.notify(`“${analyzed.displayName || skillName}”: AI analysis complete. Details updated.`, 'default')
    return 'applied'
  } catch (error: unknown) {
    // A 401 for this very request may already have cleared the session; that
    // user is told why. Any other session change drops the result silently.
    const loggedOutByThisRequest = isUnauthorized(error) && env.readSpace() === null
    if (!sessionMatches() && !loggedOutByThisRequest) return 'discarded'
    const failure = describeAiAnalysisFailure(skillName, error, env.isOnline())
    env.notify(failure.message, failure.kind)
    if (failure.readback && sessionMatches()) env.requestReadback()
    return failure.outcome
  } finally {
    env.endJob(job.key, job.id)
  }
}
