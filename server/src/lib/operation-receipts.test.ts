import { describe, expect, it } from 'vitest'
import { operationDigest } from './operation-receipts.js'

describe('operation intent digest', () => {
  const intent = {
    target: { kind: 'skill', id: 'first' },
    imageSha256: 'abcd',
    revision: 1,
    proposals: ['a', 'b'],
  }
  const digest = operationDigest('v1', intent)

  it('canonicalizes object keys at every level', () => {
    expect(operationDigest('v1', {
      proposals: ['a', 'b'], revision: 1, imageSha256: 'abcd', target: { id: 'first', kind: 'skill' },
    })).toBe(digest)
  })

  it('binds the protocol, target, content, revision and ordered values', () => {
    expect(operationDigest('v2', intent)).not.toBe(digest)
    expect(operationDigest('v1', { ...intent, target: { ...intent.target, id: 'second' } })).not.toBe(digest)
    expect(operationDigest('v1', { ...intent, imageSha256: '1234' })).not.toBe(digest)
    expect(operationDigest('v1', { ...intent, revision: 2 })).not.toBe(digest)
    expect(operationDigest('v1', { ...intent, proposals: ['b', 'a'] })).not.toBe(digest)
    expect(() => operationDigest('v1', { value: Infinity })).toThrow()
  })
})
