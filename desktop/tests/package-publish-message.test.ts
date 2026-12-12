import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError, apiSubmitMarketplaceSkill } from '../src/lib/api.ts'
import { userMessage } from '../src/lib/user-message.ts'

const fallback = 'This version does not have a publishable package yet. Upload a new version first.'
const cases = [
  ['forbidden_file', 'File "tokens.json" looks like a credential file. Rename or remove it before publishing.'],
  ['sensitive_content', 'File "tokens.json" appears to contain a secret or token. Replace it with a placeholder before publishing.'],
  ['invalid_text', 'File "tokens.json" is not valid UTF-8 text. Check its encoding and upload again.'],
  ['limits', 'Package exceeds the public size limit. Trim large assets and upload again.'],
  ['review_limit', 'Package exceeds the public size limit. Trim large assets and upload again.'],
  ['structure', 'Package structure is incomplete (missing SKILL.md or invalid archive).'],
  ['missing_skill_md', 'Package structure is incomplete (missing SKILL.md or invalid archive).'],
  ...['missing_package', 'unavailable', 'env_declaration', 'unknown', null].map(reason => [reason, fallback]),
]

test('submission preserves structured errors for the existing dialog message mapper', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let payload
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async (command) => {
      if (command === 'current_space') return { spaceId: 'official', generation: 1 }
      assert.equal(command, 'server_request')
      return { status: 409, headers: {}, body: { kind: 'json', value: payload } }
    } },
  } })
  try {
    for (const [reason, expected] of cases) {
      payload = { error: 'The selected version has no safe installable package', code: 'PACKAGE_NOT_PUBLISHABLE', reason, path: 'tokens.json' }
      await assert.rejects(apiSubmitMarketplaceSkill('skill', { versionId: 'version', note: 'review' }), error => {
        assert.ok(error instanceof ApiError)
        assert.equal(error.reason, reason)
        assert.equal(error.path, 'tokens.json')
        assert.equal(userMessage(error), expected)
        return true
      })
    }
    payload = { error: 'rejected', code: 'PACKAGE_NOT_PUBLISHABLE', reason: {}, path: [] }
    await assert.rejects(apiSubmitMarketplaceSkill('skill', { versionId: 'version' }), error => {
      assert.equal(error.reason, null)
      assert.equal(error.path, null)
      assert.equal(userMessage(error), fallback)
      return true
    })
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete globalThis.window
  }
})

test('mapping requires both status and code and handles missing paths', () => {
  for (const details of [{ status: 400, code: 'PACKAGE_NOT_PUBLISHABLE' }, { status: 409, code: 'OTHER' }]) {
    assert.equal(userMessage(new ApiError('http', 'unchanged', { ...details, reason: 'forbidden_file' })), 'unchanged')
  }
  assert.equal(userMessage(new ApiError('http', 'rejected', {
    status: 409, code: 'PACKAGE_NOT_PUBLISHABLE', reason: 'forbidden_file',
  })), 'File "unknown file" looks like a credential file. Rename or remove it before publishing.')
})
