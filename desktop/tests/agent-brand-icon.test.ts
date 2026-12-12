import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { AGENT_KEYS, agentDisplayName, emptyAgentStates, orderedAgentEntries } from '../src/lib/agents.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourcePath = resolve(desktopRoot, 'src/components/AgentBrandIcon.tsx')
// Use the real component and imports, substituting only the bundler's asset handling.
const source = readFileSync(sourcePath, 'utf8')
  .replace(/^import '\.\/AgentBrandIcon\.css'\n/m, '')
  .replace(/import (\w+) from '(\.\.\/assets\/agents\/[^']+)'/g, (_, name: string, asset: string) => {
    const path = resolve(dirname(sourcePath), asset)
    const png = readFileSync(path)
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', asset)
    assert.equal(png.readUInt32BE(16), 128, asset)
    assert.equal(png.readUInt32BE(20), 128, asset)
    assert.equal(png[25], 6, `${asset} must be RGBA`)
    return `const ${name} = ${JSON.stringify(asset)}`
  })
const outputDir = resolve(desktopRoot, 'node_modules/.cache/agent-brand-icon-test')
mkdirSync(outputDir, { recursive: true })
const outputPath = resolve(outputDir, 'AgentBrandIcon.mjs')
writeFileSync(outputPath, ts.transpileModule(source, {
  fileName: sourcePath,
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText)
const { default: AgentBrandIcon } = await import(pathToFileURL(outputPath).href) as {
  default: ComponentType<{ agent: { key: string; name: string } }>
}

const expectedLogos = {
  claude: 'claude', codex: 'chatgpt', workbuddy: 'workbuddy', 'workbuddy-ai': 'workbuddy',
  doubao: 'doubao', trae: 'trae', cursor: 'cursor', opencode: 'opencode', openclaw: 'openclaw', gemini: 'gemini',
}

for (const [key, logo] of Object.entries(expectedLogos)) {
  test(`${key} renders its official PNG instead of a letter or SVG placeholder`, () => {
    const markup = renderToStaticMarkup(createElement(AgentBrandIcon, { agent: { key, name: agentDisplayName(key) } }))
    assert.match(markup, new RegExp(`<img src="\\.\\./assets/agents/${logo}\\.png" alt="" draggable="false"`))
    assert.equal(markup.match(/<img /g)?.length, 1)
    assert.doesNotMatch(markup, /<svg|<path|<span>[^<]+<\/span>/)
  })
}

test('all ten Agent keys have names, independent empty states and stable ordering including Cursor', () => {
  assert.deepEqual([...AGENT_KEYS].sort(), Object.keys(expectedLogos).sort())
  assert.equal(agentDisplayName('cursor'), 'Cursor')
  const states = emptyAgentStates()
  assert.deepEqual(Object.keys(states), [...AGENT_KEYS])
  assert.ok(Object.values(states).every(value => value === null))
  const reversed = Object.fromEntries([...AGENT_KEYS].reverse().map(key => [key, 'off']))
  assert.deepEqual(orderedAgentEntries(reversed).map(([key]) => key), [...AGENT_KEYS])
})
