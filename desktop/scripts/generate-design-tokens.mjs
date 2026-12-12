#!/usr/bin/env node
// Generates desktop/src/styles/design-tokens.css from desktop/design-tokens.json (Design System v2 · Pearl & Obsidian).
//   node scripts/generate-design-tokens.mjs           write the CSS
//   node scripts/generate-design-tokens.mjs --check   exit 1 when the committed CSS is stale
// Optional --input <json> / --output <css> override the default paths (used by the tests).

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_INPUT = resolve(DESKTOP_ROOT, 'design-tokens.json')
export const DEFAULT_OUTPUT = resolve(DESKTOP_ROOT, 'src/styles/design-tokens.css')

const THEMES = ['light', 'dark']
const DARK_SYSTEM_SELECTOR = ':root:not([data-theme="light"])'
const DARK_FORCED_SELECTOR = ':root[data-theme="dark"]'

function fail(message) {
  throw new Error(`design-tokens.json: ${message}`)
}

/** A token value is either one string for both themes or `{ light, dark }`. */
function themedValue(value, where, name) {
  if (typeof value === 'string') return { light: value, dark: value, themed: false }
  if (value && typeof value === 'object' && typeof value.light === 'string' && typeof value.dark === 'string') {
    return { light: value.light, dark: value.dark, themed: value.light !== value.dark }
  }
  return fail(`${where} "${name}" needs a string value or { light, dark }`)
}

function assertName(name, where) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) fail(`${where} has an invalid name: ${String(name)}`)
}

function tokenList(section, where) {
  const tokens = section?.tokens
  if (!Array.isArray(tokens)) fail(`${where}.tokens must be an array`)
  for (const token of tokens) assertName(token?.name, where)
  return tokens
}

/** Flattens the v2 tokens.json shape into ordered CSS custom properties, grouped for readable output. */
export function collectDeclarations(tokens) {
  const themes = tokens?.color?.themes?.map((theme) => theme.id)
  if (JSON.stringify(themes) !== JSON.stringify(THEMES)) fail('color.themes must be [light, dark]')
  if (tokens.legacy !== undefined) fail('the legacy section was removed; use the canonical v2 token names')

  const groups = []
  const seen = new Set()
  const add = (group, name, light, dark) => {
    if (seen.has(name)) fail(`duplicate variable --${name}`)
    seen.add(name)
    group.items.push({ name, light, dark })
  }
  const group = (title) => {
    const created = { title, items: [] }
    groups.push(created)
    return created
  }

  const designColors = group('Color · Pearl & Obsidian')
  const desktopColors = group('Color · Desktop supplements')
  for (const token of tokenList(tokens.color, 'color')) {
    const value = themedValue(token.value, 'color', token.name)
    const cssName = token.name.startsWith('aura-') ? token.name : `color-${token.name}`
    add(token.scope === 'desktop' ? desktopColors : designColors, cssName, value.light, value.dark)
  }

  const type = group('Typography')
  const families = tokens.typography?.families ?? {}
  for (const family of ['sans', 'mono']) {
    if (typeof families[family] !== 'string') fail(`typography.families.${family} is required`)
    add(type, `font-${family}`, families[family], families[family])
  }
  const scale = tokens.typography?.scale
  if (!Array.isArray(scale)) fail('typography.scale must be an array')
  for (const style of scale) {
    assertName(style?.name, 'typography style')
    add(type, `font-size-${style.name}`, style.size, style.size)
    add(type, `line-height-${style.name}`, style.lineHeight, style.lineHeight)
    add(type, `font-weight-${style.name}`, String(style.weight), String(style.weight))
    if (style.tracking !== undefined) add(type, `letter-spacing-${style.name}`, style.tracking, style.tracking)
  }

  const spacing = group('Spacing')
  const spaceScale = tokens.spacing?.scale
  if (!spaceScale || typeof spaceScale !== 'object') fail('spacing.scale must be an object')
  for (const [step, value] of Object.entries(spaceScale)) {
    assertName(step, 'spacing.scale')
    const resolved = themedValue(value, 'spacing.scale', step)
    add(spacing, `space-${step}`, resolved.light, resolved.dark)
  }
  for (const supplement of tokens.spacing?.supplements ?? []) {
    assertName(supplement?.name, 'spacing.supplements')
    const resolved = themedValue(supplement.value, 'spacing.supplements', supplement.name)
    add(spacing, supplement.name, resolved.light, resolved.dark)
  }

  const radius = group('Radius')
  if (!tokens.radius || typeof tokens.radius !== 'object') fail('radius must be an object')
  for (const [name, value] of Object.entries(tokens.radius)) {
    assertName(name, 'radius')
    const resolved = themedValue(value, 'radius', name)
    add(radius, `radius-${name}`, resolved.light, resolved.dark)
  }

  const shadow = group('Shadow')
  if (!tokens.shadow || typeof tokens.shadow !== 'object') fail('shadow must be an object')
  for (const [name, value] of Object.entries(tokens.shadow)) {
    assertName(name, 'shadow')
    const resolved = themedValue(value, 'shadow', name)
    add(shadow, `shadow-${name}`, resolved.light, resolved.dark)
  }

  const motion = group('Motion · emil-design-eng')
  for (const [name, value] of Object.entries(tokens.motion?.curves ?? {})) {
    assertName(name, 'motion.curves')
    const resolved = themedValue(value, 'motion.curves', name)
    add(motion, `ease-${name}`, resolved.light, resolved.dark)
  }
  for (const [name, value] of Object.entries(tokens.motion?.durations ?? {})) {
    assertName(name, 'motion.durations')
    const resolved = themedValue(value, 'motion.durations', name)
    const cssName = name === 'aura-cycle' ? 'aura-cycle' : `dur-${name}`
    add(motion, cssName, resolved.light, resolved.dark)
  }
  for (const [name, value] of Object.entries(tokens.motion?.transforms ?? {})) {
    assertName(name, 'motion.transforms')
    const resolved = themedValue(String(value), 'motion.transforms', name)
    add(motion, name, resolved.light, resolved.dark)
  }

  return groups
}

