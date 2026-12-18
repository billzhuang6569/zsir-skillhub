import type { LibraryEntry, Prisma, SkillCard } from '@prisma/client'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { config } from '../config.js'
import { db } from '../db.js'
import type { AttemptLimiter } from '../lib/attempt-limiter.js'
import { CardIntegrityError, readCardBytes } from '../lib/card-store.js'
import { lockSkillMutation, lockUserMutation } from '../lib/mutation-lock.js'
import { sharedPackageName } from '../lib/personal-share-name.js'
import { redactSensitiveContent } from '../lib/sensitive-content.js'
import { ensurePersonalClassification } from '../lib/scoped-taxonomy.js'
import { CatalogAuthorshipError, grantCard } from '../lib/skill-cards.js'
import { resolveSkillOperationTarget, SkillTargetError } from '../lib/skill-operation-target.js'
import { reviewSkillPackageEnv, SKILL_PACKAGE_LIMITS, SkillPackageValidationError, type SkillPackageEnvReview } from '../lib/skill-package.js'
import { requireVersion, skillHighWater, versionOrdinal, VersionPolicyError } from '../lib/version-policy.js'
import { ObjectMissingError } from '../providers/object-storage.js'
import { detectedUndeclaredKeys, userStoredPackageBytes } from './skills.js'

const Uuid = z.string().uuid().transform((value) => value.toLowerCase())
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const PrepareReceiptVersionBody = z.object({
  expectedRevision: z.number().int().min(1).max(2_147_483_647),
  expectedAuthorSkillId: Uuid,
  versionReceiptId: Uuid,
  label: z.string().regex(/^[0-9]\.[0-9]\.[0-9]$/),
  cardSha256: Sha256,
  contentHash: Sha256,
  executablePaths: z.array(z.string().min(1).max(SKILL_PACKAGE_LIMITS.maxPathBytes)).max(SKILL_PACKAGE_LIMITS.maxFiles),
}).strict()

type Intent = z.infer<typeof PrepareReceiptVersionBody>
type Request = { Params: { id: string }; Body: unknown }
const formalPointer = { id: true, skillId: true, version: true, cardSha256: true, packageSha256: true } as const
const receiptInclude = { card: true, formalVersion: { select: formalPointer } } as const
type Target = { entry: LibraryEntry; receipt: Prisma.LibraryEntryVersionGetPayload<{ include: typeof receiptInclude }> }

function cardMatches(card: SkillCard, intent: Intent): boolean {
  return card.sha256 === intent.cardSha256 && card.contentHash === intent.contentHash
    && JSON.stringify(card.executablePaths) === JSON.stringify(intent.executablePaths)
}

async function readTarget(tx: Prisma.TransactionClient, userId: string, entryId: string, intent: Intent): Promise<Target> {
  const entry = await tx.libraryEntry.findFirst({ where: { id: entryId, userId } })
  if (!entry) throw new SkillTargetError(404, 'ENTRY_NOT_FOUND')
  await resolveSkillOperationTarget(tx, userId, {
    kind: 'entry', entryId, expectedRevision: entry.revision, expectedAuthorSkillId: intent.expectedAuthorSkillId,
  })
  const receipt = await tx.libraryEntryVersion.findFirst({
    where: { id: intent.versionReceiptId, entryId },
    include: receiptInclude,
  })
  if (!receipt?.publishable || receipt.label !== intent.label) {
    throw new VersionPolicyError('VERSION_RECEIPT_MISMATCH', 'The saved version receipt cannot be published')
  }
  if (!cardMatches(receipt.card, intent) || (entry.currentVersionReceiptId === receipt.id && entry.cardSha256 !== receipt.cardSha256)) {
    throw new VersionPolicyError('VERSION_PACKAGE_MISMATCH', 'The saved package does not match the confirmed version')
  }
  const version = receipt.formalVersion
  if (version && (version.skillId !== intent.expectedAuthorSkillId || version.version !== intent.label
    || version.cardSha256 !== receipt.cardSha256 || (version.packageSha256 && version.packageSha256 !== receipt.cardSha256))) {
    throw new VersionPolicyError('VERSION_RECEIPT_MISMATCH', 'The formal version does not match the saved receipt')
  }
  const grant = await tx.cardGrant.findUnique({
    where: { userId_cardSha256: { userId, cardSha256: receipt.cardSha256 } },
    select: { reason: true },
  })
  if (grant?.reason === 'catalog') throw new CatalogAuthorshipError()
  if (!grant || (!version && grant.reason !== 'upload' && grant.reason !== 'authored')) {
    throw new VersionPolicyError('VERSION_SOURCE_UNAVAILABLE', 'The saved package is not available for author publication', 403)
  }
  if (entry.revision < intent.expectedRevision || (!version && entry.revision !== intent.expectedRevision)) {
    throw new SkillTargetError(409, 'ENTRY_CHANGED')
  }
  return { entry, receipt }
}

