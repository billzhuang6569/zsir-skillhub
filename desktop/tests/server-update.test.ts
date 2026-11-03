import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compareVersions, evaluateServerUpdate, isStableVersion, parseReleaseHistory, serverBlock, shouldAutoRefresh, upgradeTemplate } from '../src/lib/server-update.ts'

const root = new URL('../../landing-page/tests/fixtures/selfhost-update/', import.meta.url)
const cases = JSON.parse(readFileSync(new URL('cases.json', root), 'utf8')) as {
  validationCases: { file: string; expected: string }[]; scenarioCases: { file: string }[]; consumerScenarioCases: { file: string }[]
}
for (const { file, expected } of cases.validationCases) test(`public metadata consumer: ${file}`, () => {
  const bytes = readFileSync(new URL(file, root))
  if (['valid', 'SELFHOST_UNKNOWN_SCHEMA', 'SELFHOST_KIND_INVALID'].includes(expected)) assert.doesNotThrow(() => parseReleaseHistory(bytes))
  else assert.throws(() => parseReleaseHistory(bytes), { message: expected })
})
for (const { file } of [...cases.scenarioCases, ...cases.consumerScenarioCases]) test(`shared update scenario: ${file}`, () => {
  const scenario = JSON.parse(readFileSync(new URL(file, root), 'utf8')) as { history: unknown; currentVersion: string; currentBuildId?: string | null; targetVersion: string; expected: Record<string, unknown> }
  const history = parseReleaseHistory(new TextEncoder().encode(JSON.stringify(scenario.history)))
  const result = evaluateServerUpdate(history, scenario.currentVersion, scenario.currentBuildId)
  const inspected = history.releases.find(r => r.version === scenario.targetVersion)
  // withdrawn-target inspects 0.35.0, but the evaluator recommends the earlier valid target.
  // Template permission below concerns the fixture's inspected target, not that replacement.
  const actual = { ...result, historyAccepted: true, targetRecommended: serverBlock(inspected)?.withdrawn === false,
    directTemplateAllowed: result.directTemplateAllowed && result.target?.version === scenario.targetVersion }
  for (const [key, value] of Object.entries(scenario.expected)) assert.deepEqual(actual[key as keyof typeof actual], value, `${file}: ${key}`)
  if (['scenario-withdrawn-intermediate.json', 'scenario-required-path-unknown.json', 'consumer-unknown-kind-intermediate.json', 'consumer-unknown-schema-intermediate.json'].includes(file)) {
    assert.equal(result.pathAvailable, false)
    assert.deepEqual(result.requiredIntermediateVersions, [])
  }
})
test('raw byte, UTF-8, top-level and release limits reject without truncation', () => {
  for (const input of [new Uint8Array([255]), new TextEncoder().encode('{'), new TextEncoder().encode('{"schemaVersion":2,"releases":[]}'), new TextEncoder().encode('null')]) assert.throws(() => parseReleaseHistory(input), /HISTORY_SCHEMA_INVALID/)
  assert.throws(() => parseReleaseHistory(new Uint8Array(2 * 1024 * 1024 + 1)), /HISTORY_LIMIT_EXCEEDED/)
  assert.throws(() => parseReleaseHistory(new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, releases: Array(501).fill(null) }))), /HISTORY_LIMIT_EXCEEDED/)
  const history = readFileSync(new URL('valid-server.json', root), 'utf8')
  const padded = new TextEncoder().encode(history + ' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(history)))
  assert.doesNotThrow(() => parseReleaseHistory(padded))
  const data = JSON.parse(history)
  data.releases[0].selfhost.serverHighlights = ['界'.repeat(667)]
  assert.throws(() => parseReleaseHistory(new TextEncoder().encode(JSON.stringify(data))), /SELFHOST_TEXT_INVALID/)
  data.releases[0].selfhost.serverHighlights = ['\uFEFF']
  assert.throws(() => parseReleaseHistory(new TextEncoder().encode(JSON.stringify(data))), /SELFHOST_TEXT_INVALID/)
  data.releases[0].selfhost.serverHighlights = ['\u0085']
  assert.doesNotThrow(() => parseReleaseHistory(new TextEncoder().encode(JSON.stringify(data))))
})
test('stable comparison never rounds large segments, templates never contain arbitrary tags', () => {
  assert.equal(compareVersions('999999999999999999.0.0', '999999999999999998.0.0'), 1)
  for (const version of ['v0.35.0', '0.35.0-dev', '00.35.0', '0.35.0;exit', '0.35.0\n']) {
    assert.equal(isStableVersion(version), false); assert.equal(upgradeTemplate(version), null)
  }
  assert.equal(upgradeTemplate('0.35.0'), 'git status --short\ngit fetch --tags &&\ngit checkout v0.35.0 &&\ncd deploy/selfhost &&\n./skillhub-server upgrade')
  const history = parseReleaseHistory(readFileSync(new URL('valid-server.json', root)))
  for (const version of ['main', '0.35.0-dev', '0.99.0']) {
    const result = evaluateServerUpdate(history, version)
    assert.equal(result.status, 'unrecognized_version'); assert.equal(result.directTemplateAllowed, false)
  }
})
test('entry checks respect local opt-out and 24-hour successful-record age', () => {
  assert.equal(shouldAutoRefresh(null, false), false)
  assert.equal(shouldAutoRefresh(null, true), true)
  assert.equal(shouldAutoRefresh(100, true, 100 + 86400000), false)
  assert.equal(shouldAutoRefresh(100, true, 101 + 86400000), true)
})
