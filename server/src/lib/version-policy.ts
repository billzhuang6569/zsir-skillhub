import { createHash, randomUUID } from 'node:crypto'
import { Prisma, type LibraryEntry } from '@prisma/client'
import { z } from 'zod'
import { config } from '../config.js'
import { lockSkillMutation, lockTeamMutation } from './mutation-lock.js'

export class VersionPolicyError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 409) { super(message) }
}

export function versionOrdinal(label: string | null): number | null {
  return label !== null && /^[0-9]\.[0-9]\.[0-9]$/.test(label) ? Number(label.replaceAll('.', '')) : null
}

export function requireVersion(label: string): number {
  const ordinal = versionOrdinal(label)
  if (ordinal === null) throw new VersionPolicyError('VERSION_FORMAT_INVALID', 'Use a version such as 0.1.0; upgrade SkillHub to continue.', 400)
  return ordinal
}

export function allocateVersion(highWater: number, requested = '0.1.0', mode: 'auto' | 'manual' = 'auto'): string {
  const value = requireVersion(requested)
  if (highWater >= 999) throw new VersionPolicyError('VERSION_RANGE_EXHAUSTED', 'Skill version range is exhausted')
  if (mode === 'manual' && value <= highWater) throw new VersionPolicyError('VERSION_LABEL_CONFLICT', 'Version must be above the complete version history')
  const next = mode === 'manual' ? value : Math.max(value, highWater + 1)
  return `${Math.floor(next / 100)}.${Math.floor(next / 10) % 10}.${next % 10}`
}

export function mappingDigest(rows: readonly { versionId: string; oldLabel: string; newLabel: string; planDigest: string }[]): string | null {
  if (rows.length === 0) return null
  const values = rows.map(({ versionId, oldLabel, newLabel, planDigest }) => [versionId, oldLabel, newLabel, planDigest])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'))
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

export const VersionIntentSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('revision'), requestId: z.string().uuid(), cardSha256: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.enum(['local_edit', 'agent_session', 'sync_landing', 'restore', 'team_update', 'copy', 'proposal']),
    publishable: z.boolean(), publishError: z.string().min(1).max(64).optional(),
    deviceLabel: z.string().trim().min(1).max(120).optional() }).strict(),
  z.object({ kind: z.literal('save'), requestId: z.string().uuid(), cardSha256: z.string().regex(/^[a-f0-9]{64}$/), allocation: z.enum(['auto', 'manual']), label: z.string().min(1).max(40) }).strict(),
  z.object({ kind: z.literal('select'), receiptId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('formal'), versionId: z.string().uuid() }).strict(),
])
export type VersionIntent = z.infer<typeof VersionIntentSchema>

export async function sameCardContent(tx: Prisma.TransactionClient, left: string, right: string): Promise<boolean> {
  if (left === right) return true
  const cards = await tx.skillCard.findMany({ where: { sha256: { in: [left, right] } } })
  return cards.length === 2 && cards[0]!.contentHash === cards[1]!.contentHash
    && JSON.stringify(cards[0]!.executablePaths) === JSON.stringify(cards[1]!.executablePaths)
}
export const receiptInclude = { formalVersion: { select: { version: true, aliases: true } } } as const
export type Receipt = Prisma.LibraryEntryVersionGetPayload<{ include: typeof receiptInclude }>

export function receiptDto(receipt: Receipt): {
  receiptId: string; label: string | null; cardSha256: string; formalVersionId: string | null; formalLabel: string | null
  source: string; publishable: boolean; publishError: string | null; deviceLabel: string | null
} {
  return { receiptId: receipt.id, label: receipt.label, cardSha256: receipt.cardSha256,
    source: receipt.source, publishable: receipt.publishable, publishError: receipt.publishError, deviceLabel: receipt.deviceLabel,
    formalVersionId: receipt.formalVersionId, formalLabel: receipt.formalVersion?.version ?? null }
}

