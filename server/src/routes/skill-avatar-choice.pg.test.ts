import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import sensible from '@fastify/sensible'
import { PrismaClient } from '@prisma/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, classicAvatarStyle, contentSha256 } from '../lib/avatar-style-catalog.js'

const postgresUrl = process.env.SKILLHUB_PG_TEST_URL
const suite = postgresUrl ? describe : describe.skip
const prefix = '/api/skill-avatars'
const url = (id: string): string => `https://picem-media.whatonearth.work/${id}.png`
function png(mark = 0): { mimeType: 'image/png'; dataBase64: string } {
  const bytes = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.writeUInt32BE(13, 8); bytes.write('IHDR', 12); bytes.writeUInt32BE(256, 16); bytes.writeUInt32BE(256, 20)
  bytes[32] = mark
  return { mimeType: 'image/png', dataBase64: bytes.toString('base64') }
}

suite('manual avatar choices (isolated PostgreSQL)', () => {
  const ownerId = randomUUID(), otherId = randomUUID()
  const cardSha256 = createHash('sha256').update(ownerId).digest('hex')
  let prisma: PrismaClient
  let app: ReturnType<typeof Fastify>
  let config: typeof import('../config.js')['config']
  let originalConfig: typeof config
  let avatars: typeof import('../lib/skill-avatars.js')
  let jobs: typeof import('../lib/avatar-jobs.js')
  let cleanup: typeof import('../lib/avatar-choice-media.js')
  let builtin: typeof import('../providers/builtin-media.js')
  let directory: string
  let pauseUpload: (() => Promise<void>) | undefined
  let pausePut: (() => Promise<void>) | undefined
  const officialUpload = vi.fn()
  const upload = (body: object, userId = ownerId) => app.inject({ method: 'POST', url: `${prefix}/selection/upload`, headers: { 'x-test-owner': userId }, payload: body })
  const reset = (body: object) => app.inject({ method: 'POST', url: `${prefix}/selection/reset`, headers: { 'x-test-owner': ownerId }, payload: body })
  const history = (body: object, userId = ownerId) => app.inject({ method: 'POST', url: `${prefix}/selection/history`, headers: { 'x-test-owner': userId }, payload: body })
  const accountGet = (path: string, userId = ownerId) => app.inject({ url: path, headers: { 'x-test-owner': userId } })
  const makeSkill = (authorId = ownerId) => prisma.skill.create({ data: { name: randomUUID(), displayName: 'Avatar fixture', authorId } })
  const makeEntry = (sourceKind = 'local', userId = ownerId) => prisma.libraryEntry.create({ data: {
    id: randomUUID(), userId, cardSha256, name: 'Avatar entry', sourceKind, requestDigest: randomUUID(),
  } })
  const authTarget = (id: string) => ({ kind: 'author' as const, skillId: id })

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: postgresUrl } } })
    vi.doMock('../db.js', () => ({ db: prisma }))
    vi.doMock('../providers/filesystem-object-storage.js', async original => {
      const actual = await original<typeof import('../providers/filesystem-object-storage.js')>()
      return { ...actual, createFilesystemObjectStorage: (root: string) => {
        const storage = actual.createFilesystemObjectStorage(root)
        return { ...storage, put: async (key: string, bytes: Buffer): Promise<void> => {
          if (pausePut) { const pause = pausePut; pausePut = undefined; await pause() }
          await storage.put(key, bytes)
        } }
      } }
    })
    vi.doMock('../middleware/auth.js', () => ({
      optionalAuthMiddleware: async (): Promise<void> => {},
      authMiddleware: async (request: FastifyRequest): Promise<void> => {
        const id = String(request.headers['x-test-owner'])
        request.user = { id, email: `${id}@example.invalid`, displayName: 'Avatar fixture', marketplaceRole: 'user' }
      },
    }))
    vi.doMock('../lib/media.js', async original => {
      const media = await original<typeof import('../lib/media.js')>()
      return { ...media, publicImageUrl: (value: string): string => value,
        uploadMedia: async (...args: Parameters<typeof media.uploadMedia>): ReturnType<typeof media.uploadMedia> => {
          const [bytes, mimeType, name, options] = args
          if (pauseUpload && options.stageAvatarChoice) { const pause = pauseUpload; pauseUpload = undefined; await pause() }
          if (config.SKILLHUB_PROFILE === 'selfhost') return builtin.uploadMedia(bytes, mimeType, name, options)
          officialUpload(options)
          const id = media.mediaUploadKey(bytes, options)
          const asset = { id, assetId: `ast_${id}`, url: url(id), status: options.stageAvatarChoice ? 'staged' : 'ready',
            ownerRef: options.ownerRef, uploadedById: options.userId, purpose: options.purpose, visibility: options.visibility }
          await prisma.mediaAsset.upsert({ where: { id }, create: asset, update: {} })
          return { assetId: asset.assetId, url: asset.url }
        },
      }
    })
    config = (await import('../config.js')).config
    originalConfig = { ...config }
    directory = await mkdtemp(join(tmpdir(), 'skillhub-avatar-choice-pg-'))
    Object.assign(config, { MEDIA_STORAGE_DIR: directory, SKILL_AVATAR_DAILY_LIMIT: 10_000 })
    builtin = await import('../providers/builtin-media.js')
    avatars = await import('../lib/skill-avatars.js')
    jobs = await import('../lib/avatar-jobs.js')
    cleanup = await import('../lib/avatar-choice-media.js')
    await prisma.user.createMany({ data: [ownerId, otherId].map(id => ({ id, email: `${id}@example.invalid`, displayName: 'Avatar fixture' })) })
    await prisma.skillCard.create({ data: { sha256: cardSha256, contentHash: cardSha256, size: 1, storageKey: 'avatar-choice-test' } })
    await prisma.cardGrant.create({ data: { userId: ownerId, cardSha256, reason: 'upload' } })
  })
  beforeEach(async () => {
    app = Fastify()
    await app.register(sensible)
    await app.register((await import('./skill-avatars.js')).skillAvatarRoutes, { prefix })
    await app.register((await import('./skills.js')).skillsRoutes, { prefix: '/api/skills' })
    await app.register((await import('./operation-receipts.js')).operationReceiptRoutes)
    await app.ready()
  })
  afterEach(async () => { await app?.close() })
  afterAll(async () => {
    if (!prisma) return
    const mine = { ownerId: { in: [ownerId, otherId] } }
    await prisma.skillAvatarGenerationAttempt.deleteMany({ where: { avatar: mine } })
    await prisma.avatarSelection.deleteMany({ where: mine })
    await prisma.skillAvatar.updateMany({ where: mine, data: { currentJobId: null } })
    await prisma.avatarVariant.deleteMany({ where: mine })
    await prisma.avatarGenerationJob.deleteMany({ where: mine })
    await prisma.skillAvatar.deleteMany({ where: mine })
    await prisma.mediaAsset.deleteMany({ where: { uploadedById: mine.ownerId } })
    await prisma.libraryEntry.deleteMany({ where: { userId: mine.ownerId } })
    await prisma.skill.deleteMany({ where: { authorId: mine.ownerId } })
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, otherId] } } })
    await prisma.skillCard.deleteMany({ where: { sha256: cardSha256 } })
    await prisma.$disconnect()
    if (directory) await rm(directory, { recursive: true, force: true })
    if (config && originalConfig) Object.assign(config, originalConfig)
  })

  it.each(['legacy', 'variants'] as const)('in %s lets independent selection win over ambiguous anchors and old responses', async mode => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: mode, SKILLHUB_PROFILE: 'yitan-official', SKILL_AVATARS_ENABLED: true })
    const skill = await makeSkill()
    const entry = await makeEntry()
    const cloud = await avatars.ensureSkillAvatar({ ownerId, skillId: skill.id })
    const local = await avatars.ensureSkillAvatar({ ownerId, localSkillId: entry.id, input: { name: 'Local', description: 'Local', scenarios: [] } })
    await expect(avatars.ensureSkillAvatar({ ownerId, skillId: skill.id, localSkillId: entry.id })).rejects.toMatchObject({ code: 'AVATAR_IDENTITY_CONFLICT' })
    const old = { clientOperationId: randomUUID(), expectedRevision: 0, target: authTarget(skill.id), image: png() }
    const before = officialUpload.mock.calls.length
    expect((await upload(old, otherId)).statusCode).toBe(404)
    const first = await upload(old)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json()).toMatchObject({ selectionRevision: 1, avatarSource: 'custom', clientOperationId: old.clientOperationId })
    const repeat = await upload(old)
    expect(repeat.json()).toEqual(first.json())
    expect(officialUpload.mock.calls.length - before).toBe(1)
    expect((await upload({ ...old, image: png(4) })).json()).toMatchObject({ code: 'OPERATION_DIGEST_MISMATCH' })
    const legacy = await app.inject({ method: 'POST', url: `${prefix}/skills/${skill.id}/custom`, headers: { 'x-test-owner': ownerId }, payload: { image: png(2) } })
    expect(legacy.statusCode, legacy.body).toBe(200)
    expect(legacy.json()).toMatchObject({ selectionRevision: 2 })
    expect((await upload(old)).json()).toMatchObject({ resultRef: { revision: 1 }, current: { selectionRevision: 2 } })
    expect((await upload({ ...old, clientOperationId: randomUUID() })).json()).toMatchObject({ code: 'AVATAR_SELECTION_CONFLICT', selectionRevision: 2 })
    expect((await accountGet(`/api/skills/${skill.id}`)).json()).toMatchObject({ avatarUrl: legacy.json().avatarUrl, selectionRevision: 2 })
    expect(await prisma.skillAvatar.findUnique({ where: { id: cloud.id } })).toMatchObject({ skillId: skill.id, localSkillId: null })
    expect(await prisma.skillAvatar.findUnique({ where: { id: local.id } })).toMatchObject({ skillId: null, localSkillId: entry.id })
    expect((await accountGet(`/api/operations/avatar.upload/${old.clientOperationId}`, otherId)).statusCode).toBe(404)
  })

  it('returns pending for duplicate requests and reclaims only the unpublished selfhost image after a CAS conflict', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'variants', SKILLHUB_PROFILE: 'selfhost', FAL_KEY: undefined })
    const entry = await makeEntry()
    const operation = { clientOperationId: randomUUID(), expectedRevision: 0, target: {
      kind: 'entry', entryId: entry.id, expectedRevision: entry.revision, expectedAuthorSkillId: null,
    }, image: png(1) }
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    pauseUpload = async () => { entered.resolve(); await release.promise }
    const first = upload(operation)
    await entered.promise
    try {
      expect((await upload(operation)).statusCode).toBe(202)
      const second = await upload({ ...operation, image: png(3), clientOperationId: randomUUID() })
      expect(second.statusCode, second.body).toBe(200)
      expect(await builtin.readPublicMedia(second.json().avatarUrl)).toMatchObject({ bytes: Buffer.from(png(3).dataBase64, 'base64') })
      expect(await prisma.skillAvatar.count({ where: { ownerId, localSkillId: entry.id } })).toBe(0)
      expect((await accountGet(`${prefix}/local`)).json().items).toContainEqual(expect.objectContaining({
        localSkillId: entry.id, avatarUrl: second.json().avatarUrl, selectionRevision: 1,
      }))
      expect((await accountGet(`${prefix}/export?localSkillIds=${entry.id}`)).json().items).toMatchObject([{
        localSkillId: entry.id, selected: { kind: 'custom' }, custom: { url: second.json().avatarUrl },
      }])
      const disabled = await reset({ clientOperationId: randomUUID(), expectedRevision: 1, target: operation.target })
      expect(disabled.json()).toMatchObject({ code: 'AVATAR_GENERATION_DISABLED' })
      expect((await accountGet(`${prefix}/selection/entry/${entry.id}`)).json()).toMatchObject({
        avatarUrl: second.json().avatarUrl, selectionRevision: 1,
      })
      expect(await prisma.skillAvatar.count({ where: { ownerId, localSkillId: entry.id } })).toBe(0)
    } finally { release.resolve() }
    expect((await first).statusCode).toBe(409)
    const orphan = await prisma.mediaAsset.findFirstOrThrow({ where: { ownerRef: `skill-avatar-operation:${ownerId}:${operation.clientOperationId}` } })
    expect(orphan.status).toBe('staged')
    await expect(builtin.readPublicMedia(orphan.url!)).rejects.toMatchObject({ statusCode: 404 })
    expect(await cleanup.cleanStagedAvatarUpload()).toBe(true)
    expect(await prisma.mediaAsset.findUnique({ where: { id: orphan.id } })).toMatchObject({ status: 'deleted', url: null })
    const { createStorageRegistry } = await import('../providers/storage-registry.js')
    expect(await createStorageRegistry(config).read('media', orphan).head(orphan.storageKey!)).toBeNull()
    expect(await cleanup.cleanStagedAvatarUpload()).toBe(false)
  })

  it.each(['legacy', 'variants'] as const)('in %s restores with one ledger reservation and applies only the winning default', async mode => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: mode, SKILLHUB_PROFILE: mode === 'legacy' ? 'yitan-official' : 'selfhost',
      SKILL_AVATARS_ENABLED: true, FAL_KEY: 'fixture-fal-unused-key' })
    const skill = await makeSkill()
    const put = { clientOperationId: randomUUID(), target: authTarget(skill.id), expectedRevision: 0, image: png(8) }
    const customized = await upload(put)
    expect(customized.statusCode, customized.body).toBe(200)
    const intent = { clientOperationId: randomUUID(), target: put.target, expectedRevision: 1 }
    const [first, repeat] = await Promise.all([reset(intent), reset(intent)])
    for (const response of [first, repeat]) expect([200, 202]).toContain(response.statusCode)
    expect((await reset(intent)).json()).toMatchObject({ selectionRevision: 2, avatarUrl: customized.json().avatarUrl, restorePending: true })
    const task = await prisma.skillAvatar.findUniqueOrThrow({ where: { skillId: skill.id } })
    expect(await prisma.skillAvatarGenerationAttempt.count({ where: { avatarId: task.id, kind: 'restore' } })).toBe(1)
    const leaseToken = randomUUID()
    if (mode === 'variants') {
      const generated = await builtin.uploadMedia(Buffer.from(png().dataBase64, 'base64'), 'image/png', 'generated.png', {
        purpose: 'avatar', visibility: 'public', userId: ownerId, ownerRef: `fixture:${task.id}`,
      })
      await prisma.avatarGenerationJob.update({ where: { id: task.currentJobId! }, data: {
        status: 'transferring', leaseToken, submittedAt: new Date(), requestId: randomUUID(), assetId: generated.assetId, url: generated.url, path: 'meta',
        prompt: 'fixture prompt', promptSha256: createHash('sha256').update('fixture prompt').digest('hex'),
      } })
      expect(await jobs.persistAvatarJob(await jobs.readAvatarTask(prisma, task.id), { status: 'ready' })).toBe(true)
      expect((await accountGet(`${prefix}/selection/author/${skill.id}`)).json()).toMatchObject({
        avatarUrl: generated.url, avatarSource: 'generated', selectionRevision: 3, restorePending: false,
      })
    } else {
      // A new upload while the paid transfer is already leased cannot refund
      // that attempt or let its eventual result change the selected image.
      const generatedUrl = url('leased-default')
      await prisma.skillAvatar.update({ where: { id: task.id }, data: {
        status: 'transferring', leaseToken, submittedAt: new Date(), requestId: randomUUID(), assetId: 'ast_leased_default', url: generatedUrl, prompt: 'fixture prompt',
      } })
      const newer = await upload({ ...put, clientOperationId: randomUUID(), expectedRevision: 2, image: png(9) })
      expect(newer.statusCode, newer.body).toBe(200)
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-type': 'image/jpeg' } })))
      try { await avatars.processAvatar(await prisma.skillAvatar.findUniqueOrThrow({ where: { id: task.id } })) }
      finally { vi.unstubAllGlobals() }
      expect(await prisma.skillAvatar.findUnique({ where: { id: task.id } })).toMatchObject({ status: 'ready', url: generatedUrl })
      expect(await prisma.skillAvatarGenerationAttempt.findFirst({ where: { avatarId: task.id } })).toMatchObject({ releasedAt: null })
      expect((await accountGet(`${prefix}/selection/author/${skill.id}`)).json()).toMatchObject({
        avatarUrl: newer.json().avatarUrl, avatarSource: 'custom', selectionRevision: 3, restorePending: false,
      })
      expect(await prisma.skill.findUnique({ where: { id: skill.id } })).toMatchObject({ avatarUrl: newer.json().avatarUrl })
    }
  })

  it.each(['legacy', 'variants'] as const)('in %s remembers only used images and keeps an explicit default through late AI and readback', async mode => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: mode, SKILLHUB_PROFILE: mode === 'legacy' ? 'yitan-official' : 'selfhost',
      SKILL_AVATARS_ENABLED: true, FAL_KEY: 'fixture-fal-unused-key' })
    const skill = await makeSkill(), target = authTarget(skill.id)
    const path = `${prefix}/history/author/${skill.id}`
    expect((await accountGet(path)).json()).toEqual({ selectionRevision: 0, items: [] })
    const anchor = await avatars.ensureSkillAvatar({ ownerId, skillId: skill.id })
    const leaseToken = randomUUID(), requestId = randomUUID(), submittedAt = new Date()
    const work = { status: 'transferring', leaseToken, requestId, submittedAt, prompt: 'Late fixture' }
    if (mode === 'variants') await prisma.avatarGenerationJob.update({ where: { id: anchor.currentJobId! }, data: {
      ...work, path: 'meta', promptSha256: createHash('sha256').update(work.prompt).digest('hex'),
    } })
    else await prisma.skillAvatar.update({ where: { id: anchor.id }, data: work })
    const revisions = await prisma.skillVersion.count({ where: { skillId: skill.id } })
    const first = await upload({ target, clientOperationId: randomUUID(), expectedRevision: 0, image: png(31) })
    expect(first.statusCode, first.body).toBe(200)
    const second = await app.inject({ method: 'POST', url: `${prefix}/skills/${skill.id}/custom`,
      headers: { 'x-test-owner': ownerId }, payload: { image: png(32) } })
    expect(second.statusCode, second.body).toBe(200)
    const { items } = (await accountGet(path)).json()
    expect(items).toEqual([
      { id: expect.any(String), url: second.json().avatarUrl, current: true },
      { id: expect.any(String), url: first.json().avatarUrl, current: false },
      { id: expect.any(String), url: null, current: false },
    ])
    const same = await upload({ target, clientOperationId: randomUUID(), expectedRevision: 2, image: png(32) })
    expect(same.json()).toMatchObject({ resultRef: { outcome: 'unchanged', revision: 2 } })
    const op = { target, clientOperationId: randomUUID(), expectedRevision: 2, historyId: items[2].id }
    expect((await reset(op)).statusCode).toBe(400)
    expect((await history(op, otherId)).statusCode).toBe(404)
    const otherSkill = await makeSkill()
    expect((await history({ ...op, clientOperationId: randomUUID(), target: authTarget(otherSkill.id), expectedRevision: 0 })).json())
      .toMatchObject({ code: 'AVATAR_HISTORY_NOT_FOUND' })
    const beforeJobs = await prisma.avatarGenerationJob.count({ where: { logicalSkillId: anchor.id } })
    const selected = await history(op)
    expect(selected.statusCode, selected.body).toBe(200)
    const blank = { avatarUrl: null, avatarStatus: 'none', avatarSource: 'generated', selectionRevision: 3, restorePending: false }
    expect(selected.json()).toMatchObject({ ...blank, resultRef: { outcome: 'applied', revision: 3 } })
    expect((await history(op)).json()).toEqual(selected.json())
    expect((await history({ ...op, historyId: items[0].id })).json()).toMatchObject({ code: 'OPERATION_DIGEST_MISMATCH' })
    expect((await history({ ...op, clientOperationId: randomUUID() })).json()).toMatchObject({ code: 'AVATAR_SELECTION_CONFLICT' })
    expect((await accountGet(`/api/operations/avatar.history/${op.clientOperationId}`)).json())
      .toMatchObject({ status: 'completed', kind: 'avatar.history', resultRef: { revision: 3 } })
    expect((await accountGet(`/api/operations/avatar.history/${op.clientOperationId}`, otherId)).json())
      .toMatchObject({ code: 'OPERATION_NOT_FOUND' })
    const lateUrl = url(`late-${mode}`)
    if (mode === 'variants') {
      expect(await jobs.persistAvatarJob(await jobs.readAvatarTask(prisma, anchor.id), { status: 'ready', url: lateUrl, assetId: 'ast_late_variants' })).toBe(true)
    } else {
      await prisma.skillAvatar.update({ where: { id: anchor.id }, data: { assetId: 'ast_late_legacy', url: lateUrl } })
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-type': 'image/jpeg' } })))
      try { await avatars.processAvatar(await prisma.skillAvatar.findUniqueOrThrow({ where: { id: anchor.id } })) }
      finally { vi.unstubAllGlobals() }
    }
    expect(await prisma.avatarGenerationJob.count({ where: { logicalSkillId: anchor.id } })).toBe(beforeJobs)
    expect(await prisma.skillVersion.count({ where: { skillId: skill.id } })).toBe(revisions)
    expect((await accountGet(`${prefix}/selection/author/${skill.id}`)).json()).toMatchObject(blank)
    expect((await accountGet(`/api/skills/${skill.id}`)).json()).toMatchObject(blank)
    expect((await accountGet(`${prefix}/local`)).json().items).toContainEqual(expect.objectContaining({ skillId: skill.id, ...blank }))
    expect((await accountGet(`${prefix}/export?skillIds=${skill.id}`)).json().items).toMatchObject([{ selected: null, custom: null }])
    expect((await accountGet(path)).json().items.map((item: { url: string | null }) => item.url))
      .toEqual([null, second.json().avatarUrl, first.json().avatarUrl])
    const restored = await reset({ target, clientOperationId: randomUUID(), expectedRevision: 3 })
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json()).toMatchObject({ avatarSource: 'generated', avatarUrl: lateUrl, selectionRevision: 4 })
    const stock = (await accountGet(path)).json().items[0]
    expect(stock).toMatchObject({ url: lateUrl, current: true })
    const selectOld = await history({ ...op, clientOperationId: randomUUID(), expectedRevision: 4, historyId: items[1].id })
    expect(selectOld.json()).toMatchObject({ avatarUrl: first.json().avatarUrl, avatarSource: 'custom', selectionRevision: 5 })
    const selectGenerated = await history({ ...op, clientOperationId: randomUUID(), expectedRevision: 5, historyId: stock.id })
    expect(selectGenerated.json()).toMatchObject({ avatarUrl: lateUrl, avatarSource: 'generated', selectionRevision: 6 })
    expect((await accountGet(`${prefix}/export?skillIds=${skill.id}`)).json().items).toMatchObject([
      { selected: { kind: 'generated' }, variants: expect.arrayContaining([expect.objectContaining({ url: lateUrl })]), custom: null },
    ])
  })

  it('moves only verified entry history to its first author target and isolates actual ownership changes', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'variants', SKILLHUB_PROFILE: 'yitan-official' })
    const skill = await makeSkill(), entry = await makeEntry()
    const entryTarget = { kind: 'entry', entryId: entry.id, expectedAuthorSkillId: null, expectedRevision: entry.revision }
    const entryPath = `${prefix}/history/entry/${entry.id}`, authorPath = `${prefix}/history/author/${skill.id}`
    const put = await upload({ target: entryTarget, clientOperationId: randomUUID(), expectedRevision: 0, image: png(33) })
    expect(put.statusCode, put.body).toBe(200)
    const before = (await accountGet(entryPath)).json().items
    const { inheritAvatarChoice } = await import('../lib/avatar-selection.js')
    await prisma.$transaction(async tx => {
      const bound = await tx.libraryEntry.update({ where: { id: entry.id }, data: { authorSkillId: skill.id, revision: 2 } })
      await inheritAvatarChoice(tx, entry, bound)
    })
    const authorHistory = (await accountGet(authorPath)).json().items
    expect(authorHistory).toMatchObject(before.map(({ url, current }: { url: string | null; current: boolean }) => ({ url, current })))
    expect(authorHistory[1].id).not.toBe(before[1].id)
    expect((await history({ target: entryTarget, clientOperationId: randomUUID(), expectedRevision: 1, historyId: before[1].id })).json())
      .toMatchObject({ code: 'ENTRY_CHANGED' })
    const longUrl = `https://image.example.invalid/${'x'.repeat(10000)}`
    const row = { ownerId, skillId: skill.id, url: longUrl, source: 'generated' }
    expect(await prisma.skillAvatarHistory.createMany({ data: [row, row], skipDuplicates: true })).toEqual({ count: 1 })
    await expect(prisma.skillAvatarHistory.create({ data: { ...row, ownerId: otherId } })).rejects.toMatchObject({ code: 'P2003' })
    await expect(prisma.skillAvatarHistory.create({ data: { ...row, entryId: entry.id } })).rejects.toThrow()
    await prisma.skill.update({ where: { id: skill.id }, data: { authorId: ownerId } })
    expect(await prisma.skillAvatarHistory.count({ where: { skillId: skill.id } })).toBe(3)
    await prisma.skill.update({ where: { id: skill.id }, data: { authorId: otherId } })
    expect(await prisma.skill.findUnique({ where: { id: skill.id } })).toMatchObject({ avatarUrl: null, avatarStatus: 'none' })
    expect((await accountGet(authorPath, otherId)).json()).toEqual({ selectionRevision: 0, items: [] })
    expect((await accountGet(authorPath)).statusCode).toBe(404)
    expect(await prisma.skillAvatarHistory.count({ where: { entryId: entry.id } })).toBe(2)
    expect(await prisma.mediaAsset.findFirst({ where: { url: put.json().avatarUrl } })).toMatchObject({ status: 'ready' })
  })

  it('merges A and B into an existing author choice C and keeps the bound legacy anchor from overriding the chosen default', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'yitan-official', SKILL_AVATARS_ENABLED: true })
    const skill = await makeSkill(), entry = await makeEntry(), target = authTarget(skill.id)
    const local = { kind: 'entry', entryId: entry.id, expectedRevision: entry.revision, expectedAuthorSkillId: null }
    const anchor = await avatars.ensureSkillAvatar({ ownerId, localSkillId: entry.id,
      input: { name: 'Local', description: 'Local', scenarios: [] } })
    const c = await upload({ target, clientOperationId: randomUUID(), expectedRevision: 0, image: png(36) })
    const a = await upload({ target: local, clientOperationId: randomUUID(), expectedRevision: 0, image: png(34) })
    const b = await upload({ target: local, clientOperationId: randomUUID(), expectedRevision: 1, image: png(35) })
    for (const response of [a, b, c]) expect(response.statusCode, response.body).toBe(200)
    const entryHistory = (await accountGet(`${prefix}/history/entry/${entry.id}`)).json().items
    const { inheritAvatarChoice } = await import('../lib/avatar-selection.js')
    await prisma.$transaction(async tx => {
      const bound = await tx.libraryEntry.update({ where: { id: entry.id }, data: { authorSkillId: skill.id, revision: 2 } })
      await inheritAvatarChoice(tx, entry, bound)
    })
    const { items } = (await accountGet(`${prefix}/history/entry/${entry.id}`)).json()
    expect(items[0]).toMatchObject({ url: c.json().avatarUrl, current: true })
    expect(items).toHaveLength(4)
    expect(items).toEqual(expect.arrayContaining([a, b].map(response => expect.objectContaining({ url: response.json().avatarUrl, current: false }))))
    expect(await prisma.skillAvatar.findUnique({ where: { id: anchor.id } })).toMatchObject({ skillId: null })
    expect((await history({ target, clientOperationId: randomUUID(), expectedRevision: 1, historyId: entryHistory[0].id })).json())
      .toMatchObject({ code: 'AVATAR_HISTORY_NOT_FOUND' })
    const blank = await history({ target, clientOperationId: randomUUID(), expectedRevision: 1, historyId: items.find((item: { url: string | null }) => item.url === null).id })
    expect(blank.json()).toMatchObject({ avatarUrl: null, selectionRevision: 2 })
    await avatars.ensureEnrichmentAvatar(ownerId, skill.id)
    expect(await prisma.skillAvatar.count({ where: { skillId: skill.id } })).toBe(0)
    expect((await accountGet(`${prefix}/local`)).json().items).toContainEqual(expect.objectContaining({
      localSkillId: entry.id, skillId: skill.id, avatarUrl: null, selectionRevision: 2,
    }))
    const retry = await app.inject({ method: 'POST', url: `${prefix}/local/${entry.id}/retry`, headers: { 'x-test-owner': ownerId } })
    expect(retry.json()).toMatchObject({ avatarUrl: null, selectionRevision: 2 })
  })

  it('keeps a former author’s late legacy result on its task without writing the new owner’s Skill', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'yitan-official', SKILL_AVATARS_ENABLED: true })
    const skill = await makeSkill()
    const anchor = await avatars.ensureSkillAvatar({ ownerId, skillId: skill.id })
    const lateUrl = url('old-owner-late')
    const leased = await prisma.skillAvatar.update({ where: { id: anchor.id }, data: {
      status: 'transferring', requestId: randomUUID(), leaseToken: randomUUID(), submittedAt: new Date(),
      assetId: 'ast_old_owner_late', url: lateUrl, prompt: 'Late fixture',
    } })
    await prisma.skill.update({ where: { id: skill.id }, data: { authorId: otherId } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { headers: { 'content-type': 'image/jpeg' } })))
    try { await avatars.processAvatar(leased) } finally { vi.unstubAllGlobals() }
    expect(await prisma.skillAvatar.findUnique({ where: { id: anchor.id } })).toMatchObject({ ownerId, status: 'ready', url: lateUrl })
    expect(await prisma.skill.findUnique({ where: { id: skill.id } })).toMatchObject({ authorId: otherId, avatarUrl: null, avatarStatus: 'none' })
    expect((await accountGet(`${prefix}/history/author/${skill.id}`, otherId)).json()).toEqual({ items: [], selectionRevision: 0 })
  })

  it.each(['selfhost', 'yitan-official'] as const)('reuses a migrated R15 media key in %s without a raw byte SHA', async profile => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: profile, FAL_KEY: undefined })
    const skill = await makeSkill(), target = authTarget(skill.id)
    const image = png(37)
    const first = await upload({ target, clientOperationId: randomUUID(), expectedRevision: 0, image })
    expect(first.statusCode, first.body).toBe(200)
    const avatarUrl = first.json().avatarUrl
    await prisma.skillAvatarHistory.updateMany({ where: { skillId: skill.id, url: avatarUrl }, data: { imageSha256: null } })
    if (profile === 'yitan-official') {
      expect(await prisma.mediaAsset.findUnique({ where: { url: avatarUrl } })).toMatchObject({ mimeType: null })
    }
    const before = await prisma.mediaAsset.count({ where: { uploadedById: ownerId } })
    const again = await upload({ target, clientOperationId: randomUUID(), expectedRevision: 1, image })
    expect(again.json()).toMatchObject({ avatarUrl, resultRef: { outcome: 'unchanged', revision: 1 } })
    expect(await prisma.mediaAsset.count({ where: { uploadedById: ownerId } })).toBe(before)
    expect(await prisma.skillAvatarHistory.findMany({ where: { skillId: skill.id, url: avatarUrl } })).toMatchObject([
      { imageSha256: createHash('sha256').update(Buffer.from(image.dataBase64, 'base64')).digest('hex') },
    ])
    const asset = await prisma.mediaAsset.findUniqueOrThrow({ where: { url: avatarUrl } })
    const clientOperationId = randomUUID()
    await prisma.operationReceipt.create({ data: { ownerId, kind: 'avatar.upload', clientOperationId, digest: 'a'.repeat(64),
      leaseGeneration: 1, leaseUntil: new Date(1000), createdAt: new Date(0), expiresAt: new Date(1000) } })
    await prisma.mediaAsset.update({ where: { id: asset.id }, data: {
      ownerRef: `skill-avatar-operation:${ownerId}:${clientOperationId}`, status: 'staged',
    } })
    try {
      expect(await cleanup.cleanStagedAvatarUpload()).toBe(false)
      expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ status: 'staged', url: avatarUrl })
    } finally {
      await prisma.mediaAsset.update({ where: { id: asset.id }, data: { ownerRef: asset.ownerRef, status: 'ready' } })
    }
  })

  it('takes over an abandoned history receipt without repeating an applied selection', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'yitan-official' })
    const skill = await makeSkill(), target = authTarget(skill.id)
    const put = await upload({ target, clientOperationId: randomUUID(), expectedRevision: 0, image: png(38) })
    expect(put.statusCode, put.body).toBe(200)
    const { items } = (await accountGet(`${prefix}/history/author/${skill.id}`)).json()
    const intent = { target, clientOperationId: randomUUID(), expectedRevision: 1, historyId: items[1].id }
    const { claimOperation, operationDigest } = await import('../lib/operation-receipts.js')
    const key = { ownerId, kind: 'avatar.history' as const, clientOperationId: intent.clientOperationId }
    expect((await claimOperation({ ...key, digest: operationDigest('skills.avatar-history.v1', {
      target, expectedRevision: intent.expectedRevision, historyId: intent.historyId,
    }) })).status).toBe('claimed')
    expect((await history(intent)).statusCode).toBe(202)
    await prisma.operationReceipt.update({ where: { ownerId_kind_clientOperationId: key },
      data: { leaseUntil: new Date(Date.now() - 1_000) } })
    const [first, second] = await Promise.all([history(intent), history(intent)])
    expect([first.statusCode, second.statusCode].sort()).toEqual(expect.arrayContaining([200]))
    expect([200, 202]).toContain(second.statusCode)
    expect((await history(intent)).json()).toMatchObject({ avatarUrl: null, selectionRevision: 2, resultRef: { revision: 2 } })
    expect(await prisma.operationReceipt.findUniqueOrThrow({ where: { ownerId_kind_clientOperationId: key } })).toMatchObject({
      leaseGeneration: 2, leaseUntil: null,
    })
  })

  it('enforces exclusive targets, owner scope and the editable entry revision', async () => {
    const entry = await makeEntry(), skill = await makeSkill()
    const row = { ownerId, revision: 1, customUrl: url('fixture') }
    await expect(prisma.skillAvatarChoice.create({ data: row })).rejects.toThrow()
    await expect(prisma.skillAvatarChoice.create({ data: { ...row, skillId: skill.id, entryId: entry.id } })).rejects.toThrow()
    await expect(prisma.skillAvatarChoice.create({ data: { ...row, ownerId: otherId, skillId: skill.id } })).rejects.toThrow()
    await prisma.skillAvatarChoice.create({ data: { ...row, entryId: entry.id } })
    await expect(prisma.skillAvatarChoice.create({ data: { ...row, entryId: entry.id } })).rejects.toThrow()
    const operation = { clientOperationId: randomUUID(), target: {
      kind: 'entry', entryId: entry.id, expectedRevision: 1, expectedAuthorSkillId: null,
    }, expectedRevision: 1, image: png() }
    await prisma.libraryEntry.update({ where: { id: entry.id }, data: { revision: 2, authorSkillId: skill.id } })
    expect((await upload(operation)).json()).toMatchObject({ code: 'ENTRY_CHANGED' })
    const copy = await makeEntry('team')
    expect((await upload({ ...operation, clientOperationId: randomUUID(), target: { ...operation.target, entryId: copy.id } })).statusCode).toBe(403)
  })

  it('rejects legacy anchor claims and conflicting canonical keys in registration, upload and reset', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'yitan-official', SKILL_AVATARS_ENABLED: true })
    const headers = { 'x-test-owner': otherId }
    const input = { name: 'Legacy fixture', description: 'Legacy fixture', scenarios: [] }
    const skill = await makeSkill(otherId), wrongSkill = await makeSkill(otherId)
    const detached = await avatars.ensureSkillAvatar({ ownerId: otherId, localSkillId: 'detached-fixture', input })
    const createAnchor = (localSkillId: string, skillId?: string) => prisma.skillAvatar.create({ data: {
      ownerId: otherId, localSkillId, skillId, status: 'cancelled', input, inputFingerprint: localSkillId, promptVersion: 'fixture',
    } })
    const fixtures = [{ key: detached.localSkillId!, skillId: skill.id }]
    for (const deleted of [true, false]) {
      const author = deleted ? skill : await makeSkill(otherId)
      const entry = await makeEntry('local', otherId)
      await prisma.libraryEntry.update({ where: { id: entry.id }, data: {
        authorSkillId: deleted ? author.id : wrongSkill.id, deletedAt: deleted ? new Date() : null,
      } })
      const task = await createAnchor(entry.id, author.id)
      const alias = `canonical-${deleted}`
      await prisma.skillAvatarAlias.create({ data: { ownerId: otherId, aliasLocalId: alias, avatarId: task.id } })
      fixtures.push({ key: alias, skillId: author.id })
    }
    const direct = await createAnchor('shadow-fixture')
    await prisma.skillAvatarAlias.create({ data: { ownerId: otherId, aliasLocalId: direct.localSkillId!, avatarId: detached.id } })
    fixtures.push({ key: direct.localSkillId!, skillId: skill.id })
    const before = await prisma.skillAvatar.findMany({ where: { ownerId: otherId }, orderBy: { id: 'asc' } })
    for (const { key, skillId } of fixtures) {
      const payload = { localSkillId: key, skillId, ...input }
      const registered = await app.inject({ method: 'POST', url: `${prefix}/local`, headers, payload })
      expect(registered.statusCode, registered.body).toBe(409)
      const written = await app.inject({ method: 'POST', url: `${prefix}/local/custom`, headers, payload: { ...payload, image: png() } })
      expect(written.statusCode, written.body).toBe(409)
      const cleared = await app.inject({ method: 'DELETE', url: `${prefix}/local/${key}/custom`, headers })
      if (key !== detached.localSkillId) expect(cleared.statusCode, cleared.body).toBe(409)
      else expect(cleared.statusCode, cleared.body).toBe(200)
    }
    expect(await prisma.skillAvatar.findMany({ where: { ownerId: otherId }, orderBy: { id: 'asc' } })).toEqual(before)
    expect(await prisma.skillAvatarChoice.count({ where: { ownerId: otherId } })).toBe(0)
  })

  it('projects the author choice from an old local registration after first binding', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'yitan-official' })
    const entry = await makeEntry(), skill = await makeSkill()
    await prisma.skillAvatarChoice.create({ data: { ownerId, entryId: entry.id, revision: 1, customUrl: url('before-binding') } })
    const { inheritAvatarChoice } = await import('../lib/avatar-selection.js')
    await prisma.$transaction(async tx => {
      const bound = await tx.libraryEntry.update({ where: { id: entry.id }, data: { authorSkillId: skill.id, revision: 2 } })
      await inheritAvatarChoice(tx, entry, bound)
    })
    const newer = await upload({ clientOperationId: randomUUID(), expectedRevision: 1, target: authTarget(skill.id), image: png(6) })
    expect(newer.statusCode, newer.body).toBe(200)
    const old = await app.inject({ method: 'POST', url: `${prefix}/local`, headers: { 'x-test-owner': ownerId }, payload: {
      localSkillId: entry.id, name: 'Entry alias', description: 'Entry alias', scenarios: [],
    } })
    expect(old.statusCode, old.body).toBe(200)
    expect(old.json()).toMatchObject({ skillId: skill.id, avatarUrl: newer.json().avatarUrl, selectionRevision: 2 })
    expect(await prisma.skillAvatarChoice.findFirst({ where: { entryId: entry.id } })).toMatchObject({ customUrl: url('before-binding') })
  })

  it.each(['legacy-race', 'expired-lease'] as const)('reclaims media after a %s upload loses', async race => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'selfhost', FAL_KEY: undefined })
    const skill = await makeSkill(), target = authTarget(skill.id)
    const operation = { clientOperationId: randomUUID(), expectedRevision: 0, target, image: png(14) }
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    pausePut = async () => { entered.resolve(); await release.promise }
    const first = race === 'legacy-race'
      ? app.inject({ method: 'POST', url: `${prefix}/skills/${skill.id}/custom`, headers: { 'x-test-owner': ownerId }, payload: { image: operation.image } })
      : upload(operation)
    await entered.promise
    const asset = await prisma.mediaAsset.findFirstOrThrow({ where: { uploadedById: ownerId, status: 'uploading' }, orderBy: { createdAt: 'desc' } })
    const { createStorageRegistry } = await import('../providers/storage-registry.js')
    const store = createStorageRegistry(config).read('media', asset)
    try {
      const winner = await upload({ ...operation, clientOperationId: randomUUID(), image: png(15) })
      expect(winner.statusCode, winner.body).toBe(200)
      if (race === 'expired-lease') {
        await prisma.operationReceipt.update({ where: { ownerId_kind_clientOperationId: {
          ownerId, kind: 'avatar.upload', clientOperationId: operation.clientOperationId,
        } }, data: { leaseUntil: new Date(Date.now() - 1000) } })
        expect((await upload(operation)).statusCode).toBe(409)
        expect(await cleanup.cleanStagedAvatarUpload()).toBe(true)
        expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ status: 'deleted' })
      }
    } finally { release.resolve() }
    expect((await first).statusCode).toBe(409)
    expect(await store.head(asset.storageKey!)).not.toBeNull()
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toMatchObject({ status: 'staged' })
    expect(await cleanup.cleanStagedAvatarUpload()).toBe(true)
    expect(await store.head(asset.storageKey!)).toBeNull()
    expect(await cleanup.cleanStagedAvatarUpload()).toBe(false)
  })

  it('pins the reset variant even when an older job from a different style finishes last', async () => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'variants', SKILLHUB_PROFILE: 'yitan-official', SKILL_AVATARS_ENABLED: true })
    const skill = await makeSkill(), target = authTarget(skill.id)
    const anchor = await avatars.ensureSkillAvatar({ ownerId, skillId: skill.id })
    const style = { ...classicAvatarStyle, styleId: `choice-reset-${randomUUID()}` }
    const content = canonicalJson(style)
    await prisma.avatarStyleVersion.create({ data: { styleId: style.styleId, styleVersion: style.styleVersion,
      content, contentSha256: contentSha256(content), source: 'repository' } })
    const claim = async () => {
      const task = await jobs.readAvatarTask(prisma, anchor.id)
      const job = await prisma.avatarGenerationJob.update({ where: { id: task.currentJobId! }, data: {
        status: 'transferring', leaseToken: randomUUID(), requestId: randomUUID(), submittedAt: new Date(),
        path: 'meta', prompt: 'Fixture', promptSha256: createHash('sha256').update('Fixture').digest('hex'),
      } })
      return { ...task, ...job, job }
    }
    const older = await claim()
    const { lockUserMutation } = await import('../lib/mutation-lock.js')
    await prisma.$transaction(async tx => {
      await lockUserMutation(tx, ownerId)
      await jobs.createAvatarJob(tx, anchor, 'create', style)
    })
    const selected = await claim()
    await avatars.uploadCustomAvatar({ ownerId, skillId: skill.id, image: png(10) })
    const resetResult = await reset({ target, clientOperationId: randomUUID(), expectedRevision: 0 })
    expect(resetResult.statusCode, resetResult.body).toBe(200)
    expect(resetResult.json()).toMatchObject({ restorePending: true, selectionRevision: 1 })
    await jobs.persistAvatarJob(selected, { status: 'ready', assetId: 'ast_restore_winner', url: url('restore-winner') })
    await jobs.persistAvatarJob(older, { status: 'ready', assetId: 'ast_restore_history', url: url('restore-history') })
    const variant = await prisma.avatarVariant.findUniqueOrThrow({ where: { jobId: selected.job.id } })
    expect(await prisma.avatarSelection.findUnique({ where: { ownerId_logicalSkillId: { ownerId, logicalSkillId: anchor.id } } })).toMatchObject({ variantId: variant.id })
    expect((await accountGet(`${prefix}/selection/author/${skill.id}`)).json()).toMatchObject({
      avatarUrl: url('restore-winner'), avatarSource: 'generated', selectionRevision: 2, restorePending: false,
    })
  })

  it.each(['missing', 'deleted', 'rebound'] as const)('parks enrichment when the alias has a %s canonical entry but accepts a manual choice', async state => {
    Object.assign(config, { SKILL_AVATAR_MODEL_READS: 'legacy', SKILLHUB_PROFILE: 'yitan-official', SKILL_AVATARS_ENABLED: true })
    const skill = await makeSkill(otherId), entry = await makeEntry('local', otherId)
    await prisma.libraryEntry.update({ where: { id: entry.id }, data: { authorSkillId: skill.id } })
    let oldKey = randomUUID()
    if (state !== 'missing') {
      const canonical = await makeEntry('local', otherId)
      oldKey = canonical.id
      await prisma.libraryEntry.update({ where: { id: canonical.id }, data: {
        authorSkillId: state === 'rebound' ? (await makeSkill(otherId)).id : skill.id,
        deletedAt: state === 'deleted' ? new Date() : null,
      } })
    }
    const task = await prisma.skillAvatar.create({ data: { ownerId: otherId, localSkillId: oldKey, status: 'cancelled',
      input: {}, inputFingerprint: 'ambiguous', promptVersion: 'fixture' } })
    await prisma.skillAvatarAlias.create({ data: { ownerId: otherId, aliasLocalId: entry.id, avatarId: task.id } })
    await expect(avatars.ensureEnrichmentAvatar(otherId, skill.id)).rejects.toMatchObject({ code: 'AVATAR_IDENTITY_CONFLICT' })
    expect(await prisma.skillAvatar.findUnique({ where: { id: task.id } })).toEqual(task)
    expect(await prisma.skillAvatar.count({ where: { skillId: skill.id } })).toBe(0)
    const manual = await upload({ clientOperationId: randomUUID(), expectedRevision: 0, target: authTarget(skill.id), image: png(18) }, otherId)
    expect(manual.statusCode, manual.body).toBe(200)
    expect((await accountGet(`/api/skills/${skill.id}`, otherId)).json()).toMatchObject({ avatarUrl: manual.json().avatarUrl, selectionRevision: 1 })
    expect(await prisma.skillAvatar.findUnique({ where: { id: task.id } })).toEqual(task)
  })

  it('counts unknown Picem POSTs and leaves them for reconciliation even after an operation expires', async () => {
    const operationId = randomUUID()
    await prisma.operationReceipt.create({ data: {
      ownerId, kind: 'avatar.upload', clientOperationId: operationId, digest: 'f'.repeat(64), leaseGeneration: 1,
      createdAt: new Date(0), leaseUntil: new Date(1000), expiresAt: new Date(1000),
    } })
    for (const status of ['upload_unknown', 'uploading']) {
      await prisma.mediaAsset.create({ data: { id: randomUUID(), uploadedById: ownerId, purpose: 'avatar', visibility: 'public',
        ownerRef: `skill-avatar-operation:${ownerId}:${operationId}`, status, createdAt: new Date(0) } })
    }
    expect(await cleanup.countUnresolvedPicemAvatarUploads()).toBe(2)
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    try { expect(await cleanup.cleanStagedAvatarUpload()).toBe(false) }
    finally { vi.unstubAllGlobals() }
    expect(network).not.toHaveBeenCalled()
    expect(await prisma.mediaAsset.count({ where: { ownerRef: `skill-avatar-operation:${ownerId}:${operationId}`, assetId: null } })).toBe(2)
  })
})
