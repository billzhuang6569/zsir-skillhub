import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { db } from '../db.js'
import { authMiddleware } from '../middleware/auth.js'
import { authorizeMediaUrl } from '../lib/media.js'
import { UpdateTeamBody } from './teams.js'
import {
  TaxonomyError, TaxonomyPatch, ClassificationPatch, classificationDto, classificationInclude,
  ensurePersonalClassification, ensureTeamClassification, ensureTaxonomyScope, getClassificationDto,
  lockClassificationOwner, patchClassification, patchTaxonomy, retryClassification, taxonomyDto,
} from '../lib/scoped-taxonomy.js'

const ListQuery = z.object({ cursor: z.string().min(1).max(128).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }).strict()
const Management = z.object({
  baseTeamUpdatedAt: z.string().datetime({ offset: true }).optional(),
  profile: UpdateTeamBody.pick({ name: true, description: true, avatarUrl: true }).extend({ description: z.string().trim().max(200).nullable().optional() }).strict().optional(),
  taxonomy: TaxonomyPatch.optional(),
}).strict()

async function respond(reply: FastifyReply, work: (tx: Prisma.TransactionClient) => Promise<unknown>, status = 200): Promise<FastifyReply> {
  try { return reply.code(status).send(await db.$transaction(work, { timeout: 20_000 })) }
  catch (error: unknown) {
    if (error instanceof TaxonomyError) return reply.code(error.statusCode).send({ code: error.code, ...error.snapshot })
    if (error instanceof z.ZodError) return reply.code(400).send({ code: 'INVALID_REQUEST', error: error.message })
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return reply.code(409).send({ code: 'TAXONOMY_NAME_CONFLICT' })
    throw error
  }
}

async function activeTeam(tx: Prisma.TransactionClient, teamId: string, userId: string, edit = false): Promise<{ team: Prisma.TeamGetPayload<object>; canEdit: boolean }> {
  const team = await tx.team.findUnique({ where: { id: teamId } })
  if (!team || team.dissolvedAt) throw new TaxonomyError(404, 'TEAM_NOT_FOUND')
  const canEdit = team.ownerId === userId
  if (edit && !canEdit) throw new TaxonomyError(403, 'TEAM_OWNER_REQUIRED')
  if (!canEdit && !await tx.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } })) throw new TaxonomyError(403, 'TEAM_MEMBERSHIP_REQUIRED')
  return { team, canEdit }
}

async function personal(tx: Prisma.TransactionClient, userId: string, entryId: string): Promise<string> {
  await lockClassificationOwner(tx, { userId })
  const entry = await tx.libraryEntry.findFirst({ where: { id: entryId, userId, deletedAt: null } })
  if (!entry) throw new TaxonomyError(404, 'LIBRARY_ENTRY_NOT_FOUND')
  return (await ensurePersonalClassification(tx, entry))!.id
}
async function shared(tx: Prisma.TransactionClient, userId: string, teamId: string, skillId: string, edit: boolean): Promise<{ id: string; canEdit: boolean }> {
  await lockClassificationOwner(tx, { teamId }, skillId)
  const { canEdit } = await activeTeam(tx, teamId, userId, edit)
  const row = await ensureTeamClassification(tx, teamId, skillId)
  if (!row) throw new TaxonomyError(404, 'TEAM_SKILL_NOT_FOUND')
  return { id: row.id, canEdit }
}

