import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')
const rule = (css: string, selector: string): string => {
  const start = css.indexOf(`${selector} {`)
  assert.ok(start >= 0, `${selector} rule exists`)
  return css.slice(start, css.indexOf('}', start) + 1)
}

test('all PageHeading pages share one clean single-row v2 PageHeading without legacy boxed subtitles', () => {
  const heading = source('src/components/PageHeading.tsx')
  assert.match(heading, /<div className="page-heading">\s*<h1>\{title\}<\/h1>\s*\{subtitle && <span className="page-subtitle">\{subtitle\}<\/span>\}\s*<\/div>\s*\{actions\}/)
  const pages: Record<string, RegExp> = {
    SkillsPage: /<PageHeading\s+title="My Skills"/,
    TeamSharedPage: /<PageHeading\s+title="Team Shared"/,
    MarketplacePage: /<PageHeading\s+title="Store"[\s\S]*?actions=\{/,
    KeysPage: /<PageHeading\s+title="Keys"/,
    SettingsPage: /<PageHeading title="Settings" \/>/,
    NotificationsPage: /<PageHeading title="Notifications"/,
  }
  for (const [page, pattern] of Object.entries(pages)) {
    const text = source(`src/pages/${page}.tsx`)
    assert.match(text, pattern, page)
    assert.doesNotMatch(text, /className="subtitle"|-heading"><h1>/, page)
  }
  const css = ['src/styles/app.css', 'src/pages/KeysPage.css', 'src/pages/MarketplacePage.css', 'src/pages/TeamSharedPage.css'].map(source).join('\n')
  assert.doesNotMatch(css, /\.(skills|teams|keys|marketplace|team-shared)-heading\b|\.page-title-row \.subtitle|\.page-title-row h1/)
})

test('PageHeading uses clean Pearl & Obsidian v2 typography directly on --color-shell', () => {
  const app = source('src/styles/app.css')
  const head = rule(app, '.page-head')
  assert.match(head, /background: transparent;/)
  assert.match(head, /border-bottom: 0;/)
  const h1 = rule(app, '.page-heading h1')
  assert.match(h1, /font-size: 21px;/)
  assert.match(h1, /font-weight: 700;/)
  assert.match(h1, /line-height: 26px;/, 'wrapped headings must have whole-pixel height for exact scroll anchoring')
})

test('My Teams Joined empty state offers a Join Team button that opens the join dialog', () => {
  const teams = source('src/pages/TeamsPage.tsx')
  assert.match(teams, /onClick=\{\(\) => openDialog\('join'\)\}>[\s\S]*?Join Team/)
  assert.doesNotMatch(teams, /className="link-button"[^>]*>Join/)
})

test('every APP page title uses one PageHeading h1 (or rail h1 on Teams split view)', () => {
  const pages = ['SkillsPage', 'TeamSharedPage', 'MarketplacePage', 'KeysPage', 'SettingsPage', 'NotificationsPage']
  for (const page of pages) {
    const text = source(`src/pages/${page}.tsx`)
    const count = text.match(/<PageHeading\b/g)?.length ?? 0
    assert.ok(count >= 1, `${page} shares PageHeading`)
    assert.doesNotMatch(text, /<h1\b/, `${page} renders no h1 of its own`)
  }
  assert.match(source('src/pages/KeyVaultPage.tsx'), /return <KeysPage/)
  const css = ['src/styles/app.css', ...['KeysPage', 'MarketplacePage', 'TeamSharedPage', 'SettingsPage'].map((page) => `src/pages/${page}.css`)].map(source).join('\n')
  assert.equal(css.match(/\.page-heading h1\b/g)?.length, 1, 'only the shared .page-heading h1 rule sets the title font')
})

test('My Skills refresh button keeps its size: busy is an icon spin + aria-busy, stays clickable', () => {
  const page = source('src/pages/SkillsPage.tsx')
  assert.match(page, /className=\{`ico-btn header-refresh\$\{skillsRefreshing \? ' refreshing' : ''\}`\}/)
  assert.match(page, /onClick=\{\(\) => void loadSkills\(\)\}/)
  assert.match(page, /aria-busy=\{skillsRefreshing\}/)
  assert.doesNotMatch(page, /disabled=\{skillsRefreshing\}/)
  assert.match(page, /<Icon name="refresh-cw" size=\{14\} \/>/)
  assert.doesNotMatch(page, /skills-cloud-loading|同步云端资料|刷新真实数据/)
  const app = source('src/styles/app.css')
  assert.doesNotMatch(app, /\.skills-cloud-loading/)
  assert.match(app, /\.header-refresh\.refreshing > svg \{ color: var\(--color-iris\); animation: spin \.9s linear infinite; \}/)
  assert.match(app, /@media \(prefers-reduced-motion: reduce\) \{\s*\.header-refresh\.refreshing > svg \{ animation: none; color: var\(--color-ink-secondary\); opacity: \.45; \}/)
})
