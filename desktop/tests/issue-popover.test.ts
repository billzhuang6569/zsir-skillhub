import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { createElement, isValidElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { en, zhCN } from '../src/lib/i18n-dictionary.ts'

const source = readFileSync(new URL('../src/components/IssuePopover.tsx', import.meta.url), 'utf8')
const require = createRequire(import.meta.url)
type Element = ReactElement<Record<string, unknown>>
function nodes(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!isValidElement(node)) return []
  const element = node as Element
  return [element, ...nodes(element.props.children)]
}

function harness(language: 'en' | 'zh-CN' = 'en') {
  const calls: unknown[][] = []
  const states: unknown[] = []
  let cursor = 0
  const dictionary = language === 'en' ? en : zhCN
  const stub = (props: { name?: string; agent?: { name: string } }): ReactElement => createElement('i', null, props.agent?.name ?? props.name)
  const state = { openSkillSheet: (...args: unknown[]): void => { calls.push(args) }, replaceSkill: (...args: unknown[]): void => { calls.push(['replace', ...args]) } }
  const imports: Record<string, unknown> = {
    './MotionPresence.js': { default: 'motion-presence' },
    react: { useEffect: () => {}, useRef: () => ({ current: null }), useState: (initial: unknown) => { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], (value: unknown) => { states[index] = typeof value === 'function' ? value(states[index]) : value }] } },
    'react/jsx-runtime': require('react/jsx-runtime'),
    '../lib/i18n.js': { useI18n: () => {}, t: (key: keyof typeof en) => { assert.ok(key in dictionary, key); return dictionary[key] } },
    '../store/index.js': { useStore: { getState: () => state } },
    '../lib/agents.js': { agentDisplayName: (key: string) => key, orderedAgentEntries: (agents: object) => Object.entries(agents) },
    '../lib/skill-library.js': { issueTooltipParts: (issue: { title?: string }) => ({ body: issue.title?.split('\n').slice(1).join('\n') || null }) },
    '../lib/tauri.js': { openSkillDir: async (...args: unknown[]) => { calls.push(['folder', ...args]) }, getLocalSkill: async () => ({ id: 'local' }) },
    '../lib/session-scope.js': { getSessionLocalSkill: async () => ({ id: 'local' }) },
    '../lib/user-message.js': { userMessage: String },
    './AnchoredPopover.js': { default: stub }, './AgentBrandIcon.js': { default: stub }, './Icon.js': { Icon: stub },
    './ProjectionRebuildModal.js': { default: stub }, './Toast.js': { toast: (...args: unknown[]) => calls.push(['toast', ...args]) }, './IssuePopover.css': {},
  }
  const exports: Record<string, Function> = {}
  const output = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText
  vm.runInNewContext(output, { exports, require: (id: string) => { assert.ok(id in imports, id); return { __esModule: true, ...imports[id] as object } } })
  const skill = { id: 'skill', marketplaceLocalId: 'local', name: 'my-skill', localPath: '/skills/my-skill', agents: { claude: 'broken', codex: 'on' }, envDeps: [{ key: 'API_TOKEN', required: true }] }
  const render = (issue: object, override = {}): unknown => { cursor = 0; return exports.default({ skill: { ...skill, ...override }, issue, className: 'trigger' }) }
  return { calls, skill, render, exports }
}

const cases = [
  ['keys', 'environment', 'env'], ['key-check', 'environment', 'env'], ['version', 'versions'], ['modified', 'versions'], ['relink', 'profile', 'sync'], ['projection', 'repair'], ['details', 'folder'], ['run', 'profile'],
] as const

for (const [kind, tab, focus] of cases) {
  test(`${kind}: renders all board sections in both languages and primary action reaches its real handler`, () => {
    for (const language of ['en', 'zh-CN'] as const) {
      const h = harness(language)
      const issue = { kind, label: `Issue ${kind}`, tone: kind === 'projection' ? 'danger' : 'warning', icon: 'warn', target: kind === 'keys' || kind === 'key-check' ? 'env' : undefined, title: 'Version\nVersion conflict' }
      const first = nodes(h.render(issue)).find(node => node.props.className === 'trigger')!
      ;(first.props.onClick as Function)({ stopPropagation() {} })
      const overlay = nodes(h.render(issue)).find(node => String(node.props.className).startsWith('issue-popover'))!
      assert.ok(overlay, 'click must open the portal')
      const content = nodes(overlay.props.children).find(node => node.type === h.exports.IssuePopoverContent)!
      const html = renderToStaticMarkup(createElement(h.exports.IssuePopoverContent as never, content.props))
      for (const section of ['head', 'body', 'meta', 'foot']) assert.ok(html.includes(`issue-pop-${section}`), section)
      assert.ok(html.includes('/skills/my-skill'))
      if (issue.target === 'env') assert.ok(html.includes('API_TOKEN'))
      if (kind === 'projection') { assert.ok(html.includes('claude')); assert.ok(!html.includes('codex')) }
      const primary = nodes(h.exports.IssuePopoverContent(content.props)).find(node => node.type === 'button' && String(node.props.className).includes('btn-obsidian'))!
      ;(primary.props.onClick as Function)()
      if (tab === 'repair') assert.ok(nodes(h.render(issue)).some(node => node.props.skillId === 'local' && typeof node.props.onRebuilt === 'function'))
      else if (tab === 'folder') assert.deepEqual(h.calls, [['folder', 'local']])
      else assert.deepEqual(h.calls, focus ? [['skill', tab, focus]] : [['skill', tab]])
    }
  })
}

test('missing local details offer installation, key run failures open Keys, and details always inspect this skill', () => {
  for (const [issue, override, expected] of [
    [{ kind: 'details', label: 'Unavailable' }, { localPath: '' }, ['skill', 'profile', 'install']],
    [{ kind: 'run', target: 'env', label: 'Run failed' }, {}, ['skill', 'environment', 'env']],
  ] as const) {
    const h = harness()
    ;(nodes(h.render(issue, override)).find(node => node.props.className === 'trigger')!.props.onClick as Function)({ stopPropagation() {} })
    const content = nodes(h.render(issue, override)).find(node => node.type === h.exports.IssuePopoverContent)!
    const buttons = nodes(h.exports.IssuePopoverContent(content.props)).filter(node => node.type === 'button')
    ;(buttons[1].props.onClick as Function)()
    assert.deepEqual(h.calls, [expected])
    ;(buttons[0].props.onClick as Function)()
    assert.deepEqual(h.calls[1], ['skill', 'profile'])
  }
})

test('popover translations exist explicitly in both dictionaries and rows/cards share one implementation', () => {
  for (const match of source.matchAll(/\bt\("([^"]+)"\)/g)) {
    assert.ok(Object.hasOwn(en, match[1]), `en: ${match[1]}`)
    assert.ok(Object.hasOwn(zhCN, match[1]), `zh-CN: ${match[1]}`)
  }
  for (const file of ['SkillLibraryList.tsx', 'SkillCard.tsx']) {
    const ui = readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8')
    assert.match(ui, /<IssuePopover skill=\{(?:skill|issueSkill)\} issue=/)
    assert.doesNotMatch(ui, /ProjectionDiagnosticsPopover|data-issue-action/)
  }
  const sheet = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
  assert.match(sheet, /focus === 'sync'.*setConfirmation\('sync'\)/)
  assert.match(sheet, /focus === 'sync'.*setSheetTab\('profile'\)/, 'consume sync focus so cancelling and clicking Relink again opens a new confirmation')
})
