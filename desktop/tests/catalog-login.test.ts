import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { catalogListValues, catalogSettingsMode, catalogPublishMode, catalogPending, catalogSwitchChoice } from '../src/lib/catalog-login.ts'

test('store settings distinguish official, independent signed out and signed in', () => {
  assert.equal(catalogSettingsMode('official', false), 'official')
  assert.equal(catalogSettingsMode('selfhost', false), 'signedOut')
  assert.equal(catalogSettingsMode('local', true), 'signedIn')
  assert.equal(catalogSettingsMode('local', false), 'local')
})

test('catalog profile lists accept Chinese delimiters and keep at most eight nonempty values', () => {
  assert.deepEqual(catalogListValues(' 研究, 写作，开发、 自动化 ,, '), ['研究', '写作', '开发', '自动化'])
  assert.deepEqual(catalogListValues('1、2、3、4、5、6、7、8、9'), ['1', '2', '3', '4', '5', '6', '7', '8'])
  assert.deepEqual(catalogListValues(' ，、 '), [])
})

test('catalog submission shares the R13 dialog while preserving profile and idempotent retry', () => {
  const source = readFileSync(new URL('../src/components/CatalogPublish.tsx', import.meta.url), 'utf8')
  const dialog = readFileSync(new URL('../src/components/StoreSubmissionDialog.tsx', import.meta.url), 'utf8')
  assert.match(source, /<StoreSubmissionDialog skill=\{skill\}/)
  for (const label of ['Display name', 'Description', 'Source (optional)', 'Use cases (separate with commas, up to 8)']) assert.ok(source.includes(label))
  assert.match(source, /readOnly=\{fieldsLocked\}/)
  assert.match(source, /clientOperationId: operationId/)
  assert.match(source, /The last submission was not confirmed/)
  assert.match(source, /Edit and resubmit/)
  assert.match(dialog, /className="ss-textarea" rows=\{4\} maxLength=\{300\}/)
  assert.doesNotMatch(source + dialog, /className="marketplace-disclosure"|ss-privacy-banner/)
})

test('catalog settings always offer the store and keep signed-out local mode free of login actions', () => {
  const source = readFileSync(new URL('../src/components/CatalogLogin.tsx', import.meta.url), 'utf8')
  assert.match(source, /setView\('marketplace'\)\}>Open store/)
  assert.match(source, /\(mode === 'signedIn' \|\| mode === 'signedOut'\) && <button/)
  assert.match(source, /<span>Signed in: \{session.user.displayName\}<\/span>/)
  assert.ok(source.indexOf('Signed in:') < source.indexOf('className="settings-row-actions"'))
  assert.match(source, /Publishing requires a self-hosted or official server/)
  assert.match(source, /<p className="auth-dialog-alert" role="alert">\{error\}<\/p>/)
  assert.match(source, /Waiting for browser sign-in…/)
})

test('account reuse is a checkbox after the explanation and before connection fields', () => {
  const source = readFileSync(new URL('../src/components/ConnectServerDialog.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /type="radio"/)
  assert.match(source, /className="connection-check"><input type="checkbox" checked=\{otherAccount\} disabled=\{busy\} onChange=\{e => setOtherAccount\(e.target.checked\)\}/)
  assert.match(source, /className="connection-check"><input type="checkbox" checked=\{retainCatalog\}/)
  assert.match(source, /startYitanPortalAuth\('login', null, candidate, otherAccount\)/)
  const body = source.slice(source.indexOf('className="connection-dialog-body"'))
  assert.ok(body.indexOf('className="modal-copy"') < body.indexOf("choice === 'reuse'"))
  assert.ok(body.indexOf('Your current space is preserved') < body.indexOf("choice === 'retain'"))
  assert.ok(body.indexOf("choice === 'retain'") < body.indexOf('htmlFor="connect-server-address"'))
})
test('publishing preserves official block and permits only selfhost independent publishing', () => {
  assert.equal(catalogPublishMode('official'), 'official')
  assert.equal(catalogPublishMode('selfhost'), 'selfhost')
  assert.equal(catalogPublishMode('local'), 'local')
  for (const status of ['submitted', 'under_review']) assert.equal(catalogPending(status), true)
  for (const status of [undefined, 'approved', 'rejected', 'withdrawn']) assert.equal(catalogPending(status), false)
  const source = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
  assert.match(source, /<MarketplaceShareBlock/)
  assert.match(source, /publishMode === 'selfhost'[\s\S]*?<CatalogPublish/)
})
test('space carry-over choices exclude migration and never copy credentials', () => {
  assert.equal(catalogSwitchChoice('selfhost', 'official', true, false), 'reuse')
  assert.equal(catalogSwitchChoice('local', 'official', false, false), null)
  assert.equal(catalogSwitchChoice('official', 'selfhost', false, false), 'retain')
  assert.equal(catalogSwitchChoice('official', 'local', true, false), 'retain')
  assert.equal(catalogSwitchChoice('official', 'selfhost', true, true), null)
  assert.equal(catalogSwitchChoice('selfhost', 'selfhost', true, false), null)
})
