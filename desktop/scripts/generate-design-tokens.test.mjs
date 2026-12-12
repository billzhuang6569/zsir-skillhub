import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_OUTPUT,
  colorValue,
  contrastRatio,
  readTokens,
  renderCss,
} from './generate-design-tokens.mjs'

const script = fileURLToPath(new URL('./generate-design-tokens.mjs', import.meta.url))
const tokens = readTokens()

function runScript(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
}

function withTempDir(callback) {
  const dir = mkdtempSync(join(tmpdir(), 'skillhub-tokens-'))
  try {
    return callback(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

for (const theme of ['light', 'dark']) {
  test(`${theme}: ink and ink-secondary on shell/surface/surface-sunken reach WCAG AA 4.5:1`, () => {
    const pairs = [
      ['ink', 'surface'],
      ['ink', 'shell'],
      ['ink', 'surface-sunken'],
      ['ink-secondary', 'shell'],
      ['ink-secondary', 'surface'],
      ['on-obsidian', 'obsidian'],
    ]
    for (const [foreground, background] of pairs) {
      const ratio = contrastRatio(colorValue(tokens, foreground, theme), colorValue(tokens, background, theme))
      assert.ok(ratio >= 4.5, `${foreground} on ${background} (${theme}) is ${ratio.toFixed(2)}:1`)
    }
  })
}

test('contrast helper matches the WCAG reference values', () => {
  assert.equal(contrastRatio('#000000', '#ffffff').toFixed(2), '21.00')
  assert.equal(contrastRatio('#ffffff', '#ffffff').toFixed(2), '1.00')
})

test('harmonized aura stops and on-pastel keep one value in both themes', () => {
  for (const name of ['aura-lilac', 'aura-quartz', 'aura-mint', 'on-pastel']) {
    assert.equal(colorValue(tokens, name, 'light'), colorValue(tokens, name, 'dark'), name)
  }
})

// Retired pre-v1 aliases AND retired v1 blue tokens must never be re-emitted.
const REMOVED_LEGACY_NAMES = [
  'bg', 'bg2', 'surface', 'surface2', 'surface3', 'ink', 'ink2', 'ink3', 'line', 'line2',
  'accent', 'accent-ink', 'accent-soft', 'accent-line', 'violet', 'violet-soft', 'ok', 'ok-soft', 'warn', 'warn-soft',
  'warn-line', 'danger', 'danger-soft', 'danger-line', 'sh1', 'sh2', 'sh3', 'r1', 'r2', 'r3', 'font', 'mono',
  'color-bg', 'color-brand', 'color-brand-strong', 'color-brand-tint', 'color-muted', 'motion-base', 'ease-standard',
]

test('generated CSS covers canonical Pearl & Obsidian v2 names, motion tokens and both dark selectors', () => {
  const css = renderCss(tokens)
  for (const name of [
    'color-shell', 'color-surface', 'color-surface-sunken', 'color-surface-frosted',
    'color-ink', 'color-ink-secondary', 'color-ink-muted',
    'color-obsidian', 'color-obsidian-hover', 'color-on-obsidian',
    'color-iris', 'color-iris-tint', 'color-iris-line',
    'color-line-whisper', 'color-line', 'color-line-strong', 'color-hover',
    'aura-lilac', 'aura-quartz', 'aura-mint', 'aura-gradient',
    'color-success', 'color-success-tint', 'color-warning', 'color-warning-tint', 'color-warning-line',
    'color-danger', 'color-danger-tint', 'color-danger-line',
    'radius-window', 'radius-panel', 'radius-card', 'radius-control', 'radius-pill',
    'space-1', 'space-7', 'shadow-window', 'shadow-panel', 'shadow-card', 'shadow-obsidian',
    'font-sans', 'font-mono',
    'ease-out', 'ease-drawer', 'dur-fast', 'dur-glider', 'dur-ui', 'dur-drawer',
    'scale-press', 'scale-enter', 'aura-cycle',
  ]) assert.match(css, new RegExp(`^  --${name}: `, 'm'), name)
  assert.match(css, /^  --dur-ui: 190ms;$/m)
  assert.match(css, /^  --dur-drawer: 220ms;$/m)
  assert.match(css, /^  --ease-out: cubic-bezier\(0\.23, 1, 0\.32, 1\);$/m)
  assert.match(css, /^  --ease-drawer: cubic-bezier\(0\.32, 0\.72, 0, 1\);$/m)
  for (const legacy of REMOVED_LEGACY_NAMES) {
    assert.doesNotMatch(css, new RegExp(`--${legacy}:`), legacy)
  }
  assert.doesNotMatch(css, /Legacy names|var\(--/)
  assert.equal(tokens.legacy, undefined)
  assert.match(css, /@media \(prefers-color-scheme: dark\) \{\n {2}:root:not\(\[data-theme="light"\]\) \{\n {4}color-scheme: dark;/)
  assert.match(css, /^:root\[data-theme="dark"\] \{\n {2}color-scheme: dark;/m)
  assert.doesNotMatch(css, /Manrope|#3574f0|#1859e6|--tsh-/i)
  assert.doesNotMatch(css, /[ \t]+$/m)
})

test('generation is idempotent and the committed CSS is current', () => {
  assert.equal(renderCss(tokens), renderCss(readTokens()))
  assert.equal(readFileSync(DEFAULT_OUTPUT, 'utf8'), renderCss(tokens))
  const result = runScript(['--check'])
  assert.equal(result.status, 0, result.stderr)
})

test('--check fails when tokens.json drifts from the CSS, and writing fixes it', () => {
  withTempDir((dir) => {
    const input = join(dir, 'tokens.json')
    const output = join(dir, 'tokens.css')
    writeFileSync(input, JSON.stringify(tokens))
    assert.equal(runScript(['--input', input, '--output', output]).status, 0)
    assert.equal(runScript(['--check', '--input', input, '--output', output]).status, 0)
    const first = readFileSync(output, 'utf8')
    assert.equal(runScript(['--input', input, '--output', output]).status, 0)
    assert.equal(readFileSync(output, 'utf8'), first)

    const drifted = structuredClone(tokens)
    drifted.color.tokens.find((token) => token.name === 'iris').value.light = '#000000'
    writeFileSync(input, JSON.stringify(drifted))
    const check = runScript(['--check', '--input', input, '--output', output])
    assert.equal(check.status, 1)
    assert.match(check.stderr, /out of date/)
  })
})

test('a legacy section is rejected so deleted aliases cannot come back', () => {
  const broken = structuredClone(tokens)
  broken.legacy = { aliases: { accent: 'color-iris' } }
  assert.throws(() => renderCss(broken), /legacy section was removed/)
})
