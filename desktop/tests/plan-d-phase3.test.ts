import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFileSync } from './helpers/english-ui-source.ts'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import { createElement, isValidElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { StorageOverview } from '../src/lib/tauri.ts'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
      for (const extension of ['.ts', '.tsx']) {
        const url = new URL(specifier.replace(/\.js$/, extension), context.parentURL)
        if (existsSync(fileURLToPath(url))) return next(url.href, context)
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
    if (url.endsWith('.tsx')) return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText }
    return next(url, context)
  },
})
const { default: LocalStorage, StorageRows } = await import('../src/components/LocalStorage.tsx')
const sizes = { sources: 20, projections: 10, trash: 4, backups: 8, other: 2 }
const data: StorageOverview = { generation: 1, total: 100, verifiedCleanable: 30, quarantined: 10, sizes, accounts: [
  { id: 'active', label: 'Current account', status: 'in_use', bytes: 20, sizes, reasons: [], digest: null, verifiedAt: null },
  { id: 'synced', label: 'Saved account', status: 'cleanable', bytes: 30, sizes, reasons: [], digest: 'verified-digest', verifiedAt: 1 },
  { id: 'protected', label: 'Protected account', status: 'protected', bytes: 30, sizes, reasons: ['Local environment file', 'Local Git commits have not been pushed'], digest: null, verifiedAt: null },
  { id: 'guest', label: 'Guest Space', status: 'guest', bytes: 10, sizes, reasons: ['Local guest workspace'], digest: null, verifiedAt: null },
], quarantines: [{ id: 'quarantine-one', userId: 'saved-user', spaceId: 'official', createdAt: 1, retainUntil: 1_209_601, bytes: 10, status: 'quarantined' }] }
const noop = (): void => {}
const props = { data, expanded: null as string | null, signedIn: true, busy: false, onExpand: noop, onClear: noop, onRestore: noop, onFree: noop, onImport: noop, onSwitch: noop }

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as ReactElement<Record<string, unknown>>
  return [element, ...elements(element.props.children)]
}

test('Local Storage renders the summary, usage bar, owner grid header and policy band', () => {
  const html = renderToStaticMarkup(createElement(LocalStorage))
  assert.match(html, /class="settings-group local-storage"/)
  for (const text of ['on this device', 'Nothing to free', 'Verifying storage…', 'Requires online cloud-grant verification', '14-day quarantine']) assert.ok(html.includes(text), text)
  assert.match(html, /aria-label="Local Storage" aria-busy="true"/)
})

test('account rows separate current, verified, protected and guest actions', () => {
  const html = renderToStaticMarkup(createElement(StorageRows, props))
  for (const text of ['In use', 'Verified synced cache', 'Move to Quarantine', "Current · can&#x27;t clear", 'Protected · Unsynced / Unverified', 'Protected · Local guest workspace', 'Import…', 'Restore', 'aria-label="Permanently Free"']) assert.ok(html.includes(text), text)
  assert.equal((html.match(/title="Clear Cache"/g) ?? []).length, 1)
  assert.match(html, /id="storage-reasons-protected"[^>]*data-collapsed="true"[^>]*aria-hidden="true"/)
  const expanded = renderToStaticMarkup(createElement(StorageRows, { ...props, expanded: 'protected' }))
  assert.match(expanded, /aria-expanded="true"/)
  assert.ok(expanded.includes('Local environment file'))
  assert.ok(expanded.includes('Local Git commits have not been pushed'))
  assert.ok(expanded.includes('Sign In &amp; Sync to Unlock'))
  const guest = renderToStaticMarkup(createElement(StorageRows, { ...props, signedIn: false }))
  assert.ok(!guest.includes('Import…'))
})

const labelOf = (element: ReactElement<Record<string, unknown>>): string => {
  const aria = element.props['aria-label']
  if (typeof aria === 'string') return aria
  return [element.props.children].flat().filter(child => typeof child === 'string').join('')
}

test('row actions bind only the selected account digest or quarantine id', () => {
  const calls: unknown[] = []
  const rows = StorageRows({ ...props, onClear: (id, digest) => calls.push(['clear', id, digest]), onRestore: id => calls.push(['restore', id]), onFree: id => calls.push(['confirm-free', id]) })
  const buttons = elements(rows).filter(element => element.type === 'button')
  const click = (label: string): void => {
    const button = buttons.find(element => labelOf(element) === label)
    assert.ok(button, label)
    assert.equal(typeof button.props.onClick, 'function')
    ;(button.props.onClick as () => void)()
  }
  click('Move to Quarantine'); click('Restore'); click('Permanently Free')
  assert.deepEqual(calls, [['clear', 'synced', 'verified-digest'], ['restore', 'quarantine-one'], ['confirm-free', 'quarantine-one']])
  const busy = elements(StorageRows({ ...props, busy: true })).filter(element => element.type === 'button' && ['Restore', 'Permanently Free', 'Move to Quarantine'].includes(labelOf(element)))
  assert.ok(busy.every(button => button.props.disabled === true))
})

test('Local Storage keeps English copy, token colors, safe confirmation and stale-response guards', () => {
  const source = readFileSync(new URL('../src/components/LocalStorage.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/components/LocalStorage.css', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../src/pages/SettingsPage.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /[\u3400-\u9fff]/)
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|transition\s*:\s*all\b/i)
  assert.match(settings, /id: 'settings-storage', label: 'Local Storage'/)
  assert.match(source, /request === generation\.current/)
  assert.match(source, /if \(operation\.current\) return/)
  assert.match(source, /<ConfirmModal title="Permanently free this cache\?"/)
  assert.match(source, /operateStorageQuarantine\(freeId, true\)/)
})

test.after(() => hooks.deregister())
