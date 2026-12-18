import type { Prisma, SkillAvatarHistory } from '@prisma/client'
import type { ChoiceTarget } from './avatar-selection.js'
import { mediaUploadKey } from './media.js'

type Tx = Prisma.TransactionClient
type HistoryImage = Pick<SkillAvatarHistory, 'url' | 'assetId' | 'source'> & { imageSha256?: string | null }

export async function usableAvatarHistoryImage(tx: Tx, image: HistoryImage): Promise<boolean> {
  if (image.url === null) return true
  if (!image.url) return false
  return !await tx.mediaAsset.findFirst({
    where: {
      AND: [
        { OR: [{ url: image.url }, ...(image.assetId ? [{ assetId: image.assetId }] : [])] },
        { OR: [{ status: { not: 'ready' } }, { visibility: { not: 'public' } }] },
      ],
    },
    select: { id: true },
  })
}

export async function rememberAvatar(tx: Tx, ownerId: string, target: ChoiceTarget, image: HistoryImage): Promise<void> {
  if (!await usableAvatarHistoryImage(tx, image)) return
  const key = { ownerId, ...target, url: image.url }
  const updated = await tx.skillAvatarHistory.updateMany({
    where: key, data: { usedAt: new Date(), ...(image.imageSha256 ? { imageSha256: image.imageSha256 } : {}) },
  })
  if (!updated.count) await tx.skillAvatarHistory.createMany({ data: { ...image, ...key }, skipDuplicates: true })
}

export async function reusableCustomAvatar(tx: Tx, ownerId: string, target: ChoiceTarget, bytes: Buffer, sha256: string,
  mimeType: string): Promise<SkillAvatarHistory | null> {
  const rows = await tx.skillAvatarHistory.findMany({ where: { ownerId, ...target, source: 'custom',
    OR: [{ imageSha256: sha256 }, { imageSha256: null }] }, orderBy: { usedAt: 'desc' } })
  for (const row of rows) {
    if (row.imageSha256 === sha256) {
      if (await usableAvatarHistoryImage(tx, row)) return row
      continue
    }
    if (!row.assetId || !row.url) continue
    // R15 operation receipts store an intent digest, not the file SHA.
    // Verify resubmitted bytes against the original immutable media key.
    const media = await tx.mediaAsset.findUnique({ where: { assetId: row.assetId, url: row.url, uploadedById: ownerId,
      purpose: 'avatar', visibility: 'public', status: 'ready', OR: [{ mimeType }, { mimeType: null }] },
      select: { id: true, ownerRef: true } })
    if (!media?.ownerRef.startsWith(`skill-avatar-operation:${ownerId}:`)) continue
    if (media.id === mediaUploadKey(bytes, {
      purpose: 'avatar', visibility: 'public', ownerRef: media.ownerRef, userId: ownerId, stageAvatarChoice: true,
    })) return row
  }
  return null
}

/** First binding is already verified and serialized with the author choice.
 * Give the author target its own IDs so an entry intent cannot cross a binding. */
export async function inheritAvatarHistory(tx: Tx, ownerId: string, entryId: string, skillId: string): Promise<void> {
  const rows = await tx.skillAvatarHistory.findMany({ where: { ownerId, entryId },
    select: { url: true, assetId: true, source: true, imageSha256: true, usedAt: true } })
  if (!rows.length) return
  const authorRows = await tx.skillAvatarHistory.findMany({ where: { ownerId, skillId, imageSha256: { not: null } },
    select: { imageSha256: true } })
  const known = new Set(authorRows.map(row => row.imageSha256))
  await tx.skillAvatarHistory.createMany({
    data: rows.filter(row => !row.imageSha256 || !known.has(row.imageSha256)).map(row => ({ ...row, ownerId, skillId })),
    skipDuplicates: true,
  })
}
