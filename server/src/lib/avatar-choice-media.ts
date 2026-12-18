import type { MediaAsset } from '@prisma/client'
import { db } from '../db.js'
import * as builtin from '../providers/builtin-media.js'
import * as picem from '../providers/picem-media.js'

/** A crash can leave a reservation in uploading before it records an
 * ambiguous response. Preserve the provider idempotency key in MediaAsset.id. */
export async function countUnresolvedPicemAvatarUploads(now = new Date()): Promise<number> {
  return db.mediaAsset.count({ where: {
    ownerRef: { startsWith: 'skill-avatar-operation:' }, purpose: 'avatar', visibility: 'public',
    assetId: null, storageKey: null, OR: [
      { status: 'upload_unknown' }, { status: 'uploading', createdAt: { lt: new Date(now.getTime() - 2 * 60_000) } },
    ],
  } })
}

/** Only unpublished operation uploads are eligible. Publishing atomically
 * changes staged → ready, so even an expired successful receipt cannot
 * authorize deletion of a photo used by a Skill, entry or listing. */
export async function cleanStagedAvatarUpload(): Promise<boolean> {
  const now = new Date()
  const retryAt = new Date(now.getTime() + 5 * 60_000)
  const [asset] = await db.$queryRaw<MediaAsset[]>`
    WITH candidate AS (
      SELECT m.id FROM media_assets m
      JOIN operation_receipts r ON r."ownerId" = m."uploadedById" AND r.kind = 'avatar.upload'
        AND r."clientOperationId" = split_part(m."ownerRef", ':', 3)
      WHERE m."status" IN ('staged', 'deleting', 'uploading')
        AND m."ownerRef" LIKE 'skill-avatar-operation:%'
        AND m."ownerRef" = 'skill-avatar-operation:' || r."ownerId" || ':' || r."clientOperationId"
        AND m."purpose" = 'avatar' AND m."visibility" = 'public'
        AND (m."avatarCleanupAfter" IS NULL OR m."avatarCleanupAfter" <= ${now})
        AND (m."storageKey" IS NOT NULL OR m."assetId" IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM skill_avatar_history h WHERE h."assetId" = m."assetId" OR h.url = m.url)
        AND (r."resultRef"->>'outcome' = 'conflict' OR
          (r."leaseUntil" IS NOT NULL AND r."expiresAt" <= ${now}))
      ORDER BY m."createdAt", m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
    )
    UPDATE media_assets m SET "status" = 'deleting', "avatarCleanupAfter" = ${retryAt}
    FROM candidate WHERE m.id = candidate.id RETURNING m.*
  `
  if (!asset) return false
  if (asset.storageKey) await builtin.deleteStagedAvatarObject(asset)
  else await picem.deleteStagedAvatarObject(asset)
  await db.mediaAsset.updateMany({ where: { id: asset.id, status: 'deleting' },
    data: { status: 'deleted', url: null, avatarCleanupAfter: null } })
  return true
}
