import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import test from 'node:test'

const tauriConfig = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
const capabilities = JSON.parse(readFileSync('src-tauri/capabilities/default.json', 'utf8'))
const windowControls = readFileSync('src/components/WindowControls.tsx', 'utf8')
const updater = readFileSync('src/lib/app-updater.ts', 'utf8')
const updateDialog = readFileSync('src/components/AppUpdateDialog.tsx', 'utf8')
const feedbackDialog = readFileSync('src/components/FeedbackDialog.tsx', 'utf8')
const feedbackAdmin = readFileSync('src/components/FeedbackAdminPanel.tsx', 'utf8')
const sidebar = readFileSync('src/components/Sidebar.tsx', 'utf8')
const globalCss = readFileSync('src/styles/global.css', 'utf8')
const appCss = readFileSync('src/styles/app.css', 'utf8')
const skillsPage = readFileSync('src/pages/SkillsPage.tsx', 'utf8')

test('desktop window chrome is frameless and adapts native-style controls per platform', () => {
  assert.equal(tauriConfig.app.windows[0].decorations, false)
  assert.equal(tauriConfig.app.windows[0].shadow, false)
  assert.match(windowControls, /invokeWindowAction\('close'\)/)
  assert.match(windowControls, /invokeWindowAction\('minimize'\)/)
  assert.match(windowControls, /invokeWindowAction\('toggleMaximize'\)/)
  assert.match(windowControls, /data-tauri-drag-region/)
  assert.match(windowControls, /\/Windows\/i\.test\(navigator\.userAgent\)/)
  assert.match(windowControls, /windows \? '−' : ''/)
  assert.ok(capabilities.permissions.includes('core:window:allow-close'))
  assert.ok(capabilities.permissions.includes('core:window:allow-start-dragging'))
})

test('rounded window corners reveal transparency and keep a subtle outline', () => {
  assert.match(globalCss, /body\s*\{[^}]*background:\s*transparent/s)
  assert.match(appCss, /:root \{ --window-radius: var\(--radius-window\); \}/)
  assert.match(appCss, /:root\.window-expanded \{ --window-radius: 0px; \}/)
  assert.match(appCss, /\.app-shell\s*\{[^}]*border:\s*1px solid[^}]*border-radius:\s*var\(--window-radius\)/s)
  // Blurred full-window scrims follow the rounded window instead of drawing square corners.
  assert.match(appCss, /\.modal-layer, \.scrim \{ border-radius: var\(--window-radius\); overflow: hidden; \}/)
  assert.match(appCss, /\.app-shell\.window-expanded\s*\{[^}]*border:\s*0/s)
  assert.match(skillsPage, /emptyStateActions\(\{ teams: false \}, 'skills'\)/)
  assert.match(skillsPage, /action === 'import' \? onImport\(\) : useStore\.getState\(\)\.setView\('marketplace'\)/)
  assert.match(skillsPage, /action === 'import' \? 'Import Skill' : 'Browse Store'/)
})

test('signed updater checks in the background, waits for consent, and relaunches only after installation', () => {
  assert.equal(tauriConfig.bundle.createUpdaterArtifacts, true)
  assert.match(tauriConfig.plugins.updater.endpoints[0], /\{\{target\}\}\/\{\{arch\}\}\/\{\{current_version\}\}/)
  assert.ok(tauriConfig.plugins.updater.pubkey.length > 80)
  assert.ok(capabilities.permissions.includes('updater:default'))
  assert.ok(capabilities.permissions.includes('process:allow-restart'))
  assert.match(updater, /await check\(\{ timeout: 15_000 \}\)/)
  assert.match(updater, /availableUpdate\.downloadAndInstall/)
  assert.match(updater, /phase: 'error'[^]*Could not install update/s)
  assert.match(updater, /await relaunch\(\)/)
  assert.match(updateDialog, /Download update/)
  assert.match(updateDialog, /Signature verified/)
})

test('feedback opens Join User Group QR modal with diagnostics copy while admin panel stays intact', () => {
  assert.match(sidebar, /<span>Feedback<\/span>/)
  assert.match(feedbackDialog, /Join User Group/)
  assert.match(feedbackDialog, /Scan to Join SkillHub Group/)
  assert.match(feedbackDialog, /Copy Version/)
  assert.match(feedbackDialog, /community-group-qr\.png/)
  assert.doesNotMatch(feedbackDialog, /feedback-qr-logo/)
  assert.match(feedbackAdmin, /Pending/)
  assert.match(feedbackAdmin, /In progress/)
  assert.match(feedbackAdmin, /Resolved/)
  assert.doesNotMatch(feedbackAdmin, /管理员备注|指派|回复用户/)
})

test('Detail Agents use individual rows with repair or toggle actions', () => {
  const detailCss = readFileSync('src/components/SkillDetailSheet.css', 'utf8')
  const detail = readFileSync('src/components/SkillDetailSheet.tsx', 'utf8')
  assert.match(detailCss, /\.agent-row \{[^}]*display: flex;[^}]*justify-content: space-between;/s)
  assert.match(detail, /agentEntries\.map\(\(\[agent, status\]\)/)
  assert.match(detail, /onClick=\{\(\) => onRepairAgent\(agent\)\}/)
  assert.match(detail, /aria-label=\{`Toggle \$\{agentDisplayName\(info\.key\)\}`\}/)
})

test('Portaled overlays learn the maximised state from the root element', () => {
  assert.match(windowControls, /document\.documentElement\.classList\.toggle\('window-expanded', expanded\)/)
})
