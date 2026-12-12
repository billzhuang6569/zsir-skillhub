/** #262 (V5 of #256): Teams, Settings, account dialogs, the 「钥匙」 skeleton and generic dialogs on the design system. */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFileSync } from './helpers/english-ui-source.ts'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LEGACY_TOKEN_NAMES, LEGACY_TOKEN_PATTERN } from './legacy-token-names.ts'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = (path: string): string => readFileSync(resolve(desktopRoot, path), 'utf8')

const memory = new Map<string, string>()
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key: string): string | null => memory.get(key) ?? null,
    setItem: (key: string, value: string): void => { memory.set(key, String(value)) },
    removeItem: (key: string): void => { memory.delete(key) },
  },
  configurable: true,
})

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.includes('/desktop/src/') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    const candidate = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
    if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
  }
  return nextResolve(specifier, context)
} })
const theme = await import('../src/lib/theme.ts')
const keys = await import('../src/lib/keys.ts')
const { useStore } = await import('../src/store/index.ts')
hooks.deregister()

test('外观 is a three-way segmented control bound to the persisted theme preference', () => {
  const settings = source('src/pages/SettingsPage.tsx')
  assert.doesNotMatch(settings, /<select aria-label="外观"/)
  assert.match(settings, /const theme = useTheme\(\)/)
  assert.match(settings, /import \{ THEME_PREFERENCES, THEME_PREFERENCE_LABELS, type ThemePreference \} from '\.\.\/lib\/theme\.js'/)
  assert.match(settings, /<SegmentedControl mode="radiogroup" size="sm" aria-label="Appearance" options=\{THEME_OPTIONS\} value=\{theme\.preference\} onChange=\{theme\.setPreference\} \/>/)
  assert.match(settings, /THEME_PREFERENCES\.map\(\(value\) => \(\{ value, label: THEME_PREFERENCE_LABELS\[value\], icon: THEME_ICONS\[value\] \}\)\)/)
  assert.match(settings, /const THEME_ICONS = \{ system: 'monitor', light: 'sun', dark: 'moon' \} as const/)
  assert.deepEqual([...theme.THEME_PREFERENCES], ['system', 'light', 'dark'])
  assert.deepEqual(theme.THEME_PREFERENCES.map((value) => theme.THEME_PREFERENCE_LABELS[value]), ['System', 'Pearl', 'Obsidian'])

  for (const value of theme.THEME_PREFERENCES) {
    useStore.getState().setThemePreference(value)
    assert.equal(useStore.getState().themePreference, value)
    assert.equal(theme.parseThemePreference(memory.get(theme.THEME_PREFERENCE_KEY)), value)
  }

  // The page-local `.settings-segmented` is replaced by the shared SegmentedControl (#289).
  assert.doesNotMatch(source('src/pages/SettingsPage.css'), /\.settings-segmented/)
  assert.doesNotMatch(settings, /settings-segmented/)
})

test('Settings groups are surface cards with a hairline and the About version row stays free for #186', () => {
  const settingsCss = source('src/pages/SettingsPage.css')
  assert.match(settingsCss, /\.settings-content \.settings-group\s*\{[^}]*border-radius: 17px;[^}]*border: 1px solid var\(--color-line-whisper\);[^}]*background: var\(--color-surface\);/s)
  const settings = source('src/pages/SettingsPage.tsx')
  assert.match(settings, /className="about-brand-row"><BrandMark size=\{34\}/)
  assert.match(settings, /Copyright Reserved by @一探究竟的小庄Sir &amp; 北京超光子文化传媒有限公司/)
  assert.match(settingsCss, /\.settings-row-info\s*\{[^}]*flex: 1;/s)
})

test('unified key page exposes single-column vault and team views with .val-cap flex-none guardrail', () => {
  const page = source('src/pages/KeysPage.tsx')
  assert.match(page, /value: 'all', label: 'All Keys'/)
  assert.match(page, /value: 'team', label: 'By Team'/)
  assert.match(page, /uniqueKeys\(context\.keys\)/)
  assert.match(page, /keysForTeam\(all, team\.id\)/)
  assert.match(page, /Add & Share to Team/)
  assert.match(keys.KEYS_PAGE_COPY.personalSubtitle, /encrypted local cache/)
  assert.doesNotMatch(keys.KEYS_PAGE_COPY.personalSubtitle, /后续界面/)
  const css = source('src/components/UnifiedKeys.css')
  assert.match(css, /@container \(min-width: 680px\)/)
  assert.match(css, /@container \(min-width: 1040px\)/)
  // Mandatory v2 Keys Vault CSS guardrails:
  const vaultCss = source('src/components/KeysVault.css')
  assert.match(vaultCss, /\.val-cap\s*\{[^}]*flex:\s*none;/s)
  assert.match(vaultCss, /\.val-row > \.val-cap\s*\{[^}]*flex:\s*1;\s*min-width:\s*0;/s)
  assert.match(vaultCss, /\.val-cap\.selected[\s\S]*?\{[^}]*border-color:\s*var\(--color-obsidian\);[^}]*box-shadow:\s*inset 0 0 0 0\.75px var\(--color-obsidian\)/s)
  assert.match(vaultCss, /\.val-count-peek\s*\{[^}]*pointer-events:\s*none;/s)
})