export function formalVersionDto(version: { id: string; skillId: string; version: string; sourceUrl?: string | null; changelog: string | null; gitHash: string | null; packageSha256: string | null; packageSize: number | null; createdAt: Date; aliases: { oldLabel: string; versionId: string; newLabel: string; planDigest: string }[] }): Record<string, unknown> {
  return { id: version.id, skillId: version.skillId, version: version.version, changelog: version.changelog,
    sourceUrl: version.sourceUrl ?? null, gitHash: version.gitHash, packageSha256: version.packageSha256, packageSize: version.packageSize, createdAt: version.createdAt,
    aliases: (version.aliases ?? []).map((row) => row.oldLabel).sort(), versionMappingDigest: mappingDigest(version.aliases ?? []) }
}

const highWaterSelect = {
    id: true,
    currentVersion: true, versionHighWater: true,
    versions: { select: { version: true, aliases: { select: { oldLabel: true } } } },
    libraryEntries: { select: { versionHighWater: true, receipts: { where: { label: { not: null } }, select: { label: true } } } },
} as const satisfies Prisma.SkillSelect

function completeSkillHighWater(skill: Prisma.SkillGetPayload<{ select: typeof highWaterSelect }>): number {
  return Math.max(skill.versionHighWater,
    ...skill.versions.flatMap((v) => [versionOrdinal(v.version) ?? -1, ...v.aliases.map((a) => versionOrdinal(a.oldLabel) ?? -1)]),
    ...skill.libraryEntries.flatMap((e) => [e.versionHighWater, ...e.receipts.map((r) => versionOrdinal(r.label) ?? -1)]))
}

export async function skillHighWater(tx: Prisma.TransactionClient, skillId: string): Promise<number> {
  return completeSkillHighWater(await tx.skill.findUniqueOrThrow({ where: { id: skillId }, select: highWaterSelect }))
}

export async function entryHighWater(tx: Prisma.TransactionClient, entry: LibraryEntry): Promise<number> {
  if (entry.authorSkillId) return Math.max(entry.versionHighWater, await skillHighWater(tx, entry.authorSkillId))
  const receipts = await tx.libraryEntryVersion.findMany({ where: { entryId: entry.id, label: { not: null } }, select: { label: true } })
  return Math.max(entry.versionHighWater, ...receipts.map((r) => versionOrdinal(r.label) ?? -1))
}

export type EntryVersionMetadata = {
  versionPolicy: 1; versionHighWater: number; versionMappingDigest: string | null; version: ReturnType<typeof receiptDto> | null
}

