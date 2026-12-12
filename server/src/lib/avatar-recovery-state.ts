import { createHash } from 'node:crypto'
import type { Prisma, SkillAvatar } from '@prisma/client'
import { db } from '../db.js'
import { config } from '../config.js'
import { maskedSetting } from './server-settings.js'

export const AVATAR_RECOVERY_INTERVAL_MS = 30_000
export const AVATAR_RECOVERY_COOLDOWN_MS = 60 * 60_000
export const AVATAR_SLOW_POLL_AFTER_MS = 30 * 60_000
export const AVATAR_REVIEW_AFTER_MS = 24 * 60 * 60_000
export const AVATAR_SLOW_POLL_MS = 5 * 60_000
export const AVATAR_MAX_RECONCILIATIONS = 3
export const AVATAR_MAX_PAID_RECOVERIES = 1
export const AVATAR_HEARTBEAT_KEY = 'internal.avatar-worker.heartbeat'

/** A registered local-only task may name an account entry; its tombstone is authoritative. */
export async function avatarLocalIdentityActive(tx: Prisma.TransactionClient,
  anchor: Pick<SkillAvatar, 'ownerId' | 'skillId' | 'localSkillId'>): Promise<boolean> {
  if (anchor.skillId || !anchor.localSkillId) return true
  const entry = await tx.libraryEntry.findUnique({ where: { id: anchor.localSkillId }, select: { userId: true, deletedAt: true } })
  return !entry || (entry.userId === anchor.ownerId && entry.deletedAt === null)
}

/** Opaque configuration epoch. Neither secrets nor endpoint names enter diagnostics. */
export function avatarDependencyEpoch(): string {
  return createHash('sha256').update(JSON.stringify([
    config.SKILLHUB_PROFILE, config.SKILL_AVATARS_ENABLED, config.FAL_KEY,
    config.AI_API_KEY, config.AI_API_BASE_URL, config.AI_MODEL, config.AI_PROTOCOL,
    config.AI_MAX_CONCURRENT, config.PICEM_API_KEY, config.MEDIA_STORAGE_DIR,
    config.STORAGE_DEFAULT, config.S3_ENDPOINT, config.S3_ACCESS_KEY_ID, config.S3_SECRET_ACCESS_KEY,
    maskedSetting('ai').version, maskedSetting('fal').version, maskedSetting('ai.policy').version,
  ])).digest('hex')
}

export function avatarProgressAge(task: Pick<SkillAvatar, 'lastProgressAt' | 'submittedAt' | 'queuedAt' | 'createdAt'>, now = new Date()): number {
  return Math.max(0, now.getTime() - (task.lastProgressAt ?? task.submittedAt ?? task.queuedAt ?? task.createdAt).getTime())
}

/** Low-cardinality reasons; the original upstream error message is never persisted. */
export function avatarDependencyReason(code: string, stage: string): string | null {
  const provider = stage === 'transferring' ? 'media' : code.startsWith('fal_') ? 'fal' : 'text_ai'
  if (/not_configured|drawing_prompt_unavailable/.test(code)) return `${provider}:unconfigured`
  if (/401|403/.test(code)) return `${provider}:credentials`
  if (/402|insufficient.*quota/.test(code)) return `${provider}:balance`
  if (/429|ai_guard_/.test(code)) return `${provider}:rate_limit`
  if (/5\d\d|timeout|network|unavailable/.test(code)) return `${provider}:unavailable`
  return null
}

/** Merge timestamps atomically: simultaneous scans/steps never erase one another's evidence. */
export async function recordAvatarHeartbeat(event: 'lastScanAt' | 'lastSuccessAt'): Promise<void> {
  await db.$executeRaw`
    INSERT INTO server_settings (key, value, version, "updatedAt")
    VALUES (${AVATAR_HEARTBEAT_KEY}, jsonb_build_object(${event}::text, clock_timestamp()), 1, clock_timestamp())
    ON CONFLICT (key) DO UPDATE SET value = server_settings.value || EXCLUDED.value, "updatedAt" = clock_timestamp()`
}

export async function avatarWorkerHeartbeat(now = new Date()): Promise<Record<string, unknown>> {
  try {
    const row = await db.serverSetting.findUnique({ where: { key: AVATAR_HEARTBEAT_KEY } })
    const value = row?.value
    const evidence = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    const scan = typeof evidence.lastScanAt === 'string' ? evidence.lastScanAt : null
    const success = typeof evidence.lastSuccessAt === 'string' ? evidence.lastSuccessAt : null
    return { status: scan ? now.getTime() - Date.parse(scan) < 3 * AVATAR_RECOVERY_INTERVAL_MS ? 'ok' : 'stale' : 'unknown',
      lastCompletedScanAt: scan, lastSuccessfulProcessAt: success, sampledAt: now.toISOString() }
  } catch {
    return { status: 'unknown', reasonCode: 'HEARTBEAT_QUERY_FAILED', sampledAt: now.toISOString() }
  }
}