test('KeyCard: the header toggles the Skill list (aria-expanded); names use the code font', () => {
  const card = source('src/components/KeyCard.tsx')
  assert.match(card, /className="key-card-head" aria-expanded=\{open\} aria-controls=\{bodyId\} onClick=\{onToggle\}/)
  assert.match(card, /<code className="key-card-name" title=\{name\}>\{name\}<\/code>/)
  const styles = source('src/components/KeyCard.css')
  assert.match(styles, /\.key-card-name \{[^}]*var\(--font-mono\)/s)
  assert.match(styles, /\.key-skill-list \{[^}]*flex-wrap: wrap;/s)
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/)
})

test('the sidebar reaches Keys without sign-in and the App routes it', () => {
  const sidebar = source('src/components/Sidebar.tsx')
  assert.match(sidebar, /\{ view: 'keys',\s+icon: 'key-round',\s+label: 'Keys' \}/)
  assert.ok(sidebar.indexOf("view: 'keys'") < sidebar.indexOf("view: 'settings'"))
  assert.match(source('src/store/index.ts'), /export type View = [^\n]*'keys'/)
  assert.match(source('src/App.tsx'), /\{view === 'keys'\s+&& <KeyVaultPage key=\{`keys:\$\{spaceKey\}`\} \/>\}/)
  assert.match(source('src/pages/KeyVaultPage.tsx'), /<KeysPage\n\s+keys=\{keyVault\.keys\}\n\s+autoAllow=\{keyVault\.autoAllow\}/)
  assert.doesNotMatch(source('src/pages/SettingsPage.tsx'), /KeyVaultList|我的钥匙/)
})

test('dialog focus trap, Escape, outside click and double-submit guards do not regress', () => {
  const trap = source('src/components/FocusTrapDialog.tsx')
  assert.match(trap, /if \(event\.key === 'Escape' && !event\.isComposing && event\.keyCode !== 229\) \{\n\s+event\.preventDefault\(\)\n\s+event\.stopImmediatePropagation\(\)\n\s+if \(!escapeDisabledRef\.current\) onEscapeRef\.current\(\)/)
  assert.match(trap, /if \(closeOnBackdrop && event\.target === event\.currentTarget && !escapeDisabledRef\.current\)/)
  assert.match(trap, /aria-modal="true"/)
  assert.match(trap, /return createPortal\(<MotionSurface>\{dialog\}<\/MotionSurface>, document\.body\)/)

  const confirm = source('src/components/ConfirmModal.tsx')
  assert.match(confirm, /onEscape=\{onCancel\} escapeDisabled=\{busy\}/)
  assert.match(confirm, /<button className="btn btn-ghost" onClick=\{onCancel\} disabled=\{busy\}>Cancel<\/button>/)
  assert.match(confirm, /className=\{`btn \$\{destructive \? 'btn-danger' : 'btn-primary'\}`\} onClick=\{onConfirm\} disabled=\{busy \|\| confirmDisabled\}>\{busy \? 'Working…' : confirmLabel\}/)

  assert.match(source('src/components/FeedbackDialog.tsx'), /onEscape=\{onClose\}\n\s+closeOnBackdrop/)
  assert.match(source('src/components/AppUpdateDialog.tsx'), /onEscape=\{dismissAppUpdate\} escapeDisabled=\{busy\}/)
  assert.match(source('src/components/AvatarCropDialog.tsx'), /onEscape=\{onCancel\} escapeDisabled=\{working\}/)
  assert.match(source('src/components/TeamInviteDialog.tsx'), /onEscape=\{onCancel\} escapeDisabled=\{busy\}/)
  assert.match(source('src/components/AuthDialog.tsx'), /className="btn btn-primary" type="submit" disabled=\{submitting\}/)
})

test('dialogs use v2 cards, a token scrim inside the rounded window and a 2px brand focus ring', () => {
  const app = source('src/styles/app.css')
  assert.match(app, /\.modal-layer, \.scrim \{ border-radius: var\(--window-radius\); overflow: hidden; \}/)
  assert.match(app, /\.modal-layer\s*\{[^}]*background: var\(--color-overlay\)/s)
  assert.match(app, /\.modal-card\s*\{[^}]*background: var\(--color-surface\);[^}]*border-radius: 22px;/s)
  assert.match(app, /\.btn:focus-visible \{ outline: 2px solid var\(--color-iris\); outline-offset: 2px; \}/)
  assert.match(app, /\.btn-primary,\n\.btn-obsidian \{\n\s+background: var\(--color-obsidian\);\n\s+color: var\(--color-on-obsidian\);/)
  assert.match(app, /\.btn-ghost \{\n\s+background: transparent;\n\s+border-color: var\(--color-line\);/)
  assert.match(app, /\.btn-danger \{ background: var\(--color-danger\); color: var\(--color-on-accent\);/)
  const toast = source('src/components/Toast.css')
  assert.match(toast, /\.toast \{[^}]*border-radius: var\(--radius-pill\);[^}]*background: var\(--color-obsidian\);[^}]*color: var\(--color-on-obsidian\);/s)
  assert.doesNotMatch(source('src/components/Toast.tsx'), /style=\{\{ color: '#/)
})

test('My Teams v2 dominant split workspace uses left switcher rail, inset obsidian selection, and floating right TeamDetailSheet', () => {
  const teamsCss = source('src/pages/TeamsPage.css')
  assert.match(teamsCss, /\.teams-switcher-rail\s*\{[^}]*min-width: 228px;[^}]*max-width: 268px;/s)
  assert.match(teamsCss, /\.team-list-row\s*\{[^}]*min-height: 54px;[^}]*border-radius: 13px;/s)
  assert.match(teamsCss, /\.team-list-row\.active\s*\{[^}]*border-color: var\(--color-obsidian\);[^}]*box-shadow: inset 0 0 0 0\.75px var\(--color-obsidian\)/s)
  assert.match(source('src/pages/TeamsPage.tsx'), /Owned · \{myTeams\.length\}[^]*Joined · \{joinedTeams\.length\}/)
  assert.match(source('src/pages/TeamsPage.tsx'), /className="team-panel-content" key=\{openTeamId\}/)
  assert.match(source('src/pages/TeamsPage.tsx'), /<TeamDetailSheet mode="workspace" teamId=\{openTeamId\} onClose=/)
  const sheet = source('src/components/TeamDetailSheet.css')
  assert.match(sheet, /\.team-workspace-card\s*\{[^}]*border-radius: var\(--radius-xl\);[^}]*box-shadow: var\(--shadow-float\);/s)
  assert.match(sheet, /\.team-skill-row\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\) 64px 92px 28px;/s)
  assert.match(sheet, /\.team-member-row,\n\.team-request-row\s*\{[^}]*min-height: 54px;/s)
})