async function preparePackage(card: SkillCard): Promise<{ data: Buffer; sourceContent: string; env: SkillPackageEnvReview }> {
  try {
    const data = await readCardBytes(card.storageKey, card.sha256, card)
    if (data.length !== card.size) throw new CardIntegrityError('Stored card size does not match')
    const review = reviewSkillPackageEnv(data)
    return { data, sourceContent: redactSensitiveContent(review.skillMd).content, env: review.env }
  } catch (error: unknown) {
    if (error instanceof CardIntegrityError || error instanceof ObjectMissingError || error instanceof SkillPackageValidationError) {
      throw new VersionPolicyError('VERSION_PACKAGE_MISMATCH', 'The saved package is missing, damaged or invalid')
    }
    throw error
  }
}

function sameStorage(before: SkillCard, after: SkillCard): boolean {
  return before.size === after.size && before.storageKey === after.storageKey
    && before.storageProvider === after.storageProvider && before.storageNamespace === after.storageNamespace
}

function jsonArray(value: Prisma.JsonValue): Prisma.InputJsonArray {
  return Array.isArray(value) ? value : []
}

export function registerReceiptVersionPreparation(
  fastify: FastifyInstance, versionWrites: AttemptLimiter, cardDownloads: AttemptLimiter,
): void {
  fastify.post<Request>('/library/:id/prepare-receipt-version', { bodyLimit: 5 * 1024 * 1024 },
    async (request: FastifyRequest<Request>, reply: FastifyReply): Promise<FastifyReply> => {
      const body = PrepareReceiptVersionBody.safeParse(request.body)
      const id = Uuid.safeParse(request.params.id)
      if (!body.success || !id.success) return reply.badRequest('Invalid saved version preparation request')
      const session = request.verifiedAuthToken
      const userId = request.user.id
      if (!session || session.sub !== userId) return reply.unauthorized()
      const intent = body.data
      try {
        const before = await readTarget(db, userId, id.data, intent)
        const readRetryAfter = cardDownloads.consume(`card-download:${userId}`, config.LIBRARY_CARD_DOWNLOADS_PER_MINUTE, 60_000)
        if (readRetryAfter !== null) {
          return reply.header('Retry-After', String(readRetryAfter)).code(429).send({ error: 'Too many Skill downloads. Try again later.' })
        }
        const { data, sourceContent, env } = await preparePackage(before.receipt.card)
        const result = await db.$transaction(async (tx) => {
          await lockUserMutation(tx, userId)
          const user = await tx.user.findUnique({ where: { id: userId }, select: { tokenVersion: true } })
          if (user?.tokenVersion !== session.ver || (session.exp !== undefined && session.exp <= Date.now() / 1000)) {
            throw new VersionPolicyError('SESSION_REVOKED', 'Unauthorized', 401)
          }
          await lockSkillMutation(tx, intent.expectedAuthorSkillId)
          const { entry, receipt } = await readTarget(tx, userId, id.data, intent)
          if (!sameStorage(before.receipt.card, receipt.card)) {
            throw new VersionPolicyError('VERSION_PACKAGE_MISMATCH', 'The saved package location changed during preparation')
          }
          const response = { entryId: entry.id, entryRevision: entry.revision, skillId: intent.expectedAuthorSkillId,
            versionReceiptId: receipt.id, version: intent.label, cardSha256: receipt.cardSha256 }
          if (receipt.formalVersion) return { status: 200, body: { ...response, versionId: receipt.formalVersion.id } }

          const skill = await tx.skill.findUniqueOrThrow({ where: { id: intent.expectedAuthorSkillId } })
          const versions = await tx.skillVersion.findMany({ where: { skillId: skill.id }, select: {
            version: true, aliases: { select: { oldLabel: true } },
          } })
          const otherReservation = await tx.libraryEntryVersion.findFirst({ where: {
            id: { not: receipt.id }, label: intent.label, entry: { authorSkillId: skill.id },
          }, select: { id: true } })
          if (otherReservation || versions.some((row) => row.version === intent.label || row.aliases.some((alias) => alias.oldLabel === intent.label))) {
            throw new VersionPolicyError('VERSION_LABEL_CONFLICT', 'The saved label is already occupied')
          }
          const ordinal = requireVersion(intent.label)
          const current = versionOrdinal(skill.currentVersion)
          if (current === null || ordinal <= current || versions.some((row) => (versionOrdinal(row.version) ?? -1) >= ordinal)) {
            throw new VersionPolicyError('VERSION_OUT_OF_ORDER', 'The saved version would move the author version backwards')
          }
          if (versions.length >= config.SKILL_MAX_VERSIONS_PER_SKILL) {
            throw new VersionPolicyError('SKILL_VERSION_LIMIT_REACHED', 'Skill version limit reached')
          }
          if (await userStoredPackageBytes(userId, tx) + data.length > config.SKILL_MAX_STORAGE_BYTES_PER_USER) {
            throw new VersionPolicyError('SKILL_STORAGE_LIMIT_REACHED', 'Skill storage quota exceeded', 413)
          }
          const retryAfter = versionWrites.consume(userId, config.SKILL_VERSION_WRITES_PER_HOUR, 60 * 60 * 1000)
          if (retryAfter !== null) return { status: 429, retryAfter, body: { error: 'Too many version writes. Try again later.' } }

          const highWater = await skillHighWater(tx, skill.id)
          // The receipt pins content. Only declarations from that package can scope keys for this version.
          const envDependencies = env.declared
          const version = await tx.skillVersion.create({ data: {
            skillId: skill.id, version: intent.label, cardSha256: receipt.cardSha256,
            packageSha256: receipt.cardSha256, packageSize: data.length, packageData: data,
            profileSnapshotVersion: 1, skillName: sharedPackageName(skill, entry.name), displayName: skill.displayName,
            description: skill.description, sourceUrl: skill.sourceUrl, category: skill.category,
            labels: jsonArray(skill.labels), triggerScenarios: jsonArray(skill.triggerScenarios),
            compatibleAgents: jsonArray(skill.compatibleAgents), envDependencies, sourceContent,
            detectedUndeclared: detectedUndeclaredKeys(env.detected, envDependencies),
          }, select: { id: true } })
          await grantCard(tx, userId, receipt.cardSha256, 'authored', `version:${version.id}`)
          await tx.libraryEntryVersion.update({ where: { id: receipt.id }, data: { formalVersionId: version.id } })
          const updated = await tx.libraryEntry.update({ where: { id: entry.id }, data: { revision: { increment: 1 } } })
          await ensurePersonalClassification(tx, updated)
          await tx.skill.update({ where: { id: skill.id }, data: {
            currentVersion: intent.label, versionHighWater: Math.max(highWater, ordinal), sourceContent, envDependencies,
          } })
          return { status: 201, body: { ...response, entryRevision: updated.revision, versionId: version.id } }
        })
        if (result.retryAfter !== undefined) reply.header('Retry-After', String(result.retryAfter))
        return reply.code(result.status).send(result.body)
      } catch (error: unknown) {
        if (error instanceof VersionPolicyError || error instanceof SkillTargetError || error instanceof CatalogAuthorshipError) {
          return reply.code(error.statusCode).send({ code: error.code, error: error.message })
        }
        request.log.error('Saved version preparation failed')
        return reply.code(500).send({ error: 'Saved version preparation failed' })
      }
    })
}
