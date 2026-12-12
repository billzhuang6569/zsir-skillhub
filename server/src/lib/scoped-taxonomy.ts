import { createHash, randomUUID } from 'node:crypto'
import { Prisma, type LibraryEntry, type TaxonomyScope, type SkillClassification } from '@prisma/client'
import { z } from 'zod'
import { db } from '../db.js'
import { aiStatus } from './ai-settings.js'
import { CATEGORY_LIST, SKILL_LABEL_CATALOG } from './taxonomy-presets.js'
import { lockSkillTeamMutation, lockTeamMutation, lockUserMutation } from './mutation-lock.js'

export type TaxonomyOwner = { userId: string; teamId?: never } | { teamId: string; userId?: never }
export type TaxonomyOrigin = 'preset' | 'manual' | 'ai'
export type ClassificationSource = 'ai' | 'manual'
export type ClassificationStatus = 'pending' | 'processing' | 'ready' | 'failed' | 'waiting_dependency' | 'parked'
export type TaxonomyCategoryDto = { id: string; name: string; position: number; presetKey: string | null; origin: 'preset' | 'manual' }
export type TaxonomyTagDto = Omit<TaxonomyCategoryDto, 'origin'> & { origin: TaxonomyOrigin }
export type TaxonomyDefinitionDto = {
  scopeId: string; ownerType: 'user' | 'team'; ownerId: string; taxonomyVersion: number; catalogRevision: number
  allowAiNewTags: boolean; aiConfigured: boolean; categories: TaxonomyCategoryDto[]; tags: TaxonomyTagDto[]; updatedAt: string
}
export type SkillClassificationDto = {
  scopeId: string; ownerType: 'user' | 'team'; entryId?: string; teamId?: string; skillId?: string
  category: { id: string | null; name: string; retired: boolean; presetKey: string | null } | null
  tags: { id: string; name: string; presetKey: string | null }[]
  categorySource: ClassificationSource; tagsSource: ClassificationSource; status: ClassificationStatus
  appliedTaxonomyVersion: number; targetTaxonomyVersion: number; manualRevision: number; resultRevision: number
  lastError: string | null; updatedAt: string
}

export class TaxonomyError extends Error {
  constructor(readonly statusCode: number, readonly code: string, readonly snapshot?: { taxonomy: TaxonomyDefinitionDto } | { classification: SkillClassificationDto }) {
    super(code)
  }
}

export function normalizeTaxonomyName(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ')
}
export const taxonomyNameKey = (name: string): string => normalizeTaxonomyName(name).toLowerCase()
const Name = z.string().max(256).transform(normalizeTaxonomyName).refine(v => [...v].length >= 1 && [...v].length <= 32, 'Name must have 1–32 characters')
const Id = z.string().min(1).max(128)
const Position = z.number().int().min(0).max(100_000)
export const TaxonomyPatch = z.object({
  baseCatalogRevision: z.number().int().min(1), mutationId: z.string().max(128).optional(),
  operations: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('createCategory'), id: Id.optional(), name: Name, position: Position.optional() }).strict(),
    z.object({ type: z.literal('renameCategory'), id: Id, name: Name }).strict(),
    z.object({ type: z.literal('retireCategory'), id: Id }).strict(),
    z.object({ type: z.literal('reorderCategories'), orderedIds: z.array(Id).max(64) }).strict(),
    z.object({ type: z.literal('createTag'), id: Id.optional(), name: Name }).strict(),
    z.object({ type: z.literal('renameTag'), id: Id, name: Name }).strict(),
    z.object({ type: z.literal('retireTag'), id: Id }).strict(),
    z.object({ type: z.literal('setAllowAiNewTags'), value: z.boolean() }).strict(),
  ])).max(500),
}).strict()
export const ClassificationPatch = z.object({
  baseManualRevision: z.number().int().min(0), baseResultRevision: z.number().int().min(0),
  category: z.discriminatedUnion('mode', [z.object({ mode: z.literal('manual'), id: Id }).strict(), z.object({ mode: z.literal('auto') }).strict()]).optional(),
  tags: z.discriminatedUnion('mode', [z.object({ mode: z.literal('manual'), ids: z.array(Id).max(8).refine(ids => new Set(ids).size === ids.length) }).strict(), z.object({ mode: z.literal('auto') }).strict()]).optional(),
}).strict()
export type TaxonomyPatchRequest = z.infer<typeof TaxonomyPatch>
export type TaxonomyPatchOperation = TaxonomyPatchRequest['operations'][number]
export type ClassificationPatchRequest = z.infer<typeof ClassificationPatch>

