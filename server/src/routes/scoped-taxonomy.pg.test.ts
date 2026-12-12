import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import sensible from '@fastify/sensible'
import { PrismaClient, type SkillClassification } from '@prisma/client'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaxonomyDefinitionDto, SkillClassificationDto, TaxonomyPatchOperation } from '../lib/scoped-taxonomy.js'

const url = process.env['SKILLHUB_PG_TEST_URL']
const OWNER = '731-taxonomy-owner'
const MEMBER = '731-taxonomy-member'
const OTHER = '731-taxonomy-other'
const USERS = [OWNER, MEMBER, OTHER]
const TEAM = '731-taxonomy-team'
const SECOND_TEAM = '731-taxonomy-team-2'
const SKILL = '731-taxonomy-skill'
const ZIP = Buffer.from('UEsDBBQAAAAAABgGjF3kK+LfNQAAADUAAAAIAAAAU0tJTEwubWQjIEZyb3plbiBQZXJzb25hbAoKQSB3cml0aW5nIGFuZCByZXNlYXJjaCBhc3Npc3RhbnQuClBLAQIUAxQAAAAAABgGjF3kK+LfNQAAADUAAAAIAAAAAAAAAAAAAACAAQAAAABTS0lMTC5tZFBLBQYAAAAAAQABADYAAABbAAAAAAA=', 'base64')
const CARD = createHash('sha256').update(ZIP).digest('hex')

