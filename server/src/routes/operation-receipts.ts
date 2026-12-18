import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { operationParamsSchema, readOperationReceipt } from '../lib/operation-receipts.js'
import { authMiddleware } from '../middleware/auth.js'

type Params = { kind: string; clientOperationId: string }

export const operationReceiptRoutes: FastifyPluginAsync = async (app): Promise<void> => {
  app.get<{ Params: Params }>('/api/operations/:kind/:clientOperationId', { onRequest: authMiddleware },
    async (request: FastifyRequest<{ Params: Params }>, reply: FastifyReply): Promise<FastifyReply> => {
      reply.header('Cache-Control', 'no-store')
      const params = operationParamsSchema.safeParse(request.params)
      if (!params.success) return reply.code(400).send({ code: 'INVALID_OPERATION', error: 'Invalid operation reference' })
      const receipt = await readOperationReceipt({ ownerId: request.user.id, ...params.data })
      if (!receipt) return reply.code(404).send({ code: 'OPERATION_NOT_FOUND', error: 'Operation not found' })
      return reply.send(receipt)
    })
}
