import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const page = read('pages/SkillsPage.tsx')
const list = read('components/SkillLibraryList.tsx')
const groups = read('components/SkillTagGroups.tsx')
const css = read('styles/app.css')

test('batch toolbar host is a non-scrolling page sibling before the existing list scrollport', () => {
  const tree = ts.createSourceFile('SkillsPage.tsx', page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let found = false
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && node.openingElement.getText(tree) === '<div className="v2-page">') {
      const children = node.children.filter(child => ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child))
      const host = children.findIndex(child => child.getText(tree).includes('className="skills-batch-slot"'))
      const scroll = children.findIndex(child => child.getText(tree).startsWith('<MotionPanel className="list-scroll"'))
      assert.ok(host >= 0 && scroll === host + 1, 'host must be outside, immediately above the scrolling panel')
      assert.match(children[host].getText(tree), /ref=\{setBatchBarTarget\}/)
      found = true
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  assert.ok(found)
  assert.match(css, /\.skills-batch-slot\s*\{\s*flex: none; min-width: 0;\s*\}/)
  assert.match(css, /\.skills-batch-slot:empty\s*\{\s*display: none;\s*\}/)
  assert.match(css, /\.skills-batch-slot > \.batch-bar\s*\{\s*margin-bottom: 0;\s*\}/)
})

test('personal lists and folder groups portal their selection toolbar to the same pinned host', () => {
  assert.match(list, /context === 'personal' && selection.ids.length >= 2 && batchBarTarget && createPortal\(<MotionSurface><div className="batch-bar"/)
  assert.match(list, /<\/div><\/MotionSurface>, batchBarTarget\)/)
  assert.match(page, /<SkillLibraryList skills=\{filtered\} batchBarTarget=\{batchBarTarget\}/)
  assert.match(page, /<SkillTagGroups[^>]*batchBarTarget=\{batchBarTarget\}/)
  assert.match(groups, /<SkillLibraryList skills=\{list\} batchBarTarget=\{batchBarTarget\}/)
  // Team Shared uses context="team": no personal batch bar to pin.
  assert.match(read('pages/TeamSharedPage.tsx'), /<SkillLibraryList\s+context="team"/)
})

test('floating toolbar menus remain body portals above the unchanged overlay scale', () => {
  assert.match(read('components/AnchoredPopover.tsx'), /return createPortal\([\s\S]*document.body\)/)
  assert.match(read('components/SkillTagPopover.tsx'), /createPortal\([\s\S]*document.body\)/)
  assert.match(read('components/Tooltip.tsx'), /<AnchoredPopover anchor=\{anchor\}/)
  const tokens = read('styles/global.css')
  for (const [layer, value] of [['popover', 120], ['peek', 121], ['menu', 130], ['toast', 200]]) {
    assert.match(tokens, new RegExp(`--z-${layer}:\\s*${value}`))
  }
})
