import { createHash } from 'node:crypto'
import { Prisma, type OperationReceipt } from '@prisma/client'
import { z } from 'zod'
import { db } from '../db.js'
import { lockOperationReceipt } from './mutation-lock.js'

const LEASE_MS = 2 * 60 * 1000
const RECOVERY_MS = 30 * 24 * 60 * 60 * 1000

const uuid = z.string().uuid()
export const operationParamsSchema = z.object({
  kind: z.enum(['avatar.upload', 'avatar.reset', 'avatar.history', 'share.pin', 'share.push']),
  clientOperationId: uuid.transform((id) => id.toLowerCase()),
})
type OperationParams = z.infer<typeof operationParamsSchema>
export type OperationKey = OperationParams & { ownerId: string }
type OperationRequest = OperationKey & { digest: string }
export type OperationLease = Readonly<OperationRequest & { generation: number }>

const resultRefSchema = z.object({
  targetId: uuid,
  outcome: z.enum(['applied', 'unchanged', 'conflict']),
  versionId: uuid.nullable().optional(),
  revision: z.number().int().nonnegative().safe().optional(),
  rejection: z.object({
    status: z.union([z.literal(400), z.literal(404), z.literal(409)]),
    code: z.string().max(64).regex(/^[A-Z][A-Z0-9_]+$/),
  }).strict().optional(),
}).strict()
export type OperationResultRef = z.infer<typeof resultRefSchema>

type ReceiptBase = OperationParams & { createdAt: string; expiresAt: string }
type PendingReceipt = ReceiptBase & { status: 'pending'; leaseUntil: string }
type CompletedReceipt = ReceiptBase & { status: 'completed'; resultRef: OperationResultRef }
type ExpiredReceipt = ReceiptBase & { status: 'expired' }
export type OperationReceiptView = PendingReceipt | CompletedReceipt | ExpiredReceipt
export type OperationClaim =
  | { status: 'claimed'; lease: OperationLease; receipt: PendingReceipt }
  | { status: 'pending'; receipt: PendingReceipt }
  | { status: 'completed'; receipt: CompletedReceipt }
  | { status: 'expired'; receipt: ExpiredReceipt }

function canonicalJson(value: Prisma.JsonValue): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Operation intent requires finite numbers')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => {
    const item = value[key]
    if (item === undefined) throw new Error('Operation intent requires explicit JSON values')
    return `${JSON.stringify(key)}:${canonicalJson(item)}`
  }).join(',')}}`
}

export function operationDigest(protocol: string, intent: Prisma.JsonObject): string {
  return createHash('sha256').update(canonicalJson([protocol, intent])).digest('hex')
}

async function databaseTime(client: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<Date> {
  const [row] = await client.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`
  return row!.now
}

function receiptBase(row: OperationReceipt): ReceiptBase {
  return {
    ...operationParamsSchema.parse(row),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  }
}

function pendingReceipt(row: OperationReceipt): PendingReceipt {
  return { ...receiptBase(row), status: 'pending', leaseUntil: row.leaseUntil!.toISOString() }
}

function receiptView(row: OperationReceipt, now: Date): OperationReceiptView {
  if (row.expiresAt <= now) return { ...receiptBase(row), status: 'expired' }
  if (row.leaseUntil !== null) return pendingReceipt(row)
  return { ...receiptBase(row), status: 'completed', resultRef: resultRefSchema.parse(row.resultRef) }
}

function receiptKey(key: OperationKey): OperationKey {
  return { ownerId: key.ownerId, ...operationParamsSchema.parse(key) }
}

export async function readOperationReceipt(key: OperationKey): Promise<OperationReceiptView | null> {
  const row = await db.operationReceipt.findUnique({ where: { ownerId_kind_clientOperationId: receiptKey(key) } })
  return row ? receiptView(row, await databaseTime(db)) : null
}

export async function claimOperation(
  request: OperationRequest,
  initialize?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<OperationClaim> {
  if (!/^[a-f0-9]{64}$/.test(request.digest)) throw new Error('Expected an operation SHA-256 digest')
  const key = receiptKey(request)
  const where = { ownerId_kind_clientOperationId: key }
  return db.$transaction(async (tx): Promise<OperationClaim> => {
    await lockOperationReceipt(tx, key.ownerId, key.kind, key.clientOperationId)
    const current = await tx.operationReceipt.findUnique({ where })
    if (current && current.digest !== request.digest) {
      throw Object.assign(new Error('Operation ID already binds a different request'), {
        statusCode: 409, code: 'OPERATION_DIGEST_MISMATCH',
      })
    }
    const now = await databaseTime(tx)
    const expiresAt = current?.expiresAt ?? new Date(now.getTime() + RECOVERY_MS)
    if (current) {
      const receipt = receiptView(current, now)
      if (receipt.status === 'expired') return { status: 'expired', receipt }
      if (receipt.status === 'completed') return { status: 'completed', receipt }
      if (current.leaseUntil! > now) return { status: 'pending', receipt }
    }
    const leaseUntil = new Date(Math.min(now.getTime() + LEASE_MS, expiresAt.getTime()))
    const row = current
      ? await tx.operationReceipt.update({ where, data: { leaseUntil, leaseGeneration: { increment: 1 } } })
      : await tx.operationReceipt.create({
        data: { ...key, digest: request.digest, leaseGeneration: 1, leaseUntil, createdAt: now, expiresAt },
      })
    // Store business-specific confirmation once, atomically with the first
    // lease. The initializer must not acquire business advisory locks.
    if (!current && initialize) await initialize(tx)
    return {
      status: 'claimed',
      lease: { ...key, digest: row.digest, generation: row.leaseGeneration },
      receipt: pendingReceipt(row),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

function leaseLost(): Error {
  return Object.assign(new Error('Operation lease is no longer valid'), { statusCode: 409, code: 'OPERATION_LEASE_LOST' })
}

// The caller owns the transaction and must propagate errors out of it so both
// the receipt and every business write roll back together.
export async function completeOperation(
  tx: Prisma.TransactionClient,
  lease: OperationLease,
  apply: (tx: Prisma.TransactionClient) => Promise<OperationResultRef>
): Promise<CompletedReceipt> {
  // Prisma's transaction proxy hides $transaction. The root client still has
  // it and structurally satisfies TransactionClient in TypeScript.
  if (!tx || '$transaction' in tx) {
    throw new Error('completeOperation requires a Prisma interactive transaction')
  }
  const key = receiptKey(lease)
  const where = { ownerId_kind_clientOperationId: key }
  await lockOperationReceipt(tx, key.ownerId, key.kind, key.clientOperationId)
  const row = await tx.operationReceipt.findUnique({ where })
  if (!row?.leaseUntil || row.digest !== lease.digest || row.leaseGeneration !== lease.generation
    || row.leaseUntil <= await databaseTime(tx)) throw leaseLost()
  const resultRef = resultRefSchema.parse(await apply(tx))
  // This is the last lease check. The advisory lock stays held until the
  // outer transaction commits or rolls back, even if the deadline passes.
  if (row.leaseUntil <= await databaseTime(tx)) throw leaseLost()
  await tx.operationReceipt.update({ where, data: { leaseUntil: null, resultRef } })
  return { ...receiptBase(row), status: 'completed', resultRef }
}
