import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { configSchema, type Config } from '../config-schema.js'
import { diagnoseSkillTargets } from '../ops/skill-target-diagnostics.js'
import type { SkillOperationTarget } from './skill-operation-target.js'

const postgresUrl = process.env.SKILLHUB_PG_TEST_URL
const describePostgres = postgresUrl ? describe : describe.skip
const uploadMedia = vi.fn()

describePostgres('Explicit Skill targets on PostgreSQL', () => {
  const owner = randomUUID(), other = randomUUID(), card = randomUUID().replaceAll('-', '').repeat(2)
  let db: PrismaClient
  let config: Config
  let targets: typeof import('./skill-operation-target.js')
  let avatars: typeof import('./skill-avatars.js')
  let mirrorSkillAvatar: typeof import('./avatar-model.js').mirrorSkillAvatar

  function configuration(profile: 'yitan-official' | 'selfhost', readMode: 'legacy' | 'variants', configured: boolean): Config {
    return configSchema.parse({
      NODE_ENV: 'test', JWT_SECRET: 'fixture-secret-with-sufficient-length',
      PUBLIC_BASE_URL: 'https://skills.example.test/instance', DATABASE_URL: postgresUrl,
      SKILLHUB_PROFILE: profile, SKILL_AVATAR_MODEL_READS: readMode,
      ...(configured ? {
        AI_API_KEY: 'fixture-ai', AI_API_BASE_URL: 'https://ai.example.invalid/v1',
        FAL_KEY: 'fixture-fal-not-a-key', PICEM_API_KEY: 'fixture-picem-not-a-real-api-key',
        STORAGE_DEFAULT: 's3', S3_ENDPOINT: 'https://storage.example.invalid', S3_REGION: 'us-east-1',
        S3_BUCKET: 'fixture-bucket', S3_ACCESS_KEY_ID: 'fixture-access', S3_SECRET_ACCESS_KEY: 'fixture-secret',
      } : {}),
    })
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    config = configuration('yitan-official', 'legacy', false)
    vi.doMock('../db.js', () => ({ db }))
    vi.doMock('../config.js', () => ({ get config() { return config } }))
    vi.doMock('./media.js', async importOriginal => ({ ...await importOriginal<typeof import('./media.js')>(), uploadMedia }))
    targets = await import('./skill-operation-target.js')
    avatars = await import('./skill-avatars.js')
    mirrorSkillAvatar = (await import('./avatar-model.js')).mirrorSkillAvatar
    await db.user.createMany({
      data: [owner, other].map(id => ({ id, email: `${id}@example.invalid`, displayName: 'Fixture' })),
    })
    await db.skillCard.create({ data: { sha256: card, storageKey: 'fixture-card', contentHash: card, size: 1 } })
  })

  afterAll(async () => {
    if (!db) return
    try {
      const owners = { ownerId: { in: [owner, other] } }
      await db.avatarSelection.deleteMany({ where: owners })
      await db.skillAvatar.updateMany({ where: owners, data: { currentJobId: null } })
      await db.avatarVariant.deleteMany({ where: owners })
      await db.avatarGenerationJob.deleteMany({ where: owners })
      await db.skillAvatar.deleteMany({ where: owners })
      await db.team.deleteMany({ where: { ownerId: owner } })
      await db.skill.deleteMany({ where: { authorId: { in: [owner, other] } } })
      await db.user.deleteMany({ where: { id: { in: [owner, other] } } })
      await db.skillCard.deleteMany({ where: { sha256: card } })
    } finally {
      await db.$disconnect()
    }
  })

  async function skill(authorId = owner) {
    const name = randomUUID()
    return db.skill.create({ data: { name, displayName: name, authorId, currentVersion: '0.2.0' } })
  }

  async function entry(authorSkillId: string | null = null, sourceKind = 'local', userId = owner) {
    const id = randomUUID()
    return db.libraryEntry.create({ data: {
      id, name: id, userId, sourceKind, authorSkillId, cardSha256: card, requestDigest: id,
      ...(sourceKind === 'catalog' ? { sourceOrigin: 'https://example.invalid', sourceSkillId: id, sourceVersionId: id } : {}),
    } })
  }

  function entryTarget(row: { id: string; revision: number; authorSkillId: string | null }): Extract<SkillOperationTarget, { kind: 'entry' }> {
    return { kind: 'entry', entryId: row.id, expectedRevision: row.revision, expectedAuthorSkillId: row.authorSkillId }
  }

  async function anchor(localSkillId: string | null, skillId: string | null = null, ownerId = owner) {
    return db.skillAvatar.create({ data: {
      ownerId, localSkillId, skillId, input: {}, inputFingerprint: 'fixture', promptVersion: 'fixture', status: 'ready',
      assetId: 'fixture-asset', url: 'https://example.invalid/generated.png',
    } })
  }

  it('resolves explicit author and entry targets and rejects stale, deleted, foreign and read-only objects', async () => {
    const authored = await skill(), foreign = await skill(other), replacement = await skill()
    const local = await entry()
    const bound = await entry(authored.id)
    const resolve = (target: SkillOperationTarget) => targets.resolveSkillOperationTarget(db, owner, target)

    expect(await resolve({ kind: 'author', skillId: authored.id })).toEqual({ kind: 'author', skillId: authored.id })
    expect(await resolve(entryTarget(local))).toMatchObject({ entryId: local.id, skillId: null, revision: local.revision })
    expect(await resolve(entryTarget(bound))).toMatchObject({ entryId: bound.id, skillId: authored.id })
    await expect(resolve(entryTarget(await entry(null, 'local', other)))).rejects.toMatchObject({ statusCode: 404, code: 'ENTRY_NOT_FOUND' })
    await expect(resolve({ kind: 'author', skillId: foreign.id })).rejects.toMatchObject({ statusCode: 404, code: 'SKILL_NOT_FOUND' })
    await expect(resolve(entryTarget(await entry(foreign.id)))).rejects.toMatchObject({ statusCode: 409, code: 'ENTRY_AUTHOR_UNAVAILABLE' })
    for (const source of ['team', 'marketplace', 'catalog', 'unknown']) {
      await expect(resolve(entryTarget(await entry(null, source)))).rejects.toMatchObject({ statusCode: 403, code: 'ENTRY_SOURCE_READ_ONLY' })
    }
    for (const source of ['team', 'marketplace']) {
      await expect(resolve(entryTarget(await entry(foreign.id, source)))).rejects.toMatchObject({ statusCode: 409, code: 'ENTRY_AUTHOR_UNAVAILABLE' })
    }

    await db.libraryEntry.update({ where: { id: bound.id }, data: { authorSkillId: replacement.id } })
    await expect(resolve(entryTarget(bound))).rejects.toMatchObject({ statusCode: 409, code: 'ENTRY_CHANGED' })
    await db.libraryEntry.update({ where: { id: local.id }, data: { revision: { increment: 1 } } })
    await expect(resolve(entryTarget(local))).rejects.toMatchObject({ statusCode: 409, code: 'ENTRY_CHANGED' })
    await db.libraryEntry.update({ where: { id: local.id }, data: { deletedAt: new Date() } })
    await expect(resolve(entryTarget(local))).rejects.toMatchObject({ statusCode: 409, code: 'ENTRY_DELETED' })
    await db.skill.update({ where: { id: replacement.id }, data: { deletedAt: new Date() } })
    await expect(resolve({ kind: 'author', skillId: replacement.id })).rejects.toMatchObject({ statusCode: 404 })
    await expect(resolve(entryTarget({ ...bound, authorSkillId: replacement.id }))).rejects.toMatchObject({ code: 'ENTRY_AUTHOR_UNAVAILABLE' })
  })

  it('checks exact share version, package reference, catalog grant and current team access', async () => {
    const authored = await skill(), another = await skill()
    const team = await db.team.create({ data: { name: 'Fixture team', ownerId: owner } })
    const old = await db.skillVersion.create({ data: {
      skillId: authored.id, version: '0.1.0', cardSha256: card, envDependencies: [{ key: 'OLD_KEY' }],
    } })
    const latest = await db.skillVersion.create({ data: {
      skillId: authored.id, version: '0.2.0', packageData: Buffer.from('fixture'), envDependencies: [{ key: 'NEW_KEY' }],
    } })
    const noPackage = await db.skillVersion.create({ data: { skillId: authored.id, version: '0.3.0' } })
    const wrongSkill = await db.skillVersion.create({ data: { skillId: another.id, version: '0.1.0', cardSha256: card } })
    const resolve = (versionId: string) => targets.resolveTeamShareTarget(db, owner, { kind: 'author', skillId: authored.id }, team.id, versionId)
    await expect(resolve(old.id)).rejects.toMatchObject({ statusCode: 403, code: 'TEAM_MEMBERSHIP_REQUIRED' })
    await db.teamMember.create({ data: { teamId: team.id, userId: owner } })
    expect((await resolve(old.id)).version).toMatchObject({ id: old.id, envDependencies: [{ key: 'OLD_KEY' }] })
    expect((await resolve(latest.id)).version.id).toBe(latest.id)
    await expect(resolve(wrongSkill.id)).rejects.toMatchObject({ statusCode: 400, code: 'VERSION_NOT_OWNED_BY_SKILL' })
    await expect(resolve(noPackage.id)).rejects.toMatchObject({ statusCode: 409, code: 'VERSION_PACKAGE_REQUIRED' })
    await expect(targets.resolveTeamShareTarget(db, owner, entryTarget(await entry()), team.id, old.id))
      .rejects.toMatchObject({ code: 'AUTHOR_SKILL_REQUIRED' })
    await db.cardGrant.create({ data: { userId: owner, cardSha256: card, reason: 'catalog' } })
    try {
      await expect(resolve(old.id)).rejects.toMatchObject({ code: 'CATALOG_NOT_AUTHORED' })
      await expect(targets.resolveSkillOperationTarget(db, owner, entryTarget(await entry()))).rejects.toMatchObject({ code: 'CATALOG_NOT_AUTHORED' })
      const derived = await entry(authored.id, 'team')
      await expect(targets.resolveSkillOperationTarget(db, owner, entryTarget(derived))).rejects.toMatchObject({ code: 'CATALOG_NOT_AUTHORED' })
    } finally {
      await db.cardGrant.delete({ where: { userId_cardSha256: { userId: owner, cardSha256: card } } })
    }
    await db.team.update({ where: { id: team.id }, data: { dissolvedAt: new Date() } })
    await expect(resolve(old.id)).rejects.toMatchObject({ statusCode: 410, code: 'TEAM_DISSOLVED' })
  })

  it.each([
    ['yitan-official', 'legacy', false],
    ['yitan-official', 'legacy', true],
    ['selfhost', 'variants', false],
    ['selfhost', 'variants', true],
  ] as const)('reproduces both avatar 409s in %s / %s, services configured=%s', async (profile, mode, configured) => {
    config = configuration(profile, mode, configured)
    const authored = await skill(), bound = await entry(authored.id)
    const oldKey = randomUUID(), old = await anchor(oldKey)
    const cloud = await anchor(bound.id, authored.id)
    const otherSkill = await skill(), rebound = await entry(otherSkill.id)
    const previousSkill = await skill()
    const stale = await anchor(rebound.id)
    const ids = [old.id, cloud.id, stale.id]
    if (mode === 'variants') {
      await db.$transaction(async tx => {
        for (const id of ids) await mirrorSkillAvatar(tx, id)
      })
    }
    const readAnchors = () => db.skillAvatar.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })
    const before = await readAnchors()
    // A PNG header suffices for the image preflight. Both requests stop before media upload.
    const header = Buffer.alloc(33)
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(header)
    header.writeUInt32BE(256, 16)
    header.writeUInt32BE(256, 20)
    const image = { mimeType: 'image/png' as const, dataBase64: header.toString('base64') }
    uploadMedia.mockClear()
    await expect(avatars.uploadCustomAvatar({ ownerId: owner, localSkillId: bound.id, skillId: authored.id, aliasLocalIds: [oldKey], image }))
      .rejects.toMatchObject({ statusCode: 409, code: 'AVATAR_IDENTITY_CONFLICT', message: 'Skill 已有另一头像关联，请核对身份' })
    await expect(avatars.uploadCustomAvatar({ ownerId: owner, localSkillId: rebound.id, skillId: previousSkill.id, image }))
      .rejects.toMatchObject({ statusCode: 409, code: 'AVATAR_IDENTITY_CONFLICT', message: '头像身份关联冲突' })
    expect(uploadMedia).not.toHaveBeenCalled()
    expect(await readAnchors()).toEqual(before)
    expect(await db.skillAvatarAlias.count({ where: { ownerId: owner, aliasLocalId: oldKey } })).toBe(0)
    expect(await targets.resolveSkillOperationTarget(db, owner, entryTarget(bound))).toMatchObject({ skillId: authored.id })
    await expect(targets.resolveSkillOperationTarget(db, owner, { ...entryTarget(rebound), expectedAuthorSkillId: previousSkill.id }))
      .rejects.toMatchObject({ code: 'ENTRY_CHANGED', statusCode: 409 })
  })

  it('verifies avatar uniqueness and classifies shared anchors and legacy relations using counts only', async () => {
    const before = new Map((await diagnoseSkillTargets(db)).map(row => [row.category, BigInt(row.count)]))
    const authored = await skill()
    const linked = await entry(authored.id), second = await entry(authored.id)
    const legacy = await anchor(linked.id)
    const cloud = await anchor(null, authored.id)
    await expect(anchor(linked.id)).rejects.toMatchObject({ code: 'P2002' })
    await expect(anchor(null, authored.id)).rejects.toMatchObject({ code: 'P2002' })
    await anchor(linked.id, null, other)
    await db.skillAvatarAlias.create({ data: { ownerId: owner, aliasLocalId: linked.id, avatarId: cloud.id } })
    await db.skillAvatarAlias.create({ data: { ownerId: owner, aliasLocalId: second.id, avatarId: cloud.id } })
    await expect(db.skillAvatarAlias.create({ data: { ownerId: owner, aliasLocalId: linked.id, avatarId: legacy.id } }))
      .rejects.toMatchObject({ code: 'P2002' })

    const custom = { source: 'custom', customAssetId: 'fixture-custom', customUrl: 'https://example.invalid/fixture.png' }
    const selection = { ownerId: owner, logicalSkillId: cloud.id, ...custom }
    const saved = await db.avatarSelection.create({ data: selection })
    await expect(db.avatarSelection.create({ data: selection })).rejects.toMatchObject({ code: 'P2002' })
    await expect(db.avatarSelection.create({ data: { ...selection, ownerId: other } })).rejects.toMatchObject({ code: 'P2003' })
    await expect(db.avatarSelection.create({ data: { ...selection, logicalSkillId: second.id } })).rejects.toMatchObject({ code: 'P2003' })
    const { selectionDisplaySelect } = await import('./avatar-selection.js')
    const projected = await db.skillAvatar.update({
      where: { id: cloud.id },
      data: custom,
      include: { selection: { select: selectionDisplaySelect } },
    })
    config = configuration('yitan-official', 'legacy', false)
    expect(avatars.avatarDto(projected)).toEqual({ avatarUrl: selection.customUrl, avatarSource: 'custom', avatarStatus: 'ready' })
    config = configuration('selfhost', 'variants', false)
    expect(avatars.avatarDto(projected)).toEqual({ avatarUrl: selection.customUrl, avatarSource: 'custom', avatarStatus: 'ready', selectionRevision: 1 })

    const team = await db.team.create({ data: { ownerId: owner, name: 'Fixture team' } })
    await db.skillTeamShare.create({ data: { skillId: authored.id, teamId: team.id, sharedById: owner } })
    const rows = await diagnoseSkillTargets(db)
    const byCategory = new Map(rows.map(row => [row.category, BigInt(row.count)]))
    for (const category of ['alias_shadows_distinct_anchor', 'entry_and_author_have_distinct_anchors',
      'anchor_referenced_by_multiple_entries', 'anchor_entry_conflict', 'share_without_pin']) {
      expect(byCategory.get(category)).toBe((before.get(category) ?? 0n) + 1n)
    }
    expect(rows.every(row => /^\d+$/.test(row.count))).toBe(true)
    expect(JSON.stringify(rows)).not.toContain(linked.id)
    expect(await db.avatarSelection.findUnique({ where: { ownerId_logicalSkillId: { ownerId: owner, logicalSkillId: cloud.id } } })).toEqual(saved)
  })
})
