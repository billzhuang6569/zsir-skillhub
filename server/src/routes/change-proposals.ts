import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { z } from 'zod'
import { db } from '../db.js'
import { lockSkillTeamMutation } from '../lib/mutation-lock.js'
import { grantCard } from '../lib/skill-cards.js'

const Submission = z.object({
  teamId: z.string().uuid(),
  baseVersionId: z.string().uuid(),
  headCardSha256: z.string().regex(/^[a-f0-9]{64}$/),
  note: z.string(),
}).strict()
const Query = z.object({ teamId: z.string().uuid().optional(), status: z.enum(['open', 'merged', 'closed']).optional() }).strict()

export const changeProposalRoutes: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.post<{ Params: { id: string }; Body: unknown }>('/:id/proposals', async (req, reply): Promise<FastifyReply> => {
    const parsed = Submission.safeParse(req.body)
    if (!parsed.success) return reply.badRequest(parsed.error.message)
    const body = { ...parsed.data, note: parsed.data.note.trim() }
    if ([...body.note].length < 1 || [...body.note].length > 200) {
      return reply.code(409).send({ code: 'PROPOSAL_NOTE_INVALID', error: '说明需要 1–200 个字符' })
    }
    const result = await db.$transaction(async (tx) => {
      await lockSkillTeamMutation(tx, req.params.id, body.teamId)
      const skill = await tx.skill.findUnique({ where: { id: req.params.id } })
      if (!skill || skill.deletedAt) return { status: 404, code: 'SKILL_NOT_FOUND' } as const
      const share = await tx.skillTeamShare.findFirst({ where: { skillId: skill.id, teamId: body.teamId,
        team: { dissolvedAt: null, members: { some: { userId: req.user.id } } } } })
      if (!share || skill.authorId === req.user.id) return { status: 403, code: 'PROPOSAL_MEMBERSHIP_REQUIRED' } as const
      const base = await tx.skillVersion.findFirst({ where: { id: body.baseVersionId, skillId: skill.id } })
      if (!base) return { status: 400, code: 'PROPOSAL_BASE_INVALID' } as const
      const grant = await tx.cardGrant.findUnique({ where: { userId_cardSha256: { userId: req.user.id, cardSha256: body.headCardSha256 } } })
      if (!grant) return { status: 403, code: 'PROPOSAL_CARD_FORBIDDEN' } as const
      const existing = await tx.skillChangeProposal.findFirst({ where: { skillId: skill.id, proposerId: req.user.id, status: 'open' } })
      if (existing) return { status: 409, code: 'PROPOSAL_ALREADY_OPEN' } as const
      if (await tx.skillChangeProposal.count({ where: { skillId: skill.id, status: 'open' } }) >= 20) {
        return { status: 409, code: 'PROPOSAL_LIMIT_REACHED' } as const
      }
      const proposal = await tx.skillChangeProposal.create({ data: { ...body, skillId: skill.id, proposerId: req.user.id } })
      await grantCard(tx, skill.authorId, body.headCardSha256, 'proposal', `proposal:${proposal.id}`)
      await tx.notification.create({ data: { userId: skill.authorId, type: 'skill_change_proposal',
        payload: { skillId: skill.id, teamId: body.teamId, proposalId: proposal.id, skillName: skill.displayName,
          proposerId: req.user.id, proposerName: req.user.displayName, message: `${req.user.displayName} 发来了修改建议` } } })
      return { status: 201, proposal } as const
    })
    return result.status === 201 ? reply.code(201).send(result.proposal) : reply.code(result.status).send({ code: result.code, error: 'Unable to submit change proposal' })
  })

  fastify.get<{ Params: { id: string }; Querystring: unknown }>('/:id/proposals', async (req, reply): Promise<FastifyReply> => {
    const query = Query.safeParse(req.query)
    if (!query.success) return reply.badRequest(query.error.message)
    const skill = await db.skill.findUnique({ where: { id: req.params.id } })
    if (!skill || skill.deletedAt) return reply.notFound()
    // Former members retain access to their own history, never another member's.
    const proposals = await db.skillChangeProposal.findMany({ where: { skillId: skill.id, ...query.data,
      ...(skill.authorId === req.user.id ? {} : { proposerId: req.user.id }) },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }] })
    return reply.send(proposals)
  })

  fastify.post<{ Params: { id: string; pid: string } }>('/:id/proposals/:pid/close', async (req, reply): Promise<FastifyReply> => {
    const target = await db.skillChangeProposal.findFirst({ where: { id: req.params.pid, skillId: req.params.id } })
    if (!target) return reply.notFound()
    const result = await db.$transaction(async (tx) => {
      await lockSkillTeamMutation(tx, req.params.id, target.teamId)
      const skill = await tx.skill.findUnique({ where: { id: req.params.id } })
      if (!skill || skill.deletedAt) return { status: 404, code: 'SKILL_NOT_FOUND' } as const
      const proposal = await tx.skillChangeProposal.findFirst({ where: { id: target.id, skillId: skill.id } })
      if (!proposal) return { status: 404, code: 'PROPOSAL_NOT_FOUND' } as const
      if (req.user.id !== skill.authorId && req.user.id !== proposal.proposerId) return { status: 403, code: 'PROPOSAL_FORBIDDEN' } as const
      if (proposal.status === 'closed') return { status: 200, proposal } as const
      if (proposal.status !== 'open') return { status: 409, code: 'PROPOSAL_NOT_OPEN' } as const
      const closed = await tx.skillChangeProposal.update({ where: { id: proposal.id }, data: { status: 'closed', resolvedAt: new Date() } })
      if (req.user.id === skill.authorId) await tx.notification.create({ data: { userId: proposal.proposerId,
        type: 'skill_change_proposal_closed', payload: { skillId: skill.id, teamId: proposal.teamId,
          skillName: skill.displayName, proposalId: proposal.id, message: '作者没有采用这次修改' } } })
      return { status: 200, proposal: closed } as const
    })
    return result.status === 200 ? reply.send(result.proposal) : reply.code(result.status).send({ code: result.code, error: 'Unable to close change proposal' })
  })
}
