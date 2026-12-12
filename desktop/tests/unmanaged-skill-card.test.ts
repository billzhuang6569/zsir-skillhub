import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'
import type { ReactElement } from 'react'
import { findLocalSkillByManagedId } from '../src/lib/skills.ts'
import { skillListText, truncateSkillName } from '../src/lib/skill-title.ts'

type Element = ReactElement<Record<string, unknown>>

test('long name measures overflow on hover and keeps full accessible title', () => {
  const properties = new Map<string, string>()
  const node = { clientWidth: 100, dataset: { overflow: '' }, style: { setProperty: (key: string, value: string) => properties.set(key, value) }, querySelector: () => ({ scrollWidth: 240 }) }
  const { default: Name } = loadComponent('SkillListName', {
    react: { useRef: () => ({ current: node }) },
    '../lib/skill-title.js': { truncateSkillName }, './SkillListName.css': {},
  })
  const name = 'a'.repeat(30)
  const tree = Name({ name }) as Element
  assert.equal(tree.props.title, name)
  assert.equal(tree.props['aria-label'], name)
  ;(tree.props.onMouseEnter as () => void)()
  assert.equal(node.dataset.overflow, 'true')
  assert.equal(properties.get('--name-travel'), '-140px')
  node.clientWidth = 300
  ;(tree.props.onMouseEnter as () => void)()
  assert.equal(node.dataset.overflow, 'false')
})
const require = createRequire(import.meta.url)
function loadComponent(name: string, mocks: Record<string, unknown>): Record<string, Function> {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } }).outputText
  const exports = {}
  new Function('require', 'exports', output)((id: string) => id in mocks ? mocks[id] : require(id), exports)
  return exports
}

test('compact unmanaged rows show the source Agent, raw name, full path and import action', () => {
  const Agent = (): null => null
  const { default: Card } = loadComponent('UnmanagedSkillCard', {
    react: { useRef: () => ({ current: null }), useLayoutEffect: () => undefined },
    './AgentBrandIcon.js': { default: Agent }, './Taxonomy.css': {},
  })
  const skill = { id: 'agent-entry', managedSkillId: 'managed-id', name: 'same-name', displayName: 'AI 标题', version: '1.0.0', localPath: '/test/group/skill', sources: [{ agentKey: 'claude', agentName: 'Claude Code' }] }
  let imported = 0, stopped = 0
  const tree = Card({ skill, alreadyManaged: false, previewed: true, onImport: () => imported++ }) as Element
  const children = tree.props.children as Element[]
  assert.equal(children[0].type, Agent)
  assert.deepEqual(children[0].props.agent, { key: 'claude', name: 'Claude Code' })
  assert.equal(children[0].props.size, 20)
  assert.equal(children[1].props.children, skill.name)
  assert.equal(children[2].props.title, skill.localPath)
  assert.equal((children[2].props.children as Element).props.children, skill.localPath)
  ;(children[3].props.onClick as Function)({ stopPropagation: () => stopped++ })
  assert.equal(imported, 1); assert.equal(stopped, 1)
  const managed = Card({ skill, alreadyManaged: true, previewed: false }) as Element
  assert.equal((managed.props.children as Element[])[3].props.disabled, true)
  const kept = Card({ skill: { ...skill, joinLocalId: 'kept' }, alreadyManaged: true, previewed: false }) as Element
  assert.equal((kept.props.children as Element[])[3].props.disabled, false)
})
test('shared avatar falls back on missing or failed images and retries a changed URL', () => {
  let failed: string | null = null
  const { SkillAvatarIcon } = loadComponent('SkillAvatarIcon', {
    react: { useState: () => [failed, (value: string) => { failed = value }] },
    '../lib/media.js': { useMediaUrl: (url?: string) => url },
  })
  const render = (avatarUrl?: string): Element => SkillAvatarIcon({ avatarUrl, size: 44 }) as Element
  assert.equal(render().props['data-skill-avatar'], 'placeholder')
  assert.equal(render('old').props['data-skill-avatar'], 'image')
  const image = (render('old').props.children as Element[])[0]
  ;(image.props.onError as () => void)()
  assert.equal(render('old').props['data-skill-avatar'], 'placeholder')
  assert.equal(render('new').props['data-skill-avatar'], 'image')
})