const legacyNames = LEGACY_TOKEN_NAMES
const legacyPattern = LEGACY_TOKEN_PATTERN

test('files owned by #262 use only canonical design tokens (no --accent, --ink2, --line2, --tsh- …)', () => {
  assert.ok(legacyNames.includes('accent') && legacyNames.includes('ink2') && legacyNames.includes('line2'))
  const owned = [
    'src/pages/TeamsPage.tsx', 'src/pages/TeamSharedPage.tsx', 'src/pages/TeamSharedPage.css',
    'src/pages/SettingsPage.tsx', 'src/pages/SettingsPage.css', 'src/pages/KeysPage.tsx', 'src/pages/KeysPage.css',
    'src/components/KeyCard.tsx', 'src/components/KeyCard.css', 'src/components/TeamKeyList.tsx',
    'src/components/ShareKeyDialog.tsx', 'src/components/KeyAliasEditor.tsx',
    'src/components/TeamDetailSheet.tsx', 'src/components/TeamDetailSheet.css',
    'src/components/TeamInviteDialog.tsx', 'src/components/TeamInviteDialog.css',
    'src/components/TeamInviteCreatorDialog.tsx', 'src/components/TeamInviteCreatorDialog.css',
    'src/components/AccountSettings.tsx', 'src/components/AccountSettings.css',
    'src/components/AuthDialog.tsx', 'src/components/AuthDialog.css',
    'src/components/AvatarUploader.tsx', 'src/components/AvatarUploader.css',
    'src/components/AvatarCropDialog.tsx', 'src/components/AvatarCropDialog.css',
    'src/components/ConfirmModal.tsx', 'src/components/FocusTrapDialog.tsx',
    'src/components/FeedbackDialog.tsx', 'src/components/FeedbackDialog.css',
    'src/components/AppUpdateDialog.tsx', 'src/components/AppUpdateDialog.css',
    'src/components/Toast.tsx', 'src/components/Toast.css',
  ]
  for (const path of owned) assert.doesNotMatch(source(path), legacyPattern, `${path} still uses a deprecated token alias`)

  const app = source('src/styles/app.css')
  assert.doesNotMatch(app, legacyPattern, 'app.css still uses a deprecated token alias')
})
