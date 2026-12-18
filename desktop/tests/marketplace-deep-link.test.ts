import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMarketplaceDeepLink } from '../src/lib/marketplace-deep-link.ts'

const LISTING_ID = '22222222-2222-4222-8222-222222222222'
const INTENT_ID = '33333333-3333-4333-8333-333333333333'

test('accepts the strict Marketplace install and discuss routes', () => {
  assert.deepEqual(
    parseMarketplaceDeepLink(`skillhub://marketplace/${LISTING_ID}?action=install&intentId=${INTENT_ID}`),
    { listingId: LISTING_ID, action: 'install', intentId: INTENT_ID },
  )
  assert.deepEqual(
    parseMarketplaceDeepLink(`skillhub://marketplace/${LISTING_ID}?action=discuss`),
    { listingId: LISTING_ID, action: 'discuss' },
  )
})

test('rejects executable fields, unknown actions, and non-UUID identities', () => {
  assert.equal(parseMarketplaceDeepLink(`skillhub://marketplace/${LISTING_ID}?action=run&command=rm`), null)
  assert.equal(parseMarketplaceDeepLink('skillhub://marketplace/not-an-id?action=install'), null)
  assert.equal(parseMarketplaceDeepLink(`https://example.com/${LISTING_ID}?action=install`), null)
})

test('accepts a web operation key without an intent response and rejects unsafe keys', () => {
  const key = 'web:lost-response-1234'
  assert.deepEqual(parseMarketplaceDeepLink(`skillhub://marketplace/${LISTING_ID}?action=install&intentKey=${key}`), { listingId: LISTING_ID, action: 'install', intentKey: key })
  for (const key of ['short', 'x'.repeat(129), 'unsafe/path-long-enough']) {
    assert.equal(parseMarketplaceDeepLink(`skillhub://marketplace/${LISTING_ID}?action=install&intentKey=${encodeURIComponent(key)}`), null)
  }
})

test('matches native strict URL and parameter validation', () => {
  const base = `skillhub://marketplace/${LISTING_ID}?action=install`
  for (const value of [
    `${base}&action=install`, `${base}&intentId=`, `${base}&versionId=`, `${base}#`,
    `${base}#x`, `${base}&intentId=${INTENT_ID}&intentId=${INTENT_ID}`,
    `${base}&versionId=${INTENT_ID}&versionId=${INTENT_ID}`,
    `${base}&intentKey=1765000000000-abc-skillhub&intentKey=1765000000000-abc-skillhub`,
    base.replace('marketplace', 'user:pass@marketplace'), base.replace('marketplace', 'marketplace:80'),
    base.replace(LISTING_ID, `x/../${LISTING_ID}`), base.replace(LISTING_ID, `${LISTING_ID}/`),
    base.replace(LISTING_ID, `old/%2e%2e/${LISTING_ID}`), base.replace(LISTING_ID, `old/%2E./${LISTING_ID}`),
    `${base}&intentKey=${'a'.repeat(4096)}`,
  ]) assert.equal(parseMarketplaceDeepLink(value), null, value)
  assert.deepEqual(parseMarketplaceDeepLink(`${base}&versionId=${INTENT_ID}`), { listingId: LISTING_ID, action: 'install', versionId: INTENT_ID })
})