export const scopedTaxonomyRoutes: FastifyPluginAsync = async fastify => {
  fastify.addHook('onRequest', authMiddleware)
  fastify.get('/library/taxonomy', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    await lockClassificationOwner(tx, { userId: request.user.id })
    return { taxonomy: await taxonomyDto(tx, (await ensureTaxonomyScope(tx, { userId: request.user.id })).id) }
  }))
  fastify.patch<{ Body: unknown }>('/library/taxonomy', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    const patch = TaxonomyPatch.parse(request.body)
    await lockClassificationOwner(tx, { userId: request.user.id })
    return { taxonomy: await patchTaxonomy(tx, (await ensureTaxonomyScope(tx, { userId: request.user.id })).id, patch) }
  }))
  fastify.get<{ Querystring: unknown }>('/library/classifications', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    const query = ListQuery.parse(request.query)
    await lockClassificationOwner(tx, { userId: request.user.id })
    const scope = await ensureTaxonomyScope(tx, { userId: request.user.id })
    const entries = await tx.libraryEntry.findMany({ where: { userId: request.user.id, deletedAt: null, ...(query.cursor ? { id: { gt: query.cursor } } : {}) }, orderBy: { id: 'asc' }, take: query.limit + 1 })
    const page = entries.slice(0, query.limit)
    for (const entry of page) await ensurePersonalClassification(tx, entry)
    const rows = await tx.skillClassification.findMany({ where: { scopeId: scope.id, entryId: { in: page.map(v => v.id) } }, orderBy: { entryId: 'asc' }, include: classificationInclude })
    return { taxonomyVersion: scope.taxonomyVersion, catalogRevision: scope.catalogRevision, items: rows.map(classificationDto), nextCursor: entries.length > query.limit ? page.at(-1)!.id : null }
  }))
  fastify.get<{ Params: { entryId: string } }>('/library/:entryId/classification', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => ({ classification: await getClassificationDto(tx, await personal(tx, request.user.id, request.params.entryId)) })))
  fastify.patch<{ Params: { entryId: string }; Body: unknown }>('/library/:entryId/classification', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => ({ classification: await patchClassification(tx, await personal(tx, request.user.id, request.params.entryId), ClassificationPatch.parse(request.body)) })))
  fastify.post<{ Params: { entryId: string } }>('/library/:entryId/classification/retry', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => ({ classification: await retryClassification(tx, await personal(tx, request.user.id, request.params.entryId)) }), 202))

  fastify.get<{ Params: { id: string } }>('/teams/:id/taxonomy', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    await lockClassificationOwner(tx, { teamId: request.params.id })
    const { canEdit } = await activeTeam(tx, request.params.id, request.user.id)
    return { taxonomy: await taxonomyDto(tx, (await ensureTaxonomyScope(tx, { teamId: request.params.id })).id), canEdit }
  }))
  fastify.patch<{ Params: { id: string }; Body: unknown }>('/teams/:id/management', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    const body = Management.parse(request.body)
    await lockClassificationOwner(tx, { teamId: request.params.id })
    const { team } = await activeTeam(tx, request.params.id, request.user.id, true)
    const scope = await ensureTaxonomyScope(tx, { teamId: team.id })
    if (body.baseTeamUpdatedAt && Date.parse(body.baseTeamUpdatedAt) !== team.updatedAt.getTime()) throw new TaxonomyError(409, 'TEAM_CONFLICT', { taxonomy: await taxonomyDto(tx, scope.id) })
    await authorizeMediaUrl(body.profile?.avatarUrl, request.user.id, team.avatarUrl)
    const taxonomy = body.taxonomy ? await patchTaxonomy(tx, scope.id, body.taxonomy) : await taxonomyDto(tx, scope.id)
    const updated = body.profile ? await tx.team.update({ where: { id: team.id }, data: body.profile }) : team
    const [memberCount, sharedCount] = await Promise.all([tx.teamMember.count({ where: { teamId: team.id } }), tx.skillTeamShare.count({ where: { teamId: team.id } })])
    return { team: { ...updated, role: 'owner', memberCount, sharedCount }, taxonomy }
  }))
  fastify.get<{ Params: { teamId: string; skillId: string } }>('/teams/:teamId/skills/:skillId/classification', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    const { id, canEdit } = await shared(tx, request.user.id, request.params.teamId, request.params.skillId, false)
    return { classification: await getClassificationDto(tx, id), canEdit }
  }))
  fastify.patch<{ Params: { teamId: string; skillId: string }; Body: unknown }>('/teams/:teamId/skills/:skillId/classification', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    const { id } = await shared(tx, request.user.id, request.params.teamId, request.params.skillId, true)
    return { classification: await patchClassification(tx, id, ClassificationPatch.parse(request.body)) }
  }))
  fastify.post<{ Params: { teamId: string; skillId: string } }>('/teams/:teamId/skills/:skillId/classification/retry', async (request, reply: FastifyReply): Promise<FastifyReply> => respond(reply, async tx => {
    const { id } = await shared(tx, request.user.id, request.params.teamId, request.params.skillId, true)
    return { classification: await retryClassification(tx, id) }
  }, 202))
}
