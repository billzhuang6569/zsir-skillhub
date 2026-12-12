export type OwnedServerSkill = {
  localPath?: string
  serverId?: string
  serverOwnerId?: string
  catalogOrigin?: string
  accountSyncRequired?: boolean
}

export type TeamShareJob = {
  id: string
  teamId: string
  action: 'share' | 'unshare'
}

export type ShareVersionReceipt = { serverId: string; version: string; packageSha256: string; changelog: string; gitHash?: string }
export class SharePreparationUnknown extends Error {
  readonly receipt: ShareVersionReceipt
  constructor(message: string, receipt: ShareVersionReceipt) { super(message); this.receipt = receipt }
}

/** Public version fields cannot confirm the environment snapshot or full mutation. */
export function shareVersionReadbackUnknown(receipt: ShareVersionReceipt, versions: readonly {
  version: string; packageSha256?: string | null; changelog?: string | null; gitHash?: string | null
}[]): SharePreparationUnknown {
  const observed = versions.some(item => item.version === receipt.version && item.packageSha256 === receipt.packageSha256
    && item.changelog === receipt.changelog && (item.gitHash ?? undefined) === receipt.gitHash)
  return new SharePreparationUnknown(observed ? 'A matching version and package were found, but the full version request has not been verified. Sharing was stopped' : 'The version upload still needs verification. Sharing was stopped', receipt)
}

export function startTeamShareJob(
  jobs: Readonly<Record<string, TeamShareJob>>,
  skillId: string,
  job: TeamShareJob,
): Record<string, TeamShareJob> {
  return { ...jobs, [skillId]: job }
}

export function finishTeamShareJob(
  jobs: Readonly<Record<string, TeamShareJob>>,
  skillId: string,
  jobId: string,
): Record<string, TeamShareJob> {
  if (jobs[skillId]?.id !== jobId) return jobs
  const next = { ...jobs }
  delete next[skillId]
  return next
}

export function currentOwnedServerSkillId(
  skill: OwnedServerSkill,
  currentUserId: string,
): string | undefined {
  if (skill.accountSyncRequired || skill.catalogOrigin) return undefined
  if (skill.serverOwnerId !== currentUserId) return undefined
  return skill.serverId
}

export async function ensureCurrentAccountServerSkill<T extends OwnedServerSkill>(input: {
  skill: T
  currentUserId: string
  sync: () => Promise<T | null>
}): Promise<{ skill: T; serverId: string }> {
  if (input.skill.catalogOrigin) throw new Error('You do not have author permissions for store Skills')
  let ownedSkill = input.skill
  let serverId = currentOwnedServerSkillId(ownedSkill, input.currentUserId)

  if (!serverId) {
    const synced = await input.sync()
    if (!synced) throw new Error('This Skill has not finished syncing to your account')
    ownedSkill = synced
    serverId = currentOwnedServerSkillId(ownedSkill, input.currentUserId)
  }

  if (!serverId) throw new Error('This Skill belongs to a different account')
  return { skill: ownedSkill, serverId }
}

export async function shareSkillWithServerSync<T extends OwnedServerSkill>(input: {
  skill: T
  currentUserId: string
  teamId: string
  sync: () => Promise<T | null>
  share: (serverId: string, teamId: string) => Promise<void>
}): Promise<T> {
  const { skill: shareable, serverId } = await ensureCurrentAccountServerSkill(input)
  await input.share(serverId, input.teamId)
  return shareable
}

/** Publish a saved local version before sharing, without inventing a version label. */
export async function prepareAccountSkillForShare<T extends OwnedServerSkill & { version: string; hasWorkingCopy?: boolean }>(input: {
  skill: T
  currentUserId: string
  sessionMatches: () => boolean
  prepare: () => Promise<{ serverId: string; serverOwnerId: string; currentVersion: string; contentMatchesVersion: boolean }>
  publish: (serverId: string, version: string) => Promise<void>
}): Promise<T> {
  const check = (): void => { if (!input.sessionMatches()) throw new Error('Account changed; share preparation stopped') }
  check()
  if (input.skill.catalogOrigin) throw new Error('You do not have author permissions for store Skills')
  if (input.skill.hasWorkingCopy) throw new Error('Save or discard your changes first')
  const asset = await input.prepare()
  check()
  if (asset.serverOwnerId !== input.currentUserId) throw new Error('The author asset belongs to a different account')
  let version = asset.currentVersion
  if (!asset.contentMatchesVersion) {
    if (!input.skill.version || input.skill.version === asset.currentVersion) throw new Error('Local and cloud content differ for this version. Save a new version first')
    await input.publish(asset.serverId, input.skill.version)
    check()
    version = input.skill.version
  }
  return { ...input.skill, serverId: asset.serverId, serverOwnerId: asset.serverOwnerId, accountSyncRequired: undefined, version }
}

export async function moveLocalSkillToRecycle(input: {
  skill: OwnedServerSkill
  currentUserId?: string
  deleteRemote?: (serverId: string) => Promise<void>
  deleteLocal: () => Promise<void>
}): Promise<{ remoteWarning?: string }> {
  // Local recycle is deliberately not an account/cloud deletion operation.
  // Keep the input contract compatible with callers; never call deleteRemote.
  if (!input.skill.localPath) throw new Error('This Skill is not on this device and cannot be moved to its trash')
  await input.deleteLocal()
  return {}
}