export async function entryVersionMetadataBatch(tx: Prisma.TransactionClient, entries: LibraryEntry[]): Promise<Map<string, EntryVersionMetadata>> {
  if (!entries.length) return new Map()
  const entryIds = entries.map(entry => entry.id)
  const [receipts, highs, aliases] = await Promise.all([
    tx.libraryEntryVersion.findMany({ where: { id: { in: entries.flatMap(entry => entry.currentVersionReceiptId ? [entry.currentVersionReceiptId] : []) }, entryId: { in: entryIds } }, include: receiptInclude }),
    // Historical labels are reduced in PostgreSQL, including imported labels
    // and aliases that predate the persisted high-water fields. Null and old
    // noncanonical labels do not take part in the numbered domain.
    tx.$queryRaw<Array<{ entryId: string; highWater: number }>>`
      WITH requested AS (SELECT id, "authorSkillId", "versionHighWater" FROM library_entries WHERE id IN (${Prisma.join(entryIds)})),
      authors AS (SELECT DISTINCT "authorSkillId" AS id FROM requested WHERE "authorSkillId" IS NOT NULL),
      author_values AS (
        SELECT s.id, s."versionHighWater" AS n FROM skills s JOIN authors a ON a.id = s.id
        UNION ALL SELECT v."skillId", CASE WHEN v.version ~ '^[0-9]\\.[0-9]\\.[0-9]$' THEN replace(v.version, '.', '')::int ELSE -1 END
          FROM skill_versions v JOIN authors a ON a.id = v."skillId"
        UNION ALL SELECT v."skillId", CASE WHEN v."oldLabel" ~ '^[0-9]\\.[0-9]\\.[0-9]$' THEN replace(v."oldLabel", '.', '')::int ELSE -1 END
          FROM skill_version_label_aliases v JOIN authors a ON a.id = v."skillId"
        UNION ALL SELECT e."authorSkillId", e."versionHighWater" FROM library_entries e JOIN authors a ON a.id = e."authorSkillId"
        UNION ALL SELECT e."authorSkillId", CASE WHEN r.label ~ '^[0-9]\\.[0-9]\\.[0-9]$' THEN replace(r.label, '.', '')::int ELSE -1 END
          FROM library_entries e JOIN authors a ON a.id = e."authorSkillId" JOIN library_entry_versions r ON r."entryId" = e.id
      ), author_high AS (SELECT id, MAX(n) AS n FROM author_values GROUP BY id),
      own_high AS (SELECT r."entryId", MAX(CASE WHEN r.label ~ '^[0-9]\\.[0-9]\\.[0-9]$' THEN replace(r.label, '.', '')::int ELSE -1 END) AS n
        FROM library_entry_versions r JOIN requested e ON e.id = r."entryId" GROUP BY r."entryId")
      SELECT e.id AS "entryId", GREATEST(e."versionHighWater", COALESCE(o.n, -1), COALESCE(a.n, -1))::int AS "highWater"
      FROM requested e LEFT JOIN own_high o ON o."entryId" = e.id LEFT JOIN author_high a ON a.id = e."authorSkillId"
    `,
    tx.$queryRaw<Array<{ entryId: string; versionId: string; oldLabel: string; newLabel: string; planDigest: string }>>`
      SELECT r."entryId", a."versionId", a."oldLabel", a."newLabel", a."planDigest"
      FROM library_entry_versions r JOIN skill_version_label_aliases a ON a."versionId" = r."formalVersionId"
      WHERE r."entryId" IN (${Prisma.join(entryIds)})
    `,
  ])
  const highByEntry = new Map(highs.map(row => [row.entryId, row.highWater]))
  const currentById = new Map(receipts.map(receipt => [receipt.id, receipt]))
  const groups = new Map<string, typeof aliases>()
  for (const alias of aliases) { const group = groups.get(alias.entryId) ?? []; group.push(alias); groups.set(alias.entryId, group) }
  return new Map(entries.map((entry) => {
    const current = currentById.get(entry.currentVersionReceiptId ?? '')
    if (entry.currentVersionReceiptId && (!current || current.entryId !== entry.id || current.cardSha256 !== entry.cardSha256)) throw new VersionPolicyError('VERSION_INTEGRITY_ERROR', 'Version receipt integrity check failed', 500)
    return [entry.id, { versionPolicy: 1 as const,
      versionHighWater: highByEntry.get(entry.id) ?? entry.versionHighWater,
      versionMappingDigest: mappingDigest(groups.get(entry.id) ?? []), version: current ? receiptDto(current) : null }]
  }))
}

export async function entryVersionMetadata(tx: Prisma.TransactionClient, entry: LibraryEntry): Promise<EntryVersionMetadata> {
  return (await entryVersionMetadataBatch(tx, [entry])).get(entry.id)!
}

export async function lockEntryVersionSkills(tx: Prisma.TransactionClient, entry: Pick<LibraryEntry, 'authorSkillId'>, intent?: VersionIntent, sourceSkillId?: string, sourceTeamId?: string): Promise<void> {
  const formal = intent?.kind === 'formal' ? await tx.skillVersion.findUnique({ where: { id: intent.versionId }, select: { skillId: true } }) : null
  const ids = [...new Set([entry.authorSkillId, sourceSkillId, formal?.skillId].filter((id): id is string => Boolean(id)))].sort()
  for (const id of ids) await lockSkillMutation(tx, id)
  const shares = formal ? await tx.skillTeamShare.findMany({ where: { skillId: formal.skillId }, select: { teamId: true } }) : []
  const teams = [...new Set([...shares.map((share) => share.teamId), ...(sourceTeamId ? [sourceTeamId] : [])])].sort()
  for (const id of teams) await lockTeamMutation(tx, id)
}

