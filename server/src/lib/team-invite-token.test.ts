import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createTeamInviteToken, verifyTeamInviteToken } from './team-invite-token.js'

const secret = 'test-team-invite-secret-value'
const teamId = '11111111-1111-4111-8111-111111111111'
const invitedBy = '22222222-2222-4222-8222-222222222222'
const binding = { instanceId: 'instance-a', publicBaseUrl: 'https://skills.example.test/base' }

function legacyToken(expiresAt: number): string {
  const bytes = Buffer.alloc(40)
  Buffer.from(teamId.replaceAll('-', ''), 'hex').copy(bytes, 0)
  Buffer.from(invitedBy.replaceAll('-', ''), 'hex').copy(bytes, 16)
  bytes.writeBigUInt64BE(BigInt(expiresAt), 32)
  const message = `shti1.${bytes.toString('base64url')}`
  const signature = createHmac('sha256', secret).update(message).digest().subarray(0, 20)
  return `${message}.${signature.toString('base64url')}`
}

describe('team invite tokens', () => {
  it('round-trips bound claims and rejects tampering or a different binding', () => {
    const expiresAt = Date.now() + 60_000
    const token = createTeamInviteToken({ teamId, invitedBy, expiresAt, secret, binding })

    expect(verifyTeamInviteToken(token, secret, binding)).toEqual({
      version: 1,
      teamId,
      invitedBy,
      expiresAt,
    })
    expect(verifyTeamInviteToken(`${token}x`, secret, binding)).toBeNull()
    const tampered = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`
    expect(verifyTeamInviteToken(tampered, secret, binding)).toBeNull()
    expect(verifyTeamInviteToken(token, 'wrong-secret', binding)).toBeNull()
    expect(verifyTeamInviteToken(token, secret, { ...binding, instanceId: 'instance-b' })).toBeNull()
    expect(verifyTeamInviteToken(token, secret, { ...binding, publicBaseUrl: 'https://moved.example.test' })).toBeNull()
  })

  it.each([-1, 0])('rejects expired bound tokens at now %i ms', offset => {
    const now = 1_800_000_000_000
    const expiresAt = now + offset
    const token = createTeamInviteToken({ teamId, invitedBy, expiresAt, secret, binding })
    expect(verifyTeamInviteToken(token, secret, binding, now)).toBeNull()
  })

  it('rejects unexpired legacy tokens', () => {
    const now = 1_800_000_000_000
    const expiresAt = now + 60_000
    const token = legacyToken(expiresAt)
    expect(verifyTeamInviteToken(token, secret, binding, now)).toBeNull()
  })

  it('rejects expired legacy tokens, including the expiry boundary', () => {
    const now = 1_800_000_000_000
    for (const expiresAt of [now - 1, now]) {
      expect(verifyTeamInviteToken(legacyToken(expiresAt), secret, binding, now)).toBeNull()
    }
  })

  it('rejects invalid signatures and signature lengths', () => {
    const now = 1_800_000_000_000
    const token = createTeamInviteToken({ teamId, invitedBy, expiresAt: now + 60_000, secret, binding })
    const message = token.slice(0, token.lastIndexOf('.'))
    for (const size of [19, 20, 21]) {
      expect(verifyTeamInviteToken(`${message}.${Buffer.alloc(size).toString('base64url')}`, secret, binding, now)).toBeNull()
    }
  })
})
