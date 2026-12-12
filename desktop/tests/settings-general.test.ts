/** Settings v2: left anchor nav, 17px grouped cards, segmented preferences, auto-allow Switch and Key backups. */
import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { SETTINGS_KEY_COPY, envBackupConfirmTitle, envBackupTitle, formatBytes, revealFolderLabel } from '../src/lib/env-backups.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')
const settings = source('src/pages/SettingsPage.tsx')

test('#585 settings navigation follows visible groups, scrolls to them and respects reduced motion', () => {
  const styles = source('src/pages/SettingsPage.css')
  for (const id of ['service', 'agents', 'keys', 'ai', 'sync', 'store', 'preferences', 'trash', 'feedback', 'help']) {
    assert.match(settings, new RegExp(`id="settings-${id}" data-settings-section`))
  }
  assert.match(settings, /<nav className="settings-nav" aria-label="Settings sections">\{settingsSections\.map/)
  assert.match(settings, /aria-current=\{activeSection === section\.id \? 'location' : undefined\}/)
  assert.match(settings, /main\.addEventListener\('scroll', updateActive, \{ passive: true \}\)/)
  assert.match(settings, /scrollIntoView\(\{ behavior: window\.matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches \? 'auto' : 'smooth'/)
  assert.match(styles, /\.settings-nav button:focus-visible\s*\{[^}]*outline:/)
  assert.match(styles, /@media \(max-width: 850px\)\s*\{[^}]*\.settings-page\s*\{\s*display: block;\s*\}[^}]*\.settings-nav\s*\{\s*display: none;\s*\}/s)
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/)
  const help = settings.slice(settings.indexOf('id="settings-help"'))
  assert.match(help, /<RuntimeCliPathNotice guidance=/)
  assert.match(help, /<b>CLI Storage<\/b>/)
  assert.doesNotMatch(settings.slice(settings.indexOf('id="settings-agents"'), settings.indexOf('id="settings-keys"')), /<RuntimeCliPathNotice|CLI Storage/)
})

test('#490 groups follow the approved order in all spaces, with admin feedback only on official', () => {
  const connected = /\{capabilities\.profile !== 'local' && <>[\s\S]*?\n      <\/>\}/
  const store = /\{capabilities\.profile !== 'official' && <>[\s\S]*?\n      <\/>\}/
  const feedback = /\{showFeedback && <>[^\n]*<\/>\}/
  assert.match(settings, connected)
  assert.match(settings, store)
  assert.match(settings, feedback)
  for (const profile of ['official', 'selfhost', 'local']) for (const admin of [false, true]) {
    const visible = settings
      .replace(connected, match => profile === 'local' ? '' : match)
      .replace(store, match => profile === 'official' ? '' : match)
      .replace(feedback, match => profile === 'official' && admin ? match : '')
    const labels = ['Service & Space', ...Array.from(visible.matchAll(/<p className="settings-label"[^>]*>([^<]+)/g), match => match[1].trim())]
    assert.deepEqual(labels, [
      'Service & Space', 'Agents', 'Local Storage', 'Keys',
      ...(profile === 'local' ? [] : ['AI & Avatars', 'Sync & Migration']),
      ...(profile === 'official' ? [] : ['Store Account']),
      'Preferences', 'Language', 'Trash', ...(profile === 'official' && admin ? ['Feedback Admin'] : []), 'About',
    ], `${profile}/${admin}`)
    assert.equal(visible.includes('<CatalogLogin />'), profile !== 'official')
    assert.equal(visible.includes('<MigrationSettings />'), profile !== 'local')
    assert.equal(visible.includes('<OrganizerSyncStatus />'), profile !== 'local')
  }
  const service = source('src/components/ServiceSettings.tsx')
  assert.match(service, /settings-label">Service & Space /)
  assert.match(service, /showCurrent && caps.profile !== 'local' && <AccountSettings/)
  assert.match(service, /showCurrent && caps.profile === 'selfhost' && admin/)
  for (const component of ['MigrationActivity', 'CatalogLogin', 'InstanceAiSettings', 'AvatarSettings']) {
    assert.doesNotMatch(source(`src/components/${component}.tsx`), /className="settings-label"|className="settings-group/)
  }
})

test('#490 avatar gallery shares its title row, wraps square thumbnails, and keeps preview sizing', () => {
  const avatar = source('src/components/AvatarSettings.tsx')
  assert.match(avatar, /settings-row settings-row-stack avatar-settings">\s*<div className="settings-row-info"><b>Avatar style/)
  const css = source('src/components/InstanceSettings.css')
  assert.match(css, /\.avatar-style-grid \{ display: flex; flex-wrap: wrap;/)
  assert.match(css, /\.avatar-style-card \{ width: 112px;/)
  assert.match(css, /aspect-ratio: 1 \/ 1/)
  assert.match(css, /\.avatar-style-preview \.avatar-style-image \{[^}]*width: auto/)
})

test('#490 tour has four stations and uses the station count in its eyebrow', () => {
  const tour = source('src/components/FeatureTour.tsx')
  assert.deepEqual(Array.from(tour.matchAll(/\{ id: '([^']+)'/g), match => match[1]), ['skills', 'install', 'marketplace', 'keys'])
  assert.match(tour, /Feature tour · \{index \+ 1\} \/ \{STOPS.length\}/)
  assert.doesNotMatch(tour, /topic="cli"|skillhub run/)
})

test('Settings keeps the page header clean and uses the shared segmented control with icons', () => {
  assert.match(settings, /<PageHeading title="Settings" \/>/)
  assert.match(settings, /aria-label="Primary skill title" options=\{TITLE_OPTIONS\}/)
  assert.match(settings, /aria-label="Appearance" options=\{THEME_OPTIONS\}/)
  assert.equal(settings.match(/<SegmentedControl mode="radiogroup" size="sm"/g)?.length, 3)
})

test('owner-only automatic consent remains a role="switch" bound to the vault setting', () => {
  assert.equal(SETTINGS_KEY_COPY.autoAllowTitle, 'Automatically allow my keys')
  assert.match(SETTINGS_KEY_COPY.autoAllowDescription, /Shared keys still require permission/)
  assert.doesNotMatch(settings, /!unifiedVault\.context\.enabled && <div className="settings-row settings-switch-row"/)
  assert.match(settings, /<b id="settings-auto-allow-title">Auto-allow personal keys<\/b>/)
  assert.match(settings, /<Switch checked=\{autoAllow\}[^\n]*aria-labelledby="settings-auto-allow-title"/)
  assert.match(settings, /await getKeyVaultSettings\(accountUserId\)/)
  assert.match(settings, /await setKeyAutoAllow\(enabled, null, accountUserId\)/)
  assert.match(source('src/components/Switch.tsx'), /role="switch"/)
})

test('key backups row: count and size, reveal and delete with confirm, empty text when none', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(12 * 1024), '12 KB')
  assert.equal(formatBytes(3.25 * 1024 * 1024), '3.3 MB')
  assert.equal(envBackupTitle({ count: 3, bytes: 12 * 1024 }), 'Key backup files · 3 · 12 KB')
  assert.equal(envBackupTitle({ count: 0, bytes: 0 }), 'Key backup files')
  assert.equal(envBackupTitle(null), 'Key backup files')
  assert.equal(envBackupConfirmTitle(3), 'Delete 3 key backup files?')
  assert.equal(revealFolderLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), 'Show in Finder')

  assert.match(settings, /envBackups && envBackups\.count > 0\n\s+\? <div className="settings-row-actions">/)
  assert.match(settings, /onClick=\{\(\) => void revealBackups\(\)\}><Icon name="folder" size=\{12\} \/>Reveal/)
  assert.match(settings, /className="btn btn-danger-soft btn-sm" onClick=\{\(\) => setConfirmBackupDelete\(true\)\}/)
  assert.match(settings, /<ConfirmModal eyebrow="Key Backups" title=\{envBackupConfirmTitle\(envBackups\.count\)\}[^>]*destructive/)
  assert.match(settings, /const \{ removed \} = await deleteEnvBackups\(\)[^]*await loadEnvBackups\(\)/)
  assert.match(settings, /useEffect\(\(\) => \{ void loadEnvBackups\(\) \}, \[loadEnvBackups\]\)/)

  const tauri = source('src/lib/tauri.ts')
  for (const command of ['list_env_backups', 'reveal_env_backups', 'delete_env_backups']) {
    assert.match(tauri, new RegExp(`invoke(<[^>]+>)?\\('${command}'\\)`), command)
    assert.match(source('src-tauri/src/lib.rs'), new RegExp(`commands::${command},`), command)
  }
})

test('the other Settings sections stay; team keys live on the Keys page (#294)', () => {
  for (const label of ['Trash', 'About', 'Preferences']) assert.match(settings, new RegExp(`<p className="settings-label"[^>]*>${label}</p>`))
  assert.match(settings, /<ServiceSettings onOpenInstance=/)
  assert.doesNotMatch(settings, /TeamKeyList/)
})

test('every runtime notice starts with an Icon in the first grid column', () => {
  const notices = [...settings.matchAll(/<div className=(?:"agent-runtime-notice(?: [^"]*)?"|\{`agent-runtime-notice[^`]*`\})>([^]*?)<\/div>/g)]
  assert.ok(notices.length > 0)
  for (const notice of notices) assert.match(notice[1], /^\s*<Icon\b/)
  assert.match(settings, /runtimeCliUnmanaged \? <div className="agent-runtime-notice"><Icon name="info" size=\{14\} \/>/)
  assert.match(source('src/pages/SettingsPage.css'), /\.agent-runtime-notice > svg \{ color: var\(--color-ink-muted\); \}/)
})

test('R13 Agents unify detection and default policy with undetected rows collapsed', () => {
  assert.match(settings, /className="settings-group agents-unified-card"/)
  assert.match(settings, /const detected = agents.filter\(agent => agent.detected\)/)
  assert.match(settings, /const missing = agents.filter\(agent => !agent.detected\)/)
  assert.match(settings, /<Switch checked=\{checked\} disabled=\{!policy \|\| saving \|\| !agent.detected \|\| !agentAcceptsSkillWrites\(agent\)\}/)
  assert.match(settings, /await setDevicePolicy\(/)
  assert.match(settings, /<Collapse collapsed=\{!showMissing\}/)
  assert.doesNotMatch(settings, /<DefaultAgents|onToggleCard=/)
})

test('R13 unconfirmed roots remain detected while default enablement is disabled', () => {
  assert.match(settings, /!agentAcceptsSkillWrites\(agent\)/)
  assert.match(settings, /<AgentDetailTip agent=\{agent\} \/>/)
  assert.match(settings, /agent.skillsStatus === 'unconfirmed' \? UNCONFIRMED_SKILL_ROOT_HINT/)
})