function saveDigest(entryId: string, intent: Extract<VersionIntent, { kind: 'save' | 'revision' }>): string {
  if (intent.kind === 'revision') return createHash('sha256').update(JSON.stringify({ schema: 1, kind: 'revision', entryId,
    cardSha256: intent.cardSha256, source: intent.source, publishable: intent.publishable,
    publishError: intent.publishError ?? null, deviceLabel: intent.deviceLabel ?? null })).digest('hex')
  return createHash('sha256').update(JSON.stringify({ schema: 1, entryId, cardSha256: intent.cardSha256, allocation: intent.allocation, label: intent.label })).digest('hex')
}

export async function replayReceipt(tx: Prisma.TransactionClient, entry: LibraryEntry, intent?: VersionIntent): Promise<Receipt | null> {
  if (intent?.kind !== 'save' && intent?.kind !== 'revision') return null
  const existing = await tx.libraryEntryVersion.findUnique({ where: { id: intent.requestId }, include: receiptInclude })
  if (!existing) return null
  if (existing.entryId !== entry.id || existing.requestDigest !== saveDigest(entry.id, intent)) {
    throw new VersionPolicyError('VERSION_REQUEST_CONFLICT', 'Version request id is already used by a different request')
  }
  return existing
}

export async function acceptVersionIntent(tx: Prisma.TransactionClient, entry: LibraryEntry, targetCard: string, intent?: VersionIntent): Promise<Receipt | null> {
  if (!intent) return entry.currentVersionReceiptId && targetCard === entry.cardSha256
    ? tx.libraryEntryVersion.findUnique({ where: { id: entry.currentVersionReceiptId }, include: receiptInclude }) : null
  const replay = await replayReceipt(tx, entry, intent)
  if (replay) return replay
  if (intent.kind === 'revision') {
    if (intent.cardSha256 !== targetCard) throw new VersionPolicyError('VERSION_REQUEST_CONFLICT', 'Revision content does not match the entry')
    await requireReceiptCapacity(tx, entry.id)
    return tx.libraryEntryVersion.create({ data: {
      id: intent.requestId, entryId: entry.id, label: null, cardSha256: targetCard,
      source: intent.source, publishable: intent.publishable, publishError: intent.publishError ?? null,
      deviceLabel: intent.deviceLabel ?? null, requestDigest: saveDigest(entry.id, intent),
    }, include: receiptInclude })
  }
  let label: string
  let formalVersionId: string | null = null
  if (intent.kind === 'select') {
    const receipt = await tx.libraryEntryVersion.findFirst({ where: { id: intent.receiptId, entryId: entry.id }, include: receiptInclude })
    if (!receipt || receipt.cardSha256 !== targetCard) throw new VersionPolicyError('VERSION_LABEL_CONFLICT', 'Selected version does not match the entry content')
    return receipt
  }
  const highWater = await entryHighWater(tx, entry)
  if (intent.kind === 'save') {
    if (intent.cardSha256 !== targetCard) throw new VersionPolicyError('VERSION_REQUEST_CONFLICT', 'Version content does not match the entry')
    const current = entry.currentVersionReceiptId ? await tx.libraryEntryVersion.findUnique({ where: { id: entry.currentVersionReceiptId }, include: receiptInclude }) : null
    if (current?.cardSha256 === targetCard) return current
    requireVersion(intent.label)
    label = allocateVersion(highWater, intent.label, intent.allocation)
  } else {
    const existing = await tx.libraryEntryVersion.findUnique({ where: { entryId_formalVersionId: { entryId: entry.id, formalVersionId: intent.versionId } }, include: receiptInclude })
    if (existing) {
      if (existing.cardSha256 !== targetCard) throw new VersionPolicyError('VERSION_REQUEST_CONFLICT', 'Formal version content changed')
      return existing
    }
    const formal = await tx.skillVersion.findUnique({ where: { id: intent.versionId }, include: {
      skill: { include: { teamShares: { include: { team: { include: { members: { where: { userId: entry.userId } } } } } } } },
      marketplaceListings: { where: { withdrawnAt: null, submission: { status: 'approved' } } },
      marketplaceSubmissions: { select: { id: true } },
    } })
    const grant = await tx.cardGrant.findUnique({ where: { userId_cardSha256: { userId: entry.userId, cardSha256: targetCard } } })
    const acquiredRefs = [grant?.sourceRef, grant?.priorSourceRef]
    const historicalReceipt = acquiredRefs.some((ref) => ref?.startsWith('team:')) ? await tx.libraryEntryVersion.findFirst({
      where: { formalVersionId: intent.versionId, cardSha256: targetCard, entry: { userId: entry.userId } }, select: { id: true },
    }) : null
    const previouslyAcquired = historicalReceipt !== null || acquiredRefs.includes(`version:${intent.versionId}`)
      || (formal?.marketplaceSubmissions.some((s) => acquiredRefs.includes(`submission:${s.id}`)) ?? false)
    const accessible = formal && (formal.skill.authorId === entry.userId || previouslyAcquired || (!formal.skill.deletedAt && (
      formal.marketplaceListings.length > 0 || formal.skill.teamShares.some((s) => !s.team.dissolvedAt && s.team.members.length > 0
        && (s.versionId ? s.versionId === formal.id : s.skillId === formal.skillId && formal.version === formal.skill.currentVersion)))))
    if (!formal || !accessible || !grant || formal.cardSha256 !== targetCard) throw new VersionPolicyError('VERSION_SOURCE_UNAVAILABLE', 'Formal version is not available to this account', 403)
    if (versionOrdinal(formal.version) === null) throw new VersionPolicyError('VERSION_LABEL_MIGRATION_REQUIRED', 'The source version needs label migration; refresh later')
    formalVersionId = formal.id
    if (formal.skillId === entry.authorSkillId) {
      const occupied = await tx.libraryEntryVersion.findFirst({ where: { entryId: entry.id, label: formal.version }, include: receiptInclude })
      if (occupied) {
        if (occupied.formalVersionId || !await sameCardContent(tx, occupied.cardSha256, targetCard)) throw new VersionPolicyError('VERSION_LABEL_CONFLICT', 'Formal label conflicts with a reserved version')
        return tx.libraryEntryVersion.update({ where: { id: occupied.id }, data: { formalVersionId: formal.id, cardSha256: targetCard }, include: receiptInclude })
      }
      label = formal.version
    } else label = allocateVersion(highWater, formal.version)
  }
  await requireReceiptCapacity(tx, entry.id)
  const receipt = await tx.libraryEntryVersion.create({ data: {
    id: intent.kind === 'save' ? intent.requestId : randomUUID(), entryId: entry.id, label, cardSha256: targetCard,
    formalVersionId, requestDigest: intent.kind === 'save' ? saveDigest(entry.id, intent) : null,
  }, include: receiptInclude })
  const nextHighWater = Math.max(highWater, requireVersion(label))
  await tx.libraryEntry.update({ where: { id: entry.id }, data: { versionHighWater: nextHighWater } })
  if (entry.authorSkillId) await tx.skill.update({ where: { id: entry.authorSkillId }, data: { versionHighWater: nextHighWater } })
  return receipt
}

