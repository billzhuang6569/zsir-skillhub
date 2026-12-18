import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matchesPushContent, teamPushError, teamPushPlan, teamVersionLimitReached } from '../src/lib/team-push-plan.ts'
import { configureI18n, translate } from '../src/lib/i18n.ts'

const pack = { base64: '', size: 12, sha256: 'new-zip', contentHash: 'files', executablePaths: ['run.sh'] }
const state = { highWater: 11, nextVersion: '0.1.2', currentReceipt: null, pending: false }
const version = { id: 'old', skillId: 'skill', version: '0.1.0', createdAt: '', packageSha256: 'old-zip', contentIdentity: { contentHash: 'files', executablePaths: ['run.sh'] } }

test('unchanged files reuse the team formal UUID despite different ZIP bytes and a newer unrelated version', () => {
  const plan = teamPushPlan([version, { ...version, id: 'newer', version: '0.1.2', contentIdentity: { ...version.contentIdentity, contentHash: 'other' } }], pack, state, '0.1.0', 'old', true)
  assert.equal(matchesPushContent(version, pack), true)
  assert.equal(plan.existing?.id, 'old')
  assert.equal(plan.version, '0.1.0')
  assert.equal(plan.receiptId, undefined)
})

test('reuse another matching formal version; executable changes require publication', () => {
  assert.equal(teamPushPlan([version], pack, state, '0.1.0', 'different', true).existing?.id, 'old')
  assert.equal(matchesPushContent(version, { ...pack, executablePaths: [] }), false)
  assert.equal(matchesPushContent({ packageSha256: pack.sha256 }, pack), true)
})

test('publish saved 0.1.1 with its receipt instead of incrementing it again', () => {
  const saved = { ...state, currentReceipt: { receiptId: 'receipt', label: '0.1.1', cardSha256: 'another-zip', formalVersionId: null, formalLabel: null } }
  const plan = teamPushPlan([], pack, saved, '0.1.1', 'old', true)
  assert.equal(plan.version, '0.1.1')
  assert.equal(plan.receiptId, 'receipt')
  assert.equal(teamPushPlan([], pack, saved, '0.1.1', 'old', false).version, '0.1.2')
  assert.equal(teamPushPlan([], pack, { ...saved, pending: true }, '0.1.1', 'old', true).version, null)
})

test('push errors give plain English recovery instructions without internal codes', () => {
  for (const error of ['VERSION_SOURCE_UNAVAILABLE: Formal version is not available', 'VERSION_LABEL_CONFLICT', 'SKILL_VERSION_LIMIT_REACHED', 'fetch failed']) {
    assert.doesNotMatch(teamPushError(new Error(error)), /VERSION_|SKILL_|fetch/)
    assert.ok(teamPushError(error).length > 10)
  }
  assert.equal(teamPushError(new Error('内容已变化，请重新打开推送确认框')), 'Content changed. Reopen the push confirmation.')
})

test('matching content older than the team is republished above its current version', () => {
  const plan = teamPushPlan([version], pack, state, '0.1.0', 'team-newer', true, '0.2.0')
  assert.equal(plan.existing, undefined)
  assert.equal(plan.version, '0.2.1')
  const receipt = { ...state, currentReceipt: { receiptId: 'old-receipt', label: '0.1.1', cardSha256: 'x', formalVersionId: null, formalLabel: null } }
  const saved = teamPushPlan([version], pack, receipt, '0.1.1', 'team-newer', true, '0.2.0')
  assert.equal(saved.receiptId, undefined)
  assert.equal(saved.version, '0.2.1')
  assert.match(teamPushError(new Error('TEAM_VERSION_NOT_NEWER')), /new version number/)
})

test('same pin and legacy unpinned equal versions keep their reuse exceptions', () => {
  assert.equal(teamPushPlan([version], pack, state, '0.1.0', version.id, true, '0.1.0').existing?.id, version.id)
  assert.equal(teamPushPlan([version], pack, state, '0.1.0', null, true, '0.1.0').existing?.id, version.id)
  assert.equal(teamPushPlan([version], pack, state, '0.1.0', 'different-pin', true, '0.1.0').existing, undefined)
  assert.equal(teamPushPlan([version], pack, state, '0.1.0', null, true, '0.1.1').existing, undefined)
})

