import type { LocalSkill } from '../store/index.js'
import { sameSpace, ApiError, apiCreateSkillVersion, apiGetSkillVersions, type ApiSkillVersion } from './api.js'
import { currentSpace, type SpaceHandle, createSkillPackage, getLocalSkills, inspectSkillMarkdown, libraryAuthorAsset, readSkillMd, recordSkillFormalVersion } from './tauri.js'
import { prepareAccountSkillForShare, SharePreparationUnknown, shareVersionReadbackUnknown } from './team-share-flow.js'
export { SharePreparationUnknown, type ShareVersionReceipt } from './team-share-flow.js'

/** GUI single and batch sharing use the same saved-content preparation. */
export async function prepareAccountTeamShare(skill: LocalSkill, userId: string, sessionMatches: () => boolean, space: SpaceHandle): Promise<LocalSkill> {
  const check = (): void => { if (!sessionMatches()) throw new Error('Account changed; share preparation stopped') }
  const localId = skill.marketplaceLocalId ?? skill.id
  check()
  const before = (await getLocalSkills(space)).find(item => item.id === localId)
  if (!sameSpace(space, await currentSpace())) throw new Error('Account changed; share preparation stopped')
  check()
  if (!before || before.libraryAccountId !== userId || before.libraryEntryId !== skill.libraryEntryId || before.hasWorkingCopy) throw new Error('The local copy or unsaved changes have changed. Confirm again')
  return prepareAccountSkillForShare({ skill: before, currentUserId: userId, sessionMatches,
    prepare: () => libraryAuthorAsset(localId),
    publish: async (serverId, version) => {
      check()
      const fresh = (await getLocalSkills(space)).find(item => item.id === localId)
      if (!sameSpace(space, await currentSpace())) throw new Error('Account changed; share preparation stopped')
      check()
      if (!fresh || fresh.hasWorkingCopy || fresh.version !== version || fresh.libraryAccountId !== userId || fresh.libraryEntryId !== skill.libraryEntryId) {
        throw new Error('Local content or version changed. Confirm what to share again')
      }
      const [pack, skillMd] = await Promise.all([createSkillPackage(localId), readSkillMd(localId)])
      check()
      const verified = (await getLocalSkills(space)).find(item => item.id === localId)
      const finalPack = await createSkillPackage(localId)
      if (!sameSpace(space, await currentSpace())) throw new Error('Account changed; share preparation stopped')
      check()
      if (!verified || verified.hasWorkingCopy || verified.version !== version || verified.libraryAccountId !== userId
        || verified.libraryEntryId !== skill.libraryEntryId || verified.versionReceiptId !== fresh.versionReceiptId
        || finalPack.sha256 !== pack.sha256) throw new Error('Content or account version receipt changed during packaging. Confirm again')
      const gitHash = fresh.versions.find(item => item.isCurrent)?.gitHash
      const changelog = 'Shared saved local version'
      const envDependencies = (await inspectSkillMarkdown(skillMd)).envDeclaration.entries
      check()
      let formal: ApiSkillVersion
      try {
        formal = await apiCreateSkillVersion(serverId, { version, changelog, gitHash, skillMd,
          packageBase64: pack.base64, packageSha256: pack.sha256,
          libraryVersionReceiptId: fresh.versionReceiptId,
          envDependencies,
        }, space)
      } catch (error: unknown) {
        // An explicit refusal is safe to retry after its cause is corrected.
        if (error instanceof ApiError && error.kind === 'http' && error.status !== null && error.status < 500) throw error
        const receipt = { serverId, version, packageSha256: pack.sha256, changelog, gitHash }
        if (!sessionMatches()) throw new SharePreparationUnknown('Account changed; the original account’s version preparation result needs verification', receipt)
        let versions
        try { versions = await apiGetSkillVersions(serverId, undefined, space) }
        catch { throw new SharePreparationUnknown('Version upload response was interrupted. Check the version record before retrying', receipt) }
        if (!sessionMatches()) throw new SharePreparationUnknown('Account changed; the original account’s version preparation result needs verification', receipt)
        throw shareVersionReadbackUnknown(receipt, versions)
      }
      check()
      await recordSkillFormalVersion(localId, formal.id, space, gitHash)
      check()
    },
  })
}