export async function lockTaxonomyScope(tx: Prisma.TransactionClient, scopeId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "taxonomy_scopes" WHERE "id" = ${scopeId} FOR UPDATE`
}

// Caller owns User/Team mutation lock when invoked from a business write.
// The unique owner + upsert serializes first creation, including all presets.
export async function ensureTaxonomyScope(tx: Prisma.TransactionClient, owner: TaxonomyOwner): Promise<TaxonomyScope> {
  const where = owner.userId ? { userId: owner.userId } : { teamId: owner.teamId! }
  const existing = await tx.taxonomyScope.findUnique({ where })
  if (existing) return existing
  const scope = await tx.taxonomyScope.upsert({ where, update: {}, create: {
    ...owner, categories: { create: CATEGORY_LIST.map((name, position) => ({ name, nameKey: taxonomyNameKey(name), position, presetKey: name, origin: 'preset' })) },
    tags: { create: SKILL_LABEL_CATALOG.map((name, position) => ({ name, nameKey: taxonomyNameKey(name), position, presetKey: name, origin: 'preset' })) },
    cursors: { create: [{ scanKind: owner.userId ? 'entries' : 'shares' }, { scanKind: 'dispatch' }] },
  } })
  return scope
}

export async function taxonomyDto(tx: Prisma.TransactionClient, scopeId: string): Promise<TaxonomyDefinitionDto> {
  const scope = await tx.taxonomyScope.findUniqueOrThrow({ where: { id: scopeId }, include: {
    categories: { where: { retiredAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] },
    tags: { where: { retiredAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }] },
  } })
  const item = (v: { id: string; name: string; position: number; presetKey: string | null; origin: string }): TaxonomyTagDto => ({
    id: v.id, name: v.name, position: v.position, presetKey: v.presetKey, origin: v.origin as TaxonomyOrigin,
  })
  return {
    scopeId: scope.id, ownerType: scope.userId ? 'user' : 'team', ownerId: scope.userId ?? scope.teamId!,
    taxonomyVersion: scope.taxonomyVersion, catalogRevision: scope.catalogRevision, allowAiNewTags: scope.allowAiNewTags,
    aiConfigured: aiStatus().configured, categories: scope.categories.map(v => item(v) as TaxonomyCategoryDto), tags: scope.tags.map(item), updatedAt: scope.updatedAt.toISOString(),
  }
}

// All operations are evaluated in memory first; retire-last + create-replacement
// works in either order, and any validation failure rolls the entire transaction back.
export async function patchTaxonomy(tx: Prisma.TransactionClient, scopeId: string, patch: TaxonomyPatchRequest): Promise<TaxonomyDefinitionDto> {
  await lockTaxonomyScope(tx, scopeId)
  const before = await taxonomyDto(tx, scopeId)
  if (before.catalogRevision !== patch.baseCatalogRevision) throw new TaxonomyError(409, 'TAXONOMY_CONFLICT', { taxonomy: before })
  const categories = await tx.taxonomyCategory.findMany({ where: { scopeId } })
  const tags = await tx.taxonomyTag.findMany({ where: { scopeId } })
  const categoryMap = new Map(categories.map(v => [v.id, { ...v }]))
  const tagMap = new Map(tags.map(v => [v.id, { ...v }]))
  let allowAiNewTags = before.allowAiNewTags
  for (const op of patch.operations) {
    if (op.type === 'setAllowAiNewTags') { allowAiNewTags = op.value; continue }
    if (op.type === 'reorderCategories') {
      const active = [...categoryMap.values()].filter(v => !v.retiredAt)
      if (op.orderedIds.length !== active.length || new Set(op.orderedIds).size !== active.length || op.orderedIds.some(id => !categoryMap.has(id) || categoryMap.get(id)!.retiredAt)) throw new TaxonomyError(400, 'INVALID_TAXONOMY_ORDER')
      op.orderedIds.forEach((id, position) => { categoryMap.get(id)!.position = position })
      continue
    }
    const map = op.type.endsWith('Category') ? categoryMap : tagMap
    if (op.type === 'createCategory' || op.type === 'createTag') {
      const id = op.id ?? randomUUID()
      const existing = map.get(id)
      // A repeated explicit ID is harmless only when the same active item exists.
      if (existing) {
        if (existing.retiredAt || existing.name !== op.name) throw new TaxonomyError(409, 'TAXONOMY_NAME_CONFLICT')
        continue
      }
      map.set(id, { id, scopeId, name: op.name, nameKey: taxonomyNameKey(op.name), position: op.type === 'createCategory' ? op.position ?? map.size : map.size, presetKey: null, origin: 'manual', retiredAt: null, createdAt: new Date() })
    } else {
      const current = map.get(op.id)
      if (!current || current.retiredAt) throw new TaxonomyError(404, 'TAXONOMY_ITEM_NOT_FOUND')
      if (op.type === 'renameCategory' || op.type === 'renameTag') {
        if (current.name !== op.name) { current.name = op.name; current.nameKey = taxonomyNameKey(op.name); current.presetKey = null; current.origin = 'manual' }
      } else { current.retiredAt = new Date(); current.origin = 'manual' }
    }
  }
  const activeCategories = [...categoryMap.values()].filter(v => !v.retiredAt)
  const activeTags = [...tagMap.values()].filter(v => !v.retiredAt)
  if (!activeCategories.length) throw new TaxonomyError(400, 'LAST_CATEGORY_REQUIRED')
  if (activeCategories.length > 64 || activeTags.length > 200) throw new TaxonomyError(400, 'TAXONOMY_LIMIT_EXCEEDED')
  for (const active of [activeCategories, activeTags]) if (new Set(active.map(v => v.nameKey)).size !== active.length) throw new TaxonomyError(409, 'TAXONOMY_NAME_CONFLICT')
  const meaning = (values: typeof categories): string => JSON.stringify(values.map(v => [v.id, v.name, Boolean(v.retiredAt)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
  const semantic = allowAiNewTags !== before.allowAiNewTags || meaning(categories) !== meaning([...categoryMap.values()]) || meaning(tags) !== meaning([...tagMap.values()])
  const changed = semantic || categories.some(v => v.position !== categoryMap.get(v.id)!.position)
  if (!changed) return before
  // Retire first so replacing a retired name in this same transaction is legal.
  for (const v of categories) if (categoryMap.get(v.id)!.retiredAt) await tx.taxonomyCategory.update({ where: { id: v.id }, data: { retiredAt: categoryMap.get(v.id)!.retiredAt, origin: 'manual' } })
  for (const v of tags) if (tagMap.get(v.id)!.retiredAt) await tx.taxonomyTag.update({ where: { id: v.id }, data: { retiredAt: tagMap.get(v.id)!.retiredAt, origin: 'manual' } })
  // Stage changed keys so atomic name swaps cannot hit the partial unique index.
  for (const v of categories) if (!v.retiredAt && categoryMap.get(v.id)!.nameKey !== v.nameKey) await tx.taxonomyCategory.update({ where: { id: v.id }, data: { nameKey: `staging:${randomUUID()}` } })
  for (const v of tags) if (!v.retiredAt && tagMap.get(v.id)!.nameKey !== v.nameKey) await tx.taxonomyTag.update({ where: { id: v.id }, data: { nameKey: `staging:${randomUUID()}` } })
  for (const v of categoryMap.values()) {
    if (categories.some(old => old.id === v.id)) await tx.taxonomyCategory.update({ where: { id: v.id }, data: { name: v.name, nameKey: v.nameKey, position: v.position, presetKey: v.presetKey, origin: v.origin, retiredAt: v.retiredAt } })
    else await tx.taxonomyCategory.create({ data: v })
  }
  for (const v of tagMap.values()) {
    if (tags.some(old => old.id === v.id)) await tx.taxonomyTag.update({ where: { id: v.id }, data: { name: v.name, nameKey: v.nameKey, position: v.position, presetKey: v.presetKey, origin: v.origin, retiredAt: v.retiredAt } })
    else await tx.taxonomyTag.create({ data: v })
  }
  // Retired manual categories preserve their old display bucket until recomputed.
  await tx.skillClassification.updateMany({ where: { scopeId, categoryId: { in: [...categoryMap.values()].filter(v => v.retiredAt).map(v => v.id) }, categorySource: 'manual' }, data: { categorySource: 'ai', manualRevision: { increment: 1 }, resultRevision: { increment: 1 }, leaseToken: null, leaseUntil: null, classificationStatus: 'pending' } })
  const retiredAssignments = await tx.classificationTag.findMany({ where: { scopeId, tagId: { in: [...tagMap.values()].filter(v => v.retiredAt).map(v => v.id) } }, select: { classificationId: true } })
  if (retiredAssignments.length) await tx.skillClassification.updateMany({ where: { id: { in: retiredAssignments.map(v => v.classificationId) } }, data: { resultRevision: { increment: 1 } } })
  await tx.classificationTag.deleteMany({ where: { scopeId, tagId: { in: [...tagMap.values()].filter(v => v.retiredAt).map(v => v.id) } } })
  const updated = await tx.taxonomyScope.update({ where: { id: scopeId }, data: { allowAiNewTags, taxonomyVersion: { increment: semantic ? 1 : 0 }, catalogRevision: { increment: 1 } } })
  if (semantic) await tx.taxonomyReconcileCursor.updateMany({ where: { scopeId }, data: { targetVersion: updated.taxonomyVersion, afterKey: null, completedAt: null, leaseUntil: null } })
  return taxonomyDto(tx, scopeId)
}

type PersonalInput = Pick<LibraryEntry, 'id' | 'userId' | 'cardSha256' | 'name' | 'profile' | 'deletedAt' | 'sourceKind'>
function profileText(profile: Prisma.JsonValue, field: string): string {
  return profile && typeof profile === 'object' && !Array.isArray(profile) && typeof profile[field] === 'string' ? profile[field] as string : ''
}
export const taxonomyInputKey = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(['taxonomy-input-v1', ...parts])).digest('hex')
export function personalInputKey(entry: PersonalInput): string {
  return taxonomyInputKey([entry.cardSha256, entry.name, profileText(entry.profile, 'displayName'), profileText(entry.profile, 'description')])
}

const resetTarget = { classificationStatus: 'pending', retryCount: 0, nextRetryAt: null, leaseUntil: null, leaseToken: null, lastError: null, dependencyEpoch: null } as const

export async function ensurePersonalClassification(tx: Prisma.TransactionClient, entry: PersonalInput, restored = false): Promise<SkillClassification | null> {
  if (entry.deletedAt) return null
  const scope = await ensureTaxonomyScope(tx, { userId: entry.userId })
  await lockTaxonomyScope(tx, scope.id)
  const freshScope = await tx.taxonomyScope.findUniqueOrThrow({ where: { id: scope.id } })
  const inputKey = personalInputKey(entry)
  const existing = await tx.skillClassification.findUnique({ where: { entryId: entry.id } })
  if (existing) {
    if (restored || existing.targetInputKey !== inputKey || existing.targetTaxonomyVersion !== freshScope.taxonomyVersion) return tx.skillClassification.update({ where: { id: existing.id }, data: { ...resetTarget, targetInputKey: inputKey, targetTaxonomyVersion: freshScope.taxonomyVersion } })
    return existing
  }
  // A newly acquired team copy starts independently, with no team/author bucket.
  const legacy = entry.sourceKind === 'team' ? '' : profileText(entry.profile, 'category')
  const category = legacy ? await tx.taxonomyCategory.findFirst({ where: { scopeId: scope.id, retiredAt: null, nameKey: taxonomyNameKey(legacy) } }) : null
  return tx.skillClassification.create({ data: { scopeId: scope.id, userId: entry.userId, entryId: entry.id, targetInputKey: inputKey, targetTaxonomyVersion: freshScope.taxonomyVersion, categoryId: category?.id, legacyCategoryName: category ? null : legacy || null } })
}

export async function teamInput(tx: Prisma.TransactionClient, teamId: string, skillId: string): Promise<{ inputKey: string; versionId: string; sourceContent: string | null; cardSha256: string | null; displayName: string; description: string | null; category: string | null } | null> {
  const share = await tx.skillTeamShare.findFirst({ where: { teamId, skillId, team: { dissolvedAt: null }, skill: { deletedAt: null } }, include: { skill: { select: { currentVersion: true } } } })
  if (!share) return null
  const version = await tx.skillVersion.findFirst({ where: { skillId, ...(share.versionId ? { id: share.versionId } : { version: share.skill.currentVersion }) } })
  if (!version) return { inputKey: taxonomyInputKey([teamId, skillId, share.versionId, 'missing-version']), versionId: '', sourceContent: null, cardSha256: null, displayName: '', description: null, category: null }
  return { inputKey: taxonomyInputKey([version.id, version.cardSha256, version.packageSha256, version.sourceContent, version.displayName, version.description]), versionId: version.id, sourceContent: version.sourceContent, cardSha256: version.cardSha256, displayName: version.displayName ?? version.skillName ?? '', description: version.description, category: version.category }
}

export async function ensureTeamClassification(tx: Prisma.TransactionClient, teamId: string, skillId: string): Promise<SkillClassification | null> {
  const input = await teamInput(tx, teamId, skillId)
  if (!input) return null
  const scope = await ensureTaxonomyScope(tx, { teamId })
  await lockTaxonomyScope(tx, scope.id)
  const freshScope = await tx.taxonomyScope.findUniqueOrThrow({ where: { id: scope.id } })
  const existing = await tx.skillClassification.findUnique({ where: { skillId_teamId: { skillId, teamId } } })
  if (existing) {
    if (existing.targetInputKey !== input.inputKey || existing.targetTaxonomyVersion !== freshScope.taxonomyVersion) return tx.skillClassification.update({ where: { id: existing.id }, data: { ...resetTarget, targetInputKey: input.inputKey, targetTaxonomyVersion: freshScope.taxonomyVersion } })
    return existing
  }
  const category = input.category ? await tx.taxonomyCategory.findFirst({ where: { scopeId: scope.id, retiredAt: null, nameKey: taxonomyNameKey(input.category) } }) : null
  return tx.skillClassification.create({ data: { scopeId: scope.id, teamId, skillId, targetInputKey: input.inputKey, targetTaxonomyVersion: freshScope.taxonomyVersion, categoryId: category?.id, legacyCategoryName: category ? null : input.category } })
}

export const classificationInclude = { category: true, tags: { include: { tag: true } }, personalScope: true, teamScope: true } as const
export type ClassificationRow = Prisma.SkillClassificationGetPayload<{ include: typeof classificationInclude }>
export function classificationDto(row: ClassificationRow): SkillClassificationDto {
  const scope = row.personalScope ?? row.teamScope
  return {
    scopeId: row.scopeId, ownerType: row.userId ? 'user' : 'team', ...(row.entryId ? { entryId: row.entryId } : { teamId: row.teamId!, skillId: row.skillId! }),
    category: row.category ? { id: row.category.id, name: row.category.name, retired: Boolean(row.category.retiredAt), presetKey: row.category.presetKey }
      : row.legacyCategoryName ? { id: null, name: row.legacyCategoryName, retired: true, presetKey: null } : null,
    tags: row.tags.filter(v => !v.tag.retiredAt).map(v => ({ id: v.tagId, name: v.tag.name, presetKey: v.tag.presetKey })).sort((a, b) => a.id.localeCompare(b.id)),
    categorySource: row.categorySource as ClassificationSource, tagsSource: row.tagsSource as ClassificationSource, status: row.classificationStatus as ClassificationStatus,
    appliedTaxonomyVersion: row.appliedTaxonomyVersion, targetTaxonomyVersion: Math.max(row.targetTaxonomyVersion, scope?.taxonomyVersion ?? 0),
    manualRevision: row.manualRevision, resultRevision: row.resultRevision, lastError: row.lastError, updatedAt: row.updatedAt.toISOString(),
  }
}
export async function getClassificationDto(tx: Prisma.TransactionClient, id: string): Promise<SkillClassificationDto> {
  return classificationDto(await tx.skillClassification.findUniqueOrThrow({ where: { id }, include: classificationInclude }))
}
export async function patchClassification(tx: Prisma.TransactionClient, id: string, patch: ClassificationPatchRequest): Promise<SkillClassificationDto> {
  const initial = await tx.skillClassification.findUniqueOrThrow({ where: { id } })
  await lockTaxonomyScope(tx, initial.scopeId)
  const current = await tx.skillClassification.findUniqueOrThrow({ where: { id }, include: classificationInclude })
  if (current.manualRevision !== patch.baseManualRevision || current.resultRevision !== patch.baseResultRevision) throw new TaxonomyError(409, 'CLASSIFICATION_CONFLICT', { classification: classificationDto(current) })
  const data: Prisma.SkillClassificationUpdateInput = { ...resetTarget, manualRevision: { increment: 1 }, resultRevision: { increment: 1 } }
  if (patch.category?.mode === 'manual') {
    const category = await tx.taxonomyCategory.findFirst({ where: { id: patch.category.id, scopeId: current.scopeId, retiredAt: null } })
    if (!category) throw new TaxonomyError(400, 'INVALID_CLASSIFICATION_CATEGORY')
    data.category = { connect: { id: category.id } }; data.categorySource = 'manual'; data.legacyCategoryName = null
  } else if (patch.category) data.categorySource = 'ai'
  if (patch.tags?.mode === 'manual') {
    const tags = await tx.taxonomyTag.findMany({ where: { id: { in: patch.tags.ids }, scopeId: current.scopeId, retiredAt: null } })
    if (tags.length !== patch.tags.ids.length) throw new TaxonomyError(400, 'INVALID_CLASSIFICATION_TAGS')
    await tx.classificationTag.deleteMany({ where: { classificationId: id } })
    await tx.classificationTag.createMany({ data: tags.map(tag => ({ scopeId: current.scopeId, classificationId: id, tagId: tag.id })) })
    data.tagsSource = 'manual'
  } else if (patch.tags) data.tagsSource = 'ai'
  await tx.skillClassification.update({ where: { id }, data })
  await settleManualClassification(tx, id)
  return getClassificationDto(tx, id)
}
export async function settleManualClassification(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
  const row = await tx.skillClassification.findUniqueOrThrow({ where: { id }, include: classificationInclude })
  if (row.categorySource !== 'manual' || row.tagsSource !== 'manual' || !row.category || row.category.retiredAt) return false
  const scope = row.personalScope ?? row.teamScope!
  if (row.classificationStatus === 'ready' && row.appliedTaxonomyVersion === scope.taxonomyVersion && row.appliedInputKey === row.targetInputKey) return true
  await tx.skillClassification.update({ where: { id }, data: { ...resetTarget, classificationStatus: 'ready', appliedTaxonomyVersion: scope.taxonomyVersion, targetTaxonomyVersion: scope.taxonomyVersion, appliedInputKey: row.targetInputKey, resultRevision: { increment: 1 } } })
  return true
}
export async function retryClassification(tx: Prisma.TransactionClient, id: string): Promise<SkillClassificationDto> {
  const current = await tx.skillClassification.findUniqueOrThrow({ where: { id } })
  await lockTaxonomyScope(tx, current.scopeId)
  const fresh = await tx.skillClassification.findUniqueOrThrow({ where: { id } })
  // Repeated retry while pending/leased coalesces rather than stealing work.
  if (fresh.classificationStatus !== 'pending' && fresh.classificationStatus !== 'processing') await tx.skillClassification.update({ where: { id }, data: resetTarget })
  await settleManualClassification(tx, id)
  return getClassificationDto(tx, id)
}

export async function lockClassificationOwner(tx: Prisma.TransactionClient, owner: TaxonomyOwner, skillId?: string): Promise<void> {
  if (owner.userId) await lockUserMutation(tx, owner.userId)
  else if (skillId) await lockSkillTeamMutation(tx, skillId, owner.teamId!)
  else await lockTeamMutation(tx, owner.teamId!)
}

// Reads are additive and batched (including category/tag relations); absent historical
// rows stay explicitly null until the durable scanner supplies them.
export async function teamClassifications(teamId: string, skillIds: string[]): Promise<Map<string, SkillClassificationDto>> {
  const rows = await db.skillClassification.findMany({ where: { teamId, skillId: { in: skillIds } }, include: classificationInclude })
  return new Map(rows.map(row => [row.skillId!, classificationDto(row)]))
}

export async function taxonomyJobSummary(): Promise<Record<string, unknown>> {
  try {
    const rows = await db.$queryRaw<Array<{ backlog: bigint; stale: bigint; waiting_dependency: bigint; parked: bigint }>>`
      SELECT count(*) FILTER (WHERE c."classificationStatus" IN ('pending','processing','failed')) AS backlog,
      count(*) FILTER (WHERE c."appliedTaxonomyVersion" < s."taxonomyVersion") AS stale,
      count(*) FILTER (WHERE c."classificationStatus" = 'waiting_dependency') AS waiting_dependency,
      count(*) FILTER (WHERE c."classificationStatus" = 'parked') AS parked
      FROM skill_classifications c JOIN taxonomy_scopes s ON s.id = c."scopeId"
      WHERE EXISTS (SELECT 1 FROM library_entries e WHERE e.id = c."entryId" AND e."deletedAt" IS NULL)
       OR EXISTS (SELECT 1 FROM skill_team_shares sh JOIN teams t ON t.id = sh."teamId" JOIN skills sk ON sk.id = sh."skillId" WHERE sh."teamId" = c."teamId" AND sh."skillId" = c."skillId" AND t."dissolvedAt" IS NULL AND sk."deletedAt" IS NULL)
    `
    return { status: 'ok', ...Object.fromEntries(Object.entries(rows[0]!).map(([key, value]) => [key, Number(value)])) }
  } catch { return { status: 'unknown', reasonCode: 'TAXONOMY_QUERY_FAILED' } }
}
