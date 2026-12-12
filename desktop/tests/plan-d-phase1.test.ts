import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { projectionErrorCode } from '../src/lib/projection-errors.ts'
import { loadRememberedAccountsForSpace } from '../src/lib/remembered-accounts.ts'
import type { RememberedAccount } from '../src/lib/tauri.ts'

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    for (const extension of ['.ts', '.tsx']) {
      const url = new URL(specifier.replace(/\.js$/, extension), context.parentURL)
      if (existsSync(fileURLToPath(url))) return next(url.href, context)
    }
  }
  return next(specifier, context)
}, load(url, context, next) {
  if (url.endsWith('/FocusTrapDialog.tsx')) return { format: 'module', source: 'export default function Dialog({children,label}) { return children }', shortCircuit: true }
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  if (url.endsWith('.tsx')) return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText }
  return next(url, context)
} })
const { default: GuestImportModal } = await import('../src/components/GuestImportModal.tsx')

test('guest import selects skills and enablement, leaves keys off, and supports a keys-only guest', () => {
  const markup = renderToStaticMarkup(createElement(GuestImportModal, { candidates: { skills:[{ id:'guest-one', name:'Guest One' }], keyCount:2, handled:false }, onClose:() => {} }))
  assert.match(markup, /checked=""[^>]*\/>Guest One/)
  assert.match(markup, /<input type="checkbox" checked=""\/>Import agent enablement/)
  assert.match(markup, /<input type="checkbox"\/>Merge guest keys \(2\)/)
  assert.match(markup, /Keep in Guest Space/)
  assert.match(markup, /Import to Current Account/)
  const keysOnly = renderToStaticMarkup(createElement(GuestImportModal, { candidates: { skills:[], keyCount:1, handled:false }, onClose:() => {} }))
  assert.match(keysOnly, /Merge guest keys \(1\)/)
  assert.match(keysOnly, /Import to Current Account/)
})

test('only structured native codes choose conflict and rebuild flows', () => {
  assert.equal(projectionErrorCode({ code:'UNMANAGED_CONFLICT', message:'Existing item' }), 'UNMANAGED_CONFLICT')
  assert.equal(projectionErrorCode({ code:'PROJECTION_THREE_WAY_CONFLICT' }), 'PROJECTION_THREE_WAY_CONFLICT')
  assert.equal(projectionErrorCode('PROJECTION_BROKEN'), null)
  assert.equal(projectionErrorCode({ code:'OWNERSHIP_REQUIRED' }), null)
})

test('device sign-out never revokes Server sessions; account switch resets the whole Space', () => {
  const profile = readFileSync(new URL('../src/components/UserProfileModal.tsx', import.meta.url), 'utf8')
  assert.match(profile, /if \(allDevices\) await apiLogoutAll\(\)/)
  assert.match(profile, /const signOut = async \(allDevices = false\)/)
  assert.match(profile, /clearNativeAuthSession\(await currentSpace\(\)\)/)
  const modal = readFileSync(new URL('../src/components/SpaceSwitchModal.tsx', import.meta.url), 'utf8')
  assert.match(modal, /loadRememberedAccountsForSpace\(selectedSpaceId, listRememberedAccounts/)
  assert.match(modal, /cancelRememberedAccountSwitch\(requestRef.current\)/)
  assert.match(modal, /resetSpace\(next, false\)/)
})

test('Space account selection filters identities and discards a late previous-Space reply or cancellation', async () => {
  const account = (spaceId: string): RememberedAccount => ({ id:spaceId, spaceId, userId:'same-uuid', displayName:spaceId, email:'', lastSeenAt:0, profile:'selfhost', serverBase:null })
  let selected = 'space-a'
  let resolveA: (items: RememberedAccount[]) => void = () => {}
  const first = loadRememberedAccountsForSpace('space-a', () => new Promise(resolve => { resolveA = resolve }), () => selected === 'space-a')
  selected = 'space-b'
  assert.deepEqual(await loadRememberedAccountsForSpace('space-b', async () => [account('space-a'),account('space-b')], () => selected === 'space-b'), [account('space-b')])
  resolveA([account('space-a')])
  assert.equal(await first, null)
  assert.equal(await loadRememberedAccountsForSpace('space-b', async () => [account('space-b')], () => false), null)
})

test.after(() => hooks.deregister())
