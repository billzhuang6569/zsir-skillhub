import { createHash, randomUUID } from 'node:crypto'
import { Prisma, PrismaClient, type SkillAvatar } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { classicAvatarStyle } from './avatar-style-catalog.js'
import type { AvatarTask } from './avatar-jobs.js'

const url = process.env.SKILLHUB_PG_TEST_URL
const matrix = ['legacy', 'variants'].flatMap(mode => ['yitan-official', 'selfhost'].map(profile => ({ mode, profile })))
describe.skipIf(!url).each(matrix)('avatar anti-stale $mode / $profile (PostgreSQL)', ({ mode, profile }) => {
  const ownerId = randomUUID()
  const config = { SKILL_AVATAR_MODEL_READS: mode, SKILLHUB_PROFILE: profile, SKILL_AVATARS_ENABLED: true,
    FAL_KEY: 'fixture-key-only', PICEM_API_KEY: 'fixture-media-only', AI_MAX_CONCURRENT: 2, SKILL_AVATAR_DAILY_LIMIT: 10_000 }
  let prisma: PrismaClient
  let avatars: typeof import('./skill-avatars.js')
  let jobs: typeof import('./avatar-jobs.js')
  let recovery: typeof import('./avatar-recovery.js')
  let state: typeof import('./avatar-recovery-state.js')
  let ops: typeof import('../ops/skill-avatars.js')
  let legacyMirror: typeof import('./avatar-model.js')
  let submitCount = 0, historyCount = 0
  let loseResponse = false, headFails = false
  let aiConfigured = true
  let historyMode: 'unique' | 'zero' | 'multiple' | 'forbidden' | 'incomplete' | 'wrong_parameters' = 'unique'
  const requests: Array<{ request_id: string; endpoint_id: string; sent_at: string; json_input: unknown }> = []
  const draft = vi.fn(), upload = vi.fn(), download = vi.fn()
  const logger = { warn: vi.fn(), info: vi.fn() } as unknown as FastifyBaseLogger
  const generatedUrl = profile === 'selfhost' ? `/media/aa/${'a'.repeat(64)}.jpg` : 'https://picem-media.whatonearth.work/avatar.jpg'
  const future = new Date('2999-01-01T00:00:00Z')
  beforeAll(async () => {
    vi.resetModules()
    prisma = new PrismaClient({ datasources: { db: { url } } })
    const scoped = prisma.$extends({ query: {
      skill: { async findMany({ args, query }) { args.where = { AND: [args.where ?? {}, { authorId: ownerId }] }; return query(args) } },
      skillAvatar: { async findMany({ args, query }) { args.where = { AND: [args.where ?? {}, { ownerId }] }; return query(args) } },
      avatarGenerationJob: { async findMany({ args, query }) { args.where = { AND: [args.where ?? {}, { ownerId }] }; return query(args) } },
    } })
    vi.doMock('../db.js', () => ({ db: scoped }))
    vi.doMock('../config.js', () => ({ config }))
    vi.doMock('../routes/skills.js', () => ({ requestConfiguredAiDraft: draft }))
    vi.doMock('./ai-settings.js', () => ({ resolveAiConfig: async () => aiConfigured ? { model: 'fixture' } : null,
      aiStatus: () => ({ configured: aiConfigured }) }))
    vi.doMock('./media.js', () => ({ uploadMedia: upload, publicImageUrl: (value: string): string => value }))
    vi.doMock('./fal.js', async original => ({ ...await original<typeof import('./fal.js')>(), downloadFalAvatar: download }))
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const target = String(input)
      if (init?.method === 'HEAD') return new Response(null, { status: headFails ? 503 : 200, headers: { 'content-type': 'image/jpeg' } })
      if (target.startsWith('https://queue.fal.run/') && init?.method === 'POST') {
        submitCount += 1
        const request_id = randomUUID()
        requests.push({ request_id, endpoint_id: target.slice('https://queue.fal.run/'.length),
          sent_at: new Date().toISOString(), json_input: JSON.parse(String(init.body)) as unknown })
        if (loseResponse) throw new Error('response lost after acceptance')
        return Response.json({ request_id })
      }
      if (target.startsWith('https://api.fal.ai/')) {
        historyCount += 1
        if (historyMode === 'forbidden') return new Response(null, { status: 403 })
        let items = requests
        if (historyMode === 'zero') items = []
        if (historyMode === 'multiple') items = [...requests, ...requests.map(item => ({ ...item, request_id: randomUUID() }))]
        if (historyMode === 'wrong_parameters') items = requests.map(item => ({ ...item, json_input: { prompt: 'forged' } }))
        return Response.json({ items, has_more: historyMode === 'incomplete', next_cursor: historyMode === 'incomplete' ? 'same-page' : null })
      }
      if (target.endsWith('/status')) return Response.json({ status: 'IN_PROGRESS' })
      throw new Error('unexpected fixture request')
    }))
    avatars = await import('./skill-avatars.js'); jobs = await import('./avatar-jobs.js')
    recovery = await import('./avatar-recovery.js'); state = await import('./avatar-recovery-state.js')
    ops = await import('../ops/skill-avatars.js'); legacyMirror = await import('./avatar-model.js')
    await prisma.user.create({ data: { id: ownerId, email: `${ownerId}@example.test`, displayName: 'Avatar recovery fixture' } })
  })
  beforeEach(async () => {
    submitCount = 0; historyCount = 0; requests.length = 0; loseResponse = false; headFails = false; historyMode = 'unique'
    config.SKILL_AVATARS_ENABLED = true; config.FAL_KEY = 'fixture-key-only'; config.PICEM_API_KEY = 'fixture-media-only'
    config.SKILL_AVATAR_DAILY_LIMIT = 10_000; aiConfigured = true
    draft.mockReset().mockResolvedValue('A square illustration of leaves and ribbons. '.repeat(10) + randomUUID() + classicAvatarStyle.legacy.fixedStyle)
    upload.mockReset().mockResolvedValue({ assetId: 'fixture-asset', url: generatedUrl })
    download.mockReset().mockResolvedValue(Buffer.from('fixture JPEG'))
    await prisma.skillAvatar.updateMany({ where: { ownerId }, data: { nextAttemptAt: future, recoveryAfter: future } })
    await prisma.avatarGenerationJob.updateMany({ where: { ownerId }, data: { nextAttemptAt: future, recoveryAfter: future } })
  })
  afterAll(async () => {
    if (!prisma) return
    await prisma.avatarSelection.deleteMany({ where: { ownerId } })
    await prisma.skillAvatarGenerationAttempt.deleteMany({ where: { avatar: { ownerId } } })
    await prisma.skillAvatar.updateMany({ where: { ownerId }, data: { currentJobId: null } })
    await prisma.avatarVariant.deleteMany({ where: { ownerId } })
    await prisma.localAiLease.deleteMany({ where: { userId: ownerId } })
    await prisma.avatarGenerationJob.deleteMany({ where: { ownerId } })
    await prisma.skillAvatar.deleteMany({ where: { ownerId } })
    await prisma.skill.deleteMany({ where: { authorId: ownerId } })
    await prisma.user.delete({ where: { id: ownerId } })
    await prisma.$disconnect()
    vi.doUnmock('../db.js'); vi.doUnmock('../config.js'); vi.doUnmock('../routes/skills.js')
    vi.doUnmock('./ai-settings.js'); vi.doUnmock('./media.js'); vi.doUnmock('./fal.js')
    vi.unstubAllGlobals()
  })

  async function read(id: string): Promise<AvatarTask> {
    return mode === 'variants' ? jobs.readAvatarTask(prisma, id) : prisma.skillAvatar.findUniqueOrThrow({ where: { id } })
  }
  async function patch(id: string, data: Prisma.SkillAvatarUpdateInput): Promise<void> {
    await prisma.$transaction(async tx => {
      if (mode === 'variants') {
        const anchor = await tx.skillAvatar.findUniqueOrThrow({ where: { id } })
        await tx.avatarGenerationJob.update({ where: { id: anchor.currentJobId! }, data: { ...data,
          ...(typeof data.prompt === 'string' ? { promptSha256: createHash('sha256').update(data.prompt).digest('hex'), path: 'direct' } : {}),
        } as Prisma.AvatarGenerationJobUpdateInput })
        await jobs.mirrorAvatarJob(tx, id)
      } else {
        await tx.skillAvatar.update({ where: { id }, data })
        await legacyMirror.mirrorSkillAvatar(tx, id)
      }
    })
  }
  async function fixture(): Promise<AvatarTask> {
    const skill = await prisma.skill.create({ data: { authorId: ownerId, name: randomUUID(), displayName: 'Research', analysisStatus: 'completed' } })
    const anchor = await avatars.ensureSkillAvatar({ ownerId, skillId: skill.id })
    return read(anchor.id)
  }
  async function run(id: string): Promise<void> {
    await patch(id, { leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 180_000) })
    await avatars.runClaimedAvatar(await read(id), logger)
  }
  async function attempts(id: string): Promise<number> { return prisma.skillAvatarGenerationAttempt.count({ where: { avatarId: id } }) }
  async function fail(id: string, extra: Prisma.SkillAvatarUpdateInput = {}): Promise<void> {
    await patch(id, { status: 'failed', attempts: 5, errorCode: 'prompt_timeout', recoveryReason: 'transient_failure',
      recoveryAfter: new Date(0), nextAttemptAt: new Date(0), leaseToken: null, leaseUntil: null, ...extra })
  }

  it('covers completed/failed profiles and ended enrichment; disabled scans record intent without paid tasks', async () => {
    const skills = await Promise.all(Array.from({ length: 12 }, (_, index) => ['completed', 'failed', 'unanalysed'][index % 3])
      .map(analysisStatus => prisma.skill.create({ data: {
      authorId: ownerId, name: randomUUID(), displayName: 'No image', analysisStatus, enrichment: { create: { phase: 'done' } },
    } })))
    config.SKILL_AVATARS_ENABLED = false; config.FAL_KEY = ''
    await recovery.scanAvatarCoverage()
    expect(await prisma.skillAvatar.count({ where: { ownerId } })).toBe(0)
    expect(await prisma.skillEnrichment.count({ where: { skillId: { in: skills.map(skill => skill.id) }, avatarCheckedAt: { not: null } } })).toBe(10)
    await recovery.scanAvatarCoverage()
    const rows = await prisma.skillEnrichment.findMany({ where: { skillId: { in: skills.map(skill => skill.id) } } })
    expect(rows.every(row => row.avatarCheckedAt && row.avatarRecoveryReason === 'generation_disabled')).toBe(true)
    config.SKILL_AVATARS_ENABLED = true; config.FAL_KEY = 'fixture-key-only'
    await recovery.scanAvatarCoverage(new Date(Date.now() + 6 * 60_000))
    await recovery.scanAvatarCoverage(new Date(Date.now() + 6 * 60_000))
    expect(await prisma.skillAvatar.count({ where: { ownerId } })).toBe(12)
    for (const skill of skills) {
      const anchor = await prisma.skillAvatar.findUniqueOrThrow({ where: { skillId: skill.id } })
      expect(await attempts(anchor.id)).toBe(1)
    }
    expect(submitCount).toBe(0)
  })

  it('repairs a proven entry binding and image projection without a new ledger entry', async () => {
    const task = await fixture()
    await patch(task.id, { status: 'ready', assetId: 'fixture-ready', url: generatedUrl })
    // A ready legacy variant needs the same stable path the original mirror records.
    if (mode === 'variants') {
      const current = await read(task.id)
      await prisma.avatarVariant.create({ data: { ownerId, logicalSkillId: task.id, jobId: current.job!.id,
        styleId: current.job!.styleId, styleVersion: current.job!.styleVersion, generationRevision: current.job!.generationRevision,
        inputFingerprint: current.inputFingerprint, path: 'direct', promptVersion: current.promptVersion, assetId: 'fixture-ready', url: generatedUrl } })
    }
    await prisma.skill.update({ where: { id: task.skillId! }, data: { avatarUrl: null } })
    await avatars.ensureEnrichmentAvatar(ownerId, task.skillId!)
    expect(await attempts(task.id)).toBe(1)
    const displayed = mode === 'variants'
      ? avatars.avatarDto(await jobs.readAvatarTask(prisma, task.id)).avatarUrl
      : (await prisma.skill.findUniqueOrThrow({ where: { id: task.skillId! } })).avatarUrl
    expect(displayed).toBe(generatedUrl)
    expect(submitCount).toBe(0)
  })

  it('binds only an active, proven account entry and never recovers a tombstoned local object', async () => {
    const cardSha256 = randomUUID(), entryId = randomUUID()
    const skill = await prisma.skill.create({ data: { authorId: ownerId, name: randomUUID(), displayName: 'Entry binding', analysisStatus: 'completed' } })
    await prisma.skillCard.create({ data: { sha256: cardSha256, contentHash: cardSha256, size: 1, storageKey: 'fixture' } })
    await prisma.libraryEntry.create({ data: { id: entryId, userId: ownerId, cardSha256, name: 'Entry binding',
      requestDigest: 'fixture', authorSkillId: skill.id } })
    try {
      const task = await avatars.ensureSkillAvatar({ ownerId, localSkillId: entryId, input: { name: 'Entry binding', description: 'Fixture', scenarios: [] } })
      expect(task.skillId).toBeNull()
      await avatars.ensureEnrichmentAvatar(ownerId, skill.id)
      expect((await read(task.id)).skillId).toBe(skill.id)
      expect(await attempts(task.id)).toBe(1)
      // A local-only entry tombstone cannot acquire new generation rights.
      await prisma.skillAvatar.update({ where: { id: task.id }, data: { skillId: null } })
      await prisma.libraryEntry.update({ where: { id: entryId }, data: { deletedAt: new Date() } })
      await fail(task.id)
      await recovery.sweepAvatarRecovery()
      expect((await read(task.id)).status).toBe('failed'); expect(await attempts(task.id)).toBe(1)
      expect(submitCount).toBe(0)
    } finally {
      await prisma.libraryEntry.delete({ where: { id: entryId } })
      await prisma.skillCard.delete({ where: { sha256: cardSha256 } })
    }
  })

  it('recovers a lost accepted response by history only, including concurrent sweepers; actual fal POST count stays one', async () => {
    const task = await fixture(); loseResponse = true
    await run(task.id)
    expect((await read(task.id)).status).toBe('needs_review'); expect(submitCount).toBe(1)
    await patch(task.id, { recoveryAfter: new Date(0) })
    await Promise.all([recovery.sweepAvatarRecovery(), recovery.sweepAvatarRecovery()])
    const current = await read(task.id)
    expect(current).toMatchObject({ status: 'awaiting', requestId: requests[0].request_id, reconciliationCount: 1 })
    expect(historyCount).toBe(1); expect(submitCount).toBe(1); expect(await attempts(task.id)).toBe(1)
    await run(task.id)
    expect((await read(task.id)).status).toBe('awaiting'); expect(submitCount).toBe(1)
  })

  it.each(['zero', 'multiple', 'forbidden', 'incomplete', 'wrong_parameters'] as const)('keeps %s history quarantined after three bounded free checks', async history => {
    const task = await fixture(); loseResponse = true; historyMode = history
    await run(task.id)
    for (let index = 0; index < 4; index += 1) {
      await patch(task.id, { recoveryAfter: new Date(0) })
      await recovery.sweepAvatarRecovery()
    }
    expect(await read(task.id)).toMatchObject({ status: 'needs_review', requestId: null, reconciliationCount: 3,
      recoveryReason: 'manual_reconciliation_required' })
    expect(submitCount).toBe(1); expect(await attempts(task.id)).toBe(1)
  })

  it('reclaims expired submitting intent for free reconciliation without another POST', async () => {
    const task = await fixture(); loseResponse = true
    await run(task.id)
    await patch(task.id, { status: 'submitting', leaseToken: 'crashed', leaseUntil: new Date(0) })
    await run(task.id) // The ordinary lease-reclaim path quarantines submit intent.
    await patch(task.id, { recoveryAfter: new Date(0), leaseToken: 'crashed-again', leaseUntil: new Date(0) })
    await recovery.sweepAvatarRecovery()
    expect((await read(task.id)).status).toBe('awaiting')
    expect(submitCount).toBe(1); expect(await attempts(task.id)).toBe(1)
  })

  it('reduces unchanged awaiting polling after 30 minutes and quarantines after 24 hours, without new attempts', async () => {
    const task = await fixture()
    const progress = new Date(Date.now() - 31 * 60_000)
    await patch(task.id, { status: 'awaiting', prompt: 'saved prompt', requestId: randomUUID(), submittedAt: progress, lastProgressAt: progress })
    await run(task.id)
    const slow = await read(task.id)
    expect(slow.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(4 * 60_000)
    expect(slow.lastProgressAt).toEqual(progress)
    await patch(task.id, { lastProgressAt: new Date(Date.now() - 25 * 60 * 60_000) })
    await run(task.id)
    expect(await read(task.id)).toMatchObject({ status: 'needs_review', errorCode: 'awaiting_stalled' })
    expect(submitCount).toBe(0); expect(await attempts(task.id)).toBe(1)
  })

  it('continues a failed transfer from saved asset with no upload, download, submission or ledger charge', async () => {
    const task = await fixture()
    await fail(task.id, { assetId: 'fixture-accepted', url: generatedUrl, errorCode: 'transfer_http_503' })
    await recovery.sweepAvatarRecovery()
    expect((await read(task.id)).status).toBe('transferring')
    if (mode === 'variants') await patch(task.id, { path: 'direct' } as Prisma.SkillAvatarUpdateInput)
    await run(task.id)
    expect(avatars.avatarDto(await read(task.id)).avatarUrl).toBe(generatedUrl)
    expect(upload).not.toHaveBeenCalled(); expect(download).not.toHaveBeenCalled()
    expect(submitCount).toBe(0); expect(await attempts(task.id)).toBe(1)
  })

  it('saves an uploaded asset before readiness failure and reuses it after free recovery', async () => {
    const task = await fixture()
    await patch(task.id, { status: 'transferring', imageData: Buffer.from('saved JPEG') })
    if (mode === 'variants') await patch(task.id, { path: 'direct' } as Prisma.SkillAvatarUpdateInput)
    if (profile !== 'selfhost') headFails = true
    await run(task.id)
    expect(upload).toHaveBeenCalledTimes(1)
    if (profile !== 'selfhost') {
      await fail(task.id, { errorCode: 'picem_link_unavailable' }); headFails = false
      await recovery.sweepAvatarRecovery(); await run(task.id)
    }
    expect((await read(task.id)).status).toBe('ready'); expect(upload).toHaveBeenCalledTimes(1)
    expect(await attempts(task.id)).toBe(1); expect(submitCount).toBe(0)
  })

  it('allows one pre-submit recovery across generations, respects daily quota and does not resurrect replaced/custom/deleted jobs', async () => {
    const task = await fixture(); await fail(task.id)
    const quota = await avatars.avatarQuotaToday(); config.SKILL_AVATAR_DAILY_LIMIT = quota.used
    await recovery.sweepAvatarRecovery()
    expect((await read(task.id)).status).toBe('failed'); expect(await attempts(task.id)).toBe(1)
    config.SKILL_AVATAR_DAILY_LIMIT = 10_000
    await patch(task.id, { recoveryAfter: new Date(0) })
    await Promise.all([recovery.sweepAvatarRecovery(), recovery.sweepAvatarRecovery()])
    expect(await read(task.id)).toMatchObject({ status: 'queued', recoveryCount: 1 })
    expect(await attempts(task.id)).toBe(2)
    await fail(task.id); await recovery.sweepAvatarRecovery()
    expect((await read(task.id)).status).toBe('failed'); expect(await attempts(task.id)).toBe(2)
    for (const status of ['cancelled', 'superseded']) {
      const protectedTask = await fixture(); await patch(protectedTask.id, { status, recoveryAfter: new Date(0) })
      await recovery.sweepAvatarRecovery()
      expect((await read(protectedTask.id)).status).toBe(status); expect(await attempts(protectedTask.id)).toBe(1)
    }
    const custom = await fixture(); await fail(custom.id)
    const customFields = { source: 'custom', customAssetId: 'fixture-custom', customUrl: generatedUrl, customUpdatedAt: new Date() }
    await prisma.skillAvatar.update({ where: { id: custom.id }, data: customFields })
    await prisma.avatarSelection.updateMany({ where: { logicalSkillId: custom.id }, data: customFields })
    await recovery.sweepAvatarRecovery(); expect((await read(custom.id)).status).toBe('failed')
    const deleted = await fixture(); await fail(deleted.id)
    await prisma.skill.update({ where: { id: deleted.skillId! }, data: { deletedAt: new Date() } })
    await recovery.sweepAvatarRecovery(); expect((await read(deleted.id)).status).toBe('failed')
    const terminal = await fixture()
    await fail(terminal.id, { errorCode: 'invalid_drawing_prompt', recoveryReason: null, leaseToken: 'expired-worker', leaseUntil: new Date(0) })
    await recovery.sweepAvatarRecovery()
    expect(await read(terminal.id)).toMatchObject({ status: 'failed', leaseToken: null })
    expect((await read(terminal.id)).recoveryAfter!.getTime()).toBeGreaterThan(Date.now())
    expect(await attempts(terminal.id)).toBe(1)
    if (mode === 'variants') {
      const replaced = await fixture(); await fail(replaced.id)
      await prisma.avatarSelection.updateMany({ where: { logicalSkillId: replaced.id }, data: { revision: { increment: 1 } } })
      await recovery.sweepAvatarRecovery()
      expect((await read(replaced.id)).status).toBe('failed'); expect(await attempts(replaced.id)).toBe(1)
    }
    expect(submitCount).toBe(0)
  })

  it('releases dependency waits in bounded batches after configuration changes but keeps Retry-After', async () => {
    const task = await fixture()
    await fail(task.id, { errorCode: 'prompt_http_401', recoveryReason: 'text_ai:credentials', dependencyEpoch: 'old', recoveryAfter: future })
    await recovery.sweepAvatarRecovery()
    expect((await read(task.id)).status).toBe('queued'); expect(await attempts(task.id)).toBe(2)
    const limited = await fixture()
    await fail(limited.id, { errorCode: 'fal_http_429', recoveryReason: 'fal:rate_limit', dependencyEpoch: 'old', recoveryAfter: future })
    await recovery.sweepAvatarRecovery(); expect((await read(limited.id)).status).toBe('failed')
    const historical = await fixture()
    await fail(historical.id, { recoveryReason: null, errorCode: 'prompt_timeout' })
    await recovery.sweepAvatarRecovery(); expect((await read(historical.id)).status).toBe('queued')
  })

  it('serializes automatic recovery against a concurrent operator retry with one new ledger entry', async () => {
    const task = await fixture(); await fail(task.id)
    await Promise.all([recovery.sweepAvatarRecovery(), avatars.retryFailedAvatar(ownerId, task.id)])
    expect((await read(task.id)).status).toBe('queued')
    expect(await attempts(task.id)).toBe(2); expect(submitCount).toBe(0)
  })

  it('honors live worker and local draft leases and rejects stale completion tokens', async () => {
    const task = await fixture()
    const stale = { ...await read(task.id), leaseToken: 'expired-token' }
    await patch(task.id, { leaseToken: 'new-token', leaseUntil: future })
    await avatars.processAvatar(stale)
    expect(submitCount).toBe(0)
    if (mode === 'variants') {
      await patch(task.id, { status: 'drafting', draftDeadline: future, prompt: null, leaseToken: 'draft-worker', leaseUntil: future } as Prisma.SkillAvatarUpdateInput)
      await run(task.id)
      expect((await read(task.id)).status).toBe('drafting'); expect(submitCount).toBe(0)
      expect((await read(task.id)).nextAttemptAt).toEqual(future)
      await patch(task.id, { draftDeadline: new Date(0), leaseToken: null, leaseUntil: null, nextAttemptAt: new Date(0) } as Prisma.SkillAvatarUpdateInput)
      const current = await read(task.id)
      await prisma.localAiLease.create({ data: { userId: ownerId, avatarJobId: current.job!.id,
        type: 'draftAvatarPrompt', inputHash: 'fixture', configVersion: 'fixture', tokenVersion: 0, state: 'leased', expiresAt: future } })
      await run(task.id)
      expect((await read(task.id)).status).toBe('drafting'); expect(submitCount).toBe(0)
      expect((await read(task.id)).nextAttemptAt).toEqual(future)
    }
  })

  it('reclaims queued/prompting leases exactly once and leaves a live lease untouched', async () => {
    for (const status of ['queued', 'prompting']) {
      const expired = await fixture()
      await patch(expired.id, { status, leaseToken: 'dead-worker', leaseUntil: new Date(0) })
      const live = await fixture()
      await patch(live.id, { status, leaseToken: 'live-worker', leaseUntil: future })
      const claims = await Promise.all([avatars.claimAvatar([status]), avatars.claimAvatar([status])])
      const winners = claims.filter((task): task is SkillAvatar => task !== null)
      expect(winners).toHaveLength(1)
      expect(winners[0].leaseToken).not.toBe('dead-worker')
      expect((await read(live.id)).leaseToken).toBe('live-worker')
      await patch(expired.id, { nextAttemptAt: future })
    }
    expect(submitCount).toBe(0)
  })

  it('records missing fal/text/media dependencies and resumes existing work when configuration returns', async () => {
    const task = await fixture(); config.FAL_KEY = ''
    await recovery.sweepAvatarRecovery()
    expect(await read(task.id)).toMatchObject({ status: 'queued', recoveryReason: 'fal:unconfigured' })
    expect((await read(task.id)).nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000)
    config.FAL_KEY = 'restored-fixture-key'
    await recovery.sweepAvatarRecovery()
    expect((await read(task.id)).nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now())
    expect(await attempts(task.id)).toBe(1)
    aiConfigured = false
    await recovery.sweepAvatarRecovery()
    if (mode === 'legacy') {
      expect((await read(task.id)).recoveryReason).toBe('text_ai:unconfigured')
      aiConfigured = true
      await recovery.sweepAvatarRecovery(new Date(Date.now() + 61 * 60_000))
    } else {
      await run(task.id)
      expect((await read(task.id)).status).toBe('awaiting'); expect(submitCount).toBe(1)
    }
    const transfer = await fixture()
    await patch(transfer.id, { status: 'transferring', imageData: Buffer.from('saved JPEG') })
    if (profile !== 'selfhost') {
      config.PICEM_API_KEY = ''
      await recovery.sweepAvatarRecovery()
      expect((await read(transfer.id)).recoveryReason).toBe('media:unconfigured')
      config.PICEM_API_KEY = 'restored-media-fixture'
      await recovery.sweepAvatarRecovery()
      expect((await read(transfer.id)).nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now())
    }
    expect(await attempts(transfer.id)).toBe(1)
  })

  it('reports durable heartbeat, recovery counts and ledger balance without prompts, URLs or raw provider errors', async () => {
    await recovery.avatarRecoveryCycle()
    const task = await fixture(); await run(task.id)
    const heartbeat = await state.avatarWorkerHeartbeat()
    expect(heartbeat).toMatchObject({ status: 'ok', lastCompletedScanAt: expect.any(String), lastSuccessfulProcessAt: expect.any(String), sampledAt: expect.any(String) })
    const report = await ops.runAvatarOperation(ops.parseAvatarOperation(['report']))
    expect(report).toMatchObject({ recovery: { missingAnchor: expect.any(Number), unknownSubmissions: expect.any(Number),
      expiredLeases: expect.any(Number), freeContinuations: expect.any(Number), paidRecoveries: expect.any(Number),
      quota: { used: expect.any(Number), remaining: expect.any(Number) } } })
    const serialized = JSON.stringify(report)
    for (const secret of ['fixture-key-only', generatedUrl, 'A square illustration', 'response lost after acceptance']) expect(serialized).not.toContain(secret)
  })
})