function block(selector, lines, indent = '') {
  return `${indent}${selector} {\n${lines.map((line) => (line ? `${indent}  ${line}` : '')).join('\n')}\n${indent}}`
}

export function renderCss(tokens) {
  const groups = collectDeclarations(tokens)
  const lightLines = ['color-scheme: light;']
  const darkLines = ['color-scheme: dark;']
  for (const { title, items } of groups) {
    if (items.length === 0) continue
    lightLines.push('', `/* ${title} */`)
    const darkItems = items.filter((item) => item.dark !== item.light)
    if (darkItems.length > 0) darkLines.push('', `/* ${title} */`)
    for (const item of items) lightLines.push(`--${item.name}: ${item.light};`)
    for (const item of darkItems) darkLines.push(`--${item.name}: ${item.dark};`)
  }
  return [
    '/* ============================================================',
    '   SkillHub Desktop · Design System v2 Tokens (Generated, do not edit)',
    '   Source: desktop/design-tokens.json (Pearl & Obsidian v2)',
    '   Regenerate: npm run tokens   ·   Gate: npm run tokens:check',
    '   Light (Pearl) lives on :root. Dark (Obsidian Velvet) applies when OS',
    '   prefers dark without forced light, or via <html data-theme="dark">.',
    '   ============================================================ */',
    block(':root', lightLines),
    '',
    '@media (prefers-color-scheme: dark) {',
    block(DARK_SYSTEM_SELECTOR, darkLines, '  '),
    '}',
    '',
    block(DARK_FORCED_SELECTOR, darkLines),
    '',
  ].join('\n')
}

export function readTokens(path = DEFAULT_INPUT) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function relativeLuminance(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!match) throw new Error(`contrast needs a 6-digit hex colour, got ${hex}`)
  const channels = [0, 2, 4].map((offset) => parseInt(match[1].slice(offset, offset + 2), 16) / 255)
  const [r, g, b] = channels.map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG 2.x contrast ratio between two opaque hex colours. */
export function contrastRatio(foreground, background) {
  const a = relativeLuminance(foreground)
  const b = relativeLuminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/** Returns the colour of `name` in `theme` from the tokens.json shape. */
export function colorValue(tokens, name, theme) {
  const token = tokens.color.tokens.find((candidate) => candidate.name === name)
  if (!token) throw new Error(`unknown colour token ${name}`)
  return themedValue(token.value, 'color', name)[theme]
}

function optionValue(argv, flag, fallback) {
  const index = argv.indexOf(flag)
  if (index === -1) return fallback
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${flag} needs a path`)
  return resolve(value)
}

export function run(argv) {
  const input = optionValue(argv, '--input', DEFAULT_INPUT)
  const output = optionValue(argv, '--output', DEFAULT_OUTPUT)
  const css = renderCss(readTokens(input))
  if (argv.includes('--check')) {
    let current = null
    try {
      current = readFileSync(output, 'utf8')
    } catch {
      current = null
    }
    if (current !== css) {
      process.stderr.write(`${output} is out of date with ${input}; run \`npm run tokens\` in desktop/.\n`)
      return 1
    }
    process.stdout.write('design tokens are up to date\n')
    return 0
  }
  writeFileSync(output, css)
  process.stdout.write(`wrote ${output}\n`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = run(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
