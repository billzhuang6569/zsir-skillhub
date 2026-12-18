import { randomBytes, randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { describe, expect, it, vi } from 'vitest'
import { decryptCredentialValue, decryptKeyValue, encryptCredentialValue, encryptKeyValue, verifyKeyValue } from './credential-crypto.js'
import { deliverKeyNotices, keySources, notifyLostKeyAccess, persistKeyNotice, revokeUnifiedTeamAccess, type KeyMetadata } from './unified-keys.js'

function asset(): KeyMetadata {
  return { id: 'key', ownerId: 'owner', envName: 'API_KEY', note: 'Company', revision: 1, status: 'active', owner: { id: 'owner', displayName: 'Owner' }, grants: [
    { id: 'team-grant', userId: null, teamId: 'team', user: null, team: { id: 'team', name: 'Team', dissolvedAt: null, members: [{ userId: 'owner' }, { userId: 'recipient' }] } },
    { id: 'user-grant', userId: 'recipient', teamId: null, user: { id: 'recipient', displayName: 'Recipient' }, team: null },
  ], createdAt: new Date(), updatedAt: new Date(), deletedAt: null }
}

describe('unified key AAD', () => {
  it('authenticates identity, owner, exact name, revision, AAD version, wrap and value ciphertext', () => {
    const kek = randomBytes(32), ring = new Map([[1, kek]])
    const scope = { keyId: randomUUID(), ownerId: randomUUID(), envName: 'API_KEY', revision: 1 }
    const payload = encryptKeyValue('test-secret', scope, kek, 1)
    expect(decryptKeyValue(payload, scope, ring)).toBe('test-secret')
    for (const patch of [{ keyId: randomUUID() }, { ownerId: randomUUID() }, { envName: 'OTHER_KEY' }, { revision: 2 }]) expect(() => decryptKeyValue(payload, { ...scope, ...patch }, ring)).toThrow()
    for (const field of ['ciphertext', 'wrappedDek', 'iv', 'tag', 'wrapTag'] as const) {
      const changed = Buffer.from(payload[field]); changed[0] ^= 1
      expect(() => verifyKeyValue({ ...payload, [field]: changed }, scope, ring)).toThrow()
    }
    expect(() => verifyKeyValue({ ...payload, aadVersion: 2 }, scope, ring)).toThrow()
    expect(() => verifyKeyValue(payload, scope, new Map())).toThrow()
    expect(() => verifyKeyValue(payload, scope, new Map([[1, randomBytes(32)]]))).toThrow()
    const oldScope = { credentialId: randomUUID(), teamId: randomUUID(), envKey: scope.envName, revision: 1 }
    const old = encryptCredentialValue('test-secret', oldScope, kek, 1)
    expect(() => decryptKeyValue(old, scope, ring)).toThrow()
    expect(() => decryptCredentialValue(payload, oldScope, ring)).toThrow()
  })
})

describe('permission union and lifecycle outbox', () => {
  it('keeps direct or another team path and excludes dissolved teams', () => {
    const key = asset()
    expect(keySources(key, 'owner')[0]).toEqual({ kind: 'owner' })
    expect(keySources(key, 'recipient').map(item => item.kind)).toEqual(['team', 'user'])
    key.grants[0].team!.dissolvedAt = new Date()
    expect(keySources(key, 'recipient').map(item => item.kind)).toEqual(['user'])
    expect(keySources(key, 'stranger')).toEqual([])
  })
  it('only creates lost-access notices after the final path disappears', async () => {
    const before = asset()
    const after = asset(); after.grants = [after.grants[1]]
    const tx = { key: { findUniqueOrThrow: vi.fn().mockResolvedValue(after) }, keyAccessNotice: { createMany: vi.fn() } }
    await notifyLostKeyAccess(tx as unknown as Prisma.TransactionClient, before, 'KEY_REVOKED', 'event')
    expect(tx.keyAccessNotice.createMany).not.toHaveBeenCalled()
    after.grants = []
    await notifyLostKeyAccess(tx as unknown as Prisma.TransactionClient, before, 'KEY_REVOKED', 'event')
    expect(tx.keyAccessNotice.createMany).toHaveBeenCalledOnce()
    expect(tx.keyAccessNotice.createMany.mock.calls[0][0]).toMatchObject({ data: [{ recipientId: 'recipient', keyId: 'key', envName: 'API_KEY', note: 'Company', dedupeKey: 'key:recipient:KEY_REVOKED:event' }], skipDuplicates: true })
  })
  it('uses a stable dedupe key and never writes notifications within permission transactions', async () => {
    const tx = { keyAccessNotice: { createMany: vi.fn().mockResolvedValue({ count: 0 }) }, notification: { create: vi.fn() } }
    for (let retry = 0; retry < 2; retry++) await persistKeyNotice(tx as unknown as Prisma.TransactionClient, asset(), 'recipient', 'TEAM_MEMBER_LEFT', 'event')
    expect(tx.keyAccessNotice.createMany.mock.calls[0]).toEqual(tx.keyAccessNotice.createMany.mock.calls[1])
    expect(tx.notification.create).not.toHaveBeenCalled()
  })
  it('does not notify the deleting owner, while retaining recipient deletion notices', async () => {
    const before = asset()
    const after = { ...asset(), status: 'deleted', grants: [] }
    const tx = {
      key: { findUniqueOrThrow: vi.fn().mockResolvedValue(after) },
      keyAccessNotice: { createMany: vi.fn() },
    }
    await notifyLostKeyAccess(tx as unknown as Prisma.TransactionClient, before, 'KEY_DELETED', 'delete-event')
    expect(tx.keyAccessNotice.createMany).toHaveBeenCalledOnce()
    expect(tx.keyAccessNotice.createMany.mock.calls[0][0].data[0]).toMatchObject({
      recipientId: 'recipient', reason: 'KEY_DELETED',
    })
  })
  it('removes only departing-owner grants and notifies lost recipients in sorted Key locks', async () => {
    const before = asset(); before.grants = [before.grants[0]]
    const after = asset(); after.grants = []
    const tx = { $queryRaw: vi.fn(), key: { findMany: vi.fn().mockResolvedValue([{ id: 'key' }]), findUniqueOrThrow: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(after) }, keyGrant: { deleteMany: vi.fn() }, keyAccessNotice: { createMany: vi.fn() } }
    await revokeUnifiedTeamAccess(tx as unknown as Prisma.TransactionClient, 'team', 'event', 'owner')
    expect(tx.keyGrant.deleteMany).toHaveBeenCalledWith({ where: { keyId: 'key', teamId: 'team' } })
    expect(tx.$queryRaw.mock.calls[0][1]).toBe('skillhub:key:key')
    expect(tx.keyAccessNotice.createMany).toHaveBeenCalledTimes(2)
    expect(tx.keyAccessNotice.createMany.mock.calls.map(call => call[0].data[0].reason)).toEqual(['TEAM_MEMBER_LEFT', 'OWNER_TEAM_SHARE_REMOVED'])
  })
  it('departing recipients lose a team path without removing another owner grant', async () => {
    const before = asset(); before.grants = [before.grants[0]]; before.grants[0].team!.members = [{ userId: 'owner' }]
    const after = structuredClone(before)
    const tx = { $queryRaw: vi.fn(), key: { findMany: vi.fn().mockResolvedValue([{ id: 'key' }]), findUniqueOrThrow: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(after) }, keyGrant: { deleteMany: vi.fn() }, keyAccessNotice: { createMany: vi.fn() } }
    await revokeUnifiedTeamAccess(tx as unknown as Prisma.TransactionClient, 'team', 'event', 'recipient')
    expect(tx.keyGrant.deleteMany).not.toHaveBeenCalled()
    expect(tx.keyAccessNotice.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ recipientId: 'recipient' })] }))
  })
  it('retries failed post-commit delivery using the notice ID, preserving the durable outbox', async () => {
    const notice = { id: 'notice', recipientId: 'recipient', keyId: 'key', envName: 'API_KEY', note: 'Company', reason: 'KEY_REVOKED', ackAt: new Date() }
    const client = { keyAccessNotice: { findMany: vi.fn().mockResolvedValue([notice]), updateMany: vi.fn() }, notification: { createMany: vi.fn().mockRejectedValueOnce(new Error('channel unavailable')).mockResolvedValue({ count: 1 }) } }
    await expect(deliverKeyNotices(client as unknown as Parameters<typeof deliverKeyNotices>[0])).resolves.toBeUndefined()
    expect(client.keyAccessNotice.updateMany).not.toHaveBeenCalled()
    await deliverKeyNotices(client as unknown as Parameters<typeof deliverKeyNotices>[0])
    expect(client.notification.createMany.mock.calls[1][0]).toMatchObject({ data: [{ id: 'notice', userId: 'recipient', read: true }], skipDuplicates: true })
    expect(client.keyAccessNotice.updateMany).toHaveBeenCalledOnce()
  })
  it('coalesces same-process delivery and writes each batch once', async () => {
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const notices = Array.from({ length: 100 }, (_, index) => ({ id: `notice-${index}`, recipientId: 'recipient', keyId: 'key', envName: 'API_KEY', note: '', reason: 'KEY_REVOKED', ackAt: null }))
    const client = { keyAccessNotice: { findMany: vi.fn(async () => { await wait; return notices }), updateMany: vi.fn() }, notification: { createMany: vi.fn() } }
    const typed = client as unknown as Parameters<typeof deliverKeyNotices>[0]
    const first = deliverKeyNotices(typed)
    const second = deliverKeyNotices(typed)
    expect(second).toBe(first)
    release()
    await Promise.all([first, second])
    expect(client.keyAccessNotice.findMany).toHaveBeenCalledOnce()
    expect(client.notification.createMany).toHaveBeenCalledOnce()
    expect(client.notification.createMany.mock.calls[0]?.[0].data).toHaveLength(100)
    expect(client.keyAccessNotice.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: notices.map(notice => notice.id) }, notifiedAt: null } }))
  })
})