/** Call while holding the entry mutation lock, only when creating a new receipt. */
export async function requireReceiptCapacity(tx: Prisma.TransactionClient, entryId: string): Promise<void> {
  if (await tx.libraryEntryVersion.count({ where: { entryId } }) >= config.LIBRARY_MAX_REVISIONS_PER_ENTRY) {
    throw new VersionPolicyError('REVISION_LIMIT_REACHED', 'This Skill has reached its saved revision limit; contact your server administrator to increase it')
  }
}

export async function formalCandidates(tx: Prisma.TransactionClient, skillId: string, label: string): Promise<Prisma.SkillVersionGetPayload<{ include: { aliases: true } }>[]> {
  return tx.skillVersion.findMany({ where: { skillId, OR: [{ version: label }, { aliases: { some: { oldLabel: label } } }] }, include: { aliases: true } })
}

export async function exactFormalRetry(tx: Prisma.TransactionClient, skillId: string, label: string, digest: string): Promise<Awaited<ReturnType<typeof formalCandidates>>[number] | null> {
  const candidates = await formalCandidates(tx, skillId, label)
  if (candidates.length === 0) return null
  const matches = candidates.filter((v) => v.mutationDigest === digest)
  if (matches.length !== 1) throw new VersionPolicyError('VERSION_REQUEST_CONFLICT', 'Version request does not uniquely match an existing version')
  return matches[0]!
}
