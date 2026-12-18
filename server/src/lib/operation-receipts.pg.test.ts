import { randomUUID } from 'node:crypto'
import jwt from '@fastify/jwt'
import { Prisma } from '@prisma/client'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  claimOperation, completeOperation, operationDigest, readOperationReceipt,
  type OperationKey, type OperationLease, type OperationResultRef,
} from './operation-receipts.js'
import { operationReceiptRoutes } from '../routes/operation-receipts.js'

const postgresUrl = process.env['SKILLHUB_PG_TEST_URL']
const { client, peer } = await vi.hoisted(async () => {
  const { PrismaClient } = await import('@prisma/client')
  const url = process.env['SKILLHUB_PG_TEST_URL']
  return {
    client: url ? new PrismaClient({ datasourceUrl: url }) : undefined,
    peer: url ? new PrismaClient({ datasourceUrl: url }) : undefined,
  }
})
vi.mock('../db.js', () => ({ db: client }))

describe.skipIf(!postgresUrl)('operation receipts on PostgreSQL', () => {
  const db = client!
  const writer = peer!
  const app = Fastify()
  const ownerId = randomUUID()
  const otherId = randomUUID()
  const result: OperationResultRef = { targetId: randomUUID(), versionId: randomUUID(), revision: 3, outcome: 'applied' }

  beforeAll(async (): Promise<void> => {
    await db.user.createMany({ data: [ownerId, otherId].map((id) => ({ id, email: `${id}@example.test`, displayName: id })) })
    await app.register(jwt, { secret: 'test-secret-for-operation-receipts' })
    await app.register(operationReceiptRoutes)
  })

  afterAll(async (): Promise<void> => {
    try {
      await db.user.deleteMany({ where: { id: { in: [ownerId, otherId] } } })
    } finally {
      await Promise.all([app.close(), db.$disconnect(), writer.$disconnect()])
    }
  })

  function request(kind: OperationKey['kind'] = 'share.pin'): OperationKey & { digest: string } {
    return { ownerId, kind, clientOperationId: randomUUID(), digest: operationDigest('v1', { targetId: result.targetId }) }
  }

  async function claim(input: ReturnType<typeof request>): Promise<OperationLease> {
    const obtained = await claimOperation(input)
    if (obtained.status !== 'claimed') throw new Error(`Expected claim, received ${obtained.status}`)
    return obtained.lease
  }

  async function apply(tx: Prisma.TransactionClient): Promise<OperationResultRef> {
    // A transaction-visible side effect that counts writes independently of the receipt.
    await tx.user.update({ where: { id: ownerId }, data: { catalogTokenVersion: { increment: 1 } } })
    return result
  }

  function complete(lease: OperationLease, callback = apply): ReturnType<typeof completeOperation> {
    return writer.$transaction((tx) => completeOperation(tx, lease, callback), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    })
  }

  async function countWrites(): Promise<number> {
    return (await db.user.findUniqueOrThrow({ where: { id: ownerId } })).catalogTokenVersion
  }

  it('rejects root Prisma clients before running the business callback', async (): Promise<void> => {
    const input = request()
    const lease = await claim(input)
    const callback = vi.fn(apply)
    const before = await countWrites()
    for (const root of [db, writer]) {
      await expect(completeOperation(root, lease, callback)).rejects.toThrow('requires a Prisma interactive transaction')
    }
    expect(callback).not.toHaveBeenCalled()
    expect(await countWrites()).toBe(before)
    expect(await readOperationReceipt(input)).toMatchObject({ status: 'pending' })
    await expect(complete(lease)).resolves.toMatchObject({ status: 'completed' })
  })

  it('deduplicates simultaneous claims and commits, including a lost response', async (): Promise<void> => {
    const input = request()
    const claims = await Promise.all([claimOperation(input), claimOperation(input)])
    const acquired = claims.find((entry) => entry.status === 'claimed')
    expect(claims.map(({ status }) => status).sort()).toEqual(['claimed', 'pending'])
    if (!acquired) throw new Error('Expected one lease')
    const before = await countWrites()
    const commits = await Promise.allSettled([complete(acquired.lease), complete(acquired.lease)])
    expect(commits.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(commits).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ code: 'OPERATION_LEASE_LOST' }) })
    const receipt = await readOperationReceipt(input)
    expect(receipt).toMatchObject({ status: 'completed', resultRef: result })
    expect(await claimOperation(input)).toEqual({ status: 'completed', receipt })
    expect(await countWrites()).toBe(before + 1)
    await expect(claimOperation({ ...input, digest: operationDigest('v2', {}) }))
      .rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_DIGEST_MISMATCH' })
  })

  it('reclaims an elapsed lease and fences a worker from the previous generation', async (): Promise<void> => {
    const input = request()
    const first = await claim(input)
    await expect(claimOperation({ ...input, digest: operationDigest('v2', {}) }))
      .rejects.toMatchObject({ code: 'OPERATION_DIGEST_MISMATCH' })
    await writer.operationReceipt.updateMany({ where: { clientOperationId: input.clientOperationId }, data: { leaseUntil: new Date(0) } })
    await expect(complete(first)).rejects.toMatchObject({ code: 'OPERATION_LEASE_LOST' })
    const second = await claim(input)
    expect(second.generation).toBe(first.generation + 1)
    const staleApply = vi.fn(apply)
    const [stale, fresh] = await Promise.allSettled([complete(first, staleApply), complete(second)])
    expect(stale).toMatchObject({ status: 'rejected', reason: { code: 'OPERATION_LEASE_LOST' } })
    expect(staleApply).not.toHaveBeenCalled()
    expect(fresh).toMatchObject({ status: 'fulfilled', value: { status: 'completed' } })
  })

  it('rolls back both writes on a business failure or an aborted transaction', async (): Promise<void> => {
    const input = request()
    const lease = await claim(input)
    const before = await countWrites()
    await expect(complete(lease, async (tx) => {
      await apply(tx)
      throw new Error('Business write failed')
    })).rejects.toThrow('Business write failed')
    await expect(writer.$transaction(async (tx) => {
      await completeOperation(tx, lease, apply)
      expect(await readOperationReceipt(input)).toMatchObject({ status: 'pending' })
      throw new Error('Transaction aborted')
    })).rejects.toThrow('Transaction aborted')
    expect(await countWrites()).toBe(before)
    expect(await claimOperation(input)).toMatchObject({ status: 'pending' })
    await expect(complete(lease)).resolves.toMatchObject({ status: 'completed' })
  })

  it('rolls back a write when its lease elapses inside the transaction', async (): Promise<void> => {
    const input = request()
    const lease = await claim(input)
    const before = await countWrites()
    await writer.$executeRaw`
      UPDATE operation_receipts SET "leaseUntil" = timezone('UTC', clock_timestamp()) + interval '1 second'
      WHERE "clientOperationId" = ${input.clientOperationId}
    `
    const delayedApply = vi.fn(async (tx: Prisma.TransactionClient): Promise<OperationResultRef> => {
      const written = await apply(tx)
      await tx.$queryRaw`SELECT pg_sleep(1)::text`
      return written
    })
    await expect(complete(lease, delayedApply)).rejects.toMatchObject({ code: 'OPERATION_LEASE_LOST' })
    expect(delayedApply).toHaveBeenCalledOnce()
    expect(await countWrites()).toBe(before)
    expect(await readOperationReceipt(input)).toMatchObject({ status: 'pending' })
  })

  it.each(['commit', 'rollback'] as const)(
    'blocks takeover after the final lease check until outer %s',
    async (outcome): Promise<void> => {
      const input = request()
      const lease = await claim(input)
      const before = await countWrites()
      const [deadline] = await writer.$queryRaw<Array<{ leaseUntil: Date }>>`
        UPDATE operation_receipts SET "leaseUntil" = timezone('UTC', clock_timestamp()) + interval '1 second'
        WHERE "clientOperationId" = ${input.clientOperationId}
        RETURNING "leaseUntil"
      `
      let contender: ReturnType<typeof claimOperation> | undefined
      const outer = writer.$transaction(async (tx) => {
        const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        await completeOperation(tx, lease, apply)
        await tx.$queryRaw`
          SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM
            (${deadline.leaseUntil}::timestamptz - clock_timestamp())))::double precision)::text
        `
        expect(await readOperationReceipt(input)).toMatchObject({ status: 'pending' })
        contender = claimOperation(input)
        await expect.poll(async () => {
          const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
                AND ${backend.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `
          return row.waiting
        }, { timeout: 2000 }).toBe(true)
        expect(await countWrites()).toBe(before)
        if (outcome === 'rollback') throw new Error('Outer transaction aborted')
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
      if (outcome === 'rollback') await expect(outer).rejects.toThrow('Outer transaction aborted')
      else await outer
      const next = await contender
      if (outcome === 'commit') {
        expect(next).toMatchObject({ status: 'completed', receipt: { resultRef: result } })
      } else {
        expect(next).toMatchObject({ status: 'claimed', lease: { generation: lease.generation + 1 } })
        expect(await countWrites()).toBe(before)
        await expect(complete(lease)).rejects.toMatchObject({ code: 'OPERATION_LEASE_LOST' })
        if (next?.status !== 'claimed') throw new Error('Expected takeover after rollback')
        await complete(next.lease)
      }
      expect(await countWrites()).toBe(before + 1)
    }
  )

  it('keeps expired operations reserved, hiding the result even after a completed operation expires', async (): Promise<void> => {
    for (const finished of [false, true]) {
      const input = request()
      const lease = await claim(input)
      if (finished) await complete(lease)
      await writer.operationReceipt.updateMany({
        where: { clientOperationId: input.clientOperationId },
        data: { createdAt: new Date(0), expiresAt: new Date(1), ...(finished ? {} : { leaseUntil: new Date(1) }) },
      })
      const receipt = await readOperationReceipt(input)
      expect(receipt).toMatchObject({ status: 'expired' })
      expect(receipt).not.toHaveProperty('resultRef')
      expect(await claimOperation(input)).toEqual({ status: 'expired', receipt })
      await expect(complete(lease)).rejects.toMatchObject({ code: 'OPERATION_LEASE_LOST' })
    }
  })

  it('requires a current product token and isolates receipt IDs by account and kind', async (): Promise<void> => {
    const input = request('avatar.upload')
    const lease = await claim(input)
    const url = `/api/operations/${input.kind}/${input.clientOperationId.toUpperCase()}`
    const token = (sub: string, options = {}): { authorization: string } => ({
      authorization: `Bearer ${app.jwt.sign({ sub, ver: 0, purpose: 'product', ...options })}`,
    })
    expect((await app.inject(url)).statusCode).toBe(401)
    expect((await app.inject({ url, headers: token(ownerId, { ver: 1 }) })).statusCode).toBe(401)
    expect((await app.inject({ url, headers: token(ownerId, { purpose: 'web-admin', webAdmin: true }) })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/operations/unknown/invalid', headers: token(ownerId) })).statusCode).toBe(400)
    const missing = await app.inject({ url: url.replace(input.clientOperationId.toUpperCase(), randomUUID()), headers: token(ownerId) })
    const other = await app.inject({ url, headers: token(otherId) })
    expect(other.statusCode).toBe(404)
    expect(other.body).toBe(missing.body)
    expect(await claimOperation({ ...input, ownerId: otherId })).toMatchObject({ status: 'claimed' })
    expect(await claimOperation({ ...input, kind: 'avatar.reset' })).toMatchObject({ status: 'claimed' })
    expect((await app.inject({ url, headers: token(ownerId) })).json()).toMatchObject({ status: 'pending' })
    await complete(lease)
    const response = await app.inject({ url, headers: token(ownerId) })
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toEqual({
      kind: input.kind, clientOperationId: input.clientOperationId, status: 'completed', resultRef: result,
      createdAt: expect.any(String), expiresAt: expect.any(String),
    })
  })
})