test('version quota uses server limits and never blocks reusing an existing version', () => {
  for (const limit of [10, 30, 50]) {
    assert.equal(teamVersionLimitReached(false, limit - 1, limit), false)
    assert.equal(teamVersionLimitReached(false, limit, limit), true)
    assert.equal(teamVersionLimitReached(true, limit, limit), false)
  }
  for (const limit of [undefined, null, 0, -1, NaN]) assert.equal(teamVersionLimitReached(false, 1000, limit), false)
  assert.match(teamPushError(Object.assign(new Error('Conflict'), { code: 'SKILL_VERSION_LIMIT_REACHED' })), /^Version limit reached/)
})

test('push conflicts and limits provide recovery instructions in both languages', () => {
  try {
    for (const language of ['en', 'zh-CN'] as const) {
      configureI18n({ read: () => language, subscribe: () => () => undefined })
      for (const code of ['TEAM_VERSION_NOT_NEWER', 'VERSION_LABEL_CONFLICT', 'SKILL_VERSION_LIMIT_REACHED', 'VERSION_SOURCE_UNAVAILABLE', 'NETWORK']) {
        const message = teamPushError(new Error(code))
        assert.equal(/[\u4e00-\u9fff]/.test(message), language === 'zh-CN', `${language}: ${message}`)
        assert.doesNotMatch(message, /TEAM_VERSION|VERSION_LABEL|SKILL_VERSION|密钥/)
      }
    }
  } finally { configureI18n({ read: () => 'en', subscribe: () => () => undefined }) }
})

test('native and controlled push errors retain specific recovery instructions in both languages', () => {
  const cases = [
    ['无法读取 SKILL.md: No such file or directory (os error 2)', 'Could not read SKILL.md. Check that the file exists and is readable, then reopen the push window.'],
    ['无法读取 Skill: 本地目录缺失', 'Could not read the Skill. Check its local files and sync status, then reopen the push window.'],
    ['Content changed. Reopen the push confirmation.', 'Content changed. Reopen the push confirmation.'],
    ['Account changed. Reopen the push confirmation.', 'Account changed. Reopen the push confirmation.'],
    ['Account changed', 'Account changed. Reopen the push confirmation.'],
    ['账号已切换', 'Account changed. Reopen the push confirmation.'],
    ['The team version has changed. Please review it again.', 'The team version has changed. Please review it again.'],
    ['TEAM_VERSION_CHANGED', 'The team version has changed. Please review it again.'],
    ['TEAM_VERSION_NOT_NEWER', 'The team already has a newer version. Reopen the push window to publish with a new version number.'],
    ['VERSION_LABEL_CONFLICT', 'Version history has changed. Refresh the Skill and confirm the version again.'],
    ['VERSION_RANGE_EXHAUSTED', 'Version limit reached. Clean up version history first.'],
    ['Permission denied (os error 13)', 'Permission denied. Check file or account permissions.'],
    ['fetch failed', 'Connection failed. Check your network and try again.'],
    ['未知密钥错误', 'Push failed. Check your connection, sign-in status, and team permissions, then reopen the window and try again.'],
    ['unknown native error', 'Push failed. Check your connection, sign-in status, and team permissions, then reopen the window and try again.'],
  ] as const
  try {
    for (const language of ['en', 'zh-CN'] as const) {
      configureI18n({ read: () => language, subscribe: () => () => undefined })
      for (const [input, key] of cases) {
        const result = teamPushError(new Error(input))
        assert.equal(result, translate(language, key))
        assert.equal(/[\u4e00-\u9fff]/.test(result), language === 'zh-CN')
        assert.doesNotMatch(result, /密钥/)
      }
      for (const key of ['Content changed. Reopen the push confirmation.', 'Account changed. Reopen the push confirmation.', 'The team version has changed. Please review it again.'] as const) {
        assert.equal(teamPushError(translate('zh-CN', key)), translate(language, key))
      }
    }
  } finally { configureI18n({ read: () => 'en', subscribe: () => () => undefined }) }
})
