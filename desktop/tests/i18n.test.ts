import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zhCN } from '../src/lib/i18n-dictionary.ts'
import { configureI18n, translate } from '../src/lib/i18n.ts'
import { LANGUAGE_PREFERENCE_KEY, parseLanguage, systemLanguage } from '../src/lib/language.ts'

test('both dictionaries have exactly the same keys and interpolation fields', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zhCN).sort())
  const fields = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    assert.ok(zhCN[key].trim(), key)
    assert.deepEqual(fields(en[key]), fields(zhCN[key]), key)
  }
})

test('default language follows Chinese OS locales and otherwise uses English', () => {
  for (const locale of ['zh', 'zh-CN', 'zh-TW', 'zh-Hans-CN', 'ZH-hk']) assert.equal(systemLanguage(locale), 'zh-CN')
  for (const locale of ['en-US', 'ja-JP', '', 'fr']) assert.equal(systemLanguage(locale), 'en')
  assert.equal(parseLanguage(null, 'zh-CN'), 'zh-CN')
  assert.equal(parseLanguage('invalid', 'en-US'), 'en')
  assert.equal(parseLanguage('en', 'zh-CN'), 'en')
  assert.equal(parseLanguage('zh-CN', 'en-US'), 'zh-CN')
})

test('counts and names interpolate safely without translating user content', () => {
  assert.equal(translate('zh-CN', '{length} shared skills', { length: 12 }), '12 个共享 Skill')
  assert.equal(translate('en', 'Created team "{name}"', { name: '设置 $& {name}' }), 'Created team "设置 $& {name}"')
  assert.equal(translate('zh-CN', 'Created team "{name}"', { name: 'Settings' }), '已创建团队“Settings”')
})

const memory = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string): string | null => memory.get(key) ?? null,
  setItem: (key: string, value: string): void => { memory.set(key, value) },
} })
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'zh-CN', userAgent: 'Mac' } })
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
      for (const extension of ['.ts', '.tsx']) {
        const candidate = new URL(specifier.replace(/\.js$/, extension), context.parentURL)
        if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (/\.(css|png|svg)$/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default "fixture-asset"' }
    if (url.endsWith('.tsx')) return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText }
    return next(url, context)
  },
})
const { useStore } = await import('../src/store/index.ts')
const { default: SettingsPage } = await import('../src/pages/SettingsPage.tsx')
const { default: AccountSettings } = await import('../src/components/AccountSettings.tsx')
const { default: Sidebar } = await import('../src/components/Sidebar.tsx')
const { MigrationProvider } = await import('../src/components/MigrationActivity.tsx')

test('the existing store initializes from OS, switches immediately, persists and restores', async () => {
  assert.equal(useStore.getState().language, 'zh-CN')
  let notifications = 0
  const stop = useStore.subscribe((state, previous) => { if (state.language !== previous.language) notifications += 1 })
  useStore.getState().setLanguage('en')
  assert.equal(useStore.getState().language, 'en')
  assert.equal(memory.get(LANGUAGE_PREFERENCE_KEY), 'en')
  useStore.getState().setLanguage('zh-CN')
  assert.equal(memory.get(LANGUAGE_PREFERENCE_KEY), 'zh-CN')
  assert.equal(notifications, 2)
  stop()
  const { useStore: freshStore } = await import('../src/store/index.ts?language-reload')
  assert.equal(freshStore.getState().language, 'zh-CN')
  configureI18n({ read: () => useStore.getState().language, subscribe: listener => useStore.subscribe(listener) })
})

test('real Settings and Sidebar render both languages while language names stay readable', () => {
  const noop = (): void => {}
  for (const language of ['en', 'zh-CN'] as const) {
    useStore.getState().setLanguage(language)
    const settings = renderToStaticMarkup(createElement(MigrationProvider, { children: createElement(SettingsPage) }))
    const sidebar = renderToStaticMarkup(createElement(Sidebar, { onFeedback: noop, onDonate: noop, onProfile: noop, onSwitchSpace: noop, onOpenCmdk: noop }))
    for (const label of language === 'en' ? ['Display Language', 'Local Storage', 'Preferences'] : ['界面语言', '本地存储', '偏好设置']) assert.ok(settings.includes(label), label)
    for (const label of language === 'en' ? ['My Skills', 'My Agents', 'Settings'] : ['我的 Skill', '我的 Agent', '设置']) assert.ok(sidebar.includes(label), label)
    assert.ok(settings.includes('English'))
    assert.ok(settings.includes('简体中文'))
    assert.ok(settings.includes('role="radiogroup" aria-label="' + (language === 'en' ? 'Display Language' : '界面语言') + '"'))
  }
})

test('account row retains literal user identity, three layout parts and translated actions', () => {
  const fixture = { currentUser: { id: 'owner', displayName: 'Settings', email: 'owner@example.com', yitanAccountLinked: true }, authStatus: 'authenticated' as const }
  const initial = useStore.getInitialState()
  const previous = { currentUser: initial.currentUser, authStatus: initial.authStatus }
  // Zustand SSR reads the hydration snapshot rather than client updates.
  Object.assign(initial, fixture)
  useStore.setState(fixture)
  useStore.getState().setLanguage('zh-CN')
  const html = renderToStaticMarkup(createElement(AccountSettings))
  assert.ok(html.includes('class="account-name">Settings</span>'))
  assert.ok(html.includes('owner@example.com'))
  assert.ok(html.includes('编辑资料'))
  assert.ok(html.includes('退出所有设备'))
  assert.ok(html.includes('class="account-actions"'))
  const css = readFileSync(new URL('../src/components/AccountSettings.css', import.meta.url), 'utf8')
  assert.match(css, /grid-template-columns: 40px minmax\(0, 1fr\) auto/)
  assert.match(css, /@container account-settings \(max-width: 620px\)/)
  assert.match(css, /grid-column: 2 \/ -1/)
  Object.assign(initial, previous)
})

test('pages and components do not hardcode visible copy when a dictionary key exists', () => {
  const root = new URL('../src/', import.meta.url)
  const files = ['App.tsx', ...['pages', 'components'].flatMap(folder => readdirSync(new URL(folder + '/', root), { recursive: true }).filter((file): file is string => typeof file === 'string' && file.endsWith('.tsx')).map(file => `${folder}/${file}`))]
  const offenders: string[] = []
  const labels = new Set(['title', 'label', 'placeholder', 'aria-label', 'alt', 'confirmLabel', 'cancelLabel', 'eyebrow'])
  for (const file of files) {
    const source = readFileSync(new URL(file, root), 'utf8')
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(sf) === 't') return
      const jsxText = ts.isJsxText(node)
      const attribute = ts.isStringLiteral(node) && ts.isJsxAttribute(node.parent) && labels.has(node.parent.name.getText(sf))
      if (jsxText || attribute) {
        const text = (node as ts.StringLiteral).text.trim().replace(/\s+/g, ' ').replace(/&amp;/g, '&')
        if (Object.hasOwn(en, text) && !['English', 'SkillHub', 'Skill', 'AI', 'SHA-256', 'G', 'v'].includes(text)) offenders.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${text}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  assert.deepEqual(offenders, [])
})

test.after(() => {
  hooks.deregister()
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
})