describe.skipIf(!url)('scoped taxonomy PostgreSQL isolation, APIs and recovery', () => {
  let db: PrismaClient
  let second: PrismaClient
  let app: FastifyInstance
  let service: typeof import('../lib/scoped-taxonomy.js')
  let worker: typeof import('../lib/taxonomy-worker.js')
  let settings: { configured: boolean; key: string }
  let config: typeof import('../config.js')['config']
  let directory: string
  let versionId: string

  async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, payload?: object, user = OWNER): Promise<{ status: number; body: T }> {
    const response = await app.inject({ method, url: path, payload, headers: { 'x-taxonomy-user': user } })
    return { status: response.statusCode, body: response.json() as T }
  }
  async function taxonomy(teamId?: string): Promise<TaxonomyDefinitionDto> {
    const result = await call<{ taxonomy: TaxonomyDefinitionDto }>('GET', teamId ? `/api/teams/${teamId}/taxonomy` : '/api/library/taxonomy')
    expect(result.status).toBe(200)
    return result.body.taxonomy
  }
  async function patch(operations: TaxonomyPatchOperation[], teamId?: string): Promise<TaxonomyDefinitionDto> {
    const current = await taxonomy(teamId)
    const result = await call<{ taxonomy: TaxonomyDefinitionDto }>('PATCH', teamId ? `/api/teams/${teamId}/management` : '/api/library/taxonomy', teamId ? { taxonomy: { baseCatalogRevision: current.catalogRevision, operations } } : { baseCatalogRevision: current.catalogRevision, operations })
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    return result.body.taxonomy
  }
  async function entry(userId = OWNER, sourceKind = 'local', name = 'frozen-personal'): Promise<string> {
    const id = randomUUID()
    await db.libraryEntry.create({ data: { id, userId, name, sourceKind, cardSha256: CARD, requestDigest: 'test', profile: { displayName: 'Frozen Personal', category: 'Legacy bucket' } } })
    return id
  }
  async function classification(entryId: string, user = OWNER): Promise<SkillClassificationDto> {
    const result = await call<{ classification: SkillClassificationDto }>('GET', `/api/library/${entryId}/classification`, undefined, user)
    expect(result.status).toBe(200)
    return result.body.classification
  }
  async function claim(entryId: string): Promise<SkillClassification> {
    await classification(entryId)
    const job = await worker.claimTaxonomyJob(1, true)
    expect(job?.entryId).toBe(entryId)
    return job!
  }
  async function manual(entryId: string, change: object): Promise<SkillClassificationDto> {
    const before = await classification(entryId)
    const result = await call<{ classification: SkillClassificationDto }>('PATCH', `/api/library/${entryId}/classification`, { baseManualRevision: before.manualRevision, baseResultRevision: before.resultRevision, ...change })
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    return result.body.classification
  }
  async function share(teamId = TEAM): Promise<void> {
    await db.skillTeamShare.create({ data: { skillId: SKILL, teamId, sharedById: OWNER, versionId } })
  }
  async function clean(): Promise<void> {
    await db.taxonomyScope.deleteMany({ where: { OR: [{ userId: { in: USERS } }, { teamId: { in: [TEAM, SECOND_TEAM] } }] } })
    await db.taxonomyDependency.deleteMany()
    await db.libraryEntry.deleteMany({ where: { userId: { in: USERS } } })
    await db.team.deleteMany({ where: { id: { in: [TEAM, SECOND_TEAM] } } })
    await db.skill.deleteMany({ where: { authorId: { in: USERS } } })
    await db.user.deleteMany({ where: { id: { in: USERS } } })
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url } } })
    second = new PrismaClient({ datasources: { db: { url } } })
    directory = await mkdtemp(join(tmpdir(), 'skillhub-taxonomy-731-'))
    settings = { configured: false, key: 'fixture-ai-key' }
    vi.doMock('../db.js', () => ({ db }))
    vi.doMock('../config.js', async () => {
      const { configSchema } = await import('../config-schema.js')
      config = { ...configSchema.parse(process.env), SKILLHUB_PROFILE: 'selfhost', SKILL_CARD_STORAGE_DIR: directory, SKILL_AVATARS_ENABLED: false, AI_API_KEY: undefined, AI_API_BASE_URL: undefined }
      return { config }
    })
    vi.doMock('../lib/ai-settings.js', async () => {
      const original = await vi.importActual<typeof import('../lib/ai-settings.js')>('../lib/ai-settings.js')
      return { ...original, aiStatus: () => ({ configured: settings.configured, source: settings.configured ? 'env' : 'none' }), resolveAiConfig: async () => settings.configured ? { baseUrl: 'https://fixture-ai.invalid', protocol: 'openai', model: 'fixture', apiKey: settings.key, source: 'env' } : null }
    })
    vi.doMock('../middleware/auth.js', () => ({ authMiddleware: async (request: FastifyRequest): Promise<void> => { const id = String(request.headers['x-taxonomy-user'] ?? OWNER); request.user = { id, email: `${id}@example.test`, displayName: id } } }))
    service = await import('../lib/scoped-taxonomy.js')
    worker = await import('../lib/taxonomy-worker.js')
    app = Fastify()
    await app.register(sensible)
    await app.register((await import('./scoped-taxonomy.js')).scopedTaxonomyRoutes, { prefix: '/api' })
    await app.register((await import('./library.js')).libraryRoutes, { prefix: '/api' })
    await app.register((await import('./library-organizer.js')).libraryOrganizerRoutes, { prefix: '/api' })
    await app.register((await import('./teams.js')).teamsRoutes, { prefix: '/api/teams' })
    await app.register((await import('./skills.js')).skillsRoutes, { prefix: '/api/skills' })
    await app.ready()
  })
  beforeEach(async () => {
    await clean()
    settings.configured = false; settings.key = 'fixture-ai-key'; config.SKILLHUB_PROFILE = 'selfhost'
    for (const id of USERS) await db.user.create({ data: { id, displayName: id, email: `${id}@example.test` } })
    for (const id of [TEAM, SECOND_TEAM]) await db.team.create({ data: { id, name: id, ownerId: OWNER, members: { create: [{ userId: OWNER, role: 'owner' }, { userId: MEMBER }] } } })
    const { prepareCard, registerCard, grantCard } = await import('../lib/skill-cards.js')
    const card = await prepareCard(ZIP)
    await registerCard(db, card, OWNER)
    for (const id of USERS) await grantCard(db, id, CARD, 'upload')
    const skill = await db.skill.create({ data: { id: SKILL, name: 'frozen-skill', displayName: 'Author Head', authorId: OWNER, sourceContent: '# AUTHOR UNPUSHED SECRET HEAD', category: 'Public profile', labels: ['Old public label'], versions: { create: { version: '0.1.0', sourceContent: '# TEAM FROZEN VERSION', displayName: 'Frozen Team', category: 'Frozen legacy', packageData: ZIP, packageSha256: CARD, cardSha256: CARD } } }, include: { versions: true } })
    versionId = skill.versions[0]!.id
  })
  afterAll(async () => {
    if (!db) return
    await clean()
    await db.skillCard.deleteMany({ where: { sha256: CARD } })
    await app.close(); await second.$disconnect(); await db.$disconnect()
    await rm(directory, { recursive: true, force: true })
    vi.doUnmock('../db.js'); vi.doUnmock('../config.js'); vi.doUnmock('../lib/ai-settings.js'); vi.doUnmock('../middleware/auth.js')
  })

  it('lazily seeds exactly 7/31, defaults true and never revives retired presets', async () => {
    const [a, b] = await Promise.all([taxonomy(), taxonomy()])
    expect(a.scopeId).toBe(b.scopeId); expect(a.categories).toHaveLength(7); expect(a.tags).toHaveLength(31)
    expect(a.allowAiNewTags).toBe(true); expect(a.aiConfigured).toBe(false)
    await patch([{ type: 'retireCategory', id: a.categories[0]!.id }, { type: 'retireTag', id: a.tags[0]!.id }])
    const again = await taxonomy()
    expect(again.categories).toHaveLength(6); expect(again.tags).toHaveLength(30)
  })
  it('separates semantic versions, order-only revisions and no-op saves', async () => {
    const initial = await taxonomy()
    const ordered = await patch([{ type: 'reorderCategories', orderedIds: initial.categories.map(v => v.id).reverse() }])
    expect(ordered.taxonomyVersion).toBe(1); expect(ordered.catalogRevision).toBe(2)
    const same = await patch([{ type: 'renameCategory', id: ordered.categories[0]!.id, name: ordered.categories[0]!.name }])
    expect(same.catalogRevision).toBe(2)
    const renamed = await patch([{ type: 'renameCategory', id: ordered.categories[0]!.id, name: ' Custom   category ' }])
    expect(renamed.taxonomyVersion).toBe(2); expect(renamed.categories[0]!.name).toBe('Custom category')
    expect((await db.taxonomyReconcileCursor.findFirstOrThrow({ where: { scopeId: initial.scopeId } })).targetVersion).toBe(2)
  })
  it('returns normalized name conflicts and current taxonomy on stale CAS', async () => {
    const before = await taxonomy()
    await patch([{ type: 'createCategory', name: 'Café' }])
    const conflict = await call<{ code: string; taxonomy: TaxonomyDefinitionDto }>('PATCH', '/api/library/taxonomy', { baseCatalogRevision: before.catalogRevision, operations: [] })
    expect(conflict.status).toBe(409); expect(conflict.body.code).toBe('TAXONOMY_CONFLICT'); expect(conflict.body.taxonomy.catalogRevision).toBe(2)
    const duplicate = await call<{ code: string }>('PATCH', '/api/library/taxonomy', { baseCatalogRevision: 2, operations: [{ type: 'createCategory', name: ' CAFE\u0301 ' }] })
    expect(duplicate).toEqual({ status: 409, body: { code: 'TAXONOMY_NAME_CONFLICT' } })
  })
  it('serializes two connections deleting the last two categories and permits atomic replacement', async () => {
    const before = await taxonomy()
    await patch(before.categories.slice(2).map(v => ({ type: 'retireCategory', id: v.id })))
    const current = await taxonomy()
    const results = await Promise.allSettled(current.categories.map((v, index) => (index ? second : db).$transaction(tx => service.patchTaxonomy(tx, current.scopeId, { baseCatalogRevision: current.catalogRevision, operations: [{ type: 'retireCategory', id: v.id }] }))))
    expect(results.filter(v => v.status === 'fulfilled')).toHaveLength(1)
    const last = await taxonomy()
    const rejected = await call<{ code: string }>('PATCH', '/api/library/taxonomy', { baseCatalogRevision: last.catalogRevision, operations: [{ type: 'retireCategory', id: last.categories[0]!.id }] })
    expect(rejected.status).toBe(400); expect(rejected.body.code).toBe('LAST_CATEGORY_REQUIRED')
    expect((await patch([{ type: 'retireCategory', id: last.categories[0]!.id }, { type: 'createCategory', name: 'Replacement' }])).categories).toHaveLength(1)
  })
  it('rejects cross-scope category, entry-owner, share-owner and tag joins in PostgreSQL itself', async () => {
    const id = await entry(); const otherId = await entry(OTHER)
    await classification(id); await classification(otherId, OTHER)
    const a = await db.skillClassification.findUniqueOrThrow({ where: { entryId: id } })
    const b = await db.skillClassification.findUniqueOrThrow({ where: { entryId: otherId } })
    const category = await db.taxonomyCategory.findFirstOrThrow({ where: { scopeId: b.scopeId } })
    const tag = await db.taxonomyTag.findFirstOrThrow({ where: { scopeId: b.scopeId } })
    await expect(db.skillClassification.update({ where: { id: a.id }, data: { categoryId: category.id } })).rejects.toMatchObject({ code: 'P2003' })
    await expect(db.skillClassification.create({ data: { scopeId: a.scopeId, userId: OTHER, entryId: randomUUID(), targetInputKey: 'x', targetTaxonomyVersion: 1 } })).rejects.toMatchObject({ code: 'P2003' })
    await expect(db.classificationTag.create({ data: { scopeId: a.scopeId, classificationId: a.id, tagId: tag.id } })).rejects.toMatchObject({ code: 'P2003' })
    await expect(db.taxonomyScope.create({ data: { userId: OWNER, teamId: TEAM } })).rejects.toThrow()
    await share(); const teamScope = await taxonomy(TEAM)
    await expect(db.skillClassification.create({ data: { scopeId: a.scopeId, teamId: TEAM, skillId: SKILL, targetInputKey: 'x', targetTaxonomyVersion: 1 } })).rejects.toMatchObject({ code: 'P2003' })
    expect(teamScope.scopeId).not.toBe(a.scopeId)
  })
  it('supports manual organization with no AI and independently locks category and tags', async () => {
    const id = await entry(); const t = await taxonomy()
    const first = await manual(id, { category: { mode: 'manual', id: t.categories[0]!.id } })
    expect(first.categorySource).toBe('manual'); expect(first.tagsSource).toBe('ai')
    const job = await claim(id)
    await worker.commitTaxonomyResult(job, { categoryId: t.categories[1]!.id, tagIds: [t.tags[0]!.id], proposedTagNames: [] })
    const after = await classification(id)
    expect(after.category?.id).toBe(t.categories[0]!.id); expect(after.tags[0]!.id).toBe(t.tags[0]!.id)
    const both = await manual(id, { tags: { mode: 'manual', ids: [] } })
    expect(both.status).toBe('ready'); expect(both.tags).toEqual([])
    await patch([{ type: 'createTag', name: 'New rule' }])
    const model = vi.fn()
    await worker.runTaxonomyWorkerOnce(model)
    expect(model).not.toHaveBeenCalled()
    expect((await classification(id)).appliedTaxonomyVersion).toBe(2)
    const auto = await manual(id, { category: { mode: 'auto' } })
    expect(auto.categorySource).toBe('ai'); expect(auto.tagsSource).toBe('manual')
  })
  it('keeps a manual tag set while AI changes only the category', async () => {
    const id = await entry(); const t = await taxonomy()
    await manual(id, { tags: { mode: 'manual', ids: [t.tags[0]!.id] } })
    const job = await claim(id)
    await worker.commitTaxonomyResult(job, { categoryId: t.categories[1]!.id, tagIds: [], proposedTagNames: ['Do not create'] })
    expect((await classification(id)).tags.map(v => v.id)).toEqual([t.tags[0]!.id])
    expect((await taxonomy()).tags.some(v => v.name === 'Do not create')).toBe(false)
  })
  it('returns both revisions in classification conflicts and rejects foreign IDs/too many tags', async () => {
    const id = await entry(); const t = await taxonomy(); const before = await classification(id)
    await manual(id, { category: { mode: 'manual', id: t.categories[0]!.id } })
    const conflict = await call<{ code: string; classification: SkillClassificationDto }>('PATCH', `/api/library/${id}/classification`, { baseManualRevision: before.manualRevision, baseResultRevision: before.resultRevision, tags: { mode: 'manual', ids: [] } })
    expect(conflict.status).toBe(409); expect(conflict.body.code).toBe('CLASSIFICATION_CONFLICT'); expect(conflict.body.classification.manualRevision).toBe(1)
    const latest = await classification(id)
    const invalid = await call('PATCH', `/api/library/${id}/classification`, { baseManualRevision: latest.manualRevision, baseResultRevision: latest.resultRevision, category: { mode: 'manual', id: randomUUID() } })
    expect(invalid.status).toBe(400)
    expect((await call('PATCH', `/api/library/${id}/classification`, { baseManualRevision: latest.manualRevision, baseResultRevision: latest.resultRevision, tags: { mode: 'manual', ids: t.tags.slice(0, 9).map(v => v.id) } })).status).toBe(400)
  })
  it('discards a v1 slow model response arriving after v2 has committed via another connection', async () => {
    settings.configured = true
    const id = await entry(); const t = await taxonomy(); await classification(id)
    let release!: (value: string) => void; let started!: () => void
    const startedPromise = new Promise<void>(resolve => { started = resolve })
    const delayed = worker.runTaxonomyWorkerOnce(async () => { started(); return new Promise<string>(resolve => { release = resolve }) })
    await startedPromise
    await second.$transaction(tx => service.patchTaxonomy(tx, t.scopeId, { baseCatalogRevision: t.catalogRevision, operations: [{ type: 'createCategory', name: 'V2 Category' }] }))
    await second.$transaction(async tx => { const e = await tx.libraryEntry.findUniqueOrThrow({ where: { id } }); await service.ensurePersonalClassification(tx, e) })
    const v2 = await worker.claimTaxonomyJob(1, true)
    expect(v2?.entryId).toBe(id)
    const next = await taxonomy()
    await worker.commitTaxonomyResult(v2!, { categoryId: next.categories.find(v => v.name === 'V2 Category')!.id, tagIds: [], proposedTagNames: [] })
    release(JSON.stringify({ categoryId: 'c1', tagIds: [], proposedTagNames: ['Late stale tag'] }))
    await delayed
    expect((await classification(id)).category?.name).toBe('V2 Category')
    expect((await taxonomy()).tags.some(v => v.name === 'Late stale tag')).toBe(false)
  })
  it('invalidates old leases after content replacement or manual changes, without creating proposed tags', async () => {
    const id = await entry(); const t = await taxonomy(); const old = await claim(id)
    await second.$transaction(async tx => {
      const e = await tx.libraryEntry.update({ where: { id }, data: { profile: { displayName: 'Changed' } } })
      await service.ensurePersonalClassification(tx, e)
    })
    expect(await worker.commitTaxonomyResult(old, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: ['Stale word'] })).toBe(false)
    const next = await worker.claimTaxonomyJob(1, true)
    await manual(id, { category: { mode: 'manual', id: t.categories[1]!.id } })
    expect(await worker.commitTaxonomyResult(next!, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: ['Manual stale'] })).toBe(false)
    expect((await taxonomy()).tags).toHaveLength(31)
  })
  it('AI-added tags change catalogRevision only and do not stale other ready results', async () => {
    const first = await entry(); const t = await taxonomy(); const a = await claim(first)
    await worker.commitTaxonomyResult(a, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: [] })
    const secondId = await entry(); const b = await claim(secondId)
    await worker.commitTaxonomyResult(b, { categoryId: t.categories[0]!.id, tagIds: t.tags.slice(0, 7).map(v => v.id), proposedTagNames: ['New AI word', 'Ninth tag ignored'] })
    const after = await taxonomy()
    expect(after.taxonomyVersion).toBe(1); expect(after.catalogRevision).toBe(2)
    expect((await classification(first)).status).toBe('ready'); expect((await classification(secondId)).tags).toHaveLength(8)
    expect(await worker.claimTaxonomyJob(1, true)).toBeNull()
  })
  it('blocks tombstoned words and disabled proposals, and allows explicit human recreation', async () => {
    const id = await entry(); let t = await taxonomy()
    const removed = t.tags[0]!
    t = await patch([{ type: 'retireTag', id: removed.id }])
    await worker.commitTaxonomyResult(await claim(id), { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: [removed.name] })
    expect((await taxonomy()).tags.some(v => v.name === removed.name)).toBe(false)
    t = await patch([{ type: 'setAllowAiNewTags', value: false }]); await classification(id)
    await worker.commitTaxonomyResult(await worker.claimTaxonomyJob(1, true) as SkillClassification, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: ['Disabled new word', 'Also ignored', 'All proposals are discarded'] })
    expect((await taxonomy()).tags.some(v => v.name === 'Disabled new word')).toBe(false)
    const recreated = await patch([{ type: 'createTag', name: removed.name }])
    expect(recreated.tags.find(v => v.name === removed.name)?.origin).toBe('manual')
  })
  it('retains retired category buckets until recomputation and preserves other manual dimensions', async () => {
    const id = await entry(); const t = await taxonomy()
    await manual(id, { category: { mode: 'manual', id: t.categories[0]!.id }, tags: { mode: 'manual', ids: [t.tags[0]!.id, t.tags[1]!.id] } })
    await patch([{ type: 'retireCategory', id: t.categories[0]!.id }, { type: 'retireTag', id: t.tags[0]!.id }])
    const retired = await classification(id)
    expect(retired.category).toMatchObject({ id: t.categories[0]!.id, name: t.categories[0]!.name, retired: true })
    expect(retired.categorySource).toBe('ai'); expect(retired.tagsSource).toBe('manual'); expect(retired.tags.map(v => v.id)).toEqual([t.tags[1]!.id])
    await worker.commitTaxonomyResult(await worker.claimTaxonomyJob(1, true) as SkillClassification, { categoryId: t.categories[1]!.id, tagIds: [], proposedTagNames: [] })
    expect((await classification(id)).category).toMatchObject({ id: t.categories[1]!.id, retired: false })
  })
  it('reclaims an expired processing lease and refuses both its token and an unclaimed expired result', async () => {
    const id = await entry(); const t = await taxonomy(); const first = await claim(id)
    await second.skillClassification.update({ where: { id: first.id }, data: { leaseUntil: new Date(0) } })
    expect(await worker.commitTaxonomyResult(first, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: [] })).toBe(false)
    const next = await worker.claimTaxonomyJob(1, true)
    expect(next?.leaseToken).not.toBe(first.leaseToken)
    expect(await worker.commitTaxonomyResult(first, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: [] })).toBe(false)
    expect(await worker.commitTaxonomyResult(next!, { categoryId: t.categories[1]!.id, tagIds: [], proposedTagNames: [] })).toBe(true)
  })
  it('does not hot-loop failed jobs and parks a bounded generation until explicit retry', async () => {
    const id = await entry(); await taxonomy(); let job = await claim(id)
    for (let i = 0; i < 5; i++) {
      await worker.failTaxonomyJob(job, new Error('secret upstream body must not persist'), 1)
      expect(await worker.claimTaxonomyJob(1, true)).toBeNull()
      if (i < 4) { await db.skillClassification.update({ where: { id: job.id }, data: { nextRetryAt: new Date(0) } }); job = (await worker.claimTaxonomyJob(1, true))! }
    }
    expect((await classification(id))).toMatchObject({ status: 'parked', lastError: 'AI_TEMPORARY_FAILURE' })
    const retry = await call<{ classification: SkillClassificationDto }>('POST', `/api/library/${id}/classification/retry`)
    expect(retry.status).toBe(202); expect(retry.body.classification.status).toBe('pending')
    expect((await db.skillClassification.findUniqueOrThrow({ where: { id: job.id } })).retryCount).toBe(0)
  })
  it('waits without retries when no key exists and automatically catches up after configuration', async () => {
    const id = await entry(); await classification(id)
    const model = vi.fn(async () => JSON.stringify({ categoryId: 'c1', tagIds: ['t1'], proposedTagNames: [] }))
    await worker.runTaxonomyWorkerOnce(model)
    expect((await classification(id))).toMatchObject({ status: 'waiting_dependency', lastError: 'AI_UNCONFIGURED' })
    for (let i = 0; i < 3; i++) await worker.runTaxonomyWorkerOnce(model)
    expect(model).not.toHaveBeenCalled()
    expect((await db.skillClassification.findUniqueOrThrow({ where: { entryId: id } })).retryCount).toBe(0)
    settings.configured = true
    await worker.runTaxonomyWorkerOnce(model)
    expect(model).toHaveBeenCalledTimes(1); expect((await classification(id)).status).toBe('ready')
    expect(model.mock.calls[0]![2]).toContain('Frozen Personal')
  })
  it('uses one dependency probe after 401, and recovers waiting jobs without per-row burn', async () => {
    settings.configured = true
    const id = await entry(); await classification(id)
    const model = vi.fn(async () => { throw { status: 401 } })
    await worker.runTaxonomyWorkerOnce(model)
    expect((await classification(id)).status).toBe('waiting_dependency')
    await worker.runTaxonomyWorkerOnce(model); expect(model).toHaveBeenCalledTimes(1)
    await db.taxonomyDependency.update({ where: { id: 1 }, data: { blockedUntil: new Date(0) } })
    await worker.runTaxonomyWorkerOnce(async () => JSON.stringify({ categoryId: 'c1', tagIds: [], proposedTagNames: [] }))
    expect((await classification(id)).status).toBe('ready')
    expect((await db.taxonomyDependency.findUniqueOrThrow({ where: { id: 1 } })).epoch).toBeGreaterThan(1)
  })
  it('holds a durable instance lane so a second process cannot fan out a provider probe', async () => {
    settings.configured = true
    const first = await worker.taxonomyDependencyState()
    const next = await worker.taxonomyDependencyState()
    expect(first.available).toBe(true); expect(next.available).toBe(false)
    await second.taxonomyDependency.update({ where: { id: 1 }, data: { leaseUntil: new Date(0) } })
    expect((await worker.taxonomyDependencyState()).available).toBe(true)
  })
  it('scans missing historical entries and shares, cycles cursors and pauses deleted objects', async () => {
    const ids = await Promise.all(Array.from({ length: 53 }, (_, i) => entry(OWNER, 'local', `entry-${i}`)))
    await share()
    const deleted = await entry(); await db.libraryEntry.update({ where: { id: deleted }, data: { deletedAt: new Date() } })
    for (let i = 0; i < 5; i++) await worker.reconcileTaxonomyPage()
    expect(await db.skillClassification.count({ where: { entryId: { in: ids } } })).toBe(53)
    expect(await db.skillClassification.findUnique({ where: { entryId: deleted } })).toBeNull()
    expect(await db.skillClassification.count({ where: { teamId: TEAM } })).toBe(1)
    await db.skillClassification.delete({ where: { entryId: ids[0]! } })
    await db.taxonomyReconcileCursor.updateMany({ data: { leaseUntil: null, afterKey: null } })
    for (let i = 0; i < 3; i++) await worker.reconcileTaxonomyPage()
    expect(await db.skillClassification.findUnique({ where: { entryId: ids[0]! } })).not.toBeNull()
  })
  it('keeps the same package in two teams and a personal acquisition completely separate', async () => {
    await share(); await share(SECOND_TEAM)
    const a = await taxonomy(TEAM); const b = await taxonomy(SECOND_TEAM); const personalTaxonomy = await taxonomy()
    const id = await entry(OWNER, 'team')
    expect((await classification(id)).category).toBeNull()
    const teamUrl = `/api/teams/${TEAM}/skills/${SKILL}/classification`
    const otherUrl = `/api/teams/${SECOND_TEAM}/skills/${SKILL}/classification`
    for (const [path, t] of [[teamUrl, a], [otherUrl, b]] as const) {
      const before = (await call<{ classification: SkillClassificationDto }>('GET', path)).body.classification
      expect((await call('PATCH', path, { baseManualRevision: before.manualRevision, baseResultRevision: before.resultRevision, category: { mode: 'manual', id: t.categories[0]!.id }, tags: { mode: 'manual', ids: [t.tags[0]!.id] } })).status).toBe(200)
    }
    await manual(id, { category: { mode: 'manual', id: personalTaxonomy.categories[1]!.id }, tags: { mode: 'manual', ids: [] } })
    expect(new Set([a.scopeId, b.scopeId, personalTaxonomy.scopeId]).size).toBe(3)
    expect((await classification(id)).tags).toEqual([])
    expect((await db.skill.findUniqueOrThrow({ where: { id: SKILL } }))).toMatchObject({ category: 'Public profile', labels: ['Old public label'] })
    const listed = await call<Array<{ teamClassification: SkillClassificationDto }>>('GET', `/api/skills?scope=team&teamId=${TEAM}`, undefined, MEMBER)
    expect(listed.status).toBe(200); expect(listed.body[0]!.teamClassification.scopeId).toBe(a.scopeId)
    const detail = await call<{ teamClassification: SkillClassificationDto }>('GET', `/api/skills/${SKILL}?teamId=${SECOND_TEAM}`, undefined, MEMBER)
    expect(detail.body.teamClassification.scopeId).toBe(b.scopeId)
  })
  it('reads only the team frozen version and never sends unpushed author content', async () => {
    settings.configured = true; await share(); await taxonomy(TEAM)
    const path = `/api/teams/${TEAM}/skills/${SKILL}/classification`
    await call('GET', path)
    let received = ''
    await worker.runTaxonomyWorkerOnce(async (_owner, _system, input) => { received = input; return JSON.stringify({ categoryId: 'c1', tagIds: [], proposedTagNames: [] }) })
    expect(received).toContain('TEAM FROZEN VERSION'); expect(received).not.toContain('AUTHOR UNPUSHED')
  })
  it('makes unshare cascade, and a new share receives a new classification ID immune to old leases', async () => {
    await share(); await call('GET', `/api/teams/${TEAM}/skills/${SKILL}/classification`)
    const old = await worker.claimTaxonomyJob(1, true)
    await second.skillTeamShare.delete({ where: { skillId_teamId: { skillId: SKILL, teamId: TEAM } } })
    expect(await db.skillClassification.findUnique({ where: { id: old!.id } })).toBeNull()
    await share(); await call('GET', `/api/teams/${TEAM}/skills/${SKILL}/classification`)
    const next = await db.skillClassification.findUniqueOrThrow({ where: { skillId_teamId: { skillId: SKILL, teamId: TEAM } } })
    expect(next.id).not.toBe(old!.id)
    const t = await taxonomy(TEAM)
    expect(await worker.commitTaxonomyResult(old!, { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: ['Old share word'] })).toBe(false)
  })
  it('enforces owner-only team edits and atomically rolls back profile/avatars with invalid rules', async () => {
    await share(); const t = await taxonomy(TEAM)
    const teamPath = `/api/teams/${TEAM}/management`
    expect((await call('PATCH', teamPath, { profile: { name: 'Denied' } }, MEMBER)).status).toBe(403)
    expect((await call('PATCH', `/api/teams/${TEAM}/skills/${SKILL}/classification`, { baseManualRevision: 0, baseResultRevision: 0 }, MEMBER)).status).toBe(403)
    expect((await call('GET', `/api/teams/${TEAM}/taxonomy`, undefined, OTHER)).status).toBe(403)
    const failure = await call('PATCH', teamPath, { profile: { name: 'Must roll back', avatarUrl: null }, taxonomy: { baseCatalogRevision: t.catalogRevision, operations: t.categories.map(v => ({ type: 'retireCategory', id: v.id })) } })
    expect(failure.status).toBe(400); expect((await db.team.findUniqueOrThrow({ where: { id: TEAM } })).name).toBe(TEAM)
    const original = await db.team.findUniqueOrThrow({ where: { id: TEAM } })
    const success = await call<{ team: { name: string }; taxonomy: TaxonomyDefinitionDto }>('PATCH', teamPath, { baseTeamUpdatedAt: original.updatedAt.toISOString(), profile: { name: 'Atomic team', description: null, avatarUrl: null }, taxonomy: { baseCatalogRevision: t.catalogRevision, operations: [{ type: 'createCategory', name: 'Atomic category' }] } })
    expect(success.status).toBe(200); expect(success.body.team.name).toBe('Atomic team'); expect(success.body.taxonomy.taxonomyVersion).toBe(2)
    expect((await call('PATCH', teamPath, { baseTeamUpdatedAt: original.updatedAt.toISOString(), profile: { name: 'Stale' } })).status).toBe(409)
    expect((await call('PATCH', `/api/teams/${TEAM}`, { name: 'Legacy client edit' })).status).toBe(200)
  })
  it('registers create, replace and restore in existing write transactions and leaves collections/quick access intact', async () => {
    const id = randomUUID()
    const created = await call<{ revision: number }>('POST', '/api/library', { id, name: 'created-via-legacy', profile: { displayName: 'Legacy' }, source: { kind: 'card', cardSha256: CARD } })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(await db.skillClassification.findUnique({ where: { entryId: id } })).not.toBeNull()
    await call('PUT', `/api/library/tags/${id}`, { names: ['Client collection'] })
    const collectionsBefore = await db.librarySkillTag.findMany({ where: { entryId: id } })
    await db.libraryQuickAccess.create({ data: { userId: OWNER, items: [{ kind: 'tag', ref: 'client collection' }] } })
    const quickBefore = await db.libraryQuickAccess.findUnique({ where: { userId: OWNER } })
    const old = await db.skillClassification.findUniqueOrThrow({ where: { entryId: id } })
    const updated = await call<{ revision: number }>('PUT', `/api/library/${id}`, { baseRevision: created.body.revision, profile: { displayName: 'Different profile' } })
    expect(updated.status, JSON.stringify(updated.body)).toBe(200)
    expect((await db.skillClassification.findUniqueOrThrow({ where: { entryId: id } })).targetInputKey).not.toBe(old.targetInputKey)
    await patch([{ type: 'createCategory', name: 'Private new category' }])
    expect(await db.librarySkillTag.findMany({ where: { entryId: id } })).toEqual(collectionsBefore)
    expect(await db.libraryQuickAccess.findUnique({ where: { userId: OWNER } })).toEqual(quickBefore)
    const deleted = await call<{ revision: number }>('DELETE', `/api/library/${id}?baseRevision=${updated.body.revision}`)
    expect(deleted.status).toBe(200)
    expect((await call('GET', `/api/library/${id}/classification`)).status).toBe(404)
    const restored = await call('POST', `/api/library/${id}/restore`, { baseRevision: deleted.body.revision })
    expect(restored.status, JSON.stringify(restored.body)).toBe(200)
    expect((await classification(id))).toMatchObject({ status: 'pending', targetTaxonomyVersion: 2 })
  })
  it('paginates complete personal rows and rejects invalid cursor limits, without exposing other accounts', async () => {
    const ids = [await entry(), await entry(), await entry()].sort()
    await entry(OTHER)
    const first = await call<{ items: SkillClassificationDto[]; nextCursor: string }>('GET', '/api/library/classifications?limit=2')
    expect(first.status).toBe(200); expect(first.body.items.map(v => v.entryId)).toEqual(ids.slice(0, 2)); expect(first.body.nextCursor).toBe(ids[1])
    const next = await call<{ items: SkillClassificationDto[]; nextCursor: string | null }>('GET', `/api/library/classifications?limit=2&cursor=${first.body.nextCursor}`)
    expect(next.body.items.map(v => v.entryId)).toEqual(ids.slice(2)); expect(next.body.nextCursor).toBeNull()
    expect((await call('GET', '/api/library/classifications?limit=201')).status).toBe(400)
    expect((await call('GET', `/api/library/${ids[0]}/classification`, undefined, OTHER)).status).toBe(404)
  })

  it('rotates due work across scopes rather than draining a large scope first', async () => {
    const a = await entry(); const b = await entry(); const other = await entry(OTHER)
    await classification(a); await classification(b); await classification(other, OTHER)
    const first = await worker.claimTaxonomyJob(1, true)
    const next = await worker.claimTaxonomyJob(1, true)
    expect(first?.scopeId).not.toBe(next?.scopeId)
  })

  it('keeps a per-user quota wait from blocking another scope and honors its retry time', async () => {
    const a = await entry(); const t = await taxonomy(); const job = await claim(a)
    const { AiRequestGuardError } = await import('../utils/ai-request-guard.js')
    await worker.failTaxonomyJob(job, new AiRequestGuardError('fixture', 3600, 'user_daily'), 1)
    expect(await worker.claimTaxonomyJob(1, true)).toBeNull()
    const b = await entry(OTHER); await classification(b, OTHER)
    expect((await worker.claimTaxonomyJob(1, true))?.entryId).toBe(b)
    expect((await classification(a)).status).toBe('waiting_dependency')
    expect((await taxonomy()).taxonomyVersion).toBe(t.taxonomyVersion)
  })

  it('enforces category/tag caps and never creates more than 200 active tags for AI', async () => {
    let t = await taxonomy()
    t = await patch(Array.from({ length: 169 }, (_, i) => ({ type: 'createTag', name: `Human tag ${i}` })))
    expect(t.tags).toHaveLength(200)
    const over = await call<{ code: string }>('PATCH', '/api/library/taxonomy', { baseCatalogRevision: t.catalogRevision, operations: [{ type: 'createTag', name: 'Over cap' }] })
    expect(over.status).toBe(400); expect(over.body.code).toBe('TAXONOMY_LIMIT_EXCEEDED')
    const id = await entry()
    await worker.commitTaxonomyResult(await claim(id), { categoryId: t.categories[0]!.id, tagIds: [], proposedTagNames: ['AI over cap'] })
    expect((await taxonomy()).tags).toHaveLength(200)
    t = await patch(Array.from({ length: 57 }, (_, i) => ({ type: 'createCategory', name: `Category ${i}` })))
    expect(t.categories).toHaveLength(64)
    expect((await call('PATCH', '/api/library/taxonomy', { baseCatalogRevision: t.catalogRevision, operations: [{ type: 'createCategory', name: '65th' }] })).status).toBe(400)
  })

  it('rejects cross-scope AI IDs and malformed output without persisting proposed tags', async () => {
    const id = await entry(); await taxonomy(); const job = await claim(id)
    const otherId = await entry(OTHER); await classification(otherId, OTHER)
    const otherScope = await db.taxonomyScope.findUniqueOrThrow({ where: { userId: OTHER } })
    const foreign = await db.taxonomyCategory.findFirstOrThrow({ where: { scopeId: otherScope.id } })
    await expect(worker.commitTaxonomyResult(job, { categoryId: foreign.id, tagIds: [], proposedTagNames: ['Must not persist'] })).rejects.toThrow('INVALID_AI_RESULT')
    expect((await taxonomy()).tags).toHaveLength(31)
    expect((await classification(id)).appliedTaxonomyVersion).toBe(0)
  })

  it('registers actual team share and version push while leaving the personal copy unchanged', async () => {
    const first = await call('POST', `/api/skills/${SKILL}/shares`, { teamId: TEAM })
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    const classificationBefore = await db.skillClassification.findUniqueOrThrow({ where: { skillId_teamId: { skillId: SKILL, teamId: TEAM } } })
    const id = await entry(OWNER, 'team'); await classification(id)
    const personalBefore = await db.skillClassification.findUniqueOrThrow({ where: { entryId: id } })
    const next = await db.skillVersion.create({ data: { skillId: SKILL, version: '0.1.1', cardSha256: CARD, packageData: ZIP, packageSha256: CARD, sourceContent: '# Explicitly pushed V2', displayName: 'V2' } })
    const result = await call('PUT', `/api/skills/${SKILL}/shares/${TEAM}`, { versionId: next.id, expectedVersionId: versionId })
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    const after = await db.skillClassification.findUniqueOrThrow({ where: { id: classificationBefore.id } })
    expect(after.targetInputKey).not.toBe(classificationBefore.targetInputKey); expect(after.classificationStatus).toBe('pending')
    expect(await db.skillClassification.findUniqueOrThrow({ where: { id: personalBefore.id } })).toEqual(personalBefore)
  })

  it.each(['selfhost', 'yitan-official'] as const)('supports %s hand editing and status summaries with no provider', async profile => {
    config.SKILLHUB_PROFILE = profile
    const id = await entry(); const t = await taxonomy()
    await manual(id, { category: { mode: 'manual', id: t.categories[0]!.id }, tags: { mode: 'manual', ids: [] } })
    expect(await service.taxonomyJobSummary()).toMatchObject({ status: 'ok', backlog: 0, stale: 0, waiting_dependency: 0, parked: 0 })
    const capabilities = (await import('../server-info.js')).serverCapabilities(profile)
    expect(capabilities).toContain('skills.scoped-taxonomy.v1')
  })
})
